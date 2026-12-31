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
    if (status.isDirty === null) {
      assert.equal(
        status.unknown === true || status.unavailable === true,
        true,
        'isDirty: null is only valid when unknown or unavailable is explicitly set'
      );
    } else {
      assert.equal(typeof status.isDirty, 'boolean');
    }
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

  it('D1 regressions: DIRC trailer truncation, commented/quoted sha256 config, and v3 SKIP_WORKTREE', () => {
    const tmpTrunc = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-trunc-'));
    const tmpValidEmpty = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-empty-idx-'));
    const tmpShaComment = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-sha-comment-'));
    const tmpSparse = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-sparse-'));
    try {
      // Truncated 12-byte DIRC v2 header (missing 20-byte SHA-1 trailer)
      fs.mkdirSync(path.join(tmpTrunc, '.git'), { recursive: true });
      const truncBuf = Buffer.alloc(12);
      truncBuf.write('DIRC', 0, 'ascii');
      truncBuf.writeUInt32BE(2, 4);
      truncBuf.writeUInt32BE(0, 8);
      fs.writeFileSync(path.join(tmpTrunc, '.git', 'index'), truncBuf);
      const truncStatus = getWorktreeStatus(tmpTrunc);
      assert.equal(truncStatus.isDirty, null);
      assert.equal(truncStatus.unavailable, true);

      // Valid empty 32-byte DIRC v2 index (12 header + 20 trailer)
      fs.mkdirSync(path.join(tmpValidEmpty, '.git'), { recursive: true });
      const validBuf = Buffer.alloc(32);
      validBuf.write('DIRC', 0, 'ascii');
      validBuf.writeUInt32BE(2, 4);
      validBuf.writeUInt32BE(0, 8);
      fs.writeFileSync(path.join(tmpValidEmpty, '.git', 'index'), validBuf);
      assert.equal(getWorktreeStatus(tmpValidEmpty).isDirty, false);

      // Commented [extensions] header and quoted sha256 objectFormat
      fs.mkdirSync(path.join(tmpShaComment, '.git'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpShaComment, '.git', 'config'),
        '[extensions] # hash algorithm\n\tobjectFormat = "sha256" ; v2\n'
      );
      fs.writeFileSync(path.join(tmpShaComment, '.git', 'index'), validBuf);
      const shaCommentStatus = getWorktreeStatus(tmpShaComment);
      assert.equal(shaCommentStatus.isDirty, null);
      assert.equal(shaCommentStatus.unknown, true);

      // v3 entry with extended flag 0x4000 and SKIP_WORKTREE bit 0x4000 absent on disk
      fs.mkdirSync(path.join(tmpSparse, '.git'), { recursive: true });
      const entryName = Buffer.from('sparse.txt\0', 'utf8');
      const rawEntryLen = 64 + entryName.length;
      const paddedEntryLen = (rawEntryLen + 7) & ~7;
      const sparseBuf = Buffer.alloc(12 + paddedEntryLen + 20);
      sparseBuf.write('DIRC', 0, 'ascii');
      sparseBuf.writeUInt32BE(3, 4);
      sparseBuf.writeUInt32BE(1, 8);
      sparseBuf.writeUInt32BE(0o100644, 12 + 24);
      sparseBuf.writeUInt16BE(0x4000 | (entryName.length - 1), 12 + 60);
      sparseBuf.writeUInt16BE(0x4000, 12 + 62); // SKIP_WORKTREE
      entryName.copy(sparseBuf, 12 + 64);
      fs.writeFileSync(path.join(tmpSparse, '.git', 'index'), sparseBuf);
      assert.equal(getWorktreeStatus(tmpSparse).isDirty, false);
    } finally {
      fs.rmSync(tmpTrunc, { recursive: true, force: true });
      fs.rmSync(tmpValidEmpty, { recursive: true, force: true });
      fs.rmSync(tmpShaComment, { recursive: true, force: true });
      fs.rmSync(tmpSparse, { recursive: true, force: true });
    }
  });

  it('D1 regressions: CLI init from subdirectory resolves gitRoot, preserves export .env, ignores legacy memory.db*', () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-cli-init-'));
    try {
      fs.mkdirSync(path.join(tmpRepo, '.git'), { recursive: true });
      fs.mkdirSync(path.join(tmpRepo, 'src'), { recursive: true });
      fs.mkdirSync(path.join(tmpRepo, '.agent'), { recursive: true });
      fs.writeFileSync(path.join(tmpRepo, 'package.json'), JSON.stringify({ name: 'test_cli_init_repo' }));
      fs.writeFileSync(path.join(tmpRepo, '.env'), 'export EMBED_DIMS=768\n');
      const legacyDb = path.join(tmpRepo, '.agent', 'memory.db');
      fs.writeFileSync(legacyDb, 'legacy marker');

      const res = spawnSync(process.execPath, [CLI_PATH, 'init'], {
        cwd: path.join(tmpRepo, 'src'),
        env: { ...process.env, MOCK_EMBEDDINGS: '1', STORAGE_MODE: 'sqlite', SQLITE_PATH: '' },
        encoding: 'utf8',
        timeout: 15000
      });
      assert.equal(res.status, 0, `CLI init failed: ${res.stderr}\n${res.stdout}`);
      assert.equal(fs.existsSync(path.join(tmpRepo, '.agent', 'context.db')), true, 'Must initialize repo root context.db');
      assert.equal(fs.existsSync(path.join(tmpRepo, 'src', '.agent', 'context.db')), false, 'Must not initialize subdir context.db');

      const gitignore = fs.readFileSync(path.join(tmpRepo, '.gitignore'), 'utf8');
      assert.ok(gitignore.includes('.agent/context.db*'));
      assert.ok(gitignore.includes('.agent/memory.db*'));

      const envContent = fs.readFileSync(path.join(tmpRepo, '.env'), 'utf8');
      assert.equal((envContent.match(/EMBED_DIMS/g) || []).length, 1, 'export EMBED_DIMS=768 must not be overwritten');
      assert.ok(envContent.includes('export EMBED_DIMS=768'));
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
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

  it('R01-L1 regressions: install_git_hook refuses silent overwrite, CLI health fails when DB unavailable, init respects env aliases', () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r01-l1-cli-'));
    try {
      const hooksDir = path.join(tmpRepo, '.git', 'hooks');
      fs.mkdirSync(hooksDir, { recursive: true });
      const hookPath = path.join(hooksDir, 'post-commit');
      const customHook = '#!/bin/sh\necho custom-hook\n';
      fs.writeFileSync(hookPath, customHook, { mode: 0o755 });

      // #4: install_git_hook refuses to overwrite non-Krusch hook without --force
      const hookScript = path.resolve(path.dirname(CLI_PATH), '..', 'scripts', 'install_git_hook.js');
      const refuse = spawnSync(process.execPath, [hookScript], { cwd: tmpRepo, encoding: 'utf8', timeout: 10000 });
      assert.equal(refuse.status, 1, 'install_git_hook must refuse silent overwrite');
      assert.equal(fs.readFileSync(hookPath, 'utf8'), customHook, 'Existing custom hook must remain intact');

      // With --force, existing custom hook is backed up before replacement
      const forced = spawnSync(process.execPath, [hookScript, '--force'], { cwd: tmpRepo, encoding: 'utf8', timeout: 10000 });
      assert.equal(forced.status, 0);
      assert.ok(fs.readFileSync(hookPath, 'utf8').includes('# Krusch Context Lakebase Auto-Sync'));
      const backupFiles = fs.readdirSync(hooksDir).filter((f) => f.startsWith('post-commit.backup.'));
      assert.equal(backupFiles.length, 1, 'Expected backup file when overwriting custom hook with --force');
      assert.equal(fs.readFileSync(path.join(hooksDir, backupFiles[0]), 'utf8'), customHook);

      // #5: CLI health exits nonzero when SQLITE_PATH points to an existing directory
      const badDbDir = path.join(tmpRepo, 'db-is-a-dir');
      fs.mkdirSync(badDbDir, { recursive: true });
      const healthFail = spawnSync(process.execPath, [CLI_PATH, 'health'], {
        cwd: tmpRepo,
        env: { ...process.env, MOCK_EMBEDDINGS: '1', SQLITE_PATH: badDbDir },
        encoding: 'utf8',
        timeout: 10000
      });
      assert.equal(healthFail.status, 1, 'CLI health must exit nonzero when dbAvailable is false');
      assert.match(healthFail.stdout, /Unavailable/i);

      // #6: CLI init respects EMBEDDING_MODEL / EMBEDDING_DIM / OLLAMA_BASE_URL aliases
      const aliasRepo = path.join(tmpRepo, 'alias-repo');
      fs.mkdirSync(path.join(aliasRepo, '.git'), { recursive: true });
      fs.writeFileSync(
        path.join(aliasRepo, '.env'),
        'OLLAMA_BASE_URL=http://alias-ollama:11434\nEMBEDDING_MODEL=custom-alias-model\nEMBEDDING_DIM=768\n'
      );
      const initRes = spawnSync(process.execPath, [CLI_PATH, 'init'], {
        cwd: aliasRepo,
        env: { ...process.env, MOCK_EMBEDDINGS: '1' },
        encoding: 'utf8',
        timeout: 10000
      });
      assert.equal(initRes.status, 0, initRes.stderr || initRes.stdout);
      const updatedEnv = fs.readFileSync(path.join(aliasRepo, '.env'), 'utf8');
      assert.equal(/^OLLAMA_URL=/m.test(updatedEnv), false, 'Must not append OLLAMA_URL when OLLAMA_BASE_URL exists');
      assert.equal(/^EMBED_MODEL=/m.test(updatedEnv), false, 'Must not append EMBED_MODEL when EMBEDDING_MODEL exists');
      assert.equal(/^EMBED_DIMS=/m.test(updatedEnv), false, 'Must not append EMBED_DIMS when EMBEDDING_DIM exists');
      assert.ok(/^STORAGE_MODE=sqlite$/m.test(updatedEnv));
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it('R02-L1 regressions: install_git_hook rejects customized managed hooks and backs up symlinks on --force', () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r02-l1-hook-'));
    try {
      const hooksDir = path.join(tmpRepo, '.git', 'hooks');
      fs.mkdirSync(hooksDir, { recursive: true });
      const hookPath = path.join(hooksDir, 'post-commit');
      const hookScript = path.resolve(path.dirname(CLI_PATH), '..', 'scripts', 'install_git_hook.js');

      // Fresh install succeeds
      const fresh = spawnSync(process.execPath, [hookScript], { cwd: tmpRepo, encoding: 'utf8', timeout: 10000 });
      assert.equal(fresh.status, 0, fresh.stderr || fresh.stdout);
      const unmodified = fs.readFileSync(hookPath, 'utf8');

      // Re-running on exact unmodified managed hook succeeds without creating a backup
      const repeat = spawnSync(process.execPath, [hookScript], { cwd: tmpRepo, encoding: 'utf8', timeout: 10000 });
      assert.equal(repeat.status, 0, repeat.stderr || repeat.stdout);
      assert.equal(fs.readdirSync(hooksDir).filter((f) => f.startsWith('post-commit.backup.')).length, 0);

      // Astra #1: Customizing a managed hook must be refused without --force and backed up with --force
      const customized = `${unmodified}\necho team\n`;
      fs.writeFileSync(hookPath, customized, { mode: 0o755 });
      const refuseCustom = spawnSync(process.execPath, [hookScript], { cwd: tmpRepo, encoding: 'utf8', timeout: 10000 });
      assert.equal(refuseCustom.status, 1, 'Customized managed hook must be refused without --force');
      assert.equal(fs.readFileSync(hookPath, 'utf8'), customized);

      const forceCustom = spawnSync(process.execPath, [hookScript, '--force'], { cwd: tmpRepo, encoding: 'utf8', timeout: 10000 });
      assert.equal(forceCustom.status, 0, forceCustom.stderr || forceCustom.stdout);
      const backupsAfterCustom = fs.readdirSync(hooksDir).filter((f) => f.startsWith('post-commit.backup.'));
      assert.equal(backupsAfterCustom.length, 1);
      assert.equal(fs.readFileSync(path.join(hooksDir, backupsAfterCustom[0]), 'utf8'), customized);
      assert.equal(fs.readFileSync(hookPath, 'utf8'), unmodified);

      // Astra #3: Existing symlink backed up via renameSync on --force, never unlinked silently
      const symTarget = path.join(tmpRepo, 'team-hook.sh');
      fs.writeFileSync(symTarget, '#!/bin/sh\necho symlinked-team\n', { mode: 0o755 });
      fs.unlinkSync(hookPath);
      fs.symlinkSync(symTarget, hookPath);

      const refuseSym = spawnSync(process.execPath, [hookScript], { cwd: tmpRepo, encoding: 'utf8', timeout: 10000 });
      assert.equal(refuseSym.status, 1, 'Symlink hook must be refused without --force');
      assert.equal(fs.lstatSync(hookPath).isSymbolicLink(), true);

      const forceSym = spawnSync(process.execPath, [hookScript, '--force'], { cwd: tmpRepo, encoding: 'utf8', timeout: 10000 });
      assert.equal(forceSym.status, 0, forceSym.stderr || forceSym.stdout);
      assert.equal(fs.lstatSync(hookPath).isSymbolicLink(), false, 'Replacement hook must be a regular file');
      assert.equal(fs.lstatSync(hookPath).isFile(), true);
      assert.equal(fs.readFileSync(hookPath, 'utf8'), unmodified);
      const backupsAfterSym = fs.readdirSync(hooksDir).filter((f) => f.startsWith('post-commit.backup.'));
      assert.equal(backupsAfterSym.length, 2, 'Expected symlink backup file');
      const symBackup = backupsAfterSym
        .map((f) => path.join(hooksDir, f))
        .find((p) => fs.lstatSync(p).isSymbolicLink());
      assert.ok(symBackup, 'Original symlink must be preserved in backup path');
      assert.equal(fs.readlinkSync(symBackup), symTarget);
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  after(async () => {
    await pool.end();
  });
});
