import { pool } from '../db/pool.js';
import { getEmbedding } from './embedding-helper.js';
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { getProjectDb, cosineSimilarity, getParsedEmbedding, pushProjectMemory, parseUtcTimestamp } from './sqlite-engine.js';
import { getStorageMode } from './storage-adapter.js';
import { detectCurrentProject } from './project-helper.js';
import { scanForSecretLeak } from './memory-engine.js';

const VALID_KINDS = new Set(['project', 'user', 'agent']);

function isPgEnvConfigured() {
    return Boolean(process.env.DATABASE_URL || process.env.DBOS_DATABASE_URL || process.env.DB_PASSWORD);
}

function isPermanentPgError(err) {
    const code = typeof err?.code === 'string' ? err.code : '';
    return code.startsWith('22') || code.startsWith('23') || code.startsWith('42');
}

function shouldQueryLocalSqlite(targetProject, kinds, pgFailed = false) {
    if (!targetProject) return false;
    if (!Array.isArray(kinds) || kinds.length === 0) return true;
    if (pgFailed) return kinds.some((k) => VALID_KINDS.has(k));
    return kinds.includes('project');
}

function resolveDefaultNuggetProject(project, active_project) {
    return project || active_project || detectCurrentProject() || 'default';
}

function validatePositiveLimit(limit, defaultVal = 3) {
    if (limit === undefined || limit === null) return defaultVal;
    const num = Number(limit);
    if (!Number.isFinite(num) || !Number.isInteger(num) || num <= 0) {
        throw new McpError(ErrorCode.InvalidParams, `Invalid limit: ${limit}. Must be a positive finite integer.`);
    }
    return Math.min(num, 100);
}

function nuggetDedupKey(row, targetProject = null) {
    const kind = row.kind || 'project';
    if (kind === 'project') {
        const src = String(row.source || '');
        const scope = row.project
            ?? (src.startsWith('sqlite:') ? src.slice(7) : null)
            ?? targetProject
            ?? '';
        return `project:${scope}:${row.key}`;
    }
    const scope = row.project ?? 'global';
    return `${kind}:${scope}:${row.key}`;
}

function toUtcMs(raw) {
    const d = parseUtcTimestamp(raw);
    return d ? d.getTime() : 0;
}

/**
 * Store a short, durable nugget fact. UPSERTs by (project, key).
 * @param {object} params
 * @param {string} params.key - Unique identifier for the nugget
 * @param {string} params.value - The fact content to store
 * @param {string} [params.kind='project'] - One of 'project', 'user', 'agent'
 * @param {string} [params.project] - Project context for isolation (takes precedence over active_project)
 * @param {string} [params.active_project] - Optional alias for project
 * @returns {Promise<{content: Array}>} MCP tool response
 */
