/**
 * @module retrieval-epistemic
 * Lineage chain reconstruction, local negation-clause contradiction detection,
 * and vocabulary-free query term attestation for krusch-context-mcp.
 */

import {
    STOP_WORDS,
    TEMPORAL_CUE_WORDS,
    GENERIC_INFRA_WORDS,
    META_QUERY_WORDS,
    TECH_TWO_CHAR_TOKENS,
    STATE_TRANSITION_REGEX,
    stemToken,
    extractDialogueTurns
} from './retrieval-lexical.js';
import { sliceUtf16Safe, parseSessionId } from './text-utils.js';
import { parseUtcTimestamp } from './sqlite-engine.js';

function normalizeEpistemicIdKey(rawId) {
    if (typeof rawId === 'number' && Number.isFinite(rawId)) return rawId;
    if (typeof rawId === 'string') {
        const trimmed = rawId.trim();
        if (/^(?:0|-?[1-9]\d*)$/.test(trimmed)) {
            const n = Number(trimmed);
            if (Number.isSafeInteger(n) && String(n) === trimmed) return n;
        }
        return rawId;
    }
    return String(rawId ?? '');
}

function compareEpistemicIds(idA, idB) {
    const aNum = typeof idA === 'number' && Number.isFinite(idA);
    const bNum = typeof idB === 'number' && Number.isFinite(idB);
    if (aNum && bNum) return idA - idB;
    if (aNum !== bNum) return aNum ? -1 : 1;
    return String(idA ?? '').localeCompare(String(idB ?? ''), undefined, { numeric: true });
}

function compareEpistemicChronology(a, b) {
    const ta = parseUtcTimestamp(a?.created_at)?.getTime();
    const tb = parseUtcTimestamp(b?.created_at)?.getTime();
    const aValid = typeof ta === 'number' && Number.isFinite(ta);
    const bValid = typeof tb === 'number' && Number.isFinite(tb);
    if (aValid !== bValid) return aValid ? -1 : 1;
    if (aValid && bValid && ta !== tb) return ta - tb;
    return compareEpistemicIds(a?.id, b?.id);
}

const EXPLICIT_METRIC_LABELS = new Set([
    'port', 'ports', 'timeout', 'limit', 'limits', 'quota', 'threshold',
    'retries', 'retry', 'ttl', 'replicas', 'replica', 'workers', 'worker',
    'threads', 'thread', 'connections', 'latency', 'interval', 'capacity',
    'shards', 'shard', 'nodes', 'node', 'instances', 'instance', 'rate',
    'budget', 'size', 'count', 'version', 'weight', 'batch', 'concurrency'
]);
const EXPLICIT_METRIC_LABEL_STEMS = new Set([...EXPLICIT_METRIC_LABELS].map(stemToken));

const lineageStmtCache = new WeakMap();
const memoryProjectColCache = new WeakMap();

function hasMemoryProjectColumn(db) {
    if (!db || typeof db.prepare !== 'function') return false;
    if (memoryProjectColCache.has(db)) return memoryProjectColCache.get(db);
    const cols = db.prepare(`PRAGMA table_info(ide_agent_memory)`).all();
    if (!Array.isArray(cols)) {
        throw new Error('PRAGMA table_info(ide_agent_memory) returned non-array result');
    }
    const hasCol = cols.some(c => c && c.name === 'project');
    if (cols.length > 0) {
        memoryProjectColCache.set(db, hasCol);
    }
    return hasCol;
}

function getLineageStatements(db, hasProjCol = false) {
    let entry = lineageStmtCache.get(db);
    if (!entry) {
        entry = {};
        lineageStmtCache.set(db, entry);
    }
    const cacheKey = hasProjCol ? 'scoped' : 'legacy';
    if (!entry[cacheKey]) {
        const projSelect = hasProjCol ? ', project' : '';
        const base = {
            byId: db.prepare(`
                SELECT id, category, content, tags, status, supersedes_id, superseded_by, invalidated_reason, created_at, updated_at, embedding, embedding_blob${projSelect}
                FROM ide_agent_memory
                WHERE id = ?
            `),
            childBySupersedes: db.prepare(`
                SELECT id, category, content, tags, status, supersedes_id, superseded_by, invalidated_reason, created_at, updated_at, embedding, embedding_blob${projSelect}
                FROM ide_agent_memory
                WHERE supersedes_id = ?
                ORDER BY id DESC LIMIT 1
            `),
            parentBySupersededBy: db.prepare(`
                SELECT id, category, content, tags, status, supersedes_id, superseded_by, invalidated_reason, created_at, updated_at, embedding, embedding_blob${projSelect}
                FROM ide_agent_memory
                WHERE superseded_by = ?
                ORDER BY id ASC LIMIT 1
            `)
        };
        if (hasProjCol) {
            base.byIdScoped = db.prepare(`
                SELECT id, category, content, tags, status, supersedes_id, superseded_by, invalidated_reason, created_at, updated_at, embedding, embedding_blob, project
                FROM ide_agent_memory
                WHERE id = ? AND (project = ? OR project IS NULL)
            `);
            base.childBySupersedesScoped = db.prepare(`
                SELECT id, category, content, tags, status, supersedes_id, superseded_by, invalidated_reason, created_at, updated_at, embedding, embedding_blob, project
                FROM ide_agent_memory
                WHERE supersedes_id = ? AND (project = ? OR project IS NULL)
                ORDER BY id DESC LIMIT 1
            `);
            base.parentBySupersededByScoped = db.prepare(`
                SELECT id, category, content, tags, status, supersedes_id, superseded_by, invalidated_reason, created_at, updated_at, embedding, embedding_blob, project
                FROM ide_agent_memory
                WHERE superseded_by = ? AND (project = ? OR project IS NULL)
                ORDER BY id ASC LIMIT 1
            `);
            base.byIdNull = db.prepare(`
                SELECT id, category, content, tags, status, supersedes_id, superseded_by, invalidated_reason, created_at, updated_at, embedding, embedding_blob, project
                FROM ide_agent_memory
                WHERE id = ? AND project IS NULL
            `);
            base.childBySupersedesNull = db.prepare(`
                SELECT id, category, content, tags, status, supersedes_id, superseded_by, invalidated_reason, created_at, updated_at, embedding, embedding_blob, project
                FROM ide_agent_memory
                WHERE supersedes_id = ? AND project IS NULL
                ORDER BY id DESC LIMIT 1
            `);
            base.parentBySupersededByNull = db.prepare(`
                SELECT id, category, content, tags, status, supersedes_id, superseded_by, invalidated_reason, created_at, updated_at, embedding, embedding_blob, project
                FROM ide_agent_memory
                WHERE superseded_by = ? AND project IS NULL
                ORDER BY id ASC LIMIT 1
            `);
        }
        entry[cacheKey] = base;
    }
    return entry[cacheKey];
}

/**
 * Walks backwards and forwards across `supersedes_id` and `superseded_by` links in SQLite
 * to reconstruct the full chronological lineage chain for a memory row.
 * @param {object} db - SQLite DatabaseSync instance
 * @param {object} seedRow - Memory row from ide_agent_memory
 * @param {Map<number, object>} [rowCache] - Optional ID -> row cache
 * @param {object} [options] - Optional scoping options (`{ project }`)
 * @returns {{ chain: Array<object>, terminalActiveRow: object|null }}
 */
