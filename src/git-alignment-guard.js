/**
 * @module git-alignment-guard
 * Zero-LLM deterministic Git & Co-Change alignment guards for krusch-context-mcp:
 *
 * 1. Old-Hunk & Pre-Edit Snippet `git blame -w -M` Attribution (INV-ALIGN-BLAME-01):
 *    Parses `@@ -start,count` old-side hunks from unified diffs OR locates verbatim /
 *    prefix-suffix modified line spans on `pre_edit` snippets, runs a single batched
 *    `git blame -w -M --porcelain` per file (zero shell interpolation, fail-open deadline),
 *    and joins authoring commit SHAs / explicit PR numbers / overlapping line spans against
 *    project-scoped active memories (`decision`, `invariant`, `blocker`, `bug`).
 *
 * 2. Reverse Supersession `stale-code` Scanner (INV-ALIGN-STALE-02):
 *    Walks `SUPERSEDED -> ACTIVE` lineage (`superseded_by`) that carries a commit SHA,
 *    exempts code explicitly re-ratified by the active replacement (`anchor_hash` or
 *    `quoted_sentence` parity), scopes blame to `[start_line, end_line]` / `quoted_sentence`
 *    when span-anchored, and scans `HEAD` via `git blame -w -M --porcelain` to pinpoint
 *    surviving stale lines.
 *
 * 3. Deterministic Co-Change Companion-File Gate (INV-ALIGN-COCHANGE-03):
 *    Evaluates `--when <glob> --require <glob>` companion-file invariants against
 *    multi-file / pre-commit unified diffs (including quoted paths, `git mv` renames, and
 *    `git cp` copies) with zero LLM calls, and surfaces malformed rule syntax explicitly.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { findGitRoot } from './project-helper.js';
import { resolveProjectPath } from './sqlite-engine.js';
import { sliceUtf16Safe } from './text-utils.js';

const PROSE_EXTENSIONS = /\.(?:md|mdx|markdown|txt|rst|adoc)$/i;
const CODE_EXTENSIONS = /\.[a-z][a-z0-9]*$/i;
const PROSE_BASENAMES = /^(?:readme|licen[sc]e|copying|notice|authors|contributors|changelog|changes|history|news|security|code_of_conduct|contributing)(?:[-.].+)?$/i;
const LOCKFILE_NAMES = new Set([
    'package-lock.json',
    'npm-shrinkwrap.json',
    'yarn.lock',
    'pnpm-lock.yaml',
    'bun.lockb',
    'cargo.lock',
    'gemfile.lock',
    'poetry.lock',
    'uv.lock',
    'composer.lock',
    'go.sum'
]);

/** Mechanical commit prefixes whose PR/commit numbers should not trigger behavioral PR-only matches. */
const MECHANICAL_COMMIT_SUBJECT_RE = /^(?:style|docs|chore|ci|build|test)(?:\([^)]*\))?!?:\s/i;

export const DEFAULT_BLAME_BUDGET_MS = 1500;
export const DEFAULT_STALE_BUDGET_MS = 2000;
const MAX_BLAME_FILES = 3;
const MAX_HUNK_LINES = 200;
const MAX_SNIPPET_OCCURRENCES = 3;
const MAX_STALE_FILES_PER_DECISION = 10;
const MAX_BLAMEABLE_FILE_BYTES = 262_144;
const UNCOMMITTED_ZERO_SHA_RE = /^0{40}(?:0{24})?$/;
const HEX_SHA_RE = /^[0-9a-f]{7,64}$/i;
const MAX_COCHANGE_GLOB_LENGTH = 256;
const MAX_COCHANGE_WILDCARDS = 8;

const BLAME_CATEGORY_RANK = {
    blocker: 4,
    invariant: 3,
    decision: 2,
    bug: 1,
    nugget: 0
};

function isGitTimeoutError(err) {
    if (!err) return false;
    return err.code === 'ETIMEDOUT' || err.killed === true || /timed?\s*out/i.test(String(err.message || ''));
}

function hasTableColumn(db, tableName, colName) {
    if (!db || typeof db.prepare !== 'function') return false;
    try {
        const cols = db.prepare(`PRAGMA table_info(${tableName})`).all();
        return cols.some((c) => c && c.name === colName);
    } catch {
        return false;
    }
}

function projectScopeClause(targetProject, col = 'project') {
    if (targetProject) {
        return { sql: `(${col} = ? OR ${col} IS NULL)`, params: [targetProject] };
    }
    return { sql: `${col} IS NULL`, params: [] };
}

function lookupWeightedRule(ruleWeights, namespace, rawId) {
    if (!ruleWeights || typeof ruleWeights.has !== 'function') return 1.0;
    const rawKey = String(rawId);
    const nsKey = `${namespace}:${rawKey}`;
    if (ruleWeights.has(nsKey)) return ruleWeights.get(nsKey);
    if (ruleWeights.has(rawKey)) return ruleWeights.get(rawKey);
    return 1.0;
}

/**
 * Fast check skipping prose docs, changelogs, licenses (`LICENSE-MIT`, `LICENSE-APACHE-2.0`),
 * and package manager lockfiles before spawning `git blame`, while still blaming code files
 * like `license-validator.js`.
 *
 * @param {string} filePath
 * @returns {boolean}
 */
export function isProseOrGeneratedFile(filePath) {
    if (!filePath || typeof filePath !== 'string') return true;
    const base = path.basename(filePath.replace(/\\/g, '/'));
    const lower = base.toLowerCase();
    if (!base) return true;
    if (PROSE_EXTENSIONS.test(base) || LOCKFILE_NAMES.has(lower) || lower.endsWith('.lock')) {
        return true;
    }
    if (/^(?:readme|licen[sc]e|copying|notice|authors|contributors|changelog|changes)$/i.test(base)) {
        return true;
    }
    return PROSE_BASENAMES.test(base) && !CODE_EXTENSIONS.test(base);
}

/**
 * Unquotes C-escaped Git diff paths (`"a/dir/my file.js"`, `\t`, `\n`, octal `\303\251`).
 *
 * @param {string} raw
 * @returns {string}
 */
function unquoteGitPath(raw) {
    const trimmed = String(raw || '').trim();
    if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
        const inner = trimmed.slice(1, -1);
        const bytes = [];
        for (let i = 0; i < inner.length; i++) {
            const ch = inner[i];
            if (ch === '\\' && i + 1 < inner.length) {
                const next = inner[i + 1];
                if (/[0-7]{3}/.test(inner.slice(i + 1, i + 4))) {
                    bytes.push(parseInt(inner.slice(i + 1, i + 4), 8));
                    i += 3;
                    continue;
                }
                const escMap = { n: 10, t: 9, r: 13, '\\': 92, '"': 34 };
                if (Object.prototype.hasOwnProperty.call(escMap, next)) {
                    bytes.push(escMap[next]);
                    i += 1;
                    continue;
                }
            }
            const cp = inner.codePointAt(i);
            const charStr = String.fromCodePoint(cp);
            if (cp > 0xFFFF) i += 1;
            const encoded = Buffer.from(charStr, 'utf8');
            for (const b of encoded) bytes.push(b);
        }
        return Buffer.from(bytes).toString('utf8');
    }
    if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
        return trimmed.slice(1, -1);
    }
    return trimmed;
}

/**
 * Normalizes a repo-relative path from diff headers (`a/foo`, `b/foo`, `"a/my file.js"`, `./foo`),
 * returning `null` on `/dev/null`, traversal (`..`), or control characters.
 *
 * @param {string} rawPath
 * @param {{ stripDiffPrefix?: boolean }} [options]
 * @returns {string|null}
 */
export function normalizeRepoRelativePath(rawPath, { stripDiffPrefix = false } = {}) {
    if (!rawPath || typeof rawPath !== 'string') return null;
    let cleaned = unquoteGitPath(rawPath);
    if (!cleaned || cleaned === '/dev/null' || /[\x00-\x1f\x7f]/.test(cleaned)) return null;
    cleaned = cleaned.replace(/\\/g, '/');
    if (stripDiffPrefix && /^[ab]\//.test(cleaned)) {
        cleaned = cleaned.slice(2);
    }
    cleaned = cleaned.replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
    if (!cleaned) return null;
    const segments = cleaned.split('/');
    if (segments.some((seg) => !seg || seg === '.' || seg === '..')) return null;
    return cleaned;
}

/**
 * Splits a `diff --git` header rest (`a/foo b/foo` or `"a/my file.js" "b/my file.js"`) into two raw paths.
 *
 * @param {string} rest
 * @returns {[string, string]|null}
 */
function parseDiffGitPair(rest) {
    const s = String(rest || '').trim();
    if (!s) return null;
    if (s.startsWith('"')) {
        let i = 1;
        while (i < s.length) {
            if (s[i] === '\\') { i += 2; continue; }
            if (s[i] === '"') break;
            i += 1;
        }
        if (i >= s.length) return null;
        const first = s.slice(0, i + 1);
        const second = s.slice(i + 1).trim();
        return second ? [first, second] : null;
    }
    const bIdx = s.indexOf(' b/');
    if (bIdx !== -1) {
        return [s.slice(0, bIdx), s.slice(bIdx + 1)];
    }
    const qIdx = s.indexOf(' "b/');
    if (qIdx !== -1) {
        return [s.slice(0, qIdx), s.slice(qIdx + 1)];
    }
    const ws = /^(\S+)\s+(\S+)$/.exec(s);
    return ws ? [ws[1], ws[2]] : null;
}

/**
 * Checks whether raw text contains unified git diff structure.
 *
 * @param {string} text
 * @returns {boolean}
 */
export function isUnifiedDiffText(text) {
    if (!text || typeof text !== 'string') return false;
    return /^(?:diff --git\s|---\s+(?:[ab]\/|"?[ab]\/|\/dev\/null)|\+\+\+\s+(?:[ab]\/|"?[ab]\/|\/dev\/null)|@@\s+-\d+)/m.test(text);
}

/**
 * Extracts all touched repository-relative file paths from a unified diff,
 * including quoted paths with spaces and both source and destination paths on `git mv` / `git cp`.
 *
 * @param {string} diffText
 * @returns {string[]}
 */
export function extractDiffTouchedFiles(diffText) {
    if (!diffText || typeof diffText !== 'string') return [];
    const seen = new Set();
    const lines = diffText.split(/\r?\n/);
    let inHunk = false;
    let oldLinesRemaining = 0;
    let newLinesRemaining = 0;

    for (const line of lines) {
        if (inHunk && (oldLinesRemaining > 0 || newLinesRemaining > 0)) {
            if (line.startsWith('-')) {
                if (oldLinesRemaining > 0) oldLinesRemaining -= 1;
                continue;
            }
            if (line.startsWith('+')) {
                if (newLinesRemaining > 0) newLinesRemaining -= 1;
                continue;
            }
            if (line.startsWith(' ')) {
                if (oldLinesRemaining > 0) oldLinesRemaining -= 1;
                if (newLinesRemaining > 0) newLinesRemaining -= 1;
                continue;
            }
            if (!line.startsWith('diff --git ')) {
                continue;
            }
        }

        const hunkMatch = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/.exec(line);
        if (hunkMatch) {
            inHunk = true;
            const oldCount = hunkMatch[2] === undefined ? 1 : Number(hunkMatch[2]);
            const newCount = hunkMatch[4] === undefined ? 1 : Number(hunkMatch[4]);
            oldLinesRemaining = Number.isInteger(oldCount) && oldCount >= 0 ? oldCount : 0;
            newLinesRemaining = Number.isInteger(newCount) && newCount >= 0 ? newCount : 0;
            continue;
        }

        if (line.startsWith('diff --git ')) {
            inHunk = false;
            oldLinesRemaining = 0;
            newLinesRemaining = 0;
            const pair = parseDiffGitPair(line.slice(11));
            if (pair) {
                const left = normalizeRepoRelativePath(pair[0], { stripDiffPrefix: true });
                const right = normalizeRepoRelativePath(pair[1], { stripDiffPrefix: true });
                if (left) seen.add(left);
                if (right) seen.add(right);
            }
            continue;
        }

        const renameOrCopy = /^(?:rename|copy) (?:from|to)\s+(.+)$/.exec(line);
        if (renameOrCopy) {
            const p = normalizeRepoRelativePath(renameOrCopy[1], { stripDiffPrefix: false });
            if (p) seen.add(p);
            continue;
        }

        const headerMatch = /^(?:---|\+\+\+)\s+([^\t\r\n]+)/.exec(line);
        if (headerMatch) {
            const norm = normalizeRepoRelativePath(headerMatch[1], { stripDiffPrefix: true });
            if (norm) seen.add(norm);
        }
    }

    return Array.from(seen);
}

