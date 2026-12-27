import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync as NodeSqliteDriver } from 'node:sqlite';
import { pool } from '../db/pool.js';
import { detectCurrentProject } from './project-helper.js';
import { importToolkitModule } from './text-utils.js';

import { fileURLToPath } from 'node:url';

const sqliteToolkit = await importToolkitModule('@krusch/toolkit/sqlite', '../../../lib/sqlite.js', import.meta.url);
const openSqliteDb = typeof sqliteToolkit?.openSqliteDb === 'function' ? sqliteToolkit.openSqliteDb : null;
let createHydraDbClient = null;

function createStandaloneHydraFallbackClient({
    apiKey = '',
    baseUrl = 'https://api.hydradb.com/v2',
    database = 'krusch_context',
    collection = 'default'
} = {}) {
    const cleanKey = String(apiKey || '').trim();
    const parsedBase = new URL(String(baseUrl || 'https://api.hydradb.com/v2'));
    const cleanBase = parsedBase.href.replace(/\/+$/, '');
    return {
        isConfigured: () => cleanKey.length > 0,
        async ingestAppKnowledge(items, { database: db = database, collection: col = collection, upsert = true } = {}) {
            const normalized = items.map((item, idx) => ({
                ...(item.id ? { id: String(item.id) } : {}),
                database: item.database || db,
                collection: item.collection || col,
                title: String(item.title || item.id || `knowledge-${idx + 1}`),
                type: String(item.type || 'document'),
                timestamp: item.timestamp || new Date().toISOString(),
                content: { text: String(item.content?.text ?? item.text ?? '').trim() },
                ...(item.tenant_metadata ? { tenant_metadata: item.tenant_metadata } : {}),
                ...(item.additional_metadata ? { additional_metadata: item.additional_metadata } : {}),
                ...(item.relations ? { relations: item.relations } : {})
            }));
            const form = new FormData();
            form.set('type', 'knowledge');
            form.set('database', db);
            if (col) form.set('collection', col);
            form.set('upsert', upsert ? 'true' : 'false');
            form.set('app_knowledge', JSON.stringify(normalized));
            const res = await fetch(`${cleanBase}/context/ingest`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${cleanKey}`, 'API-Version': '2' },
                body: form
            });
            const json = await res.json();
            if (!res.ok || json?.success === false) {
                throw new Error(json?.error?.message || `HydraDB HTTP ${res.status}`);
            }
            return json?.data ?? json;
        },
        async queryContext({
            query,
            database: db = database,
            collection: col = collection,
            type = 'all',
            queryBy = 'hybrid',
            mode = 'thinking',
            maxResults = 10,
            graphContext = true,
            queryForcefulRelations = true
        } = {}) {
            const payload = {
                database: db,
                query: String(query || '').trim(),
                type,
                query_by: queryBy,
                mode,
                max_results: maxResults,
                graph_context: Boolean(graphContext),
                query_forceful_relations: Boolean(queryForcefulRelations),
                ...(col ? { collection: col } : {})
            };
            const res = await fetch(`${cleanBase}/query`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${cleanKey}`,
                    'API-Version': '2',
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(payload)
            });
            const json = await res.json();
            if (!res.ok || json?.success === false) {
                throw new Error(json?.error?.message || `HydraDB HTTP ${res.status}`);
            }
            return json?.data ?? json;
        }
    };
}

const hydraToolkit = await importToolkitModule('@krusch/toolkit/hydradb', '../../../lib/hydradb.js', import.meta.url);
createHydraDbClient = typeof hydraToolkit?.createHydraDbClient === 'function'
    ? hydraToolkit.createHydraDbClient
    : createStandaloneHydraFallbackClient;

const TRANSIENT_SQLITE_CODES = new Set([
    'SQLITE_BUSY',
    'SQLITE_LOCKED',
    'SQLITE_NOMEM',
    'SQLITE_IOERR',
    'SQLITE_FULL',
    'SQLITE_CANTOPEN',
    'SQLITE_PERM',
    'SQLITE_READONLY',
    'ENOSPC',
    'ENOMEM',
    'EIO',
    'EACCES',
    'EPERM',
    'EBUSY',
    'EMFILE',
    'ENFILE',
    'EROFS'
]);
const TRANSIENT_SQLITE_ERRCODES = new Set([3, 5, 6, 7, 8, 10, 13, 14]);
const TRANSIENT_SQLITE_MSG_RE =
    /\b(out of memory|not enough memory|database is locked|database table is locked|disk i\/o error|database or disk is full|no space left on device|permission denied|read[- ]?only|too many open files|unable to open database file)\b/i;
const CORRUPTION_SQLITE_MSG_RE =
    /file is not a database|database disk image is malformed|sqlite quick_check failed:|quick_check failed:/i;

function _extractSqliteErrFields(err) {
    const code = typeof err === 'object' && typeof err?.code === 'string'
        ? err.code.trim().toUpperCase()
        : '';
    const rawErrcode = typeof err === 'object' && Number.isInteger(err?.errcode) ? err.errcode : null;
    const primaryErrcode = rawErrcode !== null ? rawErrcode & 0xff : null;
    const errstr = typeof err === 'object' && typeof err?.errstr === 'string' ? err.errstr : '';
    const message = typeof err === 'string' ? err : (typeof err?.message === 'string' ? err.message : '');
    return { code, rawErrcode, primaryErrcode, combinedText: `${message} ${errstr}`.trim() };
}

function _isTransientSqliteErr(code, primaryErrcode, combinedText) {
    if (code) {
        if (TRANSIENT_SQLITE_CODES.has(code)) return true;
        if (
            code.startsWith('SQLITE_BUSY_') ||
            code.startsWith('SQLITE_LOCKED_') ||
            code.startsWith('SQLITE_IOERR_') ||
            code.startsWith('SQLITE_CANTOPEN_') ||
            code.startsWith('SQLITE_READONLY_')
        ) {
            return true;
        }
    }
    if (primaryErrcode !== null && TRANSIENT_SQLITE_ERRCODES.has(primaryErrcode)) {
        return true;
    }
    return TRANSIENT_SQLITE_MSG_RE.test(combinedText);
}

/**
 * Strictly classifies genuine structural SQLite file corruption
 * (SQLITE_CORRUPT=11, SQLITE_NOTADB=26, malformed disk image, failed quick_check)
 * while returning false for transient lock, permission, read-only, or I/O faults.
 * @param {unknown} err
 * @returns {boolean}
 */
export function isSqliteCorruptionError(err) {
    if (!err || (typeof err !== 'object' && typeof err !== 'string')) {
        return false;
    }
    if (typeof err === 'object' && err.cause) {
        const cause = _extractSqliteErrFields(err.cause);
        if (_isTransientSqliteErr(cause.code, cause.primaryErrcode, cause.combinedText)) {
            return false;
        }
    }
    const { code, rawErrcode, primaryErrcode, combinedText } = _extractSqliteErrFields(err);
    if (_isTransientSqliteErr(code, primaryErrcode, combinedText)) {
        return false;
    }
    if (code === 'SQLITE_CORRUPT' || code.startsWith('SQLITE_CORRUPT_') || code === 'SQLITE_NOTADB') {
        return true;
    }
    if (rawErrcode === 11 || rawErrcode === 26 || primaryErrcode === 11 || primaryErrcode === 26) {
        return true;
    }
    return CORRUPTION_SQLITE_MSG_RE.test(combinedText);
}

