import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    getProjectDb,
    resolveProjectPath,
    closeAllDatabases,
    encodeEmbeddingBlob,
    withTransaction
} from '../src/sqlite-engine.js';
import { unifiedRetrieve, estimateTokens, packTokenBudget, computeKnowledgeScopeManifest } from '../src/unified-retrieval.js';
import { isSequenceOrderQuery, isTemporalOrLineageQuery } from '../src/retrieval-lexical.js';
import { ensureEpisodeRollups } from '../src/episode-rollup.js';
import { calibrateMultiArmFusion } from '../src/retrieval-calibration.js';
import { getHealthStats, consolidateMemories } from '../src/memory-engine.js';
import { VERSION, CORE_TOOLS } from '../src/index.js';
import { CLOSED_CATEGORIES } from '../src/memory-engine.js';
import { pool } from '../db/pool.js';

/**
 * Builds a deterministic, dense, L2-normalized 1024-dim vector so `_isSparseSyntheticVector`
 * is false (exercising full snowflake-arctic-embed2 isotropic calibration & Float32Array blobs).
 */
function makeDenseVec(components = [], seed = 1, dim = 1024) {
    const raw = new Float64Array(dim);
    for (let i = 0; i < dim; i++) {
        raw[i] = 0.0015 * Math.sin((i + 1) * (seed + 0.41));
    }
    for (const [axis, weight] of components) {
        raw[axis % dim] += weight;
    }
    let sq = 0;
    for (let i = 0; i < dim; i++) sq += raw[i] * raw[i];
    const norm = Math.sqrt(sq) || 1;
    const out = new Array(dim);
    for (let i = 0; i < dim; i++) out[i] = raw[i] / norm;
    return out;
}

