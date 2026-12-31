/**
 * @module llm-queue
 * Priority queue for Ollama fleet inference requests.
 * Prevents homelab fleet from being overwhelmed by batch tasks while prioritizing real-time agents.
 */

import { sliceUtf16Safe } from './text-utils.js';

export const PRIORITY = {
    CRITICAL: 0, // Real-time UI / active IDE session
    HIGH: 1,     // Interactive agent
    MEDIUM: 2,   // Background agent processing
    LOW: 3       // Bulk embeddings / offline tasks
};

export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024; // 4 MiB

/**
 * Clamp concurrency env/arg overrides to a finite integer in [1, 64].
 */
function clampConcurrency(value, fallback = 3) {
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!/^-?\d+$/.test(trimmed)) return fallback;
        const parsed = Number(trimmed);
        if (!Number.isFinite(parsed)) return fallback;
        return Math.min(64, Math.max(1, parsed));
    }
    if (value === undefined || value === null) return fallback;
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(64, Math.max(1, Math.floor(num)));
}

/**
 * Clamp timeout env/arg overrides to a finite integer in [min, max].
 */
export function clampTimeoutMs(raw, fallback = 10_000, min = 100, max = 120_000) {
    if (raw === undefined || raw === null || raw === '') return fallback;
    const num = typeof raw === 'string' ? Number(raw.trim()) : Number(raw);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, Math.floor(num)));
}

/**
 * Strictly parse a URL string, returning null on invalid input.
 */
export function parseUrlSafe(raw) {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
        return new URL(trimmed);
    } catch {
        return null;
    }
}

/**
 * True ONLY when the parsed URL hostname is strictly openrouter.ai or *.openrouter.ai.
 */
export function isOpenRouterUrl(raw) {
    const parsed = parseUrlSafe(raw);
    if (!parsed) return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'openrouter.ai' || host.endsWith('.openrouter.ai');
}

/**
 * True when the parsed URL includes embedded username or password credentials.
 */
export function hasUrlCredentials(raw) {
    const parsed = parseUrlSafe(raw);
    return Boolean(parsed && (parsed.username || parsed.password));
}

/**
 * Strip userinfo, query strings, and fragments before emitting URLs in logs/errors/health.
 */
export function sanitizeUrlForLog(raw) {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed) return '';
    const parsed = parseUrlSafe(trimmed);
    if (parsed) {
        parsed.username = '';
        parsed.password = '';
        parsed.search = '';
        parsed.hash = '';
        return sliceUtf16Safe(parsed.toString().replace(/\/+$/, ''), 200);
    }
    return sliceUtf16Safe(
        trimmed.replace(/\/\/[^/@\s]+@/, '//').split(/[?#]/)[0],
        200
    );
}

/**
 * Sanitize any embedded URLs inside an error or log message string.
 */
export function sanitizeErrorUrls(raw) {
    if (typeof raw !== 'string' || !raw) return '';
    return raw.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)\]]+/gi, (match) => {
        const trailingMatch = match.match(/[.,;:!?]+$/);
        const trailing = trailingMatch ? trailingMatch[0] : '';
        const cleanUrl = trailing ? match.slice(0, -trailing.length) : match;
        return `${sanitizeUrlForLog(cleanUrl)}${trailing}`;
    });
}

/**
 * Normalize an endpoint URL string by trimming and stripping trailing slashes.
 */
export function normalizeEndpointUrl(raw) {
    return String(raw || '').trim().replace(/\/+$/, '');
}

/**
 * Format an arbitrary thrown value safely (guards null/undefined rejections),
 * sanitizes embedded URLs, and truncates.
 */
export function formatErrorMessage(err, maxChars = 300) {
    const raw = (err && typeof err === 'object' && 'message' in err && err.message != null)
        ? String(err.message)
        : String(err);
    return sliceUtf16Safe(sanitizeErrorUrls(raw), maxChars);
}

/**
 * Read a fetch Response body as text with a strict byte ceiling (<= maxBytes).
 * Handles real ReadableStream bodies as well as lightweight test mocks.
 */