export function buildMemoryLineageChain(db, seedRow, rowCache = new Map(), options = {}) {
    if (!db || !seedRow) return { chain: [], terminalActiveRow: null };

    const hasProjCol = hasMemoryProjectColumn(db);
    const hasScopeOpt = Boolean(options && typeof options === 'object' && options.project !== undefined);
    const rawScope = hasScopeOpt ? options.project : seedRow.project;
    const scopeProject = (typeof rawScope === 'string' && rawScope.length > 0) ? rawScope : null;
    const stmts = getLineageStatements(db, hasProjCol);

    const isRowProjectAllowed = (row) => {
        if (!hasProjCol) return true;
        if (!row || row.project === undefined) return false;
        if (scopeProject) return row.project === scopeProject || row.project === null;
        return row.project === null;
    };

    const getRowById = (id) => {
        const numId = Number(id);
        if (!Number.isFinite(numId) || numId <= 0) return null;
        if (rowCache.has(numId)) {
            const cached = rowCache.get(numId);
            if (!hasProjCol) return cached;
            if (cached && cached.project !== undefined) {
                return isRowProjectAllowed(cached) ? cached : null;
            }
        }
        const row = hasProjCol
            ? (scopeProject ? stmts.byIdScoped.get(numId, scopeProject) : stmts.byIdNull.get(numId))
            : stmts.byId.get(numId);
        if (row && isRowProjectAllowed(row)) {
            rowCache.set(numId, row);
            return row;
        }
        return null;
    };

    const getChildBySupersedesId = (parentId) => {
        const numId = Number(parentId);
        if (!Number.isFinite(numId) || numId <= 0) return null;
        const row = hasProjCol
            ? (scopeProject
                ? stmts.childBySupersedesScoped.get(numId, scopeProject)
                : stmts.childBySupersedesNull.get(numId))
            : stmts.childBySupersedes.get(numId);
        if (row && isRowProjectAllowed(row)) {
            rowCache.set(Number(row.id), row);
            return row;
        }
        return null;
    };

    const getParentBySupersededBy = (childId) => {
        const numId = Number(childId);
        if (!Number.isFinite(numId) || numId <= 0) return null;
        const row = hasProjCol
            ? (scopeProject
                ? stmts.parentBySupersededByScoped.get(numId, scopeProject)
                : stmts.parentBySupersededByNull.get(numId))
            : stmts.parentBySupersededBy.get(numId);
        if (row && isRowProjectAllowed(row)) {
            rowCache.set(Number(row.id), row);
            return row;
        }
        return null;
    };

    let effectiveSeed = seedRow;
    if (hasProjCol) {
        if (seedRow.project === undefined) {
            const seedId = Number(seedRow.id);
            if (!Number.isFinite(seedId) || seedId <= 0) {
                return { chain: [], terminalActiveRow: null };
            }
            const fetchedSeed = scopeProject
                ? stmts.byIdScoped.get(seedId, scopeProject)
                : stmts.byIdNull.get(seedId);
            if (!fetchedSeed || !isRowProjectAllowed(fetchedSeed)) {
                return { chain: [], terminalActiveRow: null };
            }
            effectiveSeed = fetchedSeed;
        } else if (!isRowProjectAllowed(seedRow)) {
            return { chain: [], terminalActiveRow: null };
        }
    }
    rowCache.set(Number(effectiveSeed.id), effectiveSeed);

    // 1. Walk backwards to root origin
    const ancestors = [];
    const visited = new Set([Number(effectiveSeed.id)]);
    let curr = effectiveSeed;
    while (curr) {
        const parentId = curr.supersedes_id;
        const parent = (parentId ? getRowById(parentId) : null) || getParentBySupersededBy(curr.id);
        if (!parent || visited.has(Number(parent.id))) break;
        visited.add(Number(parent.id));
        ancestors.push(parent);
        curr = parent;
    }
    ancestors.reverse();

    // 2. Walk forwards to terminal descendant
    const descendants = [];
    curr = effectiveSeed;
    while (curr) {
        const childId = curr.superseded_by;
        const child = (childId ? getRowById(childId) : null) || getChildBySupersedesId(curr.id);
        if (!child || visited.has(Number(child.id))) break;
        visited.add(Number(child.id));
        descendants.push(child);
        curr = child;
    }

    const fullNodes = [...ancestors, effectiveSeed, ...descendants];
    const chain = fullNodes.map((node, idx) => ({
        step: idx + 1,
        id: Number(node.id),
        category: node.category,
        content: node.content,
        status: node.status || 'ACTIVE',
        supersedes_id: node.supersedes_id ? Number(node.supersedes_id) : null,
        superseded_by: node.superseded_by ? Number(node.superseded_by) : null,
        invalidated_reason: node.invalidated_reason || null,
        created_at: node.created_at || null
    }));

    const terminalActiveRow = [...fullNodes]
        .reverse()
        .find(n => (n.status || 'ACTIVE') === 'ACTIVE' && (!hasProjCol || isRowProjectAllowed(n))) || null;
    return { chain, terminalActiveRow };
}

const MAX_SHORT_CONFLICTS = 10;
const METRIC_UNIT_PATTERN = 'ms|s|m|h|d|gb|mb|kb|tb|%|px|v|usd|eur|hrs|mins|kg|lbs|mph|km';
const METRIC_EXTRACT_REGEX = new RegExp(
    `((?:[$€£]\\s*)?)((?<![a-z0-9_])-)?(?<![a-z0-9_])(\\d+(?:\\.\\d+)?)(${METRIC_UNIT_PATTERN})?(?=$|[^a-z0-9_])`,
    'gi'
);
const METRIC_LABEL_LINK_WORDS = new Set(['is', 'was', 'are', 'were', 'be', 'been', 'being', 'to', 'at', 'of', 'by', 'as', 'in', 'on', 'for', 'from', 'now', 'equals', 'equal']);
const METRIC_QUALIFIER_WORDS = new Set([
    'number', 'numbers', 'num', 'val', 'value', 'values',
    'count', 'counts', 'total', 'amount', 'level', 'cap',
    'limit', 'limits', 'max', 'min', 'maximum', 'minimum',
    'size', 'length', 'duration', 'period', 'window', 'target',
    'threshold', 'setting', 'settings', 'config', 'configuration',
    'option', 'param', 'parameter', 'flag'
]);
const METRIC_QUALIFIER_TRANSPARENT_WORDS = new Set([
    'of', 'the', 'a', 'an', 'is', 'was', 'are', 'were', 'be', 'been',
    'to', 'at', 'for', 'in', 'on', 'by', 'as', 'per', 'with', 'now', 'equals', 'equal'
]);
const YEAR_METRIC_QUALIFIER_PATTERN = [...METRIC_QUALIFIER_WORDS].sort((a, b) => b.length - a.length).join('|');
const YEAR_METRIC_LABEL_PATTERN = [...new Set([
    ...EXPLICIT_METRIC_LABELS,
    'limit', 'max', 'min', 'port', 'cap', 'budget', 'quota', 'size', 'count',
    'cost', 'price', 'token', 'tokens', 'byte', 'bytes', 'timeout', 'offset', 'target', 'threshold', 'window'
])].sort((a, b) => b.length - a.length).join('|');
const YEAR_METRIC_LINK_WORD = '(?:set\\s+to|of|is|was|are|were|be|been|to|at|as|now|equals|equal)';
const YEAR_METRIC_CONNECTOR_PATTERN = `(?:(?:\\s+${YEAR_METRIC_LINK_WORD}){0,4}\\s*[:=]\\s*|(?:\\s+${YEAR_METRIC_LINK_WORD}){0,3}\\s*[:=]\\s*${YEAR_METRIC_LINK_WORD}\\s+|(?:\\s+${YEAR_METRIC_LINK_WORD}){0,2}\\s*[:=]\\s*(?:${YEAR_METRIC_LINK_WORD}\\s+){2}|(?:\\s+${YEAR_METRIC_LINK_WORD}){0,1}\\s*[:=]\\s*(?:${YEAR_METRIC_LINK_WORD}\\s+){3}|\\s*[:=]\\s*(?:${YEAR_METRIC_LINK_WORD}\\s+){4}|(?:\\s+${YEAR_METRIC_LINK_WORD}){1,4}\\s+|\\s+)`;
const STANDALONE_YEAR_REGEX = new RegExp(
    `(?:([$€£])\\s*|(\\b(?:${YEAR_METRIC_LABEL_PATTERN})(?:${YEAR_METRIC_CONNECTOR_PATTERN}(?:${YEAR_METRIC_QUALIFIER_PATTERN})){0,2}${YEAR_METRIC_CONNECTOR_PATTERN}))?((?<![\\w.])(?:19|20)\\d{2}\\b)`,
    'gi'
);
const METRIC_CONTEXT_SCAN_WINDOW = 48;