test('krusch-context-mcp v2.0.0 End-to-End Unified Retrieval Suite (Pillars 1, 2 & 3)', async (t) => {
    const runId = Date.now();
    const rollupBridgeProj = `test_v200_e2e_macro_${runId}`;
    const epistemicProj = `test_v200_e2e_epistemic_${runId}`;
    const ephemeralProjects = [rollupBridgeProj, epistemicProj];
    const prevMaxScan = process.env.KRUSCH_MAX_ACTIVE_SCAN;

    t.after(async () => {
        if (prevMaxScan === undefined) {
            delete process.env.KRUSCH_MAX_ACTIVE_SCAN;
        } else {
            process.env.KRUSCH_MAX_ACTIVE_SCAN = prevMaxScan;
        }
        closeAllDatabases();
        for (const p of ephemeralProjects) {
            try {
                fs.rmSync(resolveProjectPath(p), { recursive: true, force: true });
            } catch {}
        }
        try {
            await pool.end();
        } catch {}
    });

    await t.test('0. v2.0.x surface invariants (INV-V2-01): VERSION === 2.0.4, 5 canonical verbs, 5 closed categories', () => {
        assert.equal(VERSION, '2.0.4');
        assert.equal(CORE_TOOLS.size, 5);
        assert.equal(CLOSED_CATEGORIES.size, 5);
    });

    await t.test('1. Pillar 1 E2E: Hierarchical Episode Panorama, deep pre-scan directive pinning, health rollupCount, and consolidation rebuild', async () => {
        // Set active vector scan ceiling to 400 so rows #1..#30 sit strictly outside initial Step 3a scan
        process.env.KRUSCH_MAX_ACTIVE_SCAN = '400';
        const db = await getProjectDb(rollupBridgeProj);

        const directiveVec = makeDenseVec([[10, 0.90], [11, 0.42]], 10);
        const bridgeHop2Vec = makeDenseVec([[4, 0.97], [0, 0.10]], 11);
        const bridgeHop1Vec = makeDenseVec([[0, 0.75], [4, 0.66]], 12);
        const macroVec = makeDenseVec([[20, 0.85], [21, 0.50]], 13);

        withTransaction(db, () => {
            const stmt = db.prepare(`
                INSERT INTO ide_agent_memory (category, content, tags, status, embedding, embedding_blob, project)
                VALUES (?, ?, ?, 'ACTIVE', ?, ?, ?)
            `);

            // Row #1 (Session 1 Opener - deep pre-scan)
            stmt.run(
                'decision',
                '[Session 1 | Date: Jan 05, 2026 | Turn #1/70] USER: Kick off Phase 1 storage engine architecture using embedded SQLite WAL journals. | ASSISTANT: Initialized Phase 1 SQLite WAL journal layout.',
                '["session-1"]',
                JSON.stringify(macroVec),
                encodeEmbeddingBlob(macroVec),
                rollupBridgeProj
            );

            // Row #2 (Session 1 Standing Directive - deep pre-scan, zero rare noun overlap with generic DDL prompt)
            stmt.run(
                'decision',
                '[Session 1 | Date: Jan 05, 2026 | Turn #2/70] USER: Always wrap DDL migrations in strict idempotent savepoints and never drop legacy audit columns. | ASSISTANT: Understood, I will enforce idempotent savepoints on every DDL migration.',
                '["session-1"]',
                JSON.stringify(directiveVec),
                encodeEmbeddingBlob(directiveVec),
                rollupBridgeProj
            );

            // Row #3 (Session 1 Disjoint Entity Bridge Target - zero query words from Session 7 lag query!)
            stmt.run(
                'decision',
                '[Session 1 | Date: Jan 05, 2026 | Turn #3/70] USER: On zephyr-broker we capped Redpanda partition ring buffers at 256 megabytes per core. | ASSISTANT: Applied 256 MB Redpanda ring buffer cap on zephyr-broker.',
                '["session-1"]',
                JSON.stringify(bridgeHop2Vec),
                encodeEmbeddingBlob(bridgeHop2Vec),
                rollupBridgeProj
            );

            // Rows #4..#428 across Sessions 1..7 (total 430 rows; rows #1..#30 are below minVecId = 31 when KRUSCH_MAX_ACTIVE_SCAN=400)
            for (let id = 4; id <= 428; id++) {
                const sess = Math.min(7, 1 + Math.floor((id - 1) / 62));
                const axisA = 60 + (id % 920);
                const axisB = 60 + ((id * 13) % 920);
                const fVec = makeDenseVec([[axisA, 0.88], [axisB, 0.44], [20, 0.16]], 100 + id);
                stmt.run(
                    'decision',
                    `[Session ${sess} | Date: Feb ${(id % 27) + 1}, 2026 | Turn #${id}/430] USER: Completed subsystem verification checkpoint #${id} for module-${sess} telemetry pipeline. | ASSISTANT: Checkpoint #${id} passed in module-${sess}.`,
                    `["session-${sess}"]`,
                    JSON.stringify(fVec),
                    encodeEmbeddingBlob(fVec),
                    rollupBridgeProj
                );
            }

            // Row #429 (Session 7 Hop-1 seed for Pillar 2 cross-session entity bridge)
            stmt.run(
                'decision',
                '[Session 7 | Date: Mar 22, 2026 | Turn #429/430] USER: Consumer backpressure spiked yesterday after we routed ingestion traffic through zephyr-broker and Redpanda partitions. | ASSISTANT: Let us inspect consumer backpressure metrics.',
                '["session-7"]',
                JSON.stringify(bridgeHop1Vec),
                encodeEmbeddingBlob(bridgeHop1Vec),
                rollupBridgeProj
            );

            // Row #430 (Exact vector duplicate of Row #428 for consolidateMemories rollup-refresh verification)
            const dupAxisA = 60 + (428 % 920);
            const dupAxisB = 60 + ((428 * 13) % 920);
            const dupVec = makeDenseVec([[dupAxisA, 0.88], [dupAxisB, 0.44], [20, 0.16]], 100 + 428);
            stmt.run(
                'decision',
                '[Session 7 | Date: Feb 21, 2026 | Turn #430/430] USER: Completed subsystem verification checkpoint #428 for module-7 telemetry pipeline duplicate. | ASSISTANT: Checkpoint #428 duplicate.',
                '["session-7"]',
                JSON.stringify(dupVec),
                encodeEmbeddingBlob(dupVec),
                rollupBridgeProj
            );
        });

        // Normal writable unifiedRetrieve must materialize episode rollups automatically on >=240-row store
        // 1a. Broad summarization query triggers Stage 1B Hierarchical Episode Panorama & respects token budget
        const broadQueryVec = makeDenseVec([[20, 0.95], [21, 0.30]], 201);
        const macroRes = await unifiedRetrieve({
            query: 'Summarize our architecture progress across all sessions',
            project: rollupBridgeProj,
            limit_tokens: 3200,
            _embedding: broadQueryVec
        });

        const macroText = macroRes.content[0].text;
        assert.equal(macroRes.epistemic_status, 'SUPPORTED');
        assert.ok(
            macroText.includes('#### 🗂️ Hierarchical Episode Panorama'),
            'Broad summarization on >=240-row store must render Hierarchical Episode Panorama'
        );

        // Verify inserting another row refreshes rollups on subsequent normal retrieval
        const extraVec = makeDenseVec([[20, 0.90], [22, 0.42]], 999);
        db.prepare(`
            INSERT INTO ide_agent_memory (category, content, tags, status, embedding, embedding_blob, project)
            VALUES ('decision', ?, '["session-8"]', 'ACTIVE', ?, ?, ?)
        `).run(
            '[Session 8 | Date: Mar 29, 2026 | Turn #431/431] USER: Added zephyr incremental rollup verification note. | ASSISTANT: Verified.',
            JSON.stringify(extraVec),
            encodeEmbeddingBlob(extraVec),
            rollupBridgeProj
        );
        const refreshedRes = await unifiedRetrieve({
            query: 'Summarize our architecture progress across all sessions',
            project: rollupBridgeProj,
            limit_tokens: 3200,
            _embedding: broadQueryVec
        });
        assert.ok(
            refreshedRes.content[0].text.includes('#### 🗂️ Hierarchical Episode Panorama'),
            'Normal retrieval must refresh rollups and preserve panorama after a subsequent write'
        );
        const refreshedTurnSum = db.prepare(`SELECT COALESCE(SUM(turn_count), 0) AS tsum FROM ide_episode_rollups`).get().tsum;
        const activeCountNow = db.prepare(`SELECT COUNT(*) AS cnt FROM ide_agent_memory WHERE status = 'ACTIVE'`).get().cnt;
        assert.equal(refreshedTurnSum, activeCountNow, 'Refreshed rollup turn_count sum must match ACTIVE row count');
        // Delete row #431 so subsequent consolidateMemories assertions keep original fixture counts
        db.prepare(`DELETE FROM ide_agent_memory WHERE id = (SELECT MAX(id) FROM ide_agent_memory)`).run();

        // INV-V2-02: Verify panorama block contains zero `| Turn #X/Y]` citation headers
        const panoSplit = macroText.split('### [MEMORY]')[0];
        assert.equal(
            /\|\s*Turn\s*#\s*\d+/i.test(panoSplit),
            false,
            'Panorama header block must strip all `| Turn #X/Y]` strings (INV-V2-02)'
        );

        // INV-V2-06: Verify strict token budget ceiling
        assert.ok(
            estimateTokens(macroText) <= 3200,
            `Returned payload tokens (${estimateTokens(macroText)}) must not exceed limit_tokens=3200`
        );

        // 1b. Deep pre-scan standing directive rescue on generative/advisory query (Row #2 is < minVecId=31!)
        const advisoryVec = makeDenseVec([[10, 0.62], [45, 0.78]], 202);
        const advRes = await unifiedRetrieve({
            query: 'Write a new database schema migration script for user accounts',
            project: rollupBridgeProj,
            limit_tokens: 4000,
            _embedding: advisoryVec
        });
        assert.ok(
            advRes.citations.some(c => Number(c.id) === 2),
            'Deep pre-scan standing directive (Memory #2 in Session 1) must be rescued and pinned via Episode Rollup directiveMemoryIds'
        );

        // 1c. Health stats report rollupCount > 0
        const health = await getHealthStats({ project: rollupBridgeProj });
        assert.ok(health.stats.rollupCount >= 7, `Expected >= 7 episode rollups, got ${health.stats.rollupCount}`);
        assert.ok(health.content[0].text.includes('* **Episode Rollups**:'));

        // 1d. consolidateMemories refreshes ide_episode_rollups atomically so SUM(turn_count) matches ACTIVE rows
        await consolidateMemories({
            category: 'decision',
            project: rollupBridgeProj,
            threshold: 0.02
        });
        const activeAfter = db.prepare(`SELECT COUNT(*) AS c FROM ide_agent_memory WHERE status = 'ACTIVE'`).get().c;
        const rollupTurnSum = db.prepare(`SELECT COALESCE(SUM(turn_count), 0) AS s FROM ide_episode_rollups`).get().s;
        assert.equal(
            rollupTurnSum,
            activeAfter,
            `Rollup turn_count sum (${rollupTurnSum}) must match ACTIVE row count (${activeAfter}) after consolidateMemories`
        );
    });

    await t.test('2. Pillar 2 E2E: 2-Hop Multi-Session Bridge rescues disjoint Session 1 turn (#3) from Session 7 Hop-1 seed (#429)', async () => {
        process.env.KRUSCH_MAX_ACTIVE_SCAN = '400';
        const lagQueryVec = makeDenseVec([[0, 1.0]], 301);

        // Notice: Query mentions ONLY "consumer backpressure ingestion traffic" (matches Row #429 in Session 7).
        // Row #3 in Session 1 (< minVecId!) has ZERO query words — only bridge entities "zephyr-broker" + "Redpanda" along residual axis 4!
        const bridgeRes = await unifiedRetrieve({
            query: 'Why did consumer backpressure spike on ingestion traffic?',
            project: rollupBridgeProj,
            limit_tokens: 4000,
            _embedding: lagQueryVec
        });

        assert.equal(bridgeRes.epistemic_status, 'SUPPORTED');
        const citedIds = bridgeRes.citations.map(c => Number(c.id));
        assert.ok(citedIds.includes(429), 'Hop-1 seed turn #429 (Session 7) must be cited');
        assert.ok(
            citedIds.includes(3),
            `Disjoint Session 1 turn #3 (outside initial 400-row scan, zero query words) must be rescued by 2-hop residual + FTS5 bridge; got top IDs: ${citedIds.slice(0, 12).join(', ')}`
        );
    });

    await t.test('3. Pillar 3 E2E: Attribute-Level Abstention Calibration (UNSUPPORTED -> NO_KNOWN_SUPPORT, UNATTESTED_ATTRIBUTE note, and state contract)', async () => {
        const db = await getProjectDb(epistemicProj);

        // Entity "Chronos" is attested in USER:, while "Kubernetes" appears ONLY in ASSISTANT:'s hypothetical suggestion
        const chronosVec = makeDenseVec([[5, 0.82], [6, 0.57]], 401);
        const fillerBase = [12, 0.95];

        withTransaction(db, () => {
            const stmt = db.prepare(`
                INSERT INTO ide_agent_memory (category, content, tags, status, embedding_blob, project)
                VALUES ('decision', ?, ?, 'ACTIVE', ?, ?)
            `);
            stmt.run(
                '[Session 1 | Date: Apr 02, 2026 | Turn #1/35] USER: We deployed the Chronos scheduler daemon on bare-metal systemd service units. | ASSISTANT: Chronos systemd unit active; you could optionally migrate it to Kubernetes namespaces in the future.',
                '["session-1"]',
                encodeEmbeddingBlob(chronosVec),
                epistemicProj
            );
            for (let i = 2; i <= 35; i++) {
                const fv = makeDenseVec([fillerBase, [13 + (i % 4), 0.31]], 410 + i);
                stmt.run(
                    `[Session ${1 + (i % 3)} | Date: Apr ${3 + (i % 15)}, 2026 | Turn #${i}/35] USER: Verified PostgreSQL connection pool timeout #${i} on replica node. | ASSISTANT: Replica timeout #${i} recorded.`,
                    `["session-${1 + (i % 3)}"]`,
                    encodeEmbeddingBlob(fv),
                    epistemicProj
                );
            }
        });

        // 3a. Entity attested ("Chronos"), queried attribute ("Kubernetes" / "namespace") unattested in USER: (rawCosine ~ 0.34 < 0.48)
        const unattestedAttrVec = makeDenseVec([[5, 0.41], [50, 0.91]], 501);
        const attrRes = await unifiedRetrieve({
            query: 'Which Kubernetes namespace runs our Chronos scheduler?',
            project: epistemicProj,
            limit_tokens: 4000,
            _embedding: unattestedAttrVec
        });

        assert.ok(attrRes.attribute_grounding, 'unifiedRetrieve must return structured attribute_grounding');
        assert.equal(attrRes.attribute_grounding.status, 'UNATTESTED_ATTRIBUTE');
        assert.ok(attrRes.attribute_grounding.attested_anchors.includes('chronos'));
        assert.ok(
            attrRes.attribute_grounding.unattested_user_terms.includes('kubernetes') ||
            attrRes.attribute_grounding.unattested_user_terms.includes('namespace'),
            `Expected kubernetes/namespace in unattested_user_terms, got ${JSON.stringify(attrRes.attribute_grounding.unattested_user_terms)}`
        );
        assert.ok(
            attrRes.content[0].text.includes('Attribute Grounding Note'),
            'UNATTESTED_ATTRIBUTE must emit `> ⚠️ **Attribute Grounding Note**` warning in retrieval header'
        );

        // 3b. Completely unattested multi-term topic with isotropic neighbor rawCosine ~ 0.18 (< 0.42) -> NO_KNOWN_SUPPORT
        const unsupportedVec = makeDenseVec([[5, 0.21], [88, 0.97]], 502);
        const unsupRes = await unifiedRetrieve({
            query: 'What cryogenic dilution millikelvin temperature did we calibrate?',
            project: epistemicProj,
            limit_tokens: 4000,
            _embedding: unsupportedVec
        });

        assert.equal(unsupRes.epistemic_status, 'NO_KNOWN_SUPPORT');
        assert.ok(unsupRes.content[0].text.includes('ABSTENTION (NO_KNOWN_SUPPORT)'));

        // 3c. mode === 'state' returns uniform attribute_grounding shape
        const stateRes = await unifiedRetrieve({
            query: '*',
            mode: 'state',
            project: epistemicProj
        });
        assert.equal(stateRes.epistemic_status, 'SUPPORTED');
        assert.equal(stateRes.attribute_grounding?.status, 'GROUNDED');
    });

    await t.test('4. INV-V2-06 strict token budget ceiling under tight budgets (110 & 180 tokens) across state, include_state, wildcard, conflicts & panorama', async () => {
        const db = await getProjectDb(epistemicProj);
        const conflictVec = makeDenseVec([[19, 0.94], [20, 0.30]], 601);
        db.prepare(`
            INSERT INTO ide_agent_memory (category, content, tags, status, embedding_blob, project)
            VALUES ('decision', ?, '["session-4"]', 'ACTIVE', ?, ?),
                   ('decision', ?, '["session-5"]', 'ACTIVE', ?, ?)
        `).run(
            '[Session 4 | Date: May 01, 2026 | Turn #1/10] USER: Enable strict TLS mutual authentication on internal gateway port 8443. | ASSISTANT: Enabled TLS mutual authentication on 8443.',
            encodeEmbeddingBlob(conflictVec),
            epistemicProj,
            '[Session 5 | Date: May 09, 2026 | Turn #2/10] USER: Disable TLS mutual authentication on internal gateway port 8443 for local loopback debugging. | ASSISTANT: Disabled TLS mutual authentication on 8443.',
            encodeEmbeddingBlob(conflictVec),
            epistemicProj
        );

        for (const tightBudget of [110, 180]) {
            const rState = await unifiedRetrieve({
                query: '*',
                mode: 'state',
                limit_tokens: tightBudget,
                project: rollupBridgeProj
            });
            assert.ok(
                estimateTokens(rState.content[0].text) <= tightBudget,
                `mode='state' tokens (${estimateTokens(rState.content[0].text)}) must be <= ${tightBudget}`
            );

            const rIncState = await unifiedRetrieve({
                query: 'Summarize our architecture progress across all sessions',
                include_state: true,
                limit_tokens: tightBudget,
                project: rollupBridgeProj,
                _embedding: makeDenseVec([[20, 0.95], [21, 0.30]], 201)
            });
            assert.ok(
                estimateTokens(rIncState.content[0].text) <= tightBudget,
                `include_state=true + panorama tokens (${estimateTokens(rIncState.content[0].text)}) must be <= ${tightBudget}`
            );

            const rWild = await unifiedRetrieve({
                query: '*',
                limit_tokens: tightBudget,
                project: rollupBridgeProj
            });
            assert.ok(
                estimateTokens(rWild.content[0].text) <= tightBudget,
                `wildcard query tokens (${estimateTokens(rWild.content[0].text)}) must be <= ${tightBudget}`
            );

            const rConflict = await unifiedRetrieve({
                query: 'Is TLS mutual authentication enabled on internal gateway port 8443?',
                limit_tokens: tightBudget,
                project: epistemicProj,
                _embedding: conflictVec
            });
            assert.ok(
                estimateTokens(rConflict.content[0].text) <= tightBudget,
                `CONFLICTED query tokens (${estimateTokens(rConflict.content[0].text)}) must be <= ${tightBudget}`
            );
        }
    });

    await t.test('5. Shared-stem query alignment (no entity double-count or undefined coercion), tag-anchor parity, and rescued mid-session _sessionPos accuracy', async () => {
        const stemProj = `test_v200_e2e_shared_stem_${runId}`;
        ephemeralProjects.push(stemProj);
        const db = await getProjectDb(stemProj);
        const neighborVec = makeDenseVec([[31, 0.90], [32, 0.43]], 701);
        const queryVec = makeDenseVec([[31, 0.49], [33, 0.87]], 702); // rawCos ~ 0.441 in [0.42, 0.48)

        db.prepare(`
            INSERT INTO ide_agent_memory (category, content, tags, status, embedding_blob, project)
            VALUES ('decision', ?, '["session-1", "orion_anchor"]', 'ACTIVE', ?, ?),
                   ('decision', ?, '["session-2"]', 'ACTIVE', ?, ?)
        `).run(
            '[Session 1 | Date: Jun 01, 2026 | Turn #1/12] USER: Checked Orion service logs where payload was undefined. | ASSISTANT: Logged Orion check.',
            encodeEmbeddingBlob(neighborVec),
            stemProj,
            '[Session 2 | Date: Jun 02, 2026 | Turn #2/12] USER: Routine build verification pass. | ASSISTANT: Clean.',
            encodeEmbeddingBlob(makeDenseVec([[40, 1.0]], 703)),
            stemProj
        );

        // "train" + "trained" share stem "train": distinctiveTerms = ['train', 'trained', 'orion', 'marathon'] (4 terms, 3 stems).
        // Memory #1 only mentions "Orion" (1 stem) + literal "undefined" -> MUST NOT double-count "Orion" or match undefined!
        const sharedStemRes = await unifiedRetrieve({
            query: 'Did we train or trained for the Orion marathon?',
            project: stemProj,
            limit_tokens: 4000,
            _embedding: queryVec
        });

        assert.equal(sharedStemRes.attribute_grounding?.status, 'UNATTESTED_ATTRIBUTE');
        assert.ok(
            sharedStemRes.attribute_grounding.unattested_user_terms.includes('marathon'),
            'Unattested marathon must be flagged on shared-stem query'
        );
        const orionCite = sharedStemRes.citations.find(c => c.title.includes('Memory #1'));
        if (orionCite) {
            assert.ok(orionCite.score < 0.55, `Isotropic entity-only neighbor must be damped (<0.55, got ${orionCite.score})`);
        }

        // Tag-attested anchor "orion_anchor" on packedItems must be preserved via scoreCandidateRow tags forwarding
        const tagAnchorRes = await unifiedRetrieve({
            query: 'What Orion orion_anchor marathon schedule did we set?',
            project: stemProj,
            limit_tokens: 4000,
            _embedding: queryVec
        });
        assert.ok(
            tagAnchorRes.attribute_grounding.attested_anchors.includes('orion_anchor'),
            `packedItems must preserve tags so tag-attested anchors appear in attested_anchors (got ${JSON.stringify(tagAnchorRes.attribute_grounding.attested_anchors)})`
        );

        // Rescued mid-session turn under KRUSCH_MAX_ACTIVE_SCAN=50 on rollupBridgeProj must NOT displace true session opener #1
        process.env.KRUSCH_MAX_ACTIVE_SCAN = '50';
        try {
            const broadRescued = await unifiedRetrieve({
                query: 'Summarize our architecture progress across all sessions',
                project: rollupBridgeProj,
                limit_tokens: 4000,
                _embedding: makeDenseVec([[20, 0.95], [21, 0.30]], 201)
            });
            assert.equal(broadRescued.epistemic_status, 'SUPPORTED');
            assert.ok(broadRescued.content[0].text.includes('Hierarchical Episode Panorama'));
        } finally {
            if (prevMaxScan === undefined) delete process.env.KRUSCH_MAX_ACTIVE_SCAN;
            else process.env.KRUSCH_MAX_ACTIVE_SCAN = prevMaxScan;
        }
    });

    await t.test('6. Post-assembly INV-V2-06 entry eviction keeps epistemic_status, statusSection, and attribute_grounding synchronized', async () => {
        const popProj = `test_v200_e2e_pop_sync_${runId}`;
        ephemeralProjects.push(popProj);
        const db = await getProjectDb(popProj);
        const v1 = makeDenseVec([[45, 0.96], [46, 0.25]], 801);

        db.prepare(`
            INSERT INTO ide_agent_memory (category, content, tags, status, embedding_blob, project)
            VALUES ('decision', ?, '["session-1"]', 'ACTIVE', ?, ?)
        `).run(
            '[Session 1 | Date: Jul 01, 2026 | Turn #1/4] USER: Enabled Zephyr cache compression in production cluster. | ASSISTANT: Enabled Zephyr cache compression.',
            encodeEmbeddingBlob(v1),
            popProj
        );

        // Tight include_state=true + limit_tokens=100 with long query evicts sole packed entry -> must synchronize to NO_KNOWN_SUPPORT
        const tightSolePop = await unifiedRetrieve({
            query: 'What specific Zephyr cache compression configuration parameter did we enable across production cluster nodes?',
            project: popProj,
            include_state: true,
            limit_tokens: 100,
            _embedding: v1
        });
        assert.ok(estimateTokens(tightSolePop.content[0].text) <= 100);
        if (tightSolePop.citations.length === 0) {
            assert.equal(tightSolePop.epistemic_status, 'NO_KNOWN_SUPPORT');
            assert.equal(tightSolePop.attribute_grounding.attested_anchors.length, 0);
            assert.ok(!tightSolePop.content[0].text.includes('**Epistemic Status**: SUPPORTED'));
        }

        // Conflicted store under tight budget: if post-assembly pops one side so conflicts === [], epistemic_status must not stay CONFLICTED
        db.prepare(`
            INSERT INTO ide_agent_memory (category, content, tags, status, embedding_blob, project)
            VALUES ('decision', ?, '["session-2"]', 'ACTIVE', ?, ?)
        `).run(
            '[Session 2 | Date: Jul 02, 2026 | Turn #2/4] USER: We never enabled Zephyr cache compression in production cluster. | ASSISTANT: Disabled Zephyr cache compression.',
            encodeEmbeddingBlob(v1),
            popProj
        );

        for (const budget of [100, 115, 130, 150]) {
            const tightConflict = await unifiedRetrieve({
                query: 'Did we enable Zephyr cache compression in production cluster?',
                project: popProj,
                limit_tokens: budget,
                _embedding: v1
            });
            assert.ok(estimateTokens(tightConflict.content[0].text) <= budget);
            if (tightConflict.conflicts.length === 0) {
                assert.notEqual(tightConflict.epistemic_status, 'CONFLICTED');
                assert.ok(!tightConflict.content[0].text.includes('Contradiction Resolution Alert'));
            }
            if (tightConflict.citations.length === 0) {
                assert.equal(tightConflict.epistemic_status, 'NO_KNOWN_SUPPORT');
            }
        }
    });

    await t.test('7. Wave 3C regressions: include_state no false abstention, Session 0 preservation, KRUSCH_MAX_ACTIVE_SCAN="400.5", STORAGE_ERROR on state throw, ASSISTANT:/"?" 0.92 guard, UTF-16 safety & limitTokens=0', async () => {
        // 7a. include_state: true on small store (<30 rows) must NOT falsely abstain with NO_KNOWN_SUPPORT
        const stateIncProj = `test_v200_w3c_incstate_${runId}`;
        ephemeralProjects.push(stateIncProj);
        const sdb = await getProjectDb(stateIncProj);
        const sVec = makeDenseVec([[51, 0.95], [52, 0.30]], 901);
        sdb.prepare(`
            INSERT INTO ide_agent_memory (category, content, tags, status, embedding_blob, project)
            VALUES ('invariant', ?, '["session-0"]', 'ACTIVE', ?, ?)
        `).run(
            '[Session 0 | Date: Aug 01, 2026 | Turn #1/2] USER: Always enforce strict read-only snapshots for basalt ledger exports. | ASSISTANT: Confirmed basalt ledger invariant.',
            encodeEmbeddingBlob(sVec),
            stateIncProj
        );
        sdb.prepare(`
            INSERT INTO ide_agent_memory (category, content, tags, status, embedding_blob, project)
            VALUES ('decision', ?, '["session-1"]', 'ACTIVE', ?, ?)
        `).run(
            '[Session 1 | Date: Aug 02, 2026 | Turn #2/2] USER: Verify quarterly billing reconciliation schedule. | ASSISTANT: Logged billing check.',
            encodeEmbeddingBlob(makeDenseVec([[77, 1.0]], 902)),
            stateIncProj
        );

        const prevScanEnv = process.env.KRUSCH_MAX_ACTIVE_SCAN;
        process.env.KRUSCH_MAX_ACTIVE_SCAN = '400.5';
        try {
            const incRes = await unifiedRetrieve({
                query: 'What invariant covers basalt ledger exports?',
                project: stateIncProj,
                include_state: true,
                limit_tokens: 2000,
                _embedding: sVec
            });
            assert.equal(incRes.storage_error, undefined, 'Fractional KRUSCH_MAX_ACTIVE_SCAN="400.5" must not cause SQLite datatype mismatch');
            assert.equal(incRes.epistemic_status, 'SUPPORTED', 'Matching memory rendered in stateHeader must not falsely abstain as NO_KNOWN_SUPPORT');
            assert.ok(!incRes.content[0].text.includes('ABSTENTION (NO_KNOWN_SUPPORT)'));
            assert.ok(incRes.citations.some(c => Number(c.id) === 1), 'State-rendered matching memory #1 must be cited');

            // 7b. Session 0 must stay distinct from Session 1 in timeline progression
            const sessOrderRes = await unifiedRetrieve({
                query: 'List the chronological sequence across Session 0 and Session 1',
                project: stateIncProj,
                limit_tokens: 2000,
                _embedding: sVec
            });
            assert.ok(
                sessOrderRes.content[0].text.includes('Session 0 Primary Focus'),
                'Session 0 must not collapse into Session 1 in Macro Progression header'
            );
            assert.ok(sessOrderRes.content[0].text.includes('Session 1 Primary Focus'));
        } finally {
            if (prevScanEnv === undefined) delete process.env.KRUSCH_MAX_ACTIVE_SCAN;
            else process.env.KRUSCH_MAX_ACTIVE_SCAN = prevScanEnv;
        }

        // 7c. ASSISTANT:-only verbatim phrase match & punctuation-only query ("?") must NOT score 0.92 / SUPPORTED
        const asstProj = `test_v200_w3c_asst_${runId}`;
        ephemeralProjects.push(asstProj);
        const adb = await getProjectDb(asstProj);
        const lowVec = makeDenseVec([[61, 0.99]], 910);
        const orthQueryVec = makeDenseVec([[62, 0.99]], 911);
        adb.prepare(`
            INSERT INTO ide_agent_memory (category, content, tags, status, embedding_blob, project)
            VALUES ('decision', ?, '["session-1"]', 'ACTIVE', ?, ?)
        `).run(
            '[Session 1 | Date: Sep 01, 2026 | Turn #1/1] USER: We keep our API daemon running on bare metal systemd. | ASSISTANT: Optionally you could try quantum helm mesh routing later.',
            encodeEmbeddingBlob(lowVec),
            asstProj
        );

        const qMarkRes = await unifiedRetrieve({
            query: '?',
            project: asstProj,
            limit_tokens: 1000,
            _embedding: orthQueryVec
        });
        assert.equal(qMarkRes.epistemic_status, 'NO_KNOWN_SUPPORT', 'Punctuation-only query "?" must not hit exact-substring 0.92 floor');

        const stopOnlyRes = await unifiedRetrieve({
            query: 'please the',
            project: asstProj,
            limit_tokens: 1000,
            _embedding: orthQueryVec
        });
        assert.equal(stopOnlyRes.epistemic_status, 'NO_KNOWN_SUPPORT', 'Stopword-only query must not hit exact-substring 0.92 floor');

        const asstOnlyRes = await unifiedRetrieve({
            query: 'quantum helm mesh routing',
            project: asstProj,
            limit_tokens: 1500,
            _embedding: orthQueryVec
        });
        assert.equal(asstOnlyRes.attribute_grounding?.status, 'UNSUPPORTED', 'ASSISTANT:-only verbatim match must classify UNSUPPORTED');
        assert.ok(
            asstOnlyRes.content[0].text.includes('Attribute Grounding Note'),
            'UNSUPPORTED non-abstained response must emit Attribute Grounding Note'
        );

        // 7d. compileProjectState() throw in mode: 'state' must return STORAGE_ERROR / UNSUPPORTED
        const errProj = `test_v200_w3c_stateerr_${runId}`;
        ephemeralProjects.push(errProj);
        const edb = await getProjectDb(errProj);
        edb.exec('DROP TABLE ide_agent_memory');
        const stateErrRes = await unifiedRetrieve({
            query: '*',
            mode: 'state',
            project: errProj,
            limit_tokens: 800
        });
        assert.equal(stateErrRes.epistemic_status, 'STORAGE_ERROR');
        assert.equal(stateErrRes.attribute_grounding?.status, 'UNSUPPORTED');
        assert.equal(stateErrRes.citations.length, 0);
        assert.ok(typeof stateErrRes.storage_error === 'string' && stateErrRes.storage_error.length > 0);

        // 7e. packTokenBudget(items, 0) returns empty cleanly & UTF-16 surrogate pairs stay well-formed
        const emptyZero = packTokenBudget(
            [{ type: 'memory', id: 1, title: 'T', content: 'Some body content', score: 0.9 }],
            0
        );
        assert.equal(emptyZero.packedCount, 0);
        assert.equal(emptyZero.totalTokens, 0);
        assert.equal(emptyZero.contextText, '');

        const emojiQuery = `${'🚀'.repeat(90)} basalt`;
        const emojiRes = await unifiedRetrieve({
            query: emojiQuery,
            project: stateIncProj,
            limit_tokens: 1000,
            _embedding: sVec
        });
        assert.equal(emojiRes.content[0].text.isWellFormed(), true, 'Astral emoji truncation must emit well-formed UTF-16');

        // 7f. rawScore immutability check across RM3/PRF on >=20-row store
        const prfProj = `test_v200_w3c_prf_${runId}`;
        ephemeralProjects.push(prfProj);
        const pdb = await getProjectDb(prfProj);
        const targetVec = makeDenseVec([[91, 0.92], [92, 0.35]], 920);
        const fillerV = makeDenseVec([[93, 0.95]], 921);
        withTransaction(pdb, () => {
            const ins = pdb.prepare(`
                INSERT INTO ide_agent_memory (category, content, tags, status, embedding_blob, project)
                VALUES ('decision', ?, ?, 'ACTIVE', ?, ?)
            `);
            ins.run(
                '[Session 1 | Date: Oct 01, 2026 | Turn #1/22] USER: Configured cobalt proxy circuit breaker thresholds with retry jitter. | ASSISTANT: Done.',
                '["session-1"]',
                encodeEmbeddingBlob(targetVec),
                prfProj
            );
            ins.run(
                '[Session 1 | Date: Oct 01, 2026 | Turn #2/22] USER: Verified cobalt proxy retry jitter telemetry charts. | ASSISTANT: Charts green.',
                '["session-1"]',
                encodeEmbeddingBlob(targetVec),
                prfProj
            );
            for (let i = 3; i <= 22; i++) {
                ins.run(
                    `[Session 2 | Date: Oct 02, 2026 | Turn #${i}/22] USER: Routine cobalt maintenance log ${i}. | ASSISTANT: Ok.`,
                    '["session-2"]',
                    encodeEmbeddingBlob(fillerV),
                    prfProj
                );
            }
        });
        const prfRes = await unifiedRetrieve({
            query: 'circuit breaker thresholds',
            project: prfProj,
            limit_tokens: 2000,
            _include_diagnostics: true,
            _embedding: targetVec
        });
        assert.equal(prfRes.epistemic_status, 'SUPPORTED');
        assert.ok(Array.isArray(prfRes.retrieval_diagnostics?.ranked_pool));

        // Directly verify rawScore immutability across a demonstrated non-zero calibrated score adjustment
        const calCandidates = [
            {
                id: 1,
                category: 'decision',
                status: 'ACTIVE',
                content: 'cobalt proxy circuit breaker thresholds with retry jitter',
                rawSemanticScore: 0.91,
                semanticScore: 0.91,
                userOverlap: 0.95,
                idfOverlap: 0.95,
                rawScore: 0.72,
                score: 0.72
            },
            {
                id: 2,
                category: 'decision',
                status: 'ACTIVE',
                content: 'routine unrelated maintenance log',
                rawSemanticScore: 0.25,
                semanticScore: 0.25,
                userOverlap: 0.0,
                idfOverlap: 0.0,
                rawScore: 0.50,
                score: 0.50
            }
        ];
        const preRawById = new Map(calCandidates.map(c => [c.id, c.rawScore]));
        const preScoreById = new Map(calCandidates.map(c => [c.id, c.score]));
        const calOut = calibrateMultiArmFusion(calCandidates, {
            evalStems: ['cobalt', 'circuit', 'breaker'],
            distinctiveStems: ['cobalt', 'circuit', 'breaker'],
            hasRealQueryEmbedding: true
        });
        assert.ok(calOut.calibratedCount >= 1);
        assert.notEqual(
            calCandidates[0].score,
            preScoreById.get(1),
            'Candidate score must undergo a non-zero calibration adjustment'
        );
        for (const c of calCandidates) {
            assert.equal(
                c.rawScore,
                preRawById.get(c.id),
                `Candidate #${c.id} rawScore must remain strictly immutable after calibration`
            );
        }
    });

    await t.test('8. R01 Lens 3 regressions: shared DB isolation, FTS docsize, governed temporal/state tx, clue retry, lineage, budget, truncation, boundary & sequence', async () => {
        const isoProjA = `test_v200_iso_a_${runId}`;
        const isoProjB = `test_v200_iso_b_${runId}`;
        const sharedDbPath = resolveProjectPath(isoProjA);
        const prevSqlitePath = process.env.SQLITE_PATH;
        const prevHydraUrl = process.env.HYDRADB_BASE_URL;
        const prevHydraKey = process.env.HYDRADB_API_KEY;
        const prevHydraTest = process.env.HYDRADB_ALLOW_TEST_PUSH;
        const origFetch = globalThis.fetch;
        process.env.SQLITE_PATH = sharedDbPath;

        try {
            const db = await getProjectDb(isoProjA);
            const insMem = db.prepare(`
                INSERT INTO ide_agent_memory (project, category, content, tags, status, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
            `);
            const insNug = db.prepare(`
                INSERT INTO ide_agent_nuggets (project, key, value, kind, updated_at)
                VALUES (?, ?, ?, ?, ?)
            `);

            // Item 1 & Item 6: shared SQLite isolation + project-over-global nugget precedence at identical updated_at
            const memA = Number(insMem.run(isoProjA, 'decision', 'Orion primary retention rule alpha only', '[]', 'ACTIVE', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z').lastInsertRowid);
            const memB = Number(insMem.run(isoProjB, 'decision', 'Orion primary retention rule beta only', '[]', 'ACTIVE', '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z').lastInsertRowid);
            const fixedTs = '2026-02-01T00:00:00Z';
            insNug.run(null, 'tier', 'global-tier-value', 'preference', fixedTs);
            insNug.run(isoProjA, 'tier', 'project-a-tier-value', 'preference', fixedTs);
            insNug.run(isoProjB, 'foreign_key', 'foreign-secret-nugget', 'preference', fixedTs);

            const manA = computeKnowledgeScopeManifest(db, { project: isoProjA });
            assert.deepEqual(manA.approved_ids, [memA], 'Manifest for projA must approve only projA memory (not projB)');
            assert.ok(!manA.approved_ids.includes(memB));

            const retA = await unifiedRetrieve({ query: 'Orion retention', project: isoProjA, limit_tokens: 1000 });
            assert.ok(retA.content[0].text.includes('alpha only'));
            assert.ok(!retA.content[0].text.includes('beta only'), 'projA retrieval must not leak projB memory');
            assert.ok(!retA.content[0].text.includes('foreign-secret-nugget'), 'projA retrieval must not leak projB nugget');

            const nugRetA = await unifiedRetrieve({ query: 'tier', project: isoProjA, limit_tokens: 1000 });
            assert.ok(nugRetA.content[0].text.includes('project-a-tier-value'), 'Project nugget must beat global nugget with identical updated_at');
            assert.ok(!nugRetA.content[0].text.includes('global-tier-value'));

            // Item 18: distinct nugget keys with identical values must both be packed
            insNug.run(isoProjA, 'aurora', 'enabled', 'preference', '2026-02-02T00:00:00Z');
            insNug.run(isoProjA, 'orion', 'enabled', 'preference', '2026-02-02T00:00:00Z');
            const sameValNugs = await unifiedRetrieve({ query: 'aurora orion', project: isoProjA, limit_tokens: 1000 });
            const sameValKeys = sameValNugs.citations.filter(c => c.type === 'nugget').map(c => c.key);
            assert.ok(sameValKeys.includes('aurora') && sameValKeys.includes('orion'), `Expected both aurora and orion nuggets packed, got ${JSON.stringify(sameValKeys)}`);

            // Item 6 (>250 nuggets): current handoff nugget must be retained in governed state
            withTransaction(db, () => {
                for (let i = 0; i < 260; i++) {
                    insNug.run(isoProjA, `pad_${String(i).padStart(3, '0')}`, `val_${i}`, 'preference', '2025-01-01T00:00:00Z');
                }
                insNug.run(isoProjA, 'handoff', 'Active handoff note survives 260 older nuggets', 'handoff', '2026-05-01T00:00:00Z');
            });
            const govStateNug = await unifiedRetrieve({
                mode: 'state',
                project: isoProjA,
                limit_tokens: 1200,
                governance: { active: true }
            });
            assert.ok(govStateNug.content[0].text.includes('Active handoff note survives 260 older nuggets'), 'Current handoff nugget must not be dropped by ASC LIMIT 250');

            // Item 7: manifest FTS count uses ide_agent_memory_fts_docsize
            const ftsBefore = computeKnowledgeScopeManifest(db, { project: isoProjA });
            db.exec(`INSERT INTO ide_agent_memory_fts(ide_agent_memory_fts) VALUES ('delete-all')`);
            const ftsAfter = computeKnowledgeScopeManifest(db, { project: isoProjA });
            assert.equal(ftsAfter.fts_indexed_count, 0, 'FTS count must reflect cleared _docsize table');
            assert.notEqual(ftsAfter.manifest_hash, ftsBefore.manifest_hash, 'Clearing FTS index must change manifest hash');
            db.exec(`INSERT INTO ide_agent_memory_fts(ide_agent_memory_fts) VALUES ('rebuild')`);

            // Item 3: governed temporal retrieval rejects unapproved SUPERSEDED rows
            const supOld = Number(insMem.run(isoProjA, 'decision', 'History aurora superseded old blue replica', '[]', 'SUPERSEDED', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z').lastInsertRowid);
            const supNew = Number(insMem.run(isoProjA, 'decision', 'History aurora replacement green replica', '[]', 'INVALIDATED', '2026-01-05T00:00:00Z', '2026-01-05T00:00:00Z').lastInsertRowid);
            db.prepare(`UPDATE ide_agent_memory SET superseded_by = ? WHERE id = ?`).run(supNew, supOld);
            db.prepare(`UPDATE ide_agent_memory SET supersedes_id = ? WHERE id = ?`).run(supOld, supNew);
            const supMan = computeKnowledgeScopeManifest(db, { project: isoProjA, snapshot_ids: [supOld] });
            assert.deepEqual(supMan.approved_ids, []);
            const govSupRes = await unifiedRetrieve({
                query: 'history aurora blue replica',
                project: isoProjA,
                include_lineage: true,
                governance: { active: true, snapshot_ids: [supOld], expected_manifest_hash: supMan.manifest_hash }
            });
            assert.equal(govSupRes.epistemic_status, 'NO_KNOWN_SUPPORT');
            assert.equal(govSupRes.citations.length, 0, 'Governed temporal retrieval must never admit unapproved SUPERSEDED row');

            // Item 10: lineage suppression on default retrieval, include_lineage:false & cross-category filter
            const linOld = Number(insMem.run(isoProjA, 'lesson', 'Use blue database replica cluster', '[]', 'SUPERSEDED', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z').lastInsertRowid);
            const linNew = Number(insMem.run(isoProjA, 'decision', 'Use green database replica cluster', '[]', 'ACTIVE', '2026-01-10T00:00:00Z', '2026-01-10T00:00:00Z').lastInsertRowid);
            db.prepare(`UPDATE ide_agent_memory SET superseded_by = ? WHERE id = ?`).run(linNew, linOld);
            db.prepare(`UPDATE ide_agent_memory SET supersedes_id = ? WHERE id = ?`).run(linOld, linNew);
            const defaultLinRes = await unifiedRetrieve({ query: 'database replica cluster', project: isoProjA, limit_tokens: 1000 });
            assert.ok(!defaultLinRes.content[0].text.includes('blue database replica'), 'Default non-temporal retrieval must not expose superseded ancestor text');
            const suppressedLinRes = await unifiedRetrieve({ query: 'history database replica cluster', project: isoProjA, include_lineage: false, limit_tokens: 1000 });
            assert.ok(!suppressedLinRes.content[0].text.includes('blue database replica'), 'include_lineage:false must suppress superseded ancestor text');
            const catLinRes = await unifiedRetrieve({ query: 'history database replica cluster', project: isoProjA, category: 'decision', include_lineage: true, limit_tokens: 1000 });
            assert.ok(!catLinRes.content[0].text.includes('blue database replica'), 'Category-filtered lineage must exclude old-category ancestor');

            // Item 4: governed state fail-closed on nugget SQLite read error
            const origPrepare = db.prepare.bind(db);
            db.prepare = (sql) => {
                if (typeof sql === 'string' && sql.includes('ide_agent_nuggets') && !sql.includes('sqlite_master')) {
                    const origStmt = origPrepare(sql);
                    return {
                        ...origStmt,
                        all: () => { throw new Error('Simulated SQLITE_BUSY on nuggets'); },
                        get: () => { throw new Error('Simulated SQLITE_BUSY on nuggets'); }
                    };
                }
                return origPrepare(sql);
            };
            const busyStateRes = await unifiedRetrieve({
                mode: 'state',
                project: isoProjA,
                governance: { active: true }
            });
            db.prepare = origPrepare;
            assert.equal(busyStateRes.epistemic_status, 'GOVERNANCE_BLOCKED', 'Governed state nugget DB error must fail closed');
            assert.equal(busyStateRes.governance.block_reason, 'MANIFEST_EVALUATION_ERROR');

            // Item 9: ordinary state retrieval propagates category filter
            insMem.run(isoProjA, 'bug', 'Critical parser panic bug', '[]', 'ACTIVE', '2026-03-01T00:00:00Z', '2026-03-01T00:00:00Z');
            insMem.run(isoProjA, 'invariant', 'Unrelated standing invariant sentinel', '[]', 'ACTIVE', '2026-03-01T00:00:00Z', '2026-03-01T00:00:00Z');
            const bugState = await unifiedRetrieve({ mode: 'state', category: 'bug', project: isoProjA, limit_tokens: 1000 });
            assert.ok(bugState.content[0].text.includes('Critical parser panic bug'));
            assert.ok(!bugState.content[0].text.includes('Unrelated standing invariant sentinel'), 'Ordinary mode=state must respect category filter');

            // Item 12: small positive limit_tokens < 100 honored
            const tinyRes = await unifiedRetrieve({ query: 'nonexistenttopicxyz', project: isoProjA, limit_tokens: 5 });
            assert.ok(estimateTokens(tinyRes.content[0].text) <= 5, `Expected <= 5 tokens, got ${estimateTokens(tinyRes.content[0].text)}`);

            // Item 13: truncated evidence grounding accuracy
            const truncProj = `test_v200_trunc_${runId}`;
            const truncDb = await getProjectDb(truncProj);
            const truncRowId = Number(truncDb.prepare(`
                INSERT INTO ide_agent_memory (project, category, content, tags, status, created_at, updated_at)
                VALUES (?, 'decision', ?, '[]', 'ACTIVE', '2026-03-01T00:00:00Z', '2026-03-01T00:00:00Z')
            `).run(truncProj, `${'Background filler prose. '.repeat(35)}Orion quartz deployment`).lastInsertRowid);
            const truncRes = await unifiedRetrieve({ query: 'Orion quartz deployment', project: truncProj, limit_tokens: 120 });
            const truncBodyIdx = truncRes.content[0].text.indexOf('### [MEMORY]');
            const truncBody = truncBodyIdx >= 0 ? truncRes.content[0].text.slice(truncBodyIdx) : '';
            assert.ok(!truncBody.includes('quartz'), 'Sanity: quartz must be truncated out of packed memory body at 120 tokens');
            assert.ok(
                truncRes.attribute_grounding.unattested_user_terms.includes('quartz') || truncRes.attribute_grounding.max_joint_user_coverage < 1,
                `Truncated tail terms must not remain fully grounded: ${JSON.stringify(truncRes.attribute_grounding)}`
            );
            assert.ok(truncRowId > 0);
            ephemeralProjects.push(truncProj);

            // Item 15: boundary lexical floor (api must not match capital)
            const bndProj = `test_v200_bnd_${runId}`;
            const bndDb = await getProjectDb(bndProj);
            bndDb.prepare(`
                INSERT INTO ide_agent_memory (project, category, content, tags, status, created_at, updated_at)
                VALUES (?, 'decision', 'The capital is Lisbon', '[]', 'ACTIVE', '2026-03-01T00:00:00Z', '2026-03-01T00:00:00Z')
            `).run(bndProj);
            const bndRes = await unifiedRetrieve({ query: 'api', project: bndProj, limit_tokens: 500 });
            assert.equal(bndRes.epistemic_status, 'NO_KNOWN_SUPPORT', 'Substring "api" inside "capital" must not produce SUPPORTED');
            ephemeralProjects.push(bndProj);

            // Item 16: sequence-order earliest-to-latest renders chronological timeline
            assert.equal(isSequenceOrderQuery('Aurora launch from earliest to latest'), true);
            assert.equal(isTemporalOrLineageQuery('Aurora launch from earliest to latest'), true);
            const seqProj = `test_v200_seq_${runId}`;
            const seqDb = await getProjectDb(seqProj);
            seqDb.prepare(`INSERT INTO ide_agent_memory (project, category, content, tags, status, created_at, updated_at) VALUES (?, 'decision', 'Aurora launch phase one completed', '[]', 'ACTIVE', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run(seqProj);
            seqDb.prepare(`INSERT INTO ide_agent_memory (project, category, content, tags, status, created_at, updated_at) VALUES (?, 'decision', 'Aurora launch phase two completed', '[]', 'ACTIVE', '2026-02-01T00:00:00Z', '2026-02-01T00:00:00Z')`).run(seqProj);
            const seqRes = await unifiedRetrieve({ query: 'Aurora launch from earliest to latest', project: seqProj, limit_tokens: 1000 });
            assert.ok(seqRes.content[0].text.includes('Chronological Event Sequence'), 'earliest-to-latest query must render chronological timeline');
            ephemeralProjects.push(seqProj);

            // Item 11: large dialogue store preserves requested state briefing when include_state:true
            const dlgProj = `test_v200_dlg_${runId}`;
            const dlgDb = await getProjectDb(dlgProj);
            const insDlg = dlgDb.prepare(`INSERT INTO ide_agent_memory (project, category, content, tags, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'ACTIVE', '2026-03-01T00:00:00Z', '2026-03-01T00:00:00Z')`);
            withTransaction(dlgDb, () => {
                for (let i = 1; i <= 30; i++) {
                    insDlg.run(dlgProj, 'decision', `[Session ${i}] USER: Orion status update ${i} | ASSISTANT: Logged.`, `["session-${i}"]`);
                }
                insDlg.run(dlgProj, 'invariant', '[Session 31] USER: Always deploy using Jasper | ASSISTANT: Noted.', '["session-31"]');
            });
            const dlgStateRes = await unifiedRetrieve({ query: 'Orion', project: dlgProj, include_state: true, limit_tokens: 2000 });
            assert.ok(dlgStateRes.content[0].text.includes('Always deploy using Jasper'), 'include_state:true must retain invariant briefing on large dialogue stores');
            ephemeralProjects.push(dlgProj);

            // Item 5: final conflict recomputation beats pre-packing top-10 cap
            const confProj = `test_v200_conf_${runId}`;
            const confDb = await getProjectDb(confProj);
            const insConf = confDb.prepare(`INSERT INTO ide_agent_memory (project, category, content, tags, status, created_at, updated_at) VALUES (?, 'decision', ?, '[]', 'ACTIVE', ?, ?)`);
            insConf.run(confProj, 'Aurora ledger policy is enabled always.', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
            insConf.run(confProj, 'Aurora ledger policy is disabled never.', '2026-02-01T00:00:00Z', '2026-02-01T00:00:00Z');
            for (let i = 0; i < 12; i++) {
                insConf.run(confProj, `Zephyr unrelated topic${i} mode is enabled always.`, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
                insConf.run(confProj, `Zephyr unrelated topic${i} mode is disabled never.`, '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z');
            }
            const confRes = await unifiedRetrieve({ query: 'Aurora ledger policy', project: confProj, limit_tokens: 260 });
            assert.equal(confRes.epistemic_status, 'CONFLICTED', 'Final packed opposing pair must report CONFLICTED');
            assert.ok(confRes.conflicts.length >= 1);
            ephemeralProjects.push(confProj);

            // Item 19: strict HYDRADB_ALLOW_TEST_PUSH='false' disables remote HydraDB retrieval for test_* projects
            process.env.HYDRADB_BASE_URL = 'http://127.0.0.1:1';
            process.env.HYDRADB_API_KEY = 'dummy-key';
            process.env.HYDRADB_ALLOW_TEST_PUSH = 'false';
            let hydraFetchCalled = false;
            globalThis.fetch = async (url, opts) => {
                if (String(url).includes('127.0.0.1:1')) hydraFetchCalled = true;
                return origFetch(url, opts);
            };
            await unifiedRetrieve({ query: 'Orion retention', project: isoProjA, limit_tokens: 500 });
            assert.equal(hydraFetchCalled, false, 'HYDRADB_ALLOW_TEST_PUSH=false must block remote HydraDB fetch for test_* projects');

            // Item 5: governed clue retry cannot escape verified snapshot during remote HydraDB await
            const snapProj = `test_v200_snap_clue_${runId}`;
            const snapDb = await getProjectDb(snapProj);
            const snapRow1 = Number(snapDb.prepare(`INSERT INTO ide_agent_memory (project, category, content, tags, status, created_at, updated_at) VALUES (?, 'decision', 'Orion retention quota confirmed', '[]', 'ACTIVE', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run(snapProj).lastInsertRowid);
            const snapRow2 = Number(snapDb.prepare(`INSERT INTO ide_agent_memory (project, category, content, tags, status, created_at, updated_at) VALUES (?, 'decision', 'Unrelated office supplies note', '[]', 'ACTIVE', '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z')`).run(snapProj).lastInsertRowid);
            const snapMan = computeKnowledgeScopeManifest(snapDb, { project: snapProj, snapshot_ids: [snapRow1, snapRow2], allow_remote_hydra: true });
            process.env.HYDRADB_ALLOW_TEST_PUSH = 'true';
            let mutatedDuringAwait = false;
            globalThis.fetch = async (url, opts) => {
                if (String(url).includes('127.0.0.1:1')) {
                    // Simulate concurrent mutation during remote await
                    snapDb.prepare(`UPDATE ide_agent_memory SET content = 'Orion ledger changed AFTER approval' WHERE id = ?`).run(snapRow2);
                    mutatedDuringAwait = true;
                    return new Response(JSON.stringify({ chunks: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                }
                return origFetch(url, opts);
            };
            const snapRetryRes = await unifiedRetrieve({
                query: 'Orion retention quota ledger',
                project: snapProj,
                limit_tokens: 900,
                enable_conditional_clue_retry: true,
                governance: {
                    active: true,
                    snapshot_ids: [snapRow1, snapRow2],
                    allow_remote_hydra: true,
                    expected_manifest_hash: snapMan.manifest_hash
                }
            });
            assert.equal(mutatedDuringAwait, true, 'Mocked HydraDB fetch must fire and mutate row #2 during await');
            assert.ok(!snapRetryRes.content[0].text.includes('changed AFTER approval'), 'Governed clue retry must never rescue post-approval mutated rows');
            ephemeralProjects.push(snapProj);

            ephemeralProjects.push(isoProjA, isoProjB);
        } finally {
            globalThis.fetch = origFetch;
            if (prevSqlitePath === undefined) delete process.env.SQLITE_PATH;
            else process.env.SQLITE_PATH = prevSqlitePath;
            if (prevHydraUrl === undefined) delete process.env.HYDRADB_BASE_URL;
            else process.env.HYDRADB_BASE_URL = prevHydraUrl;
            if (prevHydraKey === undefined) delete process.env.HYDRADB_API_KEY;
            else process.env.HYDRADB_API_KEY = prevHydraKey;
            if (prevHydraTest === undefined) delete process.env.HYDRADB_ALLOW_TEST_PUSH;
            else process.env.HYDRADB_ALLOW_TEST_PUSH = prevHydraTest;
        }
    });

    await t.test('9. R02 Lens 3 E2E regressions: graph rescue isolation, legacy lineage isolation, transient PRAGMA retry, scoped FTS manifest, post-await revalidation, handoff key priority, truncated grounding, Hydra unsafe IDs/timestamps/sync_uuid dedup', async () => {
        const origFetch = globalThis.fetch;
        const prevSqlitePath = process.env.SQLITE_PATH;
        const prevHydraUrl = process.env.HYDRADB_BASE_URL;
        const prevHydraKey = process.env.HYDRADB_API_KEY;
        const prevHydraTest = process.env.HYDRADB_ALLOW_TEST_PUSH;
        const prevMockEmb = process.env.MOCK_EMBEDDINGS;
        const prevOllamaUrl = process.env.OLLAMA_URL;
        const prevEmbedUrl = process.env.EMBEDDING_URL;
        const prevOpenRouter = process.env.OPENROUTER_API_KEY;

        const r2SharedPath = path.join(os.tmpdir(), `krusch_r2_shared_${runId}.db`);
        const { DatabaseSync } = await import('node:sqlite');
        try {
            // Item 1 (E2E): relational graph rescue must never pull projB #2 into projA
            const gDb = new DatabaseSync(r2SharedPath);
            gDb.exec(`
                CREATE TABLE ide_agent_memory (
                    id INTEGER PRIMARY KEY,
                    project TEXT,
                    category TEXT,
                    content TEXT,
                    tags TEXT,
                    provenance TEXT,
                    status TEXT,
                    supersedes_id INTEGER,
                    superseded_by INTEGER,
                    invalidated_reason TEXT,
                    sync_uuid TEXT,
                    created_at TEXT,
                    updated_at TEXT,
                    embedding TEXT,
                    embedding_blob BLOB
                );
                CREATE TABLE ide_agent_nuggets (
                    key TEXT NOT NULL,
                    project TEXT,
                    kind TEXT NOT NULL DEFAULT 'project',
                    value TEXT NOT NULL,
                    created_at TEXT,
                    updated_at TEXT
                );
                CREATE VIRTUAL TABLE ide_agent_memory_fts USING fts5(content, tags, content='ide_agent_memory', content_rowid='id', tokenize='porter unicode61');
                CREATE TRIGGER ide_agent_memory_ai AFTER INSERT ON ide_agent_memory BEGIN
                    INSERT INTO ide_agent_memory_fts(rowid, content, tags) VALUES (new.id, new.content, new.tags);
                END;
                CREATE TRIGGER ide_agent_memory_au AFTER UPDATE ON ide_agent_memory BEGIN
                    INSERT INTO ide_agent_memory_fts(ide_agent_memory_fts, rowid, content, tags) VALUES('delete', old.id, old.content, old.tags);
                    INSERT INTO ide_agent_memory_fts(rowid, content, tags) VALUES (new.id, new.content, new.tags);
                END;
            `);
            const insG = gDb.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, tags, status, sync_uuid, created_at, updated_at) VALUES (?, ?, 'decision', ?, '[]', 'ACTIVE', ?, ?, ?)`);
            insG.run(1, 'projA', 'Aurora ledger see Memory #2 rule INV-42', 'uuid-a-1', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
            insG.run(2, 'projB', 'Aurora ledger confidential beta secrets INV-42', 'uuid-b-2', '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z');
            gDb.close();

            process.env.SQLITE_PATH = r2SharedPath;
            const sharedDb = await getProjectDb('projA');

            const rescueRes = await unifiedRetrieve({ query: 'Aurora ledger', project: 'projA', limit_tokens: 900 });
            assert.ok(!rescueRes.content[0].text.includes('confidential beta secrets'), 'Default fusion relational rescue must not leak projB #2 into projA');
            assert.ok(!rescueRes.citations.some(c => Number(c.id) === 2), 'projB #2 must not appear in projA citations');

            // Item 2 (E2E): legacy NULL memory superseded by projB ACTIVE memory must not leak into projA
            sharedDb.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, tags, status, superseded_by, created_at, updated_at) VALUES (30, NULL, 'decision', 'Legacy v1 atlas spec', '[]', 'SUPERSEDED', 31, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
            sharedDb.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, tags, status, supersedes_id, created_at, updated_at) VALUES (31, 'projB', 'decision', 'Confidential beta atlas v2', '[]', 'ACTIVE', 30, '2026-02-01T00:00:00Z', '2026-02-01T00:00:00Z')`).run();
            const linNoInc = await unifiedRetrieve({ query: 'atlas spec', project: 'projA', include_lineage: false, limit_tokens: 900 });
            const linYesInc = await unifiedRetrieve({ query: 'atlas spec history', project: 'projA', include_lineage: true, limit_tokens: 900 });
            assert.ok(!linNoInc.content[0].text.includes('Confidential beta atlas v2'), 'include_lineage:false must not leak projB replacement');
            assert.ok(!linYesInc.content[0].text.includes('Confidential beta atlas v2'), 'include_lineage:true must not leak projB replacement');
            assert.ok(!linYesInc.chronological_order.includes(31), 'projB replacement ID must not appear in projA chronological_order');

            // Item 6 (E2E): inserting unrelated projB memory must NOT invalidate projA's lock_corpus_index manifest
            const manA1 = computeKnowledgeScopeManifest(sharedDb, { project: 'projA', lock_corpus_index: true });
            sharedDb.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, tags, status, created_at, updated_at) VALUES (40, 'projB', 'decision', 'Unrelated projB delta entry', '[]', 'ACTIVE', '2026-03-01T00:00:00Z', '2026-03-01T00:00:00Z')`).run();
            const manARes = await unifiedRetrieve({
                query: 'Aurora ledger',
                project: 'projA',
                limit_tokens: 900,
                governance: {
                    active: true,
                    lock_corpus_index: true,
                    expected_manifest_hash: manA1.manifest_hash
                }
            });
            assert.notEqual(manARes.epistemic_status, 'GOVERNANCE_BLOCKED', `Unrelated projB insert must not invalidate projA manifest: ${JSON.stringify(manARes.governance)}`);

            // Item 8 (E2E): governed state handoff-first sort prioritizes key='handoff' with kind='project'
            const insNug = sharedDb.prepare(`INSERT INTO ide_agent_nuggets (key, project, kind, value, created_at, updated_at) VALUES (?, 'projA', 'project', ?, ?, ?)`);
            insNug.run('handoff', 'Resume deploying Aurora v2 after QA', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
            for (let i = 1; i <= 22; i++) {
                insNug.run(`note-${String(i).padStart(2, '0')}`, `Ordinary nugget ${i}`, '2026-06-01T00:00:00Z', `2026-06-${String(Math.min(28, i)).padStart(2, '0')}T00:00:00Z`);
            }
            const govStateNug = await unifiedRetrieve({
                query: '*',
                mode: 'state',
                project: 'projA',
                limit_tokens: 2400,
                governance: { active: true }
            });
            assert.ok(govStateNug.content[0].text.includes('Resume deploying Aurora v2 after QA'), 'key=handoff (kind=project) must survive top-20 governed state nugget cutoff');

            // Item 9 (E2E): truncated packed evidence AND truncated governed state evidence must not report GROUNDED / coverage 1
            const truncE2eProj = `test_r2_trunc_${runId}`;
            const truncE2eDb = await getProjectDb(truncE2eProj);
            truncE2eDb.prepare(`INSERT INTO ide_agent_memory (project, category, content, tags, status, created_at, updated_at) VALUES (?, 'decision', ?, '[]', 'ACTIVE', '2026-03-01T00:00:00Z', '2026-03-01T00:00:00Z')`)
                .run(truncE2eProj, `Orion ${'Background filler prose. '.repeat(35)}quartz deployment`);
            const truncPackedRes = await unifiedRetrieve({
                query: 'Orion quartz deployment',
                project: truncE2eProj,
                limit_tokens: 120
            });
            assert.notEqual(truncPackedRes.attribute_grounding.status, 'GROUNDED', `Truncated packed evidence must not be GROUNDED: ${JSON.stringify(truncPackedRes.attribute_grounding)}`);
            assert.ok(truncPackedRes.attribute_grounding.max_joint_user_coverage < 1, `Expected <1 coverage, got ${truncPackedRes.attribute_grounding.max_joint_user_coverage}`);

            const truncStateRes = await unifiedRetrieve({
                query: 'Orion quartz deployment',
                project: truncE2eProj,
                include_state: true,
                limit_tokens: 900,
                governance: { active: true }
            });
            assert.notEqual(truncStateRes.attribute_grounding.status, 'GROUNDED', `Truncated governed state evidence must not be GROUNDED: ${JSON.stringify(truncStateRes.attribute_grounding)}`);
            assert.ok(truncStateRes.attribute_grounding.max_joint_user_coverage < 1, `Expected <1 state coverage, got ${truncStateRes.attribute_grounding.max_joint_user_coverage}`);
            ephemeralProjects.push(truncE2eProj);

            // Item 7 (E2E): governed hybrid include_state without expected_manifest_hash revalidates after embedding await
            const revalProj = `test_r2_reval_${runId}`;
            const revalDb = await getProjectDb(revalProj);
            const revalTargetId = Number(revalDb.prepare(`INSERT INTO ide_agent_memory (project, category, content, tags, status, created_at, updated_at) VALUES (?, 'decision', 'Quasar baseline setting alpha', '[]', 'ACTIVE', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run(revalProj).lastInsertRowid);
            for (let i = 1; i <= 6; i++) {
                revalDb.prepare(`INSERT INTO ide_agent_memory (project, category, content, tags, status, created_at, updated_at) VALUES (?, 'decision', ?, '[]', 'ACTIVE', '2026-02-01T00:00:00Z', '2026-02-01T00:00:00Z')`).run(revalProj, `Newer state item ${i}`);
            }
            process.env.MOCK_EMBEDDINGS = '0';
            process.env.OLLAMA_URL = 'http://127.0.0.1:19999';
            delete process.env.EMBEDDING_URL;
            delete process.env.OPENROUTER_API_KEY;
            let mutatedDuringEmbed = false;
            globalThis.fetch = async (url, opts) => {
                if (String(url).includes('/api/embed')) {
                    mutatedDuringEmbed = true;
                    revalDb.prepare(`UPDATE ide_agent_memory SET content = 'Quasar MUTATED during embed await' WHERE id = ?`).run(revalTargetId);
                    const vec = Array.from({ length: 1024 }, (_, idx) => Math.sin(idx + 1) * 0.05);
                    return new Response(JSON.stringify({ embeddings: [vec] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                }
                return origFetch(url, opts);
            };
            const revalRes = await unifiedRetrieve({
                query: 'Quasar baseline setting',
                project: revalProj,
                include_state: true,
                limit_tokens: 1200,
                governance: { active: true }
            });
            assert.equal(mutatedDuringEmbed, true, 'Embedding fetch hook must fire and mutate DB during await');
            assert.equal(revalRes.epistemic_status, 'GOVERNANCE_BLOCKED');
            assert.equal(revalRes.governance?.block_reason, 'MANIFEST_MISMATCH');
            ephemeralProjects.push(revalProj);
            process.env.MOCK_EMBEDDINGS = prevMockEmb ?? '1';
            if (prevOllamaUrl === undefined) delete process.env.OLLAMA_URL;
            else process.env.OLLAMA_URL = prevOllamaUrl;

            // Item 3 (E2E): transient SQLITE_BUSY on first PRAGMA table_info fails closed and retries on next call
            const origSharedPrepare = sharedDb.prepare.bind(sharedDb);
            const busyProj = `test_r2_busy_${runId}`;
            const busyDbPath = path.join(os.tmpdir(), `krusch_r2_busy_${runId}.db`);
            const rawBusy = new DatabaseSync(busyDbPath);
            rawBusy.exec(`
                CREATE TABLE ide_agent_memory (
                    id INTEGER PRIMARY KEY,
                    project TEXT,
                    category TEXT,
                    content TEXT,
                    tags TEXT,
                    status TEXT,
                    created_at TEXT,
                    updated_at TEXT,
                    embedding TEXT,
                    embedding_blob BLOB
                );
                CREATE TABLE ide_agent_nuggets (
                    key TEXT NOT NULL,
                    project TEXT,
                    kind TEXT NOT NULL DEFAULT 'project',
                    value TEXT NOT NULL,
                    created_at TEXT,
                    updated_at TEXT
                );
            `);
            rawBusy.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, tags, status, created_at, updated_at) VALUES (1, 'projA', 'decision', 'Alpha secret item', '[]', 'ACTIVE', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
            rawBusy.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, tags, status, created_at, updated_at) VALUES (2, 'projB', 'decision', 'Beta secret item', '[]', 'ACTIVE', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
            rawBusy.close();
            process.env.SQLITE_PATH = busyDbPath;
            const busyHandle = await getProjectDb(busyProj);
            const origBusyPrepare = busyHandle.prepare.bind(busyHandle);
            let busyThrewOnce = false;
            busyHandle.prepare = (sql) => {
                if (!busyThrewOnce && String(sql).includes('PRAGMA table_info(ide_agent_memory)')) {
                    busyThrewOnce = true;
                    throw new Error('SQLITE_BUSY: database is locked');
                }
                return origBusyPrepare(sql);
            };
            const busyFirst = await unifiedRetrieve({ query: '*', mode: 'state', project: 'projA', limit_tokens: 900, governance: { active: true } });
            assert.equal(busyThrewOnce, true);
            assert.equal(busyFirst.epistemic_status, 'GOVERNANCE_BLOCKED');
            assert.equal(busyFirst.governance?.block_reason, 'MANIFEST_EVALUATION_ERROR');
            const busySecond = await unifiedRetrieve({ query: '*', mode: 'state', project: 'projA', limit_tokens: 900, governance: { active: true } });
            assert.ok(busySecond.content[0].text.includes('Alpha secret item'));
            assert.ok(!busySecond.content[0].text.includes('Beta secret item'), 'Recovered PRAGMA lookup must isolate projA from projB');
            void origSharedPrepare;

            // Items 10a, 10b & 12 (E2E): Hydra unsafe-int IDs, timestamps, and sync_uuid dedup precedence over local_id
            process.env.SQLITE_PATH = r2SharedPath;
            process.env.HYDRADB_BASE_URL = 'http://127.0.0.1:29999';
            process.env.HYDRADB_API_KEY = 'dummy-key';
            process.env.HYDRADB_ALLOW_TEST_PUSH = 'true';
            globalThis.fetch = async (url, opts) => {
                if (String(url).includes('127.0.0.1:29999')) {
                    return new Response(JSON.stringify({
                        chunks: [
                            {
                                id: '9007199254740992',
                                text: 'Hydra cobalt ledger sync is enabled always.',
                                timestamp: '2026-01-10T00:00:00Z',
                                score: 0.85,
                                tenant_metadata: { status: 'ACTIVE', category: 'decision', sync_uuid: 'remote-big-1' }
                            },
                            {
                                id: '9007199254740993',
                                text: 'Hydra cobalt ledger sync is disabled never.',
                                timestamp: '2026-12-10T00:00:00Z',
                                score: 0.84,
                                tenant_metadata: { status: 'ACTIVE', category: 'decision', sync_uuid: 'remote-big-2' }
                            },
                            {
                                id: 'hydra-a',
                                text: 'Hydra quartz cluster mode is enabled always.',
                                timestamp: '2026-12-20T00:00:00Z',
                                created_at: '2026-12-20T00:00:00Z',
                                score: 0.83,
                                tenant_metadata: { status: 'ACTIVE', category: 'decision', sync_uuid: 'remote-ts-a' }
                            },
                            {
                                id: 'hydra-z',
                                text: 'Hydra quartz cluster mode is disabled never.',
                                timestamp: '2026-01-20T00:00:00Z',
                                created_at: '2026-01-20T00:00:00Z',
                                score: 0.82,
                                tenant_metadata: { status: 'ACTIVE', category: 'decision', sync_uuid: 'remote-ts-z' }
                            },
                            {
                                id: '1',
                                local_id: 1,
                                text: 'Remote replica unique note colliding on local_id 1',
                                timestamp: '2026-05-01T00:00:00Z',
                                score: 0.80,
                                tenant_metadata: { status: 'ACTIVE', category: 'decision', sync_uuid: 'uuid-distinct-remote-1' }
                            }
                        ]
                    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                }
                return origFetch(url, opts);
            };
            const hydraRes = await unifiedRetrieve({ query: 'Hydra cobalt quartz remote replica', project: 'projA', limit_tokens: 2000 });
            const bigConf = hydraRes.conflicts.find(c => c.memory_ids.includes('9007199254740992'));
            assert.ok(bigConf, `Expected conflict for unsafe-int IDs: ${JSON.stringify(hydraRes.conflicts)}`);
            assert.deepEqual(bigConf.memory_ids, ['9007199254740992', '9007199254740993']);
            assert.ok(hydraRes.chronological_order.includes('9007199254740992') && hydraRes.chronological_order.includes('9007199254740993'));

            const tsConf = hydraRes.conflicts.find(c => c.memory_ids.includes('hydra-a') && c.memory_ids.includes('hydra-z'));
            assert.ok(tsConf, `Expected conflict for hydra-a/hydra-z: ${JSON.stringify(hydraRes.conflicts)}`);
            assert.equal(tsConf.newer_id, 'hydra-a', 'December 2026 hydra-a must beat January 2026 hydra-z');
            assert.equal(tsConf.older_id, 'hydra-z');

            assert.ok(hydraRes.content[0].text.includes('Remote replica unique note colliding on local_id 1'), 'Different sync_uuid must prevent local_id fallback dedup');
            ephemeralProjects.push(busyProj);
        } finally {
            globalThis.fetch = origFetch;
            if (prevSqlitePath === undefined) delete process.env.SQLITE_PATH;
            else process.env.SQLITE_PATH = prevSqlitePath;
            if (prevHydraUrl === undefined) delete process.env.HYDRADB_BASE_URL;
            else process.env.HYDRADB_BASE_URL = prevHydraUrl;
            if (prevHydraKey === undefined) delete process.env.HYDRADB_API_KEY;
            else process.env.HYDRADB_API_KEY = prevHydraKey;
            if (prevHydraTest === undefined) delete process.env.HYDRADB_ALLOW_TEST_PUSH;
            else process.env.HYDRADB_ALLOW_TEST_PUSH = prevHydraTest;
            if (prevMockEmb === undefined) delete process.env.MOCK_EMBEDDINGS;
            else process.env.MOCK_EMBEDDINGS = prevMockEmb;
            if (prevOllamaUrl === undefined) delete process.env.OLLAMA_URL;
            else process.env.OLLAMA_URL = prevOllamaUrl;
            if (prevEmbedUrl === undefined) delete process.env.EMBEDDING_URL;
            else process.env.EMBEDDING_URL = prevEmbedUrl;
            if (prevOpenRouter === undefined) delete process.env.OPENROUTER_API_KEY;
            else process.env.OPENROUTER_API_KEY = prevOpenRouter;
            try { fs.rmSync(r2SharedPath, { force: true }); } catch {}
            try { fs.rmSync(path.join(os.tmpdir(), `krusch_r2_busy_${runId}.db`), { force: true }); } catch {}
        }
    });

    await t.test('10. R03 Lens 3 regressions: local state label isolation, assertValidExplicitProject, truncated tag/lineage exclusion, Hydra ID collision & duplicate sync_uuid dedup', async () => {
        const { DatabaseSync } = await import('node:sqlite');
        const origFetch = globalThis.fetch;
        const prevSqlitePath = process.env.SQLITE_PATH;
        const prevHydraUrl = process.env.HYDRADB_BASE_URL;
        const prevHydraKey = process.env.HYDRADB_API_KEY;
        const prevHydraTest = process.env.HYDRADB_ALLOW_TEST_PUSH;
        const prevMockEmb = process.env.MOCK_EMBEDDINGS;
        const prevOllamaUrl = process.env.OLLAMA_URL;
        const prevEmbedUrl = process.env.EMBEDDING_URL;
        const prevOpenRouter = process.env.OPENROUTER_API_KEY;

        const r3DbPath = path.join(os.tmpdir(), `krusch_r3_l3_${Date.now()}_${process.pid}.db`);
        try {
            process.env.MOCK_EMBEDDINGS = '1';
            delete process.env.OLLAMA_URL;
            delete process.env.EMBEDDING_URL;
            delete process.env.OPENROUTER_API_KEY;

            // Item 6: assertValidExplicitProject at unifiedRetrieve entry
            for (const badProj of ['  projA  ', '   ', '../evil', 'a/b', 'a%b']) {
                await assert.rejects(
                    () => unifiedRetrieve({ query: '*', project: badProj }),
                    /Invalid project identifier/,
                    `Expected InvalidParams rejection for explicit project ${JSON.stringify(badProj)}`
                );
            }

            // Prepare fresh SQLite DB for items 1, 8, 10, 11
            const r3Db = new DatabaseSync(r3DbPath);
            r3Db.exec(`
                CREATE TABLE ide_agent_memory (
                    id INTEGER PRIMARY KEY,
                    project TEXT,
                    category TEXT,
                    content TEXT,
                    tags TEXT,
                    status TEXT,
                    sync_uuid TEXT,
                    supersedes_id INTEGER,
                    superseded_by INTEGER,
                    invalidated_reason TEXT,
                    provenance TEXT,
                    embedding TEXT,
                    embedding_blob BLOB,
                    created_at TEXT,
                    updated_at TEXT
                );
                CREATE VIRTUAL TABLE ide_agent_memory_fts USING fts5(content, tags, content='ide_agent_memory', content_rowid='id');
                CREATE TRIGGER ide_mem_ai AFTER INSERT ON ide_agent_memory BEGIN
                    INSERT INTO ide_agent_memory_fts(rowid, content, tags) VALUES (new.id, new.content, COALESCE(new.tags, ''));
                END;
                CREATE TABLE ide_agent_nuggets (
                    key TEXT,
                    project TEXT,
                    value TEXT,
                    kind TEXT,
                    created_at TEXT,
                    updated_at TEXT,
                    PRIMARY KEY (key, project)
                );
            `);
            r3Db.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, tags, status, sync_uuid, created_at, updated_at) VALUES (1, 'projA', 'invariant', 'Hydra cobalt ledger sync is enabled always.', '[]', 'ACTIVE', 'local-uuid-1', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
            r3Db.close();

            // Items 10 & 11: Remote Hydra ID collision gets UUID-qualified ID; repeated remote sync_uuid is deduplicated
            process.env.SQLITE_PATH = r3DbPath;
            process.env.HYDRADB_BASE_URL = 'http://127.0.0.1:29998';
            process.env.HYDRADB_API_KEY = 'dummy-key';
            process.env.HYDRADB_ALLOW_TEST_PUSH = 'true';
            globalThis.fetch = async (url, opts) => {
                if (String(url).includes('127.0.0.1:29998')) {
                    return new Response(JSON.stringify({
                        chunks: [
                            {
                                id: '1',
                                local_id: 1,
                                text: 'Hydra cobalt ledger sync is disabled never.',
                                timestamp: '2026-06-01T00:00:00Z',
                                score: 0.90,
                                tenant_metadata: { status: 'ACTIVE', category: 'invariant', sync_uuid: 'other-remote-uuid' }
                            },
                            {
                                id: 'dup-chunk-a',
                                local_id: 1,
                                text: 'Zephyr amber shard replication is enabled always.',
                                timestamp: '2026-02-01T00:00:00Z',
                                score: 0.88,
                                tenant_metadata: { status: 'ACTIVE', category: 'decision', sync_uuid: 'remote-42' }
                            },
                            {
                                id: 'dup-chunk-b',
                                local_id: 1,
                                text: 'Zephyr amber shard replication is disabled never.',
                                timestamp: '2026-07-01T00:00:00Z',
                                score: 0.87,
                                tenant_metadata: { status: 'ACTIVE', category: 'decision', sync_uuid: 'remote-42' }
                            }
                        ]
                    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                }
                return origFetch(url, opts);
            };
            const colRes = await unifiedRetrieve({
                query: 'Hydra cobalt ledger sync zephyr amber shard replication',
                project: 'projA',
                limit_tokens: 2000
            });
            const colConf = colRes.conflicts.find(c =>
                c.memory_ids.includes(1) && c.memory_ids.includes('hydra-other-remote-uuid')
            );
            assert.ok(colConf, `Expected distinct IDs [1, 'hydra-other-remote-uuid'] in conflicts, got ${JSON.stringify(colRes.conflicts)}`);
            assert.ok(colRes.chronological_order.includes(1) && colRes.chronological_order.includes('hydra-other-remote-uuid'));
            assert.ok(!colRes.content[0].text.includes('Memory #1 and Memory #1'), 'Must never collapse distinct UUID-backed memories into Memory #1 and Memory #1');

            const selfDupConf = colRes.conflicts.find(c => c.shared_subject.some(s => String(s).includes('zephyr') || String(s).includes('amber')));
            assert.equal(selfDupConf, undefined, `Duplicate remote sync_uuid 'remote-42' must not contradict itself: ${JSON.stringify(colRes.conflicts)}`);

            // Item 1 (P0): Local state snippet extraction must ignore external **[jean-sre #1]** and match strictly local **#1**
            const r3StateDb = new DatabaseSync(r3DbPath);
            r3StateDb.prepare(`DELETE FROM ide_agent_memory`).run();
            r3StateDb.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, tags, status, created_at, updated_at) VALUES (1, 'projState', 'invariant', 'Orion quartz deployment is active.', '[]', 'ACTIVE', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
            r3StateDb.close();
            // Simulate external jean-sre state DB containing **[jean-sre #1]** decision
            const jeanDbDir = path.join(os.homedir(), 'homelab', 'projects', 'jean-sre', '.agent');
            void jeanDbDir;
            const srcFile = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'src', 'unified-retrieval.js'), 'utf8');
            const fnMatch = srcFile.match(/function extractRetainedStateSnippet[\s\S]*?\n\}/);
            assert.ok(fnMatch, 'extractRetainedStateSnippet must exist');
            const escFnMatch = srcFile.match(/function escapeRegExp[\s\S]*?\n\}/);
            assert.ok(escFnMatch, 'escapeRegExp must exist');
            const extractFn = new Function(`${escFnMatch[0]}; return ${fnMatch[0]};`)();
            const simulatedHeader = [
                '## Recent Decisions',
                '- **[jean-sre #1]**: Unrelated external audit entry',
                '',
                '## Active Invariants',
                '- **#1**: Orion quartz deployment is active.'
            ].join('\n');
            assert.equal(extractFn(simulatedHeader, { type: 'memory', id: 1 }), 'Orion quartz deployment is active.', 'Local memory #1 must match strictly **#1**, never **[jean-sre #1]**');
            assert.equal(extractFn('- **[jean-sre #1]**: Unrelated external audit entry', { type: 'memory', id: 1 }), null, 'Local memory #1 must return null when only external **[jean-sre #1]** is present');
            assert.equal(extractFn(simulatedHeader, { type: 'memory', id: 1, _source: 'jean-sre' }), 'Unrelated external audit entry', 'External jean-sre item must match strictly **[jean-sre #1]**');

            // Item 8 (E2E): Truncated long memory with hidden tags and undisplayed superseded predecessor must NOT report GROUNDED
            const r3TruncDb = new DatabaseSync(r3DbPath);
            r3TruncDb.prepare(`DELETE FROM ide_agent_memory`).run();
            const longBody = `Orion ${'Routine background filler prose to push tail terms past cutoff. '.repeat(28)}quartz deployment`;
            r3TruncDb.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, tags, status, superseded_by, created_at, updated_at) VALUES (1, 'projTrunc', 'decision', 'Orion quartz deployment predecessor', '["quartz","deployment"]', 'SUPERSEDED', 2, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
            r3TruncDb.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, tags, status, supersedes_id, created_at, updated_at) VALUES (2, 'projTrunc', 'decision', ?, '["quartz","deployment"]', 'ACTIVE', 1, '2026-02-01T00:00:00Z', '2026-02-01T00:00:00Z')`).run(longBody);
            r3TruncDb.close();
            process.env.HYDRADB_BASE_URL = '';
            delete process.env.HYDRADB_API_KEY;
            const truncRes = await unifiedRetrieve({
                query: 'Orion quartz deployment',
                project: 'projTrunc',
                limit_tokens: 140,
                include_lineage: true
            });
            assert.notEqual(truncRes.attribute_grounding.status, 'GROUNDED', `Truncated memory with hidden tags/lineage must not be GROUNDED: ${JSON.stringify(truncRes.attribute_grounding)}`);
            assert.ok(truncRes.attribute_grounding.max_joint_user_coverage < 1, `Expected < 1 coverage, got ${truncRes.attribute_grounding.max_joint_user_coverage}`);
            assert.deepEqual(truncRes.attribute_grounding.attested_anchors, ['orion']);
        } finally {
            globalThis.fetch = origFetch;
            if (prevSqlitePath === undefined) delete process.env.SQLITE_PATH;
            else process.env.SQLITE_PATH = prevSqlitePath;
            if (prevHydraUrl === undefined) delete process.env.HYDRADB_BASE_URL;
            else process.env.HYDRADB_BASE_URL = prevHydraUrl;
            if (prevHydraKey === undefined) delete process.env.HYDRADB_API_KEY;
            else process.env.HYDRADB_API_KEY = prevHydraKey;
            if (prevHydraTest === undefined) delete process.env.HYDRADB_ALLOW_TEST_PUSH;
            else process.env.HYDRADB_ALLOW_TEST_PUSH = prevHydraTest;
            if (prevMockEmb === undefined) delete process.env.MOCK_EMBEDDINGS;
            else process.env.MOCK_EMBEDDINGS = prevMockEmb;
            if (prevOllamaUrl === undefined) delete process.env.OLLAMA_URL;
            else process.env.OLLAMA_URL = prevOllamaUrl;
            if (prevEmbedUrl === undefined) delete process.env.EMBEDDING_URL;
            else process.env.EMBEDDING_URL = prevEmbedUrl;
            if (prevOpenRouter === undefined) delete process.env.OPENROUTER_API_KEY;
            else process.env.OPENROUTER_API_KEY = prevOpenRouter;
            try { fs.rmSync(r3DbPath, { force: true }); } catch {}
        }
    });

    await t.test('11. R04 Lens 3 regressions: unchanged primary body lineage clipping, unrendered lineage & stateHeader tags/lineage stripping', async () => {
        const { DatabaseSync } = await import('node:sqlite');
        const prevSqlitePath = process.env.SQLITE_PATH;
        const prevHydraUrl = process.env.HYDRADB_BASE_URL;
        const prevHydraKey = process.env.HYDRADB_API_KEY;
        const prevMockEmb = process.env.MOCK_EMBEDDINGS;
        const prevOllamaUrl = process.env.OLLAMA_URL;
        const prevEmbedUrl = process.env.EMBEDDING_URL;
        const prevOpenRouter = process.env.OPENROUTER_API_KEY;

        const r4DbPath = path.join(os.tmpdir(), `krusch_r4_l3_${Date.now()}_${process.pid}.db`);
        try {
            process.env.MOCK_EMBEDDINGS = '1';
            delete process.env.OLLAMA_URL;
            delete process.env.EMBEDDING_URL;
            delete process.env.OPENROUTER_API_KEY;
            process.env.HYDRADB_BASE_URL = '';
            delete process.env.HYDRADB_API_KEY;

            const r4Db = new DatabaseSync(r4DbPath);
            r4Db.exec(`
                CREATE TABLE ide_agent_memory (
                    id INTEGER PRIMARY KEY,
                    project TEXT,
                    category TEXT,
                    content TEXT,
                    tags TEXT,
                    status TEXT,
                    sync_uuid TEXT,
                    supersedes_id INTEGER,
                    superseded_by INTEGER,
                    invalidated_reason TEXT,
                    provenance TEXT,
                    embedding TEXT,
                    embedding_blob BLOB,
                    created_at TEXT,
                    updated_at TEXT
                );
                CREATE VIRTUAL TABLE ide_agent_memory_fts USING fts5(content, tags, content='ide_agent_memory', content_rowid='id');
                CREATE TRIGGER ide_mem_ai AFTER INSERT ON ide_agent_memory BEGIN
                    INSERT INTO ide_agent_memory_fts(rowid, content, tags) VALUES (new.id, new.content, COALESCE(new.tags, ''));
                END;
                CREATE TABLE ide_agent_nuggets (
                    key TEXT,
                    project TEXT,
                    value TEXT,
                    kind TEXT,
                    created_at TEXT,
                    updated_at TEXT,
                    PRIMARY KEY (key, project)
                );
            `);
            // Astra #3: Active body is short/unchanged ('Orion'); predecessor pushes 'quartz deployment' past its 240-char rendered excerpt
            const longPredecessor = `${'Background archival note filler text for predecessor version. '.repeat(6)}quartz deployment`;
            r4Db.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, tags, status, superseded_by, created_at, updated_at) VALUES (1, 'projR4Clip', 'decision', ?, '[]', 'SUPERSEDED', 2, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run(longPredecessor);
            r4Db.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, tags, status, supersedes_id, created_at, updated_at) VALUES (2, 'projR4Clip', 'decision', 'Orion', '[]', 'ACTIVE', 1, '2026-02-01T00:00:00Z', '2026-02-01T00:00:00Z')`).run();

            // Carbon #1 (packTokenBudget path): Short active body, _temporalMode: false (include_lineage: false), unrendered predecessor
            r4Db.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, tags, status, superseded_by, created_at, updated_at) VALUES (3, 'projR4NoLin', 'decision', 'Orion quartz deployment predecessor', '[]', 'SUPERSEDED', 4, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
            r4Db.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, tags, status, supersedes_id, created_at, updated_at) VALUES (4, 'projR4NoLin', 'decision', 'Orion active status', '[]', 'ACTIVE', 3, '2026-02-01T00:00:00Z', '2026-02-01T00:00:00Z')`).run();

            // Carbon #1 (stateHeader path): Invariant memory whose stateHeader renders only content verbatim (no tags or lineage)
            r4Db.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, tags, status, superseded_by, created_at, updated_at) VALUES (5, 'projR4State', 'invariant', 'Orion quartz deployment predecessor', '[]', 'SUPERSEDED', 6, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
            r4Db.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, tags, status, supersedes_id, created_at, updated_at) VALUES (6, 'projR4State', 'invariant', 'Orion active status', '["quartz","deployment"]', 'ACTIVE', 5, '2026-02-01T00:00:00Z', '2026-02-01T00:00:00Z')`).run();
            r4Db.close();

            process.env.SQLITE_PATH = r4DbPath;

            // Astra #3 E2E
            const clipRes = await unifiedRetrieve({
                query: 'Orion quartz deployment',
                project: 'projR4Clip',
                limit_tokens: 1000,
                include_lineage: true
            });
            const lineageLine = clipRes.content[0].text.split('\n').find(l => l.includes('Lineage History')) || '';
            assert.ok(lineageLine.length > 0, 'Expected Lineage History line to be rendered');
            assert.ok(!lineageLine.includes('quartz deployment'), 'Predecessor tail beyond 240 chars must be clipped in rendered lineage');
            assert.equal(clipRes.attribute_grounding.status, 'UNATTESTED_ATTRIBUTE', `Clipped lineage excerpt must not credit tail terms: ${JSON.stringify(clipRes.attribute_grounding)}`);
            assert.equal(clipRes.attribute_grounding.max_joint_user_coverage, 0.3333);
            assert.deepEqual(clipRes.attribute_grounding.attested_anchors, ['orion']);

            // Carbon #1 (packTokenBudget path) E2E
            const noLinRes = await unifiedRetrieve({
                query: 'Orion quartz deployment',
                project: 'projR4NoLin',
                limit_tokens: 1000,
                include_lineage: false
            });
            assert.notEqual(noLinRes.attribute_grounding.status, 'GROUNDED', `Unrendered lineage must not be credited when include_lineage is false: ${JSON.stringify(noLinRes.attribute_grounding)}`);
            assert.equal(noLinRes.attribute_grounding.max_joint_user_coverage, 0.3333);
            assert.deepEqual(noLinRes.attribute_grounding.attested_anchors, ['orion']);

            // Carbon #1 (stateHeader path) E2E + buildRetainedEvidenceItem unit verification (tags/lineage stripped, _lineageIds kept)
            const stateRes = await unifiedRetrieve({
                query: 'Orion quartz deployment',
                project: 'projR4State',
                limit_tokens: 1000,
                include_state: true,
                include_lineage: false
            });
            assert.equal(stateRes.attribute_grounding.status, 'UNATTESTED_ATTRIBUTE', `Unrendered stateHeader tags/lineage must not be credited: ${JSON.stringify(stateRes.attribute_grounding)}`);
            assert.equal(stateRes.attribute_grounding.max_joint_user_coverage, 0.3333);
            assert.deepEqual(stateRes.attribute_grounding.attested_anchors, ['orion']);

            const srcFile = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'src', 'unified-retrieval.js'), 'utf8');
            const fnMatch = srcFile.match(/function buildRetainedEvidenceItem[\s\S]*?\n\}/);
            assert.ok(fnMatch, 'buildRetainedEvidenceItem must exist');
            const extractDlgFn = new Function('return (t) => ({ hasDialogue: /^user:/im.test(String(t || "")) })')();
            const buildRetained = new Function('extractDialogueTurns', `return ${fnMatch[0]};`)(extractDlgFn);
            const rawItem = {
                type: 'memory',
                id: 6,
                content: 'Orion active status',
                tags: '["quartz","deployment"]',
                lineage: [{ id: 5, status: 'SUPERSEDED', content: 'Orion quartz deployment predecessor' }, { id: 6, status: 'ACTIVE', content: 'Orion active status' }],
                _lineageChain: [{ id: 5, status: 'SUPERSEDED', content: 'Orion quartz deployment predecessor' }, { id: 6, status: 'ACTIVE', content: 'Orion active status' }],
                _lineageText: 'Orion quartz deployment predecessor',
                lineageText: 'Orion quartz deployment predecessor',
                _userStems: new Set(['orion', 'quartz', 'deploy'])
            };
            const strippedStateItem = buildRetained(rawItem, 'Orion active status', { stripTags: true, stripLineage: true });
            assert.equal(strippedStateItem.tags, null);
            assert.equal(strippedStateItem.lineage, undefined);
            assert.equal(strippedStateItem._lineageChain, undefined);
            assert.equal(strippedStateItem._lineageText, '');
            assert.equal(strippedStateItem.lineageText, '');
            assert.equal(strippedStateItem._renderedLineageText, '');
            assert.equal(strippedStateItem._userStems, undefined);
            assert.deepEqual(strippedStateItem._lineageIds, [5, 6], '_lineageIds must be preserved for conflict suppression');
            assert.equal(strippedStateItem._wasTruncated, false);

            const strippedPackItem = buildRetained(rawItem, 'Orion active status', { stripLineage: true, renderedLineageText: '' });
            assert.equal(strippedPackItem.lineage, undefined);
            assert.equal(strippedPackItem._lineageText, '');
            assert.equal(strippedPackItem.lineageText, '');
            assert.equal(strippedPackItem._renderedLineageText, '');
            assert.deepEqual(strippedPackItem._lineageIds, [5, 6]);
        } finally {
            if (prevSqlitePath === undefined) delete process.env.SQLITE_PATH;
            else process.env.SQLITE_PATH = prevSqlitePath;
            if (prevHydraUrl === undefined) delete process.env.HYDRADB_BASE_URL;
            else process.env.HYDRADB_BASE_URL = prevHydraUrl;
            if (prevHydraKey === undefined) delete process.env.HYDRADB_API_KEY;
            else process.env.HYDRADB_API_KEY = prevHydraKey;
            if (prevMockEmb === undefined) delete process.env.MOCK_EMBEDDINGS;
            else process.env.MOCK_EMBEDDINGS = prevMockEmb;
            if (prevOllamaUrl === undefined) delete process.env.OLLAMA_URL;
            else process.env.OLLAMA_URL = prevOllamaUrl;
            if (prevEmbedUrl === undefined) delete process.env.EMBEDDING_URL;
            else process.env.EMBEDDING_URL = prevEmbedUrl;
            if (prevOpenRouter === undefined) delete process.env.OPENROUTER_API_KEY;
            else process.env.OPENROUTER_API_KEY = prevOpenRouter;
            try { fs.rmSync(r4DbPath, { force: true }); } catch {}
        }
    });

    await t.test('12. R05 Lens 3 regressions: lineage speaker boundary isolation, chronological lineage preservation, clue retry & single-item clamp stripping', async () => {
        const { DatabaseSync } = await import('node:sqlite');
        const prevSqlitePath = process.env.SQLITE_PATH;
        const prevHydraUrl = process.env.HYDRADB_BASE_URL;
        const prevHydraKey = process.env.HYDRADB_API_KEY;
        const prevMockEmb = process.env.MOCK_EMBEDDINGS;
        const prevOllamaUrl = process.env.OLLAMA_URL;
        const prevEmbedUrl = process.env.EMBEDDING_URL;
        const prevOpenRouter = process.env.OPENROUTER_API_KEY;

        const r5DbPath = path.join(os.tmpdir(), `krusch_r5_l3_${Date.now()}_${process.pid}.db`);
        try {
            process.env.MOCK_EMBEDDINGS = '1';
            delete process.env.HYDRADB_BASE_URL;
            delete process.env.HYDRADB_API_KEY;
            delete process.env.OLLAMA_URL;
            delete process.env.EMBEDDING_URL;
            delete process.env.OPENROUTER_API_KEY;

            const r5Db = new DatabaseSync(r5DbPath);
            r5Db.exec(`
                CREATE TABLE ide_agent_memory (
                    id INTEGER PRIMARY KEY,
                    project TEXT,
                    category TEXT,
                    content TEXT,
                    tags TEXT,
                    status TEXT,
                    sync_uuid TEXT,
                    supersedes_id INTEGER,
                    superseded_by INTEGER,
                    invalidated_reason TEXT,
                    provenance TEXT,
                    embedding TEXT,
                    embedding_blob BLOB,
                    created_at TEXT,
                    updated_at TEXT
                );
                CREATE VIRTUAL TABLE ide_agent_memory_fts USING fts5(content, tags, content='ide_agent_memory', content_rowid='id');
                CREATE TRIGGER ide_mem_ai AFTER INSERT ON ide_agent_memory BEGIN
                    INSERT INTO ide_agent_memory_fts(rowid, content, tags) VALUES (new.id, new.content, COALESCE(new.tags, ''));
                END;
                CREATE TABLE ide_agent_nuggets (
                    key TEXT,
                    project TEXT,
                    value TEXT,
                    kind TEXT,
                    created_at TEXT,
                    updated_at TEXT,
                    PRIMARY KEY (key, project)
                );
            `);

            // Astra #1: Superseded USER: Orion + active ASSISTANT: quartz deployment must NOT merge speaker boundaries
            r5Db.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, tags, status, supersedes_id, superseded_by, created_at, updated_at) VALUES (1, 'projR5Speaker', 'decision', 'USER: Orion', '[]', 'SUPERSEDED', NULL, 2, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
            r5Db.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, tags, status, supersedes_id, superseded_by, created_at, updated_at) VALUES (2, 'projR5Speaker', 'decision', 'ASSISTANT: quartz deployment', '[]', 'ACTIVE', 1, NULL, '2026-02-01T00:00:00Z', '2026-02-01T00:00:00Z')`).run();

            // Astra #2: Short 2-revision lineage (100 -> 101) preserves chronological_order & sequence section
            r5Db.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, tags, status, supersedes_id, superseded_by, created_at, updated_at) VALUES (100, 'projR5Chron', 'decision', 'Orion quartz deployment', '[]', 'SUPERSEDED', NULL, 101, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
            r5Db.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, tags, status, supersedes_id, superseded_by, created_at, updated_at) VALUES (101, 'projR5Chron', 'decision', 'Orion quartz deployment revised', '[]', 'ACTIVE', 100, NULL, '2026-02-01T00:00:00Z', '2026-02-01T00:00:00Z')`).run();

            // Astra #3 & Carbon #1: Clue retry rescues item with clipped (>240 char) or unrendered predecessor lineage
            const filler280 = 'Background narrative filler sentence. '.repeat(9);
            const embVec = [1, 0, 0, 0];
            r5Db.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, tags, status, supersedes_id, superseded_by, embedding_blob, created_at, updated_at) VALUES (201, 'projR5Clue', 'decision', 'Orion baseline anchor note', '[]', 'ACTIVE', NULL, NULL, ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run(encodeEmbeddingBlob(embVec));
            r5Db.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, tags, status, supersedes_id, superseded_by, embedding_blob, created_at, updated_at) VALUES (202, 'projR5Clue', 'decision', ?, '[]', 'ACTIVE', NULL, NULL, ?, '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z')`).run('Padding note to fill Round-1 budget completely. '.repeat(12), encodeEmbeddingBlob([0.9, 0.4, 0, 0]));
            r5Db.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, tags, status, supersedes_id, superseded_by, created_at, updated_at) VALUES (203, 'projR5Clue', 'decision', ?, '[]', 'SUPERSEDED', NULL, 204, '2026-01-03T00:00:00Z', '2026-01-03T00:00:00Z')`).run(`${filler280} quartz deployment`);
            r5Db.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, tags, status, supersedes_id, superseded_by, created_at, updated_at) VALUES (204, 'projR5Clue', 'decision', 'Orion quartz active', '[]', 'ACTIVE', 203, NULL, '2026-02-03T00:00:00Z', '2026-02-03T00:00:00Z')`).run();

            r5Db.close();
            process.env.SQLITE_PATH = r5DbPath;

            // 1. Speaker boundary isolation
            const speakerRes = await unifiedRetrieve({
                query: 'Orion quartz deployment',
                project: 'projR5Speaker',
                include_lineage: true,
                limit_tokens: 2000
            });
            assert.notEqual(speakerRes.attribute_grounding.status, 'GROUNDED', `Assistant-only lineage attributes must not be credited across speaker boundaries: ${JSON.stringify(speakerRes.attribute_grounding)}`);
            assert.equal(speakerRes.attribute_grounding.max_joint_user_coverage, 0.3333);

            // 2. Short 2-revision chronological order & sequence section
            const chronRes = await unifiedRetrieve({
                query: 'Orion quartz deployment',
                project: 'projR5Chron',
                include_lineage: true,
                limit_tokens: 4000
            });
            assert.deepEqual(chronRes.chronological_order, [100, 101], `Both revisions must survive in chronological_order: ${JSON.stringify(chronRes.chronological_order)}`);
            assert.ok(chronRes.content[0].text.includes('Chronological'), `Expected chronological sequence section in output`);

            // 3. Clue retry clipped lineage (include_lineage: true & false)
            for (const incLin of [true, false]) {
                const clueRes = await unifiedRetrieve({
                    query: 'Orion quartz deployment',
                    project: 'projR5Clue',
                    include_lineage: incLin,
                    enable_conditional_clue_retry: true,
                    limit_tokens: 220,
                    _embedding: embVec
                });
                const text = clueRes.content[0].text;
                if (!text.toLowerCase().includes('deployment')) {
                    assert.notEqual(clueRes.attribute_grounding.status, 'GROUNDED', `Clue retry (include_lineage=${incLin}) must not credit clipped/unrendered deployment: ${JSON.stringify(clueRes.attribute_grounding)}`);
                    assert.ok(clueRes.attribute_grounding.max_joint_user_coverage < 1);
                }
            }

            // 4. R06-L3 regressions:
            // (a) Single-item truncation at both packing (100) and post-assembly ceiling (91) must NOT leak ASSISTANT-only lineage text
            const r6Db = new DatabaseSync(r5DbPath);
            try {
                r6Db.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, tags, status, supersedes_id, superseded_by, created_at, updated_at) VALUES (10, 'projR6Speaker', 'decision', 'ASSISTANT: quartz deployment', '[]', 'SUPERSEDED', NULL, 11, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
                r6Db.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, tags, status, supersedes_id, superseded_by, created_at, updated_at) VALUES (11, 'projR6Speaker', 'decision', 'USER: Orion', '[]', 'ACTIVE', 10, NULL, '2026-02-01T00:00:00Z', '2026-02-01T00:00:00Z')`).run();
                r6Db.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, tags, status, supersedes_id, superseded_by, created_at, updated_at) VALUES (102, 'projR5Chron', 'decision', 'Orion quartz supplemental note delta context for budget eviction test', '[]', 'ACTIVE', NULL, NULL, '2026-03-01T00:00:00Z', '2026-03-01T00:00:00Z')`).run();
            } finally {
                r6Db.close();
            }
            for (const tightLimit of [91, 100]) {
                const tightSpeakerRes = await unifiedRetrieve({
                    query: 'Orion quartz deployment',
                    project: 'projR6Speaker',
                    include_lineage: true,
                    limit_tokens: tightLimit
                });
                assert.equal(
                    tightSpeakerRes.attribute_grounding.status,
                    'UNSUPPORTED',
                    `limit_tokens=${tightLimit} must not credit ASSISTANT-only lineage after clamping: ${JSON.stringify(tightSpeakerRes.attribute_grounding)}`
                );
                assert.equal(tightSpeakerRes.attribute_grounding.max_joint_user_coverage, 0.3333);
            }

            // (b) Tail eviction must preserve surviving chronological predecessors from _renderedLineageSteps
            const evictChronRes = await unifiedRetrieve({
                query: 'Orion quartz deployment delta',
                project: 'projR5Chron',
                include_lineage: true,
                limit_tokens: 135
            });
            assert.ok(
                evictChronRes.chronological_order.includes(100) && evictChronRes.chronological_order.includes(101),
                `Tail eviction must preserve surviving predecessor #100 alongside #101: ${JSON.stringify(evictChronRes.chronological_order)}`
            );
            assert.equal(evictChronRes.chronological_order.includes(102), false, 'Evicted item #102 should not remain in chronological_order');

            // 4b. R07-L3 regression: primary body containing literal `> **Lineage History` without structured lineage must NOT be wiped by ceiling clamp
            const r7Db = new DatabaseSync(r5DbPath);
            try {
                r7Db.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, tags, status, supersedes_id, superseded_by, created_at, updated_at) VALUES (301, 'projR7LitLin', 'decision', '> **Lineage History (2 versions)**: Step 1 [#3 SUPERSEDED]: Orion gateway used port 2024. → Step 2 [#4 ACTIVE]: Orion gateway kept port 2024.', '[]', 'ACTIVE', NULL, NULL, '2026-03-01T00:00:00Z', '2026-03-01T00:00:00Z')`).run();
            } finally {
                r7Db.close();
            }
            const litLinRes = await unifiedRetrieve({
                query: 'Orion gateway',
                project: 'projR7LitLin',
                include_lineage: false,
                limit_tokens: 80
            });
            assert.equal(litLinRes.epistemic_status, 'SUPPORTED', `Literal Lineage History text in primary body must survive clamp: ${litLinRes.content[0].text}`);
            assert.ok(litLinRes.citations.length === 1 && litLinRes.citations[0].id === 301);

            // 5. Static unit verification of buildClippedLineagePayload, formatCluePackedEntry, and :4978 clamp options
            const srcFile = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'src', 'unified-retrieval.js'), 'utf8');
            assert.ok(
                srcFile.includes('stripLineage: true,\n                    renderedLineageText: \'\',\n                    renderedLineageSteps: null'),
                'Post-assembly single-item ceiling clamp must explicitly clear lineage and _renderedLineageSteps'
            );
            assert.ok(
                srcFile.includes('stripLineage: !finalFormatted.allowItemLineage,\n            renderedLineageText: finalFormatted.renderedLineageText,\n            renderedLineageSteps: finalFormatted.renderedLineageSteps'),
                'executeBathysConditionalClueRetry must pass rendered lineage retention options to buildRetainedEvidenceItem'
            );
        } finally {
            if (prevSqlitePath === undefined) delete process.env.SQLITE_PATH;
            else process.env.SQLITE_PATH = prevSqlitePath;
            if (prevHydraUrl === undefined) delete process.env.HYDRADB_BASE_URL;
            else process.env.HYDRADB_BASE_URL = prevHydraUrl;
            if (prevHydraKey === undefined) delete process.env.HYDRADB_API_KEY;
            else process.env.HYDRADB_API_KEY = prevHydraKey;
            if (prevMockEmb === undefined) delete process.env.MOCK_EMBEDDINGS;
            else process.env.MOCK_EMBEDDINGS = prevMockEmb;
            if (prevOllamaUrl === undefined) delete process.env.OLLAMA_URL;
            else process.env.OLLAMA_URL = prevOllamaUrl;
            if (prevEmbedUrl === undefined) delete process.env.EMBEDDING_URL;
            else process.env.EMBEDDING_URL = prevEmbedUrl;
            if (prevOpenRouter === undefined) delete process.env.OPENROUTER_API_KEY;
            else process.env.OPENROUTER_API_KEY = prevOpenRouter;
            try { fs.rmSync(r5DbPath, { force: true }); } catch {}
        }
    });
});


