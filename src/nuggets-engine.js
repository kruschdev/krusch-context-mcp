import { pool } from '../db/pool.js';
import { getEmbedding } from './embedding-helper.js';
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { getProjectDb, cosineSimilarity, getParsedEmbedding, pushProjectMemory, parseUtcTimestamp, withDbSyncLock } from './sqlite-engine.js';
import { getStorageMode } from './storage-adapter.js';
import { detectCurrentProject, assertValidExplicitProject, MAX_PROJECT_NAME_LENGTH } from './project-helper.js';
import { scanForSecretLeak } from './memory-engine.js';

const VALID_KINDS = new Set(['project', 'user', 'agent']);
const MAX_NUGGET_KEY_LENGTH = MAX_PROJECT_NAME_LENGTH;

function isPgEnvConfigured() {
    return Boolean(process.env.DATABASE_URL || process.env.DBOS_DATABASE_URL || process.env.DB_PASSWORD);
}

function isPermanentPgError(err) {
    const code = typeof err?.code === 'string' ? err.code : '';
    return code.startsWith('22') || code.startsWith('23') || code.startsWith('42');
}

function shouldQueryLocalSqlite(targetProject, kinds, pgFailed = false, mode = getStorageMode()) {
    if (!targetProject) return false;
    if (!Array.isArray(kinds) || kinds.length === 0) return true;
    if (pgFailed || mode === 'sqlite') return kinds.some((k) => VALID_KINDS.has(k));
    return kinds.includes('project');
}

function isDirtyLocalNugget(row) {
    return String(row?.source || '').startsWith('sqlite:') && Number(row?.pg_synced ?? 1) === 0;
}

function pickAuthoritativeNugget(prev, curr) {
    if (!prev) return curr;
    const prevDirty = isDirtyLocalNugget(prev);
    const currDirty = isDirtyLocalNugget(curr);
    const prevMs = toUtcMs(prev.updated_at);
    const currMs = toUtcMs(curr.updated_at);

    // Unsynced local edit wins unless remote has a strictly newer timestamp
    if (prevDirty && !currDirty) {
        return currMs > prevMs ? curr : prev;
    }
    if (currDirty && !prevDirty) {
        return prevMs > currMs ? prev : curr;
    }
    // Same sync state: prefer strictly newer revision timestamp; on tie prefer remote PG over local cache
    if (currMs !== prevMs) {
        return currMs > prevMs ? curr : prev;
    }
    const prevIsRemote = !String(prev.source || '').startsWith('sqlite:');
    const currIsRemote = !String(curr.source || '').startsWith('sqlite:');
    if (currIsRemote && !prevIsRemote) return curr;
    return prev;
}

function clearNuggetTombstone(localDb, key, scopeProject) {
    if (!localDb) return;
    try {
        if (scopeProject) {
            localDb.prepare(`DELETE FROM ide_agent_nugget_tombstones WHERE key = ? AND project = ?`).run(key, scopeProject);
        } else {
            localDb.prepare(`DELETE FROM ide_agent_nugget_tombstones WHERE key = ? AND project IS NULL`).run(key);
        }
    } catch {}
}

// Per-handle monotonic deletion generation counter keyed by `${scope ?? '__global__'}::${key}`
// so an in-flight PG nuggetRemember cannot undo a concurrent nuggetForget that ran during its await.
const _nuggetForgetGenByDb = new WeakMap();
const _nuggetForgetGenFallback = new Map();

function _nuggetGenKey(scopeProject, key) {
    return `${scopeProject !== null && scopeProject !== undefined ? scopeProject : '__global__'}::${key}`;
}

function getNuggetForgetGen(localDb, scopeProject, key) {
    const gk = _nuggetGenKey(scopeProject, key);
    if (localDb && typeof localDb === 'object') {
        return _nuggetForgetGenByDb.get(localDb)?.get(gk) || 0;
    }
    return _nuggetForgetGenFallback.get(gk) || 0;
}