function isReadOnlyOrPermError(err) {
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

function openEngineSqlite(dbPath) {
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

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MAX_OPEN_DBS = 32;
let _dbCacheGeneration = 0;
const _txDepthMap = new WeakMap();

const dbCache = new Map();
const dbMetaCache = new Map();

function _silenceThenableRejection(thenable) {
    void (async () => {
        try {
            await thenable;
        } catch {
            // Ignored: withTransaction throws synchronously on async callbacks.
        }
    })();
}

/**
 * Execute a synchronous transaction on a SQLite handle.
 * Uses BEGIN IMMEDIATE for top-level transactions and SAVEPOINTs for nested calls.
 * Rejects async/thenable return values with a TypeError.
 */
export function withTransaction(db, fn) {
    const depth = _txDepthMap.get(db) || 0;
    const isTop = depth === 0;
    const spName = `sp_${depth}`;
    if (isTop) {
        db.exec('BEGIN IMMEDIATE');
    } else {
        db.exec(`SAVEPOINT ${spName}`);
    }
    _txDepthMap.set(db, depth + 1);
    try {
        const result = fn();
        if (result !== null && (typeof result === 'object' || typeof result === 'function') && typeof result.then === 'function') {
            _silenceThenableRejection(result);
            throw new TypeError('withTransaction callback must be synchronous; received a Promise/thenable');
        }
        if (isTop) {
            db.exec('COMMIT');
        } else {
            db.exec(`RELEASE SAVEPOINT ${spName}`);
        }
        return result;
    } catch (e) {
        try {
            if (isTop) {
                db.exec('ROLLBACK');
            } else {
                db.exec(`ROLLBACK TO SAVEPOINT ${spName}; RELEASE SAVEPOINT ${spName}`);
            }
        } catch {}
        throw e;
    } finally {
        if (depth === 0) {
            _txDepthMap.delete(db);
        } else {
            _txDepthMap.set(db, depth);
        }
    }
}

const parsedVectorCache = new Map();
const MAX_PARSED_VECTOR_CACHE = 2048;

function _areAllFiniteNumbers(vec) {
    for (let i = 0; i < vec.length; i++) {
        if (typeof vec[i] !== 'number' || !Number.isFinite(vec[i])) {
            return false;
        }
    }
    return true;
}

/**
 * Encodes a numeric vector (or JSON vector string) into a compact IEEE-754 Float32Array byte buffer (4 bytes/dim)
 * suitable for SQLite BLOB persistence without JSON serialization overhead.
 * Rejects empty vectors and non-finite (NaN / Infinity) floats cleanly by returning null.
 * @param {Array<number>|Float32Array|Float64Array|string|null} vec
 * @returns {Uint8Array|null}
 */
export function encodeEmbeddingBlob(vec) {
    if (!vec) return null;
    let source = vec;
    if (typeof source === 'string') {
        try {
            source = JSON.parse(source);
        } catch {
            return null;
        }
    }
    if (Array.isArray(source)) {
        if (source.length === 0 || !_areAllFiniteNumbers(source)) return null;
        const f32 = Float32Array.from(source);
        return _areAllFiniteNumbers(f32)
            ? new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength)
            : null;
    }
    if (source instanceof Float32Array) {
        if (source.length === 0 || !_areAllFiniteNumbers(source)) return null;
        return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
    }
    if (source instanceof Float64Array) {
        if (source.length === 0 || !_areAllFiniteNumbers(source)) return null;
        const f32 = Float32Array.from(source);
        return _areAllFiniteNumbers(f32)
            ? new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength)
            : null;
    }
    return null;
}

/**
 * Decodes a SQLite BLOB (Uint8Array / Buffer / ArrayBuffer) back into a Float32Array in O(1) time,
 * copying only when the underlying Buffer slice is not 4-byte aligned.
 * Rejects non-finite (NaN / Infinity) floats cleanly by returning null.
 * @param {Uint8Array|ArrayBuffer|Float32Array|Float64Array|null} blob
 * @returns {Float32Array|Float64Array|null}
 */
export function decodeEmbeddingBlob(blob) {
    if (!blob) return null;
    if (blob instanceof Float32Array || blob instanceof Float64Array) {
        if (blob.length === 0 || !_areAllFiniteNumbers(blob)) return null;
        return blob;
    }
    if (ArrayBuffer.isView(blob)) {
        if (blob.byteLength === 0 || blob.byteLength % 4 !== 0) return null;
        let f32;
        if (blob.byteOffset % 4 === 0) {
            f32 = new Float32Array(blob.buffer, blob.byteOffset, blob.byteLength / 4);
        } else {
            const alignedCopy = Uint8Array.from(blob);
            f32 = new Float32Array(alignedCopy.buffer, alignedCopy.byteOffset, alignedCopy.byteLength / 4);
        }
        return _areAllFiniteNumbers(f32) ? f32 : null;
    }
    if (blob instanceof ArrayBuffer) {
        if (blob.byteLength === 0 || blob.byteLength % 4 !== 0) return null;
        const f32 = new Float32Array(blob);
        return _areAllFiniteNumbers(f32) ? f32 : null;
    }
    return null;
}

/**
 * Parses and caches a row's embedding into a typed float array, preferring zero-parse binary `embedding_blob`
 * when present and falling back to memoized JSON parsing for legacy `embedding` text columns.
 */
export function getParsedEmbedding(embeddingField, embeddingBlob = null) {
    if (embeddingBlob) {
        const decoded = decodeEmbeddingBlob(embeddingBlob);
        if (decoded && decoded.length > 0) return decoded;
    }
    if (!embeddingField) return null;
    if (Array.isArray(embeddingField) || embeddingField instanceof Float32Array || embeddingField instanceof Float64Array) {
        return (embeddingField.length > 0 && _areAllFiniteNumbers(embeddingField)) ? embeddingField : null;
    }
    if (ArrayBuffer.isView(embeddingField) || embeddingField instanceof ArrayBuffer) {
        return decodeEmbeddingBlob(embeddingField);
    }
    if (typeof embeddingField !== 'string') return null;

    const cached = parsedVectorCache.get(embeddingField);
    if (cached) return cached;

    try {
        const arr = JSON.parse(embeddingField);
        if (!Array.isArray(arr) || arr.length === 0 || !_areAllFiniteNumbers(arr)) return null;
        const typed = Float64Array.from(arr);
        if (!_areAllFiniteNumbers(typed)) return null;
        if (parsedVectorCache.size >= MAX_PARSED_VECTOR_CACHE) {
            const oldestKey = parsedVectorCache.keys().next().value;
            parsedVectorCache.delete(oldestKey);
        }
        parsedVectorCache.set(embeddingField, typed);
        return typed;
    } catch {
        return null;
    }
}

/**
 * Helper to compute cosine similarity between two equal-length numeric arrays or TypedArrays.
 * Returns 0 on empty, mismatched-length, or non-finite inputs.
 */
export function cosineSimilarity(vecA, vecB) {
    if (!vecA || !vecB || !vecA.length || !vecB.length) return 0;
    if (vecA.length !== vecB.length) return 0;
    let dotProduct = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < vecA.length; i++) {
        const a = vecA[i];
        const b = vecB[i];
        if (typeof a !== 'number' || typeof b !== 'number' || !Number.isFinite(a) || !Number.isFinite(b)) {
            return 0;
        }
        dotProduct += a * b;
        normA += a * a;
        normB += b * b;
    }
    if (normA === 0 || normB === 0 || !Number.isFinite(normA) || !Number.isFinite(normB)) return 0;
    const sim = dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
    return Number.isFinite(sim) ? sim : 0;
}

function _evictOldestOpenDbIfNeeded() {
    if (dbCache.size <= MAX_OPEN_DBS) return;
    for (const [key, entry] of dbCache.entries()) {
        if (dbCache.size <= MAX_OPEN_DBS) break;
        if (entry && typeof entry.then === 'function') {
            continue; // Never evict in-flight initialization promises
        }
        try {
            if (entry && typeof entry.close === 'function') {
                entry.close();
            }
        } catch {}
        dbCache.delete(key);
        dbMetaCache.delete(key);
    }
}

