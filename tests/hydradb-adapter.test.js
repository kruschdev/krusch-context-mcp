import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import {
    getProjectDb,
    pushHydraProjectMemory,
    queryHydraProjectContext,
    getHydraClient,
    resolveProjectPath
} from '../src/sqlite-engine.js';
import { addMemory, supersedeMemory } from '../src/memory-engine.js';
import { unifiedRetrieve } from '../src/unified-retrieval.js';

function startMockHydra(handler) {
    return new Promise((resolve) => {
        const server = http.createServer(handler);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            resolve({
                baseUrl: `http://127.0.0.1:${addr.port}`,
                close: () => new Promise((res) => server.close(res))
            });
        });
    });
}

test('krusch-context-mcp HydraDB bridge: pushes superseding relations.ids and merges remote query chunks', async () => {
    const projectName = `test_hydra_bridge_${Date.now()}`;
    const ingestedPayloads = [];
    const queryPayloads = [];

    const mock = await startMockHydra((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const rawBody = Buffer.concat(chunks).toString('utf8');
            res.setHeader('Content-Type', 'application/json');

            if (req.url === '/context/ingest' && req.method === 'POST') {
                ingestedPayloads.push({
                    headers: req.headers,
                    rawBody
                });
                res.end(
                    JSON.stringify({
                        success: true,
                        data: { accepted: true },
                        error: null,
                        meta: { request_id: 'req_ctx_ingest_1', latency_ms: 5.1 }
                    })
                );
                return;
            }

            if (req.url === '/query' && req.method === 'POST') {
                queryPayloads.push(JSON.parse(rawBody));
                res.end(
                    JSON.stringify({
                        success: true,
                        data: {
                            chunks: [
                                {
                                    id: 'hydra-remote-chunk-1',
                                    source_id: `${projectName}-mem-999`,
                                    title: 'Remote Road Invariant',
                                    score: 0.89,
                                    text: 'HydraDB remote road invariant: enforce sub-second temporal graph lineage.'
                                }
                            ],
                            sources: [
                                {
                                    id: `${projectName}-mem-999`,
                                    title: 'Remote Road Invariant'
                                }
                            ],
                            graph_context: {
                                query_paths: [`${projectName}-mem-2 --[SUPERSEDES]--> ${projectName}-mem-1`]
                            }
                        },
                        error: null,
                        meta: { request_id: 'req_ctx_query_1', latency_ms: 9.4 }
                    })
                );
                return;
            }

            res.end(JSON.stringify({ success: true, data: {}, error: null }));
        });
    });

    const prevKey = process.env.HYDRADB_API_KEY;
    const prevUrl = process.env.HYDRADB_BASE_URL;
    const prevAllowTest = process.env.HYDRADB_ALLOW_TEST_PUSH;

    try {
        process.env.HYDRADB_API_KEY = 'hydra_ctx_bridge_key';
        process.env.HYDRADB_BASE_URL = mock.baseUrl;
        process.env.HYDRADB_ALLOW_TEST_PUSH = 'true';

        const m1 = await addMemory({
            project: projectName,
            category: 'decision',
            content: 'Initial architecture decision: store context in local SQLite WAL.',
            force: true,
            _embedding: [0.1, 0.2, 0.3, 0.4]
        });
        assert.ok(m1.id);

        const m2 = await supersedeMemory({
            project: projectName,
            target_id: m1.id,
            category: 'decision',
            content: 'Updated architecture decision: sync local SQLite WAL with HydraDB v2 graph relations.',
            _embedding: [0.1, 0.2, 0.3, 0.4]
        });
        assert.ok(m2.id);

        const db = await getProjectDb(projectName);
        const client = getHydraClient({
            apiKey: 'hydra_ctx_bridge_key',
            baseUrl: mock.baseUrl
        });
        const pushRes = await pushHydraProjectMemory(projectName, db, client);
        assert.equal(pushRes.skipped, false);
        assert.ok(ingestedPayloads.length >= 1);

        const combinedIngestBody = ingestedPayloads.map((p) => p.rawBody).join('\n');
        const m1Row = db.prepare(`SELECT sync_uuid FROM ide_agent_memory WHERE id = ?`).get(m1.id);
        const m2Row = db.prepare(`SELECT sync_uuid FROM ide_agent_memory WHERE id = ?`).get(m2.id);
        assert.ok(m1Row?.sync_uuid && m2Row?.sync_uuid, 'Expected durable sync_uuid on both memories');
        assert.match(combinedIngestBody, /SUPERSEDES/);
        assert.match(combinedIngestBody, new RegExp(`${projectName}-mem-${m1Row.sync_uuid}`));
        assert.match(combinedIngestBody, new RegExp(`${projectName}-mem-${m2Row.sync_uuid}`));

        const remoteQuery = await queryHydraProjectContext(
            projectName,
            'temporal graph lineage',
            { hydraClient: client }
        );
        assert.equal(remoteQuery.chunks.length, 1);
        assert.equal(queryPayloads[0].graph_context, true);
        assert.equal(queryPayloads[0].query_forceful_relations, true);

        const unified = await unifiedRetrieve({
            project: projectName,
            query: 'temporal graph lineage',
            limit_tokens: 2000
        });
        assert.match(unified.content[0].text, /HydraDB remote road invariant/);
    } finally {
        if (prevKey === undefined) delete process.env.HYDRADB_API_KEY;
        else process.env.HYDRADB_API_KEY = prevKey;

        if (prevUrl === undefined) delete process.env.HYDRADB_BASE_URL;
        else process.env.HYDRADB_BASE_URL = prevUrl;

        if (prevAllowTest === undefined) delete process.env.HYDRADB_ALLOW_TEST_PUSH;
        else process.env.HYDRADB_ALLOW_TEST_PUSH = prevAllowTest;

        try {
            const projDir = resolveProjectPath(projectName);
            if (projDir && projDir.includes(projectName) && fs.existsSync(projDir)) {
                fs.rmSync(projDir, { recursive: true, force: true });
            }
        } catch {}

        await mock.close();
    }
});

