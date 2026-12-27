/**
 * @module llm-tags
 * Shared LLM-based tag generation for episodic memory (v1) and Company Brain (v2).
 * Extracted from generateTags (memory-engine) and generateOntologyTags (v2-engine)
 * to eliminate ARCH/01 duplication.
 */

import { ollamaQueue, PRIORITY, isOllamaEnvConfigured } from './embedding-helper.js';
import {
    clampTimeoutMs,
    formatErrorMessage,
    isOpenRouterUrl,
    normalizeEndpointUrl,
    readBoundedResponseJson
} from './llm-queue.js';
import { chat } from './llm.js';
import { sliceUtf16Safe } from './text-utils.js';

const MAX_TAG_INPUT_CHARS = 2000;
const MAX_TAG_PROMPT_CHARS = 4000;
const DEFAULT_MAX_TAGS = 5;
const FALLBACK_WARN_INTERVAL_MS = 60_000;

const _tagStats = {
    llmSuccess: 0,
    heuristicFallback: 0,
    lastError: null,
    lastWarnAt: 0
};

/**
 * Return lightweight telemetry for LLM tag extraction vs heuristic fallback.
 */
export function getTagFallbackStats() {
    return { ..._tagStats };
}

function _recordTagFallback(reason) {
    _tagStats.heuristicFallback += 1;
    _tagStats.lastError = reason ? sliceUtf16Safe(String(reason), 200) : null;
    const now = Date.now();
    if (now - _tagStats.lastWarnAt >= FALLBACK_WARN_INTERVAL_MS) {
        _tagStats.lastWarnAt = now;
        console.warn(`[llm-tags] Falling back to heuristic tags (count=${_tagStats.heuristicFallback}): ${_tagStats.lastError || 'unavailable'}`);
    }
}

function _normalizeAndCapTags(rawTags, maxTags = DEFAULT_MAX_TAGS, lowercase = false) {
    const limit = Number(maxTags);
    if (!Number.isFinite(limit)) return [];
    const cap = Math.floor(limit);
    if (cap < 1) return [];
    const out = [];
    const seen = new Set();
    for (const raw of rawTags) {
        if (typeof raw !== 'string') continue;
        const cleaned = raw.trim();
        if (!cleaned) continue;
        const formatted = lowercase ? cleaned.toLowerCase() : cleaned;
        const key = formatted.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(formatted);
        if (out.length >= cap) break;
    }
    return out;
}

/**
 * Deterministic heuristic fallback keyword extractor when no LLM (Ollama/OpenRouter) is available.
 * Extracts code identifiers, capitalized acronyms, and significant technical terms.
 * @param {string} text - The input text content.
 * @param {number} [maxTags=5] - Maximum tags to return.
 * @returns {string[]} Array of extracted tags.
 */
export function extractHeuristicTags(text, maxTags = DEFAULT_MAX_TAGS) {
    if (!text || typeof text !== 'string') return [];
    const limit = Number(maxTags);
    if (!Number.isFinite(limit)) return [];
    const cap = Math.floor(limit);
    if (cap < 1) return [];

    const stopWords = new Set([
        'the', 'and', 'for', 'that', 'this', 'with', 'from', 'have', 'were', 'been',
        'what', 'when', 'where', 'which', 'will', 'would', 'there', 'their', 'about',
        'into', 'some', 'could', 'them', 'other', 'than', 'then', 'also', 'only',
        'just', 'more', 'should', 'each', 'make', 'made', 'like', 'time', 'user',
        'very', 'after', 'before', 'must', 'need', 'using', 'used', 'does', 'done',
        'true', 'false', 'null', 'undefined', 'http', 'https', 'file'
    ]);

    const tags = new Set();

    // 1. Code identifiers: camelCase, PascalCase, snake_case, kebab-case (min 3 chars)
    const codeMatches = text.match(/\b([a-z]+[A-Z][a-zA-Z0-9]*|[A-Z][a-z0-9]+[A-Z][a-zA-Z0-9]*|[a-z0-9]+_[a-z0-9_]+|[a-z0-9]+-[a-z0-9-]+)\b/g);
    if (codeMatches) {
        for (const m of codeMatches) {
            const clean = m.toLowerCase();
            if (clean.length >= 3 && !stopWords.has(clean)) {
                tags.add(clean);
                if (tags.size >= cap) return Array.from(tags);
            }
        }
    }

    // 2. Technical acronyms / capitalized tokens (e.g. JWT, SQL, MCP, API, DAG, RRF)
    const acronymMatches = text.match(/\b[A-Z]{2,6}\b/g);
    if (acronymMatches) {
        for (const m of acronymMatches) {
            const clean = m.toLowerCase();
            if (!stopWords.has(clean)) {
                tags.add(clean);
                if (tags.size >= cap) return Array.from(tags);
            }
        }
    }

    // 3. Significant technical words (4+ chars, not in stopWords)
    const words = text.toLowerCase().match(/\b[a-z]{4,}\b/g);
    if (words) {
        for (const w of words) {
            if (!stopWords.has(w)) {
                tags.add(w);
                if (tags.size >= cap) return Array.from(tags);
            }
        }
    }

    return Array.from(tags);
}

/**
 * Generates semantic tags from text content using a local LLM via the shared Ollama queue,
 * OpenRouter/custom completions, or deterministic heuristic fallback.
 * @param {string} text - The text content to tag.
 * @param {object} [options]
 * @param {string} [options.prompt] - Custom prompt override. Defaults to a generic keyword extraction prompt.
 * @param {boolean} [options.lowercase=false] - Normalize tags to lowercase.
 * @param {boolean} [options.asJson=false] - Return JSON.stringify(tags) instead of a raw array.
 * @param {number} [options.maxTags=5] - Maximum deduplicated tags to return.
 * @returns {Promise<string[]|string|null>} Array of tags (or JSON string if asJson), or null on failure.
 */
