import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { detectCurrentProject, getWorktreeStatus } from '../src/project-helper.js';
import { compileProjectState } from '../src/memory-engine.js';
import { unifiedRetrieve } from '../src/unified-retrieval.js';
import { CORE_PROMPTS, VERSION } from '../src/index.js';
import { pool } from '../db/pool.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLI_PATH = path.resolve(__dirname, '..', 'bin', 'cli.js');

describe('Agent Ergonomics & Streamlining Suite', () => {
  it('detectCurrentProject should resolve to current repo name', () => {
    const project = detectCurrentProject();
    assert.ok(project, 'Should detect a project name');
    assert.equal(project, 'krusch-context-mcp', 'Should detect krusch-context-mcp from package.json or git root');
  });

  it('getWorktreeStatus should report worktree status without throwing', () => {
    const status = getWorktreeStatus();
    assert.equal(typeof status.isDirty, 'boolean');
    assert.equal(typeof status.modifiedCount, 'number');
    if (status.isDirty) {
      assert.ok(status.message && status.message.includes('uncommitted or modified file(s)'));
    }
  });

  it('compileProjectState should succeed without explicit project argument (auto-detection)', async () => {
    const res = await compileProjectState({});
    assert.ok(res && res.content && res.content[0]?.text);
    const text = res.content[0].text;
    assert.ok(text.includes('Compiled Project State: krusch-context-mcp'), `Expected auto-detected header, got: ${text.slice(0, 100)}`);
    assert.ok(text.includes('Priorities'), 'Should include priorities section');
  });

  it('unifiedRetrieve with include_state=true should pack state briefing into response', async () => {
    const res = await unifiedRetrieve({
      query: 'database pool and timeouts',
      include_state: true,
      limit_tokens: 4000
    });

    assert.ok(res && res.content && res.content[0]?.text);
    const text = res.content[0].text;
    assert.ok(text.includes('Unified Context Retrieval'), `Should contain retrieval header: ${text}`);
    assert.ok(text.includes('State Included'), 'Header should confirm state included');
    assert.ok(text.includes('Compiled Project State: krusch-context-mcp'), 'Should prepend compiled project state');
  });

  it('unifiedRetrieve with query="*" should handle universal wildcard safely', async () => {
    const res = await unifiedRetrieve({
      query: '*',
      include_state: false,
      limit_tokens: 2000
    });
    assert.ok(res && res.content && res.content[0]?.text);
    assert.ok(res.content[0].text.includes('Unified Context Retrieval: "*"'));
  });

  it('unifiedRetrieve with missing query should default safely without throwing', async () => {
    const res = await unifiedRetrieve({
      include_state: false,
      limit_tokens: 2000
    });
    assert.ok(res && res.content && res.content[0]?.text);
    assert.ok(res.content[0].text.includes('Unified Context Retrieval: "*"'));
  });

  it('CORE_PROMPTS should provide session_start and pre_commit prompts', () => {
    assert.equal(CORE_PROMPTS.length, 2, 'Should define 2 core MCP prompts');
    const promptNames = CORE_PROMPTS.map(p => p.name);
    assert.ok(promptNames.includes('session_start'), 'Should have session_start prompt');
    assert.ok(promptNames.includes('pre_commit'), 'Should have pre_commit prompt');

    const sessionStart = CORE_PROMPTS.find(p => p.name === 'session_start');
    const msgs = sessionStart.generateMessages({ project: 'demo_proj' });
    assert.ok(msgs.length > 0);
    assert.ok(msgs[0].content.text.includes('krusch_context_retrieve'));
    assert.ok(msgs[0].content.text.includes('query: "*"'));
    assert.ok(msgs[0].content.text.includes('include_state: true'));
    assert.ok(msgs[0].content.text.includes('demo_proj'));
    assert.ok(!msgs[0].content.text.includes('krusch_context_compile_state'));

    const preCommit = CORE_PROMPTS.find(p => p.name === 'pre_commit');
    const commitMsgs = preCommit.generateMessages({ project: 'demo_proj' });
    assert.ok(commitMsgs.length > 0);
    assert.ok(commitMsgs[0].content.text.includes('krusch_context_nudge'));
    assert.ok(commitMsgs[0].content.text.includes('trigger: "pre_commit"'));
    assert.ok(commitMsgs[0].content.text.includes('demo_proj'));
    assert.ok(!commitMsgs[0].content.text.includes('krusch_context_nugget_nudges'));
    assert.ok(!commitMsgs[0].content.text.includes('pre-commit'));
  });

  it('detectCurrentProject resolves git root package.json when invoked from a subdirectory', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-proj-subdir-'));
    const prevActive = process.env.ACTIVE_PROJECT;
    const prevKrusch = process.env.KRUSCH_PROJECT;
    try {
      delete process.env.ACTIVE_PROJECT;
      delete process.env.KRUSCH_PROJECT;
      fs.mkdirSync(path.join(tmpRoot, '.git'), { recursive: true });
      fs.writeFileSync(path.join(tmpRoot, 'package.json'), JSON.stringify({ name: '@scope/root-service' }));
      const subDir = path.join(tmpRoot, 'src', 'nested');
      fs.mkdirSync(subDir, { recursive: true });
      fs.writeFileSync(path.join(subDir, 'package.json'), JSON.stringify({ name: 'nested-pkg' }));

      assert.equal(detectCurrentProject(tmpRoot), 'root-service');
      assert.equal(detectCurrentProject(subDir), 'root-service');
    } finally {
      if (prevActive === undefined) delete process.env.ACTIVE_PROJECT;
      else process.env.ACTIVE_PROJECT = prevActive;
      if (prevKrusch === undefined) delete process.env.KRUSCH_PROJECT;
      else process.env.KRUSCH_PROJECT = prevKrusch;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('getWorktreeStatus returns unavailable/unknown instead of falsely claiming clean', () => {
    const tmpNoGit = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-nogit-'));
    const tmpV4 = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-v4-'));
    const tmpSha256 = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-sha256-'));
    try {
      const noGitStatus = getWorktreeStatus(tmpNoGit);
      assert.equal(noGitStatus.isDirty, null);
      assert.equal(noGitStatus.unavailable, true);

      // Git index v4 header (DIRC + version=4 + count=0)
      fs.mkdirSync(path.join(tmpV4, '.git'), { recursive: true });
      const v4Buf = Buffer.alloc(12);
      v4Buf.write('DIRC', 0, 'ascii');
      v4Buf.writeUInt32BE(4, 4);
      v4Buf.writeUInt32BE(0, 8);
      fs.writeFileSync(path.join(tmpV4, '.git', 'index'), v4Buf);
      const v4Status = getWorktreeStatus(tmpV4);
      assert.equal(v4Status.isDirty, null);
      assert.equal(v4Status.unknown, true);

      // SHA-256 objectFormat config
      fs.mkdirSync(path.join(tmpSha256, '.git'), { recursive: true });
      fs.writeFileSync(path.join(tmpSha256, '.git', 'config'), '[extensions]\n\tobjectFormat = sha256\n');
      const v2Buf = Buffer.alloc(12);
      v2Buf.write('DIRC', 0, 'ascii');
      v2Buf.writeUInt32BE(2, 4);
      v2Buf.writeUInt32BE(0, 8);
      fs.writeFileSync(path.join(tmpSha256, '.git', 'index'), v2Buf);
      const shaStatus = getWorktreeStatus(tmpSha256);
      assert.equal(shaStatus.isDirty, null);
      assert.equal(shaStatus.unknown, true);
    } finally {
      fs.rmSync(tmpNoGit, { recursive: true, force: true });
      fs.rmSync(tmpV4, { recursive: true, force: true });
      fs.rmSync(tmpSha256, { recursive: true, force: true });
    }
  });

  it('CLI handles --help, --version, and unknown script/command cleanly without mutating disk', () => {
    const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-cli-probe-'));
    try {
      const env = { ...process.env, MOCK_EMBEDDINGS: '1' };

      const help = spawnSync(process.execPath, [CLI_PATH, '--help'], { cwd: tmpCwd, env, encoding: 'utf8', timeout: 10000 });
      assert.equal(help.status, 0);
      assert.ok(help.stdout.includes('Usage:'));
      assert.equal(fs.existsSync(path.join(tmpCwd, '.agent', 'context.db')), false, '--help must not create context.db');

      const ver = spawnSync(process.execPath, [CLI_PATH, '--version'], { cwd: tmpCwd, env, encoding: 'utf8', timeout: 10000 });
      assert.equal(ver.status, 0);
      assert.equal(ver.stdout.trim(), VERSION);
      assert.equal(fs.existsSync(path.join(tmpCwd, '.agent', 'context.db')), false, '--version must not create context.db');

      const badScript = spawnSync(process.execPath, [CLI_PATH, 'script', 'unknown-subcommand'], { cwd: tmpCwd, env, encoding: 'utf8', timeout: 10000 });
      assert.equal(badScript.status, 1, 'unknown script must exit 1');
      assert.ok(badScript.stderr.includes('Unknown CLI script subcommand'));

      const protoScript = spawnSync(process.execPath, [CLI_PATH, 'script', 'toString'], { cwd: tmpCwd, env, encoding: 'utf8', timeout: 10000 });
      assert.equal(protoScript.status, 1, 'prototype property script must exit 1');
      assert.ok(protoScript.stderr.includes('Unknown CLI script subcommand'));

      const badCmd = spawnSync(process.execPath, [CLI_PATH, '--nonexistent-flag'], { cwd: tmpCwd, env, encoding: 'utf8', timeout: 10000 });
      assert.equal(badCmd.status, 1, 'unknown command must exit 1');
      assert.equal(fs.existsSync(path.join(tmpCwd, '.agent', 'context.db')), false, 'unknown command must not create context.db');
    } finally {
      fs.rmSync(tmpCwd, { recursive: true, force: true });
    }
  });

  after(async () => {
    await pool.end();
  });
});
