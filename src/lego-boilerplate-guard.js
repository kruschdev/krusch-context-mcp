/**
 * @file lego-boilerplate-guard.js
 * Deterministic static guard detecting hand-rolled infrastructure boilerplate
 * that should use canonical `@krusch/toolkit` or `krusch_toolkit` Lego bricks.
 */

import * as nodeModule from 'node:module';
import vm from 'node:vm';
import { sliceUtf16Safe } from './text-utils.js';

const stripTypeScriptTypesFn = typeof nodeModule.stripTypeScriptTypes === 'function'
    ? nodeModule.stripTypeScriptTypes
    : null;
const MAX_INSPECT_CHARS = 262_144;
const MAX_TS_TYPE_PROBE_CHARS = MAX_INSPECT_CHARS;
const MAX_CACHED_PROBE_CHARS = 2048;
const MAX_SYNTAX_CACHE_ENTRIES = 512;
const tsTypeSyntaxCache = new Map();
const jsExprSyntaxCache = new Map();

/**
 * Exempts root toolkit implementation directories (`lib/`, `lib-py/`), stack engines,
 * benchmarks, dependency trees, non-code docs/configs, and test suites from nudges,
 * while preserving coverage on downstream application folders like `src/lib/`.
 */
export const LEGO_GUARD_EXEMPT_PATH_RE = /(?:^(?:lib|lib-py)(?:[\\/]|$)|(?:^|[\\/])homelab[\\/](?:lib|lib-py)(?:[\\/]|$)|(?:^|[\\/])(?:krusch-stack|tests?|__tests__|benchmarks|node_modules)(?:[\\/]|$)|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|[\\/])test[_-]|\.(?:md|mdx|txt|rst|json|ya?ml|toml|lock|html|css|svg|sql|sh)$)/i;

const UNIFIED_DIFF_RE = /^(?:@@\s+-\d+|diff --git\s|\+\+\+\s+(?:[ab]\/|"?[ab]\/|\/dev\/null))/m;

const JS_REGEX_PREFIX_KEYWORDS = new Set([
    'return', 'throw', 'case', 'typeof', 'void', 'delete',
    'in', 'instanceof', 'yield', 'await', 'else', 'do'
]);

function isForOfSeparator(word, inForParen, wordPrevWasIdent, wordPrevWord, wordPrevSig, wordPrevWasPostfixBang) {
    if (word !== 'of' || !inForParen) return false;
    if (wordPrevWasPostfixBang) return true;
    if (wordPrevWasIdent) {
        return wordPrevWord !== 'const' && wordPrevWord !== 'let' && wordPrevWord !== 'var';
    }
    return wordPrevSig === ']' || wordPrevSig === '}' || wordPrevSig === ')';
}

const UNICODE_IDENT_CONT_RE = /[\p{ID_Continue}$]/u;
const UNICODE_IDENT_START_RE = /[\p{ID_Start}$_]/u;
const UNICODE_TRAILING_IDENT_RE = /(?:^|[^\p{ID_Continue}$])([\p{ID_Start}$_][\p{ID_Continue}$]*)$/u;

function isLineTerminatorCh(ch) {
    return ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029';
}

function isIdentContinueAt(str, idx) {
    if (!str || idx < 0 || idx >= str.length) return false;
    const code = str.charCodeAt(idx);
    if (code >= 0xDC00 && code <= 0xDFFF && idx > 0) {
        const prev = str.charCodeAt(idx - 1);
        if (prev >= 0xD800 && prev <= 0xDBFF) {
            return UNICODE_IDENT_CONT_RE.test(str.slice(idx - 1, idx + 1));
        }
    }
    if (code >= 0xD800 && code <= 0xDBFF && idx + 1 < str.length) {
        const next = str.charCodeAt(idx + 1);
        if (next >= 0xDC00 && next <= 0xDFFF) {
            return UNICODE_IDENT_CONT_RE.test(str.slice(idx, idx + 2));
        }
    }
    return UNICODE_IDENT_CONT_RE.test(str[idx]);
}

function isIdentStartAt(str, idx) {
    if (!str || idx < 0 || idx >= str.length) return false;
    const code = str.charCodeAt(idx);
    if (code >= 0xDC00 && code <= 0xDFFF && idx > 0) {
        const prev = str.charCodeAt(idx - 1);
        if (prev >= 0xD800 && prev <= 0xDBFF) {
            return UNICODE_IDENT_START_RE.test(str.slice(idx - 1, idx + 1));
        }
    }
    if (code >= 0xD800 && code <= 0xDBFF && idx + 1 < str.length) {
        const next = str.charCodeAt(idx + 1);
        if (next >= 0xDC00 && next <= 0xDFFF) {
            return UNICODE_IDENT_START_RE.test(str.slice(idx, idx + 2));
        }
    }
    return UNICODE_IDENT_START_RE.test(str[idx]);
}

function scanJsxNameEnd(str, startIdx, len = str.length, allowDotHyphen = true) {
    let idx = startIdx;
    while (idx < len) {
        const ch = str[idx];
        if (allowDotHyphen && (ch === '.' || ch === '-')) {
            idx += 1;
            continue;
        }
        if (!isIdentContinueAt(str, idx)) break;
        const code = str.charCodeAt(idx);
        const isPair =
            code >= 0xD800 && code <= 0xDBFF &&
            idx + 1 < len &&
            str.charCodeAt(idx + 1) >= 0xDC00 && str.charCodeAt(idx + 1) <= 0xDFFF;
        idx += isPair ? 2 : 1;
    }
    return idx;
}

function scanJsxAttrNameEnd(str, startIdx, len = str.length) {
    let idx = startIdx;
    while (idx < len) {
        const ch = str[idx];
        if (ch === '-' || ch === ':') {
            idx += 1;
            continue;
        }
        if (!isIdentContinueAt(str, idx)) break;
        const code = str.charCodeAt(idx);
        const isPair =
            code >= 0xD800 && code <= 0xDBFF &&
            idx + 1 < len &&
            str.charCodeAt(idx + 1) >= 0xDC00 && str.charCodeAt(idx + 1) <= 0xDFFF;
        idx += isPair ? 2 : 1;
    }
    return idx;
}

function buildBalancedDelimMap(src, allowJsx = false) {
    const closeByOpen = new Map();
    const stack = [];
    for (let i = 0; i < src.length; i += 1) {
        const ch = src[i];
        if (ch === '(' || ch === '[' || ch === '{') {
            stack.push(i);
        } else if (ch === ')' || ch === ']' || ch === '}') {
            if (stack.length > 0) {
                const topIdx = stack[stack.length - 1];
                const topCh = src[topIdx];
                if (
                    (ch === ')' && topCh === '(') ||
                    (ch === ']' && topCh === '[') ||
                    (ch === '}' && topCh === '{')
                ) {
                    stack.pop();
                    closeByOpen.set(topIdx, i);
                } else if (!allowJsx) {
                    stack.length = 0;
                }
            }
        }
    }
    return { closeByOpen, unclosedInfo: null };
}

function firstAtOrAfter(arr, targetIdx) {
    if (!arr || arr.length === 0) return -1;
    if (arr[arr.length - 1] < targetIdx) return -1;
    let lo = 0;
    let hi = arr.length - 1;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (arr[mid] < targetIdx) lo = mid + 1;
        else hi = mid;
    }
    return arr[lo];
}

function getUnclosedDelimInfo(src, delimInfo) {
    if (!delimInfo.unclosedInfo) {
        const n = src.length;
        const pBal = new Int32Array(n + 1);
        const bBal = new Int32Array(n + 1);
        const cBal = new Int32Array(n + 1);
        const pCloseByBal = new Map();
        const bCloseByBal = new Map();
        const cCloseByBal = new Map();
        const tripleCloseByBal = new Map();
        let p = 0;
        let b = 0;
        let c = 0;
        for (let j = 0; j < n; j += 1) {
            const ch = src[j];
            let closed = false;
            if (ch === '(') {
                p += 1;
            } else if (ch === ')') {
                p -= 1;
                closed = true;
                let arr = pCloseByBal.get(p);
                if (!arr) { arr = []; pCloseByBal.set(p, arr); }
                arr.push(j);
            } else if (ch === '[') {
                b += 1;
            } else if (ch === ']') {
                b -= 1;
                closed = true;
                let arr = bCloseByBal.get(b);
                if (!arr) { arr = []; bCloseByBal.set(b, arr); }
                arr.push(j);
            } else if (ch === '{') {
                c += 1;
            } else if (ch === '}') {
                c -= 1;
                closed = true;
                let arr = cCloseByBal.get(c);
                if (!arr) { arr = []; cCloseByBal.set(c, arr); }
                arr.push(j);
            }
            pBal[j + 1] = p;
            bBal[j + 1] = b;
            cBal[j + 1] = c;
            if (closed) {
                const key = `${p},${b},${c}`;
                let arr = tripleCloseByBal.get(key);
                if (!arr) { arr = []; tripleCloseByBal.set(key, arr); }
                arr.push(j);
            }
        }
        delimInfo.unclosedInfo = {
            pBal,
            bBal,
            cBal,
            pCloseByBal,
            bCloseByBal,
            cCloseByBal,
            tripleCloseByBal
        };
    }
    return delimInfo.unclosedInfo;
}

function maskRawJsxTextDelims(src, matchedBareJsxOpeners, matchedOpenByClose, jsxGenericArgsCache) {
    if (!src || !matchedBareJsxOpeners || matchedBareJsxOpeners.size === 0) return src;
    const len = src.length;
    const frames = [];
    const activeOpenExprDepth = new Map();
    let exprDepth = 0;
    let chars = null;
    let i = 0;

    const findFragmentOpenGt = (ltIdx) => {
        let k = ltIdx + 1;
        while (k < len && /\s/.test(src[k])) k += 1;
        return k < len && src[k] === '>' ? k : -1;
    };

    const pushOpenTag = (openLtIdx, tagName, afterNameIdx) => {
        let pos = afterNameIdx;
        if (pos < len && src[pos] === '<' && src[pos + 1] !== '<') {
            const closeTypeG = findJsxGenericArgsEnd(src, pos, jsxGenericArgsCache);
            if (closeTypeG > pos) pos = closeTypeG + 1;
        }
        frames.push({ kind: 'tag-attr', tagName, openLtIdx });
        return pos;
    };

    while (i < len) {
        const ch = src[i];
        const top = frames.length > 0 ? frames[frames.length - 1] : null;

        if (top && top.kind === 'tag-attr') {
            if (ch === '{') {
                frames.push({ kind: 'expr', braceDepth: 1 });
                exprDepth += 1;
                i += 1;
                continue;
            }
            if (ch === '/' && src[i + 1] === '>') {
                frames.pop();
                i += 2;
                continue;
            }
            if (ch === '>') {
                if (matchedBareJsxOpeners.has(top.openLtIdx)) {
                    top.kind = 'jsx';
                    activeOpenExprDepth.set(top.openLtIdx, exprDepth);
                } else {
                    frames.pop();
                }
                i += 1;
                continue;
            }
            if (ch === ';' || ch === '<') {
                frames.pop();
                continue;
            }
            i += 1;
            continue;
        }

        if (top && top.kind === 'jsx') {
            if (ch === '{') {
                frames.push({ kind: 'expr', braceDepth: 1 });
                exprDepth += 1;
                i += 1;
                continue;
            }
            if (ch === '(' || ch === ')' || ch === '[' || ch === ']' || ch === '}') {
                if (!chars) chars = src.split('');
                chars[i] = ' ';
                i += 1;
                continue;
            }
            if (ch === '<') {
                if (src[i + 1] === '/') {
                    const closeInfo = findSyntacticJsxCloseTagEnd(src, i);
                    if (closeInfo) {
                        const targetOpen = matchedOpenByClose ? matchedOpenByClose.get(i) : undefined;
                        if (targetOpen !== undefined && activeOpenExprDepth.get(targetOpen) === exprDepth) {
                            while (frames.length > 0 && frames[frames.length - 1].kind !== 'expr') {
                                const popped = frames.pop();
                                if (popped.kind === 'jsx') activeOpenExprDepth.delete(popped.openLtIdx);
                                if (popped.kind === 'jsx' && popped.openLtIdx === targetOpen) break;
                            }
                        }
                        i = closeInfo.cEnd + 1;
                        continue;
                    }
                } else if (src[i + 1] === '>' || /\s/.test(src[i + 1] || '')) {
                    const fragGt = findFragmentOpenGt(i);
                    if (fragGt > i) {
                        if (matchedBareJsxOpeners.has(i)) {
                            frames.push({ kind: 'jsx', tagName: '', openLtIdx: i });
                            activeOpenExprDepth.set(i, exprDepth);
                        }
                        i = fragGt + 1;
                        continue;
                    }
                } else if (isIdentStartAt(src, i + 1)) {
                    const code = src.charCodeAt(i + 1);
                    const step =
                        code >= 0xD800 && code <= 0xDBFF &&
                        i + 2 < len &&
                        src.charCodeAt(i + 2) >= 0xDC00 && src.charCodeAt(i + 2) <= 0xDFFF
                            ? 2
                            : 1;
                    const tEnd = scanJsxNameEnd(src, i + 1 + step, len, true);
                    const tagName = src.slice(i + 1, tEnd);
                    const chAfter = tEnd < len ? src[tEnd] : '';
                    if (
                        chAfter === '>' ||
                        (chAfter === '/' && src[tEnd + 1] === '>') ||
                        (chAfter === '<' && src[tEnd + 1] !== '<') ||
                        /\s/.test(chAfter)
                    ) {
                        i = pushOpenTag(i, tagName, tEnd);
                        continue;
                    }
                }
            }
            i += 1;
            continue;
        }

        if (top && top.kind === 'expr') {
            if (ch === '{') {
                top.braceDepth += 1;
                i += 1;
                continue;
            }
            if (ch === '}') {
                top.braceDepth -= 1;
                if (top.braceDepth === 0) {
                    frames.pop();
                    exprDepth -= 1;
                }
                i += 1;
                continue;
            }
        }

        if (ch === '<' && matchedBareJsxOpeners.has(i)) {
            const fragGt = findFragmentOpenGt(i);
            if (fragGt > i) {
                frames.push({ kind: 'jsx', tagName: '', openLtIdx: i });
                activeOpenExprDepth.set(i, exprDepth);
                i = fragGt + 1;
                continue;
            }
            if (isIdentStartAt(src, i + 1)) {
                const code = src.charCodeAt(i + 1);
                const step =
                    code >= 0xD800 && code <= 0xDBFF &&
                    i + 2 < len &&
                    src.charCodeAt(i + 2) >= 0xDC00 && src.charCodeAt(i + 2) <= 0xDFFF
                        ? 2
                        : 1;
                const tEnd = scanJsxNameEnd(src, i + 1 + step, len, true);
                const tagName = src.slice(i + 1, tEnd);
                i = pushOpenTag(i, tagName, tEnd);
                continue;
            }
        }

        i += 1;
    }

    return chars ? chars.join('') : src;
}

function hasOpenTagInRange(openPositionsByTag, tagName, minExclusive, maxExclusive) {
    if (!openPositionsByTag || !tagName) return false;
    const list = openPositionsByTag.get(tagName);
    if (!list || list.length === 0) return false;
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (list[mid] <= minExclusive) lo = mid + 1;
        else hi = mid;
    }
    return lo < list.length && list[lo] < maxExclusive;
}

const DEFINITE_JSX_PREFIX_KEYWORDS = new Set([
    'return', 'throw', 'case', 'else', 'do', 'typeof', 'delete', 'in', 'instanceof',
    'await', 'void', 'yield'
]);

function isDefiniteJsxOpener(src, ltIdx) {
    let pre = ltIdx - 1;
    while (pre >= 0 && /\s/.test(src[pre])) pre -= 1;
    if (pre < 0) return true;
    const ch = src[pre];
    if ('=([{,:?;&|*~^%'.includes(ch)) return true;
    if (ch === '>' && pre > 0) {
        if (src[pre - 1] === '=') return true;
        let fragLt = pre - 1;
        while (fragLt >= 0 && /\s/.test(src[fragLt])) fragLt -= 1;
        if (fragLt >= 0 && src[fragLt] === '<' && !(fragLt > 0 && src[fragLt - 1] === '<')) return true;
    }
    if (ch === '.' && pre >= 2 && src[pre - 1] === '.' && src[pre - 2] === '.') return true;
    if (ch === '+' || ch === '-') {
        return !(pre > 0 && src[pre - 1] === ch);
    }
    if (isIdentContinueAt(src, pre)) {
        let ws = pre;
        while (ws > 0 && isIdentContinueAt(src, ws - 1)) ws -= 1;
        let bp = ws - 1;
        while (bp >= 0 && /\s/.test(src[bp])) bp -= 1;
        const isSpreadDot = bp >= 2 && src[bp] === '.' && src[bp - 1] === '.' && src[bp - 2] === '.';
        if (bp >= 0 && ((src[bp] === '.' && !isSpreadDot) || src[bp] === '#')) {
            return false;
        }
        return DEFINITE_JSX_PREFIX_KEYWORDS.has(src.slice(ws, pre + 1));
    }
    return false;
}

function isPostfixBangAt(src, bangIdx) {
    let bp = bangIdx - 1;
    while (bp >= 0 && (src[bp] === '!' || /[^\S\r\n\u2028\u2029]/.test(src[bp]))) bp -= 1;
    if (bp < 0 || isLineTerminatorCh(src[bp])) return false;
    const bch = src[bp];
    if (bch === ')' || bch === ']' || bch === '"' || bch === "'" || bch === '`') return true;
    if (isIdentContinueAt(src, bp)) {
        let ws = bp;
        while (ws > 0 && isIdentContinueAt(src, ws - 1)) ws -= 1;
        let preW = ws - 1;
        while (preW >= 0 && /\s/.test(src[preW])) preW -= 1;
        const isSpreadDot = preW >= 2 && src[preW] === '.' && src[preW - 1] === '.' && src[preW - 2] === '.';
        if (preW >= 0 && ((src[preW] === '.' && !isSpreadDot) || src[preW] === '#')) {
            return true;
        }
        return !DEFINITE_JSX_PREFIX_KEYWORDS.has(src.slice(ws, bp + 1));
    }
    return false;
}

function isControlFlowCloseParen(src, closeParenIdx, openParenByClose) {
    if (!openParenByClose || closeParenIdx < 0 || src[closeParenIdx] !== ')') return false;
    const openIdx = openParenByClose.get(closeParenIdx);
    if (openIdx === undefined) return false;
    let end = openIdx - 1;
    while (end >= 0 && /\s/.test(src[end])) end -= 1;
    if (end < 0 || !isIdentContinueAt(src, end)) return false;
    let start = end;
    while (start > 0 && isIdentContinueAt(src, start - 1)) start -= 1;
    let bp = start - 1;
    while (bp >= 0 && /\s/.test(src[bp])) bp -= 1;
    const isSpreadDot = bp >= 2 && src[bp] === '.' && src[bp - 1] === '.' && src[bp - 2] === '.';
    if (bp >= 0 && ((src[bp] === '.' && !isSpreadDot) || src[bp] === '#')) {
        return false;
    }
    const word = src.slice(start, end + 1);
    if (word === 'if' || word === 'while' || word === 'for' || word === 'with') {
        return true;
    }
    if (word === 'await' && bp >= 0 && isIdentContinueAt(src, bp)) {
        let pStart = bp;
        while (pStart > 0 && isIdentContinueAt(src, pStart - 1)) pStart -= 1;
        let pBefore = pStart - 1;
        while (pBefore >= 0 && /\s/.test(src[pBefore])) pBefore -= 1;
        const pSpreadDot = pBefore >= 2 && src[pBefore] === '.' && src[pBefore - 1] === '.' && src[pBefore - 2] === '.';
        if (pBefore >= 0 && ((src[pBefore] === '.' && !pSpreadDot) || src[pBefore] === '#')) {
            return false;
        }
        return src.slice(pStart, bp + 1) === 'for';
    }
    return false;
}

function canStartJsxInJsCode(src, ltIdx, openParenByClose = null) {
    if (isDefiniteJsxOpener(src, ltIdx)) return true;
    let pre = ltIdx - 1;
    let sawLineBreak = false;
    while (pre >= 0 && /\s/.test(src[pre])) {
        if (isLineTerminatorCh(src[pre])) sawLineBreak = true;
        pre -= 1;
    }
    if (pre < 0 || sawLineBreak) return true;
    const ch = src[pre];
    if (ch === '}' || ch === '>') return true;
    if (ch === ')' && openParenByClose && isControlFlowCloseParen(src, pre, openParenByClose)) return true;
    if (ch === '!') {
        return !isPostfixBangAt(src, pre);
    }
    return false;
}

const NON_CALLEE_STANDALONE_KWS = new Set([
    'true', 'false', 'null', 'break', 'continue', 'debugger', 'default', 'export'
]);

function isMultilineTsGenericCall(src, ltIdx, closeGtIdx, openParenByClose = null) {
    if (closeGtIdx <= ltIdx || isDefiniteJsxOpener(src, ltIdx)) return false;
    let pre = ltIdx - 1;
    while (pre >= 0 && /\s/.test(src[pre])) pre -= 1;
    if (pre < 0) return false;
    const pch = src[pre];
    let hasCalleeBefore = false;
    if (pch === ')') {
        hasCalleeBefore = !(openParenByClose && isControlFlowCloseParen(src, pre, openParenByClose));
    } else if (pch === ']') {
        hasCalleeBefore = true;
    } else if (pch === '!') {
        hasCalleeBefore = isPostfixBangAt(src, pre);
    } else if (pch === '.' && pre > 0 && src[pre - 1] === '?' && !(pre >= 2 && src[pre - 2] === '?')) {
        hasCalleeBefore = true;
    } else if (isIdentContinueAt(src, pre)) {
        let ws = pre;
        while (ws > 0 && isIdentContinueAt(src, ws - 1)) ws -= 1;
        if (isIdentStartAt(src, ws)) {
            const word = src.slice(ws, pre + 1);
            let bp = ws - 1;
            let sawLineBreakBeforeWord = false;
            while (bp >= 0 && /\s/.test(src[bp])) {
                if (isLineTerminatorCh(src[bp])) sawLineBreakBeforeWord = true;
                bp -= 1;
            }
            const isSpreadDot = bp >= 2 && src[bp] === '.' && src[bp - 1] === '.' && src[bp - 2] === '.';
            const isMemberProp = bp >= 0 && ((src[bp] === '.' && !isSpreadDot) || src[bp] === '#');
            if (isMemberProp) {
                hasCalleeBefore = true;
            } else if (!NON_CALLEE_STANDALONE_KWS.has(word)) {
                let isNonCalleeDecl = false;
                if (bp >= 0 && isIdentContinueAt(src, bp)) {
                    let pStart = bp;
                    while (pStart > 0 && isIdentContinueAt(src, pStart - 1)) pStart -= 1;
                    let pBefore = pStart - 1;
                    let sawLineBreakBeforePrev = false;
                    while (pBefore >= 0 && /\s/.test(src[pBefore])) {
                        if (isLineTerminatorCh(src[pBefore])) sawLineBreakBeforePrev = true;
                        pBefore -= 1;
                    }
                    const pSpreadDot = pBefore >= 2 && src[pBefore] === '.' && src[pBefore - 1] === '.' && src[pBefore - 2] === '.';
                    const pIsMember = pBefore >= 0 && ((src[pBefore] === '.' && !pSpreadDot) || src[pBefore] === '#');
                    if (!pIsMember) {
                        const prevWord = src.slice(pStart, bp + 1);
                        if (prevWord === 'break' || prevWord === 'continue') {
                            isNonCalleeDecl = !sawLineBreakBeforeWord;
                        } else if (prevWord === 'let' || prevWord === 'var') {
                            let prevIsStmtMod = false;
                            if (pBefore >= 0 && isIdentContinueAt(src, pBefore)) {
                                let eStart = pBefore;
                                while (eStart > 0 && isIdentContinueAt(src, eStart - 1)) eStart -= 1;
                                let eBefore = eStart - 1;
                                while (eBefore >= 0 && /\s/.test(src[eBefore])) eBefore -= 1;
                                const eSpreadDot = eBefore >= 2 && src[eBefore] === '.' && src[eBefore - 1] === '.' && src[eBefore - 2] === '.';
                                const eIsMember = eBefore >= 0 && ((src[eBefore] === '.' && !eSpreadDot) || src[eBefore] === '#');
                                if (!eIsMember) {
                                    const eWord = src.slice(eStart, pBefore + 1);
                                    prevIsStmtMod =
                                        eWord === 'export' ||
                                        eWord === 'declare' ||
                                        (prevWord === 'var' && (eWord === 'else' || eWord === 'do'));
                                }
                            }
                            isNonCalleeDecl = !sawLineBreakBeforeWord || pBefore < 0 || sawLineBreakBeforePrev || ';{}:()'.includes(src[pBefore]) || prevIsStmtMod;
                        }
                    }
                }
                hasCalleeBefore = !isNonCalleeDecl;
            }
        }
    }
    if (!hasCalleeBefore) return false;
    let afterGt = closeGtIdx + 1;
    let sawLineBreakAfterGt = false;
    while (afterGt < src.length && /\s/.test(src[afterGt])) {
        if (isLineTerminatorCh(src[afterGt])) sawLineBreakAfterGt = true;
        afterGt += 1;
    }
    const nch = afterGt < src.length ? src[afterGt] : '';
    if (nch === '' || ';,)]}:(`?'.includes(nch)) return true;
    if (nch === '.' && isIdentStartAt(src, afterGt + 1)) return true;
    if (
        (nch === '&' && src[afterGt + 1] === '&') ||
        (nch === '|' && src[afterGt + 1] === '|') ||
        (nch === '=' && src[afterGt + 1] === '=') ||
        (nch === '!' && src[afterGt + 1] === '=')
    ) {
        return true;
    }
    if (nch === 'a' && /^as(?![\p{ID_Continue}$])/u.test(src.slice(afterGt, afterGt + 4))) return true;
    if (nch === 's' && /^satisfies(?![\p{ID_Continue}$])/u.test(src.slice(afterGt, afterGt + 11))) return true;
    if (nch === 'i' && /^(?:in|instanceof)(?![\p{ID_Continue}$])/u.test(src.slice(afterGt, afterGt + 12))) return true;
    if (sawLineBreakAfterGt && nch !== '<' && nch !== '{') return true;
    return false;
}

function isEscapedAt(str, idx) {
    let bsCount = 0;
    let k = idx - 1;
    while (k >= 0 && str[k] === '\\') {
        bsCount += 1;
        k -= 1;
    }
    return (bsCount & 1) === 1;
}

function createJsRegexScanCache() {
    return { charClassResultByPos: new Map() };
}

function endsWithJsxCloseTag(str, startIdx, endIdx) {
    if (endIdx < startIdx + 2 || str[endIdx] !== '>') return false;
    let k = endIdx - 1;
    while (k >= startIdx && /\s/.test(str[k])) k -= 1;
    const nameEnd = k;
    while (k >= startIdx && (str[k] === '.' || str[k] === '-' || isIdentContinueAt(str, k))) k -= 1;
    if (k < startIdx + 1 || str[k] !== '/' || str[k - 1] !== '<') return false;
    if (nameEnd === k) return true; // `</>`
    return isIdentStartAt(str, k + 1);
}