/**
 * Resolves and validates an explicit `process.env.SQLITE_PATH` override if configured.
 * Returns null when unset/empty.
 * @returns {string|null}
 */
export function resolveSqlitePathOverride() {
    const raw = process.env.SQLITE_PATH;
    if (raw === undefined || raw === null) return null;
    const trimmed = String(raw).trim();
    if (!trimmed) return null;
    if (trimmed.includes('\0')) {
        throw new Error('Invalid SQLITE_PATH: contains null byte');
    }
    const resolved = path.resolve(trimmed);
    try {
        if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
            throw new Error(`Invalid SQLITE_PATH: points to a directory (${path.basename(resolved)})`);
        }
    } catch (err) {
        if (err && typeof err.message === 'string' && err.message.startsWith('Invalid SQLITE_PATH:')) {
            throw err;
        }
    }
    return resolved;
}

/**
 * Resolves the fallback `.agent/context.db` directory under `~/.krusch-context/projects/<slug>`.
 * @param {string} [projectName='default']
 * @returns {string}
 */
export function resolveFallbackAgentDir(projectName = 'default') {
    const homeDir = process.env.HOME || process.env.USERPROFILE || os.tmpdir();
    const safeSlug = path.basename(String(projectName || 'default')).replace(/[^a-zA-Z0-9_\-\.]/g, '') || 'default';
    return path.join(homeDir, '.krusch-context', 'projects', safeSlug, '.agent');
}

/**
 * Resolves the target SQLite database file path for a project, honoring `SQLITE_PATH` when set.
 * @param {string} [projectName]
 * @returns {string}
 */
export function resolveProjectDbPath(projectName) {
    const override = resolveSqlitePathOverride();
    if (override) return override;
    const repoPath = resolveProjectPath(projectName);
    return path.join(repoPath, '.agent', 'context.db');
}

/**
 * Get or initialize a per-project SQLite database connection.
 * Stores a Promise in dbCache to prevent the pull race condition, verifies
 * the underlying file path & inode on cache hits to self-heal rotated/unlinked DBs,
 * enforces LRU eviction, and closes late-resolving handles after closeAllDatabases().
 */
export async function getProjectDb(projectName) {
    if (!projectName) {
        projectName = detectCurrentProject() || 'default';
    }

    const overridePath = resolveSqlitePathOverride();
    
    if (dbCache.has(projectName)) {
        const cached = dbCache.get(projectName);
        if (cached && typeof cached.then !== 'function' && dbMetaCache.has(projectName)) {
            const meta = dbMetaCache.get(projectName);
            let isStale = false;
            if (overridePath && meta.dbPath !== overridePath) {
                isStale = true;
            } else if (!overridePath && meta.fromOverride) {
                isStale = true;
            } else {
                try {
                    const st = fs.statSync(meta.dbPath);
                    if (st.ino !== meta.ino) {
                        isStale = true;
                    }
                } catch {
                    isStale = true;
                }
            }
            if (!isStale) {
                // Refresh LRU order
                dbCache.delete(projectName);
                dbCache.set(projectName, cached);
                return cached;
            }
            try { cached.close(); } catch {}
            dbCache.delete(projectName);
            dbMetaCache.delete(projectName);
        } else {
            return cached;
        }
    }
    
    const initGen = _dbCacheGeneration;
    const initPromise = _initProjectDb(projectName);
    dbCache.set(projectName, initPromise);
    
    try {
        const db = await initPromise;
        if (_dbCacheGeneration !== initGen) {
            if (db && typeof db.close === 'function') {
                try { db.close(); } catch {}
            }
            if (dbCache.get(projectName) === initPromise) {
                dbCache.delete(projectName);
                dbMetaCache.delete(projectName);
            }
            return null;
        }
        if (db) {
            dbCache.set(projectName, db);
            _evictOldestOpenDbIfNeeded();
        } else if (dbCache.get(projectName) === initPromise) {
            dbCache.delete(projectName);
            dbMetaCache.delete(projectName);
        }
        return db;
    } catch (e) {
        if (dbCache.get(projectName) === initPromise) {
            dbCache.delete(projectName);
            dbMetaCache.delete(projectName);
        }
        throw e;
    }
}

/**
 * Resolves repository path for a project name.
 */
export function resolveProjectPath(projectName) {
    const rawProject = String(projectName || '').trim();
    // 1. Current workspace match
    const detected = detectCurrentProject();
    if (!rawProject || rawProject === detected || rawProject === 'default') {
        return process.cwd();
    }
    
    // Sanitize projectName to strip slashes and prevent directory traversal
    const safeProjectName = path.basename(rawProject).replace(/[^a-zA-Z0-9_\-\.]/g, '');
    if (!safeProjectName || safeProjectName === '.' || safeProjectName === '..') {
        return process.cwd();
    }
    
    // 2. Sibling directory match (homelab structure) with containment check
    const candidateRoots = [
        path.resolve(__dirname, '../../'),
        process.env.HOMELAB_PATH ? path.resolve(process.env.HOMELAB_PATH, 'projects') : null,
        process.env.KRUSCH_PROJECTS_DIR ? path.resolve(process.env.KRUSCH_PROJECTS_DIR) : null
    ].filter(Boolean);

    for (const projectsRoot of candidateRoots) {
        const siblingPath = path.resolve(projectsRoot, safeProjectName);
        const rel = path.relative(projectsRoot, siblingPath);
        if (!rel.startsWith('..') && !path.isAbsolute(rel) && rel !== '' && fs.existsSync(siblingPath)) {
            return siblingPath;
        }
    }

    // 3. Parent monorepo root match for non-ephemeral projects
    if (!/^(test_|smoke_)/i.test(safeProjectName)) {
        const parentMonorepo = path.resolve(__dirname, '../../../');
        if (
            path.basename(parentMonorepo) === safeProjectName &&
            (fs.existsSync(path.join(parentMonorepo, '.agent')) || fs.existsSync(path.join(parentMonorepo, '.git')))
        ) {
            return parentMonorepo;
        }
        if (process.env.HOMELAB_PATH) {
            const envMonorepo = path.resolve(process.env.HOMELAB_PATH);
            if (
                path.basename(envMonorepo) === safeProjectName &&
                (fs.existsSync(path.join(envMonorepo, '.agent')) || fs.existsSync(path.join(envMonorepo, '.git')))
            ) {
                return envMonorepo;
            }
        }
    }

    // 4. Fallback to isolated user project directory
    const homeDir = process.env.HOME || process.env.USERPROFILE || '/tmp';
    return path.join(homeDir, '.krusch-context', 'projects', safeProjectName);
}

