/**
 * @module text-utils
 * Zero-dependency shared helpers for UTF-16-safe truncation, canonical session
 * header parsing, workspace-first `.env` loading, and safe monorepo toolkit imports.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const _loadedEnvFiles = new Set();

/**
 * Slices a string by UTF-16 code units without splitting astral-plane surrogate pairs.
 * @param {unknown} text
 * @param {number} maxUnits
 * @param {boolean} [fromEnd=false]
 * @returns {string}
 */
export function sliceUtf16Safe(text, maxUnits, fromEnd = false) {
    const str = typeof text === 'string' ? text : (text == null ? '' : String(text));
    const limit = Number(maxUnits);
    if (!Number.isFinite(limit) || limit <= 0) return '';
    const cap = Math.floor(limit);
    if (str.length <= cap) return str;

    if (fromEnd) {
        let start = str.length - cap;
        if (start > 0 && start < str.length) {
            const code = str.charCodeAt(start);
            const prev = str.charCodeAt(start - 1);
            // If start landed on a low surrogate paired with a preceding high surrogate, advance past it.
            if (code >= 0xDC00 && code <= 0xDFFF && prev >= 0xD800 && prev <= 0xDBFF) {
                start += 1;
            }
        }
        return str.slice(start);
    }

    let end = cap;
    if (end > 0 && end < str.length) {
        const last = str.charCodeAt(end - 1);
        const next = str.charCodeAt(end);
        // If end landed between a high surrogate and low surrogate, drop the dangling high surrogate.
        if (last >= 0xD800 && last <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) {
            end -= 1;
        }
    }
    return str.slice(0, end);
}

/**
 * Parses a canonical integer session ID (>= 0) from explicit metadata or header text.
 * Preserves numeric `0` instead of coercing it to `null` or `1`.
 * Handles `[Session 0]`, `[Session1]`, `[Session: 1]`, `[Session_2]`, `[Session-3]`.
 *
 * @param {unknown} text
 * @param {unknown} [rawMeta=null]
 * @returns {number | null}
 */
export function parseSessionId(text, rawMeta = null) {
    if (rawMeta !== null && rawMeta !== undefined) {
        if (typeof rawMeta === 'number' && Number.isSafeInteger(rawMeta) && rawMeta >= 0) {
            return rawMeta;
        }
        if (typeof rawMeta === 'string' && /^\d+$/.test(rawMeta.trim())) {
            const parsed = Number(rawMeta.trim());
            if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
        }
    }

    if (typeof text !== 'string' || !text) return null;

    // Prefer bracketed session headers first to avoid false matches in body prose.
    // Accept single separators (' ', '_', ':', '-') while rejecting negative ('Session: -7', 'Session -7')
    // and decimal ('[Session 2.5]') forms.
    const bracketMatch = text.match(/\[[^\]]*\bsession(?:[ \t]+|[ \t]*[_:][ \t]*|-)?(\d+)\b(?!\.\d)[^\]]*\]/i);
    if (bracketMatch) {
        const n = Number(bracketMatch[1]);
        if (Number.isSafeInteger(n) && n >= 0) return n;
    }

    // Fallback for standalone Session headers at start of line.
    const lineMatch = text.match(/^[ \t]*session(?:[ \t]+|[ \t]*[_:][ \t]*|-)?(\d+)\b(?!\.\d)/im);
    if (lineMatch) {
        const n = Number(lineMatch[1]);
        if (Number.isSafeInteger(n) && n >= 0) return n;
    }

    return null;
}

/**
 * Walks upward from `startDir` to locate the enclosing Git repository root.
 * @param {string} [startDir=process.cwd()]
 * @returns {string | null}
 */
function findEnclosingGitRoot(startDir = process.cwd()) {
    try {
        let current = path.resolve(startDir);
        while (true) {
            if (fs.existsSync(path.join(current, '.git'))) {
                return current;
            }
            const parent = path.dirname(current);
            if (parent === current) return null;
            current = parent;
        }
    } catch {
        return null;
    }
}