function isTsGenericFunctionTypeParamList(src, openLtIdx, closeGtIdx, delimInfo) {
    if (openLtIdx < 0 || closeGtIdx <= openLtIdx + 1 || src[openLtIdx] !== '<' || src[closeGtIdx] !== '>') {
        return false;
    }
    if (!isIdentStartAt(src, openLtIdx + 1)) return false;
    const len = src.length;
    const code = src.charCodeAt(openLtIdx + 1);
    const step =
        code >= 0xD800 && code <= 0xDBFF &&
        openLtIdx + 2 < len &&
        src.charCodeAt(openLtIdx + 2) >= 0xDC00 && src.charCodeAt(openLtIdx + 2) <= 0xDFFF
            ? 2
            : 1;
    const nameEnd = scanJsxNameEnd(src, openLtIdx + 1 + step, closeGtIdx, false);
    let inner = nameEnd;
    while (inner < closeGtIdx && /\s/.test(src[inner])) inner += 1;
    if (inner < closeGtIdx) {
        if (inner === nameEnd) return false;
        const ch = src[inner];
        if (ch === '=') {
            // `<T = Default>` is impossible in JSX (no attribute name before `=`)
        } else if (src.startsWith('extends', inner) && !isIdentContinueAt(src, inner + 7)) {
            let afterExt = inner + 7;
            while (afterExt < closeGtIdx && /\s/.test(src[afterExt])) afterExt += 1;
            if (afterExt >= closeGtIdx || src[afterExt] === '=') return false;
        } else {
            return false;
        }
    }
    let afterGt = closeGtIdx + 1;
    while (afterGt < len && /\s/.test(src[afterGt])) afterGt += 1;
    if (afterGt >= len || src[afterGt] !== '(') return false;
    const paramCloseIdx = delimInfo ? delimInfo.closeByOpen.get(afterGt) : undefined;
    if (paramCloseIdx === undefined || paramCloseIdx <= afterGt) return false;
    let afterParen = paramCloseIdx + 1;
    while (afterParen < len && /\s/.test(src[afterParen])) afterParen += 1;
    if (afterParen + 1 < len && src[afterParen] === '=' && src[afterParen + 1] === '>') {
        return true;
    }
    if (afterParen < len && src[afterParen] === ':') {
        let k = afterParen + 1;
        const limit = Math.min(len, k + 256);
        let pDepth = 0;
        let bDepth = 0;
        let cDepth = 0;
        let aDepth = 0;
        while (k < limit) {
            const c = src[k];
            if (pDepth === 0 && bDepth === 0 && cDepth === 0 && aDepth === 0) {
                if (c === '=' && src[k + 1] === '>') return true;
                if (c === ';') return false;
                if (c === '<' && src[k + 1] === '/') return false;
            }
            if (c === '(') pDepth += 1;
            else if (c === ')') { if (pDepth === 0) return false; pDepth -= 1; }
            else if (c === '[') bDepth += 1;
            else if (c === ']') { if (bDepth === 0) return false; bDepth -= 1; }
            else if (c === '{') cDepth += 1;
            else if (c === '}') { if (cDepth === 0) return false; cDepth -= 1; }
            else if (c === '<') aDepth += 1;
            else if (c === '>' && !(k > 0 && src[k - 1] === '=')) { if (aDepth > 0) aDepth -= 1; }
            k += 1;
        }
    }
    return false;
}

function findSyntacticJsxCloseTagEnd(str, ltIdx) {
    if (ltIdx < 0 || ltIdx + 2 >= str.length || str[ltIdx] !== '<' || str[ltIdx + 1] !== '/') {
        return null;
    }
    const len = str.length;
    if (str[ltIdx + 2] === '>') {
        return { cEnd: ltIdx + 2, tagName: '' };
    }
    if (!isIdentStartAt(str, ltIdx + 2)) {
        let gtPos = ltIdx + 2;
        while (gtPos < len && /\s/.test(str[gtPos])) gtPos += 1;
        if (gtPos < len && str[gtPos] === '>') {
            return { cEnd: gtPos, tagName: '' };
        }
        return null;
    }
    const cCode = str.charCodeAt(ltIdx + 2);
    const cStep =
        cCode >= 0xD800 && cCode <= 0xDBFF &&
        ltIdx + 3 < len &&
        str.charCodeAt(ltIdx + 3) >= 0xDC00 && str.charCodeAt(ltIdx + 3) <= 0xDFFF
            ? 2
            : 1;
    const nameEnd = scanJsxNameEnd(str, ltIdx + 2 + cStep, len, true);
    let gtPos = nameEnd;
    while (gtPos < len && /\s/.test(str[gtPos])) gtPos += 1;
    if (gtPos < len && str[gtPos] === '>') {
        return { cEnd: gtPos, tagName: str.slice(ltIdx + 2, nameEnd) };
    }
    return null;
}

function buildFlagsOnlyOpenTagIndex(src) {
    const openPositionsByTag = new Map();
    const openPosRe = /<([\p{ID_Start}$_][\p{ID_Continue}$.-]*)(?=[\s><\/])/gu;
    let opm;
    while ((opm = openPosRe.exec(src)) !== null) {
        const tName = opm[1];
        if (/^[dgimsuvy]+$/.test(tName)) {
            let list = openPositionsByTag.get(tName);
            if (!list) {
                list = [];
                openPositionsByTag.set(tName, list);
            }
            list.push(opm.index);
        }
    }
    return openPositionsByTag;
}

const JSX_FORBIDDEN_BARE_ATTR_KWS = new Set([
    'in', 'instanceof', 'typeof', 'void', 'delete', 'await', 'new', 'yield',
    'function', 'class'
]);

function hasValidJsxAttrAt(src, attrStart, len, openerIdx, matchedBareJsxOpeners, allowTsGenerics = false) {
    let pos = attrStart;
    let attrCount = 0;
    while (pos < len && isIdentStartAt(src, pos)) {
        const code = src.charCodeAt(pos);
        const step =
            code >= 0xD800 && code <= 0xDBFF &&
            pos + 1 < len &&
            src.charCodeAt(pos + 1) >= 0xDC00 && src.charCodeAt(pos + 1) <= 0xDFFF
                ? 2
                : 1;
        const attrEnd = scanJsxAttrNameEnd(src, pos + step, len);
        const attrWord = src.slice(pos, attrEnd);
        let afterAttr = attrEnd;
        while (afterAttr < len && /\s/.test(src[afterAttr])) afterAttr += 1;
        const aaCh = afterAttr < len ? src[afterAttr] : '';
        const isAttrEq = aaCh === '=' && src[afterAttr + 1] !== '=' && src[afterAttr + 1] !== '>';
        const isForbiddenBareKw =
            JSX_FORBIDDEN_BARE_ATTR_KWS.has(attrWord) ||
            (allowTsGenerics && (attrWord === 'as' || attrWord === 'satisfies'));
        if (isForbiddenBareKw) {
            return isAttrEq;
        }
        attrCount += 1;
        if (isAttrEq || (aaCh === '/' && src[afterAttr + 1] === '>') || aaCh === '{') {
            return true;
        }
        if (aaCh === '>') {
            return attrCount >= 2 || Boolean(matchedBareJsxOpeners && matchedBareJsxOpeners.has(openerIdx));
        }
        if (afterAttr > attrEnd && isIdentStartAt(src, afterAttr)) {
            pos = afterAttr;
            continue;
        }
        return false;
    }
    return false;
}

function createCloseTagRegexSuffixCache() {
    return new Map();
}

function createJsxGenericArgsCache(delimInfo = null) {
    return { map: new Map(), delimInfo };
}

function findJsxGenericArgsEnd(src, openLtIdx, cache = null) {
    if (openLtIdx < 0 || openLtIdx >= src.length || src[openLtIdx] !== '<') return -1;
    const map = cache instanceof Map ? cache : (cache ? cache.map : null);
    if (map && map.has(openLtIdx)) return map.get(openLtIdx);
    let delimInfo = cache && !(cache instanceof Map) ? cache.delimInfo : null;
    if (!delimInfo) {
        delimInfo = buildBalancedDelimMap(src);
        if (cache && !(cache instanceof Map)) cache.delimInfo = delimInfo;
    }
    const len = src.length;
    let aDepth = 1;
    const stack = [openLtIdx];
    const failAll = () => {
        if (map) {
            for (const pos of stack) map.set(pos, -1);
        }
        return -1;
    };
    let i = openLtIdx + 1;
    while (i < len && aDepth > 0) {
        const ch = src[i];
        if (ch === '=' && src[i + 1] === '>') {
            i += 2;
            continue;
        }
        if (ch === '(' || ch === '[' || ch === '{') {
            const closePos = delimInfo.closeByOpen.get(i);
            if (closePos === undefined) return failAll();
            i = closePos + 1;
            continue;
        }
        if (ch === ')' || ch === ']' || ch === '}') {
            return failAll();
        }
        if (ch === ';') return failAll();
        if (ch === '<') {
            if (src[i + 1] === '<') return failAll();
            if (map && map.has(i)) {
                const cached = map.get(i);
                if (cached === -1) return failAll();
                i = cached + 1;
                continue;
            }
            aDepth += 1;
            stack.push(i);
        } else if (ch === '>') {
            aDepth -= 1;
            const popped = stack.pop();
            if (map && popped !== undefined) map.set(popped, i);
            if (aDepth === 0) return i;
        }
        i += 1;
    }
    return failAll();
}

const JS_SEMI_STMT_HEAD_RE = /^(?:const|let|var|return|throw|if|for|while|do|try|switch|with|function|class|export|import|await|async|yield|delete|typeof|void|debugger|break|continue|new)\b/;

function matchClosingTagJsRegexEnd(src, openLtIdx, cEnd, allowTsGenerics, scanCache, suffixCache, opts = {}) {
    const regexEnd = tryScanJsRegex(src, openLtIdx + 1, scanCache);
    if (regexEnd <= cEnd) return -1;
    const {
        openPositionsByTag = null,
        delimInfo = null,
        openStacks = null,
        curCloseTagName = '',
        hasOpenTag = false
    } = opts;
    let entry = suffixCache.get(regexEnd);
    if (!entry) {
        let closeSlash = regexEnd - 1;
        while (closeSlash >= 0 && src[closeSlash] !== '/') closeSlash -= 1;
        let afterRegex = regexEnd;
        while (afterRegex < src.length && /[^\S\r\n\u2028\u2029]/.test(src[afterRegex])) {
            afterRegex += 1;
        }
        const afterCh = afterRegex < src.length ? src[afterRegex] : '';
        const afterNext = afterRegex + 1 < src.length ? src[afterRegex + 1] : '';
        const afterNext2 = afterRegex + 2 < src.length ? src[afterRegex + 2] : '';
        const afterNext3 = afterRegex + 3 < src.length ? src[afterRegex + 3] : '';
        let slashContinuesExpr = false;
        if (afterCh === '/' && afterNext !== '/' && afterNext !== '*') {
            let divOp = afterRegex + 1;
            while (divOp < src.length && /\s/.test(src[divOp])) divOp += 1;
            const divOpCh = divOp < src.length ? src[divOp] : '';
            slashContinuesExpr =
                divOpCh !== '' &&
                !',;)]}:'.includes(divOpCh) &&
                (divOpCh !== '.' || /[0-9]/.test(src[divOp + 1] || ''));
        }
        let opContinuesExpr = false;
        if (',;)]}[:'.includes(afterCh)) {
            opContinuesExpr = true;
        } else if (afterCh === '.') {
            opContinuesExpr = !/[0-9.]/.test(afterNext);
        } else if (afterCh === '=') {
            opContinuesExpr = afterNext === '=';
        } else if (afterCh === '!') {
            if (afterNext === '=') {
                opContinuesExpr = true;
            } else if (allowTsGenerics) {
                let ab = afterRegex + 1;
                while (ab < src.length && /[^\S\r\n\u2028\u2029]/.test(src[ab])) ab += 1;
                const abCh = ab < src.length ? src[ab] : '';
                opContinuesExpr =
                    abCh === '' ||
                    isLineTerminatorCh(abCh) ||
                    (!isIdentStartAt(src, ab) && !'0123456789\'"`([{/~'.includes(abCh));
            }
        } else if (afterCh === '+' || afterCh === '-') {
            opContinuesExpr = afterNext !== '=' && afterNext !== afterCh;
        } else if (afterCh === '*' || afterCh === '&' || afterCh === '|') {
            opContinuesExpr = afterNext !== '=' && !(afterNext === afterCh && afterNext2 === '=');
        } else if (afterCh === '%' || afterCh === '^') {
            opContinuesExpr = afterNext !== '=';
        } else if (afterCh === '?') {
            opContinuesExpr = !(afterNext === '?' && afterNext2 === '=');
        } else if (afterCh === '<') {
            opContinuesExpr = !(afterNext === '<' && afterNext2 === '=');
        } else if (afterCh === '>') {
            opContinuesExpr = !(afterNext === '>' && (afterNext2 === '=' || (afterNext2 === '>' && afterNext3 === '=')));
        }
        const kwContinuesExpr =
            (afterCh === 'i' && /^(?:in|instanceof)(?![\p{ID_Continue}$])/u.test(src.slice(afterRegex, afterRegex + 12))) ||
            (allowTsGenerics && afterCh === 'a' && /^as(?![\p{ID_Continue}$])/u.test(src.slice(afterRegex, afterRegex + 4))) ||
            (allowTsGenerics && afterCh === 's' && /^satisfies(?![\p{ID_Continue}$])/u.test(src.slice(afterRegex, afterRegex + 11)));
        const regexContinuesExpr =
            afterCh === '' ||
            isLineTerminatorCh(afterCh) ||
            opContinuesExpr ||
            slashContinuesExpr ||
            kwContinuesExpr;
        let isCloseSlashJsxCloseTag = false;
        let closeTagName = '';
        let closeTagIsFlagsOnly = false;
        if (closeSlash > 0 && src[closeSlash - 1] === '<' && !isEscapedAt(src, closeSlash - 1)) {
            let gtPos = closeSlash + 1;
            if (isIdentStartAt(src, gtPos)) {
                const tEnd = scanJsxNameEnd(src, gtPos, src.length, true);
                gtPos = tEnd;
                while (gtPos < src.length && /\s/.test(src[gtPos])) gtPos += 1;
                if (gtPos < src.length && src[gtPos] === '>') {
                    closeTagName = src.slice(closeSlash + 1, tEnd);
                    closeTagIsFlagsOnly = /^[dgimsuvy]+$/.test(closeTagName);
                    if (!closeTagIsFlagsOnly) {
                        isCloseSlashJsxCloseTag = true;
                    }
                }
            } else if (!(closeSlash >= 2 && src[closeSlash - 2] === '<')) {
                while (gtPos < src.length && /\s/.test(src[gtPos])) gtPos += 1;
                if (gtPos < src.length && src[gtPos] === '>') {
                    isCloseSlashJsxCloseTag = true;
                }
            }
        }
        let selfClosePrevLt = -1;
        let selfClosePreLt = -1;
        let selfCloseValidTag = false;
        if (src[closeSlash + 1] === '>') {
            selfClosePrevLt = src.lastIndexOf('<', closeSlash - 1);
            selfCloseValidTag = selfClosePrevLt >= 0 && isIdentStartAt(src, selfClosePrevLt + 1);
            let preLt = selfClosePrevLt - 1;
            while (preLt >= 0 && /\s/.test(src[preLt])) preLt -= 1;
            selfClosePreLt = preLt;
        }
        entry = {
            regexEnd,
            closeSlash,
            afterCh,
            regexContinuesExpr,
            isCloseSlashJsxCloseTag,
            closeTagName,
            closeTagIsFlagsOnly,
            selfClosePrevLt,
            selfClosePreLt,
            selfCloseValidTag,
            semiScanFloor: closeSlash,
            lastSemiWithStmtPos: -1,
            lastSemiWithNonWsPos: -1,
            sawStmtTokenAfter: false,
            sawNonWsAfter: false,
            nextNonWsIdx: -1
        };
        suffixCache.set(regexEnd, entry);
    }
    if (entry.closeSlash <= cEnd || !entry.regexContinuesExpr || entry.isCloseSlashJsxCloseTag) {
        return -1;
    }
    if (entry.closeTagIsFlagsOnly) {
        const openStackLen = openStacks ? (openStacks.get(entry.closeTagName)?.length || 0) : 0;
        const remainingOpenForCloseTag = openStackLen - (entry.closeTagName === curCloseTagName ? 1 : 0);
        if (remainingOpenForCloseTag > 0 || hasOpenTagInRange(openPositionsByTag, entry.closeTagName, cEnd, entry.closeSlash)) {
            return -1;
        }
    }
    let afterGt = cEnd + 1;
    while (afterGt < entry.closeSlash && /\s/.test(src[afterGt])) afterGt += 1;
    const afterGtCh = afterGt < entry.closeSlash ? src[afterGt] : '';
    if (hasOpenTag) {
        while (entry.semiScanFloor > cEnd + 1) {
            entry.semiScanFloor -= 1;
            const k = entry.semiScanFloor;
            const ch = src[k];
            if (ch === ';') {
                if (entry.sawNonWsAfter && entry.lastSemiWithNonWsPos < 0) {
                    entry.lastSemiWithNonWsPos = k;
                }
                let hasStmt = entry.sawStmtTokenAfter;
                if (!hasStmt && entry.sawNonWsAfter && entry.nextNonWsIdx >= 0 && entry.nextNonWsIdx < entry.closeSlash) {
                    hasStmt = JS_SEMI_STMT_HEAD_RE.test(src.slice(entry.nextNonWsIdx, Math.min(entry.closeSlash, entry.nextNonWsIdx + 12)));
                }
                if (hasStmt && entry.lastSemiWithStmtPos < 0) {
                    entry.lastSemiWithStmtPos = k;
                }
                entry.sawStmtTokenAfter = true;
                entry.sawNonWsAfter = true;
                entry.nextNonWsIdx = k;
            } else if (!/\s/.test(ch)) {
                if (ch === '=' && !(k > 0 && '?!<>='.includes(src[k - 1])) && src[k + 1] !== '=' && src[k + 1] !== '>') {
                    entry.sawStmtTokenAfter = true;
                } else if (delimInfo && (ch === '(' || ch === '[' || ch === '{')) {
                    const cp = delimInfo.closeByOpen.get(k);
                    if (cp === undefined || cp > entry.closeSlash) {
                        entry.sawStmtTokenAfter = true;
                    }
                }
                entry.sawNonWsAfter = true;
                entry.nextNonWsIdx = k;
            }
        }
        if (entry.lastSemiWithStmtPos > cEnd) {
            return -1;
        }
        if ('+-!['.includes(entry.afterCh) && entry.lastSemiWithNonWsPos > cEnd) {
            return -1;
        }
        if (afterGtCh === ';' && entry.afterCh === '/') {
            return -1;
        }
    }
    if (entry.selfCloseValidTag && entry.selfClosePrevLt > cEnd) {
        if (entry.selfClosePreLt <= cEnd) return -1;
        if (')]}>?,:&|+-;='.includes(afterGtCh) && '([{:?,=&|+-*!~^;'.includes(src[entry.selfClosePreLt])) {
            return -1;
        }
    }
    return entry.regexEnd;
}

function isDecimalLiteralDot(masked, floor, dotIdx) {
    if (dotIdx - 1 < floor || masked[dotIdx] !== '.') return false;
    const beforeDot = masked[dotIdx - 1];
    if (beforeDot < '0' || beforeDot > '9') return false;
    let k = dotIdx - 1;
    while (k >= floor && (masked[k] === '_' || (masked[k] >= '0' && masked[k] <= '9'))) {
        k -= 1;
    }
    const first = masked[k + 1];
    if (first < '0' || first > '9') return false;
    if (k < floor) return true;
    return masked[k] !== '.' && !isIdentContinueAt(masked, k);
}

function findPrevLineStart(str, floor, fromIdx) {
    let k = Math.min(fromIdx, str.length - 1);
    while (k >= floor) {
        if (isLineTerminatorCh(str[k])) return k + 1;
        k -= 1;
    }
    return floor;
}

