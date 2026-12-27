/**
 * @module test_invalidation_memory
 * Unit and integration tests for MobileMem Temporal Fact Superseding and Invalidation (arXiv: 2608.13606).
 */

import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { addMemory, searchMemory, supersedeMemory, invalidateMemory } from '../src/memory-engine.js';
import { getProjectDb, closeAllDatabases } from '../src/sqlite-engine.js';
import { pool } from '../db/pool.js';

const mockEmbedding = new Array(1024).fill(0.1);
const runId = Date.now();
const testProject = `test_inv_${runId}`;
const keywordMarker = `rule_${runId}`;

test('MobileMem Memory Invalidation & Superseding Engine', async (t) => {
    let initialId = null;
    let newId = null;

    await t.test('1. Should add an initial fact', async () => {
        const res = await addMemory({
            category: 'lessons',
            content: `Initial Rate Rule (${keywordMarker}): Hourly rate for ad-hoc maintenance is $45/hour.`,
            project: testProject,
            tags: ['billing', 'rates', 'v1'],
            _embedding: mockEmbedding,
            force: true
        });
        assert.ok(res.content[0].text.includes('Successfully saved memory to SQLite'));


        const db = await getProjectDb(testProject);
        const row = db.prepare(`SELECT id FROM ide_agent_memory WHERE content LIKE ? ORDER BY id DESC LIMIT 1`).get(`%${keywordMarker}%`);
        assert.ok(row, 'Row should be in SQLite');
        initialId = row.id;
    });

    await t.test('2. Should supersede the initial fact with updated knowledge', async () => {
        const supersedeRes = await addMemory({
            category: 'lessons',
            content: `Updated Rate Rule (${keywordMarker}): Hourly rate for ad-hoc maintenance is $50/hour as of August 2026.`,
            project: testProject,
            tags: ['billing', 'rates', 'v2'],
            supersedes_id: initialId,
            _embedding: mockEmbedding
        });

        assert.ok(supersedeRes.content[0].text.includes('supersedes ID'), 'Should confirm superseding');

        // Verify status in DB
        const db = await getProjectDb(testProject);
        const oldRow = db.prepare("SELECT status, superseded_by FROM ide_agent_memory WHERE id = ?").get(initialId);
        assert.strictEqual(oldRow.status, 'SUPERSEDED');
        assert.ok(oldRow.superseded_by, 'Should point to the new superseded_by ID');
        newId = oldRow.superseded_by;
    });

    await t.test('3. Search should exclude SUPERSEDED records by default', async () => {
        const res = await searchMemory({
            category: 'lessons',
            query: keywordMarker,
            project: testProject,
            active_project: testProject,
            search_type: 'keyword',
            limit: 5,
            include_superseded: false,
            _embedding: mockEmbedding
        });

        const text = res.content[0].text;
        assert.ok(text.includes('$50/hour'), 'Should contain the active v2 fact');
        assert.ok(!text.includes('$45/hour'), 'Should NOT contain the superseded $45/hour fact');
    });

    await t.test('4. Search should include SUPERSEDED records when include_superseded=true', async () => {
        const res = await searchMemory({
            category: 'lessons',
            query: keywordMarker,
            project: testProject,
            active_project: testProject,
            search_type: 'keyword',
            limit: 5,
            include_superseded: true,
            _embedding: mockEmbedding
        });

        const text = res.content[0].text;
        assert.ok(text.includes('$50/hour'), 'Should contain the active fact');
        assert.ok(text.includes('$45/hour'), 'Should contain the superseded fact when audit mode requested');
        assert.ok(text.includes('[SUPERSEDED]'), 'Should badge superseded status');
    });

    await t.test('5. Should invalidate a fact and exclude it from active retrieval', async () => {
        const invRes = await invalidateMemory({
            id: newId,
            project: testProject,
            reason: 'Deprecated by user policy'
        });

        assert.ok(invRes.content[0].text.includes('INVALIDATED'));

        // Search again with active filter
        const searchAfterInv = await searchMemory({
            category: 'lessons',
            query: keywordMarker,
            project: testProject,
            active_project: testProject,
            search_type: 'keyword',
            limit: 5,
            include_superseded: false,
            _embedding: mockEmbedding
        });

        assert.ok(
            searchAfterInv.content[0].text.includes('No active results found') ||
            !searchAfterInv.content[0].text.includes('$50/hour'),
            'Invalidated fact should not be retrieved'
        );
    });

    await t.test('6. Wave 2B Regressions: Terminal-state guards, idempotent invalidation, [INVALIDATED] badge & zero 0.5 floor', async () => {
        const db = await getProjectDb(testProject);
        const countBefore = db.prepare(`SELECT count(*) AS c FROM ide_agent_memory`).get().c;

        // S2B-01: Cannot supersede already-SUPERSEDED or INVALIDATED records
        await assert.rejects(
            () => supersedeMemory({
                id: initialId,
                content: 'Fork attempt on SUPERSEDED record',
                project: testProject,
                _embedding: mockEmbedding
            }),
            /already SUPERSEDED/i
        );
        await assert.rejects(
            () => addMemory({
                category: 'lesson',
                content: 'Fork attempt via addMemory on INVALIDATED record',
                project: testProject,
                supersedes_id: newId,
                _embedding: mockEmbedding
            }),
            /already INVALIDATED/i
        );
        assert.strictEqual(
            db.prepare(`SELECT count(*) AS c FROM ide_agent_memory`).get().c,
            countBefore,
            'Rejected terminal-state supersession must not leave orphaned successor rows'
        );

        // S2B-02: Cannot invalidate an already-SUPERSEDED record; re-invalidating an INVALIDATED record is idempotent
        await assert.rejects(
            () => invalidateMemory({
                id: initialId,
                project: testProject,
                reason: 'Trying to overwrite superseded lineage'
            }),
            /already SUPERSEDED/i
        );
        const dupInv = await invalidateMemory({
            id: newId,
            project: testProject,
            reason: 'Different second reason'
        });
        assert.strictEqual(dupInv.alreadyInvalidated, true);
        const newRow = db.prepare(`SELECT status, invalidated_reason FROM ide_agent_memory WHERE id = ?`).get(newId);
        assert.strictEqual(newRow.status, 'INVALIDATED');
        assert.strictEqual(newRow.invalidated_reason, 'Deprecated by user policy', 'Original invalidated_reason must be preserved');

        // S2B-36: include_superseded=true badges INVALIDATED records clearly
        const auditSearch = await searchMemory({
            category: 'lessons',
            query: keywordMarker,
            project: testProject,
            limit: 10,
            include_superseded: true,
            _embedding: mockEmbedding
        });
        assert.ok(auditSearch.content[0].text.includes('[INVALIDATED]'), 'INVALIDATED records must be badged in audit search');
        assert.ok(auditSearch.content[0].text.includes('[SUPERSEDED]'), 'SUPERSEDED records must be badged in audit search');

        // S2B-35: No artificial 0.5 floor — zero lexical/semantic match returns 0 results
        const noMatchRes = await searchMemory({
            query: `zzznomatchtoken_${runId}`,
            project: testProject,
            limit: 5,
            _embedding: null
        });
        assert.ok(noMatchRes.content[0].text.includes('(0 results)'), `Expected 0 results without 0.5 floor, got: ${noMatchRes.content[0].text}`);
    });

    t.after(async () => {
        closeAllDatabases();
        try {
            fs.rmSync(path.join(os.homedir(), '.krusch-context', 'projects', testProject), { recursive: true, force: true });
        } catch {}
        await pool.end();
    });
});