/**
 * Ensures the full canonical krusch-context-mcp SQLite schema, evolution columns,
 * performance indexes, and FTS5 table + triggers exist on the given handle.
 * Reuses a single DDL definition across sqlite-engine.js and storage-adapter.js.
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function ensureCanonicalSqliteSchema(db) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS ide_agent_memory (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            project TEXT,
            category TEXT NOT NULL,
            content TEXT NOT NULL,
            tags TEXT,
            embedding TEXT,
            embedding_blob BLOB,
            status TEXT DEFAULT 'ACTIVE',
            supersedes_id INTEGER,
            superseded_by INTEGER,
            invalidated_reason TEXT,
            provenance TEXT,
            valid_until DATETIME,
            pg_id INTEGER,
            pg_synced BOOLEAN DEFAULT 0,
            hydra_id TEXT,
            hydra_synced BOOLEAN DEFAULT 0,
            last_accessed_at DATETIME,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS ide_agent_nuggets (
            key TEXT PRIMARY KEY,
            project TEXT,
            value TEXT NOT NULL,
            kind TEXT NOT NULL,
            embedding TEXT,
            pg_synced BOOLEAN DEFAULT 0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS auditor_feedback (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            project TEXT,
            rule_id TEXT NOT NULL,
            feedback TEXT NOT NULL,
            weight REAL DEFAULT 1.0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS agent_teacher_memories (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            pg_id INTEGER,
            tier TEXT NOT NULL,
            task_pattern TEXT NOT NULL,
            teacher_model TEXT NOT NULL,
            student_model TEXT,
            trajectory TEXT NOT NULL,
            distilled_rule TEXT NOT NULL,
            embedding TEXT,
            tags TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
    `);
    
    // Schema Evolution
    const columns = [
        `ALTER TABLE ide_agent_memory ADD COLUMN project TEXT;`,
        `ALTER TABLE ide_agent_memory ADD COLUMN pg_id INTEGER;`,
        `ALTER TABLE ide_agent_memory ADD COLUMN pg_synced BOOLEAN DEFAULT 0;`,
        `ALTER TABLE ide_agent_memory ADD COLUMN status TEXT DEFAULT 'ACTIVE';`,
        `ALTER TABLE ide_agent_memory ADD COLUMN supersedes_id INTEGER;`,
        `ALTER TABLE ide_agent_memory ADD COLUMN superseded_by INTEGER;`,
        `ALTER TABLE ide_agent_memory ADD COLUMN valid_until DATETIME;`,
        `ALTER TABLE ide_agent_memory ADD COLUMN invalidated_reason TEXT;`,
        `ALTER TABLE ide_agent_memory ADD COLUMN provenance TEXT;`,
        `ALTER TABLE ide_agent_memory ADD COLUMN last_accessed_at DATETIME;`,
        `ALTER TABLE ide_agent_memory ADD COLUMN embedding_blob BLOB;`,
        `ALTER TABLE ide_agent_memory ADD COLUMN hydra_id TEXT;`,
        `ALTER TABLE ide_agent_memory ADD COLUMN hydra_synced BOOLEAN DEFAULT 0;`,
        `ALTER TABLE ide_agent_nuggets ADD COLUMN project TEXT;`,
        `ALTER TABLE ide_agent_nuggets ADD COLUMN pg_synced BOOLEAN DEFAULT 0;`,
        `ALTER TABLE auditor_feedback ADD COLUMN project TEXT;`
    ];

    for (const colSql of columns) {
        try {
            db.exec(colSql);
        } catch (e) {
            if (!e || typeof e.message !== 'string' || !e.message.includes('duplicate column name')) {
                throw e;
            }
        }
    }

    // Performance Indexes
    db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_nuggets_key ON ide_agent_nuggets(key);
        CREATE INDEX IF NOT EXISTS idx_memory_status_cat ON ide_agent_memory(status, category);
        CREATE INDEX IF NOT EXISTS idx_memory_created_at ON ide_agent_memory(created_at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_memory_pg_id ON ide_agent_memory(pg_id);
        CREATE INDEX IF NOT EXISTS idx_feedback_project_rule ON auditor_feedback(project, rule_id);
    `);

    // Full-Text Search (FTS5 Porter + Unicode61 external-content index) for sub-millisecond deep lexical lookup
    try {
        const ftsExisted = Boolean(
            db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ide_agent_memory_fts'`).get()
        );
        const existingFtsTriggers = new Set(
            db.prepare(`
                SELECT name FROM sqlite_master
                WHERE type = 'trigger'
                  AND name IN ('trg_ide_memory_fts_ai', 'trg_ide_memory_fts_ad', 'trg_ide_memory_fts_au')
            `).all().map(r => r.name)
        );
        const missingTrigger =
            !existingFtsTriggers.has('trg_ide_memory_fts_ai') ||
            !existingFtsTriggers.has('trg_ide_memory_fts_ad') ||
            !existingFtsTriggers.has('trg_ide_memory_fts_au');

        db.exec(`
            CREATE VIRTUAL TABLE IF NOT EXISTS ide_agent_memory_fts USING fts5(
                content,
                tags,
                content='ide_agent_memory',
                content_rowid='id',
                tokenize='porter unicode61'
            );
            CREATE TRIGGER IF NOT EXISTS trg_ide_memory_fts_ai AFTER INSERT ON ide_agent_memory BEGIN
                INSERT INTO ide_agent_memory_fts(rowid, content, tags)
                VALUES (new.id, new.content, new.tags);
            END;
            CREATE TRIGGER IF NOT EXISTS trg_ide_memory_fts_ad AFTER DELETE ON ide_agent_memory BEGIN
                INSERT INTO ide_agent_memory_fts(ide_agent_memory_fts, rowid, content, tags)
                VALUES ('delete', old.id, old.content, old.tags);
            END;
            CREATE TRIGGER IF NOT EXISTS trg_ide_memory_fts_au AFTER UPDATE OF content, tags ON ide_agent_memory BEGIN
                INSERT INTO ide_agent_memory_fts(ide_agent_memory_fts, rowid, content, tags)
                VALUES ('delete', old.id, old.content, old.tags);
                INSERT INTO ide_agent_memory_fts(rowid, content, tags)
                VALUES (new.id, new.content, new.tags);
            END;
        `);
        const memCount = db.prepare(`SELECT count(*) AS c FROM ide_agent_memory`).get()?.c || 0;
        const docsizeCount = db.prepare(`SELECT count(*) AS c FROM ide_agent_memory_fts_docsize`).get()?.c || 0;
        if (((!ftsExisted || missingTrigger) && memCount > 0) || docsizeCount !== memCount) {
            db.exec(`INSERT INTO ide_agent_memory_fts(ide_agent_memory_fts) VALUES ('rebuild');`);
        }
    } catch {
        // Gracefully degrade to LIKE scan if runtime SQLite lacks FTS5 support
    }
}

function _openAndCheckProjectDb(dbPath) {
    let db = null;
    try {
        db = openEngineSqlite(dbPath);
        const check = db.prepare('PRAGMA quick_check;').get();
        if (check && check.quick_check && check.quick_check !== 'ok') {
            throw new Error(`SQLite quick_check failed: ${check.quick_check}`);
        }
        return db;
    } catch (corruptErr) {
        if (db) {
            try { db.close(); } catch {}
            db = null;
        }
        if (!isSqliteCorruptionError(corruptErr)) {
            throw corruptErr;
        }
        console.error(`[krusch-context-mcp] Corrupted SQLite cache ${path.basename(dbPath)} (${corruptErr.message}) — rotating and rebuilding from PostgreSQL...`);
        const backupSuffix = `.corrupt.${Date.now()}`;
        for (const ext of ['', '-wal', '-shm']) {
            if (fs.existsSync(`${dbPath}${ext}`)) {
                try { fs.renameSync(`${dbPath}${ext}`, `${dbPath}${ext}${backupSuffix}`); } catch {}
            }
        }
        return openEngineSqlite(dbPath);
    }
}

/**
 * Internal: Creates, migrates, and seeds a project SQLite database.
 */
