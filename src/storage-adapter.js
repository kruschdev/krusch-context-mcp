/**
 * @module storage-adapter
 * Unified storage adapter for krusch-context-mcp.
 * Provides dual-mode persistence:
 *  - SQLite-first default (.agent/context.db via node:sqlite) for zero-Docker, zero-Postgres instant setup.
 *  - PostgreSQL + pgvector as the optional durable/multi-project tier.
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync as NodeSqliteDriver } from 'node:sqlite';
import { pool, query } from '../db/pool.js';
import { detectCurrentProject, getWorktreeStatus } from './project-helper.js';
import {
    getProjectDb,
    cosineSimilarity as engineCosineSimilarity,
    getParsedEmbedding,
    ensureCanonicalSqliteSchema,
    resolveSqlitePathOverride,
    resolveFallbackAgentDir,
    assertSymlinkSafeDbPath,
    isHydraEnabled,
    getHydraClient,
    pushHydraProjectMemory,
    queryHydraProjectContext
} from './sqlite-engine.js';
import { importToolkitModule } from './text-utils.js';

export {
    isHydraEnabled,
    getHydraClient,
    pushHydraProjectMemory,
    queryHydraProjectContext
};

const sqliteToolkit = await importToolkitModule('@krusch/toolkit/sqlite', '../../../lib/sqlite.js', import.meta.url);
const openSqliteDb = typeof sqliteToolkit?.openSqliteDb === 'function' ? sqliteToolkit.openSqliteDb : null;

function openAdapterSqlite(dbPath) {
    if (typeof openSqliteDb === 'function') {
        return openSqliteDb(dbPath, {
            wal: true,
            busyTimeout: 5000,
            synchronous: 'NORMAL'
        }).db;
    }
    const db = new NodeSqliteDriver(dbPath);
    try {
        db.exec('PRAGMA busy_timeout = 5000;');
        db.exec('PRAGMA journal_mode = WAL;');
        db.exec('PRAGMA synchronous = NORMAL;');
        db.exec('PRAGMA foreign_keys = ON;');
        return db;
    } catch (err) {
        try { db.close(); } catch {}
        throw err;
    }
}

let activeStorageMode = null; // 'sqlite' | 'postgres'

const sqliteInstances = new Map();

function isAdapterReadOnlyOrPermError(err) {
    if (!err || typeof err !== 'object') return false;
    const code = typeof err.code === 'string' ? err.code.trim().toUpperCase() : '';
    if (code === 'EROFS' || code === 'EACCES' || code === 'EPERM' || code === 'SQLITE_READONLY' || code.startsWith('SQLITE_READONLY_')) {
        return true;
    }
    const primaryErrcode = Number.isInteger(err.errcode) ? err.errcode & 0xff : null;
    if (primaryErrcode === 3 || primaryErrcode === 8) return true;
    const msg = `${err.message || ''} ${err.errstr || ''}`;
    return /\b(read[- ]?only|permission denied|EACCES|EROFS)\b/i.test(msg);
}

export function getStorageMode() {
    if (activeStorageMode) return activeStorageMode;

    const envMode = (process.env.STORAGE_MODE || '').toLowerCase().trim();
    if (envMode === 'postgres') {
        activeStorageMode = 'postgres';
        return activeStorageMode;
    }

    // Default is strictly SQLite-first (zero-Docker default)
    activeStorageMode = 'sqlite';
    return activeStorageMode;
}

export function setStorageMode(mode) {
    if (mode !== 'sqlite' && mode !== 'postgres') {
        throw new Error(`Invalid storage mode: ${mode}`);
    }
    activeStorageMode = mode;
}

/**
 * Resolves or creates the local SQLite database for the given workspace directory,
 * honoring `SQLITE_PATH` when set and caching handles keyed by resolved database path.
 * @param {string} [workspaceDir]
 * @returns {NodeSqliteDriver}
 */
export function getSqliteDb(workspaceDir = process.cwd()) {
    const resolvedWorkspace = path.resolve(workspaceDir);
    const overridePath = resolveSqlitePathOverride();
    let dbPath = overridePath;

    let targetRoot = resolvedWorkspace;
    if (!dbPath) {
        // Search upwards for .git or .agent; fall back to workspaceDir itself (not process.cwd()).
        let current = resolvedWorkspace;
        let targetAgentDir = null;

        while (current !== path.dirname(current)) {
            if (fs.existsSync(path.join(current, '.git')) || fs.existsSync(path.join(current, '.agent'))) {
                targetRoot = current;
                targetAgentDir = path.join(current, '.agent');
                break;
            }
            current = path.dirname(current);
        }

        if (!targetAgentDir) {
            targetAgentDir = path.join(resolvedWorkspace, '.agent');
        }
        dbPath = path.join(targetAgentDir, 'context.db');
        assertSymlinkSafeDbPath(dbPath, targetRoot);
    }

    if (sqliteInstances.has(dbPath)) {
        return sqliteInstances.get(dbPath);
    }

    const openAndInitAdapter = (candidatePath, allowedRoot) => {
        const candidateAgentDir = path.dirname(candidatePath);
        if (!fs.existsSync(candidateAgentDir)) {
            fs.mkdirSync(candidateAgentDir, { recursive: true });
        }
        if (allowedRoot) {
            assertSymlinkSafeDbPath(candidatePath, allowedRoot);
        }
        const handle = openAdapterSqlite(candidatePath);
        try {
            ensureCanonicalSqliteSchema(handle);
            return handle;
        } catch (schemaErr) {
            try { handle.close(); } catch {}
            throw schemaErr;
        }
    };

    let db = null;
    try {
        db = openAndInitAdapter(dbPath, overridePath ? null : targetRoot);
    } catch (openErr) {
        if (overridePath || !isAdapterReadOnlyOrPermError(openErr)) {
            throw openErr;
        }
        const fallbackAgentDir = resolveFallbackAgentDir(path.basename(resolvedWorkspace));
        const fallbackDbPath = path.join(fallbackAgentDir, 'context.db');
        if (fallbackDbPath === dbPath) {
            throw openErr;
        }
        if (sqliteInstances.has(fallbackDbPath)) {
            return sqliteInstances.get(fallbackDbPath);
        }
        try {
            db = openAndInitAdapter(fallbackDbPath, path.dirname(fallbackAgentDir));
            dbPath = fallbackDbPath;
        } catch {
            throw openErr;
        }
    }

    sqliteInstances.set(dbPath, db);
    return db;
}

