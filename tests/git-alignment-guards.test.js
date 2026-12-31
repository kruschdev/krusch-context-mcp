import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import {
    addMemory,
    supersedeMemory,
    getHealthStats
} from '../src/memory-engine.js';
import { nuggetRemember, nuggetForget } from '../src/nuggets-engine.js';
import { handleProactiveNudge } from '../src/proactive-engine.js';
import { closeAllDatabases } from '../src/sqlite-engine.js';
import {
    parseDiffOldHunks,
    extractDiffTouchedFiles,
    compileSafeCoChangeGlob,
    evaluateCoChangeRules,
    coalesceLineRanges,
    formatLineRangesLabel,
    resolvePreEditSnippetRanges,
    extractCommitCausalRationale
} from '../src/git-alignment-guard.js';

function runGit(cwd, args) {
    return execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'ci-author',
            GIT_AUTHOR_EMAIL: 'kruschdev@users.noreply.github.com',
            GIT_COMMITTER_NAME: 'ci-author',
            GIT_COMMITTER_EMAIL: 'kruschdev@users.noreply.github.com'
        },
        stdio: ['ignore', 'pipe', 'pipe']
    }).trim();
}

test('Zero-LLM Git & Co-Change Alignment Guards (INV-ALIGN-BLAME-01 / STALE-02 / COCHANGE-03)', async (t) => {
    const tmpHomelab = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-align-guards-'));
    const projName = `test_align_${Date.now()}`;
    const repoDir = path.join(tmpHomelab, 'projects', projName);
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'openapi'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'docs'), { recursive: true });

    const prevHomelabPath = process.env.HOMELAB_PATH;
    const prevOffline = process.env.KRUSCH_FORCE_REAL_OFFLINE;
    process.env.HOMELAB_PATH = tmpHomelab;
    process.env.KRUSCH_FORCE_REAL_OFFLINE = '1';

    t.after(() => {
        try { closeAllDatabases(); } catch {}
        if (prevHomelabPath === undefined) delete process.env.HOMELAB_PATH;
        else process.env.HOMELAB_PATH = prevHomelabPath;
        if (prevOffline === undefined) delete process.env.KRUSCH_FORCE_REAL_OFFLINE;
        else process.env.KRUSCH_FORCE_REAL_OFFLINE = prevOffline;
        fs.rmSync(tmpHomelab, { recursive: true, force: true });
    });

    // Initialize isolated real git repository
    runGit(repoDir, ['init']);
    runGit(repoDir, ['config', 'commit.gpgsign', 'false']);

    const errorStatusPath = path.join(repoDir, 'src', 'error-status.js');
    fs.writeFileSync(
        errorStatusPath,
        [
            'export function normalizeErrorStatus(code) {',
            '    if (typeof code !== "number") return 500;',
            '    if (code < 400 || code > 599) return 500;',
            '    return code;',
            '}',
            ''
        ].join('\n'),
        'utf8'
    );
    runGit(repoDir, ['add', 'src/error-status.js']);
    runGit(repoDir, ['commit', '-m', 'fix(http): clamp error handler status codes to 400-599 (#7089)']);
    const commit1Sha = runGit(repoDir, ['rev-parse', 'HEAD']);

    // Commit a whitespace-only re-indentation of src/error-status.js to verify `-w -M` sees through formatting commits!
    fs.writeFileSync(
        errorStatusPath,
        [
            'export function normalizeErrorStatus(code) {',
            '  if (typeof code !== "number") return 500;',
            '  if (code < 400 || code > 599) return 500;',
            '  return code;',
            '}',
            ''
        ].join('\n'),
        'utf8'
    );
    runGit(repoDir, ['add', 'src/error-status.js']);
    runGit(repoDir, ['commit', '-m', 'style(fmt): reindent error-status to 2 spaces (#12)']);

    const poolPath = path.join(repoDir, 'src', 'pool-config.js');
    fs.writeFileSync(
        poolPath,
        [
            'export const APP_NAME = "demo-service";',
            'export const POOL_CONFIG = {',
            '    maxConnections: 5,',
            '    idleTimeoutMs: 10000',
            '};',
            'export function getAppName() {',
            '    return APP_NAME;',
            '}',
            ''
        ].join('\n'),
        'utf8'
    );
    runGit(repoDir, ['add', 'src/pool-config.js']);
    runGit(repoDir, ['commit', '-m', 'feat(db): cap initial pool maxConnections at 5']);
    const oldPoolCommitSha = runGit(repoDir, ['rev-parse', 'HEAD']);

    await t.test('Unit primitives: hunk parser, quoted spaces, rename/copy extraction, multi-range labels, and snippet spans', () => {
        assert.deepEqual(coalesceLineRanges([14, 3, 4, 5, 9, 10, 4]), [[3, 5], [9, 10], [14, 14]]);
        assert.equal(
            formatLineRangesLabel('src/a.js', [[1, 3], [8, 8], [12, 15], [20, 22]]),
            'src/a.js#L1-L3,L8,L12-L15 (+1 more)'
        );
        assert.equal(compileSafeCoChangeGlob('openapi/**').valid, true);
        assert.equal(compileSafeCoChangeGlob('src/{a,b}.js').valid, false);
        assert.equal(compileSafeCoChangeGlob('!src/secret.js').valid, false);

        const quotedAndRenameDiff = [
            'diff --git "a/openapi/my spec.yaml" "b/openapi/my spec v2.yaml"',
            'similarity index 98%',
            'rename from "openapi/my spec.yaml"',
            'rename to "openapi/my spec v2.yaml"',
            'diff --git a/src/base.js b/src/copied.js',
            'copy from src/base.js',
            'copy to src/copied.js'
        ].join('\n');
        assert.deepEqual(extractDiffTouchedFiles(quotedAndRenameDiff), [
            'openapi/my spec.yaml',
            'openapi/my spec v2.yaml',
            'src/base.js',
            'src/copied.js'
        ]);

        const sampleFile = ['line 1', 'const limit = 400;', 'const max = 599;', 'line 4'].join('\n');
        assert.deepEqual(resolvePreEditSnippetRanges(sampleFile, 'const limit = 400;\nconst max = 599;'), [[2, 3]]);
        assert.deepEqual(
            resolvePreEditSnippetRanges(sampleFile, ['line 1', 'const limit = 100;', 'const max = 599;', 'line 4'].join('\n')),
            [[2, 2]]
        );

        const pureInsertDiff = [
            'diff --git a/dev/null b/src/brand-new.js',
            '--- /dev/null',
            '+++ b/src/brand-new.js',
            '@@ -0,0 +1,4 @@',
            '+export const x = 1;'
        ].join('\n');
        assert.equal(parseDiffOldHunks(pureInsertDiff).size, 0);

        const ruleCheck = evaluateCoChangeRules({
            diff: quotedAndRenameDiff,
            rules: [{ id: 'api-doc', whenGlobs: ['openapi/**'], requireGlobs: ['docs/changelog.md'] }]
        });
        assert.equal(ruleCheck.passed, false);
        assert.equal(ruleCheck.violations.length, 1);
    });

    await t.test('Cherry-Pick #1: Old-hunk & pre_edit snippet git blame -w -M sees through style commits and avoids bare #N / cross-project collisions', async () => {
        // Distractor 1: Unrelated memory mentioning bare `#12` (matches style commit `(#12)` if unguarded!)
        await addMemory({
            project: projName,
            category: 'decision',
            content: 'Unrelated note referencing Memory #12 from an earlier sprint.',
            force: true
        });

        // Distractor 2: Sibling project memory referencing commit1Sha in a DIFFERENT project (`projects/other-service/...`)
        await addMemory({
            project: projName,
            category: 'decision',
            content: `Other project note for projects/other-service/server.js at ${commit1Sha.slice(0, 10)}.`,
            provenance: {
                file: 'projects/other-service/server.js',
                commit: commit1Sha
            },
            force: true
        });

        // Real decision anchored to commit1Sha
        const res = await addMemory({
            project: projName,
            category: 'decision',
            content: 'HTTP responses below 400 must never flow through the error serializer because proxies cache 2xx/3xx error bodies.',
            provenance: {
                commit: commit1Sha.slice(0, 10),
                pr: '#7089',
                author: 'human'
            },
            force: true
        });
        const matchId = /#(\d+)/.exec(res.content[0].text)?.[1];
        assert.ok(matchId, 'Expected persisted decision memory ID');

        // A. `pre_edit` snippet (no unified diff header!) resolves line 3 and sees through `style(fmt)` via `-w -M`
        const preEditNudge = await handleProactiveNudge({
            project: projName,
            trigger: 'pre_edit',
            file_path: 'src/error-status.js',
            code: '  if (code < 400 || code > 599) return 500;'
        });
        assert.match(preEditNudge.content[0].text, new RegExp(`Rule #${matchId}`));
        assert.doesNotMatch(preEditNudge.content[0].text, /Unrelated note referencing Memory #12/);
        assert.doesNotMatch(preEditNudge.content[0].text, /other-service/);

        // B. Unified diff on `pre_commit` also attributes cleanly through the whitespace commit
        const proposedDiff = [
            'diff --git a/src/error-status.js b/src/error-status.js',
            '--- a/src/error-status.js',
            '+++ b/src/error-status.js',
            '@@ -2,3 +2,3 @@ export function normalizeErrorStatus(code) {',
            '   if (typeof code !== "number") return 500;',
            '-  if (code < 400 || code > 599) return 500;',
            '+  if (code < 100 || code > 599) return 500;',
            '   return code;'
        ].join('\n');

        const nudgeRes = await handleProactiveNudge({
            project: projName,
            trigger: 'pre_commit',
            code: proposedDiff
        });
        const text = nudgeRes.content[0].text;
        assert.match(text, new RegExp(`Rule #${matchId}`));
        assert.match(text, /Blame src\/error-status\.js#L2-L4 @ /);
        assert.doesNotMatch(text, /Unrelated note referencing Memory #12/);

        // Feedback loop (`false_positive`) silences blamed decisions cleanly
        await handleProactiveNudge({
            project: projName,
            action: 'feedback',
            rule_id: String(matchId),
            feedback: 'false_positive'
        });
        await handleProactiveNudge({
            project: projName,
            action: 'feedback',
            rule_id: String(matchId),
            feedback: 'false_positive'
        });
        const silencedRes = await handleProactiveNudge({
            project: projName,
            trigger: 'pre_commit',
            code: proposedDiff
        });
        assert.equal(silencedRes.content[0].text, 'NO_NUDGES_REQUIRED');
    });

    await t.test('Cherry-Pick #2: Span-scoped stale-code scan & re-ratified replacement exemption (#1072 -> #1073 guard)', async () => {
        // 1. Re-ratified milestone rollup: replacement keeps exact same file + quoted_sentence -> 0 stale findings!
        const wave1 = await addMemory({
            project: projName,
            category: 'decision',
            content: 'Wave 1: establish APP_NAME constant.',
            provenance: {
                file: 'src/pool-config.js',
                commit: oldPoolCommitSha,
                quoted_sentence: 'export const APP_NAME = "demo-service";',
                author: 'human'
            },
            force: true
        });
        const wave1Id = Number(/#(\d+)/.exec(wave1.content[0].text)[1]);
        await supersedeMemory({
            project: projName,
            id: wave1Id,
            category: 'decision',
            content: 'Wave 2: keep APP_NAME constant and expand telemetry.',
            provenance: {
                file: 'src/pool-config.js',
                commit: 'ffffffffffffffffffffffffffffffffffffffff',
                quoted_sentence: 'export const APP_NAME = "demo-service";',
                author: 'human'
            }
        });

        const healthReRatified = await getHealthStats({ project: projName });
        assert.equal(healthReRatified.stats.staleCodeFindings, 0);

        // 2. Span-scoped superseded decision on `maxConnections: 5` (lines 2-5 only, NOT lines 1 or 6-8!)
        const oldDec = await addMemory({
            project: projName,
            category: 'decision',
            content: 'Cap database pool at 5 connections during single-worker alpha.',
            provenance: {
                file: 'src/pool-config.js',
                commit: oldPoolCommitSha,
                quoted_sentence: '    maxConnections: 5,',
                author: 'human'
            },
            force: true
        });
        const oldId = Number(/#(\d+)/.exec(oldDec.content[0].text)[1]);

        await supersedeMemory({
            project: projName,
            id: oldId,
            category: 'decision',
            content: 'Raise database pool maxConnections to 24 across all production workers.'
        });

        const healthBefore = await getHealthStats({ project: projName });
        assert.equal(healthBefore.stats.staleCodeFindings, 1);
        assert.equal(healthBefore.stats.staleCodeLines, 1, 'Must blame ONLY the span-anchored line L3, not unrelated lines in pool-config.js');
        assert.match(healthBefore.content[0].text, /src\/pool-config\.js#L3\b/);

        // Update ONLY line 3 (`maxConnections: 24`) while leaving lines 1 and 6-8 untouched under oldPoolCommitSha!
        fs.writeFileSync(
            poolPath,
            [
                'export const APP_NAME = "demo-service";',
                'export const POOL_CONFIG = {',
                '    maxConnections: 24,',
                '    idleTimeoutMs: 10000',
                '};',
                'export function getAppName() {',
                '    return APP_NAME;',
                '}',
                ''
            ].join('\n'),
            'utf8'
        );
        runGit(repoDir, ['add', 'src/pool-config.js']);
        runGit(repoDir, ['commit', '-m', 'feat(db): raise pool maxConnections to 24']);

        const healthAfter = await getHealthStats({ project: projName });
        assert.equal(healthAfter.stats.staleCodeFindings, 0, 'Unrelated surviving lines in pool-config.js must not trigger false stale-code alerts');
        assert.equal(healthAfter.stats.staleCodeLines, 0);
    });

    await t.test('Cherry-Pick #3: Co-change companion-file gate catches missing companions, skips pre_edit, and surfaces malformed rule syntax', async () => {
        // Malformed rule with `{a,b}` braces must surface explicitly on pre_commit rather than failing silently!
        await nuggetRemember({
            active_project: projName,
            key: 'cochange:bad-glob',
            value: 'when: openapi/{v1,v2}/*.yaml | require: docs/changelog.md | Invalid brace glob'
        });

        const sampleDiff = [
            'diff --git a/openapi/orders.yaml b/openapi/orders.yaml',
            '--- /dev/null',
            '+++ b/openapi/orders.yaml',
            '@@ -0,0 +1,3 @@',
            '+openapi: 3.1.0'
        ].join('\n');

        const malformedRes = await handleProactiveNudge({
            project: projName,
            trigger: 'pre_commit',
            code: sampleDiff
        });
        assert.match(malformedRes.content[0].text, /Invalid co-change rule syntax in 'cochange:bad-glob'/);
        await nuggetForget({ key: 'cochange:bad-glob', project: projName });

        await nuggetRemember({
            active_project: projName,
            key: 'cochange:openapi-changelog',
            value: 'when: openapi/** | require: docs/changelog.md | Every OpenAPI spec edit must update docs/changelog.md'
        });

        // 1. Single-file `pre_edit` trigger must NOT false-positive on same-PR co-change rules
        const preEditRes = await handleProactiveNudge({
            project: projName,
            trigger: 'pre_edit',
            code: sampleDiff
        });
        assert.equal(preEditRes.content[0].text, 'NO_NUDGES_REQUIRED');

        // 2. `pre_commit` diff missing docs/changelog.md triggers deterministic co-change nudge
        const preCommitFail = await handleProactiveNudge({
            project: projName,
            trigger: 'pre_commit',
            code: sampleDiff
        });
        assert.match(preCommitFail.content[0].text, /cochange:openapi-changelog/);
        assert.match(preCommitFail.content[0].text, /missing companion update in docs\/changelog\.md/);

        // 3. `pre_commit` diff touching BOTH openapi/orders.yaml AND docs/changelog.md passes cleanly
        const completeDiff = [
            sampleDiff,
            'diff --git a/docs/changelog.md b/docs/changelog.md',
            '--- /dev/null',
            '+++ b/docs/changelog.md',
            '@@ -0,0 +1,2 @@',
            '+- Added orders OpenAPI spec'
        ].join('\n');
        const preCommitPass = await handleProactiveNudge({
            project: projName,
            trigger: 'pre_commit',
            code: completeDiff
        });
        assert.equal(preCommitPass.content[0].text, 'NO_NUDGES_REQUIRED');
    });

    await t.test('Cherry-Pick #4: Day-0 zero-setup git show causal commit rationale fallback & anti-zombie guard', async () => {
        assert.equal(
            extractCommitCausalRationale(
                'chore(deps): bump undici from 6.19.0 to 6.20.0',
                'Bumps undici from 6.19.0 to 6.20.0 because of upstream release.'
            ),
            null
        );

        const retryPath = path.join(repoDir, 'src', 'retry-backoff.js');
        fs.writeFileSync(
            retryPath,
            [
                'export function nextRetryDelayMs(attempt) {',
                '    return Math.min(30000, 250 * (2 ** attempt));',
                '}',
                ''
            ].join('\n'),
            'utf8'
        );
        runGit(repoDir, ['add', 'src/retry-backoff.js']);
        runGit(repoDir, [
            'commit',
            '-m',
            'fix(rpc): cap exponential backoff at 30s',
            '-m',
            'We cap retry backoff at 30s because unbounded delays exceed the 45s load-balancer idle timeout.\n\nFixes #901'
        ]);
        const retryShortSha = runGit(repoDir, ['rev-parse', 'HEAD']).slice(0, 7);

        // ZERO memories stored for retry-backoff.js in SQLite! Nudge still extracts the commit rationale live!
        const zeroSetupNudge = await handleProactiveNudge({
            project: projName,
            trigger: 'pre_edit',
            file_path: 'src/retry-backoff.js',
            code: '    return Math.min(30000, 250 * (2 ** attempt));'
        });
        const nudgeText = zeroSetupNudge.content[0].text;
        assert.match(nudgeText, new RegExp(`Rule #git:${retryShortSha}`));
        assert.match(nudgeText, /unbounded delays exceed the 45s load-balancer idle timeout/);
        assert.doesNotMatch(nudgeText, /Fixes #901/);

        // Developer can still silence `git:<shortSha>` via standard false_positive feedback!
        await handleProactiveNudge({
            project: projName,
            action: 'feedback',
            rule_id: `git:${retryShortSha}`,
            feedback: 'false_positive'
        });
        await handleProactiveNudge({
            project: projName,
            action: 'feedback',
            rule_id: `git:${retryShortSha}`,
            feedback: 'false_positive'
        });
        const silencedGitNudge = await handleProactiveNudge({
            project: projName,
            trigger: 'pre_edit',
            file_path: 'src/retry-backoff.js',
            code: '    return Math.min(30000, 250 * (2 ** attempt));'
        });
        assert.equal(silencedGitNudge.content[0].text, 'NO_NUDGES_REQUIRED');
    });

    await t.test('Wave 2C regressions: HEAD old-hunk blame, blame failure no-fake, SHA prefix, stateful hunks, glob bounds, path safety & stale-code timeout', async () => {
        const {
            findBlamedDiffMemories,
            scanSupersededStaleCode,
            normalizeRepoRelativePath
        } = await import('../src/git-alignment-guard.js');
        const { getProjectDb } = await import('../src/sqlite-engine.js');

        // 1. S3A-02: findBlamedDiffMemories passes 'HEAD' when blaming unified diff old-hunk coordinates
        const seenGitArgs = [];
        const db = await getProjectDb(projName);
        findBlamedDiffMemories(
            [
                'diff --git a/src/error-status.js b/src/error-status.js',
                '--- a/src/error-status.js',
                '+++ b/src/error-status.js',
                '@@ -2,2 +2,2 @@',
                '-  if (typeof code !== "number") return 500;',
                '+  if (!Number.isFinite(code)) return 500;'
            ].join('\n'),
            {
                targetProject: projName,
                projectDb: db,
                runGit: (args) => {
                    seenGitArgs.push(args);
                    return '';
                }
            }
        );
        assert.ok(seenGitArgs.length === 1, 'Expected single git blame invocation');
        assert.ok(seenGitArgs[0].includes('HEAD'), `Expected 'HEAD' revision in diff old-hunk blame args: ${JSON.stringify(seenGitArgs[0])}`);

        // 2. S3A-25: When git blame throws, static provenance line overlap must NOT emit fake blameMatched: true
        const overlapMem = await addMemory({
            project: projName,
            category: 'invariant',
            content: 'Keep error status guard on lines 1-4.',
            provenance: { file: 'src/error-status.js', start_line: 1, end_line: 4 },
            force: true
        });
        const blameThrowRes = findBlamedDiffMemories(
            [
                'diff --git a/src/error-status.js b/src/error-status.js',
                '--- a/src/error-status.js',
                '+++ b/src/error-status.js',
                '@@ -2,2 +2,2 @@',
                '-  if (typeof code !== "number") return 500;',
                '+  if (!Number.isFinite(code)) return 500;'
            ].join('\n'),
            {
                targetProject: projName,
                projectDb: db,
                runGit: () => {
                    throw new Error('fatal: bad revision or out of range');
                }
            }
        );
        assert.deepEqual(blameThrowRes, [], 'Failed git blame must never emit fake blameMatched citations');
        assert.ok(overlapMem.id);

        // 3. S3A-24: Conflicting longer SHA sharing a 7-char prefix must NOT match
        const prefix7 = commit1Sha.slice(0, 7);
        const wrongTail = commit1Sha[7] === 'a' ? 'b' : 'a';
        const conflictingLongSha = `${prefix7}${wrongTail}${'0'.repeat(32)}`;
        await addMemory({
            project: projName,
            category: 'decision',
            content: `Unrelated commit reference ${conflictingLongSha} sharing only 7-char prefix.`,
            force: true
        });
        const conflictBlameRes = findBlamedDiffMemories(
            [
                'diff --git a/src/error-status.js b/src/error-status.js',
                '--- a/src/error-status.js',
                '+++ b/src/error-status.js',
                '@@ -2,2 +2,2 @@',
                '-  if (typeof code !== "number") return 500;',
                '+  if (!Number.isFinite(code)) return 500;'
            ].join('\n'),
            {
                targetProject: projName,
                projectDb: db,
                runGit: () => `${commit1Sha} 2 2 1\nsummary fix: real commit\n`
            }
        );
        assert.equal(
            conflictBlameRes.some((m) => m.content.includes(conflictingLongSha)),
            false,
            'Conflicting longer SHA sharing 7-char prefix must not match'
        );

        // 4. S3A-09: Stateful parseDiffOldHunks ignores body lines starting with `--- `
        const bodyDashDiff = [
            'diff --git a/scripts/schema.sql b/scripts/schema.sql',
            '--- a/scripts/schema.sql',
            '+++ b/scripts/schema.sql',
            '@@ -1,3 +1,2 @@',
            ' SELECT 1;',
            '--- removed SQL comment',
            ' SELECT 2;',
            '@@ -10,2 +9,2 @@',
            '-SELECT 10;',
            '+SELECT 11;'
        ].join('\n');
        const parsedHunks = parseDiffOldHunks(bodyDashDiff);
        assert.deepEqual(parsedHunks.get('scripts/schema.sql'), [[1, 3], [10, 11]]);

        // 5. S3A-10: compileSafeCoChangeGlob rejects excessive wildcards and lengths
        assert.equal(compileSafeCoChangeGlob('*/'.repeat(12) + 'a.js').valid, false);
        assert.equal(compileSafeCoChangeGlob('a'.repeat(300)).valid, false);

        // 6. S3A-22 & S3A-23: normalizeRepoRelativePath rejects control chars and preserves a/ when stripDiffPrefix is false
        assert.equal(normalizeRepoRelativePath('a/util.js'), 'a/util.js');
        assert.equal(normalizeRepoRelativePath('a/util.js', { stripDiffPrefix: true }), 'util.js');
        assert.equal(normalizeRepoRelativePath('src/bad\nfile.js'), null);
        assert.equal(normalizeRepoRelativePath('src/bad\tfile.js'), null);

        // 7. S3A-04 & S3A-28: scanSupersededStaleCode sets budgetExceeded on timeout and passes --root to diff-tree
        const staleOld = await addMemory({
            project: projName,
            category: 'decision',
            content: 'Legacy unanchored root decision.',
            provenance: { commit: oldPoolCommitSha },
            force: true
        });
        await supersedeMemory({
            project: projName,
            id: staleOld.id,
            category: 'decision',
            content: 'Replaced root decision.'
        });
        const timeoutRes = scanSupersededStaleCode({
            targetProject: projName,
            projectDb: db,
            runGit: () => {
                const err = new Error('git timed out');
                err.code = 'ETIMEDOUT';
                throw err;
            }
        });
        assert.equal(timeoutRes.budgetExceeded, true);

        const staleArgs = [];
        scanSupersededStaleCode({
            targetProject: projName,
            projectDb: db,
            runGit: (args) => {
                staleArgs.push(args);
                return '';
            }
        });
        assert.ok(
            staleArgs.some((a) => a[0] === 'diff-tree' && a.includes('--root')),
            `Expected diff-tree --root call, got: ${JSON.stringify(staleArgs)}`
        );
    });

    await t.test('R01-L1 regressions: partial snippet trim, project isolation, node --require, abs paths, ambiguous quotes & incomplete git scan', async () => {
        const {
            extractProjectCoChangeRules,
            findBlamedDiffMemories,
            scanSupersededStaleCode
        } = await import('../src/git-alignment-guard.js');
        const { getProjectDb } = await import('../src/sqlite-engine.js');
        const db = await getProjectDb(projName);

        // #18: Partial snippets sharing line 1 or final '}' must NOT over-blame 200 unrelated lines
        const largeFile = [
            "import fs from 'node:fs';",
            ...Array.from({ length: 498 }, (_, i) => `const value_${i} = ${i};`),
            '}'
        ].join('\n');
        assert.deepEqual(
            resolvePreEditSnippetRanges(largeFile, 'const totallyDifferentA = 1;\nconst totallyDifferentB = 2;\n}'),
            []
        );
        // Sharing line 1 must fall through to step 3 (matching only line 1, NOT [[2, 201]])
        assert.deepEqual(
            resolvePreEditSnippetRanges(largeFile, "import fs from 'node:fs';\nconst newLineNotInFile = true;"),
            [[1, 1]]
        );

        // #11: Ordinary node --require CLI option must NOT trigger malformed co-change rule
        db.prepare(`
            INSERT INTO ide_agent_memory (project, category, content, status)
            VALUES (?, 'invariant', 'Always run node --require ./bootstrap.cjs before starting', 'ACTIVE')
        `).run(projName);
        const coParsed = extractProjectCoChangeRules({ projectDb: db, targetProject: projName });
        assert.equal(
            coParsed.malformedRules.some((r) => r.error && /when.*require/i.test(r.error)),
            false,
            'Ordinary node --require must not emit malformed co-change rule'
        );

        // #1 (git-alignment side): Project B rows must be excluded from A's co-change, blame, and stale-code queries
        db.prepare(`
            INSERT INTO ide_agent_nuggets (project, key, value, kind)
            VALUES ('other_proj_r01', 'cochange:other-proj-only', 'when: src/** | require: docs/other.md', 'project')
        `).run();
        const scopedCo = extractProjectCoChangeRules({ projectDb: db, targetProject: projName });
        assert.equal(scopedCo.rules.some((r) => r.id === 'cochange:other-proj-only'), false);

        // #13: Absolute in-repo file_path & absolute prov.file resolve cleanly for pre-edit blame attribution
        const absFilePath = path.join(repoDir, 'src', 'pool-config.js');
        db.prepare(`
            INSERT INTO ide_agent_memory (project, category, content, status, provenance)
            VALUES (?, 'invariant', 'Absolute provenance path test rule', 'ACTIVE', ?)
        `).run(projName, JSON.stringify({ file: absFilePath, start_line: 3, end_line: 3 }));
        const absBlame = findBlamedDiffMemories('    maxConnections: 24,', {
            filePath: absFilePath,
            targetProject: projName,
            projectDb: db
        });
        assert.ok(absBlame.some((m) => m.content.includes('Absolute provenance path test rule')), 'Expected absolute in-repo file_path & prov.file to resolve blame attribution');
        assert.ok(absBlame.every((m) => !m.ruleKey.startsWith('mem:') || Boolean(m._rawRow)), 'Blame memory entries must attach _rawRow');

        // #14: Ambiguous repeated duplicate quotations must NOT blame an unrelated occurrence
        const dupSha = 'd'.repeat(40);
        const dupOld = db.prepare(`
            INSERT INTO ide_agent_memory (project, category, content, status, superseded_by, provenance)
            VALUES (?, 'decision', 'Dup decision', 'SUPERSEDED', NULL, ?)
        `).run(
            projName,
            JSON.stringify({
                file: 'src/pool-config.js',
                start_line: 2,
                end_line: 2,
                quoted_sentence: 'return null;',
                commit: dupSha
            })
        ).lastInsertRowid;
        const dupRepl = db.prepare(`
            INSERT INTO ide_agent_memory (project, category, content, status)
            VALUES (?, 'decision', 'Dup replacement', 'ACTIVE')
        `).run(projName).lastInsertRowid;
        db.prepare(`UPDATE ide_agent_memory SET superseded_by = ? WHERE id = ?`).run(dupRepl, dupOld);

        const ambigRes = scanSupersededStaleCode({
            targetProject: projName,
            projectDb: db,
            runGit: (args) => {
                if (args[0] === 'show') {
                    return 'function a() {\n  const x = 1;\n}\nfunction b() {\n  return null;\n}\nfunction c() {\n  return null;\n}\n';
                }
                if (args[0] === 'blame') {
                    return `${dupSha} 5 5 1\nsummary old\n`;
                }
                return '';
            }
        });
        assert.equal(ambigRes.findings.some((f) => f.supersededId === dupOld), false, 'Ambiguous duplicate quote must not attribute unrelated line');
        assert.equal(ambigRes.scanIncomplete, true);

        // #15: Non-timeout git error reports budgetExceeded: false, scanIncomplete: true, scanErrorCount > 0
        const gitErrRes = scanSupersededStaleCode({
            targetProject: projName,
            projectDb: db,
            runGit: () => {
                throw new Error('git binary unavailable');
            }
        });
        assert.equal(gitErrRes.budgetExceeded, false);
        assert.equal(gitErrRes.scanIncomplete, true);
        assert.ok(gitErrRes.scanErrorCount >= 1);
    });

    await t.test('R02-L1 regressions: falsy targetProject isolation, nugget overrides, mixed tag/CLI cochange, exact abs paths & 2-line file ranges', async () => {
        const {
            extractProjectCoChangeRules,
            findBlamedDiffMemories,
            scanSupersededStaleCode
        } = await import('../src/git-alignment-guard.js');
        const { DatabaseSync } = await import('node:sqlite');

        // Carbon #1: Falsy targetProject on shared SQLite DB must scope to project IS NULL only
        const isoDb = new DatabaseSync(':memory:');
        try {
            isoDb.exec(`
                CREATE TABLE ide_agent_nuggets (
                    key TEXT,
                    project TEXT,
                    value TEXT,
                    kind TEXT,
                    updated_at TEXT
                );
                CREATE TABLE ide_agent_memory (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    project TEXT,
                    category TEXT,
                    content TEXT,
                    tags TEXT,
                    status TEXT,
                    superseded_by INTEGER,
                    provenance TEXT
                );
            `);
            isoDb.prepare(`INSERT INTO ide_agent_nuggets (key, project, value, kind, updated_at) VALUES ('cochange:projA', 'projA', 'when: src/** | require: docs/a.md', 'project', '2026-01-01')`).run();
            isoDb.prepare(`INSERT INTO ide_agent_nuggets (key, project, value, kind, updated_at) VALUES ('cochange:global', NULL, 'when: src/** | require: docs/g.md', 'global', '2026-01-01')`).run();
            isoDb.prepare(`INSERT INTO ide_agent_memory (project, category, content, tags, status) VALUES ('projA', 'invariant', 'ProjA rule --when src/** --require docs/ma.md', '[]', 'ACTIVE')`).run();
            isoDb.prepare(`INSERT INTO ide_agent_memory (project, category, content, tags, status) VALUES (NULL, 'invariant', 'Global rule --when src/** --require docs/mg.md', '[]', 'ACTIVE')`).run();

            const nullScoped = extractProjectCoChangeRules({ projectDb: isoDb, targetProject: null });
            assert.deepEqual(nullScoped.rules.map((r) => String(r.id)).sort(), ['2', 'cochange:global']);

            // Astra #2: Project override wins over global cochange nugget with same key
            isoDb.prepare(`INSERT INTO ide_agent_nuggets (key, project, value, kind, updated_at) VALUES ('cochange:docs', NULL, 'when: src/** | require: docs/global.md', 'global', '2026-01-01')`).run();
            isoDb.prepare(`INSERT INTO ide_agent_nuggets (key, project, value, kind, updated_at) VALUES ('cochange:docs', 'projA', 'when: src/** | require: docs/local.md', 'project', '2026-01-02')`).run();
            const projScoped = extractProjectCoChangeRules({ projectDb: isoDb, targetProject: 'projA' });
            const docsRules = projScoped.rules.filter((r) => r.id === 'cochange:docs');
            assert.equal(docsRules.length, 1);
            assert.deepEqual(docsRules[0].requireGlobs, ['docs/local.md']);

            // Astra #7: Mixed tag + CLI flag completion works for both directions
            isoDb.prepare(`INSERT INTO ide_agent_memory (project, category, content, tags, status) VALUES ('projA', 'invariant', 'Also update --require docs/mixed1.md', '["when:src/**"]', 'ACTIVE')`).run();
            isoDb.prepare(`INSERT INTO ide_agent_memory (project, category, content, tags, status) VALUES ('projA', 'invariant', 'Triggered for --when lib/**', '["require:docs/mixed2.md"]', 'ACTIVE')`).run();
            const mixedRes = extractProjectCoChangeRules({ projectDb: isoDb, targetProject: 'projA' });
            assert.equal(mixedRes.malformedRules.length, 0, `Unexpected malformed rules: ${JSON.stringify(mixedRes.malformedRules)}`);
            assert.ok(mixedRes.rules.some((r) => r.requireGlobs.includes('docs/mixed1.md') && r.whenGlobs.includes('src/**')));
            assert.ok(mixedRes.rules.some((r) => r.requireGlobs.includes('docs/mixed2.md') && r.whenGlobs.includes('lib/**')));

            // Carbon #1: falsy targetProject on stale-code scan excludes named project rows
            const staleSha = 'e'.repeat(40);
            const projOld = isoDb.prepare(`INSERT INTO ide_agent_memory (project, category, content, status, provenance) VALUES ('projA', 'decision', 'ProjA old', 'SUPERSEDED', ?)`).run(JSON.stringify({ file: 'src/a.js', commit: staleSha })).lastInsertRowid;
            const projNew = isoDb.prepare(`INSERT INTO ide_agent_memory (project, category, content, status) VALUES ('projA', 'decision', 'ProjA new', 'ACTIVE')`).run().lastInsertRowid;
            isoDb.prepare(`UPDATE ide_agent_memory SET superseded_by = ? WHERE id = ?`).run(projNew, projOld);
            const nullStale = scanSupersededStaleCode({ targetProject: null, projectDb: isoDb });
            assert.equal(nullStale.scanErrorCount, 0, 'falsy targetProject must not leak named-project superseded rows');
            assert.equal(nullStale.findings.length, 0);
        } finally {
            isoDb.close();
        }

        // Astra #8: Absolute <repo>/src/index.js must NOT match packages/app/src/index.js
        const nestedDir = path.join(repoDir, 'packages', 'app', 'src');
        fs.mkdirSync(nestedDir, { recursive: true });
        fs.writeFileSync(path.join(repoDir, 'src', 'index.js'), 'export const root = 1;\n');
        fs.writeFileSync(path.join(nestedDir, 'index.js'), 'export const nested = 1;\n');
        execFileSync('git', ['add', 'src/index.js', 'packages/app/src/index.js'], { cwd: repoDir });
        execFileSync('git', ['commit', '-m', 'add root and nested index'], { cwd: repoDir });

        const { getProjectDb } = await import('../src/sqlite-engine.js');
        const db = await getProjectDb(projName);
        const absRootIndex = path.join(repoDir, 'src', 'index.js');
        db.prepare(
            `INSERT INTO ide_agent_memory (project, category, content, status, provenance) VALUES (?, 'invariant', 'ROOT_INDEX_ABS_RULE_R02', 'ACTIVE', ?)`
        ).run(projName, JSON.stringify({ file: absRootIndex, start_line: 1, end_line: 1 }));
        const nestedDiff = [
            'diff --git a/packages/app/src/index.js b/packages/app/src/index.js',
            '--- a/packages/app/src/index.js',
            '+++ b/packages/app/src/index.js',
            '@@ -1 +1 @@',
            '-export const nested = 1;',
            '+export const nested = 2;'
        ].join('\n');
        const blameNested = findBlamedDiffMemories(nestedDiff, { targetProject: projName, projectDb: db });
        assert.equal(blameNested.some((m) => m.content.includes('ROOT_INDEX_ABS_RULE_R02')), false, 'Absolute root path must not match nested file');

        // Astra #8: Re-ratification also requires exact match when either path is absolute
        const ratSha = 'f'.repeat(40);
        const oldId = db.prepare(
            `INSERT INTO ide_agent_memory (project, category, content, status, provenance) VALUES (?, 'decision', 'Old root index decision', 'SUPERSEDED', ?)`
        ).run(projName, JSON.stringify({ file: absRootIndex, start_line: 1, end_line: 1, quoted_sentence: 'export const shared = 1;', commit: ratSha })).lastInsertRowid;
        const replId = db.prepare(
            `INSERT INTO ide_agent_memory (project, category, content, status, provenance) VALUES (?, 'decision', 'New nested index decision', 'ACTIVE', ?)`
        ).run(projName, JSON.stringify({ file: 'packages/app/src/index.js', start_line: 1, end_line: 1, quoted_sentence: 'export const shared = 1;' })).lastInsertRowid;
        db.prepare(`UPDATE ide_agent_memory SET superseded_by = ? WHERE id = ?`).run(replId, oldId);
        const ratRes = scanSupersededStaleCode({
            targetProject: projName,
            projectDb: db,
            runGit: (args) => {
                if (args[0] === 'show') return 'export const shared = 1;\n';
                if (args[0] === 'blame') return `${ratSha} 1 1 1\nsummary old\n`;
                return '';
            }
        });
        assert.ok(ratRes.findings.some((f) => f.supersededId === oldId), 'Nested file must not re-ratify absolute root file');

        // Astra #12: 2-line equal-length full-file replacement blames line 2 (not line 1)
        const twoLineFile = 'export const port = 80;\nexport const limit = 5;';
        const twoLineNext = 'export const port = 80;\nexport const limit = 10;';
        assert.deepEqual(resolvePreEditSnippetRanges(twoLineFile, twoLineNext), [[2, 2]]);

        // R03 Astra #11: Prefix-shortening replacement on line 2 of semicolon-free 2-line file returns [[2, 2]]
        const shortFile = "export const host = 'localhost'\nexport const port = 8080";
        const shortNext = "export const host = 'localhost'\nexport const port = 80";
        assert.deepEqual(resolvePreEditSnippetRanges(shortFile, shortNext), [[2, 2]]);

        // R03 Astra #3: Case-sensitive cochange nugget keys remain distinct across global and project scopes
        const caseDb = new DatabaseSync(':memory:');
        try {
            caseDb.exec(`
                CREATE TABLE ide_agent_nuggets (
                    key TEXT,
                    project TEXT,
                    value TEXT,
                    kind TEXT,
                    updated_at TEXT
                );
                CREATE TABLE ide_agent_memory (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    project TEXT,
                    category TEXT,
                    content TEXT,
                    tags TEXT,
                    status TEXT,
                    superseded_by INTEGER,
                    provenance TEXT
                );
            `);
            caseDb.prepare(`INSERT INTO ide_agent_nuggets (key, project, value, kind, updated_at) VALUES ('cochange:API', NULL, 'when: src/** | require: docs/capital.md', 'global', '2026-01-01')`).run();
            caseDb.prepare(`INSERT INTO ide_agent_nuggets (key, project, value, kind, updated_at) VALUES ('cochange:api', 'projA', 'when: src/** | require: docs/lower.md', 'project', '2026-01-02')`).run();

            // R03 Astra #4 / Carbon #1: JS runtime preload --require flags must NOT contaminate co-change alternatives
            caseDb.prepare(`
                INSERT INTO ide_agent_memory (project, category, content, tags, status)
                VALUES ('projA', 'invariant', 'Update --require docs/api.md and run node --require ./bootstrap.cjs', '["when:src/**"]', 'ACTIVE')
            `).run();
            caseDb.prepare(`
                INSERT INTO ide_agent_memory (project, category, content, tags, status)
                VALUES ('projA', 'invariant', 'Run node --no-warnings --require ./preload.cjs before tests', '["when:src/**"]', 'ACTIVE')
            `).run();

            const caseRes = extractProjectCoChangeRules({ projectDb: caseDb, targetProject: 'projA' });
            const apiUpper = caseRes.rules.find((r) => r.id === 'cochange:API');
            const apiLower = caseRes.rules.find((r) => r.id === 'cochange:api');
            assert.ok(apiUpper, 'Global cochange:API must survive alongside project cochange:api');
            assert.deepEqual(apiUpper.requireGlobs, ['docs/capital.md']);
            assert.ok(apiLower, 'Project cochange:api must survive');
            assert.deepEqual(apiLower.requireGlobs, ['docs/lower.md']);

            const mixedPreloadRule = caseRes.rules.find((r) => r.description && r.description.includes('docs/api.md'));
            assert.ok(mixedPreloadRule, 'Rule with real --require docs/api.md must be parsed');
            assert.deepEqual(mixedPreloadRule.requireGlobs, ['docs/api.md']);
            assert.equal(caseRes.rules.some((r) => r.requireGlobs.includes('./preload.cjs')), false, 'Node preload flag must not create a co-change rule');
        } finally {
            caseDb.close();
        }

        // R03 Astra #5: Absolute <repo>/packages/app/src/index.js and project-relative src/index.js re-ratify same file
        const nestedProjDir = path.join(repoDir, 'packages', 'app');
        const absNestedIndex = path.join(nestedProjDir, 'src', 'index.js');
        const nestedProjName = `nested_app_${process.pid}_${Date.now()}`;
        const nestedHomelab = path.join(tmpHomelab, 'homelab-nested');
        fs.mkdirSync(path.join(nestedHomelab, 'projects'), { recursive: true });
        try { fs.symlinkSync(nestedProjDir, path.join(nestedHomelab, 'projects', nestedProjName)); } catch {}
        const prevHomelabR03 = process.env.HOMELAB_PATH;
        process.env.HOMELAB_PATH = nestedHomelab;
        try {
            const r03Sha = 'a'.repeat(40);
            const r03Old = db.prepare(
                `INSERT INTO ide_agent_memory (project, category, content, status, provenance) VALUES (?, 'decision', 'Old nested abs', 'SUPERSEDED', ?)`
            ).run(nestedProjName, JSON.stringify({ file: absNestedIndex, start_line: 1, end_line: 1, quoted_sentence: 'export const nested = 1;', commit: r03Sha })).lastInsertRowid;
            const r03New = db.prepare(
                `INSERT INTO ide_agent_memory (project, category, content, status, provenance) VALUES (?, 'decision', 'New nested rel', 'ACTIVE', ?)`
            ).run(nestedProjName, JSON.stringify({ file: 'src/index.js', start_line: 1, end_line: 1, quoted_sentence: 'export const nested = 1;' })).lastInsertRowid;
            db.prepare(`UPDATE ide_agent_memory SET superseded_by = ? WHERE id = ?`).run(r03New, r03Old);
            const r03Res = scanSupersededStaleCode({
                targetProject: nestedProjName,
                projectDb: db,
                runGit: (args) => {
                    if (args[0] === 'show') return 'export const nested = 1;\n';
                    if (args[0] === 'blame') return `${r03Sha} 1 1 1\nsummary old\n`;
                    return '';
                }
            });
            assert.equal(r03Res.findings.some((f) => f.supersededId === r03Old), false, 'Absolute nested path and project-relative src/index.js must re-ratify the same file');

            // Reverse direction: old relative, replacement absolute
            const r03Old2 = db.prepare(
                `INSERT INTO ide_agent_memory (project, category, content, status, provenance) VALUES (?, 'decision', 'Old nested rel', 'SUPERSEDED', ?)`
            ).run(nestedProjName, JSON.stringify({ file: 'src/index.js', start_line: 1, end_line: 1, quoted_sentence: 'export const nested = 1;', commit: r03Sha })).lastInsertRowid;
            const r03New2 = db.prepare(
                `INSERT INTO ide_agent_memory (project, category, content, status, provenance) VALUES (?, 'decision', 'New nested abs', 'ACTIVE', ?)`
            ).run(nestedProjName, JSON.stringify({ file: absNestedIndex, start_line: 1, end_line: 1, quoted_sentence: 'export const nested = 1;' })).lastInsertRowid;
            db.prepare(`UPDATE ide_agent_memory SET superseded_by = ? WHERE id = ?`).run(r03New2, r03Old2);
            const r03Res2 = scanSupersededStaleCode({
                targetProject: nestedProjName,
                projectDb: db,
                runGit: (args) => {
                    if (args[0] === 'show') return 'export const nested = 1;\n';
                    if (args[0] === 'blame') return `${r03Sha} 1 1 1\nsummary old\n`;
                    return '';
                }
            });
            assert.equal(r03Res2.findings.some((f) => f.supersededId === r03Old2), false, 'Project-relative src/index.js and absolute nested path must re-ratify the same file');

            // R04-L1 Astra #2: Boolean runtime flags (--no-warnings) take 0 args and script operand ends runtime option parsing
            const r04Db = new DatabaseSync(':memory:');
            try {
                r04Db.exec(`
                    CREATE TABLE ide_agent_memory (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        project TEXT,
                        category TEXT,
                        content TEXT,
                        tags TEXT,
                        status TEXT,
                        superseded_by INTEGER,
                        provenance TEXT
                    );
                `);
                r04Db.prepare(`
                    INSERT INTO ide_agent_memory (project, category, content, tags, status)
                    VALUES ('projA', 'invariant', 'node --no-warnings check.js --when src/** --require docs/api.md', '[]', 'ACTIVE')
                `).run();
                // R04-L1 Astra #3 / Carbon #3: Quote-aware shell tokenization & backslash line continuations skip both preloads
                r04Db.prepare(`
                    INSERT INTO ide_agent_memory (project, category, content, tags, status)
                    VALUES ('projA', 'invariant', 'Update --require docs/dq.md and run node --require "./first file.cjs" --require ./bootstrap.cjs', '["when:src/**"]', 'ACTIVE')
                `).run();
                r04Db.prepare(`
                    INSERT INTO ide_agent_memory (project, category, content, tags, status)
                    VALUES ('projA', 'invariant', 'Update --require docs/sq.md and run node --require ''./first file.cjs'' --require ./sq-boot.cjs', '["when:src/**"]', 'ACTIVE')
                `).run();
                r04Db.prepare(`
                    INSERT INTO ide_agent_memory (project, category, content, tags, status)
                    VALUES ('projA', 'invariant', 'Update --require docs/bt.md and run node --require \`./first file.cjs\` --require ./bt-boot.cjs', '["when:src/**"]', 'ACTIVE')
                `).run();
                r04Db.prepare(`
                    INSERT INTO ide_agent_memory (project, category, content, tags, status)
                    VALUES ('projA', 'invariant', 'Update --require docs/bs.md and run node --require ./first\\ file.cjs --require ./bs-boot.cjs', '["when:src/**"]', 'ACTIVE')
                `).run();
                r04Db.prepare(`
                    INSERT INTO ide_agent_memory (project, category, content, tags, status)
                    VALUES ('projA', 'invariant', 'Update --require docs/cont.md and run node --require ./first.cjs \\\n  --require ./cont-boot.cjs', '["when:src/**"]', 'ACTIVE')
                `).run();
                r04Db.prepare(`
                    INSERT INTO ide_agent_memory (project, category, content, tags, status)
                    VALUES ('projA', 'invariant', 'Run node --no-warnings --require ./still-preload.cjs before tests', '["when:src/**"]', 'ACTIVE')
                `).run();

                const r04Rules = extractProjectCoChangeRules({ projectDb: r04Db, targetProject: 'projA' }).rules;
                const scriptRule = r04Rules.find((r) => r.description.includes('check.js'));
                assert.ok(scriptRule, 'node --no-warnings check.js --when src/** --require docs/api.md must extract rule');
                assert.deepEqual(scriptRule.whenGlobs, ['src/**']);
                assert.deepEqual(scriptRule.requireGlobs, ['docs/api.md']);

                for (const [doc, boot] of [
                    ['docs/dq.md', './bootstrap.cjs'],
                    ['docs/sq.md', './sq-boot.cjs'],
                    ['docs/bt.md', './bt-boot.cjs'],
                    ['docs/bs.md', './bs-boot.cjs'],
                    ['docs/cont.md', './cont-boot.cjs']
                ]) {
                    const rule = r04Rules.find((r) => r.description.includes(doc));
                    assert.ok(rule, `Expected rule for ${doc}`);
                    assert.deepEqual(rule.requireGlobs, [doc], `Preload ${boot} must not contaminate ${doc}`);
                }
                assert.equal(r04Rules.some((r) => r.requireGlobs.includes('./still-preload.cjs')), false);
            } finally {
                r04Db.close();
            }

            // R04-L1 Astra #4: Real non-symlink nested project root (<repo>/packages/app) verifies HEAD-only re-ratification,
            // project-root precedence, and deadline propagation (without vacuous resolveProjectGitContext === null)
            const prevProjDir = process.env.KRUSCH_PROJECTS_DIR;
            process.env.KRUSCH_PROJECTS_DIR = path.join(repoDir, 'packages');
            const realNestedName = 'app';
            const r04RealDb = new DatabaseSync(':memory:');
            try {
                r04RealDb.exec(`
                    CREATE TABLE ide_agent_memory (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        project TEXT,
                        category TEXT,
                        content TEXT,
                        status TEXT,
                        superseded_by INTEGER,
                        provenance TEXT
                    );
                `);
                const absHeadOnlyNested = path.join(nestedProjDir, 'src', 'head-only.js');
                const r04Sha = 'c'.repeat(40);
                const r04HeadOld1 = r04RealDb.prepare(
                    `INSERT INTO ide_agent_memory (project, category, content, status, provenance) VALUES (?, 'decision', 'Old head-only abs', 'SUPERSEDED', ?)`
                ).run(realNestedName, JSON.stringify({ file: absHeadOnlyNested, start_line: 1, end_line: 1, quoted_sentence: 'export const headOnly = 1;', commit: r04Sha })).lastInsertRowid;
                const r04HeadNew1 = r04RealDb.prepare(
                    `INSERT INTO ide_agent_memory (project, category, content, status, provenance) VALUES (?, 'decision', 'New head-only rel', 'ACTIVE', ?)`
                ).run(realNestedName, JSON.stringify({ file: 'src/head-only.js', start_line: 1, end_line: 1, quoted_sentence: 'export const headOnly = 1;' })).lastInsertRowid;
                r04RealDb.prepare(`UPDATE ide_agent_memory SET superseded_by = ? WHERE id = ?`).run(r04HeadNew1, r04HeadOld1);

                const r04HeadOld2 = r04RealDb.prepare(
                    `INSERT INTO ide_agent_memory (project, category, content, status, provenance) VALUES (?, 'decision', 'Old head-only rel', 'SUPERSEDED', ?)`
                ).run(realNestedName, JSON.stringify({ file: 'src/head-only.js', start_line: 1, end_line: 1, quoted_sentence: 'export const headOnly = 1;', commit: r04Sha })).lastInsertRowid;
                const r04HeadNew2 = r04RealDb.prepare(
                    `INSERT INTO ide_agent_memory (project, category, content, status, provenance) VALUES (?, 'decision', 'New head-only abs', 'ACTIVE', ?)`
                ).run(realNestedName, JSON.stringify({ file: absHeadOnlyNested, start_line: 1, end_line: 1, quoted_sentence: 'export const headOnly = 1;' })).lastInsertRowid;
                r04RealDb.prepare(`UPDATE ide_agent_memory SET superseded_by = ? WHERE id = ?`).run(r04HeadNew2, r04HeadOld2);

                let lsTreeCalls = 0;
                const headOnlyRunGit = (args) => {
                    if (args[0] === 'ls-tree') {
                        lsTreeCalls += 1;
                        const target = args[args.length - 1];
                        if (target === 'packages/app/src/head-only.js') {
                            return `100644 blob ${'d'.repeat(40)} 32\tpackages/app/src/head-only.js\n`;
                        }
                        return '';
                    }
                    if (args[0] === 'show') return 'export const headOnly = 1;\n';
                    if (args[0] === 'blame') return `${r04Sha} 1 1 1\nsummary old\n`;
                    return '';
                };
                const r04HeadRes = scanSupersededStaleCode({
                    targetProject: realNestedName,
                    projectDb: r04RealDb,
                    runGit: headOnlyRunGit
                });
                assert.ok(lsTreeCalls >= 2, `Expected HEAD ls-tree resolution to run for both directions, got ${lsTreeCalls}`);
                assert.equal(r04HeadRes.scanIncomplete, false, 'HEAD-only re-ratification scan must complete cleanly');
                assert.equal(r04HeadRes.findings.some((f) => f.supersededId === r04HeadOld1), false, 'HEAD-only abs -> rel must re-ratify');
                assert.equal(r04HeadRes.findings.some((f) => f.supersededId === r04HeadOld2), false, 'HEAD-only rel -> abs must re-ratify');

                // Verify non-vacuous detection & project-root precedence when both root and nested HEAD-only paths exist
                const r04PrecOld = r04RealDb.prepare(
                    `INSERT INTO ide_agent_memory (project, category, content, status, provenance) VALUES (?, 'decision', 'Root head-only abs', 'SUPERSEDED', ?)`
                ).run(realNestedName, JSON.stringify({ file: path.join(repoDir, 'src', 'head-only.js'), start_line: 1, end_line: 1, quoted_sentence: 'export const headOnly = 1;', commit: r04Sha })).lastInsertRowid;
                const r04PrecNew = r04RealDb.prepare(
                    `INSERT INTO ide_agent_memory (project, category, content, status, provenance) VALUES (?, 'decision', 'Nested head-only rel', 'ACTIVE', ?)`
                ).run(realNestedName, JSON.stringify({ file: 'src/head-only.js', start_line: 1, end_line: 1, quoted_sentence: 'export const headOnly = 1;' })).lastInsertRowid;
                r04RealDb.prepare(`UPDATE ide_agent_memory SET superseded_by = ? WHERE id = ?`).run(r04PrecNew, r04PrecOld);
                const r04PrecRes = scanSupersededStaleCode({
                    targetProject: realNestedName,
                    projectDb: r04RealDb,
                    runGit: (args) => {
                        if (args[0] === 'ls-tree') {
                            const target = args[args.length - 1];
                            return `100644 blob ${'d'.repeat(40)} 32\t${target}\n`;
                        }
                        if (args[0] === 'show') return 'export const headOnly = 1;\n';
                        if (args[0] === 'blame') return `${r04Sha} 1 1 1\nsummary old\n`;
                        return '';
                    }
                });
                assert.equal(r04PrecRes.scanIncomplete, false);
                assert.ok(r04PrecRes.findings.some((f) => f.supersededId === r04PrecOld), 'Project-root precedence must prevent nested src/head-only.js from re-ratifying repo-root src/head-only.js');

                // Deadline timeout during HEAD-only re-ratification propagates budgetExceeded
                const r04TimeoutRes = scanSupersededStaleCode({
                    targetProject: realNestedName,
                    projectDb: r04RealDb,
                    runGit: (args) => {
                        if (args[0] === 'ls-tree') {
                            const err = new Error('git timed out');
                            err.code = 'ETIMEDOUT';
                            throw err;
                        }
                        return '';
                    }
                });
                assert.equal(r04TimeoutRes.budgetExceeded, true, 'Timeout during HEAD-only re-ratification must set budgetExceeded');

                // R05-L1 Carbon #3 / Astra #3: Per-runtime value flags, case-sensitive short flags, and Node --disable-warning
                const r05Db = new DatabaseSync(':memory:');
                try {
                    r05Db.exec(`
                        CREATE TABLE ide_agent_memory (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            project TEXT,
                            category TEXT,
                            content TEXT,
                            tags TEXT,
                            status TEXT,
                            superseded_by INTEGER,
                            provenance TEXT
                        );
                    `);
                    r05Db.prepare(`
                        INSERT INTO ide_agent_memory (project, category, content, tags, status)
                        VALUES ('projA', 'invariant', 'Update --require docs/dw.md and run node --disable-warning ExperimentalWarning --require ./boot.cjs app.js', '["when:src/**"]', 'ACTIVE')
                    `).run();
                    r05Db.prepare(`
                        INSERT INTO ide_agent_memory (project, category, content, tags, status)
                        VALUES ('projA', 'invariant', 'node -c check.js --when src/** --require docs/node-c.md', '[]', 'ACTIVE')
                    `).run();
                    r05Db.prepare(`
                        INSERT INTO ide_agent_memory (project, category, content, tags, status)
                        VALUES ('projA', 'invariant', 'node -E check.js --when src/** --require docs/node-E.md', '[]', 'ACTIVE')
                    `).run();
                    r05Db.prepare(`
                        INSERT INTO ide_agent_memory (project, category, content, tags, status)
                        VALUES ('projA', 'invariant', 'Update --require docs/bun-c.md and run bun -c bunfig.toml --require ./bun-boot.cjs app.ts', '["when:src/**"]', 'ACTIVE')
                    `).run();
                    // R05-L1 Carbon #2 / Astra #4: Unquoted --flag="value" and quoted executable tokens
                    r05Db.prepare(`
                        INSERT INTO ide_agent_memory (project, category, content, tags, status)
                        VALUES ('projA', 'invariant', 'Update --require docs/eqq.md and run node --require="./first.cjs" --env-file=".env" --eval="1" --require ./eqq-boot.cjs app.js', '["when:src/**"]', 'ACTIVE')
                    `).run();
                    r05Db.prepare(`
                        INSERT INTO ide_agent_memory (project, category, content, tags, status)
                        VALUES ('projA', 'invariant', 'Update --require docs/qexe.md and run "/usr/bin/node" --require ./qexe-boot.cjs app.js', '["when:src/**"]', 'ACTIVE')
                    `).run();

                    const r05Rules = extractProjectCoChangeRules({ projectDb: r05Db, targetProject: 'projA' }).rules;
                    for (const doc of ['docs/dw.md', 'docs/node-c.md', 'docs/node-E.md', 'docs/bun-c.md', 'docs/eqq.md', 'docs/qexe.md']) {
                        const rule = r05Rules.find((r) => r.description.includes(doc));
                        assert.ok(rule, `Expected rule for ${doc}`);
                        assert.deepEqual(rule.requireGlobs, [doc], `Runtime preload must not contaminate ${doc}`);
                    }
                    assert.equal(r05Rules.some((r) => r.requireGlobs.includes('./boot.cjs')), false);
                    assert.equal(r05Rules.some((r) => r.requireGlobs.includes('./bun-boot.cjs')), false);
                    assert.equal(r05Rules.some((r) => r.requireGlobs.includes('./eqq-boot.cjs')), false);
                    assert.equal(r05Rules.some((r) => r.requireGlobs.includes('./qexe-boot.cjs')), false);

                    // R05-L1 Astra #5: Root worktree file must NOT shadow nested HEAD-only file during re-ratification or stale-scan target selection
                    const rootOnlyShadow = path.join(repoDir, 'src', 'shadow.js');
                    const nestedHeadShadow = path.join(nestedProjDir, 'src', 'shadow.js');
                    fs.writeFileSync(rootOnlyShadow, 'export const rootShadow = 1;\n');
                    assert.equal(fs.existsSync(nestedHeadShadow), false);

                    const r05Sha = 'b'.repeat(40);
                    // Case 1: Superseded abs nested (HEAD-only) + replacement rel src/shadow.js -> MUST re-ratify (not stale!)
                    const shOld1 = r05Db.prepare(
                        `INSERT INTO ide_agent_memory (project, category, content, status, provenance) VALUES (?, 'decision', 'Old nested abs shadow', 'SUPERSEDED', ?)`
                    ).run(realNestedName, JSON.stringify({ file: nestedHeadShadow, start_line: 1, end_line: 1, quoted_sentence: 'export const sharedShadow = 1;', commit: r05Sha })).lastInsertRowid;
                    const shNew1 = r05Db.prepare(
                        `INSERT INTO ide_agent_memory (project, category, content, status, provenance) VALUES (?, 'decision', 'New nested rel shadow', 'ACTIVE', ?)`
                    ).run(realNestedName, JSON.stringify({ file: 'src/shadow.js', start_line: 1, end_line: 1, quoted_sentence: 'export const sharedShadow = 1;' })).lastInsertRowid;
                    r05Db.prepare(`UPDATE ide_agent_memory SET superseded_by = ? WHERE id = ?`).run(shNew1, shOld1);

                    // Case 2: Superseded abs root (worktree) + replacement rel src/shadow.js -> MUST NOT re-ratify (stale!)
                    const shOld2 = r05Db.prepare(
                        `INSERT INTO ide_agent_memory (project, category, content, status, provenance) VALUES (?, 'decision', 'Old root abs shadow', 'SUPERSEDED', ?)`
                    ).run(realNestedName, JSON.stringify({ file: rootOnlyShadow, start_line: 1, end_line: 1, quoted_sentence: 'export const sharedShadow = 1;', commit: r05Sha })).lastInsertRowid;
                    const shNew2 = r05Db.prepare(
                        `INSERT INTO ide_agent_memory (project, category, content, status, provenance) VALUES (?, 'decision', 'New nested rel shadow 2', 'ACTIVE', ?)`
                    ).run(realNestedName, JSON.stringify({ file: 'src/shadow.js', start_line: 1, end_line: 1, quoted_sentence: 'export const sharedShadow = 1;' })).lastInsertRowid;
                    r05Db.prepare(`UPDATE ide_agent_memory SET superseded_by = ? WHERE id = ?`).run(shNew2, shOld2);

                    // Case 3: Stale-scan target selection for rel src/shadow.js MUST blame packages/app/src/shadow.js (HEAD), not root src/shadow.js
                    const shOld3 = r05Db.prepare(
                        `INSERT INTO ide_agent_memory (project, category, content, status, provenance) VALUES (?, 'decision', 'Old nested rel target', 'SUPERSEDED', ?)`
                    ).run(realNestedName, JSON.stringify({ file: 'src/shadow.js', start_line: 1, end_line: 1, quoted_sentence: 'export const sharedShadow = 1;', commit: r05Sha })).lastInsertRowid;
                    const shNew3 = r05Db.prepare(
                        `INSERT INTO ide_agent_memory (project, category, content, status) VALUES (?, 'decision', 'New unanchored target', 'ACTIVE')`
                    ).run(realNestedName).lastInsertRowid;
                    r05Db.prepare(`UPDATE ide_agent_memory SET superseded_by = ? WHERE id = ?`).run(shNew3, shOld3);

                    const r05ShadowRes = scanSupersededStaleCode({
                        targetProject: realNestedName,
                        projectDb: r05Db,
                        runGit: (args) => {
                            if (args[0] === 'ls-tree') {
                                const target = args[args.length - 1];
                                if (target === 'packages/app/src/shadow.js' || target === 'src/shadow.js') {
                                    return `100644 blob ${'e'.repeat(40)} 32\t${target}\n`;
                                }
                                return '';
                            }
                            if (args[0] === 'show') return 'export const sharedShadow = 1;\n';
                            if (args[0] === 'blame') return `${r05Sha} 1 1 1\nsummary old\n`;
                            return '';
                        }
                    });
                    assert.equal(r05ShadowRes.scanIncomplete, false);
                    assert.equal(r05ShadowRes.findings.some((f) => f.supersededId === shOld1), false, 'Nested HEAD file must beat root worktree file for re-ratification');
                    assert.ok(r05ShadowRes.findings.some((f) => f.supersededId === shOld2), 'Nested HEAD rel path must NOT re-ratify root worktree abs path');
                    const relTargetFinding = r05ShadowRes.findings.find((f) => f.supersededId === shOld3);
                    assert.ok(relTargetFinding, 'Expected stale finding for nested rel target');
                    assert.equal(relTargetFinding.files[0].file, 'packages/app/src/shadow.js', 'Stale-scan target selection must pick nested HEAD file before root worktree file');

                    // R06-L1 Astra #1 & #2: ts-node -O / --compilerOptions and co-change flag operands before runtime detection
                    const r06Db = new DatabaseSync(':memory:');
                    try {
                        r06Db.exec(`
                            CREATE TABLE ide_agent_memory (
                                id INTEGER PRIMARY KEY AUTOINCREMENT,
                                project TEXT,
                                category TEXT,
                                content TEXT,
                                tags TEXT,
                                status TEXT,
                                superseded_by INTEGER,
                                provenance TEXT
                            );
                        `);
                        r06Db.prepare(`
                            INSERT INTO ide_agent_memory (project, category, content, tags, status)
                            VALUES ('projA', 'invariant', 'Update --require docs/tsnode-o.md and run ts-node -O ''{"module":"CommonJS"}'' --require ./boot.cjs app.ts', '["when:src/**"]', 'ACTIVE')
                        `).run();
                        r06Db.prepare(`
                            INSERT INTO ide_agent_memory (project, category, content, tags, status)
                            VALUES ('projA', 'invariant', 'Update --require docs/tsnode-co.md and run ts-node --compilerOptions ''{"module":"CommonJS"}'' --require ./co-boot.cjs app.ts', '["when:src/**"]', 'ACTIVE')
                        `).run();
                        r06Db.prepare(`
                            INSERT INTO ide_agent_memory (project, category, content, tags, status)
                            VALUES ('projA', 'invariant', '--when "bin/node" --require docs/quoted-when-node.md', '[]', 'ACTIVE')
                        `).run();
                        r06Db.prepare(`
                            INSERT INTO ide_agent_memory (project, category, content, tags, status)
                            VALUES ('projA', 'invariant', '--when=bin/node --require docs/eq-when-node.md', '["when:src/**"]', 'ACTIVE')
                        `).run();
                        r06Db.prepare(`
                            INSERT INTO ide_agent_memory (project, category, content, tags, status)
                            VALUES ('projA', 'invariant', 'Update --require docs/still-qexe.md and run "/usr/local/bin/node" --require ./still-qexe-boot.js app.js', '["when:src/**"]', 'ACTIVE')
                        `).run();
                        r06Db.prepare(`
                            INSERT INTO ide_agent_memory (project, category, content, tags, status)
                            VALUES ('projA', 'invariant', 'Co-change (--when "bin/node" --require "docs/paren-when.md")', '[]', 'ACTIVE')
                        `).run();

                        const r06Rules = extractProjectCoChangeRules({ projectDb: r06Db, targetProject: 'projA' }).rules;
                        for (const doc of ['docs/tsnode-o.md', 'docs/tsnode-co.md', 'docs/quoted-when-node.md', 'docs/eq-when-node.md', 'docs/still-qexe.md', 'docs/paren-when.md']) {
                            const rule = r06Rules.find((r) => r.description.includes(doc));
                            assert.ok(rule, `Expected rule for ${doc}`);
                            assert.deepEqual(rule.requireGlobs, [doc], `Unexpected requireGlobs for ${doc}`);
                        }
                        const parenWhenRule = r06Rules.find((r) => r.description.includes('docs/paren-when.md'));
                        assert.deepEqual(parenWhenRule.whenGlobs, ['bin/node'], 'Parenthesized --when must keep bin/node operand');
                        assert.equal(r06Rules.some((r) => r.requireGlobs.includes('./boot.cjs')), false);
                        assert.equal(r06Rules.some((r) => r.requireGlobs.includes('./co-boot.cjs')), false);
                        assert.equal(r06Rules.some((r) => r.requireGlobs.includes('./still-qexe-boot.js')), false);

                        // R06-L1 Astra #3 / Carbon #2: diff-tree paths retain repo-root coordinates even if nested HEAD file exists
                        const dtOld = r06Db.prepare(
                            `INSERT INTO ide_agent_memory (project, category, content, status, provenance) VALUES (?, 'decision', 'Root diff-tree commit', 'SUPERSEDED', ?)`
                        ).run(realNestedName, JSON.stringify({ commit: r05Sha })).lastInsertRowid;
                        const dtNew = r06Db.prepare(
                            `INSERT INTO ide_agent_memory (project, category, content, status) VALUES (?, 'decision', 'Replacement decision', 'ACTIVE')`
                        ).run(realNestedName).lastInsertRowid;
                        r06Db.prepare(`UPDATE ide_agent_memory SET superseded_by = ? WHERE id = ?`).run(dtNew, dtOld);
                        const blamedTargets = [];
                        const dtRes = scanSupersededStaleCode({
                            targetProject: realNestedName,
                            projectDb: r06Db,
                            runGit: (args) => {
                                if (args[0] === 'diff-tree') return 'src/shadow.js\n';
                                if (args[0] === 'ls-tree') {
                                    const target = args[args.length - 1];
                                    if (target === 'packages/app/src/shadow.js') {
                                        return `100644 blob ${'e'.repeat(40)} 32\tpackages/app/src/shadow.js\n`;
                                    }
                                    return '';
                                }
                                if (args[0] === 'blame') {
                                    const target = args[args.length - 1];
                                    blamedTargets.push(target);
                                    if (target === 'src/shadow.js') return `${r05Sha} 1 1 1\nsummary old\n`;
                                    return `${'f'.repeat(40)} 1 1 1\nsummary other\n`;
                                }
                                return '';
                            }
                        });
                        assert.equal(dtRes.scanIncomplete, false);
                        assert.deepEqual(blamedTargets, ['src/shadow.js'], 'diff-tree path must keep repo-root coordinates');
                        const dtFinding = dtRes.findings.find((f) => f.supersededId === dtOld);
                        assert.ok(dtFinding, 'Expected stale finding for root src/shadow.js');
                        assert.equal(dtFinding.files[0].file, 'src/shadow.js');
                    } finally {
                        r06Db.close();
                    }
                } finally {
                    r05Db.close();
                }
            } finally {
                r04RealDb.close();
                if (prevProjDir === undefined) delete process.env.KRUSCH_PROJECTS_DIR;
                else process.env.KRUSCH_PROJECTS_DIR = prevProjDir;
            }
        } finally {
            if (prevHomelabR03 === undefined) delete process.env.HOMELAB_PATH;
            else process.env.HOMELAB_PATH = prevHomelabR03;
        }
    });
});
