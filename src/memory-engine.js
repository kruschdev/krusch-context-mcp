/**
 * @module memory-engine
 * Universal Memory & Steering Engine for AI Agents.
 * Implements:
 * 1. Safe episodic memory CRUD with strict closed taxonomy
 * 2. Temporal superseding with lineage tracking
 * 3. Explicit invalidation requiring mandatory reason
 * 4. Near-duplicate detection (threshold 0.85) proposing supersede
 * 5. Full provenance recording (author, file, commit, pr, confidence)
 * 6. 30-day TTL decay review
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { pool } from '../db/pool.js';
import { getEmbedding, calibrateQuerySimilarity } from './embedding-helper.js';
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { getProjectDb, cosineSimilarity, getParsedEmbedding, encodeEmbeddingBlob, pushProjectMemory, resolveProjectPath, withTransaction, selectScopedNuggets } from './sqlite-engine.js';
import { checkNearDuplicateMemory, getStorageMode } from './storage-adapter.js';
import { generateTagsFromLLM, extractHeuristicTags } from './llm-tags.js';
import { detectCurrentProject, getWorktreeStatus, isValidExplicitProjectName, assertValidExplicitProject } from './project-helper.js';
import { ensureEpisodeRollups } from './episode-rollup.js';
import { scanSupersededStaleCode } from './git-alignment-guard.js';
import { sliceUtf16Safe } from './text-utils.js';

function createReadOnlySet(values) {
    const backing = new Set(values);
    return Object.freeze({
        get size() {
            return backing.size;
        },
        has(value) {
            return backing.has(value);
        },
        values() {
            return backing.values();
        },
        keys() {
            return backing.keys();
        },
        entries() {
            return backing.entries();
        },
        forEach(callback, thisArg) {
            return backing.forEach(callback, thisArg);
        },
        [Symbol.iterator]() {
            return backing[Symbol.iterator]();
        }
    });
}

export const CLOSED_CATEGORIES = createReadOnlySet(['decision', 'bug', 'invariant', 'lesson', 'blocker']);
const DECAY_RATE = 0.01;
const AUTO_TAG = true;

export { assertValidExplicitProject };

function projectScopeClause(targetProject, col = 'project') {
    if (targetProject) {
        return { sql: `(${col} = ? OR ${col} IS NULL)`, params: [targetProject] };
    }
    return { sql: `${col} IS NULL`, params: [] };
}

function clampLimit(limit, defaultVal, min = 1, max = 500) {
    if (limit === undefined || limit === null || limit === '') return defaultVal;
    const n = Number(limit);
    if (!Number.isFinite(n)) return defaultVal;
    return Math.min(max, Math.max(min, Math.floor(n)));
}

export function normalizeQuoteSpan(text) {
    return String(text || '').replace(/\r\n?/g, '\n').trim();
}

function findClosestQuotePos(normalizedFileText, normalizedQuote, preferredStartLine = null) {
    if (!normalizedQuote) return -1;
    const firstPos = normalizedFileText.indexOf(normalizedQuote);
    if (firstPos === -1) return -1;
    const targetLine = Number(preferredStartLine);
    if (!Number.isFinite(targetLine) || targetLine <= 0) {
        return firstPos;
    }
    let bestPos = firstPos;
    let bestDist = Infinity;
    let pos = firstPos;
    let curLine = 1;
    let lastIdx = 0;
    while (pos !== -1) {
        for (let i = lastIdx; i < pos; i++) {
            if (normalizedFileText.charCodeAt(i) === 10) curLine++;
        }
        lastIdx = pos;
        const dist = Math.abs(curLine - targetLine);
        if (dist < bestDist) {
            bestDist = dist;
            bestPos = pos;
            if (dist === 0) break;
        }
        pos = normalizedFileText.indexOf(normalizedQuote, pos + 1);
    }
    return bestPos;
}

const SECRET_PATTERNS = [
    { label: 'OpenRouter API Key', regex: /\bsk-or-v1-[A-Za-z0-9_-]{20,}\b/ },
    { label: 'OpenAI/Anthropic API Key', regex: /\bsk-(?:proj-|ant-|live-|svcacct-)?[A-Za-z0-9_-]{20,}\b/ },
    { label: 'GitHub Personal Access Token', regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{35,}\b/ },
    { label: 'Google API Key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
    { label: 'AWS Access Key ID', regex: /\bAKIA[0-9A-Z]{16}\b/ },
    { label: 'Slack Token', regex: /\bxox[baprs]-[0-9A-Za-z-]{20,}\b/ },
    { label: 'Database Connection URL Secret', regex: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s/]+:(?!(?:password|REDACTED|pass|postgres|\*+)@)[^@\s]{6,}@[^\s/]+/i },
    { label: 'Private Key Block', regex: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/ }
];

const RELOC_IGNORED_DIRS = new Set([
    '.git',
    'node_modules',
    '.agent',
    '.krusch-stack',
    'dist',
    'build',
    'coverage',
    '__pycache__',
    '.venv',
    'venv',
    '.next',
    'benchmarks'
]);

const MAX_RELOC_SCAN_FILES = 250;
const MAX_RELOC_FILE_BYTES = 512 * 1024;
const MAX_RELOC_WALKS_PER_CALL = 8;

/**
 * Triggers fire-and-forget PostgreSQL/HydraDB mirror sync after local SQLite commit,
 * logging unexpected async rejections to stderr instead of silently swallowing them.
 */
export function triggerBackgroundMemoryPush(targetProject, db, pushFn = pushProjectMemory) {
    Promise.resolve()
        .then(() => pushFn(targetProject, db))
        .then((res) => {
            if (res && res.ok === false) {
                console.error(JSON.stringify({
                    module: 'memory-engine',
                    operation: 'pushProjectMemory',
                    project: targetProject,
                    error: res.error || 'push returned ok:false'
                }));
            }
        })
        .catch((err) => {
            console.error(JSON.stringify({
                module: 'memory-engine',
                operation: 'pushProjectMemory',
                project: targetProject,
                error: err?.message || String(err)
            }));
        });
}

/**
 * Checks whether a candidate file path points to a sensitive secret dotfile or key file.
 */
function isSensitiveAnchorFile(filePath) {
    if (!filePath || typeof filePath !== 'string') return true;
    const base = path.basename(filePath).toLowerCase();
    if (base === '.env') return true;
    if (base.startsWith('.env.') && !/\.(?:example|sample|template|schema|dist)$/i.test(base)) return true;
    if (base.startsWith('id_rsa') || base === 'id_ed25519' || base === 'id_ecdsa' || base === 'id_dsa') return true;
    if (base === 'credentials.json') return true;
    if (base.endsWith('.pem') || base.endsWith('.key')) return true;
    return false;
}

/**
 * Scans text for raw credentials/secrets before persistence (FlowState secrets_scan parity).
 * Returns null if clean, or the matched secret pattern label if a leak is detected.
 */
export function scanForSecretLeak(text) {
    if (!text || typeof text !== 'string') return null;
    for (const { label, regex } of SECRET_PATTERNS) {
        if (regex.test(text)) return label;
    }
    return null;
}

/**
 * Computes normalized SHA-256 hash of a text span or file page (KruschNexus INV-12 parity).
 */