/**
 * Computes cosine similarity between two numerical vectors.
 */
export function cosineSimilarity(vecA, vecB) {
    return engineCosineSimilarity(vecA, vecB);
}

/**
 * Detects near-duplicate memories in SQLite or Postgres.
 * Returns match object if similarity >= threshold, null otherwise.
 */
export async function checkNearDuplicateMemory({ project, category, embedding, threshold = 0.85, _pool = pool }) {
    if (!embedding || (!Array.isArray(embedding) && !ArrayBuffer.isView(embedding))) return null;
    if (embedding.length === 0) return null;

    const vecArray = Array.from(embedding);
    if (!vecArray.every((v) => typeof v === 'number' && Number.isFinite(v))) return null;

    const mode = getStorageMode();
    let pgSucceeded = false;

    if (mode === 'postgres') {
        try {
            const client = await _pool.connect();
            try {
                const params = [`[${vecArray.join(',')}]`];
                const clauses = [`status = 'ACTIVE'`, `embedding IS NOT NULL`];
                if (project) {
                    params.push(project);
                    clauses.push(`project = $${params.length}`);
                } else {
                    clauses.push(`project IS NULL`);
                }
                if (category) {
                    params.push(category);
                    clauses.push(`category = $${params.length}`);
                }

                const res = await client.query(`
                    SELECT id, content, category, 1 - (embedding <=> $1::vector) as similarity
                    FROM ide_agent_memory
                    WHERE ${clauses.join(' AND ')}
                    ORDER BY embedding <=> $1::vector ASC
                    LIMIT 1
                `, params);

                pgSucceeded = true;

                if (res.rows.length > 0 && Number(res.rows[0].similarity) >= threshold) {
                    const pgHit = res.rows[0];
                    const localDb = await getProjectDb(project);
                    if (localDb) {
                        const localRow = project
                            ? localDb.prepare(`
                                SELECT id, content, category, status
                                FROM ide_agent_memory
                                WHERE pg_id = ? AND (project = ? OR project IS NULL)
                                LIMIT 1
                            `).get(pgHit.id, project)
                            : localDb.prepare(`
                                SELECT id, content, category, status
                                FROM ide_agent_memory
                                WHERE pg_id = ? AND project IS NULL
                                LIMIT 1
                            `).get(pgHit.id);
                        const isUsableLocal =
                            localRow &&
                            String(localRow.status || 'ACTIVE').toUpperCase() === 'ACTIVE' &&
                            (!category || localRow.category === category);
                        if (isUsableLocal) {
                            return {
                                id: localRow.id,
                                pg_id: pgHit.id,
                                content: localRow.content ?? pgHit.content,
                                category: localRow.category ?? pgHit.category,
                                similarity: Number(pgHit.similarity)
                            };
                        }
                    }
                    // Fall through to local SQLite scan when PG hit has no usable active matching local row
                }
            } finally {
                client.release();
            }
        } catch (e) {
            // Postgres failed or unconfigured, fall back to full SQLite scan
            pgSucceeded = false;
        }
    }

    // SQLite in-memory cosine comparison with zero-parse Float32Array blobs / cached vectors.
    // On a clean PG miss (pgSucceeded === true), restrict to unsynced or dirty local rows.
    const db = await getProjectDb(project);
    if (!db) return null;

    const sqlClauses = [`status = 'ACTIVE'`];
    const sqlParams = [];
    if (project) {
        sqlClauses.push(`(project = ? OR project IS NULL)`);
        sqlParams.push(project);
    } else {
        sqlClauses.push(`project IS NULL`);
    }
    if (pgSucceeded) {
        sqlClauses.push(`(pg_id IS NULL OR COALESCE(pg_synced, 0) = 0)`);
    }
    if (category) {
        sqlClauses.push(`category = ?`);
        sqlParams.push(category);
    }

    const rows = db.prepare(`
        SELECT id, content, category, embedding, embedding_blob
        FROM ide_agent_memory
        WHERE ${sqlClauses.join(' AND ')}
    `).all(...sqlParams);

    let bestMatch = null;
    let maxSim = 0;

    for (const row of rows) {
        const rowVec = getParsedEmbedding(row.embedding, row.embedding_blob);
        if (!rowVec) continue;
        const sim = engineCosineSimilarity(embedding, rowVec);
        if (sim > maxSim) {
            maxSim = sim;
            bestMatch = { id: row.id, content: row.content, category: row.category, similarity: sim };
        }
    }

    if (maxSim >= threshold) {
        return bestMatch;
    }
    return null;
}

/**
 * Safely closes all cached SQLite adapter databases if open.
 */
export function closeSqliteDb() {
    for (const [, instance] of sqliteInstances.entries()) {
        try { instance.close(); } catch (_) {}
    }
    sqliteInstances.clear();
}