export async function readBoundedResponseText(res, maxBytes = MAX_RESPONSE_BYTES) {
    const clHeader = typeof res?.headers?.get === 'function' ? res.headers.get('content-length') : null;
    if (clHeader) {
        const cl = Number(clHeader);
        if (Number.isFinite(cl) && cl > maxBytes) {
            try { await res.body?.cancel?.(); } catch {}
            throw new Error(`Response body too large (${cl} bytes > ${maxBytes} byte limit)`);
        }
    }

    if (res?.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const chunks = [];
        let totalBytes = 0;
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                const chunk = value instanceof Uint8Array ? value : Buffer.from(value);
                totalBytes += chunk.byteLength;
                if (totalBytes > maxBytes) {
                    try { await reader.cancel(); } catch {}
                    throw new Error(`Response body exceeded ${maxBytes} byte limit`);
                }
                chunks.push(chunk);
            }
        } finally {
            try { reader.releaseLock?.(); } catch {}
        }
        const combined = Buffer.concat(chunks, totalBytes);
        return new TextDecoder('utf-8').decode(combined);
    }

    if (typeof res?.text === 'function') {
        const text = await res.text();
        if (Buffer.byteLength(text, 'utf8') > maxBytes) {
            throw new Error(`Response body exceeded ${maxBytes} byte limit`);
        }
        return text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
    }

    return '';
}

/**
 * Read and JSON-parse a fetch Response body with a strict byte ceiling (<= maxBytes).
 * Compatible with test mocks that only define `res.json()`.
 */
export async function readBoundedResponseJson(res, maxBytes = MAX_RESPONSE_BYTES) {
    if ((res?.body && typeof res.body.getReader === 'function') || typeof res?.text === 'function') {
        const text = await readBoundedResponseText(res, maxBytes);
        const cleanText = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
        return JSON.parse(cleanText);
    }
    if (typeof res?.json === 'function') {
        const clHeader = typeof res?.headers?.get === 'function' ? res.headers.get('content-length') : null;
        if (clHeader) {
            const cl = Number(clHeader);
            if (Number.isFinite(cl) && cl > maxBytes) {
                throw new Error(`Response body too large (${cl} bytes > ${maxBytes} byte limit)`);
            }
        }
        const parsed = await res.json();
        const serialized = parsed === undefined ? '' : JSON.stringify(parsed);
        if (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
            throw new Error(`Response body exceeded ${maxBytes} byte limit`);
        }
        return parsed;
    }
    const text = await readBoundedResponseText(res, maxBytes);
    const cleanText = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
    return JSON.parse(cleanText);
}

function getOllamaEnvSignature(env = process.env) {
    if (!env || typeof env !== 'object') return '|||';
    return [
        env.OLLAMA_FLEET_URLS || '',
        env.OLLAMA_NODES || '',
        env.OLLAMA_URL || '',
        env.OLLAMA_BASE_URL || ''
    ].map(v => String(v).trim()).join('|');
}

export function validateOllamaConfig(env = process.env) {
    const fleetUrls = env.OLLAMA_FLEET_URLS || env.OLLAMA_NODES;
    if (fleetUrls) {
        const parsed = String(fleetUrls).split(',').map(normalizeEndpointUrl).filter(Boolean);
        if (parsed.length > 0) return parsed;
    }
    const confUrl = env.OLLAMA_URL || env.OLLAMA_BASE_URL;
    if (confUrl !== undefined && confUrl !== null) {
        const normalized = normalizeEndpointUrl(confUrl);
        if (normalized) {
            return [normalized];
        }
    }
    throw new Error(
        '[OllamaQueue] Missing Ollama endpoint configuration: set OLLAMA_URL, OLLAMA_BASE_URL, OLLAMA_FLEET_URLS, or OLLAMA_NODES.'
    );
}

export class PriorityQueue {
    constructor(concurrency, options = {}) {
        this.concurrency = clampConcurrency(concurrency, 3);
        if (options.maxQueueSize !== undefined) {
            const mq = Number(options.maxQueueSize);
            this.maxQueueSize = Number.isFinite(mq) && mq >= 1 ? Math.floor(mq) : 256;
        } else {
            const envMq = Number(process.env.OLLAMA_MAX_QUEUE_SIZE);
            this.maxQueueSize = Number.isFinite(envMq) && envMq >= 1 ? Math.floor(envMq) : 256;
        }
        this.active = 0;
        this.queue = [];
        this._processScheduled = false;
        this._endpointGeneration = 0;
        this._useProcessEnv = !options.env;
        this._env = options.env || process.env;
        this._lastEnvSignature = getOllamaEnvSignature(this._env);
        this.endpoints = this.initEndpoints(options);
        this.rrIndex = 0;
        /** @type {Map<string, { successes: number, failures: number, lastFailAt: number }>} */
        this.stats = new Map();
        this.COOLDOWN_MS = 30_000; // Skip failed endpoints for 30s
        this.ensureStats();
    }

    initEndpoints(options = {}) {
        const env = options.env || this._env || process.env;
        try {
            return validateOllamaConfig(env);
        } catch (err) {
            if (options.strict) {
                throw err;
            }
            return [];
        }
    }