async function _initProjectDb(projectName) {
    const overridePath = resolveSqlitePathOverride();
    let dbPath = overridePath || path.join(resolveProjectPath(projectName), '.agent', 'context.db');
    let agentDir = path.dirname(dbPath);
    let db = null;

    try {
        if (!fs.existsSync(agentDir)) {
            fs.mkdirSync(agentDir, { recursive: true });
        }
        db = _openAndCheckProjectDb(dbPath);
    } catch (openErr) {
        if (overridePath || !isReadOnlyOrPermError(openErr)) {
            throw openErr;
        }
        const fallbackAgentDir = resolveFallbackAgentDir(projectName);
        if (fallbackAgentDir === agentDir) {
            throw openErr;
        }
        try {
            if (!fs.existsSync(fallbackAgentDir)) {
                fs.mkdirSync(fallbackAgentDir, { recursive: true });
            }
            const fallbackDbPath = path.join(fallbackAgentDir, 'context.db');
            db = _openAndCheckProjectDb(fallbackDbPath);
            agentDir = fallbackAgentDir;
            dbPath = fallbackDbPath;
        } catch {
            throw openErr;
        }
    }

    try {
        // Polyfill db.transaction for better-sqlite3 compatibility
        db.transaction = (fn) => (...args) => withTransaction(db, () => fn(...args));

        ensureCanonicalSqliteSchema(db);

        // Two-Level Hierarchical Episode Rollups schema & Porter FTS5 index (v2.0 — lazy on stores < minRollupRows per INV-V2-05)
        try {
            const minRollupRows = Math.max(20, Number(process.env.KRUSCH_ROLLUP_MIN_ROWS) || 240);
            const activeCnt = db.prepare(`SELECT COUNT(*) AS c FROM ide_agent_memory WHERE status = 'ACTIVE'`).get()?.c || 0;
            if (activeCnt >= minRollupRows) {
                const { ensureRollupSchema } = await import('./episode-rollup.js');
                ensureRollupSchema(db);
            }
        } catch {
            // Rollup schema also initializes lazily on demand in ensureEpisodeRollups
        }

        // Lazily populate compact binary Float32Array embedding_blob for existing JSON-embedded rows
        try {
            const legacyVecRows = db.prepare(`
                SELECT id, embedding
                FROM ide_agent_memory
                WHERE embedding IS NOT NULL AND embedding_blob IS NULL
                ORDER BY id DESC
                LIMIT 1000
            `).all();
            if (legacyVecRows.length > 0) {
                const updBlob = db.prepare(`UPDATE ide_agent_memory SET embedding_blob = ? WHERE id = ?`);
                withTransaction(db, () => {
                    for (const r of legacyVecRows) {
                        const blob = encodeEmbeddingBlob(r.embedding);
                        if (blob) updBlob.run(blob, r.id);
                    }
                });
            }
        } catch {}

        const st = fs.statSync(dbPath);
        dbMetaCache.set(projectName, { dbPath, ino: st.ino, fromOverride: Boolean(overridePath) });
    } catch (initErr) {
        try { db.close(); } catch {}
        throw initErr;
    }

    // Synchronous read-ahead: try pulling from Postgres if configured
    try {
        await pullProjectMemory(projectName, db);
    } catch {
        // Postgres pull is optional; ignore failure in SQLite standalone mode
    }
    
    return db;
}

const ALLOWED_MEMORY_SELECT_COLS = new Set([
    'id',
    'project',
    'category',
    'content',
    'tags',
    'embedding',
    'embedding_blob',
    'status',
    'supersedes_id',
    'superseded_by',
    'invalidated_reason',
    'provenance',
    'valid_until',
    'pg_id',
    'pg_synced',
    'hydra_id',
    'hydra_synced',
    'last_accessed_at',
    'created_at',
    'updated_at'
]);

/**
 * Builds a safe FTS5 MATCH disjunction expression from raw query tokens/phrases,
 * retaining Unicode letters/digits and quoting every token so FTS5 operators never cause syntax errors.
 * @param {string[]} searchTerms
 * @returns {string}
 */
export function buildFtsMatchQuery(searchTerms = []) {
    if (!Array.isArray(searchTerms) || searchTerms.length === 0) return '';
    const clauses = [];
    const seen = new Set();
    for (const raw of searchTerms.slice(0, 14)) {
        const parts = String(raw || '')
            .toLowerCase()
            .split(/[^\p{L}\p{N}]+/u)
            .filter(p => p.length >= 2);
        if (parts.length === 0) continue;
        const expr = parts.length === 1
            ? `"${parts[0]}"`
            : `"${parts.join(' ')}"`;
        if (!seen.has(expr)) {
            seen.add(expr);
            clauses.push(expr);
        }
    }
    return clauses.join(' OR ');
}

/**
 * Queries `ide_agent_memory_fts` using BM25 ranking (`porter unicode61` index).
 * Returns `Array<object>` when FTS5 succeeds, or `null` if FTS5 is unavailable or
 * the tokenized query is empty so callers can fall back to `LIKE`.
 */
export function searchMemoryFts(
    db,
    searchTerms = [],
    {
        includeSuperseded = true,
        includeActiveBeforeId = null,
        includeAllActive = false,
        category = null,
        selectCols = 'id, category, content, tags, status, supersedes_id, superseded_by, invalidated_reason, created_at, updated_at',
        limit = 300
    } = {}
) {
    if (!db) return null;
    const matchExpr = buildFtsMatchQuery(searchTerms);
    if (!matchExpr) return null;

    const rawCols = String(selectCols || '')
        .split(',')
        .map(c => c.trim())
        .filter(Boolean);
    if (rawCols.length === 0) {
        throw new Error('Invalid selectCols: must specify at least one column');
    }
    const qualifiedCols = rawCols
        .map(c => {
            const bare = c.startsWith('m.') ? c.slice(2) : c;
            if (!ALLOWED_MEMORY_SELECT_COLS.has(bare)) {
                throw new Error(`Invalid selectCols column: "${bare}"`);
            }
            return `m.${bare}`;
        })
        .join(', ');

    const statusBranches = [];
    const params = [matchExpr];
    if (includeSuperseded) {
        statusBranches.push(`m.status = 'SUPERSEDED'`);
    }
    if (includeAllActive) {
        statusBranches.push(`m.status = 'ACTIVE'`);
    } else if (Number.isFinite(includeActiveBeforeId)) {
        statusBranches.push(`(m.status = 'ACTIVE' AND m.id < ?)`);
        params.push(Number(includeActiveBeforeId));
    }
    if (statusBranches.length === 0) return [];

    let sql = `
        SELECT ${qualifiedCols}, (-bm25(ide_agent_memory_fts, 1.0, 0.5)) AS _fts_score
        FROM ide_agent_memory_fts
        JOIN ide_agent_memory m ON m.id = ide_agent_memory_fts.rowid
        WHERE ide_agent_memory_fts MATCH ?
          AND (${statusBranches.join(' OR ')})
    `;
    if (category) {
        sql += ` AND m.category = ?`;
        params.push(category);
    }
    sql += ` ORDER BY _fts_score DESC, m.id DESC LIMIT ?`;
    params.push(Math.max(1, Number(limit) || 300));

    try {
        return db.prepare(sql).all(...params);
    } catch {
        return null;
    }
}

let _pgSchemaInfo = null;

async function getPgSchemaInfo(client) {
    if (_pgSchemaInfo) return _pgSchemaInfo;
    try {
        const res = await client.query(
            `SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'ide_agent_memory'`
        );
        const rows = Array.isArray(res?.rows) ? res.rows : [];
        const cols = new Map(rows.map(r => [r.column_name, r.data_type]));
        const info = {
            hasStatus: cols.has('status'),
            hasSupersededBy: cols.has('superseded_by'),
            hasInvalidatedReason: cols.has('invalidated_reason'),
            hasProvenance: cols.has('provenance'),
            tagsIsArray: cols.get('tags') === 'ARRAY'
        };
        if (rows.length > 0) {
            _pgSchemaInfo = info;
        }
        return info;
    } catch {
        return {
            hasStatus: false,
            hasSupersededBy: false,
            hasInvalidatedReason: false,
            hasProvenance: false,
            tagsIsArray: false
        };
    }
}

