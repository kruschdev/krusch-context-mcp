import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    PriorityQueue,
    validateOllamaConfig,
    clampTimeoutMs,
    isOpenRouterUrl,
    sanitizeUrlForLog,
    hasUrlCredentials,
    readBoundedResponseJson
} from '../src/llm-queue.js';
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
        const qNull = new PriorityQueue(2, {
            env: { OLLAMA_URL: 'http://node-null:11434' }
        });
        let nullRan = false;
        await assert.rejects(
            () => qNull.enqueue(async () => { nullRan = true; throw null; }),
            /All fleet nodes failed\. Last error: null/
        );
        assert.equal(nullRan, true, 'null rejection callback must execute');

        const qUndef = new PriorityQueue(2, {
            env: { OLLAMA_URL: 'http://node-undef:11434' }
        });
        let undefRan = false;
        await assert.rejects(
            () => qUndef.enqueue(async () => { undefRan = true; throw undefined; }),
            /All fleet nodes failed\. Last error: undefined/
        );
        assert.equal(undefRan, true, 'undefined rejection callback must execute');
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
        assert.equal(q.getNextEndpoint(null, { capability: 'tag' }), 'http://node-embed:11434');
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

    it('D1 regressions: credentials guard, async predicate, stats pruning, empty normalization, BOM & bounded JSON', async () => {
        // 1. Credential-bearing URL rejected before taskFn runs and URLs sanitized in errors
        assert.equal(hasUrlCredentials('https://demo:example@host.invalid/path'), true);
        const qCred = new PriorityQueue(1, { env: { OLLAMA_URL: 'https://demo:example@host.invalid/path?token=placeholder' } });
        let ranCred = false;
        await assert.rejects(
            () => qCred.enqueue(async () => { ranCred = true; }),
            (err) => !err.message.includes('example') && !err.message.includes('placeholder') && /embedded credentials/i.test(err.message)
        );
        assert.equal(ranCred, false);

        const qSan = new PriorityQueue(1, { env: { OLLAMA_URL: 'http://clean-node:11434' } });
        await assert.rejects(
            () => qSan.enqueue(async () => { throw new Error('fetch failed for https://demo:secret@host.invalid/x?token=abc'); }),
            (err) => !err.message.includes('secret') && !err.message.includes('token=abc')
        );

        // 2. Async shouldTripCircuitBreaker awaited properly & rejections handled
        const qPred = new PriorityQueue(1, { env: { OLLAMA_URL: 'http://pred-node:11434' } });
        await assert.rejects(
            () => qPred.enqueue(
                async () => { throw new Error('soft error'); },
                2,
                { shouldTripCircuitBreaker: async () => false }
            ),
            /soft error/
        );
        assert.equal(qPred.getNextEndpoint(), 'http://pred-node:11434');

        // Rejecting predicate must fail closed without unhandledRejection
        await assert.rejects(
            () => qPred.enqueue(
                async () => { throw new Error('boom'); },
                2,
                { shouldTripCircuitBreaker: async () => { throw new Error('predicate failed'); } }
            ),
            /boom/
        );
        assert.equal(qPred.getNextEndpoint(), null);

        // 3. Retired endpoint & capability stats pruned during syncEndpointsFromEnv
        const savedEnv = {
            OLLAMA_URL: process.env.OLLAMA_URL,
            OLLAMA_BASE_URL: process.env.OLLAMA_BASE_URL,
            OLLAMA_FLEET_URLS: process.env.OLLAMA_FLEET_URLS,
            OLLAMA_NODES: process.env.OLLAMA_NODES
        };
        try {
            delete process.env.OLLAMA_BASE_URL;
            delete process.env.OLLAMA_FLEET_URLS;
            delete process.env.OLLAMA_NODES;
            process.env.OLLAMA_URL = 'http://rot-1:11434';
            const qRot = new PriorityQueue(1);
            qRot.recordFailure('http://rot-1:11434', 'tag');
            for (let i = 2; i <= 5; i++) {
                process.env.OLLAMA_URL = `http://rot-${i}:11434`;
                qRot.health();
            }
            assert.deepEqual([...qRot.stats.keys()], ['http://rot-5:11434']);

            // IPv6 literal capability key retained while active
            process.env.OLLAMA_URL = 'http://[::1]:11434';
            qRot.syncEndpointsFromEnv();
            qRot.recordSuccess('http://[::1]:11434', 'tag');
            qRot.syncEndpointsFromEnv();
            assert.equal(qRot.stats.has('http://[::1]:11434::tag'), true);
        } finally {
            for (const [k, v] of Object.entries(savedEnv)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
        }

        // 4. Normalization runs before empty check
        assert.throws(() => validateOllamaConfig({ OLLAMA_URL: '///' }), /Missing Ollama endpoint configuration/);

        // 5. UTF-8 BOM decoded cleanly
        const bomObj = await readBoundedResponseJson(new Response('\uFEFF{"a":1}'));
        assert.deepEqual(bomObj, { a: 1 });

        // 6. Bounded .text() preferred and JSON-only fallback constrained
        await assert.rejects(
            () => readBoundedResponseJson({ text: async () => '12345', json: async () => 12345 }, 2),
            /byte limit/
        );
        await assert.rejects(
            () => readBoundedResponseJson({ json: async () => 12345 }, 2),
            /byte limit/
        );
    });

    it('drains 6,000 queued items iteratively without overflowing the call stack (R01-L1 #2)', async () => {
        const q = new PriorityQueue(1, {
            env: { OLLAMA_URL: 'http://stack-node:11434' },
            maxQueueSize: 6000
        });
        let releaseFirst;
        const first = q.enqueue(
            () => new Promise((_, reject) => {
                releaseFirst = () => reject(new Error('sole endpoint down'));
            }),
            2
        );
        const rest = [];
        for (let i = 0; i < 6000; i++) {
            rest.push(q.enqueue(async () => 'never-runs', 2));
        }
        releaseFirst();
        const settled = await Promise.allSettled([first, ...rest]);
        assert.equal(settled.length, 6001);
        assert.ok(settled.every((s) => s.status === 'rejected'));
        assert.equal(q.active, 0);
        assert.equal(q.queue.length, 0);
    });

    it('rejects queued jobs whose endpoint configuration generation changed before dispatch (R01-L1 #3)', async () => {
        const savedEnv = {
            OLLAMA_URL: process.env.OLLAMA_URL,
            OLLAMA_BASE_URL: process.env.OLLAMA_BASE_URL,
            OLLAMA_FLEET_URLS: process.env.OLLAMA_FLEET_URLS,
            OLLAMA_NODES: process.env.OLLAMA_NODES
        };
        try {
            delete process.env.OLLAMA_BASE_URL;
            delete process.env.OLLAMA_FLEET_URLS;
            delete process.env.OLLAMA_NODES;
            process.env.OLLAMA_URL = 'http://fleet-a:11434';
            const q = new PriorityQueue(1);
            const genA = q.getEndpointGeneration();
            let releaseBlocker;
            const blocker = q.enqueue(
                () => new Promise((resolve) => { releaseBlocker = () => resolve('a-done'); }),
                2,
                { expectedEndpointGeneration: genA }
            );
            let queuedRan = false;
            const queued = q.enqueue(
                async () => { queuedRan = true; return 'wrong-fleet'; },
                2,
                { expectedEndpointGeneration: genA }
            );
            // Switch A -> B -> A before queued task dispatches
            process.env.OLLAMA_URL = 'http://fleet-b:11434';
            assert.ok(q.getEndpointGeneration() > genA);
            process.env.OLLAMA_URL = 'http://fleet-a:11434';
            q.getEndpointGeneration();
            releaseBlocker();
            assert.equal(await blocker, 'a-done');
            await assert.rejects(() => queued, /configuration changed/i);
            assert.equal(queuedRan, false);
        } finally {
            for (const [k, v] of Object.entries(savedEnv)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
        }
    });
});

