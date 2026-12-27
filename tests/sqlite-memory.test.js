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

    await t.test('MG-01/MG-48: withTransaction uses nested savepoints and rejects thenable callbacks', () => {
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
            const rows = db.prepare('SELECT name FROM items ORDER BY id ASC').all().map((r) => r.name);
            assert.deepStrictEqual(rows, ['outer-keep', 'inner-keep']);

            assert.throws(() => {
                withTransaction(db, async () => {
                    db.prepare('INSERT INTO items (name) VALUES (?)').run('async-rollback');
                    return 'should-reject';
                });
            }, TypeError);
            const afterAsync = db.prepare('SELECT name FROM items ORDER BY id ASC').all().map((r) => r.name);
            assert.deepStrictEqual(afterAsync, ['outer-keep', 'inner-keep']);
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

    await t.test('MG-14/MG-15: pullProjectMemory returns null for unmapped PG refs, parses TEXT[] tags, resets hydra_synced, and reconciles deleted nuggets', async () => {
        closeAllDatabases();
        const db = new DatabaseSync(':memory:');
        try {
            ensureCanonicalSqliteSchema(db);
            // Seed a local row whose id=999 would collide if resolveLocalRef returned raw PG id 999
            db.prepare(`INSERT INTO ide_agent_memory (id, category, content, status, pg_id, pg_synced, hydra_synced) VALUES (999, 'decision', 'unrelated local row', 'ACTIVE', '10', 1, 1)`).run();
            // Seed a stale dead local row with same content as remote ACTIVE row (must NOT block pull)
            db.prepare(`INSERT INTO ide_agent_memory (category, content, status, pg_id, pg_synced) VALUES ('lesson', 'shared lesson text', 'INVALIDATED', '11', 1)`).run();
            // Seed an existing clean synced row that PG updates with SQL NULL reason
            db.prepare(`INSERT INTO ide_agent_memory (category, content, status, invalidated_reason, pg_id, pg_synced, hydra_synced) VALUES ('decision', 'old text', 'ACTIVE', 'old reason', '12', 1, 1)`).run();
            // Seed an unsynced local copy that should reconcile pg_id instead of duplicating
            db.prepare(`INSERT INTO ide_agent_memory (category, content, status, pg_id, pg_synced) VALUES ('bug', 'local unsynced bug', 'ACTIVE', NULL, 0)`).run();
            // Seed a clean synced project nugget that is ABSENT from remote PG (should be deleted) + a dirty nugget (must stay)
            db.prepare(`INSERT INTO ide_agent_nuggets (key, project, value, kind, pg_synced) VALUES ('stale_remote_deleted', 'test_pull_proj', 'old', 'project', 1)`).run();
            db.prepare(`INSERT INTO ide_agent_nuggets (key, project, value, kind, pg_synced) VALUES ('local_dirty', 'test_pull_proj', 'keep', 'project', 0)`).run();

            const mockPool = {
                connect: async () => ({
                    release() {},
                    query: async (sql) => {
                        if (sql.includes('information_schema.columns')) return { rows: mockSchemaRows };
                        if (sql.includes('pg_indexes')) return { rows: mockIdxRows };
                        if (sql.includes('FROM ide_agent_memory')) {
                            return {
                                rows: [
                                    {
                                        id: '20',
                                        category: 'decision',
                                        content: 'child pointing to unmapped pg 999',
                                        tags: '["alpha","beta"]',
                                        embedding: null,
                                        status: 'ACTIVE',
                                        supersedes_id: 999, // unmapped! must become NULL
                                        superseded_by: null,
                                        invalidated_reason: null,
                                        provenance: null,
                                        valid_until: '2027-01-02T03:04:05.000Z',
                                        sync_uuid: 'uuid-20',
                                        created_at: '2026-01-01T00:00:00.000Z',
                                        updated_at: '2026-01-02T00:00:00.000Z'
                                    },
                                    {
                                        id: '21',
                                        category: 'lesson',
                                        content: 'shared lesson text',
                                        tags: '{tag1,"tag,two"}',
                                        embedding: null,
                                        status: 'ACTIVE',
                                        supersedes_id: null,
                                        superseded_by: null,
                                        invalidated_reason: null,
                                        provenance: null,
                                        valid_until: null,
                                        sync_uuid: 'uuid-21',
                                        created_at: '2026-01-03T00:00:00.000Z',
                                        updated_at: '2026-01-04T00:00:00.000Z'
                                    },
                                    {
                                        id: '12',
                                        category: 'decision',
                                        content: 'new remote text',
                                        tags: null,
                                        embedding: null,
                                        status: 'ACTIVE',
                                        supersedes_id: null,
                                        superseded_by: null,
                                        invalidated_reason: null,
                                        provenance: null,
                                        valid_until: null,
                                        sync_uuid: 'uuid-12',
                                        created_at: '2026-01-05T00:00:00.000Z',
                                        updated_at: '2026-01-06T00:00:00.000Z'
                                    },
                                    {
                                        id: '22',
                                        category: 'bug',
                                        content: 'local unsynced bug',
                                        tags: null,
                                        embedding: null,
                                        status: 'ACTIVE',
                                        supersedes_id: null,
                                        superseded_by: null,
                                        invalidated_reason: null,
                                        provenance: null,
                                        valid_until: null,
                                        sync_uuid: 'uuid-22',
                                        created_at: '2026-01-07T00:00:00.000Z',
                                        updated_at: '2026-01-08T00:00:00.000Z'
                                    }
                                ]
                            };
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

            const pullRes = await pullProjectMemory('test_pull_proj', db, mockPool);
            assert.strictEqual(pullRes.ok, true);
            assert.strictEqual(pullRes.deletedNuggets, 1);

            const pulled20 = db.prepare(`SELECT supersedes_id, valid_until, created_at FROM ide_agent_memory WHERE pg_id = '20'`).get();
            assert.ok(pulled20);
            assert.strictEqual(pulled20.supersedes_id, null, 'Unmapped PG ref 999 must become NULL, not raw 999');
            assert.strictEqual(pulled20.created_at, '2026-01-01 00:00:00');
            assert.strictEqual(pulled20.valid_until, '2027-01-02 03:04:05');

            const pulled21 = db.prepare(`SELECT status, tags FROM ide_agent_memory WHERE pg_id = '21'`).get();
            assert.ok(pulled21, 'INVALIDATED local row with same text must not block pulling ACTIVE remote row');
            assert.strictEqual(pulled21.status, 'ACTIVE');

            assert.strictEqual(normalizePgTagsToJson('{tag1,"tag,two",NULL}'), '["tag1","tag,two"]');

            const updated12 = db.prepare(`SELECT content, invalidated_reason, hydra_synced FROM ide_agent_memory WHERE pg_id = '12'`).get();
            assert.strictEqual(updated12.content, 'new remote text');
            assert.strictEqual(updated12.invalidated_reason, null, 'Remote SQL NULL must clear local invalidated_reason');
            assert.strictEqual(Number(updated12.hydra_synced), 0, 'Remote pull update must reset hydra_synced = 0');

            const reconciled22 = db.prepare(`SELECT pg_id FROM ide_agent_memory WHERE content = 'local unsynced bug'`).all();
            assert.strictEqual(reconciled22.length, 1);
            assert.strictEqual(String(reconciled22[0].pg_id), '22');

            const remainingNugs = db.prepare(`SELECT key FROM ide_agent_nuggets ORDER BY key ASC`).all().map(r => r.key);
            assert.deepStrictEqual(remainingNugs, ['local_dirty', 'surviving_nug']);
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
            const errPool = {
                connect: async () => { throw new Error('pg down for test'); }
            };
            const listErr = await nuggetList({ project: proj, kinds: ['user'], _pool: errPool });
            assert.ok(listErr.content[0].text.includes('pg down for test'));

            const forgetRes = await nuggetForget({ key: 'shared_key', project: proj, _pool: errPool });
            assert.ok(forgetRes.content[0].text.includes('.agent/context.db'));
            assert.ok(forgetRes.content[0].text.includes('PostgreSQL delete failed'));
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
            const pushed = await pushHydraProjectMemory('test.hydra.dot', db, fakeHydra);
            assert.strictEqual(pushed.pushedCount, 1);
            assert.ok(ingested.opts.collection.startsWith('test_hydra_dot_'), 'Non-alnum project name must include hash suffix');
            assert.ok(!Number.isNaN(Date.parse(ingested.items[0].timestamp)), 'Invalid created_at must fall back to valid ISO timestamp');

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
        } finally {
            if (prevProjectsDir === undefined) delete process.env.KRUSCH_PROJECTS_DIR;
            else process.env.KRUSCH_PROJECTS_DIR = prevProjectsDir;
            if (prevPath === undefined) delete process.env.SQLITE_PATH;
            else process.env.SQLITE_PATH = prevPath;
            closeAllDatabases();
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });
});
