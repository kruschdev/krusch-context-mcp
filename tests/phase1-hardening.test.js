import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  addMemory,
  compileProjectState,
  getStaleMemories,
  getHealthStats,
  touchMemory,
  backfillMissingEmbeddings
} from '../src/memory-engine.js';
import { nuggetRemember, nuggetNudges } from '../src/nuggets-engine.js';
import { unifiedRetrieve } from '../src/unified-retrieval.js';
import { handleProactiveNudge } from '../src/proactive-engine.js';
import {
  getEmbedding,
  getEmbeddingProvider,
  isEmbeddingProviderConfigured
} from '../src/embedding-helper.js';
import { ollamaQueue } from '../src/llm-queue.js';
import {
  getProjectDb,
  resolveProjectPath,
  closeAllDatabases
} from '../src/sqlite-engine.js';
import { pool } from '../db/pool.js';

const EMBED_ENV_KEYS = [
  'OPENROUTER_API_KEY',
  'EMBEDDING_URL',
  'EMBEDDING_API_KEY',
  'EMBED_MODEL',
  'EMBED_DIMS',
  'OLLAMA_URL',
  'OLLAMA_BASE_URL',
  'OLLAMA_FLEET_URLS',
  'OLLAMA_NODES',
  'MOCK_EMBEDDINGS',
  'KRUSCH_FORCE_REAL_OFFLINE'
];

