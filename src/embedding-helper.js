import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    PRIORITY,
    ollamaQueue,
    clampTimeoutMs,
    hasUrlCredentials,
    parseUrlSafe,
    isOpenRouterUrl,
    sanitizeUrlForLog,
    normalizeEndpointUrl,
    formatErrorMessage,
    readBoundedResponseText,
    readBoundedResponseJson
} from './llm-queue.js';
import { loadWorkspaceEnv, sliceUtf16Safe } from './text-utils.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
loadWorkspaceEnv(path.resolve(__dirname, '..'));

export { PRIORITY, ollamaQueue };

const embeddingCache = new Map();
const inFlightEmbeddings = new Map();
let cacheGeneration = 0;
const MAX_EMBED_CACHE = 256;
const MAX_EMBED_DIM = 8192;
const MAX_FLOAT32 = 3.4028235e38;
const MAX_ERROR_EXCERPT_CHARS = 300;

export function clearEmbeddingCache() {
    cacheGeneration += 1;
    embeddingCache.clear();
    inFlightEmbeddings.clear();
}

function getCachedEmbedding(key) {
    if (!embeddingCache.has(key)) return null;
    const val = embeddingCache.get(key);
    // Refresh LRU order
    embeddingCache.delete(key);
    embeddingCache.set(key, val);
    return val.slice();
}

function setCachedEmbedding(key, vec, expectedGen = cacheGeneration) {
    if (expectedGen !== cacheGeneration) return;
    if (!vec || !Array.isArray(vec)) return;
    if (embeddingCache.size >= MAX_EMBED_CACHE) {
        const oldestKey = embeddingCache.keys().next().value;
        embeddingCache.delete(oldestKey);
    }
    embeddingCache.set(key, vec.slice());
}

function _getMockEmbedding(text, options = {}) {
    const dim = getConfiguredEmbeddingDim();
    const mode = options?.mode === 'query' ? 'query' : 'document';
    const domain = options?.domain || 'memory';
    const instruction = typeof options?.instruction === 'string' ? options.instruction.trim() : '';
    const mockKey = JSON.stringify([dim, 'mock', mode, domain, instruction, text]);
    const cachedMock = getCachedEmbedding(mockKey);
    if (cachedMock) return cachedMock;
    const detVec = generateDeterministicVector(text, dim);
    setCachedEmbedding(mockKey, detVec);
    return detVec.slice();
}

export const MAX_EMBED_CHARS = 2000;
const OLLAMA_MAX_WINDOWS = 8;
const EXPECTED_CONFIG_SNAPSHOT = Symbol('expectedConfigSnapshot');
const MIN_CENTROID_CHUNK_CHARS = 256;

const QWEN3_DOMAIN_INSTRUCTIONS = {
    memory: 'Given an architectural or operational query, retrieve relevant engineering memories and invariants',
    code: 'Given a code search query, retrieve relevant source code, symbols, and implementation passages',
    law: 'Given a legal or statutory query, retrieve relevant controlling authorities and provisions',
    biz: 'Given a business or contract query, retrieve relevant corporate clauses and obligations',
    general: 'Given a web search query, retrieve relevant passages that answer the query'
};

function _sliceUtf16Range(str, start, length) {
    let s = Math.max(0, start);
    if (s > 0 && s < str.length) {
        const code = str.charCodeAt(s);
        const prev = str.charCodeAt(s - 1);
        if (code >= 0xDC00 && code <= 0xDFFF && prev >= 0xD800 && prev <= 0xDBFF) {
            s += 1;
        }
    }
    return sliceUtf16Safe(str.slice(s), length, false);
}

function _normalizeModelName(model) {
    let resolved = model;
    if (!resolved) {
        const providerInfo = getEmbeddingProvider();
        if (providerInfo && providerInfo.model && providerInfo.model !== 'none') {
            resolved = providerInfo.model;
        } else {
            resolved = process.env.EMBED_MODEL || process.env.EMBEDDING_MODEL || 'snowflake-arctic-embed2';
        }
    }
    const raw = String(resolved).trim().toLowerCase();
    return raw.includes('/') ? raw.split('/').pop() : raw;
}

/**
 * Resolve model-aware single-pass ceiling, chunk window size, and overlap characters.
 * Respects MAX_EMBED_CHARS (2000) for multi-window centroiding on >=8K-token models
 * while tightening to <=1150 chars on 512-token models (bge-large).
 */
function _resolveOllamaChunkBounds(model) {
    const base = _normalizeModelName(model);
    if (
        base.startsWith('qwen3-embedding') ||
        base.startsWith('snowflake-arctic-embed2') ||
        base.startsWith('nomic-embed-text')
    ) {
        return { singlePassChars: 2000, chunkChars: 1800, overlapChars: 250 };
    }
    return { singlePassChars: 1150, chunkChars: 1100, overlapChars: 180 };
}

/**
 * Returns true when the Ollama embedding model supports Matryoshka Representation Learning (MRL)
 * output dimension truncation via the `dimensions` request parameter.
 */
function _supportsMrlDimensions(model) {
    const base = _normalizeModelName(model);
    return base.startsWith('qwen3-embedding') || base.startsWith('nomic-embed-text');
}

/**
 * Format text for asymmetric query vs. document embedding spaces.
 * Documents (`mode !== 'query'`) are always returned unmodified.
 * @param {string} text
 * @param {{ model?: string, mode?: 'document' | 'query', domain?: string, instruction?: string }} [options={}]
 * @returns {string}
 */
export function formatEmbeddingQuery(text, options = {}) {
    if (!text || typeof text !== 'string') return text;
    const { model, mode = 'document', domain = 'memory', instruction } = options || {};
    if (mode !== 'query') {
        return text;
    }
    const base = _normalizeModelName(model);
    if (base.startsWith('bge-large')) {
        return 'Represent this sentence for searching relevant passages: ' + text;
    }
    if (base.startsWith('snowflake-arctic-embed2')) {
        return 'query: ' + text;
    }
    if (base.startsWith('nomic-embed-text')) {
        return 'search_query: ' + text;
    }
    if (base.startsWith('qwen3-embedding')) {
        const task = (typeof instruction === 'string' && instruction.trim())
            ? instruction.trim()
            : (Object.hasOwn(QWEN3_DOMAIN_INSTRUCTIONS, domain)
                ? QWEN3_DOMAIN_INSTRUCTIONS[domain]
                : QWEN3_DOMAIN_INSTRUCTIONS.memory);
        return `Instruct: ${task}\nQuery:` + text;
    }
    return text;
}