function inferIsPythonSource(code = '', filePath = '') {
    const fp = String(filePath || '').trim();
    if (/\.pyw?$/i.test(fp)) return true;
    if (/\.[cm]?[jt]sx?$/i.test(fp)) return false;
    return /^[^\S\r\n\u2028\u2029]*(?:from\s+[a-zA-Z_][\w.]*\s+import\s+|import\s+fastapi\b|(?:async\s+)?def\s+[a-zA-Z_]\w*\s*\(|@[a-zA-Z_]\w*\.(?:get|post|put|delete|patch)\s*\()/m.test(
        String(code || '')
    );
}

function tryScanJsRegex(text, startIdx, scanCache = null) {
    const len = text.length;
    let j = startIdx + 1;
    let visitedCcStarts = null;
    const finish = (res) => {
        if (scanCache && visitedCcStarts) {
            for (let k = 0; k < visitedCcStarts.length; k += 1) {
                scanCache.charClassResultByPos.set(visitedCcStarts[k], res);
            }
        }
        return res;
    };
    while (j < len) {
        const c = text[j];
        if (isLineTerminatorCh(c)) return finish(-1);
        if (c === '\\') {
            if (j + 1 >= len || isLineTerminatorCh(text[j + 1])) return finish(-1);
            j += 2;
            continue;
        }
        if (c === '[') {
            if (scanCache) {
                const cached = scanCache.charClassResultByPos.get(j);
                if (cached !== undefined) return finish(cached);
                if (!visitedCcStarts) visitedCcStarts = [];
                visitedCcStarts.push(j);
            }
            j += 1;
            let closed = false;
            while (j < len) {
                const cc = text[j];
                if (isLineTerminatorCh(cc)) {
                    return finish(-1);
                }
                if (cc === '\\') {
                    if (j + 1 >= len || isLineTerminatorCh(text[j + 1])) {
                        return finish(-1);
                    }
                    j += 2;
                    continue;
                }
                if (cc === ']') {
                    closed = true;
                    j += 1;
                    break;
                }
                if (cc === '[' && scanCache) {
                    visitedCcStarts.push(j);
                }
                j += 1;
            }
            if (!closed) return finish(-1);
            continue;
        }
        if (c === '/') {
            j += 1;
            while (j < len && /[dgimsuvy]/.test(text[j])) j += 1;
            return finish(j);
        }
        j += 1;
    }
    return finish(-1);
}

function stripCodeComments(source = '', { isPython = false, allowTsPostfixBang = true, allowJsx = false } = {}) {
    const text = String(source || '');
    if (!text) return '';
    let out = '';
    const len = text.length;
    let i = 0;
    let lastSigChar = '';
    let lastSigWasIdent = false;
    let lastSigWasPostfixBang = false;
    let sawNewlineSinceSig = false;
    let lastCloseParenWasControl = false;
    const parenStack = [];
    let lastWord = '';
    let prevNonWsWord = '';
    let wordBuf = '';
    let wordPrevSig = '';
    let wordPrevWasIdent = false;
    let wordPrevWord = '';
    let wordPrevWasPostfixBang = false;
    let lastWordPrevSig = '';
    let lastWordPrevWasIdent = false;
    let lastWordWasForOf = false;
    const regexScanCache = createJsRegexScanCache();

    const templateBraceStack = [];

    const isAtForTopLevel = () => {
        if (parenStack.length === 0) return false;
        const top = parenStack[parenStack.length - 1];
        return top.kind === 'for' && top.braceDepth === 0 && top.bracketDepth === 0;
    };

    const flushWord = () => {
        if (wordBuf) {
            const inForParen = isAtForTopLevel();
            const wasForOf = isForOfSeparator(wordBuf, inForParen, wordPrevWasIdent, wordPrevWord, wordPrevSig, wordPrevWasPostfixBang);
            if (wasForOf || (inForParen && wordBuf === 'in' && wordPrevSig !== '.' && wordPrevSig !== '#')) {
                parenStack[parenStack.length - 1].kind = 'for-rhs';
            }
            prevNonWsWord = lastWord;
            lastWord = wordBuf;
            lastWordPrevSig = wordPrevSig;
            lastWordPrevWasIdent = wordPrevWasIdent;
            lastWordWasForOf = wasForOf;
            wordBuf = '';
            wordPrevSig = '';
            wordPrevWasIdent = false;
            wordPrevWord = '';
            wordPrevWasPostfixBang = false;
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
                if (parenStack.length > 0) parenStack[parenStack.length - 1].braceDepth += 1;
                lastSigChar = '{';
                lastSigWasIdent = false;
                lastSigWasPostfixBang = false;
                sawNewlineSinceSig = false;
                lastCloseParenWasControl = false;
                lastWord = '';
                prevNonWsWord = '';
                lastWordWasForOf = false;
                return;
            }
            if (text[i] === '`') {
                out += '`';
                i += 1;
                lastSigChar = '`';
                lastSigWasIdent = false;
                lastSigWasPostfixBang = false;
                sawNewlineSinceSig = false;
                lastCloseParenWasControl = false;
                lastWord = '';
                prevNonWsWord = '';
                lastWordWasForOf = false;
                return;
            }
            out += text[i];
            i += 1;
        }
        lastSigChar = '`';
        lastSigWasIdent = false;
        lastSigWasPostfixBang = false;
        sawNewlineSinceSig = false;
        lastCloseParenWasControl = false;
        lastWord = '';
        prevNonWsWord = '';
        lastWordWasForOf = false;
    };

    while (i < len) {
        const ch = text[i];
        const next = text[i + 1] || '';
        const next2 = text[i + 2] || '';

        if (!isPython && ch === '/' && next === '*') {
            flushWord();
            i += 2;
            let sawNewline = false;
            let emittedSep = false;
            while (i < len && !(text[i] === '*' && text[i + 1] === '/')) {
                if (isLineTerminatorCh(text[i])) {
                    out += text[i];
                    sawNewline = true;
                    emittedSep = true;
                }
                i += 1;
            }
            if (sawNewline) sawNewlineSinceSig = true;
            if (!emittedSep) out += ' ';
            if (i < len) i += 2;
            continue;
        }

        if (!isPython && ch === '/' && next === '/') {
            flushWord();
            i += 2;
            while (i < len && !isLineTerminatorCh(text[i])) i += 1;
            if (i < len) sawNewlineSinceSig = true;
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
            lastSigWasIdent = false;
            lastSigWasPostfixBang = false;
            sawNewlineSinceSig = false;
            lastCloseParenWasControl = false;
            lastWord = '';
            prevNonWsWord = '';
            lastWordWasForOf = false;
            continue;
        }

        const isAfterSingleLt = allowJsx && !isPython && i > 0 && text[i - 1] === '<' && !(i >= 2 && text[i - 2] === '<');
        const jsxCloseTagInfo = isAfterSingleLt && ch === '/' ? findSyntacticJsxCloseTagEnd(text, i - 1) : null;
        if (jsxCloseTagInfo) {
            flushWord();
            const { cEnd } = jsxCloseTagInfo;
            out += text.slice(i, cEnd + 1);
            lastSigChar = '"';
            lastSigWasIdent = false;
            lastSigWasPostfixBang = false;
            sawNewlineSinceSig = false;
            lastCloseParenWasControl = false;
            lastWord = '';
            prevNonWsWord = '';
            lastWordWasForOf = false;
            i = cEnd + 1;
            continue;
        }
        if (!isPython && ch === '/' && next !== '/' && next !== '*') {
            flushWord();
            const canStartRegex =
                lastSigChar === '' ||
                '(,[=:{;!&|?+-*~^%<>/'.includes(lastSigChar) ||
                (lastSigChar === ')' && lastCloseParenWasControl) ||
                (lastSigWasIdent && (JS_REGEX_PREFIX_KEYWORDS.has(lastWord) || lastWordWasForOf));
            if (canStartRegex) {
                const regexEnd = tryScanJsRegex(text, i, regexScanCache);
                if (regexEnd > i) {
                    out += text.slice(i, regexEnd);
                    lastSigChar = '"';
                    lastSigWasIdent = false;
                    lastSigWasPostfixBang = false;
                    sawNewlineSinceSig = false;
                    lastCloseParenWasControl = false;
                    lastWord = '';
                    prevNonWsWord = '';
                    lastWordWasForOf = false;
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
            lastSigWasIdent = false;
            lastSigWasPostfixBang = false;
            sawNewlineSinceSig = false;
            lastCloseParenWasControl = false;
            lastWord = '';
            prevNonWsWord = '';
            lastWordWasForOf = false;
            continue;
        }

        if (!isPython && templateBraceStack.length > 0) {
            if (ch === '{') {
                flushWord();
                templateBraceStack[templateBraceStack.length - 1] += 1;
                if (parenStack.length > 0) parenStack[parenStack.length - 1].braceDepth += 1;
                lastSigChar = '{';
                lastSigWasIdent = false;
                lastSigWasPostfixBang = false;
                sawNewlineSinceSig = false;
                lastCloseParenWasControl = false;
                lastWord = '';
                prevNonWsWord = '';
                lastWordWasForOf = false;
                out += '{';
                i += 1;
                continue;
            }
            if (ch === '}') {
                flushWord();
                if (parenStack.length > 0 && parenStack[parenStack.length - 1].braceDepth > 0) {
                    parenStack[parenStack.length - 1].braceDepth -= 1;
                }
                if (templateBraceStack[templateBraceStack.length - 1] > 0) {
                    templateBraceStack[templateBraceStack.length - 1] -= 1;
                    lastSigChar = '}';
                    lastSigWasIdent = false;
                    lastSigWasPostfixBang = false;
                    sawNewlineSinceSig = false;
                    lastCloseParenWasControl = false;
                    lastWord = '';
                    prevNonWsWord = '';
                    lastWordWasForOf = false;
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

        if (!isPython && ((ch === '+' && next === '+') || (ch === '-' && next === '-'))) {
            flushWord();
            out += ch + next;
            lastSigChar = '"';
            lastSigWasIdent = false;
            lastSigWasPostfixBang = false;
            sawNewlineSinceSig = false;
            lastCloseParenWasControl = false;
            lastWord = '';
            prevNonWsWord = '';
            lastWordWasForOf = false;
            i += 2;
            continue;
        }

        if (!isPython && ch === '!' && next !== '=') {
            const prevWordNow = wordBuf || lastWord;
            const inForParen = isAtForTopLevel();
            const wordIsForOfNow = wordBuf
                ? isForOfSeparator(wordBuf, inForParen, wordPrevWasIdent, wordPrevWord, wordPrevSig, wordPrevWasPostfixBang)
                : lastWordWasForOf;
            const isPostfixBang =
                allowTsPostfixBang &&
                !sawNewlineSinceSig &&
                lastSigChar !== '' &&
                (
                    (lastSigChar === ')' && !lastCloseParenWasControl) ||
                    ']\'"`'.includes(lastSigChar) ||
                    (lastSigWasIdent && !(JS_REGEX_PREFIX_KEYWORDS.has(prevWordNow) || wordIsForOfNow))
                );
            flushWord();
            out += '!';
            lastSigChar = isPostfixBang ? '"' : '!';
            lastSigWasIdent = false;
            lastSigWasPostfixBang = isPostfixBang;
            sawNewlineSinceSig = false;
            lastCloseParenWasControl = false;
            lastWord = '';
            prevNonWsWord = '';
            lastWordWasForOf = false;
            i += 1;
            continue;
        }

        if (!isPython && ch === '.' && next === '.' && next2 === '.') {
            flushWord();
            lastSigChar = ',';
            lastSigWasIdent = false;
            lastSigWasPostfixBang = false;
            sawNewlineSinceSig = false;
            lastCloseParenWasControl = false;
            lastWord = '';
            prevNonWsWord = '';
            lastWordWasForOf = false;
            out += '...';
            i += 3;
            continue;
        }

        if (ch === '.') {
            flushWord();
            lastSigChar = '.';
            lastSigWasIdent = false;
            lastSigWasPostfixBang = false;
            sawNewlineSinceSig = false;
            lastCloseParenWasControl = false;
            lastWord = '';
            prevNonWsWord = '';
            lastWordWasForOf = false;
            out += '.';
            i += 1;
            continue;
        }

        if (isIdentContinueAt(text, i)) {
            const code = text.charCodeAt(i);
            const isPair = code >= 0xD800 && code <= 0xDBFF && i + 1 < len && text.charCodeAt(i + 1) >= 0xDC00 && text.charCodeAt(i + 1) <= 0xDFFF;
            const unit = isPair ? text.slice(i, i + 2) : ch;
            if (!wordBuf) {
                wordPrevSig = lastSigChar;
                wordPrevWasIdent = lastSigWasIdent;
                wordPrevWord = lastWord;
                wordPrevWasPostfixBang = lastSigWasPostfixBang;
            }
            wordBuf = !wordBuf && (lastSigChar === '.' || lastSigChar === '#') ? `${lastSigChar}${unit}` : `${wordBuf}${unit}`;
            lastSigChar = ch;
            lastSigWasIdent = true;
            lastSigWasPostfixBang = false;
            sawNewlineSinceSig = false;
            lastCloseParenWasControl = false;
            out += unit;
            i += isPair ? 2 : 1;
            continue;
        }

        if (!isPython && ch === '(') {
            const kw = wordBuf || lastWord;
            const beforeKw = wordBuf ? lastWord : prevNonWsWord;
            const pTag = (kw === 'for' || (kw === 'await' && beforeKw === 'for'))
                ? 'for'
                : (kw === 'if' || kw === 'while' || kw === 'with') ? 'ctrl' : '';
            parenStack.push({ kind: pTag, braceDepth: 0, bracketDepth: 0 });
            flushWord();
            lastSigChar = '(';
            lastSigWasIdent = false;
            lastSigWasPostfixBang = false;
            sawNewlineSinceSig = false;
            lastCloseParenWasControl = false;
            lastWord = '';
            prevNonWsWord = '';
            lastWordPrevSig = '';
            lastWordPrevWasIdent = false;
            lastWordWasForOf = false;
            out += '(';
            i += 1;
            continue;
        }
        if (!isPython && ch === ')') {
            flushWord();
            lastSigChar = ')';
            lastSigWasIdent = false;
            lastSigWasPostfixBang = false;
            sawNewlineSinceSig = false;
            const poppedParen = parenStack.length > 0 ? parenStack.pop() : null;
            lastCloseParenWasControl = Boolean(poppedParen && poppedParen.kind);
            lastWord = '';
            prevNonWsWord = '';
            lastWordPrevSig = '';
            lastWordPrevWasIdent = false;
            lastWordWasForOf = false;
            out += ')';
            i += 1;
            continue;
        }

        flushWord();
        if (/\s/.test(ch)) {
            if (isLineTerminatorCh(ch)) sawNewlineSinceSig = true;
        } else {
        if (!isPython && parenStack.length > 0) {
                const topParen = parenStack[parenStack.length - 1];
                if (ch === '{') topParen.braceDepth += 1;
                else if (ch === '}' && topParen.braceDepth > 0) topParen.braceDepth -= 1;
                else if (ch === '[') topParen.bracketDepth += 1;
                else if (ch === ']' && topParen.bracketDepth > 0) topParen.bracketDepth -= 1;
                else if (ch === ';' && topParen.kind === 'for' && topParen.braceDepth === 0 && topParen.bracketDepth === 0) {
                    topParen.kind = 'for-rhs';
                }
            }
            lastSigChar = ch;
            lastSigWasIdent = false;
            lastSigWasPostfixBang = false;
            sawNewlineSinceSig = false;
            lastCloseParenWasControl = false;
            lastWord = '';
            prevNonWsWord = '';
            lastWordWasForOf = false;
        }

        out += ch;
        i += 1;
    }

    return out;
}

function maskStringLiterals(source = '', { isPython = false, keepQuotedStrings = false, allowTsPostfixBang = true, allowJsx = false } = {}) {
    const text = String(source || '');
    if (!text) return '';
    let out = '';
    const len = text.length;
    let i = 0;
    let lastSigChar = '';
    let lastSigWasIdent = false;
    let lastSigWasPostfixBang = false;
    let sawNewlineSinceSig = false;
    let lastCloseParenWasControl = false;
    const parenStack = [];
    let lastWord = '';
    let prevNonWsWord = '';
    let wordBuf = '';
    let wordPrevSig = '';
    let wordPrevWasIdent = false;
    let wordPrevWord = '';
    let wordPrevWasPostfixBang = false;
    let lastWordPrevSig = '';
    let lastWordPrevWasIdent = false;
    let lastWordWasForOf = false;
    const templateBraceStack = [];
    const regexScanCache = createJsRegexScanCache();

    const isAtForTopLevel = () => {
        if (parenStack.length === 0) return false;
        const top = parenStack[parenStack.length - 1];
        return top.kind === 'for' && top.braceDepth === 0 && top.bracketDepth === 0;
    };

    const flushWord = () => {
        if (wordBuf) {
            const inForParen = isAtForTopLevel();
            const wasForOf = isForOfSeparator(wordBuf, inForParen, wordPrevWasIdent, wordPrevWord, wordPrevSig, wordPrevWasPostfixBang);
            if (wasForOf || (inForParen && wordBuf === 'in' && wordPrevSig !== '.' && wordPrevSig !== '#')) {
                parenStack[parenStack.length - 1].kind = 'for-rhs';
            }
            prevNonWsWord = lastWord;
            lastWord = wordBuf;
            lastWordPrevSig = wordPrevSig;
            lastWordPrevWasIdent = wordPrevWasIdent;
            lastWordWasForOf = wasForOf;
            wordBuf = '';
            wordPrevSig = '';
            wordPrevWasIdent = false;
            wordPrevWord = '';
            wordPrevWasPostfixBang = false;
        }
    };

    const maskTemplateBody = () => {
        while (i < len) {
            if (text[i] === '\\' && i + 1 < len) {
                out += text[i + 1] === '\n' ? ' \n' : '  ';
                i += 2;
                continue;
            }
            if (text[i] === '$' && text[i + 1] === '{') {
                out += '${';
                i += 2;
                templateBraceStack.push(0);
                if (parenStack.length > 0) parenStack[parenStack.length - 1].braceDepth += 1;
                lastSigChar = '{';
                lastSigWasIdent = false;
                lastSigWasPostfixBang = false;
                sawNewlineSinceSig = false;
                lastCloseParenWasControl = false;
                lastWord = '';
                prevNonWsWord = '';
                lastWordWasForOf = false;
                return;
            }
            if (text[i] === '`') {
                out += '`';
                i += 1;
                lastSigChar = '`';
                lastSigWasIdent = false;
                lastSigWasPostfixBang = false;
                sawNewlineSinceSig = false;
                lastCloseParenWasControl = false;
                lastWord = '';
                prevNonWsWord = '';
                lastWordWasForOf = false;
                return;
            }
            out += text[i] === '\n' ? '\n' : ' ';
            i += 1;
        }
        lastSigChar = '`';
        lastSigWasIdent = false;
        lastSigWasPostfixBang = false;
        sawNewlineSinceSig = false;
        lastCloseParenWasControl = false;
        lastWord = '';
        lastWordWasForOf = false;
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
                    out += text[i + 1] === '\n' ? ' \n' : '  ';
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
            lastSigWasIdent = false;
            lastSigWasPostfixBang = false;
            sawNewlineSinceSig = false;
            lastCloseParenWasControl = false;
            lastWord = '';
            prevNonWsWord = '';
            lastWordWasForOf = false;
            continue;
        }

        const isAfterSingleLt = allowJsx && !isPython && i > 0 && text[i - 1] === '<' && !(i >= 2 && text[i - 2] === '<');
        const jsxCloseTagInfo = isAfterSingleLt && ch === '/' ? findSyntacticJsxCloseTagEnd(text, i - 1) : null;
        if (jsxCloseTagInfo) {
            flushWord();
            const { cEnd } = jsxCloseTagInfo;
            out += text.slice(i, cEnd + 1);
            lastSigChar = '"';
            lastSigWasIdent = false;
            lastSigWasPostfixBang = false;
            sawNewlineSinceSig = false;
            lastCloseParenWasControl = false;
            lastWord = '';
            prevNonWsWord = '';
            lastWordWasForOf = false;
            i = cEnd + 1;
            continue;
        }
        if (!isPython && ch === '/' && next !== '/' && next !== '*') {
            flushWord();
            const canStartRegex =
                lastSigChar === '' ||
                '(,[=:{;!&|?+-*~^%<>/'.includes(lastSigChar) ||
                (lastSigChar === ')' && lastCloseParenWasControl) ||
                (lastSigWasIdent && (JS_REGEX_PREFIX_KEYWORDS.has(lastWord) || lastWordWasForOf));
            if (canStartRegex) {
                const regexEnd = tryScanJsRegex(text, i, regexScanCache);
                if (regexEnd > i) {
                    let closeSlash = regexEnd - 1;
                    while (closeSlash > i + 1 && text[closeSlash] !== '/') closeSlash -= 1;
                    out += '/' + ' '.repeat(Math.max(0, closeSlash - i - 1)) + text.slice(closeSlash, regexEnd);
                    lastSigChar = '"';
                    lastSigWasIdent = false;
                    lastSigWasPostfixBang = false;
                    sawNewlineSinceSig = false;
                    lastCloseParenWasControl = false;
                    lastWord = '';
                    prevNonWsWord = '';
                    lastWordWasForOf = false;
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
                        if (parenStack.length > 0) parenStack[parenStack.length - 1].braceDepth += 1;
                        lastSigChar = '{';
                        lastSigWasIdent = false;
                        lastSigWasPostfixBang = false;
                        sawNewlineSinceSig = false;
                        lastCloseParenWasControl = false;
                        lastWord = '';
                        prevNonWsWord = '';
                        lastWordWasForOf = false;
                        break;
                    }
                    out += text[i];
                    if (text[i] === '`') {
                        i += 1;
                        lastSigChar = '`';
                        lastSigWasIdent = false;
                        lastSigWasPostfixBang = false;
                        sawNewlineSinceSig = false;
                        lastCloseParenWasControl = false;
                        lastWord = '';
                        prevNonWsWord = '';
                        lastWordWasForOf = false;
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
                        : (text[i + 1] === '\n' ? ' \n' : '  ');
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
            lastSigWasIdent = false;
            lastSigWasPostfixBang = false;
            sawNewlineSinceSig = false;
            lastCloseParenWasControl = false;
            lastWord = '';
            prevNonWsWord = '';
            lastWordWasForOf = false;
            continue;
        }

        if (!isPython && templateBraceStack.length > 0) {
            if (ch === '{') {
                flushWord();
                templateBraceStack[templateBraceStack.length - 1] += 1;
                if (parenStack.length > 0) parenStack[parenStack.length - 1].braceDepth += 1;
                lastSigChar = '{';
                lastSigWasIdent = false;
                lastSigWasPostfixBang = false;
                sawNewlineSinceSig = false;
                lastCloseParenWasControl = false;
                lastWord = '';
                prevNonWsWord = '';
                lastWordWasForOf = false;
                out += '{';
                i += 1;
                continue;
            }
            if (ch === '}') {
                flushWord();
                if (parenStack.length > 0 && parenStack[parenStack.length - 1].braceDepth > 0) {
                    parenStack[parenStack.length - 1].braceDepth -= 1;
                }
                if (templateBraceStack[templateBraceStack.length - 1] > 0) {
                    templateBraceStack[templateBraceStack.length - 1] -= 1;
                    lastSigChar = '}';
                    lastSigWasIdent = false;
                    lastSigWasPostfixBang = false;
                    sawNewlineSinceSig = false;
                    lastCloseParenWasControl = false;
                    lastWord = '';
                    prevNonWsWord = '';
                    lastWordWasForOf = false;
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

        if (!isPython && ((ch === '+' && next === '+') || (ch === '-' && next === '-'))) {
            flushWord();
            out += ch + next;
            lastSigChar = '"';
            lastSigWasIdent = false;
            lastSigWasPostfixBang = false;
            sawNewlineSinceSig = false;
            lastCloseParenWasControl = false;
            lastWord = '';
            prevNonWsWord = '';
            lastWordWasForOf = false;
            i += 2;
            continue;
        }

        if (!isPython && ch === '!' && next !== '=') {
            const prevWordNow = wordBuf || lastWord;
            const inForParen = isAtForTopLevel();
            const wordIsForOfNow = wordBuf
                ? isForOfSeparator(wordBuf, inForParen, wordPrevWasIdent, wordPrevWord, wordPrevSig, wordPrevWasPostfixBang)
                : lastWordWasForOf;
            const isPostfixBang =
                allowTsPostfixBang &&
                !sawNewlineSinceSig &&
                lastSigChar !== '' &&
                (
                    (lastSigChar === ')' && !lastCloseParenWasControl) ||
                    ']\'"`'.includes(lastSigChar) ||
                    (lastSigWasIdent && !(JS_REGEX_PREFIX_KEYWORDS.has(prevWordNow) || wordIsForOfNow))
                );
            flushWord();
            out += '!';
            lastSigChar = isPostfixBang ? '"' : '!';
            lastSigWasIdent = false;
            lastSigWasPostfixBang = isPostfixBang;
            sawNewlineSinceSig = false;
            lastCloseParenWasControl = false;
            lastWord = '';
            prevNonWsWord = '';
            lastWordWasForOf = false;
            i += 1;
            continue;
        }

        if (!isPython && ch === '.' && next === '.' && next2 === '.') {
            flushWord();
            lastSigChar = ',';
            lastSigWasIdent = false;
            lastSigWasPostfixBang = false;
            sawNewlineSinceSig = false;
            lastCloseParenWasControl = false;
            lastWord = '';
            prevNonWsWord = '';
            lastWordWasForOf = false;
            out += '...';
            i += 3;
            continue;
        }

        if (ch === '.') {
            flushWord();
            lastSigChar = '.';
            lastSigWasIdent = false;
            lastSigWasPostfixBang = false;
            sawNewlineSinceSig = false;
            lastCloseParenWasControl = false;
            lastWord = '';
            prevNonWsWord = '';
            lastWordWasForOf = false;
            out += '.';
            i += 1;
            continue;
        }

        if (isIdentContinueAt(text, i)) {
            const code = text.charCodeAt(i);
            const isPair = code >= 0xD800 && code <= 0xDBFF && i + 1 < len && text.charCodeAt(i + 1) >= 0xDC00 && text.charCodeAt(i + 1) <= 0xDFFF;
            const unit = isPair ? text.slice(i, i + 2) : ch;
            if (!wordBuf) {
                wordPrevSig = lastSigChar;
                wordPrevWasIdent = lastSigWasIdent;
                wordPrevWord = lastWord;
                wordPrevWasPostfixBang = lastSigWasPostfixBang;
            }
            wordBuf = !wordBuf && (lastSigChar === '.' || lastSigChar === '#') ? `${lastSigChar}${unit}` : `${wordBuf}${unit}`;
            lastSigChar = ch;
            lastSigWasIdent = true;
            lastSigWasPostfixBang = false;
            sawNewlineSinceSig = false;
            lastCloseParenWasControl = false;
            out += unit;
            i += isPair ? 2 : 1;
            continue;
        }

        if (!isPython && ch === '(') {
            const kw = wordBuf || lastWord;
            const beforeKw = wordBuf ? lastWord : prevNonWsWord;
            const pTag = (kw === 'for' || (kw === 'await' && beforeKw === 'for'))
                ? 'for'
                : (kw === 'if' || kw === 'while' || kw === 'with') ? 'ctrl' : '';
            parenStack.push({ kind: pTag, braceDepth: 0, bracketDepth: 0 });
            flushWord();
            lastSigChar = '(';
            lastSigWasIdent = false;
            lastSigWasPostfixBang = false;
            sawNewlineSinceSig = false;
            lastCloseParenWasControl = false;
            lastWord = '';
            prevNonWsWord = '';
            lastWordPrevSig = '';
            lastWordPrevWasIdent = false;
            lastWordWasForOf = false;
            out += '(';
            i += 1;
            continue;
        }
        if (!isPython && ch === ')') {
            flushWord();
            lastSigChar = ')';
            lastSigWasIdent = false;
            lastSigWasPostfixBang = false;
            sawNewlineSinceSig = false;
            const poppedParen = parenStack.length > 0 ? parenStack.pop() : null;
            lastCloseParenWasControl = Boolean(poppedParen && poppedParen.kind);
            lastWord = '';
            prevNonWsWord = '';
            lastWordPrevSig = '';
            lastWordPrevWasIdent = false;
            lastWordWasForOf = false;
            out += ')';
            i += 1;
            continue;
        }

        flushWord();
        if (/\s/.test(ch)) {
            if (isLineTerminatorCh(ch)) sawNewlineSinceSig = true;
        } else {
        if (!isPython && parenStack.length > 0) {
                const topParen = parenStack[parenStack.length - 1];
                if (ch === '{') topParen.braceDepth += 1;
                else if (ch === '}' && topParen.braceDepth > 0) topParen.braceDepth -= 1;
                else if (ch === '[') topParen.bracketDepth += 1;
                else if (ch === ']' && topParen.bracketDepth > 0) topParen.bracketDepth -= 1;
                else if (ch === ';' && topParen.kind === 'for' && topParen.braceDepth === 0 && topParen.bracketDepth === 0) {
                    topParen.kind = 'for-rhs';
                }
            }
            lastSigChar = ch;
            lastSigWasIdent = false;
            lastSigWasPostfixBang = false;
            sawNewlineSinceSig = false;
            lastCloseParenWasControl = false;
            lastWord = '';
            prevNonWsWord = '';
            lastWordWasForOf = false;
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
                addedLineNumbers: null,
                deletedSignalLineNumbers: null,
                deleted: false
            }]
        };
    }

    const lines = boundedText.split(/\r?\n/);
    const fileMap = new Map();
    const anonymousHunks = [];

    const getOrCreateEntry = (fp) => {
        if (!fp) {
            const entry = {
                filePath: defaultPath,
                addedLines: [],
                survivingLines: [],
                addedLineNumbers: [],
                deletedSignalLineNumbers: [],
                deleted: false
            };
            anonymousHunks.push(entry);
            return entry;
        }
        if (!fileMap.has(fp)) {
            fileMap.set(fp, {
                filePath: fp,
                addedLines: [],
                survivingLines: [],
                addedLineNumbers: [],
                deletedSignalLineNumbers: [],
                deleted: false
            });
        }
        return fileMap.get(fp);
    };

    const recordDeletedSignalIfPresent = (entry, rawLine) => {
        if (!entry || entry.deleted || pendingDeleted) return;
        const delText = rawLine.slice(1);
        const cleanDel = stripCodeComments(delText, { isPython: false });
        if (/(?:^|[{,\s])(?:signal|['"]signal['"])(?:\s*:|\s*[,}]|\s*$)/.test(cleanDel)) {
            entry.deletedSignalLineNumbers.push(entry.survivingLines.length);
        }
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
                if (!pendingDeleted && !(currentEntry && currentEntry.deleted)) {
                    if (!currentEntry) {
                        currentEntry = getOrCreateEntry(pendingHeaderPath || defaultPath);
                    }
                    recordDeletedSignalIfPresent(currentEntry, line);
                }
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
                currentEntry.addedLineNumbers.push(currentEntry.survivingLines.length);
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
            if (line.startsWith('-') && !pendingDeleted && !(currentEntry && currentEntry.deleted)) {
                if (!currentEntry) {
                    currentEntry = getOrCreateEntry(pendingHeaderPath || defaultPath);
                }
                recordDeletedSignalIfPresent(currentEntry, line);
            }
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
            currentEntry.addedLineNumbers.push(currentEntry.survivingLines.length);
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
            addedLineNumbers: new Set(entry.addedLineNumbers),
            deletedSignalLineNumbers: new Set(entry.deletedSignalLineNumbers),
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
const PG_DRIVER_IMPORT_RE = /(?:(?:^|[;\n])[^\S\r\n\u2028\u2029]*import\s+[^;'"`]+\bfrom\s+['"]pg['"]|\brequire\s*\(\s*['"]pg['"]\s*\))/m;
const PG_TOOLKIT_SYMBOLS_RE = /\b(?:createPgPool|runSqlMigrations|createPolygresClient)\b/;

const SQLITE_RAW_DB_RE = /\bnew\s*\(*\s*Database\s*\)*\s*\(/;
const SQLITE_DRIVER_IMPORT_RE = /(?:(?:^|[;\n])[^\S\r\n\u2028\u2029]*import\s+[^;'"`]+\bfrom\s+['"]better-sqlite3['"]|\brequire\s*\(\s*['"]better-sqlite3['"]\s*\))/m;
const SQLITE_TOOLKIT_SYMBOLS_RE = /\b(?:initDb|openSqliteDb)\b/;

const FASTAPI_CORS_RE = /\bCORSMiddleware\b/;
const FASTAPI_HEALTH_ROUTE_RE = /^[^\S\r\n\u2028\u2029]*@(?:app|router)\.get\(\s*['"]\/health['"]/m;

const REACT_USE_EFFECT_RE = /\buseEffect\s*\(/;
const REACT_RAW_FETCH_RE = /(?:\(\s*)*(?:(?:window|globalThis|self)\s*\.\s*)?fetch(?:\s*\))*\s*\(/;
const REACT_TOOLKIT_SYMBOLS_RE = /\b(?:useApiQuery|useSSEStream|fetchApiJson)\b/;

const MCP_NEW_SERVER_RE = /\bnew\s+Server\s*\(/;
const MCP_STDIO_TRANSPORT_RE = /\bStdioServerTransport\b/;
const MCP_TOOLKIT_ROOT_SYMBOLS_RE = /\b(?:createMcpServer|defineMcpTool)\b/;

function readQuotedLiteralAt(source, quoteIdx) {
    if (!source || quoteIdx < 0 || quoteIdx >= source.length) return null;
    const quote = source[quoteIdx];
    if (quote !== "'" && quote !== '"') return null;
    let i = quoteIdx + 1;
    let value = '';
    while (i < source.length) {
        const ch = source[i];
        if (ch === '\\' && i + 1 < source.length) {
            value += source[i + 1];
            i += 2;
            continue;
        }
        if (ch === '\n' || ch === quote) {
            return ch === quote ? value : null;
        }
        value += ch;
        i += 1;
    }
    return null;
}

function buildLineStarts(text) {
    const starts = [0];
    for (let i = 0; i < text.length; i++) {
        if (text.charCodeAt(i) === 10) starts.push(i + 1);
    }
    return starts;
}

function lineNumberForOffset(lineStarts, offset) {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (lineStarts[mid] <= offset) lo = mid;
        else hi = mid - 1;
    }
    return lo;
}

function rangeOverlapsAddedLines(addedLineSet, startLine, endLine) {
    if (!addedLineSet) return true;
    for (let ln = startLine; ln <= endLine; ln++) {
        if (addedLineSet.has(ln)) return true;
    }
    return false;
}

function findMatchingDelimStrict(source, openIdx, openCh, closeCh) {
    let depth = 1;
    let i = openIdx + 1;
    while (i < source.length && depth > 0) {
        const ch = source[i];
        if (ch === openCh) depth += 1;
        else if (ch === closeCh) depth -= 1;
        i += 1;
    }
    return depth === 0 ? i - 1 : -1;
}

function findMatchingDelim(source, openIdx, openCh, closeCh) {
    const idx = findMatchingDelimStrict(source, openIdx, openCh, closeCh);
    return idx === -1 ? source.length - 1 : idx;
}

function hasExecutableModuleImport(maskedSource, cleanSource, specifierPattern) {
    if (!maskedSource || !cleanSource) return false;
    const specRe = new RegExp(`^(?:${specifierPattern})$`);
    const fromRe = /\bfrom\s*(['"])/gm;
    let fm;
    while ((fm = fromRe.exec(maskedSource)) !== null) {
        const quoteIdx = fm.index + fm[0].length - 1;
        const spec = readQuotedLiteralAt(cleanSource, quoteIdx);
        if (spec === null || !specRe.test(spec)) continue;
        let segStart = fm.index;
        while (segStart > 0 && !';\'"`'.includes(maskedSource[segStart - 1])) segStart -= 1;
        const canStartAtSegStart = segStart === 0 || maskedSource[segStart - 1] === ';';
        const seg = maskedSource.slice(segStart, fm.index);
        const headRe = canStartAtSegStart
            ? /(?:^|[\r\n\u2028\u2029])[^\S\r\n\u2028\u2029]*(?:import|export)\s+[\s\S]+$/
            : /[\r\n\u2028\u2029][^\S\r\n\u2028\u2029]*(?:import|export)\s+[\s\S]+$/;
        if (headRe.test(seg)) {
            return true;
        }
    }
    const directPatterns = [
        /(?:^|[;\r\n\u2028\u2029])[^\S\r\n\u2028\u2029]*import\s*(['"])/gm,
        /\b(?:require|import)\s*\(\s*(['"])/gm
    ];
    for (const re of directPatterns) {
        let m;
        while ((m = re.exec(maskedSource)) !== null) {
            const quoteIdx = m.index + m[0].length - 1;
            const spec = readQuotedLiteralAt(cleanSource, quoteIdx);
            if (spec !== null && specRe.test(spec)) {
                return true;
            }
        }
    }
    return false;
}

const NON_CALLEE_KEYWORDS = new Set([
    'return', 'yield', 'throw', 'typeof', 'void', 'delete',
    'in', 'instanceof', 'new', 'case', 'else', 'do',
    'as', 'satisfies', 'await'
]);
const NON_CALLEE_VALUE_LITERALS = new Set(['true', 'false', 'null']);
const TS_ASSERTION_TYPE_PREFIX_KWS = new Set([
    'readonly', 'keyof', 'typeof', 'infer', 'unique', 'new', 'abstract', 'import', 'extends', 'is'
]);
const AWAIT_STMT_STOP_KWS = new Set([
    'const', 'var', 'if', 'for', 'while', 'do', 'switch', 'try', 'return', 'throw', 'break', 'continue', 'export', 'debugger'
]);

function endsWithCalleeExpr(trimmed) {
    if (!trimmed) return false;
    const lastIdx = trimmed.length - 1;
    const last = trimmed[lastIdx];
    if (last === ')' || last === ']') return true;
    if (!isIdentContinueAt(trimmed, lastIdx)) return false;
    const m = trimmed.match(UNICODE_TRAILING_IDENT_RE);
    if (!m) return false;
    const word = m[1];
    const beforeWord = trimmed.slice(0, trimmed.length - word.length).trimEnd();
    if (beforeWord.endsWith('.')) return true;
    return !NON_CALLEE_KEYWORDS.has(word) && !NON_CALLEE_VALUE_LITERALS.has(word) && word !== 'super';
}

function isPostfixUpdate(maskedSource, startIdx, updateEndIdx) {
    if (updateEndIdx - 1 < startIdx) return false;
    const op = maskedSource[updateEndIdx];
    if ((op !== '+' && op !== '-') || maskedSource[updateEndIdx - 1] !== op) return false;
    let p = updateEndIdx - 2;
    while (p >= startIdx && /\s/.test(maskedSource[p]) && !isLineTerminatorCh(maskedSource[p])) p -= 1;
    while (p >= startIdx && maskedSource[p] === '!') {
        p -= 1;
        while (p >= startIdx && /\s/.test(maskedSource[p]) && !isLineTerminatorCh(maskedSource[p])) p -= 1;
    }
    if (p < startIdx || isLineTerminatorCh(maskedSource[p])) return false;
    return endsWithCalleeExpr(maskedSource.slice(Math.max(startIdx, p - 63), p + 1));
}

function isTrailingDivisionSlash(maskedSource, startIdx, lastSlashIdx, allowTsGenerics = true, allowJsx = false) {
    if (lastSlashIdx < startIdx || maskedSource[lastSlashIdx] !== '/') return false;
    let lineStart = findPrevLineStart(maskedSource, startIdx, lastSlashIdx - 1);

    let firstNonWsOnLine = lineStart;
    while (firstNonWsOnLine < lastSlashIdx && /\s/.test(maskedSource[firstNonWsOnLine])) {
        firstNonWsOnLine += 1;
    }
    let steps = 0;
    while (lineStart > startIdx && steps < 16 && maskedSource[firstNonWsOnLine] === '/') {
        let p = lineStart - 1;
        while (p >= startIdx && /\s/.test(maskedSource[p])) p -= 1;
        if (p < startIdx || (maskedSource[p] !== '/' && maskedSource[p] !== '!')) break;
        lineStart = findPrevLineStart(maskedSource, startIdx, p - 1);
        firstNonWsOnLine = lineStart;
        while (firstNonWsOnLine < lastSlashIdx && /\s/.test(maskedSource[firstNonWsOnLine])) {
            firstNonWsOnLine += 1;
        }
        steps += 1;
    }

    let prevSig = '';
    let prevWord = '';
    let prevNonWsWord = '';
    let lastSigWasIdent = false;
    let lastSigWasPostfixBang = false;
    let sawNewlineSinceSig = false;
    let lastCloseParenWasControl = false;
    const parenStack = [];
    if (lineStart > startIdx) {
        let p = lineStart - 1;
        while (p >= startIdx && /\s/.test(maskedSource[p])) {
            if (isLineTerminatorCh(maskedSource[p])) sawNewlineSinceSig = true;
            p -= 1;
        }
        if (p >= startIdx) {
            const c = maskedSource[p];
            if ((c === '+' || c === '-') && p - 1 >= startIdx && maskedSource[p - 1] === c) {
                prevSig = '"';
            } else if (c === '!') {
                prevSig = '!';
            } else if (c === '.' && p - 2 >= startIdx && maskedSource[p - 1] === '.' && maskedSource[p - 2] === '.') {
                prevSig = ',';
            } else {
                prevSig = c;
                if (isIdentContinueAt(maskedSource, p)) {
                    lastSigWasIdent = true;
                    let ws = p;
                    while (ws > startIdx && isIdentContinueAt(maskedSource, ws - 1)) ws -= 1;
                    const word = maskedSource.slice(ws, p + 1);
                    let bp = ws - 1;
                    while (bp >= startIdx && /\s/.test(maskedSource[bp])) bp -= 1;
                    const isSpreadDot = bp - 2 >= startIdx && maskedSource[bp] === '.' && maskedSource[bp - 1] === '.' && maskedSource[bp - 2] === '.';
                    const isMemberOrPrivate = bp >= startIdx && ((maskedSource[bp] === '.' && !isSpreadDot) || maskedSource[bp] === '#');
                    prevWord = isMemberOrPrivate ? `${maskedSource[bp]}${word}` : word;
                    if (prevWord === 'await' && bp >= startIdx && isIdentContinueAt(maskedSource, bp)) {
                        let pws = bp;
                        while (pws > startIdx && isIdentContinueAt(maskedSource, pws - 1)) pws -= 1;
                        let pbp = pws - 1;
                        while (pbp >= startIdx && /\s/.test(maskedSource[pbp])) pbp -= 1;
                        const pIsSpread = pbp - 2 >= startIdx && maskedSource[pbp] === '.' && maskedSource[pbp - 1] === '.' && maskedSource[pbp - 2] === '.';
                        const pIsMemberOrPrivate = pbp >= startIdx && ((maskedSource[pbp] === '.' && !pIsSpread) || maskedSource[pbp] === '#');
                        if (!pIsMemberOrPrivate) {
                            prevNonWsWord = maskedSource.slice(pws, bp + 1);
                        }
                    }
                }
            }
        }
    }

    let wordBuf = '';
    let wordPrevSig = '';
    let wordPrevWasIdent = false;
    let wordPrevWord = '';
    let wordPrevWasPostfixBang = false;
    let prevWordPrevSig = '';
    let prevWordPrevWasIdent = false;
    let prevWordWasForOf = false;
    const isAtForTopLevel = () => {
        if (parenStack.length === 0) return false;
        const top = parenStack[parenStack.length - 1];
        return top.kind === 'for' && top.braceDepth === 0 && top.bracketDepth === 0;
    };
    const flushWord = () => {
        if (wordBuf) {
            const inForParen = isAtForTopLevel();
            const wasForOf = isForOfSeparator(wordBuf, inForParen, wordPrevWasIdent, wordPrevWord, wordPrevSig, wordPrevWasPostfixBang);
            if (wasForOf || (inForParen && wordBuf === 'in' && wordPrevSig !== '.' && wordPrevSig !== '#')) {
                parenStack[parenStack.length - 1].kind = 'for-rhs';
            }
            prevNonWsWord = prevWord;
            prevWord = wordBuf;
            prevWordPrevSig = wordPrevSig;
            prevWordPrevWasIdent = wordPrevWasIdent;
            prevWordWasForOf = wasForOf;
            wordBuf = '';
            wordPrevSig = '';
            wordPrevWasIdent = false;
            wordPrevWord = '';
            wordPrevWasPostfixBang = false;
        }
    };

    let j = lineStart;
    while (j < lastSlashIdx) {
        const ch = maskedSource[j];
        if (isIdentContinueAt(maskedSource, j)) {
            const code = maskedSource.charCodeAt(j);
            const isPair = code >= 0xD800 && code <= 0xDBFF && j + 1 < lastSlashIdx && maskedSource.charCodeAt(j + 1) >= 0xDC00 && maskedSource.charCodeAt(j + 1) <= 0xDFFF;
            const unit = isPair ? maskedSource.slice(j, j + 2) : ch;
            if (!wordBuf) {
                wordPrevSig = prevSig;
                wordPrevWasIdent = lastSigWasIdent;
                wordPrevWord = prevWord;
                wordPrevWasPostfixBang = lastSigWasPostfixBang;
            }
            wordBuf = !wordBuf && (prevSig === '.' || prevSig === '#') ? `${prevSig}${unit}` : `${wordBuf}${unit}`;
            prevSig = ch;
            lastSigWasIdent = true;
            lastSigWasPostfixBang = false;
            sawNewlineSinceSig = false;
            lastCloseParenWasControl = false;
            j += isPair ? 2 : 1;
            continue;
        }
        if (/\s/.test(ch)) {
            flushWord();
            if (isLineTerminatorCh(ch)) sawNewlineSinceSig = true;
            j += 1;
            continue;
        }
        if ((ch === '+' || ch === '-') && j + 1 < lastSlashIdx && maskedSource[j + 1] === ch) {
            flushWord();
            prevSig = '"';
            prevWord = '';
            prevNonWsWord = '';
            prevWordPrevSig = '';
            prevWordPrevWasIdent = false;
            prevWordWasForOf = false;
            lastSigWasIdent = false;
            lastSigWasPostfixBang = false;
            sawNewlineSinceSig = false;
            lastCloseParenWasControl = false;
            j += 2;
            continue;
        }
        if (ch === '!' && maskedSource[j + 1] !== '=') {
            const prevWordNow = wordBuf || prevWord;
            const inForParen = isAtForTopLevel();
            const wordIsForOfNow = wordBuf
                ? isForOfSeparator(wordBuf, inForParen, wordPrevWasIdent, wordPrevWord, wordPrevSig, wordPrevWasPostfixBang)
                : prevWordWasForOf;
            const isPostfixBang =
                allowTsGenerics &&
                !sawNewlineSinceSig &&
                prevSig !== '' &&
                (
                    (prevSig === ')' && !lastCloseParenWasControl) ||
                    ']\'"`'.includes(prevSig) ||
                    (lastSigWasIdent && !(JS_REGEX_PREFIX_KEYWORDS.has(prevWordNow) || wordIsForOfNow))
                );
            flushWord();
            prevSig = isPostfixBang ? '"' : '!';
            prevWord = '';
            prevNonWsWord = '';
            prevWordPrevSig = '';
            prevWordPrevWasIdent = false;
            prevWordWasForOf = false;
            lastSigWasIdent = false;
            lastSigWasPostfixBang = isPostfixBang;
            sawNewlineSinceSig = false;
            lastCloseParenWasControl = false;
            j += 1;
            continue;
        }
        if (ch === '(') {
            const kw = wordBuf || prevWord;
            const beforeKw = wordBuf ? prevWord : prevNonWsWord;
            const pTag = (kw === 'for' || (kw === 'await' && beforeKw === 'for'))
                ? 'for'
                : (kw === 'if' || kw === 'while' || kw === 'with') ? 'ctrl' : '';
            parenStack.push({ kind: pTag, braceDepth: 0, bracketDepth: 0 });
            flushWord();
            prevSig = '(';
            prevWord = '';
            prevNonWsWord = '';
            prevWordPrevSig = '';
            prevWordPrevWasIdent = false;
            prevWordWasForOf = false;
            lastSigWasIdent = false;
            lastSigWasPostfixBang = false;
            sawNewlineSinceSig = false;
            lastCloseParenWasControl = false;
            j += 1;
            continue;
        }
        if (ch === ')') {
            flushWord();
            prevSig = ')';
            prevWord = '';
            prevNonWsWord = '';
            prevWordPrevSig = '';
            prevWordPrevWasIdent = false;
            prevWordWasForOf = false;
            lastSigWasIdent = false;
            lastSigWasPostfixBang = false;
            sawNewlineSinceSig = false;
            const poppedParen = parenStack.length > 0 ? parenStack.pop() : null;
            lastCloseParenWasControl = Boolean(poppedParen && poppedParen.kind);
            j += 1;
            continue;
        }
        if (ch === '.' && j + 2 < lastSlashIdx && maskedSource[j + 1] === '.' && maskedSource[j + 2] === '.') {
            flushWord();
            prevSig = ',';
            prevWord = '';
            prevNonWsWord = '';
            prevWordPrevSig = '';
            prevWordPrevWasIdent = false;
            prevWordWasForOf = false;
            lastSigWasIdent = false;
            lastSigWasPostfixBang = false;
            sawNewlineSinceSig = false;
            lastCloseParenWasControl = false;
            j += 3;
            continue;
        }
        flushWord();
        const isJsxCloseSlash = allowJsx && j > 0 && maskedSource[j - 1] === '<' && !(j >= 2 && maskedSource[j - 2] === '<') && Boolean(findSyntacticJsxCloseTagEnd(maskedSource, j - 1));
        if (ch === '/' && !isJsxCloseSlash) {
            const canStartRegex =
                prevSig === '' ||
                '(,[=:{;!&|?+-*~^%<>/'.includes(prevSig) ||
                (prevSig === ')' && lastCloseParenWasControl) ||
                (lastSigWasIdent && (JS_REGEX_PREFIX_KEYWORDS.has(prevWord) || prevWordWasForOf));
            if (canStartRegex) {
                let k = j + 1;
                while (k <= lastSlashIdx && maskedSource[k] === ' ') k += 1;
                if (k === lastSlashIdx && maskedSource[k] === '/') {
                    return false;
                }
                if (k < lastSlashIdx && maskedSource[k] === '/') {
                    let afterClose = k + 1;
                    while (afterClose < lastSlashIdx && /[a-zA-Z]/.test(maskedSource[afterClose])) {
                        afterClose += 1;
                    }
                    prevSig = '"';
                    prevWord = '';
                    prevNonWsWord = '';
                    prevWordPrevSig = '';
                    prevWordPrevWasIdent = false;
                    prevWordWasForOf = false;
                    lastSigWasIdent = false;
                    lastSigWasPostfixBang = false;
                    sawNewlineSinceSig = false;
                    lastCloseParenWasControl = false;
                    j = afterClose;
                    continue;
                }
            }
        }
        if (parenStack.length > 0) {
            const topParen = parenStack[parenStack.length - 1];
            if (ch === '{') topParen.braceDepth += 1;
            else if (ch === '}' && topParen.braceDepth > 0) topParen.braceDepth -= 1;
            else if (ch === '[') topParen.bracketDepth += 1;
            else if (ch === ']' && topParen.bracketDepth > 0) topParen.bracketDepth -= 1;
            else if (ch === ';' && topParen.kind === 'for' && topParen.braceDepth === 0 && topParen.bracketDepth === 0) {
                topParen.kind = 'for-rhs';
            }
        }
        prevSig = ch;
        prevWord = '';
        prevNonWsWord = '';
        prevWordPrevSig = '';
        prevWordPrevWasIdent = false;
        prevWordWasForOf = false;
        lastSigWasIdent = false;
        lastSigWasPostfixBang = false;
        sawNewlineSinceSig = false;
        lastCloseParenWasControl = false;
        j += 1;
    }
    return true;
}

function endsWithValueExprAt(maskedSource, startIdx, endIdx, lastClosedGenericEnd = -1, allowTsGenerics = true, allowJsx = false) {
    let idx = endIdx;
    while (idx >= startIdx && maskedSource[idx] === '!') {
        idx -= 1;
        while (idx >= startIdx && /\s/.test(maskedSource[idx])) idx -= 1;
    }
    if (idx < startIdx) return false;
    const last = maskedSource[idx];
    if (last === ')' || last === ']' || last === '"' || last === "'" || last === '`' || last === '}' || /[0-9]/.test(last)) {
        return true;
    }
    if (last === '>') {
        if (idx === lastClosedGenericEnd) return true;
        return (idx > startIdx && maskedSource[idx - 1] === '/') || endsWithJsxCloseTag(maskedSource, startIdx, idx);
    }
    if (last === '.') {
        return isDecimalLiteralDot(maskedSource, startIdx, idx);
    }
    if (last === '/') {
        return !isTrailingDivisionSlash(maskedSource, startIdx, idx, allowTsGenerics, allowJsx);
    }
    if (last === '+' || last === '-') {
        return isPostfixUpdate(maskedSource, startIdx, idx);
    }
    if (isIdentContinueAt(maskedSource, idx)) {
        let ws = idx;
        while (ws > startIdx && isIdentContinueAt(maskedSource, ws - 1)) ws -= 1;
        const word = maskedSource.slice(ws, idx + 1);
        let bp = ws - 1;
        while (bp >= startIdx && /\s/.test(maskedSource[bp])) bp -= 1;
        if (bp >= startIdx && ((maskedSource[bp] === '.' && !(bp - 2 >= startIdx && maskedSource[bp - 1] === '.' && maskedSource[bp - 2] === '.')) || maskedSource[bp] === '#')) return true;
        return !NON_CALLEE_KEYWORDS.has(word) && word !== 'super';
    }
    return false;
}

function isInsideTsTypeAssertion(masked, tokenStartIdx, minIdx = 0, initialExpectOp = true) {
    const floor = Math.max(0, minIdx, tokenStartIdx - 4096);
    let i = tokenStartIdx - 1;
    let expectOp = initialExpectOp;
    let prevOp = '';
    let lastAtomFirstChar = '';
    let condColonDepth = 0;
    let condExtendsPending = 0;

    const skipTemplateBack = () => {
        let tplBrace = 0;
        i -= 1;
        while (i >= floor) {
            const c = masked[i];
            if (c === '}') {
                tplBrace += 1;
            } else if (c === '{') {
                if (tplBrace > 0) tplBrace -= 1;
            } else if (c === '`' && tplBrace === 0) {
                return true;
            }
            i -= 1;
        }
        return false;
    };

    const skipBalancedBack = (closeCh, openCh) => {
        let depth = 1;
        i -= 1;
        while (i >= floor && depth > 0) {
            const c = masked[i];
            if (c === '`') {
                if (!skipTemplateBack()) return false;
                i -= 1;
                continue;
            }
            if (c === '"' || c === "'") {
                const q = c;
                i -= 1;
                while (i >= floor && masked[i] !== q) i -= 1;
                if (i < floor) return false;
                i -= 1;
                continue;
            }
            if (c === closeCh) {
                if (closeCh === '>' && i > floor && masked[i - 1] === '=') {
                    i -= 2;
                    continue;
                }
                depth += 1;
            } else if (c === openCh) {
                depth -= 1;
            }
            i -= 1;
        }
        return depth === 0;
    };

    while (i >= floor) {
        const ch = masked[i];
        if (/\s/.test(ch)) {
            i -= 1;
            continue;
        }
        if (ch === '|' || ch === '&') {
            if (i > floor && masked[i - 1] === ch) return false;
            if (!expectOp) return false;
            expectOp = false;
            prevOp = ch;
            i -= 1;
            continue;
        }
        if (ch === ':') {
            if (i > floor && masked[i - 1] === ':') return false;
            if (!expectOp) return false;
            condColonDepth += 1;
            expectOp = false;
            prevOp = ':';
            i -= 1;
            continue;
        }
        if (ch === '?') {
            if (i > floor && masked[i - 1] === '?') return false;
            if (!expectOp || condColonDepth === 0) return false;
            condColonDepth -= 1;
            condExtendsPending += 1;
            expectOp = false;
            prevOp = '?';
            i -= 1;
            continue;
        }
        if (ch === '.') {
            if (expectOp && /[0-9]/.test(lastAtomFirstChar) && (i === floor || !isIdentContinueAt(masked, i - 1))) {
                prevOp = '';
                i -= 1;
                continue;
            }
            if (!expectOp && isDecimalLiteralDot(masked, floor, i)) {
                let k = i - 1;
                while (k >= floor && /[0-9_]/.test(masked[k])) k -= 1;
                i = k;
                expectOp = true;
                prevOp = '';
                lastAtomFirstChar = '0';
                continue;
            }
            if (!expectOp) return false;
            expectOp = false;
            prevOp = '.';
            i -= 1;
            continue;
        }
        if (ch === '>' && i > floor && masked[i - 1] === '=') {
            if (!expectOp) return false;
            expectOp = false;
            prevOp = '=>';
            i -= 2;
            continue;
        }
        if ((ch === '-' || ch === '+') && expectOp && /[0-9]/.test(lastAtomFirstChar)) {
            if (i > floor && (masked[i - 1] === 'e' || masked[i - 1] === 'E')) {
                let k = i - 2;
                let sawDigit = false;
                while (k >= floor && /[0-9_.]/.test(masked[k])) {
                    if (/[0-9]/.test(masked[k])) sawDigit = true;
                    k -= 1;
                }
                if (sawDigit) {
                    i = k;
                    lastAtomFirstChar = '0';
                    continue;
                }
            }
            if (ch === '-') {
                i -= 1;
                continue;
            }
        }
        if (ch === ')' || ch === '}') {
            if (expectOp) return false;
            if (!skipBalancedBack(ch, ch === ')' ? '(' : '{')) return false;
            expectOp = true;
            prevOp = '';
            lastAtomFirstChar = '';
            continue;
        }
        if (ch === ']') {
            if (expectOp) return false;
            if (!skipBalancedBack(']', '[')) return false;
            let p = i;
            while (p >= floor && /\s/.test(masked[p])) p -= 1;
            if (p >= floor && (masked[p] === ')' || masked[p] === '}' || masked[p] === ']' || masked[p] === '>' || masked[p] === '"' || masked[p] === "'" || masked[p] === '`' || isIdentContinueAt(masked, p))) {
                if (isIdentContinueAt(masked, p)) {
                    let ws = p;
                    while (ws > floor && isIdentContinueAt(masked, ws - 1)) ws -= 1;
                    const w = masked.slice(ws, p + 1);
                    if (w === 'as' || w === 'satisfies' || TS_ASSERTION_TYPE_PREFIX_KWS.has(w)) {
                        expectOp = true;
                        prevOp = '';
                        lastAtomFirstChar = '';
                        continue;
                    }
                }
                expectOp = false;
            } else {
                expectOp = true;
            }
            prevOp = '';
            lastAtomFirstChar = '';
            continue;
        }
        if (ch === '>') {
            if (expectOp) return false;
            if (!skipBalancedBack('>', '<')) return false;
            expectOp = false;
            prevOp = '<';
            lastAtomFirstChar = '';
            continue;
        }
        if (ch === '`') {
            if (expectOp) return false;
            if (!skipTemplateBack()) return false;
            i -= 1;
            expectOp = true;
            prevOp = '';
            lastAtomFirstChar = '';
            continue;
        }
        if (ch === '"' || ch === "'") {
            if (expectOp) return false;
            const q = ch;
            i -= 1;
            while (i >= floor && masked[i] !== q) i -= 1;
            if (i < floor) return false;
            i -= 1;
            expectOp = true;
            prevOp = '';
            lastAtomFirstChar = '';
            continue;
        }
        if (isIdentContinueAt(masked, i)) {
            let ws = i;
            while (ws > floor && isIdentContinueAt(masked, ws - 1)) ws -= 1;
            const word = masked.slice(ws, i + 1);
            let before = ws - 1;
            while (before >= floor && /\s/.test(masked[before])) before -= 1;
            const isMember = before >= floor && ((masked[before] === '.' && !isDecimalLiteralDot(masked, floor, before)) || masked[before] === '#');
            if ((word === 'as' || word === 'satisfies') && !isMember) {
                if (condColonDepth !== 0 || condExtendsPending !== 0) return false;
                if (!((expectOp || prevOp === '|' || prevOp === '&') && before >= floor)) return false;
                if (endsWithValueExprAt(masked, floor, before, -1, true)) return true;
                if (
                    before >= floor + 3 &&
                    masked.slice(before - 3, before + 1) === 'void' &&
                    (before - 3 === floor || !isIdentContinueAt(masked, before - 4))
                ) {
                    i = before - 4;
                    expectOp = true;
                    prevOp = '';
                    lastAtomFirstChar = '';
                    continue;
                }
                if (masked[before] === '>' && !(before > floor && masked[before - 1] === '=')) {
                    let gDepth = 1;
                    let g = before - 1;
                    while (g >= floor && gDepth > 0) {
                        if (masked[g] === '>') {
                            if (!(g > floor && masked[g - 1] === '=')) gDepth += 1;
                        } else if (masked[g] === '<') {
                            gDepth -= 1;
                        }
                        g -= 1;
                    }
                    if (gDepth === 0) {
                        while (g >= floor && /\s/.test(masked[g])) g -= 1;
                        return g >= floor && isIdentContinueAt(masked, g);
                    }
                }
                return false;
            }
            if (word === 'extends' && !isMember) {
                if (!expectOp || condExtendsPending === 0) return false;
                let isInferConstraint = false;
                if (before >= floor && isIdentContinueAt(masked, before)) {
                    let uStart = before;
                    while (uStart > floor && isIdentContinueAt(masked, uStart - 1)) uStart -= 1;
                    let preU = uStart - 1;
                    while (preU >= floor && /\s/.test(masked[preU])) preU -= 1;
                    if (
                        preU >= floor + 4 &&
                        masked.slice(preU - 4, preU + 1) === 'infer' &&
                        (preU - 4 === floor || !isIdentContinueAt(masked, preU - 5))
                    ) {
                        isInferConstraint = true;
                    }
                }
                if (!isInferConstraint) condExtendsPending -= 1;
                i = ws - 1;
                expectOp = false;
                prevOp = 'extends';
                lastAtomFirstChar = '';
                continue;
            }
            if (TS_ASSERTION_TYPE_PREFIX_KWS.has(word) && !isMember) {
                if (!expectOp) return false;
                i = ws - 1;
                expectOp = true;
                prevOp = '';
                lastAtomFirstChar = '';
                continue;
            }
            if (expectOp) return false;
            i = ws - 1;
            expectOp = true;
            prevOp = '';
            lastAtomFirstChar = word[0];
            continue;
        }
        return false;
    }
    return false;
}

function isTsAssertionSubjectEnd(maskedSource, floor, preKwEndIdx, lastClosedGenericEnd, allowTsGenerics, allowJsx = false) {
    if (preKwEndIdx < floor) return false;
    if (endsWithValueExprAt(maskedSource, floor, preKwEndIdx, lastClosedGenericEnd, allowTsGenerics, allowJsx)) {
        return true;
    }
    return (
        allowTsGenerics &&
        preKwEndIdx >= floor + 3 &&
        maskedSource.slice(preKwEndIdx - 3, preKwEndIdx + 1) === 'void' &&
        (preKwEndIdx - 3 === floor || !isIdentContinueAt(maskedSource, preKwEndIdx - 4)) &&
        isInsideTsTypeAssertion(maskedSource, preKwEndIdx - 3, floor, true)
    );
}

function isDefinitelyCallArgList(masked, openParenIdx) {
    if (openParenIdx < 0 || openParenIdx >= masked.length || masked[openParenIdx] !== '(') return false;
    const closeP = findMatchingDelimStrict(masked, openParenIdx, '(', ')');
    if (closeP <= openParenIdx) return false;
    const inner = masked.slice(openParenIdx + 1, closeP);
    if (!inner.trim()) return true; // Zero-arg call `()`
    let pDepth = 0;
    let bDepth = 0;
    let cDepth = 0;
    let lastNonWs = '';
    for (let k = 0; k < inner.length; k++) {
        const ch = inner[k];
        if (/\s/.test(ch)) continue;
        if (pDepth === 0 && bDepth === 0 && cDepth === 0 && ch === '.' && inner[k + 1] === '.' && inner[k + 2] === '.') {
            return true; // Top-level spread arg `(...args)` / `(a, ...rest)`
        }
        if (ch === '(') pDepth += 1;
        else if (ch === ')' && pDepth > 0) pDepth -= 1;
        else if (ch === '[') bDepth += 1;
        else if (ch === ']' && bDepth > 0) bDepth -= 1;
        else if (ch === '{') cDepth += 1;
        else if (ch === '}' && cDepth > 0) cDepth -= 1;
        lastNonWs = ch;
    }
    return lastNonWs === ','; // Trailing comma `(cfg,)`
}

function findAssignmentEnd(maskedSource, startIdx, cleanSource = maskedSource, allowTsGenerics = true, isPython = false, allowJsx = false, explicitJsx = false, precomputedLastGtIdx = undefined, matchedBareJsxOpeners = null, closeRegexScanCache = null, closeRegexSuffixCache = null, jsxGenericArgsCache = null, tsGenericCloseCache = null, assignEndByRhsStart = null, delimInfo = null, openPositionsByTag = null, matchedJsxCloseTags = null) {
    const len = maskedSource.length;
    const rxScanCache = closeRegexScanCache || createJsRegexScanCache();
    const rxSuffixCache = closeRegexSuffixCache || createCloseTagRegexSuffixCache();
    const jsxArgsCache = jsxGenericArgsCache || createJsxGenericArgsCache(delimInfo);
    const tsCloseCache = tsGenericCloseCache || new Map();
    const finishAt = (stopIdx) => {
        const closeIdx = stopIdx >= len ? len - 1 : Math.max(startIdx, stopIdx - 1);
        if (assignEndByRhsStart) {
            assignEndByRhsStart.set(startIdx, { closeIdx, stopIdx });
        }
        return closeIdx;
    };
    let firstNonWsIdx = startIdx;
    while (firstNonWsIdx < len && /\s/.test(maskedSource[firstNonWsIdx])) firstNonWsIdx += 1;
    const lastGtIdx = precomputedLastGtIdx !== undefined
        ? precomputedLastGtIdx
        : (allowTsGenerics ? maskedSource.lastIndexOf('>') : -1);
    let i = startIdx;
    let pDepth = 0;
    let bDepth = 0;
    let cDepth = 0;
    let topQuestionDepth = 0;
    let lastNonWsIdx = -1;
    let nonBangNonWsIdx = -1;
    let lastClosedGenericEnd = -1;
    let lastCloseTagRegexEnd = -1;
    let cachedBangBaseIdx = -1;
    let cachedBangBaseIsValue = false;
    while (i < len) {
        if (
            assignEndByRhsStart &&
            i > startIdx &&
            pDepth === 0 &&
            bDepth === 0 &&
            cDepth === 0 &&
            assignEndByRhsStart.has(i)
        ) {
            const cached = assignEndByRhsStart.get(i);
            const stopIdx = cached && typeof cached === 'object' ? cached.stopIdx : cached;
            if (topQuestionDepth === 0 || stopIdx >= len) {
                return finishAt(stopIdx);
            }
            const stopCh = maskedSource[stopIdx];
            if (stopCh === ':') {
                topQuestionDepth -= 1;
                lastNonWsIdx = stopIdx;
                nonBangNonWsIdx = stopIdx;
                i = stopIdx + 1;
                continue;
            }
            if (
                !isPython &&
                (stopCh === '\n' || stopCh === '\u2028' || stopCh === '\u2029' || (stopCh === '\r' && maskedSource[stopIdx + 1] !== '\n'))
            ) {
                let peekColon = stopIdx + 1;
                while (peekColon < len && /\s/.test(maskedSource[peekColon])) peekColon += 1;
                if (peekColon < len && maskedSource[peekColon] === ':' && maskedSource[peekColon + 1] !== ':') {
                    topQuestionDepth -= 1;
                    lastNonWsIdx = peekColon;
                    nonBangNonWsIdx = peekColon;
                    i = peekColon + 1;
                    continue;
                }
            }
            return finishAt(stopIdx);
        }
        const ch = maskedSource[i];
        if (ch === '\\') {
            if (i + 1 < len && maskedSource[i + 1] === '\n') {
                i += 2;
                continue;
            }
            if (i + 2 < len && maskedSource[i + 1] === '\r' && maskedSource[i + 2] === '\n') {
                i += 3;
                continue;
            }
            lastNonWsIdx = i;
            nonBangNonWsIdx = i;
            i += 1;
            continue;
        }
        if (allowJsx && pDepth === 0 && bDepth === 0 && cDepth === 0 && ch === '<' && maskedSource[i + 1] === '/' && !(matchedJsxCloseTags && matchedJsxCloseTags.has(i))) {
            const closeInfo = findSyntacticJsxCloseTagEnd(maskedSource, i);
            if (closeInfo) {
                const cEnd = closeInfo.cEnd;
                const rxEnd = matchClosingTagJsRegexEnd(maskedSource, i, cEnd, allowTsGenerics, rxScanCache, rxSuffixCache, { openPositionsByTag, delimInfo });
                if (rxEnd > cEnd) {
                    lastCloseTagRegexEnd = rxEnd;
                    lastNonWsIdx = rxEnd - 1;
                    nonBangNonWsIdx = rxEnd - 1;
                    i = rxEnd;
                    continue;
                }
            }
        }
        if (allowTsGenerics && ch === '<' && i < lastGtIdx && pDepth === 0 && bDepth === 0 && cDepth === 0) {
            let closeG;
            if (tsCloseCache.has(i)) {
                closeG = tsCloseCache.get(i);
            } else {
                closeG = findBalancedTsGenericClose(maskedSource, cleanSource, i, 'setter');
                tsCloseCache.set(i, closeG);
            }
            if (closeG > i) {
                lastClosedGenericEnd = closeG;
                lastNonWsIdx = closeG;
                nonBangNonWsIdx = closeG;
                i = closeG + 1;
                continue;
            }
        }
        if (ch === '(' || ch === '[' || ch === '{') {
            if (delimInfo) {
                const closePos = delimInfo.closeByOpen.get(i);
                if (closePos !== undefined) {
                    lastNonWsIdx = closePos;
                    nonBangNonWsIdx = closePos;
                    i = closePos + 1;
                    continue;
                }
                if (pDepth === 0 && bDepth === 0 && cDepth === 0) {
                    const u = getUnclosedDelimInfo(maskedSource, delimInfo);
                    const p0 = u.pBal[i];
                    const b0 = u.bBal[i];
                    const c0 = u.cBal[i];
                    const pickMin = (a, b) => (a >= 0 && (b < 0 || a < b)) ? a : b;
                    const pUnder = firstAtOrAfter(u.pCloseByBal.get(p0 - 1), i + 1);
                    const bUnder = firstAtOrAfter(u.bCloseByBal.get(b0 - 1), i + 1);
                    const cUnder = firstAtOrAfter(u.cCloseByBal.get(c0 - 1), i + 1);
                    const stopPos = pickMin(pUnder, pickMin(bUnder, cUnder));
                    const zeroPos = firstAtOrAfter(u.tripleCloseByBal.get(`${p0},${b0},${c0}`), i + 1);
                    if (zeroPos >= 0 && (stopPos < 0 || zeroPos < stopPos)) {
                        lastNonWsIdx = zeroPos;
                        nonBangNonWsIdx = zeroPos;
                        i = zeroPos + 1;
                        continue;
                    }
                    return finishAt(stopPos >= 0 ? stopPos : len);
                }
            }
            if (ch === '(') pDepth += 1;
            else if (ch === '[') bDepth += 1;
            else cDepth += 1;
        } else if (ch === ')') {
            if (pDepth === 0) return finishAt(i);
            pDepth -= 1;
        } else if (ch === ']') {
            if (bDepth === 0) return finishAt(i);
            bDepth -= 1;
        } else if (ch === '}') {
            if (cDepth === 0) return finishAt(i);
            cDepth -= 1;
        } else if (pDepth === 0 && bDepth === 0 && cDepth === 0) {
            if (ch === ';' || ch === ',') {
                return finishAt(i);
            }
            if (ch === '?') {
                if (
                    maskedSource[i + 1] === '?' ||
                    (maskedSource[i + 1] === '.' && !/[0-9]/.test(maskedSource[i + 2] || ''))
                ) {
                    lastNonWsIdx = i + 1;
                    nonBangNonWsIdx = i + 1;
                    i += 2;
                    continue;
                }
                topQuestionDepth += 1;
            } else if (ch === ':') {
                if (topQuestionDepth === 0) {
                    return finishAt(i);
                }
                topQuestionDepth -= 1;
            } else if (ch === '\n' || ch === '\u2028' || ch === '\u2029' || (ch === '\r' && maskedSource[i + 1] !== '\n')) {
                if (isPython) {
                    return finishAt(i);
                }
                let peek = i + 1;
                while (peek < len && /\s/.test(maskedSource[peek])) peek += 1;
                if (peek >= len) return finishAt(i);
                const afterSlice = maskedSource.slice(peek, peek + 64);
                let prevContinues = false;
                let endsWithBareYield = false;
                let prevEndedWithPostfixUpdate = false;
                let prevEndedWithJsx = false;
                if (lastNonWsIdx < startIdx) {
                    prevContinues = true;
                } else {
                    const lastCh = maskedSource[lastNonWsIdx];
                    const beforeTail = maskedSource.slice(Math.max(startIdx, lastNonWsIdx - 63), lastNonWsIdx + 1);
                    if (/(?:\?\?|\|\||&&|\?\.|[?:*%<=~^|&])$/.test(beforeTail)) {
                        prevContinues = true;
                    } else if (lastCh === '+' || lastCh === '-') {
                        const isDouble = lastNonWsIdx - 1 >= startIdx && maskedSource[lastNonWsIdx - 1] === lastCh;
                        const postfix = isDouble && isPostfixUpdate(maskedSource, firstNonWsIdx, lastNonWsIdx);
                        prevContinues = !postfix;
                        prevEndedWithPostfixUpdate = postfix;
                    } else if (lastCh === '.') {
                        prevContinues =
                            !beforeTail.endsWith('...') &&
                            !isDecimalLiteralDot(maskedSource, firstNonWsIdx, lastNonWsIdx);
                    } else if (lastCh === '/') {
                        if (
                            lastCloseTagRegexEnd > startIdx &&
                            lastCloseTagRegexEnd <= lastNonWsIdx &&
                            /^[\sdgimsuvy]*$/.test(maskedSource.slice(lastCloseTagRegexEnd, lastNonWsIdx))
                        ) {
                            prevContinues = true;
                        } else {
                            prevContinues = isTrailingDivisionSlash(maskedSource, firstNonWsIdx, lastNonWsIdx, allowTsGenerics, allowJsx);
                        }
                    } else if (lastCh === '!') {
                        if (nonBangNonWsIdx < startIdx) {
                            prevContinues = true;
                        } else {
                            if (cachedBangBaseIdx !== nonBangNonWsIdx) {
                                cachedBangBaseIdx = nonBangNonWsIdx;
                                cachedBangBaseIsValue = endsWithValueExprAt(maskedSource, firstNonWsIdx, nonBangNonWsIdx, lastClosedGenericEnd, allowTsGenerics, allowJsx);
                            }
                            prevContinues = !cachedBangBaseIsValue;
                        }
                    } else if (lastCh === '>') {
                        const isJsxSelfClose =
                            allowJsx &&
                            beforeTail.endsWith('/>') &&
                            isTrailingDivisionSlash(maskedSource, firstNonWsIdx, lastNonWsIdx - 1, allowTsGenerics, allowJsx);
                        const isJsxCloseTag = allowJsx && endsWithJsxCloseTag(maskedSource, firstNonWsIdx, lastNonWsIdx);
                        const isJsxEnd = isJsxSelfClose || isJsxCloseTag;
                        prevEndedWithJsx = isJsxEnd;
                        prevContinues =
                            beforeTail.endsWith('=>') ||
                            (lastNonWsIdx !== lastClosedGenericEnd && !isJsxEnd);
                    } else {
                        const kwMatch = beforeTail.match(/(?:^|[^\p{ID_Continue}$])(as|satisfies|await|typeof|new|void|delete|in|instanceof|yield)$/u);
                        if (kwMatch) {
                            const kw = kwMatch[1];
                            const kwStartIdx = lastNonWsIdx + 1 - kw.length;
                            let preKwEndIdx = kwStartIdx - 1;
                            while (preKwEndIdx >= startIdx && /\s/.test(maskedSource[preKwEndIdx])) preKwEndIdx -= 1;
                            const isDecimalDot =
                                preKwEndIdx >= startIdx &&
                                maskedSource[preKwEndIdx] === '.' &&
                                isDecimalLiteralDot(maskedSource, firstNonWsIdx, preKwEndIdx);
                            const isMember = preKwEndIdx >= startIdx && ((maskedSource[preKwEndIdx] === '.' && !isDecimalDot) || maskedSource[preKwEndIdx] === '#');
                            if (!isMember) {
                                if (kw === 'yield') {
                                    endsWithBareYield = true;
                                } else if (kw === 'as' || kw === 'satisfies') {
                                    prevContinues =
                                        allowTsGenerics &&
                                        isTsAssertionSubjectEnd(maskedSource, firstNonWsIdx, preKwEndIdx, lastClosedGenericEnd, allowTsGenerics, allowJsx);
                                } else if (kw === 'in' || kw === 'instanceof') {
                                    prevContinues =
                                        preKwEndIdx >= startIdx &&
                                        endsWithValueExprAt(maskedSource, firstNonWsIdx, preKwEndIdx, lastClosedGenericEnd, allowTsGenerics, allowJsx);
                                } else if (kw === 'void') {
                                    prevContinues = !(allowTsGenerics && isInsideTsTypeAssertion(maskedSource, kwStartIdx, firstNonWsIdx));
                                } else if (kw === 'await') {
                                    const wEnd = scanJsxNameEnd(maskedSource, peek, len, false);
                                    const nextWord = maskedSource.slice(peek, wEnd);
                                    if (AWAIT_STMT_STOP_KWS.has(nextWord)) {
                                        prevContinues = false;
                                    } else if (nextWord === 'import') {
                                        let nextTok = wEnd;
                                        while (nextTok < len && /\s/.test(maskedSource[nextTok])) nextTok += 1;
                                        prevContinues = nextTok < len && (maskedSource[nextTok] === '(' || maskedSource[nextTok] === '.');
                                    } else if (nextWord === 'let') {
                                        let nextTok = wEnd;
                                        while (nextTok < len && /\s/.test(maskedSource[nextTok])) nextTok += 1;
                                        prevContinues = !(
                                            nextTok < len &&
                                            (
                                                maskedSource[nextTok] === '{' ||
                                                maskedSource[nextTok] === '[' ||
                                                (nextTok > wEnd && isIdentStartAt(maskedSource, nextTok))
                                            )
                                        );
                                    } else if (nextWord === 'with') {
                                        let nextTok = wEnd;
                                        while (nextTok < len && /\s/.test(maskedSource[nextTok])) nextTok += 1;
                                        prevContinues = !(nextTok < len && maskedSource[nextTok] === '(');
                                    } else {
                                        prevContinues = true;
                                    }
                                } else {
                                    prevContinues = true;
                                }
                            }
                        }
                    }
                }
                let nextContinues = false;
                let skipToAfterRegexEnd = -1;
                if (endsWithBareYield) {
                    nextContinues = topQuestionDepth > 0 && /^:(?!:)/.test(afterSlice);
                } else {
                    let ltContinues = false;
                    if (maskedSource[peek] === '<') {
                        let isTsGeneric = false;
                        if (allowTsGenerics && peek < lastGtIdx) {
                            let closeG;
                            if (tsCloseCache.has(peek)) {
                                closeG = tsCloseCache.get(peek);
                            } else {
                                closeG = findBalancedTsGenericClose(maskedSource, cleanSource, peek, 'setter');
                                tsCloseCache.set(peek, closeG);
                            }
                            isTsGeneric = closeG > peek;
                        }
                        if (isTsGeneric || !allowJsx) {
                            ltContinues = true;
                        } else if (maskedSource[peek + 1] === '>') {
                            ltContinues = false;
                        } else if (/\s/.test(maskedSource[peek + 1] || '')) {
                            let fragGt = peek + 1;
                            while (fragGt < len && /\s/.test(maskedSource[fragGt])) fragGt += 1;
                            ltContinues = !(fragGt < len && maskedSource[fragGt] === '>');
                        } else if (maskedSource[peek + 1] === '/') {
                            if (matchedJsxCloseTags && matchedJsxCloseTags.has(peek)) {
                                ltContinues = false;
                            } else {
                                const closeInfo = findSyntacticJsxCloseTagEnd(maskedSource, peek);
                                if (!closeInfo) {
                                    ltContinues = true;
                                } else {
                                    const rxEnd = matchClosingTagJsRegexEnd(maskedSource, peek, closeInfo.cEnd, allowTsGenerics, rxScanCache, rxSuffixCache, { openPositionsByTag, delimInfo });
                                    ltContinues = rxEnd > closeInfo.cEnd;
                                    if (ltContinues) skipToAfterRegexEnd = rxEnd;
                                }
                            }
                        } else if (isIdentStartAt(maskedSource, peek + 1)) {
                            const firstCode = maskedSource.charCodeAt(peek + 1);
                            const firstStep =
                                firstCode >= 0xD800 && firstCode <= 0xDBFF &&
                                peek + 2 < len &&
                                maskedSource.charCodeAt(peek + 2) >= 0xDC00 && maskedSource.charCodeAt(peek + 2) <= 0xDFFF
                                    ? 2
                                    : 1;
                            const tEnd = scanJsxNameEnd(maskedSource, peek + 1 + firstStep, len, true);
                            const chAfterTag = tEnd < len ? maskedSource[tEnd] : '';
                            if (chAfterTag === '/' && maskedSource[tEnd + 1] === '>') {
                                ltContinues = false;
                            } else if (chAfterTag === '<' && maskedSource[tEnd + 1] !== '<') {
                                const closeTypeG = findJsxGenericArgsEnd(maskedSource, tEnd, jsxArgsCache);
                                if (closeTypeG <= tEnd) {
                                    ltContinues = true;
                                } else {
                                    let afterG = closeTypeG + 1;
                                    while (afterG < len && /\s/.test(maskedSource[afterG])) afterG += 1;
                                    const gNext = afterG < len ? maskedSource[afterG] : '';
                                    const hasValidAttr =
                                        afterG > closeTypeG + 1 &&
                                        hasValidJsxAttrAt(maskedSource, afterG, len, peek, matchedBareJsxOpeners, allowTsGenerics);
                                    ltContinues = !(
                                        (gNext === '/' && maskedSource[afterG + 1] === '>') ||
                                        gNext === '{' ||
                                        hasValidAttr ||
                                        (gNext === '>' && matchedBareJsxOpeners && matchedBareJsxOpeners.has(peek))
                                    );
                                }
                            } else if (chAfterTag === '>') {
                                ltContinues = !(matchedBareJsxOpeners && matchedBareJsxOpeners.has(peek));
                            } else if (/\s/.test(chAfterTag)) {
                                let aStart = tEnd;
                                while (aStart < len && /\s/.test(maskedSource[aStart])) aStart += 1;
                                const aCh = aStart < len ? maskedSource[aStart] : '';
                                if (aCh === '>') {
                                    ltContinues = !(matchedBareJsxOpeners && matchedBareJsxOpeners.has(peek));
                                } else if (aCh === '{' || (aCh === '/' && maskedSource[aStart + 1] === '>')) {
                                    ltContinues = false;
                                } else if (isIdentStartAt(maskedSource, aStart)) {
                                    ltContinues = !hasValidJsxAttrAt(maskedSource, aStart, len, peek, matchedBareJsxOpeners, allowTsGenerics);
                                } else {
                                    ltContinues = true;
                                }
                            } else {
                                ltContinues = true;
                            }
                        } else {
                            ltContinues = true;
                        }
                    }
                    const nextStartsCallOrIndex =
                        afterSlice[0] === '(' || afterSlice[0] === '[' || afterSlice[0] === '`';
                    const callOrIndexContinues =
                        nextStartsCallOrIndex &&
                        !prevEndedWithPostfixUpdate &&
                        !prevEndedWithJsx &&
                        !(
                            allowTsGenerics &&
                            lastNonWsIdx >= firstNonWsIdx &&
                            isInsideTsTypeAssertion(maskedSource, lastNonWsIdx + 1, firstNonWsIdx, false)
                        );
                    nextContinues =
                        ltContinues ||
                        callOrIndexContinues ||
                        /^(?:\?\?|\?\.|\?|&&|\|\||\|(?!=)|&(?!=)|\^|\.(?!\.\.)|\+(?!\+)|-(?!-)|\*|%|\/(?![/*])|===|!==|==|!=|<=|>=|>|(?:in|instanceof)(?![\p{ID_Continue}$]))/u.test(afterSlice) ||
                        (topQuestionDepth > 0 && /^:(?!:)/.test(afterSlice));
                }
                if (prevContinues || nextContinues) {
                    if (skipToAfterRegexEnd > peek) {
                        lastCloseTagRegexEnd = skipToAfterRegexEnd;
                        lastNonWsIdx = skipToAfterRegexEnd - 1;
                        nonBangNonWsIdx = skipToAfterRegexEnd - 1;
                        i = skipToAfterRegexEnd;
                        continue;
                    }
                    i = peek;
                    continue;
                }
                return finishAt(i);
            }
        }
        if (!/\s/.test(ch)) {
            lastNonWsIdx = i;
            if (ch !== '!') {
                nonBangNonWsIdx = i;
            }
        }
        i += 1;
    }
    return finishAt(len);
}

function unquoteHeaderToken(raw) {
    const s = String(raw || '').trim();
    if (s.length >= 2 && ((s[0] === '"' && s[s.length - 1] === '"') || (s[0] === "'" && s[s.length - 1] === "'"))) {
        return s.slice(1, -1);
    }
    return s;
}

const SSE_CACHE_HEADER_NAMES = new Set(['cache-control', 'x-accel-buffering']);
const SSE_IDENT_SKIP_WORDS = new Set([
    'const', 'let', 'var', 'return', 'new', 'true', 'false', 'null', 'undefined',
    'export', 'default', 'async', 'await', 'function', 'type', 'interface', 'as',
    'res', 'req', 'response', 'headers', 'writeHead', 'setHeader', 'set', 'append',
    'update', 'Headers', 'Response', 'StreamingResponse', 'media_type', 'status',
    'statusText', 'body', 'OK', 'ok', 'True', 'False', 'None'
]);

function findTopLevelColon(maskedEntry) {
    let pDepth = 0;
    let bDepth = 0;
    let cDepth = 0;
    for (let i = 0; i < maskedEntry.length; i++) {
        const ch = maskedEntry[i];
        if (ch === '(') pDepth += 1;
        else if (ch === ')' && pDepth > 0) pDepth -= 1;
        else if (ch === '[') bDepth += 1;
        else if (ch === ']' && bDepth > 0) bDepth -= 1;
        else if (ch === '{') cDepth += 1;
        else if (ch === '}' && cDepth > 0) cDepth -= 1;
        else if (ch === ':' && pDepth === 0 && bDepth === 0 && cDepth === 0) {
            return i;
        }
    }
    return -1;
}

const TS_PAREN_PREFIX_KEYWORDS = new Set(['new', 'readonly', 'keyof', 'typeof', 'extends', 'infer', 'import', 'is']);
const SSE_CACHE_DIRECTIVE_RE = /(?:\b(?:no-cache|no-store|no-transform|must-revalidate|private|public|max-age|s-maxage)\b|['"`]\s*(?:no|yes)\s*['"`])/i;
const TS_PRIMITIVE_TYPE_RE = /^(?:string|number|boolean|unknown|any|never|void|null|undefined|object|symbol|bigint)$/;
const TS_DEFINITE_TYPE_PREFIX_RE = /^(?:keyof|readonly|infer|unique|abstract|import)\b/;
const TS_UTILITY_GENERIC_RE = /^(?:Record|Partial|Required|Readonly|Pick|Omit|Exclude|Extract|ReturnType|Parameters|Awaited|NonNullable|Promise|Array|Map|Set)\s*</;
const TS_INDEXED_TYPE_RE = /^[A-Z][\w$]*\s*\[\s*(?:"[^"]*"|'[^']*'|`[^`]*`|[A-Z](?:[0-9]+|[a-z][\w$]*)?|number|string|symbol|keyof\s+[A-Za-z_$][\w$.]*)\s*\]$/;
const TS_PRIMITIVE_ARROW_RE = /^\(\s*\)\s*=>\s*(?:string|number|boolean|unknown|any|never|void|null|undefined|object|symbol|bigint)$/;
const TS_ARRAY_TYPE_RE = /^(?:[A-Za-z_$][\w$.]*(?:<[A-Za-z0-9_$,\s.|&[\]"'`]+>)?|\([^()]+\))(?:\s*\[\s*\])+$/;
const TS_UNION_INTERSECT_TYPE_RE = /(?:(?<![.$\w])(?:string|number|boolean|unknown|any|never|void|null|undefined|object|symbol|bigint)(?![\w$])|["'`])\s*[|&](?![|&])|(?<![|&])[|&]\s*(?:(?<![.$\w])(?:string|number|boolean|unknown|any|never|void|null|undefined|object|symbol|bigint)(?![\w$])|["'`])|(?<![.$\w])[A-Z](?:[0-9]+|[a-z][\w$]*)?\s*[|&](?![|&])\s*[A-Z](?:[0-9]+|[a-z][\w$]*)?(?![\w$.])/;
const QUOTED_LITERAL_RE = /^(?:"[^"]*"|'[^']*'|`[^`]*`)$/;
const PAREN_QUOTED_LITERAL_RE = /^\(\s*(?:"[^"]*"|'[^']*'|`[^`]*`)\s*\)$/;

function normalizeLineEndings(src) {
    return String(src || '').replace(/\r\n?/g, '\n');
}

function isValidTsTypeSyntax(src) {
    if (!stripTypeScriptTypesFn) return true;
    const s = normalizeLineEndings(src).trim();
    if (!s || s.length > MAX_TS_TYPE_PROBE_CHARS) return false;
    const cacheable = s.length <= MAX_CACHED_PROBE_CHARS;
    if (cacheable && tsTypeSyntaxCache.has(s)) return tsTypeSyntaxCache.get(s);
    let ok = false;
    try {
        const parenOut = stripTypeScriptTypesFn(`type __K = (\n${s}\n);`);
        if (parenOut.trim() === '') {
            const tupleOut = stripTypeScriptTypesFn(`type __K = [\n${s}\n];`);
            ok = tupleOut.trim() === '';
        }
    } catch {
        ok = false;
    }
    if (cacheable) {
        if (tsTypeSyntaxCache.size >= MAX_SYNTAX_CACHE_ENTRIES) tsTypeSyntaxCache.clear();
        tsTypeSyntaxCache.set(s, ok);
    }
    return ok;
}

function isPureJsExpressionSyntax(src) {
    if (!stripTypeScriptTypesFn) return false;
    const s = normalizeLineEndings(src).trim();
    if (!s) return false;
    if (s.length > MAX_TS_TYPE_PROBE_CHARS) return true;
    const cacheable = s.length <= MAX_CACHED_PROBE_CHARS;
    if (cacheable && jsExprSyntaxCache.has(s)) return jsExprSyntaxCache.get(s);
    const checkPair = (e1, e2) => {
        try {
            // Compile-only syntax check (vm.Script never executes code)
            new vm.Script(e1);
            new vm.Script(e2);
            return stripTypeScriptTypesFn(e1) === e1 && stripTypeScriptTypesFn(e2) === e2;
        } catch {
            return false;
        }
    };
    const ok =
        checkPair(`(\n${s}\n);`, `[\n${s}\n];`) ||
        checkPair(
            `({ __m() { return (\n${s}\n); } });`,
            `({ __m() { return [\n${s}\n]; } });`
        );
    if (cacheable) {
        if (jsExprSyntaxCache.size >= MAX_SYNTAX_CACHE_ENTRIES) jsExprSyntaxCache.clear();
        jsExprSyntaxCache.set(s, ok);
    }
    return ok;
}

function areAllValidTsTypeArgs(topArgs) {
    if (!Array.isArray(topArgs) || topArgs.length === 0) return false;
    if (!stripTypeScriptTypesFn) {
        return topArgs.every((arg) => Boolean(arg.clean.trim() || arg.masked.trim()));
    }
    return topArgs.every((arg) => isValidTsTypeSyntax(arg.clean));
}

function isPureJsComparisonList(topArgs) {
    if (!stripTypeScriptTypesFn) return true;
    if (!Array.isArray(topArgs) || topArgs.length === 0) return false;
    if (!topArgs.every((arg) => isPureJsExpressionSyntax(arg.clean))) return false;
    const joined = topArgs.map((arg) => normalizeLineEndings(arg.clean).trim()).join('\n,\n');
    if (!joined) return false;
    if (joined.length > MAX_TS_TYPE_PROBE_CHARS + topArgs.length * 2) return true;
    // V8 compile-only check (never executes code; never runs TS stripper on joined `<...>`)
    const checkVm = (code) => {
        try {
            new vm.Script(code);
            return true;
        } catch {
            return false;
        }
    };
    return (
        checkVm(`[\n__a < ${joined}\n> (0)\n];`) ||
        checkVm(`({ __m() { return [\n__a < ${joined}\n> (0)\n]; } });`)
    );
}

function stripTsTypesFromValueExpr(valClean) {
    if (!stripTypeScriptTypesFn || !valClean) return valClean;
    const s = normalizeLineEndings(valClean).trim();
    if (!s || s.length > MAX_TS_TYPE_PROBE_CHARS) return valClean;
    const wrappers = [
        ['const __v = (\n', '\n);'],
        ['async function* __f() { return (\n', '\n); }'],
        ['({ __m() { return (\n', '\n); } });'],
        ['({ async *__m() { return (\n', '\n); } });']
    ];
    if (s.startsWith('...')) {
        wrappers.push(
            ['__f(\n', '\n);'],
            ['async function* __f() { __g(\n', '\n); }'],
            ['({ __m() { __g(\n', '\n); } });'],
            ['({ async *__m() { __g(\n', '\n); } });']
        );
    }
    for (const [pre, suf] of wrappers) {
        try {
            const out = stripTypeScriptTypesFn(`${pre}${s}${suf}`);
            if (out.startsWith(pre) && out.endsWith(suf)) {
                return out.slice(pre.length, out.length - suf.length);
            }
        } catch {
            // Try next context wrapper or fall back cleanly on truncated diff fragments
        }
    }
    return valClean;
}

function isDefinitelyTsTypeArg(arg) {
    let m = arg.masked.trim();
    let c = arg.clean.trim();
    while (m.startsWith('(') && m.endsWith(')') && findMatchingDelim(m, 0, '(', ')') === m.length - 1) {
        m = m.slice(1, -1).trim();
        if (c.startsWith('(') && c.endsWith(')')) {
            c = c.slice(1, -1).trim();
        }
    }
    if (!c) return false;
    if (stripTypeScriptTypesFn) {
        if (!isValidTsTypeSyntax(c)) return false;
        if (!isPureJsExpressionSyntax(c)) return true;
    }
    if (/\?\.(?![0-9])/.test(m) || m.includes('~') || m.includes('^')) return false;
    if (m.startsWith('{') || m.startsWith('[')) return false;
    return (
        TS_PRIMITIVE_TYPE_RE.test(c) ||
        TS_DEFINITE_TYPE_PREFIX_RE.test(m) ||
        TS_UTILITY_GENERIC_RE.test(m) ||
        TS_INDEXED_TYPE_RE.test(m) ||
        (!stripTypeScriptTypesFn && TS_ARRAY_TYPE_RE.test(m)) ||
        TS_PRIMITIVE_ARROW_RE.test(c) ||
        TS_UNION_INTERSECT_TYPE_RE.test(m)
    );
}

function findCurrentTopLevelElementEnd(masked, clean, startIdx) {
    let pDepth = 0;
    let bDepth = 0;
    let cDepth = 0;
    for (let i = startIdx; i < masked.length; i++) {
        const ch = masked[i];
        if (ch === '(') pDepth += 1;
        else if (ch === ')' && pDepth > 0) pDepth -= 1;
        else if (ch === '[') bDepth += 1;
        else if (ch === ']' && bDepth > 0) bDepth -= 1;
        else if (ch === '{') cDepth += 1;
        else if (ch === '}' && cDepth > 0) cDepth -= 1;
        else if (ch === '<' && pDepth === 0 && bDepth === 0 && cDepth === 0) {
            const closeG = findBalancedTsGenericClose(masked, clean, i, 'call');
            if (closeG > i) {
                i = closeG;
                continue;
            }
        } else if (ch === ',' && pDepth === 0 && bDepth === 0 && cDepth === 0) {
            return i;
        }
    }
    return masked.length;
}

function isPrecededByQuotedFlatArrayKey(masked, openIdx) {
    let i = openIdx - 1;
    while (i >= 0 && /\s/.test(masked[i])) i -= 1;
    while (i >= 0 && /[\w$.]/.test(masked[i])) i -= 1;
    while (i >= 0 && /\s/.test(masked[i])) i -= 1;
    if (i < 0 || masked[i] !== ',') return false;
    i -= 1;
    while (i >= 0 && /\s/.test(masked[i])) i -= 1;
    if (i < 0) return false;
    const ch = masked[i];
    return ch === '"' || ch === "'" || ch === '`';
}

function hasSwallowedRuntimeSseBoundary(topArgs, contextKind, masked, clean, openIdx, nextIdx, hasDefiniteTsEvidence = false) {
    if (contextKind === 'nestedPair' || contextKind === 'object' || contextKind === 'setter') {
        return false;
    }
    if (topArgs.length < 3) return false;
    if (nextIdx < masked.length && masked[nextIdx] === '(' && isDefinitelyCallArgList(masked, nextIdx)) {
        return false;
    }

    const classifySseKey = (cleanArg) => {
        if (!QUOTED_LITERAL_RE.test(cleanArg)) return null;
        const k = unquoteHeaderToken(cleanArg).trim().toLowerCase();
        if (k === 'content-type') return 'mime';
        if (SSE_CACHE_HEADER_NAMES.has(k)) return 'cache';
        return null;
    };

    const containerHasSseEntry = (arg) => {
        const lead = arg.masked[0];
        if (lead !== '{' && lead !== '[') return false;
        const probe = [];
        extractHeaderEntriesFromContainer(arg.masked, arg.clean, 0, probe, false);
        return probe.length > 0;
    };

    if (contextKind === 'call') {
        for (let k = 1; k < topArgs.length - 1; k++) {
            if (containerHasSseEntry(topArgs[k])) return true;
        }
        return false;
    }

    if (contextKind === 'array') {
        const precededByQuotedFlatKey = isPrecededByQuotedFlatArrayKey(masked, openIdx);
        if (!precededByQuotedFlatKey) {
            for (let k = 1; k < topArgs.length - 1; k++) {
                if (topArgs[k].masked.startsWith('[') && containerHasSseEntry(topArgs[k])) {
                    return true;
                }
            }
        }

        if (hasDefiniteTsEvidence || topArgs.some(isDefinitelyTsTypeArg)) {
            return false;
        }

        let postParenKind = '';
        let elemCleanTail = '';
        if (nextIdx < masked.length && masked[nextIdx] === '(') {
            const closeP = findMatchingDelim(masked, nextIdx, '(', ')');
            if (closeP > nextIdx && masked[closeP] === ')') {
                let p = closeP + 1;
                while (p < masked.length && /\s/.test(masked[p])) p += 1;
                const elemEnd = findCurrentTopLevelElementEnd(masked, clean, closeP + 1);
                if (p < elemEnd) {
                    const elemMaskedTail = masked.slice(p, elemEnd);
                    elemCleanTail = clean.slice(p, elemEnd);
                    const startsWithTsAssert = /^(?:as|satisfies)\b/.test(elemMaskedTail);
                    if (elemMaskedTail.startsWith('?') && !elemMaskedTail.startsWith('??') && !/^\?\.(?![0-9])/.test(elemMaskedTail)) {
                        postParenKind = 'ternary';
                    } else if (
                        !elemMaskedTail.startsWith('??') &&
                        (
                            elemMaskedTail.startsWith('&&') ||
                            elemMaskedTail.startsWith('||') ||
                            /^(?:===|!==|==|!=|>=|<=|>|<)/.test(elemMaskedTail) ||
                            startsWithTsAssert
                        )
                    ) {
                        let tp = 0;
                        let tb = 0;
                        let tc = 0;
                        let foundLogical = false;
                        for (let j = 0; j < elemMaskedTail.length; j++) {
                            const c = elemMaskedTail[j];
                            if (c === '(') tp += 1;
                            else if (c === ')' && tp > 0) tp -= 1;
                            else if (c === '[') tb += 1;
                            else if (c === ']' && tb > 0) tb -= 1;
                            else if (c === '{') tc += 1;
                            else if (c === '}' && tc > 0) tc -= 1;
                            else if (tp === 0 && tb === 0 && tc === 0) {
                                if (c === '?' && (elemMaskedTail[j + 1] === '?' || (elemMaskedTail[j + 1] === '.' && !/[0-9]/.test(elemMaskedTail[j + 2] || '')))) {
                                    j += 1;
                                    continue;
                                }
                                if (c === '?') {
                                    postParenKind = 'ternary';
                                    break;
                                }
                                if ((c === '&' && elemMaskedTail[j + 1] === '&') || (c === '|' && elemMaskedTail[j + 1] === '|')) {
                                    foundLogical = true;
                                    j += 1;
                                    continue;
                                }
                            }
                        }
                        if (!postParenKind && foundLogical && !startsWithTsAssert) {
                            postParenKind = 'logical';
                        }
                    }
                }
            }
        }

        for (let k = 1; k < topArgs.length - 1; k++) {
            const kind = classifySseKey(topArgs[k].clean);
            if (!kind) continue;
            const valArg = topArgs[k + 1];
            if (k + 1 < topArgs.length - 1) {
                if (kind === 'mime' && SSE_MIME_RE.test(valArg.clean)) return true;
                if (kind === 'cache' && (QUOTED_LITERAL_RE.test(valArg.clean) || PAREN_QUOTED_LITERAL_RE.test(valArg.clean))) return true;
            } else if (postParenKind) {
                if (kind === 'mime' && SSE_MIME_RE.test(elemCleanTail)) return true;
                if (kind === 'cache') {
                    if (postParenKind === 'ternary') return true;
                    if (postParenKind === 'logical' && SSE_CACHE_DIRECTIVE_RE.test(elemCleanTail)) return true;
                }
            }
        }
    }

    return false;
}

function findBalancedTsGenericClose(masked, clean, openIdx, contextKind = 'call') {
    if (openIdx <= 0) return -1;
    const isAdjacentIdent = isIdentContinueAt(masked, openIdx - 1);
    const isIndexedGenericCallee = !isAdjacentIdent && (masked[openIdx - 1] === ']' || masked[openIdx - 1] === ')');
    let preEnd = openIdx - 1;
    while (preEnd >= 0 && /\s/.test(masked[preEnd])) preEnd -= 1;
    if (preEnd < 0) return -1;
    const isOptionalGenericCall = !isAdjacentIdent && !isIndexedGenericCallee &&
        masked[preEnd] === '.' && preEnd - 1 >= 0 && masked[preEnd - 1] === '?';
    let bangStripEnd = preEnd;
    let sawBang = false;
    while (bangStripEnd >= 0 && masked[bangStripEnd] === '!') {
        sawBang = true;
        bangStripEnd -= 1;
        while (bangStripEnd >= 0 && /\s/.test(masked[bangStripEnd])) bangStripEnd -= 1;
    }
    const isNonNullGenericCallee = !isAdjacentIdent && !isIndexedGenericCallee && !isOptionalGenericCall &&
        sawBang && bangStripEnd >= 0 &&
        endsWithCalleeExpr(masked.slice(Math.max(0, bangStripEnd - 95), bangStripEnd + 1));
    let isInTsTypeContext = false;
    if (isIdentContinueAt(masked, preEnd)) {
        let identStart = preEnd;
        while (identStart > 0 && isIdentContinueAt(masked, identStart - 1)) identStart -= 1;
        isInTsTypeContext = isInsideTsTypeAssertion(masked, identStart, Math.max(0, identStart - 4096));
    }
    const isSpacedTsTypeAssert = !isAdjacentIdent && !isIndexedGenericCallee && !isOptionalGenericCall && !isNonNullGenericCallee &&
        /\s/.test(masked[openIdx - 1]) && isInTsTypeContext;
    const isSpacedGenericCallee = !isAdjacentIdent && !isIndexedGenericCallee && !isOptionalGenericCall && !isNonNullGenericCallee && !isSpacedTsTypeAssert &&
        /\s/.test(masked[openIdx - 1]) &&
        endsWithCalleeExpr(masked.slice(Math.max(0, preEnd - 95), preEnd + 1));
    if (!isAdjacentIdent && !isIndexedGenericCallee && !isOptionalGenericCall && !isNonNullGenericCallee && !isSpacedTsTypeAssert && !isSpacedGenericCallee) return -1;

    let aDepth = 1;
    let pDepth = 0;
    let bDepth = 0;
    let cDepth = 0;
    let prevNonWs = '<';
    let hasExtendsAtTop = false;
    let hasCondQuestionAtTop = false;
    const delimStack = [];
    let topArgStart = openIdx + 1;
    const topArgs = [];

    for (let i = openIdx + 1; i < masked.length; i++) {
        const ch = masked[i];
        if (/\s/.test(ch)) continue;
        if (!isOptionalGenericCall && cDepth === 0) {
            if (ch === '~' || ch === '^' || ch === '!') return -1;
            if (ch === '?' && masked[i + 1] === '.' && !/[0-9]/.test(masked[i + 2] || '')) return -1;
        }
        if (!isOptionalGenericCall && pDepth === 0 && bDepth === 0 &&
            ch === '.' && masked[i + 1] === '.' && masked[i + 2] === '.') {
            return -1;
        }
        if (!isOptionalGenericCall && (pDepth > 0 || bDepth > 0) && cDepth === 0) {
            if (ch === ',' && delimStack.length > 0) {
                delimStack[delimStack.length - 1].hasExtends = false;
            }
            if (ch === ';' || ch === '+' || ch === '*' || ch === '/' || ch === '%') return -1;
            if (ch === '-' && /[\w$)\]]/.test(prevNonWs)) return -1;
            if ((ch === '&' && masked[i + 1] === '&') || (ch === '|' && masked[i + 1] === '|')) return -1;
            if (ch === '?' && masked[i + 1] === '?') return -1;
            if (ch === '=' && masked[i + 1] === '=') return -1;
            if (ch === '!' && masked[i + 1] === '=') return -1;
            if (ch === '=' && masked[i + 1] !== '>' && (delimStack.length === 0 || delimStack[delimStack.length - 1].kind !== '<')) {
                return -1;
            }
            if (
                delimStack.length > 0 &&
                ch === 'e' &&
                masked.startsWith('extends', i) &&
                !/[\w$]/.test(masked[i - 1] || '') &&
                !/[\w$]/.test(masked[i + 7] || '')
            ) {
                delimStack[delimStack.length - 1].hasExtends = true;
            }
            if (delimStack.length > 0 && ch === '?') {
                let peek = i + 1;
                while (peek < masked.length && /\s/.test(masked[peek])) peek += 1;
                const nextAfterQ = peek < masked.length ? masked[peek] : '';
                const isOptionalToken =
                    nextAfterQ === ':' || nextAfterQ === ',' || nextAfterQ === ')' || nextAfterQ === ']';
                if (!isOptionalToken && !delimStack[delimStack.length - 1].hasExtends) {
                    return -1;
                }
            }
        }
        if (aDepth === 1 && pDepth === 0 && bDepth === 0 && cDepth === 0) {
            if (ch === ';' || ch === '+' || ch === '*' || ch === '/' || ch === '%') return -1;
            if (ch === '-' && /[\w$)\]]/.test(prevNonWs)) return -1;
            if ((ch === '&' && masked[i + 1] === '&') || (ch === '|' && masked[i + 1] === '|')) return -1;
            if (ch === '?' && masked[i + 1] === '?') return -1;
            if (ch === '=' && masked[i + 1] !== '>') return -1;
            if (ch === '!' && masked[i + 1] === '=') return -1;
            if (
                ch === 'e' &&
                masked.startsWith('extends', i) &&
                (i === openIdx + 1 || !/[\w$]/.test(masked[i - 1])) &&
                !/[\w$]/.test(masked[i + 7] || '')
            ) {
                hasExtendsAtTop = true;
            }
            if (ch === '?') {
                if (!hasExtendsAtTop) return -1;
                hasCondQuestionAtTop = true;
            } else if (ch === ':') {
                if (!hasCondQuestionAtTop) return -1;
            } else if (ch === ',') {
                topArgs.push({
                    masked: masked.slice(topArgStart, i).trim(),
                    clean: clean.slice(topArgStart, i).trim()
                });
                topArgStart = i + 1;
                hasExtendsAtTop = false;
                hasCondQuestionAtTop = false;
            }
        }
        if (ch === '(') {
            if (!isOptionalGenericCall && cDepth === 0 && /[\w$]/.test(prevNonWs)) {
                let wEnd = i - 1;
                while (wEnd > openIdx && /\s/.test(masked[wEnd])) wEnd -= 1;
                let wStart = wEnd;
                while (wStart > openIdx && /[\w$]/.test(masked[wStart])) wStart -= 1;
                const prevWord = masked.slice(wStart + 1, wEnd + 1);
                if (prevWord && !TS_PAREN_PREFIX_KEYWORDS.has(prevWord)) return -1;
            }
            delimStack.push({ kind: '(', hasExtends: false });
            pDepth += 1;
        }
        else if (ch === ')') {
            if (pDepth === 0) return -1;
            if (delimStack.length === 0 || delimStack[delimStack.length - 1].kind !== '(') return -1;
            delimStack.pop();
            pDepth -= 1;
        } else if (ch === '[') {
            delimStack.push({ kind: '[', hasExtends: false });
            bDepth += 1;
        } else if (ch === ']') {
            if (bDepth === 0) return -1;
            if (delimStack.length === 0 || delimStack[delimStack.length - 1].kind !== '[') return -1;
            delimStack.pop();
            bDepth -= 1;
        } else if (ch === '{') cDepth += 1;
        else if (ch === '}') {
            if (cDepth === 0) return -1;
            cDepth -= 1;
        } else if (ch === '<') {
            if (aDepth >= 128) return -1;
            delimStack.push({ kind: '<', hasExtends: false });
            aDepth += 1;
        } else if (ch === '>') {
            if (prevNonWs === '=') {
                // Skip arrow token `=>` inside generic parameter list
            } else {
                aDepth -= 1;
                if (aDepth > 0) {
                    if (delimStack.length === 0 || delimStack[delimStack.length - 1].kind !== '<') return -1;
                    delimStack.pop();
                } else if (aDepth === 0) {
                    topArgs.push({
                        masked: masked.slice(topArgStart, i).trim(),
                        clean: clean.slice(topArgStart, i).trim()
                    });
                    if (i === openIdx + 1) return -1; // Reject empty `<>`
                    if (pDepth !== 0 || bDepth !== 0 || cDepth !== 0) return -1;
                    let hasTrailingComma = false;
                    const lastArg = topArgs[topArgs.length - 1];
                    if (topArgs.length >= 2 && lastArg && !lastArg.clean && !lastArg.masked) {
                        topArgs.pop();
                        hasTrailingComma = true;
                    }
                    if (!areAllValidTsTypeArgs(topArgs)) return -1;
                    const hasDefiniteTsEvidence =
                        hasTrailingComma ||
                        (stripTypeScriptTypesFn !== null && !isPureJsComparisonList(topArgs)) ||
                        topArgs.some(isDefinitelyTsTypeArg);
                    let nextIdx = i + 1;
                    while (nextIdx < masked.length && /\s/.test(masked[nextIdx])) nextIdx += 1;
                    if (isOptionalGenericCall) {
                        return (nextIdx < masked.length && masked[nextIdx] === '(') ? i : -1;
                    }
                    if (isNonNullGenericCallee) {
                        if (nextIdx >= masked.length) return -1;
                        if (masked[nextIdx] === '`') {
                            return (contextKind !== 'array' || hasDefiniteTsEvidence) ? i : -1;
                        }
                        if (masked[nextIdx] !== '(') return -1;
                        if (contextKind === 'array' && !isDefinitelyCallArgList(masked, nextIdx) && !hasDefiniteTsEvidence) {
                            return -1;
                        }
                    } else if (isIndexedGenericCallee || isSpacedGenericCallee) {
                        if (nextIdx >= masked.length) return -1;
                        if (masked[nextIdx] === '`') {
                            if (contextKind === 'array' && !hasDefiniteTsEvidence) return -1;
                        } else {
                            if (masked[nextIdx] !== '(') return -1;
                            if (contextKind !== 'nestedPair' && !isDefinitelyCallArgList(masked, nextIdx) && !hasDefiniteTsEvidence) {
                                return -1;
                            }
                        }
                    }
                    if (!isInTsTypeContext && hasSwallowedRuntimeSseBoundary(topArgs, contextKind, masked, clean, openIdx, nextIdx, hasDefiniteTsEvidence)) {
                        return -1;
                    }
                    if (nextIdx >= masked.length) return i;
                    const nextCh = masked[nextIdx];
                    const tail = masked.slice(nextIdx);
                    if (nextCh === '(') return i;
                    if (nextCh === '`' && !isInTsTypeContext && (contextKind !== 'array' || hasDefiniteTsEvidence)) return i;
                    if (nextCh === '[') {
                        return isInTsTypeContext ? i : -1;
                    }
                    if (',)]}|&?:;'.includes(nextCh)) return i;
                    if (tail.startsWith('=>') || /^(?:as|satisfies)\b/.test(tail)) return i;
                    if (isInTsTypeContext) {
                        if (/[\n\r\u2028\u2029]/.test(masked.slice(i + 1, nextIdx))) return i;
                        if ('=!<>+-*/%^'.includes(nextCh) || /^(?:in|instanceof)\b/.test(tail)) return i;
                    }
                    return -1;
                }
            }
        }
        prevNonWs = ch;
    }
    return -1;
}

function splitTopLevelArgsWithOffsets(maskedArgList, cleanArgList, allowTsGenerics = true, contextKind = 'call') {
    const args = [];
    let start = 0;
    let pDepth = 0;
    let bDepth = 0;
    let cDepth = 0;
    for (let i = 0; i < maskedArgList.length; i++) {
        const ch = maskedArgList[i];
        if (ch === '(') pDepth += 1;
        else if (ch === ')' && pDepth > 0) pDepth -= 1;
        else if (ch === '[') bDepth += 1;
        else if (ch === ']' && bDepth > 0) bDepth -= 1;
        else if (ch === '{') cDepth += 1;
        else if (ch === '}' && cDepth > 0) cDepth -= 1;
        else if (allowTsGenerics && ch === '<' && pDepth === 0 && bDepth === 0 && cDepth === 0) {
            const closeGeneric = findBalancedTsGenericClose(maskedArgList, cleanArgList, i, contextKind);
            if (closeGeneric > i) {
                i = closeGeneric;
                continue;
            }
        }
        else if (ch === ',' && pDepth === 0 && bDepth === 0 && cDepth === 0) {
            args.push({
                masked: maskedArgList.slice(start, i),
                clean: cleanArgList.slice(start, i),
                offset: start
            });
            start = i + 1;
        }
    }
    const tailMasked = maskedArgList.slice(start);
    const tailClean = cleanArgList.slice(start);
    if (tailMasked.trim() || tailClean.trim() || args.length > 0) {
        args.push({ masked: tailMasked, clean: tailClean, offset: start });
    }
    return args;
}

function recordHeaderPairEntry(out, rawKey, valClean, absStart, absEnd, allowTsGenerics = false) {
    const keyLower = unquoteHeaderToken(rawKey).trim().toLowerCase();
    if (keyLower === 'content-type') {
        if (SSE_MIME_RE.test(valClean)) {
            const effectiveVal = allowTsGenerics ? stripTsTypesFromValueExpr(valClean) : valClean;
            if (SSE_MIME_RE.test(effectiveVal)) {
                out.push({ kind: 'mime', startOffset: absStart, endOffset: absEnd });
            }
        }
    } else if (SSE_CACHE_HEADER_NAMES.has(keyLower)) {
        out.push({ kind: 'cache', startOffset: absStart, endOffset: absEnd });
    }
}

const TS_TYPE_PREFIX_KEYWORDS = new Set(['readonly', 'keyof', 'typeof', 'infer', 'unique', 'new', 'abstract', 'import']);

function isBalancedTsTypeSuffix(trailingMasked) {
    const s = String(trailingMasked || '').trim();
    if (!s) return true;
    const kwRe = /^(?:as|satisfies)\b/;
    if (!kwRe.test(s)) return false;

    let i = 0;
    let pDepth = 0;
    let bDepth = 0;
    let cDepth = 0;
    let aDepth = 0;
    let sawTypeToken = false;
    let awaitingTypeAfterKw = false;
    let prevNonWs = '';
    let prevWasIdent = false;
    let prevWasImportKw = false;
    let topParenFromImport = false;
    let prevWasImportParen = false;

    while (i < s.length) {
        const ch = s[i];
        if (/\s/.test(ch)) {
            i += 1;
            continue;
        }
        const atTop = pDepth === 0 && bDepth === 0 && cDepth === 0 && aDepth === 0;
        if (atTop) {
            if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '%' ||
                ch === '?' || ch === ';' || ch === ',' || ch === '~' || ch === '^' || ch === '!') {
                return false;
            }
            if (ch === '&' && s[i + 1] === '&') return false;
            if (ch === '|' && s[i + 1] === '|') return false;
            if (ch === '=') {
                if (s[i + 1] === '>') {
                    i += 2;
                    prevNonWs = '>';
                    prevWasIdent = false;
                    prevWasImportKw = false;
                    prevWasImportParen = false;
                    sawTypeToken = true;
                    continue;
                }
                return false;
            }
            if (ch === '.' && (prevNonWs === ']' || prevNonWs === '}' || (prevNonWs === ')' && !prevWasImportParen))) {
                return false;
            }
            if (ch === '(' && (prevWasIdent || prevNonWs === '>' || prevNonWs === ']' || prevNonWs === ')')) {
                return false;
            }
            if (/[A-Za-z_$]/.test(ch)) {
                let end = i + 1;
                while (end < s.length && /[\w$]/.test(s[end])) end += 1;
                const word = s.slice(i, end);
                if ((word === 'as' || word === 'satisfies') && prevNonWs !== '.') {
                    if (awaitingTypeAfterKw) return false;
                    awaitingTypeAfterKw = true;
                    i = end;
                    prevNonWs = word[word.length - 1];
                    prevWasIdent = false;
                    prevWasImportKw = false;
                    prevWasImportParen = false;
                    continue;
                }
                if (TS_TYPE_PREFIX_KEYWORDS.has(word) && prevNonWs !== '.') {
                    awaitingTypeAfterKw = true;
                    i = end;
                    prevNonWs = word[word.length - 1];
                    prevWasIdent = false;
                    prevWasImportKw = word === 'import';
                    prevWasImportParen = false;
                    continue;
                }
                awaitingTypeAfterKw = false;
                sawTypeToken = true;
                i = end;
                prevNonWs = word[word.length - 1];
                prevWasIdent = true;
                prevWasImportKw = false;
                prevWasImportParen = false;
                continue;
            }
        }
        let closedImportParen = false;
        if (ch === '(') {
            if (atTop) {
                topParenFromImport = prevWasImportKw;
                prevWasImportKw = false;
                prevWasImportParen = false;
            }
            pDepth += 1;
        } else if (ch === ')') {
            pDepth -= 1;
            if (pDepth < 0) return false;
            if (pDepth === 0 && bDepth === 0 && cDepth === 0 && aDepth === 0) {
                prevWasImportParen = topParenFromImport;
                closedImportParen = topParenFromImport;
                topParenFromImport = false;
            }
        } else if (ch === '[') bDepth += 1;
        else if (ch === ']') {
            bDepth -= 1;
            if (bDepth < 0) return false;
        } else if (ch === '{') cDepth += 1;
        else if (ch === '}') {
            cDepth -= 1;
            if (cDepth < 0) return false;
        } else if (ch === '<') aDepth += 1;
        else if (ch === '>') {
            if (prevNonWs === '=') {
                // Allow arrow type `=>` inside nested delimiters
            } else {
                aDepth -= 1;
                if (aDepth < 0) return false;
            }
        }
        if (awaitingTypeAfterKw && (ch === '(' || ch === '[' || ch === '{' || /[0-9]/.test(ch))) {
            awaitingTypeAfterKw = false;
            sawTypeToken = true;
        }
        if (atTop) {
            prevWasImportKw = false;
            if (!closedImportParen) {
                prevWasImportParen = false;
            }
        }
        prevNonWs = ch;
        prevWasIdent = /[A-Za-z0-9_$]/.test(ch);
        i += 1;
    }

    return pDepth === 0 && bDepth === 0 && cDepth === 0 && aDepth === 0 && sawTypeToken && !awaitingTypeAfterKw;
}

function extractHeaderEntriesFromContainer(maskedText, cleanText, baseOffset, out, allowTsGenerics = true) {
    const trimmedStart = maskedText.length - maskedText.trimStart().length;
    if (trimmedStart >= maskedText.length) return;
    const opener = maskedText[trimmedStart];
    if (opener === '{') {
        const closeRel = findMatchingDelim(maskedText, trimmedStart, '{', '}');
        const bodyEnd = maskedText[closeRel] === '}' ? closeRel : maskedText.length;
        const bodyMasked = maskedText.slice(trimmedStart + 1, bodyEnd);
        const bodyClean = cleanText.slice(trimmedStart + 1, bodyEnd);
        const bodyAbsOffset = baseOffset + trimmedStart + 1;
        const entries = splitTopLevelArgsWithOffsets(bodyMasked, bodyClean, allowTsGenerics, 'object');
        for (const entry of entries) {
            const colonIdx = findTopLevelColon(entry.masked);
            if (colonIdx === -1) continue;
            const keyClean = entry.clean.slice(0, colonIdx);
            const valMasked = entry.masked.slice(colonIdx + 1);
            const valClean = entry.clean.slice(colonIdx + 1);
            const entryLeadWs = entry.clean.length - entry.clean.trimStart().length;
            const entryTrimEnd = entry.clean.trimEnd().length;
            const absStart = bodyAbsOffset + entry.offset + entryLeadWs;
            const absEnd = Math.max(absStart, bodyAbsOffset + entry.offset + entryTrimEnd - 1);
            const keyLower = unquoteHeaderToken(keyClean).trim().toLowerCase();
            if (keyLower === 'headers') {
                extractHeaderEntriesFromContainer(valMasked, valClean, bodyAbsOffset + entry.offset + colonIdx + 1, out, allowTsGenerics);
            } else {
                recordHeaderPairEntry(out, keyClean, valClean, absStart, absEnd, allowTsGenerics);
            }
        }
    } else if (opener === '[') {
        const closeRel = findMatchingDelim(maskedText, trimmedStart, '[', ']');
        const bodyEnd = maskedText[closeRel] === ']' ? closeRel : maskedText.length;
        const bodyMasked = maskedText.slice(trimmedStart + 1, bodyEnd);
        const bodyClean = cleanText.slice(trimmedStart + 1, bodyEnd);
        const bodyAbsOffset = baseOffset + trimmedStart + 1;
        const items = splitTopLevelArgsWithOffsets(bodyMasked, bodyClean, allowTsGenerics, 'array');
        const nonEmptyItems = items.filter((item) => item.masked.trim() || item.clean.trim());
        const nonSpreadItems = nonEmptyItems.filter((item) => !item.masked.trimStart().startsWith('...'));
        const parseNestedHeaderPair = (item) => {
            const lead = item.masked.length - item.masked.trimStart().length;
            const pairOpen = item.masked[lead];
            if (pairOpen !== '[' && pairOpen !== '(') return null;
            const pairCloseCh = pairOpen === '[' ? ']' : ')';
            const pairCloseRel = findMatchingDelim(item.masked, lead, pairOpen, pairCloseCh);
            if (item.masked[pairCloseRel] !== pairCloseCh) return null;
            if (!isBalancedTsTypeSuffix(item.masked.slice(pairCloseRel + 1))) return null;
            const pairArgs = splitTopLevelArgsWithOffsets(
                item.masked.slice(lead + 1, pairCloseRel),
                item.clean.slice(lead + 1, pairCloseRel),
                allowTsGenerics,
                'nestedPair'
            ).filter((arg) => arg.masked.trim() || arg.clean.trim());
            if (pairArgs.length !== 2) return null;
            const absStart = bodyAbsOffset + item.offset + lead;
            const absEnd = Math.max(absStart, bodyAbsOffset + item.offset + pairCloseRel);
            return {
                keyClean: pairArgs[0].clean,
                valClean: pairArgs[1].clean,
                absStart,
                absEnd
            };
        };
        const parsedNestedPairs = nonSpreadItems.map(parseNestedHeaderPair).filter(Boolean);
        const hasTopLevelQuotedItem = nonSpreadItems.some((item) => /^['"`]/.test(item.clean.trimStart()));
        if (nonSpreadItems.length > 0 && (parsedNestedPairs.length === nonSpreadItems.length || (parsedNestedPairs.length > 0 && !hasTopLevelQuotedItem))) {
            for (const pair of parsedNestedPairs) {
                recordHeaderPairEntry(out, pair.keyClean, pair.valClean, pair.absStart, pair.absEnd, allowTsGenerics);
            }
        } else if (nonEmptyItems.length >= 2) {
            // Node `res.writeHead(status, [key1, val1, key2, val2, ...])` flat header array
            for (let idx = 0; idx < nonEmptyItems.length; ) {
                const keyItem = nonEmptyItems[idx];
                if (keyItem.masked.trimStart().startsWith('...')) {
                    idx += 1; // Leading / key-position spread represents even-length [k, v] pairs
                    continue;
                }
                if (idx + 1 >= nonEmptyItems.length) break;
                const valItem = nonEmptyItems[idx + 1]; // Value-position spread consumes 1 slot cleanly
                const keyLead = keyItem.clean.length - keyItem.clean.trimStart().length;
                const valTrimEnd = valItem.clean.trimEnd().length;
                const absStart = bodyAbsOffset + keyItem.offset + keyLead;
                const absEnd = Math.max(absStart, bodyAbsOffset + valItem.offset + valTrimEnd - 1);
                recordHeaderPairEntry(out, keyItem.clean, valItem.clean, absStart, absEnd, allowTsGenerics);
                idx += 2;
            }
        }
    }
}

function hasExecutableSseHeaderBoilerplate(maskedSurviving, cleanSurviving, addedLineSet, allowTsGenerics = true, isPython = false, allowJsx = false, explicitJsx = false) {
    if (!maskedSurviving || !cleanSurviving) return false;
    if (!SSE_MIME_RE.test(cleanSurviving)) return false;
    const mimeMatchSpans = [];
    const mimeScanRe = /text\/event-stream/gi;
    let mm;
    while ((mm = mimeScanRe.exec(cleanSurviving)) !== null) {
        mimeMatchSpans.push({ start: mm.index, end: mm.index + mm[0].length });
    }
    const lineStarts = addedLineSet ? buildLineStarts(maskedSurviving) : null;
    const slices = [];
    const seenSliceRanges = new Set();
    const sinkReferencedIds = new Set();

    const addSlice = (kind, startOffset, closeIdx, payloadStartOffset = startOffset) => {
        const key = `${kind}:${startOffset}:${closeIdx}`;
        if (seenSliceRanges.has(key)) return;
        seenSliceRanges.add(key);
        slices.push({
            kind,
            startOffset,
            payloadStartOffset,
            closeIdx,
            cleanText: cleanSurviving.slice(payloadStartOffset, closeIdx + 1),
            maskedText: maskedSurviving.slice(payloadStartOffset, closeIdx + 1)
        });
    };

    const lastGtIdx = allowTsGenerics ? maskedSurviving.lastIndexOf('>') : -1;
    let delimInfo = buildBalancedDelimMap(maskedSurviving, allowJsx);
    let closeRegexScanCache = createJsRegexScanCache();
    let closeRegexSuffixCache = createCloseTagRegexSuffixCache();
    let jsxGenericArgsCache = createJsxGenericArgsCache(delimInfo);
    const tsGenericCloseCache = new Map();
    let matchedBareJsxOpeners = null;
    let matchedJsxCloseTags = null;
    let matchedOpenByClose = null;
    let openPositionsByTag = null;
    let openParenByClose = null;
    if (allowJsx && maskedSurviving.includes('</')) {
        openPositionsByTag = buildFlagsOnlyOpenTagIndex(maskedSurviving);
        let headlessJsxEnd = -1;
        for (let jsxPass = 0; jsxPass < 3; jsxPass += 1) {
            matchedBareJsxOpeners = new Set();
            matchedJsxCloseTags = new Set();
            matchedOpenByClose = new Map();
            openParenByClose = new Map();
            const openStacks = new Map();
            const matchedOpenBraces = new Set();
            const matchedCloseBraces = new Set();
            for (const [openIdx, closeIdx] of delimInfo.closeByOpen) {
                if (maskedSurviving[openIdx] === '{') {
                    matchedOpenBraces.add(openIdx);
                    matchedCloseBraces.add(closeIdx);
                }
            }
            const unmatchedBraceStack = [];
            for (let bi = 0; bi < maskedSurviving.length; bi += 1) {
                const bch = maskedSurviving[bi];
                if (bch === '{' && !matchedOpenBraces.has(bi)) {
                    unmatchedBraceStack.push(bi);
                } else if (bch === '}' && !matchedCloseBraces.has(bi) && unmatchedBraceStack.length > 0) {
                    const openBi = unmatchedBraceStack.pop();
                    matchedOpenBraces.add(openBi);
                    matchedCloseBraces.add(bi);
                }
            }
            let firstUnmatchedCloseBrace = maskedSurviving.length;
            for (let bi = 0; bi < maskedSurviving.length; bi += 1) {
                if (maskedSurviving[bi] === '}' && !matchedCloseBraces.has(bi)) {
                    firstUnmatchedCloseBrace = bi;
                    break;
                }
            }
            const scopeParenStacks = [[]];
            for (let pi = 0; pi < maskedSurviving.length; pi += 1) {
                if (matchedOpenBraces.has(pi)) {
                    scopeParenStacks.push([]);
                } else if (matchedCloseBraces.has(pi) && scopeParenStacks.length > 1) {
                    scopeParenStacks.pop();
                } else {
                    const pch = maskedSurviving[pi];
                    if (pch === '(') {
                        scopeParenStacks[scopeParenStacks.length - 1].push(pi);
                    } else if (pch === ')') {
                        const curParenStack = scopeParenStacks[scopeParenStacks.length - 1];
                        if (curParenStack.length > 0) {
                            openParenByClose.set(pi, curParenStack.pop());
                        }
                    }
                }
            }
            let braceDepth = 0;
            let lastBraceScanPos = 0;
            let depth0LineHasJsAssign = false;
            const scopeOpenTags = [[]];
            const scopeOpenCounts = [0];
            const unmatchedDepth0Closes = [];
            const advanceBraceDepthTo = (targetIdx) => {
                while (lastBraceScanPos < targetIdx) {
                    if (matchedOpenBraces.has(lastBraceScanPos)) {
                        braceDepth += 1;
                        scopeOpenTags.push([]);
                        scopeOpenCounts.push(0);
                    } else if (matchedCloseBraces.has(lastBraceScanPos) && braceDepth > 0) {
                        const closingDepth = braceDepth;
                        const tagsInScope = scopeOpenTags.pop();
                        scopeOpenCounts.pop();
                        braceDepth -= 1;
                        if (braceDepth === 0) {
                            depth0LineHasJsAssign = false;
                        }
                        for (let k = tagsInScope.length - 1; k >= 0; k -= 1) {
                            const st = openStacks.get(tagsInScope[k].tagName);
                            if (st && st.length > 0 && st[st.length - 1].braceDepth === closingDepth) {
                                st.pop();
                            }
                        }
                    } else if (braceDepth === 0) {
                        const dch = maskedSurviving[lastBraceScanPos];
                        if (isLineTerminatorCh(dch) || dch === '>') {
                            depth0LineHasJsAssign = false;
                        } else if (
                            dch === '=' &&
                            !(lastBraceScanPos > 0 && '=!<>&|+-*/%^?'.includes(maskedSurviving[lastBraceScanPos - 1])) &&
                            maskedSurviving[lastBraceScanPos + 1] !== '=' &&
                            maskedSurviving[lastBraceScanPos + 1] !== '>'
                        ) {
                            depth0LineHasJsAssign = true;
                        }
                    }
                    lastBraceScanPos += 1;
                }
            };
            const unwindScopeToOpener = (topIdx) => {
                const scopeList = scopeOpenTags[braceDepth];
                while (scopeList.length > 0) {
                    const item = scopeList[scopeList.length - 1];
                    if (item.idx < topIdx) break;
                    scopeList.pop();
                    scopeOpenCounts[braceDepth] = Math.max(0, scopeOpenCounts[braceDepth] - 1);
                    if (item.idx > topIdx) {
                        const innerSt = openStacks.get(item.tagName);
                        if (innerSt && innerSt.length > 0 && innerSt[innerSt.length - 1].idx === item.idx) {
                            innerSt.pop();
                        }
                    }
                }
            };
            const pushScopedOpener = (tName, idx, definite, closeGtIdx = -1, tagGtIdx = closeGtIdx) => {
                if (tName !== '' && scopeOpenCounts[braceDepth] === 0) {
                    if (allowTsGenerics && tagGtIdx > idx && isTsGenericFunctionTypeParamList(maskedSurviving, idx, tagGtIdx, delimInfo)) return;
                    let allowAsHeadlessChild = false;
                    if (braceDepth === 0 && idx < headlessJsxEnd) {
                        const tightToIdent = idx > 0 && isIdentContinueAt(maskedSurviving, idx - 1);
                        if (!tightToIdent && !depth0LineHasJsAssign) {
                            let lb = idx;
                            const lbMin = Math.max(0, idx - 256);
                            while (lb > lbMin) {
                                const prevC = maskedSurviving[lb - 1];
                                if (isLineTerminatorCh(prevC) || prevC === '>' || prevC === '}' || prevC === ';') break;
                                lb -= 1;
                            }
                            const segPrefix = maskedSurviving.slice(lb, idx);
                            if (!/\b(?:const|let|var|return|throw)\b/.test(segPrefix)) {
                                allowAsHeadlessChild = true;
                            }
                        }
                    }
                    if (!allowAsHeadlessChild) {
                        if (!canStartJsxInJsCode(maskedSurviving, idx, openParenByClose)) return;
                        if (allowTsGenerics && closeGtIdx > idx && isMultilineTsGenericCall(maskedSurviving, idx, closeGtIdx, openParenByClose)) return;
                    }
                }
                let stack = openStacks.get(tName);
                if (!stack) {
                    stack = [];
                    openStacks.set(tName, stack);
                }
                stack.push({ idx, definite, braceDepth });
                scopeOpenTags[braceDepth].push({ tagName: tName, idx });
                scopeOpenCounts[braceDepth] += 1;
            };
            const tagRe = /<(\/)?(?:([\p{ID_Start}$_][\p{ID_Continue}$.-]*)(?=\s|>|<)|(?=\s*>))/gu;
            let remainingAttrScanBudget = Math.max(65536, maskedSurviving.length * 2);
            let tm;
            while ((tm = tagRe.exec(maskedSurviving)) !== null) {
                advanceBraceDepthTo(tm.index);
                const isClose = tm[1] === '/';
                const tagName = tm[2] || '';
                const afterName = tm.index + tm[0].length;
                if (isClose) {
                    let cEnd = afterName;
                    while (cEnd < maskedSurviving.length && /\s/.test(maskedSurviving[cEnd])) cEnd += 1;
                    if (cEnd < maskedSurviving.length && maskedSurviving[cEnd] === '>') {
                        const stack = openStacks.get(tagName);
                        const rawTop = stack && stack.length > 0 ? stack[stack.length - 1] : null;
                        const topEntry = rawTop && rawTop.braceDepth === braceDepth ? rawTop : null;
                        if (topEntry && topEntry.definite) {
                            stack.pop();
                            unwindScopeToOpener(topEntry.idx);
                            if (topEntry.idx >= 0) {
                                matchedBareJsxOpeners.add(topEntry.idx);
                                matchedOpenByClose.set(tm.index, topEntry.idx);
                            }
                            matchedJsxCloseTags.add(tm.index);
                            continue;
                        }
                        if (matchClosingTagJsRegexEnd(maskedSurviving, tm.index, cEnd, allowTsGenerics, closeRegexScanCache, closeRegexSuffixCache, { openPositionsByTag, delimInfo, openStacks, curCloseTagName: tagName, hasOpenTag: Boolean(topEntry) }) > cEnd) {
                            continue;
                        }
                        if (topEntry) {
                            stack.pop();
                            unwindScopeToOpener(topEntry.idx);
                            if (topEntry.idx >= 0) {
                                matchedBareJsxOpeners.add(topEntry.idx);
                                matchedOpenByClose.set(tm.index, topEntry.idx);
                            }
                            matchedJsxCloseTags.add(tm.index);
                        } else if (braceDepth === 0) {
                            unmatchedDepth0Closes.push(tm.index);
                        }
                    }
                } else if (maskedSurviving[afterName] === '>') {
                    if (tagName === '' && tm.index > 0 && maskedSurviving[tm.index - 1] === '<') {
                        continue;
                    }
                    pushScopedOpener(tagName, tm.index, tagName === '' || isDefiniteJsxOpener(maskedSurviving, tm.index), afterName);
                } else if (maskedSurviving[afterName] === '<' && maskedSurviving[afterName + 1] !== '<') {
                    const closeTypeG = findJsxGenericArgsEnd(maskedSurviving, afterName, jsxGenericArgsCache);
                    if (closeTypeG > afterName) {
                        let afterTypeG = closeTypeG + 1;
                        while (afterTypeG < maskedSurviving.length && /\s/.test(maskedSurviving[afterTypeG])) afterTypeG += 1;
                        if (maskedSurviving[afterTypeG] === '>') {
                            pushScopedOpener(tagName, tm.index, isDefiniteJsxOpener(maskedSurviving, tm.index), afterTypeG);
                            tagRe.lastIndex = afterTypeG + 1;
                        } else if (afterTypeG > closeTypeG + 1) {
                            let scan = afterTypeG;
                            let attrBraceDepth = 0;
                            let foundClose = false;
                            while (scan < maskedSurviving.length && remainingAttrScanBudget > 0) {
                                const sc = maskedSurviving[scan];
                                if (sc === '{') {
                                    attrBraceDepth += 1;
                                } else if (sc === '}' && attrBraceDepth > 0) {
                                    attrBraceDepth -= 1;
                                } else if (attrBraceDepth === 0) {
                                    if (sc === ';' || sc === '<') break;
                                    if (sc === '>') {
                                        foundClose = maskedSurviving[scan - 1] !== '/';
                                        break;
                                    }
                                }
                                scan += 1;
                                remainingAttrScanBudget -= 1;
                            }
                            if (foundClose) {
                                pushScopedOpener(tagName, tm.index, isDefiniteJsxOpener(maskedSurviving, tm.index), -1, scan);
                                tagRe.lastIndex = closeTypeG + 1;
                            }
                        }
                    }
                } else if (/\s/.test(maskedSurviving[afterName] || '')) {
                    let firstAttr = afterName;
                    while (firstAttr < maskedSurviving.length && /\s/.test(maskedSurviving[firstAttr])) firstAttr += 1;
                    if (maskedSurviving[firstAttr] === '>') {
                        if (tagName === '' && tm.index > 0 && maskedSurviving[tm.index - 1] === '<') {
                            continue;
                        }
                        pushScopedOpener(tagName, tm.index, tagName === '' || isDefiniteJsxOpener(maskedSurviving, tm.index), firstAttr);
                        continue;
                    }
                    let scan = afterName;
                    let attrBraceDepth = 0;
                    let foundClose = false;
                    while (scan < maskedSurviving.length && remainingAttrScanBudget > 0) {
                        const sc = maskedSurviving[scan];
                        if (sc === '{') {
                            attrBraceDepth += 1;
                        } else if (sc === '}' && attrBraceDepth > 0) {
                            attrBraceDepth -= 1;
                        } else if (attrBraceDepth === 0) {
                            if (sc === ';' || sc === '<') break;
                            if (sc === '>') {
                                foundClose = maskedSurviving[scan - 1] !== '/';
                                break;
                            }
                        }
                        scan += 1;
                        remainingAttrScanBudget -= 1;
                    }
                    if (foundClose) {
                        pushScopedOpener(tagName, tm.index, isDefiniteJsxOpener(maskedSurviving, tm.index), -1, scan);
                    }
                }
            }
            let discoveredHeadlessEnd = false;
            if (headlessJsxEnd < 0 && unmatchedDepth0Closes.length >= 2) {
                let validCount = 0;
                let lastValidClose = -1;
                for (let ui = 0; ui < unmatchedDepth0Closes.length; ui += 1) {
                    if (unmatchedDepth0Closes[ui] < firstUnmatchedCloseBrace) {
                        validCount += 1;
                        lastValidClose = unmatchedDepth0Closes[ui];
                    }
                }
                if (validCount >= 2) {
                    headlessJsxEnd = lastValidClose;
                    discoveredHeadlessEnd = true;
                }
            }
            let maskedChanged = false;
            if (matchedBareJsxOpeners.size > 0) {
                const maskedForSse = maskRawJsxTextDelims(maskedSurviving, matchedBareJsxOpeners, matchedOpenByClose, jsxGenericArgsCache);
                if (maskedForSse !== maskedSurviving) {
                    maskedSurviving = maskedForSse;
                    delimInfo = buildBalancedDelimMap(maskedSurviving, allowJsx);
                    jsxGenericArgsCache = createJsxGenericArgsCache(delimInfo);
                    closeRegexScanCache = createJsRegexScanCache();
                    closeRegexSuffixCache = createCloseTagRegexSuffixCache();
                    maskedChanged = true;
                }
            }
            if (maskedChanged || discoveredHeadlessEnd) {
                continue;
            }
            break;
        }
    }

    // 1. Call-site header sinks (`writeHead`, `setHeader`, `new Headers`, `new Response`, `StreamingResponse`, `Response`, `.set`, `.append`, `.update`)
    const callSiteRe = /(?:\b(?:writeHead|setHeader|new\s+Headers|new\s+Response|StreamingResponse|Response)\s*\(|\.(?:set|append|update)\s*\()/gi;
    let m;
    while ((m = callSiteRe.exec(maskedSurviving)) !== null) {
        const matched = m[0];
        const openIdx = m.index + matched.length - 1;
        const closeIdx = findMatchingDelim(maskedSurviving, openIdx, '(', ')');
        const isSetterCall = /\bsetHeader\s*\($/i.test(matched) || /\.(?:set|append)\s*\($/i.test(matched);
        addSlice(isSetterCall ? 'setter' : 'call', m.index, closeIdx, openIdx);

        // Collect bare identifier references inside sink call arguments (to link `const hdrs = {...}; res.writeHead(200, hdrs);`)
        const maskedArgs = maskedSurviving.slice(openIdx + 1, maskedSurviving[closeIdx] === ')' ? closeIdx : maskedSurviving.length);
        const idRe = /\b([A-Za-z_$][\w$]*)\b/g;
        let idm;
        while ((idm = idRe.exec(maskedArgs)) !== null) {
            const name = idm[1];
            if (!SSE_IDENT_SKIP_WORDS.has(name)) {
                sinkReferencedIds.add(name);
            }
        }
    }

    // 2. Object property `headers: { ... }` or `headers: [ ... ]`
    const propHeadersRe = /\b[\w$]*headers[\w$]*\s*:\s*([\[{])/gi;
    while ((m = propHeadersRe.exec(maskedSurviving)) !== null) {
        const opener = m[1];
        const openIdx = m.index + m[0].length - 1;
        const closeCh = opener === '{' ? '}' : ']';
        const closeIdx = findMatchingDelim(maskedSurviving, openIdx, opener, closeCh);
        addSlice('container', m.index, closeIdx, openIdx);
    }

    // 3. Variable assignments (supports block boundaries `{ const hdrs = ... }`, balanced TS type annotations
    //    including multiline `{...}` / `<...>` / `;`, AND arbitrary variable names referenced in an executable header sink)
    const assignHeadRe = /(?:^|[;\n{}])[^\S\r\n\u2028\u2029]*(?:export\s+)?(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)/gm;
    while ((m = assignHeadRe.exec(maskedSurviving)) !== null) {
        const varName = m[1];
        if (varName === 'type' || varName === 'interface' || varName === 'return') continue;
        if (!/headers/i.test(varName) && !sinkReferencedIds.has(varName)) continue;

        let pos = m.index + m[0].length;
        const srcLen = maskedSurviving.length;
        while (pos < srcLen && (maskedSurviving[pos] === ' ' || maskedSurviving[pos] === '\t')) pos += 1;

        if (pos < srcLen && maskedSurviving[pos] === ':') {
            pos += 1;
            let braceDepth = 0;
            let angleDepth = 0;
            let parenDepth = 0;
            let bracketDepth = 0;
            let lastSig = ':';
            while (pos < srcLen) {
                const ch = maskedSurviving[pos];
                const next = pos + 1 < srcLen ? maskedSurviving[pos + 1] : '';
                if (ch === '{') braceDepth += 1;
                else if (ch === '}' && braceDepth > 0) braceDepth -= 1;
                else if (ch === '(') parenDepth += 1;
                else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
                else if (ch === '[') bracketDepth += 1;
                else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;
                else if (ch === '=' && next === '>') {
                    lastSig = '>';
                    pos += 2;
                    continue;
                } else if (ch === '<') {
                    angleDepth += 1;
                } else if (ch === '>' && angleDepth > 0) {
                    angleDepth -= 1;
                } else if (braceDepth === 0 && angleDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
                    if (ch === '=' && next !== '=' && next !== '>') {
                        break;
                    }
                    if (ch === ';' || ch === '}') {
                        pos = -1;
                        break;
                    }
                    if (ch === '\n') {
                        let assignPeek = pos + 1;
                        while (assignPeek < srcLen && /\s/.test(maskedSurviving[assignPeek])) {
                            assignPeek += 1;
                        }
                        const assignCh = assignPeek < srcLen ? maskedSurviving[assignPeek] : '';
                        const assignNext = assignPeek + 1 < srcLen ? maskedSurviving[assignPeek + 1] : '';
                        if (assignCh === '=' && assignNext !== '=' && assignNext !== '>') {
                            pos = assignPeek;
                            break;
                        }
                        const continuesType =
                            lastSig === ':' || lastSig === '|' || lastSig === '&' || lastSig === ',' || lastSig === '?' || lastSig === '<' ||
                            assignCh === '|' || assignCh === '&' || assignCh === '?' || assignCh === ':';
                        if (!continuesType) {
                            pos = -1;
                            break;
                        }
                        pos = assignPeek;
                        continue;
                    }
                }
                if (!/\s/.test(ch)) {
                    lastSig = ch;
                }
                pos += 1;
            }
            if (pos === -1 || pos >= srcLen) continue;
        }

        while (pos < srcLen && /\s/.test(maskedSurviving[pos])) pos += 1;
        if (pos >= srcLen || maskedSurviving[pos] !== '=' || maskedSurviving[pos + 1] === '=' || maskedSurviving[pos + 1] === '>') {
            continue;
        }
        pos += 1;
        while (pos < srcLen && /\s/.test(maskedSurviving[pos])) pos += 1;
        const opener = maskedSurviving[pos];
        if (opener !== '{' && opener !== '[') continue;
        const closeCh = opener === '{' ? '}' : ']';
        const closeIdx = findMatchingDelim(maskedSurviving, pos, opener, closeCh);
        addSlice('container', m.index, closeIdx, pos);
    }

    // 4. Indexed header assignments (supports multiline balanced delimiters & backslash continuations)
    const indexedRe = /\b[\w$]*headers[\w$]*\s*\[([^\]\n]+)\]\s*=(?!=)/gi;
    const indexedMatches = [];
    while ((m = indexedRe.exec(maskedSurviving)) !== null) {
        const bracketOpen = maskedSurviving.indexOf('[', m.index);
        const bracketClose = bracketOpen + 1 + m[1].length;
        const keyLower = unquoteHeaderToken(cleanSurviving.slice(bracketOpen + 1, bracketClose)).trim().toLowerCase();
        indexedMatches.push({
            index: m.index,
            rhsStart: m.index + m[0].length,
            keyLower
        });
    }
    const assignEndByRhsStart = new Map();
    const indexedCloseIdxs = new Array(indexedMatches.length);
    for (let idx = indexedMatches.length - 1; idx >= 0; idx -= 1) {
        const { rhsStart } = indexedMatches[idx];
        const closeIdx = findAssignmentEnd(maskedSurviving, rhsStart, cleanSurviving, allowTsGenerics, isPython, allowJsx, explicitJsx, lastGtIdx, matchedBareJsxOpeners, closeRegexScanCache, closeRegexSuffixCache, jsxGenericArgsCache, tsGenericCloseCache, assignEndByRhsStart, delimInfo, openPositionsByTag, matchedJsxCloseTags);
        indexedCloseIdxs[idx] = closeIdx;
    }
    const indexedEntries = [];
    const confirmedTypeOnlyMimeSpans = new Set();
    for (let idx = indexedMatches.length - 1; idx >= 0; idx -= 1) {
        const { index, rhsStart, keyLower } = indexedMatches[idx];
        const closeIdx = indexedCloseIdxs[idx];
        if (SSE_CACHE_HEADER_NAMES.has(keyLower)) {
            indexedEntries.push({ kind: 'cache', startOffset: index, endOffset: closeIdx });
            continue;
        }
        if (keyLower !== 'content-type') continue;
        let lo = 0;
        let hi = mimeMatchSpans.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (mimeMatchSpans[mid].start < rhsStart) lo = mid + 1;
            else hi = mid;
        }
        const containedSpans = [];
        let hasUnconfirmedSpan = false;
        const sliceEnd = closeIdx + 1;
        for (let sIdx = lo; sIdx < mimeMatchSpans.length && mimeMatchSpans[sIdx].start < sliceEnd; sIdx += 1) {
            if (mimeMatchSpans[sIdx].end <= sliceEnd) {
                containedSpans.push(sIdx);
                if (!confirmedTypeOnlyMimeSpans.has(sIdx)) {
                    hasUnconfirmedSpan = true;
                }
            }
        }
        if (containedSpans.length === 0 || !hasUnconfirmedSpan) continue;
        const valClean = cleanSurviving.slice(rhsStart, sliceEnd);
        const effectiveVal = allowTsGenerics ? stripTsTypesFromValueExpr(valClean) : valClean;
        if (SSE_MIME_RE.test(effectiveVal)) {
            indexedEntries.push({ kind: 'mime', startOffset: index, endOffset: closeIdx });
        } else if (effectiveVal !== valClean) {
            for (const sIdx of containedSpans) {
                confirmedTypeOnlyMimeSpans.add(sIdx);
            }
        }
    }

    if (slices.length === 0 && indexedEntries.length === 0) return false;

    const entries = [...indexedEntries];
    for (const slice of slices) {
        if (slice.kind === 'container') {
            extractHeaderEntriesFromContainer(slice.maskedText, slice.cleanText, slice.payloadStartOffset, entries, allowTsGenerics);
            continue;
        }
        if (slice.kind === 'indexed') {
            const bracketOpen = slice.maskedText.indexOf('[');
            const bracketClose = bracketOpen !== -1 ? findMatchingDelim(slice.maskedText, bracketOpen, '[', ']') : -1;
            const eqIdx = bracketClose !== -1 ? slice.maskedText.indexOf('=', bracketClose) : -1;
            if (bracketOpen !== -1 && bracketClose > bracketOpen && eqIdx !== -1) {
                const keyClean = slice.cleanText.slice(bracketOpen + 1, bracketClose);
                const valClean = slice.cleanText.slice(eqIdx + 1);
                recordHeaderPairEntry(entries, keyClean, valClean, slice.startOffset, slice.closeIdx, allowTsGenerics);
            }
            continue;
        }
        if (slice.kind === 'setter' || slice.kind === 'call') {
            const maskedBody = slice.maskedText.slice(1, slice.maskedText.endsWith(')') ? -1 : slice.maskedText.length);
            const cleanBody = slice.cleanText.slice(1, slice.maskedText.endsWith(')') ? -1 : slice.cleanText.length);
            const bodyAbsOffset = slice.payloadStartOffset + 1;
            const callArgs = splitTopLevelArgsWithOffsets(maskedBody, cleanBody, allowTsGenerics, slice.kind === 'setter' ? 'setter' : 'call');
            if (slice.kind === 'setter' && callArgs.length >= 2) {
                const absStart = bodyAbsOffset + callArgs[0].offset;
                const valEnd = callArgs[1].offset + Math.max(0, callArgs[1].clean.trimEnd().length - 1);
                const absEnd = Math.max(absStart, bodyAbsOffset + valEnd);
                recordHeaderPairEntry(entries, callArgs[0].clean, callArgs[1].clean, absStart, absEnd, allowTsGenerics);
                continue;
            }
            for (const arg of callArgs) {
                const argMaskedTrim = arg.masked.trimStart();
                if (argMaskedTrim.startsWith('{') || argMaskedTrim.startsWith('[')) {
                    extractHeaderEntriesFromContainer(arg.masked, arg.clean, bodyAbsOffset + arg.offset, entries, allowTsGenerics);
                    continue;
                }
                const kwMatch = /^\s*(media_type|headers)\s*=(?![=>])\s*([\s\S]*)$/i.exec(arg.clean);
                if (kwMatch) {
                    const kwName = kwMatch[1].toLowerCase();
                    const kwValStartInArg = arg.clean.length - kwMatch[2].length;
                    const kwValMasked = arg.masked.slice(kwValStartInArg);
                    const kwValClean = kwMatch[2];
                    if (kwName === 'media_type' && SSE_MIME_RE.test(kwValClean)) {
                        const absStart = bodyAbsOffset + arg.offset;
                        const absEnd = Math.max(absStart, absStart + arg.clean.trimEnd().length - 1);
                        entries.push({ kind: 'mime', startOffset: absStart, endOffset: absEnd });
                    } else if (kwName === 'headers') {
                        extractHeaderEntriesFromContainer(kwValMasked, kwValClean, bodyAbsOffset + arg.offset + kwValStartInArg, entries, allowTsGenerics);
                    }
                }
            }
        }
    }

    const hasMime = entries.some((e) => e.kind === 'mime');
    const hasCacheOrAccel = entries.some((e) => e.kind === 'cache');
    if (!hasMime || !hasCacheOrAccel) {
        return false;
    }
    if (!addedLineSet) return true;
    for (const entry of entries) {
        const startLine = lineNumberForOffset(lineStarts, entry.startOffset);
        const endLine = lineNumberForOffset(lineStarts, entry.endOffset);
        if (rangeOverlapsAddedLines(addedLineSet, startLine, endLine)) {
            return true;
        }
    }
    return false;
}

function hasPythonToolkitImport(docMaskedSource, modulePattern, symbolPattern = null) {
    if (!docMaskedSource) return false;
    const directRe = new RegExp(`^[^\\S\\r\\n\\u2028\\u2029]*(?:from\\s+${modulePattern}\\s+import\\b|import\\s+${modulePattern}\\b)`, 'm');
    if (directRe.test(docMaskedSource)) return true;
    if (symbolPattern) {
        const rootRe = new RegExp(`^[^\\S\\r\\n\\u2028\\u2029]*from\\s+krusch_toolkit\\s+import\\s+[^\\n#]*\\b(?:${symbolPattern})\\b`, 'm');
        if (rootRe.test(docMaskedSource)) return true;
    }
    return false;
}

function extractNodeSqliteBindings(maskedSource, cleanSource = maskedSource) {
    const localNames = new Set();
    const nsNames = new Set();
    let hasImport = false;
    if (!maskedSource || !cleanSource.includes('node:sqlite')) return { hasImport, localNames, nsNames };

    const isNodeSqliteFromMatch = (matchEndIdx) => {
        const spec = readQuotedLiteralAt(cleanSource, matchEndIdx - 1);
        return spec === 'node:sqlite';
    };

    // Named ESM imports: `import { DatabaseSync, DatabaseSync as DB } from 'node:sqlite'`
    const namedImportRe = /(?:^|[;\n])[^\S\r\n\u2028\u2029]*import\s+(?:type\s+)?\{([^{}]*)\}\s*from\s*(['"])/gm;
    let m;
    while ((m = namedImportRe.exec(maskedSource)) !== null) {
        if (!isNodeSqliteFromMatch(m.index + m[0].length)) continue;
        hasImport = true;
        for (const rawPart of m[1].split(',')) {
            const part = rawPart.trim();
            const spec = /^DatabaseSync(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(part);
            if (spec) localNames.add(spec[1] || 'DatabaseSync');
        }
    }

    // Namespace ESM import: `import * as sql from 'node:sqlite'`
    const nsImportRe = /(?:^|[;\n])[^\S\r\n\u2028\u2029]*import\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s+from\s*(['"])/gm;
    while ((m = nsImportRe.exec(maskedSource)) !== null) {
        if (!isNodeSqliteFromMatch(m.index + m[0].length)) continue;
        hasImport = true;
        nsNames.add(m[1]);
    }

    // Default ESM import: `import sql from 'node:sqlite'`
    const defImportRe = /(?:^|[;\n])[^\S\r\n\u2028\u2029]*import\s+([A-Za-z_$][\w$]*)\s+from\s*(['"])/gm;
    while ((m = defImportRe.exec(maskedSource)) !== null) {
        if (!isNodeSqliteFromMatch(m.index + m[0].length)) continue;
        hasImport = true;
        nsNames.add(m[1]);
    }

    // CommonJS destructured require: `const { DatabaseSync: DB } = require('node:sqlite')`
    const cjsNamedRe = /\{([^{}]*)\}\s*=\s*require\s*\(\s*(['"])/g;
    while ((m = cjsNamedRe.exec(maskedSource)) !== null) {
        if (!isNodeSqliteFromMatch(m.index + m[0].length)) continue;
        hasImport = true;
        for (const rawPart of m[1].split(',')) {
            const part = rawPart.trim();
            const spec = /^DatabaseSync(?:\s*:\s*([A-Za-z_$][\w$]*))?$/.exec(part);
            if (spec) localNames.add(spec[1] || 'DatabaseSync');
        }
    }

    // CommonJS namespace require: `const sql = require('node:sqlite')`
    const cjsNsRe = /\b([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*(['"])/g;
    while ((m = cjsNsRe.exec(maskedSource)) !== null) {
        if (!isNodeSqliteFromMatch(m.index + m[0].length)) continue;
        hasImport = true;
        nsNames.add(m[1]);
    }

    // Side-effect import / bare require('node:sqlite')
    if (!hasImport && hasExecutableModuleImport(maskedSource, cleanSource, 'node:sqlite')) {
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
                hasExecutableModuleImport(maskedSurviving, survivingCode, MCP_TOOLKIT_SPEC) ||
                (hasExecutableModuleImport(maskedSurviving, survivingCode, TOOLKIT_JS_ROOT_SPEC) && MCP_TOOLKIT_ROOT_SYMBOLS_RE.test(maskedSurviving));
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
        matches(_addedCode, survivingCode, _maskedAdded = _addedCode, maskedSurviving = survivingCode, _docMaskedAdded = _addedCode, docMaskedSurviving = survivingCode, addedLineSet = null, _deletedSignalLineSet = null, allowTsGenerics = true, isPython = false, allowJsx = false, explicitJsx = false) {
            if (!hasExecutableSseHeaderBoilerplate(maskedSurviving, survivingCode, addedLineSet, allowTsGenerics, isPython, allowJsx, explicitJsx)) {
                return false;
            }

            const hasToolkitSse =
                hasExecutableModuleImport(maskedSurviving, survivingCode, SSE_TOOLKIT_NODE_SPEC) ||
                hasPythonToolkitImport(docMaskedSurviving, 'krusch_toolkit\\.fastapi_app', 'fastapi_app|sse_event_response') ||
                (hasExecutableModuleImport(maskedSurviving, survivingCode, TOOLKIT_JS_ROOT_SPEC) && SSE_TOOLKIT_NODE_SYMBOLS_RE.test(maskedSurviving));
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
                hasExecutableModuleImport(maskedSurviving, survivingCode, 'pg') &&
                (PG_UNQUALIFIED_POOL_RE.test(maskedAdded) || hasExecutableModuleImport(maskedAdded, addedCode, 'pg'));
            const hasToolkitPg =
                hasExecutableModuleImport(maskedSurviving, survivingCode, PG_TOOLKIT_SPEC) ||
                (hasExecutableModuleImport(maskedSurviving, survivingCode, TOOLKIT_JS_ROOT_SPEC) && PG_TOOLKIT_SYMBOLS_RE.test(maskedSurviving));

            if ((hasQualifiedPg || hasImportedPgPool) && !hasToolkitPg) {
                return true;
            }

            const hasRawBetterSqlite =
                SQLITE_RAW_DB_RE.test(maskedSurviving) &&
                hasExecutableModuleImport(maskedSurviving, survivingCode, 'better-sqlite3') &&
                (SQLITE_RAW_DB_RE.test(maskedAdded) || hasExecutableModuleImport(maskedAdded, addedCode, 'better-sqlite3'));
            const nodeSqliteBindings = extractNodeSqliteBindings(maskedSurviving, survivingCode);
            const addedNodeSqliteImport = extractNodeSqliteBindings(maskedAdded, addedCode).hasImport;
            const hasRawNodeSqlite =
                nodeSqliteBindings.hasImport &&
                matchesNodeSqliteNewExpr(maskedSurviving, nodeSqliteBindings) &&
                (matchesNodeSqliteNewExpr(maskedAdded, nodeSqliteBindings) || addedNodeSqliteImport);
            const hasToolkitSqlite =
                hasExecutableModuleImport(maskedSurviving, survivingCode, SQLITE_TOOLKIT_SPEC) ||
                (hasExecutableModuleImport(maskedSurviving, survivingCode, TOOLKIT_JS_ROOT_SPEC) && SQLITE_TOOLKIT_SYMBOLS_RE.test(maskedSurviving));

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
        allowDeletionOnly: true,
        toolkitFile: 'lib/react.js',
        toolkitAnchor: 'lib/spec.md#INV-LEGO-03 (@krusch/toolkit/react)',
        content:
            'Avoid un-aborted `fetch(` inside React `useEffect`. Use `useApiQuery`, `useSSEStream`, or `fetchApiJson` from `@krusch/toolkit/react` (or wire `AbortController` `signal` teardown).',
        matches(addedCode, survivingCode, maskedAdded = addedCode, maskedSurviving = survivingCode, _docMaskedAdded = addedCode, _docMaskedSurviving = survivingCode, addedLineSet = null, deletedSignalLineSet = null) {
            const hasToolkitReact =
                hasExecutableModuleImport(maskedSurviving, survivingCode, REACT_TOOLKIT_SPEC) ||
                (hasExecutableModuleImport(maskedSurviving, survivingCode, TOOLKIT_JS_ROOT_SPEC) && REACT_TOOLKIT_SYMBOLS_RE.test(maskedSurviving));
            if (hasToolkitReact) return false;

            return hasUnabortedFetchInsideUseEffect(maskedSurviving, survivingCode, addedLineSet, deletedSignalLineSet);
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
                hasExecutableModuleImport(maskedSurviving, survivingCode, WEBHOOK_TOOLKIT_SPEC) ||
                (hasExecutableModuleImport(maskedSurviving, survivingCode, TOOLKIT_JS_ROOT_SPEC) && WEBHOOK_TOOLKIT_SYMBOLS_RE.test(maskedSurviving));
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

function splitTopLevelArgs(maskedArgList, cleanArgList) {
    const args = [];
    let start = 0;
    let pDepth = 0;
    let bDepth = 0;
    let cDepth = 0;
    for (let i = 0; i < maskedArgList.length; i++) {
        const ch = maskedArgList[i];
        if (ch === '(') pDepth += 1;
        else if (ch === ')' && pDepth > 0) pDepth -= 1;
        else if (ch === '[') bDepth += 1;
        else if (ch === ']' && bDepth > 0) bDepth -= 1;
        else if (ch === '{') cDepth += 1;
        else if (ch === '}' && cDepth > 0) cDepth -= 1;
        else if (ch === ',' && pDepth === 0 && bDepth === 0 && cDepth === 0) {
            args.push({
                masked: maskedArgList.slice(start, i),
                clean: cleanArgList.slice(start, i)
            });
            start = i + 1;
        }
    }
    const tailMasked = maskedArgList.slice(start);
    const tailClean = cleanArgList.slice(start);
    if (tailMasked.trim() || tailClean.trim() || args.length > 0) {
        args.push({ masked: tailMasked, clean: tailClean });
    }
    return args;
}

function inspectFetchOptionsSignal(maskedArg, cleanArg) {
    const trimmedClean = String(cleanArg || '').trim();
    const trimmedMasked = String(maskedArg || '').trim();
    if (!trimmedClean) {
        return 'incomplete';
    }
    if (!trimmedClean.startsWith('{')) {
        return 'absent';
    }
    const innerOpenClean = cleanArg.indexOf('{');
    const innerOpenMasked = maskedArg.indexOf('{');
    if (innerOpenClean === -1 || innerOpenMasked === -1) {
        return 'incomplete';
    }
    const strictCloseMasked = findMatchingDelimStrict(maskedArg, innerOpenMasked, '{', '}');
    const isComplete = strictCloseMasked !== -1;
    const innerCloseClean = isComplete ? cleanArg.lastIndexOf('}') : cleanArg.length;
    const innerCloseMasked = isComplete ? strictCloseMasked : maskedArg.length;
    if (innerCloseMasked <= innerOpenMasked || innerCloseClean <= innerOpenClean) {
        return isComplete ? 'absent' : 'incomplete';
    }
    const bodyMasked = maskedArg.slice(innerOpenMasked + 1, innerCloseMasked);
    const bodyClean = cleanArg.slice(innerOpenClean + 1, innerCloseClean);
    const entries = splitTopLevelArgs(bodyMasked, bodyClean);
    for (const entry of entries) {
        const rawEntry = entry.clean.trim();
        if (!rawEntry) continue;
        if (/^(?:signal|['"]signal['"])\s*:/.test(rawEntry)) {
            return 'present';
        }
        if (/^signal$/.test(rawEntry)) {
            return 'present';
        }
    }
    // Also detect unclosed nested objects inside a truncated hunk so we don't falsely treat them as absent
    let cDepth = 0;
    for (let i = 0; i < trimmedMasked.length; i++) {
        if (trimmedMasked[i] === '{') cDepth += 1;
        else if (trimmedMasked[i] === '}' && cDepth > 0) cDepth -= 1;
    }
    if (!isComplete || cDepth > 0) {
        return 'incomplete';
    }
    return 'absent';
}

function hasUnabortedFetchInsideUseEffect(maskedSource, cleanSource = maskedSource, addedLineSet = null, deletedSignalLineSet = null) {
    if (!REACT_USE_EFFECT_RE.test(maskedSource) || !REACT_RAW_FETCH_RE.test(maskedSource)) {
        return false;
    }

    const hasLineFilters = Boolean(addedLineSet || (deletedSignalLineSet && deletedSignalLineSet.size > 0));
    const lineStarts = hasLineFilters ? buildLineStarts(maskedSource) : null;
    const useEffectRe = /\buseEffect\s*\(/g;
    const len = maskedSource.length;
    let cursor = 0;
    let match;

    while ((match = useEffectRe.exec(maskedSource)) !== null) {
        if (match.index < cursor) continue;
        const useEffectStartLine = lineStarts ? lineNumberForOffset(lineStarts, match.index) : 0;
        const openParenIdx = match.index + match[0].length - 1;
        let i = openParenIdx + 1;
        let depth = 1;
        let braceDepth = 0;
        let bracketDepth = 0;
        let firstArgEndOffset = -1;

        while (i < len && depth > 0) {
            const ch = maskedSource[i];
            if (ch === '{') {
                braceDepth += 1;
            } else if (ch === '}') {
                if (braceDepth > 0) braceDepth -= 1;
            } else if (ch === '[') {
                bracketDepth += 1;
            } else if (ch === ']') {
                if (bracketDepth > 0) bracketDepth -= 1;
            } else if (ch === ',' && depth === 1 && braceDepth === 0 && bracketDepth === 0 && firstArgEndOffset === -1) {
                firstArgEndOffset = i;
            } else if (ch === '(') {
                depth += 1;
            } else if (ch === ')') {
                depth -= 1;
            }
            i += 1;
        }

        cursor = i;
        const callbackStartOffset = openParenIdx + 1;
        const callbackEndOffset = firstArgEndOffset === -1 ? (depth === 0 ? i - 1 : len) : firstArgEndOffset;
        const maskedCallback = maskedSource.slice(callbackStartOffset, callbackEndOffset);
        const cleanCallback = cleanSource.slice(callbackStartOffset, callbackEndOffset);

        const fetchCallRe = /(?:^|[^.\w$])(?:\(\s*)*(?:(?:window|globalThis|self)\s*\.\s*)?fetch(?:\s*\))*\s*\(/g;
        let fetchMatch;
        while ((fetchMatch = fetchCallRe.exec(maskedCallback)) !== null) {
            const fetchRelStart = fetchMatch.index + (fetchMatch[0].length - fetchMatch[0].trimStart().length);
            const callOpenParen = fetchMatch.index + fetchMatch[0].length - 1;
            const strictCallCloseParen = findMatchingDelimStrict(maskedCallback, callOpenParen, '(', ')');
            const isCallComplete = strictCallCloseParen !== -1;
            const callCloseParen = isCallComplete ? strictCallCloseParen : maskedCallback.length - 1;
            const maskedArgsStr = maskedCallback.slice(callOpenParen + 1, isCallComplete ? strictCallCloseParen : maskedCallback.length);
            const cleanArgsStr = cleanCallback.slice(callOpenParen + 1, isCallComplete ? strictCallCloseParen : cleanCallback.length);
            const callArgs = splitTopLevelArgs(maskedArgsStr, cleanArgsStr);
            const secondArg = callArgs.length >= 2 ? callArgs[1] : null;
            let signalStatus;
            if (secondArg) {
                signalStatus = inspectFetchOptionsSignal(secondArg.masked, secondArg.clean);
            } else {
                signalStatus = isCallComplete ? 'absent' : 'incomplete';
            }
            if (signalStatus === 'absent') {
                if (!addedLineSet) return true;
                const fetchAbsStart = callbackStartOffset + fetchRelStart;
                const fetchAbsEnd = callbackStartOffset + callCloseParen;
                const fetchStartLine = lineNumberForOffset(lineStarts, fetchAbsStart);
                const fetchEndLine = lineNumberForOffset(lineStarts, fetchAbsEnd);
                const overlapsAdded =
                    addedLineSet.has(useEffectStartLine) ||
                    rangeOverlapsAddedLines(addedLineSet, fetchStartLine, fetchEndLine);
                const overlapsDeletedSignal =
                    Boolean(deletedSignalLineSet && deletedSignalLineSet.size > 0) &&
                    rangeOverlapsAddedLines(deletedSignalLineSet, fetchStartLine, fetchEndLine);
                if (overlapsAdded || overlapsDeletedSignal) {
                    return true;
                }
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
export function detectHandRolledBoilerplate(code = '', filePath = '', options = {}) {
    if (typeof code !== 'string' || !code.trim()) {
        return [];
    }

    const rawMax = options?.maxFindings;
    const maxFindings = rawMax === Infinity
        ? Infinity
        : (Number.isFinite(rawMax) && rawMax >= 0 ? Math.floor(rawMax) : 2);
    if (maxFindings === 0) return [];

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
            const allowTsGenerics = !/\.(?:[cm]?js|jsx|py)$/i.test(effectivePath || '');
            const explicitJsx = /\.(?:jsx|tsx)$/i.test(effectivePath || '');
            const allowJsx = !effectivePath || explicitJsx;
            const cleanAdded = stripCodeComments(hunk.addedCode, { isPython, allowTsPostfixBang: allowTsGenerics, allowJsx });
            const cleanSurviving = hunk.survivingCode === hunk.addedCode
                ? cleanAdded
                : stripCodeComments(hunk.survivingCode, { isPython, allowTsPostfixBang: allowTsGenerics, allowJsx });
            const maskedAdded = maskStringLiterals(cleanAdded, { isPython, allowTsPostfixBang: allowTsGenerics, allowJsx });
            const maskedSurviving = hunk.survivingCode === hunk.addedCode
                ? maskedAdded
                : maskStringLiterals(cleanSurviving, { isPython, allowTsPostfixBang: allowTsGenerics, allowJsx });
            const docMaskedAdded = isPython
                ? maskStringLiterals(cleanAdded, { isPython: true, keepQuotedStrings: true })
                : maskedAdded;
            const docMaskedSurviving = hunk.survivingCode === hunk.addedCode
                ? docMaskedAdded
                : (isPython
                    ? maskStringLiterals(cleanSurviving, { isPython: true, keepQuotedStrings: true })
                    : maskedSurviving);
            return {
                ...hunk,
                isPython,
                allowTsGenerics,
                explicitJsx,
                allowJsx,
                cleanAdded,
                cleanSurviving,
                maskedAdded,
                maskedSurviving,
                docMaskedAdded,
                docMaskedSurviving
            };
        })
        .filter((hunk) => {
            const hasAddedCode = Boolean(hunk.cleanAdded && hunk.cleanAdded.trim());
            const hasDeletedSignal = Boolean(hunk.deletedSignalLineNumbers && hunk.deletedSignalLineNumbers.size > 0);
            if (!hasAddedCode && !hasDeletedSignal) return false;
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
            if (!rule.allowDeletionOnly && (!segment.cleanAdded || !segment.cleanAdded.trim())) {
                continue;
            }
            if (rule.matches(
                segment.cleanAdded,
                segment.cleanSurviving,
                segment.maskedAdded,
                segment.maskedSurviving,
                segment.docMaskedAdded,
                segment.docMaskedSurviving,
                segment.addedLineNumbers,
                segment.deletedSignalLineNumbers,
                segment.allowTsGenerics,
                segment.isPython,
                segment.allowJsx,
                segment.explicitJsx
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
        if (findings.length >= maxFindings) {
            break;
        }
    }

    return findings;
}
