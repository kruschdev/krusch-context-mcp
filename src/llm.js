import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    clampTimeoutMs,
    formatErrorMessage,
    hasUrlCredentials,
    isOpenRouterUrl,
    normalizeEndpointUrl,
    readBoundedResponseJson,
    readBoundedResponseText,
    sanitizeUrlForLog
} from './llm-queue.js';
import { loadWorkspaceEnv, sliceUtf16Safe } from './text-utils.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
loadWorkspaceEnv(path.resolve(__dirname, '..'));

const MAX_ERROR_EXCERPT_CHARS = 300;

/**
 * Standard OpenAI-compatible client chat helper (standalone for public context MCP)
 */
export async function chat(systemPrompt, userPrompt, config = {}) {
    const openrouterKey = (typeof process.env.OPENROUTER_API_KEY === 'string' && process.env.OPENROUTER_API_KEY.trim())
        ? process.env.OPENROUTER_API_KEY.trim()
        : null;
    const rawCompletionUrl = (typeof process.env.COMPLETION_URL === 'string' && process.env.COMPLETION_URL.trim())
        ? process.env.COMPLETION_URL.trim()
        : null;
    const temperature = config.temperature ?? 0.1;
    const maxTokens = config.maxTokens ?? 1000;
    const timeoutMs = clampTimeoutMs(config.timeoutMs ?? process.env.LLM_TIMEOUT_MS, 10_000, 100, 120_000);
    const apiUrl = config.apiUrl
        || rawCompletionUrl
        || (openrouterKey ? 'https://openrouter.ai/api/v1/chat/completions' : null)
        || (process.env.OLLAMA_URL
            ? `${normalizeEndpointUrl(process.env.OLLAMA_URL)}/v1/chat/completions`
            : 'http://localhost:11434/v1/chat/completions');
    const targetIsOpenRouter = isOpenRouterUrl(apiUrl);
    const model = config.model
        || process.env.COMPLETION_MODEL
        || (targetIsOpenRouter ? 'meta-llama/llama-3.2-3b-instruct' : 'qwen2.5-coder:7b');
    const explicitKey = config.apiKey
        || ((typeof process.env.COMPLETION_API_KEY === 'string' && process.env.COMPLETION_API_KEY.trim())
            ? process.env.COMPLETION_API_KEY.trim()
            : null);
    // STRICT: Only fall back to OPENROUTER_API_KEY when target hostname is strictly openrouter.ai / *.openrouter.ai
    const apiKey = explicitKey || (targetIsOpenRouter ? openrouterKey : null);

    const payload = {
        model,
        messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt }
        ],
        temperature,
        max_tokens: maxTokens
    };

    const headers = {
        'Content-Type': 'application/json'
    };

    if (apiKey) {
        headers['Authorization'] = `Bearer ${apiKey}`;
    }
    if (targetIsOpenRouter) {
        headers['HTTP-Referer'] = 'https://github.com/kruschdev/krusch-context-mcp';
        headers['X-Title'] = 'Krusch Context MCP';
    }

    if (hasUrlCredentials(apiUrl)) {
        throw new Error(`Refusing completion endpoint URL with embedded credentials: ${sanitizeUrlForLog(apiUrl)}`);
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetch(apiUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
            signal: controller.signal
        });

        if (!response.ok) {
            const errText = await readBoundedResponseText(response);
            throw new Error(`HTTP error ${response.status} from ${sanitizeUrlForLog(apiUrl)}: ${sliceUtf16Safe(errText, MAX_ERROR_EXCERPT_CHARS)}`);
        }

        const data = await readBoundedResponseJson(response);
        const content = data?.choices?.[0]?.message?.content;
        if (typeof content === 'string') {
            return content;
        }
        throw new Error('Invalid response format from completion endpoint.');
    } catch (err) {
        const sanitized = new Error(formatErrorMessage(err));
        if (err && typeof err === 'object' && typeof err.name === 'string') {
            sanitized.name = err.name;
        }
        throw sanitized;
    } finally {
        clearTimeout(timeoutId);
    }
}