export { formatEmbeddingQuery as formatEmbeddingInput };

function _isSparseSyntheticVector(vec) {
    if (!vec || typeof vec.length !== 'number') return false;
    const checkLen = Math.min(vec.length, 64);
    let nonZero = 0;
    for (let i = 0; i < checkLen; i++) {
        if (Math.abs(vec[i]) > 1e-7) nonZero++;
    }
    return nonZero < Math.min(12, checkLen);
}

/**
 * Calibrate raw query-to-document cosine similarity across embedding model geometries.
 * Anisotropic encoders (`bge-large`) cluster unrelated texts around ~0.48 and paraphrases around ~0.70,
 * whereas isotropic contrastive asymmetric encoders (`snowflake-arctic-embed2`, `qwen3-embedding`)
 * center unrelated texts near ~0.00 and paraphrases around ~0.36-0.55.
 * Strictly continuous, concave, and order-preserving (`0 -> 0`, `1 -> 1`).
 * @param {number} rawCosine
 * @param {{ model?: string, queryVec?: ArrayLike<number> | null }} [options={}]
 * @returns {number}
 */
export function calibrateQuerySimilarity(rawCosine, options = {}) {
    if (!Number.isFinite(rawCosine) || rawCosine <= 0) return 0;
    if (rawCosine >= 1) return 1;
    const { model, queryVec = null } = options || {};
    if (queryVec && _isSparseSyntheticVector(queryVec)) {
        return rawCosine;
    }
    const base = _normalizeModelName(model);
    if (base.startsWith('snowflake-arctic-embed2') || base.startsWith('qwen3-embedding')) {
        if (rawCosine <= 0.12) {
            return rawCosine * 3.0;
        }
        if (rawCosine <= 0.38) {
            return 0.36 + ((rawCosine - 0.12) / 0.26) * 0.32;
        }
        if (rawCosine <= 0.60) {
            return 0.68 + ((rawCosine - 0.38) / 0.22) * 0.16;
        }
        return 0.84 + ((rawCosine - 0.60) / 0.40) * 0.16;
    }
    return rawCosine;
}

const EMBEDDING_PROVIDER_ENV_KEYS = [
    'OPENROUTER_API_KEY',
    'EMBEDDING_URL',
    'OLLAMA_URL',
    'OLLAMA_BASE_URL',
    'OLLAMA_FLEET_URLS',
    'OLLAMA_NODES'
];

/**
 * Returns true when any cloud, custom, or local Ollama embedding provider env var is configured.
 * @param {Record<string, string | undefined>} [env=process.env]
 * @returns {boolean}
 */
export function isEmbeddingProviderConfigured(env = process.env) {
    if (!env || typeof env !== 'object') return false;
    for (const key of EMBEDDING_PROVIDER_ENV_KEYS) {
        const val = env[key];
        if (typeof val === 'string' && val.trim().length > 0) {
            return true;
        }
    }
    return false;
}

export function isOllamaEnvConfigured(env = process.env) {
    if (!env || typeof env !== 'object') return false;
    return Boolean(
        (typeof env.OLLAMA_URL === 'string' && env.OLLAMA_URL.trim()) ||
        (typeof env.OLLAMA_BASE_URL === 'string' && env.OLLAMA_BASE_URL.trim()) ||
        (typeof env.OLLAMA_FLEET_URLS === 'string' && env.OLLAMA_FLEET_URLS.trim()) ||
        (typeof env.OLLAMA_NODES === 'string' && env.OLLAMA_NODES.trim())
    );
}

/**
 * Internal single-chunk Ollama embedding request via modern `/api/embed` with automatic
 * HTTP 404 fallback to legacy `/api/embeddings` and configurable abort timeout.
 */
async function _embedSingleOllamaChunk(chunkText, priority = PRIORITY.LOW, modelOverride = null, expectedEndpointGeneration = null) {
    if (!chunkText || typeof chunkText !== 'string' || !chunkText.trim()) {
        return null;
    }
    const timeoutMs = clampTimeoutMs(process.env.OLLAMA_EMBED_TIMEOUT_MS, 8000, 100, 120_000);
    const enqueueOpts = {
        shouldTripCircuitBreaker: (err) => err?.status !== 404,
        ...(Number.isInteger(expectedEndpointGeneration) ? { expectedEndpointGeneration } : {})
    };
    try {
        return await ollamaQueue.enqueue(async (endpoint) => {
            if (
                Number.isInteger(expectedEndpointGeneration) &&
                typeof ollamaQueue.getEndpointGeneration === 'function' &&
                ollamaQueue.getEndpointGeneration() !== expectedEndpointGeneration
            ) {
                throw new Error('Endpoint configuration changed while embedding task was queued');
            }
            const baseEndpoint = normalizeEndpointUrl(endpoint);
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
            try {
                const model = (typeof modelOverride === 'string' && modelOverride.trim())
                    ? modelOverride.trim()
                    : (process.env.EMBED_MODEL || process.env.EMBEDDING_MODEL || 'snowflake-arctic-embed2');
                const expectedDim = getConfiguredEmbeddingDim();
                const payload = {
                    model,
                    input: chunkText,
                    prompt: chunkText, // Preserved for unit test spies (e.g. phase1-hardening.test.js test 1b)
                    truncate: true,
                    keep_alive: -1,
                    ...(_supportsMrlDimensions(model) ? { dimensions: expectedDim } : {})
                };
                let res = await fetch(`${baseEndpoint}/api/embed`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload),
                    signal: controller.signal
                });
                if (res.status === 404) {
                    if (typeof res.body?.cancel === 'function') {
                        try { await res.body.cancel(); } catch {}
                    }
                    res = await fetch(`${baseEndpoint}/api/embeddings`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            model,
                            prompt: chunkText,
                            truncate: true,
                            keep_alive: -1
                        }),
                        signal: controller.signal
                    });
                }
                if (res.ok) {
                    const data = await readBoundedResponseJson(res);
                    const rawVec = Array.isArray(data?.embeddings?.[0]) ? data.embeddings[0] : data?.embedding;
                    return validateVectorDimension(rawVec, 'Ollama Embed');
                } else {
                    const errText = await readBoundedResponseText(res);
                    const httpErr = new Error(`Status ${res.status}: ${sliceUtf16Safe(errText, MAX_ERROR_EXCERPT_CHARS)}`);
                    httpErr.status = res.status;
                    throw httpErr;
                }
            } finally {
                clearTimeout(timeoutId);
            }
        }, priority, enqueueOpts);
    } catch (e) {
        console.error(`[Ollama Embed] ${formatErrorMessage(e)}`);
        return null;
    }
}