/**
 * Loads `.env` with consumer workspace precedence (`cwd` -> `gitRoot` -> `packageRootDir`),
 * without overriding already-set `process.env` keys (`dotenv`'s default non-clobbering behavior).
 * Avoids ignoring consumer workspace `.env` files when executed via `npx`.
 *
 * @param {string} packageRootDir
 * @param {{ cwd?: string, force?: boolean }} [options={}]
 * @returns {string[]} Paths of `.env` files loaded during this call
 */
export function loadWorkspaceEnv(packageRootDir, options = {}) {
    const cwd = path.resolve(options.cwd || process.cwd());
    const gitRoot = findEnclosingGitRoot(cwd);
    const candidates = [];
    const seen = new Set();

    const add = (dir) => {
        if (!dir) return;
        const envPath = path.resolve(dir, '.env');
        if (!seen.has(envPath)) {
            seen.add(envPath);
            candidates.push(envPath);
        }
    };

    // Workspace .env takes precedence over installed package root .env.
    add(cwd);
    if (gitRoot) add(gitRoot);
    if (packageRootDir) add(packageRootDir);

    const loaded = [];
    for (const envPath of candidates) {
        if (!options.force && _loadedEnvFiles.has(envPath)) continue;
        try {
            if (fs.existsSync(envPath) && fs.statSync(envPath).isFile()) {
                dotenv.config({ path: envPath, quiet: true });
                _loadedEnvFiles.add(envPath);
                loaded.push(envPath);
            }
        } catch {
            // Skip unreadable .env files
        }
    }
    return loaded;
}

/**
 * Verifies whether a relative monorepo path (`../../../lib/...`) belongs to `@krusch/toolkit`
 * rather than escaping `node_modules` into an untrusted consumer workspace (`CWE-426`).
 *
 * @param {string} callerMetaUrl
 * @param {string} monorepoLibUrlHref
 * @returns {boolean}
 */
function isTrustedMonorepoToolkitPath(callerMetaUrl, monorepoLibUrlHref) {
    try {
        const callerPath = fileURLToPath(callerMetaUrl).replace(/\\/g, '/');
        if (callerPath.includes('/node_modules/')) {
            return false;
        }
        const libFilePath = fileURLToPath(monorepoLibUrlHref);
        if (!fs.existsSync(libFilePath)) {
            return false;
        }
        const libDir = path.dirname(libFilePath);
        const libPkgPath = path.join(libDir, 'package.json');
        if (!fs.existsSync(libPkgPath)) {
            return false;
        }
        const pkg = JSON.parse(fs.readFileSync(libPkgPath, 'utf8'));
        return pkg?.name === '@krusch/toolkit';
    } catch {
        return false;
    }
}

/**
 * Safely imports a `@krusch/toolkit` module:
 *  1. Always attempts standard package resolution (`import(pkgSpecifier)`) first.
 *  2. Falls back to the sibling monorepo `../../../lib/...` file ONLY when running
 *     outside `node_modules` and `../../../lib/package.json` identifies `@krusch/toolkit`.
 *
 * @param {string} pkgSpecifier e.g. `'@krusch/toolkit/mcp'`
 * @param {string} monorepoRelPath e.g. `'../../../lib/mcp-server.js'`
 * @param {string} callerMetaUrl `import.meta.url` of the calling module
 * @returns {Promise<any | null>}
 */
export async function importToolkitModule(pkgSpecifier, monorepoRelPath, callerMetaUrl) {
    try {
        return await import(pkgSpecifier);
    } catch {
        // Fall through to verified monorepo sibling checkout if present
    }

    try {
        const siblingUrl = new URL(monorepoRelPath, callerMetaUrl);
        if (isTrustedMonorepoToolkitPath(callerMetaUrl, siblingUrl.href)) {
            return await import(siblingUrl.href);
        }
    } catch {
        // Caller falls back to standalone implementation
    }
    return null;
}
