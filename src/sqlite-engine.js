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
const _projectHydrationState = new Map();
const _MAX_HYDRATION_CONTINUATIONS = 10;

function _hydrationKey(cacheKey, projectName) {
    return `${cacheKey}::${String(projectName || 'default')}`;
}

function _clearHydrationStateForCacheKey(cacheKey) {
    if (!cacheKey) return;
    const prefix = `${cacheKey}::`;
    for (const key of _projectHydrationState.keys()) {
        if (key.startsWith(prefix)) {
            _projectHydrationState.delete(key);
        }
    }
}

/**
 * Returns the current PostgreSQL hydration status for a project (useful for diagnostics).
 * @param {string} [projectName]
 * @returns {{hydrated: boolean, hasMore: boolean, lastError: string|null, inFlight: boolean}}
 */
export function getHydrationStatus(projectName) {
    const resolvedProject = projectName || detectCurrentProject() || 'default';
    let cacheKey = '';
    try {
        cacheKey = _canonicalizeDbCacheKey(resolveProjectDbPath(resolvedProject));
    } catch {
        return { hydrated: false, hasMore: false, lastError: null, inFlight: false };
    }
    const state = _projectHydrationState.get(_hydrationKey(cacheKey, resolvedProject));
    if (!state) {
        return { hydrated: false, hasMore: false, lastError: null, inFlight: false };
    }
    return {
        hydrated: Boolean(state.hydrated),
        hasMore: Boolean(state.hasMore),
        lastError: state.lastError ?? null,
        inFlight: Boolean(state.inFlight)
    };
}

function _hasDirtyRowsForProject(db, projectName) {
    if (!db) return false;
    try {
        const dirtyMem = projectName
            ? db.prepare(`SELECT 1 FROM ide_agent_memory WHERE COALESCE(pg_synced, 0) = 0 AND (project = ? OR project IS NULL) LIMIT 1`).get(projectName)
            : db.prepare(`SELECT 1 FROM ide_agent_memory WHERE COALESCE(pg_synced, 0) = 0 AND project IS NULL LIMIT 1`).get();
        if (dirtyMem) return true;
        const dirtyNug = projectName
            ? db.prepare(`SELECT 1 FROM ide_agent_nuggets WHERE COALESCE(pg_synced, 0) = 0 AND (project = ? OR project IS NULL) LIMIT 1`).get(projectName)
            : db.prepare(`SELECT 1 FROM ide_agent_nuggets WHERE COALESCE(pg_synced, 0) = 0 AND project IS NULL LIMIT 1`).get();
        if (dirtyNug) return true;
        const tomb = projectName
            ? db.prepare(`SELECT 1 FROM ide_agent_nugget_tombstones WHERE (project = ? OR project IS NULL) LIMIT 1`).get(projectName)
            : db.prepare(`SELECT 1 FROM ide_agent_nugget_tombstones WHERE project IS NULL LIMIT 1`).get();
        return Boolean(tomb);
    } catch {
        return false;
    }
}

function _scheduleBackgroundHydrationContinuation(projectName, db, cacheKey, initGen, remainingBatches = _MAX_HYDRATION_CONTINUATIONS) {
    if (remainingBatches <= 0) return;
    const hKey = _hydrationKey(cacheKey, projectName);
    const timer = setTimeout(async () => {
        if (_dbCacheGeneration !== initGen || !dbCache.has(cacheKey)) return;
        const state = _projectHydrationState.get(hKey);
        if (!state || !state.hasMore || state.inFlight) return;
        try {
            const res = await pullProjectMemory(projectName, db);
            state.hasMore = Boolean(res?.hasMore);
            state.lastError = res?.ok === false ? (res.error || 'continuation pull failed') : null;
            if (res?.ok && res?.hasMore) {
                _scheduleBackgroundHydrationContinuation(projectName, db, cacheKey, initGen, remainingBatches - 1);
            }
        } catch (err) {
            state.lastError = err?.message || String(err);
        }
    }, 10);
    if (typeof timer.unref === 'function') {
        timer.unref();
    }
}

async function _hydrateProjectOnHandle(projectName, db, cacheKey, initGen) {
    if (!db || !projectName) return;
    const hKey = _hydrationKey(cacheKey, projectName);
    const existing = _projectHydrationState.get(hKey);
    if (existing?.hydrated && !existing.inFlight) {
        return;
    }
    if (existing?.inFlight) {
        await existing.inFlight;
        return;
    }
    const state = existing || { hydrated: false, hasMore: false, inFlight: null, lastError: null };
    _projectHydrationState.set(hKey, state);

    const runHydration = (async () => {
        try {
            const pullRes = await pullProjectMemory(projectName, db);
            state.hydrated = true;
            state.hasMore = Boolean(pullRes?.hasMore);
            state.lastError = pullRes?.ok === false ? (pullRes.error || 'pull failed') : null;
            if (pullRes?.ok && pullRes?.hasMore && _dbCacheGeneration === initGen) {
                _scheduleBackgroundHydrationContinuation(projectName, db, cacheKey, initGen);
            }
            if (
                isPgConfigured() &&
                !/^(test_|smoke_)/i.test(String(projectName || '')) &&
                _hasDirtyRowsForProject(db, projectName) &&
                _dbCacheGeneration === initGen
            ) {
                const timer = setTimeout(() => {
                    if (_dbCacheGeneration !== initGen || !dbCache.has(cacheKey)) return;
                    pushProjectMemory(projectName, db).then((pushRes) => {
                        if (pushRes && pushRes.ok === false) {
                            console.error(JSON.stringify({
                                module: 'sqlite-engine',
                                operation: 'reopenPushRetry',
                                project: projectName,
                                error: pushRes.error || 'push returned ok:false'
                            }));
                        }
                    }).catch((err) => {
                        console.error(JSON.stringify({
                            module: 'sqlite-engine',
                            operation: 'reopenPushRetry',
                            project: projectName,
                            error: err?.message || String(err)
                        }));
                    });
                }, 0);
                if (typeof timer.unref === 'function') {
                    timer.unref();
                }
            }
        } catch (err) {
            state.hydrated = true;
            state.lastError = err?.message || String(err);
        } finally {
            state.inFlight = null;
        }
    })();

    state.inFlight = runHydration;
    await runHydration;
}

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

