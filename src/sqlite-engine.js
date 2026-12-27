import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync as NodeSqliteDriver } from 'node:sqlite';
import { pool } from '../db/pool.js';
import { detectCurrentProject, findGitRoot } from './project-helper.js';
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
                body: form,
                signal: AbortSignal.timeout(15000)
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
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(15000)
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
let _txSavepointSeq = 0;
const _txDepthMap = new WeakMap();
const _turnPinnedDbKeys = new Set();
let _turnUnpinTimer = null;

const dbCache = new Map();
const dbMetaCache = new Map();

function _isAsyncFunction(fn) {
    return (
        typeof fn === 'function' &&
        (fn.constructor?.name === 'AsyncFunction' ||
            Object.prototype.toString.call(fn) === '[object AsyncFunction]')
    );
}

function _pinHandleForTurn(cacheKey) {
    if (!cacheKey) return;
    _turnPinnedDbKeys.add(cacheKey);
    if (!_turnUnpinTimer) {
        _turnUnpinTimer = setTimeout(() => {
            _turnPinnedDbKeys.clear();
            _turnUnpinTimer = null;
        }, 0);
        if (typeof _turnUnpinTimer.unref === 'function') {
            _turnUnpinTimer.unref();
        }
    }
}

/**
 * Execute a synchronous transaction on a SQLite handle.
 * Uses BEGIN IMMEDIATE for top-level transactions and SAVEPOINTs for nested calls
 * (including when the caller already opened an external transaction).
 * Rejects async functions before invoking them and never assimilates custom thenables.
 */
