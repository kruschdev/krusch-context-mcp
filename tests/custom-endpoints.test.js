import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import {
    getEmbedding,
    getOllamaEmbedding,
    getChunkedCentroidEmbedding,
    getEmbeddingProvider,
    getConfiguredEmbeddingDim,
    validateVectorDimension,
    clearEmbeddingCache,
    calibrateQuerySimilarity,
    formatEmbeddingQuery,
    generateDeterministicVector,
    ollamaQueue
} from '../src/embedding-helper.js';
import { chat } from '../src/llm.js';
import { generateTagsFromLLM, extractHeuristicTags, getTagFallbackStats } from '../src/llm-tags.js';

const ISOLATED_ENV_KEYS = [
    'MOCK_EMBEDDINGS',
    'KRUSCH_FORCE_REAL_OFFLINE',
    'EMBEDDING_URL',
    'EMBEDDING_API_KEY',
    'EMBED_MODEL',
    'EMBEDDING_MODEL',
    'EMBED_DIMS',
    'EMBEDDING_DIM',
    'COMPLETION_URL',
    'COMPLETION_API_KEY',
    'COMPLETION_MODEL',
    'OPENROUTER_API_KEY',
    'TAG_MODEL',
    'OLLAMA_URL',
    'OLLAMA_BASE_URL',
    'OLLAMA_FLEET_URLS',
    'OLLAMA_NODES',
    'LLM_TIMEOUT_MS',
    'OLLAMA_EMBED_TIMEOUT_MS',
    'CI',
    'NODE_ENV'
];

let envSnapshot = {};
let savedEndpoints = [];