test('HydraDB bridge: independent replicas with local id=1 emit disjoint sync_uuid doc IDs and escape LIKE wildcards', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const { ensureCanonicalSqliteSchema } = await import('../src/sqlite-engine.js');
    const prevAllow = process.env.HYDRADB_ALLOW_TEST_PUSH;
    process.env.HYDRADB_ALLOW_TEST_PUSH = 'true';
    const replicaA = new DatabaseSync(':memory:');
    const replicaB = new DatabaseSync(':memory:');
    const pushedItems = [];
    const fakeClient = {
        isConfigured: () => true,
        async ingestAppKnowledge(items) {
            pushedItems.push(...items);
            return { accepted: true };
        }
    };
    try {
        ensureCanonicalSqliteSchema(replicaA);
        ensureCanonicalSqliteSchema(replicaB);
        replicaA.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, status, sync_uuid, hydra_synced) VALUES (1, 'team_alpha', 'decision', 'replica A rule', 'ACTIVE', '11111111-aaaa-4aaa-8aaa-111111111111', 0)`).run();
        replicaB.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, status, sync_uuid, hydra_synced) VALUES (1, 'team_alpha', 'decision', 'replica B rule', 'ACTIVE', '22222222-bbbb-4bbb-8bbb-222222222222', 0)`).run();
        // Wildcard check: 'teamXalpha-mem-old' must be requeued because '_' in 'team_alpha' is escaped literally
        replicaA.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, status, sync_uuid, hydra_id, hydra_synced) VALUES (2, 'team_alpha', 'lesson', 'wildcard old col', 'ACTIVE', '33333333-cccc-4ccc-8ccc-333333333333', 'teamXalpha-mem-old', 1)`).run();

        await pushHydraProjectMemory('team_alpha', replicaA, fakeClient);
        await pushHydraProjectMemory('team_alpha', replicaB, fakeClient);

        const idA = pushedItems.find((i) => i.content.text === 'replica A rule')?.id;
        const idB = pushedItems.find((i) => i.content.text === 'replica B rule')?.id;
        const idWildcard = pushedItems.find((i) => i.content.text === 'wildcard old col')?.id;
        assert.ok(idA && idB && idA !== idB, `Expected disjoint replica IDs, got ${idA} and ${idB}`);
        assert.equal(idA, 'team_alpha-mem-11111111-aaaa-4aaa-8aaa-111111111111');
        assert.equal(idB, 'team_alpha-mem-22222222-bbbb-4bbb-8bbb-222222222222');
        assert.equal(idWildcard, 'team_alpha-mem-33333333-cccc-4ccc-8ccc-333333333333', 'Escaped LIKE must requeue teamXalpha-mem-old');

        // Dual-Audit R02 Lens 2 #12 (Astra #16 & #17): legacy numeric alpha-mem-1 must requeue, and deferred lineage backfill clears hydra_synced
        replicaA.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, status, sync_uuid, hydra_id, hydra_synced) VALUES (3, 'alpha', 'decision', 'legacy numeric id row', 'ACTIVE', '44444444-dddd-4ddd-8ddd-444444444444', 'alpha-mem-1', 1)`).run();
        const pushedAlpha = [];
        const alphaClient = {
            isConfigured: () => true,
            async ingestAppKnowledge(items) {
                pushedAlpha.push(...items);
                return { accepted: true };
            }
        };
        await pushHydraProjectMemory('alpha', replicaA, alphaClient);
        const migratedId = pushedAlpha.find((i) => i.content.text === 'legacy numeric id row')?.id;
        assert.equal(migratedId, 'alpha-mem-44444444-dddd-4ddd-8ddd-444444444444', 'Legacy alpha-mem-1 must requeue and migrate to sync_uuid ID');

        // Deferred lineage backfill sets hydra_synced = 0
        const { pullProjectMemory } = await import('../src/sqlite-engine.js');
        const linHydraDb = new DatabaseSync(':memory:');
        try {
            ensureCanonicalSqliteSchema(linHydraDb);
            linHydraDb.prepare(`INSERT INTO ide_agent_memory (id, project, pg_id, category, content, status, sync_uuid, pg_supersedes_id, pg_synced, hydra_id, hydra_synced) VALUES (1, 'alpha', '20', 'decision', 'child waiting for parent', 'ACTIVE', '55555555-eeee-4eee-8eee-555555555555', '10', 1, 'alpha-mem-55555555-eeee-4eee-8eee-555555555555', 1)`).run();
            const schemaRows = [
                { column_name: 'id', data_type: 'integer', schema_name: 'public' },
                { column_name: 'category', data_type: 'text', schema_name: 'public' },
                { column_name: 'content', data_type: 'text', schema_name: 'public' },
                { column_name: 'tags', data_type: 'text', schema_name: 'public' },
                { column_name: 'embedding', data_type: 'USER-DEFINED', schema_name: 'public' },
                { column_name: 'status', data_type: 'text', schema_name: 'public' },
                { column_name: 'supersedes_id', data_type: 'integer', schema_name: 'public' },
                { column_name: 'superseded_by', data_type: 'integer', schema_name: 'public' },
                { column_name: 'sync_uuid', data_type: 'uuid', schema_name: 'public' },
                { column_name: 'updated_at', data_type: 'timestamp with time zone', schema_name: 'public' }
            ];
            const parentPool = {
                connect: async () => ({
                    release() {},
                    query: async (sql) => {
                        if (sql.includes('information_schema.columns')) return { rows: schemaRows };
                        if (sql.includes('pg_indexes')) return { rows: [] };
                        if (sql.includes('FROM ide_agent_memory')) {
                            return { rows: [{ id: '10', category: 'decision', content: 'arriving parent', tags: null, embedding: null, status: 'SUPERSEDED', supersedes_id: null, superseded_by: 20, sync_uuid: '66666666-ffff-4fff-8fff-666666666666', updated_at: '2026-01-01T10:00:00.000Z', updated_at_cursor: '2026-01-01T10:00:00.000Z' }] };
                        }
                        if (sql.includes('FROM ide_agent_nuggets')) return { rows: [] };
                        return { rows: [] };
                    }
                })
            };
            await pullProjectMemory('alpha', linHydraDb, parentPool);
            const afterChild = linHydraDb.prepare(`SELECT supersedes_id, hydra_synced FROM ide_agent_memory WHERE id = 1`).get();
            assert.ok(afterChild.supersedes_id !== null, 'Deferred lineage backfill must resolve supersedes_id');
            assert.equal(afterChild.hydra_synced, 0, 'Deferred lineage backfill must clear hydra_synced so Hydra relation updates');
        } finally {
            linHydraDb.close();
        }
    } finally {
        if (prevAllow === undefined) delete process.env.HYDRADB_ALLOW_TEST_PUSH;
        else process.env.HYDRADB_ALLOW_TEST_PUSH = prevAllow;
        replicaA.close();
        replicaB.close();
    }
});