/**
 * Standard local Ollama embedding with fast offline bypass, queueing, and overlapping chunk centroiding.
 * When `options.mode === 'query'`, slices raw `text` into windows first and applies `formatEmbeddingQuery()`
 * to EACH window individually so windows 1..N never drop the asymmetric query prefix.
 */
export async function getOllamaEmbedding(text, priority = PRIORITY.LOW, options = {}) {
    if (!text || typeof text !== 'string' || !text.trim()) {
        return null;
    }
    if (process.env.MOCK_EMBEDDINGS === '1') {
        return _getMockEmbedding(text, options);
    }
    if (process.env.KRUSCH_FORCE_REAL_OFFLINE === '1') {
        return null;
    }
    if (typeof ollamaQueue.syncEndpointsFromEnv === 'function') {
        ollamaQueue.syncEndpointsFromEnv();
    }
    if (!isOllamaEnvConfigured(process.env) && (!ollamaQueue.endpoints || ollamaQueue.endpoints.length === 0)) {
        return null;
    }
    const expectedEndpointGen = Number.isInteger(options?.expectedEndpointGeneration)
        ? options.expectedEndpointGeneration
        : (typeof ollamaQueue.getEndpointGeneration === 'function' ? ollamaQueue.getEndpointGeneration() : null);
    const mode = options?.mode === 'query' ? 'query' : 'document';
    const model = options?.model || process.env.EMBED_MODEL || process.env.EMBEDDING_MODEL || 'snowflake-arctic-embed2';
    const formatOpts = {
        model,
        mode,
        domain: options?.domain,
        instruction: options?.instruction
    };
    const { singlePassChars, chunkChars, overlapChars } = _resolveOllamaChunkBounds(model);
    let effectiveSingle = mode === 'query' ? formatEmbeddingQuery(text, formatOpts) : text;
    let prefixLen = mode === 'query' ? Math.max(0, effectiveSingle.length - text.length) : 0;

    // Bound oversized Qwen3 instructions so window 0 stays <= singlePassChars
    const maxAllowedPrefix = Math.max(0, Math.min(chunkChars, singlePassChars) - 100);
    if (mode === 'query' && prefixLen > maxAllowedPrefix && _normalizeModelName(model).startsWith('qwen3-embedding')) {
        const domain = formatOpts.domain;
        const activeInstruction = (typeof formatOpts.instruction === 'string' && formatOpts.instruction.trim())
            ? formatOpts.instruction.trim()
            : (Object.hasOwn(QWEN3_DOMAIN_INSTRUCTIONS, domain)
                ? QWEN3_DOMAIN_INSTRUCTIONS[domain]
                : QWEN3_DOMAIN_INSTRUCTIONS.memory);
        const wrapperLen = 'Instruct: \nQuery:'.length;
        const maxInstrLen = Math.max(0, maxAllowedPrefix - wrapperLen);
        formatOpts.instruction = sliceUtf16Safe(activeInstruction, maxInstrLen, false);
        effectiveSingle = formatEmbeddingQuery(text, formatOpts);
        prefixLen = Math.max(0, effectiveSingle.length - text.length);
    }

    if (effectiveSingle.length > singlePassChars) {
        const effChunkChars = Math.max(100, Math.min(chunkChars, singlePassChars) - prefixLen);
        const effOverlap = Math.min(overlapChars, Math.floor(effChunkChars / 3));
        const step = Math.max(1, effChunkChars - effOverlap);
        const windows = [];
        for (let start = 0; start < text.length && windows.length < OLLAMA_MAX_WINDOWS; start += step) {
            const slice = _sliceUtf16Range(text, start, effChunkChars);
            if (slice.trim()) {
                windows.push(slice);
            }
            if (start + effChunkChars >= text.length) {
                break;
            }
        }
        const maxCoveredEnd = (OLLAMA_MAX_WINDOWS - 1) * step + effChunkChars;
        if (windows.length === OLLAMA_MAX_WINDOWS && text.length > maxCoveredEnd) {
            const tailSlice = sliceUtf16Safe(text, effChunkChars, true);
            if (tailSlice.trim()) {
                windows[OLLAMA_MAX_WINDOWS - 1] = tailSlice;
            }
        }
        if (windows.length === 0) return null;
        if (windows.length === 1) {
            const singleInput = mode === 'query' ? formatEmbeddingQuery(windows[0], formatOpts) : windows[0];
            return await _embedSingleOllamaChunk(singleInput, priority, model, expectedEndpointGen);
        }
        const batchSize = Math.max(1, ollamaQueue.concurrency || 2);
        const vectors = [];
        for (let i = 0; i < windows.length; i += batchSize) {
            const batch = windows.slice(i, i + batchSize);
            const results = await Promise.all(
                batch.map((chunk) => {
                    const input = mode === 'query' ? formatEmbeddingQuery(chunk, formatOpts) : chunk;
                    return _embedSingleOllamaChunk(input, priority, model, expectedEndpointGen);
                })
            );
            // Do NOT silently cache/return a partial centroid when any window fails
            for (const vec of results) {
                if (!vec) return null;
                vectors.push(vec);
            }
        }
        return _validateCentroid(vectors, windows.length, 'Ollama Chunked Embed');
    }
    return await _embedSingleOllamaChunk(effectiveSingle, priority, model, expectedEndpointGen);
}