    ensureStats() {
        const activeEndpoints = new Set(this.endpoints);
        for (const key of Array.from(this.stats.keys())) {
            if (activeEndpoints.has(key)) continue;
            let belongsToActive = false;
            for (const ep of activeEndpoints) {
                if (key.startsWith(`${ep}::`)) {
                    belongsToActive = true;
                    break;
                }
            }
            if (!belongsToActive) {
                this.stats.delete(key);
            }
        }
        for (const ep of activeEndpoints) {
            if (!this.stats.has(ep)) {
                this.stats.set(ep, { successes: 0, failures: 0, lastFailAt: 0 });
            }
        }
    }

    syncEndpointsFromEnv() {
        if (this._useProcessEnv) {
            const sig = getOllamaEnvSignature(process.env);
            if (sig !== this._lastEnvSignature) {
                this._lastEnvSignature = sig;
                this._endpointGeneration += 1;
                this.endpoints = this.initEndpoints({ env: process.env });
                if (this.endpoints.length === 0 || this.rrIndex >= this.endpoints.length) {
                    this.rrIndex = 0;
                }
            }
        }
        this.ensureStats();
    }

    getEndpointGeneration() {
        this.syncEndpointsFromEnv();
        return this._endpointGeneration;
    }

    _statKey(endpoint, capability) {
        return capability ? `${endpoint}::${capability}` : endpoint;
    }

    _ensureStatKey(key) {
        let s = this.stats.get(key);
        if (!s) {
            s = { successes: 0, failures: 0, lastFailAt: 0 };
            this.stats.set(key, s);
        }
        return s;
    }

    /**
     * Get the next healthy endpoint not in `excludeSet` (circuit breaker).
     * Returns `null` when no endpoints are configured or ALL eligible endpoints are inside `COOLDOWN_MS`.
     */
    getNextEndpoint(excludeSet = null, options = {}) {
        this.syncEndpointsFromEnv();
        if (this.endpoints.length === 0) {
            return null;
        }
        const capability = options?.capability || null;
        const now = Date.now();
        const len = this.endpoints.length;
        for (let i = 0; i < len; i++) {
            const idx = (this.rrIndex + i) % len;
            const ep = this.endpoints[idx];
            if (excludeSet && excludeSet.has(ep)) continue;
            const key = this._statKey(ep, capability);
            const stat = this.stats.get(key);
            const inCooldown = Boolean(stat && stat.lastFailAt > 0 && (now - stat.lastFailAt) <= this.COOLDOWN_MS);
            if (!inCooldown) {
                this.rrIndex = (idx + 1) % len;
                return ep;
            }
        }
        // Fail fast instead of returning a dead endpoint inside COOLDOWN_MS
        return null;
    }

    recordSuccess(endpoint, capability = null) {
        const s = this._ensureStatKey(this._statKey(endpoint, capability));
        s.successes++;
        s.lastFailAt = 0;
    }

    recordFailure(endpoint, capability = null) {
        const s = this._ensureStatKey(this._statKey(endpoint, capability));
        s.failures++;
        s.lastFailAt = Date.now();
    }

    health() {
        this.syncEndpointsFromEnv();
        const now = Date.now();
        return this.endpoints.map(ep => {
            const s = this.stats.get(ep) || { successes: 0, failures: 0, lastFailAt: 0 };
            const healthy = !(s.lastFailAt > 0 && (now - s.lastFailAt) <= this.COOLDOWN_MS);
            return {
                endpoint: sanitizeUrlForLog(ep),
                successes: s.successes,
                failures: s.failures,
                healthy
            };
        });
    }

    enqueue(taskFn, priority = PRIORITY.MEDIUM, options = {}) {
        return new Promise((resolve, reject) => {
            if (this.queue.length >= this.maxQueueSize) {
                reject(new Error(`[OllamaQueue] Queue capacity exceeded (max ${this.maxQueueSize})`));
                return;
            }
            const taskId = Math.random().toString(36).substring(2, 9);
            const queuedAt = Date.now();
            const safePriority = Number.isFinite(Number(priority)) ? Number(priority) : PRIORITY.MEDIUM;
            if (safePriority <= PRIORITY.HIGH) {
                console.error(`[OllamaQueue] 📥 Enqueued task ${taskId} (Priority: ${safePriority}, Active: ${this.active}, Pending: ${this.queue.length})`);
            }

            this.queue.push({
                taskFn,
                priority: safePriority,
                resolve,
                reject,
                taskId,
                queuedAt,
                capability: options?.capability || null,
                expectedEndpointGeneration: Number.isInteger(options?.expectedEndpointGeneration)
                    ? options.expectedEndpointGeneration
                    : null,
                shouldTripCircuitBreaker: typeof options?.shouldTripCircuitBreaker === 'function'
                    ? options.shouldTripCircuitBreaker
                    : null
            });
            this.queue.sort((a, b) => a.priority - b.priority);
            this.process();
        });
    }