function normalizeLegacyCat(cat) {
    const lower = String(cat || 'lesson').toLowerCase().trim();
    if (['decision', 'bug', 'invariant', 'lesson', 'blocker'].includes(lower)) return lower;
    if (lower === 'priorities' || lower === 'priority' || lower === 'decisions') return 'decision';
    if (lower === 'bugs') return 'bug';
    if (lower === 'invariants') return 'invariant';
    if (lower === 'blockers') return 'blocker';
    return 'lesson';
}

function serializeProvenance(prov) {
    if (prov === null || prov === undefined || prov === '') return null;
    if (typeof prov === 'string') return prov;
    try {
        return JSON.stringify(prov);
    } catch {
        return null;
    }
}

/**
 * PULL: Object Storage (Postgres) -> Compute Cache (SQLite)
 */
export async function pullProjectMemory(projectName, db, _pool = pool) {
    if (_pool === pool && !process.env.DATABASE_URL && !process.env.DB_PASSWORD) {
        return; // Skip if postgres not configured
    }
    if (/^(test_|smoke_)/i.test(String(projectName || ''))) {
        return; // Never pull into ephemeral test projects
    }
    let client;
    try {
        client = await _pool.connect();
    } catch {
        return; // Postgres unavailable
    }

    try {
        const schema = await getPgSchemaInfo(client);
        // 1. Pull Episodic Memories (full-fidelity status, lineage, invalidation reason, and provenance)
        const selectCols = [
            'id::text as id',
            'category',
            'content',
            'tags::text as tags',
            'embedding::text'
        ];
        if (schema.hasStatus) {
            selectCols.push('status', 'supersedes_id');
        }
        if (schema.hasSupersededBy) {
            selectCols.push('superseded_by');
        }
        if (schema.hasInvalidatedReason) {
            selectCols.push('invalidated_reason');
        }
        if (schema.hasProvenance) {
            selectCols.push('provenance');
        }

        const memQuery = `SELECT ${selectCols.join(', ')} FROM ide_agent_memory WHERE project = $1 ORDER BY created_at DESC LIMIT 500`;
        const memRes = await client.query(memQuery, [projectName]);
        
        const findByPgId = db.prepare(`
            SELECT id, pg_id, pg_synced, status, supersedes_id, superseded_by, invalidated_reason, provenance
            FROM ide_agent_memory
            WHERE pg_id = ?
            LIMIT 1
        `);
        const findByContent = db.prepare(`
            SELECT id
            FROM ide_agent_memory
            WHERE content = ?
            LIMIT 1
        `);
        const insertMem = db.prepare(`
            INSERT INTO ide_agent_memory (
                pg_id, category, content, tags, embedding, embedding_blob, status,
                supersedes_id, superseded_by, invalidated_reason, provenance, pg_synced
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
        `);
        const updateSyncedMem = db.prepare(`
            UPDATE ide_agent_memory
            SET status = ?,
                supersedes_id = ?,
                superseded_by = ?,
                invalidated_reason = ?,
                provenance = ?,
                updated_at = CURRENT_TIMESTAMP
            WHERE pg_id = ? AND pg_synced = 1
        `);
        const updateInsertedLineage = db.prepare(`
            UPDATE ide_agent_memory
            SET supersedes_id = ?, superseded_by = ?
            WHERE id = ?
        `);
        
        withTransaction(db, () => {
            const pgToLocalId = new Map();
            const existingMapped = db.prepare(`SELECT id, pg_id FROM ide_agent_memory WHERE pg_id IS NOT NULL`).all();
            for (const r of existingMapped) {
                const numPg = Number(r.pg_id);
                if (Number.isFinite(numPg) && numPg > 0) {
                    pgToLocalId.set(numPg, Number(r.id));
                }
            }
            const resolveLocalRef = (pgRef) => {
                if (pgRef === null || pgRef === undefined || pgRef === '') return null;
                const numRef = Number(pgRef);
                if (!Number.isFinite(numRef) || numRef <= 0) return null;
                return pgToLocalId.get(numRef) ?? numRef;
            };

            const orderedRows = [...(memRes?.rows || [])].reverse();
            const pendingActions = [];

            for (const row of orderedRows) {
                if (row.id === null || row.id === undefined) continue;
                const pgIdStr = String(row.id);
                const normCat = normalizeLegacyCat(row.category);
                const normStatus = String(row.status || 'ACTIVE').trim().toUpperCase();
                const normReason = row.invalidated_reason !== undefined && row.invalidated_reason !== null
                    ? String(row.invalidated_reason)
                    : null;
                const serializedProv = serializeProvenance(row.provenance);

                const existing = findByPgId.get(pgIdStr);
                if (existing) {
                    pendingActions.push({
                        type: 'existing',
                        existing,
                        row,
                        pgIdStr,
                        normStatus,
                        normReason,
                        serializedProv
                    });
                } else if (!findByContent.get(String(row.content ?? ''))) {
                    const initSupersedes = resolveLocalRef(row.supersedes_id);
                    const initSupersededBy = resolveLocalRef(row.superseded_by);
                    const info = insertMem.run(
                        pgIdStr,
                        normCat,
                        String(row.content ?? ''),
                        row.tags ?? null,
                        row.embedding ?? null,
                        encodeEmbeddingBlob(row.embedding),
                        normStatus,
                        initSupersedes,
                        initSupersededBy,
                        normReason,
                        serializedProv
                    );
                    const localId = Number(info.lastInsertRowid);
                    const numPg = Number(row.id);
                    if (Number.isFinite(numPg) && numPg > 0) {
                        pgToLocalId.set(numPg, localId);
                    }
                    if (row.supersedes_id || row.superseded_by) {
                        pendingActions.push({
                            type: 'inserted',
                            localId,
                            row,
                            initSupersedes,
                            initSupersededBy
                        });
                    }
                }
            }

            for (const action of pendingActions) {
                if (action.type === 'inserted') {
                    const finalSupersedes = resolveLocalRef(action.row.supersedes_id);
                    const finalSupersededBy = resolveLocalRef(action.row.superseded_by);
                    if (finalSupersedes !== action.initSupersedes || finalSupersededBy !== action.initSupersededBy) {
                        updateInsertedLineage.run(finalSupersedes, finalSupersededBy, action.localId);
                    }
                } else if (action.type === 'existing') {
                    const { existing, row, pgIdStr, normStatus, normReason, serializedProv } = action;
                    if (Number(existing.pg_synced) === 1) {
                        const localStatus = String(existing.status || 'ACTIVE').trim().toUpperCase();
                        const nextStatus = schema.hasStatus ? normStatus : localStatus;
                        const resolvedSupersedes = resolveLocalRef(row.supersedes_id);
                        const resolvedSupersededBy = resolveLocalRef(row.superseded_by);
                        const nextSupersedes = resolvedSupersedes !== null ? resolvedSupersedes : (existing.supersedes_id ?? null);
                        const nextSupersededBy = resolvedSupersededBy !== null ? resolvedSupersededBy : (existing.superseded_by ?? null);
                        const nextReason = (schema.hasInvalidatedReason && normReason !== null)
                            ? normReason
                            : (existing.invalidated_reason ?? null);
                        const nextProv = (schema.hasProvenance && serializedProv !== null)
                            ? serializedProv
                            : (existing.provenance ?? null);

                        const hasChanges =
                            nextStatus !== existing.status ||
                            nextSupersedes !== (existing.supersedes_id ?? null) ||
                            nextSupersededBy !== (existing.superseded_by ?? null) ||
                            nextReason !== (existing.invalidated_reason ?? null) ||
                            nextProv !== (existing.provenance ?? null);

                        if (hasChanges) {
                            updateSyncedMem.run(
                                nextStatus,
                                nextSupersedes,
                                nextSupersededBy,
                                nextReason,
                                nextProv,
                                pgIdStr
                            );
                        }
                    }
                }
            }
        });

        // 2. Pull Nuggets
        const nugRes = await client.query(
            `SELECT key, value, kind, embedding::text FROM ide_agent_nuggets WHERE project = $1`,
            [projectName]
        );
        
        const insertNug = db.prepare(`
            INSERT OR IGNORE INTO ide_agent_nuggets (key, value, kind, embedding, pg_synced)
            VALUES (?, ?, ?, ?, 1)
        `);
        
        withTransaction(db, () => {
            for (const row of nugRes?.rows || []) {
                insertNug.run(row.key, row.value, row.kind, row.embedding ?? null);
            }
        });
        
    } finally {
        if (client) client.release();
    }
}