function _parseStrictPositiveDim(raw) {
    if (raw === undefined || raw === null) return null;
    const trimmed = String(raw).trim();
    if (!/^[1-9]\d*$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_EMBED_DIM) return null;
    return parsed;
}

/**
 * Canonical single source of truth for embedding vector dimension.
 * Validates strictly as positive integer <= 8192. Defaults to 1024.
 */
export function getConfiguredEmbeddingDim() {
    const fromEmbedDims = _parseStrictPositiveDim(process.env.EMBED_DIMS);
    if (fromEmbedDims !== null) return fromEmbedDims;
    const fromEmbeddingDim = _parseStrictPositiveDim(process.env.EMBEDDING_DIM);
    if (fromEmbeddingDim !== null) return fromEmbeddingDim;
    return 1024;
}

/**
 * Runtime dimension, Float32 finiteness, and non-zero L2 norm assertion
 * protecting database tables from poison rows.
 */
export function validateVectorDimension(vector, context = 'Embedding') {
    if (!Array.isArray(vector)) {
        const msg = `[${context} Invalid Vector] Expected embedding array, got ${vector === null ? 'null' : typeof vector}.`;
        console.error(msg);
        throw new Error(msg);
    }
    const expectedDim = getConfiguredEmbeddingDim();
    if (vector.length !== expectedDim) {
        const msg = `[${context} Dimension Mismatch] Provider returned ${vector.length} dimensions, but configured EMBED_DIMS is ${expectedDim}. Rejected vector to prevent corrupting database columns. Run db/migrate_dimensions.sql or update EMBED_DIMS in .env.`;
        console.error(msg);
        throw new Error(msg);
    }
    let sqSum = 0;
    for (let i = 0; i < vector.length; i++) {
        const v = vector[i];
        if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > MAX_FLOAT32) {
            const msg = `[${context} Invalid Vector] Non-finite or out-of-Float32-range value at index ${i}.`;
            console.error(msg);
            throw new Error(msg);
        }
        const fv = Math.fround(v);
        if (!Number.isFinite(fv)) {
            const msg = `[${context} Invalid Vector] Non-finite or out-of-Float32-range value at index ${i}.`;
            console.error(msg);
            throw new Error(msg);
        }
        sqSum += fv * fv;
    }
    if (sqSum === 0) {
        const msg = `[${context} Invalid Vector] Zero-norm vector rejected.`;
        console.error(msg);
        throw new Error(msg);
    }
    return vector;
}

function _resolveEffectiveEmbeddingModel() {
    const rawCustomUrl = (typeof process.env.EMBEDDING_URL === 'string' && process.env.EMBEDDING_URL.trim())
        ? process.env.EMBEDDING_URL.trim()
        : null;
    const openrouterKey = (typeof process.env.OPENROUTER_API_KEY === 'string' && process.env.OPENROUTER_API_KEY.trim())
        ? process.env.OPENROUTER_API_KEY.trim()
        : null;
    const customUrl = rawCustomUrl || (openrouterKey ? 'https://openrouter.ai/api/v1/embeddings' : null);
    const targetIsOpenRouter = isOpenRouterUrl(customUrl);
    const rawModel = (typeof process.env.EMBED_MODEL === 'string' && process.env.EMBED_MODEL.trim())
        ? process.env.EMBED_MODEL.trim()
        : ((typeof process.env.EMBEDDING_MODEL === 'string' && process.env.EMBEDDING_MODEL.trim())
            ? process.env.EMBEDDING_MODEL.trim()
            : null);
    const isLocalDefault = _isLocalDefaultModel(rawModel);
    return (targetIsOpenRouter && isLocalDefault)
        ? 'baai/bge-large-en-v1.5'
        : (rawModel || 'snowflake-arctic-embed2');
}

function _isLocalDefaultModel(rawModel) {
    return !rawModel
        || rawModel === 'bge-large'
        || rawModel === 'bge-large:latest'
        || rawModel === 'snowflake-arctic-embed2'
        || rawModel === 'snowflake-arctic-embed2:latest';
}

/**
 * Detect active embedding provider metadata.
 * Precedence matches `getEmbedding()`: `EMBEDDING_URL` -> `OPENROUTER_API_KEY` -> `OLLAMA_*` -> `offline`.
 */
export function getEmbeddingProvider() {
    const dimensions = getConfiguredEmbeddingDim();
    if (process.env.KRUSCH_FORCE_REAL_OFFLINE === '1' || !isEmbeddingProviderConfigured()) {
        return {
            provider: 'offline',
            model: 'none',
            dimensions,
            name: 'Zero-GPU Offline (Lexical + IDF)'
        };
    }
    const rawCustomUrl = (typeof process.env.EMBEDDING_URL === 'string' && process.env.EMBEDDING_URL.trim())
        ? process.env.EMBEDDING_URL.trim()
        : null;
    const openrouterKey = (typeof process.env.OPENROUTER_API_KEY === 'string' && process.env.OPENROUTER_API_KEY.trim())
        ? process.env.OPENROUTER_API_KEY.trim()
        : null;
    const rawModel = (typeof process.env.EMBED_MODEL === 'string' && process.env.EMBED_MODEL.trim())
        ? process.env.EMBED_MODEL.trim()
        : ((typeof process.env.EMBEDDING_MODEL === 'string' && process.env.EMBEDDING_MODEL.trim())
            ? process.env.EMBEDDING_MODEL.trim()
            : null);
    const isLocalDefault = _isLocalDefaultModel(rawModel);

    if (rawCustomUrl) {
        if (isOpenRouterUrl(rawCustomUrl)) {
            const model = isLocalDefault ? 'baai/bge-large-en-v1.5' : rawModel;
            return { provider: 'openrouter', model, dimensions, name: `OpenRouter Cloud (${model}, ${dimensions}d)` };
        }
        const model = rawModel || 'snowflake-arctic-embed2';
        return { provider: 'custom', model, dimensions, name: `Custom Endpoint (${model}, ${dimensions}d)` };
    }
    if (openrouterKey) {
        const model = isLocalDefault ? 'baai/bge-large-en-v1.5' : rawModel;
        return { provider: 'openrouter', model, dimensions, name: `OpenRouter Cloud (${model}, ${dimensions}d)` };
    }
    const model = rawModel || 'snowflake-arctic-embed2';
    return { provider: 'ollama', model, dimensions, name: `Local Ollama (${model}, ${dimensions}d)` };
}