function bumpNuggetForgetGen(localDb, scopeProject, key) {
    const gk = _nuggetGenKey(scopeProject, key);
    if (localDb && typeof localDb === 'object') {
        let map = _nuggetForgetGenByDb.get(localDb);
        if (!map) {
            map = new Map();
            _nuggetForgetGenByDb.set(localDb, map);
        }
        map.set(gk, (map.get(gk) || 0) + 1);
    } else {
        _nuggetForgetGenFallback.set(gk, (_nuggetForgetGenFallback.get(gk) || 0) + 1);
    }
}

function readNuggetTombstoneSnapshot(localDb, key, scopeProject) {
    if (!localDb) return null;
    try {
        return scopeProject !== null && scopeProject !== undefined
            ? (localDb.prepare(`SELECT rowid AS _rowid, deleted_at FROM ide_agent_nugget_tombstones WHERE key = ? AND project = ? LIMIT 1`).get(key, scopeProject) || null)
            : (localDb.prepare(`SELECT rowid AS _rowid, deleted_at FROM ide_agent_nugget_tombstones WHERE key = ? AND project IS NULL LIMIT 1`).get(key) || null);
    } catch {
        return null;
    }
}

function hasNewerNuggetTombstone(localDb, key, scopeProject, preTombstone) {
    const curr = readNuggetTombstoneSnapshot(localDb, key, scopeProject);
    if (!curr) return false;
    if (!preTombstone) return true;
    return curr._rowid !== preTombstone._rowid || curr.deleted_at !== preTombstone.deleted_at;
}

function loadPendingNuggetTombstones(localDb, targetProject) {
    const tombstones = new Set();
    if (!localDb) return tombstones;
    try {
        const rows = targetProject
            ? localDb.prepare(`SELECT key, project FROM ide_agent_nugget_tombstones WHERE project = ? OR project IS NULL`).all(targetProject)
            : localDb.prepare(`SELECT key, project FROM ide_agent_nugget_tombstones WHERE project IS NULL`).all();
        for (const t of rows) {
            tombstones.add(_nuggetGenKey(t.project ?? null, t.key));
        }
    } catch {}
    return tombstones;
}