    _scheduleProcess() {
        if (this._processScheduled) return;
        this._processScheduled = true;
        queueMicrotask(() => {
            this._processScheduled = false;
            this.process();
        });
    }

    process() {
        while (this.queue.length > 0) {
            const nextItem = this.queue[0];
            const effectiveConcurrency = nextItem.priority <= PRIORITY.HIGH ? this.concurrency + 1 : this.concurrency;
            if (this.active >= effectiveConcurrency) return;
            this.active++;
            const item = this.queue.shift();
            this._runItem(item);
        }
    }

    async _runItem(item) {
        try {
            if (item.priority <= PRIORITY.HIGH) {
                console.error(`[OllamaQueue] 🚀 Starting task ${item.taskId} (Priority: ${item.priority}, Wait time: ${Date.now() - item.queuedAt}ms)`);
            }

            this.syncEndpointsFromEnv();
            if (item.expectedEndpointGeneration !== null && this._endpointGeneration !== item.expectedEndpointGeneration) {
                item.reject(new Error('[OllamaQueue] Endpoint configuration changed while task was queued'));
                return;
            }
            if (this.endpoints.length === 0) {
                try {
                    const env = this._useProcessEnv ? process.env : this._env;
                    this.endpoints = validateOllamaConfig(env);
                    this.ensureStats();
                } catch (cfgErr) {
                    item.reject(cfgErr);
                    return;
                }
            }

            const attemptedEndpoints = new Set();
            const maxAttempts = this.endpoints.length;
            let attempts = 0;
            let success = false;
            let lastErr = null;
            let hasAttemptError = false;

            while (attempts < maxAttempts && !success) {
                this.syncEndpointsFromEnv();
                if (item.expectedEndpointGeneration !== null && this._endpointGeneration !== item.expectedEndpointGeneration) {
                    lastErr = new Error('Endpoint configuration changed while task was queued');
                    hasAttemptError = true;
                    break;
                }
                const endpoint = this.getNextEndpoint(attemptedEndpoints, { capability: item.capability });
                if (!endpoint) {
                    if (!hasAttemptError && !lastErr) {
                        lastErr = new Error('All configured endpoints are currently in cooldown');
                    }
                    break;
                }
                attemptedEndpoints.add(endpoint);
                try {
                    if (hasUrlCredentials(endpoint)) {
                        throw new Error(`Refusing endpoint URL with embedded credentials: ${sanitizeUrlForLog(endpoint)}`);
                    }
                    const result = await item.taskFn(endpoint);
                    this.recordSuccess(endpoint, item.capability);
                    item.resolve(result);
                    success = true;
                } catch (err) {
                    const errMsg = formatErrorMessage(err);
                    let shouldTrip = true;
                    if (item.shouldTripCircuitBreaker) {
                        try {
                            shouldTrip = Boolean(await item.shouldTripCircuitBreaker(err));
                        } catch (predErr) {
                            console.warn(`[OllamaQueue] shouldTripCircuitBreaker predicate failed: ${formatErrorMessage(predErr)}`);
                            shouldTrip = true;
                        }
                    }
                    if (shouldTrip) {
                        this.recordFailure(endpoint, item.capability);
                    }
                    const stat = this.stats.get(this._statKey(endpoint, item.capability));
                    if (!stat || stat.failures <= 3) {
                        console.warn(`[OllamaQueue] Endpoint ${sanitizeUrlForLog(endpoint)} failed: ${errMsg}. Retrying...`);
                    }
                    lastErr = err;
                    hasAttemptError = true;
                    attempts++;
                }
            }

            if (!success) {
                const lastMsg = hasAttemptError || (lastErr !== null && lastErr !== undefined)
                    ? formatErrorMessage(lastErr)
                    : 'no healthy endpoints';
                item.reject(new Error(`[OllamaQueue] All fleet nodes failed. Last error: ${lastMsg}`));
            }

            if (item.priority <= PRIORITY.HIGH) {
                console.error(`[OllamaQueue] ✅ Completed task ${item.taskId} (Success: ${success}, Total time: ${Date.now() - item.queuedAt}ms)`);
            }
        } catch (unexpectedErr) {
            item.reject(new Error(`[OllamaQueue] Internal queue error: ${formatErrorMessage(unexpectedErr)}`));
        } finally {
            this.active--;
            if (this.queue.length > 0) {
                this._scheduleProcess();
            }
        }
    }
}

export const ollamaQueue = new PriorityQueue(process.env.OLLAMA_MAX_CONCURRENCY);
