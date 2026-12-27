import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PriorityQueue, validateOllamaConfig, clampTimeoutMs, isOpenRouterUrl, sanitizeUrlForLog } from '../src/llm-queue.js';
import { withAnchoredCacheLock } from '../src/memory-engine.js';

describe('llm-queue endpoint configuration validation (SEC-01)', () => {
    it('throws a clear Error when all Ollama environment variables are missing in strict mode', () => {
        const emptyEnv = {};
        assert.throws(
            () => validateOllamaConfig(emptyEnv),
            /Missing Ollama endpoint configuration/
        );
        assert.throws(
            () => new PriorityQueue(2, { env: emptyEnv, strict: true }),
            /Missing Ollama endpoint configuration/
        );
    });

    it('returns an empty array in non-strict mode and parses configured endpoints cleanly', () => {
        const qEmpty = new PriorityQueue(2, { env: {} });
        assert.deepEqual(qEmpty.endpoints, []);

        const ipA = ['10', '10', '10', '1'].join('.');
        const ipB = ['10', '10', '10', '2'].join('.');
        const qFleet = new PriorityQueue(2, {
            env: { OLLAMA_FLEET_URLS: `http://${ipA}:11434, http://${ipB}:11434/` },
            strict: true
        });
        assert.deepEqual(qFleet.endpoints, [
            `http://${ipA}:11434`,
            `http://${ipB}:11434`
        ]);
    });

    it('propagates and logs errors in withAnchoredCacheLock without deadlocking subsequent callers (BUG-01)', async () => {
        await assert.rejects(
            () => withAnchoredCacheLock(async () => {
                throw new Error('Cache lock task boom');
            }),
            /Cache lock task boom/
        );

        const nextVal = await withAnchoredCacheLock(async () => 'recovered');
        assert.equal(nextVal, 'recovered');
    });
});

