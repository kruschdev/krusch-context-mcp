/**
 * @file lego-boilerplate-guard.js
 * Deterministic static guard detecting hand-rolled infrastructure boilerplate
 * that should use canonical `@krusch/toolkit` or `krusch_toolkit` Lego bricks.
 */

import { sliceUtf16Safe } from './text-utils.js';

const MAX_INSPECT_CHARS = 262_144;

/**
 * Exempts root toolkit implementation directories (`lib/`, `lib-py/`), stack engines,
 * benchmarks, dependency trees, non-code docs/configs, and test suites from nudges,
 * while preserving coverage on downstream application folders like `src/lib/`.
 */
export const LEGO_GUARD_EXEMPT_PATH_RE = /(?:^(?:lib|lib-py)(?:[\\/]|$)|(?:^|[\\/])homelab[\\/](?:lib|lib-py)(?:[\\/]|$)|(?:^|[\\/])(?:krusch-stack|tests?|__tests__|benchmarks|node_modules)(?:[\\/]|$)|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|[\\/])test[_-]|\.(?:md|mdx|txt|rst|json|ya?ml|toml|lock|html|css|svg|sql|sh)$)/i;

const UNIFIED_DIFF_RE = /^(?:@@\s+-\d+|diff --git\s|\+\+\+\s+(?:[ab]\/|"?[ab]\/|\/dev\/null))/m;

const JS_REGEX_PREFIX_KEYWORDS = new Set([
    'return', 'throw', 'case', 'typeof', 'void', 'delete',
    'in', 'of', 'instanceof', 'yield', 'await', 'else', 'do'
]);

function inferIsPythonSource(code = '', filePath = '') {
    const fp = String(filePath || '').trim();
    if (/\.pyw?$/i.test(fp)) return true;
    if (/\.[cm]?[jt]sx?$/i.test(fp)) return false;
    return /^\s*(?:from\s+[a-zA-Z_][\w.]*\s+import\s+|import\s+fastapi\b|(?:async\s+)?def\s+[a-zA-Z_]\w*\s*\(|@[a-zA-Z_]\w*\.(?:get|post|put|delete|patch)\s*\()/m.test(
        String(code || '')
    );
}

function tryScanJsRegex(text, startIdx) {
    const len = text.length;
    let j = startIdx + 1;
    let inCharClass = false;
    while (j < len) {
        const c = text[j];
        if (c === '\n' || c === '\r') return -1;
        if (c === '\\') {
            if (j + 1 >= len || text[j + 1] === '\n' || text[j + 1] === '\r') return -1;
            j += 2;
            continue;
        }
        if (c === '[') {
            inCharClass = true;
            j += 1;
            continue;
        }
        if (c === ']' && inCharClass) {
            inCharClass = false;
            j += 1;
            continue;
        }
        if (c === '/' && !inCharClass) {
            j += 1;
            while (j < len && /[dgimsuvy]/.test(text[j])) j += 1;
            return j;
        }
        j += 1;
    }
    return -1;
}

function stripCodeComments(source = '', { isPython = false } = {}) {
    const text = String(source || '');
    if (!text) return '';
    let out = '';
    const len = text.length;
    let i = 0;
    let lastSigChar = '';
    let lastWord = '';
    let wordBuf = '';

    const templateBraceStack = [];

    const flushWord = () => {
        if (wordBuf) {
            lastWord = wordBuf;
            wordBuf = '';
        }
    };

    const scanTemplateBody = () => {
        while (i < len) {
            if (text[i] === '\\' && i + 1 < len) {
                out += text[i] + text[i + 1];
                i += 2;
                continue;
            }
            if (text[i] === '$' && text[i + 1] === '{') {
                out += '${';
                i += 2;
                templateBraceStack.push(0);
                lastSigChar = '{';
                lastWord = '';
                return;
            }
            if (text[i] === '`') {
                out += '`';
                i += 1;
                lastSigChar = '`';
                lastWord = '';
                return;
            }
            out += text[i];
            i += 1;
        }
        lastSigChar = '`';
        lastWord = '';
    };

    while (i < len) {
        const ch = text[i];
        const next = text[i + 1] || '';
        const next2 = text[i + 2] || '';

        if (!isPython && ch === '/' && next === '*') {
            flushWord();
            i += 2;
            let sawNewline = false;
            while (i < len && !(text[i] === '*' && text[i + 1] === '/')) {
                if (text[i] === '\n') {
                    out += '\n';
                    sawNewline = true;
                }
                i += 1;
            }
            if (!sawNewline) out += ' ';
            if (i < len) i += 2;
            continue;
        }

        if (!isPython && ch === '/' && next === '/') {
            flushWord();
            i += 2;
            while (i < len && text[i] !== '\n') i += 1;
            continue;
        }

        if (isPython && ch === '#') {
            flushWord();
            i += 1;
            while (i < len && text[i] !== '\n') i += 1;
            continue;
        }

        if (!isPython && i === 0 && ch === '#' && next === '!') {
            i += 2;
            while (i < len && text[i] !== '\n') i += 1;
            continue;
        }

        if (isPython && ((ch === "'" && next === "'" && next2 === "'") || (ch === '"' && next === '"' && next2 === '"'))) {
            flushWord();
            const delim = ch;
            out += delim + delim + delim;
            i += 3;
            while (i < len) {
                if (text[i] === '\\' && i + 1 < len) {
                    out += text[i] + text[i + 1];
                    i += 2;
                    continue;
                }
                if (text[i] === delim && text[i + 1] === delim && text[i + 2] === delim) {
                    out += delim + delim + delim;
                    i += 3;
                    break;
                }
                out += text[i];
                i += 1;
            }
            lastSigChar = delim;
            lastWord = '';
            continue;
        }

        if (!isPython && ch === '/' && next !== '/' && next !== '*' && (i === 0 || text[i - 1] !== '<')) {
            flushWord();
            const canStartRegex =
                lastSigChar === '' ||
                '(,[=:{;!&|?+-*~^%>'.includes(lastSigChar) ||
                (/[a-zA-Z_$]/.test(lastSigChar) && JS_REGEX_PREFIX_KEYWORDS.has(lastWord));
            if (canStartRegex) {
                const regexEnd = tryScanJsRegex(text, i);
                if (regexEnd > i) {
                    out += text.slice(i, regexEnd);
                    lastSigChar = '/';
                    lastWord = '';
                    i = regexEnd;
                    continue;
                }
            }
        }

        if (!isPython && ch === '`') {
            flushWord();
            out += '`';
            i += 1;
            scanTemplateBody();
            continue;
        }

        if (ch === "'" || ch === '"') {
            flushWord();
            const quote = ch;
            out += quote;
            i += 1;
            while (i < len) {
                if (text[i] === '\\' && i + 1 < len) {
                    out += text[i] + text[i + 1];
                    i += 2;
                    continue;
                }
                if (text[i] === '\n') {
                    break;
                }
                out += text[i];
                i += 1;
                if (text[i - 1] === quote) {
                    break;
                }
            }
            lastSigChar = quote;
            lastWord = '';
            continue;
        }

        if (!isPython && templateBraceStack.length > 0) {
            if (ch === '{') {
                flushWord();
                templateBraceStack[templateBraceStack.length - 1] += 1;
                lastSigChar = '{';
                out += '{';
                i += 1;
                continue;
            }
            if (ch === '}') {
                flushWord();
                if (templateBraceStack[templateBraceStack.length - 1] > 0) {
                    templateBraceStack[templateBraceStack.length - 1] -= 1;
                    lastSigChar = '}';
                    out += '}';
                    i += 1;
                    continue;
                }
                templateBraceStack.pop();
                out += '}';
                i += 1;
                scanTemplateBody();
                continue;
            }
        }

        if (/[a-zA-Z0-9_$.]/.test(ch)) {
            wordBuf += ch;
            lastSigChar = ch;
        } else {
            flushWord();
            if (!/\s/.test(ch)) {
                lastSigChar = ch;
            }
        }

        out += ch;
        i += 1;
    }

    return out;
}

function maskStringLiterals(source = '', { isPython = false, keepQuotedStrings = false } = {}) {
    const text = String(source || '');
    if (!text) return '';
    let out = '';
    const len = text.length;
    let i = 0;
    let lastSigChar = '';
    let lastWord = '';
    let wordBuf = '';
    const templateBraceStack = [];

    const flushWord = () => {
        if (wordBuf) {
            lastWord = wordBuf;
            wordBuf = '';
        }
    };

    const maskTemplateBody = () => {
        while (i < len) {
            if (text[i] === '\\' && i + 1 < len) {
                out += text[i + 1] === '\n' ? '\n' : '  ';
                i += 2;
                continue;
            }
            if (text[i] === '$' && text[i + 1] === '{') {
                out += '${';
                i += 2;
                templateBraceStack.push(0);
                lastSigChar = '{';
                lastWord = '';
                return;
            }
            if (text[i] === '`') {
                out += '`';
                i += 1;
                lastSigChar = '`';
                lastWord = '';
                return;
            }
            out += text[i] === '\n' ? '\n' : ' ';
            i += 1;
        }
        lastSigChar = '`';
        lastWord = '';
    };

    while (i < len) {
        const ch = text[i];
        const next = text[i + 1] || '';
        const next2 = text[i + 2] || '';

        if (isPython && ((ch === "'" && next === "'" && next2 === "'") || (ch === '"' && next === '"' && next2 === '"'))) {
            flushWord();
            const delim = ch;
            out += delim + delim + delim;
            i += 3;
            while (i < len) {
                if (text[i] === '\\' && i + 1 < len) {
                    out += text[i + 1] === '\n' ? '\n' : '  ';
                    i += 2;
                    continue;
                }
                if (text[i] === delim && text[i + 1] === delim && text[i + 2] === delim) {
                    out += delim + delim + delim;
                    i += 3;
                    break;
                }
                out += text[i] === '\n' ? '\n' : ' ';
                i += 1;
            }
            lastSigChar = delim;
            lastWord = '';
            continue;
        }

        if (!isPython && ch === '/' && next !== '/' && next !== '*' && (i === 0 || text[i - 1] !== '<')) {
            flushWord();
            const canStartRegex =
                lastSigChar === '' ||
                '(,[=:{;!&|?+-*~^%>'.includes(lastSigChar) ||
                (/[a-zA-Z_$]/.test(lastSigChar) && JS_REGEX_PREFIX_KEYWORDS.has(lastWord));
            if (canStartRegex) {
                const regexEnd = tryScanJsRegex(text, i);
                if (regexEnd > i) {
                    let closeSlash = regexEnd - 1;
                    while (closeSlash > i + 1 && text[closeSlash] !== '/') closeSlash -= 1;
                    out += '/' + ' '.repeat(Math.max(0, closeSlash - i - 1)) + text.slice(closeSlash, regexEnd);
                    lastSigChar = '/';
                    lastWord = '';
                    i = regexEnd;
                    continue;
                }
            }
        }

        if (!isPython && ch === '`') {
            flushWord();
            out += '`';
            i += 1;
            if (keepQuotedStrings) {
                while (i < len) {
                    if (text[i] === '\\' && i + 1 < len) {
                        out += text[i] + text[i + 1];
                        i += 2;
                        continue;
                    }
                    if (text[i] === '$' && text[i + 1] === '{') {
                        out += '${';
                        i += 2;
                        templateBraceStack.push(0);
                        lastSigChar = '{';
                        lastWord = '';
                        break;
                    }
                    out += text[i];
                    if (text[i] === '`') {
                        i += 1;
                        lastSigChar = '`';
                        lastWord = '';
                        break;
                    }
                    i += 1;
                }
            } else {
                maskTemplateBody();
            }
            continue;
        }

        if (ch === "'" || ch === '"') {
            flushWord();
            const quote = ch;
            out += quote;
            i += 1;
            while (i < len) {
                if (text[i] === '\\' && i + 1 < len) {
                    out += keepQuotedStrings
                        ? text[i] + text[i + 1]
                        : (text[i + 1] === '\n' ? '\n' : '  ');
                    i += 2;
                    continue;
                }
                if (text[i] === '\n') {
                    out += '\n';
                    i += 1;
                    break;
                }
                if (text[i] === quote) {
                    out += quote;
                    i += 1;
                    break;
                }
                out += keepQuotedStrings ? text[i] : ' ';
                i += 1;
            }
            lastSigChar = quote;
            lastWord = '';
            continue;
        }

        if (!isPython && templateBraceStack.length > 0) {
            if (ch === '{') {
                flushWord();
                templateBraceStack[templateBraceStack.length - 1] += 1;
                lastSigChar = '{';
                out += '{';
                i += 1;
                continue;
            }
            if (ch === '}') {
                flushWord();
                if (templateBraceStack[templateBraceStack.length - 1] > 0) {
                    templateBraceStack[templateBraceStack.length - 1] -= 1;
                    lastSigChar = '}';
                    out += '}';
                    i += 1;
                    continue;
                }
                templateBraceStack.pop();
                out += '}';
                i += 1;
                maskTemplateBody();
                continue;
            }
        }

        if (/[a-zA-Z0-9_$.]/.test(ch)) {
            wordBuf += ch;
            lastSigChar = ch;
        } else {
            flushWord();
            if (!/\s/.test(ch)) {
                lastSigChar = ch;
            }
        }

        out += ch;
        i += 1;
    }

    return out;
}

function normalizeFilePath(rawPath = '', { stripDiffPrefix = false } = {}) {
    if (!rawPath || typeof rawPath !== 'string') return '';
    let cleaned = rawPath.trim();
    const tabIdx = cleaned.indexOf('\t');
    if (tabIdx !== -1) {
        cleaned = cleaned.slice(0, tabIdx).trim();
    }
    if (
        (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
        (cleaned.startsWith("'") && cleaned.endsWith("'"))
    ) {
        cleaned = cleaned.slice(1, -1);
    }
    cleaned = cleaned.replace(/\\/g, '/');
    if (cleaned === '/dev/null') return '/dev/null';
    if (stripDiffPrefix && /^[ab]\//.test(cleaned)) {
        cleaned = cleaned.slice(2);
    }
    cleaned = cleaned.replace(/^(?:\.\/)+/, '');
    return cleaned;
}

function parseGitDiffHeaderPath(line) {
    // Matches `diff --git a/<path> b/<path>` or quoted variants (capture already strips transport prefix)
    const quotedMatch = line.match(/^diff --git\s+(?:"a\/([^"]+)"|a\/(\S+))\s+(?:"b\/([^"]+)"|b\/(\S+))/);
    if (quotedMatch) {
        return normalizeFilePath(quotedMatch[3] || quotedMatch[4] || quotedMatch[1] || quotedMatch[2] || '', { stripDiffPrefix: false });
    }
    return '';
}

/**
 * Extracts per-file added code segments from unified diffs, or wraps full source
 * text when `rawText` is not a unified diff. Removed `-` lines are excluded from
 * both `addedCode` and `survivingCode` so refactoring away from boilerplate never
 * triggers false-positive findings.
 *
 * @param {string} [rawText='']
 * @param {string} [filePath='']
 * @returns {{
 *   isDiff: boolean,
 *   addedText: string,
 *   hunks: Array<{ filePath: string, addedCode: string, survivingCode: string, deleted: boolean }>
 * }}
 */
export function extractAddedCodeLines(rawText = '', filePath = '') {
    if (typeof rawText !== 'string' || !rawText) {
        return { isDiff: false, addedText: '', hunks: [] };
    }

    const boundedText = sliceUtf16Safe(rawText, MAX_INSPECT_CHARS);

    const defaultPath = normalizeFilePath(filePath);

    if (!UNIFIED_DIFF_RE.test(boundedText)) {
        return {
            isDiff: false,
            addedText: boundedText,
            hunks: [{
                filePath: defaultPath,
                addedCode: boundedText,
                survivingCode: boundedText,
                deleted: false
            }]
        };
    }

    const lines = boundedText.split(/\r?\n/);
    const fileMap = new Map();
    const anonymousHunks = [];

    const getOrCreateEntry = (fp) => {
        if (!fp) {
            const entry = { filePath: defaultPath, addedLines: [], survivingLines: [], deleted: false };
            anonymousHunks.push(entry);
            return entry;
        }
        if (!fileMap.has(fp)) {
            fileMap.set(fp, { filePath: fp, addedLines: [], survivingLines: [], deleted: false });
        }
        return fileMap.get(fp);
    };

    let currentEntry = null;
    let pendingHeaderPath = '';
    let pendingDeleted = false;
    let seenPlusHeader = false;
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
            if (line.startsWith('\\')) {
                continue;
            }
            if (pendingDeleted || (currentEntry && currentEntry.deleted)) {
                if (line.startsWith('+') && newLinesRemaining > 0) {
                    newLinesRemaining -= 1;
                } else if (line.startsWith(' ')) {
                    if (oldLinesRemaining > 0) oldLinesRemaining -= 1;
                    if (newLinesRemaining > 0) newLinesRemaining -= 1;
                }
                continue;
            }
            if (line.startsWith('+')) {
                if (newLinesRemaining > 0) newLinesRemaining -= 1;
                if (!currentEntry) {
                    currentEntry = getOrCreateEntry(pendingHeaderPath || defaultPath);
                }
                const content = line.slice(1);
                currentEntry.addedLines.push(content);
                currentEntry.survivingLines.push(content);
                continue;
            }
            if (line.startsWith(' ')) {
                if (oldLinesRemaining > 0) oldLinesRemaining -= 1;
                if (newLinesRemaining > 0) newLinesRemaining -= 1;
                if (!currentEntry) {
                    currentEntry = getOrCreateEntry(pendingHeaderPath || defaultPath);
                }
                currentEntry.survivingLines.push(line.slice(1));
                continue;
            }
            if (!line.startsWith('diff --git ')) {
                continue;
            }
        }

        if (line.startsWith('diff --git ')) {
            inHunk = false;
            oldLinesRemaining = 0;
            newLinesRemaining = 0;
            seenPlusHeader = false;
            pendingDeleted = false;
            pendingHeaderPath = parseGitDiffHeaderPath(line);
            currentEntry = pendingHeaderPath ? getOrCreateEntry(pendingHeaderPath) : null;
            continue;
        }

        // Detect `--- <old>` followed immediately by `+++ <new>` (supports plain `diff -u` without `diff --git`).
        const nextLine = i + 1 < lines.length ? lines[i + 1] : '';
        const looksLikeFileHeaderPair = line.startsWith('--- ') && /^\+\+\+\s+\S/.test(nextLine);

        if (looksLikeFileHeaderPair) {
            inHunk = false;
            oldLinesRemaining = 0;
            newLinesRemaining = 0;
            seenPlusHeader = false;
            pendingHeaderPath = '';
            pendingDeleted = false;
            currentEntry = null;
            continue;
        }

        if (/^\+\+\+\s+\S/.test(line)) {
            const rawTarget = line.slice(4);
            const parsedTarget = normalizeFilePath(rawTarget, { stripDiffPrefix: true });
            seenPlusHeader = true;
            if (parsedTarget === '/dev/null') {
                pendingDeleted = true;
                if (currentEntry) {
                    currentEntry.deleted = true;
                }
            } else {
                pendingDeleted = false;
                pendingHeaderPath = parsedTarget || pendingHeaderPath || defaultPath;
                currentEntry = getOrCreateEntry(pendingHeaderPath);
            }
            continue;
        }

        const hunkMatch = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/.exec(line);
        if (hunkMatch) {
            inHunk = true;
            oldLinesRemaining = hunkMatch[2] === undefined ? 1 : Number(hunkMatch[2]);
            newLinesRemaining = hunkMatch[4] === undefined ? 1 : Number(hunkMatch[4]);
            if (!currentEntry && !pendingDeleted) {
                currentEntry = getOrCreateEntry(pendingHeaderPath || defaultPath);
            }
            continue;
        }

        if (!inHunk && !seenPlusHeader) {
            continue;
        }

        if (line.startsWith('-') || line.startsWith('\\')) {
            continue;
        }
        if (pendingDeleted || (currentEntry && currentEntry.deleted)) {
            continue;
        }

        if (line.startsWith('+')) {
            if (!currentEntry) {
                currentEntry = getOrCreateEntry(pendingHeaderPath || defaultPath);
            }
            const content = line.slice(1);
            currentEntry.addedLines.push(content);
            currentEntry.survivingLines.push(content);
        } else if (line.startsWith(' ')) {
            if (!currentEntry) {
                currentEntry = getOrCreateEntry(pendingHeaderPath || defaultPath);
            }
            currentEntry.survivingLines.push(line.slice(1));
        }
        // Removed `-` lines and `\ No newline at end of file` markers are intentionally skipped.
    }

    const rawEntries = [...fileMap.values(), ...anonymousHunks];
    const hunks = rawEntries
        .filter((entry) => !entry.deleted)
        .map((entry) => ({
            filePath: entry.filePath,
            addedCode: entry.addedLines.join('\n'),
            survivingCode: entry.survivingLines.join('\n'),
            deleted: false
        }));

    const addedText = hunks
        .map((h) => h.addedCode)
        .filter(Boolean)
        .join('\n');

    return {
        isDiff: true,
        addedText,
        hunks
    };
}

const SSE_MIME_RE = /text\/event-stream/i;
const SSE_BUFFER_OR_CACHE_RE = /(?:X-Accel-Buffering|Cache-Control)/i;
const SSE_EXEC_CONTEXT_RE = /(?:\b(?:writeHead|setHeader|new\s+Headers|new\s+Response|StreamingResponse|Response)\s*\(|\.(?:set|append)\s*\(\s*['"](?:content-type|cache-control|x-accel-buffering)['"]|\bheaders\s*[:=\[]|\bmedia_type\s*=|['"]content-type['"]\s*:\s*['"]text\/event-stream['"])/i;
const SSE_TOOLKIT_NODE_SPEC = '@krusch\\/toolkit\\/(?:streaming|edge)';
const SSE_TOOLKIT_NODE_SYMBOLS_RE = /\b(?:sseResponse|streamChat|edgeSseResponse)\b/;

const MCP_TOOLKIT_SPEC = '@krusch\\/toolkit\\/mcp(?:-server)?';
const WEBHOOK_TOOLKIT_SPEC = '@krusch\\/toolkit\\/webhooks';
const PG_TOOLKIT_SPEC = '@krusch\\/toolkit\\/(?:pg|polygres)';
const SQLITE_TOOLKIT_SPEC = '@krusch\\/toolkit\\/(?:db|sqlite)';
const REACT_TOOLKIT_SPEC = '@krusch\\/toolkit\\/react';
const TOOLKIT_JS_ROOT_SPEC = '@krusch\\/toolkit';

const WEBHOOK_CREATE_HMAC_RE = /\bcreateHmac\s*\(/;
const WEBHOOK_PROVIDER_HEADER_RE = /\b(?:x-slack-signature|x-hub-signature-256|stripe-signature)\b/i;
const WEBHOOK_TOOLKIT_SYMBOLS_RE =
    /\b(?:verifySlackSignature|verifyGithubSignature|verifyStripeSignature|signWebhookHmac)\b/;

const PG_QUALIFIED_POOL_RE = /\bnew\s*\(*\s*pg\s*\.\s*Pool\s*\)*\s*\(/;
const PG_UNQUALIFIED_POOL_RE = /\bnew\s*\(*\s*Pool\s*\)*\s*\(/;
const PG_DRIVER_IMPORT_RE = /(?:(?:^|[;\n])\s*import\s+[^;'"`]+\bfrom\s+['"]pg['"]|\brequire\s*\(\s*['"]pg['"]\s*\))/m;
const PG_TOOLKIT_SYMBOLS_RE = /\b(?:createPgPool|runSqlMigrations|createPolygresClient)\b/;

const SQLITE_RAW_DB_RE = /\bnew\s*\(*\s*Database\s*\)*\s*\(/;
const SQLITE_DRIVER_IMPORT_RE = /(?:(?:^|[;\n])\s*import\s+[^;'"`]+\bfrom\s+['"]better-sqlite3['"]|\brequire\s*\(\s*['"]better-sqlite3['"]\s*\))/m;
const SQLITE_TOOLKIT_SYMBOLS_RE = /\b(?:initDb|openSqliteDb)\b/;

const FASTAPI_CORS_RE = /\bCORSMiddleware\b/;
const FASTAPI_HEALTH_ROUTE_RE = /^\s*@(?:app|router)\.get\(\s*['"]\/health['"]/m;

const REACT_USE_EFFECT_RE = /\buseEffect\s*\(/;
const REACT_RAW_FETCH_RE = /(?:\(\s*)*(?:(?:window|globalThis|self)\s*\.\s*)?fetch(?:\s*\))*\s*\(/;
const REACT_TOOLKIT_SYMBOLS_RE = /\b(?:useApiQuery|useSSEStream|fetchApiJson)\b/;

const MCP_NEW_SERVER_RE = /\bnew\s+Server\s*\(/;
const MCP_STDIO_TRANSPORT_RE = /\bStdioServerTransport\b/;
const MCP_TOOLKIT_ROOT_SYMBOLS_RE = /\b(?:createMcpServer|defineMcpTool)\b/;

function hasToolkitModuleImport(source, specifierPattern) {
    if (!source) return false;
    const esmNamedRe = new RegExp(
        `(?:^|[;\\n])\\s*(?:import|export)\\s+[^;'"\`]+\\bfrom\\s+['"]${specifierPattern}['"]`,
        'm'
    );
    const esmSideRe = new RegExp(`(?:^|[;\\n])\\s*import\\s+['"]${specifierPattern}['"]`, 'm');
    const callRe = new RegExp(`\\b(?:require|import)\\s*\\(\\s*['"]${specifierPattern}['"]\\s*\\)`);
    return esmNamedRe.test(source) || esmSideRe.test(source) || callRe.test(source);
}

function hasPythonToolkitImport(docMaskedSource, modulePattern, symbolPattern = null) {
    if (!docMaskedSource) return false;
    const directRe = new RegExp(`^\\s*(?:from\\s+${modulePattern}\\s+import\\b|import\\s+${modulePattern}\\b)`, 'm');
    if (directRe.test(docMaskedSource)) return true;
    if (symbolPattern) {
        const rootRe = new RegExp(`^\\s*from\\s+krusch_toolkit\\s+import\\s+[^\\n#]*\\b(?:${symbolPattern})\\b`, 'm');
        if (rootRe.test(docMaskedSource)) return true;
    }
    return false;
}

function extractNodeSqliteBindings(source) {
    const localNames = new Set();
    const nsNames = new Set();
    let hasImport = false;
    if (!source) return { hasImport, localNames, nsNames };

    // Named ESM imports: `import { DatabaseSync, DatabaseSync as DB } from 'node:sqlite'`
    const namedImportRe = /(?:^|[;\n])\s*import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*['"]node:sqlite['"]/gm;
    let m;
    while ((m = namedImportRe.exec(source)) !== null) {
        hasImport = true;
        for (const rawPart of m[1].split(',')) {
            const part = rawPart.trim();
            const spec = /^DatabaseSync(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(part);
            if (spec) localNames.add(spec[1] || 'DatabaseSync');
        }
    }

    // Namespace ESM import: `import * as sql from 'node:sqlite'`
    const nsImportRe = /(?:^|[;\n])\s*import\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s+from\s*['"]node:sqlite['"]/gm;
    while ((m = nsImportRe.exec(source)) !== null) {
        hasImport = true;
        nsNames.add(m[1]);
    }

    // Default ESM import: `import sql from 'node:sqlite'`
    const defImportRe = /(?:^|[;\n])\s*import\s+([A-Za-z_$][\w$]*)\s+from\s*['"]node:sqlite['"]/gm;
    while ((m = defImportRe.exec(source)) !== null) {
        hasImport = true;
        nsNames.add(m[1]);
    }

    // CommonJS destructured require: `const { DatabaseSync: DB } = require('node:sqlite')`
    const cjsNamedRe = /\{([^}]*)\}\s*=\s*require\s*\(\s*['"]node:sqlite['"]\s*\)/g;
    while ((m = cjsNamedRe.exec(source)) !== null) {
        hasImport = true;
        for (const rawPart of m[1].split(',')) {
            const part = rawPart.trim();
            const spec = /^DatabaseSync(?:\s*:\s*([A-Za-z_$][\w$]*))?$/.exec(part);
            if (spec) localNames.add(spec[1] || 'DatabaseSync');
        }
    }

    // CommonJS namespace require: `const sql = require('node:sqlite')`
    const cjsNsRe = /\b([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*['"]node:sqlite['"]\s*\)/g;
    while ((m = cjsNsRe.exec(source)) !== null) {
        hasImport = true;
        nsNames.add(m[1]);
    }

    // Side-effect import / bare require('node:sqlite')
    if (!hasImport && hasToolkitModuleImport(source, 'node:sqlite')) {
        hasImport = true;
    }

    return { hasImport, localNames, nsNames };
}

function matchesNodeSqliteNewExpr(code, bindings) {
    if (!code || !bindings.hasImport) return false;
    const names = bindings.localNames.size > 0 ? bindings.localNames : new Set(['DatabaseSync']);
    for (const localName of names) {
        const re = new RegExp(`\\bnew\\s*\\(*\\s*${localName}\\s*\\)*\\s*\\(`);
        if (re.test(code)) return true;
    }
    for (const nsName of bindings.nsNames) {
        const re = new RegExp(`\\bnew\\s*\\(*\\s*${nsName}\\s*\\.\\s*DatabaseSync\\s*\\)*\\s*\\(`);
        if (re.test(code)) return true;
    }
    // Also cover `new (DatabaseSync)(file)` when imported alongside namespace/default
    if (bindings.localNames.size === 0 && /\bnew\s*\(*\s*DatabaseSync\s*\)*\s*\(/.test(code)) {
        return true;
    }
    return false;
}

const BOILERPLATE_RULES = [
    {
        priority: 1,
        id: 'INV-LEGO-MCP',
        ruleKey: 'INV-LEGO-MCP',
        toolkitFile: 'lib/mcp-server.js',
        toolkitAnchor: 'lib/spec.md#INV-LEGO-01 (@krusch/toolkit/mcp)',
        content:
            "Avoid hand-rolled MCP Server + StdioServerTransport setup. Use `import { defineMcpTool, createMcpServer, okMcpResult } from '@krusch/toolkit/mcp'` instead.",
        matches(addedCode, survivingCode, maskedAdded = addedCode, maskedSurviving = survivingCode) {
            const hasSetup =
                MCP_NEW_SERVER_RE.test(maskedSurviving) &&
                MCP_STDIO_TRANSPORT_RE.test(maskedSurviving);
            if (!hasSetup) return false;

            const addedTrigger =
                MCP_NEW_SERVER_RE.test(maskedAdded) ||
                MCP_STDIO_TRANSPORT_RE.test(maskedAdded);
            if (!addedTrigger) return false;

            const hasToolkitMcp =
                hasToolkitModuleImport(survivingCode, MCP_TOOLKIT_SPEC) ||
                (hasToolkitModuleImport(survivingCode, TOOLKIT_JS_ROOT_SPEC) && MCP_TOOLKIT_ROOT_SYMBOLS_RE.test(maskedSurviving));
            return !hasToolkitMcp;
        }
    },
    {
        priority: 2,
        id: 'INV-LEGO-SSE',
        ruleKey: 'INV-LEGO-SSE',
        toolkitFile: 'lib/streaming.js',
        toolkitAnchor: 'lib/spec.md#INV-LEGO-03 (@krusch/toolkit/streaming | @krusch/toolkit/edge)',
        content:
            'Avoid manual SSE header blocks (`text/event-stream` + `Cache-Control` / `X-Accel-Buffering`). Use `sseResponse` / `streamChat` (`@krusch/toolkit/streaming`), `edgeSseResponse` (`@krusch/toolkit/edge`), or `sse_event_response` (`krusch_toolkit.fastapi_app`).',
        matches(addedCode, survivingCode, _maskedAdded = addedCode, _maskedSurviving = survivingCode, docMaskedAdded = addedCode, docMaskedSurviving = survivingCode) {
            const hasHeaders =
                SSE_MIME_RE.test(docMaskedSurviving) &&
                SSE_BUFFER_OR_CACHE_RE.test(docMaskedSurviving) &&
                SSE_EXEC_CONTEXT_RE.test(docMaskedSurviving);
            if (!hasHeaders) return false;

            const addedTrigger =
                SSE_MIME_RE.test(docMaskedAdded) ||
                SSE_BUFFER_OR_CACHE_RE.test(docMaskedAdded);
            if (!addedTrigger) return false;

            const hasToolkitSse =
                hasToolkitModuleImport(docMaskedSurviving, SSE_TOOLKIT_NODE_SPEC) ||
                hasPythonToolkitImport(docMaskedSurviving, 'krusch_toolkit\\.fastapi_app', 'fastapi_app|sse_event_response') ||
                (hasToolkitModuleImport(docMaskedSurviving, TOOLKIT_JS_ROOT_SPEC) && SSE_TOOLKIT_NODE_SYMBOLS_RE.test(docMaskedSurviving));
            return !hasToolkitSse;
        }
    },
    {
        priority: 3,
        id: 'INV-LEGO-DB',
        ruleKey: 'INV-LEGO-DB',
        toolkitFile: 'lib/pg.js',
        toolkitAnchor: 'lib/spec.md#INV-LEGO-01 (@krusch/toolkit/pg | @krusch/toolkit/db | @krusch/toolkit/sqlite)',
        content:
            'Avoid raw database driver instantiation (`new pg.Pool`, `better-sqlite3` `new Database`, or `node:sqlite` `new DatabaseSync`). Use `createPgPool` / `runSqlMigrations` (`@krusch/toolkit/pg`), `initDb` (`@krusch/toolkit/db`), or `openSqliteDb` (`@krusch/toolkit/sqlite`).',
        matches(addedCode, survivingCode, maskedAdded = addedCode, maskedSurviving = survivingCode) {
            const hasQualifiedPg =
                PG_QUALIFIED_POOL_RE.test(maskedSurviving) &&
                PG_QUALIFIED_POOL_RE.test(maskedAdded);
            const hasImportedPgPool =
                PG_UNQUALIFIED_POOL_RE.test(maskedSurviving) &&
                PG_DRIVER_IMPORT_RE.test(survivingCode) &&
                (PG_UNQUALIFIED_POOL_RE.test(maskedAdded) || PG_DRIVER_IMPORT_RE.test(addedCode));
            const hasToolkitPg =
                hasToolkitModuleImport(survivingCode, PG_TOOLKIT_SPEC) ||
                (hasToolkitModuleImport(survivingCode, TOOLKIT_JS_ROOT_SPEC) && PG_TOOLKIT_SYMBOLS_RE.test(maskedSurviving));

            if ((hasQualifiedPg || hasImportedPgPool) && !hasToolkitPg) {
                return true;
            }

            const hasRawBetterSqlite =
                SQLITE_RAW_DB_RE.test(maskedSurviving) &&
                SQLITE_DRIVER_IMPORT_RE.test(survivingCode) &&
                (SQLITE_RAW_DB_RE.test(maskedAdded) || SQLITE_DRIVER_IMPORT_RE.test(addedCode));
            const nodeSqliteBindings = extractNodeSqliteBindings(survivingCode);
            const addedNodeSqliteImport = extractNodeSqliteBindings(addedCode).hasImport;
            const hasRawNodeSqlite =
                nodeSqliteBindings.hasImport &&
                matchesNodeSqliteNewExpr(maskedSurviving, nodeSqliteBindings) &&
                (matchesNodeSqliteNewExpr(maskedAdded, nodeSqliteBindings) || addedNodeSqliteImport);
            const hasToolkitSqlite =
                hasToolkitModuleImport(survivingCode, SQLITE_TOOLKIT_SPEC) ||
                (hasToolkitModuleImport(survivingCode, TOOLKIT_JS_ROOT_SPEC) && SQLITE_TOOLKIT_SYMBOLS_RE.test(maskedSurviving));

            return (hasRawBetterSqlite || hasRawNodeSqlite) && !hasToolkitSqlite;
        }
    },
    {
        priority: 4,
        id: 'INV-LEGO-FASTAPI',
        ruleKey: 'INV-LEGO-FASTAPI',
        toolkitFile: 'lib-py/krusch_toolkit/fastapi_app.py',
        toolkitAnchor: 'lib/spec.md#INV-LEGO-01 (krusch_toolkit.fastapi_app)',
        content:
            'Avoid hand-rolled FastAPI `CORSMiddleware` + `/health` boilerplate. Use `from krusch_toolkit.fastapi_app import create_fastapi_app, ok_envelope` instead.',
        matches(addedCode, survivingCode, maskedAdded = addedCode, maskedSurviving = survivingCode, docMaskedAdded = addedCode, docMaskedSurviving = survivingCode) {
            const hasBoilerplate =
                FASTAPI_CORS_RE.test(maskedSurviving) &&
                FASTAPI_HEALTH_ROUTE_RE.test(docMaskedSurviving);
            if (!hasBoilerplate) return false;

            const addedTrigger =
                FASTAPI_CORS_RE.test(maskedAdded) ||
                FASTAPI_HEALTH_ROUTE_RE.test(docMaskedAdded);
            if (!addedTrigger) return false;

            const hasToolkitFastApi = hasPythonToolkitImport(
                docMaskedSurviving,
                'krusch_toolkit\\.fastapi_app',
                'fastapi_app|create_fastapi_app'
            );
            return !hasToolkitFastApi;
        }
    },
    {
        priority: 5,
        id: 'INV-LEGO-REACT-FETCH',
        ruleKey: 'INV-LEGO-REACT-FETCH',
        toolkitFile: 'lib/react.js',
        toolkitAnchor: 'lib/spec.md#INV-LEGO-03 (@krusch/toolkit/react)',
        content:
            'Avoid un-aborted `fetch(` inside React `useEffect`. Use `useApiQuery`, `useSSEStream`, or `fetchApiJson` from `@krusch/toolkit/react` (or wire `AbortController` `signal` teardown).',
        matches(addedCode, survivingCode, maskedAdded = addedCode, maskedSurviving = survivingCode) {
            const hasToolkitReact =
                hasToolkitModuleImport(survivingCode, REACT_TOOLKIT_SPEC) ||
                (hasToolkitModuleImport(survivingCode, TOOLKIT_JS_ROOT_SPEC) && REACT_TOOLKIT_SYMBOLS_RE.test(maskedSurviving));
            if (hasToolkitReact) return false;

            const addedTrigger =
                REACT_USE_EFFECT_RE.test(maskedAdded) ||
                REACT_RAW_FETCH_RE.test(maskedAdded);
            if (!addedTrigger) return false;

            return hasUnabortedFetchInsideUseEffect(maskedSurviving);
        }
    },
    {
        priority: 6,
        id: 'INV-LEGO-WEBHOOKS',
        ruleKey: 'INV-LEGO-WEBHOOKS',
        toolkitFile: 'lib/webhooks.js',
        toolkitAnchor: 'lib/spec.md#INV-LEGO-09 (@krusch/toolkit/webhooks)',
        content:
            'Avoid hand-rolled `createHmac` webhook signature checks. Use `verifySlackSignature`, `verifyGithubSignature`, `verifyStripeSignature`, or `verifyBearerToken` from `@krusch/toolkit/webhooks`.',
        matches(addedCode, survivingCode, maskedAdded = addedCode, maskedSurviving = survivingCode) {
            const hasRawWebhook =
                WEBHOOK_CREATE_HMAC_RE.test(maskedSurviving) &&
                WEBHOOK_PROVIDER_HEADER_RE.test(survivingCode);
            if (!hasRawWebhook) return false;

            const addedTrigger =
                WEBHOOK_CREATE_HMAC_RE.test(maskedAdded) ||
                WEBHOOK_PROVIDER_HEADER_RE.test(addedCode);
            if (!addedTrigger) return false;

            const hasToolkitWebhooks =
                hasToolkitModuleImport(survivingCode, WEBHOOK_TOOLKIT_SPEC) ||
                (hasToolkitModuleImport(survivingCode, TOOLKIT_JS_ROOT_SPEC) && WEBHOOK_TOOLKIT_SYMBOLS_RE.test(maskedSurviving));
            return !hasToolkitWebhooks;
        }
    }
];

function isWordOrDotCode(c) {
    return (
        (c >= 97 && c <= 122) ||
        (c >= 65 && c <= 90) ||
        (c >= 48 && c <= 57) ||
        c === 95 || c === 36 || c === 46
    );
}

function isSpaceCode(c) {
    return c === 32 || c === 10 || c === 13 || c === 9 || c === 12 || c === 11;
}

function hasUnabortedFetchInsideUseEffect(cleaned) {
    if (!REACT_USE_EFFECT_RE.test(cleaned) || !REACT_RAW_FETCH_RE.test(cleaned)) {
        return false;
    }

    const useEffectRe = /\buseEffect\s*\(/g;
    const len = cleaned.length;
    let cursor = 0;
    let match;

    while ((match = useEffectRe.exec(cleaned)) !== null) {
        if (match.index < cursor) continue;
        const openParenIdx = match.index + match[0].length - 1;
        let i = openParenIdx + 1;
        let depth = 1;
        let braceDepth = 0;
        let bracketDepth = 0;
        let firstArgEnd = -1;
        const tplBraceStack = [];
        let lastSigChar = '(';
        let lastWord = '';
        let wordBuf = '';
        let codeSpan = '(';

        const flushWord = () => {
            if (wordBuf) {
                lastWord = wordBuf;
                wordBuf = '';
            }
        };

        const skipTemplateLiteral = () => {
            while (i < len) {
                const tc = cleaned.charCodeAt(i);
                if (tc === 92 && i + 1 < len) {
                    i += 2;
                    continue;
                }
                if (tc === 36 && cleaned.charCodeAt(i + 1) === 123) {
                    tplBraceStack.push(0);
                    lastSigChar = '{';
                    lastWord = '';
                    codeSpan += ' {';
                    i += 2;
                    return;
                }
                if (tc === 96) {
                    lastSigChar = '`';
                    lastWord = '';
                    codeSpan += ' ';
                    i += 1;
                    return;
                }
                i += 1;
            }
        };

        while (i < len && depth > 0) {
            const code = cleaned.charCodeAt(i);
            const ch = cleaned[i];

            if (code === 47 && (i === 0 || cleaned.charCodeAt(i - 1) !== 60)) {
                flushWord();
                const lastSigCode = lastSigChar ? lastSigChar.charCodeAt(0) : 0;
                const canStartRegex =
                    lastSigChar === '' ||
                    '(,[=:{;!&|?+-*~^%>'.includes(lastSigChar) ||
                    (((lastSigCode >= 97 && lastSigCode <= 122) ||
                        (lastSigCode >= 65 && lastSigCode <= 90) ||
                        lastSigCode === 95 ||
                        lastSigCode === 36) &&
                        JS_REGEX_PREFIX_KEYWORDS.has(lastWord));
                if (canStartRegex) {
                    const regexEnd = tryScanJsRegex(cleaned, i);
                    if (regexEnd > i) {
                        i = regexEnd;
                        lastSigChar = '/';
                        lastWord = '';
                        codeSpan += ' ';
                        continue;
                    }
                }
                lastSigChar = '/';
                codeSpan += '/';
                i += 1;
                continue;
            }

            if (code === 96) {
                flushWord();
                codeSpan += ' ';
                i += 1;
                skipTemplateLiteral();
                continue;
            }

            if (code === 39 || code === 34) {
                flushWord();
                const quoteCode = code;
                i += 1;
                while (i < len) {
                    const qc = cleaned.charCodeAt(i);
                    if (qc === 92 && i + 1 < len) {
                        i += 2;
                        continue;
                    }
                    if (qc === 10) break;
                    i += 1;
                    if (qc === quoteCode) break;
                }
                lastSigChar = ch;
                lastWord = '';
                codeSpan += ' ';
                continue;
            }

            if (tplBraceStack.length > 0) {
                if (code === 123) {
                    flushWord();
                    tplBraceStack[tplBraceStack.length - 1] += 1;
                    lastSigChar = '{';
                    codeSpan += '{';
                    i += 1;
                    continue;
                }
                if (code === 125) {
                    flushWord();
                    if (tplBraceStack[tplBraceStack.length - 1] > 0) {
                        tplBraceStack[tplBraceStack.length - 1] -= 1;
                        lastSigChar = '}';
                        codeSpan += '}';
                        i += 1;
                        continue;
                    }
                    tplBraceStack.pop();
                    codeSpan += '} ';
                    i += 1;
                    skipTemplateLiteral();
                    continue;
                }
            }

            if (code === 123) {
                flushWord();
                braceDepth += 1;
                lastSigChar = '{';
                codeSpan += '{';
                i += 1;
                continue;
            }
            if (code === 125) {
                flushWord();
                if (braceDepth > 0) braceDepth -= 1;
                lastSigChar = '}';
                codeSpan += '}';
                i += 1;
                continue;
            }
            if (code === 91) {
                flushWord();
                bracketDepth += 1;
                lastSigChar = '[';
                codeSpan += '[';
                i += 1;
                continue;
            }
            if (code === 93) {
                flushWord();
                if (bracketDepth > 0) bracketDepth -= 1;
                lastSigChar = ']';
                codeSpan += ']';
                i += 1;
                continue;
            }
            if (code === 44 && depth === 1 && braceDepth === 0 && bracketDepth === 0 && firstArgEnd === -1) {
                flushWord();
                firstArgEnd = codeSpan.length;
                lastSigChar = ',';
                codeSpan += ',';
                i += 1;
                continue;
            }
            if (code === 40) {
                flushWord();
                depth += 1;
                lastSigChar = '(';
                codeSpan += '(';
                i += 1;
                continue;
            }
            if (code === 41) {
                flushWord();
                depth -= 1;
                lastSigChar = ')';
                codeSpan += ')';
                i += 1;
                continue;
            }

            if (isWordOrDotCode(code)) {
                wordBuf += ch;
                lastSigChar = ch;
            } else {
                flushWord();
                if (!isSpaceCode(code)) {
                    lastSigChar = ch;
                }
            }
            codeSpan += ch;
            i += 1;
        }

        // If EOF is reached before depth === 0 (truncated diff hunk), codeSpan contains remaining span
        cursor = i;
        // Inspect ONLY the first argument (the effect callback), ignoring dependency arrays like `[signal]`
        const callbackSpan = firstArgEnd === -1
            ? codeSpan.slice(1)
            : codeSpan.slice(1, firstArgEnd);

        const fetchCallRe = /(?:^|[^.\w$])(?:\(\s*)*(?:(?:window|globalThis|self)\s*\.\s*)?fetch(?:\s*\))*\s*\(/g;
        let fetchMatch;
        while ((fetchMatch = fetchCallRe.exec(callbackSpan)) !== null) {
            const callOpenParen = fetchMatch.index + fetchMatch[0].length - 1;
            let pDepth = 1;
            let k = callOpenParen + 1;
            while (k < callbackSpan.length && pDepth > 0) {
                const kc = callbackSpan.charCodeAt(k);
                if (kc === 40) pDepth += 1;
                else if (kc === 41) pDepth -= 1;
                k += 1;
            }
            const callArgs = callbackSpan.slice(callOpenParen + 1, pDepth === 0 ? k - 1 : callbackSpan.length);
            if (!/\bsignal\b/.test(callArgs)) {
                return true;
            }
        }
    }

    return false;
}

/**
 * Inspects source code or unified diff text for hand-rolled infrastructure boilerplate
 * that should be replaced by `@krusch/toolkit` or `krusch_toolkit` Lego bricks.
 *
 * @param {string} [code='']
 * @param {string} [filePath='']
 * @returns {Array<{
 *   id: string,
 *   ruleKey: string,
 *   category: 'invariant',
 *   content: string,
 *   provenance: { file: string, citation: string }
 * }>}
 */
export function detectHandRolledBoilerplate(code = '', filePath = '') {
    if (typeof code !== 'string' || !code.trim()) {
        return [];
    }

    const boundedCode = sliceUtf16Safe(code, MAX_INSPECT_CHARS);
    const callerPath = typeof filePath === 'string' ? filePath.trim() : '';
    const parsed = extractAddedCodeLines(boundedCode, callerPath);
    if (!parsed.isDiff && callerPath && LEGO_GUARD_EXEMPT_PATH_RE.test(callerPath)) {
        return [];
    }

    const activeSegments = parsed.hunks
        .map((hunk) => {
            const effectivePath = hunk.filePath || callerPath;
            const isPython = inferIsPythonSource(hunk.survivingCode, effectivePath);
            const cleanAdded = stripCodeComments(hunk.addedCode, { isPython });
            const cleanSurviving = hunk.survivingCode === hunk.addedCode
                ? cleanAdded
                : stripCodeComments(hunk.survivingCode, { isPython });
            const maskedAdded = maskStringLiterals(cleanAdded, { isPython });
            const maskedSurviving = hunk.survivingCode === hunk.addedCode
                ? maskedAdded
                : maskStringLiterals(cleanSurviving, { isPython });
            const docMaskedAdded = isPython
                ? maskStringLiterals(cleanAdded, { isPython: true, keepQuotedStrings: true })
                : cleanAdded;
            const docMaskedSurviving = hunk.survivingCode === hunk.addedCode
                ? docMaskedAdded
                : (isPython
                    ? maskStringLiterals(cleanSurviving, { isPython: true, keepQuotedStrings: true })
                    : cleanSurviving);
            return {
                ...hunk,
                cleanAdded,
                cleanSurviving,
                maskedAdded,
                maskedSurviving,
                docMaskedAdded,
                docMaskedSurviving
            };
        })
        .filter((hunk) => {
            if (!hunk.cleanAdded || !hunk.cleanAdded.trim()) return false;
            const effectivePath = hunk.filePath || callerPath;
            if (effectivePath && LEGO_GUARD_EXEMPT_PATH_RE.test(effectivePath)) {
                return false;
            }
            return true;
        });

    if (activeSegments.length === 0) {
        return [];
    }

    const findings = [];
    for (const rule of BOILERPLATE_RULES) {
        for (const segment of activeSegments) {
            if (rule.matches(
                segment.cleanAdded,
                segment.cleanSurviving,
                segment.maskedAdded,
                segment.maskedSurviving,
                segment.docMaskedAdded,
                segment.docMaskedSurviving
            )) {
                const targetFile = segment.filePath || normalizeFilePath(callerPath) || rule.toolkitFile;
                const citation = segment.filePath || callerPath
                    ? `${targetFile} [${rule.toolkitAnchor}]`
                    : rule.toolkitAnchor;
                findings.push({
                    id: rule.id,
                    ruleKey: rule.ruleKey,
                    category: 'invariant',
                    content: rule.content,
                    provenance: {
                        file: targetFile,
                        citation
                    }
                });
                break;
            }
        }
        if (findings.length >= 2) {
            break;
        }
    }

    return findings;
}
