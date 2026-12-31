/**
 * @module test_sqlite_memory
 * Integration tests for SQLite project-scoped memory isolation.
 * Verifies that project-scoped memories are stored in SQLite and
 * remain invisible to global (non-project) searches.
 */

import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { addMemory, searchMemory } from '../src/memory-engine.js';
import { nuggetRemember, nuggetNudges, nuggetForget, nuggetList } from '../src/nuggets-engine.js';
import { DatabaseSync } from 'node:sqlite';
import {
    closeAllDatabases,
    isSqliteCorruptionError,
    withTransaction,
    withDbSyncLock,
    withGlobalNuggetLock,
    cosineSimilarity,
    encodeEmbeddingBlob,
    decodeEmbeddingBlob,
    buildFtsMatchQuery,
    searchMemoryFts,
    ensureCanonicalSqliteSchema,
    getProjectDb,
    pullProjectMemory,
    pushProjectMemory,
    pushHydraProjectMemory,
    isHydraTestPushAllowed,
    getHydraClient,
    parseUtcTimestamp,
    normalizePgTagsToJson,
    resolveProjectDbPath
} from '../src/sqlite-engine.js';
import { getSqliteDb, closeSqliteDb, getStorageMode, setStorageMode } from '../src/storage-adapter.js';
import { migrateLegacyDatabase } from '../bin/cli.js';
import { pool, endPoolIfInitialized } from '../db/pool.js';

const testProject = `test_sqlite_${Date.now()}`;

test('SQLite project-scoped memory isolation', async (t) => {

    await t.test('should add a project-scoped memory to SQLite', async () => {
        const res = await addMemory({
            category: 'lessons',
            content: 'Testing project separation with SQLite! This should only appear for test project.',
            project: testProject,
            tags: ['test', 'sqlite'],
            force: true
        });
        const text = res.content[0].text;

        assert.ok(text.includes('SQLite project DB'), `Expected SQLite confirmation, got: ${text}`);
    });

    await t.test('should find project memory when searching with active_project', async () => {
        const res = await searchMemory({
            category: 'lessons',
            query: 'SQLite project separation',
            limit: 3,
            active_project: testProject
        });
        const text = res.content[0].text;
        assert.ok(text.includes('Memory Retrieval'), 'Should return retrieval header');
    });

    await t.test('should find project memory when searching with project alias', async () => {
        const res = await searchMemory({
            category: 'lessons',
            query: 'SQLite project separation',
            limit: 3,
            project: testProject
        });
        const text = res.content[0].text;
        assert.ok(text.includes('Memory Retrieval'), 'Should return retrieval header');
    });

    await t.test('should remember and retrieve nugget using project parameter alias', async () => {
        const remRes = await nuggetRemember({
            key: 'test_framework_preference',
            value: 'Always use node:test for unit testing in this project',
            kind: 'project',
            project: testProject
        });
        assert.ok(remRes.content[0].text.includes('SQLite (.agent/context.db)'), 'Should persist nugget to SQLite with project alias');

        const nudgeRes = await nuggetNudges({
            query: 'unit testing framework',
            project: testProject
        });
        assert.ok(nudgeRes.content[0].text.includes('test_framework_preference'), 'Should retrieve project nugget using project alias');

        await nuggetForget({
            key: 'test_framework_preference',
            project: testProject
        });
    });

    await t.test('should return results when searching without project (global only)', async () => {
        const res = await searchMemory({
            category: 'lessons',
            query: 'SQLite project separation',
            limit: 3
        });
        const text = res.content[0].text;
        assert.ok(text.includes('Memory Retrieval'), 'Should return retrieval header');
    });

    await t.test('migrateLegacyDatabase safely copies memory.db to context.db', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-test-migration-'));
        const agentDir = path.join(tmpDir, '.agent');
        fs.mkdirSync(agentDir, { recursive: true });
        
        const legacyDb = path.join(agentDir, 'memory.db');
        fs.writeFileSync(legacyDb, 'dummy sqlite content');

        const migrated = migrateLegacyDatabase(tmpDir);
        assert.strictEqual(migrated, true);
        
        const contextDb = path.join(agentDir, 'context.db');
        assert.ok(fs.existsSync(contextDb), 'context.db should exist after migration');
        assert.strictEqual(fs.readFileSync(contextDb, 'utf-8'), 'dummy sqlite content');

        // Second call should return false (already migrated)
        assert.strictEqual(migrateLegacyDatabase(tmpDir), false);

        // Cleanup
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    await t.test('SEC-01: cleanStaleMcpSchemas rejects malicious relative HOME path before filesystem operations', async () => {
        const { cleanStaleMcpSchemas } = await import('../bin/cli.js');
        const prevHome = process.env.HOME;
        try {
            process.env.HOME = '../../etc';
            assert.throws(
                () => cleanStaleMcpSchemas(),
                /Invalid HOME directory path/
            );
        } finally {
            if (prevHome === undefined) delete process.env.HOME;
            else process.env.HOME = prevHome;
        }
    });

    t.after(async () => {

        closeAllDatabases();
        closeSqliteDb();
        try {
            fs.rmSync(path.join(os.homedir(), '.krusch-context', 'projects', testProject), { recursive: true, force: true });
        } catch {}
        await pool.end();
    });
});

test('Wave 1B regressions: SQLite corruption guard, transactions, codecs, FTS, SQLITE_PATH, adapter isolation, pool shutdown', async (t) => {

    await t.test('endPoolIfInitialized returns false when pool is uninitialized', async () => {
        // After previous suite called pool.end(), wait: pool Proxy instantiated _pool and end() did not clear _pool.
        // Verify via fresh dynamic check in isolated env or assert boolean return contract.
        const { execFileSync } = await import('node:child_process');
        const out = execFileSync(process.execPath, [
            '--input-type=module',
            '-e',
            "import { endPoolIfInitialized } from './db/pool.js'; console.log(JSON.stringify(await endPoolIfInitialized()));"
        ], {
            cwd: path.resolve(path.dirname(new URL(import.meta.url).pathname), '..'),
            encoding: 'utf8'
        }).trim();
        assert.strictEqual(out, 'false');
    });

    await t.test('MG-01: isSqliteCorruptionError distinguishes genuine corruption from transient errors', () => {
        assert.strictEqual(isSqliteCorruptionError({ code: 'SQLITE_BUSY', message: 'database is locked' }), false);
        assert.strictEqual(isSqliteCorruptionError({ code: 'SQLITE_LOCKED', message: 'database table is locked' }), false);
        assert.strictEqual(isSqliteCorruptionError({ code: 'EACCES', message: 'permission denied' }), false);
        assert.strictEqual(isSqliteCorruptionError({ code: 'EROFS', message: 'read-only file system' }), false);
        assert.strictEqual(isSqliteCorruptionError({ code: 'ENOSPC', message: 'no space left on device' }), false);
        assert.strictEqual(isSqliteCorruptionError({ code: 'EMFILE', message: 'too many open files' }), false);
        assert.strictEqual(isSqliteCorruptionError({ errcode: 5, message: 'database is locked' }), false);
        assert.strictEqual(isSqliteCorruptionError({ code: 'ERR_SQLITE_ERROR', errcode: 8, message: 'attempt to write a readonly database' }), false);

        assert.strictEqual(isSqliteCorruptionError({ code: 'SQLITE_CORRUPT', message: 'database disk image is malformed' }), true);
        assert.strictEqual(isSqliteCorruptionError({ code: 'SQLITE_NOTADB', message: 'file is not a database' }), true);
        assert.strictEqual(isSqliteCorruptionError({ errcode: 11, message: 'malformed' }), true);
        assert.strictEqual(isSqliteCorruptionError(new Error('SQLite quick_check failed: row 3 missing')), true);
        assert.strictEqual(isSqliteCorruptionError(new Error('database disk image is malformed')), true);
        assert.strictEqual(isSqliteCorruptionError(new Error('file is not a database')), true);
    });

    await t.test('MG-01: SQLITE_BUSY does NOT trigger .corrupt rotation', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-busy-test-'));
        const dbFile = path.join(tmpDir, 'context.db');
        const holder = new DatabaseSync(dbFile);
        const prevPath = process.env.SQLITE_PATH;
        try {
            holder.exec('CREATE TABLE t (id INTEGER PRIMARY KEY);');
            holder.exec('BEGIN EXCLUSIVE; INSERT INTO t VALUES (1);');
            process.env.SQLITE_PATH = dbFile;
            closeAllDatabases();

            await assert.rejects(
                () => getProjectDb(`test_busy_${Date.now()}`),
                /locked|busy/i
            );
            const files = fs.readdirSync(tmpDir);
            assert.ok(files.includes('context.db'), 'Live DB file must remain in place');
            assert.strictEqual(
                files.some((f) => f.includes('.corrupt.')),
                false,
                `Must NOT rotate DB to .corrupt.* on SQLITE_BUSY, found: ${files.join(', ')}`
            );
        } finally {
            if (prevPath === undefined) delete process.env.SQLITE_PATH;
            else process.env.SQLITE_PATH = prevPath;
            try { holder.exec('ROLLBACK'); } catch {}
            try { holder.close(); } catch {}
            closeAllDatabases();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    await t.test('MG-01/MG-48: withTransaction uses nested savepoints, external tx savepoints, and rejects async/thenables before invoking', async () => {
        const db = new DatabaseSync(':memory:');
        try {
            db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);');
            withTransaction(db, () => {
                db.prepare('INSERT INTO items (name) VALUES (?)').run('outer-keep');
                assert.throws(() => {
                    withTransaction(db, () => {
                        db.prepare('INSERT INTO items (name) VALUES (?)').run('inner-rollback');
                        throw new Error('inner boom');
                    });
                }, /inner boom/);
                withTransaction(db, () => {
                    db.prepare('INSERT INTO items (name) VALUES (?)').run('inner-keep');
                });
            });

            // External caller-started BEGIN transaction uses savepoint
            db.exec('BEGIN');
            db.prepare('INSERT INTO items (name) VALUES (?)').run('ext-keep');
            assert.throws(() => {
                withTransaction(db, () => {
                    db.prepare('INSERT INTO items (name) VALUES (?)').run('ext-sp-rollback');
                    throw new Error('ext sp boom');
                });
            }, /ext sp boom/);
            db.exec('COMMIT');

            // Async function callback must be rejected BEFORE invocation (no post-rollback write)
            let asyncInvoked = false;
            assert.throws(() => {
                withTransaction(db, async () => {
                    asyncInvoked = true;
                    await Promise.resolve();
                    db.prepare('INSERT INTO items (name) VALUES (?)').run('async-post-rollback');
                    return 'should-reject';
                });
            }, TypeError);
            assert.strictEqual(asyncInvoked, false, 'Async callback must not be invoked');

            // Custom thenable must NOT have its .then handler assimilated/executed
            let thenInvoked = false;
            assert.throws(() => {
                withTransaction(db, () => ({
                    then(resolve) {
                        thenInvoked = true;
                        db.prepare('INSERT INTO items (name) VALUES (?)').run('thenable-write');
                        resolve('nope');
                    }
                }));
            }, TypeError);
            assert.strictEqual(thenInvoked, false, 'Custom thenable must never be executed');

            // Drain event loop to ensure no deferred async write leaked
            await new Promise((r) => setImmediate(r));
            await new Promise((r) => setImmediate(r));

            const rows = db.prepare('SELECT name FROM items ORDER BY id ASC').all().map((r) => r.name);
            assert.deepStrictEqual(rows, ['outer-keep', 'inner-keep', 'ext-keep']);
        } finally {
            db.close();
        }
    });

    await t.test('MG-27: cosineSimilarity returns 0 on mismatched length and codecs reject NaN/Infinity', () => {
        assert.strictEqual(cosineSimilarity([0.5], [0.5, 0.5, 0.5]), 0);
        assert.strictEqual(cosineSimilarity([1, 0], [1, 0]), 1);
        assert.strictEqual(cosineSimilarity([1, Number.NaN], [1, 0]), 0);

        assert.strictEqual(encodeEmbeddingBlob([0.1, Number.NaN, 0.3]), null);
        assert.strictEqual(encodeEmbeddingBlob([0.1, Number.POSITIVE_INFINITY, 0.3]), null);
        assert.strictEqual(encodeEmbeddingBlob(new Float32Array([0.1, Number.NEGATIVE_INFINITY])), null);
        assert.strictEqual(decodeEmbeddingBlob(new Float32Array([0.1, Number.NaN])), null);
        assert.strictEqual(decodeEmbeddingBlob(new Float32Array([0.1, Number.POSITIVE_INFINITY])), null);

        const validBlob = encodeEmbeddingBlob([0.25, 0.5, 0.75, 1.0]);
        assert.ok(validBlob instanceof Uint8Array);
        const decoded = decodeEmbeddingBlob(validBlob);
        assert.ok(decoded instanceof Float32Array);
        assert.strictEqual(decoded.length, 4);
    });

    await t.test('MG-24/MG-46: buildFtsMatchQuery preserves Unicode, searchMemoryFts returns null when empty, and validates selectCols', () => {
        const uniQuery = buildFtsMatchQuery(['café', 'naïve', '日本語', 'OR']);
        assert.ok(uniQuery.includes('"café"'), `Expected café in query: ${uniQuery}`);
        assert.ok(uniQuery.includes('"naïve"'), `Expected naïve in query: ${uniQuery}`);
        assert.ok(uniQuery.includes('"日本語"'), `Expected 日本語 in query: ${uniQuery}`);
        assert.strictEqual(buildFtsMatchQuery(['!!!', 'a', '']), '');

        const db = new DatabaseSync(':memory:');
        try {
            ensureCanonicalSqliteSchema(db);
            assert.strictEqual(searchMemoryFts(db, ['!!!', 'x'], { includeAllActive: true }), null);
            assert.throws(
                () => searchMemoryFts(db, ['hello'], { includeAllActive: true, selectCols: 'id, (SELECT 1)' }),
                /Invalid selectCols column/
            );

            // Drop trg_ide_memory_fts_au and update a row; ensureCanonicalSqliteSchema should detect missing trigger and rebuild FTS
            db.prepare('INSERT INTO ide_agent_memory (category, content, status) VALUES (?, ?, ?)').run('lesson', 'alpha initial token', 'ACTIVE');
            db.exec('DROP TRIGGER trg_ide_memory_fts_au;');
            db.prepare('UPDATE ide_agent_memory SET content = ? WHERE id = 1').run('omega rebuilt token');
            assert.strictEqual(searchMemoryFts(db, ['omega'], { includeAllActive: true }).length, 0);
            ensureCanonicalSqliteSchema(db);
            const rebuiltHits = searchMemoryFts(db, ['omega'], { includeAllActive: true });
            assert.strictEqual(rebuiltHits.length, 1);
            assert.strictEqual(rebuiltHits[0].id, 1);
        } finally {
            db.close();
        }
    });

    await t.test('MG-09/MG-45: SQLITE_PATH override and per-workspace storage-adapter isolation with canonical schema', async () => {
        const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-ws-a-'));
        const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-ws-b-'));
        const tmpOverride = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-override-'));
        const overrideFile = path.join(tmpOverride, 'custom.db');
        const prevPath = process.env.SQLITE_PATH;
        try {
            delete process.env.SQLITE_PATH;
            closeSqliteDb();
            fs.mkdirSync(path.join(tmpA, '.git'), { recursive: true });
            fs.mkdirSync(path.join(tmpB, '.git'), { recursive: true });
            const dbA = getSqliteDb(tmpA);
            const dbB = getSqliteDb(tmpB);
            assert.notStrictEqual(dbA, dbB, 'Different workspaces must not share one singleton handle');
            assert.ok(fs.existsSync(path.join(tmpA, '.agent', 'context.db')));
            assert.ok(fs.existsSync(path.join(tmpB, '.agent', 'context.db')));

            const cols = new Set(dbA.prepare('PRAGMA table_info(ide_agent_memory)').all().map((c) => c.name));
            for (const reqCol of ['project', 'pg_synced', 'last_accessed_at', 'hydra_id', 'hydra_synced', 'embedding_blob']) {
                assert.ok(cols.has(reqCol), `Expected canonical column ${reqCol} in storage-adapter DB`);
            }
            const ftsTable = dbA.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ide_agent_memory_fts'").get();
            assert.ok(ftsTable, 'Expected ide_agent_memory_fts in storage-adapter DB');

            process.env.SQLITE_PATH = overrideFile;
            closeAllDatabases();
            closeSqliteDb();
            const dbOverride = await getProjectDb(`test_override_${Date.now()}`);
            assert.ok(dbOverride, 'Expected DB handle for SQLITE_PATH override');
            assert.ok(fs.existsSync(overrideFile), 'Expected DB file created at SQLITE_PATH override');
        } finally {
            if (prevPath === undefined) delete process.env.SQLITE_PATH;
            else process.env.SQLITE_PATH = prevPath;
            closeAllDatabases();
            closeSqliteDb();
            fs.rmSync(tmpA, { recursive: true, force: true });
            fs.rmSync(tmpB, { recursive: true, force: true });
            fs.rmSync(tmpOverride, { recursive: true, force: true });
        }
    });
});

test('Wave 2A regressions: PG sync parity, resolveLocalRef, UTC timestamps, nugget dedup, HydraDB guards, dbCache aliasing & symlink check', async (t) => {
    const mockSchemaRows = [
        { column_name: 'id', data_type: 'integer' },
        { column_name: 'project', data_type: 'character varying' },
        { column_name: 'category', data_type: 'character varying' },
        { column_name: 'content', data_type: 'text' },
        { column_name: 'tags', data_type: 'ARRAY' },
        { column_name: 'embedding', data_type: 'USER-DEFINED' },
        { column_name: 'status', data_type: 'character varying' },
        { column_name: 'supersedes_id', data_type: 'integer' },
        { column_name: 'superseded_by', data_type: 'integer' },
        { column_name: 'invalidated_reason', data_type: 'text' },
        { column_name: 'provenance', data_type: 'jsonb' },
        { column_name: 'valid_until', data_type: 'timestamp with time zone' },
        { column_name: 'sync_uuid', data_type: 'character varying' },
        { column_name: 'created_at', data_type: 'timestamp with time zone' },
        { column_name: 'updated_at', data_type: 'timestamp with time zone' }
    ];
    const mockIdxRows = [
        { indexname: 'idx_agent_memory_project_sync_uuid', indexdef: 'CREATE UNIQUE INDEX idx_agent_memory_project_sync_uuid ON ide_agent_memory (COALESCE(project, \'\'), sync_uuid) WHERE sync_uuid IS NOT NULL' },
        { indexname: 'idx_agent_nuggets_project_key', indexdef: 'CREATE UNIQUE INDEX idx_agent_nuggets_project_key ON ide_agent_nuggets (COALESCE(project, \'\'), key)' }
    ];

    await t.test('MG-14/MG-15: pullProjectMemory paginates with numeric IDs & microsecond cursors, parses tags, reconciles lineage/nuggets & preserves counters on nugget error', async () => {
        closeAllDatabases();
        const db = new DatabaseSync(':memory:');
        try {
            ensureCanonicalSqliteSchema(db);
            // Seed a local row whose id=999 would collide if resolveLocalRef returned raw PG id 999
            db.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, status, pg_id, pg_synced, hydra_synced) VALUES (999, 'test_pull_proj', 'decision', 'unrelated local row', 'ACTIVE', '100', 1, 1)`).run();
            // Seed a stale dead local row with same content as remote ACTIVE row (must NOT block pull)
            db.prepare(`INSERT INTO ide_agent_memory (project, category, content, status, pg_id, pg_synced) VALUES ('test_pull_proj', 'lesson', 'shared lesson text', 'INVALIDATED', '11', 1)`).run();
            // Seed an existing clean synced row that PG updates with SQL NULL reason
            db.prepare(`INSERT INTO ide_agent_memory (project, category, content, status, invalidated_reason, pg_id, pg_synced, hydra_synced) VALUES ('test_pull_proj', 'decision', 'old text', 'ACTIVE', 'old reason', '12', 1, 1)`).run();
            // Seed an unsynced local copy that should reconcile pg_id instead of duplicating
            db.prepare(`INSERT INTO ide_agent_memory (project, category, content, status, pg_id, pg_synced) VALUES ('test_pull_proj', 'bug', 'local unsynced bug', 'ACTIVE', NULL, 0)`).run();
            // Seed a clean synced project nugget that is ABSENT from remote PG (should be deleted) + a dirty nugget (must stay)
            db.prepare(`INSERT INTO ide_agent_nuggets (key, project, value, kind, pg_synced) VALUES ('stale_remote_deleted', 'test_pull_proj', 'old', 'project', 1)`).run();
            db.prepare(`INSERT INTO ide_agent_nuggets (key, project, value, kind, pg_synced) VALUES ('local_dirty', 'test_pull_proj', 'keep', 'project', 0)`).run();

            const tiedMicroTs = '2026-01-01 00:00:00.123456+00';
            const remoteRows = [
                { id: '1', category: 'lesson', content: 'tied row 1', tags: null, embedding: null, status: 'ACTIVE', supersedes_id: null, superseded_by: null, invalidated_reason: null, provenance: null, valid_until: null, sync_uuid: 'uuid-1', created_at: '2026-01-01T00:00:00.000Z', updated_at: tiedMicroTs, updated_at_cursor: tiedMicroTs },
                { id: '2', category: 'lesson', content: 'tied row 2', tags: null, embedding: null, status: 'ACTIVE', supersedes_id: null, superseded_by: null, invalidated_reason: null, provenance: null, valid_until: null, sync_uuid: 'uuid-2', created_at: '2026-01-01T00:00:00.000Z', updated_at: tiedMicroTs, updated_at_cursor: tiedMicroTs },
                { id: '10', category: 'lesson', content: 'tied row 10', tags: null, embedding: null, status: 'ACTIVE', supersedes_id: null, superseded_by: null, invalidated_reason: null, provenance: null, valid_until: null, sync_uuid: 'uuid-10', created_at: '2026-01-01T00:00:00.000Z', updated_at: tiedMicroTs, updated_at_cursor: tiedMicroTs },
                // Two distinct ACTIVE bugs with identical content & different UUIDs must both be inserted
                { id: '30', category: 'bug', content: 'twin bug text', tags: null, embedding: null, status: 'ACTIVE', supersedes_id: null, superseded_by: null, invalidated_reason: null, provenance: null, valid_until: null, sync_uuid: 'uuid-twin-a', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01 00:00:00.223456+00', updated_at_cursor: '2026-01-01 00:00:00.223456+00' },
                { id: '31', category: 'bug', content: 'twin bug text', tags: null, embedding: null, status: 'ACTIVE', supersedes_id: null, superseded_by: null, invalidated_reason: null, provenance: null, valid_until: null, sync_uuid: 'uuid-twin-b', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01 00:00:00.323456+00', updated_at_cursor: '2026-01-01 00:00:00.323456+00' },
                { id: '20', category: 'decision', content: 'child pointing to unmapped pg 999', tags: '["alpha","beta"]', embedding: null, status: 'ACTIVE', supersedes_id: 999, superseded_by: null, invalidated_reason: null, provenance: null, valid_until: '2027-01-02T03:04:05.000Z', sync_uuid: 'uuid-20', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-02 00:00:00.000000+00', updated_at_cursor: '2026-01-02 00:00:00.000000+00' },
                { id: '21', category: 'lesson', content: 'shared lesson text', tags: '{tag1,"tag,two",NULL}', embedding: null, status: 'ACTIVE', supersedes_id: null, superseded_by: null, invalidated_reason: null, provenance: null, valid_until: null, sync_uuid: 'uuid-21', created_at: '2026-01-03T00:00:00.000Z', updated_at: '2026-01-04 00:00:00.000000+00', updated_at_cursor: '2026-01-04 00:00:00.000000+00' },
                { id: '12', category: 'decision', content: 'new remote text', tags: null, embedding: null, status: 'ACTIVE', supersedes_id: null, superseded_by: null, invalidated_reason: null, provenance: null, valid_until: null, sync_uuid: 'uuid-12', created_at: '2026-01-05T00:00:00.000Z', updated_at: '2026-01-06 00:00:00.000000+00', updated_at_cursor: '2026-01-06 00:00:00.000000+00' },
                { id: '22', category: 'bug', content: 'local unsynced bug', tags: null, embedding: null, status: 'ACTIVE', supersedes_id: null, superseded_by: null, invalidated_reason: null, provenance: null, valid_until: null, sync_uuid: 'uuid-22', created_at: '2026-01-07T00:00:00.000Z', updated_at: '2026-01-08 00:00:00.000000+00', updated_at_cursor: '2026-01-08 00:00:00.000000+00' }
            ];

            const observedQueries = [];
            const cursorPool = {
                connect: async () => ({
                    release() {},
                    query: async (sql, params) => {
                        if (sql.includes('information_schema.columns')) return { rows: mockSchemaRows };
                        if (sql.includes('pg_indexes')) return { rows: mockIdxRows };
                        if (sql.includes('FROM ide_agent_memory')) {
                            observedQueries.push({ sql, params });
                            const [, cursorTs, cursorId, pageLimit] = params;
                            const cursorMs = parseUtcTimestamp(cursorTs).getTime();
                            const cursorMicro = String(cursorTs).match(/\.(\d+)/)?.[1]?.padEnd(6, '0').slice(0, 6) || '000000';
                            const cursorKey = `${String(cursorMs).padStart(16, '0')}.${cursorMicro}`;
                            const eligible = remoteRows.filter((r) => {
                                const rMs = parseUtcTimestamp(r.updated_at_cursor).getTime();
                                const rMicro = String(r.updated_at_cursor).match(/\.(\d+)/)?.[1]?.padEnd(6, '0').slice(0, 6) || '000000';
                                const rKey = `${String(rMs).padStart(16, '0')}.${rMicro}`;
                                return rKey > cursorKey || (rKey === cursorKey && Number(r.id) > Number(cursorId));
                            }).slice(0, pageLimit);
                            return { rows: eligible };
                        }
                        if (sql.includes('FROM ide_agent_nuggets')) {
                            return {
                                rows: [
                                    {
                                        key: 'surviving_nug',
                                        project: 'test_pull_proj',
                                        value: 'fresh',
                                        kind: 'project',
                                        embedding: null,
                                        created_at: '2026-01-01T00:00:00.000Z',
                                        updated_at: '2026-01-02T00:00:00.000Z'
                                    }
                                ]
                            };
                        }
                        return { rows: [], rowCount: 0 };
                    }
                })
            };

            // Reject fractional batchSize
            await assert.rejects(
                () => pullProjectMemory('test_pull_proj', db, cursorPool, { batchSize: 1.5 }),
                RangeError
            );

            // First bounded pull with maxRows: 1 must send LIMIT 1, pull exactly 1 memory (+1 nugget), and set hasMore=true
            const capRes = await pullProjectMemory('test_pull_proj', db, cursorPool, { maxRows: 1 });
            assert.strictEqual(capRes.ok, true);
            assert.strictEqual(db.prepare(`SELECT COUNT(*) AS c FROM ide_agent_memory WHERE pg_id IN ('1', '2', '10')`).get().c, 1);
            assert.strictEqual(capRes.pulledCount, 2, '1 memory row + 1 nugget row');
            assert.strictEqual(capRes.hasMore, true);
            assert.strictEqual(observedQueries[0].params[3], 1, 'maxRows=1 must cap SQL LIMIT to 1');
            assert.ok(observedQueries[0].sql.includes('ORDER BY ide_agent_memory.updated_at ASC, ide_agent_memory.id ASC'));

            // Second pull resumes from persisted microsecond cursor with batchSize: 2 across tied IDs 1, 2, 10
            const pullRes = await pullProjectMemory('test_pull_proj', db, cursorPool, { batchSize: 2 });
            assert.strictEqual(pullRes.ok, true);
            assert.strictEqual(pullRes.hasMore, false);
            assert.strictEqual(pullRes.deletedNuggets, 0, 'stale_remote_deleted was already reconciled on the first pull');

            const tiedIds = db.prepare(`SELECT pg_id FROM ide_agent_memory WHERE pg_id IN ('1', '2', '10') ORDER BY CAST(pg_id AS INTEGER)`).all().map((r) => String(r.pg_id));
            assert.deepStrictEqual(tiedIds, ['1', '2', '10'], 'Numeric cursor ordering must pull 1, 2, and 10 without skipping 2');

            const twins = db.prepare(`SELECT pg_id, sync_uuid FROM ide_agent_memory WHERE content = 'twin bug text' ORDER BY pg_id`).all();
            assert.strictEqual(twins.length, 2, 'Distinct remote UUIDs with identical content must both be persisted');

            const pulled20 = db.prepare(`SELECT supersedes_id, valid_until, created_at FROM ide_agent_memory WHERE pg_id = '20'`).get();
            assert.ok(pulled20);
            assert.strictEqual(pulled20.supersedes_id, null, 'Unmapped PG ref 999 must become NULL, not raw 999');
            assert.strictEqual(pulled20.created_at, '2026-01-01 00:00:00');
            assert.strictEqual(pulled20.valid_until, '2027-01-02 03:04:05');

            const pulled21 = db.prepare(`SELECT status, tags FROM ide_agent_memory WHERE pg_id = '21'`).get();
            assert.ok(pulled21, 'INVALIDATED local row with same text must not block pulling ACTIVE remote row');
            assert.strictEqual(pulled21.status, 'ACTIVE');
            assert.strictEqual(pulled21.tags, '["tag1","tag,two"]', 'Stored tags must be normalized without NULL');

            assert.strictEqual(normalizePgTagsToJson('{foo,NULL,"NULL"}'), '["foo","NULL"]');
            assert.strictEqual(normalizePgTagsToJson('["foo",null,"NULL"]'), '["foo","NULL"]');

            const updated12 = db.prepare(`SELECT content, invalidated_reason, hydra_synced FROM ide_agent_memory WHERE pg_id = '12'`).get();
            assert.strictEqual(updated12.content, 'new remote text');
            assert.strictEqual(updated12.invalidated_reason, null, 'Remote SQL NULL must clear local invalidated_reason');
            assert.strictEqual(Number(updated12.hydra_synced), 0, 'Remote pull update must reset hydra_synced = 0');

            const reconciled22 = db.prepare(`SELECT pg_id FROM ide_agent_memory WHERE content = 'local unsynced bug'`).all();
            assert.strictEqual(reconciled22.length, 1);
            assert.strictEqual(String(reconciled22[0].pg_id), '22');

            const remainingNugs = db.prepare(`SELECT key FROM ide_agent_nuggets ORDER BY key ASC`).all().map(r => r.key);
            assert.deepStrictEqual(remainingNugs, ['local_dirty', 'surviving_nug']);

            // Committed memory pulledCount must be preserved even if nugget pull fails
            const nugFailPool = {
                connect: async () => ({
                    release() {},
                    query: async (sql) => {
                        if (sql.includes('information_schema.columns')) return { rows: mockSchemaRows };
                        if (sql.includes('pg_indexes')) return { rows: mockIdxRows };
                        if (sql.includes('FROM ide_agent_memory')) {
                            return { rows: [{ id: '40', category: 'lesson', content: 'committed before nug fail', tags: null, embedding: null, status: 'ACTIVE', sync_uuid: 'uuid-40', updated_at: '2026-01-09 00:00:00+00', updated_at_cursor: '2026-01-09 00:00:00+00' }] };
                        }
                        if (sql.includes('FROM ide_agent_nuggets')) throw new Error('nugget read boom');
                        return { rows: [] };
                    }
                })
            };
            const partialFail = await pullProjectMemory('test_pull_proj', db, nugFailPool);
            assert.strictEqual(partialFail.ok, false);
            assert.strictEqual(partialFail.pulledCount, 1, 'Committed memory import count must be preserved on nugget failure');
        } finally {
            db.close();
            closeAllDatabases();
        }
    });

    await t.test('MG-13: pushProjectMemory fails closed on schema error, defers pg_synced until COMMIT, checks rowCount, and guards sync_gen', async () => {
        closeAllDatabases();
        const db = new DatabaseSync(':memory:');
        try {
            ensureCanonicalSqliteSchema(db);
            db.prepare(`INSERT INTO ide_agent_memory (category, content, status, pg_id, pg_synced) VALUES ('decision', 'insert me', 'ACTIVE', NULL, 0)`).run();
            db.prepare(`INSERT INTO ide_agent_memory (category, content, status, pg_id, pg_synced) VALUES ('decision', 'dirty missing remote', 'ACTIVE', '777', 0)`).run();

            // 1. Fail-closed when schema query throws
            const failingSchemaPool = {
                connect: async () => ({
                    release() {},
                    query: async () => { throw new Error('schema unreachable'); }
                })
            };
            const resFail = await pushProjectMemory('test_push_proj', db, failingSchemaPool);
            assert.strictEqual(resFail.ok, false);
            assert.strictEqual(db.prepare(`SELECT pg_synced FROM ide_agent_memory WHERE content = 'insert me'`).get().pg_synced, 0);

            // 2. Rollback leaves SQLite completely untouched (no phantom pg_id / pg_synced=1)
            closeAllDatabases();
            const rollbackPool = {
                connect: async () => ({
                    release() {},
                    query: async (sql) => {
                        if (sql.includes('information_schema.columns')) return { rows: mockSchemaRows };
                        if (sql.includes('pg_indexes')) return { rows: mockIdxRows };
                        if (sql.startsWith('BEGIN') || sql.startsWith('ROLLBACK')) return { rows: [] };
                        if (sql.includes('INSERT INTO ide_agent_memory')) return { rows: [{ id: '501' }], rowCount: 1 };
                        if (sql.includes('UPDATE ide_agent_memory')) throw new Error('simulated mid-tx failure');
                        return { rows: [], rowCount: 0 };
                    }
                })
            };
            const resRollback = await pushProjectMemory('test_push_proj', db, rollbackPool);
            assert.strictEqual(resRollback.ok, false);
            const afterRollback = db.prepare(`SELECT pg_id, pg_synced FROM ide_agent_memory WHERE content = 'insert me'`).get();
            assert.strictEqual(afterRollback.pg_id, null, 'PG rollback must NOT leave phantom pg_id in SQLite');
            assert.strictEqual(Number(afterRollback.pg_synced), 0);

            // 3. In-flight edit bumping sync_gen keeps row pg_synced = 0; rowCount=0 UPDATE keeps pg_synced = 0
            let sawScopedUpdate = false;
            const racePool = {
                connect: async () => ({
                    release() {},
                    query: async (sql) => {
                        if (sql.includes('information_schema.columns')) return { rows: mockSchemaRows };
                        if (sql.includes('pg_indexes')) return { rows: mockIdxRows };
                        if (sql.startsWith('BEGIN') || sql.startsWith('COMMIT')) return { rows: [] };
                        if (sql.includes('INSERT INTO ide_agent_memory')) {
                            // Simulate concurrent local edit while PG INSERT is in flight
                            db.prepare(`UPDATE ide_agent_memory SET content = 'insert me v2', pg_synced = 0 WHERE content = 'insert me'`).run();
                            return { rows: [{ id: '502' }], rowCount: 1 };
                        }
                        if (sql.includes('UPDATE ide_agent_memory')) {
                            sawScopedUpdate = sql.includes('AND project = $');
                            return { rows: [], rowCount: 0 }; // 0 rows matched on PG
                        }
                        return { rows: [], rowCount: 0 };
                    }
                })
            };
            const resRace = await pushProjectMemory('test_push_proj', db, racePool);
            assert.strictEqual(resRace.ok, true);
            assert.strictEqual(sawScopedUpdate, true, 'Dirty PG UPDATE must scope by AND project = $N');
            const afterRaceInsert = db.prepare(`SELECT pg_id, pg_synced FROM ide_agent_memory WHERE content = 'insert me v2'`).get();
            assert.strictEqual(String(afterRaceInsert.pg_id), '502', 'Must still record pg_id so next push UPDATEs instead of duplicating');
            assert.strictEqual(Number(afterRaceInsert.pg_synced), 0, 'Newer concurrent edit must stay pg_synced = 0');
            const afterZeroRowUpd = db.prepare(`SELECT pg_synced FROM ide_agent_memory WHERE pg_id = '777'`).get();
            assert.strictEqual(Number(afterZeroRowUpd.pg_synced), 0, 'PG UPDATE with rowCount=0 must NOT mark pg_synced = 1');
        } finally {
            db.close();
            closeAllDatabases();
        }
    });

    await t.test('MG-15/S2B-41/C2-04: UTC timestamp parsing, nuggetNudges/nuggetList dedup, project scoping, empty kinds, limit validation & error surfacing', async () => {
        const sqliteUtc = parseUtcTimestamp('2026-06-15 12:30:00');
        assert.strictEqual(sqliteUtc.toISOString(), '2026-06-15T12:30:00.000Z');
        assert.strictEqual(parseUtcTimestamp('not-a-timestamp'), null);

        const prevMode = getStorageMode();
        const proj = `test_nug_dedup_${Date.now()}`;
        try {
            setStorageMode('postgres');
            const localDb = await getProjectDb(proj);
            localDb.prepare(`INSERT INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced) VALUES (?, ?, ?, 'project', ?, '2026-06-15 12:00:00', 1)`)
                .run('shared_key', proj, 'sqlite local value', JSON.stringify([1, 0, 0, 0]));

            const queries = [];
            const mockPool = {
                connect: async () => ({
                    release() {},
                    query: async (sql, params) => {
                        queries.push({ sql, params });
                        return {
                            rows: [
                                { key: 'shared_key', project: proj, value: 'pg synced value', kind: 'project', distance: 0.01, created_at: '2026-06-15T11:00:00Z', updated_at: '2026-06-15T11:00:00Z', source: 'global' },
                                { key: 'global_key', project: null, value: 'global rule', kind: 'user', distance: 0.2, created_at: '2026-06-15T12:30:00Z', updated_at: '2026-06-15T12:30:00Z', source: 'global' }
                            ]
                        };
                    }
                })
            };

            const nudges = await nuggetNudges({
                query: 'shared_key',
                project: proj,
                kinds: [],
                limit: 5,
                _embedding: [1, 0, 0, 0],
                _pool: mockPool
            });
            const nudgeText = nudges.content[0].text;
            assert.strictEqual((nudgeText.match(/shared_key/g) || []).length, 1, 'Duplicate synced nugget must be deduped');
            assert.ok(queries[0].sql.includes('project = $'), 'PG nuggetNudges query must filter by project');

            const listed = await nuggetList({ project: proj, kinds: [], _pool: mockPool });
            const listText = listed.content[0].text;
            assert.ok(listText.includes('Nuggets List (2)'), `Expected deduped list count 2, got:\n${listText}`);
            assert.ok(listText.indexOf('global_key') < listText.indexOf('shared_key'), 'UTC sort must place 12:30Z before 12:00Z SQLite timestamp');

            await assert.rejects(
                () => nuggetNudges({ query: 'test', project: proj, limit: -1, _embedding: [1, 0, 0, 0], _pool: mockPool }),
                /Invalid limit/
            );

            // PG error must surface instead of claiming "No nuggets found"
            const deleteCalls = [];
            const errPool = {
                connect: async () => { throw new Error('pg down for test'); },
                query: async (sql, params) => {
                    deleteCalls.push({ sql, params });
                    throw new Error('pg delete unavailable');
                }
            };
            const listErr = await nuggetList({ project: proj, kinds: ['user'], _pool: errPool });
            assert.ok(listErr.content[0].text.includes('pg down for test'));

            const forgetRes = await nuggetForget({ key: 'shared_key', project: proj, _pool: errPool });
            assert.ok(forgetRes.content[0].text.includes('.agent/context.db'));
            assert.ok(forgetRes.content[0].text.includes('pg delete unavailable'));
            assert.strictEqual(deleteCalls.length, 1);
            assert.ok(deleteCalls[0].sql.includes('AND project = $2'), 'Project-scoped delete must use exact project equality');
            assert.ok(!deleteCalls[0].sql.includes('OR project IS NULL'), 'Project-scoped delete must never delete global NULL rows');
            assert.deepStrictEqual(deleteCalls[0].params, ['shared_key', proj]);
        } finally {
            setStorageMode(prevMode);
            closeAllDatabases();
            try { fs.rmSync(path.join(os.homedir(), '.krusch-context', 'projects', proj), { recursive: true, force: true }); } catch {}
        }
    });

    await t.test('MG-16: HYDRADB_ALLOW_TEST_PUSH=false disables test push, invalid created_at does not block batch, and closeAllDatabases resets Hydra cache', async () => {
        const prevAllow = process.env.HYDRADB_ALLOW_TEST_PUSH;
        const prevKey = process.env.HYDRADB_API_KEY;
        const prevDb = process.env.HYDRADB_DATABASE;
        const prevCol = process.env.HYDRADB_COLLECTION;
        const db = new DatabaseSync(':memory:');
        try {
            ensureCanonicalSqliteSchema(db);
            db.prepare(`INSERT INTO ide_agent_memory (category, content, status, created_at, hydra_synced) VALUES ('lesson', 'bad ts row', 'ACTIVE', 'not-a-date', 0)`).run();

            let ingested = null;
            const fakeHydra = {
                isConfigured: () => true,
                ingestAppKnowledge: async (items, opts) => {
                    ingested = { items, opts };
                    return { accepted: true };
                }
            };

            process.env.HYDRADB_ALLOW_TEST_PUSH = 'false';
            assert.strictEqual(isHydraTestPushAllowed(), false);
            const blockedFalse = await pushHydraProjectMemory('test_hydra_guard', db, fakeHydra);
            assert.strictEqual(blockedFalse.skipped, true);

            process.env.HYDRADB_ALLOW_TEST_PUSH = '0';
            assert.strictEqual(isHydraTestPushAllowed(), false);

            process.env.HYDRADB_ALLOW_TEST_PUSH = 'true';
            assert.strictEqual(isHydraTestPushAllowed(), true);
            const allowedTest = await pushHydraProjectMemory('test_hydra_guard', db, fakeHydra);
            assert.strictEqual(allowedTest.pushedCount, 1);
            assert.strictEqual(ingested.opts.collection, 'test_hydra_guard');
            assert.ok(!Number.isNaN(Date.parse(ingested.items[0].timestamp)), 'Invalid created_at must fall back to valid ISO timestamp');

            // Disjoint collection sanitization check (re-insert unsynced dot-named project)
            db.prepare(`INSERT INTO ide_agent_memory (project, category, content, status, created_at, hydra_synced) VALUES ('demo.a', 'lesson', 'dot col row', 'ACTIVE', '2026-01-01', 0)`).run();
            await pushHydraProjectMemory('demo.a', db, fakeHydra);
            const dotCol = ingested.opts.collection;
            assert.match(dotCol, /^demo_a__h[0-9a-f]{12}$/, 'Non-alnum project name must use disjoint __h<12hex> suffix');
            db.prepare(`INSERT INTO ide_agent_memory (project, category, content, status, created_at, hydra_synced) VALUES (?, 'lesson', 'clash col row', 'ACTIVE', '2026-01-01', 0)`).run(dotCol);
            await pushHydraProjectMemory(dotCol, db, fakeHydra);
            assert.notStrictEqual(ingested.opts.collection, dotCol, 'Project matching escaped name must hash to a disjoint collection');

            process.env.HYDRADB_API_KEY = 'k1';
            process.env.HYDRADB_DATABASE = 'db_one';
            process.env.HYDRADB_COLLECTION = 'col_one';
            const c1 = getHydraClient();
            process.env.HYDRADB_DATABASE = 'db_two';
            const c2 = getHydraClient();
            assert.notStrictEqual(c1, c2, 'Changing HYDRADB_DATABASE must invalidate cached Hydra client');

            closeAllDatabases();
            const c3 = getHydraClient();
            assert.notStrictEqual(c2, c3, 'closeAllDatabases must clear cached Hydra client');
        } finally {
            db.close();
            if (prevAllow === undefined) delete process.env.HYDRADB_ALLOW_TEST_PUSH;
            else process.env.HYDRADB_ALLOW_TEST_PUSH = prevAllow;
            if (prevKey === undefined) delete process.env.HYDRADB_API_KEY;
            else process.env.HYDRADB_API_KEY = prevKey;
            if (prevDb === undefined) delete process.env.HYDRADB_DATABASE;
            else process.env.HYDRADB_DATABASE = prevDb;
            if (prevCol === undefined) delete process.env.HYDRADB_COLLECTION;
            else process.env.HYDRADB_COLLECTION = prevCol;
            closeAllDatabases();
        }
    });

    await t.test('MG-10: dbCache shares one handle across aliases and rejects symlink escape outside project root', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-symlink-test-'));
        const prevProjectsDir = process.env.KRUSCH_PROJECTS_DIR;
        const prevPath = process.env.SQLITE_PATH;
        try {
            delete process.env.SQLITE_PATH;
            closeAllDatabases();

            const dbDefault = await getProjectDb('default');
            const dbEmpty = await getProjectDb('');
            assert.strictEqual(dbDefault, dbEmpty, 'Alias project names mapping to same DB path must share one handle');

            const fakeProj = path.join(tmpRoot, 'test_sym_proj');
            const outsideDir = path.join(tmpRoot, 'outside');
            fs.mkdirSync(path.join(fakeProj, '.agent'), { recursive: true });
            fs.mkdirSync(outsideDir, { recursive: true });
            const outsideFile = path.join(outsideDir, 'escape.db');
            fs.writeFileSync(outsideFile, '');
            fs.symlinkSync(outsideFile, path.join(fakeProj, '.agent', 'context.db'));

            process.env.KRUSCH_PROJECTS_DIR = tmpRoot;
            assert.throws(
                () => resolveProjectDbPath('test_sym_proj'),
                /symlink target escapes project root/i
            );
            assert.throws(
                () => getSqliteDb(fakeProj),
                /symlink target escapes project root/i
            );
        } finally {
            if (prevProjectsDir === undefined) delete process.env.KRUSCH_PROJECTS_DIR;
            else process.env.KRUSCH_PROJECTS_DIR = prevProjectsDir;
            if (prevPath === undefined) delete process.env.SQLITE_PATH;
            else process.env.SQLITE_PATH = prevPath;
            closeAllDatabases();
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    await t.test('Delta D2 regressions: parseSessionId, UTC ISO timestamps, fallback slug traversal, shared SQLITE_PATH isolation, PG conflict/lineage/schema cache & nuggets parity', async () => {
        const { parseSessionId } = await import('../src/text-utils.js');
        const { resolveFallbackAgentDir } = await import('../src/sqlite-engine.js');

        // parseSessionId strict safe-integer + separator validation
        assert.strictEqual(parseSessionId('', 1e40), null);
        assert.strictEqual(parseSessionId('[Session 2.5]'), null);
        assert.strictEqual(parseSessionId('Session: -7'), null);
        assert.strictEqual(parseSessionId('[Session -7]'), null);
        assert.strictEqual(parseSessionId('[Session 0]'), 0);
        assert.strictEqual(parseSessionId('[Session1]'), 1);
        assert.strictEqual(parseSessionId('[Session: 1]'), 1);
        assert.strictEqual(parseSessionId('Session-3'), 3);

        // parseUtcTimestamp timezone-free ISO with T separator
        assert.strictEqual(parseUtcTimestamp('2026-06-15T12:30:00').toISOString(), '2026-06-15T12:30:00.000Z');
        assert.strictEqual(parseUtcTimestamp('2026-06-15T12:30:00-07:00').toISOString(), '2026-06-15T19:30:00.000Z');

        // resolveFallbackAgentDir rejects '.' / '..' traversal
        assert.ok(resolveFallbackAgentDir('..').endsWith(path.join('.krusch-context', 'projects', 'default', '.agent')));
        assert.ok(resolveFallbackAgentDir('.').endsWith(path.join('.krusch-context', 'projects', 'default', '.agent')));

        // Concurrent getProjectDb shutdown: BOTH waiters must resolve to null (never closed handle)
        const shutRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-shut-'));
        const prevProjDir = process.env.KRUSCH_PROJECTS_DIR;
        const prevPath = process.env.SQLITE_PATH;
        try {
            delete process.env.SQLITE_PATH;
            process.env.KRUSCH_PROJECTS_DIR = shutRoot;
            closeAllDatabases();
            const p1 = getProjectDb('test_shut_proj');
            const p2 = getProjectDb('test_shut_proj');
            closeAllDatabases();
            const [r1, r2] = await Promise.all([p1, p2]);
            assert.strictEqual(r1, null);
            assert.strictEqual(r2, null);

            // LRU burst safety: 33 concurrent initializations must all remain usable
            const handles = await Promise.all(
                Array.from({ length: 33 }, (_, i) => getProjectDb(`test_lru_${i}`))
            );
            for (const h of handles) {
                assert.strictEqual(h.prepare('SELECT 1 AS ok').get().ok, 1);
            }
        } finally {
            closeAllDatabases();
            if (prevProjDir === undefined) delete process.env.KRUSCH_PROJECTS_DIR;
            else process.env.KRUSCH_PROJECTS_DIR = prevProjDir;
            if (prevPath === undefined) delete process.env.SQLITE_PATH;
            else process.env.SQLITE_PATH = prevPath;
            fs.rmSync(shutRoot, { recursive: true, force: true });
        }

        // pushProjectMemory: conflict updates mutable columns, second lineage pass resolves mutual refs, project isolation & per-pool schema cache
        const db = new DatabaseSync(':memory:');
        try {
            ensureCanonicalSqliteSchema(db);
            db.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, status, supersedes_id, superseded_by, pg_synced, sync_uuid) VALUES (1, 'proj_a', 'decision', 'old A', 'SUPERSEDED', NULL, 2, 0, 'uuid-mut-1')`).run();
            db.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, status, supersedes_id, superseded_by, pg_synced, sync_uuid) VALUES (2, 'proj_a', 'decision', 'new A', 'ACTIVE', 1, NULL, 0, 'uuid-mut-2')`).run();
            db.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, status, pg_synced, sync_uuid) VALUES (3, 'proj_b', 'lesson', 'belong to B', 'ACTIVE', 0, 'uuid-b-3')`).run();

            const insertSqls = [];
            const lineageUpdates = [];
            let seq = 100;
            const modernPool = {
                connect: async () => ({
                    release() {},
                    query: async (sql, params) => {
                        if (sql.includes('information_schema.columns')) return { rows: mockSchemaRows };
                        if (sql.includes('pg_indexes')) return { rows: mockIdxRows };
                        if (sql === 'BEGIN' || sql === 'COMMIT') return { rows: [] };
                        if (sql.includes('INSERT INTO ide_agent_memory')) {
                            insertSqls.push({ sql, params });
                            seq += 1;
                            return { rows: [{ id: String(seq) }], rowCount: 1 };
                        }
                        if (sql.includes('UPDATE ide_agent_memory')) {
                            lineageUpdates.push({ sql, params });
                            return { rows: [], rowCount: 1 };
                        }
                        return { rows: [], rowCount: 0 };
                    }
                })
            };

            const pushA = await pushProjectMemory('proj_a', db, modernPool);
            assert.strictEqual(pushA.ok, true);
            assert.strictEqual(insertSqls.length, 2, 'Must not export proj_b rows during proj_a push');
            assert.ok(insertSqls[0].sql.includes('content = EXCLUDED.content'), 'Conflict upsert must update mutable columns from EXCLUDED');
            assert.strictEqual(lineageUpdates.length, 1, 'Second PG lineage pass must repair forward superseded_by ref before COMMIT');
            assert.strictEqual(db.prepare(`SELECT pg_synced FROM ide_agent_memory WHERE id = 1`).get().pg_synced, 1);

            // Legacy pool lacking sync_uuid must NOT reuse modernPool cached schema
            let legacySawSyncUuid = false;
            const legacyPool = {
                connect: async () => ({
                    release() {},
                    query: async (sql) => {
                        if (sql.includes('information_schema.columns')) {
                            return { rows: mockSchemaRows.filter((r) => r.column_name !== 'sync_uuid') };
                        }
                        if (sql.includes('pg_indexes')) return { rows: [] };
                        if (sql === 'BEGIN' || sql === 'COMMIT') return { rows: [] };
                        if (sql.includes('INSERT INTO ide_agent_memory')) {
                            legacySawSyncUuid = sql.includes('sync_uuid');
                            return { rows: [{ id: '900' }], rowCount: 1 };
                        }
                        return { rows: [], rowCount: 0 };
                    }
                })
            };
            const pushB = await pushProjectMemory('proj_b', db, legacyPool);
            assert.strictEqual(pushB.ok, true);
            assert.strictEqual(legacySawSyncUuid, false, 'Legacy pool must inspect its own schema without leaking sync_uuid');
        } finally {
            db.close();
        }
    });

    await t.test('Delta D2 nuggets: shared SQLITE_PATH isolation, PG cache refresh preserving dirty edit & outage kinds fallback', async () => {
        const sharedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-nug-shared-'));
        const sharedDbFile = path.join(sharedDir, 'shared.db');
        const prevPath = process.env.SQLITE_PATH;
        const prevMode = getStorageMode();
        try {
            process.env.SQLITE_PATH = sharedDbFile;
            closeAllDatabases();
            setStorageMode('sqlite');

            await nuggetRemember({ key: 'theme', value: 'A-dark', project: 'test_proj_a', _embedding: [1, 0, 0, 0] });
            await nuggetRemember({ key: 'theme', value: 'B-light', project: 'test_proj_b', _embedding: [1, 0, 0, 0] });

            const db = await getProjectDb('test_proj_a');
            const rows = db.prepare(`SELECT project, value FROM ide_agent_nuggets WHERE key = 'theme' ORDER BY project`).all();
            assert.deepStrictEqual(rows.map((r) => [r.project, r.value]), [['test_proj_a', 'A-dark'], ['test_proj_b', 'B-light']]);

            await nuggetForget({ key: 'theme', project: 'test_proj_b' });
            const afterForgetB = db.prepare(`SELECT project, value FROM ide_agent_nuggets WHERE key = 'theme'`).all();
            assert.strictEqual(afterForgetB.length, 1);
            assert.strictEqual(afterForgetB[0].project, 'test_proj_a');

            // PG mode write refreshes clean local cache but preserves newer dirty local edit
            setStorageMode('postgres');
            db.prepare(`UPDATE ide_agent_nuggets SET pg_synced = 1 WHERE project = 'test_proj_a' AND key = 'theme'`).run();
            const okPgPool = {
                connect: async () => ({
                    release() {},
                    query: async () => ({ rows: [{ id: 1 }], rowCount: 1 })
                })
            };
            await nuggetRemember({ key: 'theme', value: 'A-pg-fresh', project: 'test_proj_a', _embedding: [1, 0, 0, 0], _pool: okPgPool });
            assert.strictEqual(
                db.prepare(`SELECT value FROM ide_agent_nuggets WHERE project = 'test_proj_a' AND key = 'theme'`).get().value,
                'A-pg-fresh'
            );

            // Pre-existing outage edit (unchanged during PG await) IS replaced by the recovered PG write
            db.prepare(`UPDATE ide_agent_nuggets SET value = 'A-outage-old', pg_synced = 0 WHERE project = 'test_proj_a' AND key = 'theme'`).run();
            await nuggetRemember({ key: 'theme', value: 'A-pg-recovered', project: 'test_proj_a', _embedding: [1, 0, 0, 0], _pool: okPgPool });
            const afterRecovered = db.prepare(`SELECT value, pg_synced FROM ide_agent_nuggets WHERE project = 'test_proj_a' AND key = 'theme'`).get();
            assert.strictEqual(afterRecovered.value, 'A-pg-recovered');
            assert.strictEqual(Number(afterRecovered.pg_synced), 1);

            // Concurrent local edit made DURING the PG await MUST NOT be clobbered by cache refresh
            const racePgPool = {
                connect: async () => ({
                    release() {},
                    query: async () => {
                        db.prepare(`UPDATE ide_agent_nuggets SET value = 'A-during-await-dirty', pg_synced = 0 WHERE project = 'test_proj_a' AND key = 'theme'`).run();
                        return { rows: [{ id: 1 }], rowCount: 1 };
                    }
                })
            };
            await nuggetRemember({ key: 'theme', value: 'A-pg-stale-in-flight', project: 'test_proj_a', _embedding: [1, 0, 0, 0], _pool: racePgPool });
            assert.strictEqual(
                db.prepare(`SELECT value FROM ide_agent_nuggets WHERE project = 'test_proj_a' AND key = 'theme'`).get().value,
                'A-during-await-dirty'
            );

            // PG outage fallback stores kind:'user' locally and kinds:['user'] read finds it
            const downPool = { connect: async () => { throw new Error('pg offline'); } };
            await nuggetRemember({ key: 'pref', value: 'terse answers', kind: 'user', project: 'test_proj_a', _embedding: [1, 0, 0, 0], _pool: downPool });
            const listedUser = await nuggetList({ project: 'test_proj_a', kinds: ['user'], _pool: downPool });
            assert.ok(listedUser.content[0].text.includes('pref'), 'Outage fallback must return saved user nugget for kinds:["user"]');
        } finally {
            setStorageMode(prevMode);
            closeAllDatabases();
            if (prevPath === undefined) delete process.env.SQLITE_PATH;
            else process.env.SQLITE_PATH = prevPath;
            fs.rmSync(sharedDir, { recursive: true, force: true });
        }
    });

    await t.test('pushProjectMemory handles UUID PG id columns without coercing UUIDs to NaN or passing legacy int pg_id to UPDATE', async () => {
        const db = new DatabaseSync(':memory:');
        try {
            ensureCanonicalSqliteSchema(db);
            db.prepare(
                `INSERT INTO ide_agent_memory (id, project, pg_id, category, content, status, pg_synced, sync_uuid)
                 VALUES (1, 'proj_uuid', '1696', 'lesson', 'legacy int row', 'ACTIVE', 0, 'uuid-legacy-1')`
            ).run();
            db.prepare(
                `INSERT INTO ide_agent_memory (id, project, pg_id, category, content, status, pg_synced, sync_uuid)
                 VALUES (2, 'proj_uuid', '22bde18c-f43e-4c0d-9216-240a605df202', 'lesson', 'uuid row', 'ACTIVE', 0, 'uuid-valid-2')`
            ).run();

            const uuidSchemaRows = [
                { column_name: 'id', data_type: 'uuid', schema_name: 'public' },
                { column_name: 'category', data_type: 'text', schema_name: 'public' },
                { column_name: 'content', data_type: 'text', schema_name: 'public' },
                { column_name: 'created_at', data_type: 'timestamp with time zone', schema_name: 'public' },
                { column_name: 'project', data_type: 'character varying', schema_name: 'public' },
                { column_name: 'tags', data_type: 'text', schema_name: 'public' },
                { column_name: 'embedding', data_type: 'USER-DEFINED', schema_name: 'public' }
            ];
            const inserted = [];
            const updated = [];
            const createdUuid = '99999999-1111-4222-8333-444444444444';
            const uuidPool = {
                connect: async () => ({
                    release() {},
                    query: async (sql, params) => {
                        if (sql.includes('information_schema.columns')) return { rows: uuidSchemaRows };
                        if (sql.includes('pg_indexes')) return { rows: [] };
                        if (sql === 'BEGIN' || sql === 'COMMIT') return { rows: [] };
                        if (sql.includes('INSERT INTO ide_agent_memory')) {
                            inserted.push({ sql, params });
                            return { rows: [{ id: createdUuid }], rowCount: 1 };
                        }
                        if (sql.includes('UPDATE ide_agent_memory')) {
                            updated.push({ sql, params });
                            return { rows: [], rowCount: 1 };
                        }
                        return { rows: [], rowCount: 0 };
                    }
                })
            };

            const res = await pushProjectMemory('proj_uuid', db, uuidPool);
            assert.strictEqual(res.ok, true);
            assert.strictEqual(res.pushedCount, 2);

            assert.strictEqual(inserted.length, 1, 'Legacy integer pg_id row must be re-inserted on UUID PG schema');
            assert.strictEqual(inserted[0].params[2], 'legacy int row');

            assert.strictEqual(updated.length, 1, 'Valid UUID row must use UPDATE path');
            assert.strictEqual(
                updated[0].params[4],
                '22bde18c-f43e-4c0d-9216-240a605df202',
                'UPDATE WHERE id must pass the exact UUID string (never NaN or legacy int)'
            );

            const row1 = db.prepare(`SELECT pg_id, pg_synced FROM ide_agent_memory WHERE id = 1`).get();
            const row2 = db.prepare(`SELECT pg_id, pg_synced FROM ide_agent_memory WHERE id = 2`).get();
            assert.strictEqual(row1.pg_id, createdUuid);
            assert.strictEqual(row1.pg_synced, 1);
            assert.strictEqual(row2.pg_id, '22bde18c-f43e-4c0d-9216-240a605df202');
            assert.strictEqual(row2.pg_synced, 1);

            // pullProjectMemory must use nil UUID cursor initially and persist/resume UUID cursor (never 0)
            const pullCursors = [];
            let pullCall = 0;
            const pulledUuid = '11111111-2222-4333-8444-555555555555';
            const uuidPullPool = {
                connect: async () => ({
                    release() {},
                    query: async (sql, params) => {
                        if (sql.includes('information_schema.columns')) return { rows: uuidSchemaRows };
                        if (sql.includes('pg_indexes')) return { rows: [] };
                        if (sql.includes('FROM ide_agent_memory')) {
                            pullCursors.push(params[1]);
                            pullCall += 1;
                            if (pullCall === 1) {
                                return {
                                    rows: [{
                                        id: pulledUuid,
                                        category: 'lesson',
                                        content: 'pulled uuid row',
                                        tags: null,
                                        embedding: null,
                                        created_at: '2026-12-27T00:00:00.000Z'
                                    }]
                                };
                            }
                            return { rows: [] };
                        }
                        if (sql.includes('FROM ide_agent_nuggets')) return { rows: [] };
                        return { rows: [] };
                    }
                })
            };

            const pull1 = await pullProjectMemory('proj_uuid', db, uuidPullPool);
            assert.strictEqual(pull1.ok, true);
            assert.strictEqual(pull1.pulledCount, 1);
            assert.strictEqual(pullCursors[0], '00000000-0000-0000-0000-000000000000', 'Initial UUID pull cursor must be nil UUID, not 0');

            const syncState = db.prepare(`SELECT cursor_id FROM ide_agent_sync_state WHERE project = 'proj_uuid'`).get();
            assert.strictEqual(syncState.cursor_id, pulledUuid);

            const pull2 = await pullProjectMemory('proj_uuid', db, uuidPullPool);
            assert.strictEqual(pull2.ok, true);
            assert.strictEqual(pull2.pulledCount, 0);
            assert.strictEqual(
                pullCursors[1],
                '00000000-0000-0000-0000-000000000000',
                'ID-only legacy UUID schema must rescan from nil UUID so newly inserted lower UUIDs are never skipped'
            );
        } finally {
            db.close();
        }
    });

    await t.test('Dual-Audit R01 Lens 2 regressions: OCC, global nugget push/fallback/dedup/forget, lineage backfill, changed pg_id, sync_uuid parity, overlap lookback, dim mismatch, schema retry & SAVEPOINT isolation', async () => {
        const sharedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-l2-sync-'));
        const sharedDbFile = path.join(sharedDir, 'shared.db');
        const prevPath = process.env.SQLITE_PATH;
        const prevMode = getStorageMode();
        const db = new DatabaseSync(':memory:');
        try {
            ensureCanonicalSqliteSchema(db);

            // 1. SQLite sync_uuid unique index parity allows same sync_uuid across distinct projects
            db.prepare(`INSERT INTO ide_agent_memory (project, category, content, status, sync_uuid) VALUES ('proj_a', 'lesson', 'same uuid A', 'ACTIVE', 'shared-uuid-1')`).run();
            db.prepare(`INSERT INTO ide_agent_memory (project, category, content, status, sync_uuid) VALUES ('proj_b', 'lesson', 'same uuid B', 'ACTIVE', 'shared-uuid-1')`).run();
            assert.strictEqual(db.prepare(`SELECT COUNT(*) AS c FROM ide_agent_memory WHERE sync_uuid = 'shared-uuid-1'`).get().c, 2);

            // 2. Nugget validation rejects traversal, %, and >128 char project/key
            await assert.rejects(() => nuggetRemember({ key: 'k', value: 'v', project: '../escape' }), /Invalid project identifier/);
            await assert.rejects(() => nuggetRemember({ key: 'k', value: 'v', project: 'bad%name' }), /Invalid project identifier/);
            await assert.rejects(() => nuggetRemember({ key: 'k', value: 'v', project: 'p'.repeat(129) }), /Invalid project identifier/);
            await assert.rejects(() => nuggetRemember({ key: 'k'.repeat(129), value: 'v', project: 'test_ok' }), /<= 128/);
            await assert.rejects(() => nuggetList({ project: '../escape' }), /Invalid project identifier/);
            await assert.rejects(() => nuggetNudges({ query: 'q', project: '../escape' }), /Invalid project identifier/);
            await assert.rejects(() => nuggetForget({ key: 'k', project: '../escape' }), /Invalid project identifier/);

            // 3. Global nugget outage fallback keeps project IS NULL and is readable in sqlite mode
            process.env.SQLITE_PATH = sharedDbFile;
            closeAllDatabases();
            setStorageMode('sqlite');
            const downPool = { connect: async () => { throw new Error('pg offline'); } };
            await nuggetRemember({ key: 'theme', value: 'proj-dark', kind: 'project', project: 'test_nug_scope', _embedding: [1, 0, 0, 0], _pool: downPool });
            await nuggetRemember({ key: 'theme', value: 'user-light', kind: 'user', project: 'test_nug_scope', _embedding: [1, 0, 0, 0], _pool: downPool });
            const nDb = await getProjectDb('test_nug_scope');
            const scopeRows = nDb.prepare(`SELECT project, value, kind FROM ide_agent_nuggets WHERE key = 'theme' ORDER BY kind`).all();
            assert.deepStrictEqual(
                scopeRows.map((r) => [r.project, r.value, r.kind]),
                [['test_nug_scope', 'proj-dark', 'project'], [null, 'user-light', 'user']]
            );
            const userList = await nuggetList({ project: 'test_nug_scope', kinds: ['user'], _pool: downPool });
            assert.ok(userList.content[0].text.includes('theme'));
            const userNudge = await nuggetNudges({ query: 'user-light', project: 'test_nug_scope', kinds: ['user'], _embedding: [1, 0, 0, 0], _pool: downPool });
            assert.ok(userNudge.content[0].text.includes('user-light'));

            // 4. nuggetNudges global dedup & authoritative revision beats closer stale embedding distance
            setStorageMode('postgres');
            nDb.prepare(`INSERT INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced) VALUES ('global_k', NULL, 'global old', 'user', '[1,0,0,0]', '2026-01-01 00:00:00', 1)`).run();
            nDb.prepare(`INSERT INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced) VALUES ('fresh_k', 'test_nug_scope', 'stale-local', 'project', '[1,0,0,0]', '2026-01-01 00:00:00', 1)`).run();
            const authPool = {
                connect: async () => ({
                    release() {},
                    query: async () => ({
                        rows: [
                            { key: 'global_k', project: null, value: 'global remote', kind: 'user', distance: 0.2, created_at: '2026-06-01T00:00:00Z', updated_at: '2026-06-01T00:00:00Z', source: 'global' },
                            { key: 'fresh_k', project: 'test_nug_scope', value: 'fresh-remote', kind: 'project', distance: 0.5, created_at: '2026-06-01T00:00:00Z', updated_at: '2026-06-01T00:00:00Z', source: 'global' }
                        ]
                    })
                })
            };
            const authNudges = await nuggetNudges({ query: 'test', project: 'test_nug_scope', limit: 5, _embedding: [1, 0, 0, 0], _pool: authPool });
            const authText = authNudges.content[0].text;
            assert.strictEqual((authText.match(/global_k/g) || []).length, 1, 'Global nugget must deduplicate to 1 entry');
            assert.ok(authText.includes('fresh-remote') && !authText.includes('stale-local'), 'Newer remote revision must beat closer stale cache value');

            // 5. nuggetForget: explicit project takes precedence over active_project: null
            nDb.prepare(`INSERT INTO ide_agent_nuggets (key, project, value, kind, pg_synced) VALUES ('shared_del', 'test_nug_scope', 'proj-val', 'project', 1)`).run();
            nDb.prepare(`INSERT INTO ide_agent_nuggets (key, project, value, kind, pg_synced) VALUES ('shared_del', NULL, 'global-val', 'user', 1)`).run();
            setStorageMode('sqlite');
            await nuggetForget({ key: 'shared_del', project: 'test_nug_scope', active_project: null });
            const leftShared = nDb.prepare(`SELECT project, value FROM ide_agent_nuggets WHERE key = 'shared_del'`).all();
            assert.strictEqual(leftShared.length, 1);
            assert.strictEqual(leftShared[0].project, null, 'project must take precedence over active_project: null');

            // 6. pushProjectMemory: does NOT coerce global NULL nuggets, enforces OCC + lifecycle guard, uses server updated_at on INSERT, isolates 22001 bad row, retries on 42P10
            const pushDb = new DatabaseSync(':memory:');
            try {
                ensureCanonicalSqliteSchema(pushDb);
                pushDb.prepare(`INSERT INTO ide_agent_nuggets (key, project, value, kind, pg_synced) VALUES ('g_only', NULL, 'gv', 'user', 0)`).run();
                pushDb.prepare(`INSERT INTO ide_agent_nuggets (key, project, value, kind, pg_synced) VALUES ('p_only', 'proj_occ', 'pv', 'project', 0)`).run();
                pushDb.prepare(`INSERT INTO ide_agent_memory (id, project, pg_id, category, content, status, sync_uuid, pg_synced, remote_updated_at, created_at, updated_at) VALUES (1, 'proj_occ', '50', 'invariant', 'stale active edit', 'ACTIVE', 'u-occ-1', 0, '2026-01-01T00:00:00.000Z', '2026-01-01 00:00:00', '2026-01-02 00:00:00')`).run();
                pushDb.prepare(`INSERT INTO ide_agent_memory (id, project, pg_id, category, content, status, sync_uuid, pg_synced, created_at, updated_at) VALUES (2, 'proj_occ', NULL, 'lesson', 'delayed offline insert', 'ACTIVE', 'u-del-2', 0, '2025-12-10 00:00:00', '2025-12-10 00:00:00')`).run();
                pushDb.prepare(`INSERT INTO ide_agent_memory (id, project, pg_id, category, content, status, sync_uuid, pg_synced, embedding) VALUES (3, 'proj_occ', NULL, 'lesson', 'oversized bad row', 'ACTIVE', 'u-bad-3', 0, '[1,2]')`).run();

                const nugPushParams = [];
                let sawOccWhere = false;
                let sawLifecycleGuard = false;
                let sawServerUpdatedAt = false;
                let schemaAttempts = 0;
                let threw42P10Once = false;
                const occPool = {
                    connect: async () => ({
                        release() {},
                        query: async (sql, params) => {
                            if (sql.includes('information_schema.columns')) {
                                schemaAttempts += 1;
                                return { rows: mockSchemaRows };
                            }
                            if (sql.includes('pg_indexes')) return { rows: mockIdxRows };
                            if (sql.includes('pg_attribute')) return { rows: [{ vec_type: 'vector(4)' }] };
                            if (sql.startsWith('BEGIN') || sql.startsWith('COMMIT') || sql.startsWith('ROLLBACK') || sql.startsWith('SAVEPOINT') || sql.startsWith('RELEASE')) {
                                return { rows: [], rowCount: 0 };
                            }
                            if (sql.includes('INSERT INTO ide_agent_memory')) {
                                if (!threw42P10Once) {
                                    threw42P10Once = true;
                                    const err = new Error('conflict constraint changed');
                                    err.code = '42P10';
                                    throw err;
                                }
                                if (params[2] === 'oversized bad row') {
                                    const err = new Error('value too long');
                                    err.code = '22001';
                                    throw err;
                                }
                                sawServerUpdatedAt = sql.includes('CURRENT_TIMESTAMP');
                                return { rows: [{ id: '99', updated_at_cursor: '2026-12-20T00:00:00.000Z' }], rowCount: 1 };
                            }
                            if (sql.includes('UPDATE ide_agent_memory')) {
                                sawOccWhere = sql.includes('updated_at <= $');
                                sawLifecycleGuard = sql.includes("status IN ('INVALIDATED', 'SUPERSEDED')");
                                return { rows: [], rowCount: 0 }; // remote newer -> OCC conflict
                            }
                            if (sql.includes('INSERT INTO ide_agent_nuggets')) {
                                nugPushParams.push(params);
                                return { rows: [{ id: 1 }], rowCount: 1 };
                            }
                            return { rows: [], rowCount: 0 };
                        }
                    })
                };
                const resPush = await pushProjectMemory('proj_occ', pushDb, occPool);
                assert.strictEqual(resPush.ok, true);
                assert.strictEqual(schemaAttempts >= 2, true, '42P10 must invalidate schema cache and retry once');
                assert.strictEqual(sawServerUpdatedAt, true, 'INSERT must assign server-side updated_at = CURRENT_TIMESTAMP');
                assert.strictEqual(sawOccWhere, true, 'Dirty UPDATE must guard updated_at <= remote_updated_at');
                assert.strictEqual(sawLifecycleGuard, true, 'Dirty UPDATE must protect terminal remote lifecycle states');
                assert.strictEqual(resPush.conflicts?.length, 1, 'rowCount=0 OCC miss must report conflict');
                assert.strictEqual(resPush.skippedRows?.length, 1, '22001 bad row must be isolated via SAVEPOINT');
                assert.strictEqual(pushDb.prepare(`SELECT pg_synced FROM ide_agent_memory WHERE id = 2`).get().pg_synced, 1, 'Valid row must commit despite isolated bad row');
                assert.strictEqual(pushDb.prepare(`SELECT pg_synced FROM ide_agent_memory WHERE id = 3`).get().pg_synced, 0, 'Bad 22001 row must remain dirty');
                assert.strictEqual(nugPushParams.find((p) => p[1] === 'g_only')[0], null, 'Global nugget must push with project=null');
                assert.strictEqual(pushDb.prepare(`SELECT project FROM ide_agent_nuggets WHERE key = 'g_only'`).get().project, null, 'Global nugget local project must stay NULL');

                // 7. Bounded-pull lineage backfill (child arrives in page 1, parent in page 2) + changed pg_id reconciliation + overlap lookback
                const linDb = new DatabaseSync(':memory:');
                try {
                    ensureCanonicalSqliteSchema(linDb);
                    linDb.prepare(`INSERT INTO ide_agent_memory (id, project, pg_id, category, content, status, sync_uuid, pg_synced) VALUES (1, 'proj_lin', '2', 'lesson', 'moved old', 'ACTIVE', 'uuid-moved', 1)`).run();
                    const pageRows = [
                        { id: '20', category: 'decision', content: 'child row', tags: null, embedding: null, status: 'ACTIVE', supersedes_id: 10, superseded_by: null, sync_uuid: 'uuid-child', updated_at: '2026-01-01T10:01:00.000Z', updated_at_cursor: '2026-01-01T10:01:00.000Z' },
                        { id: '10', category: 'decision', content: 'parent row', tags: null, embedding: null, status: 'SUPERSEDED', supersedes_id: null, superseded_by: 20, sync_uuid: 'uuid-parent', updated_at: '2026-01-01T10:05:00.000Z', updated_at_cursor: '2026-01-01T10:05:00.000Z' },
                        { id: '7', category: 'lesson', content: 'moved new', tags: null, embedding: null, status: 'ACTIVE', supersedes_id: null, superseded_by: null, sync_uuid: 'uuid-moved', updated_at: '2026-01-01T10:06:00.000Z', updated_at_cursor: '2026-01-01T10:06:00.000Z' }
                    ];
                    const linQueries = [];
                    const linPool = {
                        connect: async () => ({
                            release() {},
                            query: async (sql, params) => {
                                if (sql.includes('information_schema.columns')) return { rows: mockSchemaRows };
                                if (sql.includes('pg_indexes')) return { rows: mockIdxRows };
                                if (sql.includes('FROM ide_agent_memory')) {
                                    linQueries.push(params);
                                    const [, cTs, , lim] = params;
                                    const cMs = parseUtcTimestamp(cTs).getTime();
                                    return { rows: pageRows.filter((r) => parseUtcTimestamp(r.updated_at).getTime() > cMs).slice(0, lim) };
                                }
                                if (sql.includes('FROM ide_agent_nuggets')) return { rows: [] };
                                return { rows: [] };
                            }
                        })
                    };
                    await pullProjectMemory('proj_lin', linDb, linPool, { maxRows: 1 });
                    await pullProjectMemory('proj_lin', linDb, linPool, { maxRows: 1 });
                    await pullProjectMemory('proj_lin', linDb, linPool, { maxRows: 5 });
                    const childRow = linDb.prepare(`SELECT id, supersedes_id, pg_supersedes_id FROM ide_agent_memory WHERE sync_uuid = 'uuid-child'`).get();
                    const parentRow = linDb.prepare(`SELECT id, superseded_by, pg_superseded_by FROM ide_agent_memory WHERE sync_uuid = 'uuid-parent'`).get();
                    assert.strictEqual(childRow.supersedes_id, parentRow.id, 'Child supersedes_id must backfill when parent arrives in later bounded pull');
                    assert.strictEqual(parentRow.superseded_by, childRow.id, 'Parent superseded_by must link to child');
                    const movedRow = linDb.prepare(`SELECT pg_id, content FROM ide_agent_memory WHERE sync_uuid = 'uuid-moved'`).get();
                    assert.strictEqual(String(movedRow.pg_id), '7', 'Changed remote pg_id for existing sync_uuid must reconcile');
                    assert.strictEqual(movedRow.content, 'moved new', 'Reconciled row must receive updated remote content');

                    // Next incremental pull with has_more=0 must apply 5000ms lookback overlap
                    await pullProjectMemory('proj_lin', linDb, linPool);
                    const lastPullCursorMs = parseUtcTimestamp(linQueries[linQueries.length - 1][1]).getTime();
                    const savedCursorMs = parseUtcTimestamp('2026-01-01T10:06:00.000Z').getTime();
                    assert.strictEqual(savedCursorMs - lastPullCursorMs, 5000, 'Incremental pull must apply 5000ms lookback overlap');
                } finally {
                    linDb.close();
                }

                // 8. Dimension mismatch nulling on pull clears incompatible local vector
                const dimDb = new DatabaseSync(':memory:');
                try {
                    ensureCanonicalSqliteSchema(dimDb);
                    dimDb.prepare(`INSERT INTO ide_agent_memory (project, pg_id, category, content, status, embedding, sync_uuid, pg_synced) VALUES ('proj_dim', '1', 'lesson', 'dim row', 'ACTIVE', '[1,2,3,4]', 'u-dim-1', 1)`).run();
                    const dimPool = {
                        connect: async () => ({
                            release() {},
                            query: async (sql) => {
                                if (sql.includes('information_schema.columns')) return { rows: mockSchemaRows };
                                if (sql.includes('pg_indexes')) return { rows: mockIdxRows };
                                if (sql.includes('pg_attribute')) return { rows: [{ vec_type: 'vector(1536)' }] };
                                if (sql.includes('FROM ide_agent_memory')) {
                                    return { rows: [{ id: '1', category: 'lesson', content: 'dim row', tags: null, embedding: null, status: 'ACTIVE', sync_uuid: 'u-dim-1', updated_at: '2026-01-02T00:00:00.000Z', updated_at_cursor: '2026-01-02T00:00:00.000Z' }] };
                                }
                                if (sql.includes('FROM ide_agent_nuggets')) return { rows: [] };
                                return { rows: [] };
                            }
                        })
                    };
                    await pullProjectMemory('proj_dim', dimDb, dimPool);
                    assert.strictEqual(dimDb.prepare(`SELECT embedding FROM ide_agent_memory WHERE pg_id = '1'`).get().embedding, null);
                } finally {
                    dimDb.close();
                }
            } finally {
                pushDb.close();
            }
        } finally {
            db.close();
            setStorageMode(prevMode);
            closeAllDatabases();
            if (prevPath === undefined) delete process.env.SQLITE_PATH;
            else process.env.SQLITE_PATH = prevPath;
            fs.rmSync(sharedDir, { recursive: true, force: true });
        }
    });

    await t.test('Dual-Audit R02 Lens 2 regressions: whitespace scope, has_more migration, overlap/UUID pull continuation, pull dedup, lifecycle guards, atomic supersession groups, partial lineage, concurrent sync_gen, 2-phase pg_id swap, hydration invalidation, embedDim refresh/guard & nuggets tombstone/revision/shadowing', async () => {
        const { assertValidExplicitProject } = await import('../src/project-helper.js');
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r02-l2-'));
        const prevMode = getStorageMode();
        const prevPath = process.env.SQLITE_PATH;
        const sharedDbFile = path.join(tmpDir, 'shared.db');

        const baseSchemaRows = [
            { column_name: 'id', data_type: 'integer', schema_name: 'public' },
            { column_name: 'category', data_type: 'text', schema_name: 'public' },
            { column_name: 'content', data_type: 'text', schema_name: 'public' },
            { column_name: 'tags', data_type: 'text', schema_name: 'public' },
            { column_name: 'embedding', data_type: 'USER-DEFINED', schema_name: 'public' },
            { column_name: 'status', data_type: 'text', schema_name: 'public' },
            { column_name: 'supersedes_id', data_type: 'integer', schema_name: 'public' },
            { column_name: 'superseded_by', data_type: 'integer', schema_name: 'public' },
            { column_name: 'invalidated_reason', data_type: 'text', schema_name: 'public' },
            { column_name: 'provenance', data_type: 'jsonb', schema_name: 'public' },
            { column_name: 'valid_until', data_type: 'timestamp with time zone', schema_name: 'public' },
            { column_name: 'sync_uuid', data_type: 'uuid', schema_name: 'public' },
            { column_name: 'created_at', data_type: 'timestamp with time zone', schema_name: 'public' },
            { column_name: 'updated_at', data_type: 'timestamp with time zone', schema_name: 'public' }
        ];
        const baseIdxRows = [
            { indexname: 'idx_agent_memory_project_sync_uuid', indexdef: 'CREATE UNIQUE INDEX idx_agent_memory_project_sync_uuid ON ide_agent_memory (COALESCE(project, \'\'), sync_uuid) WHERE sync_uuid IS NOT NULL' },
            { indexname: 'idx_agent_nuggets_project_key', indexdef: 'CREATE UNIQUE INDEX idx_agent_nuggets_project_key ON ide_agent_nuggets (COALESCE(project, \'\'), key)' }
        ];

        try {
            // Item 2 (Astra #2): reject leading/trailing whitespace & preserve verbatim project in FTS
            assert.throws(() => assertValidExplicitProject('alpha '), /no leading or trailing whitespace/i);
            assert.throws(() => assertValidExplicitProject(' alpha'), /no leading or trailing whitespace/i);
            assert.throws(() => assertValidExplicitProject(`${'a'.repeat(128)} `), /Invalid project identifier/i);
            const ftsDb = new DatabaseSync(':memory:');
            try {
                ensureCanonicalSqliteSchema(ftsDb);
                ftsDb.prepare(`INSERT INTO ide_agent_memory (project, category, content, status) VALUES ('alpha', 'invariant', 'alpha secret tokenvalue', 'ACTIVE')`).run();
                const leaked = searchMemoryFts(ftsDb, ['tokenvalue'], { includeAllActive: true, project: 'alpha ' });
                assert.strictEqual(leaked.length, 0, 'FTS must not trim trailing whitespace to cross project scope');
            } finally {
                ftsDb.close();
            }

            // Item 3 (Carbon #1): legacy ide_agent_sync_state without has_more migrates cleanly
            const legDb = new DatabaseSync(':memory:');
            try {
                legDb.exec(`CREATE TABLE ide_agent_sync_state (project TEXT PRIMARY KEY, cursor_updated_at TEXT, cursor_id INTEGER DEFAULT 0, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP);`);
                legDb.exec(`CREATE TABLE ide_agent_memory (id INTEGER PRIMARY KEY AUTOINCREMENT, category TEXT NOT NULL, content TEXT NOT NULL, tags TEXT, embedding TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP);`);
                legDb.exec(`CREATE TABLE ide_agent_nuggets (key TEXT PRIMARY KEY, value TEXT NOT NULL, kind TEXT NOT NULL, embedding TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP);`);
                legDb.exec(`CREATE TABLE auditor_feedback (id INTEGER PRIMARY KEY AUTOINCREMENT, rule_id TEXT NOT NULL, feedback TEXT NOT NULL, weight REAL DEFAULT 1.0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);`);
                ensureCanonicalSqliteSchema(legDb);
                const cols = legDb.prepare(`PRAGMA table_info(ide_agent_sync_state)`).all().map((c) => c.name);
                assert.ok(cols.includes('has_more'), 'ensureCanonicalSqliteSchema must add has_more column to legacy ide_agent_sync_state');
            } finally {
                legDb.close();
            }

            // Item 4A (Astra #9): ID-only UUID continuation advances past page 1 when has_more = 1
            const idUuidDb = new DatabaseSync(':memory:');
            try {
                ensureCanonicalSqliteSchema(idUuidDb);
                const idOnlyUuidSchema = [
                    { column_name: 'id', data_type: 'uuid', schema_name: 'public' },
                    { column_name: 'category', data_type: 'text', schema_name: 'public' },
                    { column_name: 'content', data_type: 'text', schema_name: 'public' },
                    { column_name: 'tags', data_type: 'text', schema_name: 'public' },
                    { column_name: 'embedding', data_type: 'USER-DEFINED', schema_name: 'public' },
                    { column_name: 'sync_uuid', data_type: 'uuid', schema_name: 'public' }
                ];
                const uRows = [
                    { id: '00000000-0000-4000-8000-000000000001', category: 'lesson', content: 'u1', tags: null, embedding: null, sync_uuid: '10000000-0000-4000-8000-000000000001' },
                    { id: '00000000-0000-4000-8000-000000000002', category: 'lesson', content: 'u2', tags: null, embedding: null, sync_uuid: '10000000-0000-4000-8000-000000000002' },
                    { id: '00000000-0000-4000-8000-000000000003', category: 'lesson', content: 'u3', tags: null, embedding: null, sync_uuid: '10000000-0000-4000-8000-000000000003' }
                ];
                const idOnlyPool = {
                    connect: async () => ({
                        release() {},
                        query: async (sql, params) => {
                            if (sql.includes('information_schema.columns')) return { rows: idOnlyUuidSchema };
                            if (sql.includes('pg_indexes')) return { rows: [] };
                            if (sql.includes('FROM ide_agent_memory')) {
                                const [, cId, lim] = params;
                                return { rows: uRows.filter((r) => r.id > String(cId).toLowerCase()).slice(0, lim) };
                            }
                            if (sql.includes('FROM ide_agent_nuggets')) return { rows: [] };
                            return { rows: [] };
                        }
                    })
                };
                const p1 = await pullProjectMemory('proj_iduuid', idUuidDb, idOnlyPool, { maxRows: 2 });
                assert.strictEqual(p1.pulledCount, 2);
                assert.strictEqual(p1.hasMore, true);
                const p2 = await pullProjectMemory('proj_iduuid', idUuidDb, idOnlyPool, { maxRows: 2 });
                assert.strictEqual(p2.pulledCount, 1, 'ID-only UUID continuation must resume and fetch row 3');
                assert.strictEqual(p2.hasMore, false);
            } finally {
                idUuidDb.close();
            }

            // Item 4B (Carbon #2, Astra #10): overlap scan with hasMore=true persists pageCursor instead of skipping delayed rows
            const ovDb = new DatabaseSync(':memory:');
            try {
                ensureCanonicalSqliteSchema(ovDb);
                ovDb.prepare(`INSERT INTO ide_agent_sync_state (project, cursor_updated_at, cursor_id, has_more) VALUES ('proj_ov', '2026-12-30T10:00:00.000Z', 10, 0)`).run();
                const ovRows = [
                    { id: '1', category: 'lesson', content: 'd1', tags: null, embedding: null, status: 'ACTIVE', sync_uuid: 'u-ov-1', updated_at: '2026-12-30T09:59:56.000Z', updated_at_cursor: '2026-12-30T09:59:56.000Z' },
                    { id: '2', category: 'lesson', content: 'd2', tags: null, embedding: null, status: 'ACTIVE', sync_uuid: 'u-ov-2', updated_at: '2026-12-30T09:59:57.000Z', updated_at_cursor: '2026-12-30T09:59:57.000Z' },
                    { id: '3', category: 'lesson', content: 'd3', tags: null, embedding: null, status: 'ACTIVE', sync_uuid: 'u-ov-3', updated_at: '2026-12-30T09:59:58.000Z', updated_at_cursor: '2026-12-30T09:59:58.000Z' },
                    { id: '20', category: 'lesson', content: 'n20', tags: null, embedding: null, status: 'ACTIVE', sync_uuid: 'u-ov-20', updated_at: '2026-12-30T10:00:10.000Z', updated_at_cursor: '2026-12-30T10:00:10.000Z' }
                ];
                const ovPool = {
                    connect: async () => ({
                        release() {},
                        query: async (sql, params) => {
                            if (sql.includes('information_schema.columns')) return { rows: baseSchemaRows };
                            if (sql.includes('pg_indexes')) return { rows: baseIdxRows };
                            if (sql.includes('FROM ide_agent_memory')) {
                                const [, cTs, cId, lim] = params;
                                const cMs = parseUtcTimestamp(cTs).getTime();
                                return {
                                    rows: ovRows.filter((r) => {
                                        const rMs = parseUtcTimestamp(r.updated_at).getTime();
                                        return rMs > cMs || (rMs === cMs && Number(r.id) > Number(cId));
                                    }).slice(0, lim)
                                };
                            }
                            if (sql.includes('FROM ide_agent_nuggets')) return { rows: [] };
                            return { rows: [] };
                        }
                    })
                };
                const r1 = await pullProjectMemory('proj_ov', ovDb, ovPool, { maxRows: 2, cursorOverlapMs: 5000 });
                assert.strictEqual(r1.hasMore, true);
                const state1 = ovDb.prepare(`SELECT cursor_updated_at, cursor_id, has_more FROM ide_agent_sync_state WHERE project = 'proj_ov'`).get();
                assert.strictEqual(state1.cursor_updated_at, '2026-12-30T09:59:57.000Z', 'Must persist pageCursorTs when stopping mid-overlap');
                assert.strictEqual(state1.has_more, 1);
                await pullProjectMemory('proj_ov', ovDb, ovPool, { maxRows: 5, cursorOverlapMs: 5000 });
                const contents = ovDb.prepare(`SELECT content FROM ide_agent_memory ORDER BY id`).all().map((r) => r.content);
                assert.ok(contents.includes('d3') && contents.includes('n20'), 'Continuation pull must not skip delayed overlap row d3');
            } finally {
                ovDb.close();
            }

            // Item 4C (Astra #11): pull dedup replaces earlier stale revision of same remote id
            const dedupDb = new DatabaseSync(':memory:');
            try {
                ensureCanonicalSqliteSchema(dedupDb);
                let dedupPage = 0;
                const dedupPool = {
                    connect: async () => ({
                        release() {},
                        query: async (sql) => {
                            if (sql.includes('information_schema.columns')) return { rows: baseSchemaRows };
                            if (sql.includes('pg_indexes')) return { rows: baseIdxRows };
                            if (sql.includes('FROM ide_agent_memory')) {
                                dedupPage += 1;
                                if (dedupPage === 1) {
                                    return { rows: [{ id: '1', category: 'lesson', content: 'v1 active', tags: null, embedding: null, status: 'ACTIVE', sync_uuid: 'u-dedup-1', updated_at: '2026-01-01T00:00:01.000Z', updated_at_cursor: '2026-01-01T00:00:01.000Z' }] };
                                }
                                if (dedupPage === 2) {
                                    return { rows: [{ id: '1', category: 'lesson', content: 'v2 invalidated', tags: null, embedding: null, status: 'INVALIDATED', invalidated_reason: 'bad', sync_uuid: 'u-dedup-1', updated_at: '2026-01-01T00:00:02.000Z', updated_at_cursor: '2026-01-01T00:00:02.000Z' }] };
                                }
                                return { rows: [] };
                            }
                            if (sql.includes('FROM ide_agent_nuggets')) return { rows: [] };
                            return { rows: [] };
                        }
                    })
                };
                await pullProjectMemory('proj_dedup', dedupDb, dedupPool, { batchSize: 1, maxRows: 2 });
                const dedupRow = dedupDb.prepare(`SELECT status, content FROM ide_agent_memory WHERE pg_id = '1'`).get();
                assert.strictEqual(dedupRow.status, 'INVALIDATED', 'Later revision of same remote ID during pagination must win');
                assert.strictEqual(dedupRow.content, 'v2 invalidated');
            } finally {
                dedupDb.close();
            }

            // Item 5 (Carbon #4, Astra #3), Item 6 (Astra #4), Item 7 (Astra #5), Item 8 (Astra #8), Item 11 (Astra #14 & #15)
            const pushDb = new DatabaseSync(':memory:');
            try {
                ensureCanonicalSqliteSchema(pushDb);
                // Unversioned dirty ACTIVE row (id=1), partially hydrated child (id=2), supersession pair (id=3 parent + id=4 child),
                // concurrent edit row (id=5), valid 4-dim vector row (id=6), mismatched 2-dim vector row mutated during await (id=7),
                // conflicting UUID upsert (id=8)
                pushDb.prepare(`INSERT INTO ide_agent_memory (id, project, pg_id, category, content, status, sync_uuid, pg_synced, remote_updated_at) VALUES (1, 'proj_p2', '10', 'decision', 'unversioned active', 'ACTIVE', 'u-p2-1', 0, NULL)`).run();
                pushDb.prepare(`INSERT INTO ide_agent_memory (id, project, pg_id, category, content, status, supersedes_id, pg_supersedes_id, sync_uuid, pg_synced, remote_updated_at) VALUES (2, 'proj_p2', '20', 'decision', 'partially hydrated edit', 'ACTIVE', NULL, '99', 'u-p2-2', 0, '2026-01-01T00:00:00.000Z')`).run();
                pushDb.prepare(`INSERT INTO ide_agent_memory (id, project, pg_id, category, content, status, superseded_by, sync_uuid, pg_synced, remote_updated_at) VALUES (3, 'proj_p2', '30', 'decision', 'parent losing race', 'SUPERSEDED', 4, 'u-p2-3', 0, '2026-01-01T00:00:00.000Z')`).run();
                pushDb.prepare(`INSERT INTO ide_agent_memory (id, project, pg_id, category, content, status, supersedes_id, sync_uuid, pg_synced) VALUES (4, 'proj_p2', NULL, 'decision', 'child of losing parent', 'ACTIVE', 3, 'u-p2-4', 0)`).run();
                pushDb.prepare(`INSERT INTO ide_agent_memory (id, project, pg_id, category, content, status, sync_uuid, pg_synced, remote_updated_at) VALUES (5, 'proj_p2', '50', 'lesson', 'concurrent edit v1', 'ACTIVE', 'u-p2-5', 0, '2026-01-01T00:00:00.000Z')`).run();
                pushDb.prepare(`INSERT INTO ide_agent_memory (id, project, pg_id, category, content, status, embedding, sync_uuid, pg_synced) VALUES (6, 'proj_p2', NULL, 'lesson', 'live dim 4 vec', 'ACTIVE', '[1,2,3,4]', 'u-p2-6', 0)`).run();
                pushDb.prepare(`INSERT INTO ide_agent_memory (id, project, pg_id, category, content, status, embedding, sync_uuid, pg_synced) VALUES (7, 'proj_p2', NULL, 'lesson', 'dim mutate race', 'ACTIVE', '[1,2]', 'u-p2-7', 0)`).run();
                pushDb.prepare(`INSERT INTO ide_agent_memory (id, project, pg_id, category, content, status, sync_uuid, pg_synced) VALUES (8, 'proj_p2', NULL, 'lesson', 'colliding terminal active', 'ACTIVE', 'u-p2-8', 0)`).run();

                // Warm schema cache at vector(2) first, then switch pg_attribute probe to vector(4)
                let dimProbeVal = 'vector(2)';
                const txLog = [];
                let sawConflictTerminalGuard = false;
                let sawUnversionedActiveWhere = false;
                let partialUpdateSql = '';
                let liveDim4Sent = null;
                let mutConcurrentOnce = false;
                let mutEmbedOnce = false;
                let warmPool = {
                    connect: async () => ({
                        release() {},
                        query: async (sql, params) => {
                            if (sql.includes('information_schema.columns')) return { rows: baseSchemaRows };
                            if (sql.includes('pg_indexes')) return { rows: baseIdxRows };
                            if (sql.includes('pg_attribute')) return { rows: [{ vec_type: dimProbeVal }] };
                            if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK' || sql.startsWith('SAVEPOINT') || sql.startsWith('RELEASE')) {
                                txLog.push(sql);
                                return { rows: [], rowCount: 0 };
                            }
                            if (sql.includes('INSERT INTO ide_agent_memory')) {
                                if (params[2] === 'child of losing parent') {
                                    return { rows: [{ id: '400', updated_at_cursor: '2026-06-01T00:00:00.000Z', status: 'ACTIVE' }], rowCount: 1 };
                                }
                                if (params[2] === 'live dim 4 vec') {
                                    liveDim4Sent = params[4];
                                    return { rows: [{ id: '600', updated_at_cursor: '2026-06-01T00:00:00.000Z', status: 'ACTIVE' }], rowCount: 1 };
                                }
                                if (params[2] === 'dim mutate race') {
                                    if (!mutEmbedOnce) {
                                        mutEmbedOnce = true;
                                        pushDb.prepare(`UPDATE ide_agent_memory SET embedding = '[9,8,7,6]', content = 'dim mutate race v2' WHERE id = 7`).run();
                                    }
                                    return { rows: [{ id: '700', updated_at_cursor: '2026-06-01T00:00:00.000Z', status: 'ACTIVE' }], rowCount: 1 };
                                }
                                if (params[2] === 'colliding terminal active') {
                                    sawConflictTerminalGuard = sql.includes("status = CASE WHEN ide_agent_memory.status IN ('INVALIDATED', 'SUPERSEDED')");
                                    return { rows: [], rowCount: 0 }; // skipped by WHERE NOT terminal
                                }
                                return { rows: [{ id: '999', updated_at_cursor: '2026-06-01T00:00:00.000Z', status: 'ACTIVE' }], rowCount: 1 };
                            }
                            if (sql.includes('UPDATE ide_agent_memory')) {
                                if (params[1] === 'unversioned active') {
                                    sawUnversionedActiveWhere = sql.includes("AND status = 'ACTIVE'");
                                    return { rows: [], rowCount: 0 }; // remote was SUPERSEDED
                                }
                                if (params[1] === 'partially hydrated edit') {
                                    partialUpdateSql = sql;
                                    return { rows: [{ id: '20', updated_at_cursor: '2026-06-01T00:00:00.000Z', status: 'ACTIVE' }], rowCount: 1 };
                                }
                                if (params[1] === 'parent losing race') {
                                    return { rows: [], rowCount: 0 }; // OCC miss -> MUST roll back child insert too!
                                }
                                if (params[1] === 'concurrent edit v1') {
                                    if (!mutConcurrentOnce) {
                                        mutConcurrentOnce = true;
                                        pushDb.prepare(`UPDATE ide_agent_memory SET content = 'concurrent edit v2' WHERE id = 5`).run();
                                    }
                                    return { rows: [{ id: '50', updated_at_cursor: '2026-06-02T00:00:00.000Z', status: 'ACTIVE' }], rowCount: 1 };
                                }
                                return { rows: [], rowCount: 1 };
                            }
                            return { rows: [], rowCount: 0 };
                        }
                    })
                };

                // Warm cache with vector(2) via empty pull
                const warmRes = await pullProjectMemory('proj_p2', pushDb, {
                    connect: async () => ({
                        release() {},
                        query: async (sql) => {
                            if (sql.includes('information_schema.columns')) return { rows: baseSchemaRows };
                            if (sql.includes('pg_indexes')) return { rows: baseIdxRows };
                            if (sql.includes('pg_attribute')) return { rows: [{ vec_type: 'vector(2)' }] };
                            return { rows: [] };
                        }
                    })
                });
                assert.strictEqual(warmRes.ok, true);
                // Now simulate schema cache on warmPool warmed at vector(2), then live migrated to vector(4)
                await pullProjectMemory('proj_p2', pushDb, warmPool);
                dimProbeVal = 'vector(4)';

                const resPush = await pushProjectMemory('proj_p2', pushDb, warmPool);
                assert.strictEqual(resPush.ok, true);
                assert.strictEqual(sawConflictTerminalGuard, true, 'INSERT ON CONFLICT must guard terminal lifecycle states');
                assert.strictEqual(sawUnversionedActiveWhere, true, 'Unversioned dirty UPDATE must require AND status = ACTIVE');
                assert.equal(partialUpdateSql.includes('supersedes_id ='), false, 'Partially hydrated NULL supersedes_id with non-NULL pg_supersedes_id must be omitted');
                const row3After = pushDb.prepare(`SELECT pg_synced FROM ide_agent_memory WHERE id = 3`).get();
                const row4After = pushDb.prepare(`SELECT pg_id, pg_synced FROM ide_agent_memory WHERE id = 4`).get();
                assert.strictEqual(row3After.pg_synced, 0, 'Losing parent must remain dirty');
                assert.strictEqual(row4After.pg_id, null, 'Child of losing parent must roll back atomically (no phantom pg_id)');
                assert.strictEqual(row4After.pg_synced, 0, 'Child of losing parent must remain dirty');
                const row5After = pushDb.prepare(`SELECT remote_updated_at, pg_synced FROM ide_agent_memory WHERE id = 5`).get();
                assert.strictEqual(row5After.remote_updated_at, '2026-06-02T00:00:00.000Z', 'Concurrent edit must still advance remote_updated_at');
                assert.strictEqual(row5After.pg_synced, 0, 'Concurrent edit must stay dirty (pg_synced=0)');
                assert.strictEqual(liveDim4Sent, '[1,2,3,4]', 'Live embedDim refresh must prevent nulling valid 4-dim vector');
                const row7After = pushDb.prepare(`SELECT embedding, content FROM ide_agent_memory WHERE id = 7`).get();
                assert.strictEqual(row7After.embedding, '[9,8,7,6]', 'Post-commit dim cleanup must not erase newer valid embedding');
                assert.strictEqual(row7After.content, 'dim mutate race v2');
                assert.strictEqual(pushDb.prepare(`SELECT pg_synced FROM ide_agent_memory WHERE id = 8`).get().pg_synced, 0, 'Terminal conflict upsert must stay dirty');
            } finally {
                pushDb.close();
            }

            // Item 9 (Astra #12): swapped & reused PG IDs reconcile cleanly in two phases without UNIQUE errors
            const swapDb = new DatabaseSync(':memory:');
            try {
                ensureCanonicalSqliteSchema(swapDb);
                swapDb.prepare(`INSERT INTO ide_agent_memory (id, project, pg_id, category, content, status, sync_uuid, pg_synced) VALUES (1, 'proj_swap', '10', 'lesson', 'A old', 'ACTIVE', 'uuid-A', 1)`).run();
                swapDb.prepare(`INSERT INTO ide_agent_memory (id, project, pg_id, category, content, status, sync_uuid, pg_synced) VALUES (2, 'proj_swap', '20', 'lesson', 'B old', 'ACTIVE', 'uuid-B', 1)`).run();
                const swapPool = {
                    connect: async () => ({
                        release() {},
                        query: async (sql) => {
                            if (sql.includes('information_schema.columns')) return { rows: baseSchemaRows };
                            if (sql.includes('pg_indexes')) return { rows: baseIdxRows };
                            if (sql.includes('FROM ide_agent_memory')) {
                                return {
                                    rows: [
                                        { id: '10', category: 'lesson', content: 'B swapped', tags: null, embedding: null, status: 'ACTIVE', sync_uuid: 'uuid-B', updated_at: '2026-01-02T00:00:00.000Z', updated_at_cursor: '2026-01-02T00:00:00.000Z' },
                                        { id: '20', category: 'lesson', content: 'A swapped', tags: null, embedding: null, status: 'ACTIVE', sync_uuid: 'uuid-A', updated_at: '2026-01-02T00:00:01.000Z', updated_at_cursor: '2026-01-02T00:00:01.000Z' },
                                        { id: '30', category: 'lesson', content: 'C new', tags: null, embedding: null, status: 'ACTIVE', sync_uuid: 'uuid-C', updated_at: '2026-01-02T00:00:02.000Z', updated_at_cursor: '2026-01-02T00:00:02.000Z' }
                                    ]
                                };
                            }
                            if (sql.includes('FROM ide_agent_nuggets')) return { rows: [] };
                            return { rows: [] };
                        }
                    })
                };
                const swapRes = await pullProjectMemory('proj_swap', swapDb, swapPool);
                assert.strictEqual(swapRes.ok, true);
                assert.strictEqual(String(swapDb.prepare(`SELECT pg_id FROM ide_agent_memory WHERE sync_uuid = 'uuid-A'`).get().pg_id), '20');
                assert.strictEqual(String(swapDb.prepare(`SELECT pg_id FROM ide_agent_memory WHERE sync_uuid = 'uuid-B'`).get().pg_id), '10');
                assert.strictEqual(swapDb.prepare(`SELECT COUNT(*) AS c FROM ide_agent_memory`).get().c, 3);
            } finally {
                swapDb.close();
            }

            // Item 10 (Astra #13, Carbon #7): stale-inode replacement clears hydration state so reopened handle re-hydrates
            process.env.SQLITE_PATH = sharedDbFile;
            closeAllDatabases();
            const h1 = await getProjectDb('proj_hydrate_rot');
            assert.ok(h1);
            fs.unlinkSync(sharedDbFile);
            const freshDb = new DatabaseSync(sharedDbFile);
            ensureCanonicalSqliteSchema(freshDb);
            freshDb.prepare(`INSERT INTO ide_agent_memory (project, category, content, status) VALUES ('proj_hydrate_rot', 'lesson', 'rotated handle row', 'ACTIVE')`).run();
            freshDb.close();
            const { getHydrationStatus } = await import('../src/sqlite-engine.js');
            const h2 = await getProjectDb('proj_hydrate_rot');
            assert.notStrictEqual(h2, h1, 'Stale inode must reopen a new handle');
            const st = getHydrationStatus('proj_hydrate_rot');
            assert.strictEqual(st.hydrated, true, 'Replacement handle must re-run hydration');

            // Item 13 (Carbon #3 & #6, Astra #6 & #7): global nugget recovery refresh + tombstone clear + concurrent forget guard
            setStorageMode('postgres');
            const gDb = await getProjectDb('proj_gnug');
            gDb.prepare(`INSERT INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced) VALUES ('pref_rec', NULL, 'old-offline', 'user', '[1,0,0,0]', '2026-01-01 00:00:00', 0)`).run();
            gDb.prepare(`INSERT INTO ide_agent_nugget_tombstones (key, project, deleted_at) VALUES ('pref_rec', NULL, '2026-01-01 00:00:00')`).run();
            const okNugPool = {
                connect: async () => ({ release() {}, query: async () => ({ rows: [{ id: 1 }], rowCount: 1 }) }),
                query: async () => ({ rows: [], rowCount: 0 })
            };
            await nuggetRemember({ key: 'pref_rec', value: 'new-recovered', kind: 'user', project: 'proj_gnug', _embedding: [1, 0, 0, 0], _pool: okNugPool });
            const recRow = gDb.prepare(`SELECT value, pg_synced FROM ide_agent_nuggets WHERE key = 'pref_rec' AND project IS NULL`).get();
            assert.strictEqual(recRow.value, 'new-recovered', 'Recovered global nugget must refresh local NULL cache row');
            assert.strictEqual(recRow.pg_synced, 1);
            assert.strictEqual(gDb.prepare(`SELECT COUNT(*) AS c FROM ide_agent_nugget_tombstones WHERE key = 'pref_rec' AND project IS NULL`).get().c, 0, 'Recovered global nugget must clear pre-existing NULL tombstone');

            // Concurrent forget & remember serialize on dbSyncLock (zero deadlock, zero resurrection, tombstone preserved on delete failure)
            const failingDeletePool = {
                query: async () => { throw new Error('pg delete down'); }
            };
            await nuggetRemember({ key: 'race_key', value: 'initial-remember', kind: 'project', project: 'proj_gnug', _embedding: [1, 0, 0, 0], _pool: okNugPool });
            await nuggetForget({ key: 'race_key', project: 'proj_gnug', _pool: failingDeletePool });
            assert.strictEqual(gDb.prepare(`SELECT COUNT(*) AS c FROM ide_agent_nuggets WHERE key = 'race_key' AND project = 'proj_gnug'`).get().c, 0, 'Forget must remove local row');
            assert.strictEqual(gDb.prepare(`SELECT COUNT(*) AS c FROM ide_agent_nugget_tombstones WHERE key = 'race_key' AND project = 'proj_gnug'`).get().c, 1, 'Failed PG delete must retain tombstone');

            // Item 14 (Astra #19, #20, #21): tombstone suppression on direct PG reads, revision reconciliation before limit cutoff, mixed-kind project shadowing
            gDb.prepare(`INSERT INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced) VALUES ('cut_k', 'proj_gnug', 'stale-cut', 'project', '[1,0,0,0]', '2026-01-01 00:00:00', 1)`).run();
            gDb.prepare(`INSERT INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced) VALUES ('unemb_k', 'proj_gnug', 'renamed local edit', 'project', NULL, '2026-09-01 00:00:00', 0)`).run();
            gDb.prepare(`INSERT INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced) VALUES ('deploy', 'proj_gnug', 'proj-deploy', 'project', '[0.5,0.5,0,0]', '2026-06-01 00:00:00', 1)`).run();
            const readPool = {
                connect: async () => ({
                    release() {},
                    query: async (sql, params) => {
                        if (sql.includes('key = ANY') && !sql.includes('ORDER BY')) {
                            const reqKeys = params[params.length - 1];
                            const allReconcile = [
                                { key: 'cut_k', project: 'proj_gnug', value: 'fresh-cut-outside-topk', kind: 'project', distance: 0.4, created_at: '2026-08-01T00:00:00Z', updated_at: '2026-08-01T00:00:00Z', source: 'global' },
                                { key: 'deploy', project: 'proj_gnug', value: 'proj-deploy', kind: 'project', distance: 0.5, created_at: '2026-06-01T00:00:00Z', updated_at: '2026-06-01T00:00:00Z', source: 'global' }
                            ];
                            return { rows: allReconcile.filter((r) => Array.isArray(reqKeys) && reqKeys.includes(r.key)) };
                        }
                        if (sql.includes('distance')) {
                            return {
                                rows: [
                                    { key: 'race_key', project: 'proj_gnug', value: 'ghost-tombstoned', kind: 'project', distance: 0.01, created_at: '2026-05-01T00:00:00Z', updated_at: '2026-05-01T00:00:00Z', source: 'global' },
                                    { key: 'unemb_k', project: 'proj_gnug', value: 'stale-remote-unemb', kind: 'project', distance: 0.02, created_at: '2026-05-01T00:00:00Z', updated_at: '2026-05-01T00:00:00Z', source: 'global' },
                                    { key: 'deploy', project: null, value: 'global-deploy', kind: 'user', distance: 0.05, created_at: '2026-05-01T00:00:00Z', updated_at: '2026-05-01T00:00:00Z', source: 'global' }
                                ]
                            };
                        }
                        return {
                            rows: [
                                { key: 'race_key', project: 'proj_gnug', value: 'ghost-tombstoned', kind: 'project', created_at: '2026-05-01T00:00:00Z', updated_at: '2026-05-01T00:00:00Z', source: 'global' },
                                { key: 'deploy', project: null, value: 'global-deploy', kind: 'user', created_at: '2026-05-01T00:00:00Z', updated_at: '2026-05-01T00:00:00Z', source: 'global' }
                            ]
                        };
                    }
                })
            };
            const listRes = await nuggetList({ project: 'proj_gnug', _pool: readPool });
            assert.equal(listRes.content[0].text.includes('race_key'), false, 'nuggetList must filter pending tombstones from PG rows');
            const nudgeRes = await nuggetNudges({ query: 'deploy', project: 'proj_gnug', limit: 3, _embedding: [1, 0, 0, 0], _pool: readPool });
            const nudgeTxt = nudgeRes.content[0].text;
            assert.equal(nudgeTxt.includes('ghost-tombstoned'), false, 'nuggetNudges must filter pending tombstones from PG rows');
            assert.equal(nudgeTxt.includes('stale-cut'), false, 'Newer PG revision outside top-K must displace stale SQLite copy');
            assert.equal(nudgeTxt.includes('stale-remote-unemb'), false, 'Newer unembedded dirty local edit must suppress older PG copy');
            assert.ok(nudgeTxt.includes('proj-deploy'), 'Project nugget must be returned in unrestricted nudges');
            assert.equal(nudgeTxt.includes('global-deploy'), false, 'Project nugget must shadow global user nugget with same key in unrestricted nudges');
            const userOnlyRes = await nuggetNudges({ query: 'deploy', project: 'proj_gnug', kinds: ['user'], limit: 3, _embedding: [1, 0, 0, 0], _pool: readPool });
            assert.ok(userOnlyRes.content[0].text.includes('global-deploy'), 'Explicit kinds: [user] must preserve global user nugget');
        } finally {
            setStorageMode(prevMode);
            closeAllDatabases();
            if (prevPath === undefined) delete process.env.SQLITE_PATH;
            else process.env.SQLITE_PATH = prevPath;
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    await t.test('Round 3 Lens 2 regressions: legacy UUID adoption, quarantined swaps, terminal conflicts, unversioned UPDATE guard, dim probe, lock ordering & nugget authority', async () => {
        const prevMode = getStorageMode();
        const prevPath = process.env.SQLITE_PATH;
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r3-l2-'));
        const sharedDbFile = path.join(tmpDir, 'shared.db');
        const baseSchemaRows = [
            { column_name: 'id', data_type: 'bigint', udt_name: 'int8' },
            { column_name: 'project', data_type: 'text', udt_name: 'text' },
            { column_name: 'category', data_type: 'text', udt_name: 'text' },
            { column_name: 'content', data_type: 'text', udt_name: 'text' },
            { column_name: 'tags', data_type: 'text', udt_name: 'text' },
            { column_name: 'embedding', data_type: 'USER-DEFINED', udt_name: 'vector', vec_type: 'vector(2)' },
            { column_name: 'status', data_type: 'text', udt_name: 'text' },
            { column_name: 'supersedes_id', data_type: 'bigint', udt_name: 'int8' },
            { column_name: 'superseded_by', data_type: 'bigint', udt_name: 'int8' },
            { column_name: 'invalidated_reason', data_type: 'text', udt_name: 'text' },
            { column_name: 'provenance', data_type: 'jsonb', udt_name: 'jsonb' },
            { column_name: 'valid_until', data_type: 'timestamp with time zone', udt_name: 'timestamptz' },
            { column_name: 'sync_uuid', data_type: 'text', udt_name: 'text' },
            { column_name: 'created_at', data_type: 'timestamp with time zone', udt_name: 'timestamptz' },
            { column_name: 'updated_at', data_type: 'timestamp with time zone', udt_name: 'timestamptz' }
        ];
        const baseIdxRows = [
            { indexdef: `CREATE UNIQUE INDEX idx_mem_uuid ON public.ide_agent_memory USING btree (COALESCE(project, ''), sync_uuid) WHERE (sync_uuid IS NOT NULL)` },
            { indexdef: `CREATE UNIQUE INDEX idx_nug_pk ON public.ide_agent_nuggets USING btree (COALESCE(project, ''), key)` }
        ];

        try {
            // 1. Carbon L2 #1: Legacy sync_uuid IS NULL holder adopts remote sync_uuid in-place without duplication
            {
                const legDb = new DatabaseSync(':memory:');
                try {
                    ensureCanonicalSqliteSchema(legDb);
                    legDb.prepare(`INSERT INTO ide_agent_memory (id, project, pg_id, category, content, status, sync_uuid, pg_synced) VALUES (1, 'proj_leg', '100', 'lesson', 'old content', 'ACTIVE', NULL, 1)`).run();
                    const legPool = {
                        connect: async () => ({
                            release() {},
                            query: async (sql) => {
                                if (sql.includes('information_schema.columns')) return { rows: baseSchemaRows };
                                if (sql.includes('pg_indexes')) return { rows: baseIdxRows };
                                if (sql.includes('FROM ide_agent_memory')) {
                                    return { rows: [{ id: '100', category: 'lesson', content: 'new edited content', tags: null, embedding: null, status: 'ACTIVE', sync_uuid: 'uuid-A', updated_at: '2026-01-02T00:00:00Z', updated_at_cursor: '2026-01-02T00:00:00Z' }] };
                                }
                                return { rows: [] };
                            }
                        })
                    };
                    const r = await pullProjectMemory('proj_leg', legDb, legPool);
                    assert.strictEqual(r.ok, true);
                    const rows = legDb.prepare(`SELECT id, pg_id, sync_uuid, content, pg_synced FROM ide_agent_memory`).all();
                    assert.strictEqual(rows.length, 1, 'Legacy holder must update in-place without duplication');
                    assert.strictEqual(String(rows[0].pg_id), '100');
                    assert.strictEqual(rows[0].sync_uuid, 'uuid-A');
                    assert.strictEqual(rows[0].content, 'new edited content');
                    assert.strictEqual(rows[0].pg_synced, 1);
                } finally {
                    legDb.close();
                }
            }

            // 2. Astra L2 #1: Partial UUID swap quarantines displaced clean row so intermediate push does NOT re-upload it
            {
                const qDb = new DatabaseSync(':memory:');
                try {
                    ensureCanonicalSqliteSchema(qDb);
                    qDb.prepare(`INSERT INTO ide_agent_memory (id, project, pg_id, category, content, status, sync_uuid, pg_synced) VALUES (1, 'proj_qswap', '10', 'lesson', 'A old', 'ACTIVE', 'uuid-A', 1)`).run();
                    qDb.prepare(`INSERT INTO ide_agent_memory (id, project, pg_id, category, content, status, sync_uuid, pg_synced) VALUES (2, 'proj_qswap', '20', 'lesson', 'B old', 'ACTIVE', 'uuid-B', 1)`).run();
                    let page = 0;
                    const pushedInserts = [];
                    const swapPool = {
                        connect: async () => ({
                            release() {},
                            query: async (sql, params) => {
                                if (sql.includes('information_schema.columns')) return { rows: baseSchemaRows };
                                if (sql.includes('pg_indexes')) return { rows: baseIdxRows };
                                if (sql.includes('INSERT INTO ide_agent_memory')) {
                                    pushedInserts.push({ sql, params });
                                    return { rows: [{ id: '999', status: 'ACTIVE', updated_at_cursor: '2026-01-03T00:00:00Z' }], rowCount: 1 };
                                }
                                if (sql.includes('FROM ide_agent_memory')) {
                                    page += 1;
                                    if (page === 1) {
                                        return { rows: [{ id: '10', category: 'lesson', content: 'B swapped', tags: null, embedding: null, status: 'ACTIVE', sync_uuid: 'uuid-B', updated_at: '2026-01-02T00:00:00Z', updated_at_cursor: '2026-01-02T00:00:00Z' }] };
                                    }
                                    return { rows: [{ id: '20', category: 'lesson', content: 'A swapped new', tags: null, embedding: null, status: 'ACTIVE', sync_uuid: 'uuid-A', updated_at: '2026-01-02T00:00:01Z', updated_at_cursor: '2026-01-02T00:00:01Z' }] };
                                }
                                return { rows: [] };
                            }
                        })
                    };
                    const p1 = await pullProjectMemory('proj_qswap', qDb, swapPool, { maxRows: 1 });
                    assert.strictEqual(p1.ok, true);
                    assert.strictEqual(p1.hasMore, true);
                    const displacedA = qDb.prepare(`SELECT pg_id, pg_synced FROM ide_agent_memory WHERE sync_uuid = 'uuid-A'`).get();
                    assert.strictEqual(displacedA.pg_id, null);
                    assert.strictEqual(displacedA.pg_synced, -1, 'Displaced clean row must be quarantined with pg_synced = -1');

                    const midPush = await pushProjectMemory('proj_qswap', qDb, swapPool);
                    assert.strictEqual(midPush.ok, true);
                    assert.strictEqual(pushedInserts.length, 0, 'Quarantined displaced clean row must NOT be uploaded before continuation');

                    const p2 = await pullProjectMemory('proj_qswap', qDb, swapPool, { maxRows: 10 });
                    assert.strictEqual(p2.ok, true);
                    const restoredA = qDb.prepare(`SELECT pg_id, content, pg_synced FROM ide_agent_memory WHERE sync_uuid = 'uuid-A'`).get();
                    assert.strictEqual(String(restoredA.pg_id), '20');
                    assert.strictEqual(restoredA.content, 'A swapped new');
                    assert.strictEqual(restoredA.pg_synced, 1, 'Continuation must restore pg_synced = 1');
                } finally {
                    qDb.close();
                }
            }

            // 3. Astra L2 #2: Reject incompatible terminal-to-terminal INSERT ON CONFLICT transition & roll back linked group
            {
                const termDb = new DatabaseSync(':memory:');
                try {
                    ensureCanonicalSqliteSchema(termDb);
                    termDb.prepare(`INSERT INTO ide_agent_memory (id, project, pg_id, category, content, status, invalidated_reason, supersedes_id, superseded_by, sync_uuid, pg_synced) VALUES (1, 'proj_term', NULL, 'decision', 'old dec', 'SUPERSEDED', 'offline sup', NULL, 2, 'uuid-t1', 0)`).run();
                    termDb.prepare(`INSERT INTO ide_agent_memory (id, project, pg_id, category, content, status, supersedes_id, sync_uuid, pg_synced) VALUES (2, 'proj_term', NULL, 'decision', 'new dec', 'ACTIVE', 1, 'uuid-t2', 0)`).run();
                    let insertSql1 = '';
                    let sawRollbackSp = false;
                    const termPool = {
                        connect: async () => ({
                            release() {},
                            query: async (sql) => {
                                if (sql.includes('information_schema.columns')) return { rows: baseSchemaRows };
                                if (sql.includes('pg_indexes')) return { rows: baseIdxRows };
                                if (sql.includes('ROLLBACK TO SAVEPOINT')) { sawRollbackSp = true; return { rows: [] }; }
                                if (sql.includes('INSERT INTO ide_agent_memory')) {
                                    insertSql1 = sql;
                                    // Simulate PG returning 0 rows when WHERE NOT (status IN ('INVALIDATED','SUPERSEDED') AND EXCLUDED.status <> ide_agent_memory.status) rejects conflict
                                    return { rows: [], rowCount: 0 };
                                }
                                return { rows: [] };
                            }
                        })
                    };
                    const res = await pushProjectMemory('proj_term', termDb, termPool);
                    assert.strictEqual(res.ok, true);
                    assert.ok(insertSql1.includes("EXCLUDED.status <> ide_agent_memory.status"), 'Conflict predicate must guard incompatible terminal transitions');
                    assert.strictEqual(sawRollbackSp, true, 'Incompatible terminal conflict must roll back linked savepoint group');
                    assert.strictEqual(res.conflicts?.length, 1);
                    assert.strictEqual(termDb.prepare(`SELECT pg_synced FROM ide_agent_memory WHERE id = 1`).get().pg_synced, 0);
                    assert.strictEqual(termDb.prepare(`SELECT pg_synced FROM ide_agent_memory WHERE id = 2`).get().pg_synced, 0);
                } finally {
                    termDb.close();
                }
            }

            // 4. Astra L2 #3: Legacy PG schema with status and WITHOUT updated_at still applies AND status = 'ACTIVE' on dirty UPDATE
            {
                const legacySchemaRows = baseSchemaRows.filter((c) => c.column_name !== 'updated_at');
                const legUpdDb = new DatabaseSync(':memory:');
                try {
                    ensureCanonicalSqliteSchema(legUpdDb);
                    legUpdDb.prepare(`INSERT INTO ide_agent_memory (id, project, pg_id, category, content, status, sync_uuid, pg_synced) VALUES (1, 'proj_noup', '55', 'decision', 'dirty active edit', 'ACTIVE', 'uuid-noup', 0)`).run();
                    let capturedUpdSql = '';
                    const noUpPool = {
                        connect: async () => ({
                            release() {},
                            query: async (sql) => {
                                if (sql.includes('information_schema.columns')) return { rows: legacySchemaRows };
                                if (sql.includes('pg_indexes')) return { rows: baseIdxRows };
                                if (sql.includes('UPDATE ide_agent_memory')) {
                                    capturedUpdSql = sql;
                                    return { rows: [], rowCount: 0 };
                                }
                                return { rows: [] };
                            }
                        })
                    };
                    const res = await pushProjectMemory('proj_noup', legUpdDb, noUpPool);
                    assert.strictEqual(res.ok, true);
                    assert.ok(capturedUpdSql.includes("status = 'ACTIVE'"), `Expected AND status = 'ACTIVE' on legacy schema without updated_at, got: ${capturedUpdSql}`);
                    assert.strictEqual(legUpdDb.prepare(`SELECT pg_synced FROM ide_agent_memory WHERE id = 1`).get().pg_synced, 0);
                } finally {
                    legUpdDb.close();
                }
            }

            // 5. Astra L2 #4: Failed refreshPgEmbedDim probe preserves local vector & pg_synced = 0 (never sends NULL)
            {
                const dimDb = new DatabaseSync(':memory:');
                try {
                    ensureCanonicalSqliteSchema(dimDb);
                    dimDb.prepare(`INSERT INTO ide_agent_memory (id, project, pg_id, category, content, embedding, status, sync_uuid, pg_synced) VALUES (1, 'proj_dimfail', NULL, 'lesson', 'vec4 row', '[1,2,3,4]', 'ACTIVE', 'uuid-dim4', 0)`).run();
                    let insertCalled = false;
                    let dimProbeCalls = 0;
                    const dimFailPool = {
                        connect: async () => ({
                            release() {},
                            query: async (sql) => {
                                if (sql.includes('information_schema.columns')) return { rows: baseSchemaRows };
                                if (sql.includes('pg_indexes')) return { rows: baseIdxRows };
                                if (sql.includes('format_type(a.atttypid')) {
                                    dimProbeCalls += 1;
                                    if (dimProbeCalls === 1) {
                                        return { rows: [{ vec_type: 'vector(2)' }] };
                                    }
                                    throw new Error('statement timeout');
                                }
                                if (sql.includes('INSERT INTO ide_agent_memory')) {
                                    insertCalled = true;
                                    return { rows: [{ id: '1', status: 'ACTIVE', updated_at_cursor: '2026-01-03T00:00:00Z' }], rowCount: 1 };
                                }
                                return { rows: [] };
                            }
                        })
                    };
                    const res = await pushProjectMemory('proj_dimfail', dimDb, dimFailPool);
                    assert.strictEqual(res.ok, true);
                    assert.strictEqual(dimProbeCalls, 2, 'Expected warm probe then failed refresh probe');
                    assert.strictEqual(insertCalled, false, 'Must NOT push NULL vector when dim probe fails');
                    const row = dimDb.prepare(`SELECT embedding, pg_synced FROM ide_agent_memory WHERE id = 1`).get();
                    assert.strictEqual(row.embedding, '[1,2,3,4]', 'Local embedding must be preserved on failed dim probe');
                    assert.strictEqual(row.pg_synced, 0, 'Row must stay dirty when dim probe fails');
                } finally {
                    dimDb.close();
                }
            }

            // 6. Astra L2 #5, #7, #8 & Carbon L2 #2: 1-client pool concurrency (zero deadlock, zero resurrection), recovery-vs-tombstone serialization, closed snapDb reopen
            setStorageMode('postgres');
            process.env.SQLITE_PATH = sharedDbFile;
            closeAllDatabases();
            const lockDb = await getProjectDb('proj_lock');
            {
                // 1-client pool shared across concurrent nuggetRemember & nuggetForget
                const store = new Map();
                let inUse = false;
                const waiters = [];
                const acquireClient = async () => {
                    if (inUse) {
                        await new Promise((resolve) => waiters.push(resolve));
                    }
                    inUse = true;
                    return {
                        release() {
                            inUse = false;
                            const next = waiters.shift();
                            if (next) next();
                        },
                        async query(sql, params) {
                            if (sql.includes('INSERT INTO ide_agent_nuggets')) {
                                const [proj, k, v, kind] = params;
                                store.set(`${proj ?? '__global__'}::${k}`, { project: proj, key: k, value: v, kind });
                                return { rows: [{ id: 1 }], rowCount: 1 };
                            }
                            if (sql.includes('DELETE FROM ide_agent_nuggets')) {
                                const k = params[0];
                                const proj = params.length > 1 ? params[1] : null;
                                const deleted = store.delete(`${proj ?? '__global__'}::${k}`);
                                return { rows: deleted ? [{ key: k }] : [], rowCount: deleted ? 1 : 0 };
                            }
                            return { rows: [], rowCount: 0 };
                        }
                    };
                };
                let rememberConnectPaused = false;
                const oneClientPool = {
                    connect: async () => {
                        if (!rememberConnectPaused) {
                            rememberConnectPaused = true;
                            await new Promise((r) => setTimeout(r, 25));
                        }
                        return acquireClient();
                    },
                    query: async (sql, params) => {
                        const c = await acquireClient();
                        try { return await c.query(sql, params); } finally { c.release(); }
                    }
                };
                await Promise.all([
                    nuggetRemember({ key: 'conc_k', value: 'should-be-deleted', kind: 'user', project: 'proj_lock', _embedding: [1, 0, 0, 0], _pool: oneClientPool }),
                    (async () => {
                        await new Promise((r) => setTimeout(r, 5));
                        await nuggetForget({ key: 'conc_k', project: null, _pool: oneClientPool });
                    })()
                ]);
                assert.strictEqual(store.has('__global__::conc_k'), false, 'Concurrent forget after remember must leave remote PG deleted (zero resurrection)');
                assert.strictEqual(lockDb.prepare(`SELECT COUNT(*) AS c FROM ide_agent_nuggets WHERE key = 'conc_k' AND project IS NULL`).get().c, 0);
                assert.strictEqual(lockDb.prepare(`SELECT COUNT(*) AS c FROM ide_agent_nugget_tombstones WHERE key = 'conc_k' AND project IS NULL`).get().c, 0);

                // Recovery-vs-tombstone replay serialization (Astra #5)
                lockDb.prepare(`INSERT INTO ide_agent_nugget_tombstones (key, project, deleted_at) VALUES ('rec_tomb', NULL, '2026-01-01 00:00:00')`).run();
                const recStore = new Map([['__global__::rec_tomb', { project: null, key: 'rec_tomb', value: 'old', kind: 'user' }]]);
                const recPool = {
                    connect: async () => ({
                        release() {},
                        async query(sql, params) {
                            if (sql.includes('information_schema.columns')) return { rows: baseSchemaRows };
                            if (sql.includes('pg_indexes')) return { rows: baseIdxRows };
                            if (sql.includes('DELETE FROM ide_agent_nuggets')) {
                                await new Promise((r) => setTimeout(r, 15));
                                recStore.delete(`__global__::${params[0]}`);
                                return { rows: [], rowCount: 1 };
                            }
                            if (sql.includes('INSERT INTO ide_agent_nuggets')) {
                                recStore.set(`__global__::${params[1]}`, { project: params[0], key: params[1], value: params[2], kind: params[3] });
                                return { rows: [{ id: 1 }], rowCount: 1 };
                            }
                            return { rows: [], rowCount: 0 };
                        }
                    })
                };
                const pushP = pushProjectMemory('proj_lock', lockDb, recPool);
                await new Promise((r) => setTimeout(r, 2));
                const remP = nuggetRemember({ key: 'rec_tomb', value: 'recovered-val', kind: 'user', project: 'proj_lock', _embedding: [1, 0, 0, 0], _pool: recPool });
                await Promise.all([pushP, remP]);
                assert.strictEqual(recStore.get('__global__::rec_tomb')?.value, 'recovered-val', 'Recovered global nugget must remain in PG after serialized tombstone replay');
                assert.strictEqual(lockDb.prepare(`SELECT value, pg_synced FROM ide_agent_nuggets WHERE key = 'rec_tomb' AND project IS NULL`).get().value, 'recovered-val');

                // Carbon L2 #2: closed snapDb handle reopened cleanly on PG success and PG outage fallback
                const closeOnSuccessPool = {
                    connect: async () => ({
                        release() {},
                        query: async () => {
                            closeAllDatabases();
                            return { rows: [{ id: 9 }], rowCount: 1 };
                        }
                    })
                };
                await nuggetRemember({ key: 'reopen_ok', value: 'after-close', kind: 'user', project: 'proj_lock', _embedding: [1, 0, 0, 0], _pool: closeOnSuccessPool });
                const reopenedDb1 = await getProjectDb('proj_lock');
                assert.strictEqual(reopenedDb1.prepare(`SELECT value, pg_synced FROM ide_agent_nuggets WHERE key = 'reopen_ok' AND project IS NULL`).get().value, 'after-close');

                const closeOnFailPool = {
                    connect: async () => ({
                        release() {},
                        query: async () => {
                            closeAllDatabases();
                            throw new Error('transient pg outage');
                        }
                    })
                };
                const fbRes = await nuggetRemember({ key: 'reopen_fb', value: 'fallback-after-close', kind: 'user', project: 'proj_lock', _embedding: [1, 0, 0, 0], _pool: closeOnFailPool });
                assert.ok(fbRes.content[0].text.includes('PG fallback'));
                const reopenedDb2 = await getProjectDb('proj_lock');
                assert.strictEqual(reopenedDb2.prepare(`SELECT value, pg_synced FROM ide_agent_nuggets WHERE key = 'reopen_fb' AND project IS NULL`).get().value, 'fallback-after-close');
            }

            // 7-12. Astra L2 #9, #10, #11, #12, #13, #14: nuggetList & nuggetNudges authority guarantees
            {
                const authDb = await getProjectDb('proj_auth_r3');
                // Seed clean deleted global nugget (Astra #10)
                authDb.prepare(`INSERT INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced) VALUES ('del_global', NULL, 'ghost-clean-global', 'user', '[1,0,0,0]', '2026-01-01 00:00:00', 1)`).run();
                // Seed dirty global user nugget (Astra #10 & #11)
                authDb.prepare(`INSERT INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced) VALUES ('dirty_user', NULL, 'fresh-local-user', 'user', '[1,0,0,0]', '2026-09-01 00:00:00', 0)`).run();
                // Seed stale user nugget whose remote kind changed to agent (Astra #12)
                authDb.prepare(`INSERT INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced) VALUES ('kind_shift', NULL, 'old-user-val', 'user', '[1,0,0,0]', '2026-01-01 00:00:00', 1)`).run();

                // Astra #9: tombstones reloaded after remote PG await in nuggetList & nuggetNudges
                const lateTombPool = {
                    connect: async () => ({
                        release() {},
                        query: async (sql) => {
                            authDb.prepare(`INSERT OR IGNORE INTO ide_agent_nugget_tombstones (key, project, deleted_at) VALUES ('late_tomb', NULL, CURRENT_TIMESTAMP)`).run();
                            if (sql.includes('distance')) {
                                return { rows: [{ key: 'late_tomb', project: null, value: 'should-be-hidden', kind: 'user', distance: 0.01, created_at: '2026-05-01T00:00:00Z', updated_at: '2026-05-01T00:00:00Z', source: 'global' }] };
                            }
                            return { rows: [{ key: 'late_tomb', project: null, value: 'should-be-hidden', kind: 'user', created_at: '2026-05-01T00:00:00Z', updated_at: '2026-05-01T00:00:00Z', source: 'global' }] };
                        }
                    })
                };
                const lateList = await nuggetList({ project: 'proj_auth_r3', _pool: lateTombPool });
                assert.equal(lateList.content[0].text.includes('late_tomb'), false, 'nuggetList must reload tombstones after PG await');
                authDb.prepare(`DELETE FROM ide_agent_nugget_tombstones WHERE key = 'late_tomb'`).run();
                const lateNudge = await nuggetNudges({ query: 'late', project: 'proj_auth_r3', limit: 3, _embedding: [1, 0, 0, 0], _pool: lateTombPool });
                assert.equal(lateNudge.content[0].text.includes('should-be-hidden'), false, 'nuggetNudges must reload tombstones after PG await');
                authDb.prepare(`DELETE FROM ide_agent_nugget_tombstones WHERE key = 'late_tomb'`).run();

                // Astra #10, #11, #12
                const authR3Pool = {
                    connect: async () => ({
                        release() {},
                        query: async (sql, params) => {
                            const allRows = [
                                { key: 'dirty_user', project: null, value: 'stale-pg-user', kind: 'user', distance: 0.05, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', source: 'global' },
                                { key: 'kind_shift', project: null, value: 'new-agent-val', kind: 'agent', distance: 0.05, created_at: '2026-08-01T00:00:00Z', updated_at: '2026-08-01T00:00:00Z', source: 'global' }
                            ];
                            if (sql.includes('key = ANY') && !sql.includes('ORDER BY')) {
                                const reqKeys = params[params.length - 1];
                                return { rows: allRows.filter((r) => Array.isArray(reqKeys) && reqKeys.includes(r.key)) };
                            }
                            return { rows: allRows };
                        }
                    })
                };
                const listAll = await nuggetList({ project: 'proj_auth_r3', _pool: authR3Pool });
                const listAllTxt = listAll.content[0].text;
                assert.equal(listAllTxt.includes('del_global'), false, 'Clean deleted global row must be suppressed in nuggetList');
                assert.ok(listAllTxt.includes('dirty_user'), 'Dirty local global edit must survive in nuggetList');
                assert.strictEqual((listAllTxt.match(/kind_shift/g) || []).length, 1, 'Kind-changed key must dedup to 1 entry in nuggetList');
                assert.ok(listAllTxt.includes('[agent] kind_shift'), 'Newer remote agent revision must win over stale local user revision');

                const listUser = await nuggetList({ project: 'proj_auth_r3', kinds: ['user'], _pool: authR3Pool });
                assert.equal(listUser.content[0].text.includes('kind_shift'), false, 'Authoritative agent revision must NOT match kinds: [user]');

                const nudgeUser = await nuggetNudges({ query: 'dirty_user', project: 'proj_auth_r3', kinds: ['user'], limit: 5, _embedding: [1, 0, 0, 0], _pool: authR3Pool });
                const nudgeUserTxt = nudgeUser.content[0].text;
                assert.ok(nudgeUserTxt.includes('fresh-local-user'), 'Dirty local global user edit must beat stale PG row even with kinds: [user]');
                assert.equal(nudgeUserTxt.includes('stale-pg-user'), false);
                assert.equal(nudgeUserTxt.includes('ghost-clean-global'), false, 'Clean deleted global row must be suppressed in nuggetNudges');
                assert.equal(nudgeUserTxt.includes('old-user-val'), false, 'Stale cached user row must not appear after remote kind change to agent');

                // Astra #13: tombstoned PG top matches must not exhaust limit and hide valid 3rd match
                const pagedDb = await getProjectDb('proj_paged_r3');
                pagedDb.prepare(`DELETE FROM ide_agent_nuggets WHERE project IS NULL`).run();
                pagedDb.prepare(`INSERT INTO ide_agent_nugget_tombstones (key, project, deleted_at) VALUES ('tomb1', NULL, CURRENT_TIMESTAMP), ('tomb2', NULL, CURRENT_TIMESTAMP)`).run();
                const allPagedRows = [
                    { key: 'tomb1', project: null, value: 'deleted-1', kind: 'user', distance: 0.01, created_at: '2026-05-01T00:00:00Z', updated_at: '2026-05-01T00:00:00Z', source: 'global' },
                    { key: 'tomb2', project: null, value: 'deleted-2', kind: 'user', distance: 0.02, created_at: '2026-05-01T00:00:00Z', updated_at: '2026-05-01T00:00:00Z', source: 'global' },
                    { key: 'valid3', project: null, value: 'valid-third-match', kind: 'user', distance: 0.03, created_at: '2026-05-01T00:00:00Z', updated_at: '2026-05-01T00:00:00Z', source: 'global' }
                ];
                let sawSqlTombExclusion = false;
                const pagedPool = {
                    connect: async () => ({
                        release() {},
                        query: async (sql, params) => {
                            if (sql.includes('NOT (project IS NULL AND key = ANY')) {
                                sawSqlTombExclusion = true;
                            }
                            if (sql.includes('key = ANY') && !sql.includes('ORDER BY')) {
                                const reqKeys = params[params.length - 1];
                                return { rows: allPagedRows.filter((r) => Array.isArray(reqKeys) && reqKeys.includes(r.key)) };
                            }
                            const limMatch = sql.match(/LIMIT \$(\d+)/);
                            const offMatch = sql.match(/OFFSET \$(\d+)/);
                            const lim = limMatch ? Number(params[Number(limMatch[1]) - 1]) : allPagedRows.length;
                            const off = offMatch ? Number(params[Number(offMatch[1]) - 1]) : 0;
                            // Intentionally ignore NOT (...) clause to also verify bounded OFFSET fallback
                            return { rows: allPagedRows.slice(off, off + lim) };
                        }
                    })
                };
                const pagedRes = await nuggetNudges({ query: 'valid', project: 'proj_paged_r3', limit: 1, _embedding: [1, 0, 0, 0], _pool: pagedPool });
                assert.strictEqual(sawSqlTombExclusion, true, 'PG semantic query must exclude pending global tombstones');
                assert.ok(pagedRes.content[0].text.includes('valid-third-match'), `Must still return valid 3rd match when top 2 are tombstoned, got: ${pagedRes.content[0].text}`);

                // Astra #14: global candidate shadowed by unembedded/out-of-window PG project override with NO local SQLite copy
                const shadowPool = {
                    connect: async () => ({
                        release() {},
                        query: async (sql, params) => {
                            if (sql.includes('key = ANY') && !sql.includes('ORDER BY')) {
                                const reqKeys = params[params.length - 1];
                                if (Array.isArray(reqKeys) && reqKeys.includes('remote_theme')) {
                                    return {
                                        rows: [{ key: 'remote_theme', project: 'proj_shadow_r3', value: 'project-override-no-local', kind: 'project', distance: null, created_at: '2026-06-01T00:00:00Z', updated_at: '2026-06-01T00:00:00Z', source: 'global' }]
                                    };
                                }
                                return { rows: [] };
                            }
                            return {
                                rows: [
                                    { key: 'remote_theme', project: null, value: 'global-theme', kind: 'user', distance: 0.0, created_at: '2026-05-01T00:00:00Z', updated_at: '2026-05-01T00:00:00Z', source: 'global' },
                                    { key: 'other_key', project: null, value: 'other-val', kind: 'user', distance: 0.1, created_at: '2026-05-01T00:00:00Z', updated_at: '2026-05-01T00:00:00Z', source: 'global' }
                                ]
                            };
                        }
                    })
                };
                const shadowRes = await nuggetNudges({ query: 'theme', project: 'proj_shadow_r3', limit: 1, _embedding: [1, 0, 0, 0], _pool: shadowPool });
                assert.equal(shadowRes.content[0].text.includes('global-theme'), false, 'Global candidate must be shadowed by out-of-window PG project override even without local SQLite copy');
                assert.ok(shadowRes.content[0].text.includes('other-val'));
            }
        } finally {
            setStorageMode(prevMode);
            closeAllDatabases();
            if (prevPath === undefined) delete process.env.SQLITE_PATH;
            else process.env.SQLITE_PATH = prevPath;
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    await t.test('Dual-Audit R04 Lens 2 regressions (Carbon #1-#2, Astra #1, #3-#6, #8-#9)', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r04-l2-'));
        const prevPath = process.env.SQLITE_PATH;
        const prevMode = getStorageMode();
        const prevProjDir = process.env.KRUSCH_PROJECTS_DIR;
        const baseSchemaRows = [
            { column_name: 'id', data_type: 'bigint', udt_name: 'int8' },
            { column_name: 'project', data_type: 'text', udt_name: 'text' },
            { column_name: 'category', data_type: 'text', udt_name: 'text' },
            { column_name: 'content', data_type: 'text', udt_name: 'text' },
            { column_name: 'tags', data_type: 'text', udt_name: 'text' },
            { column_name: 'embedding', data_type: 'USER-DEFINED', udt_name: 'vector' },
            { column_name: 'status', data_type: 'text', udt_name: 'text' },
            { column_name: 'supersedes_id', data_type: 'bigint', udt_name: 'int8' },
            { column_name: 'superseded_by', data_type: 'bigint', udt_name: 'int8' },
            { column_name: 'invalidated_reason', data_type: 'text', udt_name: 'text' },
            { column_name: 'provenance', data_type: 'jsonb', udt_name: 'jsonb' },
            { column_name: 'valid_until', data_type: 'timestamp with time zone', udt_name: 'timestamptz' },
            { column_name: 'sync_uuid', data_type: 'text', udt_name: 'text' },
            { column_name: 'created_at', data_type: 'timestamp with time zone', udt_name: 'timestamptz' },
            { column_name: 'updated_at', data_type: 'timestamp with time zone', udt_name: 'timestamptz' }
        ];
        const baseIdxRows = [
            { indexname: 'idx_agent_memory_project_sync_uuid', indexdef: 'CREATE UNIQUE INDEX idx_agent_memory_project_sync_uuid ON ide_agent_memory (COALESCE(project, \'\'), sync_uuid)' },
            { indexname: 'idx_agent_nuggets_project_key', indexdef: 'CREATE UNIQUE INDEX idx_agent_nuggets_project_key ON ide_agent_nuggets (COALESCE(project, \'\'), key)' }
        ];

        try {
            // 1. [Astra #1] Legacy pg_id IS NOT NULL + sync_uuid IS NULL row keeps sync_uuid NULL on DB init and adopts remote UUID in-place
            {
                const legacyDbFile = path.join(tmpDir, 'legacy_init.db');
                const seedDb = new DatabaseSync(legacyDbFile);
                ensureCanonicalSqliteSchema(seedDb);
                seedDb.prepare(`
                    INSERT INTO ide_agent_memory (id, project, pg_id, category, content, status, sync_uuid, pg_synced)
                    VALUES (42, 'proj_leg_init', '100', 'lesson', 'legacy mapped row', 'ACTIVE', NULL, 1)
                `).run();
                seedDb.close();

                setStorageMode('sqlite');
                process.env.SQLITE_PATH = legacyDbFile;
                closeAllDatabases();
                const reopened = await getProjectDb('proj_leg_init');
                const beforePull = reopened.prepare(`SELECT id, pg_id, sync_uuid, pg_synced FROM ide_agent_memory WHERE id = 42`).get();
                assert.strictEqual(beforePull.sync_uuid, null, 'DB init must defer random sync_uuid backfill for mapped legacy rows (pg_id IS NOT NULL)');

                const adoptPool = {
                    connect: async () => ({
                        release() {},
                        query: async (sql) => {
                            if (sql.includes('information_schema.columns')) return { rows: baseSchemaRows };
                            if (sql.includes('pg_indexes')) return { rows: baseIdxRows };
                            if (sql.includes('format_type(a.atttypid')) return { rows: [{ table_name: 'ide_agent_memory', vec_type: 'vector(4)' }, { table_name: 'ide_agent_nuggets', vec_type: 'vector(4)' }] };
                            if (sql.includes('FROM ide_agent_memory')) {
                                return {
                                    rows: [{
                                        id: '100',
                                        category: 'lesson',
                                        content: 'legacy mapped row',
                                        tags: null,
                                        embedding: null,
                                        status: 'ACTIVE',
                                        sync_uuid: 'remote-uuid-A',
                                        updated_at: '2026-06-01T00:00:00.000Z',
                                        updated_at_cursor: '2026-06-01T00:00:00.000Z'
                                    }]
                                };
                            }
                            return { rows: [] };
                        }
                    })
                };
                const pullRes = await pullProjectMemory('proj_leg_init', reopened, adoptPool);
                assert.strictEqual(pullRes.ok, true);
                const allRows = reopened.prepare(`SELECT id, pg_id, sync_uuid, pg_synced FROM ide_agent_memory`).all();
                assert.strictEqual(allRows.length, 1, 'Legacy holder must adopt remote sync_uuid in-place without inserting a duplicate');
                assert.strictEqual(allRows[0].id, 42);
                assert.strictEqual(String(allRows[0].pg_id), '100');
                assert.strictEqual(allRows[0].sync_uuid, 'remote-uuid-A');
                assert.strictEqual(allRows[0].pg_synced, 1);
            }

            // 2. [Astra #3] Per-table vector dimension probe: memory=vector(2), nuggets=vector(4) preserves nugget [1,2,3,4]; reversed nulls it
            {
                const mem2Nug4Db = new DatabaseSync(':memory:');
                const mem4Nug2Db = new DatabaseSync(':memory:');
                try {
                    ensureCanonicalSqliteSchema(mem2Nug4Db);
                    mem2Nug4Db.prepare(`INSERT INTO ide_agent_nuggets (key, project, value, kind, embedding, pg_synced) VALUES ('n4', 'proj_dims', 'four-dim', 'project', '[1,2,3,4]', 0)`).run();
                    let sentVecN4 = undefined;
                    const poolMem2Nug4 = {
                        connect: async () => ({
                            release() {},
                            query: async (sql, params) => {
                                if (sql.includes('information_schema.columns')) return { rows: baseSchemaRows };
                                if (sql.includes('pg_indexes')) return { rows: baseIdxRows };
                                if (sql.includes('format_type(a.atttypid')) {
                                    return {
                                        rows: [
                                            { table_name: 'ide_agent_memory', vec_type: 'vector(2)' },
                                            { table_name: 'ide_agent_nuggets', vec_type: 'vector(4)' }
                                        ]
                                    };
                                }
                                if (sql.includes('INSERT INTO ide_agent_nuggets')) {
                                    sentVecN4 = params[4];
                                    return { rows: [{ id: 1 }], rowCount: 1 };
                                }
                                return { rows: [], rowCount: 0 };
                            }
                        })
                    };
                    const r1 = await pushProjectMemory('proj_dims', mem2Nug4Db, poolMem2Nug4);
                    assert.strictEqual(r1.ok, true);
                    assert.strictEqual(sentVecN4, '[1,2,3,4]', 'Nugget embedding must NOT be nulled based on ide_agent_memory vector(2)');

                    ensureCanonicalSqliteSchema(mem4Nug2Db);
                    mem4Nug2Db.prepare(`INSERT INTO ide_agent_nuggets (key, project, value, kind, embedding, pg_synced) VALUES ('n2', 'proj_dims', 'mismatch-dim', 'project', '[1,2,3,4]', 0)`).run();
                    let sentVecN2 = undefined;
                    let probedNuggetTable = false;
                    const poolMem4Nug2 = {
                        connect: async () => ({
                            release() {},
                            query: async (sql, params) => {
                                if (sql.includes('information_schema.columns')) return { rows: baseSchemaRows };
                                if (sql.includes('pg_indexes')) return { rows: baseIdxRows };
                                if (sql.includes('format_type(a.atttypid')) {
                                    if (sql.includes("c.relname = 'ide_agent_nuggets'")) {
                                        probedNuggetTable = true;
                                        return { rows: [{ vec_type: 'vector(2)' }] };
                                    }
                                    return {
                                        rows: [
                                            { table_name: 'ide_agent_memory', vec_type: 'vector(4)' },
                                            { table_name: 'ide_agent_nuggets', vec_type: 'vector(2)' }
                                        ]
                                    };
                                }
                                if (sql.includes('INSERT INTO ide_agent_nuggets')) {
                                    sentVecN2 = params[4];
                                    return { rows: [{ id: 2 }], rowCount: 1 };
                                }
                                return { rows: [], rowCount: 0 };
                            }
                        })
                    };
                    const r2 = await pushProjectMemory('proj_dims', mem4Nug2Db, poolMem4Nug2);
                    assert.strictEqual(r2.ok, true);
                    assert.strictEqual(probedNuggetTable, true, 'Mismatch refresh must probe ide_agent_nuggets specifically');
                    assert.strictEqual(sentVecN2, null, 'Incompatible nugget embedding must be nulled after conclusive ide_agent_nuggets probe');
                } finally {
                    mem2Nug4Db.close();
                    mem4Nug2Db.close();
                }
            }

            // 3. [Carbon #1, Astra #8] Tombstone SQL uses IS NOT DISTINCT FROM so untombstoned global row sharing project key survives 3VL
            {
                setStorageMode('postgres');
                process.env.SQLITE_PATH = path.join(tmpDir, 'tomb3vl.db');
                closeAllDatabases();
                const db3vl = await getProjectDb('proj_3vl');
                db3vl.prepare(`INSERT INTO ide_agent_nugget_tombstones (key, project, deleted_at) VALUES ('shared_key', 'proj_3vl', CURRENT_TIMESTAMP)`).run();

                let capturedSql = '';
                const pgStore = [
                    { key: 'shared_key', project: 'proj_3vl', value: 'deleted-proj-val', kind: 'project', distance: 0.01, created_at: '2026-06-01T00:00:00Z', updated_at: '2026-06-01T00:00:00Z', source: 'global' },
                    { key: 'shared_key', project: null, value: 'alive-global-val', kind: 'user', distance: 0.02, created_at: '2026-06-01T00:00:00Z', updated_at: '2026-06-01T00:00:00Z', source: 'global' }
                ];
                const pool3vl = {
                    connect: async () => ({
                        release() {},
                        query: async (sql, params) => {
                            if (sql.includes('ORDER BY embedding')) {
                                capturedSql = sql;
                                // Simulate exact PostgreSQL 3VL filtering for NOT (project = $p ...) vs NOT (project IS NOT DISTINCT FROM $p ...)
                                const usesNullSafe = sql.includes('IS NOT DISTINCT FROM');
                                const projParam = params[1];
                                const tombKeys = params[2] || [];
                                const filtered = pgStore.filter((row) => {
                                    if (tombKeys.includes(row.key)) {
                                        if (usesNullSafe) {
                                            const matchesProj = row.project === projParam;
                                            return !matchesProj;
                                        }
                                        // 3VL: NULL = 'proj_3vl' => NULL => NOT (NULL AND TRUE) => NULL (row dropped!)
                                        if (row.project === null) return false;
                                        return row.project !== projParam;
                                    }
                                    return true;
                                });
                                return { rows: filtered };
                            }
                            return { rows: [] };
                        }
                    })
                };
                const res3vl = await nuggetNudges({
                    query: 'shared',
                    project: 'proj_3vl',
                    kinds: ['user'],
                    limit: 3,
                    _embedding: [1, 0, 0, 0],
                    _pool: pool3vl
                });
                assert.ok(capturedSql.includes('IS NOT DISTINCT FROM'), `Expected null-safe tombstone exclusion SQL, got: ${capturedSql}`);
                assert.ok(res3vl.content[0].text.includes('alive-global-val'), 'Global row sharing a tombstoned project key must NOT be dropped by SQL 3VL');
                assert.equal(res3vl.content[0].text.includes('deleted-proj-val'), false);
            }

            // 4. [Carbon #2] genChanged compares against snapDb rather than null initialDb
            {
                setStorageMode('postgres');
                const validFbPath = path.join(tmpDir, 'fb_gen.db');
                const blockerFile = path.join(tmpDir, 'not_a_dir_blocker');
                fs.writeFileSync(blockerFile, 'x', 'utf8');
                const badFbPath = path.join(blockerFile, 'fb_gen.db');
                closeAllDatabases();

                const fbStore = new Map();
                const fbPool = {
                    connect: async () => ({
                        release() {},
                        query: async (sql, params) => {
                            if (sql.includes('INSERT INTO ide_agent_nuggets')) {
                                fbStore.set(`${params[0] ?? '__global__'}::${params[1]}`, params[2]);
                                return { rows: [{ id: 1 }], rowCount: 1 };
                            }
                            return { rows: [], rowCount: 0 };
                        }
                    }),
                    query: async (sql, params) => {
                        if (sql.includes('DELETE FROM ide_agent_nuggets')) {
                            fbStore.delete(`${params[1] ?? '__global__'}::${params[0]}`);
                            return { rows: [{ key: params[0] }], rowCount: 1 };
                        }
                        return { rows: [], rowCount: 0 };
                    }
                };

                // Step A: bump _nuggetForgetGenFallback via transient ENOTDIR failure
                process.env.SQLITE_PATH = badFbPath;
                await nuggetForget({ key: 'k_fb_gen', project: 'proj_fb_gen', _pool: fbPool });

                // Step B: hold null lock for proj_fb_gen, launch nuggetRemember while SQLITE_PATH fails (initialDb = null)
                let releaseLock;
                const lockGate = new Promise((resolve) => { releaseLock = resolve; });
                const holder = withDbSyncLock(null, 'proj_fb_gen', () => lockGate);

                const remPromise = nuggetRemember({
                    key: 'k_fb_gen',
                    value: 'fresh-after-reopen',
                    kind: 'project',
                    project: 'proj_fb_gen',
                    _embedding: [1, 0, 0, 0],
                    _pool: fbPool
                });
                await new Promise((r) => setTimeout(r, 20));
                // Flip SQLITE_PATH back to valid DB before lock releases so ensureOpenProjectDb opens fresh snapDb
                process.env.SQLITE_PATH = validFbPath;
                releaseLock();
                await holder;
                await remPromise;

                const fbDb = await getProjectDb('proj_fb_gen');
                const cached = fbDb.prepare(`SELECT value, pg_synced FROM ide_agent_nuggets WHERE key = 'k_fb_gen' AND project = 'proj_fb_gen'`).get();
                assert.ok(cached, 'nuggetRemember must NOT falsely skip cache write when initialDb was null and snapDb opened fresh');
                assert.strictEqual(cached.value, 'fresh-after-reopen');
                assert.strictEqual(cached.pg_synced, 1);
            }

            // 5. [Astra #4] Evicting SQLite handle during nuggetRemember PG upsert must NOT deadlock a 1-client pool
            {
                setStorageMode('postgres');
                process.env.SQLITE_PATH = path.join(tmpDir, 'one_client_reopen.db');
                closeAllDatabases();
                await getProjectDb('proj_1c_reopen');

                let inUse = false;
                const waiters = [];
                const acquire = async () => {
                    if (inUse) {
                        await new Promise((resolve) => waiters.push(resolve));
                    }
                    inUse = true;
                    return {
                        release() {
                            inUse = false;
                            const next = waiters.shift();
                            if (next) next();
                        },
                        async query(sql, params) {
                            if (sql.includes('INSERT INTO ide_agent_nuggets')) {
                                // Evict all handles mid-upsert; ensureOpenProjectDb after release must hydrate via this same 1-client pool
                                closeAllDatabases();
                                return { rows: [{ id: 1 }], rowCount: 1 };
                            }
                            if (sql.includes('information_schema.columns')) return { rows: baseSchemaRows };
                            if (sql.includes('pg_indexes')) return { rows: baseIdxRows };
                            if (sql.includes('format_type(a.atttypid')) return { rows: [{ table_name: 'ide_agent_memory', vec_type: 'vector(4)' }, { table_name: 'ide_agent_nuggets', vec_type: 'vector(4)' }] };
                            return { rows: [], rowCount: 0 };
                        }
                    };
                };
                const oneClientPool = { connect: acquire };
                const timeoutGuard = new Promise((_, reject) => setTimeout(() => reject(new Error('DEADLOCK on 1-client pool')), 2000));
                const remRes = await Promise.race([
                    nuggetRemember({
                        key: 'reopen_1c',
                        value: 'saved-cleanly',
                        kind: 'project',
                        project: 'proj_1c_reopen',
                        _embedding: [1, 0, 0, 0],
                        _pool: oneClientPool
                    }),
                    timeoutGuard
                ]);
                assert.ok(remRes.content[0].text.includes('reopen_1c'));
                const reopenDb = await getProjectDb('proj_1c_reopen');
                assert.strictEqual(reopenDb.prepare(`SELECT value FROM ide_agent_nuggets WHERE key = 'reopen_1c'`).get()?.value, 'saved-cleanly');
            }

            // 6. [Astra #5] Separate project DBs serialize global remember & forget on the shared global lock (no resurrection)
            {
                setStorageMode('postgres');
                delete process.env.SQLITE_PATH;
                const projRoot = path.join(tmpDir, 'separate_projects');
                fs.mkdirSync(path.join(projRoot, 'proj_ga'), { recursive: true });
                fs.mkdirSync(path.join(projRoot, 'proj_gb'), { recursive: true });
                process.env.KRUSCH_PROJECTS_DIR = projRoot;
                closeAllDatabases();
                await getProjectDb('proj_ga');
                await getProjectDb('proj_gb');

                const globalStore = new Map();
                let connectEntered;
                const connectEnteredPromise = new Promise((resolve) => { connectEntered = resolve; });
                let allowConnect;
                const allowConnectPromise = new Promise((resolve) => { allowConnect = resolve; });
                let pausedOnce = false;

                const crossDbPool = {
                    connect: async () => {
                        if (!pausedOnce) {
                            pausedOnce = true;
                            connectEntered();
                            await allowConnectPromise;
                        }
                        return {
                            release() {},
                            query: async (sql, params) => {
                                if (sql.includes('INSERT INTO ide_agent_nuggets')) {
                                    globalStore.set(`${params[0] ?? '__global__'}::${params[1]}`, params[2]);
                                    return { rows: [{ id: 1 }], rowCount: 1 };
                                }
                                if (sql.includes('information_schema.columns')) return { rows: baseSchemaRows };
                                if (sql.includes('pg_indexes')) return { rows: baseIdxRows };
                                if (sql.includes('format_type(a.atttypid')) return { rows: [] };
                                return { rows: [], rowCount: 0 };
                            }
                        };
                    },
                    query: async (sql, params) => {
                        if (sql.includes('DELETE FROM ide_agent_nuggets') && sql.includes('project IS NULL')) {
                            const existed = globalStore.delete(`__global__::${params[0]}`);
                            return { rows: existed ? [{ key: params[0] }] : [], rowCount: existed ? 1 : 0 };
                        }
                        return { rows: [], rowCount: 0 };
                    }
                };

                const remGlobal = nuggetRemember({
                    key: 'g_cross_db',
                    value: 'should-not-resurrect',
                    kind: 'user',
                    project: 'proj_ga',
                    _embedding: [1, 0, 0, 0],
                    _pool: crossDbPool
                });
                await connectEnteredPromise;

                let forgetFinishedEarly = false;
                const forgetGlobal = nuggetForget({
                    key: 'g_cross_db',
                    project: null,
                    active_project: 'proj_gb',
                    _pool: crossDbPool
                }).then((r) => {
                    forgetFinishedEarly = !globalStore.has('__global__::g_cross_db');
                    return r;
                });

                await new Promise((r) => setTimeout(r, 25));
                assert.strictEqual(forgetFinishedEarly, false, 'Global forget from proj_gb must wait on shared global lock while proj_ga global remember is in-flight');
                allowConnect();
                await Promise.all([remGlobal, forgetGlobal]);
                assert.strictEqual(globalStore.has('__global__::g_cross_db'), false, 'Deleted global nugget must NOT be resurrected by cross-DB remember');
            }

            // 7. [Astra #6] Closed SQLite handles reopen before local candidate prepare() in nuggetNudges and on entering nuggetForget critical section
            {
                setStorageMode('postgres');
                delete process.env.KRUSCH_PROJECTS_DIR;
                process.env.SQLITE_PATH = path.join(tmpDir, 'closed_reopen.db');
                closeAllDatabases();
                const closedDb = await getProjectDb('proj_closed_r4');
                closedDb.prepare(`INSERT INTO ide_agent_nuggets (key, project, value, kind, embedding, pg_synced) VALUES ('k_nudge_local', 'proj_closed_r4', 'local-after-reopen', 'project', '[1,0,0,0]', 0)`).run();

                let closedInNudge = false;
                let nudgeInUse = false;
                const nudgeWaiters = [];
                const nudgeReopenPool = {
                    connect: async () => {
                        if (nudgeInUse) await new Promise((resolve) => nudgeWaiters.push(resolve));
                        nudgeInUse = true;
                        return {
                            release() {
                                nudgeInUse = false;
                                const next = nudgeWaiters.shift();
                                if (next) next();
                            },
                            async query(sql) {
                                if (sql.includes('ORDER BY embedding') && !closedInNudge) {
                                    closedInNudge = true;
                                    closeAllDatabases();
                                    return { rows: [] };
                                }
                                if (sql.includes('information_schema.columns')) return { rows: baseSchemaRows };
                                if (sql.includes('pg_indexes')) return { rows: baseIdxRows };
                                if (sql.includes('format_type(a.atttypid')) return { rows: [] };
                                return { rows: [] };
                            }
                        };
                    }
                };
                const nudgeRes = await nuggetNudges({
                    query: 'local',
                    project: 'proj_closed_r4',
                    limit: 3,
                    _embedding: [1, 0, 0, 0],
                    _pool: nudgeReopenPool
                });
                assert.ok(nudgeRes.content[0].text.includes('local-after-reopen'), 'nuggetNudges must reopen closed handle before local prepare() without deadlocking 1-client pool');

                // nuggetForget queued behind lock while handle is closed before critical section starts
                const fDb = await getProjectDb('proj_closed_r4');
                fDb.prepare(`INSERT INTO ide_agent_nuggets (key, project, value, kind, embedding, pg_synced) VALUES ('k_forget_closed', 'proj_closed_r4', 'to-delete', 'project', '[1,0,0,0]', 1)`).run();
                let releaseForgetGate;
                const forgetGate = new Promise((resolve) => { releaseForgetGate = resolve; });
                const blocker = withDbSyncLock(fDb, 'proj_closed_r4', () => forgetGate);
                const forgetPool = {
                    query: async () => ({ rows: [{ key: 'k_forget_closed' }], rowCount: 1 })
                };
                const forgetPromise = nuggetForget({ key: 'k_forget_closed', project: 'proj_closed_r4', _pool: forgetPool });
                await new Promise((r) => setTimeout(r, 15));
                closeAllDatabases();
                releaseForgetGate();
                await blocker;
                const forgetRes = await forgetPromise;
                assert.ok(forgetRes.content[0].text.includes('Forgot nugget'), `Expected clean forget after handle reopen, got: ${forgetRes.content[0].text}`);
                const verifyForgetDb = await getProjectDb('proj_closed_r4');
                assert.strictEqual(verifyForgetDb.prepare(`SELECT 1 FROM ide_agent_nuggets WHERE key = 'k_forget_closed'`).get(), undefined);
            }

            // 8. [Astra #9] Late tombstones created during page 0 reload before pagination stop decision and replenish from page 1
            {
                setStorageMode('postgres');
                process.env.SQLITE_PATH = path.join(tmpDir, 'late_page.db');
                closeAllDatabases();
                const lpDb = await getProjectDb('proj_late_page');
                const lpRows = [
                    { key: 'lpA', project: null, value: 'val-A', kind: 'user', distance: 0.01, created_at: '2026-06-01T00:00:00Z', updated_at: '2026-06-01T00:00:00Z', source: 'global' },
                    { key: 'lpB', project: null, value: 'val-B', kind: 'user', distance: 0.02, created_at: '2026-06-01T00:00:00Z', updated_at: '2026-06-01T00:00:00Z', source: 'global' },
                    { key: 'lpC', project: null, value: 'val-C-valid', kind: 'user', distance: 0.03, created_at: '2026-06-01T00:00:00Z', updated_at: '2026-06-01T00:00:00Z', source: 'global' }
                ];
                let pageQueryCount = 0;
                const lpPool = {
                    connect: async () => ({
                        release() {},
                        query: async (sql, params) => {
                            if (sql.includes('ORDER BY embedding')) {
                                pageQueryCount += 1;
                                const limMatch = sql.match(/LIMIT \$(\d+)/);
                                const offMatch = sql.match(/OFFSET \$(\d+)/);
                                const lim = limMatch ? Number(params[Number(limMatch[1]) - 1]) : lpRows.length;
                                const off = offMatch ? Number(params[Number(offMatch[1]) - 1]) : 0;
                                if (off === 0) {
                                    // Simulate concurrent failed deletes inserting tombstones for A and B during page 0
                                    lpDb.prepare(`INSERT OR IGNORE INTO ide_agent_nugget_tombstones (key, project, deleted_at) VALUES ('lpA', NULL, CURRENT_TIMESTAMP), ('lpB', NULL, CURRENT_TIMESTAMP)`).run();
                                }
                                return { rows: lpRows.slice(off, off + lim) };
                            }
                            return { rows: [] };
                        }
                    })
                };
                const lpRes = await nuggetNudges({ query: 'val', project: 'proj_late_page', limit: 1, _embedding: [1, 0, 0, 0], _pool: lpPool });
                assert.ok(pageQueryCount >= 2, `Expected pagination to continue past page 0 after late tombstones, got ${pageQueryCount} queries`);
                assert.ok(lpRes.content[0].text.includes('val-C-valid'), `Expected replenishment candidate C, got: ${lpRes.content[0].text}`);
                assert.equal(lpRes.content[0].text.includes('val-A'), false);
                assert.equal(lpRes.content[0].text.includes('val-B'), false);
            }
        } finally {
            setStorageMode(prevMode);
            closeAllDatabases();
            if (prevPath === undefined) delete process.env.SQLITE_PATH;
            else process.env.SQLITE_PATH = prevPath;
            if (prevProjDir === undefined) delete process.env.KRUSCH_PROJECTS_DIR;
            else process.env.KRUSCH_PROJECTS_DIR = prevProjDir;
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

test('Dual-Audit R05 Lens 2 regressions: all 7 SQLite/nugget P1 invariants', async () => {
    const prevMode = getStorageMode();
    const prevPath = process.env.SQLITE_PATH;
    const prevProjDir = process.env.KRUSCH_PROJECTS_DIR;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r05-l2-'));
    const baseSchemaRows = [
        { column_name: 'id', data_type: 'integer', schema_name: 'public' },
        { column_name: 'category', data_type: 'text', schema_name: 'public' },
        { column_name: 'content', data_type: 'text', schema_name: 'public' },
        { column_name: 'tags', data_type: 'text', schema_name: 'public' },
        { column_name: 'embedding', data_type: 'USER-DEFINED', schema_name: 'public' },
        { column_name: 'status', data_type: 'text', schema_name: 'public' },
        { column_name: 'sync_uuid', data_type: 'uuid', schema_name: 'public' },
        { column_name: 'updated_at', data_type: 'timestamp with time zone', schema_name: 'public' }
    ];
    const baseIdxRows = [
        { indexname: 'idx_agent_memory_project_sync_uuid', indexdef: 'CREATE UNIQUE INDEX idx_agent_memory_project_sync_uuid ON ide_agent_memory (COALESCE(project, \'\'), sync_uuid) WHERE sync_uuid IS NOT NULL' },
        { indexname: 'idx_agent_nuggets_project_key', indexdef: 'CREATE UNIQUE INDEX idx_agent_nuggets_project_key ON ide_agent_nuggets (COALESCE(project, \'\'), key)' }
    ];

    try {
        setStorageMode('postgres');

        // 1. [Carbon #1, Astra #5] Prior global forget (nonzero _globalNuggetForgetGen) must NOT suppress a later global remember fallback on a replacement handle
        {
            process.env.SQLITE_PATH = path.join(tmpDir, 'r05_item1.db');
            delete process.env.KRUSCH_PROJECTS_DIR;
            closeAllDatabases();
            await getProjectDb('proj_r05_1');

            const upPool = {
                query: async () => ({ rows: [{ key: 'g_re_rem' }], rowCount: 1 })
            };
            await nuggetForget({ key: 'g_re_rem', project: null, active_project: 'proj_r05_1', _pool: upPool });

            const downAfterClosePool = {
                connect: async () => {
                    closeAllDatabases();
                    throw new Error('PG offline');
                }
            };
            const remRes = await nuggetRemember({
                key: 'g_re_rem',
                value: 'persisted-on-replacement',
                kind: 'user',
                project: 'proj_r05_1',
                _embedding: [1, 0, 0, 0],
                _pool: downAfterClosePool
            });
            assert.ok(remRes.content[0].text.includes('PG fallback'), `Expected PG fallback, got: ${remRes.content[0].text}`);
            const checkDb = await getProjectDb('proj_r05_1', { hydrate: false });
            const saved = checkDb.prepare(`SELECT value, pg_synced FROM ide_agent_nuggets WHERE key = 'g_re_rem' AND project IS NULL`).get();
            assert.strictEqual(saved?.value, 'persisted-on-replacement', 'Legitimate global fallback write must persist even when _globalNuggetForgetGen > 0');
            assert.strictEqual(Number(saved?.pg_synced), 0);
        }

        // 2. [Carbon #2] nuggetRemember nests withDbSyncLock(snapDb) BEFORE acquiring globalNuggetLock when initialDb is closed
        {
            process.env.SQLITE_PATH = path.join(tmpDir, 'r05_item2.db');
            closeAllDatabases();
            const initialDb = await getProjectDb('proj_r05_2');
            let releaseInitial;
            const initialGate = new Promise((resolve) => { releaseInitial = resolve; });
            const initialBlocker = withDbSyncLock(initialDb, 'proj_r05_2', () => initialGate);

            let enteredPg = false;
            const orderPool = {
                connect: async () => {
                    enteredPg = true;
                    return {
                        release() {},
                        query: async () => ({ rows: [{ id: 1 }], rowCount: 1 })
                    };
                }
            };
            const remPromise = nuggetRemember({
                key: 'g_nested_lock',
                value: 'waits-on-snapDb',
                kind: 'user',
                project: 'proj_r05_2',
                _embedding: [1, 0, 0, 0],
                _pool: orderPool
            });
            await new Promise((r) => setTimeout(r, 15));
            closeAllDatabases();
            const snapDb = await getProjectDb('proj_r05_2', { hydrate: false });
            let releaseSnap;
            const snapGate = new Promise((resolve) => { releaseSnap = resolve; });
            const snapBlocker = withDbSyncLock(snapDb, 'proj_r05_2', () => snapGate);

            releaseInitial();
            await initialBlocker;
            await new Promise((r) => setTimeout(r, 20));
            assert.strictEqual(enteredPg, false, 'nuggetRemember must wait on replacement snapDb lock BEFORE entering global lock / PG');
            releaseSnap();
            await snapBlocker;
            await remPromise;
            assert.strictEqual(enteredPg, true);
        }

        // 3. [Carbon #3, Astra #6] Global nuggetForget queued behind globalNuggetLock recovers cleanly when its activeDb closes while waiting
        {
            process.env.SQLITE_PATH = path.join(tmpDir, 'r05_item3.db');
            closeAllDatabases();
            const gDb = await getProjectDb('proj_r05_3');
            gDb.prepare(`INSERT INTO ide_agent_nuggets (key, project, value, kind, embedding, pg_synced) VALUES ('g_closed_wait', NULL, 'to-forget', 'user', '[1,0,0,0]', 1)`).run();

            let releaseGlobal;
            const globalGate = new Promise((resolve) => { releaseGlobal = resolve; });
            const globalBlocker = withGlobalNuggetLock(() => globalGate);
            const gPool = {
                query: async () => ({ rows: [{ key: 'g_closed_wait' }], rowCount: 1 })
            };
            const forgetPromise = nuggetForget({
                key: 'g_closed_wait',
                project: null,
                active_project: 'proj_r05_3',
                _pool: gPool
            });
            await new Promise((r) => setTimeout(r, 20));
            closeAllDatabases();
            releaseGlobal();
            await globalBlocker;

            const forgetRes = await forgetPromise;
            assert.ok(forgetRes.content[0].text.includes('Forgot nugget'), `Expected clean global forget after handle close while queued, got: ${forgetRes.content[0].text}`);
            const verifyDb = await getProjectDb('proj_r05_3', { hydrate: false });
            assert.strictEqual(verifyDb.prepare(`SELECT 1 FROM ide_agent_nuggets WHERE key = 'g_closed_wait' AND project IS NULL`).get(), undefined);
        }

        // 4. [Carbon #4] getProjectDb(project, { hydrate: false }) never invokes pullProjectMemory / dbSyncLock hydration
        {
            process.env.SQLITE_PATH = path.join(tmpDir, 'r05_item4.db');
            closeAllDatabases();
            const hDb = await getProjectDb('proj_r05_4a', { hydrate: false });
            assert.ok(hDb, 'Non-hydrating getProjectDb should open handle');
            let releaseLock;
            const lockGate = new Promise((resolve) => { releaseLock = resolve; });
            const lockBlocker = withDbSyncLock(hDb, 'proj_r05_4a', () => lockGate);
            // Calling getProjectDb for another project on the shared SQLITE_PATH with { hydrate: false } must resolve immediately without blocking on dbSyncLock
            const fastRes = await Promise.race([
                getProjectDb('proj_r05_4b', { hydrate: false }).then((d) => ({ ok: Boolean(d) })),
                new Promise((resolve) => setTimeout(() => resolve({ ok: false, timedOut: true }), 200))
            ]);
            releaseLock();
            await lockBlocker;
            assert.strictEqual(fastRes.ok, true, 'Non-hydrating getProjectDb must not block on hydration / dbSyncLock');
        }

        // 5. [Astra #1] Multiple mapped legacy rows with empty-string sync_uuid = '' normalize to NULL before idx_memory_sync_uuid creation
        {
            const legacyDb = new DatabaseSync(':memory:');
            try {
                legacyDb.exec(`
                    CREATE TABLE ide_agent_memory (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        project TEXT,
                        category TEXT NOT NULL,
                        content TEXT NOT NULL,
                        tags TEXT,
                        embedding TEXT,
                        pg_id INTEGER,
                        pg_synced BOOLEAN DEFAULT 1,
                        sync_uuid TEXT,
                        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
                    );
                    INSERT INTO ide_agent_memory (project, category, content, pg_id, pg_synced, sync_uuid) VALUES
                        ('proj_legacy', 'lesson', 'legacy row 1', 101, 1, ''),
                        ('proj_legacy', 'lesson', 'legacy row 2', 102, 1, '');
                `);
                assert.doesNotThrow(() => ensureCanonicalSqliteSchema(legacyDb));
                const rows = legacyDb.prepare(`SELECT pg_id, sync_uuid FROM ide_agent_memory ORDER BY pg_id ASC`).all();
                assert.strictEqual(rows.length, 2);
                assert.strictEqual(rows[0].sync_uuid, null, 'Empty sync_uuid on mapped legacy row 101 must normalize to NULL');
                assert.strictEqual(rows[1].sync_uuid, null, 'Empty sync_uuid on mapped legacy row 102 must normalize to NULL');
            } finally {
                legacyDb.close();
            }
        }

        // 6. [Astra #2] Incompatible-ID dirty row lacking sync_uuid persists a durable sync_uuid before INSERT for idempotent lost-ack retry
        {
            const mmDb = new DatabaseSync(':memory:');
            try {
                ensureCanonicalSqliteSchema(mmDb);
                mmDb.prepare(`INSERT INTO ide_agent_memory (id, project, pg_id, category, content, status, sync_uuid, pg_synced) VALUES (1, 'proj_mm', '42', 'decision', 'mismatched int id row', 'ACTIVE', NULL, 0)`).run();
                mmDb.prepare(`INSERT INTO ide_agent_memory (id, project, pg_id, category, content, status, sync_uuid, pg_synced) VALUES (2, 'proj_mm', '22222222-2222-4222-8222-222222222222', 'decision', 'compatible uuid row', 'ACTIVE', NULL, 0)`).run();
                const uuidSchemaRows = [
                    { column_name: 'id', data_type: 'uuid', schema_name: 'public' },
                    { column_name: 'category', data_type: 'text', schema_name: 'public' },
                    { column_name: 'content', data_type: 'text', schema_name: 'public' },
                    { column_name: 'tags', data_type: 'text', schema_name: 'public' },
                    { column_name: 'embedding', data_type: 'USER-DEFINED', schema_name: 'public' },
                    { column_name: 'status', data_type: 'text', schema_name: 'public' },
                    { column_name: 'sync_uuid', data_type: 'uuid', schema_name: 'public' },
                    { column_name: 'updated_at', data_type: 'timestamp with time zone', schema_name: 'public' }
                ];
                const remoteByUuid = new Map();
                const insertSqls = [];
                const mmPool = {
                    connect: async () => ({
                        release() {},
                        query: async (sql, params) => {
                            if (sql.includes('information_schema.columns')) return { rows: uuidSchemaRows };
                            if (sql.includes('pg_indexes')) return { rows: baseIdxRows };
                            if (sql.includes('format_type(a.atttypid')) return { rows: [] };
                            if (sql.includes('INSERT INTO ide_agent_memory')) {
                                insertSqls.push({ sql, params });
                                const uuidParam = params[params.length - 1];
                                remoteByUuid.set(uuidParam, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
                                if (insertSqls.length === 1) {
                                    // Simulate committed write with lost acknowledgement on first attempt
                                    throw new Error('simulated lost ack');
                                }
                                return { rows: [{ id: remoteByUuid.get(uuidParam), status: 'ACTIVE', updated_at_cursor: '2026-06-01T00:00:00.000Z' }], rowCount: 1 };
                            }
                            if (sql.includes('UPDATE ide_agent_memory')) {
                                return { rows: [{ id: '22222222-2222-4222-8222-222222222222', status: 'ACTIVE', updated_at_cursor: '2026-06-01T00:00:00.000Z' }], rowCount: 1 };
                            }
                            return { rows: [], rowCount: 0 };
                        }
                    })
                };

                await pushProjectMemory('proj_mm', mmDb, mmPool);
                const row1AfterFail = mmDb.prepare(`SELECT sync_uuid FROM ide_agent_memory WHERE id = 1`).get();
                const row2AfterFail = mmDb.prepare(`SELECT sync_uuid FROM ide_agent_memory WHERE id = 2`).get();
                assert.ok(row1AfterFail.sync_uuid, 'Incompatible-ID row entering INSERT must persist a durable sync_uuid');
                assert.strictEqual(row2AfterFail.sync_uuid, null, 'Compatible mapped row must keep deferred UUID adoption');
                assert.ok(insertSqls[0].sql.includes('sync_uuid') && insertSqls[0].sql.includes('ON CONFLICT'), 'Incompatible-ID INSERT must include sync_uuid and ON CONFLICT');

                await pushProjectMemory('proj_mm', mmDb, mmPool);
                assert.strictEqual(remoteByUuid.size, 1, 'Lost-ack retry must reuse persisted sync_uuid idempotently');
                assert.strictEqual(insertSqls[1].params[insertSqls[1].params.length - 1], row1AfterFail.sync_uuid);
            } finally {
                mmDb.close();
            }
        }

        // 8. [Astra #4] Cross-DB replay cannot resurrect a newer acked global forget or erase a newer acked global remember
        {
            const projRoot = path.join(tmpDir, 'r05_item8_projects');
            fs.mkdirSync(path.join(projRoot, 'proj_r05_a'), { recursive: true });
            fs.mkdirSync(path.join(projRoot, 'proj_r05_b'), { recursive: true });
            process.env.KRUSCH_PROJECTS_DIR = projRoot;
            delete process.env.SQLITE_PATH;
            closeAllDatabases();
            const dbA = await getProjectDb('proj_r05_a', { hydrate: false });
            const dbB = await getProjectDb('proj_r05_b', { hydrate: false });

            const remoteGlobal = new Map();
            const downPool = {
                connect: async () => { throw new Error('PG down'); },
                query: async () => { throw new Error('PG down'); }
            };
            const upPool = {
                connect: async () => ({
                    release() {},
                    query: async (sql, params) => {
                        if (sql.includes('information_schema.columns')) return { rows: baseSchemaRows };
                        if (sql.includes('pg_indexes')) return { rows: baseIdxRows };
                        if (sql.includes('format_type(a.atttypid')) return { rows: [] };
                        if (sql.includes('INSERT INTO ide_agent_nuggets')) {
                            remoteGlobal.set(params[1], { value: params[2], updatedAt: params[5] || new Date().toISOString() });
                            return { rows: [{ id: 1 }], rowCount: 1 };
                        }
                        if (sql.includes('DELETE FROM ide_agent_nuggets') && sql.includes('project IS NULL')) {
                            const existed = remoteGlobal.delete(params[0]);
                            return { rows: existed ? [{ key: params[0] }] : [], rowCount: existed ? 1 : 0 };
                        }
                        return { rows: [], rowCount: 0 };
                    }
                }),
                query: async (sql, params) => {
                    if (sql.includes('DELETE FROM ide_agent_nuggets') && sql.includes('project IS NULL')) {
                        const existed = remoteGlobal.delete(params[0]);
                        return { rows: existed ? [{ key: params[0] }] : [], rowCount: existed ? 1 : 0 };
                    }
                    return { rows: [], rowCount: 0 };
                }
            };

            // Sequence A: A queues global write during outage -> B forgets successfully -> A retries push (must NOT resurrect)
            await nuggetRemember({ key: 'g_r05_seq1', value: 'stale-write', kind: 'user', project: 'proj_r05_a', _embedding: [1, 0, 0, 0], _pool: downPool });
            await nuggetForget({ key: 'g_r05_seq1', project: null, active_project: 'proj_r05_b', _pool: upPool });
            await pushProjectMemory('proj_r05_a', dbA, upPool);
            assert.strictEqual(remoteGlobal.has('g_r05_seq1'), false, 'Stale queued global write from proj A must NOT resurrect newer acked global forget from proj B');
            assert.strictEqual(dbA.prepare(`SELECT 1 FROM ide_agent_nuggets WHERE key = 'g_r05_seq1' AND project IS NULL`).get(), undefined, 'Superseded local pending global write should be cleaned up');

            // Sequence B: B queues global tombstone during outage -> A remembers successfully -> B retries push (must NOT delete)
            await nuggetForget({ key: 'g_r05_seq2', project: null, active_project: 'proj_r05_b', _pool: downPool });
            assert.ok(dbB.prepare(`SELECT 1 FROM ide_agent_nugget_tombstones WHERE key = 'g_r05_seq2' AND project IS NULL`).get(), 'dbB must own pending global tombstone before replay');
            await nuggetRemember({ key: 'g_r05_seq2', value: 'newer-live-val', kind: 'user', project: 'proj_r05_a', _embedding: [1, 0, 0, 0], _pool: upPool });
            await pushProjectMemory('proj_r05_b', dbB, upPool);
            assert.strictEqual(remoteGlobal.get('g_r05_seq2')?.value, 'newer-live-val', 'Stale queued global tombstone from proj B must NOT delete newer acked global remember from proj A');
            assert.strictEqual(dbB.prepare(`SELECT 1 FROM ide_agent_nugget_tombstones WHERE key = 'g_r05_seq2' AND project IS NULL`).get(), undefined, 'Superseded local pending global tombstone should be cleaned up');
        }

        // R06-L2 Regressions (Astra #1..#5, Carbon #1..#4)
        {
            const r06ProjRoot = path.join(tmpDir, 'r06_projects');
            const pA = path.join(r06ProjRoot, 'proj_r06_a');
            const pB = path.join(r06ProjRoot, 'proj_r06_b');
            fs.mkdirSync(pA, { recursive: true });
            fs.mkdirSync(pB, { recursive: true });
            process.env.KRUSCH_PROJECTS_DIR = r06ProjRoot;
            delete process.env.SQLITE_PATH;
            closeAllDatabases();

            const downPool = {
                connect: async () => { throw new Error('PG down'); },
                query: async () => { throw new Error('PG down'); }
            };

            // 1. [Astra #1] Previously forgotten global key where both initial SQLite opens fail, PG fails, fallback reopen succeeds
            const failOpenDir = path.join(r06ProjRoot, 'proj_r06_failopen');
            const failAgentPath = path.join(failOpenDir, '.agent');
            fs.mkdirSync(failOpenDir, { recursive: true });
            const liveUpPool = {
                connect: async () => ({
                    release() {},
                    query: async () => ({ rows: [{ id: 1 }], rowCount: 1 })
                }),
                query: async () => ({ rows: [{ key: 'g_r06_fb' }], rowCount: 1 })
            };
            await nuggetForget({ key: 'g_r06_fb', project: null, active_project: 'proj_r06_failopen', _pool: liveUpPool });
            closeAllDatabases();
            fs.rmSync(failAgentPath, { recursive: true, force: true });
            // Temporarily block `.agent` as a regular file so initial SQLite opens fail, then restore before fallback reopen
            fs.writeFileSync(failAgentPath, 'block-open');
            let origWarn = console.warn;
            console.warn = (...args) => {
                if (String(args[0] || '').includes('PostgreSQL unavailable') && fs.existsSync(failAgentPath) && fs.statSync(failAgentPath).isFile()) {
                    fs.unlinkSync(failAgentPath);
                }
            };
            try {
                await nuggetRemember({
                    key: 'g_r06_fb',
                    value: 'fallback-after-forget',
                    kind: 'user',
                    project: 'proj_r06_failopen',
                    _embedding: [1, 0, 0, 0],
                    _pool: downPool
                });
            } finally {
                console.warn = origWarn;
            }
            const fbDb = await getProjectDb('proj_r06_failopen', { hydrate: false });
            assert.strictEqual(
                fbDb.prepare(`SELECT value FROM ide_agent_nuggets WHERE key = 'g_r06_fb' AND project IS NULL`).get()?.value,
                'fallback-after-forget',
                'Fallback global write must persist even when initial SQLite opens failed after a prior global forget'
            );

            // 2. [Astra #2 / Carbon #4] Cold getProjectDb with blocked hydration + closeAllDatabases returns null (never closed handle)
            closeAllDatabases();
            const { createRequire } = await import('node:module');
            const req = createRequire(import.meta.url);
            const pgMod = req('pg');
            const PgPoolCtor = pgMod.Pool || pgMod.default?.Pool;
            const origPgProtoConnect = PgPoolCtor.prototype.connect;
            let releaseHydrate;
            const hydrateGate = new Promise((resolve) => { releaseHydrate = resolve; });
            let enteredHydrate;
            const hydrateEntered = new Promise((resolve) => { enteredHydrate = resolve; });
            const prevDbUrl = process.env.DATABASE_URL;
            process.env.DATABASE_URL = 'postgres://127.0.0.1:1/nonexistent_test';
            PgPoolCtor.prototype.connect = async function () {
                enteredHydrate();
                await hydrateGate;
                throw new Error('aborted hydration');
            };
            let coldHandle;
            try {
                const coldPromise = getProjectDb('proj_r06_cold');
                await hydrateEntered;
                closeAllDatabases();
                releaseHydrate();
                coldHandle = await coldPromise;
            } finally {
                PgPoolCtor.prototype.connect = origPgProtoConnect;
                if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
                else process.env.DATABASE_URL = prevDbUrl;
            }
            assert.strictEqual(coldHandle, null, 'Cold getProjectDb invalidated by closeAllDatabases during hydration must return null');

            // Closed cached handle must be treated as stale and reopened cleanly
            const reopenHandle = await getProjectDb('proj_r06_a', { hydrate: false });
            reopenHandle.close();
            const freshHandle = await getProjectDb('proj_r06_a', { hydrate: false });
            assert.ok(freshHandle && freshHandle.isOpen === true, 'Closed cached handle must be evicted and reopened');

            // 3. [Astra #3 / Carbon #2] Simulated restart preserves global ack/deletion watermark and prevents resurrection
            closeAllDatabases();
            const remoteR06 = new Map();
            const r06Pool = {
                connect: async () => ({
                    release() {},
                    query: async (sql, params) => {
                        if (sql.includes('information_schema.columns')) return { rows: baseSchemaRows };
                        if (sql.includes('pg_indexes')) return { rows: baseIdxRows };
                        if (sql.includes('format_type(a.atttypid')) return { rows: [] };
                        if (sql.includes('INSERT INTO ide_agent_nuggets')) {
                            const updatedAt = params[5] || new Date().toISOString();
                            remoteR06.set(params[1], { value: params[2], updatedAt });
                            return { rows: [{ id: 1, updated_at: updatedAt }], rowCount: 1 };
                        }
                        if (sql.includes('SELECT updated_at') && sql.includes('FROM ide_agent_nuggets')) {
                            const row = remoteR06.get(params[0]);
                            return row ? { rows: [{ updated_at: row.updatedAt }], rowCount: 1 } : { rows: [], rowCount: 0 };
                        }
                        if (sql.includes('DELETE FROM ide_agent_nuggets') && sql.includes('project IS NULL')) {
                            const row = remoteR06.get(params[0]);
                            if (!row) return { rows: [], rowCount: 0 };
                            if (params.length > 1 && sql.includes('updated_at < ') && Date.parse(row.updatedAt) >= Date.parse(params[1])) {
                                return { rows: [], rowCount: 0 };
                            }
                            if (params.length > 1 && sql.includes('updated_at <=') && Date.parse(row.updatedAt) > Date.parse(params[1])) {
                                return { rows: [], rowCount: 0 };
                            }
                            if (params.length > 1 && sql.includes('updated_at =') && Date.parse(row.updatedAt) !== Date.parse(params[1])) {
                                return { rows: [], rowCount: 0 };
                            }
                            remoteR06.delete(params[0]);
                            return { rows: [{ key: params[0] }], rowCount: 1 };
                        }
                        return { rows: [], rowCount: 0 };
                    }
                }),
                query: async (sql, params) => {
                    if (sql.includes('DELETE FROM ide_agent_nuggets') && sql.includes('project IS NULL')) {
                        const existed = remoteR06.delete(params[0]);
                        return { rows: existed ? [{ key: params[0] }] : [], rowCount: existed ? 1 : 0 };
                    }
                    return { rows: [], rowCount: 0 };
                }
            };
            await nuggetRemember({ key: 'g_r06_restart', value: 'old-offline', kind: 'user', project: 'proj_r06_a', _embedding: [1, 0, 0, 0], _pool: downPool });
            await nuggetForget({ key: 'g_r06_restart', project: null, active_project: 'proj_r06_b', _pool: r06Pool });
            // Simulate full restart (closes DB caches + clears in-memory ack map & op seq)
            closeAllDatabases();
            const dbARestart = await getProjectDb('proj_r06_a', { hydrate: false });
            await pushProjectMemory('proj_r06_a', dbARestart, r06Pool);
            assert.strictEqual(remoteR06.has('g_r06_restart'), false, 'Pre-restart offline global write must NOT resurrect post-restart forget');
            assert.strictEqual(dbARestart.prepare(`SELECT 1 FROM ide_agent_nuggets WHERE key = 'g_r06_restart' AND project IS NULL`).get(), undefined);

            // 4. [Astra #4 / Carbon #1] Legacy op_gen=0 row pushed from A must NOT outrank newer offline forget from B
            const dbBLegacy = await getProjectDb('proj_r06_b', { hydrate: false });
            dbARestart.prepare(`
                INSERT INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen)
                VALUES ('g_r06_legacy', NULL, 'legacy-val', 'user', '[1,0,0,0]', '2026-01-01T00:00:00.000Z', 0, 0)
            `).run();
            await nuggetForget({ key: 'g_r06_legacy', project: null, active_project: 'proj_r06_b', _pool: downPool });
            await pushProjectMemory('proj_r06_a', dbARestart, r06Pool);
            assert.strictEqual(remoteR06.get('g_r06_legacy')?.value, 'legacy-val');
            await pushProjectMemory('proj_r06_b', dbBLegacy, r06Pool);
            assert.strictEqual(remoteR06.has('g_r06_legacy'), false, 'Newer offline forget from B must delete legacy op_gen=0 row pushed by A');

            // 5. [Astra #5 / Carbon #3] PG clock +2s ahead:
            // (a) With PG returning updated_at, remember+forget aligns via shared monotonic watermark
            const skewedStore = new Map();
            const skewedAlignedPool = {
                connect: async () => ({
                    release() {},
                    query: async (sql, params) => {
                        if (sql.includes('information_schema.columns')) return { rows: baseSchemaRows };
                        if (sql.includes('pg_indexes')) return { rows: baseIdxRows };
                        if (sql.includes('format_type(a.atttypid')) return { rows: [] };
                        if (sql.includes('INSERT INTO ide_agent_nuggets')) {
                            const serverTs = new Date(Date.now() + 2000).toISOString();
                            skewedStore.set(params[1], { value: params[2], updatedAt: serverTs });
                            return { rows: [{ id: 1, updated_at: serverTs }], rowCount: 1 };
                        }
                        if (sql.includes('SELECT updated_at') && sql.includes('FROM ide_agent_nuggets')) {
                            const row = skewedStore.get(params[0]);
                            return row ? { rows: [{ updated_at: row.updatedAt }], rowCount: 1 } : { rows: [], rowCount: 0 };
                        }
                        if (sql.includes('DELETE FROM ide_agent_nuggets') && sql.includes('project IS NULL')) {
                            const row = skewedStore.get(params[0]);
                            if (!row) return { rows: [], rowCount: 0 };
                            if (sql.includes('updated_at < ') && Date.parse(row.updatedAt) >= Date.parse(params[1])) return { rows: [], rowCount: 0 };
                            if (sql.includes('updated_at <=') && Date.parse(row.updatedAt) > Date.parse(params[1])) return { rows: [], rowCount: 0 };
                            if (sql.includes('updated_at =') && Date.parse(row.updatedAt) !== Date.parse(params[1])) return { rows: [], rowCount: 0 };
                            skewedStore.delete(params[0]);
                            return { rows: [{ key: params[0] }], rowCount: 1 };
                        }
                        return { rows: [], rowCount: 0 };
                    }
                }),
                query: async () => { throw new Error('PG down'); }
            };
            await nuggetRemember({ key: 'g_r06_skew_ok', value: 'v1', kind: 'user', project: 'proj_r06_a', _embedding: [1, 0, 0, 0], _pool: skewedAlignedPool });
            await nuggetForget({ key: 'g_r06_skew_ok', project: null, active_project: 'proj_r06_a', _pool: downPool });
            await pushProjectMemory('proj_r06_a', dbARestart, skewedAlignedPool);
            assert.strictEqual(skewedStore.has('g_r06_skew_ok'), false, 'Clock-skewed remember+forget with server updated_at must delete the row');

            // (b) When guarded DELETE returns 0 rows and PG row is STILL present (unproven skew), tombstone MUST stay pending
            skewedStore.set('g_r06_skew_keep', { value: 'still-here', updatedAt: new Date(Date.now() + 5000).toISOString() });
            await nuggetForget({ key: 'g_r06_skew_keep', project: null, active_project: 'proj_r06_a', _pool: downPool });
            const skewPush = await pushProjectMemory('proj_r06_a', dbARestart, skewedAlignedPool);
            assert.strictEqual(skewedStore.has('g_r06_skew_keep'), true);
            assert.ok(
                dbARestart.prepare(`SELECT 1 FROM ide_agent_nugget_tombstones WHERE key = 'g_r06_skew_keep' AND project IS NULL`).get(),
                'Tombstone must NOT be cleared when guarded DELETE returned 0 rows while PG row is still present'
            );
            assert.ok(Array.isArray(skewPush.conflicts) && skewPush.conflicts.some((c) => c.key === 'g_r06_skew_keep'));
        }

        // R07-L2 Regressions (Astra P0 #1/#5/#6 + P1 #2/#3/#4, Carbon P1 #1)
        {
            const r07Root = path.join(tmpDir, 'r07_projects');
            const pA = path.join(r07Root, 'proj_r07_a');
            const pB = path.join(r07Root, 'proj_r07_b');
            fs.mkdirSync(pA, { recursive: true });
            fs.mkdirSync(pB, { recursive: true });
            process.env.KRUSCH_PROJECTS_DIR = r07Root;
            delete process.env.SQLITE_PATH;
            delete process.env.KRUSCH_GLOBAL_STATE_PATH;
            closeAllDatabases();

            const downPool = {
                connect: async () => { throw new Error('PG down'); },
                query: async () => { throw new Error('PG down'); }
            };

            // 1. [Astra P0 #1] Pending prior tombstone with failed initial SQLite opens must NOT discard newer fallback remember
            await nuggetForget({ key: 'g_r07_pend', project: null, active_project: 'proj_r07_a', _pool: downPool });
            closeAllDatabases();
            const agentPathA = path.join(pA, '.agent');
            const savedAgentA = path.join(tmpDir, 'r07_saved_agent_a');
            fs.renameSync(agentPathA, savedAgentA);
            fs.writeFileSync(agentPathA, 'block-open');
            const origWarn = console.warn;
            console.warn = (...args) => {
                if (String(args[0] || '').includes('PostgreSQL unavailable') && fs.existsSync(agentPathA) && fs.statSync(agentPathA).isFile()) {
                    fs.unlinkSync(agentPathA);
                    fs.renameSync(savedAgentA, agentPathA);
                }
            };
            let pendRes;
            try {
                pendRes = await nuggetRemember({
                    key: 'g_r07_pend',
                    value: 'newer-fallback-value',
                    kind: 'user',
                    project: 'proj_r07_a',
                    _embedding: [1, 0, 0, 0],
                    _pool: downPool
                });
            } finally {
                console.warn = origWarn;
            }
            assert.ok(pendRes.content[0].text.includes('PG fallback'), `Expected fallback success, got: ${pendRes.content[0].text}`);
            const dbA07 = await getProjectDb('proj_r07_a', { hydrate: false });
            assert.strictEqual(
                dbA07.prepare(`SELECT value FROM ide_agent_nuggets WHERE key = 'g_r07_pend' AND project IS NULL`).get()?.value,
                'newer-fallback-value',
                'Newer fallback global remember must supersede pending prior tombstone even when initial opens failed'
            );
            assert.strictEqual(
                dbA07.prepare(`SELECT 1 FROM ide_agent_nugget_tombstones WHERE key = 'g_r07_pend' AND project IS NULL`).get(),
                undefined,
                'Superseded pending tombstone must be cleared after fallback remember persists'
            );

            // 2. [Astra P0 #5] Unrelated key A's future opTs must NOT leak onto key B's offline forget
            const { recordGlobalNuggetAckOp, getGlobalNuggetAckOp, nextGlobalNuggetOpTs, nextGlobalNuggetOpGen } = await import('../src/sqlite-engine.js');
            const futureTs = new Date(Date.now() + 60_000).toISOString();
            recordGlobalNuggetAckOp('g_r07_key_a', 'remember', nextGlobalNuggetOpGen(dbA07), futureTs, futureTs, dbA07);
            const keyBTs = nextGlobalNuggetOpTs('g_r07_key_b', dbA07);
            assert.ok(Date.parse(keyBTs) < Date.parse(futureTs) - 30_000, `Key B opTs (${keyBTs}) must not inherit unrelated key A future watermark (${futureTs})`);

            // 3. [Astra P0 #6] Direct global PG UPSERT uses server-backed GREATEST(CURRENT_TIMESTAMP, $6::timestamptz) floor
            let sawGreatestFloor = false;
            const floorPool = {
                connect: async () => ({
                    release() {},
                    query: async (sql, params) => {
                        if (sql.includes('INSERT INTO ide_agent_nuggets')) {
                            sawGreatestFloor = sql.includes('GREATEST(CURRENT_TIMESTAMP, $6::timestamptz)');
                            const persistedTs = new Date(Math.max(Date.now(), Date.parse(params[5]))).toISOString();
                            return { rows: [{ id: 1, updated_at: persistedTs }], rowCount: 1 };
                        }
                        return { rows: [], rowCount: 0 };
                    }
                })
            };
            await nuggetRemember({ key: 'g_r07_floor', value: 'fresh', kind: 'user', project: 'proj_r07_a', _embedding: [1, 0, 0, 0], _pool: floorPool });
            assert.strictEqual(sawGreatestFloor, true, 'Direct global PG UPSERT must use server-backed GREATEST(CURRENT_TIMESTAMP, $6::timestamptz)');

            // 4. [Carbon P1 #1] Higher op_gen with null remoteUpdatedAt must NOT retain stale remoteUpdatedAt from older op_gen
            const g1 = nextGlobalNuggetOpGen(dbA07);
            const t5 = '2026-12-31T06:00:05.000Z';
            recordGlobalNuggetAckOp('g_r07_coalesce', 'remember', g1, '2026-12-31T06:00:00.000Z', t5, dbA07);
            const g2 = nextGlobalNuggetOpGen(dbA07);
            recordGlobalNuggetAckOp('g_r07_coalesce', 'remember', g2, '2026-12-31T06:00:06.000Z', null, dbA07);
            const ackG2 = getGlobalNuggetAckOp('g_r07_coalesce', dbA07);
            assert.strictEqual(ackG2.gen, g2);
            assert.strictEqual(ackG2.remoteUpdatedAt, null, 'Newer op_gen with null remoteUpdatedAt must clear older remoteUpdatedAt');

            // 5. [Astra P1 #3] Atomic durable generation allocation yields strictly increasing distinct gens across handles
            const sharedLedgerPath = path.join(tmpDir, 'r07_atomic_ledger.db');
            const h1 = new DatabaseSync(sharedLedgerPath);
            const h2 = new DatabaseSync(sharedLedgerPath);
            try {
                h1.exec(`CREATE TABLE ide_agent_global_nugget_meta (id INTEGER PRIMARY KEY CHECK (id = 1), last_op_gen INTEGER NOT NULL DEFAULT 0, last_op_ts_ms INTEGER NOT NULL DEFAULT 0)`);
                const stmt = (h) => h.prepare(`
                    INSERT INTO ide_agent_global_nugget_meta (id, last_op_gen, last_op_ts_ms)
                    VALUES (1, ?, 0)
                    ON CONFLICT(id) DO UPDATE SET
                        last_op_gen = MAX(ide_agent_global_nugget_meta.last_op_gen + 1, excluded.last_op_gen)
                    RETURNING last_op_gen
                `);
                const floor = Date.now() * 1000;
                const v1 = Number(stmt(h1).get(floor).last_op_gen);
                const v2 = Number(stmt(h2).get(floor).last_op_gen);
                assert.ok(v2 > v1, `Concurrent atomic gen allocation must be strictly increasing (${v1} -> ${v2})`);
            } finally {
                h1.close();
                h2.close();
            }

            // 6. [Astra P1 #4] Legacy future-dated op_gen=0 row replayed by A is cleanly superseded by B's newer positive-gen remember
            const dbB07 = await getProjectDb('proj_r07_b', { hydrate: false });
            const legStore = new Map();
            const legPool = {
                connect: async () => ({
                    release() {},
                    query: async (sql, params) => {
                        if (sql.includes('information_schema.columns')) return { rows: baseSchemaRows };
                        if (sql.includes('pg_indexes')) return { rows: baseIdxRows };
                        if (sql.includes('format_type(a.atttypid')) return { rows: [] };
                        if (sql.includes('INSERT INTO ide_agent_nuggets')) {
                            const existing = legStore.get(params[1]);
                            if (!existing || Date.parse(params[5]) >= Date.parse(existing.updatedAt)) {
                                legStore.set(params[1], { value: params[2], updatedAt: params[5] });
                                return { rows: [{ id: 1, updated_at: params[5] }], rowCount: 1 };
                            }
                            return { rows: [], rowCount: 0 };
                        }
                        if (sql.includes('SELECT updated_at') && sql.includes('FROM ide_agent_nuggets')) {
                            const existing = legStore.get(params[0]);
                            return existing ? { rows: [{ updated_at: existing.updatedAt }], rowCount: 1 } : { rows: [], rowCount: 0 };
                        }
                        if (sql.includes('UPDATE ide_agent_nuggets') && sql.includes('updated_at = $6::timestamptz')) {
                            const existing = legStore.get(params[0]);
                            if (existing && Date.parse(existing.updatedAt) === Date.parse(params[5])) {
                                legStore.set(params[0], { value: params[1], updatedAt: new Date(Date.parse(existing.updatedAt) + 1).toISOString() });
                                return { rows: [{ id: 1, updated_at: legStore.get(params[0]).updatedAt }], rowCount: 1 };
                            }
                            return { rows: [], rowCount: 0 };
                        }
                        return { rows: [], rowCount: 0 };
                    }
                })
            };
            const legFutureTs = new Date(Date.now() + 2000).toISOString();
            dbA07.prepare(`
                INSERT INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen)
                VALUES ('g_r07_legacy', NULL, 'legacy-future', 'user', '[1,0,0,0]', ?, 0, 0)
            `).run(legFutureTs);
            await nuggetRemember({ key: 'g_r07_legacy', value: 'new-pos-gen', kind: 'user', project: 'proj_r07_b', _embedding: [1, 0, 0, 0], _pool: downPool });
            await pushProjectMemory('proj_r07_a', dbA07, legPool);
            assert.strictEqual(legStore.get('g_r07_legacy')?.value, 'legacy-future');
            await pushProjectMemory('proj_r07_b', dbB07, legPool);
            assert.strictEqual(legStore.get('g_r07_legacy')?.value, 'new-pos-gen', 'Newer positive-gen remember must supersede known future-dated legacy op_gen=0 replay');

            // 7. [Astra P1 #2] Unwritable ledger defers global replay and retains forget tombstone instead of resurrecting
            const prevGlobalState = process.env.KRUSCH_GLOBAL_STATE_PATH;
            const badLedgerDir = path.join(tmpDir, 'r07_bad_ledger_dir');
            fs.mkdirSync(badLedgerDir, { recursive: true });
            process.env.KRUSCH_GLOBAL_STATE_PATH = badLedgerDir; // Directory cannot open as SQLite file
            try {
                const delPool = { query: async () => ({ rows: [{ key: 'g_r07_ro' }], rowCount: 1 }) };
                await nuggetForget({ key: 'g_r07_ro', project: null, active_project: 'proj_r07_a', _pool: delPool });
                assert.ok(
                    dbA07.prepare(`SELECT 1 FROM ide_agent_nugget_tombstones WHERE key = 'g_r07_ro' AND project IS NULL`).get(),
                    'Tombstone must remain pending when durable global ledger cannot persist forget ack'
                );
                dbB07.prepare(`
                    INSERT INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen)
                    VALUES ('g_r07_ro_rem', NULL, 'must-defer', 'user', '[1,0,0,0]', ?, 0, ?)
                `).run(new Date().toISOString(), Date.now() * 1000);
                const deferRes = await pushProjectMemory('proj_r07_b', dbB07, legPool);
                assert.strictEqual(legStore.has('g_r07_ro_rem'), false, 'Unsynced global remember must be deferred when durable ledger is unavailable');
                assert.ok(Array.isArray(deferRes.conflicts) && deferRes.conflicts.some((c) => c.key === 'g_r07_ro_rem' && c.reason === 'global_ledger_unavailable'));
            } finally {
                if (prevGlobalState === undefined) delete process.env.KRUSCH_GLOBAL_STATE_PATH;
                else process.env.KRUSCH_GLOBAL_STATE_PATH = prevGlobalState;
            }
        }

        // R08-L2 Regressions (Astra P0 #1..#3 + P1 #4..#9, Carbon P1 #1..#2)
        {
            const {
                inspectGlobalNuggetLedger,
                nextGlobalNuggetOpGen,
                nextGlobalNuggetOpTs,
                recordGlobalNuggetAckOp,
                getGlobalNuggetAckOp,
                parsePgTimestampMicros,
                formatMicrosToIso,
                PROVISIONAL_GLOBAL_OP_GEN
            } = await import('../src/sqlite-engine.js');

            const r08Root = path.join(tmpDir, 'r08_projects');
            const pA = path.join(r08Root, 'proj_r08_a');
            const pB = path.join(r08Root, 'proj_r08_b');
            fs.mkdirSync(pA, { recursive: true });
            fs.mkdirSync(pB, { recursive: true });
            const prevGlobalState = process.env.KRUSCH_GLOBAL_STATE_PATH;
            process.env.KRUSCH_PROJECTS_DIR = r08Root;
            delete process.env.SQLITE_PATH;
            delete process.env.KRUSCH_GLOBAL_STATE_PATH;
            closeAllDatabases();

            const makeMicroPool = (store, opts = {}) => {
                const sqls = [];
                const compareUs = (a, b) => {
                    const au = parsePgTimestampMicros(a);
                    const bu = parsePgTimestampMicros(b);
                    if (au === bu) return 0;
                    return au < bu ? -1 : 1;
                };
                const bumpUs = (ts) => formatMicrosToIso((parsePgTimestampMicros(ts) ?? 0n) + 1n);
                return {
                    sqls,
                    connect: async () => ({
                        release() {},
                        query: async (sql, params = []) => {
                            sqls.push(sql);
                            if (sql.includes('information_schema.columns')) return { rows: baseSchemaRows };
                            if (sql.includes('pg_indexes')) return { rows: baseIdxRows };
                            if (sql.includes('format_type(a.atttypid')) return { rows: [] };
                            if (sql.includes('INSERT INTO ide_agent_nuggets')) {
                                const key = params[1];
                                const value = params[2];
                                const paramTs = params[5] || new Date().toISOString();
                                const existing = store.get(key);
                                const isDirect = sql.includes('GREATEST(CURRENT_TIMESTAMP, EXCLUDED.updated_at');
                                const isStrictUpd = sql.includes('EXCLUDED.updated_at > ');
                                if (!isDirect && existing && (isStrictUpd ? compareUs(paramTs, existing.updatedAt) <= 0 : compareUs(paramTs, existing.updatedAt) < 0)) {
                                    return { rows: [], rowCount: 0 };
                                }
                                let nextTs = paramTs;
                                if (isDirect) {
                                    const nowIso = new Date().toISOString();
                                    if (compareUs(nowIso, nextTs) > 0) nextTs = nowIso;
                                }
                                if (existing && sql.includes("interval '1 microsecond'")) {
                                    const bumped = bumpUs(existing.updatedAt);
                                    if (compareUs(bumped, nextTs) > 0) nextTs = bumped;
                                }
                                if (opts.onWrite) opts.onWrite(key, nextTs);
                                store.set(key, { value, updatedAt: nextTs });
                                const jsTrunc = new Date(Date.parse(nextTs));
                                return { rows: [{ id: 1, updated_at: jsTrunc, updated_at_text: nextTs }], rowCount: 1 };
                            }
                            if (sql.includes('SELECT updated_at') && sql.includes('FROM ide_agent_nuggets')) {
                                const row = store.get(params[0]);
                                if (!row) return { rows: [], rowCount: 0 };
                                return { rows: [{ updated_at: new Date(Date.parse(row.updatedAt)), updated_at_text: row.updatedAt }], rowCount: 1 };
                            }
                            if (sql.includes('UPDATE ide_agent_nuggets') && sql.includes('updated_at = $6::timestamptz')) {
                                const row = store.get(params[0]);
                                if (!row || compareUs(row.updatedAt, params[5]) !== 0) return { rows: [], rowCount: 0 };
                                let nextTs = params[4];
                                const nowIso = new Date().toISOString();
                                if (compareUs(nowIso, nextTs) > 0) nextTs = nowIso;
                                if (sql.includes("interval '1 microsecond'")) {
                                    const bumped = bumpUs(row.updatedAt);
                                    if (compareUs(bumped, nextTs) > 0) nextTs = bumped;
                                }
                                store.set(params[0], { value: params[1], updatedAt: nextTs });
                                return { rows: [{ id: 1, updated_at: new Date(Date.parse(nextTs)), updated_at_text: nextTs }], rowCount: 1 };
                            }
                            if (sql.includes('DELETE FROM ide_agent_nuggets') && sql.includes('project IS NULL')) {
                                const row = store.get(params[0]);
                                if (!row) return { rows: [], rowCount: 0 };
                                if (sql.includes('updated_at < ') && compareUs(row.updatedAt, params[1]) >= 0) return { rows: [], rowCount: 0 };
                                if (sql.includes('updated_at <=') && compareUs(row.updatedAt, params[1]) > 0) return { rows: [], rowCount: 0 };
                                if (sql.includes('updated_at =') && compareUs(row.updatedAt, params[1]) !== 0) return { rows: [], rowCount: 0 };
                                if (opts.onDelete) opts.onDelete(params[0]);
                                store.delete(params[0]);
                                return { rows: [{ key: params[0] }], rowCount: 1 };
                            }
                            return { rows: [], rowCount: 0 };
                        }
                    }),
                    query: async (sql, params = []) => {
                        sqls.push(sql);
                        if (sql.includes('DELETE FROM ide_agent_nuggets') && sql.includes('project IS NULL')) {
                            const existed = store.delete(params[0]);
                            if (opts.onDelete) opts.onDelete(params[0]);
                            return { rows: existed ? [{ key: params[0] }] : [], rowCount: existed ? 1 : 0 };
                        }
                        return { rows: [], rowCount: 0 };
                    }
                };
            };

            const downPool = {
                connect: async () => { throw new Error('PG down'); },
                query: async () => { throw new Error('PG down'); }
            };

            try {
                // 1. [Astra P0 #1 / Carbon P1 #2] Unreadable ledger defers global tombstone DELETE
                {
                    const dbA = await getProjectDb('proj_r08_a', { hydrate: false });
                    const store1 = new Map();
                    const eqTs = '2030-05-01T00:00:00.000000Z';
                    store1.set('g_r08_p0_1', { value: 'newer-val-gen7', updatedAt: eqTs });
                    dbA.prepare(`
                        INSERT OR REPLACE INTO ide_agent_nugget_tombstones (key, project, deleted_at, op_gen)
                        VALUES ('g_r08_p0_1', NULL, ?, 6)
                    `).run(eqTs);
                    recordGlobalNuggetAckOp('g_r08_p0_1', 'remember', 7, eqTs, eqTs, dbA);
                    const badDir = path.join(tmpDir, 'r08_unreadable_ledger');
                    fs.mkdirSync(badDir, { recursive: true });
                    closeAllDatabases();
                    process.env.KRUSCH_GLOBAL_STATE_PATH = badDir;
                    const dbARestart = await getProjectDb('proj_r08_a', { hydrate: false });
                    const res = await pushProjectMemory('proj_r08_a', dbARestart, makeMicroPool(store1));
                    assert.strictEqual(store1.get('g_r08_p0_1')?.value, 'newer-val-gen7', 'Unreadable ledger must defer tombstone DELETE and preserve newer PG value');
                    assert.ok(dbARestart.prepare(`SELECT 1 FROM ide_agent_nugget_tombstones WHERE key = 'g_r08_p0_1' AND project IS NULL`).get());
                    assert.ok(res.conflicts?.some((c) => c.key === 'g_r08_p0_1' && c.reason === 'global_ledger_unavailable'));
                    delete process.env.KRUSCH_GLOBAL_STATE_PATH;
                    closeAllDatabases();
                }

                // 2. [Astra P0 #2] Strictly increasing PG revision (+1us) prevents legacy timestamp collision deletion
                {
                    const dbA = await getProjectDb('proj_r08_a', { hydrate: false });
                    const dbB = await getProjectDb('proj_r08_b', { hydrate: false });
                    const store2 = new Map();
                    const pool2 = makeMicroPool(store2);
                    const futureT = '2035-01-01T00:00:00.000000Z';
                    dbA.prepare(`
                        INSERT OR REPLACE INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen)
                        VALUES ('g_r08_p0_2', NULL, 'legacy-v0', 'user', '[1,0,0,0]', ?, 0, 0)
                    `).run(futureT);
                    await pushProjectMemory('proj_r08_a', dbA, pool2);
                    assert.strictEqual(parsePgTimestampMicros(store2.get('g_r08_p0_2')?.updatedAt), parsePgTimestampMicros(futureT));
                    assert.ok(pool2.sqls.some((s) => s.includes("interval '1 microsecond'")), 'Global UPSERT must use +1 microsecond monotonic increment');

                    // Queue earlier positive-gen forget on A before B replaces the legacy row
                    const oldForgetGen = nextGlobalNuggetOpGen(dbA);
                    dbA.prepare(`
                        INSERT OR REPLACE INTO ide_agent_nugget_tombstones (key, project, deleted_at, op_gen)
                        VALUES ('g_r08_p0_2', NULL, '2026-01-01T00:00:00.000Z', ?)
                    `).run(oldForgetGen);
                    // Another host directly replaces the legacy row (advances to T + 1us)
                    await nuggetRemember({ key: 'g_r08_p0_2', value: 'replacement-v1', kind: 'user', project: 'proj_r08_b', _embedding: [1, 0, 0, 0], _pool: pool2 });
                    assert.ok(
                        parsePgTimestampMicros(store2.get('g_r08_p0_2')?.updatedAt) > parsePgTimestampMicros(futureT),
                        'Replacement of future-dated legacy row must advance updated_at strictly past T'
                    );
                    // Replaying older queued forget from A must NOT delete the replacement
                    await pushProjectMemory('proj_r08_a', dbA, pool2);
                    assert.strictEqual(store2.get('g_r08_p0_2')?.value, 'replacement-v1', 'Earlier queued forget must NOT delete newer replacement sharing legacy timestamp base');
                    void dbB;
                }

                // 3. [Astra P0 #3] Failed direct remember ack preserves pending ack across restart and stops older tombstone from deleting it
                {
                    closeAllDatabases();
                    const dbA = await getProjectDb('proj_r08_a', { hydrate: false });
                    const ledgerPath = path.join(r08Root, '.krusch-global-nuggets.db');
                    const eqTs = '2030-06-01T00:00:00.000000Z';
                    // Queue older global tombstone in A
                    dbA.prepare(`
                        INSERT OR REPLACE INTO ide_agent_nugget_tombstones (key, project, deleted_at, op_gen)
                        VALUES ('g_r08_p0_3', NULL, ?, 100)
                    `).run(eqTs);
                    const store3 = new Map();
                    const flakyPool3 = makeMicroPool(store3, {
                        onWrite: () => {
                            // Make ledger unwritable right when direct remember ack tries to persist
                            if (fs.existsSync(ledgerPath)) fs.chmodSync(ledgerPath, 0o444);
                        }
                    });
                    try {
                        await nuggetRemember({ key: 'g_r08_p0_3', value: 'committed-newer', kind: 'user', project: 'proj_r08_b', _embedding: [1, 0, 0, 0], _pool: flakyPool3 });
                    } finally {
                        if (fs.existsSync(ledgerPath)) fs.chmodSync(ledgerPath, 0o644);
                    }
                    // Simulate restart + ledger recovery, then replay A's older tombstone
                    closeAllDatabases();
                    const dbARestart = await getProjectDb('proj_r08_a', { hydrate: false });
                    await pushProjectMemory('proj_r08_a', dbARestart, makeMicroPool(store3));
                    assert.strictEqual(store3.get('g_r08_p0_3')?.value, 'committed-newer', 'Recovered pending remember ack must block older tombstone deletion across restart');
                }

                // 4. [Astra P1 #4 / Carbon P1 #1] Native readOnly handle & chmod 0444 both report writable === false
                {
                    const roFile = path.join(tmpDir, 'r08_ro_ledger.db');
                    const rwInit = new DatabaseSync(roFile);
                    rwInit.exec(`
                        CREATE TABLE ide_agent_global_nugget_meta (id INTEGER PRIMARY KEY CHECK (id = 1), last_op_gen INTEGER NOT NULL DEFAULT 0, last_op_ts_ms INTEGER NOT NULL DEFAULT 0);
                        CREATE TABLE ide_agent_global_nugget_ops (key TEXT PRIMARY KEY, op TEXT NOT NULL, op_gen INTEGER NOT NULL, op_ts TEXT, remote_updated_at TEXT);
                        CREATE TABLE ide_agent_global_nugget_legacy (key TEXT PRIMARY KEY, remote_updated_at TEXT NOT NULL);
                    `);
                    rwInit.close();
                    const prevSqlPath = process.env.SQLITE_PATH;
                    process.env.SQLITE_PATH = roFile;
                    closeAllDatabases();
                    const nativeRo = new DatabaseSync(roFile, { readOnly: true });
                    try {
                        const nativeInsp = inspectGlobalNuggetLedger(nativeRo);
                        assert.strictEqual(nativeInsp.readable, true);
                        assert.strictEqual(nativeInsp.writable, false, 'Native readOnly DatabaseSync handle must report writable: false');
                    } finally {
                        nativeRo.close();
                    }
                    fs.chmodSync(roFile, 0o444);
                    try {
                        closeAllDatabases();
                        const chmodInsp = inspectGlobalNuggetLedger();
                        assert.strictEqual(chmodInsp.readable, true);
                        assert.strictEqual(chmodInsp.writable, false, 'chmod 0444 ledger file must report writable: false');
                        // 5. [Astra P1 #5] Failed durable allocation returns PROVISIONAL_GLOBAL_OP_GEN (-1), never colliding positive timestamp
                        assert.strictEqual(nextGlobalNuggetOpGen(), PROVISIONAL_GLOBAL_OP_GEN, 'Read-only ledger must return PROVISIONAL_GLOBAL_OP_GEN (-1)');
                    } finally {
                        fs.chmodSync(roFile, 0o644);
                        if (prevSqlPath === undefined) delete process.env.SQLITE_PATH;
                        else process.env.SQLITE_PATH = prevSqlPath;
                        closeAllDatabases();
                    }
                    // Provisional remember at T1 must NOT replay over acknowledged forget at T1
                    const dbA5 = await getProjectDb('proj_r08_a', { hydrate: false });
                    const store5 = new Map();
                    const t1 = '2030-07-01T00:00:00.000000Z';
                    recordGlobalNuggetAckOp('g_r08_p1_5', 'forget', nextGlobalNuggetOpGen(dbA5), t1, null, dbA5);
                    dbA5.prepare(`
                        INSERT OR REPLACE INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen)
                        VALUES ('g_r08_p1_5', NULL, 'provisional-stale', 'user', '[1,0,0,0]', ?, 0, ?)
                    `).run(t1, PROVISIONAL_GLOBAL_OP_GEN);
                    await pushProjectMemory('proj_r08_a', dbA5, makeMicroPool(store5));
                    assert.strictEqual(store5.has('g_r08_p1_5'), false, 'Provisional remember at T1 must NOT replay over acked forget at T1');
                }

                // 6. [Astra P1 #6] Full microsecond timestamp text preserved across ack + offline forget
                {
                    const dbA6 = await getProjectDb('proj_r08_a', { hydrate: false });
                    const store6 = new Map();
                    const microTs = '2030-01-01T00:00:10.123456Z';
                    store6.set('g_r08_p1_6', { value: 'seed', updatedAt: '2030-01-01T00:00:10.123455Z' });
                    const microPool6 = makeMicroPool(store6, {
                        onWrite: () => {}
                    });
                    // Override INSERT once to return explicit microsecond string alongside truncated JS Date
                    const customPool6 = {
                        ...microPool6,
                        connect: async () => {
                            const c = await microPool6.connect();
                            return {
                                release() { c.release(); },
                                query: async (sql, params) => {
                                    if (sql.includes('INSERT INTO ide_agent_nuggets')) {
                                        store6.set(params[1], { value: params[2], updatedAt: microTs });
                                        return { rows: [{ id: 1, updated_at: new Date('2030-01-01T00:00:10.123Z'), updated_at_text: '2030-01-01 00:00:10.123456+00' }], rowCount: 1 };
                                    }
                                    return c.query(sql, params);
                                }
                            };
                        }
                    };
                    await nuggetRemember({ key: 'g_r08_p1_6', value: 'micro-val', kind: 'user', project: 'proj_r08_a', _embedding: [1, 0, 0, 0], _pool: customPool6 });
                    assert.strictEqual(getGlobalNuggetAckOp('g_r08_p1_6', dbA6)?.remoteUpdatedAt, microTs, 'Microsecond precision must be retained from updated_at_text');
                    assert.strictEqual(nextGlobalNuggetOpTs('g_r08_p1_6', dbA6), '2030-01-01T00:00:10.123457Z');
                    await nuggetForget({ key: 'g_r08_p1_6', project: null, active_project: 'proj_r08_a', _pool: downPool });
                    await pushProjectMemory('proj_r08_a', dbA6, customPool6);
                    assert.strictEqual(store6.has('g_r08_p1_6'), false, 'Offline forget must delete exact microsecond PG revision');
                }

                // 7. [Astra P1 #7] Second positive-gen remember (gen 4) supersedes gen 3 after legacy supersession
                {
                    const dbA7 = await getProjectDb('proj_r08_a', { hydrate: false });
                    const dbB7 = await getProjectDb('proj_r08_b', { hydrate: false });
                    const store7 = new Map();
                    const pool7 = makeMicroPool(store7);
                    const futureT = '2036-01-01T00:00:00.000000Z';
                    dbA7.prepare(`
                        INSERT OR REPLACE INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen)
                        VALUES ('g_r08_p1_7', NULL, 'legacy-row', 'user', '[1,0,0,0]', ?, 0, 0)
                    `).run(futureT);
                    const gen3 = nextGlobalNuggetOpGen(dbA7);
                    const gen4 = nextGlobalNuggetOpGen(dbB7);
                    dbA7.prepare(`
                        INSERT OR REPLACE INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen)
                        VALUES ('g_r08_p1_7', NULL, 'gen3-val', 'user', '[1,0,0,0]', '2026-01-01T00:00:03.000Z', 0, ?)
                    `).run(gen3);
                    // First push legacy (from a third temp row directly in store7)
                    store7.set('g_r08_p1_7', { value: 'legacy-row', updatedAt: futureT });
                    const { recordGlobalNuggetLegacyReplay } = await import('../src/sqlite-engine.js');
                    recordGlobalNuggetLegacyReplay('g_r08_p1_7', futureT, dbA7);
                    await pushProjectMemory('proj_r08_a', dbA7, pool7);
                    assert.strictEqual(store7.get('g_r08_p1_7')?.value, 'gen3-val', 'Gen 3 must supersede future-dated legacy row');
                    dbB7.prepare(`
                        INSERT OR REPLACE INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen)
                        VALUES ('g_r08_p1_7', NULL, 'gen4-val', 'user', '[1,0,0,0]', '2026-01-01T00:00:04.000Z', 0, ?)
                    `).run(gen4);
                    await pushProjectMemory('proj_r08_b', dbB7, pool7);
                    assert.strictEqual(store7.get('g_r08_p1_7')?.value, 'gen4-val', 'Gen 4 must supersede gen 3 after legacy provenance was cleared');
                }

                // 8. [Astra P1 #8] Failed forget ack on A stops B's older queued remember after restart
                {
                    closeAllDatabases();
                    const dbA8 = await getProjectDb('proj_r08_a', { hydrate: false });
                    const dbB8 = await getProjectDb('proj_r08_b', { hydrate: false });
                    const ledgerPath = path.join(r08Root, '.krusch-global-nuggets.db');
                    const gen8 = nextGlobalNuggetOpGen(dbB8);
                    const gen9 = nextGlobalNuggetOpGen(dbA8);
                    dbB8.prepare(`
                        INSERT OR REPLACE INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen)
                        VALUES ('g_r08_p1_8', NULL, 'older-gen8', 'user', '[1,0,0,0]', '2030-08-01T00:00:00.000Z', 0, ?)
                    `).run(gen8);
                    dbA8.prepare(`
                        INSERT OR REPLACE INTO ide_agent_nugget_tombstones (key, project, deleted_at, op_gen)
                        VALUES ('g_r08_p1_8', NULL, '2030-08-01T00:00:01.000Z', ?)
                    `).run(gen9);
                    const store8 = new Map([['g_r08_p1_8', { value: 'live-before-forget', updatedAt: '2030-08-01T00:00:00.500Z' }]]);
                    const flakyPool8 = makeMicroPool(store8, {
                        onDelete: () => {
                            if (fs.existsSync(ledgerPath)) fs.chmodSync(ledgerPath, 0o444);
                        }
                    });
                    try {
                        await pushProjectMemory('proj_r08_a', dbA8, flakyPool8);
                    } finally {
                        if (fs.existsSync(ledgerPath)) fs.chmodSync(ledgerPath, 0o644);
                    }
                    assert.strictEqual(store8.has('g_r08_p1_8'), false);
                    closeAllDatabases();
                    // Push B BEFORE retrying A after restart
                    const dbB8Restart = await getProjectDb('proj_r08_b', { hydrate: false });
                    await pushProjectMemory('proj_r08_b', dbB8Restart, makeMicroPool(store8));
                    assert.strictEqual(store8.has('g_r08_p1_8'), false, 'Pending forget ack from A must block B older gen 8 remember across restart');
                }

                // 9. [Astra P1 #9] Upgrade with both KRUSCH_PROJECTS_DIR and file-backed SQLITE_PATH imports existing ledger history
                {
                    const migProjects = path.join(tmpDir, 'r08_mig_projects');
                    fs.mkdirSync(migProjects, { recursive: true });
                    const oldLedgerPath = path.join(migProjects, '.krusch-global-nuggets.db');
                    const oldDb = new DatabaseSync(oldLedgerPath);
                    oldDb.exec(`
                        CREATE TABLE ide_agent_global_nugget_meta (id INTEGER PRIMARY KEY CHECK (id = 1), last_op_gen INTEGER NOT NULL DEFAULT 0, last_op_ts_ms INTEGER NOT NULL DEFAULT 0);
                        CREATE TABLE ide_agent_global_nugget_ops (key TEXT PRIMARY KEY, op TEXT NOT NULL, op_gen INTEGER NOT NULL, op_ts TEXT, remote_updated_at TEXT);
                        CREATE TABLE ide_agent_global_nugget_legacy (key TEXT PRIMARY KEY, remote_updated_at TEXT NOT NULL);
                    `);
                    oldDb.prepare(`INSERT INTO ide_agent_global_nugget_meta (id, last_op_gen, last_op_ts_ms) VALUES (1, 5000, 0)`).run();
                    oldDb.prepare(`INSERT INTO ide_agent_global_nugget_ops (key, op, op_gen, op_ts, remote_updated_at) VALUES ('g_r08_mig', 'forget', 5000, '2030-01-01T00:00:00.000Z', NULL)`).run();
                    oldDb.close();

                    const newSharedPath = path.join(tmpDir, 'r08_mig_shared.db');
                    process.env.KRUSCH_PROJECTS_DIR = migProjects;
                    process.env.SQLITE_PATH = newSharedPath;
                    delete process.env.KRUSCH_GLOBAL_STATE_PATH;
                    closeAllDatabases();
                    const migDb = await getProjectDb('proj_r08_mig', { hydrate: false });
                    const importedAck = getGlobalNuggetAckOp('g_r08_mig', migDb);
                    assert.strictEqual(importedAck?.gen, 5000, 'Shared SQLITE_PATH ledger must import prior .krusch-global-nuggets.db ack history');
                    assert.strictEqual(importedAck?.op, 'forget');

                    // `:memory:` remains isolated
                    process.env.SQLITE_PATH = ':memory:';
                    closeAllDatabases();
                    assert.strictEqual(getGlobalNuggetAckOp('g_r08_mig'), null, ':memory: mode must stay isolated from legacy ledger');
                }
            } finally {
                if (prevGlobalState === undefined) delete process.env.KRUSCH_GLOBAL_STATE_PATH;
                else process.env.KRUSCH_GLOBAL_STATE_PATH = prevGlobalState;
                delete process.env.SQLITE_PATH;
                closeAllDatabases();
            }
        }

        // R09-L2 Regressions (Astra P0-1, P1-1, P1-2; Carbon P1 #1..#4)
        {
            const {
                inspectGlobalNuggetLedger,
                nextGlobalNuggetOpGen,
                recordGlobalNuggetAckOp,
                getGlobalNuggetAckOp,
                recordPendingGlobalNuggetAck,
                reconcilePendingGlobalNuggetAcks,
                parsePgTimestampMicros,
                formatMicrosToIso,
                PROVISIONAL_GLOBAL_OP_GEN
            } = await import('../src/sqlite-engine.js');

            const r09Root = path.join(tmpDir, 'r09_projects');
            const pA = path.join(r09Root, 'proj_r09_a');
            const pB = path.join(r09Root, 'proj_r09_b');
            fs.mkdirSync(pA, { recursive: true });
            fs.mkdirSync(pB, { recursive: true });
            const prevGlobalState = process.env.KRUSCH_GLOBAL_STATE_PATH;
            const prevSqlPath = process.env.SQLITE_PATH;
            const prevProjDir = process.env.KRUSCH_PROJECTS_DIR;
            const prevMode = getStorageMode();

            const makeStorePool = (store, opts = {}) => {
                const compareUs = (a, b) => {
                    const au = parsePgTimestampMicros(a);
                    const bu = parsePgTimestampMicros(b);
                    if (au === bu) return 0;
                    return au < bu ? -1 : 1;
                };
                const bumpUs = (ts) => formatMicrosToIso((parsePgTimestampMicros(ts) ?? 0n) + 1n);
                return {
                    connect: async () => ({
                        release() {},
                        query: async (sql, params = []) => {
                            if (sql.includes('information_schema.columns')) return { rows: baseSchemaRows };
                            if (sql.includes('pg_indexes')) return { rows: baseIdxRows };
                            if (sql.includes('format_type(a.atttypid')) return { rows: [] };
                            if (sql.includes('INSERT INTO ide_agent_nuggets')) {
                                const key = params[1];
                                const value = params[2];
                                const paramTs = params[5] || new Date().toISOString();
                                const existing = store.get(key);
                                const isDirect = sql.includes('GREATEST(CURRENT_TIMESTAMP, EXCLUDED.updated_at');
                                const isStrictUpd = sql.includes('EXCLUDED.updated_at > ');
                                if (!isDirect && existing && (isStrictUpd ? compareUs(paramTs, existing.updatedAt) <= 0 : compareUs(paramTs, existing.updatedAt) < 0)) {
                                    return { rows: [], rowCount: 0 };
                                }
                                let nextTs = paramTs;
                                if (isDirect) {
                                    const nowIso = new Date().toISOString();
                                    if (compareUs(nowIso, nextTs) > 0) nextTs = nowIso;
                                }
                                if (existing && sql.includes("interval '1 microsecond'")) {
                                    const bumped = bumpUs(existing.updatedAt);
                                    if (compareUs(bumped, nextTs) > 0) nextTs = bumped;
                                }
                                if (opts.onWrite) opts.onWrite(key, nextTs);
                                store.set(key, { value, updatedAt: nextTs });
                                return { rows: [{ id: 1, updated_at: new Date(Date.parse(nextTs)), updated_at_text: nextTs }], rowCount: 1 };
                            }
                            if (sql.includes('SELECT updated_at') && sql.includes('FROM ide_agent_nuggets')) {
                                const row = store.get(params[0]);
                                if (!row) return { rows: [], rowCount: 0 };
                                return { rows: [{ updated_at: new Date(Date.parse(row.updatedAt)), updated_at_text: row.updatedAt }], rowCount: 1 };
                            }
                            if (sql.includes('UPDATE ide_agent_nuggets') && sql.includes('updated_at = $6::timestamptz')) {
                                const row = store.get(params[0]);
                                if (!row || compareUs(row.updatedAt, params[5]) !== 0) return { rows: [], rowCount: 0 };
                                let nextTs = params[4];
                                const nowIso = new Date().toISOString();
                                if (compareUs(nowIso, nextTs) > 0) nextTs = nowIso;
                                if (sql.includes("interval '1 microsecond'")) {
                                    const bumped = bumpUs(row.updatedAt);
                                    if (compareUs(bumped, nextTs) > 0) nextTs = bumped;
                                }
                                store.set(params[0], { value: params[1], updatedAt: nextTs });
                                return { rows: [{ id: 1, updated_at: new Date(Date.parse(nextTs)), updated_at_text: nextTs }], rowCount: 1 };
                            }
                            if (sql.includes('DELETE FROM ide_agent_nuggets') && sql.includes('project IS NULL')) {
                                const row = store.get(params[0]);
                                if (!row) return { rows: [], rowCount: 0 };
                                if (sql.includes('updated_at < ') && compareUs(row.updatedAt, params[1]) >= 0) return { rows: [], rowCount: 0 };
                                if (sql.includes('updated_at <=') && compareUs(row.updatedAt, params[1]) > 0) return { rows: [], rowCount: 0 };
                                if (sql.includes('updated_at =') && compareUs(row.updatedAt, params[1]) !== 0) return { rows: [], rowCount: 0 };
                                if (opts.onDelete) opts.onDelete(params[0]);
                                store.delete(params[0]);
                                return { rows: [{ key: params[0] }], rowCount: 1 };
                            }
                            return { rows: [], rowCount: 0 };
                        }
                    }),
                    query: async (sql, params = []) => {
                        if (sql.includes('DELETE FROM ide_agent_nuggets') && sql.includes('project IS NULL')) {
                            const existed = store.delete(params[0]);
                            if (opts.onDelete) opts.onDelete(params[0]);
                            return { rows: existed ? [{ key: params[0] }] : [], rowCount: existed ? 1 : 0 };
                        }
                        return { rows: [], rowCount: 0 };
                    }
                };
            };

            try {
                process.env.KRUSCH_PROJECTS_DIR = r09Root;
                delete process.env.SQLITE_PATH;
                delete process.env.KRUSCH_GLOBAL_STATE_PATH;
                closeAllDatabases();

                // 1. [Astra P0-1] Provisional replay (-1) at T1 promoted during push B must NOT supersede A's newer durable forget at T2
                {
                    const dbA = await getProjectDb('proj_r09_a', { hydrate: false });
                    const dbB = await getProjectDb('proj_r09_b', { hydrate: false });
                    const t1 = '2030-05-01T00:00:01.000Z';
                    const t2 = '2030-05-01T00:00:10.000Z';
                    const forgetGen = nextGlobalNuggetOpGen(dbA);
                    dbB.prepare(`
                        INSERT OR REPLACE INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen)
                        VALUES ('g_r09_p0_1', NULL, 'old-prov', 'user', '[1,0,0,0]', ?, 0, ?)
                    `).run(t1, PROVISIONAL_GLOBAL_OP_GEN);
                    dbA.prepare(`
                        INSERT OR REPLACE INTO ide_agent_nugget_tombstones (key, project, deleted_at, op_gen)
                        VALUES ('g_r09_p0_1', NULL, ?, ?)
                    `).run(t2, forgetGen);
                    closeAllDatabases();
                    const store1 = new Map();
                    const pool1 = makeStorePool(store1);
                    const dbBR = await getProjectDb('proj_r09_b', { hydrate: false });
                    const dbAR = await getProjectDb('proj_r09_a', { hydrate: false });
                    await pushProjectMemory('proj_r09_b', dbBR, pool1);
                    assert.strictEqual(store1.get('g_r09_p0_1')?.value, 'old-prov');
                    await pushProjectMemory('proj_r09_a', dbAR, pool1);
                    assert.strictEqual(store1.has('g_r09_p0_1'), false, 'Newer durable forget at T2 must supersede promoted provisional remember at T1');

                    // Reversed: provisional forget T1 pushed before durable remember T2 -> PG retains new-dur
                    const remGen = nextGlobalNuggetOpGen(dbAR);
                    dbBR.prepare(`
                        INSERT OR REPLACE INTO ide_agent_nugget_tombstones (key, project, deleted_at, op_gen)
                        VALUES ('g_r09_p0_1_rev', NULL, ?, ?)
                    `).run(t1, PROVISIONAL_GLOBAL_OP_GEN);
                    dbAR.prepare(`
                        INSERT OR REPLACE INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen)
                        VALUES ('g_r09_p0_1_rev', NULL, 'new-dur', 'user', '[1,0,0,0]', ?, 0, ?)
                    `).run(t2, remGen);
                    await pushProjectMemory('proj_r09_b', dbBR, pool1);
                    await pushProjectMemory('proj_r09_a', dbAR, pool1);
                    assert.strictEqual(store1.get('g_r09_p0_1_rev')?.value, 'new-dur', 'Newer durable remember at T2 must supersede promoted provisional forget at T1');

                    // Ambiguous (durable tombstone timestamp <= provisional ack timestamp): must defer without clearing local tombstone
                    const ambigGen = nextGlobalNuggetOpGen(dbAR);
                    const storeAmb = new Map([['g_r09_amb', { value: 'prov-val', updatedAt: t2 }]]);
                    const poolAmb = makeStorePool(storeAmb);
                    recordGlobalNuggetAckOp('g_r09_amb', 'remember', PROVISIONAL_GLOBAL_OP_GEN, t2, t2, dbAR);
                    dbAR.prepare(`
                        INSERT OR REPLACE INTO ide_agent_nugget_tombstones (key, project, deleted_at, op_gen)
                        VALUES ('g_r09_amb', NULL, ?, ?)
                    `).run(t1, ambigGen);
                    const ambRes = await pushProjectMemory('proj_r09_a', dbAR, poolAmb);
                    assert.ok(ambRes.conflicts?.some((c) => c.key === 'g_r09_amb' && c.reason === 'provisional_order_ambiguous'));
                    assert.ok(dbAR.prepare(`SELECT 1 FROM ide_agent_nugget_tombstones WHERE key = 'g_r09_amb' AND project IS NULL`).get());
                }

                // 2. [Carbon P1 #1] reconcilePendingGlobalNuggetAcks does NOT overwrite newer durable forget with older provisional remember
                {
                    closeAllDatabases();
                    const dbA = await getProjectDb('proj_r09_a', { hydrate: false });
                    const dbB = await getProjectDb('proj_r09_b', { hydrate: false });
                    const ledgerPath = path.join(r09Root, '.krusch-global-nuggets.db');
                    const t1 = '2030-05-01T00:00:01.000Z';
                    const t2 = '2030-05-01T00:00:10.000Z';
                    const durGen = nextGlobalNuggetOpGen(dbA);
                    recordGlobalNuggetAckOp('g_r09_c1a', 'forget', durGen, t2, null, dbA);
                    recordPendingGlobalNuggetAck('g_r09_c1a', 'remember', PROVISIONAL_GLOBAL_OP_GEN, t1, t1, dbA);
                    reconcilePendingGlobalNuggetAcks(dbA);
                    assert.strictEqual(getGlobalNuggetAckOp('g_r09_c1a', dbA)?.op, 'forget', 'Older provisional pending ack must NOT overwrite pre-existing durable forget');

                    // Same batch: B has durable forget at T2, A has older provisional remember at T1
                    const durGenB = nextGlobalNuggetOpGen(dbB);
                    recordPendingGlobalNuggetAck('g_r09_c1b', 'remember', PROVISIONAL_GLOBAL_OP_GEN, t1, t1, dbA);
                    recordPendingGlobalNuggetAck('g_r09_c1b', 'forget', durGenB, t2, null, dbB);
                    // Re-seed clean state so ledger has neither key yet
                    const rwSide = fs.existsSync(`${ledgerPath}.pending-acks`) ? fs.readdirSync(`${ledgerPath}.pending-acks`) : [];
                    void rwSide;
                    reconcilePendingGlobalNuggetAcks(dbB);
                    assert.strictEqual(getGlobalNuggetAckOp('g_r09_c1b', dbB)?.op, 'forget', 'Older provisional pending ack must NOT overwrite same-batch durable forget');
                }

                // 3. [Astra P1-1] Reconciliation of provisional forget at T1 does NOT delete newer provisional tombstone at T3
                {
                    closeAllDatabases();
                    const dbA = await getProjectDb('proj_r09_a', { hydrate: false });
                    const dbB = await getProjectDb('proj_r09_b', { hydrate: false });
                    const ledgerPath = path.join(r09Root, '.krusch-global-nuggets.db');
                    const t1 = '2030-05-03T00:00:01.000Z';
                    const t2 = '2030-05-03T00:00:05.000Z';
                    const t3 = '2030-05-03T00:00:10.000Z';
                    // Record provisional pending forget ack at T1 (simulating forget committed to PG while ledger was RO)
                    recordPendingGlobalNuggetAck('g_r09_tomb_ts', 'forget', PROVISIONAL_GLOBAL_OP_GEN, t1, null, dbA);
                    // Queue intermediate remember on B at T2 and newer provisional tombstone on A at T3
                    dbB.prepare(`
                        INSERT OR REPLACE INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen)
                        VALUES ('g_r09_tomb_ts', NULL, 'intermediate-val', 'user', '[1,0,0,0]', ?, 0, ?)
                    `).run(t2, PROVISIONAL_GLOBAL_OP_GEN);
                    dbA.prepare(`
                        INSERT OR REPLACE INTO ide_agent_nugget_tombstones (key, project, deleted_at, op_gen)
                        VALUES ('g_r09_tomb_ts', NULL, ?, ?)
                    `).run(t3, PROVISIONAL_GLOBAL_OP_GEN);
                    const store3 = new Map();
                    const pool3 = makeStorePool(store3);
                    await pushProjectMemory('proj_r09_b', dbB, pool3);
                    await pushProjectMemory('proj_r09_a', dbA, pool3);
                    assert.strictEqual(store3.has('g_r09_tomb_ts'), false, 'T1 pending ack cleanup must NOT delete T3 provisional tombstone');
                    void ledgerPath;
                }

                // 4. [Carbon P1 #2] recordPendingGlobalNuggetAck preserves newer provisional forget against older provisional remember
                {
                    closeAllDatabases();
                    const dbA = await getProjectDb('proj_r09_a', { hydrate: false });
                    recordPendingGlobalNuggetAck('g_r09_c2', 'forget', PROVISIONAL_GLOBAL_OP_GEN, '2030-05-02T00:00:10.000Z', null, dbA);
                    recordPendingGlobalNuggetAck('g_r09_c2', 'remember', PROVISIONAL_GLOBAL_OP_GEN, '2030-05-02T00:00:01.000Z', '2030-05-02T00:00:01.000Z', dbA);
                    const row = dbA.prepare(`SELECT op, op_ts FROM ide_agent_global_nugget_pending_acks WHERE key = 'g_r09_c2'`).get();
                    assert.strictEqual(row?.op, 'forget', 'Older provisional pending ack must NOT overwrite newer provisional forget');
                    assert.strictEqual(row?.op_ts, '2030-05-02T00:00:10.000Z');
                    // Clean up so subsequent subtests stay isolated
                    dbA.prepare(`DELETE FROM ide_agent_global_nugget_pending_acks WHERE key = 'g_r09_c2'`).run();
                    const sideDir = `${path.join(r09Root, '.krusch-global-nuggets.db')}.pending-acks`;
                    if (fs.existsSync(sideDir)) fs.rmSync(sideDir, { recursive: true, force: true });
                }

                // 5. [Astra P1-2 & Carbon P1 #3] hintDb (:memory:) does NOT poison legacy import; unreadable legacy ledger defers global replay
                {
                    const migRoot = path.join(tmpDir, 'r09_mig_projects');
                    fs.mkdirSync(migRoot, { recursive: true });
                    const oldPath = path.join(migRoot, '.krusch-global-nuggets.db');
                    const oldDb = new DatabaseSync(oldPath);
                    oldDb.exec(`
                        CREATE TABLE ide_agent_global_nugget_meta (id INTEGER PRIMARY KEY CHECK (id = 1), last_op_gen INTEGER NOT NULL DEFAULT 0, last_op_ts_ms INTEGER NOT NULL DEFAULT 0);
                        CREATE TABLE ide_agent_global_nugget_ops (key TEXT PRIMARY KEY, op TEXT NOT NULL, op_gen INTEGER NOT NULL, op_ts TEXT, remote_updated_at TEXT);
                        CREATE TABLE ide_agent_global_nugget_legacy (key TEXT PRIMARY KEY, remote_updated_at TEXT NOT NULL);
                    `);
                    oldDb.prepare(`INSERT INTO ide_agent_global_nugget_meta (id, last_op_gen, last_op_ts_ms) VALUES (1, 7777, 0)`).run();
                    oldDb.prepare(`INSERT INTO ide_agent_global_nugget_ops (key, op, op_gen, op_ts, remote_updated_at) VALUES ('g_r09_mig', 'forget', 7777, '2030-01-01T00:00:00.000Z', NULL)`).run();
                    oldDb.close();

                    const sharedPath = path.join(tmpDir, 'r09_mig_shared.db');
                    process.env.KRUSCH_PROJECTS_DIR = migRoot;
                    process.env.SQLITE_PATH = sharedPath;
                    delete process.env.KRUSCH_GLOBAL_STATE_PATH;
                    closeAllDatabases();

                    // Separate in-memory hintDb must NOT poison _migratedLegacyLedgerPairs
                    const memHint = new DatabaseSync(':memory:');
                    try {
                        assert.strictEqual(getGlobalNuggetAckOp('g_r09_mig', memHint), null, 'Separate :memory: hintDb must NOT import shared legacy ledger into itself');
                    } finally {
                        memHint.close();
                    }

                    // Temporarily make legacy ledger unreadable: pushProjectMemory must defer global replay
                    const realShared = await getProjectDb('proj_r09_mig', { hydrate: false });
                    realShared.prepare(`
                        INSERT OR REPLACE INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen)
                        VALUES ('g_r09_mig', NULL, 'stale-pre-upgrade', 'user', '[1,0,0,0]', '2030-01-01T00:00:00.000Z', 0, 7776)
                    `).run();
                    const storeMig = new Map();
                    const poolMig = makeStorePool(storeMig);
                    fs.chmodSync(oldPath, 0o000);
                    try {
                        // Force fresh inspect after chmod 000
                        const inspBad = inspectGlobalNuggetLedger(realShared);
                        assert.strictEqual(inspBad.legacyImportOk, false, 'Unreadable legacy ledger must report legacyImportOk: false');
                        const defRes = await pushProjectMemory('proj_r09_mig', realShared, poolMig);
                        assert.strictEqual(storeMig.has('g_r09_mig'), false, 'Stale remember must NOT reach PG while legacy ledger import failed');
                        assert.ok(defRes.conflicts?.some((c) => c.key === 'g_r09_mig' && c.reason === 'global_ledger_unavailable'));
                    } finally {
                        fs.chmodSync(oldPath, 0o644);
                    }
                    // After restoring readability, import succeeds and stale remember is rejected
                    await pushProjectMemory('proj_r09_mig', realShared, poolMig);
                    assert.strictEqual(getGlobalNuggetAckOp('g_r09_mig', realShared)?.gen, 7777);
                    assert.strictEqual(storeMig.has('g_r09_mig'), false, 'Imported forget ack at 7777 must reject stale remember at 7776');
                }

                // 6. [Carbon P1 #4] Direct nuggetRemember keeps pg_synced=0 and warns when BOTH ledger ack and pending ack fail
                {
                    const failRoot = path.join(tmpDir, 'r09_ackfail_dir');
                    const failProjDir = path.join(failRoot, 'proj_r09_af');
                    fs.mkdirSync(failProjDir, { recursive: true });
                    const roLedgerDir = path.join(tmpDir, 'r09_ro_ledger_parent');
                    fs.mkdirSync(roLedgerDir, { recursive: true });
                    const roLedger = path.join(roLedgerDir, 'ledger.db');
                    const initLed = new DatabaseSync(roLedger);
                    initLed.exec(`
                        CREATE TABLE ide_agent_global_nugget_meta (id INTEGER PRIMARY KEY CHECK (id = 1), last_op_gen INTEGER NOT NULL DEFAULT 0, last_op_ts_ms INTEGER NOT NULL DEFAULT 0);
                        CREATE TABLE ide_agent_global_nugget_ops (key TEXT PRIMARY KEY, op TEXT NOT NULL, op_gen INTEGER NOT NULL, op_ts TEXT, remote_updated_at TEXT, provisional INTEGER NOT NULL DEFAULT 0);
                        CREATE TABLE ide_agent_global_nugget_legacy (key TEXT PRIMARY KEY, remote_updated_at TEXT NOT NULL);
                    `);
                    initLed.close();
                    process.env.KRUSCH_PROJECTS_DIR = failRoot;
                    process.env.KRUSCH_GLOBAL_STATE_PATH = roLedger;
                    delete process.env.SQLITE_PATH;
                    setStorageMode('postgres');
                    closeAllDatabases();

                    const afDb = await getProjectDb('proj_r09_af', { hydrate: false });
                    afDb.exec(`
                        CREATE TABLE IF NOT EXISTS ide_agent_global_nugget_pending_acks (
                            key TEXT PRIMARY KEY, op TEXT NOT NULL, op_gen INTEGER NOT NULL, op_ts TEXT, remote_updated_at TEXT
                        );
                        CREATE TRIGGER trg_block_pending_ack BEFORE INSERT ON ide_agent_global_nugget_pending_acks
                        BEGIN SELECT RAISE(ABORT, 'simulated pending ack failure'); END;
                    `);
                    const storeAf = new Map();
                    const poolAf = makeStorePool(storeAf);
                    fs.chmodSync(roLedger, 0o444);
                    fs.chmodSync(roLedgerDir, 0o555);
                    let remRes;
                    try {
                        remRes = await nuggetRemember({
                            key: 'g_r09_swallow',
                            value: 'val-no-ack',
                            kind: 'user',
                            active_project: 'proj_r09_af',
                            _embedding: [1, 0, 0, 0],
                            _pool: poolAf
                        });
                    } finally {
                        fs.chmodSync(roLedgerDir, 0o755);
                        fs.chmodSync(roLedger, 0o644);
                    }
                    assert.ok(remRes.content[0].text.includes('global_ledger_ack_failed'), `Expected warning in response, got: ${remRes.content[0].text}`);
                    const cached = afDb.prepare(`SELECT pg_synced FROM ide_agent_nuggets WHERE key = 'g_r09_swallow' AND project IS NULL`).get();
                    assert.strictEqual(Number(cached?.pg_synced), 0, 'Local cache must remain pg_synced=0 when both durable ack and pending ack fail');
                }

                // R10-L2 Regressions (Astra P0-1, P0-2, P1-1..3; Carbon Findings 1 & 2)
                {
                    const r10Root = path.join(tmpDir, 'r10_projects');
                    const p10A = path.join(r10Root, 'proj_r10_a');
                    const p10B = path.join(r10Root, 'proj_r10_b');
                    fs.mkdirSync(p10A, { recursive: true });
                    fs.mkdirSync(p10B, { recursive: true });
                    process.env.KRUSCH_PROJECTS_DIR = r10Root;
                    delete process.env.SQLITE_PATH;
                    delete process.env.KRUSCH_GLOBAL_STATE_PATH;
                    setStorageMode('postgres');
                    closeAllDatabases();

                    const { recordGlobalNuggetAckOpWithStatus, nextGlobalNuggetOpTs } = await import('../src/sqlite-engine.js');

                    // 1. [Astra P0-1] Atomic CAS prevents provisional/durable UPSERT from overwriting concurrently committed durable forget
                    {
                        const dbA = await getProjectDb('proj_r10_a', { hydrate: false });
                        const dbB = await getProjectDb('proj_r10_b', { hydrate: false });
                        const ledger = inspectGlobalNuggetLedger(dbA);
                        const t1 = '2031-06-01T00:00:01.000000Z';
                        const t2 = '2031-06-01T00:00:05.000000Z';
                        const t3 = '2031-06-01T00:00:10.000000Z';

                        // Seed initial durable row so provisional UPDATE path runs, then interleave gen 21 forget after SELECT
                        recordGlobalNuggetAckOpWithStatus('g_r10_p0_1', 'remember', 10, '2031-05-01T00:00:00.000000Z', null, dbA);
                        const origPrepare = ledger.db.prepare.bind(ledger.db);
                        let interleaved = false;
                        ledger.db.prepare = (sql) => {
                            const stmt = origPrepare(sql);
                            if (sql.includes('FROM ide_agent_global_nugget_ops WHERE key = ?')) {
                                return {
                                    ...stmt,
                                    get: (...args) => {
                                        const row = stmt.get(...args);
                                        if (!interleaved && args[0] === 'g_r10_p0_1') {
                                            interleaved = true;
                                            // Simulate concurrent writer committing durable forget gen 21 at T3
                                            origPrepare(`
                                                UPDATE ide_agent_global_nugget_ops
                                                SET op = 'forget', op_gen = 21, op_ts = ?, remote_updated_at = NULL, provisional = 0
                                                WHERE key = 'g_r10_p0_1'
                                            `).run(t3);
                                        }
                                        return row;
                                    }
                                };
                            }
                            return stmt;
                        };
                        try {
                            const res = recordGlobalNuggetAckOpWithStatus('g_r10_p0_1', 'remember', PROVISIONAL_GLOBAL_OP_GEN, t1, t1, dbA);
                            assert.strictEqual(interleaved, true);
                            assert.strictEqual(res.superseded, true, 'Provisional T1 remember must see interleaved durable forget T3 and yield');
                        } finally {
                            ledger.db.prepare = origPrepare;
                        }
                        const surviving = getGlobalNuggetAckOp('g_r10_p0_1', dbA);
                        assert.strictEqual(surviving?.op, 'forget');
                        assert.strictEqual(surviving?.gen, 21);
                        assert.strictEqual(surviving?.provisional, false);

                        const store10 = new Map();
                        const pool10 = makeStorePool(store10);
                        dbB.prepare(`
                            INSERT OR REPLACE INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen)
                            VALUES ('g_r10_p0_1', NULL, 'stale-20', 'user', '[1,0,0,0]', ?, 0, 20)
                        `).run(t2);
                        await pushProjectMemory('proj_r10_b', dbB, pool10);
                        assert.strictEqual(store10.has('g_r10_p0_1'), false, 'Stale gen 20 remember must be rejected by surviving durable forget gen 21');

                        // Durable-vs-durable CAS interleave: gen 25 interleaved between SELECT and UPDATE of gen 22
                        let durInterleaved = false;
                        ledger.db.prepare = (sql) => {
                            const stmt = origPrepare(sql);
                            if (sql.includes('FROM ide_agent_global_nugget_ops WHERE key = ?')) {
                                return {
                                    ...stmt,
                                    get: (...args) => {
                                        const row = stmt.get(...args);
                                        if (!durInterleaved && args[0] === 'g_r10_p0_1') {
                                            durInterleaved = true;
                                            origPrepare(`
                                                UPDATE ide_agent_global_nugget_ops
                                                SET op = 'forget', op_gen = 25, op_ts = ?, remote_updated_at = NULL, provisional = 0
                                                WHERE key = 'g_r10_p0_1'
                                            `).run(t3);
                                        }
                                        return row;
                                    }
                                };
                            }
                            return stmt;
                        };
                        try {
                            const resDur = recordGlobalNuggetAckOpWithStatus('g_r10_p0_1', 'remember', 22, t2, t2, dbA);
                            assert.strictEqual(durInterleaved, true);
                            assert.strictEqual(resDur.superseded, true, 'Durable gen 22 must NOT overwrite interleaved gen 25');
                        } finally {
                            ledger.db.prepare = origPrepare;
                        }
                        assert.strictEqual(getGlobalNuggetAckOp('g_r10_p0_1', dbA)?.gen, 25);
                    }

                    // 2. [Astra P0-2 & Carbon Finding 2] legacyImportOk gates gen/ack/reconcile; legacy merge preserves newer provisional forget
                    {
                        const migRoot10 = path.join(tmpDir, 'r10_mig_projects');
                        const migProjA = path.join(migRoot10, 'proj_r10_mig_a');
                        const migProjB = path.join(migRoot10, 'proj_r10_mig_b');
                        fs.mkdirSync(migProjA, { recursive: true });
                        fs.mkdirSync(migProjB, { recursive: true });
                        const oldPath10 = path.join(migRoot10, '.krusch-global-nuggets.db');
                        const oldDb10 = new DatabaseSync(oldPath10);
                        oldDb10.exec(`
                            CREATE TABLE ide_agent_global_nugget_meta (id INTEGER PRIMARY KEY CHECK (id = 1), last_op_gen INTEGER NOT NULL DEFAULT 0, last_op_ts_ms INTEGER NOT NULL DEFAULT 0);
                            CREATE TABLE ide_agent_global_nugget_ops (key TEXT PRIMARY KEY, op TEXT NOT NULL, op_gen INTEGER NOT NULL, op_ts TEXT, remote_updated_at TEXT);
                            CREATE TABLE ide_agent_global_nugget_legacy (key TEXT PRIMARY KEY, remote_updated_at TEXT NOT NULL);
                        `);
                        oldDb10.prepare(`INSERT INTO ide_agent_global_nugget_meta (id, last_op_gen, last_op_ts_ms) VALUES (1, 10, 0)`).run();
                        oldDb10.prepare(`INSERT INTO ide_agent_global_nugget_ops (key, op, op_gen, op_ts, remote_updated_at) VALUES ('g_r10_mig', 'remember', 10, '2031-07-01T00:00:01.000000Z', '2031-07-01T00:00:01.000000Z')`).run();
                        oldDb10.prepare(`INSERT INTO ide_agent_global_nugget_ops (key, op, op_gen, op_ts, remote_updated_at) VALUES ('g_r10_mig_pre', 'remember', 10, '2031-07-01T00:00:01.000000Z', '2031-07-01T00:00:01.000000Z')`).run();
                        oldDb10.close();

                        const sharedPath10 = path.join(tmpDir, 'r10_mig_shared.db');
                        process.env.KRUSCH_PROJECTS_DIR = migRoot10;
                        process.env.SQLITE_PATH = sharedPath10;
                        delete process.env.KRUSCH_GLOBAL_STATE_PATH;
                        closeAllDatabases();

                        const sharedDb10 = await getProjectDb('proj_r10_mig_a', { hydrate: false });
                        const sibDb10Path = path.join(migProjB, '.agent', 'context.db');
                        fs.mkdirSync(path.dirname(sibDb10Path), { recursive: true });
                        const sibDb10 = new DatabaseSync(sibDb10Path);
                        sibDb10.exec(`
                            CREATE TABLE ide_agent_global_nugget_pending_acks (key TEXT PRIMARY KEY, op TEXT NOT NULL, op_gen INTEGER NOT NULL, op_ts TEXT, remote_updated_at TEXT);
                            CREATE TABLE ide_agent_nugget_tombstones (key TEXT NOT NULL, project TEXT, deleted_at TEXT NOT NULL, op_gen INTEGER NOT NULL DEFAULT 0);
                        `);
                        sibDb10.prepare(`INSERT INTO ide_agent_global_nugget_pending_acks VALUES ('g_r10_mig', 'forget', -1, '2031-07-01T00:00:10.000000Z', NULL)`).run();
                        sibDb10.prepare(`INSERT INTO ide_agent_nugget_tombstones VALUES ('g_r10_mig', NULL, '2031-07-01T00:00:10.000000Z', -1)`).run();
                        sibDb10.close();

                        sharedDb10.prepare(`
                            INSERT OR REPLACE INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen)
                            VALUES ('g_r10_mig', NULL, 'resurrect-me', 'user', '[1,0,0,0]', '2031-07-01T00:00:05.000000Z', 0, 11)
                        `).run();

                        // Also seed pre-existing provisional forget in sharedDb10 at T3 before legacy import
                        sharedDb10.prepare(`
                            INSERT OR REPLACE INTO ide_agent_global_nugget_ops (key, op, op_gen, op_ts, remote_updated_at, provisional)
                            VALUES ('g_r10_mig_pre', 'forget', -1, '2031-07-01T00:00:10.000000Z', NULL, 1)
                        `).run();

                        const storeMig10 = new Map();
                        const poolMig10 = makeStorePool(storeMig10);
                        fs.chmodSync(oldPath10, 0o000);
                        try {
                            assert.strictEqual(nextGlobalNuggetOpGen(sharedDb10), PROVISIONAL_GLOBAL_OP_GEN, 'gen allocation must gate on legacyImportOk');
                            const ackFail = recordGlobalNuggetAckOpWithStatus('g_r10_mig_gate', 'remember', 5, '2031-07-01T00:00:01.000000Z', null, sharedDb10);
                            assert.strictEqual(ackFail.persisted, false, 'ack writer must gate on legacyImportOk');
                            const push1 = await pushProjectMemory('proj_r10_mig_a', sharedDb10, poolMig10);
                            assert.ok(push1.conflicts?.some((c) => c.key === 'g_r10_mig' && c.reason === 'global_ledger_unavailable'));
                            assert.strictEqual(push1.pushedCount, 0);
                            // Verify sibling pending ack and tombstone were NOT consumed
                            const sibCheck = new DatabaseSync(sibDb10Path, { readOnly: true });
                            assert.ok(sibCheck.prepare(`SELECT 1 FROM ide_agent_global_nugget_pending_acks WHERE key = 'g_r10_mig'`).get(), 'Pending ack must survive failed legacy import');
                            assert.ok(sibCheck.prepare(`SELECT 1 FROM ide_agent_nugget_tombstones WHERE key = 'g_r10_mig'`).get(), 'Pending tombstone must survive failed legacy import');
                            sibCheck.close();
                        } finally {
                            fs.chmodSync(oldPath10, 0o644);
                        }

                        // Restart and push again after legacy ledger becomes readable
                        closeAllDatabases();
                        const sharedDb10R = await getProjectDb('proj_r10_mig_a', { hydrate: false });
                        const push2 = await pushProjectMemory('proj_r10_mig_a', sharedDb10R, poolMig10);
                        assert.strictEqual(push2.pushedCount, 0, 'Reconciled provisional forget T3 must block dirty remember gen 11 at T2');
                        assert.strictEqual(storeMig10.has('g_r10_mig'), false, 'Forgotten global nugget must NOT resurrect on legacy import retry');
                        const preAck = getGlobalNuggetAckOp('g_r10_mig_pre', sharedDb10R);
                        assert.strictEqual(preAck?.op, 'forget', 'Pre-existing provisional forget T3 must survive legacy import of older durable remember gen 10 T1');
                        assert.strictEqual(preAck?.provisional, true);
                    }

                    // 3. [Astra P1-1 & Carbon Finding 1] Strictly advancing +1us opTs and explicit ambiguous handling
                    {
                        process.env.KRUSCH_PROJECTS_DIR = r10Root;
                        delete process.env.SQLITE_PATH;
                        delete process.env.KRUSCH_GLOBAL_STATE_PATH;
                        closeAllDatabases();

                        const dbA = await getProjectDb('proj_r10_a', { hydrate: false });
                        const tFuture = '2035-08-01T00:00:00.123456Z';
                        const tFuturePlus1 = '2035-08-01T00:00:00.123457Z';
                        const durGen = nextGlobalNuggetOpGen(dbA);
                        recordGlobalNuggetAckOpWithStatus('g_r10_plus1', 'remember', durGen, tFuture, tFuture, dbA);
                        assert.strictEqual(nextGlobalNuggetOpTs('g_r10_plus1', dbA), tFuturePlus1, 'nextGlobalNuggetOpTs must advance strictly +1us past acknowledged watermark');

                        // Manually inject equal-timestamp provisional forget against durable remember -> ambiguous, preserved!
                        const ambKey = 'g_r10_eq_amb';
                        const ambGen = nextGlobalNuggetOpGen(dbA);
                        recordGlobalNuggetAckOpWithStatus(ambKey, 'remember', ambGen, tFuture, tFuture, dbA);
                        recordPendingGlobalNuggetAck(ambKey, 'forget', PROVISIONAL_GLOBAL_OP_GEN, tFuture, null, dbA);
                        dbA.prepare(`
                            INSERT OR REPLACE INTO ide_agent_nugget_tombstones (key, project, deleted_at, op_gen)
                            VALUES (?, NULL, ?, ?)
                        `).run(ambKey, tFuture, PROVISIONAL_GLOBAL_OP_GEN);
                        const recAmb = reconcilePendingGlobalNuggetAcks(dbA);
                        assert.strictEqual(recAmb.ok, false);
                        assert.ok(recAmb.ambiguousKeys?.includes(ambKey));
                        assert.ok(dbA.prepare(`SELECT 1 FROM ide_agent_global_nugget_pending_acks WHERE key = ?`).get(ambKey), 'Ambiguous pending ack must be preserved');
                        assert.ok(dbA.prepare(`SELECT 1 FROM ide_agent_nugget_tombstones WHERE key = ? AND project IS NULL`).get(ambKey), 'Ambiguous tombstone must be preserved');
                        const storeAmb10 = new Map([[ambKey, { value: 'dur', updatedAt: tFuture }]]);
                        const pushAmb = await pushProjectMemory('proj_r10_a', dbA, makeStorePool(storeAmb10));
                        assert.ok(pushAmb.conflicts?.some((c) => c.key === ambKey && c.reason === 'provisional_order_ambiguous'));
                        // Clean up ambiguous row so subsequent subtests stay isolated
                        dbA.prepare(`DELETE FROM ide_agent_global_nugget_pending_acks WHERE key = ?`).run(ambKey);
                        dbA.prepare(`DELETE FROM ide_agent_nugget_tombstones WHERE key = ? AND project IS NULL`).run(ambKey);
                    }

                    // 4. [Astra P1-2] Guarded tombstone DELETE preserves concurrently replaced T3 tombstone
                    {
                        closeAllDatabases();
                        const dbA = await getProjectDb('proj_r10_a', { hydrate: false });
                        const t1 = '2031-09-01T00:00:01.000000Z';
                        const t3 = '2031-09-01T00:00:10.000000Z';
                        const keyRec = 'g_r10_tomb_race_rec';
                        recordPendingGlobalNuggetAck(keyRec, 'forget', PROVISIONAL_GLOBAL_OP_GEN, t1, null, dbA);
                        dbA.prepare(`
                            INSERT OR REPLACE INTO ide_agent_nugget_tombstones (key, project, deleted_at, op_gen)
                            VALUES (?, NULL, ?, ?)
                        `).run(keyRec, t1, PROVISIONAL_GLOBAL_OP_GEN);

                        const origDbPrepare = dbA.prepare.bind(dbA);
                        let replacedRec = false;
                        dbA.prepare = (sql) => {
                            const stmt = origDbPrepare(sql);
                            if (sql.includes('SELECT rowid AS _rowid, deleted_at') && sql.includes('ide_agent_nugget_tombstones')) {
                                return {
                                    ...stmt,
                                    all: (...args) => {
                                        const rows = stmt.all(...args);
                                        if (!replacedRec && args[0] === keyRec) {
                                            replacedRec = true;
                                            origDbPrepare(`
                                                UPDATE ide_agent_nugget_tombstones SET deleted_at = ?, op_gen = ? WHERE key = ? AND project IS NULL
                                            `).run(t3, PROVISIONAL_GLOBAL_OP_GEN, keyRec);
                                        }
                                        return rows;
                                    }
                                };
                            }
                            return stmt;
                        };
                        try {
                            reconcilePendingGlobalNuggetAcks(dbA);
                        } finally {
                            dbA.prepare = origDbPrepare;
                        }
                        const recSurviving = dbA.prepare(`SELECT deleted_at FROM ide_agent_nugget_tombstones WHERE key = ? AND project IS NULL`).get(keyRec);
                        assert.strictEqual(recSurviving?.deleted_at, t3, 'Reconcile cleanup must NOT delete concurrently replaced T3 tombstone');

                        // Push cleanup race: replace T1 tombstone with T3 during async PG DELETE
                        const keyPush = 'g_r10_tomb_race_push';
                        const pushGen = nextGlobalNuggetOpGen(dbA);
                        dbA.prepare(`
                            INSERT OR REPLACE INTO ide_agent_nugget_tombstones (key, project, deleted_at, op_gen)
                            VALUES (?, NULL, ?, ?)
                        `).run(keyPush, t1, pushGen);
                        const storePush = new Map([[keyPush, { value: 'old', updatedAt: '2031-09-01T00:00:00.000000Z' }]]);
                        const poolPush = makeStorePool(storePush, {
                            onDelete: (k) => {
                                if (k === keyPush) {
                                    dbA.prepare(`
                                        UPDATE ide_agent_nugget_tombstones SET deleted_at = ?, op_gen = ? WHERE key = ? AND project IS NULL
                                    `).run(t3, PROVISIONAL_GLOBAL_OP_GEN, keyPush);
                                }
                            }
                        });
                        await pushProjectMemory('proj_r10_a', dbA, poolPush);
                        const pushSurviving = dbA.prepare(`SELECT deleted_at FROM ide_agent_nugget_tombstones WHERE key = ? AND project IS NULL`).get(keyPush);
                        assert.strictEqual(pushSurviving?.deleted_at, t3, 'Post-COMMIT push cleanup must NOT delete concurrently replaced T3 tombstone');
                    }

                    // 5. [Astra P1-3] Atomic CAS in recordPendingGlobalNuggetAck preserves interleaved newer T3 forget
                    {
                        closeAllDatabases();
                        const dbA = await getProjectDb('proj_r10_a', { hydrate: false });
                        const keyPend = 'g_r10_pend_race';
                        const t1 = '2031-10-01T00:00:01.000000Z';
                        const t3 = '2031-10-01T00:00:10.000000Z';
                        recordPendingGlobalNuggetAck(keyPend, 'remember', PROVISIONAL_GLOBAL_OP_GEN, '2031-09-30T00:00:00.000000Z', null, dbA);
                        const origDbPrepare = dbA.prepare.bind(dbA);
                        let pendInterleaved = false;
                        dbA.prepare = (sql) => {
                            const stmt = origDbPrepare(sql);
                            if (sql.includes('FROM ide_agent_global_nugget_pending_acks WHERE key = ?')) {
                                return {
                                    ...stmt,
                                    get: (...args) => {
                                        const row = stmt.get(...args);
                                        if (!pendInterleaved && args[0] === keyPend) {
                                            pendInterleaved = true;
                                            origDbPrepare(`
                                                UPDATE ide_agent_global_nugget_pending_acks
                                                SET op = 'forget', op_gen = ?, op_ts = ?, remote_updated_at = NULL
                                                WHERE key = ?
                                            `).run(PROVISIONAL_GLOBAL_OP_GEN, t3, keyPend);
                                        }
                                        return row;
                                    }
                                };
                            }
                            return stmt;
                        };
                        try {
                            const res = recordPendingGlobalNuggetAck(keyPend, 'remember', PROVISIONAL_GLOBAL_OP_GEN, t1, t1, dbA);
                            assert.strictEqual(pendInterleaved, true);
                            assert.strictEqual(res.savedToDb, true);
                        } finally {
                            dbA.prepare = origDbPrepare;
                        }
                        const finalPend = dbA.prepare(`SELECT op, op_ts FROM ide_agent_global_nugget_pending_acks WHERE key = ?`).get(keyPend);
                        assert.strictEqual(finalPend?.op, 'forget', 'Interleaved newer T3 provisional forget must survive');
                        assert.strictEqual(finalPend?.op_ts, t3);
                    }
                }

                // R11-L2 Regressions (Astra P0-1, P0-2, P1-1..3; Carbon P1-1..5)
                {
                    const r11Root = path.join(tmpDir, 'r11_projects');
                    const p11A = path.join(r11Root, 'proj_r11_a');
                    const p11B = path.join(r11Root, 'proj_r11_b');
                    fs.mkdirSync(p11A, { recursive: true });
                    fs.mkdirSync(p11B, { recursive: true });
                    process.env.KRUSCH_PROJECTS_DIR = r11Root;
                    delete process.env.SQLITE_PATH;
                    delete process.env.KRUSCH_GLOBAL_STATE_PATH;
                    setStorageMode('postgres');
                    closeAllDatabases();

                    const { recordGlobalNuggetAckOpWithStatus, nextGlobalNuggetOpTs } = await import('../src/sqlite-engine.js');
                    const { nuggetList, nuggetNudges } = await import('../src/nuggets-engine.js');
                    const r11DownPool = {
                        connect: async () => { throw new Error('PG down'); },
                        query: async () => { throw new Error('PG down'); }
                    };

                    // 1. [Astra P0-1] Strict < / > offline replay guards preserve independent Host B direct replacement at T+1us
                    {
                        const dbA = await getProjectDb('proj_r11_a', { hydrate: false });
                        const tFuture = '2035-08-01T00:00:00.123456Z';
                        const tFuturePlus1 = '2035-08-01T00:00:00.123457Z';

                        // Offline forget variant
                        const kDel = 'g_r11_p0_1_del';
                        const delStore = new Map([[kDel, { value: 'initial', updatedAt: tFuture }]]);
                        const delPool = makeStorePool(delStore);
                        const genDel0 = nextGlobalNuggetOpGen(dbA);
                        recordGlobalNuggetAckOpWithStatus(kDel, 'remember', genDel0, tFuture, tFuture, dbA);
                        await nuggetForget({ key: kDel, project: null, active_project: 'proj_r11_a', _pool: r11DownPool });
                        // Simulate independent Host B directly replacing PG row -> advances to T+1us
                        delStore.set(kDel, { value: 'replacement', updatedAt: tFuturePlus1 });
                        const delPush = await pushProjectMemory('proj_r11_a', dbA, delPool);
                        assert.strictEqual(delStore.get(kDel)?.value, 'replacement', 'Offline forget at T+1us must NOT delete Host B replacement at T+1us');
                        assert.ok(delPush.conflicts?.some((c) => c.key === kDel && c.reason === 'tombstone_delete_unmatched_remote_present'));

                        // Offline remember variant
                        const kUpd = 'g_r11_p0_1_upd';
                        const updStore = new Map([[kUpd, { value: 'initial', updatedAt: tFuture }]]);
                        const updPool = makeStorePool(updStore);
                        const genUpd0 = nextGlobalNuggetOpGen(dbA);
                        recordGlobalNuggetAckOpWithStatus(kUpd, 'remember', genUpd0, tFuture, tFuture, dbA);
                        await nuggetRemember({ key: kUpd, value: 'offline-a', kind: 'user', active_project: 'proj_r11_a', _embedding: [1, 0, 0, 0], _pool: r11DownPool });
                        updStore.set(kUpd, { value: 'replacement', updatedAt: tFuturePlus1 });
                        const updPush = await pushProjectMemory('proj_r11_a', dbA, updPool);
                        assert.strictEqual(updStore.get(kUpd)?.value, 'replacement', 'Offline remember at T+1us must NOT overwrite Host B replacement at T+1us');
                        assert.strictEqual(updPush.pushedCount, 0);

                        // Control: when Host B did NOT touch PG (still at T), offline forget and remember both succeed at T+1us
                        const kCtrlDel = 'g_r11_p0_1_ctrl_del';
                        const ctrlDelStore = new Map([[kCtrlDel, { value: 'orig', updatedAt: tFuture }]]);
                        const gcd = nextGlobalNuggetOpGen(dbA);
                        recordGlobalNuggetAckOpWithStatus(kCtrlDel, 'remember', gcd, tFuture, tFuture, dbA);
                        await nuggetForget({ key: kCtrlDel, project: null, active_project: 'proj_r11_a', _pool: r11DownPool });
                        await pushProjectMemory('proj_r11_a', dbA, makeStorePool(ctrlDelStore));
                        assert.strictEqual(ctrlDelStore.has(kCtrlDel), false, 'Uncontested offline forget at T+1us must delete row at T');

                        const kCtrlUpd = 'g_r11_p0_1_ctrl_upd';
                        const ctrlUpdStore = new Map([[kCtrlUpd, { value: 'orig', updatedAt: tFuture }]]);
                        const gcu = nextGlobalNuggetOpGen(dbA);
                        recordGlobalNuggetAckOpWithStatus(kCtrlUpd, 'remember', gcu, tFuture, tFuture, dbA);
                        await nuggetRemember({ key: kCtrlUpd, value: 'new-a', kind: 'user', active_project: 'proj_r11_a', _embedding: [1, 0, 0, 0], _pool: r11DownPool });
                        await pushProjectMemory('proj_r11_a', dbA, makeStorePool(ctrlUpdStore));
                        assert.strictEqual(ctrlUpdStore.get(kCtrlUpd)?.value, 'new-a', 'Uncontested offline remember at T+1us must update row at T');
                    }

                    // 2. [Astra P0-2 & Carbon P1-5] Legacy migration preserves higher baseline gen & imports op_gen < 0 without provisional col
                    {
                        const migRoot11 = path.join(tmpDir, 'r11_mig_projects');
                        fs.mkdirSync(path.join(migRoot11, 'proj_r11_mig'), { recursive: true });
                        const leg11Path = path.join(migRoot11, '.krusch-global-nuggets.db');
                        const leg11 = new DatabaseSync(leg11Path);
                        leg11.exec(`
                            CREATE TABLE ide_agent_global_nugget_meta (id INTEGER PRIMARY KEY CHECK (id = 1), last_op_gen INTEGER NOT NULL DEFAULT 0, last_op_ts_ms INTEGER NOT NULL DEFAULT 0);
                            CREATE TABLE ide_agent_global_nugget_ops (key TEXT PRIMARY KEY, op TEXT NOT NULL, op_gen INTEGER NOT NULL, op_ts TEXT, remote_updated_at TEXT, provisional INTEGER NOT NULL DEFAULT 0);
                            CREATE TABLE ide_agent_global_nugget_legacy (key TEXT PRIMARY KEY, remote_updated_at TEXT NOT NULL);
                        `);
                        leg11.prepare(`INSERT INTO ide_agent_global_nugget_meta VALUES (1, 30, 0)`).run();
                        leg11.prepare(`INSERT INTO ide_agent_global_nugget_ops VALUES ('g_r11_base', 'forget', 30, '2035-08-01T00:00:00.000001Z', NULL, 1)`).run();
                        leg11.close();

                        const shared11 = path.join(tmpDir, 'r11_mig_shared.db');
                        process.env.KRUSCH_PROJECTS_DIR = migRoot11;
                        process.env.SQLITE_PATH = shared11;
                        delete process.env.KRUSCH_GLOBAL_STATE_PATH;
                        closeAllDatabases();

                        const sDb11 = await getProjectDb('proj_r11_mig', { hydrate: false });
                        sDb11.exec(`
                            CREATE TABLE IF NOT EXISTS ide_agent_global_nugget_ops (key TEXT PRIMARY KEY, op TEXT NOT NULL, op_gen INTEGER NOT NULL, op_ts TEXT, remote_updated_at TEXT, provisional INTEGER NOT NULL DEFAULT 0);
                        `);
                        sDb11.prepare(`
                            INSERT OR REPLACE INTO ide_agent_global_nugget_ops (key, op, op_gen, op_ts, remote_updated_at, provisional)
                            VALUES ('g_r11_base', 'remember', 10, '2035-08-01T00:00:00.000000Z', '2035-08-01T00:00:00.000000Z', 0)
                        `).run();
                        const insp11 = inspectGlobalNuggetLedger(sDb11);
                        assert.strictEqual(insp11.legacyImportOk, true);
                        const mergedAck = getGlobalNuggetAckOp('g_r11_base', sDb11);
                        assert.strictEqual(mergedAck?.op, 'forget');
                        assert.strictEqual(mergedAck?.gen, 30, 'Legacy provisional forget must preserve higher baseline gen 30');
                        assert.strictEqual(mergedAck?.provisional, true);

                        // Clock-skewed stale remember gen 20 at T+2us must be rejected by baseline gen 30
                        sDb11.prepare(`
                            INSERT OR REPLACE INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen)
                            VALUES ('g_r11_base', NULL, 'skew-resurrect', 'user', '[1,0,0,0]', '2035-08-01T00:00:00.000002Z', 0, 20)
                        `).run();
                        const baseStore = new Map();
                        const basePush = await pushProjectMemory('proj_r11_mig', sDb11, makeStorePool(baseStore));
                        assert.strictEqual(basePush.pushedCount, 0);
                        assert.strictEqual(baseStore.has('g_r11_base'), false, 'Stale gen 20 must NOT resurrect baseline gen 30 forget');

                        // Legacy table without `provisional` column containing op_gen = -1 must import as provisional
                        const migRootNoCol = path.join(tmpDir, 'r11_mig_nocol');
                        fs.mkdirSync(path.join(migRootNoCol, 'proj_r11_nc'), { recursive: true });
                        const legNcPath = path.join(migRootNoCol, '.krusch-global-nuggets.db');
                        const legNc = new DatabaseSync(legNcPath);
                        legNc.exec(`
                            CREATE TABLE ide_agent_global_nugget_meta (id INTEGER PRIMARY KEY CHECK (id = 1), last_op_gen INTEGER NOT NULL DEFAULT 0, last_op_ts_ms INTEGER NOT NULL DEFAULT 0);
                            CREATE TABLE ide_agent_global_nugget_ops (key TEXT PRIMARY KEY, op TEXT NOT NULL, op_gen INTEGER NOT NULL, op_ts TEXT, remote_updated_at TEXT);
                            CREATE TABLE ide_agent_global_nugget_legacy (key TEXT PRIMARY KEY, remote_updated_at TEXT NOT NULL);
                        `);
                        legNc.prepare(`INSERT INTO ide_agent_global_nugget_ops VALUES ('g_r11_nc_prov', 'forget', -1, '2032-05-01T00:00:01.000000Z', NULL)`).run();
                        legNc.close();
                        process.env.KRUSCH_PROJECTS_DIR = migRootNoCol;
                        process.env.SQLITE_PATH = path.join(tmpDir, 'r11_mig_nocol_shared.db');
                        closeAllDatabases();
                        const ncDb = await getProjectDb('proj_r11_nc', { hydrate: false });
                        assert.strictEqual(inspectGlobalNuggetLedger(ncDb).legacyImportOk, true);
                        const ncAck = getGlobalNuggetAckOp('g_r11_nc_prov', ncDb);
                        assert.strictEqual(ncAck?.op, 'forget', 'Negative op_gen in legacy table lacking provisional column must import');
                        assert.strictEqual(ncAck?.provisional, true);
                    }

                    // 3. [Astra P1-1] Symmetric ambiguous handling across all 3 asymmetric cases
                    {
                        process.env.KRUSCH_PROJECTS_DIR = r11Root;
                        delete process.env.SQLITE_PATH;
                        delete process.env.KRUSCH_GLOBAL_STATE_PATH;
                        closeAllDatabases();
                        const dbA = await getProjectDb('proj_r11_a', { hydrate: false });
                        const tEq = '2033-01-01T00:00:01.000000Z';

                        // Case 3a: existing provisional remember @ T vs incoming provisional forget @ T
                        recordGlobalNuggetAckOpWithStatus('g_r11_amb_a', 'remember', PROVISIONAL_GLOBAL_OP_GEN, tEq, tEq, dbA);
                        const r3a = recordGlobalNuggetAckOpWithStatus('g_r11_amb_a', 'forget', PROVISIONAL_GLOBAL_OP_GEN, tEq, null, dbA);
                        assert.strictEqual(r3a.persisted, false);
                        assert.strictEqual(r3a.ambiguous, true);

                        // Case 3b: existing provisional remember @ T vs incoming durable forget @ T
                        recordGlobalNuggetAckOpWithStatus('g_r11_amb_b', 'remember', PROVISIONAL_GLOBAL_OP_GEN, tEq, tEq, dbA);
                        const g3b = nextGlobalNuggetOpGen(dbA);
                        const r3b = recordGlobalNuggetAckOpWithStatus('g_r11_amb_b', 'forget', g3b, tEq, null, dbA);
                        assert.strictEqual(r3b.persisted, false);
                        assert.strictEqual(r3b.ambiguous, true);

                        // Case 3c: live writer refuses untimestamped provisional row on empty ledger; pre-existing corrupt row blocks incoming durable forget
                        const rej3c = recordGlobalNuggetAckOpWithStatus('g_r11_amb_c', 'remember', PROVISIONAL_GLOBAL_OP_GEN, null, null, dbA);
                        assert.strictEqual(rej3c.persisted, false);
                        assert.strictEqual(rej3c.ambiguous, true);
                        const leg3cDb = new DatabaseSync(path.join(r11Root, '.krusch-global-nuggets.db'));
                        try {
                            leg3cDb.prepare(`
                                INSERT OR REPLACE INTO ide_agent_global_nugget_ops (key, op, op_gen, op_ts, remote_updated_at, provisional)
                                VALUES ('g_r11_amb_c', 'remember', -1, NULL, NULL, 1)
                            `).run();
                        } finally {
                            leg3cDb.close();
                        }
                        const g3c = nextGlobalNuggetOpGen(dbA);
                        recordPendingGlobalNuggetAck('g_r11_amb_c', 'forget', g3c, tEq, null, dbA);
                        dbA.prepare(`
                            INSERT OR REPLACE INTO ide_agent_nugget_tombstones (key, project, deleted_at, op_gen)
                            VALUES ('g_r11_amb_c', NULL, ?, ?)
                        `).run(tEq, g3c);
                        const rec3c = reconcilePendingGlobalNuggetAcks(dbA);
                        assert.strictEqual(rec3c.ok, false);
                        assert.ok(rec3c.ambiguousKeys?.includes('g_r11_amb_c'));
                        assert.ok(dbA.prepare(`SELECT 1 FROM ide_agent_global_nugget_pending_acks WHERE key = 'g_r11_amb_c'`).get());
                        assert.ok(dbA.prepare(`SELECT 1 FROM ide_agent_nugget_tombstones WHERE key = 'g_r11_amb_c' AND project IS NULL`).get());
                        dbA.prepare(`DELETE FROM ide_agent_global_nugget_pending_acks WHERE key = 'g_r11_amb_c'`).run();
                        dbA.prepare(`DELETE FROM ide_agent_nugget_tombstones WHERE key = 'g_r11_amb_c' AND project IS NULL`).run();
                    }

                    // 4. [Astra P1-2] Guarded clearNuggetTombstone in nuggetRemember preserves concurrent offline forget tombstone
                    {
                        closeAllDatabases();
                        const dbA = await getProjectDb('proj_r11_a', { hydrate: false });
                        const kTomb = 'g_r11_rem_tomb';
                        const tombStore = new Map();
                        const origPrepare = dbA.prepare.bind(dbA);
                        let injected = false;
                        dbA.prepare = (sql) => {
                            const stmt = origPrepare(sql);
                            if (sql.includes('INSERT INTO ide_agent_nuggets') && sql.includes('ON CONFLICT')) {
                                return {
                                    ...stmt,
                                    run: (...args) => {
                                        const out = stmt.run(...args);
                                        if (!injected && args[0] === kTomb) {
                                            injected = true;
                                            origPrepare(`
                                                INSERT OR REPLACE INTO ide_agent_nugget_tombstones (key, project, deleted_at, op_gen)
                                                VALUES (?, NULL, '2035-09-01T00:00:01.000000Z', ?)
                                            `).run(kTomb, PROVISIONAL_GLOBAL_OP_GEN);
                                        }
                                        return out;
                                    }
                                };
                            }
                            return stmt;
                        };
                        try {
                            await nuggetRemember({ key: kTomb, value: 'v1', kind: 'user', active_project: 'proj_r11_a', _embedding: [1, 0, 0, 0], _pool: makeStorePool(tombStore) });
                        } finally {
                            dbA.prepare = origPrepare;
                        }
                        assert.strictEqual(injected, true);
                        assert.ok(dbA.prepare(`SELECT 1 FROM ide_agent_nugget_tombstones WHERE key = ? AND project IS NULL`).get(kTomb), 'Concurrent offline forget tombstone must survive remember cache cleanup');
                    }

                    // 5. [Astra P1-3 & Carbon P1-3] Superseded remember does NOT expose forgotten content or mark pg_synced = 1
                    {
                        closeAllDatabases();
                        const dbA = await getProjectDb('proj_r11_a', { hydrate: false });
                        const kSup = 'g_r11_sup_direct';
                        const emptyStore = new Map();
                        const basePool = makeStorePool(emptyStore, {
                            onWrite: (k) => {
                                if (k === kSup) {
                                    const higherGen = nextGlobalNuggetOpGen(dbA) + 100;
                                    recordGlobalNuggetAckOpWithStatus(kSup, 'forget', higherGen, '2035-10-01T00:00:10.000000Z', null, dbA);
                                    emptyStore.delete(kSup);
                                }
                            }
                        });
                        const remSup = await nuggetRemember({ key: kSup, value: 'secret-forgotten', kind: 'user', active_project: 'proj_r11_a', _embedding: [1, 0, 0, 0], _pool: basePool });
                        assert.ok(remSup.content[0].text.includes('global_ledger_ack_superseded'));
                        assert.strictEqual(dbA.prepare(`SELECT 1 FROM ide_agent_nuggets WHERE key = ? AND project IS NULL`).get(kSup), undefined, 'Superseded remember must NOT write dirty row to local cache');
                        const listOut = await nuggetList({ project: 'proj_r11_a', _pool: makeStorePool(new Map()) });
                        assert.ok(!listOut.content[0].text.includes(kSup), 'nuggetList must NOT expose superseded forgotten nugget');
                        const nudgeOut = await nuggetNudges({ query: 'secret-forgotten', project: 'proj_r11_a', _pool: makeStorePool(new Map()), _embedding: [1, 0, 0, 0] });
                        assert.ok(!JSON.stringify(nudgeOut).includes(kSup), 'nuggetNudges must NOT expose superseded forgotten nugget');

                        // Push path: concurrent higher-gen forget before post-COMMIT ack
                        const kSupPush = 'g_r11_sup_push';
                        const pushGen = nextGlobalNuggetOpGen(dbA);
                        dbA.prepare(`
                            INSERT OR REPLACE INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen)
                            VALUES (?, NULL, 'stale-push-val', 'user', '[1,0,0,0]', '2035-10-01T00:00:01.000000Z', 0, ?)
                        `).run(kSupPush, pushGen);
                        const supPushStore = new Map();
                        const supPushPool = makeStorePool(supPushStore, {
                            onWrite: (k) => {
                                if (k === kSupPush) {
                                    recordGlobalNuggetAckOpWithStatus(kSupPush, 'forget', pushGen + 50, '2035-10-01T00:00:10.000000Z', null, dbA);
                                }
                            }
                        });
                        const supPushRes = await pushProjectMemory('proj_r11_a', dbA, supPushPool);
                        assert.ok(supPushRes.conflicts?.some((c) => c.key === kSupPush && c.reason === 'global_ledger_ack_superseded'));
                        assert.strictEqual(dbA.prepare(`SELECT 1 FROM ide_agent_nuggets WHERE key = ? AND project IS NULL`).get(kSupPush), undefined, 'Superseded pushed row must be removed rather than marked pg_synced=1');
                    }

                    // 6. [Carbon P1-1] _deleteReconciledPendingRow guards remote_updated_at
                    {
                        closeAllDatabases();
                        const dbA = await getProjectDb('proj_r11_a', { hydrate: false });
                        const kRem = 'g_r11_pend_remote_guard';
                        const t1 = '2032-01-01T00:00:01.000000Z';
                        const t3 = '2032-01-01T00:00:10.000000Z';
                        recordPendingGlobalNuggetAck(kRem, 'remember', PROVISIONAL_GLOBAL_OP_GEN, null, t1, dbA);
                        const origPrepare = dbA.prepare.bind(dbA);
                        let swapped = false;
                        dbA.prepare = (sql) => {
                            const stmt = origPrepare(sql);
                            if (sql.includes('DELETE FROM ide_agent_global_nugget_pending_acks')) {
                                return {
                                    ...stmt,
                                    run: (...args) => {
                                        if (!swapped && args[0] === kRem) {
                                            swapped = true;
                                            origPrepare(`UPDATE ide_agent_global_nugget_pending_acks SET remote_updated_at = ? WHERE key = ?`).run(t3, kRem);
                                        }
                                        return stmt.run(...args);
                                    }
                                };
                            }
                            return stmt;
                        };
                        try {
                            reconcilePendingGlobalNuggetAcks(dbA);
                        } finally {
                            dbA.prepare = origPrepare;
                        }
                        assert.strictEqual(swapped, true);
                        const survivingPend = dbA.prepare(`SELECT remote_updated_at FROM ide_agent_global_nugget_pending_acks WHERE key = ?`).get(kRem);
                        assert.strictEqual(survivingPend?.remote_updated_at, t3, 'Pending-ack DELETE must preserve concurrently updated remote_updated_at');
                        dbA.prepare(`DELETE FROM ide_agent_global_nugget_pending_acks WHERE key = ?`).run(kRem);
                    }

                    // 7. [Carbon P1-2] recordPendingGlobalNuggetAck refuses equal-ts opposing overwrite
                    {
                        closeAllDatabases();
                        const dbA = await getProjectDb('proj_r11_a', { hydrate: false });
                        const tEq = '2032-02-01T00:00:01.000000Z';
                        recordPendingGlobalNuggetAck('g_r11_pend_eq1', 'forget', PROVISIONAL_GLOBAL_OP_GEN, tEq, null, dbA);
                        const rEq1 = recordPendingGlobalNuggetAck('g_r11_pend_eq1', 'remember', 500, tEq, null, dbA);
                        assert.strictEqual(rEq1.savedToDb, false);
                        assert.strictEqual(dbA.prepare(`SELECT op FROM ide_agent_global_nugget_pending_acks WHERE key = 'g_r11_pend_eq1'`).get()?.op, 'forget');

                        recordPendingGlobalNuggetAck('g_r11_pend_eq2', 'remember', 500, tEq, null, dbA);
                        const rEq2 = recordPendingGlobalNuggetAck('g_r11_pend_eq2', 'forget', PROVISIONAL_GLOBAL_OP_GEN, tEq, null, dbA);
                        assert.strictEqual(rEq2.savedToDb, false);
                        assert.strictEqual(dbA.prepare(`SELECT op FROM ide_agent_global_nugget_pending_acks WHERE key = 'g_r11_pend_eq2'`).get()?.op, 'remember');
                        dbA.prepare(`DELETE FROM ide_agent_global_nugget_pending_acks WHERE key IN ('g_r11_pend_eq1', 'g_r11_pend_eq2')`).run();
                    }

                    // 8. [Carbon P1-4] _pushProjectMemoryImpl preserves unorderable null/zero-ts provisional nugget & tombstone
                    {
                        closeAllDatabases();
                        const dbA = await getProjectDb('proj_r11_a', { hydrate: false });
                        recordGlobalNuggetAckOpWithStatus('g_r11_zts_nug', 'remember', 900, null, null, dbA);
                        recordGlobalNuggetAckOpWithStatus('g_r11_zts_tomb', 'remember', 901, null, null, dbA);
                        dbA.prepare(`
                            INSERT OR REPLACE INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen)
                            VALUES ('g_r11_zts_nug', NULL, 'keep-me', 'user', '[1,0,0,0]', '2032-03-01T00:00:01.000000Z', 0, -1)
                        `).run();
                        dbA.prepare(`
                            INSERT OR REPLACE INTO ide_agent_nugget_tombstones (key, project, deleted_at, op_gen)
                            VALUES ('g_r11_zts_tomb', NULL, '2032-03-01T00:00:01.000000Z', -1)
                        `).run();
                        const ztsRes = await pushProjectMemory('proj_r11_a', dbA, makeStorePool(new Map()));
                        assert.ok(ztsRes.conflicts?.some((c) => c.key === 'g_r11_zts_nug' && c.reason === 'provisional_order_ambiguous'));
                        assert.ok(ztsRes.conflicts?.some((c) => c.key === 'g_r11_zts_tomb' && c.reason === 'provisional_order_ambiguous'));
                        assert.ok(dbA.prepare(`SELECT 1 FROM ide_agent_nuggets WHERE key = 'g_r11_zts_nug' AND project IS NULL`).get(), 'Unorderable provisional nugget must be preserved');
                        assert.ok(dbA.prepare(`SELECT 1 FROM ide_agent_nugget_tombstones WHERE key = 'g_r11_zts_tomb' AND project IS NULL`).get(), 'Unorderable provisional tombstone must be preserved');
                    }

                    void nextGlobalNuggetOpTs;
                }

                // R12-L2 Regressions (Astra F1-F6; Carbon P1-1..3)
                {
                    const r12Root = path.join(tmpDir, 'r12_projects');
                    const p12A = path.join(r12Root, 'proj_r12_a');
                    const p12B = path.join(r12Root, 'proj_r12_b');
                    fs.mkdirSync(p12A, { recursive: true });
                    fs.mkdirSync(p12B, { recursive: true });
                    process.env.KRUSCH_PROJECTS_DIR = r12Root;
                    delete process.env.SQLITE_PATH;
                    delete process.env.KRUSCH_GLOBAL_STATE_PATH;
                    setStorageMode('postgres');
                    closeAllDatabases();

                    const { recordGlobalNuggetAckOpWithStatus } = await import('../src/sqlite-engine.js');
                    const { nuggetList, nuggetNudges } = await import('../src/nuggets-engine.js');

                    // 1. [Astra F1 & Carbon P1-3] Provisional merge preserves higher baseline on equal or older ts
                    {
                        const migRoot12 = path.join(tmpDir, 'r12_mig_base');
                        fs.mkdirSync(path.join(migRoot12, 'proj_r12_m1'), { recursive: true });
                        const leg12Path = path.join(migRoot12, '.krusch-global-nuggets.db');
                        const leg12 = new DatabaseSync(leg12Path);
                        leg12.exec(`
                            CREATE TABLE ide_agent_global_nugget_meta (id INTEGER PRIMARY KEY CHECK (id = 1), last_op_gen INTEGER NOT NULL DEFAULT 0, last_op_ts_ms INTEGER NOT NULL DEFAULT 0);
                            CREATE TABLE ide_agent_global_nugget_ops (key TEXT PRIMARY KEY, op TEXT NOT NULL, op_gen INTEGER NOT NULL, op_ts TEXT, remote_updated_at TEXT, provisional INTEGER NOT NULL DEFAULT 0);
                            CREATE TABLE ide_agent_global_nugget_legacy (key TEXT PRIMARY KEY, remote_updated_at TEXT NOT NULL);
                        `);
                        leg12.prepare(`INSERT INTO ide_agent_global_nugget_meta VALUES (1, 500, 0)`).run();
                        leg12.prepare(`INSERT INTO ide_agent_global_nugget_ops VALUES ('g_r12_eq_base', 'forget', 30, '2035-08-01T00:00:01.000000Z', NULL, 1)`).run();
                        leg12.prepare(`INSERT INTO ide_agent_global_nugget_ops VALUES ('g_r12_old_base', 'remember', 500, '2035-08-01T00:00:01.000000Z', '2035-08-01T00:00:01.000000Z', 1)`).run();
                        leg12.close();

                        process.env.KRUSCH_PROJECTS_DIR = migRoot12;
                        process.env.SQLITE_PATH = path.join(tmpDir, 'r12_mig_shared.db');
                        closeAllDatabases();
                        const sDb = await getProjectDb('proj_r12_m1', { hydrate: false });
                        sDb.exec(`CREATE TABLE IF NOT EXISTS ide_agent_global_nugget_ops (key TEXT PRIMARY KEY, op TEXT NOT NULL, op_gen INTEGER NOT NULL, op_ts TEXT, remote_updated_at TEXT, provisional INTEGER NOT NULL DEFAULT 0);`);
                        sDb.prepare(`INSERT OR REPLACE INTO ide_agent_global_nugget_ops VALUES ('g_r12_eq_base', 'forget', 10, '2035-08-01T00:00:01.000000Z', NULL, 1)`).run();
                        sDb.prepare(`INSERT OR REPLACE INTO ide_agent_global_nugget_ops VALUES ('g_r12_old_base', 'remember', -1, '2035-08-01T00:00:02.000000Z', '2035-08-01T00:00:02.000000Z', 1)`).run();
                        assert.strictEqual(inspectGlobalNuggetLedger(sDb).legacyImportOk, true);
                        assert.strictEqual(getGlobalNuggetAckOp('g_r12_eq_base', sDb)?.gen, 30, 'Equal-ts provisional merge must keep higher baseline 30');
                        assert.strictEqual(getGlobalNuggetAckOp('g_r12_old_base', sDb)?.gen, 500, 'Older-ts provisional merge must keep higher baseline 500');

                        // Push stale dirty gen 20 at T+2s -> rejected by baseline 30
                        sDb.prepare(`
                            INSERT OR REPLACE INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen)
                            VALUES ('g_r12_eq_base', NULL, 'stale-20', 'user', '[1,0,0,0]', '2035-08-01T00:00:02.000000Z', 0, 20)
                        `).run();
                        const st12 = new Map();
                        await pushProjectMemory('proj_r12_m1', sDb, makeStorePool(st12));
                        assert.strictEqual(st12.has('g_r12_eq_base'), false);

                        // Stale gen 400 at T+3s must NOT overwrite provisional remember baseline 500
                        const stale400 = recordGlobalNuggetAckOpWithStatus('g_r12_old_base', 'forget', 400, '2035-08-01T00:00:03.000000Z', null, sDb);
                        assert.strictEqual(stale400.superseded, true);
                        assert.strictEqual(getGlobalNuggetAckOp('g_r12_old_base', sDb)?.gen, 500);
                    }

                    // 2. [Astra F2] Missing/null or epoch-0 local provisional timestamps never mutate PG or get silently dropped
                    {
                        process.env.KRUSCH_PROJECTS_DIR = r12Root;
                        delete process.env.SQLITE_PATH;
                        delete process.env.KRUSCH_GLOBAL_STATE_PATH;
                        closeAllDatabases();
                        const dbA = await getProjectDb('proj_r12_a', { hydrate: false });
                        const f2Store = new Map([
                            ['g_r12_null_tomb', { value: 'keep-pg', updatedAt: '2035-08-01T00:00:05.000000Z' }],
                            ['g_r12_null_nug', { value: 'keep-pg', updatedAt: '2035-08-01T00:00:05.000000Z' }]
                        ]);
                        dbA.prepare(`INSERT OR REPLACE INTO ide_agent_nugget_tombstones (key, project, deleted_at, op_gen) VALUES ('g_r12_null_tomb', NULL, NULL, -1)`).run();
                        dbA.prepare(`INSERT OR REPLACE INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen) VALUES ('g_r12_null_nug', NULL, 'bad-null', 'user', '[1,0,0,0]', NULL, 0, -1)`).run();
                        recordGlobalNuggetAckOpWithStatus('g_r12_ep0_tomb', 'remember', 50, '2035-08-01T00:00:05.000000Z', '2035-08-01T00:00:05.000000Z', dbA);
                        recordGlobalNuggetAckOpWithStatus('g_r12_ep0_nug', 'remember', 51, '2035-08-01T00:00:05.000000Z', '2035-08-01T00:00:05.000000Z', dbA);
                        dbA.prepare(`INSERT OR REPLACE INTO ide_agent_nugget_tombstones (key, project, deleted_at, op_gen) VALUES ('g_r12_ep0_tomb', NULL, '1970-01-01T00:00:00.000Z', -1)`).run();
                        dbA.prepare(`INSERT OR REPLACE INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen) VALUES ('g_r12_ep0_nug', NULL, 'ep0-val', 'user', '[1,0,0,0]', '1970-01-01T00:00:00.000Z', 0, -1)`).run();
                        const f2Res = await pushProjectMemory('proj_r12_a', dbA, makeStorePool(f2Store));
                        for (const k of ['g_r12_null_tomb', 'g_r12_null_nug', 'g_r12_ep0_tomb', 'g_r12_ep0_nug']) {
                            assert.ok(f2Res.conflicts?.some((c) => c.key === k && c.reason === 'provisional_order_ambiguous'), `Expected ambiguous conflict for ${k}`);
                        }
                        assert.strictEqual(f2Store.get('g_r12_null_tomb')?.value, 'keep-pg');
                        assert.strictEqual(f2Store.get('g_r12_null_nug')?.value, 'keep-pg');
                        assert.ok(dbA.prepare(`SELECT 1 FROM ide_agent_nugget_tombstones WHERE key = 'g_r12_ep0_tomb' AND project IS NULL`).get());
                        assert.ok(dbA.prepare(`SELECT 1 FROM ide_agent_nuggets WHERE key = 'g_r12_ep0_nug' AND project IS NULL`).get());
                        dbA.exec(`DELETE FROM ide_agent_nugget_tombstones WHERE key LIKE 'g_r12_%'; DELETE FROM ide_agent_nuggets WHERE key LIKE 'g_r12_%';`);
                    }

                    // 3. [Astra F3] Interrupted post-commit recovery when gen === ack.gen
                    {
                        closeAllDatabases();
                        const dbA = await getProjectDb('proj_r12_a', { hydrate: false });
                        const tRec = '2035-08-05T00:00:01.000000Z';
                        const gRec1 = nextGlobalNuggetOpGen(dbA);
                        dbA.prepare(`
                            INSERT OR REPLACE INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen)
                            VALUES ('g_r12_rec_live', NULL, 'same-val', 'user', '[1,0,0,0]', ?, 0, ?)
                        `).run(tRec, gRec1);
                        recordGlobalNuggetAckOpWithStatus('g_r12_rec_live', 'remember', gRec1, tRec, tRec, dbA);
                        const recStore1 = new Map([['g_r12_rec_live', { value: 'same-val', updatedAt: tRec }]]);
                        await pushProjectMemory('proj_r12_a', dbA, makeStorePool(recStore1));
                        assert.strictEqual(Number(dbA.prepare(`SELECT pg_synced FROM ide_agent_nuggets WHERE key = 'g_r12_rec_live' AND project IS NULL`).get()?.pg_synced), 1, 'Matching acked revision must retire dirty flag to pg_synced=1');

                        // Remote deleted by independent host -> retry retires local row instead of reinserting
                        const gRec2 = nextGlobalNuggetOpGen(dbA);
                        dbA.prepare(`
                            INSERT OR REPLACE INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen)
                            VALUES ('g_r12_rec_gone', NULL, 'gone-val', 'user', '[1,0,0,0]', ?, 0, ?)
                        `).run(tRec, gRec2);
                        recordGlobalNuggetAckOpWithStatus('g_r12_rec_gone', 'remember', gRec2, tRec, tRec, dbA);
                        const recStore2 = new Map();
                        await pushProjectMemory('proj_r12_a', dbA, makeStorePool(recStore2));
                        assert.strictEqual(recStore2.has('g_r12_rec_gone'), false, 'Deleted acked revision must NOT be reinserted');
                        assert.strictEqual(dbA.prepare(`SELECT 1 FROM ide_agent_nuggets WHERE key = 'g_r12_rec_gone' AND project IS NULL`).get(), undefined, 'Local dirty row for deleted acked revision must be removed');
                    }

                    // 4. [Astra F4] In-place legacy schema upgrade interprets op_gen < 0 as provisional
                    {
                        const inpPath = path.join(tmpDir, 'r12_inplace_ledger.db');
                        const inpDb = new DatabaseSync(inpPath);
                        inpDb.exec(`
                            CREATE TABLE ide_agent_global_nugget_meta (id INTEGER PRIMARY KEY CHECK (id = 1), last_op_gen INTEGER NOT NULL DEFAULT 0, last_op_ts_ms INTEGER NOT NULL DEFAULT 0);
                            CREATE TABLE ide_agent_global_nugget_ops (key TEXT PRIMARY KEY, op TEXT NOT NULL, op_gen INTEGER NOT NULL, op_ts TEXT, remote_updated_at TEXT);
                            CREATE TABLE ide_agent_global_nugget_legacy (key TEXT PRIMARY KEY, remote_updated_at TEXT NOT NULL);
                        `);
                        inpDb.prepare(`INSERT INTO ide_agent_global_nugget_ops VALUES ('g_r12_inplace', 'forget', -1, '2035-08-10T00:00:05.000000Z', NULL)`).run();
                        inpDb.close();
                        process.env.KRUSCH_GLOBAL_STATE_PATH = inpPath;
                        closeAllDatabases();
                        const ackInp = getGlobalNuggetAckOp('g_r12_inplace');
                        assert.strictEqual(ackInp?.op, 'forget', 'In-place upgraded ledger must surface op_gen < 0 forget');
                        assert.strictEqual(ackInp?.provisional, true);
                        delete process.env.KRUSCH_GLOBAL_STATE_PATH;
                        closeAllDatabases();
                    }

                    // 5. [Astra F5 & Carbon P1-1] !hadInitialLocalSnapshot preserves newer provisional (-1) tombstone on reopen
                    {
                        const snapRoot = path.join(tmpDir, 'r12_nosnap_projects');
                        const snapProj = path.join(snapRoot, 'proj_r12_ns');
                        const snapAgent = path.join(snapProj, '.agent');
                        fs.mkdirSync(snapAgent, { recursive: true });
                        process.env.KRUSCH_PROJECTS_DIR = snapRoot;
                        delete process.env.SQLITE_PATH;
                        delete process.env.KRUSCH_GLOBAL_STATE_PATH;
                        closeAllDatabases();
                        const prepDb = await getProjectDb('proj_r12_ns', { hydrate: false });
                        prepDb.exec(`DELETE FROM ide_agent_nugget_tombstones; DELETE FROM ide_agent_nuggets;`);
                        closeAllDatabases();
                        const realAgent = path.join(snapProj, '.agent_real');
                        fs.renameSync(snapAgent, realAgent);
                        fs.writeFileSync(snapAgent, 'block-open');
                        const nsStore = new Map();
                        const nsPool = {
                            connect: async () => ({
                                release() {},
                                query: async (sql, params = []) => {
                                    if (sql.includes('INSERT INTO ide_agent_nuggets')) {
                                        // Restore .agent and inject provisional forget tombstone during PG await
                                        fs.unlinkSync(snapAgent);
                                        fs.renameSync(realAgent, snapAgent);
                                        const inj = new DatabaseSync(path.join(snapAgent, 'context.db'));
                                        inj.prepare(`
                                            INSERT OR REPLACE INTO ide_agent_nugget_tombstones (key, project, deleted_at, op_gen)
                                            VALUES (?, NULL, ?, -1)
                                        `).run(params[1], new Date(Date.now() + 60000).toISOString());
                                        inj.close();
                                        nsStore.set(params[1], { value: params[2], updatedAt: new Date().toISOString() });
                                        return { rows: [{ id: 1, updated_at: new Date(), updated_at_text: new Date().toISOString() }], rowCount: 1 };
                                    }
                                    return { rows: [], rowCount: 0 };
                                }
                            })
                        };
                        try {
                            await nuggetRemember({ key: 'g_r12_ns_race', value: 'stale-val', kind: 'user', project: 'proj_r12_ns', _embedding: [1, 0, 0, 0], _pool: nsPool });
                        } finally {
                            if (fs.existsSync(realAgent)) {
                                try { fs.unlinkSync(snapAgent); } catch {}
                                fs.renameSync(realAgent, snapAgent);
                            }
                        }
                        const reopenedNs = await getProjectDb('proj_r12_ns', { hydrate: false });
                        assert.ok(reopenedNs.prepare(`SELECT 1 FROM ide_agent_nugget_tombstones WHERE key = 'g_r12_ns_race' AND project IS NULL`).get(), 'Provisional -1 tombstone must survive reopen without initial snapshot');
                        assert.strictEqual(reopenedNs.prepare(`SELECT 1 FROM ide_agent_nuggets WHERE key = 'g_r12_ns_race' AND project IS NULL`).get(), undefined, 'Stale cache write must be suppressed when provisional tombstone arrived');
                    }

                    // 6. [Astra F6] Superseded direct remember cleans pre-existing dirty gen 20 row (while keeping newer gen 23)
                    {
                        process.env.KRUSCH_PROJECTS_DIR = r12Root;
                        delete process.env.SQLITE_PATH;
                        delete process.env.KRUSCH_GLOBAL_STATE_PATH;
                        closeAllDatabases();
                        const dbA = await getProjectDb('proj_r12_a', { hydrate: false });
                        const kF6 = 'g_r12_f6_dirty';
                        const gBase = nextGlobalNuggetOpGen(dbA);
                        dbA.prepare(`
                            INSERT OR REPLACE INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen)
                            VALUES (?, NULL, 'old-dirty-secret', 'user', '[1,0,0,0]', '2035-08-20T00:00:01.000000Z', 0, ?)
                        `).run(kF6, gBase);
                        const f6Store = new Map();
                        const f6Pool = makeStorePool(f6Store, {
                            onWrite: (k) => {
                                if (k === kF6) {
                                    const winGen = nextGlobalNuggetOpGen(dbA) + 100;
                                    recordGlobalNuggetAckOpWithStatus(kF6, 'forget', winGen, '2035-08-20T00:00:10.000000Z', null, dbA);
                                    f6Store.delete(kF6);
                                }
                            }
                        });
                        const remF6 = await nuggetRemember({ key: kF6, value: 'mid-val', kind: 'user', active_project: 'proj_r12_a', _embedding: [1, 0, 0, 0], _pool: f6Pool });
                        assert.ok(remF6.content[0].text.includes('global_ledger_ack_superseded'), `Got: ${remF6.content[0].text}`);
                        assert.strictEqual(dbA.prepare(`SELECT 1 FROM ide_agent_nuggets WHERE key = ? AND project IS NULL`).get(kF6), undefined, 'Pre-existing superseded dirty row must be cleaned');
                        const lF6 = await nuggetList({ project: 'proj_r12_a', _pool: makeStorePool(new Map()) });
                        assert.ok(!lF6.content[0].text.includes(kF6));
                        const nF6 = await nuggetNudges({ query: 'old-dirty-secret', project: 'proj_r12_a', _pool: makeStorePool(new Map()), _embedding: [1, 0, 0, 0] });
                        assert.ok(!JSON.stringify(nF6).includes(kF6));

                        // Control: newer concurrent dirty row (winGen + 10 > winning forget winGen) is preserved
                        const kF6Keep = 'g_r12_f6_keep';
                        const f6KeepPool = makeStorePool(new Map(), {
                            onWrite: (k) => {
                                if (k === kF6Keep) {
                                    const winGen = nextGlobalNuggetOpGen(dbA) + 100;
                                    recordGlobalNuggetAckOpWithStatus(kF6Keep, 'forget', winGen, '2035-08-20T00:00:10.000000Z', null, dbA);
                                    dbA.prepare(`
                                        INSERT OR REPLACE INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen)
                                        VALUES (?, NULL, 'newer-dirty', 'user', '[1,0,0,0]', '2035-08-20T00:00:20.000000Z', 0, ?)
                                    `).run(kF6Keep, winGen + 10);
                                }
                            }
                        });
                        await nuggetRemember({ key: kF6Keep, value: 'mid-val', kind: 'user', active_project: 'proj_r12_a', _embedding: [1, 0, 0, 0], _pool: f6KeepPool });
                        assert.strictEqual(dbA.prepare(`SELECT value FROM ide_agent_nuggets WHERE key = ? AND project IS NULL`).get(kF6Keep)?.value, 'newer-dirty', 'Newer concurrent dirty row must be preserved');
                    }

                    // 7. [Carbon P1-2] recordPendingGlobalNuggetAck refuses to overwrite baseline positive op_gen with -1
                    {
                        closeAllDatabases();
                        const dbA = await getProjectDb('proj_r12_a', { hydrate: false });
                        const t1 = '2035-08-25T00:00:01.000000Z';
                        const t2 = '2035-08-25T00:00:02.000000Z';
                        const p1 = recordPendingGlobalNuggetAck('g_r12_base_pend', 'remember', 100, t1, t1, dbA);
                        const p2 = recordPendingGlobalNuggetAck('g_r12_base_pend', 'forget', PROVISIONAL_GLOBAL_OP_GEN, t2, null, dbA);
                        assert.strictEqual(p1.savedToDb, true);
                        assert.strictEqual(p2.savedToDb, false);
                        assert.strictEqual(Number(dbA.prepare(`SELECT op_gen FROM ide_agent_global_nugget_pending_acks WHERE key = 'g_r12_base_pend'`).get()?.op_gen), 100);
                        dbA.prepare(`DELETE FROM ide_agent_global_nugget_pending_acks WHERE key = 'g_r12_base_pend'`).run();
                    }
                }

                // R13-L2 Regressions (Astra F1-F4)
                {
                    const { recordGlobalNuggetAckOpWithStatus } = await import('../src/sqlite-engine.js');
                    const { nuggetList, nuggetNudges } = await import('../src/nuggets-engine.js');

                    // 1. [Astra F1] Cached durable ack (gen 10, T2) must NOT defeat imported provisional forget (gen 30, T1)
                    {
                        const f1Root = path.join(tmpDir, 'r13_f1_projects');
                        fs.mkdirSync(path.join(f1Root, 'proj_r13_f1'), { recursive: true });
                        const legF1Path = path.join(f1Root, '.krusch-global-nuggets.db');
                        const legF1 = new DatabaseSync(legF1Path);
                        legF1.exec(`
                            CREATE TABLE ide_agent_global_nugget_meta (id INTEGER PRIMARY KEY CHECK (id = 1), last_op_gen INTEGER NOT NULL DEFAULT 0, last_op_ts_ms INTEGER NOT NULL DEFAULT 0);
                            CREATE TABLE ide_agent_global_nugget_ops (key TEXT PRIMARY KEY, op TEXT NOT NULL, op_gen INTEGER NOT NULL, op_ts TEXT, remote_updated_at TEXT, provisional INTEGER NOT NULL DEFAULT 0);
                            CREATE TABLE ide_agent_global_nugget_legacy (key TEXT PRIMARY KEY, remote_updated_at TEXT NOT NULL);
                        `);
                        legF1.prepare(`INSERT INTO ide_agent_global_nugget_meta VALUES (1, 30, 0)`).run();
                        legF1.prepare(`INSERT INTO ide_agent_global_nugget_ops VALUES ('g_r13_f1', 'forget', 30, '2036-01-01T00:00:01.000000Z', NULL, 1)`).run();
                        legF1.close();

                        // First populate in-memory cache with durable remember (gen 10, T2) via a memory ledger or standalone db
                        const warmPath = path.join(tmpDir, 'r13_f1_warm.db');
                        process.env.KRUSCH_GLOBAL_STATE_PATH = warmPath;
                        delete process.env.SQLITE_PATH;
                        delete process.env.KRUSCH_PROJECTS_DIR;
                        closeAllDatabases();
                        const warmRes = recordGlobalNuggetAckOpWithStatus('g_r13_f1', 'remember', 10, '2036-01-01T00:00:02.000000Z', '2036-01-01T00:00:02.000000Z');
                        assert.strictEqual(warmRes.persisted, true);

                        // Switch to shared_db + legacy dir WITHOUT clearing in-memory cache via direct import
                        delete process.env.KRUSCH_GLOBAL_STATE_PATH;
                        process.env.KRUSCH_PROJECTS_DIR = f1Root;
                        process.env.SQLITE_PATH = path.join(tmpDir, 'r13_f1_shared.db');
                        const f1Db = await getProjectDb('proj_r13_f1', { hydrate: false });
                        f1Db.exec(`CREATE TABLE IF NOT EXISTS ide_agent_global_nugget_ops (key TEXT PRIMARY KEY, op TEXT NOT NULL, op_gen INTEGER NOT NULL, op_ts TEXT, remote_updated_at TEXT, provisional INTEGER NOT NULL DEFAULT 0);`);
                        f1Db.prepare(`INSERT OR REPLACE INTO ide_agent_global_nugget_ops VALUES ('g_r13_f1', 'remember', 10, '2036-01-01T00:00:02.000000Z', '2036-01-01T00:00:02.000000Z', 0)`).run();
                        assert.strictEqual(inspectGlobalNuggetLedger(f1Db).legacyImportOk, true);
                        const f1Ack = getGlobalNuggetAckOp('g_r13_f1', f1Db);
                        assert.strictEqual(f1Ack?.provisional, true);
                        assert.strictEqual(f1Ack?.op, 'forget');
                        assert.strictEqual(f1Ack?.gen, 30, 'Imported provisional forget baseline 30 must beat cached durable gen 10');

                        f1Db.prepare(`
                            INSERT OR REPLACE INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen)
                            VALUES ('g_r13_f1', NULL, 'stale-20', 'user', '[1,0,0,0]', '2036-01-01T00:00:04.000000Z', 0, 20)
                        `).run();
                        const f1Store = new Map();
                        await pushProjectMemory('proj_r13_f1', f1Db, makeStorePool(f1Store));
                        assert.strictEqual(f1Store.has('g_r13_f1'), false, 'Stale gen 20 must NOT resurrect forgotten key');
                        assert.strictEqual(f1Db.prepare(`SELECT 1 FROM ide_agent_nuggets WHERE key = 'g_r13_f1' AND project IS NULL`).get(), undefined);
                    }

                    // 2. [Astra F2] Reverse merge (existing provisional -1 @ T3 + incoming durable gen 30 @ T1) raises baseline to 30 & propagates superseded
                    {
                        const f2Root = path.join(tmpDir, 'r13_f2_projects');
                        fs.mkdirSync(path.join(f2Root, 'proj_r13_f2'), { recursive: true });
                        const legF2Path = path.join(f2Root, '.krusch-global-nuggets.db');
                        const legF2 = new DatabaseSync(legF2Path);
                        legF2.exec(`
                            CREATE TABLE ide_agent_global_nugget_meta (id INTEGER PRIMARY KEY CHECK (id = 1), last_op_gen INTEGER NOT NULL DEFAULT 0, last_op_ts_ms INTEGER NOT NULL DEFAULT 0);
                            CREATE TABLE ide_agent_global_nugget_ops (key TEXT PRIMARY KEY, op TEXT NOT NULL, op_gen INTEGER NOT NULL, op_ts TEXT, remote_updated_at TEXT, provisional INTEGER NOT NULL DEFAULT 0);
                            CREATE TABLE ide_agent_global_nugget_legacy (key TEXT PRIMARY KEY, remote_updated_at TEXT NOT NULL);
                        `);
                        legF2.prepare(`INSERT INTO ide_agent_global_nugget_meta VALUES (1, 30, 0)`).run();
                        legF2.prepare(`INSERT INTO ide_agent_global_nugget_ops VALUES ('g_r13_f2', 'forget', 30, '2036-02-01T00:00:01.000000Z', NULL, 0)`).run();
                        legF2.close();

                        delete process.env.KRUSCH_GLOBAL_STATE_PATH;
                        process.env.KRUSCH_PROJECTS_DIR = f2Root;
                        process.env.SQLITE_PATH = path.join(tmpDir, 'r13_f2_shared.db');
                        closeAllDatabases();
                        const f2Db = await getProjectDb('proj_r13_f2', { hydrate: false });
                        f2Db.exec(`CREATE TABLE IF NOT EXISTS ide_agent_global_nugget_ops (key TEXT PRIMARY KEY, op TEXT NOT NULL, op_gen INTEGER NOT NULL, op_ts TEXT, remote_updated_at TEXT, provisional INTEGER NOT NULL DEFAULT 0);`);
                        f2Db.prepare(`INSERT OR REPLACE INTO ide_agent_global_nugget_ops VALUES ('g_r13_f2', 'forget', -1, '2036-02-01T00:00:03.000000Z', NULL, 1)`).run();
                        assert.strictEqual(inspectGlobalNuggetLedger(f2Db).legacyImportOk, true);
                        const f2Ack = getGlobalNuggetAckOp('g_r13_f2', f2Db);
                        assert.strictEqual(f2Ack?.op, 'forget');
                        assert.strictEqual(f2Ack?.provisional, true);
                        assert.strictEqual(f2Ack?.gen, 30, 'Reverse merge must retain provisional forget while raising baseline to 30');

                        f2Db.prepare(`
                            INSERT OR REPLACE INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen)
                            VALUES ('g_r13_f2', NULL, 'skewed-20', 'user', '[1,0,0,0]', '2036-02-01T00:00:04.000000Z', 0, 20)
                        `).run();
                        const f2Store = new Map();
                        await pushProjectMemory('proj_r13_f2', f2Db, makeStorePool(f2Store));
                        assert.strictEqual(f2Store.has('g_r13_f2'), false, 'Clock-skewed gen 20 must NOT bypass baseline 30');

                        // Direct superseded durable remember (gen 35, T1) raises baseline to 35 AND returns superseded: true
                        const liftRes = recordGlobalNuggetAckOpWithStatus('g_r13_f2', 'remember', 35, '2036-02-01T00:00:01.000000Z', '2036-02-01T00:00:01.000000Z', f2Db);
                        assert.strictEqual(liftRes.persisted, true);
                        assert.strictEqual(liftRes.superseded, true);
                        assert.strictEqual(liftRes.gen, 35);
                        assert.strictEqual(getGlobalNuggetAckOp('g_r13_f2', f2Db)?.op, 'forget');
                        assert.strictEqual(getGlobalNuggetAckOp('g_r13_f2', f2Db)?.provisional, true);
                    }

                    // 3. [Astra F3] Pending reconciliation preserves epoch-zero provisional pending ack and tombstone on empty ledger
                    {
                        const f3Root = path.join(tmpDir, 'r13_f3_projects');
                        fs.mkdirSync(path.join(f3Root, 'proj_r13_f3'), { recursive: true });
                        delete process.env.KRUSCH_GLOBAL_STATE_PATH;
                        delete process.env.SQLITE_PATH;
                        process.env.KRUSCH_PROJECTS_DIR = f3Root;
                        closeAllDatabases();
                        const f3Db = await getProjectDb('proj_r13_f3', { hydrate: false });
                        recordPendingGlobalNuggetAck('g_r13_f3_ep0', 'forget', PROVISIONAL_GLOBAL_OP_GEN, '1970-01-01T00:00:00.000Z', null, f3Db);
                        f3Db.prepare(`
                            INSERT OR REPLACE INTO ide_agent_nugget_tombstones (key, project, deleted_at, op_gen)
                            VALUES ('g_r13_f3_ep0', NULL, '1970-01-01T00:00:00.000Z', ?)
                        `).run(PROVISIONAL_GLOBAL_OP_GEN);
                        const f3Res = await pushProjectMemory('proj_r13_f3', f3Db, makeStorePool(new Map()));
                        assert.ok(f3Res.conflicts?.some((c) => c.key === 'g_r13_f3_ep0' && c.reason === 'provisional_order_ambiguous'), 'Expected provisional_order_ambiguous for epoch-0 pending forget');
                        assert.ok(f3Db.prepare(`SELECT 1 FROM ide_agent_global_nugget_pending_acks WHERE key = 'g_r13_f3_ep0'`).get(), 'Pending epoch-0 ack must be preserved');
                        assert.ok(f3Db.prepare(`SELECT 1 FROM ide_agent_nugget_tombstones WHERE key = 'g_r13_f3_ep0' AND project IS NULL`).get(), 'Local epoch-0 tombstone must be preserved');
                    }

                    // 4. [Astra F4] Provisional forget inheriting baseline G retires dirty durable row with op_gen === G
                    {
                        const f4Root = path.join(tmpDir, 'r13_f4_projects');
                        fs.mkdirSync(path.join(f4Root, 'proj_r13_f4'), { recursive: true });
                        delete process.env.KRUSCH_GLOBAL_STATE_PATH;
                        delete process.env.SQLITE_PATH;
                        process.env.KRUSCH_PROJECTS_DIR = f4Root;
                        closeAllDatabases();
                        const f4Db = await getProjectDb('proj_r13_f4', { hydrate: false });
                        const kF4 = 'g_r13_f4_eq';
                        const g20 = nextGlobalNuggetOpGen(f4Db);
                        const t1 = '2036-04-01T00:00:01.000000Z';
                        const t3 = '2036-04-01T00:00:03.000000Z';
                        f4Db.prepare(`
                            INSERT OR REPLACE INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen)
                            VALUES (?, NULL, 'dirty-baseline-secret', 'user', '[1,0,0,0]', ?, 0, ?)
                        `).run(kF4, t1, g20);
                        recordGlobalNuggetAckOpWithStatus(kF4, 'remember', g20, t1, t1, f4Db);
                        const f4Pool = makeStorePool(new Map(), {
                            onWrite: (k) => {
                                if (k === kF4) {
                                    recordGlobalNuggetAckOpWithStatus(kF4, 'forget', PROVISIONAL_GLOBAL_OP_GEN, t3, null, f4Db);
                                }
                            }
                        });
                        const remF4 = await nuggetRemember({ key: kF4, value: 'mid-val', kind: 'user', active_project: 'proj_r13_f4', _embedding: [1, 0, 0, 0], _pool: f4Pool });
                        assert.ok(remF4.content[0].text.includes('global_ledger_ack_superseded'), `Got: ${remF4.content[0].text}`);
                        assert.strictEqual(f4Db.prepare(`SELECT 1 FROM ide_agent_nuggets WHERE key = ? AND project IS NULL`).get(kF4), undefined, 'Superseded dirty row at provisional baseline gen must be cleaned');
                        const lF4 = await nuggetList({ project: 'proj_r13_f4', _pool: makeStorePool(new Map()) });
                        assert.ok(!lF4.content[0].text.includes(kF4));
                        const nF4 = await nuggetNudges({ query: 'dirty-baseline-secret', project: 'proj_r13_f4', _pool: makeStorePool(new Map()), _embedding: [1, 0, 0, 0] });
                        assert.ok(!JSON.stringify(nF4).includes(kF4));

                        // Also verify pushProjectMemory retires a dirty row at op_gen === ack.gen cleanly with zero ambiguity or upsert
                        const kF4Push = 'g_r13_f4_push';
                        const gp = nextGlobalNuggetOpGen(f4Db);
                        f4Db.prepare(`
                            INSERT OR REPLACE INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen)
                            VALUES (?, NULL, 'dirty-eq-push', 'user', '[1,0,0,0]', ?, 0, ?)
                        `).run(kF4Push, t1, gp);
                        recordGlobalNuggetAckOpWithStatus(kF4Push, 'remember', gp, t1, t1, f4Db);
                        recordGlobalNuggetAckOpWithStatus(kF4Push, 'forget', PROVISIONAL_GLOBAL_OP_GEN, t3, null, f4Db);
                        const f4PushStore = new Map();
                        const f4PushRes = await pushProjectMemory('proj_r13_f4', f4Db, makeStorePool(f4PushStore));
                        assert.strictEqual(f4PushStore.has(kF4Push), false);
                        assert.ok(!f4PushRes.conflicts?.some((c) => c.key === kF4Push), `Unexpected conflict: ${JSON.stringify(f4PushRes.conflicts)}`);
                        assert.strictEqual(f4Db.prepare(`SELECT 1 FROM ide_agent_nuggets WHERE key = ? AND project IS NULL`).get(kF4Push), undefined);
                    }
                }

                // R14-L2 Regressions (Astra P1-1 & P1-2)
                {
                    const { recordGlobalNuggetAckOpWithStatus } = await import('../src/sqlite-engine.js');

                    // 1. [Astra P1-1] Outer transaction rollback (nested withTransaction AND raw BEGIN/ROLLBACK) must not publish imported acks or mark migration done
                    for (const mode of ['nested_tx', 'external_tx']) {
                        const r14Root = path.join(tmpDir, `r14_p1_${mode}_projects`);
                        fs.mkdirSync(path.join(r14Root, 'proj_r14_p1'), { recursive: true });
                        const leg14Path = path.join(r14Root, '.krusch-global-nuggets.db');
                        const leg14 = new DatabaseSync(leg14Path);
                        leg14.exec(`
                            CREATE TABLE ide_agent_global_nugget_meta (id INTEGER PRIMARY KEY CHECK (id = 1), last_op_gen INTEGER NOT NULL DEFAULT 0, last_op_ts_ms INTEGER NOT NULL DEFAULT 0);
                            CREATE TABLE ide_agent_global_nugget_ops (key TEXT PRIMARY KEY, op TEXT NOT NULL, op_gen INTEGER NOT NULL, op_ts TEXT, remote_updated_at TEXT, provisional INTEGER NOT NULL DEFAULT 0);
                            CREATE TABLE ide_agent_global_nugget_legacy (key TEXT PRIMARY KEY, remote_updated_at TEXT NOT NULL);
                        `);
                        leg14.prepare(`INSERT INTO ide_agent_global_nugget_meta VALUES (1, 30, 0)`).run();
                        leg14.prepare(`INSERT INTO ide_agent_global_nugget_ops VALUES ('g_r14_p1', 'forget', -1, '2037-01-01T00:00:05.000000Z', NULL, 1)`).run();
                        leg14.close();

                        delete process.env.KRUSCH_GLOBAL_STATE_PATH;
                        process.env.KRUSCH_PROJECTS_DIR = r14Root;
                        process.env.SQLITE_PATH = path.join(tmpDir, `r14_p1_${mode}_shared.db`);
                        closeAllDatabases();
                        const db14 = await getProjectDb('proj_r14_p1', { hydrate: false });
                        db14.exec(`CREATE TABLE IF NOT EXISTS ide_agent_global_nugget_ops (key TEXT PRIMARY KEY, op TEXT NOT NULL, op_gen INTEGER NOT NULL, op_ts TEXT, remote_updated_at TEXT, provisional INTEGER NOT NULL DEFAULT 0);`);
                        db14.prepare(`INSERT OR REPLACE INTO ide_agent_global_nugget_ops VALUES ('g_r14_p1', 'remember', 10, '2037-01-01T00:00:01.000000Z', '2037-01-01T00:00:01.000000Z', 0)`).run();
                        db14.prepare(`
                            INSERT OR REPLACE INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen)
                            VALUES ('g_r14_p1', NULL, 'dirty-20', 'user', '[1,0,0,0]', '2037-01-01T00:00:02.000000Z', 0, 20)
                        `).run();

                        if (mode === 'nested_tx') {
                            assert.throws(() => {
                                withTransaction(db14, () => {
                                    db14.prepare(`UPDATE ide_agent_global_nugget_ops SET op_gen = 30 WHERE key = 'g_r14_p1'`).run();
                                    inspectGlobalNuggetLedger(db14);
                                    throw new Error('rollback outer');
                                });
                            }, /rollback outer/);
                        } else {
                            db14.exec('BEGIN');
                            db14.prepare(`UPDATE ide_agent_global_nugget_ops SET op_gen = 30 WHERE key = 'g_r14_p1'`).run();
                            inspectGlobalNuggetLedger(db14);
                            db14.exec('ROLLBACK');
                        }

                        // Verify SQLite stayed at gen 10, cache was NOT poisoned with forget30, and pushProjectMemory sends dirty gen 20
                        const diskRow = db14.prepare(`SELECT op, op_gen, provisional FROM ide_agent_global_nugget_ops WHERE key = 'g_r14_p1'`).get();
                        assert.strictEqual(Number(diskRow?.op_gen), 10, `${mode}: disk baseline must roll back to 10`);
                        assert.strictEqual(diskRow?.op, 'remember');
                        fs.unlinkSync(leg14Path);
                        const ackAfter = getGlobalNuggetAckOp('g_r14_p1', db14);
                        assert.strictEqual(ackAfter?.op, 'remember', `${mode}: cache must not retain rolled-back forget`);
                        assert.strictEqual(ackAfter?.gen, 10, `${mode}: cache must not retain rolled-back gen 30`);
                        const store14 = new Map();
                        const push14 = await pushProjectMemory('proj_r14_p1', db14, makeStorePool(store14));
                        assert.strictEqual(push14.pushedCount, 1, `${mode}: dirty gen 20 must be pushed`);
                        assert.strictEqual(store14.get('g_r14_p1')?.value, 'dirty-20');
                    }

                    // 2. [Astra P1-2] Equal-baseline & higher-baseline provisional import with null or epoch-0 timestamp fails closed
                    for (const [label, badTs] of [['null', null], ['epoch0', '1970-01-01T00:00:00.000Z']]) {
                        const r14bRoot = path.join(tmpDir, `r14_p2_${label}_projects`);
                        fs.mkdirSync(path.join(r14bRoot, 'proj_r14_p2'), { recursive: true });
                        const leg14bPath = path.join(r14bRoot, '.krusch-global-nuggets.db');
                        const leg14b = new DatabaseSync(leg14bPath);
                        leg14b.exec(`
                            CREATE TABLE ide_agent_global_nugget_meta (id INTEGER PRIMARY KEY CHECK (id = 1), last_op_gen INTEGER NOT NULL DEFAULT 0, last_op_ts_ms INTEGER NOT NULL DEFAULT 0);
                            CREATE TABLE ide_agent_global_nugget_ops (key TEXT PRIMARY KEY, op TEXT NOT NULL, op_gen INTEGER NOT NULL, op_ts TEXT, remote_updated_at TEXT, provisional INTEGER NOT NULL DEFAULT 0);
                            CREATE TABLE ide_agent_global_nugget_legacy (key TEXT PRIMARY KEY, remote_updated_at TEXT NOT NULL);
                        `);
                        leg14b.prepare(`INSERT INTO ide_agent_global_nugget_meta VALUES (1, 30, 0)`).run();
                        leg14b.prepare(`INSERT INTO ide_agent_global_nugget_ops VALUES ('g_r14_p2', 'remember', 30, ?, NULL, 1)`).run(badTs);
                        leg14b.close();

                        delete process.env.KRUSCH_GLOBAL_STATE_PATH;
                        process.env.KRUSCH_PROJECTS_DIR = r14bRoot;
                        process.env.SQLITE_PATH = path.join(tmpDir, `r14_p2_${label}_shared.db`);
                        closeAllDatabases();
                        const db14b = await getProjectDb('proj_r14_p2', { hydrate: false });
                        db14b.exec(`CREATE TABLE IF NOT EXISTS ide_agent_global_nugget_ops (key TEXT PRIMARY KEY, op TEXT NOT NULL, op_gen INTEGER NOT NULL, op_ts TEXT, remote_updated_at TEXT, provisional INTEGER NOT NULL DEFAULT 0);`);
                        db14b.prepare(`INSERT OR REPLACE INTO ide_agent_global_nugget_ops VALUES ('g_r14_p2', 'forget', 30, '2037-02-01T00:00:01.000000Z', NULL, 0)`).run();
                        assert.strictEqual(inspectGlobalNuggetLedger(db14b).legacyImportOk, false, `${label}: invalid provisional import must fail closed`);
                        const kept = db14b.prepare(`SELECT op, op_gen, provisional FROM ide_agent_global_nugget_ops WHERE key = 'g_r14_p2'`).get();
                        assert.strictEqual(kept?.op, 'forget');
                        assert.strictEqual(Number(kept?.provisional), 0);
                        fs.unlinkSync(leg14bPath);
                        const r31 = recordGlobalNuggetAckOpWithStatus('g_r14_p2', 'remember', 31, '2037-02-01T00:00:02.000000Z', '2037-02-01T00:00:02.000000Z', db14b);
                        const r32 = recordGlobalNuggetAckOpWithStatus('g_r14_p2', 'forget', 32, '2037-02-01T00:00:03.000000Z', null, db14b);
                        assert.strictEqual(r31.persisted, true, `${label}: durable gen 31 must succeed`);
                        assert.strictEqual(r32.persisted, true, `${label}: durable gen 32 must succeed`);
                    }

                    // Positive control: equal-baseline provisional import with valid timestamp still succeeds
                    {
                        const r14cRoot = path.join(tmpDir, 'r14_p2_valid_projects');
                        fs.mkdirSync(path.join(r14cRoot, 'proj_r14_p2v'), { recursive: true });
                        const leg14c = new DatabaseSync(path.join(r14cRoot, '.krusch-global-nuggets.db'));
                        leg14c.exec(`
                            CREATE TABLE ide_agent_global_nugget_meta (id INTEGER PRIMARY KEY CHECK (id = 1), last_op_gen INTEGER NOT NULL DEFAULT 0, last_op_ts_ms INTEGER NOT NULL DEFAULT 0);
                            CREATE TABLE ide_agent_global_nugget_ops (key TEXT PRIMARY KEY, op TEXT NOT NULL, op_gen INTEGER NOT NULL, op_ts TEXT, remote_updated_at TEXT, provisional INTEGER NOT NULL DEFAULT 0);
                            CREATE TABLE ide_agent_global_nugget_legacy (key TEXT PRIMARY KEY, remote_updated_at TEXT NOT NULL);
                        `);
                        leg14c.prepare(`INSERT INTO ide_agent_global_nugget_meta VALUES (1, 30, 0)`).run();
                        leg14c.prepare(`INSERT INTO ide_agent_global_nugget_ops VALUES ('g_r14_p2v', 'remember', 30, '2037-02-01T00:00:02.000000Z', '2037-02-01T00:00:02.000000Z', 1)`).run();
                        leg14c.close();

                        delete process.env.KRUSCH_GLOBAL_STATE_PATH;
                        process.env.KRUSCH_PROJECTS_DIR = r14cRoot;
                        process.env.SQLITE_PATH = path.join(tmpDir, 'r14_p2_valid_shared.db');
                        closeAllDatabases();
                        const db14c = await getProjectDb('proj_r14_p2v', { hydrate: false });
                        db14c.exec(`CREATE TABLE IF NOT EXISTS ide_agent_global_nugget_ops (key TEXT PRIMARY KEY, op TEXT NOT NULL, op_gen INTEGER NOT NULL, op_ts TEXT, remote_updated_at TEXT, provisional INTEGER NOT NULL DEFAULT 0);`);
                        db14c.prepare(`INSERT OR REPLACE INTO ide_agent_global_nugget_ops VALUES ('g_r14_p2v', 'forget', 30, '2037-02-01T00:00:01.000000Z', NULL, 0)`).run();
                        assert.strictEqual(inspectGlobalNuggetLedger(db14c).legacyImportOk, true);
                        const okAck = getGlobalNuggetAckOp('g_r14_p2v', db14c);
                        assert.strictEqual(okAck?.op, 'remember');
                        assert.strictEqual(okAck?.provisional, true);
                        assert.strictEqual(okAck?.gen, 30);
                    }
                }

                // R15-L2 Regressions (Astra P1-1, P1-2, P1-3)
                {
                    const { recordGlobalNuggetAckOpWithStatus, recordGlobalNuggetLegacyReplay, getGlobalNuggetLegacyReplay } = await import('../src/sqlite-engine.js');

                    for (const mode of ['with_tx', 'external_tx']) {
                        // 1. [Astra P1-1] Committed durable acks inside outer tx must NOT be defeated by prior provisional forget
                        const r15aRoot = path.join(tmpDir, `r15_p1_${mode}`);
                        fs.mkdirSync(path.join(r15aRoot, 'proj_r15_a'), { recursive: true });
                        delete process.env.KRUSCH_GLOBAL_STATE_PATH;
                        process.env.SQLITE_PATH = path.join(tmpDir, `r15_p1_${mode}_shared.db`);
                        process.env.KRUSCH_PROJECTS_DIR = r15aRoot;
                        closeAllDatabases();
                        const db15a = await getProjectDb('proj_r15_a', { hydrate: false });
                        recordGlobalNuggetAckOpWithStatus('g_r15_p1', 'forget', PROVISIONAL_GLOBAL_OP_GEN, '2038-01-01T00:00:05.000000Z', null, db15a);
                        const runTx = (fn) => {
                            if (mode === 'with_tx') {
                                withTransaction(db15a, fn);
                            } else {
                                db15a.exec('BEGIN');
                                try {
                                    fn();
                                    db15a.exec('COMMIT');
                                } catch (e) {
                                    try { db15a.exec('ROLLBACK'); } catch {}
                                    throw e;
                                }
                            }
                        };
                        runTx(() => {
                            recordGlobalNuggetAckOpWithStatus('g_r15_p1', 'remember', 11, '2038-01-01T00:00:06.000000Z', '2038-01-01T00:00:06.000000Z', db15a);
                            recordGlobalNuggetAckOpWithStatus('g_r15_p1', 'remember', 12, '2038-01-01T00:00:02.000000Z', '2038-01-01T00:00:02.000000Z', db15a);
                        });
                        const ack15 = getGlobalNuggetAckOp('g_r15_p1', db15a);
                        assert.strictEqual(ack15?.provisional, false, `${mode}: committed durable remember must win over stale provisional`);
                        assert.strictEqual(ack15?.op, 'remember');
                        assert.strictEqual(ack15?.gen, 12);
                        db15a.prepare(`
                            INSERT OR REPLACE INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen)
                            VALUES ('g_r15_p1', NULL, 'prov-val', 'user', '[1,0,0,0]', '2038-01-01T00:00:03.000000Z', 0, -1)
                        `).run();
                        const st15a = new Map();
                        const push15a = await pushProjectMemory('proj_r15_a', db15a, makeStorePool(st15a));
                        assert.strictEqual(push15a.pushedCount, 1, `${mode}: dirty provisional remember at T3 must be pushed`);
                        assert.strictEqual(st15a.get('g_r15_p1')?.value, 'prov-val');

                        // 2. [Astra P1-2] Committed durable forget inside outer tx clears legacy replay authorization; rollback preserves it
                        const legTs = '2038-02-01T00:00:01.000Z';
                        assert.strictEqual(recordGlobalNuggetLegacyReplay('g_r15_p2', legTs, db15a), true);
                        assert.throws(() => {
                            runTx(() => {
                                recordGlobalNuggetAckOpWithStatus('g_r15_p2', 'forget', 20, '2038-02-01T00:00:02.000000Z', null, db15a);
                                throw new Error('abort forget');
                            });
                        }, /abort forget/);
                        assert.strictEqual(getGlobalNuggetLegacyReplay('g_r15_p2', db15a), legTs, `${mode}: rolled-back forget must preserve legacy replay`);
                        runTx(() => {
                            recordGlobalNuggetAckOpWithStatus('g_r15_p2', 'forget', 20, '2038-02-01T00:00:02.000000Z', null, db15a);
                        });
                        assert.strictEqual(getGlobalNuggetLegacyReplay('g_r15_p2', db15a), null, `${mode}: committed forget must clear legacy replay`);
                        db15a.prepare(`
                            INSERT OR REPLACE INTO ide_agent_nugget_tombstones (key, project, deleted_at, op_gen)
                            VALUES ('g_r15_p2', NULL, '2038-02-01T00:00:01.000000Z', 25)
                        `).run();
                        const st15b = new Map([['g_r15_p2', { value: 'live-remote', updatedAt: legTs }]]);
                        const push15b = await pushProjectMemory('proj_r15_a', db15a, makeStorePool(st15b));
                        assert.ok(push15b.conflicts?.some((c) => c.key === 'g_r15_p2' && c.reason === 'tombstone_delete_unmatched_remote_present'), `${mode}: stale tombstone must not delete live remote`);
                        assert.strictEqual(st15b.get('g_r15_p2')?.value, 'live-remote');
                        db15a.prepare(`DELETE FROM ide_agent_nugget_tombstones WHERE key = 'g_r15_p2'`).run();

                        // 3. [Astra P1-3] Legacy import committed inside outer tx must NOT reimport on subsequent calls
                        const r15cRoot = path.join(tmpDir, `r15_p3_${mode}`);
                        fs.mkdirSync(path.join(r15cRoot, 'proj_r15_c'), { recursive: true });
                        const leg15c = new DatabaseSync(path.join(r15cRoot, '.krusch-global-nuggets.db'));
                        leg15c.exec(`
                            CREATE TABLE ide_agent_global_nugget_meta (id INTEGER PRIMARY KEY CHECK (id = 1), last_op_gen INTEGER NOT NULL DEFAULT 0, last_op_ts_ms INTEGER NOT NULL DEFAULT 0);
                            CREATE TABLE ide_agent_global_nugget_ops (key TEXT PRIMARY KEY, op TEXT NOT NULL, op_gen INTEGER NOT NULL, op_ts TEXT, remote_updated_at TEXT, provisional INTEGER NOT NULL DEFAULT 0);
                            CREATE TABLE ide_agent_global_nugget_legacy (key TEXT PRIMARY KEY, remote_updated_at TEXT NOT NULL);
                        `);
                        leg15c.prepare(`INSERT INTO ide_agent_global_nugget_meta VALUES (1, 10, 0)`).run();
                        leg15c.prepare(`INSERT INTO ide_agent_global_nugget_ops VALUES ('g_r15_p3', 'remember', 10, '2038-03-01T00:00:01.000000Z', '2038-03-01T00:00:01.000000Z', 0)`).run();
                        leg15c.prepare(`INSERT INTO ide_agent_global_nugget_ops VALUES ('g_r15_p3_prov', 'forget', -1, '2038-03-01T00:00:01.000000Z', NULL, 1)`).run();
                        leg15c.close();

                        delete process.env.KRUSCH_GLOBAL_STATE_PATH;
                        process.env.KRUSCH_PROJECTS_DIR = r15cRoot;
                        process.env.SQLITE_PATH = path.join(tmpDir, `r15_p3_${mode}_shared.db`);
                        closeAllDatabases();
                        const db15c = await getProjectDb('proj_r15_c', { hydrate: false });
                        const runTxC = (fn) => {
                            if (mode === 'with_tx') {
                                withTransaction(db15c, fn);
                            } else {
                                db15c.exec('BEGIN');
                                fn();
                                db15c.exec('COMMIT');
                            }
                        };
                        runTxC(() => {
                            assert.strictEqual(inspectGlobalNuggetLedger(db15c).legacyImportOk, true);
                        });
                        // Advance same-gen timestamp from T1 to T8 and supersede provisional op
                        recordGlobalNuggetAckOpWithStatus('g_r15_p3', 'remember', 10, '2038-03-01T00:00:08.000000Z', '2038-03-01T00:00:08.000000Z', db15c);
                        const ambSameTs = recordGlobalNuggetAckOpWithStatus('g_r15_p3_prov', 'remember', 15, '2038-03-01T00:00:01.000000Z', '2038-03-01T00:00:01.000000Z', db15c);
                        assert.strictEqual(ambSameTs.ambiguous, true);
                        const supRes = recordGlobalNuggetAckOpWithStatus('g_r15_p3_prov', 'remember', 15, '2038-03-01T00:00:05.000000Z', '2038-03-01T00:00:05.000000Z', db15c);
                        assert.strictEqual(supRes.persisted, true);
                        // Subsequent call MUST NOT reimport or overwrite T8 back to T1 or fail unrelated key writes
                        assert.strictEqual(inspectGlobalNuggetLedger(db15c).legacyImportOk, true);
                        assert.strictEqual(getGlobalNuggetAckOp('g_r15_p3', db15c)?.remoteUpdatedAt, '2038-03-01T00:00:08.000Z', `${mode}: must not overwrite committed T8 back to T1`);
                        assert.strictEqual(recordGlobalNuggetAckOpWithStatus('g_r15_other', 'remember', 20, '2038-03-01T00:00:09.000000Z', '2038-03-01T00:00:09.000000Z', db15c).persisted, true);
                    }
                }

                // R16-L2 Regressions (Astra P1-1: WAL-safe content-hashed legacy import pair_key)
                {
                    const { recordGlobalNuggetAckOpWithStatus } = await import('../src/sqlite-engine.js');
                    const r16Root = path.join(tmpDir, 'r16_wal_projects');
                    fs.mkdirSync(path.join(r16Root, 'proj_r16_wal'), { recursive: true });
                    const leg16Path = path.join(r16Root, '.krusch-global-nuggets.db');
                    const leg16 = new DatabaseSync(leg16Path);
                    leg16.exec(`
                        PRAGMA journal_mode = WAL;
                        PRAGMA wal_autocheckpoint = 0;
                        CREATE TABLE ide_agent_global_nugget_meta (id INTEGER PRIMARY KEY CHECK (id = 1), last_op_gen INTEGER NOT NULL DEFAULT 0, last_op_ts_ms INTEGER NOT NULL DEFAULT 0);
                        CREATE TABLE ide_agent_global_nugget_ops (key TEXT PRIMARY KEY, op TEXT NOT NULL, op_gen INTEGER NOT NULL, op_ts TEXT, remote_updated_at TEXT, provisional INTEGER NOT NULL DEFAULT 0);
                        CREATE TABLE ide_agent_global_nugget_legacy (key TEXT PRIMARY KEY, remote_updated_at TEXT NOT NULL);
                    `);
                    leg16.prepare(`INSERT INTO ide_agent_global_nugget_meta VALUES (1, 10, 0)`).run();
                    leg16.prepare(`INSERT INTO ide_agent_global_nugget_ops VALUES ('g_r16_wal', 'remember', 10, '2039-01-01T00:00:01.000000Z', '2039-01-01T00:00:01.000000Z', 0)`).run();
                    leg16.exec(`PRAGMA wal_checkpoint(FULL);`);
                    const origStat = fs.statSync(leg16Path);

                    delete process.env.KRUSCH_GLOBAL_STATE_PATH;
                    process.env.KRUSCH_PROJECTS_DIR = r16Root;
                    process.env.SQLITE_PATH = path.join(tmpDir, 'r16_wal_shared.db');
                    closeAllDatabases();
                    const db16 = await getProjectDb('proj_r16_wal', { hydrate: false });
                    assert.strictEqual(inspectGlobalNuggetLedger(db16).legacyImportOk, true);
                    assert.strictEqual(getGlobalNuggetAckOp('g_r16_wal', db16)?.op, 'remember');
                    assert.strictEqual(getGlobalNuggetAckOp('g_r16_wal', db16)?.gen, 10);

                    // Leave dirty remember(20) in sharedDb
                    db16.prepare(`
                        INSERT OR REPLACE INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen)
                        VALUES ('g_r16_wal', NULL, 'dirty-20', 'user', '[1,0,0,0]', '2039-01-01T00:00:02.000000Z', 0, 20)
                    `).run();

                    // Commit forget(30) into WAL without checkpointing main file, and force identical main-file stat
                    leg16.prepare(`UPDATE ide_agent_global_nugget_meta SET last_op_gen = 30 WHERE id = 1`).run();
                    leg16.prepare(`INSERT OR REPLACE INTO ide_agent_global_nugget_ops VALUES ('g_r16_wal', 'forget', 30, '2039-01-01T00:00:03.000000Z', NULL, 0)`).run();
                    const postStat = fs.statSync(leg16Path);
                    assert.strictEqual(postStat.size, origStat.size, 'Uncheckpointed WAL write should leave main DB file size unchanged');
                    fs.utimesSync(leg16Path, origStat.atime, origStat.mtime);

                    try {
                        // Fresh engine reopen must detect changed WAL content hash, import forget(30), and retire dirty remember(20)
                        closeAllDatabases();
                        const db16Reopen = await getProjectDb('proj_r16_wal', { hydrate: false });
                        assert.strictEqual(inspectGlobalNuggetLedger(db16Reopen).legacyImportOk, true);
                        const ack16 = getGlobalNuggetAckOp('g_r16_wal', db16Reopen);
                        assert.strictEqual(ack16?.op, 'forget', 'Fresh engine must import uncheckpointed WAL forget(30)');
                        assert.strictEqual(ack16?.gen, 30);
                        const st16 = new Map();
                        const push16 = await pushProjectMemory('proj_r16_wal', db16Reopen, makeStorePool(st16));
                        assert.strictEqual(push16.pushedCount, 0);
                        assert.strictEqual(st16.has('g_r16_wal'), false, 'Dirty remember(20) must NOT resurrect forgotten key');

                        // Unchanged-ledger suppression still holds across reopen after post-import same-gen timestamp advance (T3 -> T8)
                        recordGlobalNuggetAckOpWithStatus('g_r16_wal', 'forget', 30, '2039-01-01T00:00:08.000000Z', null, db16Reopen);
                        closeAllDatabases();
                        const db16Reopen2 = await getProjectDb('proj_r16_wal', { hydrate: false });
                        assert.strictEqual(inspectGlobalNuggetLedger(db16Reopen2).legacyImportOk, true);
                        assert.strictEqual(getGlobalNuggetAckOp('g_r16_wal', db16Reopen2)?.opTs, '2039-01-01T00:00:08.000Z', 'Unchanged ledger must not overwrite committed T8 back to T3');
                    } finally {
                        leg16.close();
                    }
                }

                // R17-L2 Regressions (Astra P1-1: monotonic same-gen timestamp coalescing on cross-revision stat-marker upgrade)
                {
                    const { recordGlobalNuggetAckOpWithStatus } = await import('../src/sqlite-engine.js');
                    const r17Root = path.join(tmpDir, 'r17_upgrade_projects');
                    fs.mkdirSync(path.join(r17Root, 'proj_r17_upg'), { recursive: true });
                    const leg17Path = path.join(r17Root, '.krusch-global-nuggets.db');
                    const leg17 = new DatabaseSync(leg17Path);
                    leg17.exec(`
                        CREATE TABLE ide_agent_global_nugget_meta (id INTEGER PRIMARY KEY CHECK (id = 1), last_op_gen INTEGER NOT NULL DEFAULT 0, last_op_ts_ms INTEGER NOT NULL DEFAULT 0);
                        CREATE TABLE ide_agent_global_nugget_ops (key TEXT PRIMARY KEY, op TEXT NOT NULL, op_gen INTEGER NOT NULL, op_ts TEXT, remote_updated_at TEXT, provisional INTEGER NOT NULL DEFAULT 0);
                        CREATE TABLE ide_agent_global_nugget_legacy (key TEXT PRIMARY KEY, remote_updated_at TEXT NOT NULL);
                    `);
                    leg17.prepare(`INSERT INTO ide_agent_global_nugget_meta VALUES (1, 30, 0)`).run();
                    leg17.prepare(`INSERT INTO ide_agent_global_nugget_ops VALUES ('g_r17_upg', 'forget', 30, '2039-02-01T00:00:03.000000Z', NULL, 0)`).run();
                    leg17.prepare(`INSERT INTO ide_agent_global_nugget_ops VALUES ('g_r17_rem_fgt', 'forget', 30, '2039-02-01T00:00:03.000000Z', NULL, 0)`).run();
                    leg17.close();
                    const leg17Stat = fs.statSync(leg17Path);
                    const leg17Canon = fs.realpathSync(leg17Path);

                    delete process.env.KRUSCH_GLOBAL_STATE_PATH;
                    process.env.KRUSCH_PROJECTS_DIR = r17Root;
                    const shared17Path = path.join(tmpDir, 'r17_upgrade_shared.db');
                    process.env.SQLITE_PATH = shared17Path;
                    closeAllDatabases();
                    const db17 = await getProjectDb('proj_r17_upg', { hydrate: false });
                    const target17Canon = fs.realpathSync(shared17Path);
                    // Seed pre-1718fb7 stat-based marker + committed forget(30, T8) + remember(30, T8) + dirty provisional remember(-1, T5)
                    db17.exec(`
                        CREATE TABLE IF NOT EXISTS ide_agent_global_nugget_imports (pair_key TEXT PRIMARY KEY, imported_at TEXT DEFAULT CURRENT_TIMESTAMP);
                        CREATE TABLE IF NOT EXISTS ide_agent_global_nugget_meta (id INTEGER PRIMARY KEY CHECK (id = 1), last_op_gen INTEGER NOT NULL DEFAULT 0, last_op_ts_ms INTEGER NOT NULL DEFAULT 0);
                        CREATE TABLE IF NOT EXISTS ide_agent_global_nugget_ops (key TEXT PRIMARY KEY, op TEXT NOT NULL, op_gen INTEGER NOT NULL, op_ts TEXT, remote_updated_at TEXT, provisional INTEGER NOT NULL DEFAULT 0);
                    `);
                    db17.prepare(`INSERT OR REPLACE INTO ide_agent_global_nugget_imports (pair_key) VALUES (?)`).run(`${target17Canon}::${leg17Canon}::${leg17Stat.mtimeMs}::${leg17Stat.size}`);
                    db17.prepare(`INSERT OR REPLACE INTO ide_agent_global_nugget_meta VALUES (1, 30, 0)`).run();
                    db17.prepare(`INSERT OR REPLACE INTO ide_agent_global_nugget_ops VALUES ('g_r17_upg', 'forget', 30, '2039-02-01T00:00:08.000Z', NULL, 0)`).run();
                    db17.prepare(`INSERT OR REPLACE INTO ide_agent_global_nugget_ops VALUES ('g_r17_rem_fgt', 'remember', 30, '2039-02-01T00:00:08.000Z', '2039-02-01T00:00:08.000Z', 0)`).run();
                    db17.prepare(`
                        INSERT OR REPLACE INTO ide_agent_nuggets (key, project, value, kind, embedding, updated_at, pg_synced, op_gen)
                        VALUES ('g_r17_upg', NULL, 'dirty-stale-t5', 'user', '[1,0,0,0]', '2039-02-01T00:00:05.000000Z', 0, -1)
                    `).run();

                    // Reopen to trigger one-time cross-revision import from stat-based marker to SHA-256 marker
                    closeAllDatabases();
                    const db17Reopen = await getProjectDb('proj_r17_upg', { hydrate: false });
                    assert.strictEqual(inspectGlobalNuggetLedger(db17Reopen).legacyImportOk, true);
                    const ack17 = getGlobalNuggetAckOp('g_r17_upg', db17Reopen);
                    assert.strictEqual(ack17?.op, 'forget');
                    assert.strictEqual(ack17?.gen, 30);
                    assert.strictEqual(ack17?.opTs, '2039-02-01T00:00:08.000Z', 'Cross-revision reimport must preserve newer committed T8 over legacy T3');
                    const st17 = new Map();
                    const push17 = await pushProjectMemory('proj_r17_upg', db17Reopen, makeStorePool(st17));
                    assert.strictEqual(push17.pushedCount, 0, 'Dirty provisional remember(-1, T5) must be retired and NOT pushed');
                    assert.strictEqual(st17.has('g_r17_upg'), false);

                    // Same-gen remember(30, T8) -> forget(30, T3) upgrades op to forget while keeping opTs === T8
                    const ack17Upgrade = getGlobalNuggetAckOp('g_r17_rem_fgt', db17Reopen);
                    assert.strictEqual(ack17Upgrade?.op, 'forget', 'Same-gen forget must override remember');
                    assert.strictEqual(ack17Upgrade?.opTs, '2039-02-01T00:00:08.000Z', 'Same-gen forget(T3) must preserve newer remember opTs(T8)');

                    // Forward advance T3 -> T8 still works
                    assert.strictEqual(recordGlobalNuggetAckOpWithStatus('g_r17_fwd', 'forget', 30, '2039-02-01T00:00:03.000000Z', null, db17Reopen).persisted, true);
                    assert.strictEqual(recordGlobalNuggetAckOpWithStatus('g_r17_fwd', 'forget', 30, '2039-02-01T00:00:08.000000Z', null, db17Reopen).persisted, true);
                    assert.strictEqual(getGlobalNuggetAckOp('g_r17_fwd', db17Reopen)?.opTs, '2039-02-01T00:00:08.000Z', 'Forward same-gen timestamp advance T3 -> T8 must still apply');
                }
            } finally {
                setStorageMode(prevMode);
                if (prevGlobalState === undefined) delete process.env.KRUSCH_GLOBAL_STATE_PATH;
                else process.env.KRUSCH_GLOBAL_STATE_PATH = prevGlobalState;
                if (prevSqlPath === undefined) delete process.env.SQLITE_PATH;
                else process.env.SQLITE_PATH = prevSqlPath;
                if (prevProjDir === undefined) delete process.env.KRUSCH_PROJECTS_DIR;
                else process.env.KRUSCH_PROJECTS_DIR = prevProjDir;
                closeAllDatabases();
            }
        }
    } finally {
        setStorageMode(prevMode);
        closeAllDatabases();
        if (prevPath === undefined) delete process.env.SQLITE_PATH;
        else process.env.SQLITE_PATH = prevPath;
        if (prevProjDir === undefined) delete process.env.KRUSCH_PROJECTS_DIR;
        else process.env.KRUSCH_PROJECTS_DIR = prevProjDir;
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