/**
 * Parses old-side hunk line ranges (`@@ -start[,count] +... @@`) per file from a unified diff.
 * Pure additions (`count === 0` or `--- /dev/null`) produce no old-side lines to blame.
 *
 * @param {string} diffText
 * @param {{ maxHunkLines?: number }} [options]
 * @returns {Map<string, Array<[number, number]>>}
 */
export function parseDiffOldHunks(diffText, { maxHunkLines = MAX_HUNK_LINES } = {}) {
    const hunksByFile = new Map();
    if (!diffText || typeof diffText !== 'string') return hunksByFile;

    const lines = diffText.split(/\r?\n/);
    let currentOldFile = null;
    let inHunk = false;
    let oldLinesRemaining = 0;
    let newLinesRemaining = 0;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const hunkBodyActive = inHunk && (oldLinesRemaining > 0 || newLinesRemaining > 0);
        if (hunkBodyActive) {
            if (line.startsWith('-')) {
                if (oldLinesRemaining > 0) oldLinesRemaining -= 1;
                continue;
            }
            if (line.startsWith('+')) {
                if (newLinesRemaining > 0) newLinesRemaining -= 1;
                continue;
            }
            if (line.startsWith(' ')) {
                if (oldLinesRemaining > 0) oldLinesRemaining -= 1;
                if (newLinesRemaining > 0) newLinesRemaining -= 1;
                continue;
            }
            if (!line.startsWith('diff --git ')) {
                continue;
            }
        }

        if (line.startsWith('diff --git ')) {
            currentOldFile = null;
            inHunk = false;
            oldLinesRemaining = 0;
            newLinesRemaining = 0;
            continue;
        }

        const fromMatch = /^---\s+([^\t\r\n]+)/.exec(line);
        if (fromMatch) {
            const rawTarget = fromMatch[1].trim();
            currentOldFile = rawTarget === '/dev/null' ? null : normalizeRepoRelativePath(rawTarget, { stripDiffPrefix: true });
            inHunk = false;
            oldLinesRemaining = 0;
            newLinesRemaining = 0;
            continue;
        }

        const hunkMatch = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/.exec(line);
        if (hunkMatch) {
            inHunk = true;
            const start = Number(hunkMatch[1]);
            const count = hunkMatch[2] === undefined ? 1 : Number(hunkMatch[2]);
            const newCount = hunkMatch[4] === undefined ? 1 : Number(hunkMatch[4]);
            oldLinesRemaining = Number.isInteger(count) && count >= 0 ? count : 0;
            newLinesRemaining = Number.isInteger(newCount) && newCount >= 0 ? newCount : 0;
            if (currentOldFile && Number.isInteger(start) && start >= 1 && count > 0) {
                const boundedEnd = start + Math.min(count, maxHunkLines) - 1;
                const list = hunksByFile.get(currentOldFile) || [];
                list.push([start, boundedEnd]);
                hunksByFile.set(currentOldFile, list);
            }
            continue;
        }
    }

    return hunksByFile;
}

/**
 * Strict exact-substring range matcher used by `scanSupersededStaleCode` so surviving
 * wrapper lines of an updated multiline `quoted_sentence` never trigger false positives.
 *
 * @param {string} sourceText
 * @param {string} snippetText
 * @returns {Array<[number, number]>}
 */
function findExactSnippetRanges(sourceText, snippetText, maxMatches = MAX_SNIPPET_OCCURRENCES) {
    if (!sourceText || !snippetText) return [];
    const cur = String(sourceText).replace(/\r\n/g, '\n');
    const snip = String(snippetText).replace(/\r\n/g, '\n').replace(/\n+$/, '');
    const trimmed = snip.trim();
    if (!trimmed) return [];

    const lineNumberAt = (text, charOffset) => {
        let line = 1;
        for (let idx = text.indexOf('\n'); idx !== -1 && idx < charOffset; idx = text.indexOf('\n', idx + 1)) {
            line += 1;
        }
        return line;
    };

    const exactRanges = [];
    for (const needle of [snip, trimmed]) {
        if (!needle) continue;
        const lineSpan = needle.split('\n').length - 1;
        let pos = cur.indexOf(needle);
        while (pos !== -1 && exactRanges.length < maxMatches) {
            const startLine = lineNumberAt(cur, pos);
            exactRanges.push([startLine, Math.min(startLine + lineSpan, startLine + MAX_HUNK_LINES - 1)]);
            pos = cur.indexOf(needle, pos + needle.length);
        }
        if (exactRanges.length > 0) return exactRanges;
    }
    return [];
}

/**
 * Resolves a quote span inside `HEAD` file text without attributing an unrelated duplicate
 * occurrence. Prefers a unique match or a unique match overlapping recorded provenance lines;
 * treats ambiguous repeated occurrences as unresolved.
 */
function resolveAnchoredQuoteRanges(headText, quotedSentence, { startLine = null, endLine = null } = {}) {
    const matches = findExactSnippetRanges(headText, quotedSentence, 256);
    if (matches.length === 0) {
        return { ranges: [], ambiguous: false };
    }
    if (matches.length === 1) {
        return { ranges: matches, ambiguous: false };
    }
    if (Number.isInteger(startLine) && startLine >= 1) {
        const recEnd = Number.isInteger(endLine) && endLine >= startLine ? endLine : startLine;
        const overlapping = matches.filter(([s, e]) => s <= recEnd && e >= startLine);
        if (overlapping.length === 1) {
            return { ranges: overlapping, ambiguous: false };
        }
    }
    return { ranges: [], ambiguous: true };
}

/**
 * Resolves 1-indexed old-file line ranges when `nudge` is called on `pre_edit` with a code snippet
 * or full-file replacement + `file_path` (no unified diff header required).
 *
 * @param {string} currentFileText - Current on-disk UTF-8 content of `file_path`.
 * @param {string} snippetText - Proposed edit snippet or full-file content.
 * @returns {Array<[number, number]>}
 */
export function resolvePreEditSnippetRanges(currentFileText, snippetText) {
    if (!currentFileText || !snippetText) return [];

    const cur = String(currentFileText).replace(/\r\n/g, '\n');
    const snip = String(snippetText).replace(/\r\n/g, '\n').replace(/\n+$/, '');
    if (!snip.trim()) return [];

    const curLines = cur.replace(/\n+$/, '').split('\n');
    const nextLines = snip.split('\n');

    // 1. Check plausible equal-line-count full-file replacements BEFORE non-line-bounded
    // exact substring matches (e.g. shortening line 2 from `8080` to `80` in a 2-line file).
    if (nextLines.length >= 2 && curLines.length >= 2 && nextLines.length === curLines.length) {
        let head = 0;
        while (head < curLines.length && curLines[head] === nextLines[head]) {
            head += 1;
        }
        let tail = 0;
        while (
            tail < curLines.length - head &&
            curLines[curLines.length - 1 - tail] === nextLines[nextLines.length - 1 - tail]
        ) {
            tail += 1;
        }
        if (head > 0 || tail > 0) {
            const endLine = curLines.length - tail;
            if (endLine >= head + 1) {
                return [[head + 1, Math.min(endLine, head + MAX_HUNK_LINES)]];
            }
        }
    }

    const exactRanges = findExactSnippetRanges(currentFileText, snippetText);
    if (exactRanges.length > 0) return exactRanges;

    // 2. Full-file replacement prefix/suffix trim (only when snippet plausibly covers the file)
    if (nextLines.length >= 2 && curLines.length >= 2) {
        let head = 0;
        while (head < curLines.length && head < nextLines.length && curLines[head] === nextLines[head]) {
            head += 1;
        }
        let tail = 0;
        while (
            tail < curLines.length - head &&
            tail < nextLines.length - head &&
            curLines[curLines.length - 1 - tail] === nextLines[nextLines.length - 1 - tail]
        ) {
            tail += 1;
        }
        const minLen = Math.min(curLines.length, nextLines.length);
        const isPlausibleFullFile =
            (nextLines.length === curLines.length && (head > 0 || tail > 0)) ||
            (
                nextLines.length >= Math.floor(curLines.length * 0.5) &&
                ((head > 0 && tail > 0) || (head + tail) >= Math.max(2, Math.floor(minLen * 0.25)))
            );
        if (isPlausibleFullFile) {
            const endLine = curLines.length - tail;
            if (endLine >= head + 1) {
                return [[head + 1, Math.min(endLine, head + MAX_HUNK_LINES)]];
            }
        }
    }

    // 3. Individual trimmed non-trivial line matches (>= 12 chars) inside current file
    const matchedLineNums = [];
    const curTrimmedMap = new Map();
    for (let i = 0; i < curLines.length; i++) {
        const t = curLines[i].trim();
        if (t.length >= 12 && !curTrimmedMap.has(t)) {
            curTrimmedMap.set(t, i + 1);
        }
    }
    for (const rawLine of nextLines) {
        const t = rawLine.trim();
        if (t.length >= 12 && curTrimmedMap.has(t)) {
            matchedLineNums.push(curTrimmedMap.get(t));
            if (matchedLineNums.length >= MAX_HUNK_LINES) break;
        }
    }
    return coalesceLineRanges(matchedLineNums).slice(0, MAX_SNIPPET_OCCURRENCES);
}

/**
 * Compiles a safe glob pattern supporting `*`, `**`, and `?` only.
 * Refuses unsupported syntax (`{a,b}`, `[abc]`, `!`, `\`) explicitly rather than silently failing to match.
 *
 * @param {string} pattern
 * @returns {{ valid: boolean, pattern: string, regex: RegExp|null, error: string|null }}
 */
export function compileSafeCoChangeGlob(pattern) {
    const raw = typeof pattern === 'string' ? pattern.trim() : '';
    if (!raw) {
        return { valid: false, pattern: raw, regex: null, error: 'Empty glob pattern.' };
    }
    if (/[{}\[\]!\\]/.test(raw)) {
        return {
            valid: false,
            pattern: raw,
            regex: null,
            error: `Unsupported glob syntax in "${raw}": only *, **, and ? are allowed.`
        };
    }
    if (raw.length > MAX_COCHANGE_GLOB_LENGTH) {
        return {
            valid: false,
            pattern: raw,
            regex: null,
            error: `Glob pattern too long (${raw.length} > ${MAX_COCHANGE_GLOB_LENGTH}).`
        };
    }
    const normalized = raw
        .replace(/^(?:\.\/)+/, '')
        .replace(/^\/+/, '')
        .replace(/\*{3,}/g, '**')
        .replace(/(?:\*\*\/){2,}/g, '**/');
    if (!normalized || normalized.split('/').includes('..')) {
        return { valid: false, pattern: raw, regex: null, error: `Invalid relative glob "${raw}".` };
    }

    const tokens = [];
    let i = 0;
    let wildcardCount = 0;
    while (i < normalized.length) {
        const ch = normalized[i];
        if (ch === '*' && normalized[i + 1] === '*') {
            wildcardCount += 1;
            if (wildcardCount > MAX_COCHANGE_WILDCARDS) {
                return {
                    valid: false,
                    pattern: raw,
                    regex: null,
                    error: `Glob pattern "${raw}" exceeds max wildcard limit (${MAX_COCHANGE_WILDCARDS}).`
                };
            }
            const prevIsSlashOrStart = i === 0 || normalized[i - 1] === '/';
            const nextIdx = i + 2;
            if (prevIsSlashOrStart && normalized[nextIdx] === '/') {
                tokens.push({ type: 'globstar_slash' });
                i += 3;
                continue;
            }
            tokens.push({ type: 'globstar' });
            i += 2;
            continue;
        }
        if (ch === '*') {
            wildcardCount += 1;
            if (wildcardCount > MAX_COCHANGE_WILDCARDS) {
                return {
                    valid: false,
                    pattern: raw,
                    regex: null,
                    error: `Glob pattern "${raw}" exceeds max wildcard limit (${MAX_COCHANGE_WILDCARDS}).`
                };
            }
            tokens.push({ type: 'star' });
            i += 1;
            continue;
        }
        if (ch === '?') {
            wildcardCount += 1;
            if (wildcardCount > MAX_COCHANGE_WILDCARDS) {
                return {
                    valid: false,
                    pattern: raw,
                    regex: null,
                    error: `Glob pattern "${raw}" exceeds max wildcard limit (${MAX_COCHANGE_WILDCARDS}).`
                };
            }
            tokens.push({ type: 'qmark' });
            i += 1;
            continue;
        }
        tokens.push({ type: 'lit', char: ch });
        i += 1;
    }

    // Polynomial O(tokens * len) dynamic-programming matcher — immune to catastrophic backtracking
    const matchGlob = (input) => {
        const s = typeof input === 'string' ? input : String(input ?? '');
        const sLen = s.length;
        if (sLen > 4096) return false;
        let dp = new Uint8Array(sLen + 1);
        dp[0] = 1;
        for (let t = 0; t < tokens.length; t++) {
            const tok = tokens[t];
            const next = new Uint8Array(sLen + 1);
            if (tok.type === 'globstar') {
                let matched = false;
                for (let j = 0; j <= sLen; j++) {
                    if (dp[j]) matched = true;
                    if (matched) next[j] = 1;
                }
            } else if (tok.type === 'star') {
                let matched = false;
                for (let j = 0; j <= sLen; j++) {
                    if (dp[j]) matched = true;
                    if (matched) next[j] = 1;
                    if (j < sLen && s[j] === '/') matched = false;
                }
            } else if (tok.type === 'globstar_slash') {
                for (let j = 0; j <= sLen; j++) {
                    if (dp[j]) next[j] = 1;
                    if (next[j] && j < sLen && s[j] !== '/') {
                        const slashIdx = s.indexOf('/', j);
                        if (slashIdx !== -1) next[slashIdx + 1] = 1;
                    }
                }
            } else if (tok.type === 'qmark') {
                for (let j = 0; j < sLen; j++) {
                    if (dp[j] && s[j] !== '/') next[j + 1] = 1;
                }
            } else {
                const target = tok.char;
                for (let j = 0; j < sLen; j++) {
                    if (dp[j] && s[j] === target) next[j + 1] = 1;
                }
            }
            dp = next;
        }
        return dp[sLen] === 1;
    };

    return { valid: true, pattern: normalized, regex: { test: matchGlob }, match: matchGlob, error: null };
}