test('HydraDB bridge: defers mapped rows and lineage edges lacking durable sync_uuid (R05 Astra #3)', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const { ensureCanonicalSqliteSchema } = await import('../src/sqlite-engine.js');
    const prevAllow = process.env.HYDRADB_ALLOW_TEST_PUSH;
    process.env.HYDRADB_ALLOW_TEST_PUSH = 'true';
    const db = new DatabaseSync(':memory:');
    const pushedItems = [];
    const fakeClient = {
        isConfigured: () => true,
        async ingestAppKnowledge(items) {
            pushedItems.push(...items);
            return { accepted: true };
        }
    };
    try {
        ensureCanonicalSqliteSchema(db);
        // Mapped legacy parent row lacking sync_uuid (must be deferred, never P-mem-42)
        db.prepare(`INSERT INTO ide_agent_memory (id, project, pg_id, category, content, status, sync_uuid, hydra_synced) VALUES (42, 'P', 1001, 'decision', 'deferred parent', 'SUPERSEDED', NULL, 0)`).run();
        // Child with valid sync_uuid pointing to deferred parent 42 (must also be deferred)
        db.prepare(`INSERT INTO ide_agent_memory (id, project, pg_id, category, content, status, supersedes_id, sync_uuid, hydra_synced) VALUES (43, 'P', 1002, 'decision', 'child of deferred parent', 'ACTIVE', 42, '77777777-1111-4111-8111-777777777777', 0)`).run();
        // Independent row with valid sync_uuid and no unresolved lineage (must push normally)
        db.prepare(`INSERT INTO ide_agent_memory (id, project, pg_id, category, content, status, sync_uuid, hydra_synced) VALUES (44, 'P', 1003, 'lesson', 'ready row', 'ACTIVE', '88888888-2222-4222-8222-888888888888', 0)`).run();

        const res = await pushHydraProjectMemory('P', db, fakeClient);
        assert.equal(res.pushedCount, 1, 'Only the row with durable sync_uuid and resolved lineage should push');
        assert.equal(pushedItems.length, 1);
        assert.equal(pushedItems[0].id, 'P-mem-88888888-2222-4222-8222-888888888888');
        assert.equal(db.prepare(`SELECT hydra_synced FROM ide_agent_memory WHERE id = 42`).get().hydra_synced, 0);
        assert.equal(db.prepare(`SELECT hydra_synced FROM ide_agent_memory WHERE id = 43`).get().hydra_synced, 0);
        assert.equal(db.prepare(`SELECT hydra_synced FROM ide_agent_memory WHERE id = 44`).get().hydra_synced, 1);
    } finally {
        if (prevAllow === undefined) delete process.env.HYDRADB_ALLOW_TEST_PUSH;
        else process.env.HYDRADB_ALLOW_TEST_PUSH = prevAllow;
        db.close();
    }
});
