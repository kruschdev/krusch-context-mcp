import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  CORE_TOOLS,
  CORE_TOOL_DEFINITIONS,
  VERSION,
  dispatchContextTool
} from '../src/index.js';
import { getProjectDb, closeAllDatabases } from '../src/sqlite-engine.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

describe('Tool Contract & Invariant Suite', () => {
  it('Public tool surface must contain strictly the 5 canonical verbs', () => {
    assert.equal(CORE_TOOLS.size, 5, `Expected exactly 5 tools in Set, got ${CORE_TOOLS.size}`);
    assert.equal(CORE_TOOL_DEFINITIONS.length, 5, `Expected exactly 5 tool schemas, got ${CORE_TOOL_DEFINITIONS.length}`);

    const expectedVerbs = new Set([
      'krusch_context_retrieve',
      'krusch_context_remember',
      'krusch_context_revise',
      'krusch_context_nudge',
      'krusch_context_health'
    ]);

    assert.deepEqual([...CORE_TOOLS].sort(), [...expectedVerbs].sort());

    // Verify schema names match Set members and compact JSON budget stays under 4,500 bytes
    const defNames = new Set(CORE_TOOL_DEFINITIONS.map(d => d.name));
    for (const tool of CORE_TOOLS) {
      assert.ok(defNames.has(tool), `Core tool '${tool}' is missing a schema definition`);
    }
    const wireSchemaBytes = JSON.stringify({ tools: CORE_TOOL_DEFINITIONS }).length;
    assert.ok(
      wireSchemaBytes <= 4500,
      `Full tools/list wire JSON including annotations (${wireSchemaBytes} B) exceeded 4,500 B budget`
    );
  });

  it('Zero companion extensions or legacy engine modules are embedded', () => {
    const forbiddenSrcFiles = [
      'extensions',
      'git-engine.js',
      'ast-chunker.js',
      'skills-engine.js',
      'session-engine.js',
      'think-engine.js',
      'polygres-cloud.js',
      'v2-engine.js'
    ];

    for (const f of forbiddenSrcFiles) {
      const p = path.join(ROOT_DIR, 'src', f);
      assert.ok(!fs.existsSync(p), `Forbidden legacy module/directory '${f}' must not exist in src/`);
    }
  });

  it('Version consistency across package.json, code, and changelog', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf-8'));
    assert.equal(pkg.version, VERSION, `package.json version (${pkg.version}) must match src/index.js VERSION (${VERSION})`);

    const serverManifest = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'server.json'), 'utf-8'));
    assert.equal(serverManifest.version, VERSION, `server.json version (${serverManifest.version}) must match VERSION (${VERSION})`);
    assert.equal(
      serverManifest.packages?.[0]?.version,
      VERSION,
      `server.json packages[0].version (${serverManifest.packages?.[0]?.version}) must match VERSION (${VERSION})`
    );

    const changelog = fs.readFileSync(path.join(ROOT_DIR, 'CHANGELOG.md'), 'utf-8');
    assert.ok(changelog.includes(`## [${VERSION}]`), `CHANGELOG.md must contain heading for ## [${VERSION}]`);
  });

  it('README and TOOL_REFERENCE advertise exactly the 5 canonical verbs', () => {
    const readme = fs.readFileSync(path.join(ROOT_DIR, 'README.md'), 'utf-8');
    const toolRef = fs.readFileSync(path.join(ROOT_DIR, 'docs', 'TOOL_REFERENCE.md'), 'utf-8');

    for (const verb of CORE_TOOLS) {
      assert.ok(readme.includes(verb), `README.md must mention canonical verb: ${verb}`);
      assert.ok(toolRef.includes(verb), `docs/TOOL_REFERENCE.md must document canonical verb: ${verb}`);
    }
  });

  it('Live active documentation must not contain stale tool-count claims', () => {
    const liveDocs = [
      path.join(ROOT_DIR, 'README.md'),
      path.join(ROOT_DIR, 'docs', 'TOOL_REFERENCE.md'),
      path.join(ROOT_DIR, 'docs', 'SETUP.md'),
      path.join(ROOT_DIR, 'docs', 'ARCHITECTURE.md'),
      path.join(ROOT_DIR, 'docs', 'EPISODIC_MEMORY.md'),
      path.join(ROOT_DIR, '.env.example')
    ];

    const forbiddenPatterns = [
      { pattern: /64\s+tools/i, label: 'stale 64 tools claim' },
      { pattern: /68\s+tools/i, label: 'stale 68 tools claim' },
      { pattern: /61\s+tools/i, label: 'stale 61 tools claim' },
      { pattern: /37\s+tools/i, label: 'stale 37 tools claim' },
      { pattern: /26\s+tools/i, label: 'stale 26 tools claim' },
      { pattern: /13\s+core\s+tools/i, label: 'stale 13 core tools claim' },
      { pattern: /13\s+tools/i, label: 'stale 13 tools claim' },
      { pattern: /--profile=/i, label: 'profile flag claim' },
      { pattern: /file:\/\/\/home\/krusch/i, label: 'leaked homelab file:/// link' }
    ];

    for (const filePath of liveDocs) {
      if (!fs.existsSync(filePath)) continue;
      const content = fs.readFileSync(filePath, 'utf-8');
      for (const { pattern, label } of forbiddenPatterns) {
        assert.ok(!pattern.test(content), `File ${path.relative(ROOT_DIR, filePath)} contains forbidden pattern: ${label}`);
      }
    }
  });

  it('Agent templates exist and enforce the 5-verb protocol', () => {
    const templates = [
      path.join(ROOT_DIR, 'templates', 'AGENTS.md'),
      path.join(ROOT_DIR, 'templates', '.cursorrules'),
      path.join(ROOT_DIR, 'templates', 'CLAUDE.md')
    ];

    for (const templatePath of templates) {
      assert.ok(fs.existsSync(templatePath), `Template must exist: ${templatePath}`);
      const content = fs.readFileSync(templatePath, 'utf-8');
      assert.ok(content.includes('retrieve'), `${path.basename(templatePath)} must include retrieve`);
      assert.ok(content.includes('remember'), `${path.basename(templatePath)} must include remember`);
      assert.ok(content.includes('revise'), `${path.basename(templatePath)} must include revise`);
      assert.ok(content.includes('nudge'), `${path.basename(templatePath)} must include nudge`);
      assert.ok(!content.includes('bge-m3'), `${path.basename(templatePath)} must not reference bge-m3`);
    }
  });

  it('CLI default configuration specifies snowflake-arctic-embed2 and zero bge-m3 references', () => {
    const cliContent = fs.readFileSync(path.join(ROOT_DIR, 'bin', 'cli.js'), 'utf-8');
    assert.ok(cliContent.includes("snowflake-arctic-embed2"), 'bin/cli.js must default to snowflake-arctic-embed2');
    assert.ok(!cliContent.includes("bge-m3"), 'bin/cli.js must not reference bge-m3');
  });

  it('Importing src/index.js does not register process-wide signal or uncaughtException listeners', () => {
    const indexUrl = pathToFileURL(path.join(ROOT_DIR, 'src', 'index.js')).href;
    const probe = `
      const before = {
        SIGINT: process.listenerCount('SIGINT'),
        SIGTERM: process.listenerCount('SIGTERM'),
        uncaughtException: process.listenerCount('uncaughtException'),
        unhandledRejection: process.listenerCount('unhandledRejection'),
      };
      await import(${JSON.stringify(indexUrl)});
      const after = {
        SIGINT: process.listenerCount('SIGINT'),
        SIGTERM: process.listenerCount('SIGTERM'),
        uncaughtException: process.listenerCount('uncaughtException'),
        unhandledRejection: process.listenerCount('unhandledRejection'),
      };
      console.log(JSON.stringify({ before, after }));
    `;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
      cwd: ROOT_DIR,
      env: { ...process.env, MOCK_EMBEDDINGS: '1' },
      encoding: 'utf8',
      timeout: 15000
    });
    const { before, after: afterCounts } = JSON.parse(out.trim().split('\n').pop());
    assert.deepEqual(afterCounts, before, 'Importing src/index.js must not hijack process signals or error handlers');
  });

  it('dispatchContextTool enforces strict boundary validation and strips internal underscore args', async () => {
    const testProject = `test_boundary_${process.pid}_${Date.now()}`;
    const testProjectDir = path.join(os.homedir(), '.krusch-context', 'projects', testProject);

    try {
      // Empty / whitespace nugget key rejected
      await assert.rejects(
        () => dispatchContextTool('krusch_context_remember', { content: 'abc', key: '', project: testProject }),
        /Invalid 'key'/
      );
      await assert.rejects(
        () => dispatchContextTool('krusch_context_remember', { content: 'abc', key: '   ', project: testProject }),
        /Invalid 'key'/
      );

      // String booleans rejected
      await assert.rejects(
        () => dispatchContextTool('krusch_context_remember', { content: 'abc', force: 'false', project: testProject }),
        /Invalid 'force'/
      );
      await assert.rejects(
        () => dispatchContextTool('krusch_context_retrieve', { query: '*', include_state: 'false', project: testProject }),
        /Invalid 'include_state'/
      );
      await assert.rejects(
        () => dispatchContextTool('krusch_context_retrieve', { query: '*', include_superseded: 'true', project: testProject }),
        /Invalid 'include_superseded'/
      );

      // Invalid category / tags / mode / feedback / hook enums rejected
      await assert.rejects(
        () => dispatchContextTool('krusch_context_remember', { content: 'abc', category: 'bogus', project: testProject }),
        /Invalid 'category'/
      );
      await assert.rejects(
        () => dispatchContextTool('krusch_context_remember', { content: 'abc', tags: 'not-an-array', project: testProject }),
        /Invalid 'tags'/
      );
      await assert.rejects(
        () => dispatchContextTool('krusch_context_retrieve', { query: '*', mode: 'bogus', project: testProject }),
        /Invalid 'mode'/
      );
      await assert.rejects(
        () => dispatchContextTool('krusch_context_nudge', { action: 'feedback', rule_id: '1', feedback: 'meh', project: testProject }),
        /Invalid 'feedback'/
      );
      await assert.rejects(
        () => dispatchContextTool('krusch_context_nudge', { hook: 'pre-commit', code: 'x', project: testProject }),
        /Invalid 'hook'/
      );

      // Governance validation rejects non-boolean flags and non-string manifest hashes
      await assert.rejects(
        () => dispatchContextTool('krusch_context_retrieve', { query: '*', governance: { require_anchored: 'true' }, project: testProject }),
        /governance\.require_anchored/
      );
      await assert.rejects(
        () => dispatchContextTool('krusch_context_retrieve', { query: '*', governance: { expected_manifest_hash: { bad: true } }, project: testProject }),
        /governance\.expected_manifest_hash/
      );

      // Falsy target_id: 0 must NOT fall back to id: 5 (uses ?? not ||)
      await assert.rejects(
        () => dispatchContextTool('krusch_context_revise', { action: 'invalidate', target_id: 0, id: 5, reason: 'obsolete', project: testProject }),
        /Invalid 'target_id'/
      );
      await assert.rejects(
        () => dispatchContextTool('krusch_context_revise', { action: 'supersede', target_id: -3, content: 'new', project: testProject }),
        /Invalid 'target_id'/
      );
      await assert.rejects(
        () => dispatchContextTool('krusch_context_revise', { action: 'supersede', target_id: 1.5, content: 'new', project: testProject }),
        /Invalid 'target_id'/
      );

      // R03 Astra L2 #6: krusch_context_retrieve validates explicit project / active_project verbatim
      await assert.rejects(
        () => dispatchContextTool('krusch_context_retrieve', { query: '*', project: 'alpha ' }),
        /Invalid project identifier/
      );
      await assert.rejects(
        () => dispatchContextTool('krusch_context_retrieve', { query: '*', active_project: ' alpha' }),
        /Invalid project identifier/
      );
      await assert.rejects(
        () => dispatchContextTool('krusch_context_retrieve', { query: '*', project: '../escape' }),
        /Invalid project identifier/
      );
      await assert.rejects(
        () => dispatchContextTool('krusch_context_retrieve', { query: '*', active_project: 123 }),
        /Invalid 'active_project'/
      );

      // Valid hook alias normalization is trigger-sensitive (pre_edit skips co-change; pre_commit enforces it)
      await dispatchContextTool('krusch_context_remember', {
        key: 'cochange:contract-openapi',
        content: 'when: openapi/** | require: docs/changelog.md | Update changelog for OpenAPI edits',
        project: testProject
      });
      const openApiDiff = [
        'diff --git a/openapi/orders.yaml b/openapi/orders.yaml',
        '--- /dev/null',
        '+++ b/openapi/orders.yaml',
        '@@ -0,0 +1,2 @@',
        '+openapi: 3.1.0'
      ].join('\n');
      const preEditHookRes = await dispatchContextTool('krusch_context_nudge', { hook: 'pre_edit', code: openApiDiff, project: testProject });
      assert.equal(preEditHookRes.content[0].text, 'NO_NUDGES_REQUIRED');
      const preCommitHookRes = await dispatchContextTool('krusch_context_nudge', { hook: 'pre_commit', code: openApiDiff, project: testProject });
      assert.match(preCommitHookRes.content[0].text, /cochange:contract-openapi/);
      assert.match(preCommitHookRes.content[0].text, /missing companion update in docs\/changelog\.md/);

      // Supersession bypass via remember aliases rejected
      await assert.rejects(
        () => dispatchContextTool('krusch_context_remember', { content: 'replacement', supersedes_id: 5, project: testProject }),
        /supersedes_id/
      );
      await assert.rejects(
        () => dispatchContextTool('krusch_context_add_memory', { content: 'replacement', supersedes_id: 5, project: testProject }),
        /supersedes_id/
      );

      // Non-string code/file_path rejected on canonical & legacy nudge
      await assert.rejects(
        () => dispatchContextTool('krusch_context_nudge', { trigger: 'pre_commit', code: ['new pg.Pool()'], project: testProject }),
        /Invalid 'code'/
      );
      await assert.rejects(
        () => dispatchContextTool('krusch_context_nudge', { trigger: 'pre_commit', file_path: { bad: true }, code: '', project: testProject }),
        /Invalid 'file_path'/
      );
      await assert.rejects(
        () => dispatchContextTool('krusch_context_proactive_nudge', { action: 'typo', code: '', project: testProject }),
        /Invalid 'action'/
      );
      await assert.rejects(
        () => dispatchContextTool('krusch_context_proactive_nudge', { trigger: 'pre_commit', code: ['x'], project: testProject }),
        /Invalid 'code'/
      );

      // Legacy search_memory enforces boolean include_superseded & legacy nugget_remember rejects whitespace value
      await assert.rejects(
        () => dispatchContextTool('krusch_context_search_memory', { query: '*', include_superseded: 'false', project: testProject }),
        /Invalid 'include_superseded'/
      );
      await assert.rejects(
        () => dispatchContextTool('krusch_context_nugget_remember', { key: 'k', value: '   ', project: testProject }),
        /Invalid 'value'/
      );

      // Provenance string fields validated on ingestion
      await assert.rejects(
        () => dispatchContextTool('krusch_context_remember', { content: 'rule', provenance: { quoted_sentence: 42 }, project: testProject }),
        /provenance\.quoted_sentence/
      );
      await assert.rejects(
        () => dispatchContextTool('krusch_context_remember', { content: 'rule', provenance: { file: 123 }, project: testProject }),
        /provenance\.file/
      );
      await assert.rejects(
        () => dispatchContextTool('krusch_context_remember', { content: 'rule', provenance: { locator: ['L1'] }, project: testProject }),
        /provenance\.locator/
      );

      // Raw destructive delete is disabled with actionable guidance
      const delRes = await dispatchContextTool('krusch_context_delete_memory', { id: 1, project: testProject });
      assert.equal(delRes.isError, true);
      assert.ok(delRes.content[0].text.includes('krusch_context_revise'));

      // Internal _embedding is stripped before forwarding to addMemory
      const poisonedVec = new Array(1024).fill(0.424242);
      const saved = await dispatchContextTool('krusch_context_remember', {
        content: 'Unique boundary test memory for embedding strip verification',
        category: 'decision',
        project: testProject,
        force: true,
        _embedding: poisonedVec
      });
      assert.ok(saved.id, 'Expected saved memory id');
      const db = await getProjectDb(testProject);
      const row = db.prepare('SELECT embedding FROM ide_agent_memory WHERE id = ?').get(saved.id);
      assert.ok(row, 'Expected persisted memory row to exist');
      assert.ok(row.embedding, 'Expected mock embedding to be populated on row.embedding');
      const parsed = JSON.parse(row.embedding);
      assert.equal(parsed.length, 1024, 'Expected 1024-dim embedding vector');
      assert.notEqual(parsed[0], 0.424242, 'Injected _embedding must be stripped at MCP boundary');
    } finally {
      closeAllDatabases();
      try { fs.rmSync(testProjectDir, { recursive: true, force: true }); } catch {}
    }
  });

  it('Delta Worker D3 regressions: proactive, git-alignment, and lego-boilerplate hardening', async () => {
    const { handleProactiveNudge, recordNudgeFeedback } = await import('../src/proactive-engine.js');
    const {
      extractDiffTouchedFiles,
      parseDiffOldHunks,
      compileSafeCoChangeGlob,
      normalizeRepoRelativePath,
      extractProjectCoChangeRules,
      findBlamedDiffMemories,
      scanSupersededStaleCode
    } = await import('../src/git-alignment-guard.js');
    const { detectHandRolledBoilerplate, extractAddedCodeLines } = await import('../src/lego-boilerplate-guard.js');

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-d3-'));
    const proj = `test_d3_${process.pid}_${Date.now()}`;
    const projDir = path.join(tmpRoot, 'projects', proj);
    fs.mkdirSync(path.join(projDir, 'src'), { recursive: true });
    const prevHomelab = process.env.HOMELAB_PATH;
    process.env.HOMELAB_PATH = tmpRoot;

    try {
      const db = await getProjectDb(proj);

      // 1. Concurrent idempotent feedback applies only once
      await Promise.all([
        recordNudgeFeedback({
          rule_id: 'mem:99',
          feedback: 'false_positive',
          project: proj,
          idempotency_key: 'idem-d3-race',
          getDbFn: async (p) => { await Promise.resolve(); return getProjectDb(p); }
        }),
        recordNudgeFeedback({
          rule_id: 'mem:99',
          feedback: 'false_positive',
          project: proj,
          idempotency_key: 'idem-d3-race',
          getDbFn: async (p) => { await Promise.resolve(); return getProjectDb(p); }
        })
      ]);
      const fbRows = db.prepare('SELECT weight FROM auditor_feedback WHERE project = ? AND rule_id = ?').all(proj, 'mem:99');
      assert.equal(fbRows.length, 1, 'Concurrent idempotent feedback must insert only once');
      assert.equal(fbRows[0].weight, 0.4);

      // 2. Malformed numeric provenance row does not crash nudge
      db.prepare(`
        INSERT INTO ide_agent_memory (category, content, status, provenance)
        VALUES ('invariant', 'Malformed stored rule', 'ACTIVE', ?)
      `).run(JSON.stringify({ file: 99, locator: 12, quoted_sentence: 42 }));
      const malformedSafe = await handleProactiveNudge({
        project: proj,
        trigger: 'pre_commit',
        code: 'export const ok = true;'
      });
      assert.ok(malformedSafe.content[0].text);

      // 3. Restored drifted file self-heals through nudge
      const restoredRel = 'src/restored.js';
      const restoredAbs = path.join(projDir, restoredRel);
      const quoteText = 'export const CRITICAL_FLAG = true;';
      fs.writeFileSync(restoredAbs, `${quoteText}\n`, 'utf8');
      const driftMem = db.prepare(`
        INSERT INTO ide_agent_memory (category, content, status, provenance)
        VALUES ('invariant', 'Keep CRITICAL_FLAG enabled for safety checks.', 'ACTIVE', ?)
      `).run(JSON.stringify({ file: restoredRel, quoted_sentence: quoteText, start_line: 1, end_line: 1, is_drifted: true }));
      const healedRes = await handleProactiveNudge({
        project: proj,
        trigger: 'pre_edit',
        file_path: restoredRel,
        code: quoteText
      });
      assert.doesNotMatch(healedRes.content[0].text, /DRIFTED/);
      assert.match(healedRes.content[0].text, new RegExp(`rule_id: mem:${driftMem.lastInsertRowid}`));

      // 4. Namespaced ruleKey disambiguates memory #3 vs nugget "3"
      db.prepare(`
        INSERT OR REPLACE INTO ide_agent_nuggets (key, value, kind)
        VALUES ('3', 'Always preserve deterministic sorting for widget three', 'project')
      `).run();
      const memAndNugRes = await handleProactiveNudge({
        project: proj,
        trigger: 'manual',
        code: 'deterministic sorting for widget three'
      });
      assert.match(memAndNugRes.content[0].text, /rule_id: nug:3/);

      // 5. File-only pre_commit reaches co-change evaluation & reserves suffix budget on long descriptions
      const longDesc = 'L'.repeat(600);
      db.prepare(`
        INSERT OR REPLACE INTO ide_agent_nuggets (key, value, kind)
        VALUES ('cochange:file-only-spec', ?, 'project')
      `).run(JSON.stringify({ when: ['openapi/**'], require: ['docs/changelog.md'], description: longDesc }));
      const fileOnlyRes = await handleProactiveNudge({
        project: proj,
        trigger: 'pre_commit',
        file_path: 'openapi/v1.yaml',
        code: ''
      });
      assert.match(fileOnlyRes.content[0].text, /cochange:file-only-spec/);
      assert.match(fileOnlyRes.content[0].text, /missing companion update in docs\/changelog\.md/);

      // 6. Oversized audit returns truncated: true even when 0 findings survive before cutoff
      const oversized = `${' '.repeat(262_144)}import pg from 'pg'; new pg.Pool();`;
      const truncRes = await handleProactiveNudge({
        project: proj,
        trigger: 'pre_commit',
        code: oversized
      });
      assert.equal(truncRes.truncated, true);
      assert.match(truncRes.content[0].text, /Incomplete|truncated/i);

      // 7. Forged hunk headers cannot spoof touched files, old hunks, or exempt boilerplate
      const forgedDiff = [
        '--- a/src/x.js',
        '+++ b/src/x.js',
        '@@ -1 +1,2 @@',
        '--- a/y.js',
        '+++ b/tests/x.js',
        '+new pg.Pool()',
        '@@ -9 +10 @@',
        '-old',
        '+next'
      ].join('\n');
      assert.deepEqual(extractDiffTouchedFiles(forgedDiff), ['src/x.js']);
      assert.deepEqual([...parseDiffOldHunks(forgedDiff).entries()], [['src/x.js', [[1, 1], [9, 9]]]]);
      const forgedFindings = detectHandRolledBoilerplate(forgedDiff);
      assert.equal(forgedFindings.length, 1);
      assert.equal(forgedFindings[0].id, 'INV-LEGO-DB');
      assert.equal(forgedFindings[0].provenance.file, 'src/x.js');

      // 8. Linear-time glob matcher avoids catastrophic backtracking
      const evilGlob = compileSafeCoChangeGlob(`${'*a'.repeat(8)}z`);
      assert.equal(evilGlob.valid, true);
      const t0 = performance.now();
      assert.equal(evilGlob.regex.test(`${'a'.repeat(40)}.js`), false);
      assert.ok(performance.now() - t0 < 20, 'Glob match must complete in linear time (<20ms)');

      // 9. normalizeRepoRelativePath reserves /dev/null sentinel for exact literal
      assert.equal(normalizeRepoRelativePath('/dev/null'), null);
      assert.equal(normalizeRepoRelativePath('a/dev/null'), 'a/dev/null');
      assert.equal(normalizeRepoRelativePath('a/dev/null', { stripDiffPrefix: true }), 'dev/null');

      // 10. Empty CLI co-change markers emit malformedRules diagnostic
      db.prepare(`
        INSERT INTO ide_agent_memory (category, content, status)
        VALUES ('invariant', 'Co-change rule --when "" --require ""', 'ACTIVE')
      `).run();
      const extracted = extractProjectCoChangeRules({ projectDb: db });
      assert.ok(extracted.malformedRules.length >= 1, 'Empty --when "" --require "" must report malformed rule');

      // 11. Mixed committed + uncommitted snippet does not emit fake blame citation for uncommitted line 2
      execFileSync('git', ['init'], { cwd: projDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: projDir, stdio: 'ignore' });
      const mixedFile = path.join(projDir, 'src', 'mixed.js');
      fs.writeFileSync(mixedFile, 'const lineOne = 1;\nconst lineTwo = 2;\n', 'utf8');
      const mixedSha = 'a'.repeat(40);
      db.prepare(`
        INSERT INTO ide_agent_memory (category, content, status, provenance)
        VALUES ('invariant', 'Only anchored to uncommitted line 2', 'ACTIVE', ?)
      `).run(JSON.stringify({ file: 'src/mixed.js', start_line: 2, end_line: 2 }));
      const mixedBlame = findBlamedDiffMemories('const lineOne = 1;\nconst lineTwo = 2;', {
        filePath: 'src/mixed.js',
        targetProject: proj,
        projectDb: db,
        runGit: () => `${mixedSha} 1 1 1\nsummary feat: commit line 1\n${'0'.repeat(40)} 2 2 1\n`
      });
      assert.equal(mixedBlame.some((m) => m.content.includes('uncommitted line 2')), false);

      // 12. HEAD scan resolves deleted working-tree file & replacement SHA prefix equivalence
      const deletedRel = 'src/deleted.js';
      const oldFullSha = 'b'.repeat(40);
      const replShortSha = 'b'.repeat(7);
      const supId = db.prepare(`
        INSERT INTO ide_agent_memory (category, content, status, provenance)
        VALUES ('decision', 'Old full sha decision', 'SUPERSEDED', ?)
      `).run(JSON.stringify({ file: deletedRel, commit: oldFullSha })).lastInsertRowid;
      const replId = db.prepare(`
        INSERT INTO ide_agent_memory (category, content, status, provenance)
        VALUES ('decision', 'New short sha decision', 'ACTIVE', ?)
      `).run(JSON.stringify({ commit: replShortSha })).lastInsertRowid;
      db.prepare('UPDATE ide_agent_memory SET superseded_by = ? WHERE id = ?').run(replId, supId);
      const samePrefixStale = scanSupersededStaleCode({
        targetProject: proj,
        projectDb: db,
        runGit: () => { throw new Error('Should not scan equivalent short/full SHA'); }
      });
      assert.equal(samePrefixStale.findings.length, 0);

      const distinctOldId = db.prepare(`
        INSERT INTO ide_agent_memory (category, content, status, provenance)
        VALUES ('decision', 'Deleted file superseded decision', 'SUPERSEDED', ?)
      `).run(JSON.stringify({ file: deletedRel, commit: 'c'.repeat(40) })).lastInsertRowid;
      const distinctReplId = db.prepare(`
        INSERT INTO ide_agent_memory (category, content, status, provenance)
        VALUES ('decision', 'Replacement commit', 'ACTIVE', ?)
      `).run(JSON.stringify({ commit: 'd'.repeat(40) })).lastInsertRowid;
      db.prepare('UPDATE ide_agent_memory SET superseded_by = ? WHERE id = ?').run(distinctReplId, distinctOldId);
      const deletedScan = scanSupersededStaleCode({
        targetProject: proj,
        projectDb: db,
        runGit: (args) => {
          if (args[0] === 'ls-tree') return `100644 blob ${'e'.repeat(40)} 42\t${deletedRel}\n`;
          if (args[0] === 'blame') return `${'c'.repeat(40)} 1 1 1\nsummary old commit\n`;
          return '';
        }
      });
      assert.equal(deletedScan.findings.length, 1);
      assert.equal(deletedScan.findings[0].files[0].file, deletedRel);

      // 13. Fallback diff --git a/a/lib/db.js does not double-strip prefix
      const doublePrefixDiff = [
        'diff --git a/a/lib/db.js b/a/lib/db.js',
        '@@ -0,0 +1,2 @@',
        "+import pg from 'pg';",
        '+export const pool = new pg.Pool();'
      ].join('\n');
      assert.equal(extractAddedCodeLines(doublePrefixDiff).hunks[0].filePath, 'a/lib/db.js');
      assert.equal(detectHandRolledBoilerplate(doublePrefixDiff).length, 1);

      // 14. node:sqlite aliases, namespace imports, and parenthesized constructors
      assert.equal(
        detectHandRolledBoilerplate("import { DatabaseSync as DB } from 'node:sqlite';\nconst d = new DB('x.db');", 'src/a.js')[0]?.id,
        'INV-LEGO-DB'
      );
      assert.equal(
        detectHandRolledBoilerplate("import * as sql from 'node:sqlite';\nconst d = new sql.DatabaseSync('x.db');", 'src/a.js')[0]?.id,
        'INV-LEGO-DB'
      );
      assert.equal(
        detectHandRolledBoilerplate("import { DatabaseSync } from 'node:sqlite';\nconst d = new (DatabaseSync)('x.db');", 'src/a.js')[0]?.id,
        'INV-LEGO-DB'
      );

      // 15. React parenthesized fetch, [signal] deps, per-fetch abort check & string-literal exemption bypass
      assert.equal(
        detectHandRolledBoilerplate('useEffect(() => { (fetch)(url); }, []);', 'src/App.jsx')[0]?.id,
        'INV-LEGO-REACT-FETCH'
      );
      assert.equal(
        detectHandRolledBoilerplate('useEffect(() => { fetch(url); }, [signal]);', 'src/App.jsx')[0]?.id,
        'INV-LEGO-REACT-FETCH'
      );
      assert.equal(
        detectHandRolledBoilerplate('useEffect(() => { fetch(a, { signal: c.signal }); fetch(b); }, []);', 'src/App.jsx')[0]?.id,
        'INV-LEGO-REACT-FETCH'
      );
      assert.equal(
        detectHandRolledBoilerplate('const note = "@krusch/toolkit/react";\nuseEffect(() => { fetch(url); }, []);', 'src/App.jsx')[0]?.id,
        'INV-LEGO-REACT-FETCH'
      );
      assert.equal(
        detectHandRolledBoilerplate('const note = "@krusch/toolkit/sqlite";\nimport { DatabaseSync } from "node:sqlite";\nnew DatabaseSync("a.db");', 'src/db.js')[0]?.id,
        'INV-LEGO-DB'
      );

      // 16. Regex literal masking and Python docstring exclusion
      assert.deepEqual(detectHandRolledBoilerplate('const re = /new pg.Pool()/;', 'src/re.js'), []);
      assert.deepEqual(
        detectHandRolledBoilerplate('"""\nCORSMiddleware\n@app.get(\'/health\')\n"""\nx = 1\n', 'app/doc.py'),
        []
      );
      assert.deepEqual(
        detectHandRolledBoilerplate('"""text/event-stream X-Accel-Buffering: no"""\nx = 1\n', 'app/sse_doc.py'),
        []
      );
    } finally {
      closeAllDatabases();
      if (prevHomelab === undefined) delete process.env.HOMELAB_PATH;
      else process.env.HOMELAB_PATH = prevHomelab;
      try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
    }
  });

  it('R01-L1 regressions: state category filter and explicit action:audit vs feedback', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r01-l1-contract-'));
    const prevSqlite = process.env.SQLITE_PATH;
    const prevHomelab = process.env.HOMELAB_PATH;
    const dbPath = path.join(tmpRoot, 'shared.db');
    try {
      process.env.SQLITE_PATH = dbPath;
      process.env.HOMELAB_PATH = tmpRoot;
      const projDir = path.join(tmpRoot, 'projects', 'r01_contract_proj');
      fs.mkdirSync(projDir, { recursive: true });
      const proj = 'r01_contract_proj';

      await dispatchContextTool('krusch_context_remember', {
        project: proj,
        category: 'decision',
        content: 'Unique decision alpha token for state filter test',
        force: true
      });
      await dispatchContextTool('krusch_context_remember', {
        project: proj,
        category: 'invariant',
        content: 'Unique invariant beta token for state filter test',
        force: true
      });
      await dispatchContextTool('krusch_context_remember', {
        project: proj,
        category: 'blocker',
        content: 'Unique blocker gamma token for state filter test',
        force: true
      });

      // #7: mode: 'state' forwards category filter cleanly
      const blockerState = await dispatchContextTool('krusch_context_retrieve', {
        project: proj,
        query: '*',
        mode: 'state',
        category: 'blocker'
      });
      const stateText = blockerState?.content?.[0]?.text || '';
      assert.match(stateText, /Unique blocker gamma token/);
      assert.doesNotMatch(stateText, /Unique decision alpha token/);
      assert.doesNotMatch(stateText, /Unique invariant beta token/);

      // #8: Explicit action: 'audit' rejects contradictory feedback fields in dispatcher
      await assert.rejects(
        () => dispatchContextTool('krusch_context_nudge', {
          project: proj,
          action: 'audit',
          code: 'new pg.Pool()',
          rule_id: 'mem:1',
          feedback: 'false_positive'
        }),
        /Conflicting parameters/i
      );

      // Direct handleProactiveNudge honors explicit action: 'audit' without mutating feedback
      const { handleProactiveNudge } = await import('../src/proactive-engine.js');
      const directRes = await handleProactiveNudge({
        project: proj,
        action: 'audit',
        code: "import pg from 'pg';\nexport const pool = new pg.Pool();",
        rule_id: 'mem:1',
        feedback: 'false_positive'
      });
      const directText = directRes?.content?.[0]?.text || '';
      assert.match(directText, /INV-LEGO-DB/);
      assert.doesNotMatch(directText, /Recorded 'false_positive'/i);
    } finally {
      closeAllDatabases();
      if (prevSqlite === undefined) delete process.env.SQLITE_PATH;
      else process.env.SQLITE_PATH = prevSqlite;
      if (prevHomelab === undefined) delete process.env.HOMELAB_PATH;
      else process.env.HOMELAB_PATH = prevHomelab;
      try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
    }
  });

  it('R02-L1 regressions: category-filtered state enforces KRUSCH_EXCLUDE_DRIFTED and preserves STORAGE_ERROR envelope', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r02-l1-contract-'));
    const prevSqlite = process.env.SQLITE_PATH;
    const prevHomelab = process.env.HOMELAB_PATH;
    const prevExcludeDrifted = process.env.KRUSCH_EXCLUDE_DRIFTED;
    const dbPath = path.join(tmpRoot, 'shared.db');
    try {
      process.env.SQLITE_PATH = dbPath;
      process.env.HOMELAB_PATH = tmpRoot;
      const proj = 'r02_contract_proj';
      fs.mkdirSync(path.join(tmpRoot, 'projects', proj), { recursive: true });

      const db = await getProjectDb(proj);
      db.prepare(
        `INSERT INTO ide_agent_memory (project, category, content, status, provenance) VALUES (?, 'invariant', ?, 'ACTIVE', ?)`
      ).run(
        proj,
        'DRIFTED_INVARIANT_TOKEN_R02 should be excluded when drift exclusion is enabled',
        JSON.stringify({ file: 'src/missing-file.js', start_line: 1, end_line: 1, quoted_sentence: 'gone()' })
      );
      db.prepare(
        `INSERT INTO ide_agent_memory (project, category, content, status) VALUES (?, 'invariant', ?, 'ACTIVE')`
      ).run(proj, 'HEALTHY_INVARIANT_TOKEN_R02 stays visible');

      // Astra #4: KRUSCH_EXCLUDE_DRIFTED=true must apply to category-filtered mode:'state'
      process.env.KRUSCH_EXCLUDE_DRIFTED = 'true';
      const filteredState = await dispatchContextTool('krusch_context_retrieve', {
        project: proj,
        query: '*',
        mode: 'state',
        category: 'invariant'
      });
      const text = filteredState?.content?.[0]?.text || '';
      assert.doesNotMatch(text, /DRIFTED_INVARIANT_TOKEN_R02/);
      assert.match(text, /HEALTHY_INVARIANT_TOKEN_R02/);

      // Astra #5: Storage error on category-filtered mode:'state' preserves STORAGE_ERROR envelope
      closeAllDatabases();
      delete process.env.KRUSCH_EXCLUDE_DRIFTED;
      const badDir = path.join(tmpRoot, 'not-a-db-dir');
      fs.mkdirSync(badDir, { recursive: true });
      process.env.SQLITE_PATH = badDir;
      const errRes = await dispatchContextTool('krusch_context_retrieve', {
        project: proj,
        query: '*',
        mode: 'state',
        category: 'invariant'
      });
      assert.equal(errRes.epistemic_status, 'STORAGE_ERROR');
      assert.equal(errRes.attribute_grounding?.status, 'UNSUPPORTED');
      assert.ok(typeof errRes.storage_error === 'string' && errRes.storage_error.length > 0);
    } finally {
      closeAllDatabases();
      if (prevSqlite === undefined) delete process.env.SQLITE_PATH;
      else process.env.SQLITE_PATH = prevSqlite;
      if (prevHomelab === undefined) delete process.env.HOMELAB_PATH;
      else process.env.HOMELAB_PATH = prevHomelab;
      if (prevExcludeDrifted === undefined) delete process.env.KRUSCH_EXCLUDE_DRIFTED;
      else process.env.KRUSCH_EXCLUDE_DRIFTED = prevExcludeDrifted;
      try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
    }
  });
});

after(() => {
  closeAllDatabases();
});
