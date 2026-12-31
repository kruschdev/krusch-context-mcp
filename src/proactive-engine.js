import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { evaluateMemorySpanDrift } from './memory-engine.js';
import { getEmbedding, isEmbeddingProviderConfigured, calibrateQuerySimilarity } from './embedding-helper.js';
import {
    STOP_WORDS,
    GENERIC_INFRA_WORDS,
    META_QUERY_WORDS,
    stemToken,
    isSyntheticConstantVector
} from './retrieval-lexical.js';
import { getProjectDb, getParsedEmbedding, cosineSimilarity, withTransaction } from './sqlite-engine.js';
import { detectCurrentProject } from './project-helper.js';
import { detectHandRolledBoilerplate } from './lego-boilerplate-guard.js';
import { loadWorkspaceEnv, sliceUtf16Safe } from './text-utils.js';
import {
    isUnifiedDiffText,
    extractDiffTouchedFiles,
    findBlamedDiffMemories,
    extractProjectCoChangeRules,
    evaluateCoChangeRules
} from './git-alignment-guard.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
loadWorkspaceEnv(path.resolve(__dirname, '..'));

const MAX_DIFF_CHARS = 262_144;
const MAX_OUTPUT_CONTENT_CHARS = 600;
const MAX_TRIGGERED_BY_CHARS = 200;
const VALID_FEEDBACK_VALUES = new Set(['helpful', 'unhelpful', 'false_positive']);
const FEEDBACK_MAX_WEIGHT = 2.0;
const _seenFeedbackIdempotencyKeys = new Set();
const MAX_SEEN_IDEMPOTENCY_KEYS = 2048;

const DETERMINISTIC_CATEGORY_RANK = {
    blocker: 4,
    invariant: 3,
    decision: 2,
    bug: 1,
    nugget: 0
};

const EXTRA_NUDGE_NOISE_WORDS = [
    'should', 'always', 'never', 'before', 'after',
    'error', 'errors', 'files', 'file', 'table', 'tables',
    'check', 'checks', 'string', 'strings', 'number', 'numbers',
    'object', 'objects', 'array', 'arrays', 'return', 'returns',
    'async', 'await', 'const', 'let', 'var', 'import', 'imports',
    'export', 'exports', 'function', 'functions', 'class', 'classes',
    'method', 'methods', 'module', 'modules', 'update', 'updated', 'updates',
    'added', 'local', 'active', 'memory', 'memories',
    'agent', 'agents', 'record', 'records', 'valid', 'value', 'values',
    'must', 'without', 'within', 'also', 'then', 'else',
    'true', 'false', 'null', 'undefined', 'none', 'some', 'such', 'same',
    'other', 'others', 'both', 'either', 'neither', 'because', 'since',
    'while', 'during', 'against', 'instead', 'rather', 'ensure', 'ensures',
    'invariant', 'invariants', 'blocker', 'blockers', 'code', 'type', 'types'
];

export const NUDGE_NOISE_WORDS = new Set([
    ...STOP_WORDS,
    ...GENERIC_INFRA_WORDS,
    ...META_QUERY_WORDS,
    ...EXTRA_NUDGE_NOISE_WORDS
]);

const NUDGE_NOISE_STEMS = new Set(
    Array.from(NUDGE_NOISE_WORDS, (w) => stemToken(w))
);

const PROSE_PROPER_NOUNS = new Set([
    'javascript', 'typescript', 'postgresql', 'sqlite', 'github', 'gitlab',
    'openai', 'openrouter', 'cloudflare', 'kruschnexus', 'antigravity',
    'tailscale', 'youtube', 'linkedin', 'wordpress', 'macbook'
]);

const ENGLISH_HYPHEN_PREFIX_RE = /^(?:non|multi|pre|post|sub|self|cross|auto|high|low|long|short|real|built|up|end|in|on|one|two|three|four|five|near|well|hard|soft|full|part|read|write|open|closed|time|step|line|zero|single|double|dual|first|second|third|top|bottom|left|right|back|front|side|over|under|out|off|co|re|de|un|anti|inter|intra|semi|pseudo|ultra|micro|macro|meta|para)-/i;
const ENGLISH_HYPHEN_SUFFIX_RE = /-(?:based|only|first|aware|safe|free|ready|like|wise|wide|side|time|term|level|scale|style|driven|oriented|specific|agnostic|friendly|compatible)$/i;

const CATEGORY_PRIORITY = {
    blocker: 0.08,
    invariant: 0.05,
    nugget: 0.02,
    bug: 0
};

function isNoiseToken(tok) {
    if (!tok) return true;
    const lower = String(tok).toLowerCase();
    if (NUDGE_NOISE_WORDS.has(lower)) return true;
    if (!/[_:/.-]/.test(lower)) {
        const stem = stemToken(lower);
        if (NUDGE_NOISE_STEMS.has(stem)) return true;
    }
    return false;
}

function parseRuleTags(tagsField) {
    if (!tagsField) return [];
    if (Array.isArray(tagsField)) return tagsField.map(String).filter(Boolean);
    if (typeof tagsField === 'string') {
        const trimmed = tagsField.trim();
        if (!trimmed) return [];
        if (trimmed.startsWith('[')) {
            try {
                const parsed = JSON.parse(trimmed);
                if (Array.isArray(parsed)) return parsed.map(String).filter(Boolean);
            } catch {
                // Fall through to delimiter split
            }
        }
        return trimmed.split(/[,;]+/).map(s => s.trim()).filter(Boolean);
    }
    return [];
}

function extractNonNoiseStems(text) {
    const stems = new Set();
    if (!text || typeof text !== 'string') return stems;
    const expanded = text
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .toLowerCase();
    const rawTokens = expanded.split(/[^a-z0-9]+/);
    for (const tok of rawTokens) {
        if (tok.length < 4 || /^\d+$/.test(tok)) continue;
        if (NUDGE_NOISE_WORDS.has(tok)) continue;
        const stem = stemToken(tok);
        if (stem.length < 4 || NUDGE_NOISE_STEMS.has(stem)) continue;
        stems.add(stem);
    }
    return stems;
}

