import { pool } from '../db/pool.js';
import { getEmbedding } from './embedding-helper.js';
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import {
    getProjectDb,
    cosineSimilarity,
    getParsedEmbedding,
    pushProjectMemory,
    parseUtcTimestamp,
    withDbSyncLock,
    withGlobalNuggetLock,
    withTransaction,
    nextGlobalNuggetOpGen,
    nextGlobalNuggetOpTs,
    getGlobalNuggetAckOp,
    parsePgTimestampMicros,
    recordGlobalNuggetAckOpWithStatus,
    extractPgUpdatedAtText,
    recordPendingGlobalNuggetAck,
    reconcilePendingGlobalNuggetAcks
} from './sqlite-engine.js';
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

function shouldQueryLocalSqlite(targetProject, kinds) {
    if (!targetProject) return false;
    if (!Array.isArray(kinds) || kinds.length === 0) return true;
    return kinds.some((k) => VALID_KINDS.has(k));
}

function isSqliteDbOpen(db) {
    if (!db) return false;
    if (typeof db.isOpen === 'boolean') return db.isOpen;
    return true;
}

async function ensureOpenProjectDb(existingDb, projectName, options = {}) {
    if (!projectName) return null;
    if (existingDb && isSqliteDbOpen(existingDb)) return existingDb;
    try {
        return await getProjectDb(projectName, options);
    } catch {
        return null;
    }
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

function clearNuggetTombstone(localDb, key, scopeProject, expected = null) {
    if (!localDb) return;
    try {
        const hasExpected = expected && (
            (expected.rowid !== undefined && expected.rowid !== null) ||
            expected.deletedAt !== undefined ||
            expected.opGen !== undefined
        );
        const clauses = ['key = ?'];
        const params = [key];
        if (scopeProject) {
            clauses.push('project = ?');
            params.push(scopeProject);
        } else {
            clauses.push('project IS NULL');
        }
        if (hasExpected) {
            if (expected.rowid !== undefined && expected.rowid !== null) {
                clauses.push('rowid = ?');
                params.push(expected.rowid);
            }
            if (expected.deletedAt !== undefined) {
                clauses.push("COALESCE(deleted_at, '') = COALESCE(?, '')");
                params.push(expected.deletedAt ?? null);
            }
            if (expected.opGen !== undefined) {
                clauses.push('COALESCE(op_gen, 0) = ?');
                params.push(Number(expected.opGen ?? 0));
            }
        }
        localDb.prepare(`DELETE FROM ide_agent_nugget_tombstones WHERE ${clauses.join(' AND ')}`).run(...params);
    } catch {}
}

// Per-handle monotonic deletion generation counter keyed by `${scope ?? '__global__'}::${key}`
// plus a process-wide counter for global (project IS NULL) nuggets across separate project DBs,
// so an in-flight PG nuggetRemember cannot undo a concurrent nuggetForget that ran during its await.
const _nuggetForgetGenByDb = new WeakMap();
const _nuggetForgetGenFallback = new Map();
const _globalNuggetForgetGen = new Map();

function _nuggetGenKey(scopeProject, key) {
    return `${scopeProject !== null && scopeProject !== undefined ? scopeProject : '__global__'}::${key}`;
}

function getNuggetForgetGen(localDb, scopeProject, key) {
    if (scopeProject === null || scopeProject === undefined) {
        return _globalNuggetForgetGen.get(key) || 0;
    }
    const gk = _nuggetGenKey(scopeProject, key);
    if (localDb && typeof localDb === 'object') {
        return _nuggetForgetGenByDb.get(localDb)?.get(gk) || 0;
    }
    return _nuggetForgetGenFallback.get(gk) || 0;
}

function bumpNuggetForgetGen(localDb, scopeProject, key) {
    if (scopeProject === null || scopeProject === undefined) {
        _globalNuggetForgetGen.set(key, (_globalNuggetForgetGen.get(key) || 0) + 1);
        return;
    }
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
            ? (localDb.prepare(`SELECT rowid AS _rowid, deleted_at, COALESCE(op_gen, 0) AS op_gen FROM ide_agent_nugget_tombstones WHERE key = ? AND project = ? LIMIT 1`).get(key, scopeProject) || null)
            : (localDb.prepare(`SELECT rowid AS _rowid, deleted_at, COALESCE(op_gen, 0) AS op_gen FROM ide_agent_nugget_tombstones WHERE key = ? AND project IS NULL LIMIT 1`).get(key) || null);
    } catch {
        return null;
    }
}