/**
 * Evaluates deterministic `--when <glob> --require <glob>` co-change rules against
 * a unified diff or an explicit list of changed files.
 *
 * @param {{ diff?: string, changedFiles?: string[], rules?: Array<object>, matchSubpaths?: boolean }} [params]
 * @returns {{ passed: boolean, touchedFiles: string[], violations: Array<object>, invalidRules: Array<object> }}
 */
export function evaluateCoChangeRules({
    diff = '',
    changedFiles = [],
    rules = [],
    matchSubpaths = true
} = {}) {
    const touchedSet = new Set(extractDiffTouchedFiles(diff));
    if (Array.isArray(changedFiles)) {
        for (const f of changedFiles) {
            const norm = normalizeRepoRelativePath(f);
            if (norm) touchedSet.add(norm);
        }
    }
    const touchedFiles = Array.from(touchedSet);
    const violations = [];
    const invalidRules = [];

    if (!Array.isArray(rules) || rules.length === 0) {
        return { passed: true, touchedFiles, violations, invalidRules };
    }

    for (const rule of rules) {
        if (!rule || typeof rule !== 'object') continue;
        const ruleId = String(rule.id || rule.key || 'cochange-rule');
        const rawWhen = Array.isArray(rule.whenGlobs || rule.when)
            ? (rule.whenGlobs || rule.when)
            : (rule.when ? [rule.when] : []);
        const rawReq = Array.isArray(rule.requireGlobs || rule.require)
            ? (rule.requireGlobs || rule.require)
            : (rule.require ? [rule.require] : []);

        if (rawWhen.length === 0 || rawReq.length === 0) {
            invalidRules.push({ id: ruleId, error: 'Both whenGlobs and requireGlobs must be non-empty.' });
            continue;
        }

        const compiledWhen = rawWhen.map((g) => compileSafeCoChangeGlob(g));
        const compiledReq = rawReq.map((g) => compileSafeCoChangeGlob(g));
        const bad = [...compiledWhen, ...compiledReq].find((c) => !c.valid);
        if (bad) {
            invalidRules.push({ id: ruleId, error: bad.error });
            continue;
        }

        if (touchedFiles.length === 0) continue;

        const matchesGlob = (file, compiled) =>
            compiled.regex.test(file) || (matchSubpaths && touchedMatchesSuffixGlob(file, compiled));

        const triggeredBy = touchedFiles.filter((file) => compiledWhen.some((c) => matchesGlob(file, c)));
        if (triggeredBy.length === 0) continue;

        const satisfied = touchedFiles.some((file) => compiledReq.some((c) => matchesGlob(file, c)));
        if (!satisfied) {
            const missingAnyOf = compiledReq.map((c) => c.pattern);
            const desc = String(
                rule.description ||
                rule.content ||
                `Changes matching ${compiledWhen.map((c) => c.pattern).join(', ')} require updating ${missingAnyOf.join(' or ')}.`
            );
            violations.push({
                id: ruleId,
                category: rule.category || 'invariant',
                description: desc,
                triggeredBy,
                missingAnyOf,
                provenance: rule.provenance || null
            });
        }
    }

    return {
        passed: violations.length === 0 && invalidRules.length === 0,
        touchedFiles,
        violations,
        invalidRules
    };
}

function touchedMatchesSuffixGlob(file, compiledGlob) {
    let cursor = file.indexOf('/');
    while (cursor !== -1) {
        const sub = file.slice(cursor + 1);
        if (sub && compiledGlob.regex.test(sub)) return true;
        cursor = file.indexOf('/', cursor + 1);
    }
    return false;
}

/**
 * Parses co-change rule definitions stored in `krusch-context-mcp` without DB schema changes:
 * - Steering nuggets keyed as `cochange:<name>` (JSON `{"when":[...],"require":[...]}` or `when: a, b | require: c | note`)
 * - Active `invariant` / `blocker` memories carrying `when:<glob>` & `require:<glob>` tags or `--when <glob> --require <glob>` syntax.
 *
 * @param {{ projectDb: any, ruleWeights?: Map<string, number> }} params
 * @returns {{ rules: Array<object>, malformedRules: Array<{ id: string, error: string }> }}
 */
export function extractProjectCoChangeRules({ projectDb, ruleWeights = new Map(), targetProject = null } = {}) {
    if (!projectDb) return { rules: [], malformedRules: [] };
    const rules = [];
    const malformedRules = [];

    try {
        const nugHasProject = hasTableColumn(projectDb, 'ide_agent_nuggets', 'project');
        const nugHasUpdatedAt = hasTableColumn(projectDb, 'ide_agent_nuggets', 'updated_at');
        const nugScope = projectScopeClause(targetProject);
        const nugOrder = nugHasProject
            ? `CASE WHEN project IS NULL THEN 1 ELSE 0 END ASC, ${nugHasUpdatedAt ? 'updated_at DESC, ' : ''}rowid DESC`
            : `${nugHasUpdatedAt ? 'updated_at DESC, ' : ''}rowid DESC`;
        const rawNugRows = nugHasProject
            ? projectDb.prepare(`SELECT key, value FROM ide_agent_nuggets WHERE LOWER(key) LIKE 'cochange:%' AND ${nugScope.sql} ORDER BY ${nugOrder}`).all(...nugScope.params)
            : projectDb.prepare(`SELECT key, value FROM ide_agent_nuggets WHERE LOWER(key) LIKE 'cochange:%' ORDER BY ${nugOrder}`).all();
        const seenNugKeys = new Set();
        const nugRows = [];
        for (const row of rawNugRows) {
            const exactKey = String(row.key || '');
            if (seenNugKeys.has(exactKey)) continue;
            seenNugKeys.add(exactKey);
            nugRows.push(row);
        }
        for (const n of nugRows) {
            const weight = lookupWeightedRule(ruleWeights, 'nug', n.key);
            if (weight <= 0.2) continue;
            const parsed = parseCoChangeValueSpec(n.key, n.value);
            if (!parsed) {
                malformedRules.push({
                    id: String(n.key),
                    error: 'Missing valid `when:` and `require:` globs in cochange nugget.'
                });
                continue;
            }
            const validation = evaluateCoChangeRules({ rules: [parsed] });
            if (validation.invalidRules.length > 0) {
                malformedRules.push(...validation.invalidRules);
            } else {
                rules.push(parsed);
            }
        }
    } catch {
        // Ignore missing table in minimal fixtures
    }

    try {
        const memHasProject = hasTableColumn(projectDb, 'ide_agent_memory', 'project');
        const memScope = projectScopeClause(targetProject);
        const memRows = memHasProject
            ? projectDb.prepare(`
                SELECT id, category, content, tags, provenance
                FROM ide_agent_memory
                WHERE status = 'ACTIVE' AND category IN ('invariant', 'blocker') AND ${memScope.sql}
            `).all(...memScope.params)
            : projectDb.prepare(`
                SELECT id, category, content, tags, provenance
                FROM ide_agent_memory
                WHERE status = 'ACTIVE' AND category IN ('invariant', 'blocker')
            `).all();

        for (const m of memRows) {
            const idStr = String(m.id);
            const weight = lookupWeightedRule(ruleWeights, 'mem', idStr);
            if (weight <= 0.2) continue;

            const parsed = parseCoChangeMemoryRow(m);
            if (!parsed) continue;
            if (parsed.malformed) {
                malformedRules.push({ id: idStr, error: parsed.error });
                continue;
            }
            const validation = evaluateCoChangeRules({ rules: [parsed] });
            if (validation.invalidRules.length > 0) {
                malformedRules.push(...validation.invalidRules);
            } else {
                rules.push(parsed);
            }
        }
    } catch {
        // Ignore missing table in minimal fixtures
    }

    return { rules, malformedRules };
}

function parseCoChangeValueSpec(ruleId, rawValue) {
    const val = String(rawValue || '').trim();
    if (!val) return null;
    if (val.startsWith('{')) {
        try {
            const obj = JSON.parse(val);
            const whenGlobs = normalizeGlobArray(obj.whenGlobs || obj.when);
            const requireGlobs = normalizeGlobArray(obj.requireGlobs || obj.require);
            if (whenGlobs.length > 0 && requireGlobs.length > 0) {
                return {
                    id: ruleId,
                    category: 'invariant',
                    whenGlobs,
                    requireGlobs,
                    description: obj.description || obj.reason || val
                };
            }
        } catch {
            // Fall through to pipe/flag parser
        }
    }

    const parts = val.split('|').map((s) => s.trim()).filter(Boolean);
    let whenGlobs = [];
    let requireGlobs = [];
    const notes = [];
    for (const part of parts) {
        if (/^when\s*:/i.test(part)) {
            whenGlobs.push(...normalizeGlobArray(part.replace(/^when\s*:/i, '')));
        } else if (/^require(?:s)?\s*:/i.test(part)) {
            requireGlobs.push(...normalizeGlobArray(part.replace(/^require(?:s)?\s*:/i, '')));
        } else {
            notes.push(part);
        }
    }
    if (whenGlobs.length === 0 || requireGlobs.length === 0) {
        const cliParsed = extractCliCoChangeFlags(val);
        whenGlobs = cliParsed.whenGlobs;
        requireGlobs = cliParsed.requireGlobs;
    }
    if (whenGlobs.length === 0 || requireGlobs.length === 0) return null;

    return {
        id: ruleId,
        category: 'invariant',
        whenGlobs,
        requireGlobs,
        description: notes.join(' - ') || val
    };
}

