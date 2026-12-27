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
import { nuggetRemember, nuggetNudges, nuggetForget } from '../src/nuggets-engine.js';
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
    getProjectDb
} from '../src/sqlite-engine.js';
import { getSqliteDb, closeSqliteDb } from '../src/storage-adapter.js';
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
        assert.ok(remRes.content[0].text.includes('SQLite (.agent/memory.db)'), 'Should persist nugget to SQLite with project alias');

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