/**
 * PUSH: Compute Cache (SQLite) -> Object Storage (Postgres)
 */
export async function pushProjectMemory(projectName, db) {
    if (!process.env.DATABASE_URL && !process.env.DB_PASSWORD) {
        if (isHydraEnabled()) {
            await pushHydraProjectMemory(projectName, db);
        }
        return; // Skip if postgres not configured
    }
    if (/^(test_|smoke_)/i.test(String(projectName || ''))) {
        if (isHydraEnabled() && process.env.HYDRADB_ALLOW_TEST_PUSH) {
            await pushHydraProjectMemory(projectName, db);
        }
        return; // Never push ephemeral test projects to production Postgres
    }
    let client;
    try {
        client = await pool.connect();
    } catch {
        if (isHydraEnabled()) {
            await pushHydraProjectMemory(projectName, db);
        }
        return; // Postgres unavailable
    }

    try {
        const schema = await getPgSchemaInfo(client);
        await client.query('BEGIN');

        // Map local SQLite ID -> Postgres pg_id so self-referencing FK constraints never fail
        const mappedRows = db.prepare(`SELECT id, pg_id FROM ide_agent_memory WHERE pg_id IS NOT NULL`).all();
        const localToPgId = new Map();
        for (const r of mappedRows) {
            const numPgId = Number(r.pg_id);
            if (Number.isFinite(numPgId) && numPgId > 0) {
                localToPgId.set(Number(r.id), numPgId);
            }
        }
        const resolvePgRef = (localRefId) => {
            if (localRefId === null || localRefId === undefined) return null;
            return localToPgId.get(Number(localRefId)) ?? null;
        };
        
        // 1a. Push unsynced new episodic memories (ordered by id ASC so older lineage parents map first)
        const unsyncedMems = db.prepare(`
            SELECT id, category, content, tags, embedding, status, supersedes_id, superseded_by, invalidated_reason, provenance
            FROM ide_agent_memory
            WHERE pg_id IS NULL
            ORDER BY id ASC
        `).all();
        const pushedMemIds = [];
        for (const mem of unsyncedMems) {
            let embedStr = mem.embedding;
            if (embedStr && !embedStr.startsWith('[')) {
                 embedStr = `[${embedStr}]`;
            }
            
            let parsedTags = null;
            if (schema.tagsIsArray) {
                try { parsedTags = mem.tags ? JSON.parse(mem.tags) : null; } catch { parsedTags = mem.tags ? [String(mem.tags)] : null; }
            } else {
                parsedTags = mem.tags ? String(mem.tags) : null;
            }

            const pgSupersedesId = resolvePgRef(mem.supersedes_id);
            const pgSupersededBy = resolvePgRef(mem.superseded_by);
            let parsedProv = null;
            if (mem.provenance) {
                try { parsedProv = JSON.parse(mem.provenance); } catch { parsedProv = null; }
            }

            let res;
            if (schema.hasStatus && schema.hasInvalidatedReason && schema.hasProvenance) {
                res = await client.query(
                    `INSERT INTO ide_agent_memory (project, category, content, tags, embedding, status, supersedes_id, superseded_by, invalidated_reason, provenance)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id::text as id`,
                    [
                        projectName,
                        mem.category,
                        mem.content,
                        parsedTags,
                        embedStr,
                        mem.status || 'ACTIVE',
                        pgSupersedesId,
                        pgSupersededBy,
                        mem.invalidated_reason || null,
                        parsedProv
                    ]
                );
            } else if (schema.hasStatus) {
                res = await client.query(
                    `INSERT INTO ide_agent_memory (project, category, content, tags, embedding, status, supersedes_id, superseded_by)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id::text as id`,
                    [projectName, mem.category, mem.content, parsedTags, embedStr, mem.status || 'ACTIVE', pgSupersedesId, pgSupersededBy]
                );
            } else {
                res = await client.query(
                    `INSERT INTO ide_agent_memory (project, category, content, tags, embedding)
                     VALUES ($1, $2, $3, $4, $5) RETURNING id::text as id`,
                    [projectName, mem.category, mem.content, parsedTags, embedStr]
                );
            }
            
            const newPgId = res.rows[0].id;
            pushedMemIds.push(newPgId);
            const numNewPgId = Number(newPgId);
            if (Number.isFinite(numNewPgId) && numNewPgId > 0) {
                localToPgId.set(Number(mem.id), numNewPgId);
            }
            const needsDeferredLineage = Boolean(
                (mem.supersedes_id && !pgSupersedesId) ||
                (mem.superseded_by && !pgSupersededBy)
            );
            db.prepare(`UPDATE ide_agent_memory SET pg_id = ?, pg_synced = ? WHERE id = ?`)
              .run(String(newPgId), needsDeferredLineage ? 0 : 1, mem.id);
        }

        // 1b. Sync modified existing memories (status, supersedes_id, superseded_by, invalidated_reason, provenance)
        if (schema.hasStatus) {
            const dirtyMems = db.prepare(`
                SELECT id, pg_id, status, supersedes_id, superseded_by, invalidated_reason, provenance
                FROM ide_agent_memory
                WHERE pg_id IS NOT NULL AND COALESCE(pg_synced, 0) = 0
                ORDER BY id ASC
            `).all();

            for (const mem of dirtyMems) {
                const pgSupersedesId = resolvePgRef(mem.supersedes_id);
                const pgSupersededBy = resolvePgRef(mem.superseded_by);
                let parsedProv = null;
                if (mem.provenance) {
                    try { parsedProv = JSON.parse(mem.provenance); } catch { parsedProv = null; }
                }

                if (schema.hasInvalidatedReason && schema.hasProvenance) {
                    await client.query(
                        `UPDATE ide_agent_memory
                         SET status = $1, supersedes_id = $2, superseded_by = $3, invalidated_reason = $4, provenance = $5, updated_at = CURRENT_TIMESTAMP
                         WHERE id = $6`,
                        [mem.status || 'ACTIVE', pgSupersedesId, pgSupersededBy, mem.invalidated_reason || null, parsedProv, Number(mem.pg_id)]
                    );
                } else {
                    await client.query(
                        `UPDATE ide_agent_memory
                         SET status = $1, supersedes_id = $2, superseded_by = $3
                         WHERE id = $4`,
                        [mem.status || 'ACTIVE', pgSupersedesId, pgSupersededBy, Number(mem.pg_id)]
                    );
                }
                db.prepare(`UPDATE ide_agent_memory SET pg_synced = 1 WHERE id = ?`).run(mem.id);
            }
        }

        // 2. Push unsynced nuggets
        const unsyncedNugs = db.prepare(`SELECT key, value, kind, embedding FROM ide_agent_nuggets WHERE pg_synced = 0`).all();
        const pushedNugIds = [];
        for (const nug of unsyncedNugs) {
             let embedStr = nug.embedding;
             if (embedStr && !embedStr.startsWith('[')) {
                 embedStr = `[${embedStr}]`;
             }
             
             const res = await client.query(
                 `INSERT INTO ide_agent_nuggets (project, key, value, kind, embedding)
                  VALUES ($1, $2, $3, $4, $5)
                  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, embedding = EXCLUDED.embedding, updated_at = CURRENT_TIMESTAMP
                  RETURNING id`,
                 [projectName, nug.key, nug.value, nug.kind, embedStr]
             );
             if (res.rows.length > 0) pushedNugIds.push(res.rows[0].id);
             
             db.prepare(`UPDATE ide_agent_nuggets SET pg_synced = 1 WHERE key = ?`).run(nug.key);
        }
        
        await client.query('COMMIT');
    } catch (e) {
        try { await client.query('ROLLBACK'); } catch {}
        console.error(`[sqlite-engine] Push failed for ${projectName}:`, e.message);
    } finally {
        if (client) client.release();
    }

    if (isHydraEnabled()) {
        await pushHydraProjectMemory(projectName, db);
    }
}