function parseCoChangeMemoryRow(row) {
    let tags = [];
    if (Array.isArray(row.tags)) {
        tags = row.tags.map(String);
    } else if (typeof row.tags === 'string' && row.tags.trim()) {
        try {
            const parsed = JSON.parse(row.tags);
            if (Array.isArray(parsed)) tags = parsed.map(String);
        } catch {
            tags = row.tags.split(/[,;]+/).map((s) => s.trim());
        }
    }

    const whenGlobs = [];
    const requireGlobs = [];
    let sawWhenMarker = false;
    let sawRequireMarker = false;
    for (const t of tags) {
        if (/^when:/i.test(t)) {
            sawWhenMarker = true;
            const g = t.slice(5).trim();
            if (g) whenGlobs.push(g);
        } else if (/^requires?:/i.test(t)) {
            sawRequireMarker = true;
            const g = t.replace(/^requires?:/i, '').trim();
            if (g) requireGlobs.push(g);
        }
    }

    const hasWhenTag = sawWhenMarker;
    const hasRequireTag = sawRequireMarker;

    const content = String(row.content || '');
    const hasExplicitCoChangeMarker =
        tags.some((t) => /^co-?change$/i.test(t.trim())) ||
        /\bco-?change\b/i.test(content);
    if (whenGlobs.length === 0 || requireGlobs.length === 0) {
        const cliFlags = extractCliCoChangeFlags(content);
        const completesOppositeTag =
            (hasWhenTag && cliFlags.sawRequireMarker) ||
            (hasRequireTag && cliFlags.sawWhenMarker);
        const allowCliFlags =
            (cliFlags.sawWhenMarker && cliFlags.sawRequireMarker) ||
            completesOppositeTag ||
            hasExplicitCoChangeMarker;
        if (allowCliFlags) {
            if (cliFlags.sawWhenMarker) sawWhenMarker = true;
            if (cliFlags.sawRequireMarker) sawRequireMarker = true;
            if (whenGlobs.length === 0) whenGlobs.push(...cliFlags.whenGlobs);
            if (requireGlobs.length === 0) requireGlobs.push(...cliFlags.requireGlobs);
        }
    }

    if (whenGlobs.length === 0 && requireGlobs.length === 0) {
        if (sawWhenMarker || sawRequireMarker) {
            return { malformed: true, error: 'Co-change rule has empty `when:` or `require:` globs.' };
        }
        return null;
    }
    if (whenGlobs.length === 0 || requireGlobs.length === 0) {
        return {
            malformed: true,
            error: 'Both `when:` and `require:` globs must be non-empty in co-change rule.'
        };
    }

    let provenance = null;
    if (row.provenance) {
        try {
            provenance = typeof row.provenance === 'string' ? JSON.parse(row.provenance) : row.provenance;
        } catch {
            provenance = null;
        }
    }

    return {
        id: row.id,
        category: row.category || 'invariant',
        whenGlobs,
        requireGlobs,
        description: content,
        provenance
    };
}

const JS_RUNTIME_NAMES = new Set(['node', 'nodejs', 'tsx', 'ts-node', 'bun', 'deno', 'mocha']);

const NODE_RUNTIME_VALUE_FLAGS = new Set([
    // Node.js preload & runtime options taking 1 separate argument when no `=` is used
    // Note: `-c` is boolean (`--check`) in Node.js and must NOT be listed here.
    '-r', '--require', '--import', '--loader', '--experimental-loader',
    '-C', '--conditions', '--env-file', '--env-file-if-exists',
    '--input-type', '--title', '--redirect-warnings', '--disable-warning',
    '--diagnostic-dir', '--report-dir', '--report-directory', '--report-filename', '--report-signal',
    '--heapsnapshot-signal', '--heapsnapshot-near-heap-limit',
    '--openssl-config', '--tls-cipher-list', '--tls-keylog',
    '--max-http-header-size', '--dns-result-order', '--secure-heap', '--secure-heap-min',
    '--network-family-autoselection-attempt-timeout', '--unhandled-rejections',
    '--use-largepages', '--localstorage-file', '--trace-require-module',
    '--test-name-pattern', '--test-skip-pattern', '--test-reporter', '--test-reporter-destination',
    '--test-shard', '--test-concurrency', '--test-timeout',
    '--test-coverage-branches', '--test-coverage-exclude', '--test-coverage-functions',
    '--test-coverage-include', '--test-coverage-lines',
    '--experimental-test-isolation', '--experimental-config-file', '--experimental-sea-config',
    '--build-snapshot-config', '--allow-fs-read', '--allow-fs-write',
    '--watch-path', '--watch-kill-signal', '--run',
    '--v8-pool-size', '--icu-data-dir', '--disable-proto', '--snapshot-blob',
    '--cpu-prof-dir', '--cpu-prof-name', '--cpu-prof-interval',
    '--heap-prof-dir', '--heap-prof-name', '--heap-prof-interval',
    '--trace-event-categories', '--trace-event-file-pattern',
    '--experimental-default-type', '--experimental-specifier-resolution',
    '--experimental-policy', '--policy-integrity', '--inspect-port', '--inspect-publish-uid',
    '--max-old-space-size-percentage',
    '-e', '--eval', '-p', '--print'
]);

const JS_RUNTIME_VALUE_FLAGS_BY_RUNTIME = {
    node: NODE_RUNTIME_VALUE_FLAGS,
    nodejs: NODE_RUNTIME_VALUE_FLAGS,
    tsx: new Set([...NODE_RUNTIME_VALUE_FLAGS, '--tsconfig']),
    'ts-node': new Set([
        ...NODE_RUNTIME_VALUE_FLAGS,
        '-P', '--project', '-O', '--compilerOptions', '--compiler-options',
        '--compiler', '--transpiler', '--dir', '--cwd', '--ignore'
    ]),
    bun: new Set([
        '-r', '--preload', '--require', '--import',
        '-c', '--config', '--conditions', '--env-file', '--cwd',
        '--tsconfig-override', '--tsconfig', '--loader',
        '-e', '--eval', '-p', '--print'
    ]),
    deno: new Set([
        '-c', '--config', '--import-map', '--env-file', '--env',
        '--conditions', '--lock', '--location', '--seed', '--preload', '--ext', '--cwd'
    ]),
    mocha: new Set([
        // Note: `-c` is boolean (`--color`) in mocha and must NOT be listed here.
        '-r', '--require', '--import', '--loader', '--experimental-loader',
        '--conditions', '--env-file', '--env-file-if-exists',
        '--config', '--spec', '-g', '--grep', '-f', '--fgrep',
        '-t', '--timeout', '-s', '--slow', '-R', '--reporter', '-O', '--reporter-option',
        '-u', '--ui', '--extension', '--ignore', '--exclude', '--file',
        '-j', '--jobs', '--retries', '--package', '--node-option', '--globals'
    ])
};

function tokenizeShellCommandSegment(input) {
    let slice = String(input || '');
    for (let attempt = 0; attempt < 8; attempt++) {
        let tokens = [];
        let cur = null;
        let curQuoted = false;
        let curStartedQuoted = false;
        let quote = null;
        let lastQuotePos = -1;

        const flush = () => {
            if (cur !== null) {
                tokens.push({ value: cur, quoted: curQuoted, startedQuoted: curStartedQuoted });
                cur = null;
                curQuoted = false;
                curStartedQuoted = false;
            }
        };

        const len = slice.length;
        for (let i = 0; i < len; i++) {
            const ch = slice[i];
            if (quote === null) {
                if (ch === '\\' && i + 1 < len) {
                    if (slice[i + 1] === '\n') {
                        i += 1;
                        continue;
                    }
                    if (slice[i + 1] === '\r' && i + 2 < len && slice[i + 2] === '\n') {
                        i += 2;
                        continue;
                    }
                    if (cur === null) cur = '';
                    cur += slice[i + 1];
                    i += 1;
                    continue;
                }
                if (ch === '\n' || ch === '\r' || ch === ';') {
                    flush();
                    tokens = [];
                    if (ch === '\r' && i + 1 < len && slice[i + 1] === '\n') {
                        i += 1;
                    }
                    continue;
                }
                if (ch === '&') {
                    flush();
                    tokens = [];
                    if (i + 1 < len && slice[i + 1] === '&') i += 1;
                    continue;
                }
                if (ch === '|') {
                    flush();
                    tokens = [];
                    if (i + 1 < len && slice[i + 1] === '|') i += 1;
                    continue;
                }
                if (/\s/.test(ch)) {
                    flush();
                    continue;
                }
                if (ch === '"' || ch === "'" || ch === '`') {
                    if (cur === null) {
                        cur = '';
                        curStartedQuoted = true;
                    }
                    curQuoted = true;
                    quote = ch;
                    lastQuotePos = i;
                    continue;
                }
                if (cur === null) cur = '';
                cur += ch;
            } else {
                if (ch === '\\' && quote !== "'" && i + 1 < len) {
                    if (slice[i + 1] === '\n') {
                        i += 1;
                        continue;
                    }
                    if (slice[i + 1] === '\r' && i + 2 < len && slice[i + 2] === '\n') {
                        i += 2;
                        continue;
                    }
                    cur += slice[i + 1];
                    i += 1;
                    continue;
                }
                if (ch === quote) {
                    quote = null;
                    continue;
                }
                cur += ch;
            }
        }

        if (quote !== null && lastQuotePos >= 0) {
            // Unclosed opening quote (e.g., markdown inline code `node --require ...` or `sh -c "node --require ..."`)
            slice = slice.slice(lastQuotePos + 1);
            continue;
        }
        flush();
        return tokens;
    }
    return [];
}

function getJsRuntimeName(tok) {
    if (!tok || !tok.value) return null;
    const clean = tok.value.replace(/^\(+/, '').replace(/\)+$/, '');
    if (!clean) return null;
    if (!tok.startedQuoted && clean.startsWith('-')) return null;
    if (!tok.startedQuoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(clean)) return null;
    const base = clean.split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, '');
    return JS_RUNTIME_NAMES.has(base) ? base : null;
}

function isPrecededByJsRuntimeInvocation(src, matchIndex) {
    const tokens = tokenizeShellCommandSegment(src.slice(0, matchIndex));
    if (tokens.length === 0) return false;
    let activeRuntime = null;
    for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i];
        if (!activeRuntime) {
            const ungrouped = tok.value.replace(/^\(+/, '');
            if (!tok.startedQuoted && /^--(?:when|requires?)$/i.test(ungrouped)) {
                i += 1; // Consume recognized co-change flag operand (e.g. `--when "bin/node"` or `(--when "bin/node"`)
                continue;
            }
            activeRuntime = getJsRuntimeName(tok);
            continue;
        }
        if (tok.startedQuoted) {
            // Quoted positional operand stops runtime option parsing
            activeRuntime = null;
            continue;
        }
        if (tok.value === '--') {
            activeRuntime = null;
            continue;
        }
        if (tok.value.startsWith('-')) {
            if (tok.value.includes('=')) {
                continue;
            }
            const valueFlags = JS_RUNTIME_VALUE_FLAGS_BY_RUNTIME[activeRuntime];
            if (valueFlags && valueFlags.has(tok.value)) {
                // Consume the option's argument token
                i += 1;
            }
            continue;
        }
        // Unquoted non-flag positional token is the script operand; runtime options have ended
        activeRuntime = null;
    }
    return Boolean(activeRuntime);
}

function extractCliCoChangeFlags(text) {
    const whenGlobs = [];
    const requireGlobs = [];
    let sawWhenMarker = false;
    let sawRequireMarker = false;
    const src = String(text || '');
    const flagRe = /--(when|requires?)\s+(?:"([^"]*)"|'([^']*)'|`([^`]*)`|([^\s'"`,;|]+))/gi;
    let m;
    while ((m = flagRe.exec(src)) !== null) {
        const flagName = m[1].toLowerCase();
        const isWhen = flagName === 'when';
        if (flagName === 'require' && isPrecededByJsRuntimeInvocation(src, m.index)) {
            continue;
        }
        if (isWhen) sawWhenMarker = true;
        else sawRequireMarker = true;
        const val = (m[2] ?? m[3] ?? m[4] ?? m[5] ?? '').trim();
        if (!val) continue;
        if (isWhen) {
            whenGlobs.push(val);
        } else {
            requireGlobs.push(val);
        }
    }
    return { whenGlobs, requireGlobs, sawWhenMarker, sawRequireMarker };
}

function normalizeGlobArray(input) {
    if (!input) return [];
    if (Array.isArray(input)) {
        return input
            .filter((s) => typeof s === 'string')
            .map((s) => s.trim())
            .filter(Boolean);
    }
    if (typeof input !== 'string') return [];
    return input
        .split(',')
        .map((s) => s.trim().replace(/^['"`]+|['"`]+$/g, ''))
        .filter(Boolean);
}

/**
 * Default safe `git` runner using `execFileSync` (zero shell interpolation, strict timeout).
 */
function defaultRunGit(args, cwd, timeoutMs) {
    return execFileSync('git', args, {
        cwd,
        timeout: Math.max(50, Math.floor(timeoutMs)),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 4 * 1024 * 1024
    });
}

function resolveProjectGitContext(targetProject) {
    const projectRoot = resolveProjectPath(targetProject);
    if (!projectRoot || !fs.existsSync(projectRoot)) return null;
    const gitRoot = findGitRoot(projectRoot);
    if (!gitRoot) return null;
    let realGitRoot;
    let realProjectRoot;
    try {
        realGitRoot = fs.realpathSync(gitRoot);
        realProjectRoot = fs.realpathSync(projectRoot);
    } catch {
        return null;
    }
    return { gitRoot: realGitRoot, projectRoot: realProjectRoot };
}