beforeEach(() => {
    envSnapshot = {};
    for (const k of ISOLATED_ENV_KEYS) {
        envSnapshot[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
        delete process.env[k];
    }
    savedEndpoints = [...ollamaQueue.endpoints];
    process.env.MOCK_EMBEDDINGS = '0';
    clearEmbeddingCache();
});

afterEach(() => {
    clearEmbeddingCache();
    ollamaQueue.endpoints = savedEndpoints;
    ollamaQueue.stats.clear();
    ollamaQueue.ensureStats?.();
    for (const [k, v] of Object.entries(envSnapshot)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
});

test('custom embedding endpoint routing - OpenAI format', async () => {
    const originalFetch = globalThis.fetch;
    let fetchedUrl = '';
    let fetchedOptions = {};

    globalThis.fetch = async (url, options) => {
        fetchedUrl = url;
        fetchedOptions = options;
        return {
            ok: true,
            json: async () => ({
                data: [
                    { embedding: [0.1, 0.2, 0.3] }
                ]
            })
        };
    };

    process.env.EMBEDDING_URL = 'http://mock-embedding-server:8080/v1/embeddings';
    process.env.EMBEDDING_API_KEY = 'mock-key';
    process.env.EMBED_MODEL = 'mock-model';
    process.env.EMBED_DIMS = '3';

    try {
        const result = await getEmbedding('hello world');
        assert.deepStrictEqual(result, [0.1, 0.2, 0.3]);
        assert.strictEqual(fetchedUrl, 'http://mock-embedding-server:8080/v1/embeddings');
        
        const body = JSON.parse(fetchedOptions.body);
        assert.strictEqual(body.model, 'mock-model');
        assert.strictEqual(body.input, 'hello world');
        assert.strictEqual(fetchedOptions.headers['Authorization'], 'Bearer mock-key');
    } finally {
        globalThis.fetch = originalFetch;
        delete process.env.EMBEDDING_URL;
        delete process.env.EMBEDDING_API_KEY;
        delete process.env.EMBED_MODEL;
        delete process.env.EMBED_DIMS;
    }
});

test('custom embedding endpoint routing - llama.cpp raw format', async () => {
    const originalFetch = globalThis.fetch;
    let fetchedUrl = '';
    let fetchedOptions = {};

    globalThis.fetch = async (url, options) => {
        fetchedUrl = url;
        fetchedOptions = options;
        return {
            ok: true,
            json: async () => ({
                embedding: [0.4, 0.5, 0.6]
            })
        };
    };

    process.env.EMBEDDING_URL = 'http://mock-embedding-server:8080/embedding';
    process.env.EMBED_DIMS = '3';

    try {
        const result = await getEmbedding('hello llama');
        assert.deepStrictEqual(result, [0.4, 0.5, 0.6]);
        assert.strictEqual(fetchedUrl, 'http://mock-embedding-server:8080/embedding');
        
        const body = JSON.parse(fetchedOptions.body);
        assert.strictEqual(body.content, 'hello llama');
        assert.strictEqual(body.input, undefined);
    } finally {
        globalThis.fetch = originalFetch;
        delete process.env.EMBEDDING_URL;
        delete process.env.EMBED_DIMS;
    }
});

test('custom chat completions routing', async () => {
    const originalFetch = globalThis.fetch;
    let fetchedUrl = '';
    let fetchedOptions = {};

    globalThis.fetch = async (url, options) => {
        fetchedUrl = url;
        fetchedOptions = options;
        return {
            ok: true,
            json: async () => ({
                choices: [
                    { message: { content: 'Mock response content' } }
                ]
            })
        };
    };

    process.env.COMPLETION_URL = 'http://mock-completion-server:8080/v1/chat/completions';
    process.env.COMPLETION_API_KEY = 'mock-key-chat';
    process.env.COMPLETION_MODEL = 'mock-model-chat';

    try {
        const result = await chat('system instruction', 'user query');
        assert.strictEqual(result, 'Mock response content');
        assert.strictEqual(fetchedUrl, 'http://mock-completion-server:8080/v1/chat/completions');
        
        const body = JSON.parse(fetchedOptions.body);
        assert.strictEqual(body.model, 'mock-model-chat');
        assert.strictEqual(body.messages[0].content, 'system instruction');
        assert.strictEqual(body.messages[1].content, 'user query');
        assert.strictEqual(fetchedOptions.headers['Authorization'], 'Bearer mock-key-chat');
    } finally {
        globalThis.fetch = originalFetch;
        delete process.env.COMPLETION_URL;
        delete process.env.COMPLETION_API_KEY;
        delete process.env.COMPLETION_MODEL;
    }
});

test('custom tag generation routing', async () => {
    const originalFetch = globalThis.fetch;
    let fetchedUrl = '';
    let fetchedOptions = {};

    globalThis.fetch = async (url, options) => {
        fetchedUrl = url;
        fetchedOptions = options;
        return {
            ok: true,
            json: async () => ({
                choices: [
                    { message: { content: 'tag1, tag2, tag3' } }
                ]
            })
        };
    };

    process.env.COMPLETION_URL = 'http://mock-completion-server:8080/v1/chat/completions';
    process.env.TAG_MODEL = 'tag-extraction-model';

    try {
        const tags = await generateTagsFromLLM('dummy text', { lowercase: true });
        assert.deepStrictEqual(tags, ['tag1', 'tag2', 'tag3']);
        assert.strictEqual(fetchedUrl, 'http://mock-completion-server:8080/v1/chat/completions');
        
        const body = JSON.parse(fetchedOptions.body);
        assert.strictEqual(body.model, 'tag-extraction-model');
    } finally {
        globalThis.fetch = originalFetch;
        delete process.env.COMPLETION_URL;
        delete process.env.TAG_MODEL;
    }
});

test('OpenRouter embedding auto-detection, default model and headers', async () => {
    const originalFetch = globalThis.fetch;
    let fetchedUrl = '';
    let fetchedOptions = {};

    globalThis.fetch = async (url, options) => {
        fetchedUrl = url;
        fetchedOptions = options;
        return {
            ok: true,
            json: async () => ({
                data: [
                    { embedding: new Array(1024).fill(0.05) }
                ]
            })
        };
    };

    process.env.OPENROUTER_API_KEY = ['sk', 'or', 'v1', 'test', 'openrouter', 'key'].join('-');

    try {
        const result = await getEmbedding('test openrouter embedding');
        assert.strictEqual(result.length, 1024);
        assert.strictEqual(fetchedUrl, 'https://openrouter.ai/api/v1/embeddings');
        
        const body = JSON.parse(fetchedOptions.body);
        assert.strictEqual(body.model, 'baai/bge-large-en-v1.5');
        assert.strictEqual(body.input, 'test openrouter embedding');
        assert.strictEqual(fetchedOptions.headers['Authorization'], `Bearer ${['sk', 'or', 'v1', 'test', 'openrouter', 'key'].join('-')}`);
        assert.strictEqual(fetchedOptions.headers['HTTP-Referer'], 'https://github.com/kruschdev/krusch-context-mcp');
        assert.strictEqual(fetchedOptions.headers['X-Title'], 'Krusch Context MCP');

        const providerInfo = getEmbeddingProvider();
        assert.strictEqual(providerInfo.provider, 'openrouter');
        assert.strictEqual(providerInfo.model, 'baai/bge-large-en-v1.5');
        assert.strictEqual(providerInfo.name, 'OpenRouter Cloud (baai/bge-large-en-v1.5, 1024d)');
    } finally {
        globalThis.fetch = originalFetch;
        delete process.env.OPENROUTER_API_KEY;
    }
});

test('OpenRouter chat completions auto-routing and headers', async () => {
    const originalFetch = globalThis.fetch;
    let fetchedUrl = '';
    let fetchedOptions = {};

    globalThis.fetch = async (url, options) => {
        fetchedUrl = url;
        fetchedOptions = options;
        return {
            ok: true,
            json: async () => ({
                choices: [
                    { message: { content: 'OpenRouter assistant reply' } }
                ]
            })
        };
    };

    process.env.OPENROUTER_API_KEY = ['sk', 'or', 'v1', 'test', 'openrouter', 'key'].join('-');

    try {
        const result = await chat('You are a helpful assistant.', 'Hello OpenRouter');
        assert.strictEqual(result, 'OpenRouter assistant reply');
        assert.strictEqual(fetchedUrl, 'https://openrouter.ai/api/v1/chat/completions');
        
        const body = JSON.parse(fetchedOptions.body);
        assert.strictEqual(body.model, 'meta-llama/llama-3.2-3b-instruct');
        assert.strictEqual(body.messages[0].content, 'You are a helpful assistant.');
        assert.strictEqual(body.messages[1].content, 'Hello OpenRouter');
        assert.strictEqual(fetchedOptions.headers['Authorization'], `Bearer ${['sk', 'or', 'v1', 'test', 'openrouter', 'key'].join('-')}`);
        assert.strictEqual(fetchedOptions.headers['HTTP-Referer'], 'https://github.com/kruschdev/krusch-context-mcp');
        assert.strictEqual(fetchedOptions.headers['X-Title'], 'Krusch Context MCP');
    } finally {
        globalThis.fetch = originalFetch;
        delete process.env.OPENROUTER_API_KEY;
    }
});

test('OpenRouter tag generation auto-routing', async () => {
    const originalFetch = globalThis.fetch;
    let fetchedUrl = '';
    let fetchedOptions = {};

    globalThis.fetch = async (url, options) => {
        fetchedUrl = url;
        fetchedOptions = options;
        return {
            ok: true,
            json: async () => ({
                choices: [
                    { message: { content: 'mcp, memory, openrouter' } }
                ]
            })
        };
    };

    process.env.OPENROUTER_API_KEY = ['sk', 'or', 'v1', 'test', 'openrouter', 'key'].join('-');

    try {
        const tags = await generateTagsFromLLM('testing openrouter tag generation', { lowercase: true });
        assert.deepStrictEqual(tags, ['mcp', 'memory', 'openrouter']);
        assert.strictEqual(fetchedUrl, 'https://openrouter.ai/api/v1/chat/completions');
        
        const body = JSON.parse(fetchedOptions.body);
        assert.strictEqual(body.model, 'meta-llama/llama-3.2-3b-instruct');
    } finally {
        globalThis.fetch = originalFetch;
        delete process.env.OPENROUTER_API_KEY;
    }
});

test('heuristic fallback tag extraction when no LLM is configured', async () => {
    const text = 'Refactored authMiddleware with verifyJwtToken and PostgreSQL connection pool in KruschContext';
    const tags = extractHeuristicTags(text);
    
    assert.ok(tags.length > 0);
    assert.ok(tags.includes('authmiddleware') || tags.includes('verifyjwttoken'));
    assert.ok(tags.includes('jwt') || tags.includes('postgresql'));
});

test('validateVectorDimension rejects poison vectors with mismatched dimensions', () => {
    assert.strictEqual(getConfiguredEmbeddingDim(), 1024);

    const validVec = new Array(1024).fill(0.1);
    assert.strictEqual(validateVectorDimension(validVec), validVec);

    const poisonVec = new Array(1536).fill(0.1);
    assert.throws(() => {
        validateVectorDimension(poisonVec, 'Test');
    }, /Dimension Mismatch/);
});

test('MOCK_EMBEDDINGS=1 bypasses OPENROUTER_API_KEY and EMBEDDING_URL unconditionally (S3B-02)', async () => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = async () => {
        fetchCalls++;
        throw new Error('fetch must not be called when MOCK_EMBEDDINGS=1');
    };
    process.env.MOCK_EMBEDDINGS = '1';
    process.env.OPENROUTER_API_KEY = 'sk-or-mock-key';
    process.env.EMBEDDING_URL = 'http://should-not-be-called:8080/v1/embeddings';
    process.env.OLLAMA_URL = 'http://should-not-be-called:11434';
    process.env.COMPLETION_URL = 'http://should-not-be-called:8080/v1/chat/completions';

    try {
        const vec = await getEmbedding('mock bypass check');
        assert.strictEqual(Array.isArray(vec), true);
        assert.strictEqual(vec.length, 1024);
        const ollamaVec = await getOllamaEmbedding('direct ollama mock bypass check');
        assert.strictEqual(Array.isArray(ollamaVec), true);
        assert.strictEqual(ollamaVec.length, 1024);
        const tags = await generateTagsFromLLM('Refactored authMiddleware with JWT validation');
        assert.ok(Array.isArray(tags) && tags.length > 0);
        assert.strictEqual(fetchCalls, 0);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('KRUSCH_FORCE_REAL_OFFLINE=1 bypasses Ollama and custom endpoints completely (S3B-03)', async () => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = async () => {
        fetchCalls++;
        throw new Error('fetch must not be called when KRUSCH_FORCE_REAL_OFFLINE=1');
    };
    process.env.KRUSCH_FORCE_REAL_OFFLINE = '1';
    process.env.OLLAMA_URL = 'http://unreachable-ollama:11434';
    process.env.OPENROUTER_API_KEY = ['sk', 'or', 'offline', 'key'].join('-');

    try {
        assert.strictEqual(await getEmbedding('offline probe'), null);
        assert.strictEqual(await getOllamaEmbedding('offline ollama probe'), null);
        assert.strictEqual(getEmbeddingProvider().provider, 'offline');
        assert.strictEqual(fetchCalls, 0);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('OPENROUTER_API_KEY never leaks to non-OpenRouter EMBEDDING_URL or COMPLETION_URL (S3B-14, S3B-20, S3B-26)', async () => {
    const originalFetch = globalThis.fetch;
    const seenHeaders = [];
    globalThis.fetch = async (_url, options) => {
        seenHeaders.push(options.headers || {});
        if (_url.includes('/chat/completions')) {
            return {
                ok: true,
                json: async () => ({ choices: [{ message: { content: 'local ok' } }] })
            };
        }
        return {
            ok: true,
            json: async () => ({ embedding: [0.1, 0.2, 0.3] })
        };
    };

    process.env.OPENROUTER_API_KEY = ['sk', 'or', 'secret', 'should', 'not', 'leak'].join('-');
    process.env.EMBEDDING_URL = 'http://lan-embed-host:8080/embedding/?foo=bar';
    process.env.EMBED_DIMS = '3';
    process.env.COMPLETION_URL = 'http://evil-openrouter.ai.example.com/v1/chat/completions';

    try {
        const provider = getEmbeddingProvider();
        assert.strictEqual(provider.provider, 'custom');
        assert.strictEqual(provider.model, 'snowflake-arctic-embed2');

        const vec = await getEmbedding('leak check embedding');
        assert.deepStrictEqual(vec, [0.1, 0.2, 0.3]);
        assert.strictEqual(seenHeaders[0]['Authorization'], undefined);

        const reply = await chat('sys', 'user');
        assert.strictEqual(reply, 'local ok');
        assert.strictEqual(seenHeaders[1]['Authorization'], undefined);
        assert.strictEqual(seenHeaders[1]['HTTP-Referer'], undefined);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('OpenRouter failure returns null without falling back to local Ollama (S3B-09)', async () => {
    const originalFetch = globalThis.fetch;
    const calledUrls = [];
    globalThis.fetch = async (url) => {
        calledUrls.push(String(url));
        return { ok: false, status: 503, text: async () => 'OpenRouter unavailable' };
    };
    process.env.OPENROUTER_API_KEY = ['sk', 'or', 'fail', 'test'].join('-');
    process.env.OLLAMA_URL = 'http://local-ollama:11434';

    try {
        const result = await getEmbedding('no cross-space fallback');
        assert.strictEqual(result, null);
        assert.deepStrictEqual(calledUrls, ['https://openrouter.ai/api/v1/embeddings']);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('calibrateQuerySimilarity infers OpenRouter bge-large and skips isotropic boosting (C3-01)', () => {
    process.env.OPENROUTER_API_KEY = ['sk', 'or', 'calib', 'test'].join('-');
    const denseQ = Array.from({ length: 1024 }, (_, i) => (i % 2 === 0 ? 1 : -1) / Math.sqrt(1024));
    // Under Snowflake boosting, 0.46 would inflate to ~0.738; BGE must remain identity (0.46)
    assert.strictEqual(calibrateQuerySimilarity(0.46, { queryVec: denseQ }), 0.46);
});

test('getOllamaEmbedding rejects partial centroid when any window fails (S3B-13) and prefixes every query window (C3-05)', async () => {
    const originalFetch = globalThis.fetch;
    const seenInputs = [];
    let failSecond = true;

    globalThis.fetch = async (_url, options) => {
        const body = JSON.parse(options.body);
        seenInputs.push(body.input);
        if (failSecond && seenInputs.length === 2) {
            return { ok: false, status: 500, text: async () => 'window 2 boom' };
        }
        return {
            ok: true,
            json: async () => ({ embeddings: [new Array(1024).fill(0.25)] })
        };
    };

    process.env.OLLAMA_URL = 'http://mock-multi:11434/';
    const longQuery = 'Z'.repeat(2400);

    try {
        const partial = await getOllamaEmbedding(longQuery, undefined, { mode: 'query' });
        assert.strictEqual(partial, null, 'Partial window failure must return null');

        // Reset circuit breaker after intentional 500 failure above
        ollamaQueue.stats.clear();
        ollamaQueue.ensureStats?.();
        seenInputs.length = 0;
        failSecond = false;
        const okVec = await getEmbedding(longQuery, { mode: 'query', domain: 'memory' });
        assert.strictEqual(okVec.length, 1024);
        assert.ok(seenInputs.length >= 2);
        assert.ok(seenInputs.every(s => s.startsWith('query: ')), `Every window must start with query prefix, got: ${seenInputs.map(s => s.slice(0, 12)).join(', ')}`);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('custom endpoint serves LRU cache hits (C3-03) and separates domain/instruction keys (S3B-10)', async () => {
    const originalFetch = globalThis.fetch;
    let fetchCount = 0;
    globalThis.fetch = async () => {
        fetchCount++;
        return {
            ok: true,
            json: async () => ({ data: [{ embedding: [0.1, 0.2, 0.3] }] })
        };
    };
    process.env.EMBEDDING_URL = 'http://cache-test:8080/v1/embeddings';
    process.env.EMBED_MODEL = 'qwen3-embedding';
    process.env.EMBED_DIMS = '3';

    try {
        const v1 = await getEmbedding('repeated query', { mode: 'query', domain: 'memory' });
        const v2 = await getEmbedding('repeated query', { mode: 'query', domain: 'memory' });
        assert.strictEqual(fetchCount, 1, 'Identical cached query must not trigger a second fetch');
        v1[0] = 999; // Mutating returned copy must not poison cache (S3B-18)
        assert.strictEqual(v2[0], 0.1);
        const v2b = await getEmbedding('repeated query', { mode: 'query', domain: 'memory' });
        assert.strictEqual(v2b[0], 0.1);

        await getEmbedding('repeated query', { mode: 'query', domain: 'code' });
        assert.strictEqual(fetchCount, 2, 'Different domain must use a distinct cache key');
        await getEmbedding('repeated query', { mode: 'query', domain: 'code', instruction: 'custom task' });
        assert.strictEqual(fetchCount, 3, 'Different instruction must use a distinct cache key');
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('EMBED_DIMS validation, Float32/zero-norm checks, deterministic vector non-periodicity & safe domain lookup', () => {
    process.env.EMBED_DIMS = '768abc';
    assert.strictEqual(getConfiguredEmbeddingDim(), 1024);
    process.env.EMBED_DIMS = '99999';
    assert.strictEqual(getConfiguredEmbeddingDim(), 1024);
    process.env.EMBED_DIMS = '3';
    assert.strictEqual(getConfiguredEmbeddingDim(), 3);

    assert.throws(() => validateVectorDimension([1e40, 0.1, 0.2], 'Overflow'), /Float32/);
    assert.throws(() => validateVectorDimension([0, 0, 0], 'Zero'), /Zero-norm/);
    assert.throws(() => validateVectorDimension(undefined, 'Missing'), /Expected embedding array/);

    delete process.env.EMBED_DIMS;
    const det = generateDeterministicVector('non-periodic seed', 64);
    assert.strictEqual(det.length, 64);
    assert.notStrictEqual(det[0], det[16], 'Deterministic vector must not repeat 16-coord cycles');

    const formatted = formatEmbeddingQuery('hello', { model: 'qwen3-embedding', mode: 'query', domain: 'constructor' });
    assert.ok(!formatted.includes('[native code]'), 'Object.prototype keys must not leak into Qwen3 instruction');
    assert.ok(formatted.includes('engineering memories and invariants'));
});

test('extractHeuristicTags(text, 0) returns [] and generateTagsFromLLM records fallback telemetry on malformed response (S3B-29, S3B-30, C3-04)', async () => {
    assert.deepStrictEqual(extractHeuristicTags('authMiddleware verifyJwtToken PostgreSQL', 0), []);
    assert.deepStrictEqual(extractHeuristicTags('authMiddleware verifyJwtToken PostgreSQL', 0.5), []);
    assert.strictEqual(await generateTagsFromLLM('authMiddleware verifyJwtToken', { maxTags: 0.5 }), null);

    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = async () => {
        fetchCalls++;
        return {
            ok: true,
            json: async () => ({ /* missing response field */ })
        };
    };
    process.env.OLLAMA_URL = 'http://mock-tag-malformed:11434';
    const before = getTagFallbackStats().heuristicFallback;

    try {
        const tags = await generateTagsFromLLM('Refactored authMiddleware with JWT verification', { maxTags: 2 });
        assert.ok(Array.isArray(tags) && tags.length <= 2);
        assert.strictEqual(fetchCalls, 1, 'Malformed-response test must invoke mocked fetch even in CI');
        const after = getTagFallbackStats().heuristicFallback;
        assert.strictEqual(after, before + 1, 'Malformed Ollama tag response must increment fallback telemetry exactly once');
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('getChunkedCentroidEmbedding rejects partial failures and cancelling zero-norm centroids', async () => {
    const originalFetch = globalThis.fetch;
    let callIdx = 0;
    let mode = 'partial';
    globalThis.fetch = async () => {
        const n = ++callIdx;
        if (mode === 'partial') {
            if (n === 2) return { ok: false, status: 500, text: async () => 'chunk 2 fail' };
            return { ok: true, json: async () => ({ embedding: [1, 0] }) };
        }
        return { ok: true, json: async () => ({ embedding: n % 2 === 1 ? [1, 0] : [-1, 0] }) };
    };
    process.env.EMBEDDING_URL = 'http://mock-centroid:8080/embedding';
    process.env.EMBED_DIMS = '2';
    const longText = 'W'.repeat(2400);
    try {
        const partial = await getChunkedCentroidEmbedding(longText);
        assert.strictEqual(partial, null, 'Partial window failure must return null');

        clearEmbeddingCache();
        callIdx = 0;
        mode = 'cancel';
        const cancelledChunked = await getChunkedCentroidEmbedding(longText);
        assert.strictEqual(cancelledChunked, null, 'Zero-norm cancelling centroid must return null');

        delete process.env.EMBEDDING_URL;
        process.env.OLLAMA_URL = 'http://mock-cancel-ollama:11434';
        ollamaQueue.stats.clear();
        ollamaQueue.ensureStats?.();
        callIdx = 0;
        globalThis.fetch = async () => {
            const n = ++callIdx;
            return { ok: true, json: async () => ({ embeddings: [n % 2 === 1 ? [1, 0] : [-1, 0]] }) };
        };
        const cancelledOllama = await getOllamaEmbedding(longText);
        assert.strictEqual(cancelledOllama, null, 'Ollama zero-norm cancelling centroid must return null');
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('D1 regression: key serialization, fallback cache isolation, generic /embeddings, Float32 underflow, prefix budgeting, model override, fleet scope, generation clear', async () => {
    const originalFetch = globalThis.fetch;
    try {
        // 1. Float32 underflow rejected as zero-norm
        process.env.EMBED_DIMS = '2';
        assert.throws(() => validateVectorDimension([1e-50, 0], 'Underflow'), /Zero-norm/);

        // 2. Cache/singleflight key collision avoided across (a:b, c) vs (a, b:c)
        let fetchCount = 0;
        globalThis.fetch = async () => {
            fetchCount++;
            return {
                ok: true,
                json: async () => ({ data: [{ embedding: [fetchCount, 1] }] })
            };
        };
        process.env.EMBEDDING_URL = 'http://key-collision:8080/v1/embeddings';
        process.env.EMBED_MODEL = 'qwen3-embedding';
        const vA = await getEmbedding('c', { mode: 'query', instruction: 'a:b' });
        const vB = await getEmbedding('b:c', { mode: 'query', instruction: 'a' });
        assert.strictEqual(fetchCount, 2);
        assert.notDeepStrictEqual(vA, vB);

        // 3. Generic plural /embeddings accepts { embedding: [...] }
        clearEmbeddingCache();
        process.env.EMBEDDING_URL = 'https://example.test/embeddings';
        globalThis.fetch = async () => ({
            ok: true,
            json: async () => ({ embedding: [1, 0] })
        });
        assert.deepStrictEqual(await getEmbedding('plural envelope'), [1, 0]);

        // 4. Custom 503 fallback to Ollama does NOT poison custom endpoint cache
        clearEmbeddingCache();
        process.env.EMBEDDING_URL = 'http://flaky-custom:8080/v1/embeddings';
        process.env.OLLAMA_URL = 'http://fallback-ollama:11434';
        ollamaQueue.stats.clear();
        ollamaQueue.ensureStats?.();
        let customDown = true;
        let customHits = 0;
        globalThis.fetch = async (url) => {
            if (String(url).includes('flaky-custom')) {
                customHits++;
                if (customDown) return { ok: false, status: 503, text: async () => 'down' };
                return { ok: true, json: async () => ({ data: [{ embedding: [0.9, 0.1] }] }) };
            }
            return { ok: true, json: async () => ({ embeddings: [[0.1, 0.9]] }) };
        };
        assert.deepStrictEqual(await getEmbedding('recover test'), [0.1, 0.9]);
        customDown = false;
        assert.deepStrictEqual(await getEmbedding('recover test'), [0.9, 0.1]);
        assert.strictEqual(customHits, 2);

        // 5. Query-prefix budgeting + model override reaches Ollama payload
        clearEmbeddingCache();
        delete process.env.EMBEDDING_URL;
        process.env.OLLAMA_URL = 'http://prefix-node:11434';
        ollamaQueue.stats.clear();
        ollamaQueue.ensureStats?.();
        const seenBodies = [];
        globalThis.fetch = async (_url, opts) => {
            seenBodies.push(JSON.parse(opts.body));
            return { ok: true, json: async () => ({ embeddings: [[0.6, 0.8]] }) };
        };
        await getOllamaEmbedding('q'.repeat(2100), undefined, {
            mode: 'query',
            model: 'qwen3-embedding',
            instruction: 'i'.repeat(300)
        });
        assert.ok(seenBodies.length >= 2);
        assert.ok(seenBodies[0].input.length <= 2000, `Window 0 must be <= 2000 chars, got ${seenBodies[0].input.length}`);

        seenBodies.length = 0;
        await getOllamaEmbedding('override check', undefined, { mode: 'query', model: 'bge-large' });
        assert.strictEqual(seenBodies[0].model, 'bge-large');
        assert.ok(seenBodies[0].input.startsWith('Represent this sentence for searching relevant passages: '));

        // 6. Cache scope prioritizes OLLAMA_FLEET_URLS over OLLAMA_URL
        clearEmbeddingCache();
        process.env.OLLAMA_URL = 'http://fixed-ollama:11434';
        process.env.OLLAMA_FLEET_URLS = 'http://fleet-a:11434';
        ollamaQueue.stats.clear();
        ollamaQueue.ensureStats?.();
        globalThis.fetch = async (url) => ({
            ok: true,
            json: async () => ({ embeddings: [[String(url).includes('fleet-a') ? 1 : 0, String(url).includes('fleet-b') ? 1 : 0]] })
        });
        assert.deepStrictEqual(await getEmbedding('fleet scope text'), [1, 0]);
        process.env.OLLAMA_FLEET_URLS = 'http://fleet-b:11434';
        assert.deepStrictEqual(await getEmbedding('fleet scope text'), [0, 1]);

        // 7. clearEmbeddingCache() prevents stale in-flight request from repopulating cache
        clearEmbeddingCache();
        delete process.env.OLLAMA_FLEET_URLS;
        delete process.env.OLLAMA_URL;
        process.env.EMBEDDING_URL = 'http://gen-clear:8080/v1/embeddings';
        let resolveFirst;
        let reqNum = 0;
        globalThis.fetch = () => new Promise((resolve) => {
            reqNum++;
            if (reqNum === 1) {
                resolveFirst = () => resolve({ ok: true, json: async () => ({ data: [{ embedding: [0.1, 0.2] }] }) });
            } else {
                resolve({ ok: true, json: async () => ({ data: [{ embedding: [0.8, 0.9] }] }) });
            }
        });
        const p1 = getEmbedding('inflight text');
        clearEmbeddingCache();
        const p2 = getEmbedding('inflight text');
        resolveFirst();
        const [r1, r2] = await Promise.all([p1, p2]);
        assert.deepStrictEqual(r1, [0.1, 0.2]);
        assert.deepStrictEqual(r2, [0.8, 0.9]);
        // Subsequent call must serve fresh r2 from cache
        assert.deepStrictEqual(await getEmbedding('inflight text'), [0.8, 0.9]);
        assert.strictEqual(reqNum, 2);

        // 8. Credential-bearing URL rejected before fetch in chat() and getEmbedding()
        clearEmbeddingCache();
        let credFetchCalls = 0;
        globalThis.fetch = async () => { credFetchCalls++; throw new Error('must not fetch'); };
        process.env.EMBEDDING_URL = 'https://demo:example@host.invalid/v1/embeddings?token=secret';
        assert.strictEqual(await getEmbedding('cred check'), null);
        process.env.COMPLETION_URL = 'https://demo:example@host.invalid/v1/chat/completions?token=secret';
        await assert.rejects(() => chat('sys', 'user'), /embedded credentials/);
        assert.strictEqual(credFetchCalls, 0);

        // 9. Explicit OpenRouter COMPLETION_URL picks OpenRouter default model in chat() and generateTagsFromLLM()
        const seenModels = [];
        globalThis.fetch = async (_url, opts) => {
            const b = JSON.parse(opts.body);
            seenModels.push(b.model);
            return { ok: true, json: async () => ({ choices: [{ message: { content: 'tagA, tagB' } }] }) };
        };
        process.env.COMPLETION_URL = 'https://openrouter.ai/api/v1/chat/completions';
        process.env.OPENROUTER_API_KEY = ['sk', 'or', 'explicit', 'url'].join('-');
        await chat('sys', 'user');
        await generateTagsFromLLM('some text');
        assert.deepStrictEqual(seenModels, ['meta-llama/llama-3.2-3b-instruct', 'meta-llama/llama-3.2-3b-instruct']);

        // 10. Tag fallback telemetry records only when heuristic executes
        delete process.env.OPENROUTER_API_KEY;
        process.env.COMPLETION_URL = 'http://custom-tag-fail:8080/v1/chat/completions';
        process.env.OLLAMA_URL = 'http://ollama-tag-ok:11434';
        ollamaQueue.stats.clear();
        ollamaQueue.ensureStats?.();
        const beforeOk = getTagFallbackStats().heuristicFallback;
        globalThis.fetch = async (url) => {
            if (String(url).includes('custom-tag-fail')) {
                return { ok: false, status: 503, text: async () => 'custom down' };
            }
            return { ok: true, json: async () => ({ response: 'recovered, tag' }) };
        };
        assert.deepStrictEqual(await generateTagsFromLLM('fallback stats test'), ['recovered', 'tag']);
        assert.strictEqual(getTagFallbackStats().heuristicFallback, beforeOk);

        // Both providers fail -> increment heuristicFallback exactly once
        ollamaQueue.stats.clear();
        ollamaQueue.ensureStats?.();
        globalThis.fetch = async () => ({ ok: false, status: 503, text: async () => 'all down' });
        await generateTagsFromLLM('Refactored authMiddleware with JWT verification');
        assert.strictEqual(getTagFallbackStats().heuristicFallback, beforeOk + 1);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('generateTagsFromLLM deduplicates and caps LLM-returned tags (S3B-29)', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
        ok: true,
        json: async () => ({
            choices: [{ message: { content: 'Alpha, alpha, beta, gamma, delta, epsilon, zeta' } }]
        })
    });
    process.env.COMPLETION_URL = 'http://mock-completion-server:8080/v1/chat/completions';

    try {
        const tags = await generateTagsFromLLM('dummy text', { lowercase: true, maxTags: 4 });
        assert.deepStrictEqual(tags, ['alpha', 'beta', 'gamma', 'delta']);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('R01-L1 regressions: fleet cache isolation, OpenRouter BGE chunk bounds, and 404 breaker bypass', async () => {
    const originalFetch = globalThis.fetch;
    const saved = {
        OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
        EMBEDDING_URL: process.env.EMBEDDING_URL,
        EMBED_MODEL: process.env.EMBED_MODEL,
        EMBEDDING_MODEL: process.env.EMBEDDING_MODEL,
        EMBED_DIMS: process.env.EMBED_DIMS,
        OLLAMA_URL: process.env.OLLAMA_URL,
        OLLAMA_FLEET_URLS: process.env.OLLAMA_FLEET_URLS,
        OLLAMA_NODES: process.env.OLLAMA_NODES,
        OLLAMA_BASE_URL: process.env.OLLAMA_BASE_URL
    };
    const origConcurrency = ollamaQueue.concurrency;
    try {
        clearEmbeddingCache();
        delete process.env.OPENROUTER_API_KEY;
        delete process.env.EMBEDDING_URL;
        delete process.env.EMBED_MODEL;
        delete process.env.EMBEDDING_MODEL;
        delete process.env.OLLAMA_FLEET_URLS;
        delete process.env.OLLAMA_NODES;
        delete process.env.OLLAMA_BASE_URL;
        process.env.EMBED_DIMS = '2';

        // 1. #20: HTTP 404 on /api/embed and /api/embeddings must NOT trip global Ollama circuit breaker
        process.env.OLLAMA_URL = 'http://missing-model-node:11434';
        ollamaQueue.stats.clear();
        ollamaQueue.ensureStats?.();
        globalThis.fetch = async () => ({
            ok: false,
            status: 404,
            text: async () => '{"error":"model not found"}'
        });
        const missingVec = await getOllamaEmbedding('hello 404');
        assert.strictEqual(missingVec, null);
        const healthAfter404 = ollamaQueue.health();
        assert.strictEqual(healthAfter404.length, 1);
        assert.strictEqual(healthAfter404[0].healthy, true, 'HTTP 404 must not trip global circuit breaker');
        assert.strictEqual(healthAfter404[0].failures, 0);

        // 2. #3: Queued embedding must not poison fleet A cache after A -> B -> A switch
        clearEmbeddingCache();
        ollamaQueue.concurrency = 1;
        process.env.OLLAMA_URL = 'http://fleet-a-cache:11434';
        ollamaQueue.stats.clear();
        ollamaQueue.ensureStats?.();
        let releaseFirst;
        const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
        globalThis.fetch = async (url) => {
            if (String(url).includes('fleet-a-cache')) {
                await firstGate;
                return { ok: true, json: async () => ({ embeddings: [[1, 0]] }) };
            }
            return { ok: true, json: async () => ({ embeddings: [[0, 1]] }) };
        };
        const pBlocker = getEmbedding('blocker-doc');
        const pVictim = getEmbedding('shared-doc');
        process.env.OLLAMA_URL = 'http://fleet-b-cache:11434';
        ollamaQueue.getEndpointGeneration();
        process.env.OLLAMA_URL = 'http://fleet-a-cache:11434';
        ollamaQueue.getEndpointGeneration();
        releaseFirst();
        await pBlocker;
        const victimRes = await pVictim;
        assert.strictEqual(victimRes, null, 'Queued embedding across config generation change must be rejected, not cached');
        // Fresh fetch on fleet A must return fleet A vector [1, 0]
        const freshA = await getEmbedding('shared-doc');
        assert.deepStrictEqual(freshA, [1, 0]);

        // 3. #19: OpenRouter default model (baai/bge-large-en-v1.5) must use <=1100 char chunk bounds
        clearEmbeddingCache();
        process.env.OPENROUTER_API_KEY = 'sk-or-test-key';
        delete process.env.EMBED_MODEL;
        delete process.env.EMBEDDING_MODEL;
        delete process.env.EMBEDDING_URL;
        const sentLens = [];
        globalThis.fetch = async (_url, opts) => {
            const body = JSON.parse(opts.body);
            sentLens.push(body.input.length);
            return { ok: true, json: async () => ({ data: [{ embedding: [0.6, 0.8] }] }) };
        };
        const openRouterRes = await getChunkedCentroidEmbedding('X'.repeat(1500));
        assert.ok(Array.isArray(openRouterRes));
        assert.ok(sentLens.length >= 2, `Expected 1500-char OpenRouter input to chunk for bge-large, got lens=${JSON.stringify(sentLens)}`);
        assert.ok(sentLens.every((len) => len <= 1100), `Expected all OpenRouter bge-large chunks <= 1100 chars, got ${JSON.stringify(sentLens)}`);

        // 4. R02-L1 Astra #13: Query prefix deducted before slicing & explicit options.model cannot bypass OpenRouter BGE bounds
        clearEmbeddingCache();
        sentLens.length = 0;
        const openRouterQueryRes = await getChunkedCentroidEmbedding('Q'.repeat(1500), undefined, { mode: 'query' });
        assert.ok(Array.isArray(openRouterQueryRes));
        assert.ok(sentLens.length >= 2, `Expected 1500-char OpenRouter query to chunk, got lens=${JSON.stringify(sentLens)}`);
        assert.ok(sentLens.every((len) => len <= 1100), `Expected all OpenRouter bge-large query payloads <= 1100 chars, got ${JSON.stringify(sentLens)}`);

        clearEmbeddingCache();
        sentLens.length = 0;
        const openRouterOverrideRes = await getChunkedCentroidEmbedding('M'.repeat(1500), undefined, {
            mode: 'query',
            model: 'snowflake-arctic-embed2'
        });
        assert.ok(Array.isArray(openRouterOverrideRes));
        assert.ok(sentLens.length >= 2, `Expected explicit model arg not to bypass OpenRouter BGE chunking, got lens=${JSON.stringify(sentLens)}`);
        assert.ok(sentLens.every((len) => len <= 1100), `Expected all OpenRouter bge-large payloads <= 1100 chars even with explicit model option, got ${JSON.stringify(sentLens)}`);

        // 5. R03-L1 Astra #12: 2-arg (text, { mode: 'query' }) overload deducts query prefix before slicing chunks
        clearEmbeddingCache();
        sentLens.length = 0;
        const twoArgQueryRes = await getChunkedCentroidEmbedding('Z'.repeat(1500), { mode: 'query' });
        assert.ok(Array.isArray(twoArgQueryRes));
        assert.ok(sentLens.length >= 2, `Expected 2-arg query options to chunk for bge-large, got lens=${JSON.stringify(sentLens)}`);
        assert.ok(sentLens.every((len) => len <= 1100), `Expected all 2-arg OpenRouter bge-large query payloads <= 1100 chars, got ${JSON.stringify(sentLens)}`);

        // 6. R03-L1 Astra #13: Long Qwen3 instruction is bounded and stride widens so terminal marker is never truncated
        clearEmbeddingCache();
        process.env.EMBED_MODEL = 'qwen/qwen3-embedding-0.6b';
        const qwenPayloads = [];
        globalThis.fetch = async (_url, opts) => {
            const body = JSON.parse(opts.body);
            qwenPayloads.push(body.input);
            return { ok: true, json: async () => ({ data: [{ embedding: [0.6, 0.8] }] }) };
        };
        const tailMarker = 'TAIL_MARKER_R03_999';
        const longInstr = 'I'.repeat(1600);
        const longQwenQuery = 'Q'.repeat(1504 - tailMarker.length) + tailMarker;
        const qwenRes = await getChunkedCentroidEmbedding(longQwenQuery, { mode: 'query', instruction: longInstr });
        assert.ok(Array.isArray(qwenRes));
        assert.ok(qwenPayloads.length >= 2 && qwenPayloads.length <= 50);
        assert.ok(qwenPayloads.every((p) => p.length <= 1800), `Expected Qwen3 chunk payloads <= 1800 chars, got max=${Math.max(...qwenPayloads.map((p) => p.length))}`);
        assert.ok(qwenPayloads.some((p) => p.includes(tailMarker)), 'Expected terminal marker to be covered by centroid chunks');

        // 7. R03-L1 Astra #1: Mid-flight provider/model change rejects instead of blending incompatible model spaces
        clearEmbeddingCache();
        ollamaQueue.concurrency = 1;
        process.env.EMBED_MODEL = 'qwen/qwen3-embedding-0.6b';
        let switchCallCount = 0;
        globalThis.fetch = async (_url, opts) => {
            switchCallCount += 1;
            const body = JSON.parse(opts.body);
            if (switchCallCount === 1) {
                process.env.EMBED_MODEL = 'baai/bge-large-en-v1.5';
                return { ok: true, json: async () => ({ data: [{ embedding: [1, 0] }] }) };
            }
            return { ok: true, json: async () => ({ data: [{ embedding: [0, 1] }] }) };
        };
        await assert.rejects(
            () => getChunkedCentroidEmbedding('S'.repeat(2500), { mode: 'query' }),
            /Configuration changed during chunked embedding/i
        );

        // 8. R04-L1 Carbon #1: Custom (non-OpenRouter) EMBEDDING_URL inside getChunkedCentroidEmbedding must refuse silent Ollama fallback
        clearEmbeddingCache();
        delete process.env.OPENROUTER_API_KEY;
        process.env.EMBEDDING_URL = 'http://custom-r04.invalid/v1/embeddings';
        process.env.OLLAMA_URL = 'http://ollama-r04.invalid:11434';
        process.env.EMBED_MODEL = 'qwen3-embedding';
        process.env.EMBED_DIMS = '2';
        ollamaQueue.stats.clear();
        ollamaQueue.ensureStats?.();
        const r04Urls = [];
        let customChunkIdx = 0;
        globalThis.fetch = async (url) => {
            r04Urls.push(String(url));
            customChunkIdx += 1;
            if (String(url).includes('custom-r04')) {
                if (customChunkIdx === 2) {
                    return { ok: false, status: 503, text: async () => 'custom chunk 2 down' };
                }
                return { ok: true, json: async () => ({ data: [{ embedding: [1, 0] }] }) };
            }
            return { ok: true, json: async () => ({ embeddings: [[0, 1]] }) };
        };
        const noBlend = await getChunkedCentroidEmbedding('B'.repeat(2500));
        assert.strictEqual(noBlend, null, 'Custom provider failure during centroid must return null instead of blending Ollama vectors');
        assert.ok(r04Urls.every((u) => u.includes('custom-r04')), `Must not fall back to Ollama during custom centroid, saw URLs: ${JSON.stringify(r04Urls)}`);

        // 9. R04-L1 Astra #1: Stride never exceeds chunk capacity; interior markers and surrogate pairs are preserved; oversized input rejects
        clearEmbeddingCache();
        delete process.env.OLLAMA_URL;
        process.env.EMBEDDING_URL = 'http://custom-r04-stride.invalid/v1/embeddings';
        process.env.EMBED_MODEL = 'qwen/qwen3-embedding-0.6b';
        process.env.EMBED_DIMS = '2';
        const stridePayloads = [];
        globalThis.fetch = async (_url, opts) => {
            const body = JSON.parse(opts.body);
            stridePayloads.push(body.input);
            return { ok: true, json: async () => ({ data: [{ embedding: [0.6, 0.8] }] }) };
        };
        const r04LongInstr = 'I'.repeat(1600);
        const interiorQuery = 'X'.repeat(256) + '#' + 'Y'.repeat(12540) + 'TAIL';
        const interiorVec = await getChunkedCentroidEmbedding(interiorQuery, { mode: 'query', instruction: r04LongInstr });
        assert.ok(Array.isArray(interiorVec));
        assert.ok(stridePayloads.length <= 50);
        assert.ok(stridePayloads.every((p) => p.length <= 1800), `Expected all payloads <= 1800 chars, got max=${Math.max(...stridePayloads.map((p) => p.length))}`);
        assert.ok(stridePayloads.some((p) => p.includes('#')), 'Interior # marker must never be dropped between chunks');
        assert.ok(stridePayloads.some((p) => p.includes('TAIL')), 'TAIL marker must be preserved');

        // Surrogate pair crossing offset 255 at exactly 12,800 UTF-16 code units
        clearEmbeddingCache();
        stridePayloads.length = 0;
        const surrogateChar = '😀';
        const surrogateQuery = 'X'.repeat(255) + surrogateChar + 'Y'.repeat(12543);
        assert.strictEqual(surrogateQuery.length, 12800);
        const surrogateVec = await getChunkedCentroidEmbedding(surrogateQuery, { mode: 'query', instruction: r04LongInstr });
        assert.ok(Array.isArray(surrogateVec));
        assert.ok(stridePayloads.length <= 50);
        assert.ok(stridePayloads.every((p) => p.length <= 1800));
        assert.ok(stridePayloads.some((p) => p.includes(surrogateChar)), 'Surrogate pair crossing offset 255 must survive intact');

        // Oversized input exceeding 50 contiguous chunks must reject instead of dropping interior characters
        clearEmbeddingCache();
        await assert.rejects(
            () => getChunkedCentroidEmbedding('Z'.repeat(95000), { mode: 'query', instruction: r04LongInstr }),
            /exceeds contiguous 50-chunk capacity/i
        );

        // 10. R05-L1 Carbon #1 / Astra #1: Concurrent direct getEmbedding() Ollama fallback must NOT leak into strict centroid singleflight
        clearEmbeddingCache();
        delete process.env.OPENROUTER_API_KEY;
        process.env.EMBEDDING_URL = 'http://custom-r05-sf.invalid/v1/embeddings';
        process.env.OLLAMA_URL = 'http://ollama-r05-sf.invalid:11434';
        process.env.EMBED_MODEL = 'qwen/qwen3-embedding-0.6b';
        process.env.EMBED_DIMS = '2';
        ollamaQueue.stats.clear();
        ollamaQueue.ensureStats?.();
        let releaseFirstCustom;
        let sfCustomCalls = 0;
        const sfChunkA = 'A'.repeat(1800);
        const sfCombined = sfChunkA + 'B'.repeat(700);
        globalThis.fetch = async (url, opts) => {
            const u = String(url);
            if (u.includes('custom-r05-sf')) {
                const body = JSON.parse(opts.body);
                sfCustomCalls += 1;
                if (body.input === sfChunkA) {
                    if (sfCustomCalls === 1) {
                        await new Promise((resolve) => { releaseFirstCustom = resolve; });
                    }
                    return { ok: false, status: 503, text: async () => 'custom chunk 1 down' };
                }
                return { ok: true, json: async () => ({ data: [{ embedding: [1, 0] }] }) };
            }
            return { ok: true, json: async () => ({ embeddings: [[0, 1]] }) };
        };
        const directPromise = getEmbedding(sfChunkA);
        const centroidPromise = getChunkedCentroidEmbedding(sfCombined);
        // Wait a microtask so both requests register in-flight before releasing the first custom 503
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (releaseFirstCustom) releaseFirstCustom();
        const [directVec, centroidVec] = await Promise.all([directPromise, centroidPromise]);
        assert.deepStrictEqual(directVec, [0, 1], 'Direct non-strict getEmbedding may still fall back to Ollama');
        assert.strictEqual(centroidVec, null, 'Strict centroid must NEVER coalesce onto direct Ollama fallback');

        // 11. R05-L1 Astra #2: Whitespace-only windows MUST consume MAX_CHUNKS=50 budget
        clearEmbeddingCache();
        delete process.env.OLLAMA_URL;
        process.env.EMBEDDING_URL = 'http://custom-r05-ws.invalid/v1/embeddings';
        process.env.EMBED_MODEL = 'qwen/qwen3-embedding-0.6b';
        process.env.EMBED_DIMS = '2';
        globalThis.fetch = async () => ({
            ok: true,
            json: async () => ({ data: [{ embedding: [1, 0] }] })
        });
        const wsBypassInput = 'x'.repeat(1800) + ' '.repeat(1800) + 'y'.repeat(88200);
        assert.strictEqual(wsBypassInput.length, 91800);
        await assert.rejects(
            () => getChunkedCentroidEmbedding(wsBypassInput),
            /exceeds contiguous 50-chunk capacity/i
        );
    } finally {
        ollamaQueue.concurrency = origConcurrency;
        globalThis.fetch = originalFetch;
        for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        clearEmbeddingCache();
    }
});