function extractQueryIdentifiers(queryText) {
    const identifiers = new Set();
    if (!queryText || typeof queryText !== 'string') return identifiers;

    const compoundMatches = queryText.match(/(?:(?<![A-Za-z0-9_-])@[A-Za-z0-9_-]+\/[A-Za-z0-9_./-]+|(?<![A-Za-z0-9_-])--[A-Za-z0-9][A-Za-z0-9_-]*|(?<![A-Za-z0-9_])[A-Za-z0-9_]+(?:[:./-][A-Za-z0-9_]+)+)/g);
    if (compoundMatches) {
        for (const raw of compoundMatches) {
            const cleaned = raw.replace(/^[./:]+|[./:]+$/g, '').toLowerCase();
            if (cleaned.length >= 4 && !isNoiseToken(cleaned)) {
                identifiers.add(cleaned);
            }
        }
    }

    const wordMatches = queryText.match(/\b[A-Za-z_][A-Za-z0-9_]*\b/g);
    if (wordMatches) {
        for (const raw of wordMatches) {
            const hasCamel = /[a-z][A-Z]|[A-Z][a-z0-9]+[A-Z]/.test(raw);
            const hasUnderscore = raw.includes('_');
            const lower = raw.toLowerCase();
            if ((hasCamel || hasUnderscore || lower.length >= 5) && lower.length >= 4 && !isNoiseToken(lower)) {
                identifiers.add(lower);
            }
        }
    }

    return identifiers;
}

export function buildQueryNudgeContext(queryText, queryEmbedding = null) {
    const safeText = typeof queryText === 'string' ? queryText : '';
    return {
        lowerQuery: safeText.toLowerCase(),
        queryIdentifiers: extractQueryIdentifiers(safeText),
        queryStems: extractNonNoiseStems(safeText),
        queryEmbedding
    };
}

