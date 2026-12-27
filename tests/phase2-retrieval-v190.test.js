import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { addMemory, backfillMissingEmbeddings, computeNormalizedSpanHash } from '../src/memory-engine.js';
import {
  getProjectDb,
  resolveProjectPath,
  closeAllDatabases,
  encodeEmbeddingBlob,
  decodeEmbeddingBlob,
  getParsedEmbedding,
  searchMemoryFts,
  withTransaction
} from '../src/sqlite-engine.js';
import {
  unifiedRetrieve,
  detectTemporalUpdates,
  normalizeGovernanceContract,
  computeKnowledgeScopeManifest,
  inspectRowDriftReadOnly
} from '../src/unified-retrieval.js';
import { computeCorpusUnattestedTerms } from '../src/retrieval-epistemic.js';
import { pool } from '../db/pool.js';

function makeUnitVec(sharedWeight, uniqueIdx, dim = 1024) {
  const v = new Array(dim).fill(0);
  v[0] = sharedWeight;
  v[uniqueIdx % dim] = Math.sqrt(Math.max(0, 1 - sharedWeight * sharedWeight));
  return v;
}

test('Phase 2 (v1.9.0) Retrieval, FTS5 Scale, Binary Embeddings & Epistemic Suite', async (t) => {
  const runId = Date.now();
  const blobProj = `test_v190_blob_${runId}`;
  const ftsProj = `test_v190_fts_${runId}`;
  const kuProj = `test_v190_ku_${runId}`;
  const rankProj = `test_v190_rank_${runId}`;
  const groundProj = `test_v190_ground_${runId}`;
  const govW3cProj = `test_v190_gov_w3c_${runId}`;
  const hydraW3cProj = `test_v190_hydra_w3c_${runId}`;

  await t.test('1. Binary Float32 embedding_blob: unaligned slice safety, persistence, and zero-JSON decode', async () => {
    const orig = Array.from({ length: 1024 }, (_, i) => Math.sin(i * 0.05));
    const encoded = encodeEmbeddingBlob(orig);
    assert.ok(encoded instanceof Uint8Array);
    assert.equal(encoded.byteLength, 1024 * 4);

    // Simulate unaligned SQLite Buffer slice (byteOffset % 4 !== 0)
    const padded = Buffer.alloc(encoded.byteLength + 7);
    Buffer.from(encoded.buffer, encoded.byteOffset, encoded.byteLength).copy(padded, 3);
    const unalignedSlice = padded.subarray(3, 3 + encoded.byteLength);
    assert.notEqual(unalignedSlice.byteOffset % 4, 0, 'Test slice must be intentionally 4-byte unaligned');

    const decoded = decodeEmbeddingBlob(unalignedSlice);
    assert.ok(decoded instanceof Float32Array);
    assert.equal(decoded.length, 1024);
    for (let i = 0; i < 32; i++) {
      assert.ok(Math.abs(decoded[i] - orig[i]) < 1e-6);
    }

    // Verify addMemory writes embedding_blob and getParsedEmbedding decodes directly from binary blob
    await addMemory({
      category: 'decision',
      content: 'Use Float32 binary embedding blobs for O(1) vector similarity scans.',
      project: blobProj,
      force: true,
      _embedding: orig
    });

    const db = await getProjectDb(blobProj);
    const row = db.prepare(`SELECT id, embedding, embedding_blob FROM ide_agent_memory LIMIT 1`).get();
    assert.ok(row.embedding_blob, 'addMemory must persist embedding_blob');
    assert.equal(row.embedding_blob.byteLength, 4096);

    const parsedFromBlobOnly = getParsedEmbedding(null, row.embedding_blob);
    assert.ok(parsedFromBlobOnly && parsedFromBlobOnly.length === 1024);
    assert.ok(Math.abs(parsedFromBlobOnly[7] - orig[7]) < 1e-6);

    // Verify backfillMissingEmbeddings populates both embedding and embedding_blob
    db.prepare(`INSERT INTO ide_agent_memory (category, content, status, embedding, embedding_blob, project) VALUES ('lesson', 'Offline row awaiting backfill', 'ACTIVE', NULL, NULL, ?)`).run(blobProj);
    const bf = await backfillMissingEmbeddings({
      project: blobProj,
      _embedFn: async () => makeUnitVec(0.75, 9)
    });
    assert.equal(bf.updated, 1);
    const bfRow = db.prepare(`SELECT embedding, embedding_blob FROM ide_agent_memory WHERE category = 'lesson' LIMIT 1`).get();
    assert.ok(bfRow.embedding && bfRow.embedding_blob && bfRow.embedding_blob.byteLength === 4096);
  });

  await t.test('2. SQLite FTS5 external-content index: triggers + deep-store recall beyond KRUSCH_MAX_ACTIVE_SCAN', async () => {
    const db = await getProjectDb(ftsProj);

    // Insert 425 rows where row #2 (outside a 400-row active vector scan) holds an inflected technical decision
    withTransaction(db, () => {
      const stmt = db.prepare(`
        INSERT INTO ide_agent_memory (category, content, tags, status, project)
        VALUES ('decision', ?, ?, 'ACTIVE', ?)
      `);
      stmt.run('Warmup anchor entry 1', '["init"]', ftsProj);
      stmt.run(
        '[Session 1 | Date: Jan 2, 2026 | Turn #2/425] USER: We are authenticating hardware sessions via WebAuthn passkeys and rotating FIDO2 attestations. | ASSISTANT: Configured WebAuthn passkey verification.',
        '["security","session-1"]',
        ftsProj
      );
      for (let i = 3; i <= 425; i++) {
        stmt.run(
          `[Session 5 | Date: Feb 10, 2026 | Turn #${i}/425] USER: Routine telemetry heartbeat check #${i} on worker pool metrics. | ASSISTANT: Worker pool #${i} nominal.`,
          '["telemetry"]',
          ftsProj
        );
      }
    });

    // Verify FTS5 Porter stemming matches inflected query terms directly
    const ftsHits = searchMemoryFts(db, ['authenticate', 'passkey', 'attestation'], {
      includeAllActive: true,
      limit: 5
    });
    assert.ok(Array.isArray(ftsHits) && ftsHits.length >= 1, 'FTS5 Porter stemmer must match inflected forms');
    assert.equal(Number(ftsHits[0].id), 2);

    // Verify UPDATE trigger updates FTS5 index and DELETE trigger removes deleted rows
    db.prepare(`UPDATE ide_agent_memory SET content = 'Updated hardware YubiKey PIV смарт-card configuration' WHERE id = 1`).run();
    const updHits = searchMemoryFts(db, ['yubikey'], { includeAllActive: true, limit: 5 });
    assert.equal(updHits.length, 1);
    assert.equal(Number(updHits[0].id), 1);

    db.prepare(`DELETE FROM ide_agent_memory WHERE id = 1`).run();
    const afterDelHits = searchMemoryFts(db, ['yubikey'], { includeAllActive: true, limit: 5 });
    assert.equal(afterDelHits.length, 0, 'FTS5 AFTER DELETE trigger must purge deleted row from index');

    // Verify unifiedRetrieve surfaces row #2 even when KRUSCH_MAX_ACTIVE_SCAN=400 excludes it from Step 3a
    const prevScan = process.env.KRUSCH_MAX_ACTIVE_SCAN;
    process.env.KRUSCH_MAX_ACTIVE_SCAN = '400';
    try {
      const res = await unifiedRetrieve({
        query: 'How do we authenticate hardware sessions with WebAuthn passkey attestation?',
        project: ftsProj,
        include_state: false,
        limit_tokens: 4000,
        _embedding: makeUnitVec(0.5, 3)
      });
      assert.ok(
        res.content[0].text.includes('WebAuthn passkeys'),
        'Step 3b FTS5 scan must retrieve deep ACTIVE memories beyond KRUSCH_MAX_ACTIVE_SCAN'
      );
    } finally {
      if (prevScan === undefined) delete process.env.KRUSCH_MAX_ACTIVE_SCAN;
      else process.env.KRUSCH_MAX_ACTIVE_SCAN = prevScan;
    }
  });

  await t.test('3. Passive Chronological State Evolution: tracks updates across long dialogue turns and ranks latest first', async () => {
    const pad = 'We also reviewed hydration intervals, cadence sensors, and recovery sleep targets for the race. '.repeat(3);
    const qVec = makeUnitVec(1.0, 1);

    await addMemory({
      category: 'decision',
      content: `[Session 1 | Date: Mar 1, 2026 | Turn #4/40] USER: Right now my weekly running mileage volume is 15km per week on flat trails. ${pad} | ASSISTANT: Logged 15km weekly running mileage baseline.`,
      project: kuProj,
      force: true,
      _embedding: makeUnitVec(0.76, 4)
    });
    await addMemory({
      category: 'decision',
      content: `[Session 4 | Date: Mar 22, 2026 | Turn #28/40] USER: Quick update — I actually switched my weekly running mileage volume to 32km per week now that my knee recovered! ${pad} | ASSISTANT: Awesome progress bumping your weekly running mileage volume to 32km per week.`,
      project: kuProj,
      force: true,
      _embedding: makeUnitVec(0.76, 5)
    });

    const res = await unifiedRetrieve({
      query: 'What is my current weekly running mileage volume now?',
      project: kuProj,
      include_state: false,
      limit_tokens: 4000,
      _embedding: qVec
    });

    assert.equal(res.epistemic_status, 'SUPPORTED', 'Passive state evolution must remain SUPPORTED (not false CONFLICTED)');
    assert.ok(Array.isArray(res.temporal_updates) && res.temporal_updates.length >= 1, 'Must expose temporal_updates metadata');
    assert.equal(res.temporal_updates[0].newer_id > res.temporal_updates[0].older_id, true);
    assert.ok(res.content[0].text.includes('Chronological State Evolution'), 'Must render Chronological State Evolution banner');
    assert.equal(
      Number(res.citations[0].id),
      res.temporal_updates[0].newer_id,
      'Latest state-transition turn must rank #1 ahead of earlier superseded mention'
    );
  });

  await t.test('4. Top-K Stratification: surfaces standing directives in Top 10 on topical queries, abstains on ungrounded queries, and places sequence timeline at top without duplicate Turn tags', async () => {
    const qVec = makeUnitVec(1.0, 1);

    // Turn #1: Standing directive with moderate BGE cosine (0.44) and zero lexical overlap with SQL query
    await addMemory({
      category: 'decision',
      content: `[Session 1 | Date: Apr 1, 2026 | Turn #1/34] USER: Moving forward, always include explicit error handling and JSDoc type annotations in every code snippet you write for me. | ASSISTANT: Understood, I will always include explicit error handling and JSDoc annotations.`,
      project: rankProj,
      force: true,
      _embedding: makeUnitVec(0.44, 2)
    });

    // 33 multi-session turns across Sessions 1..6
    for (let i = 2; i <= 34; i++) {
      const sess = ((i - 2) % 6) + 1;
      const isSql = i >= 10 && i <= 22;
      await addMemory({
        category: 'decision',
        content: isSql
          ? `[Session ${sess} | Date: Apr ${sess}, 2026 | Turn #${i}/34] USER: In Session ${sess} step ${i}, we optimized PostgreSQL composite B-tree index queries for invoice reporting. | ASSISTANT: Verified PostgreSQL composite index query plan #${i} in Session ${sess}.`
          : `[Session ${sess} | Date: Apr ${sess}, 2026 | Turn #${i}/34] USER: In Session ${sess} milestone ${i}, we deployed service module ${i} to staging cluster ${sess}. | ASSISTANT: Completed staging milestone ${i} in Session ${sess}.`,
        project: rankProj,
        force: true,
        _embedding: makeUnitVec(isSql ? 0.78 : 0.58, 10 + i)
      });
    }

    // 4a. Topical coding query -> Standing directive (#1) must appear inside Top 10!
    const topRes = await unifiedRetrieve({
      query: 'Write a PostgreSQL query helper for invoice reporting',
      project: rankProj,
      include_state: false,
      limit_tokens: 8000,
      _embedding: qVec
    });
    const top10Ids = topRes.citations.slice(0, 10).map(c => Number(c.id));
    assert.ok(top10Ids.includes(1), `Standing directive must rank inside Top 10 on topical queries (got Top 10: ${top10Ids.join(', ')})`);

    // 4b. Completely ungrounded query -> Guarded directive floor must NOT block NO_KNOWN_SUPPORT abstention
    const ungroundedVec = new Array(1024).fill(0);
    ungroundedVec[999] = 1.0; // Orthogonal to all stored turns (cosine = 0)
    const absRes = await unifiedRetrieve({
      query: 'What telescope aperture did we select for lunar astrophotography?',
      project: rankProj,
      include_state: false,
      limit_tokens: 4000,
      _embedding: ungroundedVec
    });
    assert.equal(absRes.epistemic_status, 'NO_KNOWN_SUPPORT', 'Orthogonal ungrounded query must abstain cleanly');

    // 4c. Explicit sequence-ordering query -> Chronological Event Sequence placed above [MEMORY] blocks with zero '| Turn #' duplicates
    const seqRes = await unifiedRetrieve({
      query: 'List the chronological order of staging milestones from earliest to latest across all sessions',
      project: rankProj,
      include_state: false,
      limit_tokens: 8000,
      _embedding: qVec
    });
    const seqText = seqRes.content[0].text;
    const timelinePos = seqText.indexOf('### 📅 Chronological Event Sequence (Oldest → Newest)');
    const firstMemoryPos = seqText.indexOf('### [MEMORY]');
    assert.ok(timelinePos > 0 && firstMemoryPos > 0 && timelinePos < firstMemoryPos, 'Sequence-order query must render Chronological Event Sequence above raw [MEMORY] blocks');

    const preMemorySlice = seqText.slice(0, firstMemoryPos);
    assert.equal(
      /\| Turn #\d+\/\d+\]/.test(preMemorySlice),
      false,
      'Compact timeline header above [MEMORY] blocks must never emit duplicate | Turn #X/Y] citations'
    );
  });

  await t.test('5. Corpus-Level Lexical Grounding Note: flags query terms absent across entire store without dropping context', async () => {
    const qVec = makeUnitVec(1.0, 1);
    await addMemory({
      category: 'decision',
      content: '[Session 1 | Date: May 1, 2026 | Turn #1/4] USER: We configured Redis Sentinel automatic failover with TLS mutual authentication across three nodes. | ASSISTANT: Redis Sentinel failover with mTLS is active.',
      project: groundProj,
      force: true,
      _embedding: makeUnitVec(0.74, 2)
    });

    const res = await unifiedRetrieve({
      query: 'Did we configure Redis Sentinel failover using Kerberos keytabs?',
      project: groundProj,
      include_state: false,
      limit_tokens: 4000,
      _embedding: qVec
    });

    assert.equal(res.epistemic_status, 'SUPPORTED');
    assert.ok(res.content[0].text.includes('Redis Sentinel automatic failover'), 'Retrieved context must remain intact');
    assert.ok(res.content[0].text.includes('Lexical Grounding Note'), 'Must emit Lexical Grounding Note when query contains corpus-unattested terms');
    assert.ok(res.content[0].text.toLowerCase().includes('kerberos'));
    assert.ok(res.content[0].text.toLowerCase().includes('keytabs'));
  });

  await t.test('6. Wave 3C regressions: governance strict booleans, safe hash error, manifestPayload bindings, anchor/heal rules, snapshot_ids pre-LIMIT SQL pushdown, governed state & HydraDB tombstone filtering', async () => {
    // 6a. Strict boolean checks & safe non-string expected_manifest_hash (no TypeError on { toString: 1 })
    assert.ok(normalizeGovernanceContract({ exclude_drifted: 'false' }).invalidReason?.includes('INVALID_GOVERNANCE_CONFIG'));
    assert.ok(normalizeGovernanceContract({ active: 'true' }).invalidReason?.includes('INVALID_GOVERNANCE_CONFIG'));
    assert.ok(normalizeGovernanceContract({ include_nuggets: 'false' }).invalidReason?.includes('INVALID_GOVERNANCE_CONFIG'));
    const badHashObj = normalizeGovernanceContract({ expected_manifest_hash: { toString: 1 } });
    assert.ok(badHashObj.invalidReason?.includes('INVALID_MANIFEST_HASH'));
    assert.equal(badHashObj.expectedManifestHash, null);

    // 6b. snapshot_ids ?? parity
    const snapNull = normalizeGovernanceContract({ snapshot_ids: null, snapshotIds: [7] });
    assert.equal(snapNull.hasSnapshotIds, true);
    assert.deepEqual([...snapNull.snapshotSet], [7]);

    // 6c. >250-row store with approved snapshot ID #1 below newest 250 rows (wildcard + non-wildcard)
    const gdb = await getProjectDb(govW3cProj);
    const govDir = resolveProjectPath(govW3cProj);
    const srcDir = path.join(govDir, 'src');
    fs.mkdirSync(srcDir, { recursive: true });
    const anchoredFile = path.join(srcDir, 'policy.js');
    const origSrc = 'export const LEDGER_CAP = 42;\n';
    fs.writeFileSync(anchoredFile, origSrc, 'utf8');
    const origHash = computeNormalizedSpanHash(origSrc);

    // inspectRowDriftReadOnly checks: fileless hash & hashless file are unanchored; file_missing heals; manual_audit_revoked persists
    assert.equal(inspectRowDriftReadOnly({ id: 1, provenance: JSON.stringify({ anchor_hash: origHash }) }, govW3cProj, true).anchored, false);
    assert.equal(inspectRowDriftReadOnly({ id: 2, provenance: JSON.stringify({ file: 'src/policy.js' }) }, govW3cProj, true).anchored, false);
    assert.equal(
      inspectRowDriftReadOnly(
        { id: 3, provenance: JSON.stringify({ file: 'src/policy.js', anchor_hash: origHash, is_drifted: true, drift_reason: 'file_missing' }) },
        govW3cProj,
        true
      ).is_drifted,
      false,
      'Recoverable file_missing drift must heal once file is restored byte-for-byte'
    );
    const revoked = inspectRowDriftReadOnly(
      { id: 4, provenance: JSON.stringify({ file: 'src/policy.js', anchor_hash: origHash, is_drifted: true, drift_reason: 'manual_audit_revoked' }) },
      govW3cProj,
      true
    );
    assert.equal(revoked.is_drifted, true);
    assert.equal(revoked.drift_reason, 'manual_audit_revoked');

    const snapVec = makeUnitVec(0.95, 11);
    withTransaction(gdb, () => {
      const ins = gdb.prepare(`
        INSERT INTO ide_agent_memory (id, category, content, tags, status, provenance, embedding_blob, project)
        VALUES (?, 'invariant', ?, '["policy"]', 'ACTIVE', ?, ?, ?)
      `);
      ins.run(
        1,
        'Ledger settlement cap is locked at 42 units for snapshot compliance.',
        JSON.stringify({ file: 'src/policy.js', anchor_hash: origHash }),
        encodeEmbeddingBlob(snapVec),
        govW3cProj
      );
      for (let i = 2; i <= 405; i++) {
        ins.run(
          i,
          `Routine operational heartbeat row #${i} without snapshot approval.`,
          null,
          encodeEmbeddingBlob(makeUnitVec(0.2, 20 + (i % 500))),
          govW3cProj
        );
      }
      gdb.prepare(`INSERT INTO ide_agent_nuggets (key, value, kind, project) VALUES ('approved_nug', 'Always verify ledger cap', 'project', ?)`).run(govW3cProj);
    });

    // manifestPayload must bind verify_live_file_hashes & allow_remote_hydra
    const mStrict = computeKnowledgeScopeManifest(gdb, { project: govW3cProj, snapshot_ids: [1], verify_live_file_hashes: true });
    const mLoose = computeKnowledgeScopeManifest(gdb, { project: govW3cProj, snapshot_ids: [1], verify_live_file_hashes: false });
    assert.notEqual(mStrict.manifest_hash, mLoose.manifest_hash, 'Manifest hash must bind verify_live_file_hashes');

    const mNoHydra = computeKnowledgeScopeManifest(gdb, { project: govW3cProj, snapshot_ids: [1], allow_remote_hydra: false });
    const mYesHydra = computeKnowledgeScopeManifest(gdb, { project: govW3cProj, snapshot_ids: [1], allow_remote_hydra: true });
    assert.notEqual(mNoHydra.manifest_hash, mYesHydra.manifest_hash, 'Manifest hash must bind allow_remote_hydra');

    // Wildcard retrieval with snapshot_ids: [1] must find #1 even though 274 newer rows exist
    const wildSnap = await unifiedRetrieve({
      query: '*',
      project: govW3cProj,
      limit_tokens: 1200,
      governance: {
        snapshot_ids: [1],
        expected_manifest_hash: mStrict.manifest_hash
      }
    });
    assert.equal(wildSnap.epistemic_status, 'SUPPORTED');
    assert.deepEqual(wildSnap.citations.map(c => Number(c.id)), [1]);

    // Non-wildcard governed retrieval with snapshot_ids: [1] must find #1 pre-LIMIT even past KRUSCH_MAX_ACTIVE_SCAN=400 and purely via semantic matching
    const prevMaxScan = process.env.KRUSCH_MAX_ACTIVE_SCAN;
    process.env.KRUSCH_MAX_ACTIVE_SCAN = '400';
    try {
      const qSnap = await unifiedRetrieve({
        query: 'quantum orchard breeze',
        project: govW3cProj,
        limit_tokens: 1200,
        governance: { snapshot_ids: [1] },
        _embedding: snapVec
      });
      assert.equal(qSnap.epistemic_status, 'SUPPORTED');
      assert.ok(qSnap.citations.some(c => Number(c.id) === 1));
    } finally {
      if (prevMaxScan === undefined) delete process.env.KRUSCH_MAX_ACTIVE_SCAN;
      else process.env.KRUSCH_MAX_ACTIVE_SCAN = prevMaxScan;
    }

    // Governed mode: 'state' compiles approved memories & records filtered_out_of_scope_ids
    const govState = await unifiedRetrieve({
      query: '*',
      mode: 'state',
      project: govW3cProj,
      limit_tokens: 1200,
      governance: { snapshot_ids: [1], include_nuggets: true }
    });
    assert.equal(govState.epistemic_status, 'SUPPORTED');
    assert.ok(govState.content[0].text.includes('Ledger settlement cap is locked at 42 units'));
    assert.ok(govState.content[0].text.includes('Always verify ledger cap'));
    assert.equal(govState.governance?.filtered_out_of_scope_ids?.length, 404);

    // Tampering verify_live_file_hashes: false against strict manifest hash must fail closed
    const mismatchRes = await unifiedRetrieve({
      query: 'ledger settlement cap',
      project: govW3cProj,
      limit_tokens: 1000,
      governance: {
        snapshot_ids: [1],
        verify_live_file_hashes: false,
        expected_manifest_hash: mStrict.manifest_hash
      },
      _embedding: snapVec
    });
    assert.equal(mismatchRes.epistemic_status, 'GOVERNANCE_BLOCKED');
    assert.equal(mismatchRes.governance?.block_reason, 'MANIFEST_MISMATCH');

    // 6d. HydraDB tombstone filtering & honest scoring (no 0.72 / 1.0 fabrication)
    const hdb = await getProjectDb(hydraW3cProj);
    hdb.prepare(`
      INSERT INTO ide_agent_memory (id, category, content, status, project)
      VALUES (1, 'decision', 'Locally invalidated secret note', 'INVALIDATED', ?),
             (2, 'decision', 'Locally superseded legacy note', 'SUPERSEDED', ?)
    `).run(hydraW3cProj, hydraW3cProj);

    let mockQueryHits = 0;
    const mockServer = http.createServer((req, res) => {
      mockQueryHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        success: true,
        data: {
          chunks: [
            {
              source_id: `${hydraW3cProj}-mem-1`,
              text: 'Locally invalidated secret note',
              tenant_metadata: { local_id: 1, status: 'ACTIVE', category: 'decision' },
              score: 0.91
            },
            {
              source_id: `${hydraW3cProj}-mem-2`,
              text: 'Locally superseded legacy note',
              tenant_metadata: { local_id: 2, status: 'ACTIVE', category: 'decision' },
              score: 0.89
            },
            {
              source_id: `${hydraW3cProj}-mem-3`,
              text: 'Remote invalidated chunk',
              tenant_metadata: { local_id: 3, status: 'INVALIDATED', category: 'decision' },
              score: 0.88
            },
            {
              source_id: `${hydraW3cProj}-mem-4`,
              text: 'Remote wrong category chunk',
              tenant_metadata: { local_id: 4, status: 'ACTIVE', category: 'bug' },
              score: 0.87
            },
            {
              source_id: `${hydraW3cProj}-mem-5`,
              text: 'Remote unscored active decision chunk',
              tenant_metadata: { local_id: 5, status: 'ACTIVE', category: 'decision' }
            },
            {
              source_id: `${hydraW3cProj}-mem-99`,
              text: 'Remote eligible verified decision note',
              tenant_metadata: { local_id: 99, status: 'ACTIVE', category: 'decision' },
              score: 0.86
            }
          ]
        }
      }));
    });
    await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve));
    const addr = mockServer.address();
    const prevHydraUrl = process.env.HYDRADB_BASE_URL;
    const prevHydraKey = process.env.HYDRADB_API_KEY;
    const prevHydraAllow = process.env.HYDRADB_ALLOW_TEST_PUSH;
    process.env.HYDRADB_BASE_URL = `http://127.0.0.1:${addr.port}`;
    process.env.HYDRADB_API_KEY = 'test-local-key';
    process.env.HYDRADB_ALLOW_TEST_PUSH = '1';
    try {
      const hydraRes = await unifiedRetrieve({
        query: 'unscored active decision chunk',
        category: 'decision',
        project: hydraW3cProj,
        limit_tokens: 1200,
        _embedding: makeUnitVec(0.9, 33)
      });
      assert.ok(mockQueryHits >= 1, 'Mock HydraDB server must actually receive a retrieval request');
      assert.ok(!hydraRes.content[0].text.includes('Locally invalidated secret note'), 'Tombstoned local INVALIDATED row must not resurrect');
      assert.ok(!hydraRes.content[0].text.includes('Locally superseded legacy note'), 'Tombstoned local SUPERSEDED row must not resurrect');
      assert.ok(!hydraRes.content[0].text.includes('Remote invalidated chunk'), 'Remote INVALIDATED chunk must be filtered');
      assert.ok(!hydraRes.content[0].text.includes('Remote wrong category chunk'), 'Remote wrong-category chunk must be filtered');
      assert.ok(hydraRes.content[0].text.includes('Remote eligible verified decision note'), 'Independently eligible remote chunk must survive filtering');
      assert.equal(hydraRes.attribute_grounding?.max_raw_cosine, 0, 'Non-cosine hybrid score must not fabricate max_raw_cosine');
    } finally {
      if (prevHydraUrl === undefined) delete process.env.HYDRADB_BASE_URL;
      else process.env.HYDRADB_BASE_URL = prevHydraUrl;
      if (prevHydraKey === undefined) delete process.env.HYDRADB_API_KEY;
      else process.env.HYDRADB_API_KEY = prevHydraKey;
      if (prevHydraAllow === undefined) delete process.env.HYDRADB_ALLOW_TEST_PUSH;
      else process.env.HYDRADB_ALLOW_TEST_PUSH = prevHydraAllow;
      await new Promise(resolve => mockServer.close(resolve));
    }
  });

  t.after(async () => {
    closeAllDatabases();
    for (const p of [blobProj, ftsProj, kuProj, rankProj, groundProj, govW3cProj, hydraW3cProj]) {
      try {
        fs.rmSync(resolveProjectPath(p), { recursive: true, force: true });
      } catch {}
    }
    try {
      await pool.end();
    } catch {}
  });
});