export function computeNormalizedSpanHash(text) {
    const normalized = String(text || '').replace(/\r\n/g, '\n').trim();
    return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

/**
 * Concurrency contract: single-writer, multiple-reader bounded cache for anchored files (BUG-01).
 * Asynchronous writes/reads acquire anchoredCacheMutex to prevent interleaved state corruption.
 */
const anchoredFileCache = new Map();
const MAX_ANCHORED_FILE_CACHE = 300;
const MAX_ANCHORED_FILE_CACHE_BYTES = 32 * 1024 * 1024;
let anchoredFileCacheBytes = 0;
let _anchoredCacheLock = Promise.resolve();

function deleteAnchoredCacheEntry(key) {
    const prev = anchoredFileCache.get(key);
    if (prev) {
        anchoredFileCacheBytes = Math.max(0, anchoredFileCacheBytes - (prev.byteLength || 0));
        anchoredFileCache.delete(key);
    }
}

export async function withAnchoredCacheLock(fn) {
    const next = _anchoredCacheLock.then(fn, fn);
    _anchoredCacheLock = next.catch((err) => {
        console.error('[AnchoredCacheLock] Lock task error:', err?.message || err);
    });
    return next;
}

/**
 * Reads an anchored file and computes its normalized SHA-256 hash with (mtimeMs, ctimeMs, ino, size) memoization
 * and a 32 MiB total byte cap.
 */
export function readAnchoredFileCached(absPath, { fsImpl = fs, throwOnError = false } = {}) {
    try {
        const st = fsImpl.statSync(absPath);
        if (!st.isFile() || st.size > 5 * 1024 * 1024) return null;
        const cached = anchoredFileCache.get(absPath);
        if (
            cached &&
            cached.mtimeMs === st.mtimeMs &&
            cached.ctimeMs === st.ctimeMs &&
            cached.ino === st.ino &&
            cached.size === st.size
        ) {
            return cached;
        }
        const fileText = fsImpl.readFileSync(absPath, 'utf8');
        const currentHash = computeNormalizedSpanHash(fileText);
        const byteLength = Buffer.byteLength(fileText, 'utf8');
        const entry = Object.freeze({
            mtimeMs: st.mtimeMs,
            ctimeMs: st.ctimeMs,
            ino: st.ino,
            size: st.size,
            byteLength,
            fileText,
            currentHash
        });
        if (anchoredFileCache.has(absPath)) {
            deleteAnchoredCacheEntry(absPath);
        }
        while (
            anchoredFileCache.size > 0 &&
            (anchoredFileCache.size >= MAX_ANCHORED_FILE_CACHE ||
                anchoredFileCacheBytes + byteLength > MAX_ANCHORED_FILE_CACHE_BYTES)
        ) {
            const oldestKey = anchoredFileCache.keys().next().value;
            deleteAnchoredCacheEntry(oldestKey);
        }
        if (byteLength <= MAX_ANCHORED_FILE_CACHE_BYTES) {
            anchoredFileCache.set(absPath, entry);
            anchoredFileCacheBytes += byteLength;
        }
        return entry;
    } catch (err) {
        console.error(JSON.stringify({
            module: 'memory-engine',
            operation: 'readAnchoredFileCached',
            path: absPath,
            error: err.message
        }));
        if (throwOnError || (err && err.code && err.code !== 'ENOENT')) {
            throw err;
        }
        return null;
    }
}

export async function readAnchoredFileCachedAsync(absPath, options = {}) {
    return withAnchoredCacheLock(async () => readAnchoredFileCached(absPath, options));
}

/**
 * Safely resolves a provenance file path strictly within targetProject's workspace root
 * (strict path-traversal, cross-project, sensitive-file & symlink guard — INV-12 / C2-01).
 */
export function resolveAnchoredFilePath(fileRef, targetProject) {
    if (!fileRef || typeof fileRef !== 'string') return null;
    if (targetProject !== undefined && targetProject !== null && !isValidExplicitProjectName(targetProject)) return null;
    const cleaned = fileRef.trim();
    if (!cleaned || cleaned.includes('\0') || cleaned.includes('..')) return null;
    if (isSensitiveAnchorFile(cleaned)) return null;

    const projectRoot = resolveProjectPath(targetProject);
    if (!projectRoot) return null;

    const resolvedRoot = path.resolve(projectRoot);
    let realRoot = resolvedRoot;
    try {
        if (fs.existsSync(resolvedRoot)) {
            realRoot = fs.realpathSync(resolvedRoot);
        }
    } catch (err) {
        console.error(JSON.stringify({
            module: 'memory-engine',
            operation: 'resolveAnchorRoot',
            target: resolvedRoot,
            error: err.message
        }));
        return null;
    }

    // Only strip a leading `projects/<targetProject>/` prefix when it explicitly matches targetProject's own dir.
    const normProjNames = new Set(
        [path.basename(resolvedRoot), path.basename(realRoot), targetProject ? String(targetProject).trim() : '']
            .filter(Boolean)
            .map((n) => n.toLowerCase())
    );
    let relativeCandidate = cleaned.replace(/\\/g, '/');
    const projPrefixMatch = relativeCandidate.match(/^(?:\.\/|\/)?projects\/([^/]+)\/(.*)$/i);
    let strippedMatchingPrefix = false;
    if (projPrefixMatch) {
        if (normProjNames.has(projPrefixMatch[1].toLowerCase())) {
            relativeCandidate = projPrefixMatch[2];
            strippedMatchingPrefix = true;
        } else {
            return null;
        }
    }
    if (!relativeCandidate || relativeCandidate.includes('\0') || relativeCandidate.includes('..')) {
        return null;
    }
    if (isSensitiveAnchorFile(relativeCandidate)) return null;

    const candidates = [];
    if (path.isAbsolute(cleaned) && !strippedMatchingPrefix) {
        candidates.push(path.resolve(cleaned));
    } else {
        candidates.push(path.resolve(realRoot, relativeCandidate));
        if (resolvedRoot !== realRoot) {
            candidates.push(path.resolve(resolvedRoot, relativeCandidate));
        }
    }

    for (const resolvedTarget of candidates) {
        if (isSensitiveAnchorFile(resolvedTarget)) continue;
        const relResolved = path.relative(resolvedRoot, resolvedTarget);
        const relReal = path.relative(realRoot, resolvedTarget);
        const inResolved = !relResolved.startsWith('..') && !path.isAbsolute(relResolved) && relResolved !== '';
        const inReal = !relReal.startsWith('..') && !path.isAbsolute(relReal) && relReal !== '';
        if (!inResolved && !inReal) continue;

        if (fs.existsSync(resolvedTarget)) {
            try {
                const realTarget = fs.realpathSync(resolvedTarget);
                if (isSensitiveAnchorFile(realTarget)) continue;
                const realRel = path.relative(realRoot, realTarget);
                if (realRel.startsWith('..') || path.isAbsolute(realRel) || realRel === '') {
                    continue;
                }
                const st = fs.statSync(realTarget);
                if (st.isFile() && st.size <= 5 * 1024 * 1024) {
                    return realTarget;
                }
            } catch (err) {
                console.error(JSON.stringify({
                    module: 'memory-engine',
                    operation: 'resolveAnchorTarget',
                    target: resolvedTarget,
                    error: err.message,
                    stack: err.stack
                }));
            }
        }
    }

    // Return expected path inside realRoot ONLY if the target does not exist on disk (for missing-file drift check)
    if (path.isAbsolute(cleaned) && !strippedMatchingPrefix) {
        const absResolved = path.resolve(cleaned);
        const relAbsReal = path.relative(realRoot, absResolved);
        const relAbsResolved = path.relative(resolvedRoot, absResolved);
        const inReal = !relAbsReal.startsWith('..') && !path.isAbsolute(relAbsReal) && relAbsReal !== '';
        const inResolved = !relAbsResolved.startsWith('..') && !path.isAbsolute(relAbsResolved) && relAbsResolved !== '';
        if (!inReal && !inResolved) {
            return null;
        }
    }

    const defaultTarget = path.isAbsolute(cleaned) && !strippedMatchingPrefix
        ? path.resolve(cleaned)
        : path.resolve(realRoot, relativeCandidate.replace(/^[/\\]+/, ''));
    if (isSensitiveAnchorFile(defaultTarget)) return null;
    const relDefault = path.relative(realRoot, defaultTarget);
    if (!relDefault.startsWith('..') && !path.isAbsolute(relDefault) && relDefault !== '') {
        try {
            // If the path or symlink exists on disk here, it failed validation above -> reject!
            fs.lstatSync(defaultTarget);
            return null;
        } catch {
            return defaultTarget;
        }
    }
    return null;
}

/**
 * Computes 1-based line numbers for a character span [charStart, charEnd] in text.
 */
function getSpanLineRange(text, charStart, charEnd) {
    const prefix = text.slice(0, Math.max(0, charStart));
    const span = text.slice(Math.max(0, charStart), Math.max(charStart, charEnd));
    const startLine = prefix.split('\n').length;
    const endLine = startLine + Math.max(0, span.split('\n').length - 1);
    return { startLine, endLine };
}

function sanitizeProvenanceToken(val, pattern = /^[a-zA-Z0-9._:@/-]+$/, maxLen = 128) {
    if (typeof val !== 'string') return null;
    const trimmed = val.trim();
    if (!trimmed || trimmed.length > maxLen) return null;
    return pattern.test(trimmed) ? trimmed : null;
}

/**
 * Enriches provenance metadata with KruschNexus-style citation spine coordinates,
 * SHA-256 anchor_hash, and multi-agent fleet attribution (host_node, client, model).
 */
export function anchorProvenanceToFile(provenance, targetProject) {
    assertValidExplicitProject(targetProject);
    const base = {
        file: provenance?.file || null,
        commit: provenance?.commit || null,
        pr: provenance?.pr || null,
        author: provenance?.author || 'agent',
        host_node:
            sanitizeProvenanceToken(provenance?.host_node, /^[a-zA-Z0-9._-]+$/) ||
            sanitizeProvenanceToken(process.env.KRUSCH_NODE, /^[a-zA-Z0-9._-]+$/) ||
            os.hostname(),
        client:
            sanitizeProvenanceToken(provenance?.client) ||
            sanitizeProvenanceToken(process.env.MCP_CLIENT_NAME) ||
            null,
        model:
            sanitizeProvenanceToken(provenance?.model) ||
            sanitizeProvenanceToken(process.env.KRUSCH_MODEL) ||
            null,
        confidence: provenance?.confidence ?? 1.0,
        locator: provenance?.locator || null,
        quoted_sentence: provenance?.quoted_sentence || null,
        start_line: provenance?.start_line || null,
        end_line: provenance?.end_line || null,
        char_start: provenance?.char_start ?? null,
        char_end: provenance?.char_end ?? null,
        anchor_hash: provenance?.anchor_hash || null,
        citation: provenance?.citation || null,
        is_drifted: Boolean(provenance?.is_drifted),
        drift_reason: provenance?.drift_reason || null,
        recorded_at: new Date().toISOString()
    };

    if (!base.file) return base;

    if (typeof base.file !== 'string') {
        throw new McpError(ErrorCode.InvalidParams, 'Invalid provenance.file: expected string path.');
    }
    const cleanedFile = base.file.trim();
    if (!cleanedFile || cleanedFile.includes('\0') || cleanedFile.includes('..')) {
        throw new McpError(
            ErrorCode.InvalidParams,
            'Invalid provenance.file: path traversal or null byte rejected.'
        );
    }
    if (isSensitiveAnchorFile(cleanedFile)) {
        throw new McpError(
            ErrorCode.InvalidParams,
            'Invalid provenance.file: sensitive credential or key file rejected.'
        );
    }

    const absPath = resolveAnchoredFilePath(cleanedFile, targetProject);
    if (!absPath) {
        base.is_drifted = true;
        base.drift_reason = 'file_missing';
        return base;
    }

    let cachedFile = null;
    try {
        cachedFile = readAnchoredFileCached(absPath);
    } catch {
        base.is_drifted = true;
        base.drift_reason = 'file_unreadable';
        return base;
    }
    if (!cachedFile) {
        base.is_drifted = true;
        base.drift_reason = 'file_missing';
        return base;
    }

    const { fileText, currentHash } = cachedFile;
    const normalizedFileText = fileText.replace(/\r\n?/g, '\n');
    if (!base.anchor_hash) {
        base.anchor_hash = currentHash;
    }
    if (base.quoted_sentence && typeof base.quoted_sentence === 'string') {
        const normalizedQuote = normalizeQuoteSpan(base.quoted_sentence);
        const pos = findClosestQuotePos(normalizedFileText, normalizedQuote, provenance?.start_line);
        if (pos !== -1) {
            base.char_start = pos;
            base.char_end = pos + normalizedQuote.length;
            const { startLine, endLine } = getSpanLineRange(normalizedFileText, base.char_start, base.char_end);
            base.start_line = startLine;
            base.end_line = endLine;
            base.is_drifted = false;
            base.drift_reason = null;
        } else {
            base.is_drifted = true;
            base.drift_reason = 'quoted_span_not_found';
        }
    }
    if (!base.citation) {
        const lineSuffix = base.start_line
            ? `#L${base.start_line}${base.end_line && base.end_line !== base.start_line ? `-L${base.end_line}` : ''}`
            : '';
        const locSuffix = base.locator ? ` [${base.locator}]` : '';
        base.citation = `${base.file}${lineSuffix}${locSuffix}`;
    }
    return base;
}

function hasIgnoredPathSegment(relPosixPath) {
    if (!relPosixPath) return false;
    const parts = relPosixPath.split('/');
    for (const part of parts) {
        if (part && RELOC_IGNORED_DIRS.has(part)) return true;
    }
    return false;
}

function resolveRelocationRoot(targetProject, projectRoot) {
    if (projectRoot && fs.existsSync(projectRoot)) {
        try {
            if (fs.statSync(projectRoot).isDirectory()) {
                return fs.realpathSync(projectRoot);
            }
        } catch {
            // Unreachable or broken root symlink
        }
    }
    if (typeof targetProject === 'string' && path.isAbsolute(targetProject.trim())) {
        try {
            const direct = path.resolve(targetProject.trim());
            if (fs.existsSync(direct) && fs.statSync(direct).isDirectory()) {
                return fs.realpathSync(direct);
            }
        } catch {
            // Unreachable direct workspace path
        }
    }
    return null;
}

function normalizeOriginalRelPath(originalFile, projectRoot, realRoot) {
    if (originalFile === null || originalFile === undefined || originalFile === '') {
        return '';
    }
    if (typeof originalFile !== 'string') return null;
    const cleaned = originalFile.trim();
    if (!cleaned) return '';
    if (cleaned.includes('\0') || cleaned.includes('..')) return null;

    if (path.isAbsolute(cleaned)) {
        const resolved = path.resolve(cleaned);
        for (const rootCandidate of [realRoot, projectRoot].filter(Boolean)) {
            const rel = path.relative(rootCandidate, resolved);
            if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
                return rel.replace(/\\/g, '/');
            }
        }
        return null;
    }

    const rawPosix = cleaned.replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '');
    if (!rawPosix) return '';
    const normPosix = path.posix.normalize(rawPosix);
    if (!normPosix || normPosix === '.' || normPosix === '..' || normPosix.startsWith('../')) {
        return null;
    }
    return normPosix;
}

function countSharedDirSegments(dirPartsA, dirPartsB) {
    const limit = Math.min(dirPartsA.length, dirPartsB.length);
    let shared = 0;
    for (let i = 0; i < limit; i++) {
        if (dirPartsA[i] !== dirPartsB[i]) break;
        shared += 1;
    }
    return shared;
}

/**
 * Deterministic zero-LLM cross-file relocation hint scanner (INV-RELOC-02 & INV-RELOC-03).
 * Scans the original file's sibling directory first, then walks projectRoot up to 250 eligible files (<= 512 KB).
 */