export async function nuggetRemember({ key, value, content, kind = 'project', active_project, project, _embedding, _pool = pool }) {
    const resolvedValue = value ?? content;
    if (!key || !resolvedValue) throw new McpError(ErrorCode.InvalidParams, "Missing key or value");
    if (!VALID_KINDS.has(kind)) throw new McpError(ErrorCode.InvalidParams, `Invalid kind: ${kind}. Must be one of: ${[...VALID_KINDS].join(', ')}`);

    const leakedSecretType = scanForSecretLeak(String(resolvedValue)) || scanForSecretLeak(String(key));
    if (leakedSecretType) {
        throw new McpError(
            ErrorCode.InvalidParams,
            `Secret refusal: nugget rejected because key or value appears to contain a raw credential (${leakedSecretType}). Redact secrets as [REDACTED] before calling krusch_context_remember.`
        );
    }

    const mode = getStorageMode();
    const explicitProject = project || active_project || null;
    const defaultProject = resolveDefaultNuggetProject(project, active_project);
    const targetProject = (mode === 'sqlite' || kind === 'project') ? defaultProject : explicitProject;
    const pgProject = kind === 'project' ? defaultProject : null;
    const embeddingArray = _embedding !== undefined ? _embedding : await getEmbedding(resolvedValue);
    const embeddingStr = embeddingArray ? `[${embeddingArray.join(',')}]` : null;

    if (kind === 'project' && targetProject && mode !== 'postgres') {
        const localDb = await getProjectDb(targetProject);
        if (localDb) {
            localDb.prepare(`
                INSERT INTO ide_agent_nuggets (key, project, value, kind, embedding, created_at, updated_at, pg_synced)
                VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 0)
                ON CONFLICT (COALESCE(project, ''), key) DO UPDATE 
                SET project = excluded.project, value = excluded.value, kind = excluded.kind, embedding = excluded.embedding, updated_at = CURRENT_TIMESTAMP, pg_synced = 0
            `).run(key, targetProject, resolvedValue, kind, embeddingStr);
            
            // Asynchronous write-behind (Compute Cache -> Object Storage)
            pushProjectMemory(targetProject, localDb, _pool).catch(e =>
                console.error(`[nuggets-engine] Async push failed for ${targetProject}:`, e)
            );

            return { content: [{ type: "text", text: `[krusch-context] 🧠 Nugget remembered natively in SQLite (.agent/context.db) for project '${targetProject}': '${key}'` }] };
        }
    }

    let client = null;
    let pgErr = null;
    try {
        client = await _pool.connect();
        try {
            await client.query(`
                INSERT INTO ide_agent_nuggets (project, key, value, kind, embedding)
                VALUES ($1, $2, $3, $4, $5::vector)
                ON CONFLICT (COALESCE(project, ''), key) DO UPDATE 
                SET project = EXCLUDED.project, value = EXCLUDED.value, kind = EXCLUDED.kind, embedding = EXCLUDED.embedding, updated_at = CURRENT_TIMESTAMP
                RETURNING id
            `, [pgProject, key, resolvedValue, kind, embeddingStr]);
        } catch (conflictErr) {
            if (conflictErr?.code !== '42P10') throw conflictErr;
            const legacyRes = await client.query(`
                INSERT INTO ide_agent_nuggets (project, key, value, kind, embedding)
                VALUES ($1, $2, $3, $4, $5::vector)
                ON CONFLICT (key) DO UPDATE 
                SET project = EXCLUDED.project, value = EXCLUDED.value, kind = EXCLUDED.kind, embedding = EXCLUDED.embedding, updated_at = CURRENT_TIMESTAMP
                WHERE ide_agent_nuggets.project IS NOT DISTINCT FROM EXCLUDED.project
                RETURNING id
            `, [pgProject, key, resolvedValue, kind, embeddingStr]);
            if (!legacyRes || (legacyRes.rowCount === 0 && (!Array.isArray(legacyRes.rows) || legacyRes.rows.length === 0))) {
                const dupErr = new Error(`Nugget key '${key}' collides with another project on legacy global UNIQUE(key) constraint; run db/migrate_v21_sync_parity.sql.`);
                dupErr.code = '23505';
                throw dupErr;
            }
        }
        // Refresh local SQLite cache after successful PG upsert without clobbering newer dirty local edits
        if (pgProject) {
            try {
                const localDb = await getProjectDb(pgProject);
                if (localDb) {
                    localDb.prepare(`
                        INSERT INTO ide_agent_nuggets (key, project, value, kind, embedding, created_at, updated_at, pg_synced)
                        VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)
                        ON CONFLICT (COALESCE(project, ''), key) DO UPDATE
                        SET project = excluded.project,
                            value = excluded.value,
                            kind = excluded.kind,
                            embedding = excluded.embedding,
                            updated_at = CURRENT_TIMESTAMP,
                            pg_synced = 1
                        WHERE COALESCE(ide_agent_nuggets.pg_synced, 0) = 1
                    `).run(key, pgProject, resolvedValue, kind, embeddingStr);
                }
            } catch (cacheErr) {
                console.warn(`[nuggets-engine] Local cache refresh skipped for '${pgProject}/${key}': ${cacheErr?.message || cacheErr}`);
            }
        }
        return {
            content: [{
                type: "text",
                text: pgProject
                    ? `[krusch-context] 🧠 Nugget remembered (Postgres) for project '${pgProject}': '${key}'`
                    : `[krusch-context] 🧠 Global Nugget remembered (Postgres): '${key}'`
            }]
        };
    } catch (err) {
        pgErr = err;
    } finally {
        if (client) {
            client.release();
            client = null;
        }
    }

    if (isPermanentPgError(pgErr)) {
        throw pgErr;
    }

    console.warn(`[nuggets-engine] PostgreSQL unavailable for nugget '${key}': ${pgErr?.message || pgErr}`);
    const fallbackProject = targetProject || defaultProject;
    const localDb = await getProjectDb(fallbackProject);
    if (localDb) {
        localDb.prepare(`
            INSERT INTO ide_agent_nuggets (key, project, value, kind, embedding, created_at, updated_at, pg_synced)
            VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 0)
            ON CONFLICT (COALESCE(project, ''), key) DO UPDATE 
            SET project = excluded.project, value = excluded.value, kind = excluded.kind, embedding = excluded.embedding, updated_at = CURRENT_TIMESTAMP, pg_synced = 0
        `).run(key, pgProject ?? fallbackProject, resolvedValue, kind, embeddingStr);
        return { content: [{ type: "text", text: `[krusch-context] 🧠 Nugget remembered natively in SQLite (.agent/context.db) [PG fallback]: '${key}'` }] };
    }
    throw pgErr;
}