function snapshotEnv(keys) {
  const snap = {};
  for (const k of keys) {
    snap[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
  }
  return snap;
}

function restoreEnv(snap) {
  for (const [k, v] of Object.entries(snap)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

test('Phase 1 Production Hardening Suite (Zero-GPU Offline, Token Budget, Hybrid Nudge, Inode Self-Heal)', async (t) => {
  const uniqueTag = `p1_${Date.now()}`;
  const createdProjects = new Set();

  const makeTestProject = (prefix) => {
    const name = `test_${prefix}_${uniqueTag}`;
    createdProjects.add(name);
    return name;
  };

  await t.test('1. Zero-GPU Offline Lifecycle: fast null embed, offline remember/nugget, lexical dedup, retrieval & backfill', async () => {
    const proj = makeTestProject('offline');
    const envSnap = snapshotEnv(EMBED_ENV_KEYS);
    const savedEndpoints = [...ollamaQueue.endpoints];

    try {
      for (const k of EMBED_ENV_KEYS) delete process.env[k];
      process.env.KRUSCH_FORCE_REAL_OFFLINE = '1';
      ollamaQueue.endpoints = [];

      assert.equal(isEmbeddingProviderConfigured(), false);
      const provider = getEmbeddingProvider();
      assert.equal(provider.provider, 'offline');

      const t0 = Date.now();
      const emb = await getEmbedding('Zero-GPU offline embedding probe');
      const elapsedMs = Date.now() - t0;
      assert.equal(emb, null, 'getEmbedding must return null cleanly in real offline mode');
      assert.ok(elapsedMs < 250, `Offline getEmbedding should fast-bypass network timeouts (took ${elapsedMs}ms)`);

      // Offline addMemory succeeds with embedding = NULL
      const memText = 'Zero-GPU offline invariant: enforce SQLite WAL journal_mode and synchronous NORMAL.';
      const first = await addMemory({
        category: 'invariant',
        content: memText,
        project: proj
      });
      assert.ok(first.id, 'Offline addMemory must persist and return row id');
      assert.equal(first.offline, true);

      // Offline near-duplicate guard via token Jaccard
      const dup = await addMemory({
        category: 'invariant',
        content: 'Zero-GPU offline invariant: enforce SQLite WAL journal_mode and synchronous NORMAL!',
        project: proj,
        force: false
      });
      assert.equal(dup.warning, 'near_duplicate', 'Offline lexical Jaccard guard must catch near-duplicate');

      // Offline nuggetRemember + lexical nuggetNudges fallback
      const nug = await nuggetRemember({
        key: 'sqlite-wal-policy',
        content: 'Always configure SQLite journal_mode = WAL and busy_timeout = 5000 on local stores.',
        project: proj
      });
      assert.ok(nug.content[0].text.includes('Nugget remembered natively in SQLite'));

      const nugSearch = await nuggetNudges({
        context: 'configuring SQLite journal_mode WAL and busy_timeout for local database',
        project: proj
      });
      assert.ok(nugSearch.content[0].text.includes('sqlite-wal-policy'), 'Lexical nugget fallback must surface matching nugget');

      // Offline unifiedRetrieve finds unembedded memory via lexical + IDF engine
      const retrieved = await unifiedRetrieve({
        query: 'SQLite WAL journal_mode synchronous NORMAL',
        project: proj,
        include_state: false,
        limit_tokens: 2000
      });
      assert.ok(retrieved.content[0].text.includes('enforce SQLite WAL journal_mode'), 'Offline unifiedRetrieve must surface unembedded memory');

      // Health stats tracks unembeddedCount (both first and non-blocking near-dup saved offline)
      const healthBefore = await getHealthStats({ project: proj });
      assert.equal(healthBefore.stats.unembeddedCount, 2);

      // Backfill populates missing embeddings when provider becomes available
      const backfill = await backfillMissingEmbeddings({
        project: proj,
        _embedFn: async () => new Array(1024).fill(0.025)
      });
      assert.equal(backfill.updated, 2);
      assert.equal(backfill.remaining, 0);

      const healthAfter = await getHealthStats({ project: proj });
      assert.equal(healthAfter.stats.unembeddedCount, 0);
    } finally {
      ollamaQueue.endpoints = savedEndpoints;
      restoreEnv(envSnap);
    }
  });

  await t.test('1b. Long-text Ollama multi-window chunked centroid embedding (>2000 chars)', async () => {
    const envSnap = snapshotEnv(EMBED_ENV_KEYS);
    const savedEndpoints = [...ollamaQueue.endpoints];
    const originalFetch = globalThis.fetch;
    const chunkLengths = [];

    try {
      for (const k of EMBED_ENV_KEYS) delete process.env[k];
      process.env.OLLAMA_URL = 'http://mock-ollama-local:11434';
      ollamaQueue.endpoints = ['http://mock-ollama-local:11434'];

      globalThis.fetch = async (_url, options) => {
        const body = JSON.parse(options.body);
        chunkLengths.push(body.prompt.length);
        const fillVal = chunkLengths.length === 1 ? 0.2 : 0.6;
        return {
          ok: true,
          json: async () => ({ embedding: new Array(1024).fill(fillVal) })
        };
      };

      const longDocument = Array.from(
        { length: 45 },
        (_, idx) => `Section ${idx + 1}: Deterministic schema migration and pgvector index verification check.`
      ).join(' ');
      assert.ok(longDocument.length > 2600);

      const centroid = await getEmbedding(longDocument);
      assert.ok(Array.isArray(centroid));
      assert.equal(centroid.length, 1024);
      assert.ok(chunkLengths.length >= 2, `Expected >=2 overlapping chunks for ${longDocument.length} chars, got ${chunkLengths.length}`);
      assert.ok(chunkLengths.every((len) => len <= 2000), 'Every chunk sent to Ollama must respect MAX_EMBED_CHARS');
    } finally {
      globalThis.fetch = originalFetch;
      ollamaQueue.endpoints = savedEndpoints;
      restoreEnv(envSnap);
    }
  });

  await t.test('1c. Default snowflake-arctic-embed2 provider, asymmetric query: prefix, and /api/embed 404 fallback', async () => {
    const envSnap = snapshotEnv(EMBED_ENV_KEYS);
    const savedEndpoints = [...ollamaQueue.endpoints];
    const originalFetch = globalThis.fetch;
    const calls = [];

    try {
      for (const k of EMBED_ENV_KEYS) delete process.env[k];
      process.env.OLLAMA_URL = 'http://mock-ollama-arctic:11434';
      ollamaQueue.endpoints = ['http://mock-ollama-arctic:11434'];

      const provider = getEmbeddingProvider();
      assert.equal(provider.provider, 'ollama');
      assert.equal(provider.model, 'snowflake-arctic-embed2');
      assert.equal(provider.dimensions, 1024);

      let simulate404Once = false;
      globalThis.fetch = async (url, options) => {
        const body = JSON.parse(options.body);
        calls.push({ url, body });
        if (simulate404Once && url.endsWith('/api/embed')) {
          simulate404Once = false;
          return { status: 404, ok: false, text: async () => 'Not Found' };
        }
        return {
          status: 200,
          ok: true,
          json: async () => url.endsWith('/api/embed')
            ? { embeddings: [new Array(1024).fill(0.25)] }
            : { embedding: new Array(1024).fill(0.5) }
        };
      };

      const docVec = await getEmbedding('Store binary Float32Array vector blobs');
      assert.equal(docVec.length, 1024);
      assert.ok(calls[0].url.endsWith('/api/embed'));
      assert.equal(calls[0].body.model, 'snowflake-arctic-embed2');
      assert.equal(calls[0].body.input, 'Store binary Float32Array vector blobs');

      const queryVec = await getEmbedding('how are vector blobs stored?', { mode: 'query', domain: 'memory' });
      assert.equal(queryVec.length, 1024);
      assert.equal(calls[1].body.input, 'query: how are vector blobs stored?');

      simulate404Once = true;
      const fallbackVec = await getEmbedding('fallback legacy endpoint test');
      assert.equal(fallbackVec.length, 1024);
      assert.ok(calls[2].url.endsWith('/api/embed'));
      assert.ok(calls[3].url.endsWith('/api/embeddings'));
      assert.equal(calls[3].body.prompt, 'fallback legacy endpoint test');
    } finally {
      globalThis.fetch = originalFetch;
      ollamaQueue.endpoints = savedEndpoints;
      restoreEnv(envSnap);
    }
  });

  await t.test('1d. Isotropic query-document cosine calibration (snowflake-arctic-embed2 zero-lexical-overlap retrieval & abstention)', async () => {
    const { calibrateQuerySimilarity } = await import('../src/embedding-helper.js');
    // Dense 1024-dim unit vectors with controlled dot product (all 1024 coords non-zero)
    const makeDensePair = (targetCos) => {
      const n = 1024;
      const q = Array.from({ length: n }, (_, i) => (i % 2 === 0 ? 1 : -1) / Math.sqrt(n));
      const ortho = Array.from({ length: n }, (_, i) => (i < n / 2 ? 1 : -1) / Math.sqrt(n));
      // q and ortho have exact dot product 0 (each half of ortho has equal +1/-1 in q)
      const s = Math.sqrt(Math.max(0, 1 - targetCos * targetCos));
      const d = q.map((qv, i) => targetCos * qv + s * ortho[i]);
      return { q, d };
    };

    const { q: denseQ } = makeDensePair(0.40);
    assert.equal(calibrateQuerySimilarity(-0.02, { model: 'snowflake-arctic-embed2', queryVec: denseQ }), 0);
    assert.ok(calibrateQuerySimilarity(0.075, { model: 'snowflake-arctic-embed2', queryVec: denseQ }) < 0.30);
    assert.ok(calibrateQuerySimilarity(0.394, { model: 'snowflake-arctic-embed2', queryVec: denseQ }) >= 0.68);
    assert.equal(calibrateQuerySimilarity(0.394, { model: 'bge-large', queryVec: denseQ }), 0.394);

    const isoProj = makeTestProject('iso_arctic');
    const envSnap = snapshotEnv(EMBED_ENV_KEYS);
    try {
      process.env.EMBED_MODEL = 'snowflake-arctic-embed2:latest';
      const matchPair = makeDensePair(0.395); // realistic snowflake-arctic-embed2 zero-lex semantic paraphrase
      const ortho2 = Array.from({ length: 1024 }, (_, i) => (Math.floor(i / 2) % 2 === 0 ? 1 : -1) / Math.sqrt(1024));
      const noiseCos = 0.06;
      const noiseSin = Math.sqrt(1 - noiseCos * noiseCos);
      const noiseQuery = matchPair.d.map((dv, i) => noiseCos * dv + noiseSin * ortho2[i]);

      await addMemory({
        category: 'invariant',
        content: 'Never execute root package upgrades on production host prod-db-01 without human sign-off.',
        project: isoProj,
        force: true,
        _embedding: matchPair.d
      });

      const hit = await unifiedRetrieve({
        query: 'Can an automated daemon elevate privileges on live nodes?',
        project: isoProj,
        include_state: false,
        limit_tokens: 2000,
        _embedding: matchPair.q
      });
      assert.equal(hit.epistemic_status, 'SUPPORTED');
      assert.ok(hit.content[0].text.includes('prod-db-01'), 'Zero-lexical-overlap atomic invariant at raw cosine ~0.395 must retrieve cleanly');

      const miss = await unifiedRetrieve({
        query: 'What lunar telescope eyepiece focal length was chosen?',
        project: isoProj,
        include_state: false,
        limit_tokens: 2000,
        _embedding: noiseQuery
      });
      assert.equal(miss.epistemic_status, 'NO_KNOWN_SUPPORT', 'Unrelated isotropic cosine (~0.02) must still abstain cleanly');
    } finally {
      restoreEnv(envSnap);
    }
  });

  await t.test('2. Bounded compileProjectState & Project-Affinity Sorting under 4,000-token Turn-1 budget', async () => {
    const proj = makeTestProject('budget');

    // Insert 12 verbose sibling-project memories that previously crowded out target state & blew past 4,000 tokens
    for (let i = 1; i <= 12; i++) {
      await addMemory({
        category: i % 2 === 0 ? 'decision' : 'invariant',
        content: `In projects/other-sibling-app/src/module${i}.js: ${'Verbose architectural narrative and historical context padding '.repeat(18)}(#${i})`,
        project: proj,
        tags: ['other-sibling-app'],
        force: true
      });
    }

    // Insert target-project invariant & decision explicitly referencing proj
    await addMemory({
      category: 'invariant',
      content: `Critical ${proj} invariant: preserve strict 5-verb MCP contract and zero-leakage SHA-256 verification.`,
      project: proj,
      tags: [proj, 'mcp-contract'],
      force: true
    });
    await addMemory({
      category: 'decision',
      content: `Primary ${proj} architecture decision: enforce bounded Turn-1 state compilation under 2400 tokens.`,
      project: proj,
      tags: [proj, 'turn-1-budget'],
      force: true
    });

    const stateRes = await compileProjectState({ project: proj, max_tokens: 2400 });
    const stateText = stateRes.content[0].text;
    const stateEstTokens = Math.ceil(stateText.length / 4);
    assert.ok(stateEstTokens <= 2400, `compileProjectState must stay <= 2400 tokens (got ${stateEstTokens})`);

    // Target-project records must appear ahead of sibling-project records in their sections
    const targetInvIdx = stateText.indexOf(`Critical ${proj} invariant`);
    const siblingInvIdx = stateText.indexOf('projects/other-sibling-app/src/module1.js');
    assert.ok(targetInvIdx !== -1, 'Target-project invariant must be present in compiled state');
    if (siblingInvIdx !== -1) {
      assert.ok(targetInvIdx < siblingInvIdx, 'Target-project invariant must rank ahead of sibling-project noise');
    }

    // Full Turn-1 retrieve(query: "*", include_state: true, limit_tokens: 4000) must respect 4,000-token ceiling
    const turn1 = await unifiedRetrieve({
      query: '*',
      project: proj,
      include_state: true,
      limit_tokens: 4000
    });
    const turn1Text = turn1.content[0].text;
    const turn1EstTokens = Math.ceil(turn1Text.length / 4);
    assert.ok(turn1EstTokens <= 4050, `Turn-1 retrieve(include_state: true) must respect 4000-token budget (got ${turn1EstTokens})`);
    assert.ok(Array.isArray(turn1.citations) && turn1.citations.length >= 2, `Turn-1 retrieve should leave budget for multiple memory items beyond stateHeader (packed ${turn1.citations?.length})`);
  });

  await t.test('3. Hybrid handleProactiveNudge Precision: suppresses >4-char noise words while catching real technical overlaps', async () => {
    const proj = makeTestProject('nudge');

    await addMemory({
      category: 'invariant',
      content: 'Never run `rsync --delete` on deployment targets without excluding `postgres/` and `redis/` data directories.',
      project: proj,
      tags: ['rsync', 'deployment-safety'],
      force: true
    });

    await addMemory({
      category: 'invariant',
      content: 'All custom authentication routes must validate bearer tokens via `verifySessionJwt` before mutating records.',
      project: proj,
      tags: ['auth', 'jwt'],
      force: true
    });

    // Generic diff full of >4-char words ("files", "table", "error", "records", "before", "without") that used to false-positive
    const genericDiff = await handleProactiveNudge({
      trigger: 'pre_commit',
      project: proj,
      code: `export function formatTableSummary(files, records) {\n  if (!files || !records) throw new Error('Missing input before formatting without header');\n  return files.length + records.length;\n}`
    });
    assert.equal(
      genericDiff.content[0].text,
      'NO_NUDGES_REQUIRED',
      `Generic >4-char code words must NOT trigger unrelated invariants, got:\n${genericDiff.content[0].text}`
    );

    // Diff with genuine technical command (`rsync --delete`) MUST surface the rsync invariant
    const rsyncDiff = await handleProactiveNudge({
      trigger: 'pre_commit',
      project: proj,
      code: `await execAsync('rsync --delete -avz ./dist/ server:/opt/app/');`
    });
    assert.ok(rsyncDiff.content[0].text.includes('rsync --delete'), 'Genuine technical symbol match must trigger proactive nudge');
    assert.ok(!rsyncDiff.content[0].text.includes('verifySessionJwt'), 'Unrelated auth invariant must not co-fire on rsync diff');
  });

  await t.test('4. SQLite Inode FD Rotation Self-Healing & touchMemory 30-day Decay Refresh', async () => {
    const proj = makeTestProject('inode');
    const db1 = await getProjectDb(proj);
    const projPath = resolveProjectPath(proj);
    const dbFile = path.join(projPath, '.agent', 'context.db');

    await addMemory({
      category: 'lesson',
      content: 'Initial memory written to original inode before DB file rotation.',
      project: proj,
      force: true
    });

    const inoBefore = fs.statSync(dbFile).ino;

    // Simulate external backup/restore or atomic file replacement while dbCache still holds db1 open
    fs.rmSync(dbFile, { force: true });
    try { fs.rmSync(`${dbFile}-wal`, { force: true }); } catch {}
    try { fs.rmSync(`${dbFile}-shm`, { force: true }); } catch {}

    // Re-request DB: getProjectDb must detect missing/changed inode, close stale FD, and initialize fresh DB
    const db2 = await getProjectDb(proj);
    assert.notEqual(db2, db1, 'getProjectDb must replace cached DatabaseSync handle when underlying file was unlinked/rotated');
    assert.ok(fs.existsSync(dbFile), 'Re-initialized SQLite file must exist on disk');

    const memRes = await addMemory({
      category: 'decision',
      content: 'Durable decision written after automatic inode self-healing.',
      project: proj,
      force: true
    });
    assert.ok(memRes.id);

    // Backdate created_at & updated_at to 45 days ago to simulate aged active memory
    db2.prepare(
      `UPDATE ide_agent_memory
       SET created_at = datetime('now', '-45 days'),
           updated_at = datetime('now', '-45 days'),
           last_accessed_at = NULL
       WHERE id = ?`
    ).run(memRes.id);

    const staleBefore = await getStaleMemories({ project: proj, days: 30 });
    assert.equal(staleBefore.length, 1, 'Backdated 45-day memory must appear in 30-day decay candidates');

    // Confirm/touch memory without rewriting content or re-embedding
    const touched = await touchMemory({ id: memRes.id, project: proj });
    assert.equal(touched.touched, true);

    const staleAfter = await getStaleMemories({ project: proj, days: 30 });
    assert.equal(staleAfter.length, 0, 'touchMemory must refresh last_accessed_at and clear 30-day decay flag');
    void inoBefore;
  });

  await t.test('5. Wave 2C nudge regressions: 50K+ diff, blocker>invariant>bug ranking, hook alias, embedding_blob, non-enum feedback & rule_id namespacing', async () => {
    const { recordNudgeFeedback } = await import('../src/proactive-engine.js');
    const { encodeEmbeddingBlob } = await import('../src/sqlite-engine.js');
    const proj = makeTestProject('wave2c');
    const db = await getProjectDb(proj);

    // 5a. S3A-15: Non-enum feedback rejected cleanly
    await assert.rejects(
      () => recordNudgeFeedback({ rule_id: '1', feedback: 'bogus_value', project: proj }),
      /Invalid feedback/
    );

    // 5b. S3A-01: 50K+ multi-file diff still detects Lego violation past 50,000 chars
    const paddingLines = Array.from({ length: 1200 }, (_, i) => `+export const pad${i} = '${'x'.repeat(40)}';`).join('\n');
    const hugeDiff = [
      'diff --git a/src/padding.js b/src/padding.js',
      '--- a/src/padding.js',
      '+++ b/src/padding.js',
      '@@ -0,0 +1,1200 @@',
      paddingLines,
      'diff --git a/src/late-db.js b/src/late-db.js',
      '--- /dev/null',
      '+++ b/src/late-db.js',
      '@@ -0,0 +1,2 @@',
      "+import pg from 'pg';",
      '+export const latePool = new pg.Pool();'
    ].join('\n');
    assert.ok(hugeDiff.length > 52_000);
    const hugeRes = await handleProactiveNudge({
      trigger: 'pre_commit',
      project: proj,
      code: hugeDiff
    });
    assert.match(hugeRes.content[0].text, /INV-LEGO-DB/);
    assert.match(hugeRes.content[0].text, /src\/late-db\.js/);

    // 5c. C3-02: Blocker and invariant rules rank ahead of older bug rows on hub file
    const hubFile = 'src/hub-router.js';
    const b1 = db.prepare(`INSERT INTO ide_agent_memory (category, content, status, provenance) VALUES ('bug', ?, 'ACTIVE', ?)`).run(
      'Older bug #1 on hub router', JSON.stringify({ file: hubFile })
    ).lastInsertRowid;
    const b2 = db.prepare(`INSERT INTO ide_agent_memory (category, content, status, provenance) VALUES ('bug', ?, 'ACTIVE', ?)`).run(
      'Older bug #2 on hub router', JSON.stringify({ file: hubFile })
    ).lastInsertRowid;
    const b3 = db.prepare(`INSERT INTO ide_agent_memory (category, content, status, provenance) VALUES ('bug', ?, 'ACTIVE', ?)`).run(
      'Older bug #3 on hub router', JSON.stringify({ file: hubFile })
    ).lastInsertRowid;
    const invId = db.prepare(`INSERT INTO ide_agent_memory (category, content, status, provenance) VALUES ('invariant', ?, 'ACTIVE', ?)`).run(
      'Critical invariant on hub router', JSON.stringify({ file: hubFile })
    ).lastInsertRowid;
    const blkId = db.prepare(`INSERT INTO ide_agent_memory (category, content, status, provenance) VALUES ('blocker', ?, 'ACTIVE', ?)`).run(
      'Active blocker on hub router', JSON.stringify({ file: hubFile })
    ).lastInsertRowid;

    const rankedRes = await handleProactiveNudge({
      trigger: 'pre_commit',
      project: proj,
      file_path: hubFile,
      code: 'export function route() { return true; }'
    });
    const rankedText = rankedRes.content[0].text;
    assert.match(rankedText, new RegExp(`Rule #${blkId}\\b.*\\[blocker\\]`));
    assert.match(rankedText, new RegExp(`Rule #${invId}\\b.*\\[invariant\\]`));
    assert.ok(rankedText.indexOf(`Rule #${blkId}`) < rankedText.indexOf(`Rule #${invId}`));
    void b1; void b2; void b3;

    // 5d. S3A-19 / C1-03: hook: 'pre_edit' alias is honored when trigger is omitted
    db.prepare(`INSERT INTO ide_agent_nuggets (key, project, value, kind) VALUES ('cochange:hook-test', ?, 'when: openapi/** | require: docs/changelog.md | Sync docs', 'project')`).run(proj);
    const openApiDiff = [
      'diff --git a/openapi/v1.yaml b/openapi/v1.yaml',
      '--- /dev/null',
      '+++ b/openapi/v1.yaml',
      '@@ -0,0 +1,1 @@',
      '+openapi: 3.1.0'
    ].join('\n');
    const hookPreEdit = await handleProactiveNudge({
      hook: 'pre_edit',
      project: proj,
      code: openApiDiff
    });
    assert.equal(hookPreEdit.content[0].text, 'NO_NUDGES_REQUIRED', 'hook: pre_edit must suppress co-change violations');

    // S3A-21: single-file pre_commit with file_path evaluates co-change rules
    const singleFilePreCommit = await handleProactiveNudge({
      trigger: 'pre_commit',
      project: proj,
      file_path: 'openapi/v1.yaml',
      code: 'openapi: 3.1.0'
    });
    assert.match(singleFilePreCommit.content[0].text, /cochange:hook-test/);

    // 5e. S3A-12: Blob-only embedding_blob scoring without embedding JSON text
    const vecProj = makeTestProject('blobonly');
    const vecDb = await getProjectDb(vecProj);
    const unitVec = Array.from({ length: 1024 }, (_, i) => (i % 2 === 0 ? 1 : -1) / Math.sqrt(1024));
    const blob = encodeEmbeddingBlob(unitVec);
    const blobId = vecDb.prepare(
      `INSERT INTO ide_agent_memory (category, content, status, embedding, embedding_blob) VALUES ('invariant', 'Strict semantic-only rule without lexical tokens', 'ACTIVE', NULL, ?)`
    ).run(blob).lastInsertRowid;

    const blobNudge = await handleProactiveNudge({
      trigger: 'pre_commit',
      project: vecProj,
      code: 'unrelated xyz tokens',
      _embedding: unitVec
    });
    assert.match(blobNudge.content[0].text, new RegExp(`Rule #${blobId}\\b`));
  });

  await t.test('6. R01-L1 regressions: shared-DB isolation, failed commit idempotency, blame cochange exclusion, live drift heal & suppressed Lego cap', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r01-l1-proactive-'));
    const prevSqlite = process.env.SQLITE_PATH;
    const prevHomelab = process.env.HOMELAB_PATH;
    try {
      process.env.SQLITE_PATH = path.join(tmpRoot, 'shared.db');
      process.env.HOMELAB_PATH = tmpRoot;
      const projA = 'proj_alpha_r01';
      const projB = 'proj_beta_r01';
      const dirA = path.join(tmpRoot, 'projects', projA);
      const dirB = path.join(tmpRoot, 'projects', projB);
      fs.mkdirSync(path.join(dirA, 'src'), { recursive: true });
      fs.mkdirSync(path.join(dirB, 'src'), { recursive: true });
      const { execFileSync } = await import('node:child_process');
      execFileSync('git', ['init'], { cwd: dirA, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dirA, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dirA, stdio: 'ignore' });
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: dirA, stdio: 'ignore' });
      const trackedFile = path.join(dirA, 'src', 'app.js');
      fs.writeFileSync(trackedFile, 'export const threshold = 42;\n', 'utf8');
      execFileSync('git', ['add', '.'], { cwd: dirA, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init threshold rule'], { cwd: dirA, stdio: 'ignore' });
      const commitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dirA, encoding: 'utf8' }).trim();

      const sharedDb = await getProjectDb(projA);
      // #1: Project B owns invariant + nugget matching Project A's edit
      sharedDb.prepare(
        `INSERT INTO ide_agent_memory (project, category, content, status, provenance) VALUES (?, 'invariant', 'BETA_SECRET_INVARIANT threshold check', 'ACTIVE', ?)`
      ).run(projB, JSON.stringify({ file: 'src/app.js', start_line: 1, end_line: 1, commit: commitSha }));
      sharedDb.prepare(
        `INSERT INTO ide_agent_nuggets (project, key, value, kind) VALUES (?, 'beta_secret_key', 'threshold BETA_SECRET_NUGGET', 'project')`
      ).run(projB);
      sharedDb.prepare(
        `INSERT INTO ide_agent_nuggets (project, key, value, kind) VALUES (?, 'cochange:beta-doc', 'when: src/** | require: docs/beta.md', 'project')`
      ).run(projB);

      const isolatedAudit = await handleProactiveNudge({
        trigger: 'pre_commit',
        project: projA,
        file_path: 'src/app.js',
        code: 'export const threshold = 99;'
      });
      const isolatedText = isolatedAudit.content[0].text;
      assert.doesNotMatch(isolatedText, /BETA_SECRET_INVARIANT/);
      assert.doesNotMatch(isolatedText, /BETA_SECRET_NUGGET/);
      assert.doesNotMatch(isolatedText, /cochange:beta-doc/);

      // #9: Failed SQLite COMMIT must NOT cache idempotency key as a successful replay
      const { recordNudgeFeedback } = await import('../src/proactive-engine.js');
      let failOnce = true;
      const fakeDb = {
        exec(sql) {
          if (sql === 'COMMIT' && failOnce) {
            failOnce = false;
            throw new Error('simulated commit disk error');
          }
        },
        prepare() {
          return {
            get: () => null,
            run: () => ({ changes: 1 })
          };
        }
      };
      const failedFb = await recordNudgeFeedback({
        project: projA,
        rule_id: 'mem:999',
        feedback: 'false_positive',
        idempotency_key: 'idem-commit-fail-test',
        getDbFn: async () => fakeDb
      });
      assert.equal(failedFb.isError, true);
      const retryFb = await recordNudgeFeedback({
        project: projA,
        rule_id: 'mem:999',
        feedback: 'false_positive',
        idempotency_key: 'idem-commit-fail-test',
        getDbFn: async () => fakeDb
      });
      assert.equal(retryFb.isError, undefined);
      assert.doesNotMatch(retryFb.content[0].text, /idempotent replay/i);

      // #10: Blame must NOT reintroduce skipped (pre_edit) or satisfied (pre_commit) co-change rules
      const coChangeMemId = sharedDb.prepare(
        `INSERT INTO ide_agent_memory (project, category, content, status, provenance) VALUES (?, 'invariant', 'COCHANGE_RULE_ALPHA --when src/** --require docs/api.md', 'ACTIVE', ?)`
      ).run(projA, JSON.stringify({ file: 'src/app.js', start_line: 1, end_line: 1, commit: commitSha })).lastInsertRowid;
      const preEditDiff = [
        'diff --git a/src/app.js b/src/app.js',
        '--- a/src/app.js',
        '+++ b/src/app.js',
        '@@ -1 +1 @@',
        '-export const threshold = 42;',
        '+export const threshold = 43;'
      ].join('\n');
      const preEditRes = await handleProactiveNudge({
        trigger: 'pre_edit',
        project: projA,
        code: preEditDiff
      });
      assert.doesNotMatch(preEditRes.content[0].text, /COCHANGE_RULE_ALPHA/);

      const satisfiedDiff = [
        preEditDiff,
        'diff --git a/docs/api.md b/docs/api.md',
        '--- a/docs/api.md',
        '+++ b/docs/api.md',
        '@@ -1 +1 @@',
        '-old',
        '+new'
      ].join('\n');
      const satisfiedRes = await handleProactiveNudge({
        trigger: 'pre_commit',
        project: projA,
        code: satisfiedDiff
      });
      assert.doesNotMatch(satisfiedRes.content[0].text, /COCHANGE_RULE_ALPHA/);
      assert.doesNotMatch(satisfiedRes.content[0].text, new RegExp(`Rule #${coChangeMemId}\\b`));

      // #12: Blame-selected drifted memory self-heals when anchored line is restored on disk
      const driftedId = sharedDb.prepare(
        `INSERT INTO ide_agent_memory (project, category, content, status, provenance) VALUES (?, 'invariant', 'HEAL_BLAME_RULE keep threshold at 42', 'ACTIVE', ?)`
      ).run(
        projA,
        JSON.stringify({
          file: 'src/app.js',
          start_line: 1,
          end_line: 1,
          quoted_sentence: 'export const threshold = 42;',
          commit: commitSha,
          is_drifted: true,
          drift_reason: 'span_changed'
        })
      ).lastInsertRowid;
      const healRes = await handleProactiveNudge({
        trigger: 'pre_commit',
        project: projA,
        code: preEditDiff
      });
      const healText = healRes.content[0].text;
      assert.match(healText, new RegExp(`Rule #${driftedId}\\b`));
      assert.doesNotMatch(healText, /\[DRIFTED:/);

      // #16: Suppressing INV-LEGO-MCP and INV-LEGO-SSE still surfaces INV-LEGO-DB
      await recordNudgeFeedback({ project: projA, rule_id: 'lego:INV-LEGO-MCP', feedback: 'false_positive' });
      await recordNudgeFeedback({ project: projA, rule_id: 'lego:INV-LEGO-MCP', feedback: 'false_positive' });
      await recordNudgeFeedback({ project: projA, rule_id: 'lego:INV-LEGO-SSE', feedback: 'false_positive' });
      await recordNudgeFeedback({ project: projA, rule_id: 'lego:INV-LEGO-SSE', feedback: 'false_positive' });
      const legoRes = await handleProactiveNudge({
        trigger: 'pre_commit',
        project: projA,
        file_path: 'src/server.js',
        code: [
          "import { Server } from '@modelcontextprotocol/sdk/server/index.js';",
          "import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';",
          "import pg from 'pg';",
          'const s = new Server({ name: "x", version: "1" });',
          'const t = new StdioServerTransport();',
          "res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });",
          'const p = new pg.Pool();'
        ].join('\n')
      });
      const legoText = legoRes.content[0].text;
      assert.match(legoText, /INV-LEGO-DB/);
      assert.doesNotMatch(legoText, /INV-LEGO-MCP/);
      assert.doesNotMatch(legoText, /INV-LEGO-SSE/);
    } finally {
      closeAllDatabases();
      if (prevSqlite === undefined) delete process.env.SQLITE_PATH;
      else process.env.SQLITE_PATH = prevSqlite;
      if (prevHomelab === undefined) delete process.env.HOMELAB_PATH;
      else process.env.HOMELAB_PATH = prevHomelab;
      try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
    }
  });

  await t.test('7. R02-L1 regressions: project-over-global nugget winners & external SQLite tx feedback rollback', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r02-l1-phase1-'));
    const prevSqlite = process.env.SQLITE_PATH;
    const prevHomelab = process.env.HOMELAB_PATH;
    const dbPath = path.join(tmpRoot, 'shared.db');
    try {
      process.env.SQLITE_PATH = dbPath;
      process.env.HOMELAB_PATH = tmpRoot;
      const projA = 'r02_shared_proj_a';
      const repoA = path.join(tmpRoot, 'projects', projA);
      fs.mkdirSync(path.join(repoA, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoA, 'src', 'app.js'), 'export const v = 1;\n');

      const db = await getProjectDb(projA);
      // Astra #2: Global cochange:docs requires docs/global.md, project override requires docs/local.md
      db.prepare(
        `INSERT INTO ide_agent_nuggets (project, key, value, kind, updated_at) VALUES (NULL, 'cochange:docs', 'when: src/** | require: docs/global.md', 'global', '2026-01-01T00:00:00Z')`
      ).run();
      db.prepare(
        `INSERT INTO ide_agent_nuggets (project, key, value, kind, updated_at) VALUES (?, 'cochange:docs', 'when: src/** | require: docs/local.md', 'project', '2026-01-02T00:00:00Z')`
      ).run(projA);

      // Ordinary same-key nugget: project value must win without duplicate global finding
      db.prepare(
        `INSERT INTO ide_agent_nuggets (project, key, value, kind, updated_at) VALUES (NULL, 'retry-policy', 'GLOBAL_RETRY_VALUE_R02 backoff 5s', 'global', '2026-01-01T00:00:00Z')`
      ).run();
      db.prepare(
        `INSERT INTO ide_agent_nuggets (project, key, value, kind, updated_at) VALUES (?, 'retry-policy', 'PROJECT_RETRY_VALUE_R02 backoff 100ms', 'project', '2026-01-02T00:00:00Z')`
      ).run(projA);

      const satisfiedDiff = [
        'diff --git a/src/app.js b/src/app.js',
        '--- a/src/app.js',
        '+++ b/src/app.js',
        '@@ -1 +1 @@',
        '-export const v = 1;',
        '+export const v = 2;',
        'diff --git a/docs/local.md b/docs/local.md',
        '--- a/docs/local.md',
        '+++ b/docs/local.md',
        '@@ -1 +1 @@',
        '-old',
        '+new'
      ].join('\n');
      const coRes = await handleProactiveNudge({
        trigger: 'pre_commit',
        project: projA,
        code: satisfiedDiff
      });
      const coText = coRes?.content?.[0]?.text || '';
      assert.doesNotMatch(coText, /docs\/global\.md/, 'Project cochange:docs override must supersede global rule');

      const ordRes = await handleProactiveNudge({
        trigger: 'pre_commit',
        project: projA,
        code: 'const retry = "retry-policy backoff";'
      });
      const ordText = ordRes?.content?.[0]?.text || '';
      assert.match(ordText, /PROJECT_RETRY_VALUE_R02/);
      assert.doesNotMatch(ordText, /GLOBAL_RETRY_VALUE_R02/);

      // Astra #6: Feedback recorded inside an external SQLite tx that rolls back must NOT poison idempotency cache
      const { recordNudgeFeedback } = await import('../src/proactive-engine.js');
      const idemKey = 'idem-outer-tx-rollback-r02';
      db.exec('BEGIN IMMEDIATE');
      const inTxRes = await recordNudgeFeedback({
        project: projA,
        rule_id: 'mem:777',
        feedback: 'false_positive',
        idempotency_key: idemKey,
        getDbFn: async () => db
      });
      assert.equal(inTxRes.isError, undefined);
      db.exec('ROLLBACK');

      const countAfterRollback = db.prepare(
        `SELECT COUNT(*) AS cnt FROM auditor_feedback WHERE project = ? AND rule_id = 'mem:777'`
      ).get(projA).cnt;
      assert.equal(countAfterRollback, 0);

      const retryRes = await recordNudgeFeedback({
        project: projA,
        rule_id: 'mem:777',
        feedback: 'false_positive',
        idempotency_key: idemKey,
        getDbFn: async () => db
      });
      assert.equal(retryRes.isError, undefined);
      assert.doesNotMatch(retryRes.content[0].text, /idempotent replay/i);
      const countAfterRetry = db.prepare(
        `SELECT COUNT(*) AS cnt FROM auditor_feedback WHERE project = ? AND rule_id = 'mem:777'`
      ).get(projA).cnt;
      assert.equal(countAfterRetry, 1, 'Retry after outer transaction rollback must persist feedback');

      // R03 Astra #2: Transactional idempotency deduplicates retries BOTH inside and after COMMIT of external tx
      const commitKey = 'idem-outer-tx-commit-r03';
      db.exec('BEGIN IMMEDIATE');
      const commitFirst = await recordNudgeFeedback({
        project: projA,
        rule_id: 'mem:888',
        feedback: 'false_positive',
        idempotency_key: commitKey,
        getDbFn: async () => db
      });
      assert.equal(commitFirst.isError, undefined);
      assert.doesNotMatch(commitFirst.content[0].text, /idempotent replay/i);

      const commitInTxRetry = await recordNudgeFeedback({
        project: projA,
        rule_id: 'mem:888',
        feedback: 'false_positive',
        idempotency_key: commitKey,
        getDbFn: async () => db
      });
      assert.equal(commitInTxRetry.isError, undefined);
      assert.match(commitInTxRetry.content[0].text, /idempotent replay/i);
      db.exec('COMMIT');

      const commitPostRetry = await recordNudgeFeedback({
        project: projA,
        rule_id: 'mem:888',
        feedback: 'false_positive',
        idempotency_key: commitKey,
        getDbFn: async () => db
      });
      assert.equal(commitPostRetry.isError, undefined);
      assert.match(commitPostRetry.content[0].text, /idempotent replay/i);

      const committedWeights = db.prepare(
        `SELECT weight FROM auditor_feedback WHERE project = ? AND rule_id = 'mem:888' ORDER BY id ASC`
      ).all(projA).map((r) => r.weight);
      assert.deepEqual(committedWeights, [0.4], 'Committed external tx must persist idempotency and deduplicate retries');
    } finally {
      closeAllDatabases();
      if (prevSqlite === undefined) delete process.env.SQLITE_PATH;
      else process.env.SQLITE_PATH = prevSqlite;
      if (prevHomelab === undefined) delete process.env.HOMELAB_PATH;
      else process.env.HOMELAB_PATH = prevHomelab;
      try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
    }
  });

  t.after(async () => {
    closeAllDatabases();
    for (const proj of createdProjects) {
      try {
        fs.rmSync(path.join(os.homedir(), '.krusch-context', 'projects', proj), { recursive: true, force: true });
      } catch {}
    }
    try {
      await pool.end();
    } catch {}
  });
});