function addCleanSymbol(symbolSet, rawCandidate) {
    if (!rawCandidate || typeof rawCandidate !== 'string') return;
    const norm = rawCandidate
        .trim()
        .replace(/^['"`]+|['"`]+$/g, '')
        .replace(/\(\s*\)\s*;?$/, '')
        .replace(/;$/, '')
        .replace(/^\.\//, '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();

    if (norm.length < 4 || norm.length > 64) return;
    if (norm.includes('<') || norm.includes('>')) return;
    if (/^\d+(?:[:.-]\d+)*$/.test(norm)) return;
    if (isNoiseToken(norm)) return;
    symbolSet.add(norm);
}

function extractTechnicalSymbolsFromSource(text, symbolSet, { allowBackticks = false } = {}) {
    if (!text || typeof text !== 'string') return;

    if (allowBackticks) {
        const inlineBacktickRe = /`([^`\n]{2,80})`/g;
        let match;
        while ((match = inlineBacktickRe.exec(text)) !== null) {
            const inner = match[1].trim();
            if (!inner) continue;
            const parenIdx = inner.indexOf('(');
            if (parenIdx > 0) {
                const callee = inner.slice(0, parenIdx).trim();
                if (!/\s/.test(callee)) {
                    addCleanSymbol(symbolSet, callee);
                }
            }
            const wordCount = inner.split(/\s+/).length;
            if (wordCount <= 4) {
                addCleanSymbol(symbolSet, inner);
            }
        }
    }

    // CamelCase and multi-hump PascalCase identifiers (e.g. verifyAuth, readOnlyHint, DatabaseSync)
    const camelMatches = text.match(/\b(?:[a-z]+[A-Z][A-Za-z0-9]*|[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*)\b/g);
    if (camelMatches) {
        for (const raw of camelMatches) {
            const lower = raw.toLowerCase();
            if (!PROSE_PROPER_NOUNS.has(lower)) {
                addCleanSymbol(symbolSet, lower);
            }
        }
    }

    // Snake_case identifiers (e.g. ide_agent_memory, max_pool_size)
    const snakeMatches = text.match(/\b[A-Za-z0-9]+_[A-Za-z0-9_]+\b/g);
    if (snakeMatches) {
        for (const raw of snakeMatches) {
            addCleanSymbol(symbolSet, raw);
        }
    }

    // Colon-namespaced modules / models (e.g. node:sqlite, gemma4:e4b)
    const colonMatches = text.match(/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]+:[A-Za-z0-9_.-]+\b/g);
    if (colonMatches) {
        for (const raw of colonMatches) {
            const lower = raw.toLowerCase();
            if (!lower.startsWith('http:') && !lower.startsWith('https:') && !lower.startsWith('file:')) {
                addCleanSymbol(symbolSet, lower);
            }
        }
    }

    // CLI long flags (e.g. --delete, --no-sandbox)
    const flagMatches = text.match(/(?:^|\s)(--[A-Za-z0-9][A-Za-z0-9_-]{2,})\b/g);
    if (flagMatches) {
        for (const raw of flagMatches) {
            addCleanSymbol(symbolSet, raw.trim());
        }
    }

    // Explicit source/config filenames with known code extensions (.js, .py, .sql, .ts, etc.)
    const fileExtMatches = text.match(/(?<![A-Za-z0-9_./-])[A-Za-z0-9_./-]+\.(?:js|mjs|cjs|ts|tsx|jsx|py|sql|sh|json|ya?ml|toml|env|html|css|vue|svelte|graphql|proto)\b/gi);
    if (fileExtMatches) {
        for (const raw of fileExtMatches) {
            addCleanSymbol(symbolSet, raw);
        }
    }

    // Scoped npm packages & multi-segment or code-directory slash paths
    const pathMatches = text.match(/(?<![A-Za-z0-9_-])@[A-Za-z0-9_-]+\/[A-Za-z0-9_./-]+|(?:^|[\s('"\[])((?:\/(?:etc|mnt|var|opt|usr)\/[A-Za-z0-9_./-]+|(?:src|lib|bin|db|tests?|scripts|client|server|packages|assert|fs)\/[A-Za-z0-9_./-]+))/g);
    if (pathMatches) {
        for (const raw of pathMatches) {
            const cleaned = raw.trim().replace(/^['"(\[]+/, '');
            addCleanSymbol(symbolSet, cleaned);
        }
    }

    // Hyphenated package/service identifiers (excluding common English compound modifiers and numeric ranges)
    const hyphenMatches = text.match(/(?<![A-Za-z0-9_-])[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+\b/g);
    if (hyphenMatches) {
        for (const raw of hyphenMatches) {
            const lower = raw.toLowerCase();
            if (/^l\d+-l\d+$/i.test(lower)) continue;
            if (ENGLISH_HYPHEN_PREFIX_RE.test(lower) || ENGLISH_HYPHEN_SUFFIX_RE.test(lower)) continue;
            addCleanSymbol(symbolSet, lower);
        }
    }
}

function extractRuleFeatures(rule) {
    const content = String(rule.content || '');
    const tagsList = parseRuleTags(rule.tags);
    const backtickSymbols = new Set();

    extractTechnicalSymbolsFromSource(content, backtickSymbols, { allowBackticks: true });
    for (const tag of tagsList) {
        extractTechnicalSymbolsFromSource(tag, backtickSymbols, { allowBackticks: true });
    }

    const combinedText = tagsList.length > 0 ? `${content} ${tagsList.join(' ')}` : content;
    const ruleStems = extractNonNoiseStems(combinedText);

    return {
        backtickSymbols,
        ruleStems
    };
}

function isWordChar(ch) {
    if (!ch) return false;
    const code = ch.charCodeAt(0);
    return (
        (code >= 97 && code <= 122) ||
        (code >= 65 && code <= 90) ||
        (code >= 48 && code <= 57) ||
        code === 95
    );
}

function containsSymbolWithBoundary(lowerQuery, sym, queryIdentifiers) {
    if (!sym || sym.length < 4 || !lowerQuery) return false;
    if (queryIdentifiers && queryIdentifiers.has(sym)) return true;

    const hasSpace = sym.includes(' ');
    const target = hasSpace ? sym.replace(/\s+/g, ' ') : sym;
    const haystack = hasSpace ? lowerQuery.replace(/\s+/g, ' ') : lowerQuery;
    if (haystack.length < target.length) return false;

    const startsWord = isWordChar(target[0]);
    const endsWord = isWordChar(target[target.length - 1]);
    const isDottedFilename = /^[a-z0-9_-]+\.[a-z0-9]+$/.test(target);

    let fromIdx = 0;
    while (fromIdx <= haystack.length - target.length) {
        const idx = haystack.indexOf(target, fromIdx);
        if (idx === -1) return false;

        const prev = idx > 0 ? haystack[idx - 1] : '';
        const next = idx + target.length < haystack.length ? haystack[idx + target.length] : '';

        let leftOk = true;
        if (startsWord && isWordChar(prev)) {
            leftOk = false;
        } else if (isDottedFilename && prev === '-') {
            leftOk = false;
        } else if (target.startsWith('--') && (isWordChar(prev) || prev === '-')) {
            leftOk = false;
        }

        let rightOk = true;
        if (endsWord && isWordChar(next)) {
            rightOk = false;
        } else if (isDottedFilename && (next === '.' || next === '-')) {
            rightOk = false;
        }

        if (leftOk && rightOk) return true;
        fromIdx = idx + 1;
    }
    return false;
}

export function computeRuleIdfMap(candidateRules) {
    const idfMap = new Map();
    const N = Array.isArray(candidateRules) ? candidateRules.length : 0;
    if (N === 0) return idfMap;

    const dfMap = new Map();
    for (const rule of candidateRules) {
        const features = rule._features || extractRuleFeatures(rule);
        rule._features = features;
        for (const stem of features.ruleStems) {
            dfMap.set(stem, (dfMap.get(stem) || 0) + 1);
        }
    }

    for (const [stem, df] of dfMap.entries()) {
        idfMap.set(stem, Math.log(1 + N / (1 + df)));
    }
    return idfMap;
}

/**
 * Hybrid IDF-Stem + Technical Identifier + Cached Embedding Relevance Scorer.
 */
export function scoreRuleRelevance(rule, queryCtx, idfMap = new Map()) {
    const ctx = typeof queryCtx === 'string'
        ? buildQueryNudgeContext(queryCtx)
        : (queryCtx || buildQueryNudgeContext(''));

    const features = rule._features || extractRuleFeatures(rule);
    rule._features = features;

    const matchedSymbols = [];
    for (const sym of features.backtickSymbols) {
        if (containsSymbolWithBoundary(ctx.lowerQuery, sym, ctx.queryIdentifiers)) {
            matchedSymbols.push(sym);
        }
    }

    const matchedStems = [];
    let matchedIdfSum = 0;
    const stemIdfs = [];

    for (const stem of features.ruleStems) {
        const idf = idfMap.get(stem) ?? 1.0;
        stemIdfs.push(idf);
        if (ctx.queryStems && ctx.queryStems.has(stem)) {
            matchedStems.push(stem);
            matchedIdfSum += idf;
        }
    }

    let stemOverlapScore = 0;
    if (matchedStems.length > 0 && stemIdfs.length > 0) {
        stemIdfs.sort((a, b) => b - a);
        const topK = Math.min(stemIdfs.length, 6);
        let denomIdf = 0;
        for (let i = 0; i < topK; i++) {
            denomIdf += stemIdfs[i];
        }
        const rawOverlap = denomIdf > 0 ? Math.min(1.0, matchedIdfSum / denomIdf) : 0;
        const queryStemCount = ctx.queryStems ? ctx.queryStems.size : 0;
        const breadthFactor = queryStemCount > 25
            ? (1 / (1 + 0.12 * Math.log2(queryStemCount / 25)))
            : 1.0;
        stemOverlapScore = rawOverlap * breadthFactor;
    }

    let semanticScore = 0;
    if (ctx.queryEmbedding && !isSyntheticConstantVector(ctx.queryEmbedding) && (rule.embedding || rule.embedding_blob)) {
        const ruleVec = getParsedEmbedding(rule.embedding, rule.embedding_blob);
        if (ruleVec && !isSyntheticConstantVector(ruleVec)) {
            semanticScore = calibrateQuerySimilarity(cosineSimilarity(ruleVec, ctx.queryEmbedding), { queryVec: ctx.queryEmbedding });
        }
    }

    const symbolQualified = matchedSymbols.length >= 1;
    const stemQualified = matchedStems.length >= 2 && stemOverlapScore >= 0.28;
    const semanticQualified = semanticScore >= 0.72;
    const qualifies = symbolQualified || stemQualified || semanticQualified;

    let relevanceScore = 0;
    if (qualifies) {
        const symbolScore = symbolQualified
            ? Math.min(1.0, 0.75 + 0.10 * (matchedSymbols.length - 1))
            : 0;
        const lexScore = stemQualified ? stemOverlapScore : 0;
        const semScore = semanticQualified ? semanticScore : 0;
        const primary = Math.max(symbolScore, lexScore, semScore);
        const activeSignals = (symbolQualified ? 1 : 0) + (stemQualified ? 1 : 0) + (semanticQualified ? 1 : 0);
        const bonus = activeSignals > 1 ? 0.08 * (activeSignals - 1) : 0;
        relevanceScore = Math.min(1.0, primary + bonus);
    }

    const weight = typeof rule.weight === 'number' ? rule.weight : 1.0;
    const categoryPriority = CATEGORY_PRIORITY[rule.category] ?? 0;
    const effectiveScore = qualifies ? (relevanceScore * weight + categoryPriority) : 0;

    return {
        qualifies,
        relevanceScore,
        effectiveScore,
        matchedSymbols,
        matchedStems,
        stemOverlapScore,
        semanticScore
    };
}

function safeParseProvenance(rawProvenance) {
    if (!rawProvenance) return null;
    if (typeof rawProvenance === 'object') return Array.isArray(rawProvenance) ? null : rawProvenance;
    if (typeof rawProvenance === 'string') {
        try {
            const parsed = JSON.parse(rawProvenance);
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
        } catch {
            return null;
        }
    }
    return null;
}

function normalizeFeedbackRuleId(ruleId) {
    const trimmed = String(ruleId ?? '').trim();
    if (!trimmed) return '';
    if (/^(?:mem|nug|lego|git):/i.test(trimmed)) {
        const colonIdx = trimmed.indexOf(':');
        return `${trimmed.slice(0, colonIdx).toLowerCase()}:${trimmed.slice(colonIdx + 1)}`;
    }
    if (/^INV-LEGO-/i.test(trimmed)) return `lego:${trimmed}`;
    if (/^cochange:/i.test(trimmed)) return `nug:${trimmed}`;
    if (/^\d+$/.test(trimmed)) return `mem:${trimmed}`;
    return trimmed;
}

function legacyRuleIdFromNormalized(normalizedId) {
    const m = /^(?:mem|nug|lego):(.+)$/i.exec(normalizedId);
    return m ? m[1] : null;
}

function lookupRuleWeight(ruleWeights, ruleKey, legacyId) {
    if (ruleWeights.has(ruleKey)) return ruleWeights.get(ruleKey);
    const legacyKey = String(legacyId);
    if (ruleWeights.has(legacyKey)) return ruleWeights.get(legacyKey);
    return 1.0;
}

function compareDeterministicCandidates(a, b) {
    const catDiff = (DETERMINISTIC_CATEGORY_RANK[b.category] ?? 0) - (DETERMINISTIC_CATEGORY_RANK[a.category] ?? 0);
    if (catDiff !== 0) return catDiff;
    const driftDiff = (a.is_drifted ? 1 : 0) - (b.is_drifted ? 1 : 0);
    if (driftDiff !== 0) return driftDiff;
    const quoteDiff = (b.quoteMatched ? 1 : 0) - (a.quoteMatched ? 1 : 0);
    if (quoteDiff !== 0) return quoteDiff;
    const weightDiff = (b.weight ?? 1.0) - (a.weight ?? 1.0);
    if (weightDiff !== 0) return weightDiff;
    const numA = Number(a.id);
    const numB = Number(b.id);
    if (Number.isFinite(numA) && Number.isFinite(numB)) return numB - numA;
    return String(b.id).localeCompare(String(a.id));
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

/**
 * Record developer feedback on an auditor nudge.
 * Feedback adjusts rule weights to prevent repeated false positives.
 */
export async function recordNudgeFeedback({ rule_id, feedback, project, idempotency_key, getDbFn = getProjectDb }) {
    const normalizedRuleId = normalizeFeedbackRuleId(rule_id);
    if (!normalizedRuleId || typeof feedback !== 'string' || !feedback.trim()) {
        throw new McpError(ErrorCode.InvalidParams, "Missing rule_id or feedback");
    }
    const cleanFeedback = feedback.trim();
    if (!VALID_FEEDBACK_VALUES.has(cleanFeedback)) {
        throw new McpError(
            ErrorCode.InvalidParams,
            `Invalid feedback '${cleanFeedback}'. Must be one of: helpful, unhelpful, false_positive.`
        );
    }

    const targetProject = project || detectCurrentProject();
    let weightDelta = 0.0;
    if (cleanFeedback === 'helpful') weightDelta = 0.2;
    else if (cleanFeedback === 'unhelpful') weightDelta = -0.3;
    else if (cleanFeedback === 'false_positive') weightDelta = -0.6;

    const cleanIdemKey = typeof idempotency_key === 'string' && idempotency_key.trim()
        ? `${targetProject || ''}\0${normalizedRuleId}\0${cleanFeedback}\0${idempotency_key.trim()}`
        : null;
    if (cleanIdemKey && _seenFeedbackIdempotencyKeys.has(cleanIdemKey)) {
        return {
            content: [{
                type: "text",
                text: `[krusch-context] ✅ Feedback '${cleanFeedback}' for rule #${rule_id} already recorded (idempotent replay).`
            }]
        };
    }

    // Record in SQLite inside BEGIN IMMEDIATE transaction
    let persisted = false;
    let isReplay = false;
    let persistError = null;
    if (targetProject) {
        try {
            const db = await getDbFn(targetProject);
            if (db) {
                const legacyId = legacyRuleIdFromNormalized(normalizedRuleId);
                let hasExternalTx = false;
                try {
                    hasExternalTx = Boolean(db?.isTransaction);
                } catch {
                    hasExternalTx = false;
                }
                withTransaction(db, () => {
                    if (cleanIdemKey && _seenFeedbackIdempotencyKeys.has(cleanIdemKey)) {
                        isReplay = true;
                        return;
                    }
                    let existing = db.prepare(
                        `SELECT weight FROM auditor_feedback WHERE project = ? AND rule_id = ? ORDER BY id DESC LIMIT 1`
                    ).get(targetProject, normalizedRuleId);
                    if (!existing && legacyId) {
                        existing = db.prepare(
                            `SELECT weight FROM auditor_feedback WHERE project = ? AND rule_id = ? ORDER BY id DESC LIMIT 1`
                        ).get(targetProject, legacyId);
                    }
                    const baseWeight = existing && Number.isFinite(existing.weight) ? existing.weight : 1.0;
                    const newWeight = Math.min(FEEDBACK_MAX_WEIGHT, Math.max(0.0, Number((baseWeight + weightDelta).toFixed(4))));
                    db.prepare(`
                        INSERT INTO auditor_feedback (project, rule_id, feedback, weight)
                        VALUES (?, ?, ?, ?)
                    `).run(targetProject, normalizedRuleId, cleanFeedback, newWeight);
                });
                if (!isReplay && cleanIdemKey && !hasExternalTx) {
                    if (_seenFeedbackIdempotencyKeys.size >= MAX_SEEN_IDEMPOTENCY_KEYS) {
                        const firstKey = _seenFeedbackIdempotencyKeys.values().next().value;
                        _seenFeedbackIdempotencyKeys.delete(firstKey);
                    }
                    _seenFeedbackIdempotencyKeys.add(cleanIdemKey);
                }
                persisted = !isReplay;
            }
        } catch (e) {
            persistError = e.message;
            console.warn(`[proactive-engine] SQLite feedback warning: ${e.message}`);
        }
    }

    if (isReplay) {
        return {
            content: [{
                type: "text",
                text: `[krusch-context] ✅ Feedback '${cleanFeedback}' for rule #${rule_id} already recorded (idempotent replay).`
            }]
        };
    }

    if (!persisted) {
        return {
            isError: true,
            content: [{
                type: "text",
                text: `[krusch-context] ❌ Failed to record '${cleanFeedback}' feedback for rule #${rule_id}: ${persistError || 'project SQLite database unavailable'}.`
            }]
        };
    }

    return {
        content: [{
            type: "text",
            text: `[krusch-context] ✅ Recorded '${cleanFeedback}' feedback for rule #${rule_id}. Weight updated.`
        }]
    };
}