/**
 * Return short, relevant nugget facts to gently steer the agent.
 * @param {object} params
 * @param {string} params.query - Semantic search query
 * @param {string[]} [params.kinds] - Filter by kind ('project', 'user', 'agent')
 * @param {number} [params.limit=3] - Max results to return
 * @param {string} [params.project] - Project context for isolation (takes precedence over active_project)
 * @param {string} [params.active_project] - Optional alias for project
 * @returns {Promise<{content: Array}>} MCP tool response
 */
export async function nuggetNudges({ query, context, kinds, limit = 3, active_project, project, _embedding, _pool = pool }) {
    const resolvedQuery = query ?? context;
    if (!resolvedQuery && !_embedding) throw new McpError(ErrorCode.InvalidParams, "Missing query or embedding");
    const safeLimit = validatePositiveLimit(limit, 3);

    const mode = getStorageMode();
    const targetProject = resolveDefaultNuggetProject(project, active_project);
    const embeddingArray = _embedding !== undefined ? _embedding : await getEmbedding(resolvedQuery, { mode: 'query', domain: 'memory' });

    let combinedResults = [];
    let pgError = null;

    // 1. Fetch from Postgres (scoped by project + global NULL rows; never leak other projects)
    if (embeddingArray && (mode === 'postgres' || !targetProject)) {
        let client = null;
        try {
            client = await _pool.connect();
            const embeddingStr = `[${embeddingArray.join(',')}]`;
            const fetchLimit = safeLimit * 2;

            const params = [embeddingStr];
            let sql = `
                SELECT key, project, value, kind, created_at, (embedding <=> $1::vector) as distance, 'global' as source
                FROM ide_agent_nuggets
                WHERE embedding IS NOT NULL
            `;

            if (targetProject) {
                params.push(targetProject);
                sql += ` AND (project = $${params.length} OR project IS NULL)`;
            } else {
                sql += ` AND project IS NULL`;
            }

            if (Array.isArray(kinds) && kinds.length > 0) {
                params.push(kinds);
                sql += ` AND kind = ANY($${params.length})`;
            }

            params.push(fetchLimit);
            sql += ` ORDER BY embedding <=> $1::vector LIMIT $${params.length}`;

            const res = await client.query(sql, params);
            if (Array.isArray(res?.rows)) {
                combinedResults.push(...res.rows);
            }
        } catch (err) {
            pgError = err?.message || String(err);
        } finally {
            if (client) client.release();
        }
    }

    // 2. Fetch from Local SQLite (scoped to project + global NULL rows; includes all valid kinds on PG outage)
    if (shouldQueryLocalSqlite(targetProject, kinds, Boolean(pgError))) {
        const localDb = await getProjectDb(targetProject);
        if (localDb) {
            let sql = `SELECT key, project, value, kind, created_at, embedding FROM ide_agent_nuggets WHERE (project = ? OR project IS NULL)`;
            const params = [targetProject];
            const hasKindsFilter = Array.isArray(kinds) && kinds.length > 0;
            if (hasKindsFilter) {
                const placeholders = kinds.map(() => '?').join(',');
                sql += ` AND kind IN (${placeholders})`;
                params.push(...kinds);
            }

            const stmt = localDb.prepare(sql);
            const localRows = stmt.all(...params);
            const qTokens = String(resolvedQuery || '').toLowerCase().split(/[^a-z0-9_]+/).filter(w => w.length >= 3);

            for (const row of localRows) {
                if (embeddingArray && row.embedding) {
                    const dbEmbedding = getParsedEmbedding(row.embedding);
                    if (dbEmbedding) {
                        const similarity = cosineSimilarity(embeddingArray, dbEmbedding);
                        combinedResults.push({
                            key: row.key,
                            project: row.project ?? targetProject,
                            value: row.value,
                            kind: row.kind,
                            created_at: row.created_at,
                            distance: 1 - similarity,
                            source: `sqlite:${targetProject}`
                        });
                        continue;
                    }
                }
                if (qTokens.length > 0) {
                    const hay = `${row.key} ${row.value}`.toLowerCase();
                    const hits = qTokens.filter(t => hay.includes(t)).length;
                    if (hits > 0) {
                        combinedResults.push({
                            key: row.key,
                            project: row.project ?? targetProject,
                            value: row.value,
                            kind: row.kind,
                            created_at: row.created_at,
                            distance: Math.max(0.05, 1 - (hits / qTokens.length)),
                            source: `sqlite:${targetProject}`
                        });
                    }
                }
            }
        }
    }

    // 3. Deduplicate by (scope, key), sort by distance, and limit
    const deduped = new Map();
    for (const r of combinedResults) {
        const dk = nuggetDedupKey(r, targetProject);
        const prev = deduped.get(dk);
        if (!prev || Number(r.distance) < Number(prev.distance)) {
            deduped.set(dk, r);
        }
    }
    combinedResults = [...deduped.values()]
        .sort((a, b) => Number(a.distance) - Number(b.distance))
        .slice(0, safeLimit);

    if (combinedResults.length === 0) {
        if (pgError) {
            return { content: [{ type: "text", text: `=== 💎 Steering Nuggets ===\n\n⚠️ PostgreSQL error while querying nuggets: ${pgError}` }] };
        }
        return { content: [{ type: "text", text: `=== 💎 Steering Nuggets ===\n\nNo relevant nudges found.` }] };
    }

    let output = `=== 💎 Steering Nuggets ===\n`;
    for (const r of combinedResults) {
        output += `\n[${r.kind}] ${r.key}:\n${r.value}\n`;
    }
    if (pgError) {
        output += `\n[Note: PostgreSQL unavailable (${pgError}); showing local SQLite results only.]\n`;
    }
    return { content: [{ type: "text", text: output }] };
}