function normalizeRepoOrAbsPath(rawPath, gitCtx) {
    if (!rawPath || typeof rawPath !== 'string') return null;
    const unquoted = unquoteGitPath(rawPath);
    if (!unquoted || unquoted === '/dev/null' || /[\x00-\x1f\x7f]/.test(unquoted)) return null;
    if (gitCtx && path.isAbsolute(unquoted)) {
        const resolvedAbs = path.resolve(unquoted);
        let realTarget = resolvedAbs;
        try {
            if (fs.existsSync(resolvedAbs)) realTarget = fs.realpathSync(resolvedAbs);
        } catch {
            realTarget = resolvedAbs;
        }
        const gitRel = path.relative(gitCtx.gitRoot, realTarget).replace(/\\/g, '/');
        if (!gitRel || gitRel.startsWith('..') || path.isAbsolute(gitRel)) return null;
        return normalizeRepoRelativePath(gitRel);
    }
    return normalizeRepoRelativePath(unquoted);
}

function getRepoBaseDirs({ gitRoot, projectRoot }) {
    const bases = [];
    for (const base of [projectRoot, gitRoot]) {
        if (!base) continue;
        const resolved = path.resolve(base);
        if (!bases.includes(resolved)) bases.push(resolved);
    }
    return bases;
}

function resolveSafeRepoFile(rawCandidate, { gitRoot, projectRoot }, { bases = null } = {}) {
    if (!rawCandidate || typeof rawCandidate !== 'string') return null;
    const unquoted = unquoteGitPath(rawCandidate);
    if (!unquoted || unquoted === '/dev/null' || /[\x00-\x1f\x7f]/.test(unquoted)) return null;

    if (path.isAbsolute(unquoted)) {
        const absCandidate = path.resolve(unquoted);
        try {
            if (!fs.existsSync(absCandidate)) return null;
            const realAbs = fs.realpathSync(absCandidate);
            const gitRel = path.relative(gitRoot, realAbs).replace(/\\/g, '/');
            if (!gitRel || gitRel.startsWith('..') || path.isAbsolute(gitRel)) return null;
            if (isProseOrGeneratedFile(gitRel)) return null;
            const st = fs.statSync(realAbs);
            if (!st.isFile() || st.size === 0 || st.size > MAX_BLAMEABLE_FILE_BYTES) return null;
            return { absPath: realAbs, gitRelPath: gitRel };
        } catch {
            return null;
        }
    }

    const norm = normalizeRepoRelativePath(unquoted);
    if (!norm || isProseOrGeneratedFile(norm)) return null;

    const searchBases = Array.isArray(bases) ? bases : getRepoBaseDirs({ gitRoot, projectRoot });
    for (const base of searchBases) {
        const candidateAbs = path.resolve(base, norm);
        try {
            if (!fs.existsSync(candidateAbs)) continue;
            const realAbs = fs.realpathSync(candidateAbs);
            const gitRel = path.relative(gitRoot, realAbs).replace(/\\/g, '/');
            if (!gitRel || gitRel.startsWith('..') || path.isAbsolute(gitRel)) continue;
            const st = fs.statSync(realAbs);
            if (!st.isFile() || st.size === 0 || st.size > MAX_BLAMEABLE_FILE_BYTES) continue;
            return { absPath: realAbs, gitRelPath: gitRel };
        } catch {
            continue;
        }
    }
    return null;
}

function resolveSafeHeadRepoFile(rawCandidate, { gitRoot, projectRoot }, { runGit, remainingMs, bases = null }) {
    if (!rawCandidate || typeof rawCandidate !== 'string') return null;
    const unquoted = unquoteGitPath(rawCandidate);
    if (!unquoted || unquoted === '/dev/null' || /[\x00-\x1f\x7f]/.test(unquoted)) return null;

    const candidates = [];
    if (path.isAbsolute(unquoted)) {
        const candidateAbs = path.resolve(unquoted);
        const gitRel = path.relative(gitRoot, candidateAbs).replace(/\\/g, '/');
        if (!gitRel || gitRel.startsWith('..') || path.isAbsolute(gitRel)) return null;
        if (isProseOrGeneratedFile(gitRel)) return null;
        try {
            if (fs.lstatSync(candidateAbs).isSymbolicLink()) return null;
        } catch {
            // File absent from working tree - verify via HEAD tree
        }
        candidates.push(gitRel);
    } else {
        const norm = normalizeRepoRelativePath(unquoted);
        if (!norm || isProseOrGeneratedFile(norm)) return null;

        const searchBases = Array.isArray(bases) ? bases : getRepoBaseDirs({ gitRoot, projectRoot });
        for (const base of searchBases) {
            const candidateAbs = path.resolve(base, norm);
            const gitRel = path.relative(gitRoot, candidateAbs).replace(/\\/g, '/');
            if (!gitRel || gitRel.startsWith('..') || path.isAbsolute(gitRel)) continue;
            try {
                if (fs.lstatSync(candidateAbs).isSymbolicLink()) continue;
            } catch {
                // File absent from working tree (e.g., deleted or renamed locally) - verify via HEAD tree
            }
            if (!candidates.includes(gitRel)) candidates.push(gitRel);
        }
    }

    for (const gitRel of candidates) {
        if (remainingMs <= 25) return { gitRelPath: null, budgetExceeded: true };
        try {
            const lsOut = String(runGit(['ls-tree', '-l', 'HEAD', '--', gitRel], gitRoot, remainingMs) || '').trim();
            const m = /^(\d{6})\s+(blob)\s+[0-9a-f]+\s+(\d+)\t/i.exec(lsOut);
            if (!m) continue;
            const mode = m[1];
            if (mode !== '100644' && mode !== '100755') continue;
            const size = Number(m[3]);
            if (!Number.isFinite(size) || size <= 0 || size > MAX_BLAMEABLE_FILE_BYTES) continue;
            return { absPath: null, gitRelPath: gitRel, fromHead: true };
        } catch (err) {
            if (isGitTimeoutError(err)) {
                return { gitRelPath: null, budgetExceeded: true };
            }
            return { gitRelPath: null, gitError: true };
        }
    }
    return null;
}

/**
 * Checks whether a memory record is compatible with `targetProject` (prevents cross-project
 * bleed when multiple projects share a monorepo `.agent/context.db`).
 */