export function withTransaction(db, fn) {
    if (_isAsyncFunction(fn)) {
        throw new TypeError('withTransaction callback must be synchronous; received an async function');
    }
    const depth = _txDepthMap.get(db) || 0;
    let hasExternalTx = false;
    if (depth === 0) {
        try {
            hasExternalTx = Boolean(db?.isTransaction);
        } catch {
            hasExternalTx = false;
        }
    }
    const isTop = depth === 0 && !hasExternalTx;
    const spName = `sp_kc_${depth}_${++_txSavepointSeq}`;
    if (isTop) {
        db.exec('BEGIN IMMEDIATE');
    } else {
        db.exec(`SAVEPOINT ${spName}`);
    }
    _txDepthMap.set(db, depth + 1);
    try {
        const result = fn();
        if (result instanceof Promise) {
            result.catch(() => {});
            throw new TypeError('withTransaction callback must be synchronous; received a Promise');
        }
        if (result !== null && (typeof result === 'object' || typeof result === 'function') && typeof result.then === 'function') {
            throw new TypeError('withTransaction callback must be synchronous; received a thenable');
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
    if (cached) return cached.slice();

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
        return typed.slice();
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
    let resolvedCount = 0;
    for (const entry of dbCache.values()) {
        if (entry && typeof entry.then !== 'function') {
            resolvedCount += 1;
        }
    }
    if (resolvedCount <= MAX_OPEN_DBS) return;
    for (const [key, entry] of dbCache.entries()) {
        if (resolvedCount <= MAX_OPEN_DBS) break;
        if (!entry || typeof entry.then === 'function') {
            continue; // Never count or evict in-flight initialization promises
        }
        if (_turnPinnedDbKeys.has(key)) {
            continue; // Never evict handles still pinned for the current burst/turn
        }
        try {
            if (typeof entry.close === 'function') {
                entry.close();
            }
        } catch {}
        dbCache.delete(key);
        dbMetaCache.delete(key);
        resolvedCount -= 1;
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
    const rawSlug = path.basename(String(projectName || 'default')).replace(/[^a-zA-Z0-9_\-\.]/g, '');
    const safeSlug = (!rawSlug || rawSlug === '.' || rawSlug === '..') ? 'default' : rawSlug;
    return path.join(homeDir, '.krusch-context', 'projects', safeSlug, '.agent');
}

/**
 * Canonicalizes a SQLite DB path for cache keying so aliases resolving to the
 * same underlying file share one open DatabaseSync handle.
 * @param {string} dbPath
 * @returns {string}
 */
function _canonicalizeDbCacheKey(dbPath) {
    const resolved = path.resolve(dbPath);
    try {
        if (fs.existsSync(resolved)) {
            return fs.realpathSync(resolved);
        }
        const parent = path.dirname(resolved);
        if (fs.existsSync(parent)) {
            return path.join(fs.realpathSync(parent), path.basename(resolved));
        }
        const grandParent = path.dirname(parent);
        if (fs.existsSync(grandParent)) {
            return path.join(fs.realpathSync(grandParent), path.basename(parent), path.basename(resolved));
        }
    } catch {}
    return resolved;
}

/**
 * Verifies that `.agent` and `context.db` do not escape the project root via symlinks.
 * Exported for reuse across sqlite-engine.js and storage-adapter.js.
 * @param {string} dbPath
 * @param {string} allowedRoot
 */
export function assertSymlinkSafeDbPath(dbPath, allowedRoot) {
    let realRoot;
    try {
        realRoot = fs.existsSync(allowedRoot) ? fs.realpathSync(allowedRoot) : path.resolve(allowedRoot);
    } catch {
        realRoot = path.resolve(allowedRoot);
    }
    const checkTarget = (candidatePath, label) => {
        try {
            fs.lstatSync(candidatePath);
        } catch {
            return; // Path does not exist yet
        }
        let realTarget;
        try {
            realTarget = fs.realpathSync(candidatePath);
        } catch {
            throw new Error(`Refusing SQLite ${label}: unresolvable symlink target`);
        }
        const rel = path.relative(realRoot, realTarget);
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
            throw new Error(`Refusing SQLite ${label}: symlink target escapes project root`);
        }
    };
    const agentDir = path.dirname(dbPath);
    checkTarget(agentDir, 'directory');
    checkTarget(dbPath, 'database path');
}

function _assertSymlinkSafeDbPath(dbPath, allowedRoot) {
    return assertSymlinkSafeDbPath(dbPath, allowedRoot);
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
    const dbPath = path.join(repoPath, '.agent', 'context.db');
    _assertSymlinkSafeDbPath(dbPath, repoPath);
    return dbPath;
}

/**
 * Get or initialize a per-project SQLite database connection.
 * Keys dbCache/dbMetaCache by canonical resolved dbPath so project aliases share one handle,
 * stores a Promise in dbCache to prevent the pull race condition, verifies
 * the underlying file path & inode on cache hits to self-heal rotated/unlinked DBs,
 * enforces LRU eviction, and closes late-resolving handles after closeAllDatabases().
 */
export async function getProjectDb(projectName) {
    if (!projectName) {
        projectName = detectCurrentProject() || 'default';
    }

    const overridePath = resolveSqlitePathOverride();
    const targetDbPath = resolveProjectDbPath(projectName);
    const cacheKey = _canonicalizeDbCacheKey(targetDbPath);
    
    if (dbCache.has(cacheKey)) {
        const cached = dbCache.get(cacheKey);
        if (cached && typeof cached.then !== 'function' && dbMetaCache.has(cacheKey)) {
            const meta = dbMetaCache.get(cacheKey);
            let isStale = false;
            if (overridePath && _canonicalizeDbCacheKey(meta.dbPath) !== _canonicalizeDbCacheKey(overridePath)) {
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
                // Refresh LRU order and protect handle for the current burst/turn
                dbCache.delete(cacheKey);
                dbCache.set(cacheKey, cached);
                _pinHandleForTurn(cacheKey);
                return cached;
            }
            try { cached.close(); } catch {}
            dbCache.delete(cacheKey);
            dbMetaCache.delete(cacheKey);
        } else {
            return cached;
        }
    }
    
    const initGen = _dbCacheGeneration;
    const wrappedPromise = (async () => {
        try {
            const db = await _initProjectDb(projectName, cacheKey);
            if (_dbCacheGeneration !== initGen) {
                if (db && typeof db.close === 'function') {
                    try { db.close(); } catch {}
                }
                if (dbCache.get(cacheKey) === wrappedPromise) {
                    dbCache.delete(cacheKey);
                    dbMetaCache.delete(cacheKey);
                }
                return null;
            }
            if (db) {
                dbCache.set(cacheKey, db);
                _pinHandleForTurn(cacheKey);
                _evictOldestOpenDbIfNeeded();
            } else if (dbCache.get(cacheKey) === wrappedPromise) {
                dbCache.delete(cacheKey);
                dbMetaCache.delete(cacheKey);
            }
            return db;
        } catch (e) {
            if (dbCache.get(cacheKey) === wrappedPromise) {
                dbCache.delete(cacheKey);
                dbMetaCache.delete(cacheKey);
            }
            throw e;
        }
    })();
    dbCache.set(cacheKey, wrappedPromise);
    return wrappedPromise;
}

/**
 * Resolves repository path for a project name.
 */
export function resolveProjectPath(projectName) {
    const rawProject = String(projectName || '').trim();
    // 1. Current workspace match (resolve against enclosing Git root, not arbitrary cwd subdir)
    const detected = detectCurrentProject();
    if (!rawProject || rawProject === detected || rawProject === 'default') {
        return findGitRoot(process.cwd()) || process.cwd();
    }
    
    // Sanitize projectName to strip slashes and prevent directory traversal
    const safeProjectName = path.basename(rawProject).replace(/[^a-zA-Z0-9_\-\.]/g, '');
    if (!safeProjectName || safeProjectName === '.' || safeProjectName === '..') {
        return findGitRoot(process.cwd()) || process.cwd();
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
            try {
                const realRoot = fs.realpathSync(projectsRoot);
                const realSibling = fs.realpathSync(siblingPath);
                const realRel = path.relative(realRoot, realSibling);
                if (realRel.startsWith('..') || path.isAbsolute(realRel) || realRel === '') {
                    continue;
                }
            } catch {
                continue;
            }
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
            sync_uuid TEXT,
            sync_gen INTEGER DEFAULT 0,
            hydra_id TEXT,
            hydra_synced BOOLEAN DEFAULT 0,
            last_accessed_at DATETIME,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS ide_agent_nuggets (
            key TEXT NOT NULL,
            project TEXT,
            value TEXT NOT NULL,
            kind TEXT NOT NULL,
            embedding TEXT,
            pg_synced BOOLEAN DEFAULT 0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS ide_agent_sync_state (
            project TEXT PRIMARY KEY,
            cursor_updated_at TEXT,
            cursor_id INTEGER DEFAULT 0,
            has_more INTEGER DEFAULT 0,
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
        `ALTER TABLE ide_agent_memory ADD COLUMN sync_uuid TEXT;`,
        `ALTER TABLE ide_agent_memory ADD COLUMN sync_gen INTEGER DEFAULT 0;`,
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

    // Migrate legacy single-column PRIMARY KEY(key) on ide_agent_nuggets to project-scoped uniqueness
    const nugCols = db.prepare(`PRAGMA table_info(ide_agent_nuggets)`).all();
    const keyCol = nugCols.find((c) => c.name === 'key');
    const projCol = nugCols.find((c) => c.name === 'project');
    if (keyCol && Number(keyCol.pk) === 1 && (!projCol || Number(projCol.pk) === 0)) {
        withTransaction(db, () => {
            db.exec(`DROP INDEX IF EXISTS idx_nuggets_key;`);
            db.exec(`ALTER TABLE ide_agent_nuggets RENAME TO ide_agent_nuggets_legacy_mig;`);
            db.exec(`
                CREATE TABLE ide_agent_nuggets (
                    key TEXT NOT NULL,
                    project TEXT,
                    value TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    embedding TEXT,
                    pg_synced BOOLEAN DEFAULT 0,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
            `);
            db.exec(`
                INSERT OR IGNORE INTO ide_agent_nuggets (key, project, value, kind, embedding, pg_synced, created_at, updated_at)
                SELECT key, project, value, kind, embedding, COALESCE(pg_synced, 0), created_at, updated_at
                FROM ide_agent_nuggets_legacy_mig;
            `);
            db.exec(`DROP TABLE ide_agent_nuggets_legacy_mig;`);
        });
    }

    // Backfill durable sync_uuid on any existing rows lacking one
    ensureMemorySyncUuids(db);

    // Performance Indexes & mutation-generation trigger
    db.exec(`
        DROP INDEX IF EXISTS idx_nuggets_key;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_nuggets_project_key ON ide_agent_nuggets(COALESCE(project, ''), key);
        CREATE INDEX IF NOT EXISTS idx_nuggets_project ON ide_agent_nuggets(project);
        CREATE INDEX IF NOT EXISTS idx_memory_status_cat ON ide_agent_memory(status, category);
        CREATE INDEX IF NOT EXISTS idx_memory_created_at ON ide_agent_memory(created_at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_memory_pg_id ON ide_agent_memory(pg_id);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_sync_uuid ON ide_agent_memory(sync_uuid) WHERE sync_uuid IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_feedback_project_rule ON auditor_feedback(project, rule_id);
        CREATE TRIGGER IF NOT EXISTS trg_ide_memory_sync_gen_au
        AFTER UPDATE OF content, category, tags, embedding, embedding_blob, status, supersedes_id, superseded_by, invalidated_reason, provenance, valid_until
        ON ide_agent_memory
        WHEN COALESCE(NEW.sync_gen, 0) = COALESCE(OLD.sync_gen, 0)
        BEGIN
            UPDATE ide_agent_memory SET sync_gen = COALESCE(OLD.sync_gen, 0) + 1 WHERE id = NEW.id;
        END;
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
 * Backfills `sync_uuid` (via crypto.randomUUID) on any local memory rows lacking one.
 * @param {import('node:sqlite').DatabaseSync} db
 */
function ensureMemorySyncUuids(db) {
    const missing = db.prepare(`SELECT id FROM ide_agent_memory WHERE sync_uuid IS NULL OR sync_uuid = ''`).all();
    if (missing.length === 0) return;
    const upd = db.prepare(`UPDATE ide_agent_memory SET sync_uuid = ? WHERE id = ? AND (sync_uuid IS NULL OR sync_uuid = '')`);
    withTransaction(db, () => {
        for (const r of missing) {
            upd.run(crypto.randomUUID(), r.id);
        }
    });
}

/**
 * Internal: Creates, migrates, and seeds a project SQLite database.
 */
async function _initProjectDb(projectName, cacheKey = null) {
    const overridePath = resolveSqlitePathOverride();
    const repoPath = overridePath ? null : resolveProjectPath(projectName);
    let dbPath = overridePath || path.join(repoPath, '.agent', 'context.db');
    if (!overridePath) {
        _assertSymlinkSafeDbPath(dbPath, repoPath);
    }

    const openAndInit = (candidateDbPath, allowedRoot) => {
        const candidateAgentDir = path.dirname(candidateDbPath);
        if (!fs.existsSync(candidateAgentDir)) {
            fs.mkdirSync(candidateAgentDir, { recursive: true });
        }
        if (allowedRoot) {
            _assertSymlinkSafeDbPath(candidateDbPath, allowedRoot);
        }
        const handle = _openAndCheckProjectDb(candidateDbPath);
        try {
            // Polyfill db.transaction for better-sqlite3 compatibility
            handle.transaction = (fn) => (...args) => {
                if (_isAsyncFunction(fn)) {
                    throw new TypeError('db.transaction callback must be synchronous; received an async function');
                }
                return withTransaction(handle, () => fn(...args));
            };

            ensureCanonicalSqliteSchema(handle);
            return handle;
        } catch (schemaErr) {
            try { handle.close(); } catch {}
            throw schemaErr;
        }
    };

    let db = null;
    try {
        db = openAndInit(dbPath, overridePath ? null : repoPath);
    } catch (openErr) {
        if (overridePath || !isReadOnlyOrPermError(openErr)) {
            throw openErr;
        }
        const fallbackAgentDir = resolveFallbackAgentDir(projectName);
        const fallbackDbPath = path.join(fallbackAgentDir, 'context.db');
        if (fallbackDbPath === dbPath) {
            throw openErr;
        }
        try {
            db = openAndInit(fallbackDbPath, path.dirname(fallbackAgentDir));
            dbPath = fallbackDbPath;
        } catch {
            throw openErr;
        }
    }

    try {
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
        const metaKey = cacheKey || _canonicalizeDbCacheKey(dbPath);
        dbMetaCache.set(metaKey, { dbPath, ino: st.ino, fromOverride: Boolean(overridePath) });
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
    'sync_uuid',
    'sync_gen',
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

let _pgSchemaInfoCache = new WeakMap();
const _dbSyncLocks = new WeakMap();
const _pushLocks = new Map();

async function withDbSyncLock(db, fallbackKey, fn) {
    if (db && typeof db === 'object') {
        const prev = _dbSyncLocks.get(db) || Promise.resolve();
        const current = prev.catch(() => {}).then(fn);
        _dbSyncLocks.set(db, current);
        try {
            return await current;
        } finally {
            if (_dbSyncLocks.get(db) === current) {
                _dbSyncLocks.delete(db);
            }
        }
    }
    const lockKey = String(fallbackKey || 'default').trim() || 'default';
    const prev = _pushLocks.get(lockKey) || Promise.resolve();
    const current = prev.catch(() => {}).then(fn);
    _pushLocks.set(lockKey, current);
    try {
        return await current;
    } finally {
        if (_pushLocks.get(lockKey) === current) {
            _pushLocks.delete(lockKey);
        }
    }
}

function isPgConfigured() {
    return Boolean(process.env.DATABASE_URL || process.env.DBOS_DATABASE_URL || process.env.DB_PASSWORD);
}

/**
 * Parses a SQLite UTC timestamp ('YYYY-MM-DD HH:MM:SS'), ISO-8601 string, Date, or epoch ms
 * strictly as UTC so mixed PG + SQLite comparisons never skew on non-UTC hosts.
 * @param {unknown} raw
 * @returns {Date|null}
 */
export function parseUtcTimestamp(raw) {
    if (raw === null || raw === undefined || raw === '') return null;
    if (raw instanceof Date) {
        return Number.isFinite(raw.getTime()) ? raw : null;
    }
    if (typeof raw === 'number') {
        if (!Number.isFinite(raw)) return null;
        const d = new Date(raw);
        return Number.isFinite(d.getTime()) ? d : null;
    }
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const normalized = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(trimmed)
        ? `${trimmed.replace(' ', 'T')}Z`
        : trimmed;
    const d = new Date(normalized);
    return Number.isFinite(d.getTime()) ? d : null;
}

function safeIsoTimestamp(raw, fallbackIso = new Date().toISOString()) {
    const d = parseUtcTimestamp(raw);
    return d ? d.toISOString() : fallbackIso;
}

function toSqliteTimestamp(raw) {
    const d = parseUtcTimestamp(raw);
    if (!d) return null;
    return d.toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * Parses PostgreSQL TEXT[] literal strings (e.g. `{a,"b,c",NULL}`), JSON arrays, or JS arrays
 * into a canonical JSON array string (or null when empty/null).
 * @param {unknown} rawTags
 * @returns {string|null}
 */
export function normalizePgTagsToJson(rawTags) {
    if (rawTags === null || rawTags === undefined) return null;
    if (Array.isArray(rawTags)) {
        return JSON.stringify(rawTags.filter((v) => v !== null && v !== undefined).map((v) => String(v)));
    }
    if (typeof rawTags !== 'string') return null;
    const trimmed = rawTags.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('[')) {
        try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) {
                return JSON.stringify(parsed.filter((v) => v !== null && v !== undefined).map((v) => String(v)));
            }
        } catch {}
    }
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        const inner = trimmed.slice(1, -1);
        if (inner === '') return JSON.stringify([]);
        const items = [];
        let i = 0;
        while (i < inner.length) {
            if (inner[i] === '"') {
                i += 1;
                let buf = '';
                while (i < inner.length) {
                    const ch = inner[i];
                    if (ch === '\\' && i + 1 < inner.length) {
                        buf += inner[i + 1];
                        i += 2;
                    } else if (ch === '"') {
                        i += 1;
                        break;
                    } else {
                        buf += ch;
                        i += 1;
                    }
                }
                items.push(buf);
                while (i < inner.length && inner[i] !== ',') i += 1;
                if (inner[i] === ',') i += 1;
            } else {
                const start = i;
                while (i < inner.length && inner[i] !== ',') i += 1;
                const token = inner.slice(start, i);
                if (token.toUpperCase() !== 'NULL') items.push(token);
                if (inner[i] === ',') i += 1;
            }
        }
        return JSON.stringify(items);
    }
    return JSON.stringify([trimmed]);
}

function parseTagsForPg(rawTags, tagsIsArray) {
    if (rawTags === null || rawTags === undefined || rawTags === '') return null;
    if (tagsIsArray) {
        if (Array.isArray(rawTags)) return rawTags.map(String);
        try {
            const parsed = JSON.parse(rawTags);
            return Array.isArray(parsed) ? parsed.map(String) : [String(rawTags)];
        } catch {
            return [String(rawTags)];
        }
    }
    return String(rawTags);
}

async function getPgSchemaInfo(client, poolRef = pool) {
    const cacheOwner = (poolRef && (typeof poolRef === 'object' || typeof poolRef === 'function')) ? poolRef : pool;
    const existingPoolMap = _pgSchemaInfoCache.get(cacheOwner);
    let activeSchema = null;
    if (existingPoolMap) {
        if (existingPoolMap.size === 1 && existingPoolMap.has('__default__') && !existingPoolMap.get('__default__').schemaName) {
            return existingPoolMap.get('__default__');
        }
        if (existingPoolMap.size > 0) {
            try {
                const sRes = await client.query(`SELECT current_schema() AS schema_name`);
                const sName = sRes?.rows?.[0]?.schema_name;
                if (typeof sName === 'string' && sName) {
                    activeSchema = sName;
                    if (existingPoolMap.has(sName)) return existingPoolMap.get(sName);
                } else if (existingPoolMap.has('__default__')) {
                    return existingPoolMap.get('__default__');
                }
            } catch {
                if (existingPoolMap.has('__default__')) return existingPoolMap.get('__default__');
            }
        }
    }
    try {
        const res = await client.query(
            `SELECT column_name, data_type, current_schema() AS schema_name
             FROM information_schema.columns
             WHERE table_schema = current_schema()
               AND table_name = 'ide_agent_memory'`
        );
        const rows = Array.isArray(res?.rows) ? res.rows : [];
        if (rows.length === 0) {
            console.warn('[sqlite-engine] PostgreSQL schema inspection returned 0 columns for ide_agent_memory; failing closed.');
            return null;
        }
        const cols = new Map(rows.map(r => [r.column_name, r.data_type]));

        let hasSyncUuidUniqueIndex = false;
        let hasNuggetsProjectKeyIndex = false;
        try {
            const idxRes = await client.query(
                `SELECT indexname, indexdef
                 FROM pg_indexes
                 WHERE schemaname = current_schema()
                   AND tablename IN ('ide_agent_memory', 'ide_agent_nuggets')`
            );
            for (const idx of Array.isArray(idxRes?.rows) ? idxRes.rows : []) {
                const name = String(idx.indexname || '').toLowerCase();
                const def = String(idx.indexdef || '').toLowerCase();
                if (
                    name === 'idx_agent_memory_project_sync_uuid' ||
                    (def.includes('unique') && def.includes('sync_uuid') && def.includes('coalesce(project'))
                ) {
                    hasSyncUuidUniqueIndex = true;
                }
                if (
                    name === 'idx_agent_nuggets_project_key' ||
                    (def.includes('unique') && def.includes('coalesce(project') && def.includes('key'))
                ) {
                    hasNuggetsProjectKeyIndex = true;
                }
            }
        } catch {
            // Optional index probe: safe fallback to non-index DDL when unavailable
        }

        const detectedSchema = activeSchema || rows.find((r) => typeof r?.schema_name === 'string' && r.schema_name)?.schema_name || null;
        const info = {
            schemaName: detectedSchema,
            idIsUuid: String(cols.get('id') || '').toLowerCase() === 'uuid',
            hasStatus: cols.has('status'),
            hasSupersedesId: cols.has('supersedes_id'),
            hasSupersededBy: cols.has('superseded_by'),
            hasInvalidatedReason: cols.has('invalidated_reason'),
            hasProvenance: cols.has('provenance'),
            hasValidUntil: cols.has('valid_until'),
            hasCreatedAt: cols.has('created_at'),
            hasUpdatedAt: cols.has('updated_at'),
            hasSyncUuid: cols.has('sync_uuid'),
            hasSyncUuidUniqueIndex,
            hasNuggetsProjectKeyIndex,
            tagsIsArray: cols.get('tags') === 'ARRAY'
        };
        let poolMap = _pgSchemaInfoCache.get(cacheOwner);
        if (!poolMap) {
            poolMap = new Map();
            _pgSchemaInfoCache.set(cacheOwner, poolMap);
        }
        poolMap.set(detectedSchema || '__default__', info);
        return info;
    } catch (err) {
        console.warn(`[sqlite-engine] Failed to inspect PostgreSQL schema (failing closed): ${err?.message || err}`);
        return null;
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

function _parsePositiveIntLimit(raw, fallback, max = Infinity, label = 'limit') {
    if (raw === undefined || raw === null) return fallback;
    const num = Number(raw);
    if (!Number.isInteger(num) || num <= 0) {
        throw new RangeError(`Invalid ${label}: ${raw}. Must be a positive integer.`);
    }
    return Math.min(num, max);
}

function _normalizePgCursorTs(raw, fallback = '1970-01-01T00:00:00.000Z') {
    if (raw === null || raw === undefined || raw === '') return fallback;
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}(:?\d{2})?)$/i.test(trimmed)) {
            return trimmed;
        }
        if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(trimmed)) {
            return `${trimmed.replace(' ', 'T')}Z`;
        }
    }
    return safeIsoTimestamp(raw, fallback);
}

const PG_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PG_NIL_UUID = '00000000-0000-0000-0000-000000000000';

function normalizePgIdParam(rawPgId, idIsUuid) {
    if (rawPgId === null || rawPgId === undefined) return null;
    const str = String(rawPgId).trim();
    if (!str) return null;
    if (idIsUuid) {
        return PG_UUID_RE.test(str) ? str.toLowerCase() : null;
    }
    const num = Number(str);
    return Number.isInteger(num) && num > 0 ? num : null;
}

/**
 * PULL: Object Storage (Postgres) -> Compute Cache (SQLite)
 * Serialized on the same DB-scoped lock as pushProjectMemory so stale pulls never undo pushes.
 */
export async function pullProjectMemory(projectName, db, _pool = pool, options = {}) {
    return withDbSyncLock(db, projectName, () => _pullProjectMemoryImpl(projectName, db, _pool, options));
}

async function _pullProjectMemoryImpl(projectName, db, _pool = pool, options = {}) {
    if (_pool === pool && !isPgConfigured()) {
        return { ok: true, pulledCount: 0, updatedCount: 0, deletedNuggets: 0, skipped: true };
    }
    if (_pool === pool && /^(test_|smoke_)/i.test(String(projectName || ''))) {
        return { ok: true, pulledCount: 0, updatedCount: 0, deletedNuggets: 0, skipped: true };
    }

    const batchSize = _parsePositiveIntLimit(options.batchSize, 500, 1000, 'batchSize');
    const maxRows = _parsePositiveIntLimit(options.maxRows, 5000, Number.MAX_SAFE_INTEGER, 'maxRows');

    let client;
    try {
        client = await _pool.connect();
    } catch (err) {
        console.warn(`[sqlite-engine] Pull skipped for ${projectName} (PG connect failed): ${err?.message || err}`);
        return { ok: false, pulledCount: 0, updatedCount: 0, deletedNuggets: 0, skipped: true, error: err?.message || String(err) };
    }

    let pulledCount = 0;
    let updatedCount = 0;
    let deletedNuggets = 0;
    let hasMore = false;
    let nextCursor = null;

    try {
        const schema = await getPgSchemaInfo(client, _pool);
        if (!schema) {
            return { ok: false, pulledCount: 0, updatedCount: 0, deletedNuggets: 0, skipped: true, error: 'Failed to inspect PostgreSQL schema' };
        }

        // 1. Pull Episodic Memories via paginated cursor (ORDER BY ide_agent_memory.updated_at ASC, ide_agent_memory.id ASC)
        const selectCols = [
            'ide_agent_memory.id::text AS id',
            'ide_agent_memory.category',
            'ide_agent_memory.content',
            schema.tagsIsArray
                ? `CASE WHEN ide_agent_memory.tags IS NULL THEN NULL ELSE array_to_json(ide_agent_memory.tags)::text END AS tags`
                : 'ide_agent_memory.tags::text AS tags',
            'ide_agent_memory.embedding::text AS embedding'
        ];
        if (schema.hasStatus) selectCols.push('ide_agent_memory.status');
        if (schema.hasSupersedesId) selectCols.push('ide_agent_memory.supersedes_id');
        if (schema.hasSupersededBy) selectCols.push('ide_agent_memory.superseded_by');
        if (schema.hasInvalidatedReason) selectCols.push('ide_agent_memory.invalidated_reason');
        if (schema.hasProvenance) selectCols.push('ide_agent_memory.provenance');
        if (schema.hasValidUntil) selectCols.push('ide_agent_memory.valid_until');
        if (schema.hasCreatedAt) selectCols.push('ide_agent_memory.created_at');
        if (schema.hasUpdatedAt) {
            selectCols.push('ide_agent_memory.updated_at');
            selectCols.push('ide_agent_memory.updated_at::text AS updated_at_cursor');
        }
        if (schema.hasSyncUuid) selectCols.push('ide_agent_memory.sync_uuid');

        let savedCursor = null;
        if (options.since === undefined || options.since === null) {
            try {
                savedCursor = db.prepare(
                    `SELECT cursor_updated_at, cursor_id FROM ide_agent_sync_state WHERE project = ? LIMIT 1`
                ).get(projectName);
            } catch {
                savedCursor = null;
            }
        }

        const allMemRows = [];
        let cursorUpdatedAt = options.since !== undefined && options.since !== null
            ? _normalizePgCursorTs(options.since, '1970-01-01T00:00:00.000Z')
            : _normalizePgCursorTs(savedCursor?.cursor_updated_at, '1970-01-01T00:00:00.000Z');
        let cursorId = schema.idIsUuid
            ? ((options.since === undefined || options.since === null)
                ? (normalizePgIdParam(savedCursor?.cursor_id, true) || PG_NIL_UUID)
                : PG_NIL_UUID)
            : ((options.since === undefined || options.since === null) && Number.isFinite(Number(savedCursor?.cursor_id))
                ? Math.max(0, Math.floor(Number(savedCursor.cursor_id)))
                : 0);

        if (schema.hasUpdatedAt) {
            while (allMemRows.length < maxRows) {
                const pageLimit = Math.min(batchSize, maxRows - allMemRows.length);
                const memQuery = `
                    SELECT ${selectCols.join(', ')}
                    FROM ide_agent_memory
                    WHERE ide_agent_memory.project = $1
                      AND (ide_agent_memory.updated_at > $2::timestamptz OR (ide_agent_memory.updated_at = $2::timestamptz AND ide_agent_memory.id > $3))
                    ORDER BY ide_agent_memory.updated_at ASC, ide_agent_memory.id ASC
                    LIMIT $4
                `;
                const memRes = await client.query(memQuery, [projectName, cursorUpdatedAt, cursorId, pageLimit]);
                const rows = Array.isArray(memRes?.rows) ? memRes.rows : [];
                if (rows.length === 0) {
                    hasMore = false;
                    break;
                }
                allMemRows.push(...rows);
                const last = rows[rows.length - 1];
                const lastId = normalizePgIdParam(last.id, schema.idIsUuid);
                const rawNextTs = last.updated_at_cursor ?? last.updated_at;
                const nextTs = rawNextTs ? _normalizePgCursorTs(rawNextTs, cursorUpdatedAt) : cursorUpdatedAt;
                const idAdvanced = lastId !== null && (
                    schema.idIsUuid
                        ? lastId > String(cursorId).toLowerCase()
                        : lastId > cursorId
                );
                if (nextTs === cursorUpdatedAt && !idAdvanced) {
                    hasMore = false;
                    break;
                }
                cursorUpdatedAt = nextTs;
                if (lastId !== null) cursorId = lastId;
                if (rows.length < pageLimit) {
                    hasMore = false;
                    break;
                }
                if (allMemRows.length >= maxRows) {
                    hasMore = true;
                }
            }
            nextCursor = { updatedAt: cursorUpdatedAt, id: cursorId };
        } else {
            while (allMemRows.length < maxRows) {
                const pageLimit = Math.min(batchSize, maxRows - allMemRows.length);
                const memQuery = `
                    SELECT ${selectCols.join(', ')}
                    FROM ide_agent_memory
                    WHERE ide_agent_memory.project = $1 AND ide_agent_memory.id > $2
                    ORDER BY ide_agent_memory.id ASC
                    LIMIT $3
                `;
                const memRes = await client.query(memQuery, [projectName, cursorId, pageLimit]);
                const rows = Array.isArray(memRes?.rows) ? memRes.rows : [];
                if (rows.length === 0) {
                    hasMore = false;
                    break;
                }
                allMemRows.push(...rows);
                const lastId = normalizePgIdParam(rows[rows.length - 1].id, schema.idIsUuid);
                const idAdvanced = lastId !== null && (
                    schema.idIsUuid
                        ? lastId > String(cursorId).toLowerCase()
                        : lastId > cursorId
                );
                if (!idAdvanced) {
                    hasMore = false;
                    break;
                }
                cursorId = lastId;
                if (rows.length < pageLimit) {
                    hasMore = false;
                    break;
                }
                if (allMemRows.length >= maxRows) {
                    hasMore = true;
                }
            }
            nextCursor = { updatedAt: null, id: cursorId };
        }

        const findByPgId = db.prepare(`
            SELECT id, pg_id, pg_synced, category, content, tags, embedding, status,
                   supersedes_id, superseded_by, invalidated_reason, provenance, valid_until, sync_uuid
            FROM ide_agent_memory
            WHERE pg_id = ? AND (project = ? OR project IS NULL)
            LIMIT 1
        `);
        const findBySyncUuid = db.prepare(`
            SELECT id, pg_id, pg_synced, category, content, tags, embedding, status,
                   supersedes_id, superseded_by, invalidated_reason, provenance, valid_until, sync_uuid
            FROM ide_agent_memory
            WHERE sync_uuid = ? AND (project = ? OR project IS NULL)
            LIMIT 1
        `);
        const findByContent = db.prepare(`
            SELECT id, pg_id, pg_synced, status, sync_uuid
            FROM ide_agent_memory
            WHERE category = ? AND content = ? AND status = 'ACTIVE'
              AND pg_id IS NULL
              AND (sync_uuid IS NULL OR sync_uuid = '' OR sync_uuid = ?)
              AND (project = ? OR project IS NULL)
            LIMIT 1
        `);
        const findByContentAndStatus = db.prepare(`
            SELECT id, pg_id, pg_synced, status, sync_uuid
            FROM ide_agent_memory
            WHERE category = ? AND content = ? AND status = ?
              AND pg_id IS NULL
              AND (sync_uuid IS NULL OR sync_uuid = '' OR sync_uuid = ?)
              AND (project = ? OR project IS NULL)
            LIMIT 1
        `);
        const insertMem = db.prepare(`
            INSERT INTO ide_agent_memory (
                pg_id, project, category, content, tags, embedding, embedding_blob, status,
                supersedes_id, superseded_by, invalidated_reason, provenance, valid_until,
                sync_uuid, created_at, updated_at, pg_synced
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), COALESCE(?, CURRENT_TIMESTAMP), 1)
        `);
        const reconcilePgId = db.prepare(`
            UPDATE ide_agent_memory
            SET pg_id = ?, sync_uuid = COALESCE(sync_uuid, ?), project = COALESCE(project, ?)
            WHERE id = ? AND pg_id IS NULL
        `);
        const updateSyncedMem = db.prepare(`
            UPDATE ide_agent_memory
            SET category = ?,
                content = ?,
                tags = ?,
                embedding = ?,
                embedding_blob = ?,
                status = ?,
                supersedes_id = ?,
                superseded_by = ?,
                invalidated_reason = ?,
                provenance = ?,
                valid_until = ?,
                sync_uuid = COALESCE(?, sync_uuid),
                updated_at = COALESCE(?, CURRENT_TIMESTAMP),
                hydra_synced = 0
            WHERE pg_id = ? AND pg_synced = 1 AND (project = ? OR project IS NULL)
        `);
        const updateInsertedLineage = db.prepare(`
            UPDATE ide_agent_memory
            SET supersedes_id = ?, superseded_by = ?
            WHERE id = ?
        `);

        withTransaction(db, () => {
            const pgToLocalId = new Map();
            const existingMapped = db.prepare(
                `SELECT id, pg_id FROM ide_agent_memory WHERE pg_id IS NOT NULL AND (project = ? OR project IS NULL)`
            ).all(projectName);
            for (const r of existingMapped) {
                const pgKey = normalizePgIdParam(r.pg_id, schema.idIsUuid);
                if (pgKey !== null) {
                    pgToLocalId.set(pgKey, Number(r.id));
                }
            }
            const resolveLocalRef = (pgRef) => {
                const pgKey = normalizePgIdParam(pgRef, schema.idIsUuid);
                if (pgKey === null) return null;
                return pgToLocalId.get(pgKey) ?? null;
            };

            const pendingActions = [];

            for (const row of allMemRows) {
                if (row.id === null || row.id === undefined) continue;
                const pgIdStr = String(row.id);
                const pgKey = normalizePgIdParam(row.id, schema.idIsUuid);
                const normCat = normalizeLegacyCat(row.category);
                const normContent = String(row.content ?? '');
                const normTags = normalizePgTagsToJson(row.tags);
                const normEmbed = row.embedding !== undefined && row.embedding !== null ? String(row.embedding) : null;
                const normStatus = String(row.status || 'ACTIVE').trim().toUpperCase();
                const normReason = row.invalidated_reason !== undefined && row.invalidated_reason !== null
                    ? String(row.invalidated_reason)
                    : null;
                const serializedProv = serializeProvenance(row.provenance);
                const normValidUntil = toSqliteTimestamp(row.valid_until);
                const normCreatedAt = toSqliteTimestamp(row.created_at);
                const normUpdatedAt = toSqliteTimestamp(row.updated_at);
                const remoteSyncUuid = row.sync_uuid ? String(row.sync_uuid) : null;

                let existing = findByPgId.get(pgIdStr, projectName);
                if (!existing && remoteSyncUuid) {
                    const uuidMatch = findBySyncUuid.get(remoteSyncUuid, projectName);
                    if (uuidMatch) {
                        if (uuidMatch.pg_id === null || uuidMatch.pg_id === undefined) {
                            reconcilePgId.run(pgIdStr, remoteSyncUuid, projectName, uuidMatch.id);
                            uuidMatch.pg_id = pgIdStr;
                            if (pgKey !== null) {
                                pgToLocalId.set(pgKey, Number(uuidMatch.id));
                            }
                        }
                        existing = uuidMatch;
                    }
                }

                if (existing) {
                    pendingActions.push({
                        type: 'existing',
                        existing,
                        row,
                        pgIdStr,
                        normCat,
                        normContent,
                        normTags,
                        normEmbed,
                        normStatus,
                        normReason,
                        serializedProv,
                        normValidUntil,
                        normUpdatedAt,
                        remoteSyncUuid
                    });
                    continue;
                }

                const contentMatch = normStatus === 'ACTIVE'
                    ? findByContent.get(normCat, normContent, remoteSyncUuid || '', projectName)
                    : findByContentAndStatus.get(normCat, normContent, normStatus, remoteSyncUuid || '', projectName);

                if (contentMatch) {
                    if (contentMatch.pg_id === null || contentMatch.pg_id === undefined) {
                        reconcilePgId.run(pgIdStr, remoteSyncUuid || crypto.randomUUID(), projectName, contentMatch.id);
                        if (pgKey !== null) {
                            pgToLocalId.set(pgKey, Number(contentMatch.id));
                        }
                    }
                    continue;
                }

                const initSupersedes = resolveLocalRef(row.supersedes_id);
                const initSupersededBy = resolveLocalRef(row.superseded_by);
                const info = insertMem.run(
                    pgIdStr,
                    projectName,
                    normCat,
                    normContent,
                    normTags,
                    normEmbed,
                    encodeEmbeddingBlob(normEmbed),
                    normStatus,
                    initSupersedes,
                    initSupersededBy,
                    normReason,
                    serializedProv,
                    normValidUntil,
                    remoteSyncUuid || crypto.randomUUID(),
                    normCreatedAt,
                    normUpdatedAt
                );
                pulledCount += 1;
                const localId = Number(info.lastInsertRowid);
                if (pgKey !== null) {
                    pgToLocalId.set(pgKey, localId);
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

            for (const action of pendingActions) {
                if (action.type === 'inserted') {
                    const finalSupersedes = resolveLocalRef(action.row.supersedes_id);
                    const finalSupersededBy = resolveLocalRef(action.row.superseded_by);
                    if (finalSupersedes !== action.initSupersedes || finalSupersededBy !== action.initSupersededBy) {
                        updateInsertedLineage.run(finalSupersedes, finalSupersededBy, action.localId);
                    }
                } else if (action.type === 'existing') {
                    const {
                        existing,
                        row,
                        pgIdStr,
                        normCat,
                        normContent,
                        normTags,
                        normEmbed,
                        normStatus,
                        normReason,
                        serializedProv,
                        normValidUntil,
                        normUpdatedAt,
                        remoteSyncUuid
                    } = action;
                    if (Number(existing.pg_synced) === 1) {
                        const localStatus = String(existing.status || 'ACTIVE').trim().toUpperCase();
                        const nextStatus = schema.hasStatus ? normStatus : localStatus;
                        const nextSupersedes = schema.hasSupersedesId
                            ? resolveLocalRef(row.supersedes_id)
                            : (existing.supersedes_id ?? null);
                        const nextSupersededBy = schema.hasSupersededBy
                            ? resolveLocalRef(row.superseded_by)
                            : (existing.superseded_by ?? null);
                        const nextReason = schema.hasInvalidatedReason
                            ? normReason
                            : (existing.invalidated_reason ?? null);
                        const nextProv = schema.hasProvenance
                            ? serializedProv
                            : (existing.provenance ?? null);
                        const nextValidUntil = schema.hasValidUntil
                            ? normValidUntil
                            : (existing.valid_until ?? null);
                        const nextTags = normTags;
                        const nextEmbed = normEmbed;
                        const nextSyncUuid = remoteSyncUuid || existing.sync_uuid || null;

                        const hasChanges =
                            normCat !== existing.category ||
                            normContent !== String(existing.content ?? '') ||
                            (nextTags ?? null) !== (existing.tags ?? null) ||
                            (nextEmbed ?? null) !== (existing.embedding ?? null) ||
                            nextStatus !== localStatus ||
                            nextSupersedes !== (existing.supersedes_id ?? null) ||
                            nextSupersededBy !== (existing.superseded_by ?? null) ||
                            nextReason !== (existing.invalidated_reason ?? null) ||
                            nextProv !== (existing.provenance ?? null) ||
                            nextValidUntil !== (existing.valid_until ?? null) ||
                            nextSyncUuid !== (existing.sync_uuid ?? null);

                        if (hasChanges) {
                            updateSyncedMem.run(
                                normCat,
                                normContent,
                                nextTags,
                                nextEmbed,
                                encodeEmbeddingBlob(nextEmbed),
                                nextStatus,
                                nextSupersedes,
                                nextSupersededBy,
                                nextReason,
                                nextProv,
                                nextValidUntil,
                                remoteSyncUuid,
                                normUpdatedAt,
                                pgIdStr,
                                projectName
                            );
                            updatedCount += 1;
                        }
                    }
                }
            }

            if ((options.since === undefined || options.since === null) && nextCursor) {
                try {
                    db.prepare(`
                        INSERT INTO ide_agent_sync_state (project, cursor_updated_at, cursor_id, has_more, updated_at)
                        VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
                        ON CONFLICT (project) DO UPDATE SET
                            cursor_updated_at = excluded.cursor_updated_at,
                            cursor_id = excluded.cursor_id,
                            has_more = excluded.has_more,
                            updated_at = CURRENT_TIMESTAMP
                    `).run(projectName, nextCursor.updatedAt, nextCursor.id, hasMore ? 1 : 0);
                } catch {}
            }
        });

        // 2. Pull Nuggets (scoped by project for shared SQLITE_PATH safety)
        const nugRes = await client.query(
            `SELECT key, project, value, kind, embedding::text as embedding, created_at, updated_at
             FROM ide_agent_nuggets
             WHERE project = $1`,
            [projectName]
        );
        const nugRows = Array.isArray(nugRes?.rows) ? nugRes.rows : [];
        const findNug = db.prepare(`SELECT key, project, value, kind, embedding, pg_synced FROM ide_agent_nuggets WHERE key = ? AND project = ? LIMIT 1`);
        const insertNug = db.prepare(`
            INSERT INTO ide_agent_nuggets (key, project, value, kind, embedding, pg_synced, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, 1, COALESCE(?, CURRENT_TIMESTAMP), COALESCE(?, CURRENT_TIMESTAMP))
        `);
        const updateNug = db.prepare(`
            UPDATE ide_agent_nuggets
            SET project = ?, value = ?, kind = ?, embedding = ?, updated_at = COALESCE(?, CURRENT_TIMESTAMP)
            WHERE key = ? AND project = ? AND pg_synced = 1
        `);
        const deleteNug = db.prepare(`
            DELETE FROM ide_agent_nuggets
            WHERE key = ? AND project = ? AND pg_synced = 1 AND kind = 'project'
        `);

        withTransaction(db, () => {
            const remoteKeys = new Set();
            for (const row of nugRows) {
                remoteKeys.add(row.key);
                const nextEmbed = row.embedding !== undefined && row.embedding !== null ? String(row.embedding) : null;
                const nextProj = row.project ?? projectName;
                const createdAt = toSqliteTimestamp(row.created_at);
                const updatedAt = toSqliteTimestamp(row.updated_at);
                const existing = findNug.get(row.key, nextProj);
                if (!existing) {
                    insertNug.run(row.key, nextProj, row.value, row.kind, nextEmbed, createdAt, updatedAt);
                    pulledCount += 1;
                } else if (Number(existing.pg_synced) === 1) {
                    const changed =
                        existing.value !== row.value ||
                        existing.kind !== row.kind ||
                        (existing.project ?? null) !== (nextProj ?? null) ||
                        (existing.embedding ?? null) !== nextEmbed;
                    if (changed) {
                        updateNug.run(nextProj, row.value, row.kind, nextEmbed, updatedAt, row.key, nextProj);
                        updatedCount += 1;
                    }
                }
            }

            // Reconcile remote forget_nugget deletions for clean synced project nuggets scoped to projectName
            const localCleanProjectNugs = db.prepare(
                `SELECT key FROM ide_agent_nuggets WHERE project = ? AND pg_synced = 1 AND kind = 'project'`
            ).all(projectName);
            for (const row of localCleanProjectNugs) {
                if (!remoteKeys.has(row.key)) {
                    deleteNug.run(row.key, projectName);
                    deletedNuggets += 1;
                }
            }
        });

        return { ok: true, pulledCount, updatedCount, deletedNuggets, hasMore, cursor: nextCursor, skipped: false };
    } catch (err) {
        console.error(`[sqlite-engine] Pull failed for ${projectName}:`, err?.message || err);
        return { ok: false, pulledCount, updatedCount, deletedNuggets, hasMore, cursor: nextCursor, skipped: false, error: err?.message || String(err) };
    } finally {
        if (client) client.release();
    }
}

/**
 * PUSH: Compute Cache (SQLite) -> Object Storage (Postgres)
 * Serialized on the same DB-scoped lock as pullProjectMemory so pushes and pulls never race.
 */
export async function pushProjectMemory(projectName, db, _pool = pool) {
    return withDbSyncLock(db, projectName, () => _pushProjectMemoryImpl(projectName, db, _pool));
}

async function _pushProjectMemoryImpl(projectName, db, _pool = pool) {
    if (_pool === pool && !isPgConfigured()) {
        const hydra = isHydraEnabled() ? await pushHydraProjectMemory(projectName, db) : undefined;
        return { ok: true, pushedCount: 0, skipped: true, ...(hydra ? { hydra } : {}) };
    }
    if (_pool === pool && /^(test_|smoke_)/i.test(String(projectName || ''))) {
        const hydra = (isHydraEnabled() && isHydraTestPushAllowed())
            ? await pushHydraProjectMemory(projectName, db)
            : undefined;
        return { ok: true, pushedCount: 0, skipped: true, ...(hydra ? { hydra } : {}) };
    }
    let client;
    try {
        client = await _pool.connect();
    } catch (err) {
        console.warn(`[sqlite-engine] Push skipped for ${projectName} (PG connect failed): ${err?.message || err}`);
        const hydra = isHydraEnabled() ? await pushHydraProjectMemory(projectName, db) : undefined;
        return { ok: false, pushedCount: 0, skipped: true, error: err?.message || String(err), ...(hydra ? { hydra } : {}) };
    }

    let pushResult;
    try {
        const schema = await getPgSchemaInfo(client, _pool);
        if (!schema) {
            return { ok: false, pushedCount: 0, skipped: true, error: 'Failed to inspect PostgreSQL schema' };
        }

        await client.query('BEGIN');

        // Backfill sync_uuid and snapshot local rows synchronously AFTER BEGIN with zero intervening await
        ensureMemorySyncUuids(db);

        // Map local SQLite ID -> Postgres pg_id scoped to project ownership
        const mappedRows = db.prepare(
            `SELECT id, pg_id FROM ide_agent_memory WHERE pg_id IS NOT NULL AND (project = ? OR project IS NULL)`
        ).all(projectName);
        const localToPgId = new Map();
        for (const r of mappedRows) {
            const pgIdParam = normalizePgIdParam(r.pg_id, schema.idIsUuid);
            if (pgIdParam !== null) {
                localToPgId.set(Number(r.id), pgIdParam);
            }
        }
        const resolvePgRef = (localRefId) => {
            if (localRefId === null || localRefId === undefined) return null;
            return localToPgId.get(Number(localRefId)) ?? null;
        };

        // Deferred SQLite updates — applied strictly AFTER PG COMMIT succeeds!
        const insertedUpdates = [];
        const dirtyUpdates = [];
        const nuggetUpdates = [];

        // 1a. Push unsynced new episodic memories + any dirty rows whose legacy pg_id mismatches PG id type
        const unsyncedMems = db.prepare(`
            SELECT id, category, content, tags, embedding, status, supersedes_id, superseded_by,
                   invalidated_reason, provenance, valid_until, sync_uuid, sync_gen, created_at, updated_at
            FROM ide_agent_memory
            WHERE pg_id IS NULL AND (project = ? OR project IS NULL)
            ORDER BY id ASC
        `).all(projectName);

        const dirtyMems = db.prepare(`
            SELECT id, pg_id, category, content, tags, embedding, status, supersedes_id, superseded_by,
                   invalidated_reason, provenance, valid_until, sync_uuid, sync_gen, created_at, updated_at
            FROM ide_agent_memory
            WHERE pg_id IS NOT NULL AND COALESCE(pg_synced, 0) = 0
              AND (project = ? OR project IS NULL)
            ORDER BY id ASC
        `).all(projectName);

        const validDirtyMems = [];
        const mismatchedDirtyMems = [];
        for (const mem of dirtyMems) {
            const pgIdParam = normalizePgIdParam(mem.pg_id, schema.idIsUuid);
            if (pgIdParam !== null) {
                validDirtyMems.push({ ...mem, pgIdParam });
            } else {
                mismatchedDirtyMems.push(mem);
            }
        }

        const rowsToInsert = [...unsyncedMems, ...mismatchedDirtyMems].sort((a, b) => Number(a.id) - Number(b.id));

        for (const mem of rowsToInsert) {
            let embedStr = mem.embedding;
            if (embedStr && !embedStr.startsWith('[')) {
                embedStr = `[${embedStr}]`;
            }

            const parsedTags = parseTagsForPg(mem.tags, schema.tagsIsArray);
            const pgSupersedesId = resolvePgRef(mem.supersedes_id);
            const pgSupersededBy = resolvePgRef(mem.superseded_by);
            let parsedProv = null;
            if (mem.provenance) {
                try { parsedProv = JSON.parse(mem.provenance); } catch { parsedProv = null; }
            }

            const cols = ['project', 'category', 'content', 'tags', 'embedding'];
            const vals = [projectName, mem.category, mem.content, parsedTags, embedStr];

            if (schema.hasStatus) {
                cols.push('status');
                vals.push(mem.status || 'ACTIVE');
            }
            if (schema.hasSupersedesId) {
                cols.push('supersedes_id');
                vals.push(pgSupersedesId);
            }
            if (schema.hasSupersededBy) {
                cols.push('superseded_by');
                vals.push(pgSupersededBy);
            }
            if (schema.hasInvalidatedReason) {
                cols.push('invalidated_reason');
                vals.push(mem.invalidated_reason || null);
            }
            if (schema.hasProvenance) {
                cols.push('provenance');
                vals.push(parsedProv);
            }
            if (schema.hasValidUntil) {
                cols.push('valid_until');
                vals.push(mem.valid_until ? safeIsoTimestamp(mem.valid_until, null) : null);
            }
            if (schema.hasSyncUuid && mem.sync_uuid) {
                cols.push('sync_uuid');
                vals.push(String(mem.sync_uuid));
            }
            if (schema.hasCreatedAt && mem.created_at) {
                const isoCreated = safeIsoTimestamp(mem.created_at, null);
                if (isoCreated) {
                    cols.push('created_at');
                    vals.push(isoCreated);
                }
            }
            if (schema.hasUpdatedAt && mem.updated_at) {
                const isoUpdated = safeIsoTimestamp(mem.updated_at, null);
                if (isoUpdated) {
                    cols.push('updated_at');
                    vals.push(isoUpdated);
                }
            }

            const placeholders = vals.map((_, i) => `$${i + 1}`).join(', ');
            const conflictSets = [
                'category = EXCLUDED.category',
                'content = EXCLUDED.content',
                'tags = EXCLUDED.tags',
                'embedding = EXCLUDED.embedding'
            ];
            if (schema.hasStatus) conflictSets.push('status = EXCLUDED.status');
            if (schema.hasSupersedesId) conflictSets.push('supersedes_id = EXCLUDED.supersedes_id');
            if (schema.hasSupersededBy) conflictSets.push('superseded_by = EXCLUDED.superseded_by');
            if (schema.hasInvalidatedReason) conflictSets.push('invalidated_reason = EXCLUDED.invalidated_reason');
            if (schema.hasProvenance) conflictSets.push('provenance = EXCLUDED.provenance');
            if (schema.hasValidUntil) conflictSets.push('valid_until = EXCLUDED.valid_until');
            if (schema.hasUpdatedAt) conflictSets.push('updated_at = CURRENT_TIMESTAMP');

            const conflictClause = (schema.hasSyncUuid && schema.hasSyncUuidUniqueIndex && mem.sync_uuid)
                ? ` ON CONFLICT (COALESCE(project, ''), sync_uuid) WHERE sync_uuid IS NOT NULL DO UPDATE SET ${conflictSets.join(', ')}`
                : '';

            const res = await client.query(
                `INSERT INTO ide_agent_memory (${cols.join(', ')}) VALUES (${placeholders})${conflictClause} RETURNING id::text as id`,
                vals
            );
            if (!res?.rows || res.rows.length === 0) {
                throw new Error(`INSERT ide_agent_memory returned no id for local row #${mem.id}`);
            }

            const newPgId = String(res.rows[0].id);
            const newPgIdParam = normalizePgIdParam(newPgId, schema.idIsUuid);
            if (newPgIdParam !== null) {
                localToPgId.set(Number(mem.id), newPgIdParam);
            }
            const needsDeferredLineage = Boolean(
                (schema.hasSupersedesId && mem.supersedes_id && !pgSupersedesId) ||
                (schema.hasSupersededBy && mem.superseded_by && !pgSupersededBy)
            );
            insertedUpdates.push({
                id: mem.id,
                pgId: newPgId,
                syncGen: Number(mem.sync_gen || 0),
                targetSynced: needsDeferredLineage ? 0 : 1,
                needsDeferredLineage,
                localSupersedesId: mem.supersedes_id ?? null,
                localSupersededBy: mem.superseded_by ?? null,
                sentSupersedesId: pgSupersedesId,
                sentSupersededBy: pgSupersededBy
            });
        }

        // 1a-ii. Second PG lineage pass for mutually-referencing newly inserted rows before COMMIT
        for (const u of insertedUpdates) {
            if (!u.needsDeferredLineage) continue;
            const finalSup = schema.hasSupersedesId ? resolvePgRef(u.localSupersedesId) : null;
            const finalSupBy = schema.hasSupersededBy ? resolvePgRef(u.localSupersededBy) : null;
            const needSup = Boolean(schema.hasSupersedesId && u.localSupersedesId && !u.sentSupersedesId && finalSup);
            const needSupBy = Boolean(schema.hasSupersededBy && u.localSupersededBy && !u.sentSupersededBy && finalSupBy);
            if (!needSup && !needSupBy) continue;

            const linSets = [];
            const linVals = [];
            if (schema.hasSupersedesId) {
                linVals.push(finalSup);
                linSets.push(`supersedes_id = $${linVals.length}`);
            }
            if (schema.hasSupersededBy) {
                linVals.push(finalSupBy);
                linSets.push(`superseded_by = $${linVals.length}`);
            }
            const pgIdParam = normalizePgIdParam(u.pgId, schema.idIsUuid);
            if (pgIdParam === null) continue;
            linVals.push(pgIdParam);
            const idIdx = linVals.length;
            linVals.push(projectName);
            const projIdx = linVals.length;
            await client.query(
                `UPDATE ide_agent_memory SET ${linSets.join(', ')} WHERE id = $${idIdx} AND project = $${projIdx}`,
                linVals
            );
            const stillMissing = Boolean(
                (schema.hasSupersedesId && u.localSupersedesId && !finalSup) ||
                (schema.hasSupersededBy && u.localSupersededBy && !finalSupBy)
            );
            if (!stillMissing) {
                u.targetSynced = 1;
            }
        }

        // 1b. Sync modified existing memories owned by projectName with type-valid pg_id
        for (const mem of validDirtyMems) {
            let embedStr = mem.embedding;
            if (embedStr && !embedStr.startsWith('[')) {
                embedStr = `[${embedStr}]`;
            }
            const parsedTags = parseTagsForPg(mem.tags, schema.tagsIsArray);
            const pgSupersedesId = resolvePgRef(mem.supersedes_id);
            const pgSupersededBy = resolvePgRef(mem.superseded_by);
            let parsedProv = null;
            if (mem.provenance) {
                try { parsedProv = JSON.parse(mem.provenance); } catch { parsedProv = null; }
            }

            const sets = ['category = $1', 'content = $2', 'tags = $3', 'embedding = $4'];
            const vals = [mem.category, mem.content, parsedTags, embedStr];

            if (schema.hasStatus) {
                vals.push(mem.status || 'ACTIVE');
                sets.push(`status = $${vals.length}`);
            }
            if (schema.hasSupersedesId) {
                vals.push(pgSupersedesId);
                sets.push(`supersedes_id = $${vals.length}`);
            }
            if (schema.hasSupersededBy) {
                vals.push(pgSupersededBy);
                sets.push(`superseded_by = $${vals.length}`);
            }
            if (schema.hasInvalidatedReason) {
                vals.push(mem.invalidated_reason || null);
                sets.push(`invalidated_reason = $${vals.length}`);
            }
            if (schema.hasProvenance) {
                vals.push(parsedProv);
                sets.push(`provenance = $${vals.length}`);
            }
            if (schema.hasValidUntil) {
                vals.push(mem.valid_until ? safeIsoTimestamp(mem.valid_until, null) : null);
                sets.push(`valid_until = $${vals.length}`);
            }
            if (schema.hasUpdatedAt) {
                sets.push('updated_at = CURRENT_TIMESTAMP');
            }

            vals.push(mem.pgIdParam);
            const idParam = vals.length;
            vals.push(projectName);
            const projParam = vals.length;

            const updRes = await client.query(
                `UPDATE ide_agent_memory SET ${sets.join(', ')} WHERE id = $${idParam} AND project = $${projParam}`,
                vals
            );
            if (updRes && updRes.rowCount > 0) {
                dirtyUpdates.push({
                    id: mem.id,
                    syncGen: Number(mem.sync_gen || 0)
                });
            } else {
                console.warn(`[sqlite-engine] PG UPDATE matched 0 rows for project '${projectName}' pg_id=${mem.pg_id}; keeping pg_synced=0.`);
            }
        }

        // 2. Push unsynced nuggets owned by projectName (composite conflict target when available)
        const unsyncedNugs = db.prepare(
            `SELECT key, project, value, kind, embedding, updated_at FROM ide_agent_nuggets WHERE pg_synced = 0 AND (project = ? OR project IS NULL)`
        ).all(projectName);
        for (const nug of unsyncedNugs) {
            let embedStr = nug.embedding;
            if (embedStr && !embedStr.startsWith('[')) {
                embedStr = `[${embedStr}]`;
            }

            const nugSql = schema.hasNuggetsProjectKeyIndex
                ? `INSERT INTO ide_agent_nuggets (project, key, value, kind, embedding)
                   VALUES ($1, $2, $3, $4, $5)
                   ON CONFLICT (COALESCE(project, ''), key) DO UPDATE
                   SET project = EXCLUDED.project, value = EXCLUDED.value, kind = EXCLUDED.kind, embedding = EXCLUDED.embedding, updated_at = CURRENT_TIMESTAMP
                   RETURNING id`
                : `INSERT INTO ide_agent_nuggets (project, key, value, kind, embedding)
                   VALUES ($1, $2, $3, $4, $5)
                   ON CONFLICT (key) DO UPDATE
                   SET project = EXCLUDED.project, value = EXCLUDED.value, kind = EXCLUDED.kind, embedding = EXCLUDED.embedding, updated_at = CURRENT_TIMESTAMP
                   WHERE ide_agent_nuggets.project IS NOT DISTINCT FROM EXCLUDED.project
                   RETURNING id`;

            const res = await client.query(nugSql, [projectName, nug.key, nug.value, nug.kind, embedStr]);
            if (res && (res.rowCount > 0 || (Array.isArray(res.rows) && res.rows.length > 0))) {
                nuggetUpdates.push({
                    key: nug.key,
                    origProject: nug.project ?? null,
                    value: nug.value,
                    kind: nug.kind,
                    embedding: nug.embedding ?? null,
                    updatedAt: nug.updated_at ?? null
                });
            } else {
                console.warn(`[sqlite-engine] PG nugget upsert skipped for project '${projectName}' key='${nug.key}' (possible cross-project collision on legacy unique key).`);
            }
        }

        await client.query('COMMIT');

        // Apply SQLite sync flags strictly AFTER PG COMMIT succeeds, guarded by sync_gen
        if (insertedUpdates.length > 0 || dirtyUpdates.length > 0 || nuggetUpdates.length > 0) {
            const markInserted = db.prepare(`
                UPDATE ide_agent_memory
                SET pg_id = ?, project = COALESCE(project, ?), pg_synced = CASE WHEN COALESCE(sync_gen, 0) = ? THEN ? ELSE 0 END
                WHERE id = ?
            `);
            const markDirty = db.prepare(`
                UPDATE ide_agent_memory
                SET project = COALESCE(project, ?), pg_synced = 1
                WHERE id = ? AND COALESCE(sync_gen, 0) = ?
            `);
            const markNugget = db.prepare(`
                UPDATE ide_agent_nuggets
                SET project = COALESCE(project, ?), pg_synced = 1
                WHERE key = ? AND COALESCE(project, '') = COALESCE(?, '')
                  AND value = ? AND kind = ?
                  AND COALESCE(embedding, '') = COALESCE(?, '')
                  AND COALESCE(updated_at, '') = COALESCE(?, '')
            `);

            withTransaction(db, () => {
                for (const u of insertedUpdates) {
                    markInserted.run(u.pgId, projectName, u.syncGen, u.targetSynced, u.id);
                }
                for (const u of dirtyUpdates) {
                    markDirty.run(projectName, u.id, u.syncGen);
                }
                for (const n of nuggetUpdates) {
                    markNugget.run(projectName, n.key, n.origProject, n.value, n.kind, n.embedding, n.updatedAt);
                }
            });
        }

        pushResult = {
            ok: true,
            pushedCount: insertedUpdates.length + dirtyUpdates.length + nuggetUpdates.length,
            skipped: false
        };
    } catch (e) {
        try { await client.query('ROLLBACK'); } catch {}
        console.error(`[sqlite-engine] Push failed for ${projectName}:`, e?.message || e);
        pushResult = { ok: false, pushedCount: 0, skipped: false, error: e?.message || String(e) };
    } finally {
        if (client) client.release();
    }

    if (isHydraEnabled()) {
        const hydra = await pushHydraProjectMemory(projectName, db);
        return { ...pushResult, hydra };
    }
    return pushResult;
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
 * Checks whether HydraDB test-project pushing is explicitly enabled.
 * Treats '', 'false', and '0' as disabled (matching isHydraEnabled()).
 * @returns {boolean}
 */
export function isHydraTestPushAllowed() {
    const flag = String(process.env.HYDRADB_ALLOW_TEST_PUSH ?? '').toLowerCase().trim();
    return flag !== '' && flag !== 'false' && flag !== '0';
}

const HYDRA_ESCAPE_TAG_RE = /__h[0-9a-f]{12}$/;

/**
 * Maps project names to collision-free, disjoint HydraDB collection identifiers.
 * Plain `[a-zA-Z0-9_-]` names not ending in `__h<12hex>` remain unchanged for
 * backwards compatibility; all other names (and names already matching the escape
 * suffix) are sanitized with a deterministic `__h<12hex>` SHA-256 suffix so no two
 * distinct project names can ever collide.
 */
function buildHydraCollectionName(projectName) {
    const raw = String(projectName || 'default');
    const sanitized = raw.replace(/[^a-zA-Z0-9_-]/g, '_');
    if (sanitized !== raw || HYDRA_ESCAPE_TAG_RE.test(raw)) {
        const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12);
        return `${sanitized}__h${hash}`;
    }
    return sanitized;
}

/**
 * Resolves a cached HydraDbClient instance when HYDRADB_API_KEY is configured.
 * @param {object} [options]
 */
export function getHydraClient(options = {}) {
    if (typeof createHydraDbClient !== 'function') return null;
    const apiKey = options.apiKey || process.env.HYDRADB_API_KEY || '';
    const baseUrl = options.baseUrl || process.env.HYDRADB_BASE_URL || '';
    const database = options.database || process.env.HYDRADB_DATABASE || 'krusch_context';
    const collection = options.collection || process.env.HYDRADB_COLLECTION || 'default';
    if (!apiKey) return null;

    const cacheKey = `${apiKey}:${baseUrl}:${database}:${collection}`;
    if (_hydraClient && _hydraClientKey === cacheKey && Object.keys(options).length === 0) {
        return _hydraClient;
    }
    const client = createHydraDbClient({
        apiKey,
        ...(baseUrl ? { baseUrl } : {}),
        database,
        collection,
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
    if (/^(test_|smoke_)/i.test(String(projectName || '')) && !isHydraTestPushAllowed()) {
        return { pushedCount: 0, skipped: true };
    }

    const safeCollection = buildHydraCollectionName(projectName);
    const colPrefixLike = `${safeCollection}-mem-%`;
    // Requeue rows previously synced under an older collection namespace for this project
    try {
        db.prepare(`
            UPDATE ide_agent_memory
            SET hydra_synced = 0
            WHERE hydra_synced = 1
              AND hydra_id IS NOT NULL
              AND hydra_id NOT LIKE ?
              AND project = ?
        `).run(colPrefixLike, String(projectName || 'default'));
    } catch {}

    const unsyncedRows = db.prepare(`
        SELECT id, category, content, tags, status, supersedes_id, superseded_by,
               invalidated_reason, provenance, created_at, sync_uuid, sync_gen
        FROM ide_agent_memory
        WHERE COALESCE(hydra_synced, 0) = 0
          AND (project = ? OR project IS NULL)
        ORDER BY id ASC
        LIMIT 100
    `).all(String(projectName || 'default'));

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
            timestamp: safeIsoTimestamp(row.created_at),
            content: { text: String(row.content || '') },
            tenant_metadata: {
                project: String(projectName || 'default'),
                category: String(row.category || 'lesson'),
                status: String(row.status || 'ACTIVE'),
                local_id: Number(row.id),
                ...(row.sync_uuid ? { sync_uuid: String(row.sync_uuid) } : {})
            },
            additional_metadata: {
                ...(row.supersedes_id ? { supersedes_id: Number(row.supersedes_id) } : {}),
                ...(row.superseded_by ? { superseded_by: Number(row.superseded_by) } : {}),
                ...(row.invalidated_reason ? { invalidated_reason: String(row.invalidated_reason) } : {}),
                ...(row.sync_uuid ? { sync_uuid: String(row.sync_uuid) } : {}),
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
            WHERE id = ? AND COALESCE(sync_gen, 0) = ?
        `);
        withTransaction(db, () => {
            for (const row of unsyncedRows) {
                upd.run(`${safeCollection}-mem-${row.id}`, row.id, Number(row.sync_gen || 0));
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
    const safeCollection = buildHydraCollectionName(projectName);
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
 * Safely closes all cached SQLite project databases and resets sync caches.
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
    _turnPinnedDbKeys.clear();
    if (_turnUnpinTimer) {
        clearTimeout(_turnUnpinTimer);
        _turnUnpinTimer = null;
    }
    _pgSchemaInfoCache = new WeakMap();
    _hydraClient = null;
    _hydraClientKey = '';
}
