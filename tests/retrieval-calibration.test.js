import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
    getProjectDb,
    resolveProjectPath,
    closeAllDatabases,
    encodeEmbeddingBlob,
    withTransaction
} from '../src/sqlite-engine.js';
import {
    unifiedRetrieve,
    packTokenBudget,
    DEFAULT_RETRIEVAL_HARNESS_CONFIG,
    normalizeRetrievalHarnessConfig,
    diagnoseRetrievalFailureTrace,
    summarizeMemRsiFailureCohort,
    evaluateMemRsiKeepGate,
    stemToken,
    estimateTokens,
    executeBathysConditionalClueRetry,
    inspectRowDriftReadOnly,
    computeKnowledgeScopeManifest,
    normalizeGovernanceContract,
    computeSpanProximityFeatures,
    extractRelationalGraphAnchors,
    probeRelationalMemoryGraph,
    calibrateMultiArmFusion,
    calibrateInformationTheoreticRelevance
} from '../src/unified-retrieval.js';
import { hasProvenanceColumn } from '../src/retrieval-calibration.js';
import { pool } from '../db/pool.js';

function makeDenseVec(components = [], seed = 1, dim = 1024) {
    const raw = new Float64Array(dim);
    for (let i = 16; i < dim; i++) {
        raw[i] = 0.0014 * Math.sin((i + 1) * (seed + 0.37));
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

test('Pillar 4 (INV-V2-09): Zero-LLM Calibrated Feature Fusion (FERN) & Relational Graph Probing (SkinMind)', async (t) => {
    const runId = Date.now();
    const graphProj = `test_v209_graph_probe_${runId}`;
    const prevMaxScan = process.env.KRUSCH_MAX_ACTIVE_SCAN;

    t.after(async () => {
        if (prevMaxScan === undefined) {
            delete process.env.KRUSCH_MAX_ACTIVE_SCAN;
        } else {
            process.env.KRUSCH_MAX_ACTIVE_SCAN = prevMaxScan;
        }
        closeAllDatabases();
        try {
            fs.rmSync(resolveProjectPath(graphProj), { recursive: true, force: true });
        } catch {}
        try {
            await pool.end();
        } catch {}
    });

    await t.test('1. computeSpanProximityFeatures rewards tight non-adjacent stem windows over diluted scattered mentions', () => {
        const queryStems = ['deadlock', 'sqlite', 'checkpoint'].map(stemToken);

        // Non-adjacent (3 intervening words -> bigrams miss, but 6-token window is tight!)
        const tightText = 'resolved a critical deadlock inside embedded sqlite during wal checkpoint execution';
        const filler = Array.from({ length: 70 }, (_, i) => `telemetry_${i}`).join(' ');
        const scatteredText = `observed a deadlock early in morning logs ${filler} touched sqlite cache ${filler} scheduled nightly checkpoint`;

        const tight = computeSpanProximityFeatures(tightText, queryStems);
        const scattered = computeSpanProximityFeatures(scatteredText, queryStems);

        assert.equal(tight.matchedStemCount, 3);
        assert.equal(scattered.matchedStemCount, 3);
        assert.ok(tight.minWindowTokens <= 8, `Expected tight window <= 8 tokens, got ${tight.minWindowTokens}`);
        assert.ok(scattered.minWindowTokens > 120, `Expected scattered window > 120 tokens, got ${scattered.minWindowTokens}`);
        assert.ok(
            tight.spanTightness > scattered.spanTightness * 4,
            `Tight span (${tight.spanTightness}) must substantially exceed scattered span (${scattered.spanTightness})`
        );
    });

    await t.test('2. calibrateMultiArmFusion (FERN) separates saturated top ties while preserving INV-V2-09A abstention safety', () => {
        const stems = ['wal', 'deadlock', 'mutex'].map(stemToken);
        const filler = Array.from({ length: 65 }, (_, i) => `routine_word_${i}`).join(' ');

        const candidates = [
            // Candidate #100 (newer ID, scattered keywords, weaker raw cosine, saturated heuristic score 0.94)
            {
                id: 100,
                category: 'lesson',
                content: `wal notes ${filler} deadlock mention ${filler} mutex note`,
                rawScore: 0.94,
                score: 0.94,
                _unclampedScore: 0.94,
                rawSemanticScore: 0.31,
                semanticScore: 0.60,
                idfOverlap: 0.72,
                userOverlap: 0.40
            },
            // Candidate #12 (older ID, tight 5-token factual clause + high z-score raw cosine 0.64, heuristic score 0.93)
            {
                id: 12,
                category: 'bug',
                content: 'sqlite wal writer deadlock fixed via serialized mutex lock',
                rawScore: 0.93,
                score: 0.93,
                _unclampedScore: 0.93,
                rawSemanticScore: 0.64,
                semanticScore: 0.86,
                idfOverlap: 0.95,
                userOverlap: 0.95
            },
            // Candidate #999 (ungrounded noise below 0.46 epistemic floor - MUST NOT be boosted above 0.50!)
            {
                id: 999,
                category: 'lesson',
                content: 'unrelated CSS button border radius adjustment',
                rawScore: 0.34,
                score: 0.34,
                _unclampedScore: 0.34,
                rawSemanticScore: 0.19,
                semanticScore: 0.42,
                idfOverlap: 0,
                userOverlap: 0
            },
            // Candidate #998 (isotropic entity-only neighbor - MUST NOT receive positive boost!)
            {
                id: 998,
                category: 'decision',
                content: 'wal configuration initialized',
                rawScore: 0.49,
                score: 0.49,
                _unclampedScore: 0.49,
                rawSemanticScore: 0.38,
                semanticScore: 0.68,
                idfOverlap: 0.33,
                userOverlap: 0.33,
                _isEntityOnlyIsotropicNeighbor: true
            }
        ];

        const stats = calibrateMultiArmFusion(candidates, {
            evalStems: stems,
            distinctiveStems: stems,
            hasRealQueryEmbedding: true
        });

        assert.equal(stats.activeArms, 4);
        assert.ok(
            candidates[1].score > candidates[0].score,
            `FERN calibrated score of tight multi-arm needle #12 (${candidates[1].score}) must beat scattered #100 (${candidates[0].score})`
        );
        assert.equal(candidates[2].score, 0.34, 'INV-V2-09A: Ungrounded candidate (< 0.46) must receive zero upward boost');
        assert.equal(candidates[3].score, 0.49, 'INV-V2-09A: Entity-only isotropic neighbor must receive zero upward boost');
    });

    await t.test('3. extractRelationalGraphAnchors & probeRelationalMemoryGraph (SkinMind) rescue deep off-scan invariants via provenance.file & INV-* edges', async () => {
        process.env.KRUSCH_MAX_ACTIVE_SCAN = '400';
        const db = await getProjectDb(graphProj);

        // Row #16 (deep off-scan < minVecId=31, non-opener pos, NO [Session N] brackets!, ZERO axis-0 cosine with query!):
        // Lesson anchored to `src/ledger-writer.js` + `INV-LEDGER-04` along residual axis 7
        const invVec = makeDenseVec([[7, 1.0]], 701);
        // Row #17 (deep off-scan < minVecId=31, non-opener pos, ZERO axis-0 cosine with query!):
        // Explicit Memory #17 root-cause bug referenced by Row #430 along residual axis 8
        const bugVec = makeDenseVec([[8, 1.0]], 702);
        // Row #430 (in active scan): Recent decision matching query axis 0 + bridging to residual axes 7 & 8
        const hop1SeedVec = makeDenseVec([[0, 0.80], [7, 0.48], [8, 0.35]], 703);

        withTransaction(db, () => {
            const stmt = db.prepare(`
                INSERT INTO ide_agent_memory (category, content, tags, provenance, status, embedding, embedding_blob, project)
                VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?, ?)
            `);

            // Rows #1..#15: Unrelated early engineering memories
            for (let id = 1; id <= 15; id++) {
                const fv = makeDenseVec([[90 + id, 0.96]], 800 + id);
                stmt.run(
                    'lesson',
                    `Completed routine telemetry validation pass #${id} on metrics collector subsystem-${id}.`,
                    '["routine-telemetry"]',
                    null,
                    JSON.stringify(fv),
                    encodeEmbeddingBlob(fv),
                    graphProj
                );
            }

            // Row #16: Deep architectural lesson (zero lexical or direct vector overlap with query, linked ONLY via provenance.file JSON column + residual axis 7!)
            stmt.run(
                'lesson',
                'Every journal append must flush fsync descriptors before releasing the advisory mutex.',
                '["storage-integrity"]',
                JSON.stringify({ file: 'packages/core/src/ledger-writer.js', start_line: 42 }),
                JSON.stringify(invVec),
                encodeEmbeddingBlob(invVec),
                graphProj
            );

            // Row #17: Deep root-cause bug (zero lexical or direct vector overlap with query, explicitly cited as `#17` by Row #430!)
            stmt.run(
                'bug',
                'Root cause: buffered descriptor closed prematurely prior to kernel barrier completion.',
                '["descriptor-leak"]',
                JSON.stringify({ file: 'packages/core/src/descriptor-pool.js', start_line: 19 }),
                JSON.stringify(bugVec),
                encodeEmbeddingBlob(bugVec),
                graphProj
            );

            // Rows #18..#429: Unrelated engineering memories (pushing #16 and #17 outside the 400-row active scan!)
            for (let id = 18; id <= 429; id++) {
                const axis = 90 + (id % 850);
                const fv = makeDenseVec([[axis, 0.96]], 800 + id);
                stmt.run(
                    'lesson',
                    `Completed routine telemetry validation pass #${id} on metrics collector subsystem-${id % 11}.`,
                    '["routine-telemetry"]',
                    null,
                    JSON.stringify(fv),
                    encodeEmbeddingBlob(fv),
                    graphProj
                );
            }

            // Row #430: Hop-1 seed matching "settlement retry jitter", anchored via provenance JSON (`src/ledger-writer.js`) and short `#17` citation (not extractable by token>=4 lexical bridge!)
            stmt.run(
                'decision',
                'Hardened settlement batch retry jitter handler (ref #17).',
                '["settlement-engine"]',
                JSON.stringify({ file: 'packages/core/src/ledger-writer.js', start_line: 88 }),
                JSON.stringify(hop1SeedVec),
                encodeEmbeddingBlob(hop1SeedVec),
                graphProj
            );
        });

        const anchors = extractRelationalGraphAnchors({
            id: 430,
            content: 'Hardened settlement batch retry jitter handler in src/ledger-writer.js to comply with INV-LEDGER-04 after postmortem Memory #17.',
            provenance: JSON.stringify({ file: 'packages/core/src/ledger-writer.js' }),
            tags: '["settlement-engine"]'
        });
        assert.ok(anchors.provenanceFiles.includes('src/ledger-writer.js'));
        assert.ok(anchors.invariantCodes.includes('INV-LEDGER-04'));
        assert.ok(anchors.explicitMemoryIds.includes(17));

        const queryVec = makeDenseVec([[0, 1.0]], 901);

        // Baseline A/B check with calibrated fusion + relational graph probe DISABLED:
        // Note: Store has ZERO `[Session N]` brackets and #16/#17 share ZERO query words or axis-0 cosine with the query!
        const unprobedRes = await unifiedRetrieve({
            query: 'How does settlement retry jitter affect durability?',
            project: graphProj,
            limit_tokens: 2400,
            enable_calibrated_fusion: false,
            _embedding: queryVec
        });
        const unprobedCited = unprobedRes.citations.map(c => Number(c.id));
        assert.ok(unprobedCited.includes(430), 'Hop-1 seed #430 should appear in baseline');
        assert.equal(
            unprobedCited.includes(16),
            false,
            'Without SkinMind relational graph probing, deep off-scan Lesson #16 (zero query words, zero direct cosine) is missed'
        );
        assert.equal(
            unprobedCited.includes(17),
            false,
            'Without SkinMind relational graph probing, deep off-scan Memory #17 (zero query words, zero direct cosine) is missed'
        );

        // Enabled Pillar 4 (FERN + SkinMind): rescues BOTH deep lesson #16 (`INV-LEDGER-04` + `src/ledger-writer.js`) AND cited bug #17 (`Memory #17`) into Top 5!
        const probedRes = await unifiedRetrieve({
            query: 'How does settlement retry jitter affect durability?',
            project: graphProj,
            limit_tokens: 2400,
            enable_calibrated_fusion: true,
            _embedding: queryVec
        });
        const probedTop5 = probedRes.citations.slice(0, 5).map(c => Number(c.id));
        assert.equal(probedTop5[0], 430, 'Primary Hop-1 seed #430 remains Rank #1');
        assert.ok(
            probedTop5.includes(16),
            `Expected deep lesson #16 rescued into Top 5 via INV-LEDGER-04 + provenance.file; got ${probedTop5.join(', ')}`
        );
        assert.ok(
            probedTop5.includes(17),
            `Expected deep cited bug #17 rescued into Top 5 via EXPLICIT_ID_REF; got ${probedTop5.join(', ')}`
        );
    });

    await t.test('4. calibrateInformationTheoreticRelevance (Opt-In Memanto) promotes rare-entity density while preserving INV-V2-09A abstention safety', () => {
        const filler = Array.from({ length: 85 }, (_, i) => `routine_ops_token_${i}`).join(' ');
        const corpusRows = [
            { id: 1, content: `deployment status update ${filler}` },
            { id: 2, content: `deployment status checklist ${filler}` },
            { id: 3, content: `deployment status log ${filler}` },
            { id: 4, content: 'canary-ops deployment froze on shard-7b due to mutex timeout' }
        ];

        const candidates = [
            {
                id: 1,
                category: 'lesson',
                content: `deployment status update ${filler}`,
                rawScore: 0.78,
                score: 0.78,
                _unclampedScore: 0.78,
                rawSemanticScore: 0.56,
                semanticScore: 0.74,
                idfOverlap: 0.30,
                userOverlap: 0.25,
                _spanTightness: 0.20
            },
            {
                id: 4,
                category: 'bug',
                content: 'canary-ops deployment froze on shard-7b due to mutex timeout',
                rawScore: 0.74,
                score: 0.74,
                _unclampedScore: 0.74,
                rawSemanticScore: 0.62,
                semanticScore: 0.80,
                idfOverlap: 0.88,
                userOverlap: 0.85,
                _spanTightness: 0.90
            },
            {
                id: 99,
                category: 'lesson',
                content: 'unrelated CSS margin adjustment',
                rawScore: 0.35,
                score: 0.35,
                _unclampedScore: 0.35,
                rawSemanticScore: 0.15,
                semanticScore: 0.30,
                idfOverlap: 0,
                userOverlap: 0,
                _spanTightness: 0
            },
            {
                id: 100,
                category: 'lesson',
                content: 'canary-ops isotropic neighbor',
                rawScore: 0.60,
                score: 0.60,
                _unclampedScore: 0.60,
                rawSemanticScore: 0.50,
                semanticScore: 0.65,
                idfOverlap: 0.4,
                userOverlap: 0.4,
                _isEntityOnlyIsotropicNeighbor: true
            }
        ];

        const stats = calibrateInformationTheoreticRelevance(
            'why did canary-ops deployment freeze on shard-7b',
            candidates,
            { corpusRows, hasRealQueryEmbedding: true, infoWeight: 0.40 }
        );

        assert.equal(stats.calibratedCount, 2, 'Only the 2 grounded non-isotropic candidates should be calibrated');
        assert.ok(
            candidates[1]._infoRelevanceScore > candidates[0]._infoRelevanceScore,
            `Concise rare-entity match (${candidates[1]._infoRelevanceScore}) must beat verbose generic dump (${candidates[0]._infoRelevanceScore})`
        );
        assert.ok(
            candidates[1].score > candidates[0].score,
            `Calibrated score of #4 (${candidates[1].score}) should overtake verbose #1 (${candidates[0].score})`
        );
        assert.equal(candidates[2].score, 0.35, 'INV-V2-09A: candidate below 0.46 epistemic floor must never be lifted');
        assert.equal(candidates[3].score, 0.60, 'INV-V2-09A: isotropic neighbor distractor must never be lifted');
    });

    await t.test('5. unifiedRetrieve opt-in enable_info_rerank / KRUSCH_ENABLE_INFO_RERANK preserves default behavior and promotes concise rare-entity hits when enabled', async () => {
        const infoProj = `test_v209_info_rerank_${runId}`;
        const prevEnv = process.env.KRUSCH_ENABLE_INFO_RERANK;
        const db = await getProjectDb(infoProj);
        const queryVec = makeDenseVec([[12, 1.0]], 701);
        const verboseVec = makeDenseVec([[12, 0.85], [13, 0.52]], 702);
        const denseMatchVec = makeDenseVec([[12, 0.82], [14, 0.57]], 703);
        const filler = Array.from({ length: 70 }, (_, i) => `generic_status_note_${i}`).join(' ');

        try {
            withTransaction(db, () => {
                const stmt = db.prepare(`
                    INSERT INTO ide_agent_memory
                        (category, content, tags, status, embedding, embedding_blob, project)
                    VALUES (?, ?, ?, 'ACTIVE', ?, ?, ?)
                `);
                for (let k = 0; k < 6; k++) {
                    const bgVec = makeDenseVec([[40 + k, 1.0]], 710 + k);
                    stmt.run(
                        'lesson',
                        `Weekly service status summary #${k} for deployment pipeline ${filler}`,
                        '["weekly-status"]',
                        JSON.stringify(bgVec),
                        encodeEmbeddingBlob(bgVec),
                        infoProj
                    );
                }
                stmt.run(
                    'lesson',
                    `Deployment pipeline status note ${filler}`,
                    '["pipeline"]',
                    JSON.stringify(verboseVec),
                    encodeEmbeddingBlob(verboseVec),
                    infoProj
                );
                stmt.run(
                    'bug',
                    'Incident KRX-9402: canary-ops deployment pipeline halted on shard-7b deadlock',
                    '["incident"]',
                    JSON.stringify(denseMatchVec),
                    encodeEmbeddingBlob(denseMatchVec),
                    infoProj
                );
            });

            delete process.env.KRUSCH_ENABLE_INFO_RERANK;
            const defaultRes = await unifiedRetrieve({
                query: 'What caused KRX-9402 canary-ops shard-7b deployment halt?',
                project: infoProj,
                limit_tokens: 1800,
                _embedding: queryVec
            });
            assert.equal(defaultRes.epistemic_status, 'SUPPORTED');

            const optInRes = await unifiedRetrieve({
                query: 'What caused KRX-9402 canary-ops shard-7b deployment halt?',
                project: infoProj,
                limit_tokens: 1800,
                enable_info_rerank: true,
                _embedding: queryVec
            });
            assert.equal(optInRes.epistemic_status, 'SUPPORTED');
            assert.equal(Number(optInRes.citations[0]?.id), 8, 'Concise rare-entity incident #8 must rank #1 with enable_info_rerank=true');

            process.env.KRUSCH_ENABLE_INFO_RERANK = 'true';
            const envRes = await unifiedRetrieve({
                query: 'What caused KRX-9402 canary-ops shard-7b deployment halt?',
                project: infoProj,
                limit_tokens: 1800,
                _embedding: queryVec
            });
            assert.equal(Number(envRes.citations[0]?.id), 8, 'KRUSCH_ENABLE_INFO_RERANK=true should activate info reranker');
        } finally {
            if (prevEnv === undefined) {
                delete process.env.KRUSCH_ENABLE_INFO_RERANK;
            } else {
                process.env.KRUSCH_ENABLE_INFO_RERANK = prevEnv;
            }
            closeAllDatabases();
            try {
                fs.rmSync(resolveProjectPath(infoProj), { recursive: true, force: true });
            } catch {}
        }
    });

    await t.test('6. Bathys conditional clue retry (arXiv:2611.32660) rescues crowded-out indirect clue turns token-neutrally while locking Hit@1 and abstention', async () => {
        assert.equal(typeof executeBathysConditionalClueRetry, 'function');

        // Direct unit check on crowded-out distractor swap: [#7 (Helios-Vault + quota), #6 (Zephyr-9 distractor)] -> [#7, #1 (Zephyr-9 + Helios-Vault)]
        const item7 = {
            type: 'memory',
            id: 7,
            category: 'decision',
            status: 'ACTIVE',
            title: 'Memory #7 (decision)',
            content: '[Session 4 | Date: 2026-10-18 | Turn #1] USER: Helios-Vault retention quota was locked at 3650 days.',
            score: 0.91
        };
        const item6Distractor = {
            type: 'memory',
            id: 6,
            category: 'lesson',
            status: 'ACTIVE',
            title: 'Memory #6 (lesson)',
            content: '[Session 1 | Date: 2026-10-01 | Turn #6] USER: Routine check on Project Zephyr-9 scheduling.',
            score: 0.72
        };
        const item1Bridge = {
            type: 'memory',
            id: 1,
            category: 'decision',
            status: 'ACTIVE',
            title: 'Memory #1 (decision)',
            content: '[Session 1 | Date: 2026-10-01 | Turn #1] USER: Project Zephyr-9 uses archival vault codename Helios-Vault.',
            score: 0.70
        };
        const e7 = `### [MEMORY] ${item7.title} (Score: 91.0%)\n${item7.content}\n\n---\n`;
        const e6 = `### [MEMORY] ${item6Distractor.title} (Score: 72.0%)\n${item6Distractor.content}\n\n---\n`;
        const mockPacked = {
            packedItems: [item7, item6Distractor],
            packedEntries: [e7, e6],
            citations: [
                { type: 'memory', id: 7, title: item7.title, score: 0.91, status: 'ACTIVE' },
                { type: 'memory', id: 6, title: item6Distractor.title, score: 0.72, status: 'ACTIVE' }
            ],
            totalTokens: estimateTokens(e7 + e6),
            conflicts: []
        };
        const tightSwapCap = mockPacked.totalTokens + 18;
        const swapOut = executeBathysConditionalClueRetry({
            packed: mockPacked,
            items: [item7, item6Distractor, item1Bridge],
            allCandidateRows: [item1Bridge, item6Distractor, item7],
            distinctiveTerms: ['zephyr-9', 'retention', 'quota'],
            distinctiveStems: ['zephyr-9', 'retent', 'quota'],
            attributeGrounding: {
                status: 'UNATTESTED_ATTRIBUTE',
                attested_anchors: ['retention', 'quota', 'zephyr-9'],
                unlinked_attribute_terms: ['zephyr-9'],
                max_joint_user_coverage: 0.6667
            },
            epistemicStatus: 'SUPPORTED',
            availableTokens: tightSwapCap,
            limitTokens: 600
        });
        assert.equal(swapOut.triggered, true);
        assert.deepEqual(swapOut.rescued_ids, [1], 'Must rescue bridge link turn #1');
        assert.deepEqual(swapOut.dropped_ids, [6], 'Must evict unbridged distractor #6 while keeping Hit@1 #7 locked');
        assert.deepEqual(mockPacked.citations.map(c => Number(c.id)), [7, 1]);
        const bathysProj = `test_bathys_clue_${Date.now()}`;
        const prevClueEnv = process.env.KRUSCH_ENABLE_CLUE_RETRY;
        try {
            const db = await getProjectDb(bathysProj);
            const clueAVec = makeDenseVec([[1, 1.0], [2, 0.75]], 201);
            const clueBVec = makeDenseVec([[2, 0.35], [7, 0.90]], 202);
            const queryVec = makeDenseVec([[1, 0.96], [2, 0.72]], 203);
            const filler = Array.from({ length: 42 }, (_, k) => `operational_context_note_${k}`).join(' ');

            withTransaction(db, () => {
                const insert = db.prepare(`
                    INSERT INTO ide_agent_memory
                        (id, category, content, tags, status, embedding, embedding_blob, project)
                    VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?, ?)
                `);

                // Turn #1 (Top-1 Anchor): maps project Zephyr-9 to codename Helios-Vault
                insert.run(
                    1,
                    'decision',
                    `[Session 1 | Date: 2026-10-01 | Turn #1] USER: Project Zephyr-9 uses archival vault codename Helios-Vault for cold snapshots. ${filler}`,
                    '["session_1"]',
                    JSON.stringify(clueAVec),
                    encodeEmbeddingBlob(clueAVec),
                    bathysProj
                );

                // Turns #2..#6: 5 verbose redundant Session 1 discussions about Zephyr-9 that crowd tight token budgets
                for (let id = 2; id <= 6; id++) {
                    const dupVec = makeDenseVec([[1, 0.95], [2, 0.70]], 210 + id);
                    insert.run(
                        id,
                        'lesson',
                        `[Session 1 | Date: 2026-10-01 | Turn #${id}] USER: Follow-up operational check ${id} on Project Zephyr-9 snapshot schedulingcadence. ${filler}`,
                        '["session_1"]',
                        JSON.stringify(dupVec),
                        encodeEmbeddingBlob(dupVec),
                        bathysProj
                    );
                }

                // Turn #7 (Disjoint Session 4 indirect clue): links Helios-Vault to retention quota 3650d
                insert.run(
                    7,
                    'decision',
                    `[Session 4 | Date: 2026-10-18 | Turn #1] USER: Helios-Vault retention quota was locked at 3650 days under compliance rule RET-3650.`,
                    '["session_4"]',
                    JSON.stringify(clueBVec),
                    encodeEmbeddingBlob(clueBVec),
                    bathysProj
                );
            });

            delete process.env.KRUSCH_ENABLE_CLUE_RETRY;
            const tightBudget = 760;
            const baseRes = await unifiedRetrieve({
                query: 'What is the Zephyr-9 retention quota?',
                project: bathysProj,
                limit_tokens: tightBudget,
                _embedding: queryVec
            });
            assert.equal(baseRes.clue_retry, undefined, 'Default call must keep clue_retry off');
            assert.ok(estimateTokens(baseRes.content[0].text) <= tightBudget);

            const retryRes = await unifiedRetrieve({
                query: 'What is the Zephyr-9 retention quota?',
                project: bathysProj,
                limit_tokens: tightBudget,
                enable_conditional_clue_retry: true,
                _embedding: queryVec
            });
            assert.equal(retryRes.epistemic_status, 'SUPPORTED');
            assert.ok(estimateTokens(retryRes.content[0].text) <= tightBudget, 'Must strictly obey INV-V2-06 token ceiling');
            assert.equal(
                Number(retryRes.citations[0]?.id),
                Number(baseRes.citations[0]?.id),
                'Top-1 Hit@1 citation must remain locked'
            );
            const retryCitedIds = new Set(retryRes.citations.map(c => Number(c.id)));
            assert.ok(retryCitedIds.has(1), 'Primary Clue-1 anchor (#1) must remain packed');
            assert.ok(retryCitedIds.has(7), 'Indirect Clue-2 retention quota turn (#7) must be packed');
            assert.ok(
                retryRes.content[0].text.includes('RET-3650') && retryRes.content[0].text.includes('3650 days'),
                'Rendered contextText must be synchronized with rescued packedEntries'
            );
            if (Array.isArray(retryRes.clue_retry?.dropped_ids) && retryRes.clue_retry.dropped_ids.length > 0) {
                for (const droppedId of retryRes.clue_retry.dropped_ids) {
                    assert.ok(
                        !retryRes.content[0].text.includes(`Memory #${droppedId} (`),
                        `Evicted distractor Memory #${droppedId} must be removed from rendered contextText`
                    );
                }
            }

            // Unrelated orthogonal query must still abstain cleanly (`NO_KNOWN_SUPPORT`, `triggered: false`)
            const ungroundedVec = makeDenseVec([[99, 1.0]], 299);
            const abstainRes = await unifiedRetrieve({
                query: 'What firmware runs on submarine sonar transducer array?',
                project: bathysProj,
                limit_tokens: 800,
                enable_conditional_clue_retry: true,
                _embedding: ungroundedVec
            });
            assert.equal(abstainRes.epistemic_status, 'NO_KNOWN_SUPPORT');
            assert.equal(abstainRes.clue_retry?.triggered, false);
        } finally {
            if (prevClueEnv === undefined) {
                delete process.env.KRUSCH_ENABLE_CLUE_RETRY;
            } else {
                process.env.KRUSCH_ENABLE_CLUE_RETRY = prevClueEnv;
            }
            closeAllDatabases();
            try {
                fs.rmSync(resolveProjectPath(bathysProj), { recursive: true, force: true });
            } catch {}
        }
    });

    await t.test('Pillar 4E (GovernRAG arXiv:2612.02208): Pre-Rerank Provenance Drift Gate, Snapshot Isolation & Manifest Fail-Closed Blocking', async () => {
        const govProj = `test_governrag_scope_${runId}`;
        const projRoot = resolveProjectPath(govProj);
        fs.mkdirSync(path.join(projRoot, 'src'), { recursive: true });
        const validFile = path.join(projRoot, 'src', 'quota.js');
        const staleFile = path.join(projRoot, 'src', 'legacy.js');
        fs.writeFileSync(validFile, 'export const APPROVED_QUOTA_GB = 512;\n', 'utf8');
        fs.writeFileSync(staleFile, 'export const APPROVED_QUOTA_GB = 128;\n', 'utf8');
        const validHash = crypto.createHash('sha256').update(fs.readFileSync(validFile)).digest('hex');
        const origStaleHash = crypto.createHash('sha256').update(fs.readFileSync(staleFile)).digest('hex');

        const db = await getProjectDb(govProj);
        try {
            const qVec = makeDenseVec([[7, 1.0], [8, 0.85]], 401);
            const approvedVec = makeDenseVec([[7, 0.94], [8, 0.80]], 402);
            const staleVec = makeDenseVec([[7, 0.99], [8, 0.92]], 403);
            const unapprovedVec = makeDenseVec([[7, 0.98], [8, 0.90]], 404);

            withTransaction(db, () => {
                // #1: Superseded unapproved ancestor linked to #2 so lineage sanitization is exercised
                db.prepare(`
                    INSERT INTO ide_agent_memory (id, category, content, tags, status, superseded_by, embedding, embedding_blob, provenance, project)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `).run(
                    1,
                    'decision',
                    '[Session 1 | Turn #1] USER: Unapproved prototype secret quota was 64 GB.',
                    '["session_1"]',
                    'SUPERSEDED',
                    2,
                    JSON.stringify(approvedVec),
                    encodeEmbeddingBlob(approvedVec),
                    JSON.stringify({ file: 'src/quota.js', anchor_hash: validHash, quoted_sentence: 'export const APPROVED_QUOTA_GB = 512;' }),
                    govProj
                );

                // #2: Valid span-anchored approved chunk
                db.prepare(`
                    INSERT INTO ide_agent_memory (id, category, content, tags, status, supersedes_id, embedding, embedding_blob, provenance, project)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `).run(
                    2,
                    'decision',
                    '[Session 2 | Turn #1] USER: Approved storage quota for Atlas-Cluster is 512 GB per src/quota.js.',
                    '["session_2"]',
                    'ACTIVE',
                    1,
                    JSON.stringify(approvedVec),
                    encodeEmbeddingBlob(approvedVec),
                    JSON.stringify({ file: 'src/quota.js', anchor_hash: validHash, quoted_sentence: 'export const APPROVED_QUOTA_GB = 512;' }),
                    govProj
                );

                // #3: Initially valid chunk anchored to src/legacy.js (will be mutated on disk)
                db.prepare(`
                    INSERT INTO ide_agent_memory (id, category, content, tags, status, embedding, embedding_blob, provenance, project)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                `).run(
                    3,
                    'decision',
                    '[Session 2 | Turn #2] USER: Legacy storage quota for Atlas-Cluster was 128 GB in src/legacy.js.',
                    '["session_2"]',
                    'ACTIVE',
                    JSON.stringify(staleVec),
                    encodeEmbeddingBlob(staleVec),
                    JSON.stringify({ file: 'src/legacy.js', anchor_hash: origStaleHash, quoted_sentence: 'export const APPROVED_QUOTA_GB = 128;' }),
                    govProj
                );

                // #4: Out-of-scope unapproved chunk with high dense + lexical similarity (also targets Bathys clue rescue)
                db.prepare(`
                    INSERT INTO ide_agent_memory (id, category, content, tags, status, embedding, embedding_blob, provenance, project)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                `).run(
                    4,
                    'decision',
                    '[Session 3 | Turn #1] USER: Unapproved staging Atlas-Cluster storage quota override 9999 GB retention window.',
                    '["session_3"]',
                    'ACTIVE',
                    JSON.stringify(unapprovedVec),
                    encodeEmbeddingBlob(unapprovedVec),
                    null,
                    govProj
                );

                // Unapproved steering nugget
                db.prepare(`
                    INSERT INTO ide_agent_nuggets (key, value, kind)
                    VALUES (?, ?, ?)
                `).run('unapproved_nugget', 'Atlas-Cluster storage quota internal draft 7777 GB', 'rule');
            });

            // Mutate src/legacy.js on disk so #3 becomes live-drifted (`quoted_span_mutated`)
            fs.writeFileSync(staleFile, 'export const DEPRECATED_LEGACY_QUOTA = 0;\n', 'utf8');

            // 1. Baseline unscoped retrieval leaks #3 (drifted) and #4 (out-of-scope)
            const unscoped = await unifiedRetrieve({
                query: 'What is the Atlas-Cluster storage quota retention window?',
                project: govProj,
                limit_tokens: 1200,
                _embedding: qVec
            });
            assert.equal(unscoped.governance, undefined, 'Default call must keep governance off');
            const unscopedIds = new Set(unscoped.citations.filter(c => c.type === 'memory').map(c => Number(c.id)));
            assert.ok(unscopedIds.has(3) || unscopedIds.has(4), 'Unscoped baseline retrieves drifted or unapproved chunks');

            // 2. Snapshot #2 under exclude_drifted: true; verify #3 is detected as drifted
            const fullCheck = computeKnowledgeScopeManifest(db, { project: govProj, exclude_drifted: true });
            assert.deepEqual(fullCheck.drifted_ids, [3], 'Manifest must flag live file mutation on #3');

            const approvedSnap = computeKnowledgeScopeManifest(db, {
                project: govProj,
                snapshot_ids: [2],
                exclude_drifted: true
            });
            assert.deepEqual(approvedSnap.approved_ids, [2]);

            // 3. Scoped retrieval (including Bathys Round-2 clue retry & include_state) restricts strictly to #2
            const scoped = await unifiedRetrieve({
                query: 'What is the Atlas-Cluster storage quota retention window?',
                project: govProj,
                include_state: true,
                limit_tokens: 1200,
                enable_conditional_clue_retry: true,
                governance: {
                    snapshot_ids: approvedSnap.approved_ids,
                    exclude_drifted: true,
                    expected_manifest_hash: approvedSnap.manifest_hash
                },
                _embedding: qVec
            });
            assert.equal(scoped.epistemic_status, 'SUPPORTED');
            assert.equal(scoped.governance?.blocked, false);
            assert.equal(scoped.governance?.actual_manifest_hash, approvedSnap.manifest_hash);
            const scopedMemIds = scoped.citations.filter(c => c.type === 'memory').map(c => Number(c.id));
            assert.deepEqual(scopedMemIds, [2], 'Only approved snapshot ID #2 may be cited');
            assert.ok(!scoped.content[0].text.includes('9999 GB'), 'Out-of-scope chunk #4 must not leak');
            assert.ok(!scoped.content[0].text.includes('128 GB'), 'Drifted chunk #3 must not leak');
            assert.ok(!scoped.content[0].text.includes('64 GB'), 'Unapproved superseded lineage #1 must not leak');
            assert.ok(!scoped.content[0].text.includes('7777 GB'), 'Unapproved steering nugget must not leak');

            // 3b. Direct governed Bathys Round-2 clue-retry test: packed anchor (#2), unpacked approved rescue (#5), disallowed (#4)
            const approvedRescue = {
                type: 'memory',
                id: 5,
                category: 'decision',
                status: 'ACTIVE',
                title: 'Memory #5 (decision)',
                content: '[Session 1 | Turn #2] USER: Atlas-Cluster retention window confirmed at 30 days.',
                rawScore: 0.56,
                score: 0.56
            };
            const disallowedCandidate = {
                type: 'memory',
                id: 4,
                category: 'decision',
                status: 'ACTIVE',
                title: 'Memory #4 (decision)',
                content: '[Session 3 | Turn #1] USER: Atlas-Cluster retention window unapproved override 9999 days.',
                rawScore: 0.85,
                score: 0.85
            };
            const anchorPackedItem = {
                type: 'memory',
                id: 2,
                category: 'decision',
                status: 'ACTIVE',
                title: 'Memory #2 (decision)',
                content: '[Session 1 | Turn #1] USER: Atlas-Cluster storage quota approved at 512 GB.',
                rawScore: 0.88,
                score: 0.88
            };
            const retryPacked = {
                packedItems: [anchorPackedItem],
                packedEntries: ['### [MEMORY] Memory #2 (decision) (Score: 88.0%)\n[Session 1 | Turn #1] USER: Atlas-Cluster storage quota approved at 512 GB.\n\n---\n'],
                citations: [{ type: 'memory', id: 2, category: 'decision', title: 'Memory #2 (decision)', score: 0.88, status: 'ACTIVE' }],
                packedCount: 1,
                totalTokens: 40,
                contextText: '### [MEMORY] Memory #2 (decision) (Score: 88.0%)\n[Session 1 | Turn #1] USER: Atlas-Cluster storage quota approved at 512 GB.\n\n---\n',
                conflicts: []
            };
            const govRetryRes = executeBathysConditionalClueRetry({
                db,
                packed: retryPacked,
                items: [anchorPackedItem, approvedRescue, disallowedCandidate],
                allCandidateRows: [anchorPackedItem, approvedRescue, disallowedCandidate],
                distinctiveTerms: ['atlas-cluster', 'storage', 'quota', 'retention', 'window'],
                distinctiveStems: ['atlas-cluster', 'storag', 'quota', 'retent', 'window'],
                epistemicStatus: 'SUPPORTED',
                availableTokens: 800,
                limitTokens: 1200,
                snapshotIds: [2, 5]
            });
            assert.equal(govRetryRes.triggered, true, 'Governed clue retry must trigger when retention/window clue is unpacked');
            assert.deepEqual(govRetryRes.rescued_ids, [5], 'Clue retry must rescue only approved snapshot candidate #5');
            assert.ok(!govRetryRes.rescued_ids.includes(4), 'Disallowed out-of-scope candidate #4 must never be rescued');

            // 4. Empty snapshot allowlist (`snapshot_ids: []`) blocks all chunks cleanly (`0` citations)
            const emptyScope = await unifiedRetrieve({
                query: 'What is the Atlas-Cluster storage quota?',
                project: govProj,
                limit_tokens: 800,
                governance: { snapshot_ids: [] },
                _embedding: qVec
            });
            assert.equal(emptyScope.citations.length, 0, 'Empty snapshot_ids allowlist must pack zero memories');
            assert.equal(emptyScope.epistemic_status, 'NO_KNOWN_SUPPORT');

            // 5. Mutating approved source file src/quota.js on disk triggers fail-closed MANIFEST_MISMATCH
            fs.writeFileSync(validFile, 'export const APPROVED_QUOTA_GB = 2048; // mutated without re-approval\n', 'utf8');
            const blockedOnTamper = await unifiedRetrieve({
                query: 'What is the Atlas-Cluster storage quota?',
                project: govProj,
                include_state: true,
                limit_tokens: 1200,
                governance: {
                    snapshot_ids: approvedSnap.approved_ids,
                    exclude_drifted: true,
                    expected_manifest_hash: approvedSnap.manifest_hash
                },
                _embedding: qVec
            });
            assert.equal(blockedOnTamper.epistemic_status, 'GOVERNANCE_BLOCKED');
            assert.equal(blockedOnTamper.governance?.blocked, true);
            assert.equal(blockedOnTamper.governance?.block_reason, 'MANIFEST_MISMATCH');
            assert.deepEqual(blockedOnTamper.governance?.drifted_ids, [2]);
            assert.equal(blockedOnTamper.citations.length, 0);
            assert.ok(!blockedOnTamper.content[0].text.includes('512 GB'), 'Blocked response must never leak memory text');

            // 6. Malformed governance inputs & prototype-pollution / rollback cache guards fail closed
            assert.ok(normalizeGovernanceContract('invalid').invalidReason);
            const badIds = normalizeGovernanceContract({ snapshot_ids: [-5] });
            assert.ok(badIds.invalidReason);
            assert.equal(badIds.snapshotSet, null);
            const protoGov = Object.create({ snapshot_ids: [999], expected_manifest_hash: 'bad' });
            protoGov.exclude_drifted = true;
            const normProto = normalizeGovernanceContract(protoGov);
            assert.equal(normProto.invalidReason, null, 'Inherited prototype fields must not pollute own governance keys');
            assert.equal(normProto.hasSnapshotIds, false);

            // Uncommitted transaction rollback must never poison manifestDbDigestCache
            const preTxManifest = computeKnowledgeScopeManifest(db, { project: govProj, snapshot_ids: [2], verify_live_file_hashes: false });
            db.exec('BEGIN');
            db.prepare('UPDATE ide_agent_memory SET content = ? WHERE id = 2').run('Uncommitted transient edit');
            const midTxManifest = computeKnowledgeScopeManifest(db, { project: govProj, snapshot_ids: [2], verify_live_file_hashes: false });
            assert.notEqual(midTxManifest.manifest_hash, preTxManifest.manifest_hash);
            db.exec('ROLLBACK');
            const postRollbackManifest = computeKnowledgeScopeManifest(db, { project: govProj, snapshot_ids: [2], verify_live_file_hashes: false });
            assert.equal(postRollbackManifest.manifest_hash, preTxManifest.manifest_hash, 'Rolled-back tx must restore exact manifest hash');

            const badHashRes = await unifiedRetrieve({
                query: 'Atlas-Cluster',
                project: govProj,
                governance: { expected_manifest_hash: 'not-a-sha256' },
                _embedding: qVec
            });
            assert.equal(badHashRes.epistemic_status, 'GOVERNANCE_BLOCKED');
            assert.equal(badHashRes.governance?.block_reason, 'INVALID_MANIFEST_HASH');

            // 7. Carbon /audit-fix C1-1..C1-6 Regression Gates:
            // C1-1: Non-numeric Hydra string IDs preserve deterministic order and never collapse via NaN
            const hydraPack = packTokenBudget(
                [
                    { type: 'memory', id: 'hydra-alpha', title: 'Hydra Alpha', content: 'Atlas-Cluster primary replica alpha', score: 0.72 },
                    { type: 'memory', id: 'hydra-beta', title: 'Hydra Beta', content: 'Atlas-Cluster secondary replica beta', score: 0.72 }
                ],
                1200,
                ['atlas', 'replica']
            );
            assert.deepEqual(
                hydraPack.packedItems.map(it => it.id).sort(),
                ['hydra-alpha', 'hydra-beta'],
                'Non-numeric string memory IDs must never drop or collide via NaN'
            );
            const zeroVsEmptyPack = packTokenBudget(
                [
                    { type: 'memory', id: 0, title: 'Zero ID', content: 'Atlas-Cluster zero id node', score: 0.71 },
                    { type: 'memory', id: '', title: 'Empty ID', content: 'Atlas-Cluster empty string id node', score: 0.71 },
                    { type: 'memory', id: '   ', title: 'Whitespace ID', content: 'Atlas-Cluster whitespace string id node', score: 0.71 }
                ],
                1200,
                ['atlas', 'node']
            );
            assert.equal(zeroVsEmptyPack.packedItems.length, 3, 'Empty/whitespace string IDs must not collide with numeric ID 0');

            // C1-2: inspectRowDriftReadOnly preserves persisted is_drifted without quoted_sentence & handles directories cleanly
            fs.writeFileSync(validFile, 'export const APPROVED_QUOTA_GB = 512;\n', 'utf8');
            const normalizedValidHash = crypto.createHash('sha256').update('export const APPROVED_QUOTA_GB = 512;', 'utf8').digest('hex');
            const cleanExactMatch = inspectRowDriftReadOnly(
                {
                    id: 90,
                    provenance: JSON.stringify({ file: 'src/quota.js', anchor_hash: normalizedValidHash })
                },
                govProj,
                true
            );
            assert.equal(cleanExactMatch.is_drifted, false, 'Matching normalized file hash with is_drifted:false must be clean');
            const persistedOnlyDrift = inspectRowDriftReadOnly(
                {
                    id: 91,
                    provenance: JSON.stringify({
                        file: 'src/quota.js',
                        anchor_hash: normalizedValidHash,
                        is_drifted: true,
                        drift_reason: 'manual_audit_revoked'
                    })
                },
                govProj,
                true
            );
            assert.equal(persistedOnlyDrift.is_drifted, true, 'Persisted drift without quoted_sentence must remain drifted');
            assert.equal(persistedOnlyDrift.drift_reason, 'manual_audit_revoked');

            const dirProvDrift = inspectRowDriftReadOnly(
                {
                    id: 92,
                    provenance: JSON.stringify({ file: 'src', anchor_hash: validHash })
                },
                govProj,
                true
            );
            assert.equal(dirProvDrift.is_drifted, true, 'Directory path in provenance.file must fail closed without throwing');

            // C1-3: Non-plain-object instances (Set / Promise / throwing getters) & unsafe integer snapshot_ids fail closed; standalone flags activate governance
            assert.ok(normalizeGovernanceContract(new Set([2]))?.invalidReason, 'Set instance must be rejected as INVALID_GOVERNANCE_CONFIG');
            assert.ok(normalizeGovernanceContract(Promise.resolve({}))?.invalidReason, 'Promise instance must be rejected as INVALID_GOVERNANCE_CONFIG');
            assert.ok(
                normalizeGovernanceContract({ get [Symbol.toStringTag]() { throw new Error('boom'); } })?.invalidReason,
                'Throwing [Symbol.toStringTag] getter must fail closed without throwing'
            );
            assert.ok(normalizeGovernanceContract({ snapshot_ids: [Number.MAX_SAFE_INTEGER + 2] })?.invalidReason, 'Unsafe integer snapshot ID must fail closed');
            const hydraBlockedOnly = normalizeGovernanceContract({ allow_remote_hydra: false });
            assert.equal(hydraBlockedOnly.invalidReason, null);
            assert.equal(hydraBlockedOnly.active, true, 'allow_remote_hydra: false standalone must activate governance');
            assert.equal(hydraBlockedOnly.allowRemoteHydra, false);
            assert.equal(normalizeGovernanceContract({ lock_corpus_index: true }).active, true, 'lock_corpus_index standalone must activate governance');
            assert.equal(normalizeGovernanceContract({ verify_live_file_hashes: true }).active, true, 'verify_live_file_hashes standalone must activate governance');

            // C1-4: mode: 'state' with snapshot_nugget_keys / include_nuggets: false enforces governed state without leaking unapproved nuggets
            const governedStateOnly = await unifiedRetrieve({
                query: '*',
                mode: 'state',
                project: govProj,
                limit_tokens: 800,
                governance: { include_nuggets: false }
            });
            assert.equal(governedStateOnly.governance?.active, true);
            assert.ok(typeof governedStateOnly.governance?.actual_manifest_hash === 'string' && governedStateOnly.governance.actual_manifest_hash.length === 64);
            assert.ok(!governedStateOnly.content[0].text.includes('7777 GB'), 'Governed state mode must never leak unapproved steering nuggets');

            // C1-5 & C1-6: KRUSCH_EXCLUDE_DRIFTED=true parity between computeKnowledgeScopeManifest and unifiedRetrieve + non-null actual_manifest_hash when include_state: false
            const prevExclEnv = process.env.KRUSCH_EXCLUDE_DRIFTED;
            process.env.KRUSCH_EXCLUDE_DRIFTED = 'true';
            try {
                const envManifest = computeKnowledgeScopeManifest(db, { project: govProj });
                assert.ok(envManifest.drifted_ids.includes(3), 'Env-driven manifest must exclude drifted #3');
                const envScopedRes = await unifiedRetrieve({
                    query: 'What is the Atlas-Cluster storage quota?',
                    project: govProj,
                    include_state: false,
                    limit_tokens: 1000,
                    governance: { expected_manifest_hash: envManifest.manifest_hash },
                    _embedding: qVec
                });
                assert.equal(envScopedRes.governance?.blocked, false, 'Manifest computed under KRUSCH_EXCLUDE_DRIFTED=true must match unifiedRetrieve');
                assert.equal(envScopedRes.governance?.actual_manifest_hash, envManifest.manifest_hash);
                const noHashGovRes = await unifiedRetrieve({
                    query: 'What is the Atlas-Cluster storage quota?',
                    project: govProj,
                    include_state: false,
                    limit_tokens: 1000,
                    governance: { snapshot_ids: [2], exclude_drifted: true },
                    _embedding: qVec
                });
                assert.equal(typeof noHashGovRes.governance?.actual_manifest_hash, 'string');
                assert.equal(noHashGovRes.governance?.actual_manifest_hash?.length, 64);
            } finally {
                if (prevExclEnv === undefined) {
                    delete process.env.KRUSCH_EXCLUDE_DRIFTED;
                } else {
                    process.env.KRUSCH_EXCLUDE_DRIFTED = prevExclEnv;
                }
            }
        } finally {
            closeAllDatabases();
            try {
                fs.rmSync(projRoot, { recursive: true, force: true });
            } catch {}
        }
    });

    await t.test('Pillar 4F (MemRSI arXiv:2611.36706): Policy-Harness Config Normalization, INV-V2-09A Safety Floor Lock, Failure Diagnosis & Keep Gate', async () => {
        // 1. Default normalization parity + immutable EPISTEMIC_SAFE_FLOOR = 0.46 even under adversarial config
        const normDefault = normalizeRetrievalHarnessConfig(null);
        assert.deepEqual(normDefault, DEFAULT_RETRIEVAL_HARNESS_CONFIG);

        const adversarialCfg = normalizeRetrievalHarnessConfig({
            rrfK: 3, // below [8, 200] floor -> clamped to 8
            rrfWeight: 0.40,
            semZWeight: 0.40,
            idfZWeight: 0.10,
            spanWeight: 0.10,
            concordanceWeight: 0,
            priorWeight: 0,
            epistemicSafeFloor: 0.01 // MUST be ignored (locked at 0.46)
        });
        assert.equal(adversarialCfg.rrfK, 8);
        assert.equal(adversarialCfg.epistemicSafeFloor, 0.46, 'INV-V2-09A abstention floor must be immutable');
        const weightSum =
            adversarialCfg.rrfWeight +
            adversarialCfg.semZWeight +
            adversarialCfg.idfZWeight +
            adversarialCfg.spanWeight +
            adversarialCfg.concordanceWeight +
            adversarialCfg.priorWeight;
        assert.ok(Math.abs(weightSum - 1.0) < 1e-5, 'Normalized fusion weights must sum to 1.0');

        // 2. Low-support candidate (< 0.46) can NEVER cross abstention floor under evolved harness config
        const lowSupportPool = [
            { id: 1, content: 'unrelated alpha', rawScore: 0.34, score: 0.34, rawSemanticScore: 0.36, semanticScore: 0.34, idfOverlap: 0.10, userOverlap: 0.10 },
            { id: 2, content: 'atlas cluster quota', rawScore: 0.82, score: 0.82, rawSemanticScore: 0.78, semanticScore: 0.82, idfOverlap: 0.90, userOverlap: 0.90 }
        ];
        calibrateMultiArmFusion(lowSupportPool, {
            evalStems: ['atla', 'cluster', 'quota'],
            distinctiveStems: ['atla', 'cluster', 'quota'],
            hasRealQueryEmbedding: true,
            harnessConfig: adversarialCfg
        });
        assert.equal(lowSupportPool[0].score, 0.34, 'Low-support item (< 0.46) must never be lifted by harness evolution');

        // 3. Failure-trace diagnosis buckets & cohort summary
        const dTop1 = diagnoseRetrievalFailureTrace({
            goldIds: ['D1:2'],
            packedIds: ['D1:2', 'D2:4'],
            rankedPool: [{ id: 'D1:2', denseRank: 1, lexRank: 1, spanRank: 1 }]
        });
        assert.equal(dTop1.failure_mode, 'hit_top1_complete');

        const dSpanDom = diagnoseRetrievalFailureTrace({
            goldIds: ['D3:5'],
            packedIds: ['D1:1', 'D3:5'],
            rankedPool: [
                { id: 'D1:1', denseRank: 1, lexRank: 9, spanRank: 9 },
                { id: 'D3:5', denseRank: 14, lexRank: 1, spanRank: 1 }
            ]
        });
        assert.equal(dSpanDom.failure_mode, 'lexical_span_dominant_dense_miss');

        const dCrowded = diagnoseRetrievalFailureTrace({
            goldIds: ['D4:9'],
            packedIds: ['D1:1', 'D1:2', 'D1:3'],
            rankedPool: Array.from({ length: 12 }, (_, i) => ({ id: i === 9 ? 'D4:9' : `D1:${i + 1}`, denseRank: i + 1 }))
        });
        assert.equal(dCrowded.failure_mode, 'packing_crowding_miss');

        const cohort = summarizeMemRsiFailureCohort([dTop1, dSpanDom, dCrowded, dCrowded]);
        assert.equal(cohort.total_queries, 4);
        assert.equal(cohort.dominant_failure_mode, 'packing_crowding_miss');

        // 4. Keep-if-better gate enforces strict utility improvement + abstention & Hit@5 guardrails
        const baseMetrics = { hit_at_1_pct: 42.0, hit_at_5_pct: 64.0, mrr_pct: 51.0, packed_recall_pct: 63.0, abstention_rate_pct: 0.0 };
        const improvedMetrics = { hit_at_1_pct: 42.6, hit_at_5_pct: 64.2, mrr_pct: 51.4, packed_recall_pct: 63.3, abstention_rate_pct: 0.0 };
        const abstRegressed = { ...improvedMetrics, abstention_rate_pct: 0.5 };
        const marginalMetrics = { hit_at_1_pct: 42.01, hit_at_5_pct: 64.0, mrr_pct: 51.0, packed_recall_pct: 63.0, abstention_rate_pct: 0.0 };

        assert.equal(evaluateMemRsiKeepGate(baseMetrics, improvedMetrics).keep, true);
        assert.equal(evaluateMemRsiKeepGate(baseMetrics, abstRegressed).keep, false);
        assert.match(evaluateMemRsiKeepGate(baseMetrics, abstRegressed).reason, /ABSTENTION_REGRESSION/);
        assert.equal(evaluateMemRsiKeepGate(baseMetrics, marginalMetrics).keep, false);
    });

    await t.test('7. Wave 3B Regressions: rawScore immutability, <0.50 cap, EXPLICIT_MEMORY_ID_RE, 0.58 cliff, evalPool filters, [.-] spans, config idempotency & MemRSI edge cases', () => {
        // C4-01 + S5-01 + S5-02: rawScore stays strictly immutable, <0.50 capped strictly <0.50, NaN doesn't poison pool
        const capPool = [
            { id: 10, category: 'lesson', content: 'alpha beta gamma', rawScore: 0.485, score: 0.485, rawSemanticScore: 0.65, semanticScore: 0.85, idfOverlap: 0.9, userOverlap: 0.9 },
            { id: 20, category: 'lesson', content: 'alpha beta gamma', rawScore: 0.80, score: 0.80, rawSemanticScore: 0.75, semanticScore: 0.85, idfOverlap: 0.9, userOverlap: 0.9 },
            { id: 30, category: 'lesson', content: 'noise row', rawScore: NaN, score: 0.10, rawSemanticScore: NaN, semanticScore: NaN, idfOverlap: NaN, userOverlap: NaN }
        ];
        calibrateMultiArmFusion(capPool, { evalStems: ['alpha', 'beta', 'gamma'], distinctiveStems: ['alpha', 'beta', 'gamma'], hasRealQueryEmbedding: true });
        assert.equal(capPool[0].rawScore, 0.485, 'rawScore must be immutable');
        assert.ok(capPool[0].score < 0.50, `Pre-cal rawScore < 0.50 must stay < 0.50, got ${capPool[0].score}`);
        assert.equal(capPool[1].rawScore, 0.80, 'rawScore >= 0.50 must also stay immutable');
        assert.equal(Number.isFinite(capPool[1].score), true, 'NaN feature must not poison pool');
        assert.equal(capPool[2].score, 0.10, 'NaN rawScore must not climb to 0.46');

        // S5-11: infoWeight: 0 is a strict no-op (no score clamp or _unclampedScore drift)
        const zeroInfoPool = [
            { id: 1, content: 'alpha beta', rawScore: 1.0, score: 1.0, _unclampedScore: 1.0 },
            { id: 2, content: 'gamma delta', rawScore: 0.8, score: 0.8, _unclampedScore: 0.8 }
        ];
        const zeroOut = calibrateInformationTheoreticRelevance('alpha beta', zeroInfoPool, { infoWeight: 0 });
        assert.equal(zeroOut.calibratedCount, 0);
        assert.equal(zeroInfoPool[0].score, 1.0);
        assert.equal(zeroInfoPool[0]._unclampedScore, 1.0);

        // C4-01 on calibrateInformationTheoreticRelevance: rawScore immutable & <0.50 capped <0.50
        const infoCapPool = [
            { id: 1, content: 'alpha raretoken', rawScore: 0.48, score: 0.48, _unclampedScore: 0.48, idfOverlap: 0.9, userOverlap: 0.9 },
            { id: 2, content: 'generic filler '.repeat(20), rawScore: 0.70, score: 0.70, _unclampedScore: 0.70, idfOverlap: 0.1, userOverlap: 0.1 }
        ];
        calibrateInformationTheoreticRelevance('alpha raretoken', infoCapPool, { infoWeight: 0.40 });
        assert.equal(infoCapPool[0].rawScore, 0.48);
        assert.ok(infoCapPool[0].score < 0.50);
        assert.equal(infoCapPool[1].rawScore, 0.70);

        // S5-12: omitting harnessConfig vs {} vs DEFAULT produces identical lexical scores
        const makeLexPool = () => ([
            { id: 1, content: 'alpha beta', rawScore: 0.70, score: 0.70, idfOverlap: 0.8, userOverlap: 0.8 },
            { id: 2, content: 'alpha only', rawScore: 0.60, score: 0.60, idfOverlap: 0.4, userOverlap: 0.4 }
        ]);
        const pOmit = makeLexPool();
        const pEmpty = makeLexPool();
        const pDef = makeLexPool();
        calibrateMultiArmFusion(pOmit, { evalStems: ['alpha', 'beta'], hasRealQueryEmbedding: false });
        calibrateMultiArmFusion(pEmpty, { evalStems: ['alpha', 'beta'], hasRealQueryEmbedding: false, harnessConfig: {} });
        calibrateMultiArmFusion(pDef, { evalStems: ['alpha', 'beta'], hasRealQueryEmbedding: false, harnessConfig: DEFAULT_RETRIEVAL_HARNESS_CONFIG });
        assert.equal(pOmit[0].score, pEmpty[0].score);
        assert.equal(pOmit[0].score, pDef[0].score);

        // S5-13 + S5-34: normalizeRetrievalHarnessConfig idempotency & whitespace/array rejection
        const extremeCfg = normalizeRetrievalHarnessConfig({
            rrfK: '  ',
            rrfWeight: 0.70,
            semZWeight: 0.02,
            idfZWeight: 0.02,
            spanWeight: 0.02,
            concordanceWeight: [],
            priorWeight: 0,
            deltaScale: '   '
        });
        assert.equal(extremeCfg.rrfK, DEFAULT_RETRIEVAL_HARNESS_CONFIG.rrfK);
        assert.equal(extremeCfg.deltaScale, DEFAULT_RETRIEVAL_HARNESS_CONFIG.deltaScale);
        assert.ok(extremeCfg.rrfWeight <= 0.70 + 1e-6);
        assert.deepEqual(normalizeRetrievalHarnessConfig(extremeCfg), extremeCfg);

        // S5-14: tied candidates break ties newest-ID-first inside buildPositiveArmRanks
        const tiedPool = [
            { id: 5, content: 'alpha beta', rawScore: 0.70, score: 0.70, idfOverlap: 0.8, userOverlap: 0.8 },
            { id: 50, content: 'alpha beta', rawScore: 0.70, score: 0.70, idfOverlap: 0.8, userOverlap: 0.8 }
        ];
        calibrateMultiArmFusion(tiedPool, { evalStems: ['alpha', 'beta'], hasRealQueryEmbedding: false });
        assert.ok(tiedPool[1]._fernScore > tiedPool[0]._fernScore, 'Newer ID #50 must beat older tied ID #5');

        // S5-16: EXPLICIT_MEMORY_ID_RE ignores Turn #2 / pass #18 / PR #2 while keeping Memory #17 / rule #5 / ref #17
        const noisyAnchors = extractRelationalGraphAnchors({
            id: 99,
            content: '[Session 4 | Turn #2] Reviewed pass #18 and PR #2; see Memory #17, rule #5, and (ref #42).'
        });
        assert.deepEqual(noisyAnchors.explicitMemoryIds.sort((a, b) => a - b), [5, 17, 42]);

        // C4-02 + S5-33: [.-] dotted/hyphenated tokens & consistent (matchedStemCount, minWindowTokens)
        const dotSpan = computeSpanProximityFeatures('fixed sha-256 drift in sqlite-engine.js', ['sqlite-engine.js', 'sha-256']);
        assert.ok(dotSpan.spanTightness > 0.5, `Expected high tightness on [.-] tokens, got ${dotSpan.spanTightness}`);
        const blendSpan = computeSpanProximityFeatures(
            'alpha ' + 'pad '.repeat(12) + 'beta',
            ['alpha', 'beta'],
            'alpha'
        );
        assert.ok(blendSpan.minWindowTokens >= blendSpan.matchedStemCount, `Impossible tuple: ${JSON.stringify(blendSpan)}`);

        // S5-03 + S5-04 + S5-15 + S5-17 + C4-05: probeRelationalMemoryGraph checks
        const qVec = makeDenseVec([[0, 1.0]], 11);
        const posVec = makeDenseVec([[0, 0.25], [3, 0.96]], 12); // positive cosine
        const negVec = makeDenseVec([[0, -0.60], [4, 0.80]], 13); // negative cosine
        const seedVec = makeDenseVec([[0, 0.95], [5, 0.31]], 14);
        const rows = [
            { id: 1, category: 'decision', status: 'ACTIVE', content: 'Primary seed memory with zero outgoing refs.', embedding: JSON.stringify(seedVec) },
            { id: 2, category: 'invariant', status: 'ACTIVE', content: 'Reverse ref citing Memory #1 with positive vector.', embedding: JSON.stringify(posVec) },
            { id: 3, category: 'invariant', status: 'ACTIVE', content: 'Reverse ref citing Memory #1 with negative vector.', embedding: JSON.stringify(negVec) },
            { id: 4, category: 'invariant', status: 'SUPERSEDED', content: 'Superseded reverse ref citing Memory #1.', embedding: JSON.stringify(posVec) },
            { id: 5, category: 'bug', status: 'ACTIVE', content: 'Wrong category reverse ref citing Memory #1.', embedding: JSON.stringify(posVec) },
            { id: 6, category: 'invariant', status: 'ACTIVE', content: 'Isotropic neighbor citing Memory #1.', _isEntityOnlyIsotropicNeighbor: true, embedding: JSON.stringify(posVec) }
        ];
        const mockDb = {
            prepare(sql) {
                if (sql.includes('PRAGMA table_info')) return { all: () => [{ name: 'provenance' }] };
                return { all: () => [] };
            }
        };
        const probeOut = probeRelationalMemoryGraph(mockDb, {
            rawQuery: 'test query',
            queryEmbedding: qVec,
            hasRealQueryEmbedding: true,
            distinctiveStems: ['seed', 'alpha'],
            evalStems: ['seed', 'alpha'],
            hop1Items: [{ id: 1, rawScore: 0.72, score: 0.72, content: rows[0].content, category: 'decision', status: 'ACTIVE' }],
            candidateMap: new Map(rows.map(r => [r.id, r])),
            allCandidateRows: rows,
            normCategory: null
        });
        assert.equal(probeOut.ok, true);
        assert.ok(probeOut.relationalBoostById.has(2), 'REVERSE_ID_REF must trigger even when seed has no outgoing links');
        assert.ok(probeOut.relationalBoostById.has(5), 'Authoritative bug row #5 must be included without normCategory filter');
        assert.ok(!probeOut.relationalBoostById.has(4), 'SUPERSEDED row must be filtered out of evalPool');
        assert.ok(!probeOut.relationalBoostById.has(6), 'Entity-only isotropic neighbor must be excluded without uncovered stem');
        if (probeOut.relationalBoostById.has(3)) {
            assert.ok(
                probeOut.relationalBoostById.get(2).probeScore > probeOut.relationalBoostById.get(3).probeScore,
                'Positive cosine must beat negative cosine (no 0.58 zero-cosine cliff)'
            );
        }

        const catOut = probeRelationalMemoryGraph(mockDb, {
            rawQuery: 'test query',
            queryEmbedding: qVec,
            hasRealQueryEmbedding: true,
            distinctiveStems: ['seed'],
            evalStems: ['seed'],
            hop1Items: [{ id: 1, rawScore: 0.72, score: 0.72, content: rows[0].content, category: 'decision', status: 'ACTIVE' }],
            candidateMap: new Map(rows.map(r => [r.id, r])),
            allCandidateRows: rows,
            normCategory: 'invariant'
        });
        assert.ok(!catOut.relationalBoostById.has(5), 'normCategory filter must exclude wrong-category rows from evalPool');

        // S5-25: transient PRAGMA error must not latch hasProvenanceColumn = false
        let pragmaCalls = 0;
        const flakyDb = {
            prepare() {
                pragmaCalls++;
                if (pragmaCalls === 1) throw new Error('SQLITE_BUSY');
                return { all: () => [{ name: 'provenance' }] };
            }
        };
        assert.equal(hasProvenanceColumn(flakyDb), false);
        assert.equal(hasProvenanceColumn(flakyDb), true);

        // S5-28: best_packed_rank > 5 with omitted rankedPool preserves best_packed_rank
        const deepPacked = diagnoseRetrievalFailureTrace({
            goldIds: ['G1'],
            packedIds: ['A', 'B', 'C', 'D', 'E', 'F', 'G1'],
            rankedPool: []
        });
        assert.equal(deepPacked.best_packed_rank, 7);
        assert.equal(deepPacked.failure_mode, 'deep_rank_miss');

        // S5-10 + S5-27: evaluateMemRsiKeepGate validates metrics & uses symmetric epsilon
        const baseMetrics = { hit_at_1_pct: 42.0, hit_at_5_pct: 64.0, mrr_pct: 51.0, packed_recall_pct: 63.0, abstention_rate_pct: 0.0 };
        assert.equal(evaluateMemRsiKeepGate({ hit_at_1_pct: 50 }, { hit_at_1_pct: 60 }).keep, false);
        assert.equal(evaluateMemRsiKeepGate(baseMetrics, { ...baseMetrics, abstention_rate_pct: NaN }).reason, 'REJECTED_INVALID_METRICS');
        assert.equal(evaluateMemRsiKeepGate(baseMetrics, { ...baseMetrics, hit_at_1_pct: 105 }).reason, 'REJECTED_INVALID_METRICS');
        assert.equal(evaluateMemRsiKeepGate(baseMetrics, baseMetrics, { minUtilityGainPct: 0 }).keep, false);
        const epsBase = { hit_at_1_pct: 50, hit_at_5_pct: 90, mrr_pct: 50, packed_recall_pct: 50, abstention_rate_pct: 0 };
        const epsCand = { hit_at_1_pct: 51, hit_at_5_pct: 89.85, mrr_pct: 50, packed_recall_pct: 50, abstention_rate_pct: 0 };
        assert.equal(evaluateMemRsiKeepGate(epsBase, epsCand, { maxHit5DropPct: 0.15 }).keep, true);
    });

    await t.test('8. R01 Lens 3 regression: projectBoundedSimplex water-fill guarantees unit sum and strict idempotency', () => {
        const cfg = normalizeRetrievalHarnessConfig({
            rrfWeight: 0,
            semZWeight: 0,
            idfZWeight: 0,
            spanWeight: 0,
            concordanceWeight: 0,
            priorWeight: 1
        });
        const weights = [
            cfg.rrfWeight,
            cfg.semZWeight,
            cfg.idfZWeight,
            cfg.spanWeight,
            cfg.concordanceWeight,
            cfg.priorWeight
        ];
        const sum = weights.reduce((a, b) => a + b, 0);
        assert.ok(Math.abs(sum - 1.0) <= 1e-6, `Expected unit sum 1.0, got ${sum} (${JSON.stringify(weights)})`);
        assert.deepEqual(normalizeRetrievalHarnessConfig(cfg), cfg, 'Projection must be strictly idempotent');
        assert.equal(cfg.priorWeight, 0.30);
        assert.ok(cfg.rrfWeight >= 0.02 && cfg.rrfWeight <= 0.70);
        assert.ok(cfg.semZWeight >= 0.02 && cfg.semZWeight <= 0.70);
        assert.ok(cfg.idfZWeight >= 0.02 && cfg.idfZWeight <= 0.70);
        assert.ok(cfg.spanWeight >= 0.02 && cfg.spanWeight <= 0.70);
        assert.ok(cfg.concordanceWeight >= 0.0 && cfg.concordanceWeight <= 0.50);
    });

    await t.test('9. R02 Lens 3 regression: probeRelationalMemoryGraph isolates project across explicit ID, provenance, and FTS rescues', async () => {
        const { DatabaseSync } = await import('node:sqlite');
        const isoDb = new DatabaseSync(':memory:');
        try {
            isoDb.exec(`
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
                    created_at TEXT,
                    updated_at TEXT,
                    embedding TEXT,
                    embedding_blob BLOB
                );
                CREATE VIRTUAL TABLE ide_agent_memory_fts USING fts5(content, tags, content='ide_agent_memory', content_rowid='id', tokenize='porter unicode61');
                CREATE TRIGGER ide_agent_memory_ai AFTER INSERT ON ide_agent_memory BEGIN
                    INSERT INTO ide_agent_memory_fts(rowid, content, tags) VALUES (new.id, new.content, new.tags);
                END;
            `);
            const ins = isoDb.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, tags, provenance, status) VALUES (?, ?, 'decision', ?, ?, ?, 'ACTIVE')`);
            ins.run(1, 'projA', 'Aurora ledger rule INV-42 see Memory #2', '["aurora"]', JSON.stringify({ file: 'src/ledger.js' }));
            ins.run(2, 'projB', 'Aurora ledger confidential beta secrets INV-42', '["aurora"]', JSON.stringify({ file: 'src/ledger.js' }));
            ins.run(3, 'projB', 'Aurora ledger beta FTS only INV-42 extra', '["aurora"]', JSON.stringify({ file: 'src/ledger.js' }));
            ins.run(4, 'projA', 'Aurora ledger alpha FTS rescued INV-42 extra', '["aurora"]', JSON.stringify({ file: 'src/ledger.js' }));
            for (let i = 10; i < 38; i++) {
                ins.run(i, 'projA', `Routine filler item ${i} about generic work`, '["filler"]', null);
            }
            const candidateRows = isoDb.prepare(`SELECT * FROM ide_agent_memory WHERE project = 'projA' AND id != 4 ORDER BY id ASC`).all();
            const candidateMap = new Map(candidateRows.map(r => [Number(r.id), r]));
            const hop1Items = candidateRows.map(r => ({
                id: r.id,
                type: 'memory',
                category: r.category,
                content: r.content,
                tags: r.tags,
                provenance: r.provenance,
                rawScore: r.id === 1 ? 0.80 : 0.25,
                score: r.id === 1 ? 0.80 : 0.25,
                _unclampedScore: r.id === 1 ? 0.82 : 0.25
            }));

            const relRes = probeRelationalMemoryGraph(isoDb, {
                rawQuery: 'Aurora ledger extra',
                distinctiveTerms: ['aurora', 'ledger', 'extra'],
                distinctiveStems: ['aurora', 'ledger', 'extra'],
                evalStems: ['aurora', 'ledger', 'extra'],
                hop1Items,
                candidateMap,
                allCandidateRows: candidateRows,
                project: 'projA'
            });
            assert.equal(relRes.triggered, true);
            const rescuedIds = relRes.rescuedRows.map(r => Number(r.id));
            assert.equal(rescuedIds.includes(2), false, 'projB explicit #2 ref must never be rescued into projA');
            assert.equal(rescuedIds.includes(3), false, 'projB FTS/provenance row #3 must never be rescued into projA');
            assert.equal(rescuedIds.includes(4), true, 'projA matching row #4 should still be rescued');
            assert.equal(relRes.relationalBoostById.has(2), false);
            assert.equal(relRes.relationalBoostById.has(3), false);

            // R03 Item 6: whitespace-padded project must NOT be trimmed into 'projA'
            const paddedRelRes = probeRelationalMemoryGraph(isoDb, {
                rawQuery: 'Aurora ledger extra',
                distinctiveTerms: ['aurora', 'ledger', 'extra'],
                distinctiveStems: ['aurora', 'ledger', 'extra'],
                evalStems: ['aurora', 'ledger', 'extra'],
                hop1Items,
                candidateMap,
                allCandidateRows: candidateRows,
                project: '  projA  '
            });
            assert.equal(
                paddedRelRes.rescuedRows.some(r => Number(r.id) === 4),
                false,
                'Whitespace-padded project must not trim/alias to projA during relational rescue'
            );
        } finally {
            isoDb.close();
        }
    });
});