function extractNormalizedMetrics(text, ordinalWords, stemContext = false) {
    const cleaned = String(text || '')
        .toLowerCase()
        .replace(/\b(?:v|version|note|log|step|milestone|batch|slot|tier|turn|session|sprint|week|day|phase|part|id)\s*#?\d+(?:\/\d+)?\b/g, ' ')
        .replace(/\b(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+\d+(?:,\s*\d{4})?\b/g, ' ')
        .replace(/\b(?:as\s+of|for(?:\s+the)?(?:\s+(?:year|fy))?|in(?:\s+the)?(?:\s+year)?|since|during|until|through|by|effective|circa)\s+(?:19|20)\d{2}\b/g, ' ')
        .replace(/\b(?:exactly|strictly|only|just|set\s+to|of)\b/g, ' ')
        .replace(/\s+/g, ' ')
        .replace(STANDALONE_YEAR_REGEX, (full, curr, lbl) => (curr || lbl ? full : ' '))
        .replace(/\b(?:about|around|roughly|approximately|nearly|almost)\b/g, ' ')
        .replace(/\s+/g, ' ');
    const entries = [];
    METRIC_EXTRACT_REGEX.lastIndex = 0;
    for (const m of cleaned.matchAll(METRIC_EXTRACT_REGEX)) {
        const beforeStart = Math.max(0, m.index - METRIC_CONTEXT_SCAN_WINDOW);
        const afterEnd = Math.min(cleaned.length, m.index + m[0].length + METRIC_CONTEXT_SCAN_WINDOW);
        const before = cleaned.slice(beforeStart, m.index);
        const after = cleaned.slice(m.index + m[0].length, afterEnd);
        const prevTokens = before.match(/[a-z0-9_]+/g) || [];
        const prevWord = prevTokens.length > 0 ? prevTokens[prevTokens.length - 1] : '';
        const nextMatch = after.match(/^\s+([a-z0-9_]+)/);
        const currencySym = (m[1] || '').trim();
        const sign = m[2] || '';
        const numStr = m[3];
        const parsedNum = Number(`${sign}${numStr}`);
        const normNum = Number.isFinite(parsedNum) ? String(parsedNum) : `${sign}${numStr}`;
        let unit = m[4] || '';
        if (!unit && currencySym) {
            unit = currencySym === '€' ? 'eur' : (currencySym === '£' ? 'gbp' : 'usd');
        }
        const nextWord = nextMatch ? nextMatch[1] : '';
        if (!unit && (ordinalWords.has(prevWord) || ordinalWords.has(nextWord))) continue;

        let effectivePrevWord = prevWord;
        let effectivePrevIdx = prevTokens.length - 1;
        if ((!effectivePrevWord || METRIC_LABEL_LINK_WORDS.has(effectivePrevWord) || STOP_WORDS.has(effectivePrevWord)) && prevTokens.length >= 2) {
            // Walk back at most 4 preceding tokens across contiguous link/stop words
            // (e.g. "port was equal to: 2024", "port is now at: 2024"), stopping at any intervening substantive token.
            for (let back = prevTokens.length - 2; back >= Math.max(0, prevTokens.length - 5); back--) {
                const candidate = prevTokens[back];
                if (METRIC_LABEL_LINK_WORDS.has(candidate) || STOP_WORDS.has(candidate)) {
                    continue;
                }
                if (candidate.length >= 3 && !ordinalWords.has(candidate) && !/^\d+$/.test(candidate)) {
                    effectivePrevWord = candidate;
                    effectivePrevIdx = back;
                }
                break;
            }
        }
        // Resolve compound explicit metric labels with intervening qualifiers
        // (e.g., "port number 9090" -> "port", "retry count 5" -> "retry", "timeout limit 30" -> "timeout").
        // Stop at any substantive non-qualifier token so unrelated nouns cannot bridge metrics.
        if (effectivePrevWord && METRIC_QUALIFIER_WORDS.has(effectivePrevWord) && effectivePrevIdx > 0) {
            for (let back = effectivePrevIdx - 1; back >= Math.max(0, effectivePrevIdx - 2); back--) {
                const candidate = prevTokens[back];
                if (METRIC_QUALIFIER_TRANSPARENT_WORDS.has(candidate)) {
                    continue;
                }
                if (EXPLICIT_METRIC_LABEL_STEMS.has(stemToken(candidate))) {
                    effectivePrevWord = candidate;
                    break;
                }
                if (!METRIC_QUALIFIER_WORDS.has(candidate)) {
                    break;
                }
            }
        }

        const eligiblePrev = (
            effectivePrevWord &&
            effectivePrevWord.length >= 3 &&
            !STOP_WORDS.has(effectivePrevWord) &&
            (!GENERIC_INFRA_WORDS.has(effectivePrevWord) || EXPLICIT_METRIC_LABELS.has(effectivePrevWord)) &&
            !METRIC_LABEL_LINK_WORDS.has(effectivePrevWord) &&
            !ordinalWords.has(effectivePrevWord)
        )
            ? (stemContext ? stemToken(effectivePrevWord) : effectivePrevWord)
            : '';
        const eligibleNext = (
            nextWord &&
            nextWord.length >= 3 &&
            !STOP_WORDS.has(nextWord) &&
            (!GENERIC_INFRA_WORDS.has(nextWord) || EXPLICIT_METRIC_LABELS.has(nextWord)) &&
            !METRIC_LABEL_LINK_WORDS.has(nextWord) &&
            !ordinalWords.has(nextWord)
        )
            ? (stemContext ? stemToken(nextWord) : nextWord)
            : '';
        const ctxTokens = [eligiblePrev, eligibleNext].filter(Boolean);
        const context = new Set(ctxTokens);
        if (!unit && context.size === 0) continue;
        const prevIsExplicit = Boolean(
            eligiblePrev &&
            (stemContext ? EXPLICIT_METRIC_LABEL_STEMS.has(eligiblePrev) : EXPLICIT_METRIC_LABELS.has(eligiblePrev))
        );
        const nextIsExplicit = Boolean(
            eligibleNext &&
            (stemContext ? EXPLICIT_METRIC_LABEL_STEMS.has(eligibleNext) : EXPLICIT_METRIC_LABELS.has(eligibleNext))
        );
        const primaryExplicitLabel = prevIsExplicit
            ? stemToken(eligiblePrev)
            : (nextIsExplicit ? stemToken(eligibleNext) : '');
        entries.push({
            raw: `${normNum}${unit}`,
            unit,
            prevLabel: eligiblePrev,
            nextLabel: eligibleNext,
            hasExplicitLabel: prevIsExplicit || nextIsExplicit,
            primaryExplicitLabel,
            context,
            ctx: context
        });
    }
    return entries;
}

function metricEntriesMatchUnchanged(ma, mb) {
    if (ma.raw !== mb.raw || ma.unit !== mb.unit) return false;
    if (ma.prevLabel && mb.prevLabel) {
        return ma.prevLabel === mb.prevLabel;
    }
    if (ma.prevLabel || mb.prevLabel) {
        return false;
    }
    if (ma.nextLabel && mb.nextLabel) {
        return ma.nextLabel === mb.nextLabel;
    }
    const ctxA = ma.context;
    const ctxB = mb.context;
    if (ctxA.size === 0 && ctxB.size === 0) return true;
    return false;
}

function subtractUnchangedMetrics(metricsA, metricsB) {
    const matchedB = new Set();
    const onlyInA = [];
    for (let i = 0; i < metricsA.length; i++) {
        const ma = metricsA[i];
        let foundIdx = -1;
        for (let j = 0; j < metricsB.length; j++) {
            if (matchedB.has(j)) continue;
            if (metricEntriesMatchUnchanged(ma, metricsB[j])) {
                foundIdx = j;
                break;
            }
        }
        if (foundIdx >= 0) {
            matchedB.add(foundIdx);
        } else {
            onlyInA.push(ma);
        }
    }
    const onlyInB = [];
    for (let j = 0; j < metricsB.length; j++) {
        if (!matchedB.has(j)) onlyInB.push(metricsB[j]);
    }
    return { onlyInA, onlyInB };
}

/**
 * Detects unresolved contradictions among top-ranked ACTIVE memory candidates.
 * Precomputes per-item token sets, polarity flags, and contextual numbers in O(N) before pair comparison.
 * @param {Array<object>} activeItems
 * @param {string[]} domainTerms
 * @returns {Array<object>}
 */
export function detectActiveConflicts(activeItems = [], domainTerms = []) {
    const conflicts = [];
    const memoryItems = activeItems.filter(it => it.type === 'memory' && (it.status || 'ACTIVE') === 'ACTIVE');
    if (memoryItems.length < 2) return conflicts;

    const NEGATED_AFFIRMATIVE_REGEX = /\b(?:(?:is|are|was|were|be|been|being)\s+not|isn't|aren't|wasn't|weren't|not)\s+(?:always|required|mandatory|enabled|enable|true|allow|allowed|permitted|supported|recommended|standard|active)\b/gi;
    const NEGATIVE_REGEX = /\b(never|must\s+not|do\s+not|don't|does\s+not|doesn't|did\s+not|didn't|cannot|can't|won't|will\s+not|should\s+not|shouldn't|forbid|forbidden|prohibit|prohibited|disabled|disable|false|disallow|ban|banned|reject|deprecated)\b/i;
    const STRONG_EXPERIENCE_NEG_REGEX = /\b(never\s+(?:(?:actually|really|previously|personally|ever|even|yet)\s+)?[a-z]{2,}(?:ed|en|t|d|ne)\b|starting\s+from\s+scratch|(?:have\s+not|haven't)\s+(?:(?:ever|yet|actually|personally)\s+)?[a-z]{2,}(?:ed|en|t|d|ne)\b)\b/i;
    const AFFIRMATIVE_REGEX = /\b(always|must|required|mandatory|enabled|enable|true|allow|allowed|standard|active)\b/i;
    const ORDINAL_CONTEXT_WORDS = new Set([
        'turn', 'session', 'sprint', 'week', 'weeks', 'day', 'days', 'phase', 'part',
        'item', 'step', 'note', 'log', 'milestone', 'batch', 'slot', 'tier', 'id',
        'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august',
        'september', 'october', 'november', 'december', 'line', 'page', 'section',
        'user', 'asst', 'assistant', 'date', 'conv', 'window'
    ]);

    const extractSubjectTokens = (text, isDialogue = false) => {
        const sourceText = isDialogue ? extractUserSegmentOnly(String(text || '')) : String(text || '');
        return new Set(
            sourceText
                .toLowerCase()
                .split(/[^a-z0-9_]+/)
                .filter(w => w.length >= 3 && !STOP_WORDS.has(w) && !TEMPORAL_CUE_WORDS.has(w) && !GENERIC_INFRA_WORDS.has(w) && !META_QUERY_WORDS.has(w) && !ORDINAL_CONTEXT_WORDS.has(w) && !/^\d+$/.test(w))
                .map(stemToken)
        );
    };

    const nonGenericDomain = domainTerms.filter(t => !STOP_WORDS.has(t) && !GENERIC_INFRA_WORDS.has(t));
    const domainStems = [...new Set((nonGenericDomain.length > 0 ? nonGenericDomain : domainTerms).map(stemToken))];

    // O(N) Precomputation
    const negGlobalRegex = new RegExp(STRONG_EXPERIENCE_NEG_REGEX.source, 'gi');
    const prepared = memoryItems.map(item => {
        const content = item.content || '';
        const parsedDialogue = extractDialogueTurns(content);
        const isDialogue = parsedDialogue.hasDialogue;
        const userSegment = isDialogue ? parsedDialogue.userText : content;
        const isLongDialogueItem = isDialogue && userSegment.length > 260;
        const negStrong = STRONG_EXPERIENCE_NEG_REGEX.test(userSegment);
        let negTokens = null;
        if (isLongDialogueItem && negStrong) {
            const windows = [];
            for (const m of userSegment.matchAll(negGlobalRegex)) {
                const afterNeg = userSegment.slice(m.index, m.index + 150);
                const boundaryMatch = afterNeg.match(/[.;!?\n]|,\s*(?:but|so|and\s+i|however|although|though)\b/i);
                const clauseText = boundaryMatch ? afterNeg.slice(0, boundaryMatch.index) : afterNeg;
                windows.push(clauseText);
            }
            negTokens = extractSubjectTokens(windows.join(' '), false);
        }
        const hasNegatedAff = !isLongDialogueItem && NEGATED_AFFIRMATIVE_REGEX.test(userSegment);
        NEGATED_AFFIRMATIVE_REGEX.lastIndex = 0;
        const affScrubbedSegment = !isLongDialogueItem
            ? userSegment.replace(NEGATED_AFFIRMATIVE_REGEX, ' ')
            : '';
        return {
            id: normalizeEpistemicIdKey(item.id),
            created_at: item.created_at || null,
            lineageIds: new Set([
                ...(item.lineage || []).map(l => normalizeEpistemicIdKey(l.id)),
                ...(item._lineageIds || []).map(id => normalizeEpistemicIdKey(id))
            ]),
            tokens: extractSubjectTokens(content, isDialogue),
            negTokens,
            userExcerpt: sliceUtf16Safe(String(userSegment || '').replace(/\s+/g, ' ').trim(), 140),
            isDialogue,
            isLong: isLongDialogueItem,
            negStrong,
            negShort: !isLongDialogueItem && (hasNegatedAff || NEGATIVE_REGEX.test(userSegment)),
            affShort: !isLongDialogueItem && AFFIRMATIVE_REGEX.test(affScrubbedSegment),
            nums: !isLongDialogueItem ? extractNormalizedMetrics(userSegment, ORDINAL_CONTEXT_WORDS, false) : []
        };
    });

    const bestLongConflictByNegId = new Map();
    const shortConflicts = [];

    for (let i = 0; i < prepared.length; i++) {
        const a = prepared[i];
        for (let j = i + 1; j < prepared.length; j++) {
            const b = prepared[j];

            if (a.lineageIds.has(b.id) || b.lineageIds.has(a.id)) continue;

            const isLongDialogue = a.isLong || b.isLong;
            const negA = isLongDialogue ? a.negStrong : (a.negShort || a.negStrong);
            const negB = isLongDialogue ? b.negStrong : (b.negShort || b.negStrong);

            // Fast skip for long dialogue pairs where neither is a negative experience claim
            if (isLongDialogue && negA === negB) continue;

            const tokensA = (isLongDialogue && negA && a.negTokens) ? a.negTokens : a.tokens;
            const tokensB = (isLongDialogue && negB && b.negTokens) ? b.negTokens : b.tokens;
            const sharedSubjects = [];
            for (const t of tokensA) {
                if (tokensB.has(t)) sharedSubjects.push(t);
            }
            if (sharedSubjects.length < 2) continue;

            const unionSize = (tokensA.size + tokensB.size - sharedSubjects.length) || 1;
            const subjectJaccard = sharedSubjects.length / unionSize;

            if (domainStems.length > 0) {
                // Guard against single-domain-stem coding questions (e.g., "how to implement a login feature" -> ["login"])
                // triggering false conflict storms across unrelated long dialogue turns (BUG-07)
                if (isLongDialogue && domainStems.length < 2 && (sharedSubjects.length < 3 || subjectJaccard < 0.25)) {
                    continue;
                }
                const matchedQueryStems = domainStems.filter(dt =>
                    sharedSubjects.some(s => s === dt || (dt.length >= 5 && (s.startsWith(dt) || dt.startsWith(s))))
                );
                const minRequired = (isLongDialogue && domainStems.length >= 2) ? 2 : 1;
                if (matchedQueryStems.length < minRequired) continue;
                if (isLongDialogue && matchedQueryStems.length < 3 && matchedQueryStems.length / domainStems.length < 0.50) continue;
            }

            const polarityConflict = isLongDialogue
                ? (negA !== negB && sharedSubjects.length >= 2)
                : ((negA && !negB && b.affShort) || (negB && !negA && a.affShort) || (negA !== negB && sharedSubjects.length >= 3));

            let numericConflict = false;
            if (!isLongDialogue && a.nums.length > 0 && b.nums.length > 0) {
                const { onlyInA, onlyInB } = subtractUnchangedMetrics(a.nums, b.nums);
                if (onlyInA.length > 0 && onlyInB.length > 0) {
                    const comparableMetric = onlyInA.some(na =>
                        onlyInB.some(nb => {
                            if (na.unit !== nb.unit) return false;
                            if (na.unit === '' && (na.hasExplicitLabel || nb.hasExplicitLabel)) {
                                return Boolean(
                                    na.hasExplicitLabel &&
                                    nb.hasExplicitLabel &&
                                    na.primaryExplicitLabel &&
                                    na.primaryExplicitLabel === nb.primaryExplicitLabel
                                );
                            }
                            return (
                                [...na.context].some(c => nb.context.has(c)) ||
                                (na.unit !== '' && subjectJaccard >= 0.35) ||
                                subjectJaccard >= 0.45
                            );
                        })
                    );
                    if (comparableMetric && (subjectJaccard >= 0.35 || sharedSubjects.length >= 3)) {
                        numericConflict = true;
                    }
                }
            }

            if (polarityConflict || numericConflict) {
                const [olderItem, newerItem] = compareEpistemicChronology(a, b) <= 0 ? [a, b] : [b, a];
                const newerId = newerItem.id;
                const olderId = olderItem.id;
                if (isLongDialogue) {
                    const negItem = negA ? a : b;
                    const affItem = negA ? b : a;
                    const strength = (subjectJaccard * 2.0) + (sharedSubjects.length * 0.15);
                    const prev = bestLongConflictByNegId.get(negItem.id);
                    if (!prev || strength > prev._strength) {
                        bestLongConflictByNegId.set(negItem.id, {
                            _strength: strength,
                            _newerItem: newerItem,
                            entry: {
                                memory_ids: [olderId, newerId],
                                newer_id: newerId,
                                older_id: olderId,
                                shared_subject: sharedSubjects.slice(0, 5),
                                conflict_type: 'polarity_contradiction',
                                resolution_hint: `Direct contradiction between Memory #${affItem.id} ("${affItem.userExcerpt}...") and Memory #${negItem.id} ("${negItem.userExcerpt}...") without formal supersession.`
                            }
                        });
                    }
                } else {
                    const strength = (polarityConflict ? 0.5 : 0.35) + (subjectJaccard * 2.0) + (sharedSubjects.length * 0.15);
                    shortConflicts.push({
                        _strength: strength,
                        _newerItem: newerItem,
                        entry: {
                            memory_ids: [olderId, newerId],
                            newer_id: newerId,
                            older_id: olderId,
                            shared_subject: sharedSubjects.slice(0, 5),
                            conflict_type: polarityConflict ? 'polarity_contradiction' : 'value_contradiction',
                            resolution_hint: `Memory #${newerId} is newer than #${olderId}, but #${olderId} remains ACTIVE without formal supersession.`
                        }
                    });
                }
            }
        }
    }

    const allConflictedIdSet = new Set();
    for (const sc of shortConflicts) {
        for (const cid of sc.entry.memory_ids) allConflictedIdSet.add(cid);
    }
    for (const lc of bestLongConflictByNegId.values()) {
        for (const cid of lc.entry.memory_ids) allConflictedIdSet.add(cid);
    }

    if (shortConflicts.length > 0) {
        const cappedShort = shortConflicts
            .sort((x, y) => (y._strength - x._strength) || compareEpistemicChronology(y._newerItem, x._newerItem))
            .slice(0, MAX_SHORT_CONFLICTS)
            .map(x => x.entry);
        conflicts.push(...cappedShort);
    }

    if (bestLongConflictByNegId.size > 0) {
        const dedupedLong = [...bestLongConflictByNegId.values()]
            .sort((x, y) => y._strength - x._strength)
            .slice(0, 3)
            .map(x => x.entry);
        conflicts.push(...dedupedLong);
    }

    Object.defineProperty(conflicts, 'allConflictedIds', {
        value: [...allConflictedIdSet],
        enumerable: false
    });

    return conflicts;
}

function isAttrTermEligible(term) {
    return Boolean(term) && !/^\d+$/.test(term) && (term.length >= 3 || TECH_TWO_CHAR_TOKENS.has(term));
}

function expandQueryTermStems(term) {
    const t = String(term || '').trim().toLowerCase();
    if (!t) return [];
    if (/[.-]/.test(t)) {
        const parts = t.split(/[^a-z0-9_]+/).filter(p => p.length >= 2);
        if (parts.length > 0) {
            return [...new Set(parts.map(stemToken))];
        }
    }
    const st = stemToken(t);
    return st ? [st] : [];
}

/**
 * Vocabulary-free Query Term Attestation diagnostic:
 * Computes which distinctive query terms are absent from the USER statements of the packed memories,
 * without using any hardcoded word lists or suppressing retrieved results.
 * @param {string[]} distinctiveTerms
 * @param {Array<object>} packedItems
 * @param {Array<object>} [_allCandidateRows=[]]
 * @returns {string[]}
 */
export function computeUnattestedQueryTerms(distinctiveTerms = [], packedItems = [], _allCandidateRows = []) {
    if (!Array.isArray(distinctiveTerms) || distinctiveTerms.length === 0 || !Array.isArray(packedItems) || packedItems.length === 0) {
        return [];
    }
    const packedUserStems = new Set();
    let hasMemoryItem = false;
    for (const r of packedItems) {
        if (!r || (r.type !== undefined && r.type !== 'memory')) continue;
        hasMemoryItem = true;
        if (r._userStems instanceof Set && (r._userStems.size > 0 || r._hasDialogueTurn === true)) {
            for (const s of r._userStems) packedUserStems.add(s);
        } else {
            addTokenizedStems(extractUserSegmentOnly(r.content || ''), packedUserStems);
        }
    }
    if (!hasMemoryItem) return [];
    return distinctiveTerms.filter(t => {
        const clean = String(t || '').trim().toLowerCase();
        if (!isAttrTermEligible(clean)) return false;
        const stems = expandQueryTermStems(clean);
        if (stems.length === 0) return false;
        return packedUserStems.size === 0 ? true : !stems.every(s => packedUserStems.has(s));
    });
}

/**
 * Computes which informative distinctive query terms (non-numeric `>= 3`-char terms or 2-char
 * technical tokens) have zero exact or stemmed occurrences across the ENTIRE candidate store
 * (both USER and ASSISTANT segments plus steering nuggets), without using any hardcoded word lists
 * or suppressing retrieved results.
 * @param {string[]} distinctiveTerms
 * @param {Array<object>} allCandidateRows
 * @param {Array<object>} [nuggetItems=[]]
 * @returns {string[]}
 */
export function computeCorpusUnattestedTerms(distinctiveTerms = [], allCandidateRows = [], nuggetItems = []) {
    if (!Array.isArray(distinctiveTerms) || distinctiveTerms.length === 0) {
        return [];
    }
    const rows = Array.isArray(allCandidateRows) ? allCandidateRows : [];
    const nuggets = Array.isArray(nuggetItems) ? nuggetItems : [];
    if (rows.length === 0 && nuggets.length === 0) {
        return [];
    }
    const corpusStems = new Set();
    for (const r of rows) {
        if (!r || typeof r !== 'object') continue;
        if (r._stems instanceof Set && r._stems.size > 0) {
            for (const s of r._stems) corpusStems.add(s);
        } else {
            addTokenizedStems(`${r.content || ''} ${r.tags || ''}`, corpusStems);
        }
    }
    for (const n of nuggets) {
        if (!n || typeof n !== 'object') continue;
        addTokenizedStems(`${n.key || ''} ${n.content || n.value || ''}`, corpusStems);
    }
    if (corpusStems.size === 0) return [];

    return distinctiveTerms.filter(raw => {
        const t = String(raw || '').trim().toLowerCase();
        if (!isAttrTermEligible(t)) return false;
        const stems = expandQueryTermStems(t);
        if (stems.length === 0) return false;
        if (stems.every(s => corpusStems.has(s))) return false;
        return !corpusStems.has(t);
    });
}

/**
 * Detects passive chronological state updates across retrieved ACTIVE memories (including long conversational
 * dialogue turns) without mutating unresolved contradiction status (`CONFLICTED`).
 * Identifies ordered `(older_id -> newer_id)` pairs on the queried subject where the later memory expresses
 * a state transition or updated contextual quantity in its user statement.
 * @param {Array<object>} activeItems
 * @param {string[]} [domainTerms=[]]
 * @returns {Array<{older_id: number, newer_id: number, shared_subject: string[], older_excerpt: string, newer_excerpt: string}>}
 */
export function detectTemporalUpdates(activeItems = [], domainTerms = []) {
    const memoryItems = activeItems
        .filter(it => it.type === 'memory' && (it.status || 'ACTIVE') === 'ACTIVE')
        .map(it => ({ ...it, _normId: normalizeEpistemicIdKey(it.id) }))
        .sort((a, b) => compareEpistemicChronology({ id: a._normId, created_at: a.created_at }, { id: b._normId, created_at: b.created_at }));
    if (memoryItems.length < 2) return [];

    const ORDINAL_WORDS = new Set([
        'turn', 'session', 'sprint', 'week', 'weeks', 'day', 'days', 'phase', 'part',
        'item', 'step', 'note', 'log', 'milestone', 'batch', 'slot', 'tier', 'id',
        'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august',
        'september', 'october', 'november', 'december', 'line', 'page', 'section',
        'user', 'asst', 'assistant', 'date', 'conv', 'window'
    ]);

    const stripTurnHeader = (raw) =>
        String(raw || '').replace(/\[[^\]]*\b(?:session|turn)\b[^\]]*\]\s*/gi, '').trim();

    const extractUserClause = (content) => {
        const str = String(content || '');
        const parsed = extractDialogueTurns(str);
        const userOnly = parsed.hasDialogue ? parsed.userText : str;
        return stripTurnHeader(userOnly);
    };

    const extractStems = (text) => new Set(
        String(text || '')
            .toLowerCase()
            .split(/[^a-z0-9_]+/)
            .filter(w => w.length >= 3 && !STOP_WORDS.has(w) && !TEMPORAL_CUE_WORDS.has(w) && !GENERIC_INFRA_WORDS.has(w) && !META_QUERY_WORDS.has(w) && !ORDINAL_WORDS.has(w) && !/^\d+$/.test(w))
            .map(stemToken)
    );

    const nonGenericDomain = domainTerms.filter(t => !STOP_WORDS.has(t) && !GENERIC_INFRA_WORDS.has(t));
    const domainStems = [...new Set((nonGenericDomain.length > 0 ? nonGenericDomain : domainTerms).map(stemToken))];

    const prepared = memoryItems.map(it => {
        const userText = extractUserClause(it.content);
        return {
            id: it._normId,
            created_at: it.created_at || null,
            lineageIds: new Set((it.lineage || []).map(l => normalizeEpistemicIdKey(l.id))),
            stems: extractStems(userText),
            hasTransition: STATE_TRANSITION_REGEX.test(userText),
            metrics: extractNormalizedMetrics(userText, ORDINAL_WORDS, true),
            excerpt: sliceUtf16Safe(userText.replace(/\s+/g, ' ').trim(), 120)
        };
    });

    const bestByNewerId = new Map();
    for (let j = 1; j < prepared.length; j++) {
        const newer = prepared[j];
        for (let i = 0; i < j; i++) {
            const older = prepared[i];
            if (older.lineageIds.has(newer.id) || newer.lineageIds.has(older.id)) continue;

            const sharedSubjects = [];
            for (const s of older.stems) {
                if (newer.stems.has(s)) sharedSubjects.push(s);
            }
            if (sharedSubjects.length < 2) continue;

            const unionSize = (older.stems.size + newer.stems.size - sharedSubjects.length) || 1;
            const subjectJaccard = sharedSubjects.length / unionSize;

            if (domainStems.length > 0) {
                const matchedQueryStems = domainStems.filter(dt =>
                    sharedSubjects.some(s => s === dt || (dt.length >= 5 && (s.startsWith(dt) || dt.startsWith(s))))
                );
                if (matchedQueryStems.length < 1) continue;
                if (domainStems.length >= 3 && matchedQueryStems.length < 2 && subjectJaccard < 0.22) continue;
            }

            let comparableMetricShift = false;
            if (older.metrics.length > 0 && newer.metrics.length > 0) {
                const { onlyInA: onlyInOlder, onlyInB: onlyInNewer } = subtractUnchangedMetrics(older.metrics, newer.metrics);
                if (onlyInOlder.length > 0 && onlyInNewer.length > 0) {
                    comparableMetricShift = onlyInOlder.some(ma =>
                        onlyInNewer.some(mb =>
                            ma.unit === mb.unit &&
                            (
                                (ma.unit !== '' && [...ma.ctx].some(c => mb.ctx.has(c))) ||
                                (ma.unit !== '' && subjectJaccard >= 0.28) ||
                                ([...ma.ctx].some(c => mb.ctx.has(c)) && subjectJaccard >= 0.24)
                            )
                        )
                    );
                }
            }

            if (!newer.hasTransition && !comparableMetricShift) continue;

            const strength =
                (newer.hasTransition ? 0.5 : 0) +
                (comparableMetricShift ? 0.45 : 0) +
                subjectJaccard * 1.6 +
                sharedSubjects.length * 0.12;

            const prev = bestByNewerId.get(newer.id);
            if (!prev || strength > prev._strength) {
                bestByNewerId.set(newer.id, {
                    _strength: strength,
                    _newerItem: newer,
                    entry: {
                        older_id: older.id,
                        newer_id: newer.id,
                        shared_subject: sharedSubjects.slice(0, 5),
                        older_excerpt: older.excerpt,
                        newer_excerpt: newer.excerpt
                    }
                });
            }
        }
    }

    return [...bestByNewerId.values()]
        .sort((a, b) => compareEpistemicChronology(b._newerItem, a._newerItem) || (b._strength - a._strength))
        .slice(0, 3)
        .map(x => x.entry);
}

function extractUserSegmentOnly(raw = '') {
    const str = String(raw || '');
    if (!str) return '';
    const parsed = extractDialogueTurns(str);
    if (parsed.hasDialogue) {
        return parsed.userText;
    }
    return str;
}

function addTokenizedStems(text = '', targetSet = new Set()) {
    const lower = String(text || '').toLowerCase();
    for (const tok of lower.split(/[^a-z0-9_]+/)) {
        if (tok.length >= 2) {
            targetSet.add(stemToken(tok));
        }
    }
    return targetSet;
}

function parseCandidateSessionId(row) {
    if (!row || typeof row !== 'object') return null;
    const safeMetaSession = (
        typeof row._sessionId === 'number' &&
        Number.isSafeInteger(row._sessionId) &&
        row._sessionId >= 0
    )
        ? row._sessionId
        : (typeof row._sessionId === 'string' && /^\d+$/.test(row._sessionId.trim()) ? row._sessionId : null);
    const fromContent = parseSessionId(row.content || '', safeMetaSession);
    if (fromContent !== null && Number.isSafeInteger(fromContent) && fromContent >= 0) return fromContent;
    const rawTags = row.tags ? String(row.tags) : '';
    if (rawTags) {
        const tagMatch = rawTags.match(/\bsession[\s_:-]*(\d+)\b/i);
        if (tagMatch) {
            const parsed = Number(tagMatch[1]);
            if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
        }
    }
    return null;
}

function parseCandidateTurnSpan(row) {
    if (!row || typeof row !== 'object') return null;
    const content = String(row.content || '');
    const m = content.match(/\[[^\]]*\bTurn\s*#\s*(\d+)(?:\s*\/\s*(\d+))?\b/i);
    if (!m) return null;
    const start = Number(m[1]);
    if (!Number.isFinite(start)) return null;
    const second = m[2] !== undefined ? Number(m[2]) : null;
    // Handle paired USER/ASSISTANT message spans (`Turn #0/1`, `Turn #2/3`) vs single-turn ordinals (`Turn #4/24`)
    const end = (second !== null && Number.isFinite(second) && second === start + 1)
        ? second
        : start;
    return { start, end };
}

/**
 * Vocabulary-free Compositional Attribute Grounding Evaluator (Pillar 3):
 * Evaluates whether queried attributes are jointly attested with their entity/topic anchors
 * inside USER statements across +-1 same-session turn windows, without any hardcoded word lists.
 *
 * @param {string[]} [distinctiveTerms=[]]
 * @param {Array<object>} [packedItems=[]]
 * @param {Array<object>} [allCandidateRows=[]]
 * @param {{ maxRawCosine?: number, isGenerativeAdvisory?: boolean }} [options={}]
 * @returns {{
 *   status: 'GROUNDED' | 'UNATTESTED_ATTRIBUTE' | 'UNSUPPORTED',
 *   attested_anchors: string[],
 *   unattested_user_terms: string[],
 *   unlinked_attribute_terms: string[],
 *   max_joint_user_coverage: number,
 *   max_raw_cosine: number
 * }}
 */
export function evaluateAttributeGrounding(
    distinctiveTerms = [],
    packedItems = [],
    allCandidateRows = [],
    options = {}
) {
    const { maxRawCosine, isGenerativeAdvisory = false } = options || {};
    const rawCos = (typeof maxRawCosine === 'number' && Number.isFinite(maxRawCosine))
        ? Number(maxRawCosine)
        : 0;
    const roundedRawCos = Number(rawCos.toFixed(4));

    const seenTerms = new Set();
    const terms = [];
    if (Array.isArray(distinctiveTerms)) {
        for (const raw of distinctiveTerms) {
            if (typeof raw !== 'string') continue;
            const t = raw.trim().toLowerCase();
            if (isAttrTermEligible(t) && !seenTerms.has(t)) {
                seenTerms.add(t);
                terms.push(t);
            }
        }
    }

    if (!Array.isArray(allCandidateRows) || allCandidateRows.length === 0) {
        return {
            status: isGenerativeAdvisory ? 'GROUNDED' : 'UNSUPPORTED',
            attested_anchors: [],
            unattested_user_terms: isGenerativeAdvisory ? [] : terms,
            unlinked_attribute_terms: [],
            max_joint_user_coverage: isGenerativeAdvisory ? 1 : 0,
            max_raw_cosine: roundedRawCos
        };
    }

    const queryStemSet = new Set();
    const termStemsMap = new Map();
    for (const t of terms) {
        const expanded = expandQueryTermStems(t);
        if (expanded.length > 0) {
            termStemsMap.set(t, expanded);
            for (const s of expanded) queryStemSet.add(s);
        }
    }

    if (isGenerativeAdvisory || terms.length < 2 || queryStemSet.size < 2) {
        return {
            status: 'GROUNDED',
            attested_anchors: [],
            unattested_user_terms: [],
            unlinked_attribute_terms: [],
            max_joint_user_coverage: 1,
            max_raw_cosine: roundedRawCos
        };
    }

    const getUserStemsForRow = (r) => {
        if (!r || typeof r !== 'object') return new Set();
        const isTruncated = r._wasTruncated === true;
        const structuredChain = !isTruncated
            ? ((Array.isArray(r.lineage) && r.lineage.length > 1)
                ? r.lineage
                : ((Array.isArray(r._lineageChain) && r._lineageChain.length > 1) ? r._lineageChain : null))
            : null;
        const renderedSteps = (Array.isArray(r._renderedLineageSteps) && r._renderedLineageSteps.length > 0)
            ? r._renderedLineageSteps
            : null;
        const hasExplicitRenderedLineage = typeof r._renderedLineageText === 'string';
        const lineageSourceText = isTruncated
            ? (hasExplicitRenderedLineage ? r._renderedLineageText : '')
            : (hasExplicitRenderedLineage ? r._renderedLineageText : (r._lineageText || r.lineageText || ''));
        const activeLineageChain = structuredChain || renderedSteps;
        const lineageUserLower = activeLineageChain
            ? activeLineageChain
                .filter(s => String(s?.status || 'ACTIVE').toUpperCase() !== 'INVALIDATED')
                .map(s => extractUserSegmentOnly(s?.content || ''))
                .join(' ')
                .toLowerCase()
            : (lineageSourceText
                ? extractUserSegmentOnly(lineageSourceText).toLowerCase()
                : '');

        const rawContent = String(r.content || '');
        const parsedDialogue = extractDialogueTurns(rawContent);
        const hasDialogue = parsedDialogue.hasDialogue;
        const baseText = hasDialogue ? parsedDialogue.userText : rawContent;

        let out;
        if (!isTruncated && r._userStems instanceof Set && (r._userStems.size > 0 || r._hasDialogueTurn === true)) {
            out = new Set(r._userStems);
            if (lineageUserLower) addTokenizedStems(lineageUserLower, out);
        } else {
            const userText = `${baseText} ${lineageUserLower}`.toLowerCase();
            out = addTokenizedStems(userText, new Set());
        }

        // Preserve explicit structural/anchor tags while blocking AUTO_TAG tags sourced from ASSISTANT:-only text (S5-07).
        // For truncated excerpts, never restore grounding credit from hidden tags not rendered in the retained excerpt.
        if (!isTruncated && r.tags) {
            const tagList = Array.isArray(r.tags)
                ? r.tags
                : (() => {
                    if (typeof r.tags !== 'string') return [];
                    try {
                        const parsed = JSON.parse(r.tags);
                        return Array.isArray(parsed) ? parsed : [r.tags];
                    } catch {
                        return r.tags.split(/[,\s]+/).filter(Boolean);
                    }
                })();
            if (tagList.length > 0) {
                const assistantOnlyStems = new Set();
                if (hasDialogue) {
                    const userOnlyStems = addTokenizedStems(baseText.toLowerCase(), new Set());
                    const assistantText = parsedDialogue.assistantText.toLowerCase();
                    for (const st of addTokenizedStems(assistantText, new Set())) {
                        if (!userOnlyStems.has(st)) assistantOnlyStems.add(st);
                    }
                }
                for (const rawTag of tagList) {
                    const t = String(rawTag || '').trim().toLowerCase();
                    if (!t) continue;
                    const tagStems = addTokenizedStems(t, new Set());
                    for (const st of tagStems) {
                        if (!assistantOnlyStems.has(st)) out.add(st);
                    }
                }
            }
        }
        return out;
    };

    const annotatedRows = allCandidateRows.map((r, origIdx) => {
        const id = Number(r?.id || 0);
        const sessionId = parseCandidateSessionId(r);
        const turnSpan = parseCandidateTurnSpan(r);
        return { r, origIdx, id, sessionId, turnSpan };
    });

    // Map row id -> sessionId before sorting so tag-only session rows separated only by interleaved other-session/atomic IDs remain adjacent
    const sessionByRowId = new Map();
    for (let i = 0; i < annotatedRows.length; i++) {
        const item = annotatedRows[i];
        if (Number.isFinite(item.id) && item.id > 0) {
            sessionByRowId.set(item.id, item.sessionId);
        }
    }

    annotatedRows.sort((a, b) => {
        const aNull = a.sessionId === null ? 1 : 0;
        const bNull = b.sessionId === null ? 1 : 0;
        if (aNull !== bNull) return aNull - bNull;
        if (a.sessionId !== b.sessionId) return (a.sessionId || 0) - (b.sessionId || 0);
        const aOrder = a.turnSpan !== null ? a.turnSpan.start : a.id;
        const bOrder = b.turnSpan !== null ? b.turnSpan.start : b.id;
        if (aOrder !== bOrder) return aOrder - bOrder;
        if (a.id !== b.id) return a.id - b.id;
        return a.origIdx - b.origIdx;
    });

    const corpusN = annotatedRows.length;
    const dfByStem = new Map();
    for (const s of queryStemSet) dfByStem.set(s, 0);

    const rowQueryStems = new Array(corpusN);
    const rowSessionIds = new Array(corpusN);
    const rowIds = new Array(corpusN);
    const rowTurnSpans = new Array(corpusN);

    for (let i = 0; i < corpusN; i++) {
        const entry = annotatedRows[i];
        rowIds[i] = entry.id;
        rowSessionIds[i] = entry.sessionId;
        rowTurnSpans[i] = entry.turnSpan;
        const uStems = getUserStemsForRow(entry.r);
        let matched = null;
        for (const s of queryStemSet) {
            if (uStems.has(s)) {
                dfByStem.set(s, (dfByStem.get(s) || 0) + 1);
                if (!matched) matched = new Set();
                matched.add(s);
            }
        }
        rowQueryStems[i] = matched;
    }

    const areAdjacentSameSessionTurns = (idxA, idxB) => {
        if (idxB < 0 || idxB >= corpusN) return false;
        const sessA = rowSessionIds[idxA];
        if (sessA === null || rowSessionIds[idxB] !== sessA) return false;
        const spA = rowTurnSpans[idxA];
        const spB = rowTurnSpans[idxB];
        if (spA !== null && spB !== null) {
            return Math.max(spA.start, spB.start) - Math.min(spA.end, spB.end) <= 1;
        }
        const idA = rowIds[idxA];
        const idB = rowIds[idxB];
        if (Number.isFinite(idA) && Number.isFinite(idB) && idA > 0 && idB > 0) {
            const delta = Math.abs(idB - idA);
            if (delta <= 1) return true;
            if (delta <= 8) {
                const lo = Math.min(idA, idB);
                const hi = Math.max(idA, idB);
                for (let mid = lo + 1; mid < hi; mid++) {
                    if (!sessionByRowId.has(mid) || sessionByRowId.get(mid) === sessA) {
                        return false;
                    }
                }
                return true;
            }
        }
        return false;
    };

    const packedUserStems = new Set();
    const firstPackedIdxByStem = new Map();
    const deliveredPackedById = new Map();
    const orphanDeliveredStems = [];
    if (Array.isArray(packedItems)) {
        let memRank = 0;
        for (const it of packedItems) {
            if (!it || (it.type !== undefined && it.type !== 'memory')) continue;
            const itStems = getUserStemsForRow(it);
            if (it.id !== undefined && it.id !== null) {
                const itIdKey = normalizeEpistemicIdKey(it.id);
                const prev = deliveredPackedById.get(itIdKey);
                if (prev) {
                    for (const s of itStems) prev.add(s);
                } else {
                    deliveredPackedById.set(itIdKey, new Set(itStems));
                }
            } else {
                orphanDeliveredStems.push(itStems);
            }
            for (const s of queryStemSet) {
                if (itStems.has(s)) {
                    packedUserStems.add(s);
                    if (!firstPackedIdxByStem.has(s)) {
                        firstPackedIdxByStem.set(s, memRank);
                    }
                }
            }
            memRank++;
        }
    }

    // Track delivered-evidence query stems exclusively from retained/packed items so neither
    // truncated excerpts nor unpacked candidate rows can inflate joint coverage or anchor linkage.
    // Corpus-wide dfUser remains computed from rowQueryStems above.
    const deliveredRowQueryStems = new Array(corpusN);
    const deliveredRowFlags = new Uint8Array(corpusN);
    const matchedCandidateIdKeys = new Set();
    for (let i = 0; i < corpusN; i++) {
        const entry = annotatedRows[i];
        if (entry.r?.id === undefined || entry.r?.id === null) {
            deliveredRowQueryStems[i] = null;
            continue;
        }
        const rowIdKey = normalizeEpistemicIdKey(entry.r.id);
        const dStems = deliveredPackedById.get(rowIdKey);
        if (dStems) {
            deliveredRowFlags[i] = 1;
            matchedCandidateIdKeys.add(rowIdKey);
            let dMatched = null;
            for (const s of queryStemSet) {
                if (dStems.has(s)) {
                    if (!dMatched) dMatched = new Set();
                    dMatched.add(s);
                }
            }
            deliveredRowQueryStems[i] = dMatched;
        } else {
            deliveredRowQueryStems[i] = null;
        }
    }

    const extraDeliveredWindows = [];
    const pushExtraDelivered = (stemSet) => {
        let dMatched = null;
        for (const s of queryStemSet) {
            if (stemSet.has(s)) {
                if (!dMatched) dMatched = new Set();
                dMatched.add(s);
            }
        }
        if (dMatched) extraDeliveredWindows.push(dMatched);
    };
    for (const [idKey, stemSet] of deliveredPackedById.entries()) {
        if (!matchedCandidateIdKeys.has(idKey)) {
            pushExtraDelivered(stemSet);
        }
    }
    for (const stemSet of orphanDeliveredStems) {
        pushExtraDelivered(stemSet);
    }

    const termEntries = terms.map(t => {
        const stems = termStemsMap.get(t) || [stemToken(t)];
        const stem = stems[0];
        let dfUser = 0;
        if (stems.length === 1) {
            dfUser = dfByStem.get(stem) || 0;
        } else {
            for (let k = 0; k < corpusN; k++) {
                const rq = rowQueryStems[k];
                if (rq && stems.every(s => rq.has(s))) dfUser++;
            }
        }
        return {
            term: t,
            stem,
            stems,
            dfUser
        };
    });

    const windows = new Array(corpusN);
    for (let k = 0; k < corpusN; k++) {
        if (!deliveredRowFlags[k]) {
            windows[k] = null;
            continue;
        }
        const currSet = deliveredRowQueryStems[k];
        const prevSet = areAdjacentSameSessionTurns(k, k - 1)
            ? deliveredRowQueryStems[k - 1]
            : null;
        const nextSet = areAdjacentSameSessionTurns(k, k + 1)
            ? deliveredRowQueryStems[k + 1]
            : null;

        let wk = null;
        if (currSet && !prevSet && !nextSet) {
            wk = currSet;
        } else if (currSet || prevSet || nextSet) {
            wk = new Set();
            if (prevSet) for (const s of prevSet) wk.add(s);
            if (currSet) for (const s of currSet) wk.add(s);
            if (nextSet) for (const s of nextSet) wk.add(s);
        }
        windows[k] = wk;
    }

    const anchorEntries = termEntries
        .filter(e => e.dfUser >= 1 && e.stems.every(s => packedUserStems.has(s)))
        .slice()
        .sort((a, b) => {
            if (a.dfUser !== b.dfUser) return a.dfUser - b.dfUser;
            const rankA = firstPackedIdxByStem.get(a.stem) ?? Infinity;
            const rankB = firstPackedIdxByStem.get(b.stem) ?? Infinity;
            if (rankA !== rankB) return rankA - rankB;
            return b.term.length - a.term.length;
        });

    const attested_anchors = anchorEntries.map(e => e.term);
    const uniqueAnchorStemCount = new Set(anchorEntries.map(e => e.stem)).size;

    const unattestedEntries = termEntries.filter(e => isAttrTermEligible(e.term) && e.dfUser === 0);
    const unattested_user_terms = unattestedEntries.map(e => e.term);
    const uniqueUnattestedStemCount = new Set(unattestedEntries.map(e => e.stem)).size;

    const deliveredWindows = extraDeliveredWindows.length > 0
        ? [...windows, ...extraDeliveredWindows]
        : windows;

    const sharesWindow = (stemsA, stemsB) => {
        const arrA = Array.isArray(stemsA) ? stemsA : [stemsA];
        const arrB = Array.isArray(stemsB) ? stemsB : [stemsB];
        if (arrA.length === 0 || arrB.length === 0) return false;
        if (arrA.length === arrB.length && arrA.every((s, idx) => s === arrB[idx])) return true;
        for (let k = 0; k < deliveredWindows.length; k++) {
            const wk = deliveredWindows[k];
            if (wk && arrA.every(s => wk.has(s)) && arrB.every(s => wk.has(s))) return true;
        }
        return false;
    };

    const unlinked_attribute_terms = [];
    const unlinkedStemSet = new Set();
    let maxJointCoverage = 0;
    if (anchorEntries.length >= 1) {
        const ubiquitousCeiling = Math.max(3, corpusN * 0.40);
        const nonUbiquitous = anchorEntries.filter(e => e.dfUser <= ubiquitousCeiling);
        const anchorPool = nonUbiquitous.length > 0 ? nonUbiquitous : anchorEntries;

        let primaryFirst = anchorPool[0];
        if ((firstPackedIdxByStem.get(primaryFirst.stem) ?? Infinity) > 0) {
            const topPackedAnchor = anchorPool.find(e => firstPackedIdxByStem.get(e.stem) === 0);
            if (topPackedAnchor && !sharesWindow(primaryFirst.stems, topPackedAnchor.stems)) {
                primaryFirst = topPackedAnchor;
            }
        }

        const primaryAnchorGroups = [primaryFirst.stems];
        const primaryAnchorStems = new Set(primaryFirst.stems);
        if (queryStemSet.size >= 3 && anchorPool.length >= 2) {
            const secondCandidate = anchorPool.find(
                e => e.term !== primaryFirst.term &&
                     (nonUbiquitous.length === 0 || e.dfUser <= ubiquitousCeiling) &&
                     sharesWindow(primaryFirst.stems, e.stems)
            );
            if (secondCandidate) {
                primaryAnchorGroups.push(secondCandidate.stems);
                for (const s of secondCandidate.stems) primaryAnchorStems.add(s);
            }
        }

        const windowMatchesPrimaryAnchor = (wk) =>
            primaryAnchorGroups.some(group => group.every(anchorStem => wk.has(anchorStem)));

        // Compute maxJointCoverage strictly over delivered windows containing every component of >= 1 primaryAnchorGroup
        for (let k = 0; k < deliveredWindows.length; k++) {
            const wk = deliveredWindows[k];
            if (!wk || wk.size === 0) continue;
            if (!windowMatchesPrimaryAnchor(wk)) continue;
            const cov = wk.size / queryStemSet.size;
            if (cov > maxJointCoverage) maxJointCoverage = cov;
        }

        for (const entry of termEntries) {
            if (!isAttrTermEligible(entry.term) || entry.dfUser < 1 || entry.stems.every(s => primaryAnchorStems.has(s))) {
                continue;
            }
            let linked = false;
            for (let k = 0; k < deliveredWindows.length; k++) {
                const wk = deliveredWindows[k];
                if (!wk || !entry.stems.every(s => wk.has(s))) continue;
                if (windowMatchesPrimaryAnchor(wk)) {
                    linked = true;
                    break;
                }
            }
            if (!linked) {
                unlinked_attribute_terms.push(entry.term);
                unlinkedStemSet.add(entry.stem);
            }
        }
    }

    // Extreme-value cosine scaling for large episodic stores (max of N isotropic unit-sphere draws grows with log(N))
    const extremeLogScale = corpusN >= 50
        ? Math.min(3.5, Math.log10(corpusN / 25))
        : 0;
    const unsupportedCosCeiling = 0.42 + 0.032 * extremeLogScale;
    const unattestedAttrCosCeiling = 0.50 + 0.045 * extremeLogScale;

    let status = 'GROUNDED';
    const hasZeroUserEvidence = packedUserStems.size === 0 && queryStemSet.size >= 1;
    if (
        (hasZeroUserEvidence && rawCos < unsupportedCosCeiling) ||
        (
            queryStemSet.size >= 3 &&
            rawCos < unsupportedCosCeiling &&
            (
                (uniqueAnchorStemCount === 0 && maxJointCoverage <= 0.25) ||
                (uniqueUnattestedStemCount >= 2 && maxJointCoverage <= 0.34)
            )
        )
    ) {
        status = 'UNSUPPORTED';
    } else if (
        uniqueAnchorStemCount >= 1 &&
        rawCos < unattestedAttrCosCeiling &&
        maxJointCoverage < 0.65 &&
        (uniqueUnattestedStemCount >= 1 || unlinkedStemSet.size >= 1)
    ) {
        status = 'UNATTESTED_ATTRIBUTE';
    }

    return {
        status,
        attested_anchors,
        unattested_user_terms,
        unlinked_attribute_terms,
        max_joint_user_coverage: Number(maxJointCoverage.toFixed(4)),
        max_raw_cosine: roundedRawCos
    };
}