/**
 * Delete a specific nugget by key.
 * @param {object} params
 * @param {string} params.key - The nugget key to delete
 * @param {string} [params.project] - Project context for isolation (takes precedence over active_project)
 * @param {string} [params.active_project] - Optional alias for project
 * @returns {Promise<{content: Array}>} MCP tool response
 */
export async function nuggetForget({ key, active_project, project, _pool = pool }) {
    if (!key) throw new McpError(ErrorCode.InvalidParams, "Missing key");

    const mode = getStorageMode();
    const isExplicitGlobal = project === null || active_project === null;
    const explicitProject = project || active_project || null;
    const targetProject = isExplicitGlobal ? null : (explicitProject || detectCurrentProject() || 'default');
    let deletedSqlite = false;
    let deletedPg = false;
    let pgError = null;

    // 1. Delete from SQLite using exact project equality (reserve IS NULL for explicitly global deletions)
    const sqliteLookupProject = targetProject || detectCurrentProject() || 'default';
    if (sqliteLookupProject) {
        const localDb = await getProjectDb(sqliteLookupProject);
        if (localDb) {
            const res = targetProject
                ? localDb.prepare(`DELETE FROM ide_agent_nuggets WHERE key = ? AND project = ?`).run(key, targetProject)
                : localDb.prepare(`DELETE FROM ide_agent_nuggets WHERE key = ? AND project IS NULL`).run(key);
            if (res.changes > 0) {
                deletedSqlite = true;
            }
        }
    }

    // 2. Also delete from Postgres when configured, in postgres mode, or when a mock pool is injected
    if (mode === 'postgres' || !explicitProject || _pool !== pool || isPgEnvConfigured()) {
        try {
            const res = targetProject
                ? await _pool.query(`DELETE FROM ide_agent_nuggets WHERE key = $1 AND project = $2 RETURNING key`, [key, targetProject])
                : await _pool.query(`DELETE FROM ide_agent_nuggets WHERE key = $1 AND project IS NULL RETURNING key`, [key]);
            if (res && res.rowCount > 0) {
                deletedPg = true;
            }
        } catch (err) {
            pgError = err?.message || String(err);
        }
    }

    if (deletedSqlite && pgError) {
        return { content: [{ type: "text", text: `[krusch-context] ⚠️ Deleted nugget '${key}' locally from SQLite (.agent/context.db), but PostgreSQL delete failed (${pgError}); it may reappear on next sync.` }] };
    }
    if (deletedSqlite && deletedPg) {
        return { content: [{ type: "text", text: `[krusch-context] 🗑️ Forgot nugget from SQLite (.agent/context.db) and Postgres: ${key}` }] };
    }
    if (deletedSqlite) {
        return { content: [{ type: "text", text: `[krusch-context] 🗑️ Forgot nugget natively from SQLite (.agent/context.db): ${key}` }] };
    }
    if (deletedPg) {
        return { content: [{ type: "text", text: `[krusch-context] 🗑️ Forgot global nugget (Postgres): ${key}` }] };
    }
    if (pgError) {
        return { content: [{ type: "text", text: `[krusch-context] ⚠️ Failed to forget nugget '${key}' from PostgreSQL: ${pgError}` }] };
    }
    return { content: [{ type: "text", text: `[krusch-context] ⚠️ No nugget found with key: ${key}` }] };
}