function isTombstonedNugget(row, tombstones) {
    if (!tombstones || tombstones.size === 0) return false;
    return tombstones.has(_nuggetGenKey(row.project ?? null, row.key));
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
    assertValidExplicitProject(project);
    assertValidExplicitProject(active_project);
    const resolvedValue = value ?? content;
    if (!key || !resolvedValue) throw new McpError(ErrorCode.InvalidParams, "Missing key or value");
    if (String(key).length > MAX_NUGGET_KEY_LENGTH) {
        throw new McpError(ErrorCode.InvalidParams, `Invalid key: must be <= ${MAX_NUGGET_KEY_LENGTH} characters.`);
    }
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
    const cacheProject = pgProject || targetProject || defaultProject;
    const embeddingArray = _embedding !== undefined ? _embedding : await getEmbedding(resolvedValue);
    const embeddingStr = embeddingArray ? `[${embeddingArray.join(',')}]` : null;

    if (kind === 'project' && targetProject && mode !== 'postgres') {
        const localDb = await getProjectDb(targetProject);
        if (localDb) {
            await withDbSyncLock(localDb, targetProject, async () => {
                localDb.prepare(`
                    INSERT INTO ide_agent_nuggets (key, project, value, kind, embedding, created_at, updated_at, pg_synced)
                    VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 0)
                    ON CONFLICT (COALESCE(project, ''), key) DO UPDATE
                    SET project = excluded.project, value = excluded.value, kind = excluded.kind, embedding = excluded.embedding, updated_at = CURRENT_TIMESTAMP, pg_synced = 0
                `).run(key, targetProject, resolvedValue, kind, embeddingStr);
                clearNuggetTombstone(localDb, key, targetProject);
            });
            
            // Asynchronous write-behind (Compute Cache -> Object Storage)
            pushProjectMemory(targetProject, localDb, _pool).catch(e =>
                console.error(`[nuggets-engine] Async push failed for ${targetProject}:`, e)
            );

            return { content: [{ type: "text", text: `[krusch-context] 🧠 Nugget remembered natively in SQLite (.agent/context.db) for project '${targetProject}': '${key}'` }] };
        }
    }

    // Snapshot local cache row, tombstone, and forget generation BEFORE awaiting the remote PG upsert
    // so pre-existing outage edits/tombstones are cleared on recovery while concurrent edits or forgets survive.
    let preSnapshot = null;
    let preTombstone = null;
    let forgetGenBefore = 0;
    let snapDb = null;
    if (cacheProject) {
        try {
            snapDb = await getProjectDb(cacheProject);
            if (snapDb) {
                preSnapshot = pgProject !== null
                    ? (snapDb.prepare(
                        `SELECT value, kind, embedding, updated_at, pg_synced FROM ide_agent_nuggets WHERE key = ? AND project = ? LIMIT 1`
                    ).get(key, pgProject) || null)
                    : (snapDb.prepare(
                        `SELECT value, kind, embedding, updated_at, pg_synced FROM ide_agent_nuggets WHERE key = ? AND project IS NULL LIMIT 1`
                    ).get(key) || null);
                preTombstone = readNuggetTombstoneSnapshot(snapDb, key, pgProject);
                forgetGenBefore = getNuggetForgetGen(snapDb, pgProject, key);
            }
        } catch {}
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
        // Refresh local SQLite cache (for both project and global NULL scopes) inside withDbSyncLock:
        // skip resurrection/tombstone-clear if a concurrent nuggetForget ran during the PG await.
        if (cacheProject) {
            try {
                const localDb = snapDb || await getProjectDb(cacheProject);
                if (localDb) {
                    await withDbSyncLock(localDb, cacheProject, async () => {
                        const forgottenConcurrently =
                            getNuggetForgetGen(localDb, pgProject, key) !== forgetGenBefore ||
                            hasNewerNuggetTombstone(localDb, key, pgProject, preTombstone);
                        if (forgottenConcurrently) {
                            return;
                        }
                        if (preSnapshot) {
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
                                   OR (
                                       ide_agent_nuggets.value = ?
                                       AND ide_agent_nuggets.kind = ?
                                       AND COALESCE(ide_agent_nuggets.embedding, '') = COALESCE(?, '')
                                       AND COALESCE(ide_agent_nuggets.updated_at, '') = COALESCE(?, '')
                                       AND COALESCE(ide_agent_nuggets.pg_synced, 0) = ?
                                   )
                            `).run(
                                key,
                                pgProject,
                                resolvedValue,
                                kind,
                                embeddingStr,
                                preSnapshot.value,
                                preSnapshot.kind,
                                preSnapshot.embedding ?? null,
                                preSnapshot.updated_at ?? null,
                                Number(preSnapshot.pg_synced ?? 0)
                            );
                        } else {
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
                        clearNuggetTombstone(localDb, key, pgProject);
                    });
                }
            } catch (cacheErr) {
                console.warn(`[nuggets-engine] Local cache refresh skipped for '${pgProject ?? 'global'}/${key}': ${cacheErr?.message || cacheErr}`);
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
    const localDb = snapDb || await getProjectDb(fallbackProject);
    if (localDb) {
        // Preserve global NULL scope for user/agent nuggets; never coerce them into fallbackProject
        await withDbSyncLock(localDb, fallbackProject, async () => {
            const forgottenConcurrently =
                getNuggetForgetGen(localDb, pgProject, key) !== forgetGenBefore ||
                hasNewerNuggetTombstone(localDb, key, pgProject, preTombstone);
            if (forgottenConcurrently) {
                return;
            }
            localDb.prepare(`
                INSERT INTO ide_agent_nuggets (key, project, value, kind, embedding, created_at, updated_at, pg_synced)
                VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 0)
                ON CONFLICT (COALESCE(project, ''), key) DO UPDATE
                SET project = excluded.project, value = excluded.value, kind = excluded.kind, embedding = excluded.embedding, updated_at = CURRENT_TIMESTAMP, pg_synced = 0
            `).run(key, pgProject, resolvedValue, kind, embeddingStr);
            clearNuggetTombstone(localDb, key, pgProject);
        });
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
    assertValidExplicitProject(project);
    assertValidExplicitProject(active_project);
    const resolvedQuery = query ?? context;
    if (!resolvedQuery && !_embedding) throw new McpError(ErrorCode.InvalidParams, "Missing query or embedding");
    const safeLimit = validatePositiveLimit(limit, 3);

    const mode = getStorageMode();
    const targetProject = resolveDefaultNuggetProject(project, active_project);
    const embeddingArray = _embedding !== undefined ? _embedding : await getEmbedding(resolvedQuery, { mode: 'query', domain: 'memory' });

    let combinedResults = [];
    let pgError = null;
    let localDb = null;
    let pendingTombstones = new Set();
    let localRows = [];

    // 1. Open local SQLite handle once to load pending tombstones (always) and local candidates (when applicable)
    if (targetProject) {
        try {
            localDb = await getProjectDb(targetProject);
            pendingTombstones = loadPendingNuggetTombstones(localDb, targetProject);
        } catch {}
    }

    const pgReturnedDedupKeys = new Set();

    // 2. Fetch from Postgres (scoped by project + global NULL rows; reconcile missing local keys before cutoff)
    let pgClient = null;
    try {
        if (embeddingArray && (mode === 'postgres' || !targetProject)) {
            try {
                pgClient = await _pool.connect();
                const embeddingStr = `[${embeddingArray.join(',')}]`;
                const fetchLimit = safeLimit * 2;

                const params = [embeddingStr];
                let sql = `
                    SELECT key, project, value, kind, created_at, updated_at, (embedding <=> $1::vector) as distance, 'global' as source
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

                const res = await pgClient.query(sql, params);
                if (Array.isArray(res?.rows)) {
                    for (const row of res.rows) {
                        if (isTombstonedNugget(row, pendingTombstones)) continue;
                        pgReturnedDedupKeys.add(nuggetDedupKey(row, targetProject));
                        combinedResults.push(row);
                    }
                }
            } catch (err) {
                pgError = err?.message || String(err);
            }
        }

        // 3. Fetch from Local SQLite (include all non-tombstoned rows so newer unembedded/non-matching edits still suppress stale PG copies)
        if (localDb && shouldQueryLocalSqlite(targetProject, kinds, Boolean(pgError), mode)) {
            let sql = `SELECT key, project, value, kind, created_at, updated_at, pg_synced, embedding FROM ide_agent_nuggets WHERE (project = ? OR project IS NULL)`;
            const params = [targetProject];
            const hasKindsFilter = Array.isArray(kinds) && kinds.length > 0;
            if (hasKindsFilter) {
                const placeholders = kinds.map(() => '?').join(',');
                sql += ` AND kind IN (${placeholders})`;
                params.push(...kinds);
            }

            const stmt = localDb.prepare(sql);
            localRows = stmt.all(...params).filter((r) => !isTombstonedNugget(r, pendingTombstones));
            const qTokens = String(resolvedQuery || '').toLowerCase().split(/[^a-z0-9_]+/).filter(w => w.length >= 3);

            for (const row of localRows) {
                let matched = false;
                let distance = Infinity;
                if (embeddingArray && row.embedding) {
                    const dbEmbedding = getParsedEmbedding(row.embedding);
                    if (dbEmbedding) {
                        const similarity = cosineSimilarity(embeddingArray, dbEmbedding);
                        distance = 1 - similarity;
                        matched = true;
                    }
                }
                if (!matched && qTokens.length > 0) {
                    const hay = `${row.key} ${row.value}`.toLowerCase();
                    const hits = qTokens.filter(t => hay.includes(t)).length;
                    if (hits > 0) {
                        distance = Math.max(0.05, 1 - (hits / qTokens.length));
                        matched = true;
                    }
                }
                combinedResults.push({
                    key: row.key,
                    project: row.project ?? null,
                    value: row.value,
                    kind: row.kind,
                    created_at: row.created_at,
                    updated_at: row.updated_at,
                    pg_synced: row.pg_synced,
                    distance,
                    source: `sqlite:${targetProject}`
                });
            }
        }

        // 3b. Reconcile authoritative PG revisions for local candidates that fell outside the PG top-K semantic slice
        if (pgClient && !pgError && localRows.length > 0) {
            const missingKeysSet = new Set();
            for (const row of localRows) {
                const dk = nuggetDedupKey({ ...row, source: `sqlite:${targetProject}` }, targetProject);
                if (!pgReturnedDedupKeys.has(dk)) {
                    missingKeysSet.add(row.key);
                }
            }
            if (missingKeysSet.size > 0) {
                try {
                    const embeddingStr = `[${embeddingArray.join(',')}]`;
                    const missingKeys = [...missingKeysSet];
                    const recParams = [embeddingStr];
                    let recSql = `
                        SELECT key, project, value, kind, created_at, updated_at, (embedding <=> $1::vector) as distance, 'global' as source
                        FROM ide_agent_nuggets
                        WHERE 1=1
                    `;
                    if (targetProject) {
                        recParams.push(targetProject);
                        recSql += ` AND (project = $${recParams.length} OR project IS NULL)`;
                    } else {
                        recSql += ` AND project IS NULL`;
                    }
                    recParams.push(missingKeys);
                    recSql += ` AND key = ANY($${recParams.length})`;
                    if (Array.isArray(kinds) && kinds.length > 0) {
                        recParams.push(kinds);
                        recSql += ` AND kind = ANY($${recParams.length})`;
                    }
                    const recRes = await pgClient.query(recSql, recParams);
                    if (Array.isArray(recRes?.rows)) {
                        for (const row of recRes.rows) {
                            if (!missingKeysSet.has(row.key)) continue;
                            if (isTombstonedNugget(row, pendingTombstones)) continue;
                            const distVal = row.distance === null || row.distance === undefined ? Infinity : Number(row.distance);
                            combinedResults.push({ ...row, distance: Number.isFinite(distVal) ? distVal : Infinity });
                        }
                    }
                } catch {
                    // Best-effort revision reconciliation: keep already-fetched candidates
                }
            }
        }
    } finally {
        if (pgClient) {
            pgClient.release();
            pgClient = null;
        }
    }

    // 4. Resolve authoritative version per (kind, scope, key) BEFORE semantic cutoff & final ranking
    const deduped = new Map();
    for (const r of combinedResults) {
        if (isTombstonedNugget(r, pendingTombstones)) continue;
        const dk = nuggetDedupKey(r, targetProject);
        const prev = deduped.get(dk);
        deduped.set(dk, pickAuthoritativeNugget(prev, r));
    }

    let candidates = [...deduped.values()];
    // Apply project-over-global shadowing by key when kinds is not restricted away from 'project'
    const allowProjectShadowing = !Array.isArray(kinds) || kinds.length === 0 || kinds.includes('project');
    if (allowProjectShadowing && targetProject) {
        const projectShadowKeys = new Set();
        for (const r of candidates) {
            if ((r.kind || 'project') === 'project' && r.project === targetProject) {
                projectShadowKeys.add(r.key);
            }
        }
        if (projectShadowKeys.size > 0) {
            candidates = candidates.filter((r) => {
                if ((r.kind || 'project') === 'project' && r.project === targetProject) return true;
                return !projectShadowKeys.has(r.key);
            });
        }
    }

    combinedResults = candidates
        .filter((r) => r.distance !== null && r.distance !== undefined && Number.isFinite(Number(r.distance)))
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
    assertValidExplicitProject(project);
    assertValidExplicitProject(active_project);
    if (!key) throw new McpError(ErrorCode.InvalidParams, "Missing key");

    const mode = getStorageMode();
    const isExplicitGlobal = project !== undefined ? project === null : active_project === null;
    const explicitProject = project || active_project || null;
    const targetProject = isExplicitGlobal ? null : (explicitProject || detectCurrentProject() || 'default');
    let deletedSqlite = false;
    let deletedPg = false;
    let pgError = null;

    const sqliteLookupProject = targetProject || detectCurrentProject() || 'default';
    const localDb = sqliteLookupProject ? await getProjectDb(sqliteLookupProject) : null;
    const isEphemeralDefaultPool = _pool === pool && /^(test_|smoke_)/i.test(String(targetProject || sqliteLookupProject || ''));
    const shouldDeletePg = !isEphemeralDefaultPool && (mode === 'postgres' || isPgEnvConfigured() || _pool !== pool);

    // Serialize deletion on the same DB sync lock as push/pull/remember, bump forget generation, and persist tombstone until acknowledged
    await withDbSyncLock(localDb, sqliteLookupProject, async () => {
        bumpNuggetForgetGen(localDb, targetProject, key);
        if (localDb) {
            const res = targetProject
                ? localDb.prepare(`DELETE FROM ide_agent_nuggets WHERE key = ? AND project = ?`).run(key, targetProject)
                : localDb.prepare(`DELETE FROM ide_agent_nuggets WHERE key = ? AND project IS NULL`).run(key);
            if (res.changes > 0) {
                deletedSqlite = true;
            }
            if (shouldDeletePg) {
                try {
                    localDb.prepare(`
                        INSERT INTO ide_agent_nugget_tombstones (key, project, deleted_at)
                        VALUES (?, ?, CURRENT_TIMESTAMP)
                        ON CONFLICT (COALESCE(project, ''), key) DO UPDATE SET deleted_at = CURRENT_TIMESTAMP
                    `).run(key, targetProject);
                } catch {}
            }
        }

        if (shouldDeletePg) {
            try {
                const res = targetProject
                    ? await _pool.query(`DELETE FROM ide_agent_nuggets WHERE key = $1 AND project = $2 RETURNING key`, [key, targetProject])
                    : await _pool.query(`DELETE FROM ide_agent_nuggets WHERE key = $1 AND project IS NULL RETURNING key`, [key]);
                if (res && res.rowCount > 0) {
                    deletedPg = true;
                }
                clearNuggetTombstone(localDb, key, targetProject);
            } catch (err) {
                pgError = err?.message || String(err);
            }
        }
    });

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
    assertValidExplicitProject(project);
    assertValidExplicitProject(active_project);
    const mode = getStorageMode();
    const targetProject = resolveDefaultNuggetProject(project, active_project);
    let combinedResults = [];
    let pgError = null;
    let localDb = null;
    let pendingTombstones = new Set();

    if (targetProject) {
        try {
            localDb = await getProjectDb(targetProject);
            pendingTombstones = loadPendingNuggetTombstones(localDb, targetProject);
        } catch {}
    }

    // 1. Fetch from Postgres (scoped by project + global NULL rows; never leak other projects or tombstoned rows)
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
                for (const row of res.rows) {
                    if (isTombstonedNugget(row, pendingTombstones)) continue;
                    combinedResults.push(row);
                }
            }
        } catch (err) {
            pgError = err?.message || String(err);
        } finally {
            if (client) client.release();
        }
    }

    // 2. Fetch from Local SQLite (scoped to project + global NULL rows; includes all valid kinds in sqlite mode or on PG outage)
    if (localDb && shouldQueryLocalSqlite(targetProject, kinds, Boolean(pgError), mode)) {
        try {
            let sql = `SELECT key, project, value, kind, created_at, updated_at, pg_synced, 'sqlite:' || ? as source FROM ide_agent_nuggets WHERE (project = ? OR project IS NULL)`;
            const params = [targetProject, targetProject];

            if (Array.isArray(kinds) && kinds.length > 0) {
                const placeholders = kinds.map(() => '?').join(',');
                sql += ` AND kind IN (${placeholders})`;
                params.push(...kinds);
            }

            sql += ` ORDER BY updated_at DESC`;

            const stmt = localDb.prepare(sql);
            const localRows = stmt.all(...params).filter((r) => !isTombstonedNugget(r, pendingTombstones));
            combinedResults.push(...localRows);
        } catch (e) {
            console.error(`[krusch-context-mcp] Local SQLite nuggetList warning (${targetProject}):`, e.message);
        }
    }

    // 3. Deduplicate by (scope, key) picking authoritative revision and sort chronologically as UTC
    const deduped = new Map();
    for (const r of combinedResults) {
        if (isTombstonedNugget(r, pendingTombstones)) continue;
        const dk = nuggetDedupKey(r, targetProject);
        const prev = deduped.get(dk);
        deduped.set(dk, pickAuthoritativeNugget(prev, r));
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