export function findRelocatedSpanCandidate(quotedSentence, originalFile, targetProject) {
    if (!quotedSentence || typeof quotedSentence !== 'string') return null;
    if (targetProject !== undefined && targetProject !== null && !isValidExplicitProjectName(targetProject)) return null;
    const normalizedQuote = normalizeQuoteSpan(quotedSentence);
    if (normalizedQuote.replace(/\s+/g, '').length < 10) return null;

    const projectRoot = resolveProjectPath(targetProject);
    const realRoot = resolveRelocationRoot(targetProject, projectRoot);
    if (!realRoot) return null;

    const origRel = normalizeOriginalRelPath(originalFile, projectRoot, realRoot);
    if (origRel === null) return null;

    let origRealRel = origRel;
    if (origRel) {
        try {
            const origAbs = path.resolve(realRoot, origRel);
            const origRealAbs = fs.realpathSync(origAbs);
            const rel = path.relative(realRoot, origRealAbs).replace(/\\/g, '/');
            if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
                origRealRel = rel;
            }
        } catch {
            // Original file may be deleted (file_missing); keep origRealRel = origRel
        }
    }

    const origDirPosix = origRel && origRel.includes('/') ? path.posix.dirname(origRel) : '';
    const origDirParts = origDirPosix ? origDirPosix.split('/').filter(Boolean) : [];

    const visitedDirs = new Set();
    const seenRealFiles = new Set();
    const matches = [];
    let eligibleScanned = 0;
    let totalReads = 0;
    let abortedAmbiguous = false;

    const inspectFile = (entryAbs) => {
        if (abortedAmbiguous || eligibleScanned >= MAX_RELOC_SCAN_FILES || totalReads >= MAX_RELOC_SCAN_FILES * 4) {
            return;
        }
        const relPathRaw = path.relative(realRoot, entryAbs).replace(/\\/g, '/');
        if (!relPathRaw || relPathRaw.startsWith('..') || path.isAbsolute(relPathRaw)) return;
        if (hasIgnoredPathSegment(relPathRaw) || isSensitiveAnchorFile(relPathRaw)) return;
        if (origRel && (relPathRaw === origRel || relPathRaw === origRealRel)) return;

        let realFile;
        let realRel;
        let st;
        try {
            realFile = fs.realpathSync(entryAbs);
            realRel = path.relative(realRoot, realFile).replace(/\\/g, '/');
            if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) return;
            if (hasIgnoredPathSegment(realRel) || isSensitiveAnchorFile(realFile)) return;
            if (origRel && (realRel === origRel || realRel === origRealRel)) return;
            if (seenRealFiles.has(realFile)) return;
            st = fs.statSync(realFile);
        } catch {
            return;
        }

        if (!st.isFile() || st.size === 0 || st.size > MAX_RELOC_FILE_BYTES) return;
        seenRealFiles.add(realFile);

        let cached;
        try {
            totalReads += 1;
            cached = readAnchoredFileCached(realFile);
        } catch {
            return;
        }
        if (!cached || typeof cached.fileText !== 'string') return;
        if (cached.fileText.includes('\0')) return;

        eligibleScanned += 1;
        const normalizedFileText = cached.fileText.replace(/\r\n?/g, '\n');
        const pos = normalizedFileText.indexOf(normalizedQuote);
        if (pos !== -1) {
            const { startLine, endLine } = getSpanLineRange(
                normalizedFileText,
                pos,
                pos + normalizedQuote.length
            );
            matches.push({ relPath: realRel, startLine, endLine });
            if (matches.length > 5) {
                abortedAmbiguous = true;
            }
        }
    };

    const walkDir = (dirAbs) => {
        if (abortedAmbiguous || eligibleScanned >= MAX_RELOC_SCAN_FILES || totalReads >= MAX_RELOC_SCAN_FILES * 4) {
            return;
        }
        let realDir;
        try {
            realDir = fs.realpathSync(dirAbs);
        } catch {
            return;
        }
        if (realDir !== realRoot) {
            const relDir = path.relative(realRoot, realDir).replace(/\\/g, '/');
            if (!relDir || relDir.startsWith('..') || path.isAbsolute(relDir)) return;
            if (hasIgnoredPathSegment(relDir)) return;
        }
        if (visitedDirs.has(realDir)) return;
        visitedDirs.add(realDir);

        let entries;
        try {
            entries = fs.readdirSync(realDir, { withFileTypes: true });
        } catch {
            return;
        }
        entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

        const subDirs = [];
        for (const entry of entries) {
            if (abortedAmbiguous || eligibleScanned >= MAX_RELOC_SCAN_FILES || totalReads >= MAX_RELOC_SCAN_FILES * 4) {
                return;
            }
            if (!entry.name || RELOC_IGNORED_DIRS.has(entry.name)) continue;
            const childAbs = path.join(realDir, entry.name);
            if (entry.isDirectory()) {
                subDirs.push(childAbs);
            } else if (entry.isFile()) {
                inspectFile(childAbs);
            } else if (entry.isSymbolicLink()) {
                let realChild;
                let childStat;
                try {
                    realChild = fs.realpathSync(childAbs);
                    const relChild = path.relative(realRoot, realChild).replace(/\\/g, '/');
                    if (!relChild || relChild.startsWith('..') || path.isAbsolute(relChild)) continue;
                    if (hasIgnoredPathSegment(relChild)) continue;
                    childStat = fs.statSync(realChild);
                } catch {
                    continue;
                }
                if (childStat.isDirectory()) {
                    subDirs.push(childAbs);
                } else if (childStat.isFile()) {
                    inspectFile(childAbs);
                }
            }
        }

        for (const subDir of subDirs) {
            if (abortedAmbiguous || eligibleScanned >= MAX_RELOC_SCAN_FILES || totalReads >= MAX_RELOC_SCAN_FILES * 4) {
                return;
            }
            walkDir(subDir);
        }
    };

    if (origDirPosix) {
        let curRel = origDirPosix;
        while (curRel && curRel !== '.') {
            if (!hasIgnoredPathSegment(curRel)) {
                const candidateDir = path.resolve(realRoot, curRel);
                const relCheck = path.relative(realRoot, candidateDir).replace(/\\/g, '/');
                if (relCheck && !relCheck.startsWith('..') && !path.isAbsolute(relCheck) && fs.existsSync(candidateDir)) {
                    walkDir(candidateDir);
                }
            }
            const parentRel = path.posix.dirname(curRel);
            if (!parentRel || parentRel === '.' || parentRel === curRel) break;
            curRel = parentRel;
        }
    }

    walkDir(realRoot);

    if (abortedAmbiguous || matches.length === 0 || matches.length > 5) {
        return null;
    }

    matches.sort((a, b) => {
        const aDir = a.relPath.includes('/') ? path.posix.dirname(a.relPath) : '';
        const bDir = b.relPath.includes('/') ? path.posix.dirname(b.relPath) : '';
        const aSameDir = aDir === origDirPosix ? 1 : 0;
        const bSameDir = bDir === origDirPosix ? 1 : 0;
        if (bSameDir !== aSameDir) return bSameDir - aSameDir;

        const aParts = aDir ? aDir.split('/').filter(Boolean) : [];
        const bParts = bDir ? bDir.split('/').filter(Boolean) : [];
        const aShared = countSharedDirSegments(origDirParts, aParts);
        const bShared = countSharedDirSegments(origDirParts, bParts);
        if (bShared !== aShared) return bShared - aShared;

        const aDist = (origDirParts.length - aShared) + (aParts.length - aShared);
        const bDist = (origDirParts.length - bShared) + (bParts.length - bShared);
        if (aDist !== bDist) return aDist - bDist;

        return a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0;
    });

    const best = matches[0];
    const locator = best.startLine === best.endLine
        ? `L${best.startLine}`
        : `L${best.startLine}-L${best.endLine}`;
    const citation = `${best.relPath}#L${best.startLine}${best.endLine !== best.startLine ? `-L${best.endLine}` : ''}`;

    return {
        file: best.relPath,
        locator,
        start_line: best.startLine,
        end_line: best.endLine,
        citation,
        match_kind: 'workspace_exact_quote',
        candidate_count: matches.length
    };
}

/**
 * Evaluates live KruschNexus INV-12 span drift for a memory record.
 * - If the file hash matches anchor_hash -> VALID (is_drifted = false).
 * - If the file mutated but quoted_sentence still exists verbatim -> Auto-heals offsets & anchor_hash!
 * - If the file is missing or quoted_sentence was mutated/removed -> Flags is_drifted = true (STALE_DRIFT).
 */
export function evaluateMemorySpanDrift(row, targetProject, db = null, options = {}) {
    if (!row || !row.provenance) {
        return { anchored: false, is_drifted: false, provenance: null };
    }
    let prov;
    try {
        prov = typeof row.provenance === 'string' ? JSON.parse(row.provenance) : { ...row.provenance };
    } catch {
        return { anchored: false, is_drifted: false, provenance: null };
    }

    if (!prov || (!prov.file && !prov.anchor_hash)) {
        return { anchored: false, is_drifted: false, provenance: prov };
    }

    const relocBudget = options?.relocBudget || null;
    const canSearchRelocation =
        Boolean(prov.quoted_sentence && typeof prov.quoted_sentence === 'string') &&
        Boolean(prov.file && typeof prov.file === 'string') &&
        !prov.file.includes('..') &&
        !prov.file.includes('\0') &&
        !isSensitiveAnchorFile(prov.file);

    const resolveMovedCandidate = () => {
        if (!canSearchRelocation) return null;
        if (relocBudget) {
            if (relocBudget.remaining <= 0) {
                return prov.moved_candidate || null;
            }
            relocBudget.remaining -= 1;
        }
        return findRelocatedSpanCandidate(prov.quoted_sentence, prov.file, targetProject);
    };

    const scope = projectScopeClause(targetProject);
    const absPath = resolveAnchoredFilePath(prov.file, targetProject);
    let absExists = false;
    let absUnreadable = false;
    if (absPath) {
        try {
            fs.statSync(absPath);
            absExists = true;
        } catch (err) {
            if (err && err.code && err.code !== 'ENOENT') {
                absUnreadable = true;
            }
        }
    }
    if (absUnreadable) {
        const driftedProv = {
            ...prov,
            is_drifted: true,
            drift_reason: 'file_unreadable'
        };
        if (db && row.id && (!prov.is_drifted || prov.drift_reason !== 'file_unreadable')) {
            try {
                db.prepare(`UPDATE ide_agent_memory SET provenance = ?, pg_synced = 0, hydra_synced = 0 WHERE id = ? AND ${scope.sql}`)
                    .run(JSON.stringify(driftedProv), row.id, ...scope.params);
            } catch (err) {
                console.error('[memory-engine] Failed to update provenance:', err);
                throw err;
            }
        }
        return {
            anchored: true,
            is_drifted: true,
            drift_reason: 'file_unreadable',
            provenance: driftedProv
        };
    }
    if (!absPath || !absExists) {
        const movedCandidate = resolveMovedCandidate();
        const driftedProv = {
            ...prov,
            is_drifted: true,
            drift_reason: 'file_missing',
            moved_candidate: movedCandidate
        };
        const prevMovedCit = prov.moved_candidate?.citation || null;
        const nextMovedCit = movedCandidate?.citation || null;
        if (db && row.id && (!prov.is_drifted || prevMovedCit !== nextMovedCit || prov.drift_reason !== 'file_missing')) {
            try {
                db.prepare(`UPDATE ide_agent_memory SET provenance = ?, pg_synced = 0, hydra_synced = 0 WHERE id = ? AND ${scope.sql}`)
                    .run(JSON.stringify(driftedProv), row.id, ...scope.params);
            } catch (err) {
                console.error('[memory-engine] Failed to update provenance:', err);
                throw err;
            }
        }
        return {
            anchored: true,
            is_drifted: true,
            drift_reason: 'file_missing',
            moved_candidate: movedCandidate,
            provenance: driftedProv
        };
    }

    let cachedFile = null;
    try {
        cachedFile = readAnchoredFileCached(absPath);
    } catch {
        const driftedProv = {
            ...prov,
            is_drifted: true,
            drift_reason: 'file_unreadable'
        };
        if (db && row.id && (!prov.is_drifted || prov.drift_reason !== 'file_unreadable')) {
            try {
                db.prepare(`UPDATE ide_agent_memory SET provenance = ?, pg_synced = 0, hydra_synced = 0 WHERE id = ? AND ${scope.sql}`)
                    .run(JSON.stringify(driftedProv), row.id, ...scope.params);
            } catch (err) {
                console.error('[memory-engine] Failed to update provenance:', err);
                throw err;
            }
        }
        return {
            anchored: true,
            is_drifted: true,
            drift_reason: 'file_unreadable',
            provenance: driftedProv
        };
    }
    if (!cachedFile) {
        return { anchored: true, is_drifted: Boolean(prov.is_drifted), provenance: prov };
    }

    const { fileText, currentHash } = cachedFile;
    const hasQuoted = Boolean(prov.quoted_sentence && typeof prov.quoted_sentence === 'string');
    const normalizedFileText = hasQuoted ? fileText.replace(/\r\n?/g, '\n') : '';
    const normalizedQuote = hasQuoted ? normalizeQuoteSpan(prov.quoted_sentence) : '';

    if (prov.anchor_hash && currentHash === prov.anchor_hash && !prov.is_drifted) {
        // S2B-14: Detect BOF blank-line shifts and missing/invalid coordinates even when file hash matches
        let spanStillAtRecordedOffset = !hasQuoted;
        if (
            hasQuoted &&
            Number.isInteger(prov.char_start) &&
            Number.isInteger(prov.char_end) &&
            prov.char_start >= 0 &&
            prov.char_end >= prov.char_start &&
            prov.char_end <= normalizedFileText.length
        ) {
            spanStillAtRecordedOffset = normalizedFileText.slice(prov.char_start, prov.char_end) === normalizedQuote;
        }
        if (spanStillAtRecordedOffset) {
            return { anchored: true, is_drifted: false, current_hash: currentHash, provenance: prov };
        }
    }

    // File hash changed, BOF whitespace shifted, or needs verification against verbatim quoted_sentence (INV-12)
    if (hasQuoted) {
        const pos = findClosestQuotePos(normalizedFileText, normalizedQuote, prov.start_line);
        if (pos !== -1) {
            const charStart = pos;
            const charEnd = pos + normalizedQuote.length;
            const { startLine, endLine } = getSpanLineRange(normalizedFileText, charStart, charEnd);
            const lineSuffix = `#L${startLine}${endLine !== startLine ? `-L${endLine}` : ''}`;
            const locSuffix = prov.locator ? ` [${prov.locator}]` : '';
            const { current_hash: _staleCurrentHash, ...restProv } = prov;
            const healedProv = {
                ...restProv,
                char_start: charStart,
                char_end: charEnd,
                start_line: startLine,
                end_line: endLine,
                citation: `${prov.file}${lineSuffix}${locSuffix}`,
                anchor_hash: currentHash,
                is_drifted: false,
                drift_reason: null,
                moved_candidate: null
            };
            if (db && row.id) {
                try {
                    db.prepare(`UPDATE ide_agent_memory SET provenance = ?, pg_synced = 0, hydra_synced = 0 WHERE id = ? AND ${scope.sql}`)
                        .run(JSON.stringify(healedProv), row.id, ...scope.params);
                } catch (err) {
                    console.error('[memory-engine] Failed to update provenance:', err);
                    throw err;
                }
            }
            return { anchored: true, is_drifted: false, healed: true, current_hash: currentHash, provenance: healedProv };
        } else {
            const reason = prov.drift_reason === 'quoted_span_not_found' ? 'quoted_span_not_found' : 'quoted_span_mutated';
            const movedCandidate = resolveMovedCandidate();
            const driftedProv = {
                ...prov,
                current_hash: currentHash,
                is_drifted: true,
                drift_reason: reason,
                moved_candidate: movedCandidate
            };
            const prevMovedCit = prov.moved_candidate?.citation || null;
            const nextMovedCit = movedCandidate?.citation || null;
            if (
                db &&
                row.id &&
                (!prov.is_drifted ||
                    prevMovedCit !== nextMovedCit ||
                    prov.drift_reason !== reason ||
                    prov.current_hash !== currentHash)
            ) {
                try {
                    db.prepare(`UPDATE ide_agent_memory SET provenance = ?, pg_synced = 0, hydra_synced = 0 WHERE id = ? AND ${scope.sql}`)
                        .run(JSON.stringify(driftedProv), row.id, ...scope.params);
                } catch (err) {
                    console.error('[memory-engine] Failed to update provenance:', err);
                    throw err;
                }
            }
            return {
                anchored: true,
                is_drifted: true,
                drift_reason: reason,
                moved_candidate: movedCandidate,
                current_hash: currentHash,
                provenance: driftedProv
            };
        }
    }

    // Whole-file hash anchor without quoted_sentence
    if (prov.anchor_hash && currentHash !== prov.anchor_hash) {
        const driftedProv = {
            ...prov,
            current_hash: currentHash,
            is_drifted: true,
            drift_reason: 'file_hash_mutated'
        };
        if (
            db &&
            row.id &&
            (!prov.is_drifted ||
                prov.drift_reason !== 'file_hash_mutated' ||
                prov.current_hash !== currentHash)
        ) {
            try {
                db.prepare(`UPDATE ide_agent_memory SET provenance = ?, pg_synced = 0, hydra_synced = 0 WHERE id = ? AND ${scope.sql}`)
                    .run(JSON.stringify(driftedProv), row.id, ...scope.params);
            } catch (err) {
                console.error('Failed to update memory provenance:', err);
                throw err;
            }
        }
        return { anchored: true, is_drifted: true, drift_reason: 'file_hash_mutated', current_hash: currentHash, provenance: driftedProv };
    }

    if (!prov.anchor_hash || prov.is_drifted) {
        const { current_hash: _staleCurrentHash, ...restProv } = prov;
        const healedProv = {
            ...restProv,
            anchor_hash: prov.anchor_hash || currentHash,
            is_drifted: false,
            drift_reason: null,
            moved_candidate: null
        };
        if (db && row.id) {
            try {
                db.prepare(`UPDATE ide_agent_memory SET provenance = ?, pg_synced = 0, hydra_synced = 0 WHERE id = ? AND ${scope.sql}`)
                    .run(JSON.stringify(healedProv), row.id, ...scope.params);
            } catch (err) {
                console.error('Failed to update memory provenance:', err);
                throw err;
            }
        }
        return { anchored: true, is_drifted: false, healed: true, current_hash: currentHash, provenance: healedProv };
    }

    return { anchored: true, is_drifted: false, current_hash: currentHash, provenance: prov };
}