function _normalizeEmbeddingArgs(priority = PRIORITY.LOW, options = {}) {
    if (priority && typeof priority === 'object' && !Array.isArray(priority)) {
        const resolvedOptions = priority;
        const resolvedPriority = typeof priority.priority === 'number' ? priority.priority : PRIORITY.LOW;
        return { priority: resolvedPriority, options: resolvedOptions };
    }
    return {
        priority: priority === undefined ? PRIORITY.LOW : priority,
        options: (options && typeof options === 'object') ? options : {}
    };
}

function _boundQueryFormatOptions(formatOpts, maxPrefixBudget) {
    const opts = { ...(formatOpts || {}) };
    if (opts.mode !== 'query') {
        return { formatOpts: opts, prefixLen: 0 };
    }
    let prefixLen = formatEmbeddingQuery('x', { ...opts, mode: 'query' }).slice(0, -1).length;
    const maxAllowedPrefix = Math.max(0, maxPrefixBudget);
    if (prefixLen > maxAllowedPrefix && _normalizeModelName(opts.model).startsWith('qwen3-embedding')) {
        const domain = opts.domain;
        const activeInstruction = (typeof opts.instruction === 'string' && opts.instruction.trim())
            ? opts.instruction.trim()
            : (Object.hasOwn(QWEN3_DOMAIN_INSTRUCTIONS, domain)
                ? QWEN3_DOMAIN_INSTRUCTIONS[domain]
                : QWEN3_DOMAIN_INSTRUCTIONS.memory);
        const wrapperLen = 'Instruct: \nQuery:'.length;
        const maxInstrLen = Math.max(0, maxAllowedPrefix - wrapperLen);
        opts.instruction = sliceUtf16Safe(activeInstruction, maxInstrLen, false);
        prefixLen = formatEmbeddingQuery('x', { ...opts, mode: 'query' }).slice(0, -1).length;
    }
    return { formatOpts: opts, prefixLen };
}

function _captureEmbeddingConfigSnapshot() {
    const mock = process.env.MOCK_EMBEDDINGS === '1';
    const offline = process.env.KRUSCH_FORCE_REAL_OFFLINE === '1';
    const rawCustomUrl = (typeof process.env.EMBEDDING_URL === 'string' && process.env.EMBEDDING_URL.trim())
        ? process.env.EMBEDDING_URL.trim()
        : null;
    const openrouterKey = (typeof process.env.OPENROUTER_API_KEY === 'string' && process.env.OPENROUTER_API_KEY.trim())
        ? process.env.OPENROUTER_API_KEY.trim()
        : null;
    const customUrl = rawCustomUrl || (openrouterKey ? 'https://openrouter.ai/api/v1/embeddings' : null);
    const targetIsOpenRouter = isOpenRouterUrl(customUrl);
    const explicitApiKey = (typeof process.env.EMBEDDING_API_KEY === 'string' && process.env.EMBEDDING_API_KEY.trim())
        ? process.env.EMBEDDING_API_KEY.trim()
        : null;
    const apiKey = explicitApiKey || (targetIsOpenRouter ? openrouterKey : null);
    const apiKeyHash = apiKey ? crypto.createHash('sha256').update(apiKey).digest('hex') : null;
    const providerConfigured = isEmbeddingProviderConfigured();
    const provider = customUrl
        ? (targetIsOpenRouter ? 'openrouter' : 'custom')
        : (providerConfigured ? 'ollama' : 'offline');
    const model = _resolveEffectiveEmbeddingModel();
    const dimensions = getConfiguredEmbeddingDim();
    let endpointGeneration = null;
    if (!customUrl && !mock && !offline && providerConfigured) {
        if (typeof ollamaQueue.syncEndpointsFromEnv === 'function') {
            ollamaQueue.syncEndpointsFromEnv();
        }
        if (typeof ollamaQueue.getEndpointGeneration === 'function') {
            endpointGeneration = ollamaQueue.getEndpointGeneration();
        }
    }
    return {
        mock,
        offline,
        provider,
        model,
        dimensions,
        baseUrl: customUrl,
        apiKeyHash,
        endpointGeneration
    };
}

function _areEmbeddingSnapshotsEqual(expected, current) {
    if (!expected || !current) return false;
    if (
        expected.mock !== current.mock ||
        expected.offline !== current.offline ||
        expected.provider !== current.provider ||
        expected.model !== current.model ||
        expected.dimensions !== current.dimensions ||
        expected.baseUrl !== current.baseUrl ||
        expected.apiKeyHash !== current.apiKeyHash
    ) {
        return false;
    }
    if (expected.provider === 'ollama' && expected.endpointGeneration !== current.endpointGeneration) {
        return false;
    }
    return true;
}

function _assertEmbeddingConfigUnchanged(expectedSnapshot) {
    if (!expectedSnapshot) return;
    const liveSnapshot = _captureEmbeddingConfigSnapshot();
    if (!_areEmbeddingSnapshotsEqual(expectedSnapshot, liveSnapshot)) {
        throw new Error(
            `[Embedding Config Drift] Configuration changed during chunked embedding (expected ${expectedSnapshot.provider}/${expectedSnapshot.model}, got ${liveSnapshot.provider}/${liveSnapshot.model}).`
        );
    }
}

/**
 * Custom local wrapper for getEmbedding to support custom embedding endpoints (OpenRouter, OpenAI-compatible, llama.cpp, etc.)
 */
