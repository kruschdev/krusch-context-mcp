import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import {
    getEmbedding,
    getOllamaEmbedding,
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
    'OLLAMA_EMBED_TIMEOUT_MS'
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
    process.env.COMPLETION_URL = 'http://should-not-be-called:8080/v1/chat/completions';

    try {
        const vec = await getEmbedding('mock bypass check');
        assert.strictEqual(Array.isArray(vec), true);
        assert.strictEqual(vec.length, 1024);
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

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
        ok: true,
        json: async () => ({ /* missing response field */ })
    });
    process.env.OLLAMA_URL = 'http://mock-tag-malformed:11434';
    const before = getTagFallbackStats().heuristicFallback;

    try {
        const tags = await generateTagsFromLLM('Refactored authMiddleware with JWT verification', { maxTags: 2 });
        assert.ok(Array.isArray(tags) && tags.length <= 2);
        const after = getTagFallbackStats().heuristicFallback;
        assert.ok(after > before, 'Malformed Ollama tag response must increment fallback telemetry');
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