/**
 * Normalizes user-supplied category to the strict closed set.
 */
export function normalizeCategory(category) {
    if (!category) return 'lesson';
    const lower = category.toLowerCase().trim();
    if (CLOSED_CATEGORIES.has(lower)) return lower;
    
    // Map legacy terms gracefully
    if (lower === 'priorities' || lower === 'priority') return 'decision';
    if (lower === 'outcomes' || lower === 'outcome') return 'lesson';
    if (lower === 'activity' || lower === 'activities') return 'lesson';
    if (lower === 'lessons') return 'lesson';
    if (lower === 'bugs') return 'bug';
    if (lower === 'invariants') return 'invariant';
    if (lower === 'blockers') return 'blocker';
    if (lower === 'decisions') return 'decision';

    throw new McpError(
        ErrorCode.InvalidParams,
        `Invalid category '${category}'. Permitted closed set: ${[...CLOSED_CATEGORIES].join(', ')}.`
    );
}

/**
 * Filter memories to return only active, non-superseded, non-invalidated records.
 */
export function filterActiveMemories(memories = []) {
    if (!Array.isArray(memories)) return [];
    return memories.filter(m => m.status === 'ACTIVE' || (!m.status && !m.superseded_by && !m.supersedes_id));
}

/**
 * Adds or remembers a memory with duplicate check and KruschNexus span-grounded provenance.
 */