let _hydraClient = null;
let _hydraClientKey = '';

/**
 * Checks whether the optional HydraDB v2 cloud context mirror is configured.
 * @returns {boolean}
 */
export function isHydraEnabled() {
    const key = String(process.env.HYDRADB_API_KEY || '').trim();
    if (!key) return false;
    const syncFlag = String(process.env.HYDRADB_SYNC ?? 'true').toLowerCase().trim();
    return syncFlag !== 'false' && syncFlag !== '0';
}

/**
 * Resolves a cached HydraDbClient instance when HYDRADB_API_KEY is configured.
 * @param {object} [options]
 */
export function getHydraClient(options = {}) {
    if (typeof createHydraDbClient !== 'function') return null;
    const apiKey = options.apiKey || process.env.HYDRADB_API_KEY || '';
    const baseUrl = options.baseUrl || process.env.HYDRADB_BASE_URL || '';
    if (!apiKey) return null;

    const cacheKey = `${apiKey}:${baseUrl}`;
    if (_hydraClient && _hydraClientKey === cacheKey && Object.keys(options).length === 0) {
        return _hydraClient;
    }
    const client = createHydraDbClient({
        apiKey,
        ...(baseUrl ? { baseUrl } : {}),
        database: options.database || process.env.HYDRADB_DATABASE || 'krusch_context',
        collection: options.collection || process.env.HYDRADB_COLLECTION || 'default',
        ...options
    });
    if (Object.keys(options).length === 0) {
        _hydraClient = client;
        _hydraClientKey = cacheKey;
    }
    return client;
}

/**
 * PUSH: Compute Cache (SQLite) -> HydraDB v2 Sub-Second Context & Temporal Knowledge Graph
 * Maps active/superseded memories into HydraDB app_knowledge with explicit relations.ids
 * for superseding lineage edges and file-anchor metadata.
 */
export async function pushHydraProjectMemory(projectName, db, hydraClient = getHydraClient()) {
    if (!hydraClient || !hydraClient.isConfigured() || !db) {
        return { pushedCount: 0, skipped: true };
    }
    if (/^(test_|smoke_)/i.test(String(projectName || '')) && !process.env.HYDRADB_ALLOW_TEST_PUSH) {
        return { pushedCount: 0, skipped: true };
    }

    const safeCollection = String(projectName || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
    const unsyncedRows = db.prepare(`
        SELECT id, category, content, tags, status, supersedes_id, superseded_by, invalidated_reason, provenance, created_at
        FROM ide_agent_memory
        WHERE COALESCE(hydra_synced, 0) = 0
        ORDER BY id ASC
        LIMIT 100
    `).all();

    if (unsyncedRows.length === 0) {
        return { pushedCount: 0, skipped: false };
    }

    const items = unsyncedRows.map((row) => {
        const hydraDocId = `${safeCollection}-mem-${row.id}`;
        const relationIds = [];
        if (row.supersedes_id) {
            relationIds.push(`${safeCollection}-mem-${row.supersedes_id}`);
        }
        let parsedProv = null;
        if (row.provenance) {
            try {
                parsedProv = typeof row.provenance === 'string' ? JSON.parse(row.provenance) : row.provenance;
            } catch {
                parsedProv = null;
            }
        }
        return {
            id: hydraDocId,
            collection: safeCollection,
            title: `[${String(row.category || 'lesson').toUpperCase()}] #${row.id} (${row.status || 'ACTIVE'})`,
            type: String(row.category || 'lesson'),
            timestamp: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
            content: { text: String(row.content || '') },
            tenant_metadata: {
                project: String(projectName || 'default'),
                category: String(row.category || 'lesson'),
                status: String(row.status || 'ACTIVE'),
                local_id: Number(row.id)
            },
            additional_metadata: {
                ...(row.supersedes_id ? { supersedes_id: Number(row.supersedes_id) } : {}),
                ...(row.superseded_by ? { superseded_by: Number(row.superseded_by) } : {}),
                ...(row.invalidated_reason ? { invalidated_reason: String(row.invalidated_reason) } : {}),
                ...(parsedProv?.file ? { file: String(parsedProv.file) } : {}),
                ...(parsedProv?.anchor_hash ? { anchor_hash: String(parsedProv.anchor_hash) } : {})
            },
            ...(relationIds.length > 0
                ? {
                    relations: {
                        ids: relationIds,
                        properties: { edge_type: 'SUPERSEDES' }
                    }
                }
                : {})
        };
    });

    try {
        await hydraClient.ingestAppKnowledge(items, {
            collection: safeCollection,
            upsert: true
        });
        const upd = db.prepare(`
            UPDATE ide_agent_memory
            SET hydra_id = ?, hydra_synced = 1
            WHERE id = ?
        `);
        withTransaction(db, () => {
            for (const row of unsyncedRows) {
                upd.run(`${safeCollection}-mem-${row.id}`, row.id);
            }
        });
        return { pushedCount: unsyncedRows.length, skipped: false };
    } catch (err) {
        console.error(`[sqlite-engine] HydraDB push warning for ${projectName}: ${err.message}`);
        return { pushedCount: 0, skipped: false, error: err.message };
    }
}

/**
 * QUERY: Fetch hybrid + multi-hop knowledge-graph context from HydraDB v2 when on the road.
 */
export async function queryHydraProjectContext(
    projectName,
    queryText,
    {
        maxResults = 8,
        mode = 'thinking',
        hydraClient = getHydraClient()
    } = {}
) {
    if (!hydraClient || !hydraClient.isConfigured() || !queryText || queryText === '*') {
        return null;
    }
    const safeCollection = String(projectName || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
    try {
        return await hydraClient.queryContext({
            query: queryText,
            collection: safeCollection,
            type: 'all',
            queryBy: 'hybrid',
            mode,
            maxResults,
            graphContext: true,
            queryForcefulRelations: true
        });
    } catch (err) {
        console.warn(`[sqlite-engine] HydraDB query fallback warning: ${err.message}`);
        return null;
    }
}

/**
 * Safely closes all cached SQLite project databases.
 */
export function closeAllDatabases() {
    _dbCacheGeneration += 1;
    for (const [, entry] of dbCache.entries()) {
        try {
            if (entry && typeof entry.close === 'function') {
                entry.close();
            }
        } catch (_) {}
    }
    dbCache.clear();
    dbMetaCache.clear();
    _pgSchemaInfo = null;
}