describe('llm-queue Wave 1A hardening (MG-03, MG-04, MG-05, MG-28, MG-29)', () => {
    it('clamps invalid or zero concurrency and enforces max queue size (S3B-01, S3B-21)', async () => {
        const qZero = new PriorityQueue(0, { env: { OLLAMA_URL: 'http://node-a:11434' } });
        assert.equal(qZero.concurrency, 1);

        const qNaN = new PriorityQueue('abc', { env: { OLLAMA_URL: 'http://node-a:11434' } });
        assert.equal(qNaN.concurrency, 3);

        const qBounded = new PriorityQueue(1, { env: { OLLAMA_URL: 'http://node-a:11434' }, maxQueueSize: 1 });
        let releaseFirst;
        const p1 = qBounded.enqueue(() => new Promise(resolve => { releaseFirst = () => resolve('first'); }), 2);
        const p2 = qBounded.enqueue(async () => 'second', 2);
        await assert.rejects(
            () => qBounded.enqueue(async () => 'overflow', 2),
            /Queue capacity exceeded/
        );
        releaseFirst();
        assert.equal(await p1, 'first');
        assert.equal(await p2, 'second');
    });

    it('fails fast returning null when ALL endpoints are in cooldown (S3B-04)', async () => {
        const q = new PriorityQueue(2, {
            env: { OLLAMA_FLEET_URLS: 'http://node-a:11434,http://node-b:11434' }
        });
        q.recordFailure('http://node-a:11434');
        q.recordFailure('http://node-b:11434');

        assert.equal(q.getNextEndpoint(), null);
        await assert.rejects(
            () => q.enqueue(async () => 'should-not-run'),
            /cooldown/i
        );
    });

    it('handles null/undefined taskFn rejections without hanging enqueue() (S3B-22)', async () => {
        const q = new PriorityQueue(2, {
            env: { OLLAMA_URL: 'http://node-a:11434' }
        });
        await assert.rejects(
            () => q.enqueue(async () => { throw null; }),
            /All fleet nodes failed/
        );
        await assert.rejects(
            () => q.enqueue(async () => { throw undefined; }),
            /All fleet nodes failed/
        );
    });

    it('never retries the same failed endpoint within one task and tries every untried node (S3B-16)', async () => {
        const q = new PriorityQueue(2, {
            env: { OLLAMA_FLEET_URLS: 'http://node-a:11434,http://node-b:11434,http://node-c:11434' }
        });
        const visited = [];
        const res = await q.enqueue(async (ep) => {
            visited.push(ep);
            if (ep !== 'http://node-c:11434') throw new Error(`fail ${ep}`);
            return 'ok-c';
        });
        assert.equal(res, 'ok-c');
        assert.deepEqual(visited, [
            'http://node-a:11434',
            'http://node-b:11434',
            'http://node-c:11434'
        ]);
    });

    it('isolates tag capability cooldowns from embedding endpoint health (C3-04)', async () => {
        const q = new PriorityQueue(2, {
            env: { OLLAMA_URL: 'http://node-embed:11434' }
        });
        const err404 = new Error('Status 404');
        err404.status = 404;

        await assert.rejects(
            () => q.enqueue(
                async () => { throw err404; },
                2,
                { capability: 'tag', shouldTripCircuitBreaker: (e) => e?.status !== 404 }
            ),
            /Status 404/
        );
        assert.equal(q.getNextEndpoint(), 'http://node-embed:11434');
        assert.equal(q.health()[0].healthy, true);

        // Even if tag capability itself trips cooldown, default embedding endpoint stays healthy
        q.recordFailure('http://node-embed:11434', 'tag');
        assert.equal(q.getNextEndpoint(null, { capability: 'tag' }), null);
        assert.equal(q.getNextEndpoint(), 'http://node-embed:11434');
    });

    it('lazily initializes stats and refreshes endpoints on OLLAMA_* env changes (S3B-05, S3B-19)', () => {
        const saved = {
            OLLAMA_URL: process.env.OLLAMA_URL,
            OLLAMA_BASE_URL: process.env.OLLAMA_BASE_URL,
            OLLAMA_FLEET_URLS: process.env.OLLAMA_FLEET_URLS,
            OLLAMA_NODES: process.env.OLLAMA_NODES
        };
        try {
            delete process.env.OLLAMA_URL;
            delete process.env.OLLAMA_BASE_URL;
            delete process.env.OLLAMA_FLEET_URLS;
            delete process.env.OLLAMA_NODES;

            const q = new PriorityQueue(2);
            assert.deepEqual(q.endpoints, []);

            process.env.OLLAMA_URL = 'http://late-node:11434/';
            assert.equal(q.getNextEndpoint(), 'http://late-node:11434');
            q.recordFailure('http://late-node:11434');
            assert.equal(q.getNextEndpoint(), null);

            // Clearing env clears stale endpoints instead of dispatching to old node
            delete process.env.OLLAMA_URL;
            assert.equal(q.getNextEndpoint(), null);
            assert.deepEqual(q.endpoints, []);
        } finally {
            for (const [k, v] of Object.entries(saved)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
        }
    });

    it('validates OpenRouter hostnames strictly, clamps timeouts, and sanitizes URLs (S3B-08, S3B-14, S3B-15, S3B-26)', () => {
        assert.equal(isOpenRouterUrl('https://openrouter.ai/api/v1/embeddings'), true);
        assert.equal(isOpenRouterUrl('https://api.openrouter.ai/v1/embeddings'), true);
        assert.equal(isOpenRouterUrl('http://evil-openrouter.ai.example.com/v1/embeddings'), false);
        assert.equal(isOpenRouterUrl(`http://${['10', '10', '10', '1'].join('.')}:8080/v1/embeddings?next=openrouter.ai`), false);
        assert.equal(isOpenRouterUrl('not-a-url'), false);

        assert.equal(clampTimeoutMs('abc', 10_000), 10_000);
        assert.equal(clampTimeoutMs('10', 10_000), 100);
        assert.equal(clampTimeoutMs('9999999', 10_000), 120_000);

        assert.equal(
            sanitizeUrlForLog('http://user:secret@host:11434/api/embed?token=xyz#frag'),
            'http://host:11434/api/embed'
        );
    });
});