export async function generateTagsFromLLM(text, options = {}) {
    const {
        lowercase = false,
        asJson = false,
        maxTags = DEFAULT_MAX_TAGS
    } = options;
    const limit = Number(maxTags);
    if (!Number.isFinite(limit) || Math.floor(limit) < 1) {
        return null;
    }
    const boundedText = sliceUtf16Safe(text, MAX_TAG_INPUT_CHARS);
    const prompt = typeof options.prompt === 'string'
        ? sliceUtf16Safe(options.prompt, MAX_TAG_PROMPT_CHARS)
        : `Extract 3 to 5 concise keywords or tags from the following text. Respond ONLY with a comma-separated list of tags, nothing else.\n\nText: "${boundedText}"`;

    let lastProviderError = null;
    const fallback = (reason = null, shouldRecord = false) => {
        if (shouldRecord || lastProviderError) {
            _recordTagFallback(reason || lastProviderError);
        }
        const rawFallback = extractHeuristicTags(boundedText, maxTags);
        const finalTags = _normalizeAndCapTags(rawFallback, maxTags, lowercase);
        if (finalTags.length > 0) {
            return asJson ? JSON.stringify(finalTags) : finalTags;
        }
        return null;
    };

    // Unconditional mock/offline short-circuit (mirrors embedding-helper.js)
    if (process.env.MOCK_EMBEDDINGS === '1' || process.env.KRUSCH_FORCE_REAL_OFFLINE === '1') {
        return fallback();
    }

    const openrouterKey = (typeof process.env.OPENROUTER_API_KEY === 'string' && process.env.OPENROUTER_API_KEY.trim())
        ? process.env.OPENROUTER_API_KEY.trim()
        : null;
    const completionUrl = (typeof process.env.COMPLETION_URL === 'string' && process.env.COMPLETION_URL.trim())
        ? process.env.COMPLETION_URL.trim()
        : null;

    if (completionUrl || openrouterKey) {
        try {
            const resolvedApiUrl = completionUrl
                || (openrouterKey ? 'https://openrouter.ai/api/v1/chat/completions' : null)
                || (process.env.OLLAMA_URL
                    ? `${normalizeEndpointUrl(process.env.OLLAMA_URL)}/v1/chat/completions`
                    : 'http://localhost:11434/v1/chat/completions');
            const targetIsOpenRouter = isOpenRouterUrl(resolvedApiUrl);
            const rawTagModel = process.env.TAG_MODEL;
            const tagModel = (targetIsOpenRouter && (!rawTagModel || !rawTagModel.includes('/')))
                ? 'meta-llama/llama-3.2-3b-instruct'
                : (rawTagModel || 'qwen2.5-coder:7b');
            const responseText = await chat(
                'You are a helpful assistant that extracts keywords/tags from text.',
                prompt,
                { model: tagModel }
            );
            if (typeof responseText === 'string' && responseText.trim()) {
                const tags = _normalizeAndCapTags(responseText.split(','), maxTags, lowercase);
                if (tags.length > 0) {
                    _tagStats.llmSuccess += 1;
                    return asJson ? JSON.stringify(tags) : tags;
                }
            }
            lastProviderError = 'empty custom completion tag response';
        } catch (err) {
            lastProviderError = `custom completion error: ${formatErrorMessage(err)}`;
        }
    }

    // Headless / CI fast bypass when no custom endpoint or OpenRouter key is configured
    if (!completionUrl && !openrouterKey && (process.env.CI || process.env.NODE_ENV === 'test')) {
        return fallback();
    }

    if (!isOllamaEnvConfigured(process.env)) {
        return fallback();
    }

    try {
        const timeoutMs = clampTimeoutMs(process.env.LLM_TIMEOUT_MS, 10_000, 100, 120_000);
        const tags = await ollamaQueue.enqueue(
            async (endpoint) => {
                const controller = new AbortController();
                const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
                try {
                    const url = `${normalizeEndpointUrl(endpoint)}/api/generate`;
                    const res = await fetch(url, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            model: process.env.TAG_MODEL || 'qwen2.5-coder:7b',
                            prompt,
                            stream: false,
                            keep_alive: -1
                        }),
                        signal: controller.signal
                    });

                    if (!res.ok) {
                        if (typeof res.body?.cancel === 'function') {
                            try { await res.body.cancel(); } catch {}
                        }
                        const httpErr = new Error(`Status ${res.status}`);
                        httpErr.status = res.status;
                        throw httpErr;
                    }

                    const data = await readBoundedResponseJson(res);
                    if (typeof data?.response !== 'string') {
                        throw new Error('Malformed Ollama tag response (missing string response field)');
                    }
                    return _normalizeAndCapTags(data.response.split(','), maxTags, lowercase);
                } finally {
                    clearTimeout(timeoutId);
                }
            },
            PRIORITY.MEDIUM,
            {
                // Separate cooldown key & skip tripping circuit breaker on HTTP 404 (missing TAG_MODEL)
                capability: 'tag',
                shouldTripCircuitBreaker: (err) => err?.status !== 404
            }
        );

        if (tags && tags.length > 0) {
            _tagStats.llmSuccess += 1;
            return asJson ? JSON.stringify(tags) : tags;
        }
        return fallback('empty tag response', true);
    } catch (err) {
        return fallback(formatErrorMessage(err), true);
    }
}