/**
 * Checks whether two file paths refer to the same file respecting '/' path boundaries.
 */
function matchesFilePathBoundary(pathA, pathB) {
    if (!pathA || !pathB) return false;
    const normA = pathA.replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '');
    const normB = pathB.replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '');
    if (!normA || !normB) return false;
    if (normA === normB) return true;
    if (normA.endsWith('/' + normB)) return true;
    if (normB.endsWith('/' + normA)) return true;
    return false;
}

/**
 * Get active rule weights for a project.
 */
async function getRuleWeights(project) {
    const weights = new Map();
    if (!project) return weights;
    try {
        const db = await getProjectDb(project);
        if (db) {
            const rows = db.prepare(`
                SELECT rule_id, weight
                FROM auditor_feedback
                WHERE id IN (
                    SELECT MAX(id)
                    FROM auditor_feedback
                    WHERE project = ?
                    GROUP BY rule_id
                )
            `).all(project);
            for (const r of rows) {
                weights.set(String(r.rule_id), r.weight);
            }
        }
    } catch (e) {
        console.error('[krusch-context-mcp] getRuleWeights warning:', e.message);
    }
    return weights;
}

/**
 * Lightweight, focused invariant auditor.
 * Checks proposed diffs or actions against active project invariants and blockers.
 * Capped to 1-3 findings with concrete evidence.
 */