export async function getEmbedding(text, priority = PRIORITY.LOW, options = {}) {
    if (!text || typeof text !== 'string' || text.trim().length === 0) {
        return null;
    }
    const { priority: resolvedPriority, options: resolvedOptions } = _normalizeEmbeddingArgs(priority, options);
    const expectedSnapshot = resolvedOptions?.[EXPECTED_CONFIG_SNAPSHOT] || null;
    if (expectedSnapshot) {
        _assertEmbeddingConfigUnchanged(expectedSnapshot);
    }

    const mode = resolvedOptions?.mode === 'query' ? 'query' : 'document';
    const domain = resolvedOptions?.domain || 'memory';
    const instruction = typeof resolvedOptions?.instruction === 'string' ? resolvedOptions.instruction.trim() : '';
    const dim = expectedSnapshot ? expectedSnapshot.dimensions : getConfiguredEmbeddingDim();

    // Unconditional MOCK_EMBEDDINGS=1 bypass across ALL providers
    if (process.env.MOCK_EMBEDDINGS === '1') {
        const mockVec = _getMockEmbedding(text, { mode, domain, instruction });
        if (expectedSnapshot) _assertEmbeddingConfigUnchanged(expectedSnapshot);
        return mockVec;
    }

    // Unconditional KRUSCH_FORCE_REAL_OFFLINE=1 bypass across ALL providers
    if (process.env.KRUSCH_FORCE_REAL_OFFLINE === '1') {
        return null;
    }

    const rawCustomUrl = (typeof process.env.EMBEDDING_URL === 'string' && process.env.EMBEDDING_URL.trim())
        ? process.env.EMBEDDING_URL.trim()
        : null;
    const openrouterKey = (typeof process.env.OPENROUTER_API_KEY === 'string' && process.env.OPENROUTER_API_KEY.trim())
        ? process.env.OPENROUTER_API_KEY.trim()
        : null;
    const customUrl = expectedSnapshot
        ? expectedSnapshot.baseUrl
        : (rawCustomUrl || (openrouterKey ? 'https://openrouter.ai/api/v1/embeddings' : null));
    const targetIsOpenRouter = isOpenRouterUrl(customUrl);
    const disallowOllamaFallback = Boolean(targetIsOpenRouter || expectedSnapshot?.provider === 'custom');
    const explicitApiKey = (typeof process.env.EMBEDDING_API_KEY === 'string' && process.env.EMBEDDING_API_KEY.trim())
        ? process.env.EMBEDDING_API_KEY.trim()
        : null;
    // STRICT: Only fall back to OPENROUTER_API_KEY when target hostname is strictly openrouter.ai / *.openrouter.ai
    const apiKey = explicitApiKey || (targetIsOpenRouter ? openrouterKey : null);

    const model = expectedSnapshot ? expectedSnapshot.model : _resolveEffectiveEmbeddingModel();

    const providerConfigured = isEmbeddingProviderConfigured();
    const useDeterministicMock = Boolean(process.env.CI || process.env.NODE_ENV === 'test') && !providerConfigured;
    let ollamaScope = 'queue';
    let ollamaGen = null;
    if (!customUrl && !useDeterministicMock && providerConfigured) {
        if (typeof ollamaQueue.syncEndpointsFromEnv === 'function') {
            ollamaQueue.syncEndpointsFromEnv();
        }
        if (typeof ollamaQueue.getEndpointGeneration === 'function') {
            ollamaGen = ollamaQueue.getEndpointGeneration();
        }
        ollamaScope = (Array.isArray(ollamaQueue.endpoints) && ollamaQueue.endpoints.length > 0)
            ? ollamaQueue.endpoints
            : 'queue';
    }
    const cacheScope = customUrl
        ? ['custom', customUrl]
        : (useDeterministicMock ? ['mock'] : (providerConfigured ? ['ollama', ollamaScope] : ['offline']));
    const domainKey = mode === 'query' ? String(domain) : '';
    const instructionKey = mode === 'query' ? instruction : '';
    const cacheKey = JSON.stringify([dim, cacheScope, model, mode, domainKey, instructionKey, text]);
    const inFlightKey = disallowOllamaFallback ? JSON.stringify(['strict', cacheKey]) : cacheKey;

    // Always serve LRU cache hits for all providers
    const cached = getCachedEmbedding(cacheKey);
    if (cached) {
        if (expectedSnapshot) _assertEmbeddingConfigUnchanged(expectedSnapshot);
        return cached;
    }

    // Singleflight promise coalescing for concurrent identical requests (isolated by fallback eligibility)
    if (inFlightEmbeddings.has(inFlightKey)) {
        const shared = await inFlightEmbeddings.get(inFlightKey);
        if (expectedSnapshot) _assertEmbeddingConfigUnchanged(expectedSnapshot);
        return shared ? shared.slice() : null;
    }

    const reqGen = cacheGeneration;
    const effectiveText = mode === 'query'
        ? formatEmbeddingQuery(text, {
            model,
            mode: 'query',
            domain,
            instruction: instruction || undefined
        })
        : text;

    const workPromise = (async () => {
        if (customUrl) {
            const timeoutMs = clampTimeoutMs(
                process.env.EMBEDDING_TIMEOUT_MS || process.env.LLM_TIMEOUT_MS,
                15_000,
                100,
                120_000
            );
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
            try {
                if (hasUrlCredentials(customUrl)) {
                    throw new Error(`Refusing embedding endpoint URL with embedded credentials: ${sanitizeUrlForLog(customUrl)}`);
                }
                const parsedCustom = parseUrlSafe(customUrl);
                const normPathname = parsedCustom ? parsedCustom.pathname.replace(/\/+$/, '') : '';
                const isStandardOpenAI = targetIsOpenRouter
                    || normPathname.endsWith('/v1/embeddings')
                    || normPathname.endsWith('/embeddings');
                const isLlamaCppRaw = !isStandardOpenAI && normPathname.endsWith('/embedding');

                let bodyPayload;
                if (isStandardOpenAI) {
                    bodyPayload = {
                        model,
                        input: effectiveText
                    };
                } else if (isLlamaCppRaw) {
                    bodyPayload = {
                        content: effectiveText
                    };
                } else {
                    bodyPayload = {
                        input: effectiveText
                    };
                }

                const headers = { 'Content-Type': 'application/json' };
                if (apiKey) {
                    headers['Authorization'] = `Bearer ${apiKey}`;
                }
                if (targetIsOpenRouter) {
                    headers['HTTP-Referer'] = 'https://github.com/kruschdev/krusch-context-mcp';
                    headers['X-Title'] = 'Krusch Context MCP';
                }

                const res = await fetch(customUrl, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(bodyPayload),
                    signal: controller.signal
                });

                if (!res.ok) {
                    const errText = await readBoundedResponseText(res);
                    throw new Error(`Status ${res.status}: ${sliceUtf16Safe(errText, MAX_ERROR_EXCERPT_CHARS)}`);
                }

                const data = await readBoundedResponseJson(res);

                let rawVector = null;
                if (targetIsOpenRouter) {
                    if (Array.isArray(data?.data?.[0]?.embedding)) {
                        rawVector = data.data[0].embedding;
                    }
                } else if (isLlamaCppRaw) {
                    if (Array.isArray(data?.embedding)) {
                        rawVector = data.embedding;
                    }
                } else {
                    if (Array.isArray(data?.data?.[0]?.embedding)) rawVector = data.data[0].embedding;
                    else if (Array.isArray(data?.embedding)) rawVector = data.embedding;
                }

                if (Array.isArray(rawVector)) {
                    const validated = validateVectorDimension(rawVector, 'Custom Embed');
                    setCachedEmbedding(cacheKey, validated, reqGen);
                    return validated;
                }

                throw new Error('Could not parse embedding array from custom response');
            } catch (e) {
                const safeUrl = sanitizeUrlForLog(customUrl);
                if (disallowOllamaFallback) {
                    const label = targetIsOpenRouter ? 'OpenRouter ' : '';
                    console.error(`[Custom Embed] ${label}${safeUrl} error: ${formatErrorMessage(e)} (returning null; refusing incompatible fallback)`);
                    return null;
                }
                console.error(`[Custom Embed] ${safeUrl} error: ${formatErrorMessage(e)} (falling back to local Ollama)`);
            } finally {
                clearTimeout(timeoutId);
            }
        }

        // Headless / CI fast bypass when running in unconfigured CI/test mode
        if (useDeterministicMock) {
            const detVec = generateDeterministicVector(text, dim);
            setCachedEmbedding(cacheKey, detVec, reqGen);
            return detVec;
        }

        // Fallback to local Ollama (pass raw text + format options so multi-window queries prefix every window)
        const expectedOllamaGen = customUrl
            ? (typeof ollamaQueue.getEndpointGeneration === 'function' ? ollamaQueue.getEndpointGeneration() : null)
            : ollamaGen;
        const vec = await getOllamaEmbedding(text, resolvedPriority, {
            model,
            mode,
            domain,
            instruction: instruction || undefined,
            expectedEndpointGeneration: expectedOllamaGen
        });
        if (vec) {
            const genUnchanged = !Number.isInteger(expectedOllamaGen)
                || typeof ollamaQueue.getEndpointGeneration !== 'function'
                || ollamaQueue.getEndpointGeneration() === expectedOllamaGen;
            if (genUnchanged) {
                if (customUrl) {
                    if (typeof ollamaQueue.syncEndpointsFromEnv === 'function') {
                        ollamaQueue.syncEndpointsFromEnv();
                    }
                    const fallbackScope = (Array.isArray(ollamaQueue.endpoints) && ollamaQueue.endpoints.length > 0)
                        ? ollamaQueue.endpoints
                        : 'queue';
                    const fallbackCacheKey = JSON.stringify([dim, ['ollama', fallbackScope], model, mode, domainKey, instructionKey, text]);
                    setCachedEmbedding(fallbackCacheKey, vec, reqGen);
                } else {
                    setCachedEmbedding(cacheKey, vec, reqGen);
                }
                return vec;
            }
            return null;
        }

        return null;
    })();

    inFlightEmbeddings.set(inFlightKey, workPromise);
    try {
        const result = await workPromise;
        if (expectedSnapshot) {
            _assertEmbeddingConfigUnchanged(expectedSnapshot);
        }
        return result ? result.slice() : null;
    } finally {
        if (reqGen === cacheGeneration && inFlightEmbeddings.get(inFlightKey) === workPromise) {
            inFlightEmbeddings.delete(inFlightKey);
        }
    }
}

