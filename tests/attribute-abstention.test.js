import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { extractQueryTokens, stemToken } from '../src/retrieval-lexical.js';
import {
    buildMemoryLineageChain,
    detectActiveConflicts,
    detectTemporalUpdates,
    computeUnattestedQueryTerms,
    computeCorpusUnattestedTerms,
    evaluateAttributeGrounding
} from '../src/retrieval-epistemic.js';

test('Pillar 3: Compositional Attribute-Level Epistemic Grounding Suite (evaluateAttributeGrounding)', async (t) => {
    await t.test('0. Exports contract: preserves all 5 v1.9.0 exports plus evaluateAttributeGrounding', () => {
        assert.equal(typeof buildMemoryLineageChain, 'function');
        assert.equal(typeof detectActiveConflicts, 'function');
        assert.equal(typeof detectTemporalUpdates, 'function');
        assert.equal(typeof computeUnattestedQueryTerms, 'function');
        assert.equal(typeof computeCorpusUnattestedTerms, 'function');
        assert.equal(typeof evaluateAttributeGrounding, 'function');
    });

    await t.test('1. Entity attested in USER:, attribute word ONLY mentioned in ASSISTANT: suggestion (rawCosine = 0.43) -> UNATTESTED_ATTRIBUTE', () => {
        const candidateRows = [
            {
                id: 4,
                category: 'decision',
                status: 'ACTIVE',
                content: '[Session 1 | Date: Jan 10, 2026 | Turn #4/24] USER: My golden retriever Max loves swimming at the lake every Saturday morning. | ASSISTANT: That sounds great! Have you considered entering Max in a regional agility championship or getting a microchip passport?'
            },
            {
                id: 5,
                category: 'decision',
                status: 'ACTIVE',
                content: '[Session 1 | Date: Jan 10, 2026 | Turn #5/24] USER: Mostly we just stick to long trail hikes and beach fetch sessions. | ASSISTANT: Trail hikes and fetch are wonderful low-impact exercise.'
            }
        ];
        const packedItems = [
            { type: 'memory', id: 4, content: candidateRows[0].content }
        ];
        const { distinctiveTerms } = extractQueryTokens(
            'when did max enter the regional agility championship?'.toLowerCase()
        );

        const res = evaluateAttributeGrounding(distinctiveTerms, packedItems, candidateRows, {
            maxRawCosine: 0.43,
            isGenerativeAdvisory: false
        });

        assert.equal(res.status, 'UNATTESTED_ATTRIBUTE');
        assert.ok(res.attested_anchors.includes('max'), 'Entity "max" from USER: must be an attested anchor');
        assert.ok(
            res.unattested_user_terms.includes('agility') && res.unattested_user_terms.includes('championship'),
            'Words spoken ONLY by ASSISTANT: must be flagged in unattested_user_terms'
        );
        assert.ok(res.max_joint_user_coverage < 0.65);
        assert.equal(res.max_raw_cosine, 0.43);
    });

    await t.test('2. Disjoint-turn split ("Max" in Session 1 Turn #2 about dog diet; "registry" in Session 5 Turn #30 about Docker registry; rawCosine = 0.44) -> UNATTESTED_ATTRIBUTE & unlinked_attribute_terms flags "registry"', () => {
        const candidateRows = [
            {
                id: 2,
                category: 'decision',
                status: 'ACTIVE',
                content: '[Session 1 | Date: Jan 3, 2026 | Turn #2/40] USER: My dog Max is currently eating a grain-free salmon kibble diet twice daily. | ASSISTANT: Salmon kibble is a solid choice for coat health.'
            },
            {
                id: 3,
                category: 'decision',
                status: 'ACTIVE',
                content: '[Session 1 | Date: Jan 3, 2026 | Turn #3/40] USER: Max also gets freeze-dried liver treats after evening walks. | ASSISTANT: Noted!'
            },
            {
                id: 30,
                category: 'decision',
                status: 'ACTIVE',
                content: '[Session 5 | Date: Feb 19, 2026 | Turn #30/40] USER: We configured our private Docker container registry on port 5000 with mutual TLS. | ASSISTANT: Private container registry verified.'
            }
        ];

        // Even when BOTH Session 1 Turn #2 and Session 5 Turn #30 are packed and "registry" precedes "Max" in query order
        const packedItems = [
            { type: 'memory', id: 2, content: candidateRows[0].content },
            { type: 'memory', id: 30, content: candidateRows[2].content }
        ];
        const { distinctiveTerms } = extractQueryTokens('which registry is max in?'.toLowerCase());

        const res = evaluateAttributeGrounding(distinctiveTerms, packedItems, candidateRows, {
            maxRawCosine: 0.44,
            isGenerativeAdvisory: false
        });

        assert.equal(res.status, 'UNATTESTED_ATTRIBUTE');
        assert.ok(res.attested_anchors.includes('max'));
        assert.deepEqual(res.unlinked_attribute_terms, ['registry']);
        assert.equal(res.unattested_user_terms.length, 0);
        assert.equal(res.max_joint_user_coverage, 0.5);
        assert.equal(res.max_raw_cosine, 0.44);
    });

    await t.test('3. Genuine +-1 adjacent same-session turn answer (Turn #5 USER: names "Project Aurora", Turn #6 USER: sets budget to "$4,500") -> GROUNDED', () => {
        const candidateRows = [
            {
                id: 5,
                category: 'decision',
                status: 'ACTIVE',
                content: '[Session 2 | Date: Mar 8, 2026 | Turn #5/20] USER: Let us kick off Project Aurora for the Q3 analytics pipeline overhaul. | ASSISTANT: Great! Have you settled on a cloud budget for it yet?'
            },
            {
                id: 6,
                category: 'decision',
                status: 'ACTIVE',
                content: '[Session 2 | Date: Mar 8, 2026 | Turn #6/20] USER: Yes, we approved a total budget of $4,500 for compute and storage. | ASSISTANT: Logged $4,500 budget for Project Aurora.'
            }
        ];
        const packedItems = [
            { type: 'memory', id: 5, content: candidateRows[0].content },
            { type: 'memory', id: 6, content: candidateRows[1].content }
        ];
        const { distinctiveTerms } = extractQueryTokens(
            'what budget did we approve for project aurora?'.toLowerCase()
        );

        const res = evaluateAttributeGrounding(distinctiveTerms, packedItems, candidateRows, {
            maxRawCosine: 0.44,
            isGenerativeAdvisory: false
        });

        assert.equal(res.status, 'GROUNDED');
        assert.equal(res.unattested_user_terms.length, 0);
        assert.equal(res.unlinked_attribute_terms.length, 0);
        assert.equal(res.max_joint_user_coverage, 1);
    });

    await t.test('4. High raw cosine (rawCosine = 0.54 >= 0.50) zero-lexical-overlap paraphrase -> GROUNDED', () => {
        const candidateRows = [
            {
                id: 11,
                category: 'invariant',
                status: 'ACTIVE',
                content: '[Session 3 | Date: Apr 2, 2026 | Turn #11/30] USER: Every microservice endpoint emits RFC 7807 problem-details payloads whenever schema validation fails. | ASSISTANT: Recorded.'
            }
        ];
        const packedItems = [
            { type: 'memory', id: 11, content: candidateRows[0].content }
        ];
        const { distinctiveTerms } = extractQueryTokens(
            'how are http error responses formatted across backend apis?'.toLowerCase()
        );

        const res = evaluateAttributeGrounding(distinctiveTerms, packedItems, candidateRows, {
            maxRawCosine: 0.54,
            isGenerativeAdvisory: false
        });

        assert.equal(res.status, 'GROUNDED');
        assert.equal(res.max_raw_cosine, 0.54);
    });

    await t.test('5. isGenerativeAdvisory: true coding request -> GROUNDED early exit', () => {
        const candidateRows = [
            {
                id: 1,
                category: 'invariant',
                status: 'ACTIVE',
                content: '[Session 1 | Date: Apr 1, 2026 | Turn #1/10] USER: Always prefer pure ESM modules and strict JSDoc types. | ASSISTANT: Understood.'
            }
        ];
        const packedItems = [
            { type: 'memory', id: 1, content: candidateRows[0].content }
        ];
        const { distinctiveTerms } = extractQueryTokens(
            'please write an exponential backoff retry helper with jitter'.toLowerCase()
        );

        const res = evaluateAttributeGrounding(distinctiveTerms, packedItems, candidateRows, {
            maxRawCosine: 0.29,
            isGenerativeAdvisory: true
        });

        assert.equal(res.status, 'GROUNDED');
        assert.deepEqual(res.attested_anchors, []);
        assert.deepEqual(res.unattested_user_terms, []);
        assert.deepEqual(res.unlinked_attribute_terms, []);
        assert.equal(res.max_joint_user_coverage, 1);
        assert.equal(res.max_raw_cosine, 0.29);
    });

    await t.test('6. Completely unattested multi-term topic (rawCosine = 0.31, 0 anchors) -> UNSUPPORTED', () => {
        const candidateRows = [
            {
                id: 1,
                category: 'decision',
                status: 'ACTIVE',
                content: '[Session 1 | Date: May 1, 2026 | Turn #1/12] USER: Store embeddings as 4096-byte Float32Array blobs inside SQLite WAL tables. | ASSISTANT: Stored.'
            },
            {
                id: 2,
                category: 'decision',
                status: 'ACTIVE',
                content: '[Session 1 | Date: May 1, 2026 | Turn #2/12] USER: Authenticate hardware sessions via WebAuthn passkeys. | ASSISTANT: Configured.'
            }
        ];
        const packedItems = [
            { type: 'memory', id: 1, content: candidateRows[0].content }
        ];
        const { distinctiveTerms } = extractQueryTokens(
            'what kubernetes helm chart values did we configure for kafka brokers?'.toLowerCase()
        );

        const res = evaluateAttributeGrounding(distinctiveTerms, packedItems, candidateRows, {
            maxRawCosine: 0.31,
            isGenerativeAdvisory: false
        });

        assert.equal(res.status, 'UNSUPPORTED');
        assert.deepEqual(res.attested_anchors, []);
        assert.ok(res.unattested_user_terms.includes('kubernetes'));
        assert.ok(res.unattested_user_terms.includes('kafka'));
        assert.equal(res.max_joint_user_coverage, 0);
        assert.equal(res.max_raw_cosine, 0.31);
    });

    await t.test('7. Session boundary isolation & precomputed _userStems: adjacent row IDs in DIFFERENT sessions never merge into W_k', () => {
        const rowSess1 = {
            id: 10,
            _sessionId: 1,
            _userStems: new Set(['aurora', 'kick'].map(stemToken)),
            _userRaw: 'kick off project aurora',
            content: '[Session 1 | Turn #10] USER: Kick off Project Aurora. | ASSISTANT: Ready.'
        };
        const rowSess2 = {
            id: 11,
            _sessionId: 2,
            _userStems: new Set(['budget', 'hosting'].map(stemToken)),
            _userRaw: 'set hosting budget',
            content: '[Session 2 | Turn #11] USER: Set hosting budget. | ASSISTANT: Ok.'
        };
        const packedItems = [
            { type: 'memory', id: 10, _userStems: rowSess1._userStems, _userRaw: rowSess1._userRaw, content: rowSess1.content },
            { type: 'memory', id: 11, _userStems: rowSess2._userStems, _userRaw: rowSess2._userRaw, content: rowSess2.content }
        ];

        const res = evaluateAttributeGrounding(['aurora', 'budget'], packedItems, [rowSess1, rowSess2], {
            maxRawCosine: 0.44,
            isGenerativeAdvisory: false
        });

        assert.equal(res.status, 'UNATTESTED_ATTRIBUTE');
        assert.deepEqual(res.unlinked_attribute_terms, ['budget']);
        assert.equal(res.max_joint_user_coverage, 0.5);
    });

    await t.test('8. Ubiquitous stem exclusion (>40% dfUser) & INV-V2-03 static zero-leakage check on src/retrieval-epistemic.js', () => {
        const candidateRows = [];
        // Row 1 (Session 1): specific entity "nebula" + ubiquitous word "dashboard"
        candidateRows.push({
            id: 1,
            content: '[Session 1 | Turn #1] USER: Nebula analytics dashboard initialized with dark theme. | ASSISTANT: Ready.'
        });
        // Rows 2..7 (Sessions 2..3): ubiquitous word "dashboard" (>40% of 10 rows -> 8/10 rows)
        for (let i = 2; i <= 8; i++) {
            candidateRows.push({
                id: i,
                content: `[Session 2 | Turn #${i}] USER: Updated dashboard widget layout spacing #${i}. | ASSISTANT: Done.`
            });
        }
        // Row 9 (Session 4): ubiquitous word "dashboard" + unrelated "graphql federation"
        candidateRows.push({
            id: 9,
            content: '[Session 4 | Turn #9] USER: Configured graphql federation on the admin dashboard. | ASSISTANT: Configured.'
        });
        candidateRows.push({
            id: 10,
            content: '[Session 4 | Turn #10] USER: Checked build pipeline logs. | ASSISTANT: Clean.'
        });

        const packedItems = [
            { type: 'memory', id: 1, content: candidateRows[0].content },
            { type: 'memory', id: 9, content: candidateRows[8].content }
        ];

        const res = evaluateAttributeGrounding(
            ['nebula', 'analytics', 'dashboard', 'graphql', 'federation'],
            packedItems,
            candidateRows,
            { maxRawCosine: 0.44, isGenerativeAdvisory: false }
        );

        assert.equal(res.status, 'UNATTESTED_ATTRIBUTE');
        assert.equal(res.attested_anchors.at(-1), 'dashboard', 'Ubiquitous "dashboard" (dfUser=9) must sort last in attested_anchors');
        assert.ok(
            res.attested_anchors.indexOf('nebula') < res.attested_anchors.indexOf('dashboard'),
            'Highest-IDF anchor "nebula" must sort ahead of ubiquitous "dashboard"'
        );
        assert.deepEqual(res.unattested_user_terms, []);
        assert.equal(res.max_joint_user_coverage, 0.6);
        assert.ok(
            res.unlinked_attribute_terms.includes('graphql') && res.unlinked_attribute_terms.includes('federation'),
            'Ubiquitous "dashboard" (>40% dfUser) must not bridge unrelated Session 4 "graphql federation" to Session 1 "nebula"'
        );

        // Verify INV-V2-03 zero-leakage patterns on src/retrieval-epistemic.js
        const srcCode = fs.readFileSync(
            path.resolve(import.meta.dirname, '..', 'src', 'retrieval-epistemic.js'),
            'utf8'
        );
        const forbidden = [
            /\bprobing_questions\b/i,
            /\bsource_chat_ids\b/i,
            /\bideal_response\b/i,
            /\bUNRECORDED_ASPECT_PROBE\b/i,
            /\b(openweather|formspree|budgettracker|figma|trello|jira|alembic)\b/i,
            /\b(DETAIL_HEAD_STEMS|ACTION_MODIFIER_STEMS|EPISTEMIC_STOP_WORDS|isUnattestedHeadDetail)\b/,
            /\b(celebrated|enrolled|practiced)\b/i
        ];
        for (const pat of forbidden) {
            assert.equal(pat.test(srcCode), false, `src/retrieval-epistemic.js must not match forbidden pattern ${pat}`);
        }
    });

    await t.test('9. Sparse non-adjacent rescued turns in same session (Turn #2 vs Turn #58) do NOT merge into ±1 window W_k -> UNATTESTED_ATTRIBUTE', () => {
        // Simulates >KRUSCH_MAX_ACTIVE_SCAN rescue where only Turn #2 and Turn #58 of Session 1 are in allCandidateRows
        const sparseRescuedRows = [
            {
                id: 2,
                category: 'decision',
                status: 'ACTIVE',
                content: '[Session 1 | Date: Jan 02, 2026 | Turn #2/80] USER: Our dog Max eats salmon kibble twice daily. | ASSISTANT: Logged salmon kibble diet.'
            },
            {
                id: 58,
                category: 'decision',
                status: 'ACTIVE',
                content: '[Session 1 | Date: Jan 02, 2026 | Turn #58/80] USER: Pushed our container image to the Harbor registry endpoint. | ASSISTANT: Harbor registry push verified.'
            }
        ];
        const packedItems = [
            { type: 'memory', id: 2, content: sparseRescuedRows[0].content }
        ];
        const { distinctiveTerms } = extractQueryTokens(
            'which kennel registry is max registered with?'.toLowerCase()
        );
        const res = evaluateAttributeGrounding(distinctiveTerms, packedItems, sparseRescuedRows, {
            maxRawCosine: 0.44
        });
        assert.equal(res.status, 'UNATTESTED_ATTRIBUTE');
        assert.ok(
            res.unlinked_attribute_terms.includes('registry') || res.unattested_user_terms.includes('kennel'),
            'Non-adjacent Turn #2 and Turn #58 in Session 1 must not form a false ±1 co-occurrence window'
        );
    });

    await t.test('10. Interleaved atomic/concurrent-session rows & tags-based session IDs still preserve ±1 same-session window W_k -> GROUNDED', () => {
        // Turn #5 (id: 5) and Turn #6 (id: 8) in Session 1 are separated by an atomic IDE invariant (id: 6)
        // and a concurrent Session 2 row (id: 7), AND use paired Turn #8/9 + #10/11 / tags fallback.
        const interleavedRows = [
            {
                id: 5,
                category: 'decision',
                status: 'ACTIVE',
                tags: '["session-1"]',
                content: '[Date: Mar 12, 2026 | Turn #8/9] USER: We launched Project Hyperion for telemetry analytics. | ASSISTANT: Noted Project Hyperion.'
            },
            {
                id: 6,
                category: 'invariant',
                status: 'ACTIVE',
                content: 'Always validate incoming JSON payloads at the HTTP router boundary.'
            },
            {
                id: 7,
                category: 'decision',
                status: 'ACTIVE',
                tags: '["session-2"]',
                content: '[Session 2 | Date: Mar 12, 2026 | Turn #0/1] USER: Checked dark mode CSS tokens. | ASSISTANT: Clean.'
            },
            {
                id: 8,
                category: 'decision',
                status: 'ACTIVE',
                tags: '["session-1"]',
                content: '[Date: Mar 12, 2026 | Turn #10/11] USER: Set the monthly budget cap to 4800 dollars. | ASSISTANT: Budget cap 4800 dollars recorded.'
            }
        ];
        const packedItems = [
            { type: 'memory', id: 5, tags: '["session-1"]', content: interleavedRows[0].content },
            { type: 'memory', id: 8, tags: '["session-1"]', content: interleavedRows[3].content }
        ];
        const { distinctiveTerms } = extractQueryTokens(
            'what monthly budget cap did we set for project hyperion?'.toLowerCase()
        );
        const res = evaluateAttributeGrounding(distinctiveTerms, packedItems, interleavedRows, {
            maxRawCosine: 0.44
        });
        assert.equal(res.status, 'GROUNDED');
        assert.equal(res.unlinked_attribute_terms.length, 0);
        assert.ok(res.max_joint_user_coverage >= 0.75);
    });

    await t.test('11. Multi-step superseded lineage chain preserves USER clauses from Steps 1..N while excluding ASSISTANT suggestions', () => {
        const step1 = '[Session 1 | Turn #1/10] USER: Adopted Project Hyperion for analytics. | ASSISTANT: Great, you might also consider Snowflake warehousing.';
        const step2 = '[Session 2 | Turn #4/10] USER: Updated Project Hyperion retention policy to 90 days. | ASSISTANT: Retention policy updated.';
        const rowWithLineage = {
            id: 20,
            category: 'decision',
            status: 'ACTIVE',
            content: step2,
            lineage: [{ id: 10, content: step1 }, { id: 20, content: step2 }],
            _lineageText: `${step1} ${step2}`
        };
        const packedItems = [{
            type: 'memory',
            id: 20,
            content: step2,
            lineage: rowWithLineage.lineage,
            lineageText: rowWithLineage._lineageText
        }];

        // Step 2 USER ("retention", "policy") + Step 1 USER ("analytics") must BOTH be grounded!
        const groundedRes = evaluateAttributeGrounding(
            ['hyperion', 'analytics', 'retention', 'policy'],
            packedItems,
            [rowWithLineage],
            { maxRawCosine: 0.44 }
        );
        assert.equal(groundedRes.status, 'GROUNDED');
        assert.equal(groundedRes.unattested_user_terms.length, 0);

        // Step 1 ASSISTANT-only word ("snowflake") must STILL be flagged as unattested in USER clauses!
        const unattestedRes = evaluateAttributeGrounding(
            ['hyperion', 'snowflake', 'warehousing'],
            packedItems,
            [rowWithLineage],
            { maxRawCosine: 0.44 }
        );
        assert.equal(unattestedRes.status, 'UNATTESTED_ATTRIBUTE');
        assert.ok(unattestedRes.unattested_user_terms.includes('snowflake'));
    });

    await t.test('12. Shared-stem morphological variants preserve unique-stem coverage & status invariance', () => {
        const rows = [
            {
                id: 1,
                category: 'decision',
                status: 'ACTIVE',
                content: '[Session 1 | Turn #1/8] USER: Logged morning workout routine with kettlebells. | ASSISTANT: Recorded.'
            },
            {
                id: 2,
                category: 'decision',
                status: 'ACTIVE',
                content: '[Session 2 | Turn #2/8] USER: Completed cardio workout session at home. | ASSISTANT: Noted.'
            }
        ];
        const packed = [{ type: 'memory', id: 1, content: rows[0].content }];

        // Attested inflection pair ("workout", "workouts") + 1 unattested stem ("deadlift") must NOT inflate coverage to 2/3 >= 0.65
        const inflectedAnchor = evaluateAttributeGrounding(
            ['workout', 'workouts', 'deadlift'],
            packed,
            rows,
            { maxRawCosine: 0.45 }
        );
        assert.equal(inflectedAnchor.max_joint_user_coverage, 0.5);
        assert.equal(inflectedAnchor.status, 'UNATTESTED_ATTRIBUTE');

        // Unattested inflection pair ("deadlift", "deadlifts") + 1 attested stem ("workout") at rawCos 0.40 must stay UNATTESTED_ATTRIBUTE (not false UNSUPPORTED)
        const inflectedUnattested = evaluateAttributeGrounding(
            ['workout', 'deadlift', 'deadlifts'],
            packed,
            rows,
            { maxRawCosine: 0.40 }
        );
        assert.equal(inflectedUnattested.max_joint_user_coverage, 0.5);
        assert.equal(inflectedUnattested.status, 'UNATTESTED_ATTRIBUTE');

        // Single-stem morphological pair ("deadlift", "deadlifts") must hit the < 2 unique stems guard -> GROUNDED
        const singleStemPair = evaluateAttributeGrounding(
            ['deadlift', 'deadlifts'],
            packed,
            rows,
            { maxRawCosine: 0.35 }
        );
        assert.equal(singleStemPair.status, 'GROUNDED');
        assert.equal(singleStemPair.max_joint_user_coverage, 1);
    });

    await t.test('13. Extreme-value log10(N) cosine scaling on large multi-session stores (N >= 1000) flags isotropic neighbor distractors at rawCos ~ 0.56 while keeping small stores at 0.50', () => {
        const largeStoreRows = [];
        largeStoreRows.push({
            id: 1,
            category: 'decision',
            status: 'ACTIVE',
            content: '[Session 1 | Date: Jan 03, 2026 | Turn #1/20] USER: Adopted Helios gateway proxy for edge routing. | ASSISTANT: Helios gateway proxy configured.'
        });
        for (let i = 2; i <= 1000; i++) {
            const sess = 2 + Math.floor(i / 25);
            largeStoreRows.push({
                id: i,
                category: 'decision',
                status: 'ACTIVE',
                content: `[Session ${sess} | Date: Feb ${(i % 27) + 1}, 2026 | Turn #${i}/1000] USER: Completed routine worker pool health check #${i}. | ASSISTANT: Worker pool check #${i} clean.`
            });
        }
        const packed = [{ type: 'memory', id: 1, content: largeStoreRows[0].content }];
        const { distinctiveTerms } = extractQueryTokens(
            'what hardware HSM enclave slot did we assign to helios gateway?'.toLowerCase()
        );

        // On N=1000 (unattestedAttrCosCeiling = 0.50 + 0.045 * log10(40) ~= 0.5721), rawCos=0.56 is flagged as UNATTESTED_ATTRIBUTE
        const largeRes = evaluateAttributeGrounding(distinctiveTerms, packed, largeStoreRows, {
            maxRawCosine: 0.56
        });
        assert.equal(largeRes.status, 'UNATTESTED_ATTRIBUTE');
        assert.ok(largeRes.attested_anchors.includes('helios'));
        assert.ok(largeRes.unattested_user_terms.includes('enclave'));

        // Genuine high-similarity paraphrase above scaled ceiling (rawCos=0.61) stays GROUNDED
        const highCosRes = evaluateAttributeGrounding(distinctiveTerms, packed, largeStoreRows, {
            maxRawCosine: 0.61
        });
        assert.equal(highCosRes.status, 'GROUNDED');
    });

    await t.test('14. Wave 3B Regressions: non-finite maxRawCosine, empty pool, newline ASSISTANT:, 2-3 char acronyms, [.-] tokens, tags/INVALIDATED isolation, anchor-scoped coverage', () => {
        const rows = [
            {
                id: 1,
                category: 'decision',
                status: 'ACTIVE',
                tags: '["agility","championship"]',
                content: '[Session 1 | Turn #1] USER: Cedar service initialized.\nASSISTANT: Consider enabling MFA or TLS for agility championship.'
            }
        ];
        const packed = [{ type: 'memory', id: 1, tags: rows[0].tags, content: rows[0].content }];

        // S5-05: non-finite maxRawCosine MUST default to 0, never 1.0 (triggers UNSUPPORTED abstention on 2/3 unattested acronyms)
        for (const badCos of [NaN, null, '0.95', undefined]) {
            const r = evaluateAttributeGrounding(['cedar', 'mfa', 'tls'], packed, rows, { maxRawCosine: badCos });
            assert.equal(r.max_raw_cosine, 0, `Non-finite maxRawCosine (${String(badCos)}) must become 0`);
            assert.equal(r.status, 'UNSUPPORTED');
        }

        // S5-06: empty candidate pool MUST return UNSUPPORTED & coverage 0 (not GROUNDED / 1)
        const emptyRes = evaluateAttributeGrounding(['cedar', 'mfa', 'tls'], [], [], { maxRawCosine: 0.2 });
        assert.equal(emptyRes.status, 'UNSUPPORTED');
        assert.equal(emptyRes.max_joint_user_coverage, 0);
        const advisoryEmpty = evaluateAttributeGrounding(['cedar', 'mfa'], [], [], { maxRawCosine: 0.2, isGenerativeAdvisory: true });
        assert.equal(advisoryEmpty.status, 'GROUNDED');

        // C4-03 + C4-04 + S5-07: newline ASSISTANT:, 2-3 char acronyms (mfa/tls/db/ip), and AUTO_TAG tags must NOT leak into USER testimony
        const nlRes = evaluateAttributeGrounding(['cedar', 'mfa', 'tls', 'db', 'agility'], packed, rows, { maxRawCosine: 0.45 });
        assert.equal(nlRes.status, 'UNATTESTED_ATTRIBUTE');
        assert.ok(nlRes.unattested_user_terms.includes('mfa'));
        assert.ok(nlRes.unattested_user_terms.includes('tls'));
        assert.ok(nlRes.unattested_user_terms.includes('db'));
        assert.ok(nlRes.unattested_user_terms.includes('agility'), 'tags must NOT leak into USER testimony');

        // S5-07: INVALIDATED lineage node must NOT leak into USER testimony
        const rowWithInvLineage = {
            id: 2,
            content: '[Session 1 | Turn #2] USER: Cedar gateway started. | ASSISTANT: Ok.',
            lineage: [
                { id: 1, status: 'INVALIDATED', content: '[Session 1 | Turn #1] USER: Cedar uses vaultx rotation.' },
                { id: 2, status: 'ACTIVE', content: '[Session 1 | Turn #2] USER: Cedar gateway started.' }
            ]
        };
        const invRes = evaluateAttributeGrounding(
            ['cedar', 'vaultx', 'rotation'],
            [{ type: 'memory', id: 2, content: rowWithInvLineage.content, lineage: rowWithInvLineage.lineage }],
            [rowWithInvLineage],
            { maxRawCosine: 0.45 }
        );
        assert.equal(invRes.status, 'UNATTESTED_ATTRIBUTE');
        assert.ok(invRes.unattested_user_terms.includes('vaultx'));

        // S5-08: unrelated multi-term unpacked window with zero primaryAnchorStems must NOT suppress UNATTESTED_ATTRIBUTE
        const splitRows = [
            { id: 10, _sessionId: 1, content: '[Session 1 | Turn #1] USER: Project Orion deployed. | ASSISTANT: Ok.' },
            { id: 20, _sessionId: 2, content: '[Session 2 | Turn #1] USER: Configured redis cache timeout cluster metrics. | ASSISTANT: Ok.' }
        ];
        const splitPacked = [{ type: 'memory', id: 10, _sessionId: 1, content: splitRows[0].content }];
        const splitRes = evaluateAttributeGrounding(
            ['orion', 'redis', 'cache', 'timeout'],
            splitPacked,
            splitRows,
            { maxRawCosine: 0.42 }
        );
        assert.equal(splitRes.status, 'UNATTESTED_ATTRIBUTE');
        assert.equal(splitRes.max_joint_user_coverage, 0.25);

        // C4-02: dotted/hyphenated [.-] tokens match across computeUnattestedQueryTerms, computeCorpusUnattestedTerms & evaluateAttributeGrounding
        const fileStems = new Set(['fix', 'sha', '256', 'drift', 'sqlite', 'engine', 'js', 'handler'].map(stemToken));
        const fileRows = [
            {
                id: 30,
                content: '[Session 1 | Turn #1] USER: Fixed sha-256 drift in sqlite-engine.js handler. | ASSISTANT: Done.',
                _userStems: fileStems,
                _stems: fileStems
            }
        ];
        const filePacked = [{ type: 'memory', id: 30, content: fileRows[0].content, _userStems: fileStems }];
        assert.deepEqual(computeUnattestedQueryTerms(['sqlite-engine.js', 'sha-256', 'drift'], filePacked, fileRows), []);
        assert.deepEqual(computeCorpusUnattestedTerms(['sqlite-engine.js', 'sha-256', 'mfa'], fileRows, []), ['mfa']);
        const fileGrounding = evaluateAttributeGrounding(['sqlite-engine.js', 'sha-256', 'drift'], filePacked, fileRows, { maxRawCosine: 0.40 });
        assert.equal(fileGrounding.status, 'GROUNDED');

        // S5-17 + S5-18 + S5-19: no substring fallback, packed-only unattested query terms, nugget-only corpus check
        const subRows = [{
            id: 40,
            _stems: new Set(['airport', 'walk']),
            _combinedText: 'airport walk',
            _userStems: new Set(['airport', 'walk']),
            content: 'USER: airport walk'
        }];
        assert.deepEqual(computeCorpusUnattestedTerms(['port', 'wal'], subRows, []), ['port', 'wal']);
        assert.deepEqual(
            computeUnattestedQueryTerms(['airport', 'missing'], [{ type: 'memory', id: 40, _userStems: new Set(['airport']) }], [
                { id: 40, _userStems: new Set(['airport']) },
                { id: 41, _userStems: new Set(['missing']) }
            ]),
            ['missing']
        );
        assert.deepEqual(
            computeCorpusUnattestedTerms(['alpha', 'missing'], [], [{ key: 'cfg', value: 'alpha setting' }]),
            ['missing']
        );

        // S5-20: empty-string _sessionId must NOT coerce to session 0 and merge with Session 0
        const s0 = { id: 50, _sessionId: 0, content: '[Session 0 | Turn #1] USER: Beacon initialized. | ASSISTANT: Ok.' };
        const sEmpty = { id: 51, _sessionId: '', content: '[Session 5 | Turn #1] USER: Admin port rotated. | ASSISTANT: Ok.' };
        const sRes = evaluateAttributeGrounding(['beacon', 'port', 'rotated'], [{ type: 'memory', id: 50, content: s0.content }], [s0, sEmpty], { maxRawCosine: 0.45 });
        assert.equal(sRes.status, 'UNATTESTED_ATTRIBUTE');
        assert.equal(sRes.max_joint_user_coverage, 0.3333);
    });

    await t.test('15. Wave 3B Regressions: detectActiveConflicts, detectTemporalUpdates & buildMemoryLineageChain', () => {
        // S5-21 + S5-22: shared constant ("retry 5s") does NOT mask changed metric ("timeout 10ms" -> "timeout 20ms")
        const metricConflicts = detectActiveConflicts([
            { id: 1, type: 'memory', status: 'ACTIVE', content: 'Worker pool retry 5s timeout 10ms with limit 2048.' },
            { id: 2, type: 'memory', status: 'ACTIVE', content: 'Worker pool retry 5s timeout 20ms with limit 2048.' }
        ], ['worker', 'timeout']);
        assert.equal(metricConflicts.length, 1);
        assert.equal(metricConflicts[0].conflict_type, 'value_contradiction');

        // 1.0ms === 1ms must NOT produce a false conflict
        const normEq = detectActiveConflicts([
            { id: 1, type: 'memory', status: 'ACTIVE', content: 'Worker pool latency target 1.0ms steady.' },
            { id: 2, type: 'memory', status: 'ACTIVE', content: 'Worker pool latency target 1ms steady.' }
        ], ['worker', 'latency']);
        assert.equal(normEq.length, 0);

        // Negative sign (-5ms vs 5ms), $1900 vs $2100, and 80% vs 90% all conflict cleanly
        assert.equal(detectActiveConflicts([
            { id: 1, type: 'memory', status: 'ACTIVE', content: 'Clock skew threshold -5ms on gateway node.' },
            { id: 2, type: 'memory', status: 'ACTIVE', content: 'Clock skew threshold 5ms on gateway node.' }
        ], ['clock', 'skew']).length, 1);
        assert.equal(detectActiveConflicts([
            { id: 1, type: 'memory', status: 'ACTIVE', content: 'Monthly cloud budget $1900 allocated.' },
            { id: 2, type: 'memory', status: 'ACTIVE', content: 'Monthly cloud budget $2100 allocated.' }
        ], ['cloud', 'budget']).length, 1);
        assert.equal(detectActiveConflicts([
            { id: 1, type: 'memory', status: 'ACTIVE', content: 'Disk alert threshold 80% capacity.' },
            { id: 2, type: 'memory', status: 'ACTIVE', content: 'Disk alert threshold 90% capacity.' }
        ], ['disk', 'threshold']).length, 1);

        // S5-23: short dialogue ignores ASSISTANT: polarity; long normative rule (>260 chars) detects polarity conflict
        const shortDialogues = detectActiveConflicts([
            { id: 1, type: 'memory', status: 'ACTIVE', content: 'USER: Should caching stay on? | ASSISTANT: Always enable caching!' },
            { id: 2, type: 'memory', status: 'ACTIVE', content: 'USER: Should caching stay on? | ASSISTANT: Never disable caching!' }
        ], ['caching']);
        assert.equal(shortDialogues.length, 0);

        const pad = ' This architecture policy governs production API gateway nodes across multi-region clusters and must be audited during release checks.';
        const longRules = detectActiveConflicts([
            { id: 1, type: 'memory', status: 'ACTIVE', content: `Always enforce strict mutual TLS verification for gateway ingress endpoints.${pad}${pad}` },
            { id: 2, type: 'memory', status: 'ACTIVE', content: `Never enforce strict mutual TLS verification for gateway ingress endpoints.${pad}${pad}` }
        ], ['mutual', 'tls']);
        assert.equal(longRules.length, 1);
        assert.equal(longRules[0].conflict_type, 'polarity_contradiction');

        // S5-21 + S5-22 in detectTemporalUpdates
        const updates = detectTemporalUpdates([
            { id: 1, type: 'memory', status: 'ACTIVE', content: 'USER: Service budget is $1900 with retry 5s.\nASSISTANT: Ok.' },
            { id: 2, type: 'memory', status: 'ACTIVE', content: 'USER: Service budget is $2400 with retry 5s.\nASSISTANT: Ok.' }
        ], ['service', 'budget']);
        assert.equal(updates.length, 1);
        assert.deepEqual([updates[0].older_id, updates[0].newer_id], [1, 2]);

        // S5-24 + S5-30: buildMemoryLineageChain recovers reverse links when pointer targets deleted row & keeps embedding cols
        const fakeRows = new Map([
            [1, { id: 1, category: 'decision', content: 'Root rule', status: 'SUPERSEDED', supersedes_id: null, superseded_by: 2, embedding: '[0.1]', embedding_blob: null }],
            [2, { id: 2, category: 'decision', content: 'Active rule', status: 'ACTIVE', supersedes_id: 999, superseded_by: null, embedding: '[0.2]', embedding_blob: null }]
        ]);
        const mockDb = {
            prepare(sql) {
                if (sql.includes('PRAGMA table_info(ide_agent_memory)')) {
                    return { all: () => [{ name: 'id' }, { name: 'category' }, { name: 'content' }] };
                }
                if (sql.includes('WHERE id = ?')) return { get: (id) => fakeRows.get(Number(id)) || null };
                if (sql.includes('WHERE supersedes_id = ?')) return { get: (id) => [...fakeRows.values()].find(r => r.supersedes_id === Number(id)) || null };
                if (sql.includes('WHERE superseded_by = ?')) return { get: (id) => [...fakeRows.values()].find(r => r.superseded_by === Number(id)) || null };
                throw new Error(`Unexpected SQL: ${sql}`);
            }
        };
        const cache = new Map();
        const lin = buildMemoryLineageChain(mockDb, fakeRows.get(2), cache);
        assert.deepEqual(lin.chain.map(c => c.id), [1, 2]);
        assert.equal(cache.get(1).embedding, '[0.1]');
    });

    await t.test('16. R01 Lens 3 regressions: opaque string IDs, timestamp-first chronology, assistant-only 2-term grounding, port metrics & negated polarity', () => {
        // Opaque non-numeric string IDs in detectActiveConflicts & detectTemporalUpdates
        const strConflicts = detectActiveConflicts([
            { type: 'memory', id: 'hydra-alpha', status: 'ACTIVE', created_at: '2026-01-10T00:00:00Z', content: 'Aurora ledger sync is enabled for production.' },
            { type: 'memory', id: 'hydra-beta', status: 'ACTIVE', created_at: '2026-04-10T00:00:00Z', content: 'Aurora ledger sync is disabled for production.' }
        ], ['aurora', 'ledger']);
        assert.equal(strConflicts.length, 1);
        assert.deepEqual(strConflicts[0].memory_ids, ['hydra-alpha', 'hydra-beta']);
        assert.equal(strConflicts[0].older_id, 'hydra-alpha');
        assert.equal(strConflicts[0].newer_id, 'hydra-beta');
        assert.ok(!strConflicts[0].resolution_hint.includes('#NaN'));

        // Timestamp-first chronology: #1 (April) is newer than #2 (January)
        const chronoConflicts = detectActiveConflicts([
            { type: 'memory', id: 1, status: 'ACTIVE', created_at: '2026-04-01T00:00:00Z', content: 'Aurora caching is enabled across replicas.' },
            { type: 'memory', id: 2, status: 'ACTIVE', created_at: '2026-01-01T00:00:00Z', content: 'Aurora caching is not enabled across replicas.' }
        ], ['aurora', 'caching']);
        assert.equal(chronoConflicts.length, 1, 'Negated affirmative predicate "is not enabled" must trigger polarity contradiction');
        assert.equal(chronoConflicts[0].older_id, 2);
        assert.equal(chronoConflicts[0].newer_id, 1);

        const chronoUpdates = detectTemporalUpdates([
            { type: 'memory', id: 1, status: 'ACTIVE', created_at: '2026-04-01T00:00:00Z', content: 'Aurora cluster now switched to region west.' },
            { type: 'memory', id: 2, status: 'ACTIVE', created_at: '2026-01-01T00:00:00Z', content: 'Aurora cluster uses region east.' }
        ], ['aurora', 'cluster']);
        assert.equal(chronoUpdates.length, 1);
        assert.equal(chronoUpdates[0].older_id, 2);
        assert.equal(chronoUpdates[0].newer_id, 1);

        // Explicit metric label "port" contradiction
        const portConflicts = detectActiveConflicts([
            { type: 'memory', id: 10, status: 'ACTIVE', created_at: '2026-01-01T00:00:00Z', content: 'Set the Aurora gateway port to 8080.' },
            { type: 'memory', id: 11, status: 'ACTIVE', created_at: '2026-02-01T00:00:00Z', content: 'Set the Aurora gateway port to 9090.' }
        ], ['aurora', 'gateway', 'port']);
        assert.equal(portConflicts.length, 1, 'Contradicting port numbers (8080 vs 9090) must be detected');
        assert.equal(portConflicts[0].conflict_type, 'value_contradiction');

        // Assistant-only 2-term grounding & unattested term preservation
        const asstOnlyRow = [{ type: 'memory', id: 1, status: 'ACTIVE', content: 'USER: I use bare metal | ASSISTANT: Try quantum helm' }];
        const unattestedAsst = computeUnattestedQueryTerms(['quantum', 'helm'], asstOnlyRow);
        assert.deepEqual(unattestedAsst, ['quantum', 'helm'], 'Must preserve unattested terms when user vocabulary has no matching stems');
        const pureAsstRow = [{ type: 'memory', id: 2, status: 'ACTIVE', content: 'USER: | ASSISTANT: Try quantum helm' }];
        assert.deepEqual(computeUnattestedQueryTerms(['quantum', 'helm'], pureAsstRow), ['quantum', 'helm']);
        const groundingAsst = evaluateAttributeGrounding(['quantum', 'helm'], asstOnlyRow, asstOnlyRow, { maxRawCosine: 0 });
        assert.equal(groundingAsst.status, 'UNSUPPORTED', '2-term assistant-only evidence without semantic support must be UNSUPPORTED');
    });

    await t.test('17. R02 Lens 3 regressions: scoped lineage traversal, lossless unsafe-int IDs, explicit metric compatibility & truncated grounding', async () => {
        const { DatabaseSync } = await import('node:sqlite');

        // Item 2: Legacy NULL row superseded by projB ACTIVE row must NOT leak projB into projA lineage
        const linDb = new DatabaseSync(':memory:');
        try {
            linDb.exec(`
                CREATE TABLE ide_agent_memory (
                    id INTEGER PRIMARY KEY,
                    project TEXT,
                    category TEXT,
                    content TEXT,
                    tags TEXT,
                    status TEXT,
                    supersedes_id INTEGER,
                    superseded_by INTEGER,
                    invalidated_reason TEXT,
                    created_at TEXT,
                    updated_at TEXT,
                    embedding TEXT,
                    embedding_blob BLOB
                );
            `);
            linDb.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, status, superseded_by, created_at) VALUES (1, NULL, 'decision', 'Legacy shared spec', 'SUPERSEDED', 2, '2026-01-01T00:00:00Z')`).run();
            linDb.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, status, supersedes_id, created_at) VALUES (2, 'projB', 'decision', 'Confidential projB replacement', 'ACTIVE', 1, '2026-02-01T00:00:00Z')`).run();
            const seed = linDb.prepare(`SELECT * FROM ide_agent_memory WHERE id = 1`).get();
            const linA = buildMemoryLineageChain(linDb, seed, new Map(), { project: 'projA' });
            assert.deepEqual(linA.chain.map(c => c.id), [1], 'projA lineage traversal must stop before projB descendant');
            assert.equal(linA.terminalActiveRow, null, 'projA must not inherit projB ACTIVE replacement as terminalActiveRow');
            const linB = buildMemoryLineageChain(linDb, seed, new Map(), { project: 'projB' });
            assert.deepEqual(linB.chain.map(c => c.id), [1, 2], 'projB may traverse legacy NULL -> projB');
            assert.equal(linB.terminalActiveRow?.id, 2);
        } finally {
            linDb.close();
        }

        // Item 10a: Numeric-looking IDs above MAX_SAFE_INTEGER remain distinct
        const bigIdConflicts = detectActiveConflicts([
            { type: 'memory', id: '9007199254740992', status: 'ACTIVE', created_at: '2026-01-01T00:00:00Z', content: 'Aurora ledger sync is enabled for production.' },
            { type: 'memory', id: '9007199254740993', status: 'ACTIVE', created_at: '2026-02-01T00:00:00Z', content: 'Aurora ledger sync is disabled for production.' }
        ], ['aurora', 'ledger']);
        assert.equal(bigIdConflicts.length, 1);
        assert.deepEqual(bigIdConflicts[0].memory_ids, ['9007199254740992', '9007199254740993']);
        assert.equal(bigIdConflicts[0].older_id, '9007199254740992');
        assert.equal(bigIdConflicts[0].newer_id, '9007199254740993');

        const bigIdUpdates = detectTemporalUpdates([
            { type: 'memory', id: '9007199254740992', status: 'ACTIVE', created_at: '2026-01-01T00:00:00Z', content: 'Aurora cluster uses region east.' },
            { type: 'memory', id: '9007199254740993', status: 'ACTIVE', created_at: '2026-02-01T00:00:00Z', content: 'Aurora cluster now switched to region west.' }
        ], ['aurora', 'cluster']);
        assert.equal(bigIdUpdates.length, 1);
        assert.deepEqual([bigIdUpdates[0].older_id, bigIdUpdates[0].newer_id], ['9007199254740992', '9007199254740993']);

        // Item 11: Different explicit metric labels for unitless quantities must NOT trigger false contradictions
        const portVsRetries = detectActiveConflicts([
            { type: 'memory', id: 1, status: 'ACTIVE', created_at: '2026-01-01T00:00:00Z', content: 'Aurora gateway port 8080' },
            { type: 'memory', id: 2, status: 'ACTIVE', created_at: '2026-02-01T00:00:00Z', content: 'Aurora gateway retries 3' }
        ], ['aurora', 'gateway']);
        assert.equal(portVsRetries.length, 0, 'port 8080 vs retries 3 must not conflict');

        const portVsTimeout = detectActiveConflicts([
            { type: 'memory', id: 1, status: 'ACTIVE', created_at: '2026-01-01T00:00:00Z', content: 'Aurora gateway port 8080' },
            { type: 'memory', id: 2, status: 'ACTIVE', created_at: '2026-02-01T00:00:00Z', content: 'Aurora gateway timeout 30' }
        ], ['aurora', 'gateway']);
        assert.equal(portVsTimeout.length, 0, 'port 8080 vs timeout 30 must not conflict');

        const portVsPort = detectActiveConflicts([
            { type: 'memory', id: 1, status: 'ACTIVE', created_at: '2026-01-01T00:00:00Z', content: 'Aurora gateway port 8080' },
            { type: 'memory', id: 2, status: 'ACTIVE', created_at: '2026-02-01T00:00:00Z', content: 'Aurora gateway ports 9090' }
        ], ['aurora', 'gateway']);
        assert.equal(portVsPort.length, 1, 'port 8080 vs ports 9090 must still conflict');

        // Item 9: Truncated packed item cannot receive full coverage or GROUNDED from untruncated corpus row
        const rawFullRow = { id: 1, status: 'ACTIVE', content: `Orion ${'Background filler prose. '.repeat(35)}quartz deployment` };
        const truncPacked = { id: 1, type: 'memory', status: 'ACTIVE', content: `Orion ${'Background filler prose. '.repeat(4)}`, _wasTruncated: true };
        const truncGrounding = evaluateAttributeGrounding(['orion', 'quartz', 'deployment'], [truncPacked], [rawFullRow], { maxRawCosine: 0 });
        assert.notEqual(truncGrounding.status, 'GROUNDED');
        assert.ok(truncGrounding.max_joint_user_coverage < 1, `Expected < 1 coverage for truncated evidence, got ${truncGrounding.max_joint_user_coverage}`);
        assert.deepEqual(truncGrounding.attested_anchors, ['orion']);
    });

    await t.test('18. R03 Lens 3 regressions: projectless seedRow lineage scoping, unpacked candidate coverage isolation, truncated tag/lineage blocking & compound metric qualifiers', async () => {
        const { DatabaseSync } = await import('node:sqlite');

        // Item 2: seedRow with project: undefined must be re-verified via scoped DB statements before caching/returning
        const linDb = new DatabaseSync(':memory:');
        try {
            linDb.exec(`
                CREATE TABLE ide_agent_memory (
                    id INTEGER PRIMARY KEY,
                    project TEXT,
                    category TEXT,
                    content TEXT,
                    tags TEXT,
                    status TEXT,
                    supersedes_id INTEGER,
                    superseded_by INTEGER,
                    invalidated_reason TEXT,
                    created_at TEXT,
                    updated_at TEXT,
                    embedding TEXT,
                    embedding_blob BLOB
                );
            `);
            linDb.prepare(`INSERT INTO ide_agent_memory (id, project, category, content, status, created_at) VALUES (1, 'projB', 'decision', 'Confidential projB rule', 'ACTIVE', '2026-01-01T00:00:00Z')`).run();
            const projectlessSeed = linDb.prepare(`SELECT id, category, content, status FROM ide_agent_memory WHERE id = 1`).get();
            assert.equal(projectlessSeed.project, undefined);
            const cacheA = new Map();
            const resA = buildMemoryLineageChain(linDb, projectlessSeed, cacheA, { project: 'projA' });
            assert.deepEqual(resA.chain, [], 'projB seed lacking .project must be rejected for projA');
            assert.equal(resA.terminalActiveRow, null);
            assert.equal(cacheA.has(1), false, 'Rejected seed must not be placed in rowCache');
            const resNull = buildMemoryLineageChain(linDb, projectlessSeed, new Map());
            assert.deepEqual(resNull.chain, [], 'projB seed lacking .project must fail closed when scope omitted');
            assert.equal(resNull.terminalActiveRow, null);
            const resB = buildMemoryLineageChain(linDb, projectlessSeed, new Map(), { project: 'projB' });
            assert.deepEqual(resB.chain.map(c => c.id), [1], 'projB owner must still resolve its own projectless seed projection');
            assert.equal(resB.terminalActiveRow?.project, 'projB');
        } finally {
            linDb.close();
        }

        // Item 7: Unpacked candidate rows must NOT restore full coverage to truncated packed evidence
        const packedFull = { id: 1, status: 'ACTIVE', content: `Orion ${'Filler prose. '.repeat(25)}quartz deployment` };
        const unpackedFull = { id: 2, status: 'ACTIVE', content: `Orion ${'Filler prose. '.repeat(25)}quartz deployment` };
        const truncPacked = { id: 1, type: 'memory', status: 'ACTIVE', content: `Orion ${'Filler prose. '.repeat(3)}`, _wasTruncated: true };
        const unpackedGrounding = evaluateAttributeGrounding(
            ['orion', 'quartz', 'deployment'],
            [truncPacked],
            [packedFull, unpackedFull],
            { maxRawCosine: 0 }
        );
        assert.notEqual(unpackedGrounding.status, 'GROUNDED');
        assert.equal(unpackedGrounding.max_joint_user_coverage, 0.3333, 'Delivered coverage must reflect only retained packed evidence (1/3)');
        assert.deepEqual(unpackedGrounding.attested_anchors, ['orion']);

        // Item 8: Truncated packed item must NOT borrow credit from hidden tags or undisplayed lineage metadata
        const truncWithMeta = {
            id: 1,
            type: 'memory',
            status: 'ACTIVE',
            content: 'Orion summary excerpt',
            tags: '["quartz","deployment"]',
            lineage: [
                { id: 0, status: 'ACTIVE', content: 'Orion quartz deployment predecessor' },
                { id: 1, status: 'ACTIVE', content: 'Orion quartz deployment full' }
            ],
            _wasTruncated: true
        };
        const metaGrounding = evaluateAttributeGrounding(
            ['orion', 'quartz', 'deployment'],
            [truncWithMeta],
            [{ id: 1, status: 'ACTIVE', content: 'Orion quartz deployment full', tags: '["quartz","deployment"]' }],
            { maxRawCosine: 0 }
        );
        assert.notEqual(metaGrounding.status, 'GROUNDED');
        assert.equal(metaGrounding.max_joint_user_coverage, 0.3333, 'Truncated item must ignore hidden tags and undisplayed lineage');
        assert.deepEqual(metaGrounding.attested_anchors, ['orion']);

        // Item 9: Compound explicit metric labels with intervening qualifiers still conflict; distinct metrics stay independent
        assert.equal(
            detectActiveConflicts([
                { type: 'memory', id: 1, status: 'ACTIVE', created_at: '2026-01-01T00:00:00Z', content: 'Aurora gateway port 8080' },
                { type: 'memory', id: 2, status: 'ACTIVE', created_at: '2026-02-01T00:00:00Z', content: 'Aurora gateway port number 9090' }
            ], ['aurora', 'gateway']).length,
            1,
            'port 8080 vs port number 9090 must conflict'
        );
        assert.equal(
            detectActiveConflicts([
                { type: 'memory', id: 1, status: 'ACTIVE', created_at: '2026-01-01T00:00:00Z', content: 'Aurora gateway retries 3' },
                { type: 'memory', id: 2, status: 'ACTIVE', created_at: '2026-02-01T00:00:00Z', content: 'Aurora gateway retry count 5' }
            ], ['aurora', 'gateway']).length,
            1,
            'retries 3 vs retry count 5 must conflict'
        );
        assert.equal(
            detectActiveConflicts([
                { type: 'memory', id: 1, status: 'ACTIVE', created_at: '2026-01-01T00:00:00Z', content: 'Aurora gateway timeout 30' },
                { type: 'memory', id: 2, status: 'ACTIVE', created_at: '2026-02-01T00:00:00Z', content: 'Aurora gateway timeout value 60' }
            ], ['aurora', 'gateway']).length,
            1,
            'timeout 30 vs timeout value 60 must conflict'
        );
        assert.equal(
            detectActiveConflicts([
                { type: 'memory', id: 1, status: 'ACTIVE', created_at: '2026-01-01T00:00:00Z', content: 'Aurora gateway retry count 3' },
                { type: 'memory', id: 2, status: 'ACTIVE', created_at: '2026-02-01T00:00:00Z', content: 'Aurora gateway worker count 5' }
            ], ['aurora', 'gateway']).length,
            0,
            'retry count 3 vs worker count 5 must remain independent'
        );
        assert.equal(
            detectActiveConflicts([
                { type: 'memory', id: 1, status: 'ACTIVE', created_at: '2026-01-01T00:00:00Z', content: 'Aurora gateway port 8080' },
                { type: 'memory', id: 2, status: 'ACTIVE', created_at: '2026-02-01T00:00:00Z', content: 'Aurora gateway foo count 5' }
            ], ['aurora', 'gateway']).length,
            0,
            'port 8080 vs foo count 5 must remain independent'
        );
    });

    await t.test('19. R04 Lens 3 regressions: delivered center-turn adjacency, truncated lineage fallback exclusion, qualifier stop & compound year preservation', () => {
        // Astra #1: Unpacked middle turn must NOT bridge delivered turns 1 and 3 in the same session
        const turn1 = { id: 1, type: 'memory', status: 'ACTIVE', tags: '["session-1"]', content: 'Orion' };
        const turn2 = { id: 2, type: 'memory', status: 'ACTIVE', tags: '["session-1"]', content: 'unrelated' };
        const turn3 = { id: 3, type: 'memory', status: 'ACTIVE', tags: '["session-1"]', content: 'quartz deployment' };
        const unpackedMid = evaluateAttributeGrounding(
            ['orion', 'quartz', 'deployment'],
            [turn1, turn3],
            [turn1, turn2, turn3],
            { maxRawCosine: 0 }
        );
        assert.equal(unpackedMid.status, 'UNATTESTED_ATTRIBUTE');
        assert.equal(unpackedMid.max_joint_user_coverage, 0.3333, 'Unpacked middle turn must not bridge delivered turns 1 and 3');
        assert.deepEqual(unpackedMid.attested_anchors, ['orion', 'deployment', 'quartz']);

        // When turn 2 IS delivered (even with zero query stems), it legitimately bridges delivered turns 1 and 3
        const packedMid = evaluateAttributeGrounding(
            ['orion', 'quartz', 'deployment'],
            [turn1, turn2, turn3],
            [turn1, turn2, turn3],
            { maxRawCosine: 0 }
        );
        assert.equal(packedMid.status, 'GROUNDED');
        assert.equal(packedMid.max_joint_user_coverage, 1);

        // Astra #2: Truncated items must ignore _lineageText and lineageText unless _renderedLineageText is explicitly provided
        for (const field of ['_lineageText', 'lineageText']) {
            const truncFallback = {
                id: 1,
                type: 'memory',
                status: 'ACTIVE',
                content: 'Orion',
                [field]: 'quartz deployment',
                _wasTruncated: true
            };
            const fbRes = evaluateAttributeGrounding(
                ['orion', 'quartz', 'deployment'],
                [truncFallback],
                [{ id: 1, status: 'ACTIVE', content: 'Orion quartz deployment' }],
                { maxRawCosine: 0 }
            );
            assert.notEqual(fbRes.status, 'GROUNDED', `Truncated item must ignore hidden ${field}`);
            assert.equal(fbRes.max_joint_user_coverage, 0.3333, `Expected 0.3333 coverage when only ${field} has attributes`);
            assert.deepEqual(fbRes.attested_anchors, ['orion']);
        }
        const truncWithRendered = {
            id: 1,
            type: 'memory',
            status: 'ACTIVE',
            content: 'Orion',
            _renderedLineageText: 'quartz deployment',
            _wasTruncated: true
        };
        const renderedRes = evaluateAttributeGrounding(
            ['orion', 'quartz', 'deployment'],
            [truncWithRendered],
            [{ id: 1, status: 'ACTIVE', content: 'Orion quartz deployment' }],
            { maxRawCosine: 0 }
        );
        assert.equal(renderedRes.status, 'GROUNDED', 'Explicit _renderedLineageText must still be credited');
        assert.equal(renderedRes.max_joint_user_coverage, 1);

        // Astra #4 & Carbon #2: Qualifier lookback must stop at any intervening substantive non-qualifier word
        assert.equal(
            detectActiveConflicts([
                { type: 'memory', id: 1, status: 'ACTIVE', created_at: '2026-01-01T00:00:00Z', content: 'Aurora gateway port 8080' },
                { type: 'memory', id: 2, status: 'ACTIVE', created_at: '2026-02-01T00:00:00Z', content: 'Aurora gateway port error count 5' }
            ], ['aurora', 'gateway']).length,
            0,
            'port 8080 vs port error count 5 must remain independent'
        );
        assert.equal(
            detectActiveConflicts([
                { type: 'memory', id: 1, status: 'ACTIVE', created_at: '2026-01-01T00:00:00Z', content: 'Aurora gateway port 8080' },
                { type: 'memory', id: 2, status: 'ACTIVE', created_at: '2026-02-01T00:00:00Z', content: 'Aurora gateway port alpha limit 30' }
            ], ['aurora', 'gateway']).length,
            0,
            'port 8080 vs port alpha limit 30 must remain independent'
        );
        assert.equal(
            detectActiveConflicts([
                { type: 'memory', id: 1, status: 'ACTIVE', created_at: '2026-01-01T00:00:00Z', content: 'Aurora gateway port 8080' },
                { type: 'memory', id: 2, status: 'ACTIVE', created_at: '2026-02-01T00:00:00Z', content: 'Aurora gateway port max limit 9090' }
            ], ['aurora', 'gateway']).length,
            1,
            'port 8080 vs port max limit 9090 must still conflict via qualifier chain'
        );

        // Astra #5: Preserve year-shaped numeric values associated with compound explicit metric labels
        const portYearCompound = detectActiveConflicts([
            { type: 'memory', id: 1, status: 'ACTIVE', created_at: '2026-01-01T00:00:00Z', content: 'Aurora gateway port 8080' },
            { type: 'memory', id: 2, status: 'ACTIVE', created_at: '2026-02-01T00:00:00Z', content: 'Aurora gateway port number 2024' }
        ], ['aurora', 'gateway']);
        assert.equal(portYearCompound.length, 1, 'port 8080 vs port number 2024 must detect value_contradiction');
        assert.equal(portYearCompound[0].conflict_type, 'value_contradiction');

        assert.equal(
            detectActiveConflicts([
                { type: 'memory', id: 1, status: 'ACTIVE', created_at: '2026-01-01T00:00:00Z', content: 'Aurora gateway port 8080' },
                { type: 'memory', id: 2, status: 'ACTIVE', created_at: '2026-02-01T00:00:00Z', content: 'Aurora gateway port 2024' }
            ], ['aurora', 'gateway']).length,
            1,
            'port 8080 vs port 2024 must remain a contradiction'
        );
        assert.equal(
            detectActiveConflicts([
                { type: 'memory', id: 1, status: 'ACTIVE', created_at: '2026-01-01T00:00:00Z', content: 'Aurora gateway port 8080' },
                { type: 'memory', id: 2, status: 'ACTIVE', created_at: '2026-02-01T00:00:00Z', content: 'Aurora gateway port max limit 2024' }
            ], ['aurora', 'gateway']).length,
            1,
            'port 8080 vs port max limit 2024 must detect contradiction'
        );
        assert.equal(
            detectActiveConflicts([
                { type: 'memory', id: 1, status: 'ACTIVE', created_at: '2026-01-01T00:00:00Z', content: 'Aurora gateway port 8080' },
                { type: 'memory', id: 2, status: 'ACTIVE', created_at: '2026-02-01T00:00:00Z', content: 'Aurora gateway port error count 2024' }
            ], ['aurora', 'gateway']).length,
            0,
            'port 8080 vs port error count 2024 must remain independent'
        );
        assert.equal(
            detectActiveConflicts([
                { type: 'memory', id: 1, status: 'ACTIVE', created_at: '2026-01-01T00:00:00Z', content: 'Aurora gateway port 8080' },
                { type: 'memory', id: 2, status: 'ACTIVE', created_at: '2026-02-01T00:00:00Z', content: 'Aurora gateway updated in 2024' }
            ], ['aurora', 'gateway']).length,
            0,
            'Standalone year 2024 must still be suppressed'
        );
    });

    await t.test('20. R05 Lens 3 regressions: qualifier lookback stops on user/log/ip nouns & compound year connectors', () => {
        // Astra #4: Substantive nouns classified as ordinal or short tokens must stop qualifier lookback
        for (const phrase of [
            'Aurora gateway port user count 5',
            'Aurora gateway port log count 5',
            'Aurora gateway port IP count 5'
        ]) {
            assert.equal(
                detectActiveConflicts([
                    { type: 'memory', id: 1, status: 'ACTIVE', created_at: '2026-01-01T00:00:00Z', content: 'Aurora gateway port 8080' },
                    { type: 'memory', id: 2, status: 'ACTIVE', created_at: '2026-02-01T00:00:00Z', content: phrase }
                ], ['aurora', 'gateway']).length,
                0,
                `port 8080 vs "${phrase}" must remain independent`
            );
        }

        // Astra #5: Compound year preservation must match metric connector/separator syntax
        for (const phrase of [
            'Aurora gateway port number: 2024',
            'Aurora gateway port number=2024',
            'Aurora gateway port number equals 2024',
            'Aurora gateway port number was 2024'
        ]) {
            const conflicts = detectActiveConflicts([
                { type: 'memory', id: 1, status: 'ACTIVE', created_at: '2026-01-01T00:00:00Z', content: 'Aurora gateway port 8080' },
                { type: 'memory', id: 2, status: 'ACTIVE', created_at: '2026-02-01T00:00:00Z', content: phrase }
            ], ['aurora', 'gateway']);
            assert.equal(conflicts.length, 1, `port 8080 vs "${phrase}" must detect value_contradiction`);
            assert.equal(conflicts[0].conflict_type, 'value_contradiction');
        }
    });

    await t.test('21. R06 Lens 3 regressions: combined metric connectors/separators & numeric modifiers with year-shaped values', () => {
        for (const phrase of [
            'Aurora gateway port number was: 2024',
            'Aurora gateway port number set to: 2024',
            'Aurora gateway port number is exactly 2024',
            'Aurora gateway port number is strictly: 2024'
        ]) {
            const conflicts = detectActiveConflicts([
                { type: 'memory', id: 1, status: 'ACTIVE', created_at: '2026-01-01T00:00:00Z', content: 'Aurora gateway port 8080' },
                { type: 'memory', id: 2, status: 'ACTIVE', created_at: '2026-02-01T00:00:00Z', content: phrase }
            ], ['aurora', 'gateway']);
            assert.equal(conflicts.length, 1, `port 8080 vs "${phrase}" must detect value_contradiction`);
            assert.equal(conflicts[0].conflict_type, 'value_contradiction');
        }

        // Negative controls: ordinary calendar years remain suppressed
        for (const phrase of [
            'Aurora gateway port 8080 was deployed in 2024',
            'Aurora gateway port number in 2024 was 8080',
            'Aurora gateway port updated around 2024'
        ]) {
            const conflicts = detectActiveConflicts([
                { type: 'memory', id: 1, status: 'ACTIVE', created_at: '2026-01-01T00:00:00Z', content: 'Aurora gateway port 8080' },
                { type: 'memory', id: 2, status: 'ACTIVE', created_at: '2026-02-01T00:00:00Z', content: phrase }
            ], ['aurora', 'gateway']);
            assert.equal(conflicts.length, 0, `Calendar year in "${phrase}" must remain suppressed`);
        }
    });

    await t.test('22. R07 Lens 3 regressions: temporal calendar years (as of / for) and 3-word connector walkback depth', () => {
        // Astra #2: `as of YYYY` and `for YYYY` remain calendar qualifiers even after `of` stripping
        for (const [a, b] of [
            ['Orion annual budget: as of 2024, $5000.', 'Orion annual budget: as of 2025, $5000.'],
            ['Orion annual budget: for 2024, $5000.', 'Orion annual budget: for 2025, $5000.']
        ]) {
            const conflicts = detectActiveConflicts([
                { type: 'memory', id: 1, status: 'ACTIVE', created_at: '2026-01-01T00:00:00Z', content: a },
                { type: 'memory', id: 2, status: 'ACTIVE', created_at: '2026-02-01T00:00:00Z', content: b }
            ], ['orion', 'budget']);
            assert.equal(conflicts.length, 0, `Temporal calendar pair "${a}" vs "${b}" must not conflict`);
        }

        // Astra #3: 3-word connector chains resolve back to explicit metric label `port`
        for (const [a, b] of [
            ['Orion gateway port was equal to: 2024.', 'Orion gateway port was equal to: 2025.'],
            ['Orion gateway port is now at: 2024.', 'Orion gateway port is now at: 2025.']
        ]) {
            const conflicts = detectActiveConflicts([
                { type: 'memory', id: 1, status: 'ACTIVE', created_at: '2026-01-01T00:00:00Z', content: a },
                { type: 'memory', id: 2, status: 'ACTIVE', created_at: '2026-02-01T00:00:00Z', content: b }
            ], ['orion', 'gateway', 'port']);
            assert.equal(conflicts.length, 1, `3-word connector pair "${a}" vs "${b}" must detect value_contradiction`);
            assert.equal(conflicts[0].conflict_type, 'value_contradiction');
        }

        // Negative controls: substantive intervening nouns (`user`, `IP`) stop the expanded walkback
        for (const phrase of ['Orion gateway port user is now at: 5', 'Orion gateway port IP is now: 5']) {
            const conflicts = detectActiveConflicts([
                { type: 'memory', id: 1, status: 'ACTIVE', created_at: '2026-01-01T00:00:00Z', content: 'Orion gateway port 8080' },
                { type: 'memory', id: 2, status: 'ACTIVE', created_at: '2026-02-01T00:00:00Z', content: phrase }
            ], ['orion', 'gateway', 'port']);
            assert.equal(conflicts.length, 0, `Substantive intervening noun in "${phrase}" must stop label walkback`);
        }
    });

    await t.test('23. R08 Lens 3 regressions: single-space temporal calendar stripping, as-connector metrics, and 4-word year connectors', () => {
        // Astra #1 / Carbon #1: single-space `in YYYY` / `for YYYY` / `for the YYYY` / `in the YYYY` + Astra #2 `as` + Astra #3 4-word connectors
        const positivePairs = [
            ['Orion connection limit in 2024 was 2000.', 'Orion connection limit in 2024 was 2050.', ['orion', 'connection', 'limit']],
            ['Orion connection limit for 2024: 2000.', 'Orion connection limit for 2024: 2050.', ['orion', 'connection', 'limit']],
            ['Orion connection limit for the year 2024: 2000.', 'Orion connection limit for the year 2024: 2050.', ['orion', 'connection', 'limit']],
            ['Orion connection limit for the 2024: 2000.', 'Orion connection limit for the 2024: 2050.', ['orion', 'connection', 'limit']],
            ['Orion connection limit for fy 2024: 2000.', 'Orion connection limit for fy 2024: 2050.', ['orion', 'connection', 'limit']],
            ['Orion connection limit in the year 2024: 2000.', 'Orion connection limit in the year 2024: 2050.', ['orion', 'connection', 'limit']],
            ['Configure the Orion gateway port as 2000.', 'Configure the Orion gateway port as 2050.', ['orion', 'gateway', 'port']],
            ['Orion gateway port is now equal to: 2000.', 'Orion gateway port is now equal to: 2050.', ['orion', 'gateway', 'port']],
            ['Orion gateway port is now equal to 2000.', 'Orion gateway port is now equal to 2050.', ['orion', 'gateway', 'port']],
            ['Orion gateway port = is now equal to 2000.', 'Orion gateway port = is now equal to 2050.', ['orion', 'gateway', 'port']],
            ['Orion gateway port is now equal to for 2024: 8080.', 'Orion gateway port is now equal to for 2024: 9090.', ['orion', 'gateway', 'port']]
        ];
        for (const [a, b, terms] of positivePairs) {
            const rows = [
                { type: 'memory', id: 1, status: 'ACTIVE', created_at: '2026-01-01T00:00:00Z', content: a },
                { type: 'memory', id: 2, status: 'ACTIVE', created_at: '2026-02-01T00:00:00Z', content: b }
            ];
            const conflicts = detectActiveConflicts(rows, terms);
            assert.equal(conflicts.length, 1, `Expected 1 value_contradiction for "${a}" vs "${b}"`);
            assert.equal(conflicts[0].conflict_type, 'value_contradiction');
            const updates = detectTemporalUpdates(rows, terms);
            assert.equal(updates.length, 1, `Expected 1 temporal update for "${a}" vs "${b}"`);
        }

        // Negative controls: ordinary calendar years remain suppressed
        const negativePairs = [
            ['Orion annual budget: as of 2024, $5000.', 'Orion annual budget: as of 2025, $5000.'],
            ['Orion annual budget: for 2024, $5000.', 'Orion annual budget: for 2025, $5000.'],
            ['Orion annual budget: in 2024, $5000.', 'Orion annual budget: in 2025, $5000.']
        ];
        for (const [a, b] of negativePairs) {
            const rows = [
                { type: 'memory', id: 1, status: 'ACTIVE', created_at: '2026-01-01T00:00:00Z', content: a },
                { type: 'memory', id: 2, status: 'ACTIVE', created_at: '2026-02-01T00:00:00Z', content: b }
            ];
            assert.equal(detectActiveConflicts(rows, ['orion', 'budget']).length, 0, `Calendar pair must not conflict: "${a}" vs "${b}"`);
            assert.equal(detectTemporalUpdates(rows, ['orion', 'budget']).length, 0, `Calendar pair must not emit temporal update: "${a}" vs "${b}"`);
        }
    });
});


