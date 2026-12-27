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

      // Valid hook alias normalization works without error
      const hookRes = await dispatchContextTool('krusch_context_nudge', { hook: 'pre_edit', code: '', project: testProject });
      assert.ok(hookRes && hookRes.content && hookRes.content[0].text.includes('NO_NUDGES_REQUIRED'));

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
      if (row?.embedding) {
        const parsed = JSON.parse(row.embedding);
        assert.notEqual(parsed[0], 0.424242, 'Injected _embedding must be stripped at MCP boundary');
      }
    } finally {
      closeAllDatabases();
      try { fs.rmSync(testProjectDir, { recursive: true, force: true }); } catch {}
    }
  });
});

after(() => {
  closeAllDatabases();
});