function isRowInProjectScope(row, prov, targetProject) {
    if (targetProject && row && typeof row.project === 'string' && row.project && row.project !== targetProject) {
        return false;
    }
    if (!targetProject || targetProject === 'default' || targetProject === 'homelab') {
        return true;
    }
    const projLower = String(targetProject).toLowerCase();
    if (prov?.file && typeof prov.file === 'string') {
        const normFile = prov.file.replace(/\\/g, '/').replace(/^\.\//, '');
        const sibMatch = /^projects\/([^/]+)\//i.exec(normFile);
        if (sibMatch && sibMatch[1].toLowerCase() !== projLower) {
            return false;
        }
    }
    const lowerContent = String(row?.content || '').toLowerCase();
    if (lowerContent.includes(projLower)) return true;
    const otherProjRefs = [...lowerContent.matchAll(/\bprojects\/([a-z0-9_-]+)/gi)].map((m) => m[1].toLowerCase());
    if (otherProjRefs.length > 0 && otherProjRefs.every((p) => p !== projLower)) {
        return false;
    }
    return true;
}

/**
 * Parses `git blame --porcelain` stdout into blamed commit records and line hits.
 *
 * @param {string} porcelainOutput
 * @returns {{ commits: Map<string, { sha: string, summary: string, isMechanical: boolean, prNumbers: string[], lines: number[] }>, lineCommits: Array<{ line: number, sha: string }> }}
 */
export function parseGitBlamePorcelain(porcelainOutput) {
    const commits = new Map();
    const lineCommits = [];
    if (!porcelainOutput || typeof porcelainOutput !== 'string') {
        return { commits, lineCommits };
    }

    let currentSha = null;
    let currentFinalLine = null;

    for (const line of porcelainOutput.split('\n')) {
        const header = /^([0-9a-f]{40}(?:[0-9a-f]{24})?)\s+\d+\s+(\d+)(?:\s+\d+)?$/i.exec(line);
        if (header) {
            currentSha = header[1].toLowerCase();
            currentFinalLine = Number(header[2]);
            if (!UNCOMMITTED_ZERO_SHA_RE.test(currentSha)) {
                if (!commits.has(currentSha)) {
                    commits.set(currentSha, {
                        sha: currentSha,
                        summary: '',
                        isMechanical: false,
                        prNumbers: [],
                        lines: []
                    });
                }
                commits.get(currentSha).lines.push(currentFinalLine);
                lineCommits.push({ line: currentFinalLine, sha: currentSha });
            }
            continue;
        }

        if (currentSha && !UNCOMMITTED_ZERO_SHA_RE.test(currentSha) && line.startsWith('summary ')) {
            const summary = line.slice(8).trim();
            const entry = commits.get(currentSha);
            if (entry && !entry.summary) {
                entry.summary = summary;
                entry.isMechanical = MECHANICAL_COMMIT_SUBJECT_RE.test(summary);
                const prs = new Set();
                for (const m of summary.matchAll(/(?:\(#(\d+)\)\s*$|^Merge pull request #(\d+)\b|\bPR\s*#(\d+)\b)/gi)) {
                    const num = m[1] || m[2] || m[3];
                    if (num) prs.add(num);
                }
                entry.prNumbers = Array.from(prs);
            }
        }
    }

    return { commits, lineCommits };
}

/**
 * Coalesces sorted/unsorted 1-indexed line numbers into compact `[start, end]` ranges.
 *
 * @param {number[]} lines
 * @returns {Array<[number, number]>}
 */
export function coalesceLineRanges(lines) {
    if (!Array.isArray(lines) || lines.length === 0) return [];
    const sorted = Array.from(new Set(lines.filter((n) => Number.isInteger(n) && n >= 1))).sort((a, b) => a - b);
    if (sorted.length === 0) return [];

    const ranges = [];
    let start = sorted[0];
    let prev = sorted[0];
    for (let i = 1; i < sorted.length; i++) {
        const cur = sorted[i];
        if (cur === prev + 1) {
            prev = cur;
        } else {
            ranges.push([start, prev]);
            start = cur;
            prev = cur;
        }
    }
    ranges.push([start, prev]);
    return ranges;
}

/**
 * Formats up to 3 coalesced line ranges per file (`src/file.js#L10-L12,L40-L45 (+1 more)`).
 *
 * @param {string} filePath
 * @param {Array<[number, number]>} ranges
 * @returns {string}
 */
export function formatLineRangesLabel(filePath, ranges) {
    if (!ranges || ranges.length === 0) return filePath;
    const shown = ranges.slice(0, 3).map(([s, e]) => (s === e ? `L${s}` : `L${s}-L${e}`));
    const extra = ranges.length > 3 ? ` (+${ranges.length - 3} more)` : '';
    return `${filePath}#${shown.join(',')}${extra}`;
}

function shaMatchesPrefix(fullSha, candidateRef) {
    if (!fullSha || !candidateRef) return false;
    const full = String(fullSha).trim().toLowerCase();
    const clean = String(candidateRef).trim().toLowerCase().replace(/^commit[:\s]+/i, '');
    const m = /\b([0-9a-f]{7,64})$/i.exec(clean);
    const hex = m ? m[1].toLowerCase() : (HEX_SHA_RE.test(clean) ? clean : null);
    if (!hex) return false;
    if (hex.length <= full.length) {
        return full.startsWith(hex);
    }
    return false;
}

function contentMentionsCommitSha(content, fullSha) {
    if (!content || !fullSha || content.length < 7) return false;
    const full = String(fullSha).toLowerCase();
    const shortPrefix = full.slice(0, 7);
    const rx = new RegExp(`\\b(${shortPrefix}[0-9a-f]*)\\b`, 'gi');
    let m;
    while ((m = rx.exec(content)) !== null) {
        const candidate = m[1].toLowerCase();
        if (candidate.length <= full.length && full.startsWith(candidate)) {
            return true;
        }
    }
    return false;
}

function prMatchesRef(prNumbers, rawPr) {
    if (!rawPr || !Array.isArray(prNumbers) || prNumbers.length === 0) return false;
    const m = /(?:#|\/pull\/|^)(\d+)\b/i.exec(String(rawPr).trim());
    if (!m) return false;
    return prNumbers.includes(m[1]);
}

const TRAILER_LINE_RE = /^\s*(?:co-authored-by|signed-off-by|reviewed-by|reviewed-on|acked-by|tested-by|reported-by|suggested-by|helped-by|change-id|pr-url|cc|bug|ticket|tracker|issue)\s*:/i;
const FIXES_ONLY_RE = /^\s*(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?|refs?|see|related to|part of)\b:?\s*(?:#\d+|gh-\d+|[\w.-]+\/[\w.-]+#\d+|https?:\/\/\S+)(?:[\s,;&]+(?:and\s+)?(?:#\d+|gh-\d+|[\w.-]+\/[\w.-]+#\d+|https?:\/\/\S+))*\s*[.]?\s*$/i;
const BUMP_BODY_RE = /^\s*(?:bumps?|updates?|upgrades?)\s+(?:\[?`?[\w@/.-]+`?\]?(?:\([^)]*\))?\s+)?(?:from|to)\b|this pr contains the following updates|^\s*dependabot will resolve/im;
const DUMP_HEADING_RE = /^\s{0,3}(?:#{1,6}\s*)?(?:\*\*)?(?:what'?s changed|release notes?|changelog|full changelog|commits|sourced from)\b/im;
const EXPLICIT_WHY_LABEL_RE = /^(?:why|reason|rationale|motivation)\s*:\s*/i;
const EMPTY_LABEL_RE = /^(?:n\/?a|none|see\b|tbd|todo|-)\b/i;
const NEGATED_BECAUSE_RE = /(?:\bnot|\bnever|n't)\s+(?:just\s+|only\s+|simply\s+)?because\b/i;
const CONVENTIONAL_SUBJECT_RE = /^[a-z]+(?:\([^)]*\))?!?:\s+/i;

const STRONG_CAUSAL_MARKERS = [
    /\bbecause\b/i,
    /\bso that\b/i,
    /\bin order to\b/i,
    /\bto avoid\b/i,
    /\bto prevent\b/i,
    /\bdue to\b/i,
    /\bas a result\b/i,
    /\bwas causing\b/i,
    /\bcaused by\b/i,
    /\bsince\s+(?:(?:the|it|its|this|that|there|a|an|these|those|all|both|each|every|no|not|only)\b(?!\s+(?:last|first|previous|beginning|start|release|version|v?\d))|[\w.:/#-]+\s+(?:is|are|was|were|has|have|had|does|do|can|could|will|would|must|should|may|might|needs?|uses?|stores?|ignores?|supports?|reads?|runs?|returns?|calls?|requires?|handles?|caches?)\b)/i
];

const MEDIUM_CAUSAL_MARKERS = [
    /\binstead of\b/i,
    /\brather than\b/i,
    /\bpreviously\b/i,
    /\bno longer\b/i,
    /\botherwise\b/i,
    /\bto fix\b/i,
    /\bregression\b/i
];

const PROBLEM_NOUN_RE = /\b(?:break(?:s|ing)?|broke|broken|fail(?:s|ed|ing|ure)?|crash(?:es|ed|ing)?|leak(?:s|ed|ing)?|corrupt(?:s|ed|ion)?|deadlock(?:s|ed)?|race\b|timeout(?:s)?|hang(?:s|ing)?|bug(?:s)?|error(?:s)?|wrong(?:ly)?|incorrect(?:ly)?|vulnerab\w*|cache[sd]?)\b/i;

function stripInlineMarkup(text) {
    return String(text || '')
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/<\/?[a-z][a-z0-9]*\b[^>]*>/gi, ' ')
        .replace(/(\*\*|__)(.+?)\1/g, '$2')
        .replace(/`([^`]*)`/g, '$1')
        .replace(/\s+/g, ' ')
        .trim();
}

function contentWordList(text) {
    return String(text || '').toLowerCase().match(/[a-z0-9]{3,}/g) || [];
}

function repeatsCommitTitle(sentence, titleWordSet) {
    if (titleWordSet.size < 3) return false;
    const words = contentWordList(sentence);
    if (words.length === 0) return true;
    let overlap = 0;
    for (const w of words) {
        if (titleWordSet.has(w)) overlap += 1;
    }
    return overlap / words.length >= 0.8 && words.length <= titleWordSet.size + 3;
}

function capAtWordBoundary(sentence, maxChars) {
    if (sentence.length <= maxChars) return sentence;
    const cut = sliceUtf16Safe(sentence, maxChars - 3);
    const lastSpace = cut.lastIndexOf(' ');
    return (lastSpace > Math.floor(maxChars * 0.5) ? cut.slice(0, lastSpace) : cut).trimEnd() + '...';
}

/**
 * Cherry-Pick #4: Deterministic Commit / PR Causal Rationale Extractor (Zero-LLM).
 * Extracts up to 2 causal sentences (`because`, `so that`, `to prevent`, `Why:`, etc.)
 * while rejecting Dependabot bumps, git trailers, code blocks, and bare summaries.
 *
 * @param {string} title
 * @param {string|null|undefined} body
 * @param {{ maxSentences?: number, maxCharsPerSentence?: number }} [options]
 * @returns {string|null}
 */
export function extractCommitCausalRationale(title, body, options = {}) {
    if (!body || typeof body !== 'string') return null;
    const maxSentences = Number.isFinite(options?.maxSentences) && options.maxSentences > 0
        ? Math.floor(options.maxSentences)
        : 2;
    const maxChars = Number.isFinite(options?.maxCharsPerSentence) && options.maxCharsPerSentence >= 40
        ? Math.floor(options.maxCharsPerSentence)
        : 180;

    let text = sliceUtf16Safe(body.replace(/\r\n?/g, '\n'), 6000);
    if (BUMP_BODY_RE.test(text)) return null;

    const dumpMatch = DUMP_HEADING_RE.exec(text);
    if (dumpMatch) text = text.slice(0, dumpMatch.index);

    text = text
        .replace(/<!--[\s\S]*?(?:-->|$)/g, '\n')
        .replace(/^\s*(```|~~~)[\s\S]*?(?:^\s*\1|$(?![\s\S]))/gm, '\n');

    const flatTitle = String(title || '').replace(/\s+/g, ' ').trim();
    const titleWords = new Set(contentWordList(flatTitle.replace(CONVENTIONAL_SUBJECT_RE, '')));

    const paragraphs = [];
    let buf = [];
    for (const rawLine of text.split('\n')) {
        const trimmed = rawLine.trim();
        if (!trimmed) {
            if (buf.length > 0) { paragraphs.push(buf.join(' ')); buf = []; }
            continue;
        }
        if (TRAILER_LINE_RE.test(trimmed) || FIXES_ONLY_RE.test(trimmed) || /^\|.*\|$/.test(trimmed)) {
            if (buf.length > 0) { paragraphs.push(buf.join(' ')); buf = []; }
            continue;
        }
        if (/^(?:[-*+]|\d+[.)])\s+/.test(trimmed)) {
            if (buf.length > 0) { paragraphs.push(buf.join(' ')); buf = []; }
            paragraphs.push(trimmed.replace(/^(?:[-*+]|\d+[.)])\s+/, ''));
            continue;
        }
        buf.push(trimmed);
    }
    if (buf.length > 0) paragraphs.push(buf.join(' '));

    const candidates = [];
    let pos = 0;

    for (const para of paragraphs) {
        let cleaned = stripInlineMarkup(para);
        if (!cleaned || cleaned === flatTitle) continue;

        let labelled = false;
        const labelMatch = EXPLICIT_WHY_LABEL_RE.exec(cleaned);
        if (labelMatch) {
            labelled = true;
            cleaned = cleaned.slice(labelMatch[0].length).trim();
            if (!cleaned || EMPTY_LABEL_RE.test(cleaned)) continue;
        }

        const sentences = cleaned.split(/(?<=[.!?])\s+(?=[A-Z0-9"'(\[])/);
        for (let idx = 0; idx < sentences.length; idx++) {
            const s = sentences[idx].trim();
            pos += 1;
            const isLabelFirst = labelled && idx === 0;
            const words = s.split(/\s+/).filter(Boolean);
            if (words.length < 5 || /\?$/.test(s)) continue;
            if (!isLabelFirst && repeatsCommitTitle(s, titleWords)) continue;

            const unquoted = s.replace(/"[^"]*"/g, ' ');
            if (NEGATED_BECAUSE_RE.test(unquoted)) continue;

            let score = 0;
            if (isLabelFirst) {
                score = 4;
            } else if (STRONG_CAUSAL_MARKERS.some((rx) => rx.test(unquoted))) {
                score = 3;
            } else if (MEDIUM_CAUSAL_MARKERS.some((rx) => rx.test(unquoted)) && PROBLEM_NOUN_RE.test(unquoted)) {
                score = 2;
            }

            if (score >= 2) {
                candidates.push({ pos, score, text: capAtWordBoundary(s, maxChars) });
            }
        }
    }

    if (candidates.length === 0) return null;
    const top = [...candidates]
        .sort((a, b) => (b.score - a.score) || (a.pos - b.pos))
        .slice(0, maxSentences)
        .sort((a, b) => a.pos - b.pos);
    return top.map((c) => c.text).join(' ');
}

/**
 * Cherry-Pick #1: Old-Hunk & Pre-Edit Snippet `git blame -w -M` Attribution.
 * Supports both unified diffs (`@@ -start,count`) AND `pre_edit` code snippets (`filePath` + `code`).
 * Batches all `-L start,end` ranges for a file into a single `git blame -w -M --porcelain` spawn.
 *
 * @param {string} codeOrDiff
 * @param {object} [options]
 * @returns {Array<object>}
 */
export function findBlamedDiffMemories(codeOrDiff, {
    filePath = '',
    targetProject,
    projectDb,
    ruleWeights = new Map(),
    maxFiles = MAX_BLAME_FILES,
    budgetMs = DEFAULT_BLAME_BUDGET_MS,
    runGit = defaultRunGit
} = {}) {
    if (!projectDb || !codeOrDiff || typeof codeOrDiff !== 'string') return [];

    const gitCtx = resolveProjectGitContext(targetProject);
    if (!gitCtx) return [];

    const isDiffInput = isUnifiedDiffText(codeOrDiff);
    let hunksByFile = new Map();
    if (isDiffInput) {
        hunksByFile = parseDiffOldHunks(codeOrDiff);
    } else if (filePath) {
        const resolvedSingle = resolveSafeRepoFile(filePath, gitCtx);
        if (resolvedSingle) {
            try {
                const diskText = fs.readFileSync(resolvedSingle.absPath, 'utf8');
                const snippetRanges = resolvePreEditSnippetRanges(diskText, codeOrDiff);
                if (snippetRanges.length > 0) {
                    hunksByFile.set(resolvedSingle.gitRelPath, snippetRanges);
                }
            } catch {
                return [];
            }
        }
    }

    if (hunksByFile.size === 0) return [];

    const deadline = Date.now() + Math.max(100, budgetMs);
    const blamedFileEntries = [];

    for (const [rawFile, ranges] of hunksByFile.entries()) {
        if (blamedFileEntries.length >= maxFiles) break;
        const remaining = deadline - Date.now();
        if (remaining <= 25) break;

        let resolved = resolveSafeRepoFile(rawFile, gitCtx);
        if (!resolved && isDiffInput) {
            const headResolved = resolveSafeHeadRepoFile(rawFile, gitCtx, { runGit, remainingMs: remaining });
            if (headResolved?.budgetExceeded) break;
            resolved = headResolved;
        }
        if (!resolved || ranges.length === 0) continue;

        const blameRemaining = deadline - Date.now();
        if (blameRemaining <= 25) break;

        let fileCommits = new Map();
        let blamedLines = [];
        let blameSucceeded = false;
        try {
            const rangeArgs = ranges.flatMap(([start, end]) => ['-L', `${start},${end}`]);
            const revArgs = isDiffInput ? ['HEAD'] : [];
            const stdout = runGit(
                ['blame', '-w', '-M', '--porcelain', ...rangeArgs, ...revArgs, '--', resolved.gitRelPath],
                gitCtx.gitRoot,
                blameRemaining
            );
            const parsedBlame = parseGitBlamePorcelain(stdout);
            fileCommits = parsedBlame.commits;
            blamedLines = parsedBlame.lineCommits.map((lc) => lc.line);
            blameSucceeded = true;
        } catch {
            // Fail open if line numbers exceed HEAD file length or file is untracked
        }

        if (!blameSucceeded || fileCommits.size === 0) continue;

        blamedFileEntries.push({
            gitRelPath: resolved.gitRelPath,
            hunkRanges: ranges,
            blamedLines,
            commits: fileCommits
        });
    }

    if (blamedFileEntries.length === 0) return [];

    let rows = [];
    try {
        const memHasProject = hasTableColumn(projectDb, 'ide_agent_memory', 'project');
        const memScope = projectScopeClause(targetProject);
        rows = memHasProject
            ? projectDb.prepare(`
                SELECT id, category, status, content, tags, provenance, project
                FROM ide_agent_memory
                WHERE category IN ('decision', 'invariant', 'blocker', 'bug') AND ${memScope.sql}
            `).all(...memScope.params)
            : projectDb.prepare(`
                SELECT id, category, status, content, tags, provenance
                FROM ide_agent_memory
                WHERE category IN ('decision', 'invariant', 'blocker', 'bug')
            `).all();
    } catch {
        return [];
    }

    // Track SHAs already represented in ide_agent_memory (including SUPERSEDED / INVALIDATED / silenced)
    // so raw `git show` fallback never resurrects a retired or explicitly false-positived decision.
    const trackedCommitShas = new Set();
    const matches = [];

    for (const row of rows) {
        let prov = null;
        if (row.provenance) {
            try {
                prov = typeof row.provenance === 'string' ? JSON.parse(row.provenance) : row.provenance;
            } catch {
                prov = null;
            }
        }
        if (!isRowInProjectScope(row, prov, targetProject)) continue;

        const content = String(row.content || '');
        const rowCommitSha = extractCommitShaFromRecord(prov, content);
        for (const entry of blamedFileEntries) {
            for (const [sha, commitInfo] of entry.commits.entries()) {
                const shaTracked =
                    (rowCommitSha && shaMatchesPrefix(sha, rowCommitSha)) ||
                    contentMentionsCommitSha(content, sha);
                const prTracked = !commitInfo.isMechanical && (
                    (prov?.pr && prMatchesRef(commitInfo.prNumbers, prov.pr)) ||
                    commitInfo.prNumbers.some((prNum) => new RegExp(`(?:\\bPR\\s*#|/pull/)${prNum}\\b`, 'i').test(content))
                );
                if (shaTracked || prTracked) {
                    trackedCommitShas.add(sha);
                }
            }
        }

        if (String(row.status || 'ACTIVE').toUpperCase() !== 'ACTIVE') continue;

        const weight = lookupWeightedRule(ruleWeights, 'mem', row.id);
        if (weight <= 0.2) continue;

        let matchedCitation = null;

        for (const entry of blamedFileEntries) {
            // 1. Direct commit SHA or explicit PR match from `git blame -w -M` on the exact hunk lines
            for (const [sha, commitInfo] of entry.commits.entries()) {
                const shortSha = sha.slice(0, 7);
                const commitHit =
                    (prov?.commit && shaMatchesPrefix(sha, prov.commit)) ||
                    contentMentionsCommitSha(content, sha);

                // Never match bare `#12` in free-text memory content (collides with `Memory #12` / `Rule #12`)
                const prHit = !commitInfo.isMechanical && (
                    (prov?.pr && prMatchesRef(commitInfo.prNumbers, prov.pr)) ||
                    commitInfo.prNumbers.some((prNum) => new RegExp(`(?:\\bPR\\s*#|/pull/)${prNum}\\b`, 'i').test(content))
                );

                if (commitHit || prHit) {
                    trackedCommitShas.add(sha);
                    const ranges = coalesceLineRanges(commitInfo.lines);
                    matchedCitation = `${formatLineRangesLabel(entry.gitRelPath, ranges)} @ ${shortSha}`;
                    break;
                }
            }
            if (matchedCitation) break;

            // 2. Provenance file + overlapping line-span match on blamed old hunk (only when blame succeeded)
            if (entry.commits.size > 0 && prov?.file && Number.isInteger(prov.start_line)) {
                const isAbsProv = path.isAbsolute(unquoteGitPath(prov.file));
                const provNorm = normalizeRepoOrAbsPath(prov.file, gitCtx);
                const fileMatches = provNorm && (
                    isAbsProv
                        ? provNorm === entry.gitRelPath
                        : (
                            provNorm === entry.gitRelPath ||
                            entry.gitRelPath.endsWith('/' + provNorm) ||
                            provNorm.endsWith('/' + entry.gitRelPath)
                        )
                );
                if (fileMatches) {
                    const pStart = prov.start_line;
                    const pEnd = Number.isInteger(prov.end_line) ? prov.end_line : pStart;
                    const overlapped = Array.isArray(entry.blamedLines)
                        && entry.blamedLines.some((ln) => ln >= pStart && ln <= pEnd);
                    if (overlapped) {
                        matchedCitation = `${entry.gitRelPath}#L${pStart}${pEnd !== pStart ? `-L${pEnd}` : ''}`;
                        break;
                    }
                }
            }
        }

        if (matchedCitation) {
            matches.push({
                id: row.id,
                ruleKey: `mem:${row.id}`,
                category: row.category,
                content,
                weight,
                blameMatched: true,
                is_drifted: Boolean(prov?.is_drifted),
                provenance: {
                    ...(prov || {}),
                    citation: `Blame ${matchedCitation}`
                },
                _rawRow: row
            });
        }
    }

    // 3. Day-0 Zero-Setup On-Demand Commit Body Rationale Fallback (INV-ALIGN-REASON-04):
    //    When no stored memory covers a blamed commit, inspect `git show -s` locally (<3ms)
    //    and surface the commit's stated causal rationale if one exists.
    if (matches.length < 3) {
        const seenFallbackShas = new Set();
        for (const entry of blamedFileEntries) {
            if (matches.length >= 3) break;
            for (const [sha, commitInfo] of entry.commits.entries()) {
                if (matches.length >= 3) break;
                if (commitInfo.isMechanical || trackedCommitShas.has(sha) || seenFallbackShas.has(sha)) {
                    continue;
                }
                seenFallbackShas.add(sha);

                const shortSha = sha.slice(0, 7);
                const ruleKey = `git:${shortSha}`;
                const weight = ruleWeights.has(ruleKey) ? ruleWeights.get(ruleKey) : 1.0;
                if (weight <= 0.2) continue;

                const remaining = deadline - Date.now();
                if (remaining <= 40) break;

                try {
                    const showOut = runGit(
                        ['show', '-s', '--format=%s%n%n%b', sha],
                        gitCtx.gitRoot,
                        remaining
                    );
                    const splitIdx = showOut.indexOf('\n\n');
                    const subject = sliceUtf16Safe((splitIdx === -1 ? showOut : showOut.slice(0, splitIdx)).trim(), 200);
                    const body = splitIdx === -1 ? '' : showOut.slice(splitIdx + 2);
                    const rationale = extractCommitCausalRationale(subject, body);
                    if (rationale) {
                        const ranges = coalesceLineRanges(commitInfo.lines);
                        matches.push({
                            id: ruleKey,
                            ruleKey,
                            category: 'decision',
                            content: `${subject} (${rationale})`,
                            weight,
                            blameMatched: true,
                            is_drifted: false,
                            provenance: {
                                commit: shortSha,
                                citation: `Git Commit ${formatLineRangesLabel(entry.gitRelPath, ranges)} @ ${shortSha}`
                            }
                        });
                    }
                } catch {
                    // Fail open if commit object is unavailable in shallow clone
                }
            }
        }
    }

    matches.sort((a, b) => {
        const catDiff = (BLAME_CATEGORY_RANK[b.category] ?? 0) - (BLAME_CATEGORY_RANK[a.category] ?? 0);
        if (catDiff !== 0) return catDiff;
        const driftDiff = (a.is_drifted ? 1 : 0) - (b.is_drifted ? 1 : 0);
        if (driftDiff !== 0) return driftDiff;
        const weightDiff = (b.weight ?? 1.0) - (a.weight ?? 1.0);
        if (weightDiff !== 0) return weightDiff;
        const numA = Number(a.id);
        const numB = Number(b.id);
        if (Number.isFinite(numA) && Number.isFinite(numB)) return numB - numA;
        return String(b.id).localeCompare(String(a.id));
    });

    return matches;
}

function extractCommitShaFromRecord(prov, content) {
    if (prov?.commit) {
        const clean = String(prov.commit).trim();
        const m = /\b([0-9a-f]{7,64})$/i.exec(clean);
        if (m) return m[1].toLowerCase();
    }
    const contentMatch = /\bcommit\s+`?([0-9a-f]{7,64})`?\b/i.exec(String(content || ''));
    if (contentMatch) return contentMatch[1].toLowerCase();
    return null;
}

function resolveTerminalReplacement(rowId, byIdMap) {
    let cur = byIdMap.get(rowId);
    const visited = new Set([rowId]);
    while (cur && cur.superseded_by && !visited.has(cur.superseded_by)) {
        visited.add(cur.superseded_by);
        const next = byIdMap.get(cur.superseded_by);
        if (!next) break;
        cur = next;
    }
    return cur && String(cur.status || '').toUpperCase() === 'ACTIVE' ? cur : null;
}

/**
 * Checks whether the active replacement memory explicitly re-anchored and ratified
 * the exact same file hash or verbatim `quoted_sentence` as the superseded memory
 * (e.g., milestone rollups `#1072 -> #1073` where the code span remains authoritative).
 */
function resolveSafeRepoOrHeadFile(rawCandidate, gitCtx, headOpts = null) {
    if (!rawCandidate || typeof rawCandidate !== 'string') return null;
    const unquoted = unquoteGitPath(rawCandidate);
    if (!unquoted || unquoted === '/dev/null' || /[\x00-\x1f\x7f]/.test(unquoted)) return null;

    const checkHead = (target, bases = null) => {
        if (!headOpts?.runGit) return null;
        const remainingMs = Number.isFinite(headOpts.deadline)
            ? headOpts.deadline - Date.now()
            : DEFAULT_STALE_BUDGET_MS;
        const headSafe = resolveSafeHeadRepoFile(target, gitCtx, {
            runGit: headOpts.runGit,
            remainingMs,
            bases
        });
        if (headSafe?.budgetExceeded || (Number.isFinite(headOpts.deadline) && Date.now() >= headOpts.deadline && !headSafe)) {
            return { budgetExceeded: true };
        }
        if (headSafe?.gitError) {
            return { gitError: true };
        }
        return headSafe;
    };

    if (path.isAbsolute(unquoted)) {
        const safe = resolveSafeRepoFile(unquoted, gitCtx);
        if (safe) return safe;
        return checkHead(unquoted);
    }

    const norm = normalizeRepoRelativePath(unquoted);
    if (!norm || isProseOrGeneratedFile(norm)) return null;

    // Resolve worktree AND HEAD per base directory so a root worktree file never shadows a nested HEAD file
    const searchBases = Array.isArray(headOpts?.bases) ? headOpts.bases : getRepoBaseDirs(gitCtx);
    for (const base of searchBases) {
        const safe = resolveSafeRepoFile(norm, gitCtx, { bases: [base] });
        if (safe) return safe;
        const headSafe = checkHead(norm, [base]);
        if (headSafe?.budgetExceeded || headSafe?.gitError || headSafe?.gitRelPath) {
            return headSafe;
        }
    }
    return null;
}

function resolveCanonicalGitRelPath(rawPath, gitCtx, headOpts = null) {
    if (!rawPath || typeof rawPath !== 'string') return null;
    const unquoted = unquoteGitPath(rawPath);
    if (!unquoted || unquoted === '/dev/null' || /[\x00-\x1f\x7f]/.test(unquoted)) return null;
    if (gitCtx?.gitRoot) {
        if (path.isAbsolute(unquoted)) {
            return normalizeRepoOrAbsPath(unquoted, gitCtx);
        }
        const norm = normalizeRepoRelativePath(unquoted);
        if (!norm) return null;
        // Resolve worktree AND HEAD per base directory (projectRoot first, then gitRoot)
        for (const base of getRepoBaseDirs(gitCtx)) {
            const safe = resolveSafeRepoFile(norm, gitCtx, { bases: [base] });
            if (safe?.gitRelPath) {
                return normalizeRepoRelativePath(safe.gitRelPath);
            }
            const candidateAbs = path.resolve(base, norm);
            try {
                if (fs.existsSync(candidateAbs)) {
                    const realAbs = fs.realpathSync(candidateAbs);
                    const gitRel = path.relative(gitCtx.gitRoot, realAbs).replace(/\\/g, '/');
                    if (gitRel && !gitRel.startsWith('..') && !path.isAbsolute(gitRel)) {
                        return normalizeRepoRelativePath(gitRel);
                    }
                }
            } catch {
                // ignore fs errors and check HEAD / next base
            }
            if (headOpts?.runGit) {
                const remainingMs = Number.isFinite(headOpts.deadline)
                    ? headOpts.deadline - Date.now()
                    : DEFAULT_STALE_BUDGET_MS;
                const headSafe = resolveSafeHeadRepoFile(norm, gitCtx, {
                    runGit: headOpts.runGit,
                    remainingMs,
                    bases: [base]
                });
                if (headSafe?.budgetExceeded || (Number.isFinite(headOpts.deadline) && Date.now() >= headOpts.deadline && !headSafe)) {
                    headOpts.budgetExceeded = true;
                    return null;
                }
                if (headSafe?.gitError) {
                    headOpts.gitError = true;
                    return null;
                }
                if (headSafe?.gitRelPath) {
                    return normalizeRepoRelativePath(headSafe.gitRelPath);
                }
            }
        }
        return norm;
    }
    return normalizeRepoOrAbsPath(unquoted, gitCtx);
}

function isCodeReRatifiedByReplacement(oldProv, replProv, gitCtx = null, headOpts = null) {
    if (!oldProv?.file || !replProv?.file) return false;
    const hasMatchingAnchor = Boolean(
        (oldProv.anchor_hash && replProv.anchor_hash && oldProv.anchor_hash === replProv.anchor_hash) ||
        (oldProv.quoted_sentence &&
            replProv.quoted_sentence &&
            String(oldProv.quoted_sentence).trim() === String(replProv.quoted_sentence).trim())
    );
    if (!hasMatchingAnchor) return false;

    const oldIsAbs = path.isAbsolute(unquoteGitPath(oldProv.file));
    const replIsAbs = path.isAbsolute(unquoteGitPath(replProv.file));
    const oldFile = resolveCanonicalGitRelPath(oldProv.file, gitCtx, headOpts);
    if (headOpts?.budgetExceeded || headOpts?.gitError) return false;
    const replFile = resolveCanonicalGitRelPath(replProv.file, gitCtx, headOpts);
    if (headOpts?.budgetExceeded || headOpts?.gitError) return false;
    if (!oldFile || !replFile) return false;
    return (gitCtx?.gitRoot || oldIsAbs || replIsAbs)
        ? oldFile === replFile
        : (oldFile === replFile || oldFile.endsWith('/' + replFile) || replFile.endsWith('/' + oldFile));
}

/**
 * Cherry-Pick #2: Reverse Supersession `stale-code` Scanner.
 * Finds `SUPERSEDED` memories anchored to a Git commit SHA and checks whether `HEAD`
 * still contains lines `git blame -w -M`d to that superseded commit, respecting
 * span-anchored ranges and active re-ratifications.
 *
 * @param {object} [options]
 * @returns {{ findings: Array<object>, totalStaleLines: number, budgetExceeded: boolean }}
 */
export function scanSupersededStaleCode({
    targetProject,
    projectDb,
    maxFilesPerDecision = MAX_STALE_FILES_PER_DECISION,
    budgetMs = DEFAULT_STALE_BUDGET_MS,
    runGit = defaultRunGit
} = {}) {
    if (!projectDb) {
        return { findings: [], totalStaleLines: 0, budgetExceeded: false, scanIncomplete: false, scanErrorCount: 0 };
    }

    let rows = [];
    try {
        const memHasProject = hasTableColumn(projectDb, 'ide_agent_memory', 'project');
        const memScope = projectScopeClause(targetProject);
        rows = memHasProject
            ? projectDb.prepare(`
                SELECT id, category, content, status, superseded_by, provenance, project
                FROM ide_agent_memory
                WHERE ${memScope.sql}
            `).all(...memScope.params)
            : projectDb.prepare(`
                SELECT id, category, content, status, superseded_by, provenance
                FROM ide_agent_memory
            `).all();
    } catch {
        return { findings: [], totalStaleLines: 0, budgetExceeded: false, scanIncomplete: true, scanErrorCount: 1 };
    }

    const gitCtx = resolveProjectGitContext(targetProject);
    if (!gitCtx) {
        const hasEligibleSuperseded = rows.some(
            (r) => String(r.status || '').toUpperCase() === 'SUPERSEDED' && Boolean(r.superseded_by)
        );
        return {
            findings: [],
            totalStaleLines: 0,
            budgetExceeded: false,
            scanIncomplete: hasEligibleSuperseded,
            scanErrorCount: hasEligibleSuperseded ? 1 : 0
        };
    }

    const byId = new Map();
    for (const r of rows) byId.set(r.id, r);

    const deadline = Date.now() + Math.max(100, budgetMs);
    const blameCache = new Map();
    const headFileCache = new Map();
    const globalStaleLinesByFile = new Map();
    const findings = [];
    let budgetExceeded = false;
    let scanErrorCount = 0;

    for (const row of rows) {
        if (String(row.status || '').toUpperCase() !== 'SUPERSEDED' || !row.superseded_by) continue;
        if (Date.now() >= deadline) {
            budgetExceeded = true;
            break;
        }

        const replacement = resolveTerminalReplacement(row.id, byId);
        if (!replacement) continue;

        let prov = null;
        if (row.provenance) {
            try {
                prov = typeof row.provenance === 'string' ? JSON.parse(row.provenance) : row.provenance;
            } catch {
                prov = null;
            }
        }
        if (!isRowInProjectScope(row, prov, targetProject)) continue;

        const oldSha = extractCommitShaFromRecord(prov, row.content);
        if (!oldSha) continue;

        let replProv = null;
        if (replacement.provenance) {
            try {
                replProv = typeof replacement.provenance === 'string' ? JSON.parse(replacement.provenance) : replacement.provenance;
            } catch {
                replProv = null;
            }
        }

        const reRatifyStatus = { runGit, deadline, budgetExceeded: false, gitError: false };
        const reRatified = isCodeReRatifiedByReplacement(prov, replProv, gitCtx, reRatifyStatus);
        if (reRatifyStatus.budgetExceeded) {
            budgetExceeded = true;
            break;
        }
        if (reRatifyStatus.gitError) {
            scanErrorCount += 1;
            continue;
        }
        if (reRatified) continue;

        const replSha = extractCommitShaFromRecord(replProv, replacement.content);
        if (
            replSha &&
            (replSha.length >= oldSha.length
                ? shaMatchesPrefix(replSha, oldSha)
                : shaMatchesPrefix(oldSha, replSha))
        ) continue;

        /** @type {Array<{ gitRelPath: string, absPath: string|null, scopedRanges: Array<[number, number]>|null }>} */
        const candidateTargets = [];

        if (prov?.file) {
            const safe = resolveSafeRepoOrHeadFile(prov.file, gitCtx, { runGit, deadline });
            if (safe?.budgetExceeded) {
                budgetExceeded = true;
                break;
            }
            if (safe?.gitError) {
                scanErrorCount += 1;
                continue;
            }
            if (safe?.gitRelPath) {
                let scopedRanges = null;
                if (prov.quoted_sentence && typeof prov.quoted_sentence === 'string') {
                    const remaining = deadline - Date.now();
                    if (remaining <= 25) {
                        budgetExceeded = true;
                        break;
                    }
                    let headText;
                    if (headFileCache.has(safe.gitRelPath)) {
                        headText = headFileCache.get(safe.gitRelPath);
                    } else {
                        try {
                            headText = runGit(['show', `HEAD:${safe.gitRelPath}`], gitCtx.gitRoot, remaining);
                            headFileCache.set(safe.gitRelPath, headText);
                        } catch (err) {
                            if (isGitTimeoutError(err) || Date.now() >= deadline) {
                                budgetExceeded = true;
                                break;
                            }
                            scanErrorCount += 1;
                            continue;
                        }
                    }
                    const quoteResolution = resolveAnchoredQuoteRanges(headText, prov.quoted_sentence, {
                        startLine: prov.start_line,
                        endLine: prov.end_line
                    });
                    if (quoteResolution.ambiguous) {
                        scanErrorCount += 1;
                        continue;
                    }
                    if (quoteResolution.ranges.length === 0) {
                        // Quoted sentence was already removed/replaced in HEAD -> no longer stale!
                        continue;
                    }
                    scopedRanges = quoteResolution.ranges;
                } else if (Number.isInteger(prov.start_line) && prov.start_line >= 1) {
                    const endLine = Number.isInteger(prov.end_line) && prov.end_line >= prov.start_line
                        ? prov.end_line
                        : prov.start_line;
                    scopedRanges = [[prov.start_line, endLine]];
                }
                candidateTargets.push({
                    gitRelPath: safe.gitRelPath,
                    absPath: safe.absPath,
                    scopedRanges
                });
            }
        } else {
            const remaining = deadline - Date.now();
            if (remaining <= 25) {
                budgetExceeded = true;
                break;
            }
            try {
                const treeOut = runGit(
                    ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', oldSha],
                    gitCtx.gitRoot,
                    remaining
                );
                for (const rawLine of treeOut.split(/\r?\n/)) {
                    if (candidateTargets.length >= maxFilesPerDecision) break;
                    const safe = resolveSafeRepoOrHeadFile(rawLine, gitCtx, { runGit, deadline, bases: [gitCtx.gitRoot] });
                    if (safe?.budgetExceeded) {
                        budgetExceeded = true;
                        break;
                    }
                    if (safe?.gitError) {
                        scanErrorCount += 1;
                        continue;
                    }
                    if (safe?.gitRelPath) {
                        candidateTargets.push({
                            gitRelPath: safe.gitRelPath,
                            absPath: safe.absPath,
                            scopedRanges: null
                        });
                    }
                }
            } catch (err) {
                if (isGitTimeoutError(err) || Date.now() >= deadline) {
                    budgetExceeded = true;
                    break;
                }
                scanErrorCount += 1;
                continue;
            }
        }

        if (budgetExceeded) break;
        if (candidateTargets.length === 0) continue;

        const fileHits = [];
        let memoryStaleLines = 0;

        for (const target of candidateTargets) {
            const remaining = deadline - Date.now();
            if (remaining <= 25) {
                budgetExceeded = true;
                break;
            }

            const cacheKey = target.scopedRanges
                ? `${target.gitRelPath}::${target.scopedRanges.map(([s, e]) => `${s}-${e}`).join(',')}`
                : target.gitRelPath;

            let parsedBlame = blameCache.get(cacheKey);
            if (!parsedBlame) {
                try {
                    const rangeArgs = target.scopedRanges
                        ? target.scopedRanges.flatMap(([s, e]) => ['-L', `${s},${e}`])
                        : [];
                    const blameOut = runGit(
                        ['blame', '-w', '-M', '--porcelain', ...rangeArgs, 'HEAD', '--', target.gitRelPath],
                        gitCtx.gitRoot,
                        remaining
                    );
                    parsedBlame = parseGitBlamePorcelain(blameOut);
                    blameCache.set(cacheKey, parsedBlame);
                } catch (err) {
                    if (isGitTimeoutError(err) || Date.now() >= deadline) {
                        budgetExceeded = true;
                        break;
                    }
                    scanErrorCount += 1;
                    continue;
                }
            }

            const matchingLines = [];
            for (const [sha, info] of parsedBlame.commits.entries()) {
                if (shaMatchesPrefix(sha, oldSha)) {
                    matchingLines.push(...info.lines);
                }
            }

            if (matchingLines.length > 0) {
                const ranges = coalesceLineRanges(matchingLines);
                const uniqueCount = ranges.reduce((acc, [s, e]) => acc + (e - s + 1), 0);
                memoryStaleLines += uniqueCount;
                const prevLines = globalStaleLinesByFile.get(target.gitRelPath) || [];
                prevLines.push(...matchingLines);
                globalStaleLinesByFile.set(target.gitRelPath, prevLines);
                fileHits.push({
                    file: target.gitRelPath,
                    lines: uniqueCount,
                    ranges,
                    citation: formatLineRangesLabel(target.gitRelPath, ranges)
                });
            }
        }

        if (fileHits.length > 0) {
            findings.push({
                supersededId: row.id,
                supersededContent: String(row.content || ''),
                replacedById: replacement.id,
                replacedByContent: String(replacement.content || ''),
                commit: oldSha.slice(0, 7),
                totalLines: memoryStaleLines,
                files: fileHits
            });
        }
        if (budgetExceeded) break;
    }

    let totalStaleLines = 0;
    for (const lines of globalStaleLinesByFile.values()) {
        const unioned = coalesceLineRanges(lines);
        totalStaleLines += unioned.reduce((acc, [s, e]) => acc + (e - s + 1), 0);
    }

    return {
        findings,
        totalStaleLines,
        budgetExceeded,
        scanIncomplete: budgetExceeded || scanErrorCount > 0,
        scanErrorCount
    };
}