function hasNewerNuggetTombstone(localDb, key, scopeProject, preTombstone, { opGen = 0, hadInitialSnapshot = true } = {}) {
    const curr = readNuggetTombstoneSnapshot(localDb, key, scopeProject);
    if (!curr) return false;
    if (preTombstone) {
        return (
            curr._rowid !== preTombstone._rowid ||
            curr.deleted_at !== preTombstone.deleted_at ||
            Number(curr.op_gen || 0) !== Number(preTombstone.op_gen || 0)
        );
    }
    // When initial SQLite opens failed, preTombstone was unavailable; only treat a global tombstone
    // as concurrent if its durable op_gen is strictly newer than this remember's opGen.
    if (!hadInitialSnapshot && (scopeProject === null || scopeProject === undefined) && opGen > 0) {
        const currGen = Number(curr.op_gen || 0);
        if (currGen <= 0) return true;
        return currGen > opGen;
    }
    return true;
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

function nuggetIdentityKey(row) {
    if (row?.project !== null && row?.project !== undefined && row?.project !== '') {
        return `${row.project}::${row.key}`;
    }
    return `__global__::${row.key}`;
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
                withTransaction(localDb, () => {
                    const preTomb = readNuggetTombstoneSnapshot(localDb, key, targetProject);
                    localDb.prepare(`
                        INSERT INTO ide_agent_nuggets (key, project, value, kind, embedding, created_at, updated_at, pg_synced)
                        VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 0)
                        ON CONFLICT (COALESCE(project, ''), key) DO UPDATE
                        SET project = excluded.project, value = excluded.value, kind = excluded.kind, embedding = excluded.embedding, updated_at = CURRENT_TIMESTAMP, pg_synced = 0
                    `).run(key, targetProject, resolvedValue, kind, embeddingStr);
                    if (preTomb) {
                        clearNuggetTombstone(localDb, key, targetProject, {
                            rowid: preTomb._rowid,
                            deletedAt: preTomb.deleted_at ?? null,
                            opGen: Number(preTomb.op_gen ?? 0)
                        });
                    }
                });
            });
            
            // Asynchronous write-behind (Compute Cache -> Object Storage)
            pushProjectMemory(targetProject, localDb, _pool).catch(e =>
                console.error(`[nuggets-engine] Async push failed for ${targetProject}:`, e)
            );

            return { content: [{ type: "text", text: `[krusch-context] 🧠 Nugget remembered natively in SQLite (.agent/context.db) for project '${targetProject}': '${key}'` }] };
        }
    }

    // Acquire dbSyncLock BEFORE borrowing a PG client so lock order is strictly dbSyncLock -> pgClient
    // across nuggetRemember, nuggetForget, and pushProjectMemory (prevents deadlock, recovery-vs-tombstone
    // races, and concurrent-forget resurrection).
    const fallbackProject = targetProject || defaultProject;
    const lockProject = cacheProject || fallbackProject;
    let initialDb = null;
    if (lockProject) {
        try {
            initialDb = await getProjectDb(lockProject);
        } catch {}
    }

    const runLockedRemember = async (snapDb) => {
        if (snapDb && !isSqliteDbOpen(snapDb)) {
            return { __retryHandleClosed: true };
        }
        // Snapshot local cache row, tombstone, and forget generation inside locks BEFORE the PG upsert
        // so pre-existing outage edits/tombstones are cleared on recovery while concurrent edits or forgets survive.
        let localDb = snapDb;
        let preSnapshot = null;
        let preTombstone = null;
        let forgetGenBefore = getNuggetForgetGen(snapDb, pgProject, key);
        if (pgProject === null) {
            try { reconcilePendingGlobalNuggetAcks(snapDb); } catch {}
        }
        const opGen = pgProject === null ? nextGlobalNuggetOpGen(snapDb) : 0;
        const opTs = pgProject === null ? nextGlobalNuggetOpTs(key, snapDb, { skipReconcile: true }) : new Date().toISOString();
        const hadInitialLocalSnapshot = Boolean(cacheProject && localDb && isSqliteDbOpen(localDb));
        if (hadInitialLocalSnapshot) {
            try {
                preSnapshot = pgProject !== null
                    ? (localDb.prepare(
                        `SELECT value, kind, embedding, updated_at, pg_synced FROM ide_agent_nuggets WHERE key = ? AND project = ? LIMIT 1`
                    ).get(key, pgProject) || null)
                    : (localDb.prepare(
                        `SELECT value, kind, embedding, updated_at, pg_synced FROM ide_agent_nuggets WHERE key = ? AND project IS NULL LIMIT 1`
                    ).get(key) || null);
                preTombstone = readNuggetTombstoneSnapshot(localDb, key, pgProject);
            } catch {}
        }

        let client = null;
        let pgErr = null;
        let remoteUpdatedAt = null;
        try {
            client = await _pool.connect();
            try {
                let upsertRes;
                if (pgProject === null) {
                    try {
                        upsertRes = await client.query(`
                            INSERT INTO ide_agent_nuggets (project, key, value, kind, embedding, updated_at)
                            VALUES ($1, $2, $3, $4, $5::vector, GREATEST(CURRENT_TIMESTAMP, $6::timestamptz))
                            ON CONFLICT (COALESCE(project, ''), key) DO UPDATE
                            SET project = EXCLUDED.project,
                                value = EXCLUDED.value,
                                kind = EXCLUDED.kind,
                                embedding = EXCLUDED.embedding,
                                updated_at = GREATEST(CURRENT_TIMESTAMP, EXCLUDED.updated_at, COALESCE(ide_agent_nuggets.updated_at + interval '1 microsecond', '-infinity'::timestamptz))
                            RETURNING id, updated_at::text AS updated_at_text, updated_at
                        `, [pgProject, key, resolvedValue, kind, embeddingStr, opTs]);
                    } catch (tsColErr) {
                        if (tsColErr?.code !== '42703') throw tsColErr;
                        upsertRes = await client.query(`
                            INSERT INTO ide_agent_nuggets (project, key, value, kind, embedding)
                            VALUES ($1, $2, $3, $4, $5::vector)
                            ON CONFLICT (COALESCE(project, ''), key) DO UPDATE
                            SET project = EXCLUDED.project, value = EXCLUDED.value, kind = EXCLUDED.kind, embedding = EXCLUDED.embedding, updated_at = CURRENT_TIMESTAMP
                            RETURNING id
                        `, [pgProject, key, resolvedValue, kind, embeddingStr]);
                    }
                } else {
                    upsertRes = await client.query(`
                        INSERT INTO ide_agent_nuggets (project, key, value, kind, embedding)
                        VALUES ($1, $2, $3, $4, $5::vector)
                        ON CONFLICT (COALESCE(project, ''), key) DO UPDATE
                        SET project = EXCLUDED.project, value = EXCLUDED.value, kind = EXCLUDED.kind, embedding = EXCLUDED.embedding, updated_at = CURRENT_TIMESTAMP
                        RETURNING id
                    `, [pgProject, key, resolvedValue, kind, embeddingStr]);
                }
                remoteUpdatedAt = extractPgUpdatedAtText(upsertRes?.rows?.[0]);
            } catch (conflictErr) {
                if (conflictErr?.code !== '42P10') throw conflictErr;
                let legacyRes;
                if (pgProject === null) {
                    try {
                        legacyRes = await client.query(`
                            INSERT INTO ide_agent_nuggets (project, key, value, kind, embedding, updated_at)
                            VALUES ($1, $2, $3, $4, $5::vector, GREATEST(CURRENT_TIMESTAMP, $6::timestamptz))
                            ON CONFLICT (key) DO UPDATE
                            SET project = EXCLUDED.project,
                                value = EXCLUDED.value,
                                kind = EXCLUDED.kind,
                                embedding = EXCLUDED.embedding,
                                updated_at = GREATEST(CURRENT_TIMESTAMP, EXCLUDED.updated_at, COALESCE(ide_agent_nuggets.updated_at + interval '1 microsecond', '-infinity'::timestamptz))
                            WHERE ide_agent_nuggets.project IS NOT DISTINCT FROM EXCLUDED.project
                            RETURNING id, updated_at::text AS updated_at_text, updated_at
                        `, [pgProject, key, resolvedValue, kind, embeddingStr, opTs]);
                    } catch (tsColErr) {
                        if (tsColErr?.code !== '42703') throw tsColErr;
                        legacyRes = await client.query(`
                            INSERT INTO ide_agent_nuggets (project, key, value, kind, embedding)
                            VALUES ($1, $2, $3, $4, $5::vector)
                            ON CONFLICT (key) DO UPDATE
                            SET project = EXCLUDED.project, value = EXCLUDED.value, kind = EXCLUDED.kind, embedding = EXCLUDED.embedding, updated_at = CURRENT_TIMESTAMP
                            WHERE ide_agent_nuggets.project IS NOT DISTINCT FROM EXCLUDED.project
                            RETURNING id
                        `, [pgProject, key, resolvedValue, kind, embeddingStr]);
                    }
                } else {
                    legacyRes = await client.query(`
                        INSERT INTO ide_agent_nuggets (project, key, value, kind, embedding)
                        VALUES ($1, $2, $3, $4, $5::vector)
                        ON CONFLICT (key) DO UPDATE
                        SET project = EXCLUDED.project, value = EXCLUDED.value, kind = EXCLUDED.kind, embedding = EXCLUDED.embedding, updated_at = CURRENT_TIMESTAMP
                        WHERE ide_agent_nuggets.project IS NOT DISTINCT FROM EXCLUDED.project
                        RETURNING id
                    `, [pgProject, key, resolvedValue, kind, embeddingStr]);
                }
                if (!legacyRes || (legacyRes.rowCount === 0 && (!Array.isArray(legacyRes.rows) || legacyRes.rows.length === 0))) {
                    const dupErr = new Error(`Nugget key '${key}' collides with another project on legacy global UNIQUE(key) constraint; run db/migrate_v21_sync_parity.sql.`);
                    dupErr.code = '23505';
                    throw dupErr;
                }
                remoteUpdatedAt = extractPgUpdatedAtText(legacyRes?.rows?.[0]);
            }
        } catch (err) {
            pgErr = err;
        } finally {
            // Release PG client strictly BEFORE any ensureOpenProjectDb reopen
            if (client) {
                client.release();
                client = null;
            }
        }

        if (!pgErr) {
            let globalAckWarning = null;
            let ackSuperseded = false;
            if (pgProject === null) {
                const ackRes = recordGlobalNuggetAckOpWithStatus(key, 'remember', opGen, opTs, remoteUpdatedAt, snapDb);
                if (!ackRes?.persisted) {
                    const ackTargetDb = (snapDb && isSqliteDbOpen(snapDb))
                        ? snapDb
                        : await ensureOpenProjectDb(localDb, cacheProject, { hydrate: false });
                    const pend = recordPendingGlobalNuggetAck(key, 'remember', opGen, opTs, remoteUpdatedAt, ackTargetDb);
                    if (ackRes?.ambiguous) {
                        globalAckWarning = 'provisional_order_ambiguous';
                    } else if (!pend?.saved) {
                        globalAckWarning = 'global_ledger_ack_failed';
                    }
                } else if (ackRes?.superseded) {
                    ackSuperseded = true;
                    globalAckWarning = 'global_ledger_ack_superseded';
                }
            }
            const targetPgSynced = globalAckWarning ? 0 : 1;
            // Refresh local SQLite cache using non-hydrating reopen inside withDbSyncLock
            // to prevent AB-BA deadlocks and self-deadlock on cached closed handles.
            // Skip cache repopulation when the remember was conclusively superseded by a newer ledger op.
            if (cacheProject && !ackSuperseded) {
                try {
                    localDb = await ensureOpenProjectDb(localDb, cacheProject, { hydrate: false });
                    if (localDb && isSqliteDbOpen(localDb)) {
                        withTransaction(localDb, () => {
                            const genChanged =
                                getNuggetForgetGen(snapDb, pgProject, key) !== forgetGenBefore ||
                                (pgProject !== null && localDb !== snapDb && getNuggetForgetGen(localDb, pgProject, key) !== 0);
                            const forgottenConcurrently =
                                genChanged ||
                                hasNewerNuggetTombstone(localDb, key, pgProject, preTombstone, { opGen, hadInitialSnapshot: hadInitialLocalSnapshot });
                            if (!forgottenConcurrently) {
                                let tombToClear = preTombstone;
                                if (!tombToClear && !hadInitialLocalSnapshot && pgProject === null && opGen > 0) {
                                    const currTomb = readNuggetTombstoneSnapshot(localDb, key, pgProject);
                                    if (currTomb && Number(currTomb.op_gen || 0) > 0 && Number(currTomb.op_gen || 0) <= opGen) {
                                        tombToClear = currTomb;
                                    }
                                }
                                if (preSnapshot) {
                                    localDb.prepare(`
                                        INSERT INTO ide_agent_nuggets (key, project, value, kind, embedding, created_at, updated_at, pg_synced, op_gen)
                                        VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?, ?, ?)
                                        ON CONFLICT (COALESCE(project, ''), key) DO UPDATE
                                        SET project = excluded.project,
                                            value = excluded.value,
                                            kind = excluded.kind,
                                            embedding = excluded.embedding,
                                            updated_at = excluded.updated_at,
                                            pg_synced = excluded.pg_synced,
                                            op_gen = excluded.op_gen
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
                                        opTs,
                                        targetPgSynced,
                                        opGen,
                                        preSnapshot.value,
                                        preSnapshot.kind,
                                        preSnapshot.embedding ?? null,
                                        preSnapshot.updated_at ?? null,
                                        Number(preSnapshot.pg_synced ?? 0)
                                    );
                                } else {
                                    localDb.prepare(`
                                        INSERT INTO ide_agent_nuggets (key, project, value, kind, embedding, created_at, updated_at, pg_synced, op_gen)
                                        VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?, ?, ?)
                                        ON CONFLICT (COALESCE(project, ''), key) DO UPDATE
                                        SET project = excluded.project,
                                            value = excluded.value,
                                            kind = excluded.kind,
                                            embedding = excluded.embedding,
                                            updated_at = excluded.updated_at,
                                            pg_synced = excluded.pg_synced,
                                            op_gen = excluded.op_gen
                                        WHERE COALESCE(ide_agent_nuggets.pg_synced, 0) = 1
                                    `).run(key, pgProject, resolvedValue, kind, embeddingStr, opTs, targetPgSynced, opGen);
                                }
                                if (tombToClear) {
                                    clearNuggetTombstone(localDb, key, pgProject, {
                                        rowid: tombToClear._rowid,
                                        deletedAt: tombToClear.deleted_at ?? null,
                                        opGen: Number(tombToClear.op_gen ?? 0)
                                    });
                                }
                            }
                        });
                    }
                } catch (cacheErr) {
                    console.warn(`[nuggets-engine] Local cache refresh skipped for '${pgProject ?? 'global'}/${key}': ${cacheErr?.message || cacheErr}`);
                }
            } else if (cacheProject && ackSuperseded) {
                try {
                    localDb = await ensureOpenProjectDb(localDb, cacheProject, { hydrate: false });
                    if (localDb && isSqliteDbOpen(localDb)) {
                        withTransaction(localDb, () => {
                            const winningAck = getGlobalNuggetAckOp(key, localDb);
                            if (!winningAck) return;
                            const localRow = localDb.prepare(
                                `SELECT value, kind, embedding, updated_at, COALESCE(op_gen, 0) AS op_gen, COALESCE(pg_synced, 0) AS pg_synced FROM ide_agent_nuggets WHERE key = ? AND project IS NULL LIMIT 1`
                            ).get(key);
                            if (!localRow || Number(localRow.pg_synced) !== 0) return;
                            const localGen = Number(localRow.op_gen || 0);
                            let isDemonstrablySuperseded = false;
                            if (!winningAck.provisional && localGen > 0 && localGen < winningAck.gen) {
                                isDemonstrablySuperseded = true;
                            } else if (winningAck.provisional && winningAck.gen > 0 && localGen > 0 && localGen <= winningAck.gen) {
                                isDemonstrablySuperseded = true;
                            } else if (localGen < 0) {
                                const localUs = localRow.updated_at ? parsePgTimestampMicros(localRow.updated_at) : null;
                                const winOpUs = winningAck.opTs ? (parsePgTimestampMicros(winningAck.opTs) ?? 0n) : 0n;
                                const winRemUs = winningAck.remoteUpdatedAt ? (parsePgTimestampMicros(winningAck.remoteUpdatedAt) ?? 0n) : 0n;
                                const winUs = winOpUs > winRemUs ? winOpUs : winRemUs;
                                if (localUs !== null && localUs > 0n && winUs > 0n && localUs < winUs) {
                                    isDemonstrablySuperseded = true;
                                }
                            }
                            if (isDemonstrablySuperseded) {
                                localDb.prepare(`
                                    DELETE FROM ide_agent_nuggets
                                    WHERE key = ? AND project IS NULL AND pg_synced = 0
                                      AND value = ? AND kind = ?
                                      AND COALESCE(embedding, '') = COALESCE(?, '')
                                      AND COALESCE(updated_at, '') = COALESCE(?, '')
                                      AND COALESCE(op_gen, 0) = ?
                                `).run(
                                    key,
                                    localRow.value,
                                    localRow.kind,
                                    localRow.embedding ?? null,
                                    localRow.updated_at ?? null,
                                    localGen
                                );
                            }
                        });
                    }
                } catch {}
            }
            if (globalAckWarning) {
                return {
                    content: [{
                        type: "text",
                        text: `[krusch-context] ⚠️ Global Nugget remembered (Postgres), but durable ack could not be persisted (${globalAckWarning}): '${key}'`
                    }]
                };
            }
            return {
                content: [{
                    type: "text",
                    text: pgProject
                        ? `[krusch-context] 🧠 Nugget remembered (Postgres) for project '${pgProject}': '${key}'`
                        : `[krusch-context] 🧠 Global Nugget remembered (Postgres): '${key}'`
                }]
            };
        }

        if (isPermanentPgError(pgErr)) {
            throw pgErr;
        }

        console.warn(`[nuggets-engine] PostgreSQL unavailable for nugget '${key}': ${pgErr?.message || pgErr}`);
        localDb = await ensureOpenProjectDb(localDb, fallbackProject, { hydrate: false });
        if (localDb && isSqliteDbOpen(localDb)) {
            // Preserve global NULL scope for user/agent nuggets; never coerce them into fallbackProject
            const wroteFallback = withTransaction(localDb, () => {
                const genChanged =
                    getNuggetForgetGen(snapDb, pgProject, key) !== forgetGenBefore ||
                    (pgProject !== null && localDb !== snapDb && getNuggetForgetGen(localDb, pgProject, key) !== 0);
                const forgottenConcurrently =
                    genChanged ||
                    hasNewerNuggetTombstone(localDb, key, pgProject, preTombstone, { opGen, hadInitialSnapshot: hadInitialLocalSnapshot });
                if (forgottenConcurrently) {
                    return false;
                }
                let tombToClear = preTombstone;
                if (!tombToClear && !hadInitialLocalSnapshot && pgProject === null && opGen > 0) {
                    const currTomb = readNuggetTombstoneSnapshot(localDb, key, pgProject);
                    if (currTomb && Number(currTomb.op_gen || 0) > 0 && Number(currTomb.op_gen || 0) <= opGen) {
                        tombToClear = currTomb;
                    }
                }
                localDb.prepare(`
                    INSERT INTO ide_agent_nuggets (key, project, value, kind, embedding, created_at, updated_at, pg_synced, op_gen)
                    VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?, 0, ?)
                    ON CONFLICT (COALESCE(project, ''), key) DO UPDATE
                    SET project = excluded.project, value = excluded.value, kind = excluded.kind, embedding = excluded.embedding, updated_at = excluded.updated_at, pg_synced = 0, op_gen = excluded.op_gen
                `).run(key, pgProject, resolvedValue, kind, embeddingStr, opTs, opGen);
                if (tombToClear) {
                    clearNuggetTombstone(localDb, key, pgProject, {
                        rowid: tombToClear._rowid,
                        deletedAt: tombToClear.deleted_at ?? null,
                        opGen: Number(tombToClear.op_gen ?? 0)
                    });
                }
                return true;
            });
            if (wroteFallback) {
                return { content: [{ type: "text", text: `[krusch-context] 🧠 Nugget remembered natively in SQLite (.agent/context.db) [PG fallback]: '${key}'` }] };
            }
            return { content: [{ type: "text", text: `[krusch-context] ⚠️ Nugget '${key}' fallback write skipped because a concurrent forget superseded it.` }] };
        }
        throw pgErr;
    };

    let candidateDb = initialDb;
    for (let attempt = 0; attempt < 4; attempt++) {
        const res = await withDbSyncLock(candidateDb, lockProject, async () => {
            const snapDb = await ensureOpenProjectDb(candidateDb, lockProject, { hydrate: false });
            const runWithGlobal = pgProject === null
                ? () => withGlobalNuggetLock(() => runLockedRemember(snapDb))
                : () => runLockedRemember(snapDb);
            if (snapDb && snapDb !== candidateDb) {
                return withDbSyncLock(snapDb, lockProject, runWithGlobal);
            }
            return runWithGlobal();
        });
        if (!res?.__retryHandleClosed) {
            return res;
        }
        // Handle was closed while queued; reopen outside all locks and retry strictly in dbSyncLock -> globalNuggetLock order.
        candidateDb = await ensureOpenProjectDb(null, lockProject, { hydrate: false });
    }
    return withDbSyncLock(candidateDb, lockProject, () => {
        const safeDb = candidateDb && isSqliteDbOpen(candidateDb) ? candidateDb : null;
        return pgProject === null
            ? withGlobalNuggetLock(() => runLockedRemember(safeDb))
            : runLockedRemember(safeDb);
    });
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

    const hasKindsFilter = Array.isArray(kinds) && kinds.length > 0;
    const allowProjectShadowing = !hasKindsFilter || kinds.includes('project');
    const pgReturnedIdentityKeys = new Set();
    const pgReturnedProjShadowKeys = new Set();
    const pgReconciledIdentityKeys = new Set();
    const queriedMissingKeys = new Set();
    let pgMainQuerySucceeded = false;
    let pgRecQuerySucceeded = false;

    const tombstonedProjKeys = [];
    const tombstonedGlobalKeys = [];
    for (const tk of pendingTombstones) {
        const sepIdx = tk.indexOf('::');
        if (sepIdx === -1) continue;
        const tScope = tk.slice(0, sepIdx);
        const tKey = tk.slice(sepIdx + 2);
        if (tScope === '__global__') {
            tombstonedGlobalKeys.push(tKey);
        } else if (targetProject && tScope === targetProject) {
            tombstonedProjKeys.push(tKey);
        }
    }

    // 2. Fetch from Postgres (scoped by project + global NULL rows; exclude pending tombstones in SQL and paginate if needed)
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
                    const projParamIdx = params.length;
                    sql += ` AND (project = $${projParamIdx} OR project IS NULL)`;
                    if (tombstonedProjKeys.length > 0) {
                        params.push(tombstonedProjKeys);
                        sql += ` AND NOT (project IS NOT DISTINCT FROM $${projParamIdx} AND key = ANY($${params.length}))`;
                    }
                } else {
                    sql += ` AND project IS NULL`;
                }

                if (tombstonedGlobalKeys.length > 0) {
                    params.push(tombstonedGlobalKeys);
                    sql += ` AND NOT (project IS NULL AND key = ANY($${params.length}))`;
                }

                if (hasKindsFilter) {
                    params.push(kinds);
                    sql += ` AND kind = ANY($${params.length})`;
                }

                let offset = 0;
                const eligiblePgRows = [];
                const seenPgRawKeys = new Set();
                const MAX_PAGES = 10;
                for (let page = 0; page < MAX_PAGES; page++) {
                    if (!pgClient) {
                        pgClient = await _pool.connect();
                    }
                    const pageParams = [...params, fetchLimit];
                    let pageSql = `${sql} ORDER BY embedding <=> $1::vector LIMIT $${pageParams.length}`;
                    if (offset > 0) {
                        pageParams.push(offset);
                        pageSql += ` OFFSET $${pageParams.length}`;
                    }
                    const res = await pgClient.query(pageSql, pageParams);
                    const rows = Array.isArray(res?.rows) ? res.rows : [];
                    pgMainQuerySucceeded = true;
                    if (rows.length === 0) break;

                    // Refresh scoped pending tombstones before deciding whether enough eligible candidates exist
                    if (targetProject) {
                        if (!isSqliteDbOpen(localDb)) {
                            pgClient.release();
                            pgClient = null;
                            localDb = await ensureOpenProjectDb(localDb, targetProject);
                        }
                        if (localDb) {
                            pendingTombstones = loadPendingNuggetTombstones(localDb, targetProject);
                        }
                    }

                    let newRawRows = 0;
                    let pageTombstoned = 0;
                    for (const row of rows) {
                        const rawSig = `${row.project ?? '__global__'}::${row.key}::${row.updated_at ?? ''}::${row.value ?? ''}`;
                        if (!seenPgRawKeys.has(rawSig)) {
                            seenPgRawKeys.add(rawSig);
                            newRawRows += 1;
                        }
                        if (isTombstonedNugget(row, pendingTombstones)) {
                            pageTombstoned += 1;
                            continue;
                        }
                        eligiblePgRows.push(row);
                    }

                    let survivingEligibleCount = 0;
                    for (const row of eligiblePgRows) {
                        if (!isTombstonedNugget(row, pendingTombstones)) {
                            survivingEligibleCount += 1;
                        }
                    }
                    const hadTombstoneDrop = pageTombstoned > 0 || survivingEligibleCount < eligiblePgRows.length;
                    if (newRawRows === 0 || rows.length < fetchLimit || !hadTombstoneDrop || survivingEligibleCount >= safeLimit) {
                        break;
                    }
                    offset += rows.length;
                }

                for (const row of eligiblePgRows) {
                    if (isTombstonedNugget(row, pendingTombstones)) continue;
                    const idk = nuggetIdentityKey(row);
                    pgReturnedIdentityKeys.add(idk);
                    if (targetProject && row.project === targetProject) {
                        pgReturnedProjShadowKeys.add(row.key);
                    }
                    combinedResults.push(row);
                }
            } catch (err) {
                pgError = err?.message || String(err);
            }
        }

        // 3. Reopen handle if evicted/closed during PG awaits (releasing pgClient first to avoid 1-client pool deadlock),
        //    then fetch from Local SQLite (all valid kinds so kind changes & dirty global edits participate before authority resolution)
        if (targetProject && shouldQueryLocalSqlite(targetProject, kinds) && !isSqliteDbOpen(localDb)) {
            if (pgClient) {
                pgClient.release();
                pgClient = null;
            }
            localDb = await ensureOpenProjectDb(localDb, targetProject);
            if (localDb) {
                pendingTombstones = loadPendingNuggetTombstones(localDb, targetProject);
            }
        }
        if (localDb && shouldQueryLocalSqlite(targetProject, kinds)) {
            const sql = `SELECT key, project, value, kind, created_at, updated_at, pg_synced, embedding FROM ide_agent_nuggets WHERE (project = ? OR project IS NULL)`;
            const stmt = localDb.prepare(sql);
            localRows = stmt.all(targetProject).filter((r) => !isTombstonedNugget(r, pendingTombstones));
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

        // 3b. Reconcile authoritative PG revisions for:
        //  (a) local candidates outside the PG top-K semantic slice (also catches kind changes & remote deletions), and
        //  (b) any global candidate surviving into ranking whose project-scoped override wasn't in PG top-K (incl. unembedded).
        if (!pgError && pgMainQuerySucceeded) {
            const missingKeysSet = new Set();
            for (const row of localRows) {
                const idk = nuggetIdentityKey(row);
                if (!pgReturnedIdentityKeys.has(idk)) {
                    missingKeysSet.add(row.key);
                }
            }
            if (allowProjectShadowing && targetProject) {
                for (const r of combinedResults) {
                    if (r.project === null && !pgReturnedProjShadowKeys.has(r.key)) {
                        missingKeysSet.add(r.key);
                    }
                }
            }
            if (missingKeysSet.size > 0) {
                try {
                    if (!pgClient) {
                        pgClient = await _pool.connect();
                    }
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
                    const recRes = await pgClient.query(recSql, recParams);
                    pgRecQuerySucceeded = true;
                    for (const mk of missingKeys) {
                        queriedMissingKeys.add(mk);
                    }
                    if (Array.isArray(recRes?.rows)) {
                        for (const row of recRes.rows) {
                            if (!missingKeysSet.has(row.key)) continue;
                            const idk = nuggetIdentityKey(row);
                            pgReconciledIdentityKeys.add(idk);
                            if (targetProject && row.project === targetProject) {
                                pgReturnedProjShadowKeys.add(row.key);
                            }
                            if (isTombstonedNugget(row, pendingTombstones)) continue;
                            const distVal = row.distance === null || row.distance === undefined ? Infinity : Number(row.distance);
                            combinedResults.push({ ...row, distance: Number.isFinite(distVal) ? distVal : Infinity });
                        }
                    }
                } catch {
                    // Best-effort revision reconciliation: keep already-fetched candidates (no absence suppression)
                }
            }
        }
    } finally {
        if (pgClient) {
            pgClient.release();
            pgClient = null;
        }
    }

    // Reload pending tombstones AFTER remote PG awaits and immediately before final result resolution
    if (targetProject) {
        localDb = await ensureOpenProjectDb(localDb, targetProject);
        if (localDb) {
            pendingTombstones = loadPendingNuggetTombstones(localDb, targetProject);
        }
    }

    // 4. Suppress clean cached rows confirmed absent by a complete authoritative PG lookup, then
    //    resolve authoritative version per storage identity (scope, key) independent of kind.
    const deduped = new Map();
    for (const r of combinedResults) {
        if (isTombstonedNugget(r, pendingTombstones)) continue;
        const idk = nuggetIdentityKey(r);
        if (
            pgMainQuerySucceeded &&
            pgRecQuerySucceeded &&
            String(r.source || '').startsWith('sqlite:') &&
            Number(r.pg_synced ?? 1) === 1 &&
            queriedMissingKeys.has(r.key) &&
            !pgReturnedIdentityKeys.has(idk) &&
            !pgReconciledIdentityKeys.has(idk)
        ) {
            continue;
        }
        const prev = deduped.get(idk);
        deduped.set(idk, pickAuthoritativeNugget(prev, r));
    }

    let candidates = [...deduped.values()];
    // Apply project-over-global shadowing by key when kinds is not restricted away from 'project'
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

    // Apply kinds filter AFTER storage-identity authority resolution
    if (hasKindsFilter) {
        candidates = candidates.filter((r) => kinds.includes(r.kind));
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

    const sqliteLookupProject = targetProject || explicitProject || detectCurrentProject() || 'default';
    let initialDb = null;
    if (sqliteLookupProject) {
        try {
            initialDb = await getProjectDb(sqliteLookupProject);
        } catch {}
    }
    const isEphemeralDefaultPool = _pool === pool && /^(test_|smoke_)/i.test(String(targetProject || sqliteLookupProject || ''));
    const shouldDeletePg = !isEphemeralDefaultPool && (mode === 'postgres' || isPgEnvConfigured() || _pool !== pool);

    // Serialize deletion on DB sync lock (preserving order across replacement handles) and on the
    // process-wide global lock when deleting global (project IS NULL) nuggets, bump forget generation,
    // and persist tombstone until PG delete is acknowledged.
    let candidateDb = initialDb;
    const runForgetAttempt = async (activeDb) => {
        if (targetProject === null) {
            try { reconcilePendingGlobalNuggetAcks(activeDb); } catch {}
        }
        const opGen = targetProject === null ? nextGlobalNuggetOpGen(activeDb) : 0;
        const opTs = targetProject === null ? nextGlobalNuggetOpTs(key, activeDb, { skipReconcile: true }) : new Date().toISOString();
        bumpNuggetForgetGen(activeDb, targetProject, key);
        if (targetProject !== null && initialDb && activeDb !== initialDb) {
            bumpNuggetForgetGen(initialDb, targetProject, key);
        }
        if (activeDb && isSqliteDbOpen(activeDb)) {
            const res = targetProject
                ? activeDb.prepare(`DELETE FROM ide_agent_nuggets WHERE key = ? AND project = ?`).run(key, targetProject)
                : activeDb.prepare(`DELETE FROM ide_agent_nuggets WHERE key = ? AND project IS NULL`).run(key);
            if (res.changes > 0) {
                deletedSqlite = true;
            }
            if (shouldDeletePg) {
                try {
                    activeDb.prepare(`
                        INSERT INTO ide_agent_nugget_tombstones (key, project, deleted_at, op_gen)
                        VALUES (?, ?, ?, ?)
                        ON CONFLICT (COALESCE(project, ''), key) DO UPDATE SET deleted_at = excluded.deleted_at, op_gen = excluded.op_gen
                    `).run(key, targetProject, opTs, opGen);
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
                let ackPersisted = true;
                let ackAmbiguous = false;
                if (targetProject === null) {
                    const ackRes = recordGlobalNuggetAckOpWithStatus(key, 'forget', opGen, opTs, null, activeDb);
                    ackPersisted = Boolean(ackRes?.persisted);
                    ackAmbiguous = Boolean(ackRes?.ambiguous);
                    if (!ackPersisted) {
                        recordPendingGlobalNuggetAck(key, 'forget', opGen, opTs, null, activeDb);
                    }
                }
                if (ackPersisted) {
                    const postDeleteDb = await ensureOpenProjectDb(activeDb, sqliteLookupProject, { hydrate: false });
                    if (postDeleteDb && isSqliteDbOpen(postDeleteDb)) {
                        clearNuggetTombstone(postDeleteDb, key, targetProject, { deletedAt: opTs, opGen });
                    }
                } else {
                    pgError = pgError || (ackAmbiguous ? 'provisional_order_ambiguous' : 'global nugget ledger unavailable for durable forget acknowledgment');
                }
            } catch (err) {
                pgError = err?.message || String(err);
            }
        }
    };

    let finished = false;
    for (let attempt = 0; attempt < 4; attempt++) {
        const res = await withDbSyncLock(candidateDb, sqliteLookupProject, async () => {
            const activeDb = await ensureOpenProjectDb(candidateDb, sqliteLookupProject, { hydrate: false });
            const executeForget = async () => {
                // Re-verify handle liveness after waiting on globalNuggetLock or replacement dbSyncLock
                if (activeDb && !isSqliteDbOpen(activeDb)) {
                    return { __retryHandleClosed: true };
                }
                await runForgetAttempt(activeDb);
                return { __retryHandleClosed: false };
            };
            const runWithGlobal = targetProject === null ? () => withGlobalNuggetLock(executeForget) : executeForget;
            if (activeDb && activeDb !== candidateDb) {
                return withDbSyncLock(activeDb, sqliteLookupProject, runWithGlobal);
            }
            return runWithGlobal();
        });
        if (!res?.__retryHandleClosed) {
            finished = true;
            break;
        }
        // Handle was closed while queued; reopen outside all locks and retry strictly in dbSyncLock -> globalNuggetLock order.
        candidateDb = await ensureOpenProjectDb(null, sqliteLookupProject, { hydrate: false });
    }
    if (!finished) {
        await withDbSyncLock(candidateDb, sqliteLookupProject, () => {
            const safeDb = candidateDb && isSqliteDbOpen(candidateDb) ? candidateDb : null;
            return targetProject === null
                ? withGlobalNuggetLock(() => runForgetAttempt(safeDb))
                : runForgetAttempt(safeDb);
        });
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

    const hasKindsFilter = Array.isArray(kinds) && kinds.length > 0;
    const pgPresentIdentityKeys = new Set();
    let pgListSucceeded = false;

    // 1. Fetch from Postgres (all kinds for scoped project + global NULL rows so kind changes & remote deletions reconcile authoritatively)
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

            const sql = `
                SELECT key, project, value, kind, created_at, updated_at, 'global' as source
                FROM ide_agent_nuggets
                WHERE ${whereClauses.join(' AND ')}
                ORDER BY updated_at DESC
            `;
            const res = await client.query(sql, params);
            pgListSucceeded = true;
            if (Array.isArray(res?.rows)) {
                for (const row of res.rows) {
                    pgPresentIdentityKeys.add(nuggetIdentityKey(row));
                    combinedResults.push(row);
                }
            }
        } catch (err) {
            pgError = err?.message || String(err);
        } finally {
            if (client) client.release();
        }
    }

    // Reload pending tombstones AFTER remote PG await and immediately before final result resolution
    if (targetProject) {
        localDb = await ensureOpenProjectDb(localDb, targetProject);
        if (localDb) {
            pendingTombstones = loadPendingNuggetTombstones(localDb, targetProject);
        }
    }

    // 2. Fetch from Local SQLite (all valid kinds so dirty global edits & kind changes participate before authority resolution;
    //    suppress clean cached rows confirmed absent by a complete authoritative PG lookup)
    if (localDb && shouldQueryLocalSqlite(targetProject, kinds)) {
        try {
            const sql = `SELECT key, project, value, kind, created_at, updated_at, pg_synced, 'sqlite:' || ? as source FROM ide_agent_nuggets WHERE (project = ? OR project IS NULL) ORDER BY updated_at DESC`;
            const stmt = localDb.prepare(sql);
            const localRows = stmt.all(targetProject, targetProject).filter((r) => {
                if (isTombstonedNugget(r, pendingTombstones)) return false;
                if (pgListSucceeded && !pgError && Number(r.pg_synced ?? 1) === 1 && !pgPresentIdentityKeys.has(nuggetIdentityKey(r))) {
                    return false;
                }
                return true;
            });
            combinedResults.push(...localRows);
        } catch (e) {
            console.error(`[krusch-context-mcp] Local SQLite nuggetList warning (${targetProject}):`, e.message);
        }
    }

    // 3. Deduplicate by storage identity (scope, key) independent of kind, apply kinds filter, and sort chronologically as UTC
    const deduped = new Map();
    for (const r of combinedResults) {
        if (isTombstonedNugget(r, pendingTombstones)) continue;
        const idk = nuggetIdentityKey(r);
        const prev = deduped.get(idk);
        deduped.set(idk, pickAuthoritativeNugget(prev, r));
    }
    let resolvedResults = [...deduped.values()];
    if (hasKindsFilter) {
        resolvedResults = resolvedResults.filter((r) => kinds.includes(r.kind));
    }
    combinedResults = resolvedResults.sort((a, b) => toUtcMs(b.updated_at) - toUtcMs(a.updated_at));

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