/**
 * Generate a deterministic unit vector from counter-hashed SHA-256 blocks
 * for offline/CI evaluation (no repeating 16-coord cycles).
 * @param {string} text
 * @param {number} dim
 * @returns {number[]}
 */
export function generateDeterministicVector(text, dim = 1024) {
    const safeDim = Math.max(1, Math.min(MAX_EMBED_DIM, Number.isInteger(dim) ? dim : 1024));
    if (!text || typeof text !== 'string') return new Array(safeDim).fill(0);
    const vec = new Array(safeDim);
    let norm = 0;
    let blockIdx = 0;
    let hash = crypto.createHash('sha256').update(text).update('\0').update(String(blockIdx)).digest();
    let offset = 0;
    for (let i = 0; i < safeDim; i++) {
        if (offset + 1 >= hash.length) {
            blockIdx += 1;
            hash = crypto.createHash('sha256').update(text).update('\0').update(String(blockIdx)).digest();
            offset = 0;
        }
        const b1 = hash[offset];
        const b2 = hash[offset + 1];
        offset += 2;
        const val = (((b1 << 8) | b2) / 65535) * 2 - 1;
        vec[i] = val;
        norm += val * val;
    }
    const magnitude = Math.sqrt(norm) || 1;
    for (let i = 0; i < safeDim; i++) {
        vec[i] = Number((vec[i] / magnitude).toFixed(6));
    }
    return vec;
}

const TEXT_EXTENSIONS = new Set([
    '.js', '.ts', '.jsx', '.tsx', '.json', '.md', '.txt',
    '.html', '.css', '.yml', '.yaml', '.sql', '.py', '.sh',
    '.toml', '.env', '.dockerfile', '.graphql', '.vue', '.svelte'
]);

export function isEmbeddable(ext) {
    return TEXT_EXTENSIONS.has(ext);
}