export async function handleProactiveNudge({
    action,
    history,
    code,
    file_path,
    hook,
    trigger,
    rule_id,
    feedback,
    idempotency_key,
    project,
    _embedding
} = {}) {
    const targetProject = project || detectCurrentProject();
    const rawTrigger = (typeof trigger === 'string' && trigger.trim())
        ? trigger.trim()
        : ((typeof hook === 'string' && hook.trim()) ? hook.trim() : 'manual');
    const effectiveTrigger = rawTrigger.toLowerCase();
    const safeFilePath = typeof file_path === 'string' ? file_path : '';

    // 1. Honor explicit action precedence; only infer feedback when action is omitted
    const hasExplicitAction = action !== undefined && action !== null && String(action).trim() !== '';
    const explicitAction = hasExplicitAction ? String(action).trim() : null;
    if (explicitAction === 'feedback' || (!hasExplicitAction && rule_id && feedback)) {
        return await recordNudgeFeedback({ rule_id, feedback, idempotency_key, project: targetProject });
    }
    if (explicitAction && explicitAction !== 'audit') {
        throw new McpError(ErrorCode.InvalidParams, `Invalid action '${explicitAction}'. Permitted: audit, feedback.`);
    }

    // 2. Reject/no-op on every_turn to avoid tool call explosion & audit fatigue
    if (effectiveTrigger === 'every_turn') {
        return {
            content: [{
                type: "text",
                text: "NO_NUDGES_REQUIRED (auditing disabled on every_turn to avoid spam; run on pre_commit or manual)"
            }]
        };
    }

    // 2. Parse candidate text to audit
    let queryText = typeof code === 'string' ? code : '';
    if (!queryText && history) {
        if (Array.isArray(history)) {
            const lastUser = history.slice().reverse().find(m => m && typeof m === 'object' && m.role === 'user');
            if (lastUser && lastUser.content !== undefined && lastUser.content !== null) {
                queryText = typeof lastUser.content === 'string'
                    ? lastUser.content
                    : JSON.stringify(lastUser.content);
            }
        } else if (typeof history === 'string') {
            queryText = history;
        }
    }

    const rawQueryText = typeof queryText === 'string' ? queryText : '';
    const isFileOnlyCoChangeTrigger = Boolean(safeFilePath) && effectiveTrigger !== 'pre_edit';
    if (!rawQueryText.trim() && !isFileOnlyCoChangeTrigger) {
        return { content: [{ type: "text", text: "NO_NUDGES_REQUIRED" }] };
    }

    // Bound maximum text to prevent regex DoS on massive diff dumps while matching lego-boilerplate-guard limit (262,144)
    const wasTruncated = rawQueryText.length > MAX_DIFF_CHARS;
    queryText = sliceUtf16Safe(rawQueryText, MAX_DIFF_CHARS);
    const isDiffInput = isUnifiedDiffText(queryText);
    const diffTouchedFiles = isDiffInput ? extractDiffTouchedFiles(queryText) : [];

    // 3. Retrieve active project invariants & blockers
    const ruleWeights = await getRuleWeights(targetProject);
    const candidateRules = [];
    let projectDb = null;

    if (targetProject) {
        try {
            projectDb = await getProjectDb(targetProject);
            if (projectDb) {
                const memHasProject = hasTableColumn(projectDb, 'ide_agent_memory', 'project');
                const memScope = projectScopeClause(targetProject);
                const rows = memHasProject
                    ? projectDb.prepare(`
                        SELECT id, category, content, tags, embedding, embedding_blob, provenance, project
                        FROM ide_agent_memory
                        WHERE status = 'ACTIVE' AND category IN ('invariant', 'blocker', 'bug') AND ${memScope.sql}
                    `).all(...memScope.params)
                    : projectDb.prepare(`
                        SELECT id, category, content, tags, embedding, embedding_blob, provenance
                        FROM ide_agent_memory
                        WHERE status = 'ACTIVE' AND category IN ('invariant', 'blocker', 'bug')
                    `).all();

                for (const r of rows) {
                    const ruleKey = `mem:${r.id}`;
                    const weight = lookupRuleWeight(ruleWeights, ruleKey, r.id);
                    if (weight > 0.2) {
                        const prov = safeParseProvenance(r.provenance);
                        candidateRules.push({
                            id: r.id,
                            ruleKey,
                            category: r.category,
                            content: r.content,
                            tags: r.tags || null,
                            embedding: r.embedding || null,
                            embedding_blob: r.embedding_blob || null,
                            weight,
                            provenance: prov,
                            is_drifted: Boolean(prov?.is_drifted),
                            _rawRow: r
                        });
                    }
                }

                // Add active nuggets (excluding structured cochange:* rules evaluated deterministically in step 3c)
                const nugHasProject = hasTableColumn(projectDb, 'ide_agent_nuggets', 'project');
                const nugHasUpdatedAt = hasTableColumn(projectDb, 'ide_agent_nuggets', 'updated_at');
                const nugScope = projectScopeClause(targetProject);
                const nugOrder = nugHasProject
                    ? `CASE WHEN project IS NULL THEN 1 ELSE 0 END ASC, ${nugHasUpdatedAt ? 'updated_at DESC, ' : ''}rowid DESC`
                    : `${nugHasUpdatedAt ? 'updated_at DESC, ' : ''}rowid DESC`;
                const rawNugs = nugHasProject
                    ? projectDb.prepare(`SELECT key, value, embedding FROM ide_agent_nuggets WHERE ${nugScope.sql} ORDER BY ${nugOrder}`).all(...nugScope.params)
                    : projectDb.prepare(`SELECT key, value, embedding FROM ide_agent_nuggets ORDER BY ${nugOrder}`).all();
                const seenNugKeys = new Set();
                for (const n of rawNugs) {
                    const keyStr = String(n.key || '');
                    if (seenNugKeys.has(keyStr)) continue;
                    seenNugKeys.add(keyStr);
                    if (/^cochange:/i.test(keyStr)) continue;
                    const ruleKey = `nug:${n.key}`;
                    const weight = lookupRuleWeight(ruleWeights, ruleKey, n.key);
                    if (weight > 0.2) {
                        candidateRules.push({
                            id: n.key,
                            ruleKey,
                            category: 'nugget',
                            content: `${n.key}: ${n.value}`,
                            tags: null,
                            embedding: n.embedding || null,
                            embedding_blob: null,
                            weight,
                            is_drifted: false
                        });
                    }
                }
            }
        } catch (e) {
            console.warn(`[proactive-engine] SQLite rules query error: ${e.message}`);
            return {
                isError: true,
                content: [{
                    type: "text",
                    text: `[krusch-context] ❌ Failed to load project rules for '${targetProject}': ${e.message}`
                }]
            };
        }
    }

    // 3b. Deterministic Lego Toolkit boilerplate-reinvention guard (INV-LEGO-01)
    const legoFindings = detectHandRolledBoilerplate(queryText, safeFilePath, { maxFindings: Infinity })
        .filter((finding) => {
            const w = lookupRuleWeight(ruleWeights, `lego:${finding.id}`, finding.id);
            return w > 0.2;
        })
        .slice(0, 2)
        .map((finding) => ({
            ...finding,
            ruleKey: `lego:${finding.id}`,
            is_drifted: false
        }));

    // 3c. Deterministic Co-Change companion-file gate (INV-ALIGN-COCHANGE-03) on pre_commit / multi-file diffs / single-file pre_commit
    const coChangeFindings = [];
    const coChangeRuleKeys = new Set();
    if (projectDb) {
        const { rules: coChangeRules, malformedRules } = extractProjectCoChangeRules({ projectDb, ruleWeights, targetProject });
        if (coChangeRules.length > 0 || malformedRules.length > 0) {
            for (const r of coChangeRules) {
                coChangeRuleKeys.add(typeof r.id === 'number' || /^\d+$/.test(String(r.id)) ? `mem:${r.id}` : `nug:${r.id}`);
            }
            for (const bad of malformedRules) {
                coChangeRuleKeys.add(typeof bad.id === 'number' || /^\d+$/.test(String(bad.id)) ? `mem:${bad.id}` : `nug:${bad.id}`);
            }
            for (let idx = candidateRules.length - 1; idx >= 0; idx--) {
                if (coChangeRuleKeys.has(candidateRules[idx].ruleKey)) {
                    candidateRules.splice(idx, 1);
                }
            }
            const shouldEvalCoChange =
                effectiveTrigger !== 'pre_edit' &&
                (isDiffInput || Boolean(safeFilePath));
            if (shouldEvalCoChange) {
                for (const bad of malformedRules) {
                    const badRuleKey = typeof bad.id === 'number' || /^\d+$/.test(String(bad.id))
                        ? `mem:${bad.id}`
                        : `nug:${bad.id}`;
                    coChangeFindings.push({
                        id: bad.id,
                        ruleKey: badRuleKey,
                        category: 'blocker',
                        content: `Invalid co-change rule syntax in '${bad.id}': ${bad.error}`,
                        is_drifted: false,
                        provenance: { citation: `Co-Change Config (${bad.id})` }
                    });
                }
                if (coChangeRules.length > 0) {
                    const coChangeEval = evaluateCoChangeRules({
                        diff: isDiffInput ? queryText : '',
                        changedFiles: safeFilePath ? [safeFilePath] : [],
                        rules: coChangeRules
                    });
                    for (const v of coChangeEval.violations) {
                        const vRuleKey = typeof v.id === 'number' || /^\d+$/.test(String(v.id))
                            ? `mem:${v.id}`
                            : `nug:${v.id}`;
                        const triggeredLabel = sliceUtf16Safe(v.triggeredBy.join(', '), MAX_TRIGGERED_BY_CHARS);
                        const missingLabel = sliceUtf16Safe(v.missingAnyOf.join(' or '), MAX_TRIGGERED_BY_CHARS);
                        const suffix = ` (triggered by ${triggeredLabel}; missing companion update in ${missingLabel})`;
                        const maxDescChars = Math.max(0, MAX_OUTPUT_CONTENT_CHARS - suffix.length);
                        const boundedDesc = maxDescChars > 0 ? sliceUtf16Safe(v.description, maxDescChars) : '';
                        coChangeFindings.push({
                            id: v.id,
                            ruleKey: vRuleKey,
                            category: v.category || 'invariant',
                            content: `${boundedDesc}${suffix}`,
                            is_drifted: Boolean(v.provenance?.is_drifted),
                            provenance: v.provenance || { citation: `Co-Change ${v.triggeredBy[0]}` }
                        });
                    }
                }
            }
        }
    }

    // 3d. Zero-LLM Old-Hunk & Pre-Edit Snippet `git blame -w -M` attribution (INV-ALIGN-BLAME-01)
    const blameFindings = projectDb
        ? findBlamedDiffMemories(queryText, { filePath: safeFilePath, targetProject, projectDb, ruleWeights })
            .map((bf) => ({
                ...bf,
                ruleKey: bf.ruleKey || (String(bf.id).startsWith('git:') ? String(bf.id) : `mem:${bf.id}`),
                is_drifted: Boolean(bf.is_drifted ?? bf.provenance?.is_drifted)
            }))
        : [];

    if (
        candidateRules.length === 0 &&
        legoFindings.length === 0 &&
        coChangeFindings.length === 0 &&
        blameFindings.length === 0
    ) {
        if (wasTruncated) {
            return {
                truncated: true,
                content: [{
                    type: "text",
                    text: `### ⚠️ Incomplete Invariant Check (${safeFilePath || rawTrigger})\n\nInput (${rawQueryText.length} chars) exceeded the ${MAX_DIFF_CHARS}-char audit limit and was truncated before analysis. No findings were detected in the inspected prefix; split the diff to complete the audit.`
                }]
            };
        }
        return { content: [{ type: "text", text: "NO_NUDGES_REQUIRED" }] };
    }

    // 4. Deterministic KruschNexus span/co-change/blame matching first, then hybrid IDF-stem + symbol + embedding scorer
    const activeViolations = [];
    const seenRuleKeys = new Set();
    for (const lf of legoFindings) {
        if (activeViolations.length >= 3) break;
        if (seenRuleKeys.has(lf.ruleKey)) continue;
        activeViolations.push(lf);
        seenRuleKeys.add(lf.ruleKey);
    }
    for (const cf of coChangeFindings) {
        if (activeViolations.length >= 3) break;
        if (seenRuleKeys.has(cf.ruleKey)) continue;
        activeViolations.push(cf);
        seenRuleKeys.add(cf.ruleKey);
    }

    const lowerQuery = queryText.toLowerCase();
    const lowerFilePath = safeFilePath.toLowerCase();
    const lowerDiffFiles = diffTouchedFiles.map((f) => f.toLowerCase());
    const deterministicMatches = [];
    const deterministicSeen = new Set();

    // Collect ALL blame findings before ranking and slicing to top 3
    for (const bf of blameFindings) {
        if (coChangeRuleKeys.has(bf.ruleKey) || seenRuleKeys.has(bf.ruleKey) || deterministicSeen.has(bf.ruleKey)) continue;
        deterministicMatches.push({ ...bf, quoteMatched: false });
        deterministicSeen.add(bf.ruleKey);
    }

    // Collect ALL span-matched candidate rules before ranking and slicing to top 3
    for (const rule of candidateRules) {
        if (seenRuleKeys.has(rule.ruleKey) || deterministicSeen.has(rule.ruleKey)) continue;
        const prov = rule.provenance;
        if (!prov) continue;
        const provFile = typeof prov.file === 'string' ? prov.file.toLowerCase() : '';
        const movedProvFile = typeof prov.moved_candidate?.file === 'string' ? prov.moved_candidate.file.toLowerCase() : '';
        const quotedSpan = typeof prov.quoted_sentence === 'string' ? prov.quoted_sentence.toLowerCase() : '';
        const fileMatched = Boolean(
            (provFile && (
                matchesFilePathBoundary(lowerFilePath, provFile) ||
                lowerDiffFiles.some((df) => matchesFilePathBoundary(df, provFile))
            )) ||
            (movedProvFile && (
                matchesFilePathBoundary(lowerFilePath, movedProvFile) ||
                lowerDiffFiles.some((df) => matchesFilePathBoundary(df, movedProvFile))
            ))
        );
        const quoteMatched = Boolean(quotedSpan && lowerQuery.includes(quotedSpan));
        if (fileMatched || quoteMatched) {
            deterministicMatches.push({ ...rule, spanMatched: true, quoteMatched });
            deterministicSeen.add(rule.ruleKey);
        }
    }

    deterministicMatches.sort(compareDeterministicCandidates);
    for (const dm of deterministicMatches) {
        if (activeViolations.length >= 3) break;
        activeViolations.push(dm);
        seenRuleKeys.add(dm.ruleKey);
    }

    if (activeViolations.length < 3) {
        const remainingRules = candidateRules.filter(r => !seenRuleKeys.has(r.ruleKey));
        if (remainingRules.length > 0) {
            const idfMap = computeRuleIdfMap(candidateRules);
            const slotsRemaining = 3 - activeViolations.length;

            // Phase 4a: Evaluate deterministic symbol/stem qualification FIRST before any network embedding call
            const detQueryCtx = buildQueryNudgeContext(queryText, null);
            const detScored = [];
            const unqualifiedWithVector = [];

            for (const rule of remainingRules) {
                const scored = scoreRuleRelevance(rule, detQueryCtx, idfMap);
                if (scored.qualifies) {
                    detScored.push({
                        rule,
                        effectiveScore: scored.effectiveScore,
                        relevanceScore: scored.relevanceScore
                    });
                } else if (rule.embedding || rule.embedding_blob) {
                    unqualifiedWithVector.push(rule);
                }
            }

            let finalScored = detScored;

            // Phase 4b: Compute query embedding only if remaining slots aren't already filled and unqualified rules have vectors
            if (detScored.length < slotsRemaining && unqualifiedWithVector.length > 0 && queryText.trim()) {
                let queryEmbedding = null;
                if (_embedding && !isSyntheticConstantVector(_embedding)) {
                    queryEmbedding = _embedding;
                } else if (isEmbeddingProviderConfigured()) {
                    const hasRealRuleVector = unqualifiedWithVector.some(r => {
                        const vec = getParsedEmbedding(r.embedding, r.embedding_blob);
                        return Boolean(vec && !isSyntheticConstantVector(vec));
                    });
                    if (hasRealRuleVector) {
                        try {
                            const computed = await getEmbedding(sliceUtf16Safe(queryText, 2000), { mode: 'query', domain: 'memory' });
                            if (computed && !isSyntheticConstantVector(computed)) {
                                queryEmbedding = computed;
                            }
                        } catch {
                            queryEmbedding = null;
                        }
                    }
                }

                if (queryEmbedding) {
                    const semQueryCtx = buildQueryNudgeContext(queryText, queryEmbedding);
                    finalScored = [];
                    for (const rule of remainingRules) {
                        const scored = scoreRuleRelevance(rule, semQueryCtx, idfMap);
                        if (scored.qualifies) {
                            finalScored.push({
                                rule,
                                effectiveScore: scored.effectiveScore,
                                relevanceScore: scored.relevanceScore
                            });
                        }
                    }
                }
            }

            finalScored.sort((a, b) => {
                if (b.effectiveScore !== a.effectiveScore) {
                    return b.effectiveScore - a.effectiveScore;
                }
                if (b.relevanceScore !== a.relevanceScore) {
                    return b.relevanceScore - a.relevanceScore;
                }
                return String(a.rule.id).localeCompare(String(b.rule.id));
            });

            for (let i = 0; i < Math.min(slotsRemaining, finalScored.length); i++) {
                const picked = finalScored[i].rule;
                activeViolations.push(picked);
                seenRuleKeys.add(picked.ruleKey);
            }
        }
    }

    if (activeViolations.length === 0) {
        if (wasTruncated) {
            return {
                truncated: true,
                content: [{
                    type: "text",
                    text: `### ⚠️ Incomplete Invariant Check (${safeFilePath || rawTrigger})\n\nInput (${rawQueryText.length} chars) exceeded the ${MAX_DIFF_CHARS}-char audit limit and was truncated before analysis. No findings were detected in the inspected prefix; split the diff to complete the audit.`
                }]
            };
        }
        return { content: [{ type: "text", text: "NO_NUDGES_REQUIRED" }] };
    }

    // Lazily evaluate live span drift ONLY on the <= 3 selected memory rules (including drifted ones so restored files self-heal)
    if (projectDb && targetProject) {
        for (const v of activeViolations) {
            if (v._rawRow && typeof v.provenance?.file === 'string' && v.provenance.file) {
                try {
                    const blameCit = typeof v.provenance?.citation === 'string' && /^Blame\s/.test(v.provenance.citation)
                        ? v.provenance.citation
                        : null;
                    const driftCheck = evaluateMemorySpanDrift(v._rawRow, targetProject, projectDb);
                    v.provenance = blameCit
                        ? { ...driftCheck.provenance, citation: blameCit }
                        : driftCheck.provenance;
                    v.is_drifted = driftCheck.is_drifted;
                } catch {
                    // Keep stored provenance if live drift check fails (e.g., read-only DB)
                }
            }
        }
    }

    // 5. Format concise Markdown findings (capped to 1-3)
    const triggerLabel = safeFilePath || rawTrigger;
    let output = `### 🛡️ Invariant Check (${triggerLabel})\n\n`;
    output += `Found ${activeViolations.length} relevant active invariant(s) for this action:\n\n`;

    for (const v of activeViolations) {
        const cit = (typeof v.provenance?.citation === 'string' && v.provenance.citation)
            || (typeof v.provenance?.file === 'string' && v.provenance.file)
            || '';
        const movedCit = typeof v.provenance?.moved_candidate?.citation === 'string'
            ? v.provenance.moved_candidate.citation
            : '';
        const driftedBadge = movedCit
            ? ` ⚠️ *[DRIFTED: ${cit} -> moved_candidate: ${movedCit}]*`
            : ` ⚠️ *[DRIFTED: ${cit}]*`;
        const badge = cit
            ? (v.is_drifted ? driftedBadge : ` *[Anchor: ${cit}]*`)
            : '';
        const feedbackId = v.ruleKey || String(v.id);
        const boundedContent = sliceUtf16Safe(v.content, MAX_OUTPUT_CONTENT_CHARS);
        output += `* **Rule #${v.id}** [${v.category}]${badge} (feedback \`rule_id: ${feedbackId}\`): ${boundedContent}\n`;
    }
    output += `\n*If this nudge is unhelpful or a false positive, call 'nudge' with action: 'feedback', rule_id: '<rule_id>', feedback: 'false_positive'.*`;
    if (wasTruncated) {
        output += `\n\n> ⚠️ **Incomplete audit**: input (${rawQueryText.length} chars) exceeded the ${MAX_DIFF_CHARS}-char limit and was truncated. Findings reflect only the inspected prefix.`;
    }

    return {
        ...(wasTruncated ? { truncated: true } : {}),
        content: [{ type: "text", text: output }]
    };
}

export const runProactiveNudge = handleProactiveNudge;