/**
 * List all saved nuggets chronologically.
 * @param {object} params
 * @param {string[]} [params.kinds] - Filter by kind ('project', 'user', 'agent')
 * @param {string} [params.project] - Project context for isolation (takes precedence over active_project)
 * @param {string} [params.active_project] - Optional alias for project
 * @returns {Promise<{content: Array}>} MCP tool response
 */
export async function nuggetList({ kinds, active_project, project, _pool = pool }) {
    const mode = getStorageMode();
    const targetProject = resolveDefaultNuggetProject(project, active_project);
    let combinedResults = [];
    let pgError = null;

    // 1. Fetch from Postgres (scoped by project + global NULL rows; never leak other projects)
    if (mode === 'postgres' || !targetProject) {
        let client = null;
        try {
            client = await _pool.connect();
            const whereClauses = [];
            const params = [];

            if (targetProject) {
                params.push(targetProject);
                whereClauses.push(`(project = $${params.length} OR project IS NULL)`);
            } else {
                whereClauses.push(`project IS NULL`);
            }

            if (Array.isArray(kinds) && kinds.length > 0) {
                params.push(kinds);
                whereClauses.push(`kind = ANY($${params.length})`);
            }

            const sql = `
                SELECT key, project, value, kind, created_at, updated_at, 'global' as source
                FROM ide_agent_nuggets
                WHERE ${whereClauses.join(' AND ')}
                ORDER BY updated_at DESC
            `;
            const res = await client.query(sql, params);
            if (Array.isArray(res?.rows)) {
                combinedResults.push(...res.rows);
            }
        } catch (err) {
            pgError = err?.message || String(err);
        } finally {
            if (client) client.release();
        }
    }

    // 2. Fetch from Local SQLite (scoped to project + global NULL rows; includes all valid kinds on PG outage)
    if (shouldQueryLocalSqlite(targetProject, kinds, Boolean(pgError))) {
        try {
            const localDb = await getProjectDb(targetProject);
            if (localDb) {
                let sql = `SELECT key, project, value, kind, created_at, updated_at, 'sqlite:' || ? as source FROM ide_agent_nuggets WHERE (project = ? OR project IS NULL)`;
                const params = [targetProject, targetProject];

                if (Array.isArray(kinds) && kinds.length > 0) {
                    const placeholders = kinds.map(() => '?').join(',');
                    sql += ` AND kind IN (${placeholders})`;
                    params.push(...kinds);
                }

                sql += ` ORDER BY updated_at DESC`;

                const stmt = localDb.prepare(sql);
                const localRows = stmt.all(...params);
                combinedResults.push(...localRows);
            }
        } catch (e) {
            console.error(`[krusch-context-mcp] Local SQLite nuggetList warning (${targetProject}):`, e.message);
        }
    }

    // 3. Deduplicate by (scope, key) and sort chronologically as UTC
    const deduped = new Map();
    for (const r of combinedResults) {
        const dk = nuggetDedupKey(r, targetProject);
        const prev = deduped.get(dk);
        if (!prev || toUtcMs(r.updated_at) > toUtcMs(prev.updated_at)) {
            deduped.set(dk, r);
        }
    }
    combinedResults = [...deduped.values()].sort((a, b) => toUtcMs(b.updated_at) - toUtcMs(a.updated_at));

    if (combinedResults.length === 0) {
        if (pgError) {
            return { content: [{ type: "text", text: `=== 💎 Nuggets List ===\n\n⚠️ PostgreSQL error while listing nuggets: ${pgError}` }] };
        }
        return { content: [{ type: "text", text: `=== 💎 Nuggets List ===\n\nNo nuggets found.` }] };
    }

    let output = `=== 💎 Nuggets List (${combinedResults.length}) ===\n`;
    for (const r of combinedResults) {
        output += `\n- [${r.kind}] ${r.key}`;
    }
    if (pgError) {
        output += `\n\n[Note: PostgreSQL unavailable (${pgError}); showing local SQLite results only.]`;
    }
    return { content: [{ type: "text", text: output }] };
}