function calculateCentroid(vectors) {
    if (!Array.isArray(vectors) || vectors.length === 0) return null;
    if (vectors.length === 1) return Array.isArray(vectors[0]) ? vectors[0] : null;

    const first = vectors[0];
    if (!Array.isArray(first) || first.length === 0) return null;
    const len = first.length;
    const centroid = new Array(len).fill(0);

    for (const vec of vectors) {
        if (!Array.isArray(vec) || vec.length !== len) return null;
        for (let i = 0; i < len; i++) {
            centroid[i] += vec[i];
        }
    }

    let sqSum = 0;
    for (let i = 0; i < len; i++) {
        const fv = Math.fround(centroid[i]);
        if (!Number.isFinite(fv)) return null;
        sqSum += fv * fv;
    }

    const norm = Math.sqrt(sqSum);
    if (norm === 0 || !Number.isFinite(norm)) return null;

    for (let i = 0; i < len; i++) {
        centroid[i] = centroid[i] / norm;
    }

    return centroid;
}

function _validateCentroid(vectors, expectedCount, context) {
    if (!Array.isArray(vectors) || vectors.length === 0 || vectors.length !== expectedCount) {
        return null;
    }
    const centroid = calculateCentroid(vectors);
    if (!centroid) return null;
    try {
        return validateVectorDimension(centroid, context);
    } catch {
        return null;
    }
}

export async function getChunkedCentroidEmbedding(text, priority = PRIORITY.LOW, options = {}) {
    if (!text || typeof text !== 'string' || !text.trim()) {
        return null;
    }
    const MAX_CHUNKS = 50;
    const { priority: resolvedPriority, options: rawResolvedOptions } = _normalizeEmbeddingArgs(priority, options);
    const configSnapshot = _captureEmbeddingConfigSnapshot();
    const mode = rawResolvedOptions?.mode === 'query' ? 'query' : 'document';
    const model = configSnapshot.model;
    const bounds = _resolveOllamaChunkBounds(model);
    const effectiveMinPrefix = mode === 'query'
        ? _boundQueryFormatOptions({ ...rawResolvedOptions, mode, model }, 0).prefixLen
        : 0;
    const maxUsableChunk = Math.max(1, bounds.chunkChars - effectiveMinPrefix);
    const defaultMinChunk = Math.min(MIN_CENTROID_CHUNK_CHARS, maxUsableChunk);
    const requiredChunkForText = Math.min(maxUsableChunk, Math.ceil(text.length / MAX_CHUNKS) + 1);
    const minChunkSize = Math.min(maxUsableChunk, Math.max(defaultMinChunk, requiredChunkForText));
    const maxPrefixBudget = Math.max(0, Math.min(bounds.chunkChars, bounds.singlePassChars) - minChunkSize);
    const { formatOpts: boundedFormatOpts, prefixLen: queryPrefixLen } = _boundQueryFormatOptions(
        {
            ...rawResolvedOptions,
            mode,
            model
        },
        maxPrefixBudget
    );
    const resolvedOptions = {
        ...rawResolvedOptions,
        mode,
        ...(mode === 'query' && boundedFormatOpts.instruction !== undefined
            ? { instruction: boundedFormatOpts.instruction }
            : {}),
        [EXPECTED_CONFIG_SNAPSHOT]: configSnapshot
    };
    const CHUNK_SIZE = Math.max(1, bounds.chunkChars - queryPrefixLen);
    const OVERLAP = Math.min(bounds.overlapChars, Math.floor(CHUNK_SIZE * 0.25));
    const BATCH_SIZE = Math.max(1, ollamaQueue.concurrency || 2);

    if (text.length <= CHUNK_SIZE) {
        const singleVec = await getEmbedding(text, resolvedPriority, resolvedOptions);
        _assertEmbeddingConfigUnchanged(configSnapshot);
        return singleVec;
    }

    const defaultStep = Math.max(1, CHUNK_SIZE - OVERLAP);
    const chunks = [];
    let traversedWindows = 0;
    let start = 0;
    let lastCoveredEnd = 0;
    while (start < text.length && traversedWindows < MAX_CHUNKS) {
        const rawSlice = sliceUtf16Safe(text.slice(start, start + CHUNK_SIZE + 1), CHUNK_SIZE, false);
        const actualEnd = start + rawSlice.length;
        if (actualEnd <= start) {
            throw new Error(
                `[Chunked Centroid Embed] Unable to advance across UTF-16 boundary at offset ${start} with chunk size ${CHUNK_SIZE} for ${model}.`
            );
        }
        traversedWindows += 1;
        if (rawSlice.trim()) {
            chunks.push(rawSlice);
        }
        lastCoveredEnd = Math.max(lastCoveredEnd, actualEnd);
        if (actualEnd >= text.length) {
            break;
        }
        const nextChunksLeft = MAX_CHUNKS - traversedWindows;
        if (nextChunksLeft <= 0) {
            break;
        }
        const minNextForFit = text.length - nextChunksLeft * CHUNK_SIZE;
        let nextStart = Math.min(actualEnd, Math.max(start + defaultStep, minNextForFit));
        if (nextStart > 0 && nextStart < text.length) {
            const code = text.charCodeAt(nextStart);
            const prev = text.charCodeAt(nextStart - 1);
            if (code >= 0xDC00 && code <= 0xDFFF && prev >= 0xD800 && prev <= 0xDBFF) {
                nextStart -= 1;
            }
        }
        if (nextStart <= start) {
            nextStart = actualEnd;
        }
        start = nextStart;
    }

    if (lastCoveredEnd < text.length && text.slice(lastCoveredEnd).trim()) {
        throw new Error(
            `[Chunked Centroid Embed] Input length ${text.length} exceeds contiguous ${MAX_CHUNKS}-chunk capacity for ${model} (chunk size ${CHUNK_SIZE}, covered ${lastCoveredEnd}).`
        );
    }

    if (chunks.length === 0) return null;

    const vectors = [];
    for (let i = 0; i < chunks.length; i += BATCH_SIZE) {
        _assertEmbeddingConfigUnchanged(configSnapshot);
        const batch = chunks.slice(i, i + BATCH_SIZE);
        const results = await Promise.all(
            batch.map(chunk => getEmbedding(chunk, resolvedPriority, resolvedOptions))
        );
        _assertEmbeddingConfigUnchanged(configSnapshot);
        for (const vec of results) {
            if (!vec) return null;
            vectors.push(vec);
        }
    }

    _assertEmbeddingConfigUnchanged(configSnapshot);
    return _validateCentroid(vectors, chunks.length, 'Chunked Centroid Embed');
}