function _isDbInTransaction(db) {
    if (!db) return false;
    if ((_txDepthMap.get(db) || 0) > 0) return true;
    try {
        return Boolean(db.isTransaction);
    } catch {
        return false;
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
        _clearHydrationStateForCacheKey(key);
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
export async function getProjectDb(projectName, options = {}) {
    if (!projectName) {
        projectName = detectCurrentProject() || 'default';
    }
    const hydrate = options?.hydrate !== false;

    const overridePath = resolveSqlitePathOverride();
    const targetDbPath = resolveProjectDbPath(projectName);
    const cacheKey = _canonicalizeDbCacheKey(targetDbPath);
    
    if (dbCache.has(cacheKey)) {
        const cached = dbCache.get(cacheKey);
        if (cached && typeof cached.then !== 'function' && dbMetaCache.has(cacheKey)) {
            const meta = dbMetaCache.get(cacheKey);
            let isStale = false;
            if (typeof cached.isOpen === 'boolean' && !cached.isOpen) {
                isStale = true;
            } else if (overridePath && _canonicalizeDbCacheKey(meta.dbPath) !== _canonicalizeDbCacheKey(overridePath)) {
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
                // On shared SQLITE_PATH handles, ensure each project hydrates independently once
                const hitGen = _dbCacheGeneration;
                if (hydrate && !_projectHydrationState.get(_hydrationKey(cacheKey, projectName))?.hydrated) {
                    await _hydrateProjectOnHandle(projectName, cached, cacheKey, hitGen);
                }
                if (_dbCacheGeneration !== hitGen || (typeof cached.isOpen === 'boolean' && !cached.isOpen)) {
                    return null;
                }
                return cached;
            }
            try { cached.close(); } catch {}
            dbCache.delete(cacheKey);
            dbMetaCache.delete(cacheKey);
            _clearHydrationStateForCacheKey(cacheKey);
        } else {
            const hitGen = _dbCacheGeneration;
            const resolved = await cached;
            if (!resolved || _dbCacheGeneration !== hitGen || (typeof resolved.isOpen === 'boolean' && !resolved.isOpen)) {
                return null;
            }
            if (hydrate && !_projectHydrationState.get(_hydrationKey(cacheKey, projectName))?.hydrated) {
                await _hydrateProjectOnHandle(projectName, resolved, cacheKey, hitGen);
            }
            if (_dbCacheGeneration !== hitGen || (typeof resolved.isOpen === 'boolean' && !resolved.isOpen)) {
                return null;
            }
            return resolved;
        }
    }
    
    const initGen = _dbCacheGeneration;
    const wrappedPromise = (async () => {
        try {
            const db = await _initProjectDb(projectName, cacheKey, initGen, false);
            if (_dbCacheGeneration !== initGen) {
                if (db && typeof db.close === 'function') {
                    try { db.close(); } catch {}
                }
                if (dbCache.get(cacheKey) === wrappedPromise) {
                    dbCache.delete(cacheKey);
                    dbMetaCache.delete(cacheKey);
                    _clearHydrationStateForCacheKey(cacheKey);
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
                _clearHydrationStateForCacheKey(cacheKey);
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
    const db = await wrappedPromise;
    if (!db || _dbCacheGeneration !== initGen || (typeof db.isOpen === 'boolean' && !db.isOpen)) {
        if (db && typeof db.isOpen === 'boolean' && db.isOpen && dbCache.get(cacheKey) !== db) {
            try { db.close(); } catch {}
        }
        return null;
    }
    if (hydrate && !_projectHydrationState.get(_hydrationKey(cacheKey, projectName))?.hydrated) {
        try {
            await _hydrateProjectOnHandle(projectName, db, cacheKey, initGen);
        } catch {
            // Postgres pull is optional; ignore failure in SQLite standalone mode
        }
        if (_dbCacheGeneration !== initGen || (typeof db.isOpen === 'boolean' && !db.isOpen)) {
            if (typeof db.isOpen === 'boolean' && db.isOpen && dbCache.get(cacheKey) !== db) {
                try { db.close(); } catch {}
            }
            return null;
        }
    }
    return db;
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
            remote_updated_at TEXT,
            pg_supersedes_id TEXT,
            pg_superseded_by TEXT,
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
            op_gen INTEGER DEFAULT 0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS ide_agent_nugget_tombstones (
            key TEXT NOT NULL,
            project TEXT,
            deleted_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            op_gen INTEGER DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS ide_agent_global_nugget_meta (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            last_op_gen INTEGER NOT NULL DEFAULT 0,
            last_op_ts_ms INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS ide_agent_global_nugget_ops (
            key TEXT PRIMARY KEY,
            op TEXT NOT NULL,
            op_gen INTEGER NOT NULL,
            op_ts TEXT,
            remote_updated_at TEXT,
            provisional INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS ide_agent_global_nugget_legacy (
            key TEXT PRIMARY KEY,
            remote_updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS ide_agent_global_nugget_pending_acks (
            key TEXT PRIMARY KEY,
            op TEXT NOT NULL,
            op_gen INTEGER NOT NULL,
            op_ts TEXT,
            remote_updated_at TEXT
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
        `ALTER TABLE ide_agent_memory ADD COLUMN remote_updated_at TEXT;`,
        `ALTER TABLE ide_agent_memory ADD COLUMN pg_supersedes_id TEXT;`,
        `ALTER TABLE ide_agent_memory ADD COLUMN pg_superseded_by TEXT;`,
        `ALTER TABLE ide_agent_nuggets ADD COLUMN project TEXT;`,
        `ALTER TABLE ide_agent_nuggets ADD COLUMN pg_synced BOOLEAN DEFAULT 0;`,
        `ALTER TABLE ide_agent_nuggets ADD COLUMN op_gen INTEGER DEFAULT 0;`,
        `ALTER TABLE ide_agent_nugget_tombstones ADD COLUMN op_gen INTEGER DEFAULT 0;`,
        `ALTER TABLE ide_agent_global_nugget_ops ADD COLUMN provisional INTEGER NOT NULL DEFAULT 0;`,
        `ALTER TABLE ide_agent_sync_state ADD COLUMN has_more INTEGER DEFAULT 0;`,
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
                    op_gen INTEGER DEFAULT 0,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
            `);
            db.exec(`
                INSERT OR IGNORE INTO ide_agent_nuggets (key, project, value, kind, embedding, pg_synced, op_gen, created_at, updated_at)
                SELECT key, project, value, kind, embedding, COALESCE(pg_synced, 0), COALESCE(op_gen, 0), created_at, updated_at
                FROM ide_agent_nuggets_legacy_mig;
            `);
            db.exec(`DROP TABLE ide_agent_nuggets_legacy_mig;`);
        });
    }

    // Backfill durable sync_uuid on any existing rows lacking one
    ensureMemorySyncUuids(db);

    // Migrate legacy global sync_uuid unique index to project-scoped PG parity
    try {
        const idxRow = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_memory_sync_uuid'`).get();
        if (idxRow?.sql && !idxRow.sql.toLowerCase().includes('coalesce(project')) {
            db.exec(`DROP INDEX IF EXISTS idx_memory_sync_uuid;`);
        }
    } catch {}

    // Performance Indexes & mutation-generation trigger
    db.exec(`
        DROP INDEX IF EXISTS idx_nuggets_key;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_nuggets_project_key ON ide_agent_nuggets(COALESCE(project, ''), key);
        CREATE INDEX IF NOT EXISTS idx_nuggets_project ON ide_agent_nuggets(project);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_nugget_tombstones_project_key ON ide_agent_nugget_tombstones(COALESCE(project, ''), key);
        CREATE INDEX IF NOT EXISTS idx_memory_status_cat ON ide_agent_memory(status, category);
        CREATE INDEX IF NOT EXISTS idx_memory_created_at ON ide_agent_memory(created_at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_memory_pg_id ON ide_agent_memory(pg_id);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_sync_uuid ON ide_agent_memory(COALESCE(project, ''), sync_uuid) WHERE sync_uuid IS NOT NULL;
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
 * Backfills `sync_uuid` (via crypto.randomUUID) on unmapped local memory rows lacking one.
 * Legacy rows that already have `pg_id IS NOT NULL` are deferred so pull reconciliation
 * can adopt the authoritative remote `sync_uuid` in-place without falsely quarantining them.
 * @param {import('node:sqlite').DatabaseSync} db
 */
function ensureMemorySyncUuids(db) {
    // Normalize empty-string sync_uuid on mapped legacy rows to SQL NULL so the partial unique index
    // (WHERE sync_uuid IS NOT NULL) permits multiple legacy rows awaiting remote UUID adoption.
    db.prepare(`UPDATE ide_agent_memory SET sync_uuid = NULL WHERE sync_uuid = '' AND pg_id IS NOT NULL`).run();
    const missing = db.prepare(`SELECT id FROM ide_agent_memory WHERE (sync_uuid IS NULL OR sync_uuid = '') AND pg_id IS NULL`).all();
    if (missing.length === 0) return;
    const upd = db.prepare(`UPDATE ide_agent_memory SET sync_uuid = ? WHERE id = ? AND (sync_uuid IS NULL OR sync_uuid = '') AND pg_id IS NULL`);
    withTransaction(db, () => {
        for (const r of missing) {
            upd.run(crypto.randomUUID(), r.id);
        }
    });
}

/**
 * Internal: Creates, migrates, and seeds a project SQLite database.
 */
async function _initProjectDb(projectName, cacheKey = null, initGen = _dbCacheGeneration, hydrate = true) {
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

    // Synchronous read-ahead + per-(db, project) hydration & dirty push retry on reopen
    if (hydrate) {
        const resolvedCacheKey = cacheKey || _canonicalizeDbCacheKey(dbPath);
        try {
            await _hydrateProjectOnHandle(projectName, db, resolvedCacheKey, initGen);
        } catch {
            // Postgres pull is optional; ignore failure in SQLite standalone mode
        }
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
    'remote_updated_at',
    'pg_supersedes_id',
    'pg_superseded_by',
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
 * Shared deterministic nugget selector enforcing project-over-global precedence,
 * newest updated_at first, and stable rowid tie-breaking.
 * Deduplicates by key keeping the winning scoped entry.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string|null} projectName
 * @param {{limit?: number|null}} [options]
 * @returns {Array<{key: string, project: string|null, value: string, kind: string, updated_at: string|null}>}
 */
export function selectScopedNuggets(db, projectName, { limit = null } = {}) {
    if (!db) return [];
    const rows = projectName
        ? db.prepare(`
            SELECT rowid AS _rowid, key, project, value, kind, updated_at
            FROM ide_agent_nuggets
            WHERE (project = ? OR project IS NULL)
            ORDER BY CASE WHEN project IS NULL THEN 1 ELSE 0 END ASC, updated_at DESC, rowid DESC
        `).all(projectName)
        : db.prepare(`
            SELECT rowid AS _rowid, key, project, value, kind, updated_at
            FROM ide_agent_nuggets
            WHERE project IS NULL
            ORDER BY updated_at DESC, rowid DESC
        `).all();

    const selected = [];
    const seenKeys = new Set();
    for (const row of rows) {
        if (seenKeys.has(row.key)) continue;
        seenKeys.add(row.key);
        selected.push({
            key: row.key,
            project: row.project ?? null,
            value: row.value,
            kind: row.kind,
            updated_at: row.updated_at ?? null
        });
        if (limit !== null && Number.isFinite(limit) && limit > 0 && selected.length >= limit) {
            break;
        }
    }
    return selected;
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
        project = null,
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
    if (typeof project === 'string' && project.length > 0) {
        sql += ` AND (m.project = ? OR m.project IS NULL)`;
        params.push(project);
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
export const GLOBAL_NUGGET_LOCK_KEY = '__krusch_global_nugget__';
export const PROVISIONAL_GLOBAL_OP_GEN = -1;
let _globalNuggetLockChain = Promise.resolve();
let _globalNuggetOpSeq = 0;
const _globalNuggetAckOp = new Map();
const _globalNuggetLegacyReplay = new Map();
const _migratedLegacyLedgerPairs = new Set();
let _globalStateDb = null;
let _globalStateDbPath = null;
let _globalStateDbReadOnlyFallback = false;

function _ensurePendingAcksTable(targetDb) {
    targetDb.exec(`
        CREATE TABLE IF NOT EXISTS ide_agent_global_nugget_pending_acks (
            key TEXT PRIMARY KEY,
            op TEXT NOT NULL,
            op_gen INTEGER NOT NULL,
            op_ts TEXT,
            remote_updated_at TEXT
        );
    `);
}

function _ensureGlobalNuggetLedgerSchema(targetDb) {
    targetDb.exec(`
        CREATE TABLE IF NOT EXISTS ide_agent_global_nugget_meta (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            last_op_gen INTEGER NOT NULL DEFAULT 0,
            last_op_ts_ms INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS ide_agent_global_nugget_ops (
            key TEXT PRIMARY KEY,
            op TEXT NOT NULL,
            op_gen INTEGER NOT NULL,
            op_ts TEXT,
            remote_updated_at TEXT,
            provisional INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS ide_agent_global_nugget_legacy (
            key TEXT PRIMARY KEY,
            remote_updated_at TEXT NOT NULL
        );
    `);
    try {
        targetDb.exec(`ALTER TABLE ide_agent_global_nugget_ops ADD COLUMN provisional INTEGER NOT NULL DEFAULT 0;`);
    } catch (e) {
        if (!String(e?.message || '').includes('duplicate column name')) {
            throw e;
        }
    }
    try {
        targetDb.exec(`UPDATE ide_agent_global_nugget_ops SET provisional = 1 WHERE op_gen < 0 AND COALESCE(provisional, 0) = 0;`);
    } catch {}
}

function _getSqliteMainFilePath(handle) {
    if (!handle || (typeof handle.isOpen === 'boolean' && !handle.isOpen)) return null;
    try {
        const dbList = handle.prepare(`PRAGMA database_list`).all();
        const mainFile = dbList.find((r) => r.name === 'main')?.file;
        return mainFile && String(mainFile).trim() ? String(mainFile) : null;
    } catch {
        return null;
    }
}

function _ackMaxMicros(opTs, remoteUpdatedAt) {
    const opUs = opTs ? (parsePgTimestampMicros(opTs) ?? 0n) : 0n;
    const remUs = remoteUpdatedAt ? (parsePgTimestampMicros(remoteUpdatedAt) ?? 0n) : 0n;
    return opUs > remUs ? opUs : remUs;
}

function _resolveGlobalNuggetStateDbInfo() {
    const explicitLedger = process.env.KRUSCH_GLOBAL_STATE_PATH?.trim();
    if (explicitLedger) {
        const resolved = path.resolve(explicitLedger);
        return { type: 'standalone', path: resolved, allowedRoot: path.dirname(resolved) };
    }
    if (process.env.SQLITE_PATH?.trim() === ':memory:') {
        return { type: 'memory', path: null, allowedRoot: null };
    }
    const override = resolveSqlitePathOverride();
    if (override) {
        if (override === ':memory:') return { type: 'memory', path: null, allowedRoot: null };
        return { type: 'shared_db', path: override, allowedRoot: null };
    }
    const projectsDir = process.env.KRUSCH_PROJECTS_DIR?.trim();
    if (projectsDir) {
        const resolvedRoot = path.resolve(projectsDir);
        return { type: 'standalone', path: path.join(resolvedRoot, '.krusch-global-nuggets.db'), allowedRoot: resolvedRoot };
    }
    const homeDir = process.env.HOME || process.env.USERPROFILE || os.tmpdir();
    const stateDir = path.join(homeDir, '.krusch-context');
    return { type: 'standalone', path: path.join(stateDir, 'global-nugget-state.db'), allowedRoot: stateDir };
}

function _getPendingAcksSidecarDir() {
    let info;
    try {
        info = _resolveGlobalNuggetStateDbInfo();
    } catch {
        return null;
    }
    if (info.type === 'memory' || !info.path) return null;
    try {
        if (fs.existsSync(info.path) && fs.statSync(info.path).isDirectory()) {
            return null;
        }
    } catch {
        return null;
    }
    return { dir: `${info.path}.pending-acks`, allowedRoot: path.dirname(info.path) };
}

function _rowToGlobalAck(row) {
    if (!row) return null;
    const opGenNum = Number(row.op_gen);
    return {
        gen: opGenNum,
        op: row.op,
        opTs: row.op_ts ?? null,
        remoteUpdatedAt: row.remote_updated_at ?? null,
        provisional: Number(row.provisional || 0) === 1 || (Number.isFinite(opGenNum) && opGenNum < 0)
    };
}

function _evaluateGlobalAckUpdate(existing, incoming) {
    if (!existing) {
        if (incoming.provisional) {
            const incUs = _ackMaxMicros(incoming.opTs, incoming.remoteUpdatedAt);
            if (incUs <= 0n) {
                return { decision: 'ambiguous', nextRow: null };
            }
        }
        return {
            decision: 'apply',
            nextRow: {
                op: incoming.op,
                gen: incoming.provisional
                    ? (incoming.gen > 0 ? incoming.gen : PROVISIONAL_GLOBAL_OP_GEN)
                    : incoming.gen,
                opTs: incoming.opTs ?? null,
                remoteUpdatedAt: incoming.remoteUpdatedAt ?? null,
                provisional: Boolean(incoming.provisional)
            }
        };
    }

    if (!existing.provisional && !incoming.provisional) {
        if (incoming.gen > existing.gen) {
            return {
                decision: 'apply',
                nextRow: {
                    op: incoming.op,
                    gen: incoming.gen,
                    opTs: incoming.opTs ?? null,
                    remoteUpdatedAt: incoming.remoteUpdatedAt ?? null,
                    provisional: false
                }
            };
        }
        if (incoming.gen === existing.gen) {
            if (incoming.op === 'remember' && existing.op === 'forget') {
                return { decision: 'superseded', nextRow: existing };
            }
            return {
                decision: 'apply',
                nextRow: {
                    op: incoming.op,
                    gen: incoming.gen,
                    opTs: incoming.opTs ?? existing.opTs ?? null,
                    remoteUpdatedAt: incoming.remoteUpdatedAt ?? existing.remoteUpdatedAt ?? null,
                    provisional: false
                }
            };
        }
        return { decision: 'superseded', nextRow: existing };
    }

    const incUs = _ackMaxMicros(incoming.opTs, incoming.remoteUpdatedAt);
    const exUs = _ackMaxMicros(existing.opTs, existing.remoteUpdatedAt);

    if (!existing.provisional && incoming.provisional) {
        if (incUs <= 0n) {
            return { decision: 'ambiguous', nextRow: existing };
        }
        if (incoming.gen > 0 && incoming.gen >= existing.gen) {
            return {
                decision: 'apply',
                nextRow: {
                    op: incoming.op,
                    gen: incoming.gen,
                    opTs: incoming.opTs ?? null,
                    remoteUpdatedAt: incoming.remoteUpdatedAt ?? null,
                    provisional: true
                }
            };
        }
        if (exUs <= 0n) {
            return { decision: 'ambiguous', nextRow: existing };
        }
        if (incUs > exUs) {
            const maxBaseGen = Math.max(existing.gen > 0 ? existing.gen : 0, incoming.gen > 0 ? incoming.gen : 0);
            return {
                decision: 'apply',
                nextRow: {
                    op: incoming.op,
                    gen: maxBaseGen > 0 ? maxBaseGen : PROVISIONAL_GLOBAL_OP_GEN,
                    opTs: incoming.opTs ?? null,
                    remoteUpdatedAt: incoming.remoteUpdatedAt ?? null,
                    provisional: true
                }
            };
        }
        if (incUs < exUs) {
            return { decision: 'superseded', nextRow: existing };
        }
        if (incoming.op !== existing.op) {
            return { decision: 'ambiguous', nextRow: existing };
        }
        return { decision: 'superseded', nextRow: existing };
    }

    if (existing.provisional && incoming.provisional) {
        const existingBaseGen = existing.gen > 0 ? existing.gen : 0;
        const maxBaseGen = Math.max(existingBaseGen, incoming.gen > 0 ? incoming.gen : 0);
        const keptGen = maxBaseGen > 0 ? maxBaseGen : PROVISIONAL_GLOBAL_OP_GEN;
        if (incUs <= 0n || exUs <= 0n) {
            return { decision: 'ambiguous', nextRow: existing };
        }
        if (incUs > exUs) {
            return {
                decision: 'apply',
                nextRow: {
                    op: incoming.op,
                    gen: keptGen,
                    opTs: incoming.opTs ?? null,
                    remoteUpdatedAt: incoming.remoteUpdatedAt ?? null,
                    provisional: true
                }
            };
        }
        if (incUs < exUs) {
            if (maxBaseGen > existingBaseGen) {
                return { decision: 'apply', superseded: true, nextRow: { ...existing, gen: keptGen } };
            }
            return { decision: 'superseded', nextRow: existing };
        }
        if (incoming.op !== existing.op) {
            return { decision: 'ambiguous', nextRow: existing };
        }
        if (maxBaseGen > existingBaseGen) {
            return { decision: 'apply', superseded: true, nextRow: { ...existing, gen: keptGen } };
        }
        return { decision: 'superseded', nextRow: existing };
    }

    // existing.provisional && !incoming.provisional
    if (existing.gen > 0 && incoming.gen <= existing.gen) {
        return { decision: 'superseded', nextRow: existing };
    }
    if (exUs <= 0n || incUs <= 0n) {
        return { decision: 'ambiguous', nextRow: existing };
    }
    if (incUs < exUs) {
        const existingBaseGen = existing.gen > 0 ? existing.gen : 0;
        if (incoming.gen > existingBaseGen) {
            return {
                decision: 'apply',
                superseded: true,
                nextRow: { ...existing, gen: incoming.gen }
            };
        }
        return { decision: 'superseded', nextRow: existing };
    }
    if (incUs > exUs) {
        return {
            decision: 'apply',
            nextRow: {
                op: incoming.op,
                gen: incoming.gen,
                opTs: incoming.opTs ?? null,
                remoteUpdatedAt: incoming.remoteUpdatedAt ?? null,
                provisional: false
            }
        };
    }
    if (incoming.op === existing.op) {
        return {
            decision: 'apply',
            nextRow: {
                op: incoming.op,
                gen: incoming.gen,
                opTs: incoming.opTs ?? existing.opTs ?? null,
                remoteUpdatedAt: incoming.remoteUpdatedAt ?? existing.remoteUpdatedAt ?? null,
                provisional: false
            }
        };
    }
    return { decision: 'ambiguous', nextRow: existing };
}

function _applyGlobalAckAtomic(targetDb, key, incoming) {
    return withTransaction(targetDb, () => {
        if (incoming.gen > 0) {
            targetDb.prepare(`
                INSERT INTO ide_agent_global_nugget_meta (id, last_op_gen, last_op_ts_ms)
                VALUES (1, ?, 0)
                ON CONFLICT(id) DO UPDATE SET
                    last_op_gen = MAX(ide_agent_global_nugget_meta.last_op_gen, excluded.last_op_gen)
            `).run(incoming.gen);
        }
        const selectStmt = targetDb.prepare(
            `SELECT op, op_gen, op_ts, remote_updated_at, COALESCE(provisional, 0) AS provisional FROM ide_agent_global_nugget_ops WHERE key = ?`
        );
        const insertIgnoreStmt = targetDb.prepare(`
            INSERT OR IGNORE INTO ide_agent_global_nugget_ops (key, op, op_gen, op_ts, remote_updated_at, provisional)
            VALUES (?, ?, ?, ?, ?, ?)
        `);
        const updateCasStmt = targetDb.prepare(`
            UPDATE ide_agent_global_nugget_ops
            SET op = ?, op_gen = ?, op_ts = ?, remote_updated_at = ?, provisional = ?
            WHERE key = ?
              AND op = ?
              AND op_gen = ?
              AND COALESCE(op_ts, '') = COALESCE(?, '')
              AND COALESCE(remote_updated_at, '') = COALESCE(?, '')
              AND COALESCE(provisional, 0) = ?
        `);
        const deleteLegacyStmt = targetDb.prepare(`DELETE FROM ide_agent_global_nugget_legacy WHERE key = ?`);

        for (let attempt = 0; attempt < 8; attempt++) {
            const existingRow = selectStmt.get(key);
            const existing = _rowToGlobalAck(existingRow);
            const { decision, nextRow, superseded } = _evaluateGlobalAckUpdate(existing, incoming);
            if (decision === 'ambiguous') {
                return { decision: 'ambiguous', persisted: false, row: existing };
            }
            if (decision === 'superseded') {
                return { decision: 'superseded', persisted: true, row: existing };
            }
            if (!existingRow) {
                const ins = insertIgnoreStmt.run(
                    key,
                    nextRow.op,
                    nextRow.gen,
                    nextRow.opTs,
                    nextRow.remoteUpdatedAt,
                    nextRow.provisional ? 1 : 0
                );
                if (Number(ins?.changes || 0) > 0) {
                    try { deleteLegacyStmt.run(key); } catch {}
                    return { decision: 'apply', persisted: true, row: nextRow };
                }
                continue;
            }
            const upd = updateCasStmt.run(
                nextRow.op,
                nextRow.gen,
                nextRow.opTs,
                nextRow.remoteUpdatedAt,
                nextRow.provisional ? 1 : 0,
                key,
                existingRow.op,
                Number(existingRow.op_gen),
                existingRow.op_ts ?? null,
                existingRow.remote_updated_at ?? null,
                Number(existingRow.provisional || 0)
            );
            if (Number(upd?.changes || 0) > 0) {
                try { deleteLegacyStmt.run(key); } catch {}
                return { decision: 'apply', persisted: true, row: nextRow, superseded: Boolean(superseded) };
            }
        }
        return { decision: 'conflict', persisted: false, row: null };
    });
}

function _importLegacyProjectsLedgerIfNeeded(targetDb, targetPath) {
    let info;
    try {
        info = _resolveGlobalNuggetStateDbInfo();
    } catch {
        return { ok: false, needed: true, imported: false };
    }
    if (info.type !== 'shared_db') {
        return { ok: true, needed: false, imported: false };
    }
    const projectsDir = process.env.KRUSCH_PROJECTS_DIR?.trim();
    if (!projectsDir) {
        return { ok: true, needed: false, imported: false };
    }
    const resolvedRoot = path.resolve(projectsDir);
    const legacyPath = path.join(resolvedRoot, '.krusch-global-nuggets.db');
    let legacyStat;
    try {
        legacyStat = fs.lstatSync(legacyPath);
    } catch (statErr) {
        if (statErr?.code === 'ENOENT') {
            return { ok: true, needed: false, imported: false };
        }
        return { ok: false, needed: true, imported: false };
    }
    if (!targetDb || !targetPath) {
        return { ok: false, needed: true, imported: false };
    }
    let targetCanon;
    let legacyCanon;
    try {
        targetCanon = _canonicalizeDbCacheKey(targetPath);
        legacyCanon = _canonicalizeDbCacheKey(legacyPath);
        if (targetCanon === legacyCanon) {
            return { ok: true, needed: false, imported: false };
        }
        const realStat = fs.statSync(legacyPath);
        if (!realStat.isFile()) {
            return { ok: true, needed: false, imported: false };
        }
        legacyStat = realStat;
    } catch {
        return { ok: false, needed: true, imported: false };
    }
    const pairKey = `${targetCanon}::${legacyCanon}::${legacyStat.mtimeMs}::${legacyStat.size}`;
    if (_migratedLegacyLedgerPairs.has(pairKey)) {
        return { ok: true, needed: true, imported: false };
    }
    try {
        _assertSymlinkSafeDbPath(legacyPath, resolvedRoot);
    } catch {
        return { ok: false, needed: true, imported: false };
    }
    let legacyHandle = null;
    try {
        legacyHandle = new NodeSqliteDriver(legacyPath, { readOnly: true });
        _ensureGlobalNuggetLedgerSchema(targetDb);
        const isMissingTableErr = (err) => String(err?.message || '').includes('no such table');
        let metaRow = null;
        try {
            metaRow = legacyHandle.prepare(`SELECT last_op_gen FROM ide_agent_global_nugget_meta WHERE id = 1`).get();
        } catch (err) {
            if (!isMissingTableErr(err)) throw err;
        }
        let opsRows = [];
        try {
            const opCols = legacyHandle.prepare(`PRAGMA table_info(ide_agent_global_nugget_ops)`).all();
            const hasProv = opCols.some((c) => c.name === 'provisional');
            opsRows = hasProv
                ? legacyHandle.prepare(`SELECT key, op, op_gen, op_ts, remote_updated_at, COALESCE(provisional, 0) AS provisional FROM ide_agent_global_nugget_ops`).all()
                : legacyHandle.prepare(`SELECT key, op, op_gen, op_ts, remote_updated_at, 0 AS provisional FROM ide_agent_global_nugget_ops`).all();
        } catch (err) {
            if (!isMissingTableErr(err)) throw err;
        }
        let legacyRows = [];
        try {
            legacyRows = legacyHandle.prepare(`SELECT key, remote_updated_at FROM ide_agent_global_nugget_legacy`).all();
        } catch (err) {
            if (!isMissingTableErr(err)) throw err;
        }
        const inOuterTx = _isDbInTransaction(targetDb);
        const appliedRows = [];
        withTransaction(targetDb, () => {
            if (metaRow && Number(metaRow.last_op_gen || 0) > 0) {
                targetDb.prepare(`
                    INSERT INTO ide_agent_global_nugget_meta (id, last_op_gen, last_op_ts_ms)
                    VALUES (1, ?, 0)
                    ON CONFLICT(id) DO UPDATE SET
                        last_op_gen = MAX(ide_agent_global_nugget_meta.last_op_gen, excluded.last_op_gen)
                `).run(Number(metaRow.last_op_gen));
            }
            for (const r of opsRows) {
                if (!r || !r.key) continue;
                const genVal = Number(r.op_gen);
                const provVal = Number(r.provisional || 0) === 1 ? 1 : 0;
                if (!Number.isFinite(genVal) || (genVal === 0 && provVal === 0)) continue;
                const provisional = provVal === 1 || genVal < 0;
                const gen = provisional
                    ? (genVal > 0 ? Math.floor(genVal) : PROVISIONAL_GLOBAL_OP_GEN)
                    : Math.floor(genVal);
                const opTs = r.op_ts ? normalizePgTimestampText(r.op_ts, null) : null;
                const remoteUpdatedAt = r.remote_updated_at ? normalizePgTimestampText(r.remote_updated_at, null) : null;
                const res = _applyGlobalAckAtomic(targetDb, r.key, {
                    op: r.op,
                    gen,
                    opTs,
                    remoteUpdatedAt,
                    provisional
                });
                if (res.decision === 'ambiguous' || !res.persisted) {
                    throw new Error(`Legacy global ledger merge conflict for key '${r.key}'`);
                }
                if (res.persisted && res.row) {
                    appliedRows.push([r.key, res.row]);
                }
            }
            const hasOpStmt = targetDb.prepare(`SELECT 1 FROM ide_agent_global_nugget_ops WHERE key = ? LIMIT 1`);
            const insertLegacy = targetDb.prepare(`
                INSERT OR IGNORE INTO ide_agent_global_nugget_legacy (key, remote_updated_at)
                VALUES (?, ?)
            `);
            for (const r of legacyRows) {
                if (!r || !r.key || !r.remote_updated_at) continue;
                if (!hasOpStmt.get(r.key)) {
                    insertLegacy.run(r.key, r.remote_updated_at);
                }
            }
        });
        if (!inOuterTx) {
            for (const [k, row] of appliedRows) {
                const next = _pickNewerAck(_globalNuggetAckOp.get(k) || null, row);
                _globalNuggetAckOp.set(k, next);
                if (next.gen > _globalNuggetOpSeq) {
                    _globalNuggetOpSeq = next.gen;
                }
            }
            _migratedLegacyLedgerPairs.add(pairKey);
        }
        return { ok: true, needed: true, imported: true };
    } catch {
        // Leave pairKey unrecorded so import retries once targetDb/legacyPath is readable & writable
        return { ok: false, needed: true, imported: false };
    } finally {
        if (legacyHandle) {
            try { legacyHandle.close(); } catch {}
        }
    }
}

function _getGlobalNuggetLedgerDb(hintDb = null) {
    let info;
    try {
        info = _resolveGlobalNuggetStateDbInfo();
    } catch {
        return null;
    }
    if (info.type === 'memory') return null;
    if (info.type === 'shared_db' && hintDb && (typeof hintDb.isOpen !== 'boolean' || hintDb.isOpen)) {
        try {
            _ensureGlobalNuggetLedgerSchema(hintDb);
            const hintFile = _getSqliteMainFilePath(hintDb);
            if (hintFile && _canonicalizeDbCacheKey(hintFile) === _canonicalizeDbCacheKey(info.path)) {
                _importLegacyProjectsLedgerIfNeeded(hintDb, hintFile);
            }
        } catch {
            // Always return caller's hintDb so read-only shared_db handles are never bypassed
        }
        return hintDb;
    }
    const targetPath = info.path;
    if (!targetPath) return null;
    if (_globalStateDb && _globalStateDbPath === targetPath && (typeof _globalStateDb.isOpen !== 'boolean' || _globalStateDb.isOpen)) {
        if (_globalStateDbReadOnlyFallback) {
            try {
                fs.accessSync(targetPath, fs.constants.W_OK);
                try { _globalStateDb.close(); } catch {}
                _globalStateDb = null;
                _globalStateDbPath = null;
                _globalStateDbReadOnlyFallback = false;
            } catch {
                return _globalStateDb;
            }
        } else {
            try {
                _importLegacyProjectsLedgerIfNeeded(_globalStateDb, targetPath);
            } catch {}
            return _globalStateDb;
        }
    }
    if (_globalStateDb) {
        try { _globalStateDb.close(); } catch {}
        _globalStateDb = null;
        _globalStateDbPath = null;
        _globalStateDbReadOnlyFallback = false;
    }
    try {
        const dir = path.dirname(targetPath);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
        if (info.allowedRoot) {
            _assertSymlinkSafeDbPath(targetPath, info.allowedRoot);
        }
        let handle;
        let readOnlyFallback = false;
        try {
            handle = openEngineSqlite(targetPath);
        } catch (openErr) {
            if (fs.existsSync(targetPath) && fs.statSync(targetPath).isFile()) {
                handle = new NodeSqliteDriver(targetPath, { readOnly: true });
                readOnlyFallback = true;
            } else {
                throw openErr;
            }
        }
        if (!readOnlyFallback) {
            try {
                _ensureGlobalNuggetLedgerSchema(handle);
                _importLegacyProjectsLedgerIfNeeded(handle, targetPath);
            } catch {
                // Keep existing read-only ledger handle open so callers can detect query_only / non-writable state
            }
        }
        _globalStateDb = handle;
        _globalStateDbPath = targetPath;
        _globalStateDbReadOnlyFallback = readOnlyFallback;
        return handle;
    } catch {
        return null;
    }
}

export function inspectGlobalNuggetLedger(db = null) {
    let info;
    try {
        info = _resolveGlobalNuggetStateDbInfo();
    } catch {
        return { mode: 'durable', db: null, readable: false, writable: false, legacyImportOk: false };
    }
    if (info.type === 'memory') {
        return { mode: 'memory', db: null, readable: true, writable: true, legacyImportOk: true };
    }
    const ledgerDb = _getGlobalNuggetLedgerDb(db);
    if (!ledgerDb) {
        return { mode: 'durable', db: null, readable: false, writable: false, legacyImportOk: false };
    }
    let readable = false;
    try {
        ledgerDb.prepare(`SELECT 1 FROM ide_agent_global_nugget_ops LIMIT 1`).get();
        readable = true;
    } catch {
        readable = false;
    }
    let writable = false;
    if (readable) {
        try {
            const qo = ledgerDb.prepare(`PRAGMA query_only`).get();
            const isQueryOnly = Number(qo?.query_only || 0) !== 0;
            if (!isQueryOnly && ledgerDb.isReadOnly !== true) {
                let fsWritable = true;
                if (info.path && fs.existsSync(info.path)) {
                    // For shared_db with a separate hintDb, check the main file path actually backing ledgerDb
                    let probePath = info.path;
                    if (info.type === 'shared_db' && db) {
                        const mainFile = _getSqliteMainFilePath(ledgerDb);
                        probePath = mainFile || null;
                    }
                    if (probePath && fs.existsSync(probePath)) {
                        try {
                            fs.accessSync(probePath, fs.constants.W_OK);
                        } catch {
                            fsWritable = false;
                        }
                    }
                }
                if (fsWritable) {
                    const probeSql = `
                        INSERT INTO ide_agent_global_nugget_meta (id, last_op_gen, last_op_ts_ms)
                        VALUES (1, 0, 0)
                        ON CONFLICT(id) DO UPDATE SET
                            last_op_gen = ide_agent_global_nugget_meta.last_op_gen
                    `;
                    let startedTx = false;
                    let usedSavepoint = false;
                    try {
                        try {
                            ledgerDb.exec('BEGIN IMMEDIATE');
                            startedTx = true;
                        } catch (txErr) {
                            const msg = String(txErr?.message || '');
                            if (msg.includes('cannot start a transaction within a transaction')) {
                                ledgerDb.exec('SAVEPOINT sp_ledger_probe');
                                usedSavepoint = true;
                            } else {
                                throw txErr;
                            }
                        }
                        ledgerDb.prepare(probeSql).run();
                        writable = true;
                    } catch {
                        writable = false;
                    } finally {
                        if (startedTx) {
                            try { ledgerDb.exec('ROLLBACK'); } catch {}
                        } else if (usedSavepoint) {
                            try { ledgerDb.exec('ROLLBACK TO SAVEPOINT sp_ledger_probe'); } catch {}
                            try { ledgerDb.exec('RELEASE SAVEPOINT sp_ledger_probe'); } catch {}
                        }
                    }
                }
            }
        } catch {
            writable = false;
        }
    }
    let legacyImportOk = true;
    if (info.type === 'shared_db' && readable && writable) {
        const ledgerFile = _getSqliteMainFilePath(ledgerDb);
        if (ledgerFile && _canonicalizeDbCacheKey(ledgerFile) === _canonicalizeDbCacheKey(info.path)) {
            legacyImportOk = _importLegacyProjectsLedgerIfNeeded(ledgerDb, ledgerFile).ok;
        } else if (!db) {
            legacyImportOk = _importLegacyProjectsLedgerIfNeeded(ledgerDb, info.path).ok;
        }
    }
    return { mode: 'durable', db: ledgerDb, readable, writable, legacyImportOk };
}

/**
 * Allocates a durable monotonic generation for global (project IS NULL) nugget writes and tombstones.
 * Uses an atomic SQLite UPSERT ... RETURNING increment so concurrent processes never collide.
 * Returns PROVISIONAL_GLOBAL_OP_GEN (-1) when durable allocation fails in non-memory mode.
 * @param {object|null} [db=null]
 * @returns {number}
 */
export function nextGlobalNuggetOpGen(db = null) {
    let info;
    try {
        info = _resolveGlobalNuggetStateDbInfo();
    } catch {
        return PROVISIONAL_GLOBAL_OP_GEN;
    }
    const floor = Math.max(_globalNuggetOpSeq + 1, Date.now() * 1000);
    if (info.type === 'memory') {
        _globalNuggetOpSeq = floor;
        return floor;
    }
    const ledgerInfo = inspectGlobalNuggetLedger(db);
    if (!ledgerInfo.db || !ledgerInfo.readable || !ledgerInfo.writable || ledgerInfo.legacyImportOk === false) {
        return PROVISIONAL_GLOBAL_OP_GEN;
    }
    try {
        const row = ledgerInfo.db.prepare(`
            INSERT INTO ide_agent_global_nugget_meta (id, last_op_gen, last_op_ts_ms)
            VALUES (1, ?, 0)
            ON CONFLICT(id) DO UPDATE SET
                last_op_gen = MAX(ide_agent_global_nugget_meta.last_op_gen + 1, excluded.last_op_gen)
            RETURNING last_op_gen
        `).get(floor);
        const next = Number(row?.last_op_gen);
        if (!Number.isFinite(next) || next <= 0) {
            return PROVISIONAL_GLOBAL_OP_GEN;
        }
        _globalNuggetOpSeq = Math.max(_globalNuggetOpSeq, next);
        return next;
    } catch {
        return PROVISIONAL_GLOBAL_OP_GEN;
    }
}

/**
 * Allocates a per-key monotonic UTC ISO timestamp (with microsecond precision when needed) for global
 * (project IS NULL) nugget operations, advancing strictly past that key's own acknowledged opTs /
 * remote_updated_at (never cross-key).
 * @param {string|null} [key=null]
 * @param {object|null} [db=null]
 * @returns {string}
 */
export function nextGlobalNuggetOpTs(key = null, db = null, { skipReconcile = false } = {}) {
    if (!skipReconcile) {
        try {
            reconcilePendingGlobalNuggetAcks(db);
        } catch {}
    }
    const ack = key ? getGlobalNuggetAckOp(key, db) : null;
    const nowUs = BigInt(Date.now()) * 1000n;
    const ackMaxUs = _ackMaxMicros(ack?.opTs, ack?.remoteUpdatedAt);
    const nextUs = ackMaxUs >= nowUs ? ackMaxUs + 1n : nowUs;
    return formatMicrosToIso(nextUs);
}

/**
 * Persists a retryable global nugget ack (used when PG committed a global remember/forget
 * but the durable global ledger could not record the acknowledgment immediately).
 * Writes to both the local project DB's `ide_agent_global_nugget_pending_acks` table and
 * a best-effort atomic sidecar file next to the durable ledger path.
 */
export function recordPendingGlobalNuggetAck(key, op, opGen, opTs = null, remoteUpdatedAt = null, db = null) {
    const opTsIso = opTs ? normalizePgTimestampText(opTs, null) : null;
    const remoteIso = remoteUpdatedAt ? normalizePgTimestampText(remoteUpdatedAt, null) : null;
    const numericGen = Number(opGen);
    const gen = Number.isFinite(numericGen) && numericGen !== 0 ? Math.floor(numericGen) : PROVISIONAL_GLOBAL_OP_GEN;
    let savedToDb = false;
    let savedToSidecar = false;

    if (db && (typeof db.isOpen !== 'boolean' || db.isOpen)) {
        try {
            savedToDb = withTransaction(db, () => {
                _ensurePendingAcksTable(db);
                const selectPending = db.prepare(
                    `SELECT op, op_gen, op_ts, remote_updated_at FROM ide_agent_global_nugget_pending_acks WHERE key = ?`
                );
                const insertPending = db.prepare(`
                    INSERT OR IGNORE INTO ide_agent_global_nugget_pending_acks (key, op, op_gen, op_ts, remote_updated_at)
                    VALUES (?, ?, ?, ?, ?)
                `);
                const updatePendingCas = db.prepare(`
                    UPDATE ide_agent_global_nugget_pending_acks
                    SET op = ?, op_gen = ?, op_ts = ?, remote_updated_at = ?
                    WHERE key = ?
                      AND op = ?
                      AND op_gen = ?
                      AND COALESCE(op_ts, '') = COALESCE(?, '')
                      AND COALESCE(remote_updated_at, '') = COALESCE(?, '')
                `);
                for (let attempt = 0; attempt < 8; attempt++) {
                    const existing = selectPending.get(key);
                    let shouldWrite = true;
                    let nextOpTs = opTsIso;
                    let nextRemote = remoteIso;
                    if (existing) {
                        const exGen = Number(existing.op_gen);
                        const incUs = _ackMaxMicros(opTsIso, remoteIso);
                        const exUs = _ackMaxMicros(existing.op_ts, existing.remote_updated_at);
                        if (gen > 0 && exGen > 0) {
                            shouldWrite = gen > exGen || (gen === exGen && (op === 'forget' || op === existing.op));
                            if (gen === exGen && op === existing.op) {
                                nextOpTs = opTsIso ?? existing.op_ts ?? null;
                                nextRemote = remoteIso ?? existing.remote_updated_at ?? null;
                            }
                        } else if (gen < 0 && exGen < 0) {
                            if (incUs === 0n || exUs === 0n || (incUs === exUs && op !== existing.op)) {
                                return false;
                            }
                            shouldWrite = incUs > exUs || (incUs === exUs && op === existing.op);
                            if (incUs === exUs && op === existing.op) {
                                nextOpTs = opTsIso ?? existing.op_ts ?? null;
                                nextRemote = remoteIso ?? existing.remote_updated_at ?? null;
                            }
                        } else if (gen > 0 && exGen < 0) {
                            if (incUs === 0n || exUs === 0n || (incUs === exUs && op !== existing.op)) {
                                return false;
                            }
                            shouldWrite = incUs > exUs || (incUs === exUs && op === existing.op);
                            if (incUs === exUs && op === existing.op) {
                                nextOpTs = opTsIso ?? existing.op_ts ?? null;
                                nextRemote = remoteIso ?? existing.remote_updated_at ?? null;
                            }
                        } else {
                            if (incUs === 0n || exUs === 0n || incUs >= exUs) {
                                return false;
                            }
                            shouldWrite = false;
                        }
                    }
                    if (!shouldWrite) {
                        return true;
                    }
                    if (!existing) {
                        const ins = insertPending.run(key, op, gen, nextOpTs, nextRemote);
                        if (Number(ins?.changes || 0) > 0) {
                            return true;
                        }
                        continue;
                    }
                    const upd = updatePendingCas.run(
                        op,
                        gen,
                        nextOpTs,
                        nextRemote,
                        key,
                        existing.op,
                        Number(existing.op_gen),
                        existing.op_ts ?? null,
                        existing.remote_updated_at ?? null
                    );
                    if (Number(upd?.changes || 0) > 0) {
                        return true;
                    }
                }
                return false;
            });
        } catch {
            savedToDb = false;
        }
    }

    const sidecarInfo = _getPendingAcksSidecarDir();
    if (sidecarInfo) {
        try {
            const parentDir = sidecarInfo.allowedRoot;
            if (!fs.existsSync(parentDir)) {
                fs.mkdirSync(parentDir, { recursive: true });
            }
            if (!fs.existsSync(sidecarInfo.dir)) {
                fs.mkdirSync(sidecarInfo.dir, { recursive: true, mode: 0o700 });
            }
            _assertSymlinkSafeDbPath(sidecarInfo.dir, parentDir);
            const id = crypto.randomUUID();
            const tmpFile = path.join(sidecarInfo.dir, `${id}.json.tmp`);
            const finalFile = path.join(sidecarInfo.dir, `${id}.json`);
            const payload = JSON.stringify({
                key,
                op,
                op_gen: gen,
                op_ts: opTsIso,
                remote_updated_at: remoteIso
            });
            fs.writeFileSync(tmpFile, payload, { encoding: 'utf8', mode: 0o600 });
            fs.renameSync(tmpFile, finalFile);
            savedToSidecar = true;
        } catch {
            savedToSidecar = false;
        }
    }

    return { savedToDb, savedToSidecar, saved: savedToDb || savedToSidecar };
}

function _collectSiblingProjectDbPaths(currentDb) {
    const discovered = [];
    const seenRoots = new Set();
    const scanRoot = (rootDir) => {
        if (!rootDir) return;
        const resolvedRoot = path.resolve(rootDir);
        if (seenRoots.has(resolvedRoot)) return;
        seenRoots.add(resolvedRoot);
        let entries;
        try {
            if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) return;
            entries = fs.readdirSync(resolvedRoot, { withFileTypes: true });
        } catch {
            return;
        }
        for (const ent of entries) {
            if (!ent.isDirectory()) continue;
            const projDir = path.join(resolvedRoot, ent.name);
            const dbPath = path.join(projDir, '.agent', 'context.db');
            try {
                if (fs.existsSync(dbPath) && fs.statSync(dbPath).isFile()) {
                    discovered.push({ projDir, dbPath });
                }
            } catch {}
        }
    };

    const envProjectsDir = process.env.KRUSCH_PROJECTS_DIR?.trim();
    if (envProjectsDir) {
        scanRoot(envProjectsDir);
    }
    if (currentDb && (typeof currentDb.isOpen !== 'boolean' || currentDb.isOpen)) {
        try {
            const dbList = currentDb.prepare(`PRAGMA database_list`).all();
            const mainFile = dbList.find((r) => r.name === 'main')?.file;
            if (mainFile) {
                const agentDir = path.dirname(mainFile);
                if (path.basename(agentDir) === '.agent') {
                    const projDir = path.dirname(agentDir);
                    const projectsRoot = path.dirname(projDir);
                    if (projectsRoot && projectsRoot !== projDir) {
                        scanRoot(projectsRoot);
                    }
                }
            }
        } catch {}
    }
    if (!envProjectsDir && !process.env.KRUSCH_GLOBAL_STATE_PATH?.trim() && !resolveSqlitePathOverride()) {
        const homeDir = process.env.HOME || process.env.USERPROFILE || os.tmpdir();
        scanRoot(path.join(homeDir, '.krusch-context', 'projects'));
    }
    return discovered;
}

/**
 * Drains retryable global nugget acks from the current DB, cached project DB handles,
 * sibling project DBs, and ledger sidecar files into the durable global ledger.
 * Returns `{ ok: false }` if any pending ack cannot be reconciled or a sibling source is unreadable.
 */
export function reconcilePendingGlobalNuggetAcks(currentDb = null) {
    let info;
    try {
        info = _resolveGlobalNuggetStateDbInfo();
    } catch {
        return { ok: false, reconciledCount: 0, remainingCount: 0 };
    }
    if (info.type === 'memory') {
        return { ok: true, reconciledCount: 0, remainingCount: 0 };
    }

    const collected = [];
    let hadUnreadableSource = false;
    const seenDbKeys = new Set();

    const collectFromOpenHandle = (handle) => {
        if (!handle || (typeof handle.isOpen === 'boolean' && !handle.isOpen)) return;
        try {
            const dbList = handle.prepare(`PRAGMA database_list`).all();
            const mainFile = dbList.find((r) => r.name === 'main')?.file;
            if (mainFile) {
                seenDbKeys.add(_canonicalizeDbCacheKey(mainFile));
            }
        } catch {}
        try {
            const hasTable = handle.prepare(
                `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ide_agent_global_nugget_pending_acks' LIMIT 1`
            ).get();
            if (!hasTable) return;
            const rows = handle.prepare(
                `SELECT key, op, op_gen, op_ts, remote_updated_at FROM ide_agent_global_nugget_pending_acks`
            ).all();
            for (const r of rows) {
                collected.push({ sourceType: 'handle', handle, ...r });
            }
        } catch {
            hadUnreadableSource = true;
        }
    };

    collectFromOpenHandle(currentDb);
    for (const cached of dbCache.values()) {
        if (cached && typeof cached.then !== 'function' && cached !== currentDb) {
            collectFromOpenHandle(cached);
        }
    }

    const siblings = _collectSiblingProjectDbPaths(currentDb);
    for (const { projDir, dbPath } of siblings) {
        let canon;
        try {
            canon = _canonicalizeDbCacheKey(dbPath);
        } catch {
            continue;
        }
        if (seenDbKeys.has(canon)) continue;
        seenDbKeys.add(canon);
        try {
            _assertSymlinkSafeDbPath(dbPath, projDir);
        } catch {
            continue;
        }
        let sibHandle = null;
        try {
            sibHandle = new NodeSqliteDriver(dbPath, { readOnly: true });
            const hasTable = sibHandle.prepare(
                `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ide_agent_global_nugget_pending_acks' LIMIT 1`
            ).get();
            if (!hasTable) continue;
            const rows = sibHandle.prepare(
                `SELECT key, op, op_gen, op_ts, remote_updated_at FROM ide_agent_global_nugget_pending_acks`
            ).all();
            for (const r of rows) {
                collected.push({ sourceType: 'sibling', dbPath, ...r });
            }
        } catch {
            hadUnreadableSource = true;
        } finally {
            if (sibHandle) {
                try { sibHandle.close(); } catch {}
            }
        }
    }

    const sidecarInfo = _getPendingAcksSidecarDir();
    if (sidecarInfo && fs.existsSync(sidecarInfo.dir)) {
        try {
            _assertSymlinkSafeDbPath(sidecarInfo.dir, sidecarInfo.allowedRoot);
            const files = fs.readdirSync(sidecarInfo.dir);
            for (const name of files) {
                if (!name.endsWith('.json')) continue;
                const filePath = path.join(sidecarInfo.dir, name);
                try {
                    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
                    if (parsed && parsed.key && (parsed.op === 'remember' || parsed.op === 'forget')) {
                        collected.push({
                            sourceType: 'sidecar',
                            filePath,
                            key: parsed.key,
                            op: parsed.op,
                            op_gen: Number(parsed.op_gen ?? PROVISIONAL_GLOBAL_OP_GEN),
                            op_ts: parsed.op_ts ?? null,
                            remote_updated_at: parsed.remote_updated_at ?? null
                        });
                    }
                } catch {
                    hadUnreadableSource = true;
                }
            }
        } catch {
            hadUnreadableSource = true;
        }
    }

    if (collected.length === 0) {
        return { ok: !hadUnreadableSource, reconciledCount: 0, remainingCount: 0, hadUnreadableSource, nonAmbiguousRemainingCount: 0 };
    }

    const ledgerInfo = inspectGlobalNuggetLedger(currentDb);
    if (!ledgerInfo.db || !ledgerInfo.readable || !ledgerInfo.writable || ledgerInfo.legacyImportOk === false) {
        return { ok: false, reconciledCount: 0, remainingCount: collected.length, hadUnreadableSource, nonAmbiguousRemainingCount: collected.length };
    }

    // Sort positive op_gen ascending first, then provisional (< 0) by effective timestamp ascending (remember before forget on tie)
    collected.sort((a, b) => {
        const aGen = Number(a.op_gen ?? PROVISIONAL_GLOBAL_OP_GEN);
        const bGen = Number(b.op_gen ?? PROVISIONAL_GLOBAL_OP_GEN);
        const aPos = aGen > 0;
        const bPos = bGen > 0;
        if (aPos && bPos) return aGen - bGen;
        if (aPos && !bPos) return -1;
        if (!aPos && bPos) return 1;
        const aUs = _ackMaxMicros(a.op_ts, a.remote_updated_at);
        const bUs = _ackMaxMicros(b.op_ts, b.remote_updated_at);
        if (aUs !== bUs) return aUs < bUs ? -1 : 1;
        if (a.op === b.op) return 0;
        return a.op === 'remember' ? -1 : 1;
    });

    let reconciledCount = 0;
    let remainingCount = 0;
    let nonAmbiguousRemainingCount = 0;
    const ambiguousKeys = new Set();
    const siblingDeletes = new Map();

function _deleteReconciledPendingRow(targetHandle, { key, op, rawGen, opTs, rawOpTs, rawRemoteUpdatedAt }) {
    targetHandle.prepare(
        `DELETE FROM ide_agent_global_nugget_pending_acks
         WHERE key = ? AND op = ? AND op_gen = ?
           AND COALESCE(op_ts, '') = COALESCE(?, '')
           AND COALESCE(remote_updated_at, '') = COALESCE(?, '')`
    ).run(key, op, rawGen, rawOpTs ?? null, rawRemoteUpdatedAt ?? null);
    if (op === 'forget') {
        const tRows = targetHandle.prepare(
            `SELECT rowid AS _rowid, deleted_at, COALESCE(op_gen, 0) AS op_gen FROM ide_agent_nugget_tombstones WHERE key = ? AND project IS NULL`
        ).all(key);
        const deleteMatchedTomb = targetHandle.prepare(`
            DELETE FROM ide_agent_nugget_tombstones
            WHERE rowid = ?
              AND key = ?
              AND project IS NULL
              AND COALESCE(op_gen, 0) = ?
              AND COALESCE(deleted_at, '') = COALESCE(?, '')
        `);
        const targetUs = opTs ? parsePgTimestampMicros(opTs) : null;
        for (const tRow of tRows) {
            if (Number(tRow.op_gen || 0) !== rawGen) continue;
            if (rawGen > 0) {
                deleteMatchedTomb.run(tRow._rowid, key, rawGen, tRow.deleted_at ?? null);
            } else if (targetUs !== null && targetUs > 0n) {
                const rowUs = tRow.deleted_at ? parsePgTimestampMicros(tRow.deleted_at) : null;
                if (rowUs !== null && rowUs === targetUs) {
                    deleteMatchedTomb.run(tRow._rowid, key, rawGen, tRow.deleted_at ?? null);
                }
            }
        }
    }
}

    for (const rec of collected) {
        const rawGen = Number(rec.op_gen ?? PROVISIONAL_GLOBAL_OP_GEN);
        const opTsNorm = rec.op_ts ? normalizePgTimestampText(rec.op_ts, null) : null;
        const ackRes = recordGlobalNuggetAckOpWithStatus(
            rec.key,
            rec.op,
            rawGen,
            opTsNorm,
            rec.remote_updated_at ?? null,
            currentDb
        );
        if (!ackRes.persisted) {
            remainingCount += 1;
            if (ackRes.ambiguous) {
                ambiguousKeys.add(rec.key);
            } else {
                nonAmbiguousRemainingCount += 1;
            }
            continue;
        }
        reconciledCount += 1;
        if (rec.sourceType === 'sidecar') {
            try { fs.unlinkSync(rec.filePath); } catch {}
        } else if (rec.sourceType === 'handle') {
            try {
                _deleteReconciledPendingRow(rec.handle, {
                    key: rec.key,
                    op: rec.op,
                    rawGen,
                    opTs: opTsNorm,
                    rawOpTs: rec.op_ts ?? null,
                    rawRemoteUpdatedAt: rec.remote_updated_at ?? null
                });
            } catch {}
        } else if (rec.sourceType === 'sibling') {
            if (!siblingDeletes.has(rec.dbPath)) siblingDeletes.set(rec.dbPath, []);
            siblingDeletes.get(rec.dbPath).push({
                key: rec.key,
                op: rec.op,
                rawGen,
                opTs: opTsNorm,
                rawOpTs: rec.op_ts ?? null,
                rawRemoteUpdatedAt: rec.remote_updated_at ?? null
            });
        }
    }

    for (const [dbPath, rows] of siblingDeletes.entries()) {
        let rwHandle = null;
        try {
            rwHandle = new NodeSqliteDriver(dbPath);
            for (const item of rows) {
                _deleteReconciledPendingRow(rwHandle, item);
            }
        } catch {
            // Ledger already durably persisted; cleanup retries on next pass if sibling was temporarily locked
        } finally {
            if (rwHandle) {
                try { rwHandle.close(); } catch {}
            }
        }
    }

    if (sidecarInfo && fs.existsSync(sidecarInfo.dir)) {
        try {
            if (fs.readdirSync(sidecarInfo.dir).length === 0) {
                fs.rmdirSync(sidecarInfo.dir);
            }
        } catch {}
    }

    return {
        ok: !hadUnreadableSource && remainingCount === 0,
        reconciledCount,
        remainingCount,
        hadUnreadableSource,
        nonAmbiguousRemainingCount,
        ...(ambiguousKeys.size > 0 ? { ambiguousKeys: [...ambiguousKeys] } : {})
    };
}

export function recordGlobalNuggetLegacyReplay(key, remoteUpdatedAt, db = null) {
    const iso = remoteUpdatedAt ? normalizePgTimestampText(remoteUpdatedAt, null) : null;
    if (!key || !iso) return false;
    const ledgerInfo = inspectGlobalNuggetLedger(db);
    if (ledgerInfo.mode === 'durable' && (!ledgerInfo.db || !ledgerInfo.readable || !ledgerInfo.writable || ledgerInfo.legacyImportOk === false)) {
        return false;
    }
    _globalNuggetLegacyReplay.set(key, iso);
    if (ledgerInfo.mode === 'memory') return true;
    try {
        ledgerInfo.db.prepare(`
            INSERT INTO ide_agent_global_nugget_legacy (key, remote_updated_at)
            VALUES (?, ?)
            ON CONFLICT(key) DO UPDATE SET remote_updated_at = excluded.remote_updated_at
        `).run(key, iso);
        return true;
    } catch {
        return false;
    }
}

export function getGlobalNuggetLegacyReplay(key, db = null) {
    if (!key) return null;
    const ledgerDb = _getGlobalNuggetLedgerDb(db);
    if (ledgerDb) {
        try {
            const row = ledgerDb.prepare(`SELECT remote_updated_at FROM ide_agent_global_nugget_legacy WHERE key = ?`).get(key);
            if (row?.remote_updated_at) return row.remote_updated_at;
        } catch {}
    }
    return _globalNuggetLegacyReplay.get(key) || null;
}

export function clearGlobalNuggetLegacyReplay(key, db = null) {
    if (!key) return;
    _globalNuggetLegacyReplay.delete(key);
    const ledgerDb = _getGlobalNuggetLedgerDb(db);
    if (ledgerDb) {
        try {
            ledgerDb.prepare(`DELETE FROM ide_agent_global_nugget_legacy WHERE key = ?`).run(key);
        } catch {}
    }
}

/**
 * Records an acknowledged (committed to PG) global nugget operation for a key and reports whether
 * durable persistence succeeded. Legacy operations with explicit opGen === 0 do NOT mint a fresh gen.
 * Provisional operations with opGen < 0 allocate a fresh durable generation when the ledger is writable.
 * When excluded.op_gen > stored op_gen, op_ts and remote_updated_at are replaced strictly (never coalesced).
 * @param {string} key
 * @param {'remember'|'forget'} op
 * @param {number} [opGen]
 * @param {string|null} [opTs=null]
 * @param {string|null} [remoteUpdatedAt=null]
 * @param {object|null} [db=null]
 * @returns {{ gen: number, persisted: boolean }}
 */
export function recordGlobalNuggetAckOpWithStatus(key, op, opGen, opTs = null, remoteUpdatedAt = null, db = null) {
    const numeric = opGen !== undefined ? Number(opGen) : NaN;
    if (opGen !== undefined && (!Number.isFinite(numeric) || numeric === 0)) {
        return { gen: 0, persisted: false };
    }
    const ledgerInfo = inspectGlobalNuggetLedger(db);
    const opTsIso = opTs ? normalizePgTimestampText(opTs, null) : null;
    const remoteIso = remoteUpdatedAt ? normalizePgTimestampText(remoteUpdatedAt, null) : null;
    const isProvisional = Number.isFinite(numeric) && numeric < 0;
    const fallbackGen = isProvisional
        ? PROVISIONAL_GLOBAL_OP_GEN
        : (Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : PROVISIONAL_GLOBAL_OP_GEN);

    if (ledgerInfo.mode === 'durable' && (!ledgerInfo.db || !ledgerInfo.readable || !ledgerInfo.writable || ledgerInfo.legacyImportOk === false)) {
        return { gen: fallbackGen, persisted: false };
    }

    let gen = PROVISIONAL_GLOBAL_OP_GEN;
    if (!isProvisional) {
        if (Number.isFinite(numeric) && numeric > 0) {
            gen = Math.floor(numeric);
        } else {
            gen = nextGlobalNuggetOpGen(db);
            if (gen <= 0) {
                return { gen: PROVISIONAL_GLOBAL_OP_GEN, persisted: false };
            }
        }
    }

    const incoming = {
        op,
        gen: isProvisional ? PROVISIONAL_GLOBAL_OP_GEN : gen,
        opTs: opTsIso,
        remoteUpdatedAt: remoteIso,
        provisional: isProvisional
    };

    if (ledgerInfo.mode === 'memory') {
        const existing = _globalNuggetAckOp.get(key) || null;
        const { decision, nextRow, superseded } = _evaluateGlobalAckUpdate(existing, incoming);
        if (decision === 'ambiguous') {
            return { gen: existing?.gen ?? fallbackGen, persisted: false, ambiguous: true };
        }
        if (decision === 'superseded') {
            return { gen: existing?.gen ?? fallbackGen, persisted: true, superseded: true };
        }
        _globalNuggetLegacyReplay.delete(key);
        _globalNuggetAckOp.set(key, nextRow);
        if (nextRow.gen > _globalNuggetOpSeq) {
            _globalNuggetOpSeq = nextRow.gen;
        }
        return { gen: nextRow.gen, persisted: true, ...(superseded ? { superseded: true } : {}) };
    }

    const inOuterTx = _isDbInTransaction(ledgerInfo.db);
    let res;
    try {
        res = _applyGlobalAckAtomic(ledgerInfo.db, key, incoming);
    } catch {
        return { gen: fallbackGen, persisted: false };
    }
    if (res.decision === 'ambiguous') {
        return { gen: res.row?.gen ?? fallbackGen, persisted: false, ambiguous: true };
    }
    if (res.decision === 'superseded') {
        if (res.row && !inOuterTx) {
            _globalNuggetAckOp.set(key, res.row);
        }
        return { gen: res.row?.gen ?? fallbackGen, persisted: true, superseded: true };
    }
    if (res.persisted && res.decision === 'apply' && res.row) {
        if (!inOuterTx) {
            _globalNuggetLegacyReplay.delete(key);
            _globalNuggetAckOp.set(key, res.row);
            if (res.row.gen > _globalNuggetOpSeq) {
                _globalNuggetOpSeq = res.row.gen;
            }
        }
        return { gen: res.row.gen, persisted: true, ...(res.superseded ? { superseded: true } : {}) };
    }
    return { gen: fallbackGen, persisted: false };
}

/**
 * Records an acknowledged (committed to PG) global nugget operation for a key.
 * @returns {number}
 */
export function recordGlobalNuggetAckOp(key, op, opGen, opTs = null, remoteUpdatedAt = null, db = null) {
    return recordGlobalNuggetAckOpWithStatus(key, op, opGen, opTs, remoteUpdatedAt, db).gen;
}

function _pickNewerAck(mem, persisted) {
    if (!persisted) return mem;
    if (!mem) return persisted;
    if (!mem.provisional && !persisted.provisional) {
        if (persisted.gen !== mem.gen) return persisted.gen > mem.gen ? persisted : mem;
        if (mem.op === 'forget' && persisted.op !== 'forget') return mem;
        return persisted;
    }
    const pUs = _ackMaxMicros(persisted.opTs, persisted.remoteUpdatedAt);
    const mUs = _ackMaxMicros(mem.opTs, mem.remoteUpdatedAt);
    if (mem.provisional && persisted.provisional) {
        const maxBaseGen = Math.max(mem.gen > 0 ? mem.gen : 0, persisted.gen > 0 ? persisted.gen : 0);
        const keptGen = maxBaseGen > 0 ? maxBaseGen : PROVISIONAL_GLOBAL_OP_GEN;
        let winner;
        if (pUs !== mUs) winner = pUs > mUs ? persisted : mem;
        else if (persisted.op !== mem.op) winner = persisted.op === 'forget' ? persisted : mem;
        else winner = persisted;
        return winner.gen === keptGen ? winner : { ...winner, gen: keptGen };
    }
    const durable = mem.provisional ? persisted : mem;
    const prov = mem.provisional ? mem : persisted;
    if (prov.gen > 0 && prov.gen >= durable.gen) {
        return prov;
    }
    const durableUs = mem.provisional ? pUs : mUs;
    const provUs = mem.provisional ? mUs : pUs;
    if (provUs > durableUs) {
        const maxBaseGen = Math.max(durable.gen > 0 ? durable.gen : 0, prov.gen > 0 ? prov.gen : 0);
        const keptGen = maxBaseGen > 0 ? maxBaseGen : PROVISIONAL_GLOBAL_OP_GEN;
        return prov.gen === keptGen ? prov : { ...prov, gen: keptGen };
    }
    return durable;
}

function _getGlobalNuggetAckOpWithReadStatus(key, db = null) {
    const mem = _globalNuggetAckOp.get(key) || null;
    let info;
    try {
        info = _resolveGlobalNuggetStateDbInfo();
    } catch {
        return { ack: mem, readOk: false };
    }
    if (info.type === 'memory') {
        return { ack: mem, readOk: true };
    }
    const ledgerDb = _getGlobalNuggetLedgerDb(db);
    if (!ledgerDb) {
        return { ack: mem, readOk: false };
    }
    let persisted = null;
    try {
        let row;
        try {
            row = ledgerDb.prepare(
                `SELECT op, op_gen, op_ts, remote_updated_at, COALESCE(provisional, 0) AS provisional FROM ide_agent_global_nugget_ops WHERE key = ?`
            ).get(key);
        } catch (colErr) {
            if (!String(colErr?.message || '').includes('no such column')) throw colErr;
            row = ledgerDb.prepare(
                `SELECT op, op_gen, op_ts, remote_updated_at, 0 AS provisional FROM ide_agent_global_nugget_ops WHERE key = ?`
            ).get(key);
        }
        const opGenNum = Number(row?.op_gen);
        const isProv = Number(row?.provisional || 0) === 1 || (Number.isFinite(opGenNum) && opGenNum < 0);
        if (row && Number.isFinite(opGenNum) && (opGenNum > 0 || isProv)) {
            persisted = {
                gen: opGenNum,
                op: row.op,
                opTs: row.op_ts ?? null,
                remoteUpdatedAt: row.remote_updated_at ?? null,
                provisional: isProv
            };
        }
    } catch {
        return { ack: mem, readOk: false };
    }
    return { ack: _pickNewerAck(mem, persisted), readOk: true };
}

/**
 * Returns the latest acknowledged global nugget operation recorded for a key (persisted + in-memory), or null.
 * @param {string} key
 * @param {object|null} [db=null]
 * @returns {{ gen: number, op: 'remember' | 'forget', opTs: string | null, remoteUpdatedAt: string | null } | null}
 */
export function getGlobalNuggetAckOp(key, db = null) {
    return _getGlobalNuggetAckOpWithReadStatus(key, db).ack;
}

/**
 * Process-wide mutex serializing all global (project IS NULL) nugget writes, forgets,
 * and global tombstone/nugget replay across different project SQLite handles.
 */
export async function withGlobalNuggetLock(fn) {
    const prev = _globalNuggetLockChain;
    const current = prev.catch(() => {}).then(fn);
    const tail = current.then(() => undefined, () => undefined);
    _globalNuggetLockChain = tail;
    try {
        return await current;
    } finally {
        if (_globalNuggetLockChain === tail) {
            _globalNuggetLockChain = Promise.resolve();
        }
    }
}

function _hasPendingGlobalNuggetOps(db) {
    if (db) {
        try {
            if (db.prepare(`SELECT 1 FROM ide_agent_nugget_tombstones WHERE project IS NULL LIMIT 1`).get()) return true;
            if (db.prepare(`SELECT 1 FROM ide_agent_nuggets WHERE pg_synced = 0 AND project IS NULL LIMIT 1`).get()) return true;
            const hasPendingTable = db.prepare(
                `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ide_agent_global_nugget_pending_acks' LIMIT 1`
            ).get();
            if (hasPendingTable && db.prepare(`SELECT 1 FROM ide_agent_global_nugget_pending_acks LIMIT 1`).get()) return true;
        } catch {}
    }
    const sidecarInfo = _getPendingAcksSidecarDir();
    if (sidecarInfo && fs.existsSync(sidecarInfo.dir)) {
        try {
            if (fs.readdirSync(sidecarInfo.dir).some((f) => f.endsWith('.json'))) return true;
        } catch {}
    }
    return false;
}

export async function withDbSyncLock(db, fallbackKey, fn) {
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

/**
 * Parses a PostgreSQL / ISO-8601 / SQLite UTC timestamp into exact epoch microseconds (BigInt),
 * preserving full sub-millisecond precision without JS Date truncation.
 * @param {unknown} raw
 * @returns {bigint|null}
 */
export function parsePgTimestampMicros(raw) {
    if (raw === null || raw === undefined || raw === '') return null;
    if (raw instanceof Date) {
        return Number.isFinite(raw.getTime()) ? BigInt(raw.getTime()) * 1000n : null;
    }
    if (typeof raw === 'number') {
        return Number.isFinite(raw) ? BigInt(Math.trunc(raw)) * 1000n : null;
    }
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:(Z)|([+-])(\d{2})(?::?(\d{2})(?::?(\d{2}))?)?)?$/i.exec(trimmed);
    if (m) {
        const y = Number(m[1]);
        const mo = Number(m[2]);
        const d = Number(m[3]);
        const h = Number(m[4]);
        const mi = Number(m[5]);
        const s = Number(m[6]);
        const utcMs = Date.UTC(y, mo - 1, d, h, mi, s);
        const check = new Date(utcMs);
        if (
            !Number.isFinite(utcMs) ||
            check.getUTCFullYear() !== y ||
            check.getUTCMonth() !== mo - 1 ||
            check.getUTCDate() !== d ||
            check.getUTCHours() !== h ||
            check.getUTCMinutes() !== mi ||
            check.getUTCSeconds() !== s
        ) {
            return null;
        }
        let offsetMs = 0;
        if (m[9]) {
            const sign = m[9] === '+' ? 1 : -1;
            const tzH = Number(m[10] || 0);
            const tzM = Number(m[11] || 0);
            const tzS = Number(m[12] || 0);
            offsetMs = sign * (tzH * 3600 + tzM * 60 + tzS) * 1000;
        }
        const fracStr = (m[7] || '').slice(0, 6).padEnd(6, '0');
        const fracUs = BigInt(fracStr);
        return BigInt(utcMs - offsetMs) * 1000n + fracUs;
    }
    const fallback = parseUtcTimestamp(trimmed);
    return fallback ? BigInt(fallback.getTime()) * 1000n : null;
}

/**
 * Formats an exact UTC epoch-microsecond BigInt into ISO-8601 format, preserving microsecond digits
 * when non-zero (e.g. `2030-01-01T00:00:10.123456Z`).
 * @param {bigint} micros
 * @returns {string}
 */
export function formatMicrosToIso(micros) {
    const ms = micros >= 0n ? micros / 1000n : (micros - 999n) / 1000n;
    const remUs = Number(micros - ms * 1000n);
    const iso = new Date(Number(ms)).toISOString();
    return remUs === 0 ? iso : `${iso.slice(0, -1)}${String(remUs).padStart(3, '0')}Z`;
}

/**
 * Normalizes a PG / ISO / Date timestamp to microsecond-preserving UTC ISO-8601 text.
 * @param {unknown} raw
 * @param {string|null} [fallback=null]
 * @returns {string|null}
 */
export function normalizePgTimestampText(raw, fallback = null) {
    const us = parsePgTimestampMicros(raw);
    return us !== null ? formatMicrosToIso(us) : fallback;
}

/**
 * Extracts microsecond-exact updated_at text from a PG RETURNING/SELECT row, preferring
 * `updated_at_text` over the JS Date-truncated `updated_at` column.
 * @param {object|null|undefined} row
 * @returns {string|null}
 */
export function extractPgUpdatedAtText(row) {
    if (!row || typeof row !== 'object') return null;
    if (typeof row.updated_at_text === 'string' && row.updated_at_text.trim()) {
        return normalizePgTimestampText(row.updated_at_text, null);
    }
    return normalizePgTimestampText(row.updated_at, null);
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

/**
 * Invalidates the cached PostgreSQL schema capability descriptor for a pool (or single schema).
 * @param {object} [poolRef=pool]
 * @param {string|null} [schemaName=null]
 */
export function invalidatePgSchemaInfoCache(poolRef = pool, schemaName = null) {
    const cacheOwner = (poolRef && (typeof poolRef === 'object' || typeof poolRef === 'function')) ? poolRef : pool;
    if (!schemaName) {
        _pgSchemaInfoCache.delete(cacheOwner);
        return;
    }
    const existing = _pgSchemaInfoCache.get(cacheOwner);
    if (existing) {
        existing.delete(schemaName);
    }
}

function isPgVectorDimError(err) {
    const code = typeof err?.code === 'string' ? err.code : '';
    const msg = typeof err?.message === 'string' ? err.message : '';
    return (
        (code === '22000' && /expected \d+ dimensions|different vector dimensions/i.test(msg)) ||
        /expected \d+ dimensions, not \d+/i.test(msg)
    );
}

function isPgSchemaRetryableError(err) {
    const code = typeof err?.code === 'string' ? err.code : '';
    return code === '42P10' || code === '42703' || code === '42P01' || isPgVectorDimError(err);
}

async function refreshPgEmbedDim(client, schemaInfo, useSavepoint = false, tableName = 'ide_agent_memory') {
    const sp = 'sp_dim_probe';
    const isNuggets = tableName === 'ide_agent_nuggets';
    const targetTable = isNuggets ? 'ide_agent_nuggets' : 'ide_agent_memory';
    const dimField = isNuggets ? 'nuggetEmbedDim' : 'embedDim';
    try {
        if (useSavepoint) {
            await client.query(`SAVEPOINT ${sp}`);
        }
        const dimRes = await client.query(
            `SELECT format_type(a.atttypid, a.atttypmod) AS vec_type
             FROM pg_attribute a
             JOIN pg_class c ON c.oid = a.attrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = current_schema()
               AND c.relname = '${targetTable}'
               AND a.attname = 'embedding'
               AND a.attnum > 0
               AND NOT a.attisdropped
             LIMIT 1`
        );
        if (useSavepoint) {
            await client.query(`RELEASE SAVEPOINT ${sp}`);
        }
        const vecType = String(dimRes?.rows?.[0]?.vec_type || '');
        const dimMatch = vecType.match(/^vector\((\d+)\)$/i);
        if (dimMatch) {
            schemaInfo[dimField] = Number(dimMatch[1]);
            return { conclusive: true, embedDim: schemaInfo[dimField] };
        }
        if (vecType === 'vector') {
            schemaInfo[dimField] = null;
            return { conclusive: true, embedDim: null };
        }
        return { conclusive: false, embedDim: schemaInfo[dimField] };
    } catch {
        if (useSavepoint) {
            try { await client.query(`ROLLBACK TO SAVEPOINT ${sp}`); } catch {}
            try { await client.query(`RELEASE SAVEPOINT ${sp}`); } catch {}
        }
        return { conclusive: false, embedDim: schemaInfo[dimField] };
    }
}

function isPermanentRowDataError(err) {
    const code = typeof err?.code === 'string' ? err.code : '';
    return code === '22001' || code === '22P02' || code === '23514';
}

function getVectorDim(embedStr) {
    if (!embedStr || typeof embedStr !== 'string') return null;
    const trimmed = embedStr.trim();
    if (!trimmed) return null;
    const inner = trimmed.startsWith('[') && trimmed.endsWith(']')
        ? trimmed.slice(1, -1).trim()
        : trimmed;
    if (!inner) return 0;
    let count = 1;
    for (let i = 0; i < inner.length; i++) {
        if (inner.charCodeAt(i) === 44) count++;
    }
    return count;
}

function isVectorDimCompatible(embedStr, expectedDim) {
    if (!embedStr || !Number.isInteger(expectedDim) || expectedDim <= 0) return true;
    const dim = getVectorDim(embedStr);
    return dim === null || dim === expectedDim;
}

function escapeSqliteLike(val) {
    return String(val || '').replace(/[\\%_]/g, '\\$&');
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

        let embedDim = null;
        let nuggetEmbedDim = null;
        try {
            const dimRes = await client.query(
                `SELECT c.relname AS table_name, format_type(a.atttypid, a.atttypmod) AS vec_type
                 FROM pg_attribute a
                 JOIN pg_class c ON c.oid = a.attrelid
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = current_schema()
                   AND c.relname IN ('ide_agent_memory', 'ide_agent_nuggets')
                   AND a.attname = 'embedding'
                   AND a.attnum > 0
                   AND NOT a.attisdropped`
            );
            const dimRows = Array.isArray(dimRes?.rows) ? dimRes.rows : [];
            for (const r of dimRows) {
                const tbl = r?.table_name ? String(r.table_name) : 'ide_agent_memory';
                const vecType = String(r?.vec_type || '');
                const dimMatch = vecType.match(/^vector\((\d+)\)$/i);
                const parsedDim = dimMatch ? Number(dimMatch[1]) : (vecType === 'vector' ? null : undefined);
                if (parsedDim === undefined) continue;
                if (tbl === 'ide_agent_memory') {
                    embedDim = parsedDim;
                } else if (tbl === 'ide_agent_nuggets') {
                    nuggetEmbedDim = parsedDim;
                }
            }
        } catch {
            // Optional vector dimension probe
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
            embedDim,
            nuggetEmbedDim,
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

async function _pullProjectMemoryImpl(projectName, db, _pool = pool, options = {}, _schemaRetried = false) {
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
    let shouldRetrySchema = false;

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
                    `SELECT cursor_updated_at, cursor_id, has_more FROM ide_agent_sync_state WHERE project = ? LIMIT 1`
                ).get(projectName);
            } catch {
                savedCursor = null;
            }
        }

        const allMemRows = [];
        const pullRowIndexById = new Map();
        const resumeFromHasMore = Boolean(savedCursor?.has_more) && (options.since === undefined || options.since === null);
        let cursorUpdatedAt = options.since !== undefined && options.since !== null
            ? _normalizePgCursorTs(options.since, '1970-01-01T00:00:00.000Z')
            : _normalizePgCursorTs(savedCursor?.cursor_updated_at, '1970-01-01T00:00:00.000Z');
        let cursorId = schema.idIsUuid
            ? ((!schema.hasUpdatedAt && !resumeFromHasMore)
                ? PG_NIL_UUID
                : ((options.since === undefined || options.since === null)
                    ? (normalizePgIdParam(savedCursor?.cursor_id, true) || PG_NIL_UUID)
                    : PG_NIL_UUID))
            : ((options.since === undefined || options.since === null) && Number.isFinite(Number(savedCursor?.cursor_id))
                ? Math.max(0, Math.floor(Number(savedCursor.cursor_id)))
                : 0);

        const defaultOverlapMs = 5000;
        const overlapMs = options.cursorOverlapMs !== undefined && options.cursorOverlapMs !== null
            ? (Number.isFinite(Number(options.cursorOverlapMs)) && Number(options.cursorOverlapMs) >= 0 ? Math.floor(Number(options.cursorOverlapMs)) : 0)
            : defaultOverlapMs;

        const cursorTsSortKey = (tsStr) => {
            const ms = parseUtcTimestamp(tsStr)?.getTime() ?? 0;
            const micro = String(tsStr || '').match(/\.(\d+)/)?.[1]?.padEnd(6, '0').slice(0, 6) || '000000';
            return `${String(Math.max(0, ms)).padStart(16, '0')}.${micro}`;
        };

        if (schema.hasUpdatedAt) {
            const isEpochCursor = cursorUpdatedAt === '1970-01-01T00:00:00.000Z';
            const useOverlap = !isEpochCursor && !resumeFromHasMore && (options.since === undefined || options.since === null) && overlapMs > 0;
            let pageCursorTs = cursorUpdatedAt;
            let pageCursorId = cursorId;
            if (useOverlap) {
                const parsedMs = parseUtcTimestamp(cursorUpdatedAt)?.getTime();
                if (Number.isFinite(parsedMs) && parsedMs > overlapMs) {
                    pageCursorTs = new Date(parsedMs - overlapMs).toISOString();
                    pageCursorId = schema.idIsUuid ? PG_NIL_UUID : 0;
                }
            }
            let maxSeenTs = cursorUpdatedAt;
            let maxSeenId = cursorId;
            let maxSeenKey = cursorTsSortKey(maxSeenTs);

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
                const memRes = await client.query(memQuery, [projectName, pageCursorTs, pageCursorId, pageLimit]);
                const rows = Array.isArray(memRes?.rows) ? memRes.rows : [];
                if (rows.length === 0) {
                    hasMore = false;
                    break;
                }
                for (const r of rows) {
                    const rid = String(r.id);
                    const existingIdx = pullRowIndexById.get(rid);
                    if (existingIdx === undefined) {
                        pullRowIndexById.set(rid, allMemRows.length);
                        allMemRows.push(r);
                    } else {
                        allMemRows[existingIdx] = r;
                    }
                }
                const last = rows[rows.length - 1];
                const lastId = normalizePgIdParam(last.id, schema.idIsUuid);
                const rawNextTs = last.updated_at_cursor ?? last.updated_at;
                const nextTs = rawNextTs ? _normalizePgCursorTs(rawNextTs, pageCursorTs) : pageCursorTs;
                const idAdvanced = lastId !== null && (
                    schema.idIsUuid
                        ? lastId > String(pageCursorId).toLowerCase()
                        : lastId > pageCursorId
                );
                if (nextTs === pageCursorTs && !idAdvanced) {
                    hasMore = false;
                    break;
                }
                const nextKey = cursorTsSortKey(nextTs);
                if (nextKey > maxSeenKey) {
                    maxSeenTs = nextTs;
                    maxSeenKey = nextKey;
                    maxSeenId = lastId !== null ? lastId : (schema.idIsUuid ? PG_NIL_UUID : 0);
                } else if (nextKey === maxSeenKey && lastId !== null) {
                    const cmpAdv = schema.idIsUuid
                        ? lastId > String(maxSeenId).toLowerCase()
                        : lastId > maxSeenId;
                    if (cmpAdv) {
                        maxSeenTs = nextTs;
                        maxSeenId = lastId;
                    }
                }
                const prevPageCursorTs = pageCursorTs;
                pageCursorTs = nextTs;
                if (lastId !== null) {
                    pageCursorId = lastId;
                } else if (nextTs !== prevPageCursorTs) {
                    pageCursorId = schema.idIsUuid ? PG_NIL_UUID : 0;
                }
                if (rows.length < pageLimit) {
                    hasMore = false;
                    break;
                }
                if (allMemRows.length >= maxRows) {
                    hasMore = true;
                }
            }
            // When stopping mid-overlap (hasMore = true) behind the high-water mark, persist the actual scan position
            // so the next continuation pull resumes without skipping unseen rows in the overlap window.
            const pageCursorKey = cursorTsSortKey(pageCursorTs);
            const pageBehindMax =
                pageCursorKey < maxSeenKey ||
                (pageCursorKey === maxSeenKey && (
                    schema.idIsUuid
                        ? String(pageCursorId).toLowerCase() < String(maxSeenId).toLowerCase()
                        : Number(pageCursorId) < Number(maxSeenId)
                ));
            nextCursor = (hasMore && pageBehindMax)
                ? { updatedAt: pageCursorTs, id: pageCursorId }
                : { updatedAt: maxSeenTs, id: maxSeenId };
        } else {
            // For ID-only legacy UUID schemas, reset to PG_NIL_UUID only when starting a fresh scan (not resuming has_more=1)
            if (schema.idIsUuid && !resumeFromHasMore) {
                cursorId = PG_NIL_UUID;
            }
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
                for (const r of rows) {
                    const rid = String(r.id);
                    const existingIdx = pullRowIndexById.get(rid);
                    if (existingIdx === undefined) {
                        pullRowIndexById.set(rid, allMemRows.length);
                        allMemRows.push(r);
                    } else {
                        allMemRows[existingIdx] = r;
                    }
                }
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
                   supersedes_id, superseded_by, pg_supersedes_id, pg_superseded_by,
                   invalidated_reason, provenance, valid_until, sync_uuid, remote_updated_at
            FROM ide_agent_memory
            WHERE pg_id = ? AND (project = ? OR project IS NULL)
            LIMIT 1
        `);
        const findBySyncUuid = db.prepare(`
            SELECT id, pg_id, pg_synced, category, content, tags, embedding, status,
                   supersedes_id, superseded_by, pg_supersedes_id, pg_superseded_by,
                   invalidated_reason, provenance, valid_until, sync_uuid, remote_updated_at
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
                supersedes_id, superseded_by, pg_supersedes_id, pg_superseded_by,
                invalidated_reason, provenance, valid_until,
                sync_uuid, remote_updated_at, created_at, updated_at, pg_synced
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), COALESCE(?, CURRENT_TIMESTAMP), 1)
        `);
        const reconcilePgId = db.prepare(`
            UPDATE ide_agent_memory
            SET pg_id = ?, sync_uuid = COALESCE(NULLIF(sync_uuid, ''), ?), project = COALESCE(project, ?),
                pg_synced = CASE WHEN pg_synced = -1 THEN 1 ELSE pg_synced END
            WHERE id = ? AND pg_id IS NULL
        `);
        const reconcileChangedPgId = db.prepare(`
            UPDATE ide_agent_memory
            SET pg_id = ?, project = COALESCE(project, ?),
                pg_synced = CASE WHEN pg_synced = -1 THEN 1 ELSE pg_synced END
            WHERE id = ? AND sync_uuid = ? AND (project = ? OR project IS NULL)
        `);
        const clearPgIdStmt = db.prepare(`
            UPDATE ide_agent_memory
            SET pg_id = NULL,
                pg_synced = CASE WHEN COALESCE(pg_synced, 0) = 1 THEN -1 ELSE pg_synced END
            WHERE id = ? AND (project = ? OR project IS NULL)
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
                pg_supersedes_id = ?,
                pg_superseded_by = ?,
                invalidated_reason = ?,
                provenance = ?,
                valid_until = ?,
                sync_uuid = COALESCE(?, sync_uuid),
                remote_updated_at = COALESCE(?, remote_updated_at),
                updated_at = COALESCE(?, CURRENT_TIMESTAMP),
                hydra_synced = 0
            WHERE id = ? AND pg_synced = 1 AND (project = ? OR project IS NULL)
        `);
        const updateRemoteUpdatedAtOnly = db.prepare(`
            UPDATE ide_agent_memory
            SET remote_updated_at = ?
            WHERE id = ? AND pg_synced = 1 AND (project = ? OR project IS NULL)
        `);
        const updateInsertedLineage = db.prepare(`
            UPDATE ide_agent_memory
            SET supersedes_id = ?, superseded_by = ?
            WHERE id = ?
        `);
        const backfillLineageStmt = db.prepare(`
            UPDATE ide_agent_memory
            SET supersedes_id = COALESCE(supersedes_id, ?),
                superseded_by = COALESCE(superseded_by, ?),
                hydra_synced = 0
            WHERE id = ? AND (project = ? OR project IS NULL)
              AND (
                (? IS NOT NULL AND supersedes_id IS NULL)
                OR (? IS NOT NULL AND superseded_by IS NULL)
              )
        `);

        withTransaction(db, () => {
            const pgToLocalId = new Map();
            const existingMapped = db.prepare(
                `SELECT id, pg_id, sync_uuid FROM ide_agent_memory WHERE pg_id IS NOT NULL AND (project = ? OR project IS NULL)`
            ).all(projectName);
            const localIdByPgId = new Map();
            for (const r of existingMapped) {
                const pgKey = normalizePgIdParam(r.pg_id, schema.idIsUuid);
                if (pgKey !== null) {
                    pgToLocalId.set(pgKey, Number(r.id));
                }
                localIdByPgId.set(String(r.pg_id), r);
            }
            const resolveLocalRef = (pgRef) => {
                const pgKey = normalizePgIdParam(pgRef, schema.idIsUuid);
                if (pgKey === null) return null;
                return pgToLocalId.get(pgKey) ?? null;
            };

            // Two-phase UUID-first pg_id reconciliation so swapped/reused PG IDs never trigger
            // UNIQUE(COALESCE(project, ''), sync_uuid) collisions or silent row omissions.
            const pendingRemaps = [];
            const idsToClearPgId = new Set();
            for (const row of allMemRows) {
                if (row.id === null || row.id === undefined) continue;
                const pgIdStr = String(row.id);
                const remoteSyncUuid = row.sync_uuid ? String(row.sync_uuid) : null;
                if (remoteSyncUuid) {
                    const uuidMatch = findBySyncUuid.get(remoteSyncUuid, projectName);
                    if (uuidMatch && String(uuidMatch.pg_id ?? '') !== pgIdStr) {
                        pendingRemaps.push({
                            localId: uuidMatch.id,
                            oldPgId: uuidMatch.pg_id ?? null,
                            newPgId: pgIdStr,
                            syncUuid: remoteSyncUuid
                        });
                        if (uuidMatch.pg_id !== null && uuidMatch.pg_id !== undefined) {
                            idsToClearPgId.add(Number(uuidMatch.id));
                        }
                    }
                    const holder = localIdByPgId.get(pgIdStr);
                    if (holder && (!uuidMatch || Number(holder.id) !== Number(uuidMatch.id))) {
                        if (uuidMatch || (holder.sync_uuid && String(holder.sync_uuid) !== remoteSyncUuid)) {
                            idsToClearPgId.add(Number(holder.id));
                        }
                    }
                }
            }
            if (idsToClearPgId.size > 0) {
                for (const lid of idsToClearPgId) {
                    clearPgIdStmt.run(lid, projectName);
                }
                for (const [k, v] of pgToLocalId.entries()) {
                    if (idsToClearPgId.has(Number(v))) {
                        pgToLocalId.delete(k);
                    }
                }
            }
            for (const rm of pendingRemaps) {
                const chg = reconcileChangedPgId.run(rm.newPgId, projectName, rm.localId, rm.syncUuid, projectName);
                if (chg.changes > 0) {
                    const newPgKey = normalizePgIdParam(rm.newPgId, schema.idIsUuid);
                    if (newPgKey !== null) {
                        pgToLocalId.set(newPgKey, Number(rm.localId));
                    }
                }
            }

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
                const rawRemoteUpdatedAt = schema.hasUpdatedAt ? (row.updated_at_cursor ?? row.updated_at ?? null) : null;
                const normRemoteUpdatedAt = rawRemoteUpdatedAt ? _normalizePgCursorTs(rawRemoteUpdatedAt, null) : null;
                const remoteSyncUuid = row.sync_uuid ? String(row.sync_uuid) : null;
                const pgSupRefStr = schema.hasSupersedesId && row.supersedes_id !== null && row.supersedes_id !== undefined
                    ? String(row.supersedes_id)
                    : null;
                const pgSupByRefStr = schema.hasSupersededBy && row.superseded_by !== null && row.superseded_by !== undefined
                    ? String(row.superseded_by)
                    : null;

                // Resolve stable sync_uuid identity BEFORE accepting numeric pg_id matches
                let existing = null;
                if (remoteSyncUuid) {
                    const uuidMatch = findBySyncUuid.get(remoteSyncUuid, projectName);
                    if (uuidMatch) {
                        if (uuidMatch.pg_id === null || uuidMatch.pg_id === undefined) {
                            reconcilePgId.run(pgIdStr, remoteSyncUuid, projectName, uuidMatch.id);
                            uuidMatch.pg_id = pgIdStr;
                            if (Number(uuidMatch.pg_synced) === -1) {
                                uuidMatch.pg_synced = 1;
                            }
                            if (pgKey !== null) {
                                pgToLocalId.set(pgKey, Number(uuidMatch.id));
                            }
                        }
                        existing = uuidMatch;
                    }
                }
                if (!existing) {
                    const pgMatch = findByPgId.get(pgIdStr, projectName);
                    if (pgMatch) {
                        const localUuid = pgMatch.sync_uuid ? String(pgMatch.sync_uuid) : null;
                        if (!remoteSyncUuid || !localUuid || localUuid === remoteSyncUuid) {
                            existing = pgMatch;
                        }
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
                        normRemoteUpdatedAt,
                        pgSupRefStr,
                        pgSupByRefStr,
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
                    pgSupRefStr,
                    pgSupByRefStr,
                    normReason,
                    serializedProv,
                    normValidUntil,
                    remoteSyncUuid || crypto.randomUUID(),
                    normRemoteUpdatedAt,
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
                        normRemoteUpdatedAt,
                        pgSupRefStr,
                        pgSupByRefStr,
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
                        const nextPgSupRef = schema.hasSupersedesId
                            ? pgSupRefStr
                            : (existing.pg_supersedes_id ?? null);
                        const nextPgSupByRef = schema.hasSupersededBy
                            ? pgSupByRefStr
                            : (existing.pg_superseded_by ?? null);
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
                        let nextEmbed = normEmbed;
                        // If PG column dimension changed and remote vector is NULL, clear incompatible local vector
                        if (
                            nextEmbed === null &&
                            schema.embedDim &&
                            existing.embedding &&
                            !isVectorDimCompatible(existing.embedding, schema.embedDim)
                        ) {
                            nextEmbed = null;
                        }
                        const nextSyncUuid = remoteSyncUuid || existing.sync_uuid || null;

                        const hasChanges =
                            normCat !== existing.category ||
                            normContent !== String(existing.content ?? '') ||
                            (nextTags ?? null) !== (existing.tags ?? null) ||
                            (nextEmbed ?? null) !== (existing.embedding ?? null) ||
                            nextStatus !== localStatus ||
                            nextSupersedes !== (existing.supersedes_id ?? null) ||
                            nextSupersededBy !== (existing.superseded_by ?? null) ||
                            nextPgSupRef !== (existing.pg_supersedes_id ?? null) ||
                            nextPgSupByRef !== (existing.pg_superseded_by ?? null) ||
                            nextReason !== (existing.invalidated_reason ?? null) ||
                            nextProv !== (existing.provenance ?? null) ||
                            nextValidUntil !== (existing.valid_until ?? null) ||
                            nextSyncUuid !== (existing.sync_uuid ?? null);

                        if (hasChanges) {
                            const updInfo = updateSyncedMem.run(
                                normCat,
                                normContent,
                                nextTags,
                                nextEmbed,
                                encodeEmbeddingBlob(nextEmbed),
                                nextStatus,
                                nextSupersedes,
                                nextSupersededBy,
                                nextPgSupRef,
                                nextPgSupByRef,
                                nextReason,
                                nextProv,
                                nextValidUntil,
                                remoteSyncUuid,
                                normRemoteUpdatedAt,
                                normUpdatedAt,
                                existing.id,
                                projectName
                            );
                            if (updInfo.changes > 0) {
                                updatedCount += 1;
                            }
                        } else if (normRemoteUpdatedAt && normRemoteUpdatedAt !== (existing.remote_updated_at ?? null)) {
                            updateRemoteUpdatedAtOnly.run(normRemoteUpdatedAt, existing.id, projectName);
                        }
                    }
                }
            }

            // Backfill any previously unresolved local lineage refs now that their counterparts may have arrived
            const unresolvedLineage = db.prepare(`
                SELECT id, supersedes_id, superseded_by, pg_supersedes_id, pg_superseded_by
                FROM ide_agent_memory
                WHERE (project = ? OR project IS NULL)
                  AND (
                    (pg_supersedes_id IS NOT NULL AND supersedes_id IS NULL)
                    OR (pg_superseded_by IS NOT NULL AND superseded_by IS NULL)
                  )
            `).all(projectName);
            for (const u of unresolvedLineage) {
                const resolvedSup = u.supersedes_id == null ? resolveLocalRef(u.pg_supersedes_id) : null;
                const resolvedSupBy = u.superseded_by == null ? resolveLocalRef(u.pg_superseded_by) : null;
                if (resolvedSup !== null || resolvedSupBy !== null) {
                    backfillLineageStmt.run(resolvedSup, resolvedSupBy, u.id, projectName, resolvedSup, resolvedSupBy);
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

        // 2. Pull Nuggets (scoped by project for shared SQLITE_PATH safety; respect local tombstones)
        const nugRes = await client.query(
            `SELECT key, project, value, kind, embedding::text as embedding, created_at, updated_at
             FROM ide_agent_nuggets
             WHERE project = $1`,
            [projectName]
        );
        const nugRows = Array.isArray(nugRes?.rows) ? nugRes.rows : [];
        const localTombstones = new Set();
        try {
            const tRows = db.prepare(`SELECT key FROM ide_agent_nugget_tombstones WHERE project = ?`).all(projectName);
            for (const t of tRows) localTombstones.add(t.key);
        } catch {}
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
                if (localTombstones.has(row.key)) {
                    continue;
                }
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
        if (!_schemaRetried && isPgSchemaRetryableError(err)) {
            invalidatePgSchemaInfoCache(_pool);
            shouldRetrySchema = true;
        } else {
            console.error(`[sqlite-engine] Pull failed for ${projectName}:`, err?.message || err);
            return { ok: false, pulledCount, updatedCount, deletedNuggets, hasMore, cursor: nextCursor, skipped: false, error: err?.message || String(err) };
        }
    } finally {
        if (client) client.release();
    }
    if (shouldRetrySchema) {
        return _pullProjectMemoryImpl(projectName, db, _pool, options, true);
    }
}

/**
 * PUSH: Compute Cache (SQLite) -> Object Storage (Postgres)
 * Serialized on the same DB-scoped lock as pullProjectMemory so pushes and pulls never race.
 */
export async function pushProjectMemory(projectName, db, _pool = pool) {
    return withDbSyncLock(db, projectName, async () => {
        if (_hasPendingGlobalNuggetOps(db)) {
            return withGlobalNuggetLock(() => _pushProjectMemoryImpl(projectName, db, _pool));
        }
        return _pushProjectMemoryImpl(projectName, db, _pool);
    });
}

async function _pushProjectMemoryImpl(projectName, db, _pool = pool, _schemaRetried = false) {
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
    let shouldRetrySchema = false;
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
        const dimClearedEntries = [];
        const nuggetUpdates = [];
        const reconciledSyncedNuggets = [];
        const staleGlobalNuggetDeletes = [];
        const clearedTombstones = [];
        const committedGlobalOps = [];
        const conflicts = [];
        const skippedRows = [];
        let spSeq = 0;
        let dimRefreshedForPush = false;
        let dimRefreshConclusive = false;
        let nuggetDimRefreshedForPush = false;
        let nuggetDimRefreshConclusive = false;

        // 1a. Push unsynced new episodic memories + any dirty rows whose legacy pg_id mismatches PG id type
        // Exclude quarantined displaced clean rows (pg_synced = -1) awaiting partial-page UUID reconciliation.
        const unsyncedMems = db.prepare(`
            SELECT id, category, content, tags, embedding, status, supersedes_id, superseded_by,
                   invalidated_reason, provenance, valid_until, sync_uuid, sync_gen, remote_updated_at, created_at, updated_at
            FROM ide_agent_memory
            WHERE pg_id IS NULL AND COALESCE(pg_synced, 0) = 0 AND (project = ? OR project IS NULL)
            ORDER BY id ASC
        `).all(projectName);

        const dirtyMems = db.prepare(`
            SELECT id, pg_id, category, content, tags, embedding, status, supersedes_id, superseded_by,
                   pg_supersedes_id, pg_superseded_by,
                   invalidated_reason, provenance, valid_until, sync_uuid, sync_gen, remote_updated_at, created_at, updated_at
            FROM ide_agent_memory
            WHERE pg_id IS NOT NULL AND COALESCE(pg_synced, 0) = 0
              AND (project = ? OR project IS NULL)
            ORDER BY id ASC
        `).all(projectName);

        const validDirtyMems = [];
        const mismatchedDirtyMems = [];
        const persistMismatchUuid = db.prepare(`UPDATE ide_agent_memory SET sync_uuid = ? WHERE id = ? AND (sync_uuid IS NULL OR sync_uuid = '')`);
        const readRowUuid = db.prepare(`SELECT sync_uuid FROM ide_agent_memory WHERE id = ?`);
        for (const mem of dirtyMems) {
            const pgIdParam = normalizePgIdParam(mem.pg_id, schema.idIsUuid);
            if (pgIdParam !== null) {
                validDirtyMems.push({ ...mem, pgIdParam });
            } else {
                // Incompatible-ID dirty rows enter the INSERT path, so persist a durable sync_uuid
                // beforehand to keep lost-ack retries idempotent via ON CONFLICT (sync_uuid).
                if (!mem.sync_uuid) {
                    const retryUuid = crypto.randomUUID();
                    const updRes = persistMismatchUuid.run(retryUuid, mem.id);
                    if (updRes && updRes.changes > 0) {
                        mem.sync_uuid = retryUuid;
                    } else {
                        mem.sync_uuid = readRowUuid.get(mem.id)?.sync_uuid || retryUuid;
                    }
                }
                mismatchedDirtyMems.push(mem);
            }
        }

        const rowsToInsert = [...unsyncedMems, ...mismatchedDirtyMems].sort((a, b) => Number(a.id) - Number(b.id));
        const returningCols = [
            'id::text as id',
            ...(schema.hasUpdatedAt ? ['updated_at::text AS updated_at_cursor'] : []),
            ...(schema.hasStatus ? ['status'] : [])
        ].join(', ');

        // Build atomic savepoint groups for linked supersession pairs/chains so a conflict or permanent error
        // in either half rolls back the entire group instead of committing half a supersession.
        const pendingById = new Map();
        for (const m of rowsToInsert) pendingById.set(Number(m.id), { kind: 'insert', mem: m });
        for (const m of validDirtyMems) pendingById.set(Number(m.id), { kind: 'update', mem: m });

        const ufParent = new Map();
        for (const id of pendingById.keys()) ufParent.set(id, id);
        const ufFind = (x) => {
            let root = x;
            while (ufParent.get(root) !== root) root = ufParent.get(root);
            let cur = x;
            while (ufParent.get(cur) !== root) {
                const nxt = ufParent.get(cur);
                ufParent.set(cur, root);
                cur = nxt;
            }
            return root;
        };
        const ufUnion = (a, b) => {
            const ra = ufFind(a);
            const rb = ufFind(b);
            if (ra !== rb) ufParent.set(ra, rb);
        };
        for (const [id, entry] of pendingById.entries()) {
            const supId = entry.mem.supersedes_id !== null && entry.mem.supersedes_id !== undefined ? Number(entry.mem.supersedes_id) : null;
            const supById = entry.mem.superseded_by !== null && entry.mem.superseded_by !== undefined ? Number(entry.mem.superseded_by) : null;
            if (supId !== null && pendingById.has(supId)) ufUnion(id, supId);
            if (supById !== null && pendingById.has(supById)) ufUnion(id, supById);
        }
        const groupsMap = new Map();
        for (const [id, entry] of pendingById.entries()) {
            const root = ufFind(id);
            if (!groupsMap.has(root)) groupsMap.set(root, []);
            groupsMap.get(root).push(entry);
        }
        const pushGroups = [...groupsMap.values()].sort(
            (a, b) => Math.min(...a.map((x) => Number(x.mem.id))) - Math.min(...b.map((x) => Number(x.mem.id)))
        );

        for (const groupEntries of pushGroups) {
            const groupInserts = groupEntries.filter((e) => e.kind === 'insert').map((e) => e.mem).sort((a, b) => Number(a.id) - Number(b.id));
            const groupUpdates = groupEntries.filter((e) => e.kind === 'update').map((e) => e.mem).sort((a, b) => Number(a.id) - Number(b.id));

            // Refresh PG embedDim capability once before any destructive dimension-mismatch nulling
            let groupDimDeferred = false;
            if (schema.embedDim) {
                const anyMismatch = [...groupInserts, ...groupUpdates].some((m) => {
                    if (!m.embedding) return false;
                    const s = m.embedding.startsWith('[') ? m.embedding : `[${m.embedding}]`;
                    return !isVectorDimCompatible(s, schema.embedDim);
                });
                if (anyMismatch) {
                    if (!dimRefreshedForPush) {
                        const probe = await refreshPgEmbedDim(client, schema, true);
                        dimRefreshedForPush = true;
                        dimRefreshConclusive = Boolean(probe?.conclusive);
                    }
                    if (!dimRefreshConclusive) {
                        groupDimDeferred = true;
                        for (const m of [...groupInserts, ...groupUpdates]) {
                            if (!m.embedding) continue;
                            const s = m.embedding.startsWith('[') ? m.embedding : `[${m.embedding}]`;
                            if (!isVectorDimCompatible(s, schema.embedDim)) {
                                skippedRows.push({
                                    table: 'ide_agent_memory',
                                    id: m.id,
                                    code: 'DIM_PROBE_INCONCLUSIVE',
                                    error: 'Skipped push because PG vector dimension probe failed or was inconclusive'
                                });
                            }
                        }
                        console.warn(`[sqlite-engine] Deferred memory group for '${projectName}' because PG embedDim probe was inconclusive; preserving local vectors and pg_synced=0.`);
                    }
                }
            }
            if (groupDimDeferred) {
                continue;
            }

            const sp = `sp_push_row_${++spSeq}`;
            const preInsertLen = insertedUpdates.length;
            const preDirtyLen = dirtyUpdates.length;
            const preDimClearedLen = dimClearedEntries.length;
            const prevLocalToPg = new Map();
            let groupFailed = false;
            const groupConflicts = [];
            const groupSkipped = [];
            const groupInsertedUpdates = [];

            await client.query(`SAVEPOINT ${sp}`);
            try {
                // Step A: Insert new rows in this group
                for (const mem of groupInserts) {
                    let embedStr = mem.embedding;
                    if (embedStr && !embedStr.startsWith('[')) {
                        embedStr = `[${embedStr}]`;
                    }
                    let insertDimCleared = false;
                    if (embedStr && dimRefreshConclusive && !isVectorDimCompatible(embedStr, schema.embedDim)) {
                        embedStr = null;
                        insertDimCleared = true;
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
                    const placeholders = vals.map((_, i) => `$${i + 1}`);
                    // Preserve historical created_at, but assign server-side CURRENT_TIMESTAMP on updated_at so delayed inserts are never behind cursor
                    if (schema.hasUpdatedAt) {
                        cols.push('updated_at');
                        placeholders.push('CURRENT_TIMESTAMP');
                    }

                    const conflictSets = [
                        'category = EXCLUDED.category',
                        'content = EXCLUDED.content',
                        'tags = EXCLUDED.tags',
                        'embedding = EXCLUDED.embedding'
                    ];
                    if (schema.hasStatus) {
                        conflictSets.push(`status = CASE WHEN ide_agent_memory.status IN ('INVALIDATED', 'SUPERSEDED') AND EXCLUDED.status <> ide_agent_memory.status THEN ide_agent_memory.status ELSE EXCLUDED.status END`);
                    }
                    if (schema.hasSupersedesId) {
                        conflictSets.push(
                            schema.hasStatus
                                ? `supersedes_id = CASE WHEN ide_agent_memory.status IN ('INVALIDATED', 'SUPERSEDED') AND EXCLUDED.status <> ide_agent_memory.status THEN ide_agent_memory.supersedes_id ELSE COALESCE(EXCLUDED.supersedes_id, ide_agent_memory.supersedes_id) END`
                                : `supersedes_id = COALESCE(EXCLUDED.supersedes_id, ide_agent_memory.supersedes_id)`
                        );
                    }
                    if (schema.hasSupersededBy) {
                        conflictSets.push(
                            schema.hasStatus
                                ? `superseded_by = CASE WHEN ide_agent_memory.status IN ('INVALIDATED', 'SUPERSEDED') AND EXCLUDED.status <> ide_agent_memory.status THEN ide_agent_memory.superseded_by ELSE COALESCE(EXCLUDED.superseded_by, ide_agent_memory.superseded_by) END`
                                : `superseded_by = COALESCE(EXCLUDED.superseded_by, ide_agent_memory.superseded_by)`
                        );
                    }
                    if (schema.hasInvalidatedReason) {
                        conflictSets.push(
                            schema.hasStatus
                                ? `invalidated_reason = CASE WHEN ide_agent_memory.status IN ('INVALIDATED', 'SUPERSEDED') AND EXCLUDED.status <> ide_agent_memory.status THEN ide_agent_memory.invalidated_reason ELSE EXCLUDED.invalidated_reason END`
                                : `invalidated_reason = EXCLUDED.invalidated_reason`
                        );
                    }
                    if (schema.hasProvenance) conflictSets.push('provenance = EXCLUDED.provenance');
                    if (schema.hasValidUntil) conflictSets.push('valid_until = EXCLUDED.valid_until');
                    if (schema.hasUpdatedAt) conflictSets.push('updated_at = CURRENT_TIMESTAMP');

                    const conflictWhere = schema.hasStatus
                        ? ` WHERE NOT (ide_agent_memory.status IN ('INVALIDATED', 'SUPERSEDED') AND EXCLUDED.status <> ide_agent_memory.status)`
                        : '';
                    const conflictClause = (schema.hasSyncUuid && schema.hasSyncUuidUniqueIndex && mem.sync_uuid)
                        ? ` ON CONFLICT (COALESCE(project, ''), sync_uuid) WHERE sync_uuid IS NOT NULL DO UPDATE SET ${conflictSets.join(', ')}${conflictWhere}`
                        : '';

                    let res;
                    try {
                        res = await client.query(
                            `INSERT INTO ide_agent_memory (${cols.join(', ')}) VALUES (${placeholders.join(', ')})${conflictClause} RETURNING ${returningCols}`,
                            vals
                        );
                    } catch (rowErr) {
                        if (isPermanentRowDataError(rowErr)) {
                            groupFailed = true;
                            groupSkipped.push({ table: 'ide_agent_memory', id: mem.id, code: rowErr.code, error: rowErr.message });
                            console.warn(`[sqlite-engine] Isolated permanently invalid memory row #${mem.id} (${rowErr.code}): ${rowErr.message}`);
                            break;
                        }
                        throw rowErr;
                    }
                    if (!res?.rows || res.rows.length === 0) {
                        if (conflictClause) {
                            groupFailed = true;
                            groupConflicts.push({ id: mem.id, syncUuid: mem.sync_uuid, reason: 'terminal_remote_conflict' });
                            console.warn(`[sqlite-engine] PG INSERT conflict skipped terminal remote row for project '${projectName}' sync_uuid=${mem.sync_uuid}; keeping pg_synced=0.`);
                            break;
                        }
                        throw new Error(`INSERT ide_agent_memory returned no id for local row #${mem.id}`);
                    }
                    const returnedStatus = res.rows[0].status ? String(res.rows[0].status).trim().toUpperCase() : null;
                    const localStatus = String(mem.status || 'ACTIVE').trim().toUpperCase();
                    if (returnedStatus && (returnedStatus === 'INVALIDATED' || returnedStatus === 'SUPERSEDED') && localStatus !== returnedStatus) {
                        groupFailed = true;
                        groupConflicts.push({ id: mem.id, pgId: String(res.rows[0].id), reason: 'terminal_remote_conflict' });
                        console.warn(`[sqlite-engine] PG INSERT preserved terminal remote row (${returnedStatus}) for local ${localStatus} row #${mem.id}; keeping pg_synced=0.`);
                        break;
                    }
                    if (insertDimCleared) {
                        dimClearedEntries.push({ id: mem.id, syncGen: Number(mem.sync_gen || 0), origEmbedding: mem.embedding });
                    }

                    const newPgId = String(res.rows[0].id);
                    const remoteUpdatedAt = schema.hasUpdatedAt && res.rows[0].updated_at_cursor
                        ? _normalizePgCursorTs(res.rows[0].updated_at_cursor, null)
                        : null;
                    const newPgIdParam = normalizePgIdParam(newPgId, schema.idIsUuid);
                    if (newPgIdParam !== null) {
                        const localIdNum = Number(mem.id);
                        if (!prevLocalToPg.has(localIdNum)) {
                            prevLocalToPg.set(localIdNum, localToPgId.has(localIdNum) ? localToPgId.get(localIdNum) : undefined);
                        }
                        localToPgId.set(localIdNum, newPgIdParam);
                    }
                    const needsDeferredLineage = Boolean(
                        (schema.hasSupersedesId && mem.supersedes_id && !pgSupersedesId) ||
                        (schema.hasSupersededBy && mem.superseded_by && !pgSupersededBy)
                    );
                    const insEntry = {
                        id: mem.id,
                        pgId: newPgId,
                        remoteUpdatedAt,
                        syncGen: Number(mem.sync_gen || 0),
                        targetSynced: needsDeferredLineage ? 0 : 1,
                        needsDeferredLineage,
                        localSupersedesId: mem.supersedes_id ?? null,
                        localSupersededBy: mem.superseded_by ?? null,
                        sentSupersedesId: pgSupersedesId,
                        sentSupersededBy: pgSupersededBy
                    };
                    insertedUpdates.push(insEntry);
                    groupInsertedUpdates.push(insEntry);
                }

                // Step B: Update dirty existing rows in this group with OCC + terminal lifecycle protection
                if (!groupFailed) {
                    for (const mem of groupUpdates) {
                        let embedStr = mem.embedding;
                        if (embedStr && !embedStr.startsWith('[')) {
                            embedStr = `[${embedStr}]`;
                        }
                        let dirtyDimCleared = false;
                        if (embedStr && dimRefreshConclusive && !isVectorDimCompatible(embedStr, schema.embedDim)) {
                            embedStr = null;
                            dirtyDimCleared = true;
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

                        let statusParamIdx = null;
                        if (schema.hasStatus) {
                            vals.push(mem.status || 'ACTIVE');
                            statusParamIdx = vals.length;
                            sets.push(`status = CASE WHEN status IN ('INVALIDATED', 'SUPERSEDED') AND $${statusParamIdx} = 'ACTIVE' THEN status ELSE $${statusParamIdx} END`);
                        }
                        if (schema.hasSupersedesId) {
                            if (mem.supersedes_id === null || mem.supersedes_id === undefined) {
                                if (mem.pg_supersedes_id === null || mem.pg_supersedes_id === undefined) {
                                    vals.push(null);
                                    sets.push(`supersedes_id = $${vals.length}`);
                                }
                                // Else: partially hydrated lineage — omit column so valid PG supersedes_id is preserved
                            } else if (pgSupersedesId !== null) {
                                vals.push(pgSupersedesId);
                                sets.push(`supersedes_id = $${vals.length}`);
                            }
                        }
                        if (schema.hasSupersededBy) {
                            if (mem.superseded_by === null || mem.superseded_by === undefined) {
                                if (mem.pg_superseded_by === null || mem.pg_superseded_by === undefined) {
                                    vals.push(null);
                                    sets.push(`superseded_by = $${vals.length}`);
                                }
                                // Else: partially hydrated lineage — omit column so valid PG superseded_by is preserved
                            } else if (pgSupersededBy !== null) {
                                vals.push(pgSupersededBy);
                                sets.push(`superseded_by = $${vals.length}`);
                            }
                        }
                        if (schema.hasInvalidatedReason) {
                            vals.push(mem.invalidated_reason || null);
                            const irIdx = vals.length;
                            if (statusParamIdx !== null) {
                                sets.push(`invalidated_reason = CASE WHEN status IN ('INVALIDATED', 'SUPERSEDED') AND $${statusParamIdx} = 'ACTIVE' THEN invalidated_reason ELSE $${irIdx} END`);
                            } else {
                                sets.push(`invalidated_reason = $${irIdx}`);
                            }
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
                        let whereClause = `id = $${idParam} AND project = $${projParam}`;
                        if (schema.hasUpdatedAt && mem.remote_updated_at) {
                            vals.push(mem.remote_updated_at);
                            whereClause += ` AND updated_at <= $${vals.length}::timestamptz`;
                        } else if (schema.hasStatus) {
                            // Unversioned dirty local rows (no updated_at column or missing remote watermark) must never overwrite terminal remote state
                            whereClause += ` AND status = 'ACTIVE'`;
                        }

                        let updRes;
                        try {
                            updRes = await client.query(
                                `UPDATE ide_agent_memory SET ${sets.join(', ')} WHERE ${whereClause} RETURNING ${returningCols}`,
                                vals
                            );
                        } catch (rowErr) {
                            if (isPermanentRowDataError(rowErr)) {
                                groupFailed = true;
                                groupSkipped.push({ table: 'ide_agent_memory', id: mem.id, code: rowErr.code, error: rowErr.message });
                                console.warn(`[sqlite-engine] Isolated permanently invalid dirty memory row #${mem.id} (${rowErr.code}): ${rowErr.message}`);
                                break;
                            }
                            throw rowErr;
                        }
                        if (updRes && updRes.rowCount > 0) {
                            if (dirtyDimCleared) {
                                dimClearedEntries.push({ id: mem.id, syncGen: Number(mem.sync_gen || 0), origEmbedding: mem.embedding });
                            }
                            const remoteUpdatedAt = schema.hasUpdatedAt && updRes.rows?.[0]?.updated_at_cursor
                                ? _normalizePgCursorTs(updRes.rows[0].updated_at_cursor, null)
                                : null;
                            dirtyUpdates.push({
                                id: mem.id,
                                remoteUpdatedAt,
                                syncGen: Number(mem.sync_gen || 0)
                            });
                        } else {
                            groupFailed = true;
                            groupConflicts.push({ id: mem.id, pgId: mem.pg_id, reason: 'occ_or_missing_remote' });
                            console.warn(`[sqlite-engine] PG UPDATE matched 0 rows for project '${projectName}' pg_id=${mem.pg_id}; keeping pg_synced=0.`);
                            break;
                        }
                    }
                }

                // Step C: Intra-group deferred PG lineage pass for mutually-referencing newly inserted rows
                if (!groupFailed) {
                    for (const u of groupInsertedUpdates) {
                        if (!u.needsDeferredLineage) continue;
                        const finalSup = schema.hasSupersedesId ? resolvePgRef(u.localSupersedesId) : null;
                        const finalSupBy = schema.hasSupersededBy ? resolvePgRef(u.localSupersededBy) : null;
                        const needSup = Boolean(schema.hasSupersedesId && u.localSupersedesId && !u.sentSupersedesId && finalSup);
                        const needSupBy = Boolean(schema.hasSupersededBy && u.localSupersededBy && !u.sentSupersededBy && finalSupBy);
                        if (!needSup && !needSupBy) continue;

                        const linSets = [];
                        const linVals = [];
                        if (needSup) {
                            linVals.push(finalSup);
                            linSets.push(`supersedes_id = $${linVals.length}`);
                        }
                        if (needSupBy) {
                            linVals.push(finalSupBy);
                            linSets.push(`superseded_by = $${linVals.length}`);
                        }
                        if (linSets.length === 0) continue;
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
                }
            } catch (grpErr) {
                try { await client.query(`ROLLBACK TO SAVEPOINT ${sp}`); } catch {}
                try { await client.query(`RELEASE SAVEPOINT ${sp}`); } catch {}
                throw grpErr;
            }

            if (groupFailed) {
                try { await client.query(`ROLLBACK TO SAVEPOINT ${sp}`); } catch {}
                try { await client.query(`RELEASE SAVEPOINT ${sp}`); } catch {}
                insertedUpdates.length = preInsertLen;
                dirtyUpdates.length = preDirtyLen;
                dimClearedEntries.length = preDimClearedLen;
                for (const [k, v] of prevLocalToPg.entries()) {
                    if (v === undefined) localToPgId.delete(k);
                    else localToPgId.set(k, v);
                }
                conflicts.push(...groupConflicts);
                skippedRows.push(...groupSkipped);
            } else {
                await client.query(`RELEASE SAVEPOINT ${sp}`);
            }
        }

        // 2a. Reconcile any pending global acks from prior ledger outages before ANY global replay
        const pendingReconcile = reconcilePendingGlobalNuggetAcks(db);
        let pendingTombstones = [];
        try {
            pendingTombstones = db.prepare(
                `SELECT key, project, deleted_at, COALESCE(op_gen, 0) AS op_gen FROM ide_agent_nugget_tombstones WHERE project = ? OR project IS NULL`
            ).all(projectName);
        } catch {}
        const globalLedgerHealth = inspectGlobalNuggetLedger(db);
        const ambiguousKeySet = new Set(pendingReconcile.ambiguousKeys || []);
        const reportedAmbiguousKeys = new Set();
        const globalLedgerUsable =
            (globalLedgerHealth.mode === 'memory' || (globalLedgerHealth.readable && globalLedgerHealth.writable)) &&
            globalLedgerHealth.legacyImportOk !== false &&
            !pendingReconcile.hadUnreadableSource &&
            Number(pendingReconcile.nonAmbiguousRemainingCount || 0) === 0;
        const tombstonedScopeKeys = new Set();
        for (const tomb of pendingTombstones) {
            const tombProj = tomb.project ?? null;
            const tombOpGen = Number(tomb.op_gen || 0);
            const tombIso = tombProj === null ? normalizePgTimestampText(tomb.deleted_at, null) : null;
            const tombUs = tombIso ? parsePgTimestampMicros(tombIso) : null;
            if (tombProj === null) {
                if (!globalLedgerUsable) {
                    tombstonedScopeKeys.add(`${tombProj ?? ''}::${tomb.key}`);
                    conflicts.push({
                        table: 'ide_agent_nugget_tombstones',
                        key: tomb.key,
                        reason: 'global_ledger_unavailable'
                    });
                    continue;
                }
                if (ambiguousKeySet.has(tomb.key)) {
                    tombstonedScopeKeys.add(`${tombProj ?? ''}::${tomb.key}`);
                    reportedAmbiguousKeys.add(tomb.key);
                    conflicts.push({
                        table: 'ide_agent_nugget_tombstones',
                        key: tomb.key,
                        reason: 'provisional_order_ambiguous'
                    });
                    continue;
                }
                const { ack, readOk } = _getGlobalNuggetAckOpWithReadStatus(tomb.key, db);
                if (!readOk) {
                    tombstonedScopeKeys.add(`${tombProj ?? ''}::${tomb.key}`);
                    conflicts.push({
                        table: 'ide_agent_nugget_tombstones',
                        key: tomb.key,
                        reason: 'global_ledger_unavailable'
                    });
                    continue;
                }
                if (tombOpGen < 0) {
                    if (tombUs === null || tombUs <= 0n) {
                        tombstonedScopeKeys.add(`${tombProj ?? ''}::${tomb.key}`);
                        conflicts.push({
                            table: 'ide_agent_nugget_tombstones',
                            key: tomb.key,
                            reason: 'provisional_order_ambiguous'
                        });
                        continue;
                    }
                    if (ack) {
                        const ackMaxUs = _ackMaxMicros(ack.opTs, ack.remoteUpdatedAt);
                        if (ackMaxUs <= 0n || (tombUs === ackMaxUs && ack.op === 'remember')) {
                            tombstonedScopeKeys.add(`${tombProj ?? ''}::${tomb.key}`);
                            conflicts.push({
                                table: 'ide_agent_nugget_tombstones',
                                key: tomb.key,
                                reason: 'provisional_order_ambiguous'
                            });
                            continue;
                        }
                        if (tombUs < ackMaxUs || (tombUs === ackMaxUs && ack.op === 'forget')) {
                            clearedTombstones.push({
                                key: tomb.key,
                                project: null,
                                staleOnly: true,
                                deletedAt: tomb.deleted_at ?? null,
                                opGen: tombOpGen
                            });
                            continue;
                        }
                    }
                } else if (ack && ack.provisional) {
                    if (ack.gen > 0 && (tombOpGen > 0 ? tombOpGen <= ack.gen : tombOpGen < ack.gen)) {
                        clearedTombstones.push({
                            key: tomb.key,
                            project: null,
                            staleOnly: true,
                            deletedAt: tomb.deleted_at ?? null,
                            opGen: tombOpGen
                        });
                        continue;
                    }
                    const ackMaxUs = _ackMaxMicros(ack.opTs, ack.remoteUpdatedAt);
                    if (tombUs === null || tombUs <= 0n || ackMaxUs <= 0n || tombUs <= ackMaxUs) {
                        tombstonedScopeKeys.add(`${tombProj ?? ''}::${tomb.key}`);
                        conflicts.push({
                            table: 'ide_agent_nugget_tombstones',
                            key: tomb.key,
                            reason: 'provisional_order_ambiguous'
                        });
                        continue;
                    }
                } else if (ack && tombOpGen < ack.gen) {
                    clearedTombstones.push({
                        key: tomb.key,
                        project: null,
                        staleOnly: true,
                        deletedAt: tomb.deleted_at ?? null,
                        opGen: tombOpGen
                    });
                    continue;
                }
            }
            tombstonedScopeKeys.add(`${tombProj ?? ''}::${tomb.key}`);
            const sp = `sp_push_row_${++spSeq}`;
            let shouldClearTombstone = false;
            try {
                await client.query(`SAVEPOINT ${sp}`);
                if (tombProj !== null) {
                    await client.query(`DELETE FROM ide_agent_nuggets WHERE key = $1 AND project = $2`, [tomb.key, tombProj]);
                    shouldClearTombstone = true;
                } else {
                    const delRes = tombIso
                        ? await client.query(
                            `DELETE FROM ide_agent_nuggets WHERE key = $1 AND project IS NULL AND updated_at < $2::timestamptz`,
                            [tomb.key, tombIso]
                        )
                        : await client.query(`DELETE FROM ide_agent_nuggets WHERE key = $1 AND project IS NULL`, [tomb.key]);
                    if (delRes && delRes.rowCount > 0) {
                        committedGlobalOps.push({ key: tomb.key, op: 'forget', opGen: tombOpGen, opTs: tombIso });
                        shouldClearTombstone = true;
                    } else {
                        let pgStillPresent = false;
                        let pgUpdatedAt = null;
                        if (tombIso) {
                            const existsRes = await client.query(
                                `SELECT updated_at::text AS updated_at_text, updated_at FROM ide_agent_nuggets WHERE key = $1 AND project IS NULL LIMIT 1`,
                                [tomb.key]
                            );
                            pgStillPresent = Boolean(existsRes && (existsRes.rowCount > 0 || (Array.isArray(existsRes.rows) && existsRes.rows.length > 0)));
                            pgUpdatedAt = extractPgUpdatedAtText(existsRes?.rows?.[0]);
                        }
                        if (!pgStillPresent) {
                            if (tombOpGen !== 0) {
                                committedGlobalOps.push({ key: tomb.key, op: 'forget', opGen: tombOpGen, opTs: tombIso });
                            }
                            shouldClearTombstone = true;
                        } else {
                            const { ack } = _getGlobalNuggetAckOpWithReadStatus(tomb.key, db);
                            const ackRemoteUs = ack?.remoteUpdatedAt ? parsePgTimestampMicros(ack.remoteUpdatedAt) : null;
                            const pgUpdatedUs = pgUpdatedAt ? parsePgTimestampMicros(pgUpdatedAt) : null;
                            const legacyRev = getGlobalNuggetLegacyReplay(tomb.key, db);
                            const legacyUs = legacyRev ? parsePgTimestampMicros(legacyRev) : null;
                            const ackMaxUs = ack ? _ackMaxMicros(ack.opTs, ack.remoteUpdatedAt) : 0n;
                            const matchesAckedRemember = Boolean(
                                ack &&
                                ack.op === 'remember' &&
                                (ack.provisional
                                    ? (tombUs !== null && ackMaxUs > 0n && tombUs > ackMaxUs)
                                    : tombOpGen > ack.gen) &&
                                ackRemoteUs !== null &&
                                pgUpdatedUs !== null &&
                                pgUpdatedUs === ackRemoteUs
                            );
                            const matchesLegacyReplay = Boolean(
                                tombOpGen > 0 &&
                                legacyUs !== null &&
                                pgUpdatedUs !== null &&
                                pgUpdatedUs === legacyUs
                            );
                            if (matchesAckedRemember || matchesLegacyReplay) {
                                const targetedDel = await client.query(
                                    `DELETE FROM ide_agent_nuggets WHERE key = $1 AND project IS NULL AND updated_at = $2::timestamptz`,
                                    [tomb.key, pgUpdatedAt]
                                );
                                if (targetedDel && targetedDel.rowCount > 0) {
                                    committedGlobalOps.push({ key: tomb.key, op: 'forget', opGen: tombOpGen, opTs: tombIso });
                                    shouldClearTombstone = true;
                                }
                            }
                            if (!shouldClearTombstone) {
                                conflicts.push({
                                    table: 'ide_agent_nugget_tombstones',
                                    key: tomb.key,
                                    reason: 'tombstone_delete_unmatched_remote_present'
                                });
                            }
                        }
                    }
                }
                await client.query(`RELEASE SAVEPOINT ${sp}`);
                if (shouldClearTombstone) {
                    clearedTombstones.push({
                        key: tomb.key,
                        project: tombProj,
                        deletedAt: tomb.deleted_at ?? null,
                        opGen: tombOpGen
                    });
                }
            } catch (rowErr) {
                if (isPermanentRowDataError(rowErr)) {
                    try { await client.query(`ROLLBACK TO SAVEPOINT ${sp}`); } catch {}
                    try { await client.query(`RELEASE SAVEPOINT ${sp}`); } catch {}
                    skippedRows.push({ table: 'ide_agent_nugget_tombstones', key: tomb.key, code: rowErr.code, error: rowErr.message });
                    continue;
                }
                throw rowErr;
            }
        }

        // 2b. Push unsynced project nuggets (exact project = ?) and global nuggets (project IS NULL) separately without coercion
        const unsyncedProjectNugs = db.prepare(
            `SELECT key, project, value, kind, embedding, updated_at, COALESCE(op_gen, 0) AS op_gen FROM ide_agent_nuggets WHERE pg_synced = 0 AND project = ?`
        ).all(projectName);
        const unsyncedGlobalNugs = db.prepare(
            `SELECT key, project, value, kind, embedding, updated_at, COALESCE(op_gen, 0) AS op_gen FROM ide_agent_nuggets WHERE pg_synced = 0 AND project IS NULL`
        ).all();
        const unsyncedNugs = [...unsyncedProjectNugs, ...unsyncedGlobalNugs];

        for (const nug of unsyncedNugs) {
            const nugProj = nug.project ?? null;
            const nugOpGen = Number(nug.op_gen || 0);
            const nugIso = nugProj === null ? normalizePgTimestampText(nug.updated_at, null) : null;
            const nugUs = nugIso ? parsePgTimestampMicros(nugIso) : null;
            let nugAck = null;
            let nugAckReadOk = true;
            if (tombstonedScopeKeys.has(`${nugProj ?? ''}::${nug.key}`)) {
                continue;
            }
            if (nugProj === null) {
                if (!globalLedgerUsable) {
                    conflicts.push({
                        table: 'ide_agent_nuggets',
                        key: nug.key,
                        reason: 'global_ledger_unavailable'
                    });
                    continue;
                }
                if (ambiguousKeySet.has(nug.key)) {
                    reportedAmbiguousKeys.add(nug.key);
                    conflicts.push({
                        table: 'ide_agent_nuggets',
                        key: nug.key,
                        reason: 'provisional_order_ambiguous'
                    });
                    continue;
                }
                const { ack, readOk } = _getGlobalNuggetAckOpWithReadStatus(nug.key, db);
                nugAck = ack;
                nugAckReadOk = readOk;
                if (!readOk) {
                    conflicts.push({
                        table: 'ide_agent_nuggets',
                        key: nug.key,
                        reason: 'global_ledger_unavailable'
                    });
                    continue;
                }
                if (nugOpGen < 0) {
                    if (nugUs === null || nugUs <= 0n) {
                        conflicts.push({
                            table: 'ide_agent_nuggets',
                            key: nug.key,
                            reason: 'provisional_order_ambiguous'
                        });
                        continue;
                    }
                    if (ack) {
                        const ackMaxUs = _ackMaxMicros(ack.opTs, ack.remoteUpdatedAt);
                        if (ackMaxUs <= 0n || (nugUs === ackMaxUs && ack.op === 'forget')) {
                            conflicts.push({
                                table: 'ide_agent_nuggets',
                                key: nug.key,
                                reason: 'provisional_order_ambiguous'
                            });
                            continue;
                        }
                        if (nugUs < ackMaxUs || (nugUs === ackMaxUs && ack.op === 'remember')) {
                            staleGlobalNuggetDeletes.push({
                                key: nug.key,
                                value: nug.value,
                                kind: nug.kind,
                                embedding: nug.embedding ?? null,
                                updatedAt: nug.updated_at ?? null,
                                opGen: nugOpGen
                            });
                            continue;
                        }
                    }
                } else if (ack && ack.provisional) {
                    if (ack.gen > 0 && (nugOpGen > 0 ? nugOpGen <= ack.gen : nugOpGen < ack.gen)) {
                        staleGlobalNuggetDeletes.push({
                            key: nug.key,
                            value: nug.value,
                            kind: nug.kind,
                            embedding: nug.embedding ?? null,
                            updatedAt: nug.updated_at ?? null,
                            opGen: nugOpGen
                        });
                        continue;
                    }
                    const ackMaxUs = _ackMaxMicros(ack.opTs, ack.remoteUpdatedAt);
                    if (nugUs === null || nugUs <= 0n || ackMaxUs <= 0n || nugUs <= ackMaxUs) {
                        conflicts.push({
                            table: 'ide_agent_nuggets',
                            key: nug.key,
                            reason: 'provisional_order_ambiguous'
                        });
                        continue;
                    }
                } else if (ack && nugOpGen < ack.gen) {
                    staleGlobalNuggetDeletes.push({
                        key: nug.key,
                        value: nug.value,
                        kind: nug.kind,
                        embedding: nug.embedding ?? null,
                        updatedAt: nug.updated_at ?? null,
                        opGen: nugOpGen
                    });
                    continue;
                } else if (ack && !ack.provisional && nugOpGen > 0 && nugOpGen === ack.gen) {
                    if (ack.op === 'forget') {
                        staleGlobalNuggetDeletes.push({
                            key: nug.key,
                            value: nug.value,
                            kind: nug.kind,
                            embedding: nug.embedding ?? null,
                            updatedAt: nug.updated_at ?? null,
                            opGen: nugOpGen
                        });
                        continue;
                    }
                    const recSp = `sp_push_row_${++spSeq}`;
                    let remoteMatchesAcked = false;
                    try {
                        await client.query(`SAVEPOINT ${recSp}`);
                        const existsRes = await client.query(
                            `SELECT updated_at::text AS updated_at_text, updated_at, value, kind FROM ide_agent_nuggets WHERE key = $1 AND project IS NULL LIMIT 1`,
                            [nug.key]
                        );
                        await client.query(`RELEASE SAVEPOINT ${recSp}`);
                        const pgRow = existsRes?.rows?.[0];
                        if (pgRow) {
                            const pgUpdatedAt = extractPgUpdatedAtText(pgRow);
                            const pgUs = pgUpdatedAt ? parsePgTimestampMicros(pgUpdatedAt) : null;
                            const ackRemoteUs = ack.remoteUpdatedAt ? parsePgTimestampMicros(ack.remoteUpdatedAt) : null;
                            const targetUs = ackRemoteUs ?? nugUs;
                            const tsMatches = pgUs !== null && targetUs !== null && pgUs === targetUs;
                            const contentMatches =
                                (pgRow.value === undefined || pgRow.value === nug.value) &&
                                (pgRow.kind === undefined || pgRow.kind === nug.kind);
                            remoteMatchesAcked = tsMatches && contentMatches;
                        }
                    } catch (recErr) {
                        try { await client.query(`ROLLBACK TO SAVEPOINT ${recSp}`); } catch {}
                        try { await client.query(`RELEASE SAVEPOINT ${recSp}`); } catch {}
                        throw recErr;
                    }
                    if (remoteMatchesAcked) {
                        reconciledSyncedNuggets.push({
                            key: nug.key,
                            value: nug.value,
                            kind: nug.kind,
                            embedding: nug.embedding ?? null,
                            updatedAt: nug.updated_at ?? null
                        });
                    } else {
                        staleGlobalNuggetDeletes.push({
                            key: nug.key,
                            value: nug.value,
                            kind: nug.kind,
                            embedding: nug.embedding ?? null,
                            updatedAt: nug.updated_at ?? null,
                            opGen: nugOpGen
                        });
                    }
                    continue;
                }
            }
            let embedStr = nug.embedding;
            if (embedStr && !embedStr.startsWith('[')) {
                embedStr = `[${embedStr}]`;
            }
            if (embedStr && !isVectorDimCompatible(embedStr, schema.nuggetEmbedDim)) {
                if (!nuggetDimRefreshedForPush) {
                    const probe = await refreshPgEmbedDim(client, schema, true, 'ide_agent_nuggets');
                    nuggetDimRefreshedForPush = true;
                    nuggetDimRefreshConclusive = Boolean(probe?.conclusive);
                }
                if (!isVectorDimCompatible(embedStr, schema.nuggetEmbedDim)) {
                    if (!nuggetDimRefreshConclusive) {
                        skippedRows.push({
                            table: 'ide_agent_nuggets',
                            key: nug.key,
                            code: 'DIM_PROBE_INCONCLUSIVE',
                            error: 'Skipped nugget push because PG vector dimension probe failed or was inconclusive'
                        });
                        continue;
                    }
                    embedStr = null;
                }
            }

            const useGlobalTsGuard = nugProj === null && Boolean(nugIso);
            const nugSql = useGlobalTsGuard
                ? (schema.hasNuggetsProjectKeyIndex
                    ? `INSERT INTO ide_agent_nuggets (project, key, value, kind, embedding, updated_at)
                       VALUES ($1, $2, $3, $4, $5, $6::timestamptz)
                       ON CONFLICT (COALESCE(project, ''), key) DO UPDATE
                       SET project = EXCLUDED.project, value = EXCLUDED.value, kind = EXCLUDED.kind, embedding = EXCLUDED.embedding,
                           updated_at = GREATEST(EXCLUDED.updated_at, COALESCE(ide_agent_nuggets.updated_at + interval '1 microsecond', '-infinity'::timestamptz))
                       WHERE EXCLUDED.updated_at > COALESCE(ide_agent_nuggets.updated_at, '-infinity'::timestamptz)
                       RETURNING id, updated_at::text AS updated_at_text, updated_at`
                    : `INSERT INTO ide_agent_nuggets (project, key, value, kind, embedding, updated_at)
                       VALUES ($1, $2, $3, $4, $5, $6::timestamptz)
                       ON CONFLICT (key) DO UPDATE
                       SET project = EXCLUDED.project, value = EXCLUDED.value, kind = EXCLUDED.kind, embedding = EXCLUDED.embedding,
                           updated_at = GREATEST(EXCLUDED.updated_at, COALESCE(ide_agent_nuggets.updated_at + interval '1 microsecond', '-infinity'::timestamptz))
                       WHERE ide_agent_nuggets.project IS NOT DISTINCT FROM EXCLUDED.project
                         AND EXCLUDED.updated_at > COALESCE(ide_agent_nuggets.updated_at, '-infinity'::timestamptz)
                       RETURNING id, updated_at::text AS updated_at_text, updated_at`)
                : (schema.hasNuggetsProjectKeyIndex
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
                       RETURNING id`);
            const nugParams = useGlobalTsGuard
                ? [nugProj, nug.key, nug.value, nug.kind, embedStr, nugIso]
                : [nugProj, nug.key, nug.value, nug.kind, embedStr];

            const sp = `sp_push_row_${++spSeq}`;
            let res;
            try {
                await client.query(`SAVEPOINT ${sp}`);
                res = await client.query(nugSql, nugParams);
                await client.query(`RELEASE SAVEPOINT ${sp}`);
            } catch (rowErr) {
                if (isPermanentRowDataError(rowErr)) {
                    try { await client.query(`ROLLBACK TO SAVEPOINT ${sp}`); } catch {}
                    try { await client.query(`RELEASE SAVEPOINT ${sp}`); } catch {}
                    skippedRows.push({ table: 'ide_agent_nuggets', key: nug.key, code: rowErr.code, error: rowErr.message });
                    console.warn(`[sqlite-engine] Isolated permanently invalid nugget '${nug.key}' (${rowErr.code}): ${rowErr.message}`);
                    continue;
                }
                throw rowErr;
            }
            if (res && (res.rowCount > 0 || (Array.isArray(res.rows) && res.rows.length > 0))) {
                nuggetUpdates.push({
                    key: nug.key,
                    origProject: nugProj,
                    value: nug.value,
                    kind: nug.kind,
                    embedding: nug.embedding ?? null,
                    updatedAt: nug.updated_at ?? null,
                    opGen: nugOpGen
                });
                if (nugProj === null) {
                    committedGlobalOps.push({
                        key: nug.key,
                        op: 'remember',
                        opGen: nugOpGen,
                        opTs: nugIso,
                        remoteUpdatedAt: extractPgUpdatedAtText(res?.rows?.[0])
                    });
                }
            } else if (nugProj === null && nugOpGen > 0 && nugIso) {
                const legacyRev = getGlobalNuggetLegacyReplay(nug.key, db);
                const legacyUs = legacyRev ? parsePgTimestampMicros(legacyRev) : null;
                const ackRemoteUs = nugAck?.remoteUpdatedAt ? parsePgTimestampMicros(nugAck.remoteUpdatedAt) : null;
                const ackMaxUs = nugAck ? _ackMaxMicros(nugAck.opTs, nugAck.remoteUpdatedAt) : 0n;
                const canTargetAckedRemember = Boolean(
                    nugAckReadOk &&
                    nugAck &&
                    nugAck.op === 'remember' &&
                    (nugAck.provisional
                        ? (nugUs !== null && ackMaxUs > 0n && nugUs > ackMaxUs)
                        : nugOpGen > nugAck.gen) &&
                    ackRemoteUs !== null
                );
                let replacedTarget = false;
                if (legacyUs !== null || canTargetAckedRemember) {
                    const legSp = `sp_push_row_${++spSeq}`;
                    try {
                        await client.query(`SAVEPOINT ${legSp}`);
                        const existsRes = await client.query(
                            `SELECT updated_at::text AS updated_at_text, updated_at FROM ide_agent_nuggets WHERE key = $1 AND project IS NULL LIMIT 1`,
                            [nug.key]
                        );
                        const pgUpdatedAt = extractPgUpdatedAtText(existsRes?.rows?.[0]);
                        const pgUs = pgUpdatedAt ? parsePgTimestampMicros(pgUpdatedAt) : null;
                        const matchesLegacy = legacyUs !== null && pgUs !== null && pgUs === legacyUs;
                        const matchesAckedRemember = canTargetAckedRemember && pgUs !== null && pgUs === ackRemoteUs;
                        if (matchesLegacy || matchesAckedRemember) {
                            const updRes = await client.query(
                                `UPDATE ide_agent_nuggets
                                 SET value = $2, kind = $3, embedding = $4,
                                     updated_at = GREATEST(CURRENT_TIMESTAMP, $5::timestamptz, COALESCE(updated_at + interval '1 microsecond', '-infinity'::timestamptz))
                                 WHERE key = $1 AND project IS NULL AND updated_at = $6::timestamptz
                                 RETURNING id, updated_at::text AS updated_at_text, updated_at`,
                                [nug.key, nug.value, nug.kind, embedStr, nugIso, pgUpdatedAt]
                            );
                            if (updRes && (updRes.rowCount > 0 || (Array.isArray(updRes.rows) && updRes.rows.length > 0))) {
                                replacedTarget = true;
                                nuggetUpdates.push({
                                    key: nug.key,
                                    origProject: nugProj,
                                    value: nug.value,
                                    kind: nug.kind,
                                    embedding: nug.embedding ?? null,
                                    updatedAt: nug.updated_at ?? null,
                                    opGen: nugOpGen
                                });
                                committedGlobalOps.push({
                                    key: nug.key,
                                    op: 'remember',
                                    opGen: nugOpGen,
                                    opTs: nugIso,
                                    remoteUpdatedAt: extractPgUpdatedAtText(updRes?.rows?.[0])
                                });
                            }
                        }
                        await client.query(`RELEASE SAVEPOINT ${legSp}`);
                    } catch (legErr) {
                        if (isPermanentRowDataError(legErr)) {
                            try { await client.query(`ROLLBACK TO SAVEPOINT ${legSp}`); } catch {}
                            try { await client.query(`RELEASE SAVEPOINT ${legSp}`); } catch {}
                        } else {
                            throw legErr;
                        }
                    }
                }
                if (!replacedTarget) {
                    console.warn(`[sqlite-engine] PG nugget upsert skipped for project '${nugProj ?? 'global'}' key='${nug.key}' (stale timestamp or cross-project collision on legacy unique key).`);
                }
            } else {
                console.warn(`[sqlite-engine] PG nugget upsert skipped for project '${nugProj ?? 'global'}' key='${nug.key}' (stale timestamp or cross-project collision on legacy unique key).`);
            }
        }

        await client.query('COMMIT');

        for (const ambKey of ambiguousKeySet) {
            if (!reportedAmbiguousKeys.has(ambKey)) {
                conflicts.push({
                    table: 'ide_agent_global_nugget_pending_acks',
                    key: ambKey,
                    reason: 'provisional_order_ambiguous'
                });
            }
        }

        const failedForgetAckKeys = new Set();
        const failedRememberAckKeys = new Set();
        const supersededRememberKeys = new Set();
        for (const op of committedGlobalOps) {
            if (op.opGen !== 0) {
                const ackRes = recordGlobalNuggetAckOpWithStatus(op.key, op.op, op.opGen, op.opTs ?? null, op.remoteUpdatedAt ?? null, db);
                if (!ackRes.persisted) {
                    const pend = recordPendingGlobalNuggetAck(op.key, op.op, op.opGen, op.opTs ?? null, op.remoteUpdatedAt ?? null, db);
                    const reason = ackRes.ambiguous ? 'provisional_order_ambiguous' : 'global_ledger_ack_failed';
                    if (op.op === 'forget') {
                        failedForgetAckKeys.add(op.key);
                        conflicts.push({
                            table: 'ide_agent_nugget_tombstones',
                            key: op.key,
                            reason
                        });
                    } else {
                        conflicts.push({
                            table: 'ide_agent_nuggets',
                            key: op.key,
                            reason
                        });
                        if (ackRes.ambiguous || !pend.saved) {
                            failedRememberAckKeys.add(op.key);
                        }
                    }
                } else if (ackRes.superseded && op.op === 'remember') {
                    failedRememberAckKeys.add(op.key);
                    supersededRememberKeys.add(op.key);
                    conflicts.push({
                        table: 'ide_agent_nuggets',
                        key: op.key,
                        reason: 'global_ledger_ack_superseded'
                    });
                }
            } else if (op.op === 'remember') {
                recordGlobalNuggetLegacyReplay(op.key, op.remoteUpdatedAt || op.opTs, db);
            }
        }

        // Apply SQLite sync flags strictly AFTER PG COMMIT succeeds, guarded by sync_gen
        if (
            insertedUpdates.length > 0 ||
            dirtyUpdates.length > 0 ||
            nuggetUpdates.length > 0 ||
            reconciledSyncedNuggets.length > 0 ||
            staleGlobalNuggetDeletes.length > 0 ||
            clearedTombstones.length > 0 ||
            dimClearedEntries.length > 0
        ) {
            const markInserted = db.prepare(`
                UPDATE ide_agent_memory
                SET pg_id = ?,
                    project = COALESCE(project, ?),
                    remote_updated_at = COALESCE(?, remote_updated_at),
                    pg_synced = CASE WHEN COALESCE(sync_gen, 0) = ? THEN ? ELSE 0 END
                WHERE id = ?
            `);
            const markDirty = db.prepare(`
                UPDATE ide_agent_memory
                SET project = COALESCE(project, ?),
                    remote_updated_at = COALESCE(?, remote_updated_at),
                    pg_synced = CASE WHEN COALESCE(sync_gen, 0) = ? THEN 1 ELSE 0 END
                WHERE id = ?
            `);
            const clearDimMismatch = db.prepare(`
                UPDATE ide_agent_memory
                SET embedding = NULL, embedding_blob = NULL
                WHERE id = ? AND COALESCE(sync_gen, 0) = ? AND COALESCE(embedding, '') = COALESCE(?, '')
            `);
            const markNuggetProj = db.prepare(`
                UPDATE ide_agent_nuggets
                SET pg_synced = 1
                WHERE key = ? AND project = ?
                  AND value = ? AND kind = ?
                  AND COALESCE(embedding, '') = COALESCE(?, '')
                  AND COALESCE(updated_at, '') = COALESCE(?, '')
            `);
            const markNuggetGlobal = db.prepare(`
                UPDATE ide_agent_nuggets
                SET pg_synced = 1
                WHERE key = ? AND project IS NULL
                  AND value = ? AND kind = ?
                  AND COALESCE(embedding, '') = COALESCE(?, '')
                  AND COALESCE(updated_at, '') = COALESCE(?, '')
            `);
            const deleteStaleGlobalNugget = db.prepare(`
                DELETE FROM ide_agent_nuggets
                WHERE key = ? AND project IS NULL AND pg_synced = 0
                  AND value = ? AND kind = ?
                  AND COALESCE(embedding, '') = COALESCE(?, '')
                  AND COALESCE(updated_at, '') = COALESCE(?, '')
                  AND COALESCE(op_gen, 0) = ?
            `);
            const deleteTombProj = db.prepare(`
                DELETE FROM ide_agent_nugget_tombstones
                WHERE key = ? AND project = ?
                  AND COALESCE(deleted_at, '') = COALESCE(?, '')
                  AND COALESCE(op_gen, 0) = ?
            `);
            const deleteTombGlobal = db.prepare(`
                DELETE FROM ide_agent_nugget_tombstones
                WHERE key = ? AND project IS NULL
                  AND COALESCE(deleted_at, '') = COALESCE(?, '')
                  AND COALESCE(op_gen, 0) = ?
            `);

            withTransaction(db, () => {
                for (const u of insertedUpdates) {
                    markInserted.run(u.pgId, projectName, u.remoteUpdatedAt, u.syncGen, u.targetSynced, u.id);
                }
                for (const u of dirtyUpdates) {
                    markDirty.run(projectName, u.remoteUpdatedAt, u.syncGen, u.id);
                }
                for (const d of dimClearedEntries) {
                    clearDimMismatch.run(d.id, d.syncGen, d.origEmbedding);
                }
                for (const n of nuggetUpdates) {
                    if (n.origProject !== null) {
                        markNuggetProj.run(n.key, n.origProject, n.value, n.kind, n.embedding, n.updatedAt);
                    } else if (supersededRememberKeys.has(n.key)) {
                        deleteStaleGlobalNugget.run(n.key, n.value, n.kind, n.embedding, n.updatedAt, n.opGen ?? 0);
                    } else if (!failedRememberAckKeys.has(n.key)) {
                        markNuggetGlobal.run(n.key, n.value, n.kind, n.embedding, n.updatedAt);
                    }
                }
                for (const r of reconciledSyncedNuggets) {
                    markNuggetGlobal.run(r.key, r.value, r.kind, r.embedding, r.updatedAt);
                }
                for (const s of staleGlobalNuggetDeletes) {
                    deleteStaleGlobalNugget.run(s.key, s.value, s.kind, s.embedding, s.updatedAt, s.opGen);
                }
                for (const t of clearedTombstones) {
                    if (t.project !== null) {
                        deleteTombProj.run(t.key, t.project, t.deletedAt ?? null, t.opGen ?? 0);
                    } else if (t.staleOnly || !failedForgetAckKeys.has(t.key)) {
                        deleteTombGlobal.run(t.key, t.deletedAt ?? null, t.opGen ?? 0);
                    }
                }
            });
        }

        pushResult = {
            ok: true,
            pushedCount: insertedUpdates.length + dirtyUpdates.length + nuggetUpdates.length,
            skipped: false,
            ...(conflicts.length > 0 ? { conflicts } : {}),
            ...(skippedRows.length > 0 ? { skippedRows } : {})
        };
    } catch (e) {
        try { await client.query('ROLLBACK'); } catch {}
        if (!_schemaRetried && isPgSchemaRetryableError(e)) {
            invalidatePgSchemaInfoCache(_pool);
            shouldRetrySchema = true;
        } else {
            console.error(`[sqlite-engine] Push failed for ${projectName}:`, e?.message || e);
            pushResult = { ok: false, pushedCount: 0, skipped: false, error: e?.message || String(e) };
        }
    } finally {
        if (client) client.release();
    }

    if (shouldRetrySchema) {
        return _pushProjectMemoryImpl(projectName, db, _pool, true);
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

    // Ensure durable sync_uuid values exist before validating/generating replica-safe Hydra doc IDs
    try { ensureMemorySyncUuids(db); } catch {}

    const safeCollection = buildHydraCollectionName(projectName);
    const colPrefix = `${safeCollection}-mem-`;
    const colPrefixLike = `${escapeSqliteLike(colPrefix)}%`;
    const resolvedProj = String(projectName || 'default');
    // Requeue rows synced under an older collection namespace OR legacy numeric local-ID key
    try {
        db.prepare(`
            UPDATE ide_agent_memory
            SET hydra_synced = 0
            WHERE hydra_synced = 1
              AND hydra_id IS NOT NULL
              AND (
                hydra_id NOT LIKE ? ESCAPE '\\'
                OR (sync_uuid IS NOT NULL AND sync_uuid != '' AND hydra_id != (? || sync_uuid))
              )
              AND (project = ? OR project IS NULL)
        `).run(colPrefixLike, colPrefix, resolvedProj);
    } catch {}

    // Defer rows lacking a durable sync_uuid (e.g. mapped legacy rows awaiting remote UUID adoption)
    // and rows whose supersedes_id does not resolve to a target with a durable sync_uuid, preventing
    // replica-unsafe numeric fallback IDs like `${safeCollection}-mem-42`.
    const unsyncedRows = db.prepare(`
        SELECT m.id, m.category, m.content, m.tags, m.status, m.supersedes_id, m.superseded_by,
               m.invalidated_reason, m.provenance, m.created_at, m.sync_uuid, m.sync_gen
        FROM ide_agent_memory m
        WHERE COALESCE(m.hydra_synced, 0) = 0
          AND m.sync_uuid IS NOT NULL AND m.sync_uuid != ''
          AND (m.project = ? OR m.project IS NULL)
          AND (
              m.supersedes_id IS NULL
              OR EXISTS (
                  SELECT 1 FROM ide_agent_memory t
                  WHERE t.id = m.supersedes_id
                    AND (t.project = ? OR t.project IS NULL)
                    AND t.sync_uuid IS NOT NULL AND t.sync_uuid != ''
              )
          )
        ORDER BY m.id ASC
        LIMIT 100
    `).all(resolvedProj, resolvedProj);

    if (unsyncedRows.length === 0) {
        return { pushedCount: 0, skipped: false };
    }

    // Resolve local supersedes_id targets to durable sync_uuid for cross-replica safe relation edges
    const supIds = [...new Set(unsyncedRows.map((r) => r.supersedes_id).filter((v) => v !== null && v !== undefined))];
    const targetUuidMap = new Map();
    if (supIds.length > 0) {
        const placeholders = supIds.map(() => '?').join(',');
        const targetRows = db.prepare(
            `SELECT id, sync_uuid FROM ide_agent_memory WHERE id IN (${placeholders}) AND (project = ? OR project IS NULL) AND sync_uuid IS NOT NULL AND sync_uuid != ''`
        ).all(...supIds, resolvedProj);
        for (const tr of targetRows) {
            targetUuidMap.set(Number(tr.id), String(tr.sync_uuid));
        }
    }

    const docIdByLocalId = new Map();
    const publishableRows = unsyncedRows.filter((row) => {
        if (!row.sync_uuid) return false;
        if (row.supersedes_id !== null && row.supersedes_id !== undefined && !targetUuidMap.has(Number(row.supersedes_id))) {
            return false;
        }
        return true;
    });
    if (publishableRows.length === 0) {
        return { pushedCount: 0, skipped: false };
    }

    const items = publishableRows.map((row) => {
        const docKey = String(row.sync_uuid);
        const hydraDocId = `${safeCollection}-mem-${docKey}`;
        docIdByLocalId.set(Number(row.id), hydraDocId);
        const relationIds = [];
        if (row.supersedes_id !== null && row.supersedes_id !== undefined) {
            const targetUuid = targetUuidMap.get(Number(row.supersedes_id));
            if (targetUuid) {
                relationIds.push(`${safeCollection}-mem-${String(targetUuid)}`);
            }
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
                project: resolvedProj,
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
            for (const row of publishableRows) {
                const hydraDocId = docIdByLocalId.get(Number(row.id)) || `${safeCollection}-mem-${row.sync_uuid}`;
                upd.run(hydraDocId, row.id, Number(row.sync_gen || 0));
            }
        });
        return { pushedCount: publishableRows.length, skipped: false };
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
    _projectHydrationState.clear();
    _turnPinnedDbKeys.clear();
    if (_globalStateDb) {
        try { _globalStateDb.close(); } catch {}
        _globalStateDb = null;
        _globalStateDbPath = null;
        _globalStateDbReadOnlyFallback = false;
    }
    _globalNuggetOpSeq = 0;
    _globalNuggetAckOp.clear();
    _globalNuggetLegacyReplay.clear();
    _migratedLegacyLedgerPairs.clear();
    if (_turnUnpinTimer) {
        clearTimeout(_turnUnpinTimer);
        _turnUnpinTimer = null;
    }
    _pgSchemaInfoCache = new WeakMap();
    _hydraClient = null;
    _hydraClientKey = '';
}