export async function addMemory({
    category,
    content,
    tags,
    project,
    active_project,
    supersedes_id,
    provenance,
    force = false,
    _embedding
}) {
    if (!content || typeof content !== 'string' || !content.trim()) {
        throw new McpError(ErrorCode.InvalidParams, "Parameter 'content' must be non-empty text");
    }

    const leakedSecretType =
        scanForSecretLeak(content) ||
        (provenance ? scanForSecretLeak(JSON.stringify(provenance)) : null) ||
        (tags ? scanForSecretLeak(JSON.stringify(tags)) : null);
    if (leakedSecretType) {
        throw new McpError(
            ErrorCode.InvalidParams,
            `Secret refusal: write rejected because payload appears to contain a raw credential (${leakedSecretType}). Redact secrets as [REDACTED] before calling krusch_context_remember.`
        );
    }

    assertValidExplicitProject(project ?? active_project);
    const targetProject = project || active_project || detectCurrentProject();
    const db = await getProjectDb(targetProject);

    let resolvedCategory = category;
    const scope = projectScopeClause(targetProject);
    if (supersedes_id && db) {
        const targetRow = db.prepare(`SELECT id, category, status, superseded_by FROM ide_agent_memory WHERE id = ? AND ${scope.sql}`).get(supersedes_id, ...scope.params);
        if (!targetRow) {
            throw new McpError(
                ErrorCode.InvalidParams,
                `Target memory #${supersedes_id} not found in project '${targetProject}'.`
            );
        }
        const targetStatus = String(targetRow.status || 'ACTIVE').toUpperCase();
        if (targetStatus !== 'ACTIVE' || targetRow.superseded_by != null) {
            throw new McpError(
                ErrorCode.InvalidParams,
                `Target memory #${supersedes_id} cannot be superseded because it is already ${targetStatus}${targetRow.superseded_by != null ? ` (superseded_by #${targetRow.superseded_by})` : ''}.`
            );
        }
        if (!resolvedCategory) {
            resolvedCategory = targetRow.category;
        }
    }

    const normCat = normalizeCategory(resolvedCategory);
    
    // 1. Compute embedding (gracefully null in Zero-GPU offline mode; honor explicit _embedding: null)
    const embeddingArray = _embedding !== undefined ? _embedding : await getEmbedding(content);

    // 2. Near-duplicate detection (non-blocking: proposes revise with candidate id & similarity, does not reject write)
    let nearDup = null;
    if (!force && !supersedes_id) {
        if (embeddingArray) {
            nearDup = await checkNearDuplicateMemory({
                project: targetProject,
                category: normCat,
                embedding: embeddingArray,
                threshold: 0.85
            });
        } else if (db) {
            nearDup = checkOfflineLexicalDuplicate(db, content, 0.82, normCat, targetProject);
        }
    }

    // 3. Process tags (fast deterministic heuristic by default; opt-in LLM tag generation via LLM_AUTO_TAG=true)
    let finalTags = tags ? JSON.stringify(tags) : null;
    if (!finalTags && AUTO_TAG) {
        if (process.env.LLM_AUTO_TAG === 'true' || process.env.LLM_AUTO_TAG === '1') {
            finalTags = await generateTagsFromLLM(content, { asJson: true });
        } else {
            const heuristic = extractHeuristicTags(content, 5);
            finalTags = heuristic.length > 0 ? JSON.stringify(heuristic) : null;
        }
    }

    // 4. Provenance with KruschNexus INV-11/INV-12 Span & Hash Grounding
    const anchoredProv = anchorProvenanceToFile(provenance, targetProject);
    const provPayload = JSON.stringify(anchoredProv);

    const embeddingStr = embeddingArray ? `[${Array.from(embeddingArray).join(',')}]` : null;
    const embeddingBlob = embeddingArray ? encodeEmbeddingBlob(embeddingArray) : null;

    // 5. Insert into SQLite project DB atomically
    if (db) {
        const newId = withTransaction(db, () => {
            const info = db.prepare(`
                INSERT INTO ide_agent_memory (project, category, content, tags, embedding, embedding_blob, status, supersedes_id, provenance, sync_uuid, pg_synced)
                VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, 0)
            `).run(targetProject, normCat, content, finalTags, embeddingStr, embeddingBlob, supersedes_id || null, provPayload, crypto.randomUUID());

            const insertedId = info.lastInsertRowid;
            if (supersedes_id) {
                const upd = db.prepare(`
                    UPDATE ide_agent_memory
                    SET status = 'SUPERSEDED', superseded_by = ?, pg_synced = 0, hydra_synced = 0, updated_at = CURRENT_TIMESTAMP
                    WHERE id = ? AND status = 'ACTIVE' AND superseded_by IS NULL AND ${scope.sql}
                `).run(insertedId, supersedes_id, ...scope.params);
                if (upd.changes === 0) {
                    throw new McpError(
                        ErrorCode.InvalidParams,
                        `Target memory #${supersedes_id} is no longer ACTIVE or was already superseded in project '${targetProject}'.`
                    );
                }
            }
            return insertedId;
        });

        // Push behind if postgres available
        triggerBackgroundMemoryPush(targetProject, db);

        const supersedeNote = supersedes_id ? ` (supersedes ID ${supersedes_id})` : '';
        const offlineNote = !embeddingArray ? ' [offline lexical mode]' : '';
        const nearDupNote = nearDup 
            ? `\n\n⚠️ Near-duplicate memory detected (${(nearDup.similarity * 100).toFixed(1)}% match with Memory #${nearDup.id} [${nearDup.category}]: "${nearDup.content}").\n` +
              `If this memory supersedes or contradicts #${nearDup.id}, call 'revise' with action: 'supersede', target_id: ${nearDup.id}.`
            : '';

        const response = {
            content: [{
                type: "text",
                text: `[krusch-context] ✅ Successfully saved memory to SQLite project DB: ${targetProject} (${normCat}) #${newId}${supersedeNote}${offlineNote}${nearDupNote}`
            }],
            id: newId,
            offline: !embeddingArray
        };

        if (nearDup) {
            response.warning = 'near_duplicate';
            response.candidate_id = nearDup.id;
            response.candidate_content = nearDup.content;
            response.similarity = nearDup.similarity;
            response.suggested_action = {
                tool: 'krusch_context_revise',
                action: 'supersede',
                target_id: nearDup.id
            };
        }

        return response;
    }

    throw new McpError(ErrorCode.InternalError, "Failed to access local database");
}

/**
 * Deterministic token-Jaccard near-duplicate detector for Zero-GPU offline writes.
 */
function checkOfflineLexicalDuplicate(db, content, threshold = 0.82, category = null, project = null) {
    const tokenize = (str) => new Set(
        String(str || '').toLowerCase().split(/[^a-z0-9_]+/).filter(w => w.length >= 3)
    );
    const targetTokens = tokenize(content);
    if (targetTokens.size === 0) return null;

    const scope = projectScopeClause(project);
    const clauses = [`status = 'ACTIVE'`, scope.sql];
    const params = [...scope.params];
    if (category) {
        clauses.push(`category = ?`);
        params.push(category);
    }
    const sql = `SELECT id, category, content FROM ide_agent_memory WHERE ${clauses.join(' AND ')} ORDER BY id DESC LIMIT 300`;
    const rows = db.prepare(sql).all(...params);

    let best = null;
    let maxSim = 0;
    for (const r of rows) {
        const candTokens = tokenize(r.content);
        if (candTokens.size === 0) continue;
        let inter = 0;
        for (const t of targetTokens) {
            if (candTokens.has(t)) inter++;
        }
        const union = targetTokens.size + candTokens.size - inter;
        const sim = union > 0 ? inter / union : 0;
        if (sim > maxSim) {
            maxSim = sim;
            best = { id: r.id, category: r.category, content: r.content, similarity: sim };
        }
    }
    return maxSim >= threshold ? best : null;
}

/**
 * Lazily backfills NULL embeddings for active memories saved while in Zero-GPU offline mode.
 */
export async function backfillMissingEmbeddings({ project, active_project, limit = 25, _embedFn = getEmbedding } = {}) {
    assertValidExplicitProject(project ?? active_project);
    const targetProject = project || active_project || detectCurrentProject();
    const db = await getProjectDb(targetProject);
    if (!db) return { backfilledCount: 0, remainingNullCount: 0 };

    const safeLimit = clampLimit(limit, 25, 1, 500);
    const scope = projectScopeClause(targetProject);
    const hasEmbBlob = hasMemoryColumn(db, 'embedding_blob');
    const nullEmbPred = hasEmbBlob ? `embedding IS NULL AND embedding_blob IS NULL` : `embedding IS NULL`;
    const nullRows = db.prepare(`
        SELECT id, content
        FROM ide_agent_memory
        WHERE status = 'ACTIVE' AND COALESCE(pg_synced, 0) != -1 AND ${nullEmbPred} AND ${scope.sql}
        ORDER BY id DESC
        LIMIT ?
    `).all(...scope.params, safeLimit);

    let backfilledCount = 0;
    const updStmt = db.prepare(`
        UPDATE ide_agent_memory
        SET embedding = ?, embedding_blob = ?, pg_synced = 0
        WHERE id = ? AND status = 'ACTIVE' AND COALESCE(pg_synced, 0) != -1 AND ${nullEmbPred} AND content = ? AND ${scope.sql}
    `);

    for (const row of nullRows) {
        const vec = await _embedFn(row.content);
        const isValidVecType = Array.isArray(vec) || vec instanceof Float32Array || vec instanceof Float64Array;
        const blob = isValidVecType && vec.length > 0 ? encodeEmbeddingBlob(vec) : null;
        if (blob) {
            const vecStr = `[${Array.from(vec).join(',')}]`;
            const info = updStmt.run(vecStr, blob, row.id, row.content, ...scope.params);
            if (info.changes > 0) {
                backfilledCount++;
            }
        } else {
            break; // Provider still offline or returned invalid vector; fail fast
        }
    }

    if (backfilledCount > 0) {
        triggerBackgroundMemoryPush(targetProject, db);
    }

    const remRow = db.prepare(`
        SELECT count(*) as count
        FROM ide_agent_memory
        WHERE status = 'ACTIVE' AND COALESCE(pg_synced, 0) != -1 AND ${nullEmbPred} AND ${scope.sql}
    `).get(...scope.params);

    const remCount = remRow ? remRow.count : 0;
    return {
        backfilledCount,
        remainingNullCount: remCount,
        updated: backfilledCount,
        remaining: remCount
    };
}


/**
 * Supersedes an outdated memory with updated knowledge.
 */
export async function supersedeMemory({ id, target_id, category, content, project, active_project, tags, provenance, _embedding }) {
    const resolvedTargetId = target_id ?? id;
    if (!resolvedTargetId) throw new McpError(ErrorCode.InvalidParams, "Missing parameter 'id'");
    if (!content) throw new McpError(ErrorCode.InvalidParams, "Missing parameter 'content'");

    assertValidExplicitProject(project ?? active_project);
    const targetProject = project || active_project || detectCurrentProject();
    const db = await getProjectDb(targetProject);
    if (!db) throw new McpError(ErrorCode.InternalError, "Failed to access local database");

    const scope = projectScopeClause(targetProject);
    const targetRow = db.prepare(`SELECT id, category, status, superseded_by FROM ide_agent_memory WHERE id = ? AND ${scope.sql}`).get(resolvedTargetId, ...scope.params);
    if (!targetRow) {
        throw new McpError(
            ErrorCode.InvalidParams,
            `Target memory #${resolvedTargetId} not found in project '${targetProject}'.`
        );
    }
    const targetStatus = String(targetRow.status || 'ACTIVE').toUpperCase();
    if (targetStatus !== 'ACTIVE' || targetRow.superseded_by != null) {
        throw new McpError(
            ErrorCode.InvalidParams,
            `Target memory #${resolvedTargetId} cannot be superseded because it is already ${targetStatus}${targetRow.superseded_by != null ? ` (superseded_by #${targetRow.superseded_by})` : ''}.`
        );
    }

    return await addMemory({
        category: category || targetRow.category,
        content,
        tags,
        project: targetProject,
        supersedes_id: resolvedTargetId,
        provenance,
        force: true,
        _embedding
    });
}

/**
 * Explicitly invalidates a memory with a mandatory reason.
 */
export async function invalidateMemory({ id, target_id, reason, project, active_project }) {
    const resolvedId = target_id ?? id;
    if (!resolvedId) throw new McpError(ErrorCode.InvalidParams, "Missing parameter 'id'");
    if (!reason || typeof reason !== 'string' || !reason.trim()) {
        throw new McpError(
            ErrorCode.InvalidParams,
            "Invalidation requires a non-empty 'reason' describing why this memory is obsolete/deprecated."
        );
    }

    const leakedSecretType = scanForSecretLeak(reason);
    if (leakedSecretType) {
        throw new McpError(
            ErrorCode.InvalidParams,
            `Secret refusal: invalidation rejected because reason appears to contain a raw credential (${leakedSecretType}). Redact secrets as [REDACTED] before calling krusch_context_revise.`
        );
    }

    assertValidExplicitProject(project ?? active_project);
    const targetProject = project || active_project || detectCurrentProject();
    const db = await getProjectDb(targetProject);
    if (db) {
        const scope = projectScopeClause(targetProject);
        const info = db.prepare(`
            UPDATE ide_agent_memory 
            SET status = 'INVALIDATED', invalidated_reason = ?, pg_synced = 0, hydra_synced = 0, updated_at = CURRENT_TIMESTAMP
            WHERE id = ? AND status = 'ACTIVE' AND superseded_by IS NULL AND ${scope.sql}
        `).run(reason.trim(), resolvedId, ...scope.params);

        if (info.changes === 0) {
            const existing = db.prepare(`SELECT id, status, superseded_by, invalidated_reason FROM ide_agent_memory WHERE id = ? AND ${scope.sql}`).get(resolvedId, ...scope.params);
            if (!existing) {
                throw new McpError(
                    ErrorCode.InvalidParams,
                    `Target memory #${resolvedId} not found in project '${targetProject}'.`
                );
            }
            const existingStatus = String(existing.status || '').toUpperCase();
            if (existingStatus === 'INVALIDATED') {
                return {
                    alreadyInvalidated: true,
                    content: [{
                        type: "text",
                        text: `[krusch-context] ℹ️ Memory #${resolvedId} was already INVALIDATED (no change).\nOriginal reason: "${existing.invalidated_reason || ''}"`
                    }]
                };
            }
            throw new McpError(
                ErrorCode.InvalidParams,
                `Target memory #${resolvedId} cannot be invalidated because it is already ${existingStatus}${existing.superseded_by != null ? ` (superseded_by #${existing.superseded_by})` : ''}.`
            );
        }

        triggerBackgroundMemoryPush(targetProject, db);

        return {
            content: [{
                type: "text",
                text: `[krusch-context] 🗑️ Memory #${resolvedId} marked as INVALIDATED.\nReason: "${reason.trim()}"`
            }]
        };
    }

    throw new McpError(ErrorCode.InternalError, "Failed to access local database");
}

/**
 * Searches memories using semantic and keyword matching.
 */
export async function searchMemory({
    category,
    query,
    limit = 5,
    project,
    active_project,
    include_superseded = false,
    _embedding
}) {
    if (typeof query !== 'string' || !query.trim()) {
        throw new McpError(ErrorCode.InvalidParams, "Missing or empty parameter 'query'");
    }
    assertValidExplicitProject(project ?? active_project);
    const targetProject = project || active_project || detectCurrentProject();
    const normCat = category ? normalizeCategory(category) : null;

    const db = await getProjectDb(targetProject);
    if (!db) return { content: [{ type: "text", text: "No memories found (database unavailable)." }] };

    const scope = projectScopeClause(targetProject);
    let sql = `SELECT id, category, content, tags, status, supersedes_id, superseded_by, created_at, embedding, embedding_blob FROM ide_agent_memory`;
    const conditions = [scope.sql];
    const params = [...scope.params];

    if (!include_superseded) {
        conditions.push(`status = 'ACTIVE'`);
    }
    if (normCat) {
        conditions.push(`category = ?`);
        params.push(normCat);
    }
    if (conditions.length > 0) {
        sql += ` WHERE ` + conditions.join(' AND ');
    }
    sql += ` ORDER BY created_at DESC LIMIT 250`;

    const safeLimit = clampLimit(limit, 5, 1, 500);
    const rows = db.prepare(sql).all(...params);
    const embeddingArray = _embedding !== undefined ? _embedding : await getEmbedding(query, { mode: 'query', domain: 'memory' });
    const trimmedQuery = String(query).trim();
    const isBrowseAll = trimmedQuery === '*';
    const lowerQuery = trimmedQuery.toLowerCase();

    const scored = [];
    for (const r of rows) {
        let score = 0;
        let matched = isBrowseAll;
        if (embeddingArray && (r.embedding || r.embedding_blob)) {
            const vec = getParsedEmbedding(r.embedding, r.embedding_blob);
            if (vec) {
                const sim = calibrateQuerySimilarity(cosineSimilarity(embeddingArray, vec), { queryVec: embeddingArray });
                if (sim > 0) {
                    score = sim;
                    matched = true;
                }
            }
        }
        if (!isBrowseAll && r.content.toLowerCase().includes(lowerQuery)) {
            score = Math.max(score, 0.8);
            matched = true;
        }
        if (matched) {
            scored.push({ ...r, score });
        }
    }
    scored.sort((a, b) => b.score - a.score);
    const topResults = scored.slice(0, safeLimit);

    if (topResults.length === 0) {
        return { content: [{ type: "text", text: `=== 🧠 Memory Retrieval: "${query}" (0 results) ===\n\nNo memories found matching "${query}".` }] };
    }

    let output = `=== 🧠 Memory Retrieval: "${query}" (${topResults.length} results) ===\n\n`;
    for (const s of topResults) {
        const normStatus = String(s.status || 'ACTIVE').toUpperCase();
        const badge = normStatus === 'SUPERSEDED'
            ? ' [SUPERSEDED]'
            : normStatus === 'INVALIDATED'
                ? ' [INVALIDATED]'
                : '';
        output += `* **#${s.id}** [${s.category}]${badge} (Score: ${(s.score * 100).toFixed(1)}%): ${s.content}\n`;
    }

    return { content: [{ type: "text", text: output }] };

}

/**
 * Returns memories unreferenced or older than 30 days for decay review, prioritizing non-invariant records.
 */
function hasMemoryColumn(db, colName) {
    try {
        const cols = db.prepare(`PRAGMA table_info(ide_agent_memory)`).all();
        return Array.isArray(cols) && cols.some(c => c.name === colName);
    } catch {
        return false;
    }
}

function computeProjectAffinity(row, targetProject) {
    if (!targetProject || targetProject === 'default' || targetProject === 'homelab' || /^(test_|smoke_)/i.test(String(targetProject))) {
        return 1;
    }
    const projLower = String(targetProject).toLowerCase();
    let provFile = row?._drift?.provenance?.file || null;
    if (!provFile && row?.provenance) {
        try {
            const parsed = typeof row.provenance === 'string' ? JSON.parse(row.provenance) : row.provenance;
            provFile = parsed?.file || null;
        } catch {}
    }
    if (provFile && typeof provFile === 'string') {
        const normFile = provFile.replace(/\\/g, '/').replace(/^\.\//, '');
        const sibMatch = normFile.match(/^projects\/([^/]+)\//i);
        if (sibMatch) {
            return sibMatch[1].toLowerCase() === projLower ? 3 : 0;
        }
        if (/^(src|bin|tests|benchmarks|db|docs|templates|scripts)\//i.test(normFile)) {
            return 3;
        }
    }
    const lowerContent = String(row?.content || '').toLowerCase();
    if (lowerContent.includes(projLower)) {
        return 2;
    }
    const otherProjRefs = [...lowerContent.matchAll(/\bprojects\/([a-z0-9_-]+)/gi)].map(m => m[1].toLowerCase());
    if (otherProjRefs.length > 0 && otherProjRefs.every(p => p !== projLower)) {
        return 0;
    }
    return 1;
}

function sortByProjectAffinity(items, targetProject) {
    if (!items || items.length <= 1) return items;
    return items
        .map((item, idx) => ({ item, idx, aff: computeProjectAffinity(item, targetProject) }))
        .sort((a, b) => (b.aff - a.aff) || (a.idx - b.idx))
        .map(x => x.item);
}

function compactStateText(raw, maxChars) {
    if (!maxChars || typeof raw !== 'string' || raw.length <= maxChars) return raw;
    const flat = raw.replace(/\s+/g, ' ').trim();
    if (flat.length <= maxChars) return flat;
    const limit = Math.max(40, maxChars - 3);
    const slice = sliceUtf16Safe(flat, limit);
    const lastSpace = slice.lastIndexOf(' ');
    const clean = lastSpace > limit * 0.65 ? slice.slice(0, lastSpace) : slice;
    return `${clean.replace(/[,;:\s]+$/, '')}...`;
}

/**
 * Re-affirms an active memory as verified/referenced, refreshing its 30-day decay window without rewriting content.
 */
export async function touchMemory({ id, target_id, project, active_project } = {}) {
    const resolvedId = target_id ?? id;
    if (!resolvedId) {
        throw new McpError(ErrorCode.InvalidParams, "Missing parameter 'id' or 'target_id'");
    }
    assertValidExplicitProject(project ?? active_project);
    const targetProject = project || active_project || detectCurrentProject();
    const db = await getProjectDb(targetProject);
    if (!db) throw new McpError(ErrorCode.InternalError, "Database unavailable");

    const scope = projectScopeClause(targetProject);
    const hasLastAcc = hasMemoryColumn(db, 'last_accessed_at');
    const sql = hasLastAcc
        ? `UPDATE ide_agent_memory SET last_accessed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP, pg_synced = 0 WHERE id = ? AND status = 'ACTIVE' AND ${scope.sql}`
        : `UPDATE ide_agent_memory SET updated_at = CURRENT_TIMESTAMP, pg_synced = 0 WHERE id = ? AND status = 'ACTIVE' AND ${scope.sql}`;
    const info = db.prepare(sql).run(resolvedId, ...scope.params);
    if (info.changes === 0) {
        throw new McpError(
            ErrorCode.InvalidParams,
            `Active memory #${resolvedId} not found in project '${targetProject}'.`
        );
    }
    return {
        content: [{
            type: "text",
            text: `[krusch-context] ✅ Verified & refreshed freshness window for Memory #${resolvedId}.`
        }],
        id: Number(resolvedId),
        touched: true
    };
}

/**
 * Returns memories unreferenced or older than 30 days for decay review, prioritizing non-invariant records.
 */
export async function getStaleMemories({ project, category, days = 30, limit = 10 } = {}) {
    assertValidExplicitProject(project);
    const targetProject = project || detectCurrentProject();
    const normCat = category ? normalizeCategory(category) : null;
    const db = await getProjectDb(targetProject);
    if (!db) return [];

    const scope = projectScopeClause(targetProject);
    const safeLimit = clampLimit(limit, 10, 1, 500);
    const hasLastAcc = hasMemoryColumn(db, 'last_accessed_at');
    const tsExpr = hasLastAcc
        ? `COALESCE(last_accessed_at, created_at)`
        : `created_at`;
    const fetchPool = Math.max(safeLimit, 30);

    const catClause = normCat ? ` AND category = ?` : '';
    const params = [...scope.params];
    if (normCat) params.push(normCat);
    params.push(days, fetchPool);

    const rows = db.prepare(`
        SELECT id, category, content, provenance, created_at, updated_at
        FROM ide_agent_memory
        WHERE status = 'ACTIVE'
          AND ${scope.sql}${catClause}
          AND ${tsExpr} < datetime('now', '-' || ? || ' days')
        ORDER BY CASE WHEN category = 'invariant' THEN 1 ELSE 0 END ASC,
                 ${tsExpr} ASC
        LIMIT ?
    `).all(...params);

    if (!targetProject || targetProject === 'default' || targetProject === 'homelab' || /^(test_|smoke_)/i.test(String(targetProject))) {
        return rows.slice(0, safeLimit);
    }

    return rows
        .map((r, idx) => ({
            r,
            idx,
            isInv: r.category === 'invariant' ? 1 : 0,
            aff: computeProjectAffinity(r, targetProject)
        }))
        .sort((a, b) => (a.isInv - b.isInv) || (b.aff - a.aff) || (a.idx - b.idx))
        .slice(0, safeLimit)
        .map(x => x.r);
}

/**
 * Compiles a consolidated project state briefing with KruschNexus INV-12 span drift verification
 * and bounded token-budget compaction.
 */
export async function compileProjectState({ project, active_project, category, max_tokens, reserve_chars = 0 } = {}) {
    assertValidExplicitProject(project ?? active_project);
    const targetProject = project || active_project || detectCurrentProject();
    const normFilterCat = category ? normalizeCategory(category) : null;
    const scope = projectScopeClause(targetProject);
    const db = await getProjectDb(targetProject);
    const rawMaxTokens = Number(max_tokens) || Number(process.env.KRUSCH_STATE_MAX_TOKENS) || 2400;
    const maxStateTokens = Math.max(1, Math.floor(rawMaxTokens));
    const safeReserve = Number.isFinite(Number(reserve_chars)) ? Math.max(0, Math.floor(Number(reserve_chars))) : 0;
    const maxCharsBudget = Math.max(1, (maxStateTokens * 4) - safeReserve);

    let decisions = [];
    let invariants = [];
    let blockers = [];
    let bugs = [];
    let lessons = [];
    const handoffs = [];
    let nuggets = [];
    const invalidated = [];
    const drifted = [];

    if (db) {
        // Query top-N per closed category separately so older foundational invariants/blockers
        // are never starved on large stores (S2B-16).
        const perCatLimit = 50;
        const catStmt = db.prepare(`
            SELECT id, category, content, status, invalidated_reason, provenance, created_at
            FROM ide_agent_memory
            WHERE status = 'ACTIVE' AND category = ? AND ${scope.sql}
            ORDER BY created_at DESC, id DESC
            LIMIT ?
        `);
        const activeRows = [];
        const catsToQuery = normFilterCat ? [normFilterCat] : [...CLOSED_CATEGORIES];
        for (const cat of catsToQuery) {
            const catRows = catStmt.all(cat, ...scope.params, perCatLimit);
            for (const r of catRows) activeRows.push(r);
        }
        if (!normFilterCat) {
            try {
                const otherRows = db.prepare(`
                    SELECT id, category, content, status, invalidated_reason, provenance, created_at
                    FROM ide_agent_memory
                    WHERE status = 'ACTIVE'
                      AND ${scope.sql}
                      AND category NOT IN ('decision', 'bug', 'invariant', 'lesson', 'blocker')
                    ORDER BY created_at DESC, id DESC
                    LIMIT 20
                `).all(...scope.params);
                for (const r of otherRows) activeRows.push(r);
            } catch {}
        }

        const invRows = normFilterCat
            ? db.prepare(`
                SELECT id, category, content, status, invalidated_reason, provenance, created_at
                FROM ide_agent_memory
                WHERE status = 'INVALIDATED' AND category = ? AND ${scope.sql}
                ORDER BY updated_at DESC, id DESC
                LIMIT 5
            `).all(normFilterCat, ...scope.params)
            : db.prepare(`
                SELECT id, category, content, status, invalidated_reason, provenance, created_at
                FROM ide_agent_memory
                WHERE status = 'INVALIDATED' AND ${scope.sql}
                ORDER BY updated_at DESC, id DESC
                LIMIT 5
            `).all(...scope.params);
        for (const r of invRows) invalidated.push(r);

        const seenContents = new Set();
        const relocBudget = { remaining: MAX_RELOC_WALKS_PER_CALL };

        for (const r of activeRows) {
            seenContents.add(String(r.content || '').trim());

            // Read-only briefing: pass null as db so retrieve never executes UPDATE writes (S2B-13)
            const driftCheck = evaluateMemorySpanDrift(r, targetProject, null, { relocBudget });
            r._drift = driftCheck;
            if (driftCheck.is_drifted) {
                drifted.push({ ...r, provenance: driftCheck.provenance, drift_reason: driftCheck.drift_reason });
            }

            if (r.category === 'decision') decisions.push(r);
            else if (r.category === 'invariant') invariants.push(r);
            else if (r.category === 'blocker') blockers.push(r);
            else if (r.category === 'bug') bugs.push(r);
            else lessons.push(r);
        }

        // Also surface [targetProject]-tagged active audit memories from jean-sre if present
        if (targetProject !== 'jean-sre' && !/^(test_|smoke_)/i.test(String(targetProject || ''))) {
            try {
                const jeanDbPath = path.join(resolveProjectPath('jean-sre'), '.agent', 'context.db');
                if (fs.existsSync(jeanDbPath)) {
                    const jeanDb = await getProjectDb('jean-sre');
                    if (jeanDb) {
                        const prefixLiteral = `[${String(targetProject).toLowerCase()}]`;
                        const jeanHasProject = jeanDb
                            .prepare(`PRAGMA table_info(ide_agent_memory)`)
                            .all()
                            .some((c) => c.name === 'project');
                        const jeanScopeSql = jeanHasProject
                            ? ` AND (project = 'jean-sre' OR project IS NULL)`
                            : '';
                        const jeanRows = normFilterCat
                            ? jeanDb.prepare(`
                                SELECT id, category, content, status, provenance, created_at
                                FROM ide_agent_memory
                                WHERE status = 'ACTIVE' AND category = ? AND substr(LOWER(content), 1, length(?)) = ?${jeanScopeSql}
                                ORDER BY created_at DESC, id DESC
                                LIMIT 10
                            `).all(normFilterCat, prefixLiteral, prefixLiteral)
                            : jeanDb.prepare(`
                                SELECT id, category, content, status, provenance, created_at
                                FROM ide_agent_memory
                                WHERE status = 'ACTIVE' AND substr(LOWER(content), 1, length(?)) = ?${jeanScopeSql}
                                ORDER BY created_at DESC, id DESC
                                LIMIT 10
                            `).all(prefixLiteral, prefixLiteral);
                        for (const jr of jeanRows) {
                            const normContent = String(jr.content || '').trim();
                            if (seenContents.has(normContent)) continue;
                            seenContents.add(normContent);
                            const taggedJr = { ...jr, _source: 'jean-sre' };
                            if (jr.category === 'decision') decisions.push(taggedJr);
                            else if (jr.category === 'invariant') invariants.push(taggedJr);
                            else if (jr.category === 'blocker') blockers.push(taggedJr);
                            else if (jr.category === 'bug') bugs.push(taggedJr);
                            else lessons.push(taggedJr);
                        }
                    }
                }
            } catch {}
        }

        decisions = sortByProjectAffinity(decisions, targetProject);
        invariants = sortByProjectAffinity(invariants, targetProject);
        blockers = sortByProjectAffinity(blockers, targetProject);
        bugs = sortByProjectAffinity(bugs, targetProject);
        lessons = sortByProjectAffinity(lessons, targetProject);

        if (!normFilterCat) {
            const selectedNugs = selectScopedNuggets(db, targetProject);
            for (const n of selectedNugs) {
                const lowerKey = String(n.key || '').toLowerCase();
                if (lowerKey === 'handoff' || lowerKey.startsWith('handoff:')) {
                    handoffs.push(n);
                } else {
                    nuggets.push(n);
                }
            }
            if (targetProject && targetProject !== 'default' && targetProject !== 'homelab' && !/^(test_|smoke_)/i.test(String(targetProject))) {
                const projLower = String(targetProject).toLowerCase();
                nuggets = nuggets
                    .map((n, idx) => {
                        const hay = `${n.key || ''} ${n.value || ''}`.toLowerCase();
                        const aff = hay.includes(projLower) ? 2 : 1;
                        return { n, idx, aff };
                    })
                    .sort((a, b) => (b.aff - a.aff) || (a.idx - b.idx))
                    .map(x => x.n);
            }
        }
    }

    const stale = await getStaleMemories({ project: targetProject, category: normFilterCat || undefined, days: 30 });
    const formatSpanBadge = (r) => {
        if (!r._drift?.anchored) return '';
        const cit = r._drift.provenance?.citation || r._drift.provenance?.file || 'file';
        if (!r._drift.is_drifted) {
            return ` *[Anchor: ${cit}]*`;
        }
        const movedCit = r._drift.provenance?.moved_candidate?.citation;
        return movedCit
            ? ` ⚠️ *[DRIFTED: ${cit} -> moved_candidate: ${movedCit}]*`
            : ` ⚠️ *[DRIFTED: ${cit}]*`;
    };
    const formatRowIdLabel = (row) => (row._source === 'jean-sre' ? `[jean-sre #${row.id}]` : `#${row.id}`);

    const renderState = (cfg = null) => {
        const renderedMemoryEntries = [];
        const renderedNuggetEntries = [];
        let out = `# 🧠 Compiled Project State: ${targetProject}\n\n`;

        if (handoffs.length > 0) {
            out += `## 🤝 Active Session Handoff (${handoffs.length})\n`;
            for (const h of handoffs) {
                const start = out.length;
                out += `- **${h.key}**: ${compactStateText(h.value, cfg?.handoffChars)}\n`;
                renderedNuggetEntries.push({ key: h.key, start, end: out.length - 1 });
            }
            out += `\n`;
        }

        const decLimit = cfg?.decisionCount ?? 5;
        out += `## 🎯 Decisions & Priorities (${decisions.length})\n`;
        if (decisions.length === 0) out += `- No active decisions or priorities recorded.\n`;
        for (const d of decisions.slice(0, decLimit)) {
            const start = out.length;
            out += `- **${formatRowIdLabel(d)}**: ${compactStateText(d.content, cfg?.decisionChars)}${formatSpanBadge(d)}\n`;
            if (d._source !== 'jean-sre') {
                renderedMemoryEntries.push({ id: d.id, start, end: out.length - 1 });
            }
        }
        out += `\n`;

        const invLimit = cfg?.invariantCount ?? 5;
        out += `## 🛡️ Project Invariants (${invariants.length})\n`;
        if (invariants.length === 0) out += `- No invariants recorded.\n`;
        for (const inv of invariants.slice(0, invLimit)) {
            const start = out.length;
            out += `- **${formatRowIdLabel(inv)}**: ${compactStateText(inv.content, cfg?.invariantChars)}${formatSpanBadge(inv)}\n`;
            if (inv._source !== 'jean-sre') {
                renderedMemoryEntries.push({ id: inv.id, start, end: out.length - 1 });
            }
        }
        out += `\n`;

        // Active blockers always surface ahead of resolved historical bug postmortems
        const bugsAndBlockers = [...blockers, ...bugs];
        const bugLimit = cfg?.bugCount ?? 5;
        out += `## 🐛 Known Bugs & Blockers (${bugsAndBlockers.length})\n`;
        if (bugsAndBlockers.length === 0) out += `- Zero active blockers.\n`;
        for (const b of bugsAndBlockers.slice(0, bugLimit)) {
            const charCap = b.category === 'blocker' ? cfg?.blockerChars : cfg?.bugChars;
            const start = out.length;
            out += `- **${formatRowIdLabel(b)}** [${b.category}]: ${compactStateText(b.content, charCap)}${formatSpanBadge(b)}\n`;
            if (b._source !== 'jean-sre') {
                renderedMemoryEntries.push({ id: b.id, start, end: out.length - 1 });
            }
        }
        out += `\n`;

        const lesLimit = cfg?.lessonCount ?? 5;
        out += `## 📖 Core Lessons (${lessons.length})\n`;
        if (lessons.length === 0) out += `- No lessons recorded yet.\n`;
        for (const l of lessons.slice(0, lesLimit)) {
            const start = out.length;
            out += `- **${formatRowIdLabel(l)}**: ${compactStateText(l.content, cfg?.lessonChars)}${formatSpanBadge(l)}\n`;
            if (l._source !== 'jean-sre') {
                renderedMemoryEntries.push({ id: l.id, start, end: out.length - 1 });
            }
        }
        out += `\n`;

        if (nuggets.length > 0) {
            const nugSlice = cfg?.maxNuggets ? nuggets.slice(0, cfg.maxNuggets) : nuggets;
            out += `## ⚡ Steering Nuggets (${nuggets.length})\n`;
            for (const n of nugSlice) {
                const start = out.length;
                out += `- **${n.key}**: ${compactStateText(n.value, cfg?.nuggetChars)}\n`;
                renderedNuggetEntries.push({ key: n.key, start, end: out.length - 1 });
            }
            out += `\n`;
        }

        if (drifted.length > 0) {
            const driftSlice = cfg?.maxDrifted ? drifted.slice(0, cfg.maxDrifted) : drifted;
            out += `## ⚠️ Span-Grounded Drift Review (${drifted.length} drifted)\n`;
            for (const dr of driftSlice) {
                const cit = dr.provenance?.citation || dr.provenance?.file || 'anchored file';
                const movedSuffix = dr.provenance?.moved_candidate?.citation
                    ? ` -> moved_candidate: ${dr.provenance.moved_candidate.citation}`
                    : '';
                out += `- Memory #${dr.id} [${dr.category}] (${cit}${movedSuffix} — ${dr.drift_reason}): "${sliceUtf16Safe(dr.content, 80)}..."\n`;
            }
            out += `\n`;
        }

        if (invalidated.length > 0) {
            const invRuleSlice = cfg?.maxInvalidated ? invalidated.slice(0, cfg.maxInvalidated) : invalidated;
            out += `## 🚫 Recently Invalidated Rules (${invalidated.length})\n`;
            for (const inv of invRuleSlice) {
                out += `- ~~#${inv.id} (${inv.category})~~ — *Revocation Reason*: ${compactStateText(inv.invalidated_reason || 'Deprecated', cfg?.invalidatedChars)}\n`;
            }
            out += `\n`;
        }

        if (stale.length > 0) {
            const staleSlice = cfg?.maxStale ? stale.slice(0, cfg.maxStale) : stale;
            out += `## ⏳ Decay Review (${stale.length} items >30 days old)\n`;
            for (const s of staleSlice) {
                out += `- Memory #${s.id} [${s.category}]: "${sliceUtf16Safe(s.content, 80)}..." (Review if still valid)\n`;
            }
            out += `\n`;
        }

        return { out, renderedMemoryEntries, renderedNuggetEntries };
    };

    // Pass 1: Un-compacted rendering (preserves 100% verbatim text on small/medium stores)
    let rendered = renderState(null);

    // Pass 2: Progressive entry compaction when mature repositories exceed state token budget
    if (rendered.out.length > maxCharsBudget) {
        rendered = renderState({
            handoffChars: 480,
            invariantChars: 420,
            blockerChars: 420,
            decisionChars: 300,
            lessonChars: 280,
            bugChars: 210,
            nuggetChars: 200,
            maxNuggets: 6,
            maxDrifted: 5,
            maxInvalidated: 3,
            invalidatedChars: 150,
            maxStale: 5
        });
    }

    // Pass 3: Tight budget compaction when caller supplies a small max_tokens ceiling
    if (rendered.out.length > maxCharsBudget) {
        rendered = renderState({
            decisionCount: 3,
            invariantCount: 4,
            bugCount: 3,
            lessonCount: 3,
            handoffChars: 240,
            invariantChars: 220,
            blockerChars: 220,
            decisionChars: 160,
            lessonChars: 150,
            bugChars: 130,
            nuggetChars: 120,
            maxNuggets: 3,
            maxDrifted: 3,
            maxInvalidated: 2,
            invalidatedChars: 100,
            maxStale: 3
        });
        let retainedLen = rendered.out.length;
        if (rendered.out.length > maxCharsBudget) {
            const cutBudget = Math.max(0, maxCharsBudget - (maxCharsBudget > 1 ? 1 : 0));
            const trimmed = sliceUtf16Safe(rendered.out, cutBudget).trimEnd();
            if (maxCharsBudget > 1) {
                retainedLen = trimmed.length;
                rendered.out = `${trimmed}\n`;
            } else {
                rendered.out = sliceUtf16Safe(rendered.out, maxCharsBudget);
                retainedLen = rendered.out.length;
            }
        }
        rendered._retainedLen = retainedLen;
    }

    const finalLen = rendered._retainedLen ?? rendered.out.length;
    const packedIds = rendered.renderedMemoryEntries
        .filter((e) => e.end <= finalLen)
        .map((e) => e.id);
    const packedNuggetKeys = rendered.renderedNuggetEntries
        .filter((e) => e.end <= finalLen)
        .map((e) => e.key);

    return {
        content: [{ type: "text", text: rendered.out }],
        packedIds,
        packedNuggetKeys
    };
}

/**
 * Returns health diagnostic statistics including KruschNexus INV-12 span drift metrics.
 */
export async function getHealthStats({ project } = {}) {
    assertValidExplicitProject(project);
    const targetProject = project || detectCurrentProject();
    const mode = getStorageMode();
    let db = null;
    let dbOpenError = null;
    try {
        db = await getProjectDb(targetProject);
    } catch (err) {
        dbOpenError = err?.message || String(err);
        console.warn(`[memory-engine] getHealthStats database unavailable for '${targetProject}': ${dbOpenError}`);
    }

    let activeCount = 0;
    let supersededCount = 0;
    let invalidatedCount = 0;
    let nuggetCount = 0;
    let rollupCount = 0;
    let anchoredCount = 0;
    let driftedCount = 0;
    let staleCount = 0;
    let unembeddedCount = 0;
    const categoryCounts = {};

    if (db) {
        const scope = projectScopeClause(targetProject);
        const hasEmbBlob = hasMemoryColumn(db, 'embedding_blob');
        const unembExpr = hasEmbBlob
            ? `(embedding IS NULL AND embedding_blob IS NULL)`
            : `(embedding IS NULL)`;
        const memRows = db.prepare(`SELECT id, category, status, provenance, ${unembExpr} AS is_unembedded FROM ide_agent_memory WHERE ${scope.sql}`).all(...scope.params);
        const relocBudget = { remaining: MAX_RELOC_WALKS_PER_CALL };
        for (const r of memRows) {
            const normStatus = String(r.status || 'ACTIVE').toUpperCase();
            if (normStatus === 'ACTIVE') {
                activeCount++;
                if (r.is_unembedded) unembeddedCount++;
                let normCat = 'lesson';
                try { normCat = normalizeCategory(r.category); } catch { normCat = 'lesson'; }
                categoryCounts[normCat] = (categoryCounts[normCat] || 0) + 1;
                // Read-only health check: pass null as db so health never executes UPDATE writes (S2B-13)
                const driftCheck = evaluateMemorySpanDrift(r, targetProject, null, { relocBudget });
                if (driftCheck.anchored) {
                    anchoredCount++;
                    if (driftCheck.is_drifted) driftedCount++;
                }
            } else if (normStatus === 'SUPERSEDED') {
                supersededCount++;
            } else if (normStatus === 'INVALIDATED') {
                invalidatedCount++;
            }
        }
        const nugRow = db.prepare(`SELECT count(*) as count FROM ide_agent_nuggets WHERE ${scope.sql}`).get(...scope.params);
        nuggetCount = nugRow ? nugRow.count : 0;

        try {
            const rollupRow = db.prepare(`SELECT count(*) as count FROM ide_episode_rollups`).get();
            rollupCount = rollupRow ? rollupRow.count : 0;
        } catch {}

        const hasLastAcc = hasMemoryColumn(db, 'last_accessed_at');
        const tsExpr = hasLastAcc
            ? `COALESCE(last_accessed_at, created_at)`
            : `created_at`;
        const staleRow = db.prepare(`
            SELECT count(*) as count
            FROM ide_agent_memory
            WHERE status = 'ACTIVE'
              AND ${scope.sql}
              AND ${tsExpr} < datetime('now', '-30 days')
        `).get(...scope.params);
        staleCount = staleRow ? staleRow.count : 0;
    }

    let worktree;
    try {
        worktree = getWorktreeStatus(resolveProjectPath(targetProject));
    } catch {
        worktree = { isDirty: null, modifiedCount: 0, message: null, unavailable: true };
    }
    const staleCodeScan = db
        ? scanSupersededStaleCode({ targetProject, projectDb: db })
        : { findings: [], totalStaleLines: 0, budgetExceeded: false, scanIncomplete: false, scanErrorCount: 0 };

    let worktreeLabel;
    if (worktree.isDirty === true) {
        worktreeLabel = `⚠️ Yes (${worktree.modifiedCount} uncommitted files)`;
    } else if (worktree.isDirty === false) {
        worktreeLabel = `✅ Clean`;
    } else {
        worktreeLabel = worktree.unknown ? `⚠️ Unknown` : `⚠️ Unavailable`;
    }

    let output = `# 🩺 Krusch Context Health Status\n\n`;
    output += `* **Storage Mode**: \`${mode}\` (${mode === 'sqlite' ? '.agent/context.db' : 'PostgreSQL; counts below reflect local SQLite cache'})\n`;
    output += `* **Active Project**: \`${targetProject}\`\n`;
    output += `* **Worktree Dirty**: ${worktreeLabel}\n`;
    if (!db) {
        output += dbOpenError
            ? `* **Database Status**: ⚠️ Unavailable (${dbOpenError})\n`
            : `* **Database Status**: ⚠️ Unavailable (local SQLite database could not be opened)\n`;
    } else {
        output += `* **Active Memories**: ${activeCount}\n`;
        for (const cat of CLOSED_CATEGORIES) {
            output += `  - ${cat}: ${categoryCounts[cat] || 0}\n`;
        }
        output += `* **Span-Anchored Memories (INV-12)**: ${anchoredCount} (${driftedCount > 0 ? `⚠️ ${driftedCount} drifted` : '✅ 0 drifted'})\n`;
        if (unembeddedCount > 0) {
            output += `* **Offline / Unembedded Memories**: ${unembeddedCount} (lexical-indexed)\n`;
        }
        output += `* **Superseded Lineage**: ${supersededCount}\n`;
        if (staleCodeScan.findings.length > 0) {
            const partialReasons = [];
            if (staleCodeScan.budgetExceeded) partialReasons.push('time budget exceeded');
            if (staleCodeScan.scanIncomplete) partialReasons.push(`${staleCodeScan.scanErrorCount || 0} scan error(s)`);
            const budgetSuffix = partialReasons.length > 0 ? ` (partial scan - ${partialReasons.join(', ')})` : '';
            output += `* **Superseded Stale-Code Scan (INV-ALIGN-STALE-02)**: ⚠️ ${staleCodeScan.findings.length} superseded commit(s) still own ${staleCodeScan.totalStaleLines} line(s) on HEAD${budgetSuffix}:\n`;
            for (const sf of staleCodeScan.findings.slice(0, 5)) {
                const locList = sf.files.map((f) => f.citation).join(', ');
                output += `  - ~~#${sf.supersededId}~~ (\`${sf.commit}\`) -> **#${sf.replacedById}**: ${locList}\n`;
            }
        } else if (staleCodeScan.budgetExceeded || staleCodeScan.scanIncomplete) {
            const incompleteReasons = [];
            if (staleCodeScan.budgetExceeded) incompleteReasons.push('time budget exceeded');
            if (staleCodeScan.scanIncomplete) incompleteReasons.push(`${staleCodeScan.scanErrorCount || 0} scan error(s)`);
            output += `* **Superseded Stale-Code Scan (INV-ALIGN-STALE-02)**: ⚠️ Incomplete (${incompleteReasons.join(', ')}; 0 findings observed).\n`;
        } else if (supersededCount > 0) {
            output += `* **Superseded Stale-Code Scan (INV-ALIGN-STALE-02)**: ✅ 0 surviving lines blamed to superseded commits.\n`;
        }
        output += `* **Invalidated Records**: ${invalidatedCount}\n`;
        output += `* **Steering Nuggets**: ${nuggetCount}\n`;
        if (rollupCount > 0) {
            output += `* **Episode Rollups**: ${rollupCount}\n`;
        }
        if (staleCount > 0) {
            output += `* **Decay Review**: ⏳ ${staleCount} memories have not been referenced in >30 days.\n`;
        } else {
            output += `* **Decay Review**: ✅ All active memories fresh (<30 days).\n`;
        }
    }

    return {
        content: [{ type: "text", text: output }],
        stats: {
            storageMode: mode,
            project: targetProject,
            dbAvailable: Boolean(db),
            ...(dbOpenError ? { dbError: dbOpenError } : {}),
            worktreeDirty: worktree.isDirty,
            activeCount,
            anchoredCount,
            driftedCount,
            unembeddedCount,
            supersededCount,
            staleCodeFindings: staleCodeScan.findings.length,
            staleCodeLines: staleCodeScan.totalStaleLines,
            staleCodeBudgetExceeded: Boolean(staleCodeScan.budgetExceeded),
            staleCodeScanIncomplete: Boolean(staleCodeScan.scanIncomplete),
            staleCodeScanErrorCount: Number(staleCodeScan.scanErrorCount || 0),
            invalidatedCount,
            nuggetCount,
            rollupCount,
            staleCount
        }
    };
}

/**
 * Lists memories chronologically (Admin tool for extended profile).
 */
export async function listMemories({ category, project, active_project, limit = 10 } = {}) {
    assertValidExplicitProject(project ?? active_project);
    const targetProject = project || active_project || detectCurrentProject();
    const db = await getProjectDb(targetProject);
    if (!db) return { content: [{ type: "text", text: "Database not available." }] };

    const scope = projectScopeClause(targetProject);
    const safeLimit = clampLimit(limit, 10, 1, 500);
    let sql = `SELECT id, category, content, tags, status, created_at FROM ide_agent_memory WHERE ${scope.sql}`;
    const params = [...scope.params];
    if (category) {
        sql += ` AND category = ?`;
        params.push(normalizeCategory(category));
    }
    sql += ` ORDER BY created_at DESC LIMIT ?`;
    params.push(safeLimit);

    const rows = db.prepare(sql).all(...params);
    if (rows.length === 0) {
        return { content: [{ type: "text", text: `No memories found${category ? ` in category ${category}` : ''}.` }] };
    }

    let output = `=== 📋 Memory List (${rows.length} records) ===\n\n`;
    for (const r of rows) {
        output += `* **#${r.id}** [${r.category}] (${r.status}): ${r.content}\n`;
    }
    return { content: [{ type: "text", text: output }] };
}

/**
 * Hard-deletes a memory record (Admin tool for extended profile).
 */
export async function deleteMemory({ id, project, active_project } = {}) {
    if (!id) throw new McpError(ErrorCode.InvalidParams, "Missing parameter 'id'");
    assertValidExplicitProject(project ?? active_project);
    const targetProject = project || active_project || detectCurrentProject();
    const db = await getProjectDb(targetProject);
    if (db) {
        const scope = projectScopeClause(targetProject);
        const info = db.prepare(`DELETE FROM ide_agent_memory WHERE id = ? AND ${scope.sql}`).run(id, ...scope.params);
        if (info.changes === 0) {
            return {
                notFound: true,
                content: [{ type: "text", text: `[krusch-context] ⚠️ Memory record #${id} not found in project '${targetProject}'.` }]
            };
        }
        return { content: [{ type: "text", text: `[krusch-context] 🗑️ Deleted memory record #${id}` }] };
    }
    throw new McpError(ErrorCode.InternalError, "Database unavailable");
}

/**
 * Updates a memory record's content and tags (Admin tool for extended profile).
 */
export async function updateMemory({ id, content, tags, project, active_project, _embedding } = {}) {
    if (!id || !content) throw new McpError(ErrorCode.InvalidParams, "Missing id or content");
    const leakedSecretType =
        scanForSecretLeak(String(content)) ||
        (tags ? scanForSecretLeak(JSON.stringify(tags)) : null);
    if (leakedSecretType) {
        throw new McpError(
            ErrorCode.InvalidParams,
            `Secret refusal: update rejected because payload appears to contain a raw credential (${leakedSecretType}). Redact secrets as [REDACTED] before updating.`
        );
    }
    assertValidExplicitProject(project ?? active_project);
    const targetProject = project || active_project || detectCurrentProject();
    const db = await getProjectDb(targetProject);
    if (db) {
        const scope = projectScopeClause(targetProject);
        const existing = db.prepare(`SELECT id FROM ide_agent_memory WHERE id = ? AND ${scope.sql}`).get(id, ...scope.params);
        if (!existing) {
            return {
                notFound: true,
                content: [{ type: "text", text: `[krusch-context] ⚠️ Memory record #${id} not found in project '${targetProject}'.` }]
            };
        }
        const emb = _embedding !== undefined ? _embedding : await getEmbedding(content);
        const embStr = emb ? `[${Array.from(emb).join(',')}]` : null;
        const embBlob = emb ? encodeEmbeddingBlob(emb) : null;
        const info = tags !== undefined
            ? db.prepare(`UPDATE ide_agent_memory SET content = ?, tags = ?, embedding = ?, embedding_blob = ?, pg_synced = 0, hydra_synced = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND ${scope.sql}`)
                .run(content, tags === null ? null : JSON.stringify(tags), embStr, embBlob, id, ...scope.params)
            : db.prepare(`UPDATE ide_agent_memory SET content = ?, embedding = ?, embedding_blob = ?, pg_synced = 0, hydra_synced = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND ${scope.sql}`)
                .run(content, embStr, embBlob, id, ...scope.params);
        if (info.changes === 0) {
            return {
                notFound: true,
                content: [{ type: "text", text: `[krusch-context] ⚠️ Memory record #${id} not found in project '${targetProject}'.` }]
            };
        }
        triggerBackgroundMemoryPush(targetProject, db);
        return { content: [{ type: "text", text: `[krusch-context] ✅ Updated memory record #${id}` }] };
    }
    throw new McpError(ErrorCode.InternalError, "Database unavailable");
}

/**
 * Consolidates duplicate memories within a category (Admin tool for extended profile).
 */
export async function consolidateMemories({ category, project, active_project, threshold = 0.15, dry_run = false } = {}) {
    if (!category) throw new McpError(ErrorCode.InvalidParams, "Missing category");
    assertValidExplicitProject(project ?? active_project);
    const targetProject = project || active_project || detectCurrentProject();
    const normCat = normalizeCategory(category);
    const db = await getProjectDb(targetProject);
    if (!db) return { content: [{ type: "text", text: "Database unavailable" }] };

    const scope = projectScopeClause(targetProject);
    const rows = db.prepare(`SELECT id, content, embedding, embedding_blob FROM ide_agent_memory WHERE category = ? AND status = 'ACTIVE' AND ${scope.sql} ORDER BY id ASC`).all(normCat, ...scope.params);
    const pairs = [];

    for (let i = 0; i < rows.length; i++) {
        const vecA = getParsedEmbedding(rows[i].embedding, rows[i].embedding_blob);
        if (!vecA) continue;
        for (let j = i + 1; j < rows.length; j++) {
            const vecB = getParsedEmbedding(rows[j].embedding, rows[j].embedding_blob);
            if (!vecB) continue;
            const sim = cosineSimilarity(vecA, vecB);
            const dist = 1 - sim;
            if (dist <= threshold) {
                pairs.push({ a: rows[i], b: rows[j], dist });
            }
        }
    }

    if (pairs.length === 0) {
        return { content: [{ type: "text", text: `✅ No duplicate memories found in category '${normCat}' (threshold: ${threshold})` }] };
    }

    if (dry_run) {
        let output = `=== 🔍 Consolidation Preview (${pairs.length} duplicate pairs) ===\n\n`;
        for (const p of pairs) {
            output += `* Distance: ${p.dist.toFixed(3)}\n  - #${p.a.id}: "${sliceUtf16Safe(p.a.content, 60)}..."\n  - #${p.b.id}: "${sliceUtf16Safe(p.b.content, 60)}..."\n`;
        }
        return { content: [{ type: "text", text: output }] };
    }

    // Collapse transitive duplicate pairs onto the earliest surviving root ID (S2B-03)
    const rootMap = new Map();
    const findRoot = (id) => {
        let cur = id;
        while (rootMap.has(cur) && rootMap.get(cur) !== cur) {
            cur = rootMap.get(cur);
        }
        return cur;
    };
    for (const p of pairs) {
        const rootA = findRoot(p.a.id);
        const rootB = findRoot(p.b.id);
        if (rootA === rootB) continue;
        const keep = Math.min(rootA, rootB);
        const drop = Math.max(rootA, rootB);
        rootMap.set(drop, keep);
    }

    let mergedCount = 0;
    const updStmt = db.prepare(`UPDATE ide_agent_memory SET status = 'SUPERSEDED', superseded_by = ?, pg_synced = 0, hydra_synced = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'ACTIVE' AND superseded_by IS NULL AND ${scope.sql}`);
    withTransaction(db, () => {
        const dropIds = [...rootMap.keys()].sort((a, b) => a - b);
        for (const dropId of dropIds) {
            const rootId = findRoot(dropId);
            if (rootId === dropId) continue;
            const res = updStmt.run(rootId, dropId, ...scope.params);
            if (res.changes > 0) mergedCount++;
        }
    });

    try {
        const existingRollups = db.prepare(`SELECT count(*) as count FROM ide_episode_rollups`).get()?.count || 0;
        if (existingRollups > 0) {
            const rebuilt = ensureEpisodeRollups(db, { project: targetProject, forceRebuild: true });
            if (!rebuilt.active) {
                db.prepare(`DELETE FROM ide_episode_rollups`).run();
            }
        }
    } catch {}

    triggerBackgroundMemoryPush(targetProject, db);

    return { content: [{ type: "text", text: `🔗 Consolidated ${mergedCount} duplicate record(s) in category '${normCat}'.` }] };
}

