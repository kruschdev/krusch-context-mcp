/**
 * @module unified-retrieval
 * Unified Context Retrieval Engine for krusch-context-mcp.
 * Implements:
 * 1. Hybrid Semantic + Lexical Retrieval over Project Memories & Steering Nuggets
 * 2. State Briefing Integration
 * 3. Token Budget Accumulator (limit_tokens) with Strict Pruning
 * 4. Structured Citations Manifest
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import { getEmbedding, calibrateQuerySimilarity, getConfiguredEmbeddingDim, PRIORITY } from './embedding-helper.js';
import { sliceUtf16Safe, parseSessionId } from './text-utils.js';
import { prunePreRetrieval, prunePostRetrieval, prunePreSynthesis } from './prune-helper.js';
import { detectCurrentProject, assertValidExplicitProject } from './project-helper.js';
import {
    compileProjectState,
    normalizeCategory,
    normalizeQuoteSpan,
    resolveAnchoredFilePath,
    readAnchoredFileCached
} from './memory-engine.js';
import {
    getProjectDb,
    cosineSimilarity,
    getParsedEmbedding,
    searchMemoryFts,
    selectScopedNuggets,
    isHydraEnabled,
    isHydraTestPushAllowed,
    queryHydraProjectContext,
    parseUtcTimestamp
} from './sqlite-engine.js';
import {
    CHARS_PER_ESTIMATED_TOKEN,
    fnv1a32,
    STOP_WORDS,
    TEMPORAL_CUE_WORDS,
    GENERIC_INFRA_WORDS,
    META_QUERY_WORDS,
    DIRECTIVE_REGEX,
    STATE_TRANSITION_REGEX,
    stemToken,
    isTemporalOrLineageQuery,
    isSequenceOrderQuery,
    isKnowledgeUpdateQuery,
    isGenerativeOrAdvisoryQuery,
    isSyntheticConstantVector,
    extractQueryTokens,
    estimateTokens,
    extractDialogueTurns
} from './retrieval-lexical.js';
import {
    buildMemoryLineageChain,
    detectActiveConflicts,
    detectTemporalUpdates,
    computeUnattestedQueryTerms,
    computeCorpusUnattestedTerms,
    evaluateAttributeGrounding
} from './retrieval-epistemic.js';
import { ensureEpisodeRollups, searchEpisodeRollups } from './episode-rollup.js';
import { extractBridgeCandidates, expandMultiHopBridges } from './retrieval-bridge.js';
import {
    DEFAULT_RETRIEVAL_HARNESS_CONFIG,
    normalizeRetrievalHarnessConfig,
    diagnoseRetrievalFailureTrace,
    summarizeMemRsiFailureCohort,
    evaluateMemRsiKeepGate,
    hasProvenanceColumn,
    computeSpanProximityFeatures,
    extractRelationalGraphAnchors,
    calibrateMultiArmFusion,
    calibrateInformationTheoreticRelevance,
    probeRelationalMemoryGraph
} from './retrieval-calibration.js';

export {
    CHARS_PER_ESTIMATED_TOKEN,
    DEFAULT_RETRIEVAL_HARNESS_CONFIG,
    normalizeRetrievalHarnessConfig,
    diagnoseRetrievalFailureTrace,
    summarizeMemRsiFailureCohort,
    evaluateMemRsiKeepGate,
    stemToken,
    isTemporalOrLineageQuery,
    isSequenceOrderQuery,
    extractQueryTokens,
    estimateTokens,
    buildMemoryLineageChain,
    detectActiveConflicts,
    detectTemporalUpdates,
    evaluateAttributeGrounding,
    computeSpanProximityFeatures,
    extractRelationalGraphAnchors,
    calibrateMultiArmFusion,
    calibrateInformationTheoreticRelevance,
    probeRelationalMemoryGraph
};

const DECAY_RATE = 0.01;
const MAX_FEAT_CACHE_ENTRIES = 10000;
const dbRowFeatureCache = new WeakMap();

/**
 * Formats a compact single-line milestone entry for the Chronological Event Sequence index,
 * preserving Session/Date metadata and USER/ASSISTANT substance while stripping raw `[... | Turn #X/Y]`
 * headers so summary blocks never duplicate primary turn-ID citations.
 * @param {string} rawContent
 * @param {number} maxChars
 * @returns {{ metaBadge: string, summary: string }}
 */
function formatCompactTimelineEntry(rawContent, maxChars = 190) {
    const str = String(rawContent || '');
    const headerMatch = str.match(/^\[([^\]]+)\]\s*/);
    let metaBadge = '';
    let body = str;
    if (headerMatch) {
        body = str.slice(headerMatch[0].length);
        const rawHeader = headerMatch[1];
        const sessMatch = rawHeader.match(/\bSession\s+(\d+)\b/i);
        const dateMatch = rawHeader.match(/\bDate:\s*([^|]+?)(?:\s*\||$)/i);
        const parts = [];
        if (sessMatch) parts.push(`Session ${sessMatch[1]}`);
        if (dateMatch) parts.push(dateMatch[1].trim());
        if (parts.length > 0) metaBadge = ` (${parts.join(' · ')})`;
    }
    const condensed = prunePreSynthesis(body, { maxChars })
        .replace(/\[[^\]]*\bTurn\s*#\d+(?:\/\d+)?[^\]]*\]\s*/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
    return { metaBadge, summary: condensed };
}

/**
 * Packs ranked context items into a single Markdown payload respecting limit_tokens.
 * Uses greedy submodular query-facet coverage when queryTerms are supplied so multi-session
 * queries cover every distinct sub-question before packing redundant items on a single facet.
 * Returns both formatted Markdown and a structured citations manifest.
 * @param {Array<{type: string, id: any, title: string, content: string, score: number, category?: string, key?: string, status?: string, lineage?: Array}>} items 
 * @param {number} limitTokens 
 * @param {string[]} [queryTerms=[]]
 * @returns {{contextText: string, packedCount: number, totalTokens: number, citations: Array, packedItems: Array, conflicts: Array}}
 */
export function packTokenBudget(items, limitTokens = 4000, queryTerms = [], packOptions = {}) {
    const numLimit = Number(limitTokens);
    if (!Number.isFinite(numLimit) || numLimit <= 0 || !Array.isArray(items) || items.length === 0) {
        return {
            contextText: '',
            packedEntries: [],
            packedCount: 0,
            totalTokens: 0,
            citations: [],
            packedItems: [],
            conflicts: []
        };
    }
    const effectiveLimitTokens = Math.floor(numLimit);
    const rawFacetBonus = packOptions && typeof packOptions === 'object'
        ? packOptions.submodularFacetBonus
        : undefined;
    const facetBonusScale = (typeof rawFacetBonus === 'number' && Number.isFinite(rawFacetBonus))
        ? Math.min(0.60, Math.max(0.08, rawFacetBonus))
        : 0.32;
    const sorted = [...items].sort((a, b) => {
        const sDiff = b.score - a.score;
        if (Math.abs(sDiff) > 1e-6) return sDiff;
        const uDiff = (b._unclampedScore ?? b.score) - (a._unclampedScore ?? a.score);
        if (Math.abs(uDiff) > 1e-6) return uDiff;
        return compareMemoryItemIds(
            normalizeMemoryItemIdKey(b.id ?? ''),
            normalizeMemoryItemIdKey(a.id ?? '')
        );
    });
    const maxCandidates = Math.min(sorted.length, Math.max(160, Math.ceil(effectiveLimitTokens / 20)));

    // Ensure multi-arm recall: union of top hybrid-scored, top semantic, top user-IDF, and top full-IDF candidates
    const poolSet = new Set(sorted.slice(0, maxCandidates));
    if (sorted.length > maxCandidates) {
        const bySem = [...sorted].sort((a, b) => (b.semanticScore || 0) - (a.semanticScore || 0));
        const byIdf = [...sorted].sort((a, b) => (b.idfOverlap || 0) - (a.idfOverlap || 0));
        const byUserIdf = [...sorted].sort((a, b) => (b.userOverlap || 0) - (a.userOverlap || 0));
        const byBridge = sorted.filter(x => x._isBridgeHop);
        for (const it of bySem.slice(0, 24)) poolSet.add(it);
        for (const it of byIdf.slice(0, 24)) poolSet.add(it);
        for (const it of byUserIdf.slice(0, 28)) poolSet.add(it);
        for (const it of byBridge.slice(0, 12)) poolSet.add(it);
    }
    const topSlice = [...poolSet];

    // Ensure items involved in active value/polarity conflicts are never collapsed as duplicates by prunePostRetrieval
    const conflictPairs = detectActiveConflicts(topSlice, queryTerms);
    const conflictedIds = new Set();
    const allConflictedIds = Array.isArray(conflictPairs.allConflictedIds)
        ? conflictPairs.allConflictedIds
        : [];
    for (const cid of allConflictedIds) {
        conflictedIds.add(normalizeMemoryItemIdKey(cid));
    }
    for (const c of conflictPairs) {
        for (const cid of c.memory_ids) conflictedIds.add(normalizeMemoryItemIdKey(cid));
    }

    const nonConflicted = topSlice.filter(
        cand => !(cand.type === 'memory' && conflictedIds.has(normalizeMemoryItemIdKey(cand.id)))
    );
    const keptNonConflicted = new Set(
        prunePostRetrieval(nonConflicted, { similarityThreshold: 0.92 })
    );
    const deduped = topSlice.filter(
        cand => (cand.type === 'memory' && conflictedIds.has(normalizeMemoryItemIdKey(cand.id))) || keptNonConflicted.has(cand)
    );

    // Multi-round submodular facet-coverage & session-stratified diversity ordering for multi-term queries
    let orderedCandidates = deduped;
    if (Array.isArray(queryTerms) && queryTerms.length >= 2 && deduped.length > 1) {
        const queryStems = [...new Set(queryTerms.map(t => stemToken(t)))];
        const remaining = [...deduped];
        const reordered = [];

        // Perform up to 2 submodular facet-coverage rounds across distinct sessions (gated at score >= 0.50)
        for (let round = 0; round < 2 && remaining.length > 0; round++) {
            const uncovered = new Set(queryStems);
            const seenSessions = new Set();

            while (remaining.length > 0 && uncovered.size > 0) {
                let bestIdx = -1;
                let bestEffectiveScore = -Infinity;
                let bestNewCovered = [];
                let bestSessionTag = null;

                for (let i = 0; i < remaining.length; i++) {
                    const cand = remaining[i];
                    if (cand.score < 0.50) continue;
                    const textLower = `${cand.content || ''} ${cand.lineageText || ''}`.toLowerCase();
                    const candStems = cand._stems || new Set(textLower.split(/[^a-z0-9_]+/).filter(w => w.length >= 2).map(stemToken));
                    const newlyCovered = [...uncovered].filter(t => candStems.has(t) || hasBoundaryMatch(textLower, t));
                    if (newlyCovered.length === 0) continue;
                    const sessionMatch = textLower.match(/\bsession\s+(\d+)\b/);
                    const sessionTag = sessionMatch ? sessionMatch[1] : null;
                    const sessionBonus = (sessionTag && !seenSessions.has(sessionTag)) ? 0.08 : 0;
                    const coverageBonus = (newlyCovered.length / Math.max(1, uncovered.size)) * facetBonusScale + sessionBonus;
                    const effective = cand.score + coverageBonus;
                    if (effective > bestEffectiveScore) {
                        bestEffectiveScore = effective;
                        bestIdx = i;
                        bestNewCovered = newlyCovered;
                        bestSessionTag = sessionTag;
                    }
                }

                if (bestIdx === -1) break;
                const [picked] = remaining.splice(bestIdx, 1);
                reordered.push(picked);
                for (const t of bestNewCovered) uncovered.delete(t);
                if (bestSessionTag) seenSessions.add(bestSessionTag);
            }
        }

        if (deduped.length > 4 && effectiveLimitTokens >= 2000) {
            const isBroad = deduped.some(x => x._isBroad);
            const isGenAdvisory = deduped.some(x => x._generativeAdvisoryMode);
            // Build session-stratified round-robin order for multi-session coverage
            const bySess = new Map();
            for (const x of deduped) {
                const sKey = (typeof x._sessionId === 'number' && Number.isFinite(x._sessionId)) ? x._sessionId : -1;
                if (!bySess.has(sKey)) bySess.set(sKey, []);
                bySess.get(sKey).push(x);
            }
            const sessStratified = [];
            const sessLists = [...bySess.entries()].sort((a, b) => a[0] - b[0]).map(e => e[1]);
            const maxSessLen = Math.max(0, ...sessLists.map(l => l.length));
            for (let r = 0; r < maxSessLen; r++) {
                for (const list of sessLists) {
                    if (r < list.length) sessStratified.push(list[r]);
                }
            }
            const topDirectives = [...deduped]
                .filter(x => x._isStandingDirective)
                .sort((a, b) => ((b.userOverlap || 0) * 0.55 + (b.semanticScore || 0) * 0.45) - ((a.userOverlap || 0) * 0.55 + (a.semanticScore || 0) * 0.45));
            const topBridges = deduped
                .filter(x => x._isBridgeHop)
                .sort((a, b) => (b._bridgeScore || 0) - (a._bridgeScore || 0))
                .slice(0, 4);
            const topSessOpeners = deduped.filter(x => x._sessionPos !== undefined && x._sessionPos <= 2);
            const topUserIdf = [...deduped].sort((a, b) => (b.userOverlap || 0) - (a.userOverlap || 0)).slice(0, 20);
            const topSemRem = [...deduped].sort((a, b) => (b.semanticScore || 0) - (a.semanticScore || 0)).slice(0, 20);
            const topIdfRem = [...deduped].sort((a, b) => (b.idfOverlap || 0) - (a.idfOverlap || 0)).slice(0, 16);
            const boundedSessStratified = sessStratified.slice(
                0,
                isBroad ? Math.max(24, sessLists.length * 4) : Math.max(15, sessLists.length * 3)
            );
            let prioritySet;
            if (isBroad) {
                prioritySet = new Set([
                    ...deduped.slice(0, 16),
                    ...reordered.slice(0, 10),
                    ...topSessOpeners.slice(0, 8),
                    ...topBridges,
                    ...boundedSessStratified,
                    ...topUserIdf,
                    ...topSemRem,
                    ...deduped
                ]);
            } else if (isGenAdvisory) {
                prioritySet = new Set([
                    ...deduped.slice(0, 5),
                    ...topDirectives.slice(0, 5),
                    ...deduped.slice(5, 12),
                    ...reordered.slice(0, 6),
                    ...topDirectives.slice(5, 8),
                    ...deduped.slice(12, 24),
                    ...topBridges,
                    ...topUserIdf,
                    ...topSemRem,
                    ...topIdfRem,
                    ...topDirectives,
                    ...boundedSessStratified,
                    ...deduped
                ]);
            } else {
                prioritySet = new Set([
                    ...deduped.slice(0, 12),
                    ...reordered.slice(0, 8),
                    ...topDirectives.slice(0, 8),
                    ...deduped.slice(12, 24),
                    ...topBridges,
                    ...topUserIdf,
                    ...topSemRem,
                    ...topIdfRem,
                    ...topDirectives,
                    ...boundedSessStratified,
                    ...deduped
                ]);
            }
            orderedCandidates = [...prioritySet];
        } else {
            orderedCandidates = [...reordered, ...remaining];
        }
    }

    let currentTokens = 0;
    const packed = [];
    const citations = [];
    const packedItems = [];
    const isLargeEpisodic = items.length >= 30 && effectiveLimitTokens >= 4000;
    for (const item of orderedCandidates) {
        // Substantive USER + ASSISTANT dialogue turns across all tiers (no user-only header stubs):
        // Tier 1 (Top 8): 680 chars | Tier 2 (9..20): 440 chars | Tier 3 (21+): 320 chars
        const maxBodyChars = isLargeEpisodic
            ? (packed.length < 8 ? 680 : (packed.length < 20 ? 440 : 320))
            : 4000;
        let bodyText = prunePreSynthesis(item.content || '', {
            maxChars: maxBodyChars
        }).trim();
        const rawBodyBeforeLineage = bodyText;
        const allowItemLineage = Boolean(item._temporalMode && item.lineage && item.lineage.length > 1);
        let renderedLineageText = '';
        let clippedLineageSteps = null;
        if (allowItemLineage) {
            const linPayload = buildClippedLineagePayload(item.lineage);
            clippedLineageSteps = linPayload.clippedSteps;
            renderedLineageText = linPayload.renderedLineageText;
            bodyText += `\n> **Lineage History (${item.lineage.length} versions)**: ${linPayload.chainSummary}`;
        }
        let entryText = `### [${item.type.toUpperCase()}] ${item.title} (Score: ${(item.score * 100).toFixed(1)}%)\n${bodyText}\n\n---\n`;
        let itemTokens = estimateTokens(entryText);
        let retainedBodyForGrounding = rawBodyBeforeLineage;
        let wasClamped = false;

        if (currentTokens + itemTokens > effectiveLimitTokens) {
            if (packed.length > 0) {
                break; // Stop packing once budget is reached
            }
            const entryPrefix = `### [${item.type.toUpperCase()}] ${item.title} (Score: ${(item.score * 100).toFixed(1)}%)\n`;
            const entrySuffix = `\n\n---\n`;
            const baseEntry = `${entryPrefix}${rawBodyBeforeLineage}${entrySuffix}`;
            const totalMaxChars = Math.max(0, Math.floor(effectiveLimitTokens * CHARS_PER_ESTIMATED_TOKEN) - 2);
            const remainingBodyChars = totalMaxChars - entryPrefix.length - entrySuffix.length;
            if (remainingBodyChars >= 8) {
                bodyText = sliceUtf16Safe(rawBodyBeforeLineage, remainingBodyChars).trimEnd();
                entryText = `${entryPrefix}${bodyText}${entrySuffix}`;
                retainedBodyForGrounding = bodyText;
            } else {
                entryText = clampTextToTokenBudget(baseEntry, effectiveLimitTokens);
                retainedBodyForGrounding = stripRenderedLineageSuffix(extractBodyFromPackedEntry(entryText), rawBodyBeforeLineage.length);
            }
            if (estimateTokens(entryText) > effectiveLimitTokens) {
                entryText = clampTextToTokenBudget(entryText, effectiveLimitTokens);
                retainedBodyForGrounding = stripRenderedLineageSuffix(extractBodyFromPackedEntry(entryText), rawBodyBeforeLineage.length);
            }
            renderedLineageText = '';
            clippedLineageSteps = null;
            wasClamped = true;
            itemTokens = estimateTokens(entryText);
            if (!entryText || itemTokens > effectiveLimitTokens) {
                break;
            }
        }

        const entryLines = entryText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        const hasBodyAfterHeading = entryLines.length > 1 && entryLines.slice(1).some(l => l !== '---');
        if (!hasBodyAfterHeading) {
            if (packed.length === 0) continue;
            break;
        }

        const packedItem = item.type === 'memory'
            ? buildRetainedEvidenceItem(item, retainedBodyForGrounding, {
                stripLineage: !allowItemLineage || wasClamped,
                renderedLineageText,
                renderedLineageSteps: clippedLineageSteps
            })
            : item;
        packed.push(entryText);
        currentTokens += itemTokens;
        packedItems.push(packedItem);
        citations.push({
            type: item.type,
            id: item.id || null,
            category: item.category || null,
            key: item.key || null,
            title: item.title,
            score: Number(item.score.toFixed(3)),
            status: item.status || 'ACTIVE',
            ...(allowItemLineage && !wasClamped ? { lineage: item.lineage } : {})
        });
    }

    const contextText = packed.join('');
    return {
        contextText,
        packedEntries: packed,
        packedCount: packed.length,
        totalTokens: currentTokens,
        citations,
        packedItems,
        conflicts: conflictPairs
    };
}

/**
 * Deterministically clamps markdown text so `estimateTokens(result) <= maxTokens`.
 * @param {string} text
 * @param {number} maxTokens
 * @returns {string}
 */
function clampTextToTokenBudget(text = '', maxTokens = 100) {
    const str = String(text || '');
    const rawNum = Number(maxTokens);
    if (!Number.isFinite(rawNum) || rawNum <= 0 || !str) return '';
    const capTokens = Math.floor(rawNum);
    if (capTokens <= 0) return '';
    if (estimateTokens(str) <= capTokens) return str;
    let maxChars = Math.max(0, Math.floor(capTokens * CHARS_PER_ESTIMATED_TOKEN) - 2);
    if (maxChars <= 0) return '';
    let out = sliceUtf16Safe(str, maxChars).trimEnd();
    if (out.length + 1 <= maxChars) out += '\n';
    while (out.length > 0 && estimateTokens(out) > capTokens) {
        maxChars = Math.max(0, maxChars - 6);
        out = maxChars > 0 ? sliceUtf16Safe(str, maxChars).trimEnd() : '';
    }
    return out;
}

const clueStemWeakCache = new WeakMap();

function addCompoundTokens(text, targetSet) {
    if (!text.includes('-') && !text.includes('.')) return;
    for (const m of text.matchAll(/[a-z0-9]+(?:[-.][a-z0-9]+)+/g)) {
        targetSet.add(m[0]);
        targetSet.add(stemToken(m[0]));
    }
}

function escapeRegExp(s) {
    return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const boundaryRegexCache = new Map();

function hasBoundaryMatch(haystack, needle) {
    if (!haystack || !needle) return false;
    const h = typeof haystack === 'string' ? haystack : String(haystack);
    const n = String(needle).toLowerCase();
    if (!n) return false;
    if (!h.includes(n)) return false;
    let re = boundaryRegexCache.get(n);
    if (!re) {
        const startB = /^[a-z0-9_]/i.test(n) ? '(?<![a-z0-9_])' : '';
        const endB = /[a-z0-9_]$/i.test(n) ? '(?![a-z0-9_])' : '';
        re = new RegExp(`${startB}${escapeRegExp(n)}${endB}`, 'i');
        if (boundaryRegexCache.size < 2000) boundaryRegexCache.set(n, re);
    }
    return re.test(h);
}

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

function buildClippedLineagePayload(lineage) {
    const clippedSteps = (Array.isArray(lineage) ? lineage : []).map(step => ({
        step: step.step,
        id: step.id,
        status: step.status,
        category: step.category,
        created_at: step.created_at,
        content: prunePreSynthesis(String(step.content || ''), { maxChars: 240 }).trim()
    }));
    const chainSummary = clippedSteps
        .map(step => `Step ${step.step} [#${step.id} ${step.status}${step.created_at ? ` @ ${step.created_at}` : ''}]: ${step.content}`)
        .join(' → ');
    const renderedLineageText = clippedSteps
        .filter(step => String(step?.status || 'ACTIVE').toUpperCase() !== 'INVALIDATED')
        .map(step => {
            const parsed = extractDialogueTurns(step.content);
            return parsed.hasDialogue ? parsed.userText.trim() : step.content;
        })
        .filter(Boolean)
        .join(' | ');
    return { clippedSteps, chainSummary, renderedLineageText };
}

function buildRetainedEvidenceItem(item, retainedBody, { stripTags = false, stripLineage = false, renderedLineageText = null, renderedLineageSteps = null } = {}) {
    const cleanBody = String(retainedBody ?? '');
    const origContent = String(item?.content ?? '').trim();
    const bodyTruncated = cleanBody !== origContent;
    if (!bodyTruncated && !stripTags && !stripLineage && renderedLineageText === null && renderedLineageSteps === null) {
        return item;
    }
    const parsed = extractDialogueTurns(cleanBody);
    const lineageIds = Array.isArray(item?._lineageIds)
        ? item._lineageIds
        : (Array.isArray(item?.lineage) ? item.lineage.map(l => l.id) : undefined);
    const shouldStripTags = bodyTruncated || stripTags;
    const shouldStripLineage = bodyTruncated || stripLineage || renderedLineageText !== null || renderedLineageSteps !== null;
    const safeLineageText = (!stripLineage && renderedLineageText && String(renderedLineageText).trim())
        ? String(renderedLineageText).trim()
        : '';
    const safeRenderedSteps = (!stripLineage && Array.isArray(renderedLineageSteps) && renderedLineageSteps.length > 1)
        ? renderedLineageSteps
        : undefined;
    return {
        ...item,
        content: cleanBody,
        ...(shouldStripTags ? { tags: null } : {}),
        ...(shouldStripLineage ? {
            lineage: undefined,
            _lineageChain: undefined,
            _renderedLineageSteps: safeRenderedSteps,
            _lineageText: safeLineageText,
            lineageText: safeLineageText,
            _renderedLineageText: safeLineageText
        } : {}),
        ...(lineageIds ? { _lineageIds: lineageIds } : {}),
        _primaryBodyLen: cleanBody.length,
        _hasRenderedLineage: Boolean(!stripLineage && Array.isArray(renderedLineageSteps) && renderedLineageSteps.length > 1),
        _wasTruncated: bodyTruncated,
        _stems: undefined,
        _userStems: undefined,
        _userRaw: undefined,
        _hasDialogueTurn: parsed.hasDialogue
    };
}

function stripRenderedLineageSuffix(body, maxPrimaryBodyLen = null, { hasRenderedLineage = false } = {}) {
    let str = String(body ?? '');
    if (Number.isInteger(maxPrimaryBodyLen) && maxPrimaryBodyLen >= 0) {
        if (str.length > maxPrimaryBodyLen) {
            str = sliceUtf16Safe(str, maxPrimaryBodyLen);
        }
        return str.trimEnd();
    }
    if (hasRenderedLineage) {
        const markerMatch = str.match(/(?:\r?\n|^)>\s*\*\*Lineage History\s*\(/i);
        if (markerMatch && typeof markerMatch.index === 'number') {
            str = str.slice(0, markerMatch.index);
        }
    }
    return str.trimEnd();
}

function extractRetainedStateSnippet(stateHeader, item) {
    const header = String(stateHeader || '');
    if (!header || !item) return null;
    if (item.type === 'memory') {
        const idStr = String(item.id ?? '');
        if (!idStr) return null;
        const labelPattern = item._source === 'jean-sre'
            ? `\\[jean-sre\\s+#${escapeRegExp(idStr)}\\]`
            : `#${escapeRegExp(idStr)}`;
        const lineRe = new RegExp(`^\\s*-\\s*\\*\\*${labelPattern}\\*\\*(?:\\s*\\[[^\\]]+\\])?:\\s*(.*)$`, 'm');
        const match = header.match(lineRe);
        if (!match) return null;
        return match[1].replace(/\s*\*\[(?:Anchor|DRIFTED):[^\]]*\]\*\s*$/i, '').trim();
    }
    if (item.type === 'nugget') {
        const keyStr = String(item.key ?? '');
        if (!keyStr) return null;
        const lineRe = new RegExp(`^\\s*-\\s*\\*\\*${escapeRegExp(keyStr)}\\*\\*(?:\\s*\\([^)]*\\))?:\\s*(.*)$`, 'm');
        const match = header.match(lineRe);
        if (!match) return null;
        return match[1].trim();
    }
    return null;
}

function extractBodyFromPackedEntry(entryText) {
    const str = String(entryText || '');
    const nlIdx = str.indexOf('\n');
    if (nlIdx < 0) return '';
    return str.slice(nlIdx + 1).replace(/\n\n---\n?\s*$/, '').trimEnd();
}

function normalizeMemoryItemIdKey(rawId) {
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

function compareMemoryItemIds(idA, idB) {
    const aNum = typeof idA === 'number' && Number.isFinite(idA);
    const bNum = typeof idB === 'number' && Number.isFinite(idB);
    if (aNum && bNum) return idA - idB;
    if (aNum !== bNum) return aNum ? -1 : 1;
    return String(idA ?? '').localeCompare(String(idB ?? ''), undefined, { numeric: true });
}

function compareChronologicalEvents(a, b) {
    const ta = parseUtcTimestamp(a?.created_at)?.getTime();
    const tb = parseUtcTimestamp(b?.created_at)?.getTime();
    const aValid = typeof ta === 'number' && Number.isFinite(ta);
    const bValid = typeof tb === 'number' && Number.isFinite(tb);
    if (aValid !== bValid) {
        return aValid ? -1 : 1;
    }
    if (aValid && bValid && ta !== tb) {
        return ta - tb;
    }
    return compareMemoryItemIds(a?.id, b?.id);
}

function extractClueItemStems(item) {
    if (item && typeof item === 'object') {
        const cached = clueStemWeakCache.get(item);
        if (cached) return cached;
    }
    const content = String(item?.content || '').toLowerCase();
    const tags = item?.tags ? String(item.tags).toLowerCase() : '';
    const lineageText = String(item?._lineageText || item?.lineageText || '').toLowerCase();
    const combined = `${content} ${tags} ${lineageText}`;
    let allStems;
    if (item?._stems instanceof Set) {
        if (combined.includes('-') || combined.includes('.')) {
            allStems = new Set(item._stems);
            addCompoundTokens(combined, allStems);
        } else {
            allStems = item._stems;
        }
    } else {
        allStems = new Set(combined.split(/[^a-z0-9_]+/).filter(w => w.length >= 2).map(stemToken));
        addCompoundTokens(combined, allStems);
    }

    const parsedDialogue = extractDialogueTurns(content);
    const userText = `${parsedDialogue.hasDialogue ? parsedDialogue.userText : content} ${tags}`;
    let userStems;
    if (item?._userStems instanceof Set) {
        if (userText.includes('-') || userText.includes('.')) {
            userStems = new Set(item._userStems);
            addCompoundTokens(userText, userStems);
        } else {
            userStems = item._userStems;
        }
    } else {
        userStems = new Set(userText.split(/[^a-z0-9_]+/).filter(w => w.length >= 2).map(stemToken));
        addCompoundTokens(userText, userStems);
    }

    const rawMetaSession = (item && Object.prototype.hasOwnProperty.call(item, '_sessionId'))
        ? item._sessionId
        : null;
    const sessionId = (typeof rawMetaSession === 'number' && Number.isInteger(rawMetaSession) && rawMetaSession >= 0)
        ? rawMetaSession
        : (parseSessionId(content, null) ?? parseSessionId(tags, null));
    const out = { allStems, userStems, sessionId };
    if (item && typeof item === 'object') {
        clueStemWeakCache.set(item, out);
    }
    return out;
}

function formatCluePackedEntry(item, isLargeEpisodic, rankIdx) {
    const maxBodyChars = isLargeEpisodic
        ? (rankIdx < 8 ? 680 : (rankIdx < 20 ? 440 : 320))
        : 4000;
    let bodyText = prunePreSynthesis(item.content || '', { maxChars: maxBodyChars }).trim();
    const rawBodyBeforeLineage = bodyText;
    const allowItemLineage = Boolean(item._temporalMode && item.lineage && item.lineage.length > 1);
    let renderedLineageText = '';
    let renderedLineageSteps = null;
    if (allowItemLineage) {
        const linPayload = buildClippedLineagePayload(item.lineage);
        renderedLineageSteps = linPayload.clippedSteps;
        renderedLineageText = linPayload.renderedLineageText;
        bodyText += `\n> **Lineage History (${item.lineage.length} versions)**: ${linPayload.chainSummary}`;
    }
    const entryText = `### [${item.type.toUpperCase()}] ${item.title} (Score: ${(item.score * 100).toFixed(1)}%)\n${bodyText}\n\n---\n`;
    return {
        entryText,
        tokens: estimateTokens(entryText),
        retainedBody: rawBodyBeforeLineage,
        allowItemLineage,
        renderedLineageText,
        renderedLineageSteps
    };
}

/**
 * Bathys Conditional Round-2 Clue-Reformulation & Token-Neutral Evidence Displacement (`arXiv:2611.32660`).
 * Fires at most once (`<= 1` bounded local retry, `0` network calls) ONLY when Round-1 packed items
 * leave an attested query clue unpacked or `evaluateAttributeGrounding` flags `UNATTESTED_ATTRIBUTE`.
 * Protects top-1 Hop-1 anchor (`Hit@1` locked; top-5 when `packedItems.length >= 6`), sole-carrier query-stem turns, and conflict pairs.
 *
 * @param {object} [params={}]
 * @returns {{
 *   triggered: boolean,
 *   sub_clues: Array<{ kind: string, terms: string[] }>,
 *   rescued_ids: number[],
 *   dropped_ids: number[],
 *   pre_packed_coverage: number,
 *   post_packed_coverage: number
 * }}
 */
export function executeBathysConditionalClueRetry({
    db = null,
    packed,
    items = [],
    allCandidateRows = [],
    distinctiveTerms = [],
    distinctiveStems = [],
    corpusUnattestedTerms = [],
    attributeGrounding = null,
    epistemicStatus = 'SUPPORTED',
    availableTokens = 4000,
    limitTokens = 4000,
    isWildcard = false,
    sequenceOrderMode = false,
    normCategory = null,
    project = null,
    queryEmbedding = null,
    hasRealQueryEmbedding = false,
    rowApprovalFilter = null,
    snapshotIds = null,
    lockedRowMap = null,
    hop1MetaById = null,
    temporalMode = false
} = {}) {
    const safeLimitTokens = (Number.isFinite(Number(limitTokens)) && Number(limitTokens) > 0)
        ? Math.floor(Number(limitTokens))
        : 0;
    const rawAvail = Number.isFinite(Number(availableTokens)) ? Math.floor(Number(availableTokens)) : safeLimitTokens;
    const safeAvailableTokens = Math.max(0, Math.min(rawAvail, safeLimitTokens));
    const nonTriggered = (cov = 1) => ({
        triggered: false,
        sub_clues: [],
        rescued_ids: [],
        dropped_ids: [],
        pre_packed_coverage: Number(cov.toFixed(4)),
        post_packed_coverage: Number(cov.toFixed(4))
    });

    if (
        !packed
        || !Array.isArray(packed.packedItems)
        || isWildcard
        || sequenceOrderMode
        || epistemicStatus === 'NO_KNOWN_SUPPORT'
        || epistemicStatus === 'STORAGE_ERROR'
        || distinctiveTerms.length < 2
        || safeAvailableTokens <= 0
    ) {
        return nonTriggered(attributeGrounding?.max_joint_user_coverage ?? 1);
    }

    const packedMem = packed.packedItems.filter(it => it && it.type === 'memory');
    if (packedMem.length < 1) {
        return nonTriggered(attributeGrounding?.max_joint_user_coverage ?? 1);
    }

    const corpusAbsentStems = new Set(
        (Array.isArray(corpusUnattestedTerms) ? corpusUnattestedTerms : []).map(stemToken).filter(Boolean)
    );
    const activeDistinctiveTerms = distinctiveTerms.filter(
        t => typeof t === 'string' && t.length >= 3 && !/^\d+$/.test(t) && !corpusAbsentStems.has(stemToken(t))
    );
    const activeQueryStemSet = new Set(activeDistinctiveTerms.map(stemToken).filter(Boolean));
    if (activeQueryStemSet.size < 2) {
        return nonTriggered(attributeGrounding?.max_joint_user_coverage ?? 1);
    }

    // 1. Audit Round-1 packed evidence coverage & per-stem carrier counts
    const packedFeats = packed.packedItems.map(it => extractClueItemStems(it));
    const packedUserStems = new Set();
    const packedAllStems = new Set();
    const stemCarrierCounts = new Map();
    for (let idx = 0; idx < packed.packedItems.length; idx++) {
        const it = packed.packedItems[idx];
        if (!it || it.type !== 'memory') continue;
        const feat = packedFeats[idx];
        for (const s of activeQueryStemSet) {
            if (feat.userStems.has(s)) {
                packedUserStems.add(s);
                stemCarrierCounts.set(s, (stemCarrierCounts.get(s) || 0) + 1);
            }
            if (feat.allStems.has(s)) {
                packedAllStems.add(s);
            }
        }
    }

    const prePackedCoverage = packedUserStems.size / activeQueryStemSet.size;
    const missingPackedTerms = activeDistinctiveTerms.filter(t => !packedUserStems.has(stemToken(t)));
    const unlinkedTerms = (Array.isArray(attributeGrounding?.unlinked_attribute_terms)
        ? attributeGrounding.unlinked_attribute_terms
        : []
    ).filter(t => !corpusAbsentStems.has(stemToken(t)));

    const shouldTrigger =
        missingPackedTerms.length >= 1
        || unlinkedTerms.length >= 1
        || attributeGrounding?.status === 'UNATTESTED_ATTRIBUTE';
    if (!shouldTrigger) {
        return nonTriggered(prePackedCoverage);
    }

    // 2. Reformulate independent sub-clues (missing query facets + Hop-1 indirect entity bridges with df >= 2)
    const bridgeOut = extractBridgeCandidates({
        distinctiveTerms: activeDistinctiveTerms,
        distinctiveStems,
        hop1Items: packedMem.slice(0, 3),
        allCandidateRows,
        maxBridgeTerms: 8
    });
    const rawBridgeEntities = bridgeOut.entityBridgeTerms || [];
    const corpusPoolForBridgeDf = allCandidateRows.length > 0 ? allCandidateRows : items;
    const bridgeEntities = rawBridgeEntities.filter(ent => {
        const bStem = stemToken(ent);
        if (!bStem) return false;
        let hits = 0;
        for (let i = 0; i < corpusPoolForBridgeDf.length; i++) {
            const rf = extractClueItemStems(corpusPoolForBridgeDf[i]);
            if (rf.allStems.has(bStem) || rf.allStems.has(ent)) {
                hits += 1;
                if (hits >= 2) return true;
            }
        }
        return false;
    }).slice(0, 4);
    const unlinkedStemSet = new Set(unlinkedTerms.map(stemToken).filter(Boolean));
    const rawAnchors = Array.isArray(attributeGrounding?.attested_anchors)
        ? attributeGrounding.attested_anchors
        : activeDistinctiveTerms.filter(t => packedUserStems.has(stemToken(t)));
    // Keep pureAnchorTerms strictly disjoint from unlinkedTerms so an unlinked term never self-matches as an anchor
    const pureAnchorTerms = rawAnchors
        .filter(t => !unlinkedStemSet.has(stemToken(t)))
        .slice(0, 3);
    const anchorStemSet = new Set(pureAnchorTerms.map(stemToken).filter(Boolean));
    const bridgeStemSet = new Set(bridgeEntities.map(stemToken).filter(Boolean));

    // Check whether Round-1 packed items already connect pureAnchorStems <-> ALL unlinkedStemSet directly or via a shared bridge entity
    let packedAlreadyBridgesChain = unlinkedStemSet.size === 0;
    if (!packedAlreadyBridgesChain && anchorStemSet.size > 0) {
        const unlinkedConnected = new Set();
        const bridgeWithAnchor = new Set();
        const unlinkedByBridge = new Map();
        for (const pf of packedFeats) {
            const hasAnc = [...anchorStemSet].some(s => pf.allStems.has(s));
            for (const u of unlinkedStemSet) {
                if (pf.allStems.has(u)) {
                    if (hasAnc) unlinkedConnected.add(u);
                    for (const b of bridgeStemSet) {
                        if (pf.allStems.has(b)) {
                            if (!unlinkedByBridge.has(b)) unlinkedByBridge.set(b, new Set());
                            unlinkedByBridge.get(b).add(u);
                        }
                    }
                }
            }
            if (hasAnc) {
                for (const b of bridgeStemSet) {
                    if (pf.allStems.has(b)) bridgeWithAnchor.add(b);
                }
            }
        }
        for (const b of bridgeWithAnchor) {
            const bridgedU = unlinkedByBridge.get(b);
            if (bridgedU) {
                for (const u of bridgedU) unlinkedConnected.add(u);
            }
        }
        packedAlreadyBridgesChain = [...unlinkedStemSet].every(u => unlinkedConnected.has(u));
    }

    // Never swap items if every query stem is already covered AND any unlinked facets are already bridged inside packedItems
    if (missingPackedTerms.length === 0 && packedAlreadyBridgesChain) {
        return nonTriggered(prePackedCoverage);
    }

    const subClues = [];
    if (missingPackedTerms.length > 0) {
        subClues.push({ kind: 'missing_facet', terms: missingPackedTerms.slice(0, 4) });
    }
    if (unlinkedTerms.length > 0 && pureAnchorTerms.length > 0) {
        subClues.push({
            kind: 'anchor_x_attribute',
            terms: [...new Set([...pureAnchorTerms, ...unlinkedTerms.slice(0, 3)])]
        });
    }
    const targetGapTerms = [...new Set([...missingPackedTerms, ...unlinkedTerms])];
    if (bridgeEntities.length > 0 && (targetGapTerms.length > 0 || attributeGrounding?.status === 'UNATTESTED_ATTRIBUTE')) {
        subClues.push({
            kind: 'indirect_bridge',
            terms: [...new Set([...bridgeEntities.slice(0, 3), ...targetGapTerms.slice(0, 3)])]
        });
    }
    if (subClues.length === 0) {
        return nonTriggered(prePackedCoverage);
    }

    // 3. Build unpacked candidate pool from `items` + bounded SQLite FTS5 sub-clue search
    const hasSnapScope = (snapshotIds instanceof Set || Array.isArray(snapshotIds));
    const snapIdList = hasSnapScope
        ? [...new Set([...snapshotIds].map(Number).filter(n => Number.isSafeInteger(n) && n > 0))]
        : null;
    const snapIdSet = hasSnapScope ? new Set(snapIdList) : null;
    const isAllowedBySnapshot = (rawId) => {
        if (!hasSnapScope) return true;
        const n = Number(rawId);
        return Number.isSafeInteger(n) && snapIdSet.has(n);
    };

    const packedIdSet = new Set(packedMem.map(it => normalizeMemoryItemIdKey(it.id)));
    const itemById = new Map();
    for (const it of items) {
        if (it && it.type === 'memory') {
            if (!isAllowedBySnapshot(it.id)) continue;
            if (typeof rowApprovalFilter === 'function' && !rowApprovalFilter(it)) {
                continue;
            }
            itemById.set(normalizeMemoryItemIdKey(it.id), it);
        }
    }
    const rowById = new Map();
    for (const r of allCandidateRows) {
        if (r && Number.isFinite(Number(r.id))) {
            if (!isAllowedBySnapshot(r.id)) continue;
            if (typeof rowApprovalFilter === 'function' && !rowApprovalFilter(r)) {
                continue;
            }
            rowById.set(Number(r.id), r);
        }
    }

    const unpackedPool = new Map();
    for (const [id, it] of itemById.entries()) {
        if (!packedIdSet.has(id)) {
            unpackedPool.set(id, it);
        }
    }

    const scopeProject = (typeof project === 'string' && project.length > 0) ? project : null;
    const hasLockedSnapshot = lockedRowMap instanceof Map;
    if (hasLockedSnapshot) {
        for (const [lid, row] of lockedRowMap.entries()) {
            const numId = Number(lid);
            if (!Number.isFinite(numId) || packedIdSet.has(numId) || unpackedPool.has(numId)) continue;
            if (!isAllowedBySnapshot(numId)) continue;
            if (normCategory && row.category !== normCategory) continue;
            if (typeof rowApprovalFilter === 'function' && !rowApprovalFilter(row)) continue;
            const hop1Meta = hop1MetaById instanceof Map ? hop1MetaById.get(numId) : null;
            if (hop1Meta && hop1Meta._rejectedInHop1) continue;
            let rawCos = null;
            let semSim = 0.42;
            let usedRealSim = false;
            if (hasRealQueryEmbedding && queryEmbedding) {
                const rVec = getParsedEmbedding(row.embedding, row.embedding_blob);
                if (rVec && rVec.length === queryEmbedding.length && !isSyntheticConstantVector(rVec)) {
                    rawCos = cosineSimilarity(queryEmbedding, rVec);
                    semSim = calibrateQuerySimilarity(rawCos, { queryVec: queryEmbedding });
                    usedRealSim = true;
                }
            }
            const effectiveScore = hop1Meta
                ? Number(hop1Meta.score ?? 0)
                : Math.max(0, Math.min(0.84, semSim));
            const effectiveRawScore = hop1Meta
                ? Number(hop1Meta.rawScore ?? hop1Meta.score ?? 0)
                : Math.max(0, Math.min(0.84, semSim));
            rowById.set(numId, row);
            unpackedPool.set(numId, {
                type: 'memory',
                id: numId,
                category: row.category || 'decision',
                status: row.status || 'ACTIVE',
                created_at: row.created_at || null,
                provenance: row.provenance || null,
                title: `Memory #${numId} (${row.category || 'decision'})`,
                content: row.content || '',
                tags: row.tags || null,
                score: effectiveScore,
                rawScore: effectiveRawScore,
                rawSemanticScore: hop1Meta ? hop1Meta.rawSemanticScore : rawCos,
                _isEntityOnlyIsotropicNeighbor: Boolean(hop1Meta?._isEntityOnlyIsotropicNeighbor),
                _clueFtsFallback: !hop1Meta && !usedRealSim,
                _temporalMode: Boolean(temporalMode)
            });
        }
    } else if (db) {
        try {
            const ftsTerms = [...new Set(subClues.flatMap(c => c.terms))].slice(0, 8);
            if (ftsTerms.length > 0 && (!hasSnapScope || snapIdList.length > 0)) {
                const hasProjCol = Boolean(scopeProject && hasMemoryProjectColumn(db));
                const clueProvCol = hasProvenanceColumn(db) ? ', provenance' : '';
                const clueSelectCols = `id, category, content, tags, status, created_at${clueProvCol}, embedding, embedding_blob`;
                let ftsRows = null;
                if (hasSnapScope) {
                    const collected = [];
                    for (let i = 0; i < snapIdList.length; i += 500) {
                        const batch = snapIdList.slice(i, i + 500);
                        const ph = batch.map(() => '?').join(',');
                        let snapSql = `SELECT ${clueSelectCols} FROM ide_agent_memory WHERE status = 'ACTIVE' AND id IN (${ph})`;
                        const snapParams = [...batch];
                        if (hasProjCol) {
                            snapSql += ` AND (project = ? OR project IS NULL)`;
                            snapParams.push(scopeProject);
                        }
                        if (normCategory) {
                            snapSql += ` AND category = ?`;
                            snapParams.push(normCategory);
                        }
                        collected.push(...db.prepare(snapSql).all(...snapParams));
                    }
                    ftsRows = collected;
                } else {
                    ftsRows = searchMemoryFts(db, ftsTerms, {
                        includeSuperseded: false,
                        includeAllActive: true,
                        category: normCategory,
                        project: scopeProject,
                        selectCols: clueSelectCols,
                        limit: 48
                    });
                }
                if (Array.isArray(ftsRows)) {
                    for (const row of ftsRows) {
                        const numId = Number(row?.id);
                        if (!Number.isFinite(numId) || packedIdSet.has(numId) || unpackedPool.has(numId)) {
                            continue;
                        }
                        if (typeof rowApprovalFilter === 'function' && !rowApprovalFilter(row)) {
                            continue;
                        }
                        const hop1Meta = hop1MetaById instanceof Map ? hop1MetaById.get(numId) : null;
                        if (hop1Meta && hop1Meta._rejectedInHop1) {
                            continue;
                        }
                        let rawCos = null;
                        let semSim = 0.42;
                        let usedRealSim = false;
                        if (hasRealQueryEmbedding && queryEmbedding) {
                            const rVec = getParsedEmbedding(row.embedding, row.embedding_blob);
                            if (rVec && rVec.length === queryEmbedding.length && !isSyntheticConstantVector(rVec)) {
                                rawCos = cosineSimilarity(queryEmbedding, rVec);
                                semSim = calibrateQuerySimilarity(rawCos, { queryVec: queryEmbedding });
                                usedRealSim = true;
                            }
                        }
                        const effectiveScore = hop1Meta
                            ? Number(hop1Meta.score ?? 0)
                            : Math.max(0, Math.min(0.84, semSim));
                        const effectiveRawScore = hop1Meta
                            ? Number(hop1Meta.rawScore ?? hop1Meta.score ?? 0)
                            : Math.max(0, Math.min(0.84, semSim));
                        rowById.set(numId, row);
                        unpackedPool.set(numId, {
                            type: 'memory',
                            id: numId,
                            category: row.category || 'decision',
                            status: row.status || 'ACTIVE',
                            created_at: row.created_at || null,
                            provenance: row.provenance || null,
                            title: `Memory #${numId} (${row.category || 'decision'})`,
                            content: row.content || '',
                            tags: row.tags || null,
                            score: effectiveScore,
                            rawScore: effectiveRawScore,
                            rawSemanticScore: hop1Meta ? hop1Meta.rawSemanticScore : rawCos,
                            _isEntityOnlyIsotropicNeighbor: Boolean(hop1Meta?._isEntityOnlyIsotropicNeighbor),
                            _clueFtsFallback: !hop1Meta && !usedRealSim,
                            _temporalMode: Boolean(temporalMode)
                        });
                    }
                }
            }
        } catch (clueDbErr) {
            console.warn(`[unified-retrieval] Clue-retry FTS fallback warning: ${clueDbErr.message}`);
        }
    }

    if (unpackedPool.size === 0) {
        return nonTriggered(prePackedCoverage);
    }

    // 4. Verify Evidence-Chain Joint Support across unpacked candidates (+-1 same-session window aware)
    const missingStemSet = new Set(missingPackedTerms.map(stemToken).filter(Boolean));

    // Check which side of (PureAnchor <-> Bridge <-> Unlinked) already exists in packedFeats
    let packedLinksPureAnchorToBridge = false;
    let packedLinksUnlinkedToBridge = false;
    for (const pf of packedFeats) {
        const hasAnc = [...anchorStemSet].some(s => pf.allStems.has(s));
        const hasUnl = [...unlinkedStemSet].some(s => pf.allStems.has(s));
        const hasBrg = [...bridgeStemSet].some(s => pf.allStems.has(s));
        if (hasAnc && hasBrg) packedLinksPureAnchorToBridge = true;
        if (hasUnl && hasBrg) packedLinksUnlinkedToBridge = true;
    }

    const verifiedCandidates = [];
    for (const [id, cand] of unpackedPool.entries()) {
        const feat = extractClueItemStems(cand);
        let matchedMissing = 0;
        const coveredMissingStems = [];
        for (const st of missingStemSet) {
            if (feat.userStems.has(st) || feat.allStems.has(st)) {
                matchedMissing += 1;
                coveredMissingStems.push(st);
            }
        }
        let matchedUnlinked = 0;
        for (const st of unlinkedStemSet) {
            if (feat.userStems.has(st) || feat.allStems.has(st)) matchedUnlinked += 1;
        }
        let matchedBridge = 0;
        for (const st of bridgeStemSet) {
            if (feat.userStems.has(st) || feat.allStems.has(st)) matchedBridge += 1;
        }
        let matchedAnchor = 0;
        for (const st of anchorStemSet) {
            if (feat.userStems.has(st) || feat.allStems.has(st)) matchedAnchor += 1;
        }

        // Check +-1 adjacent same-session turn in store for split multi-turn evidence
        let hasAdjacentJointLink = false;
        if (
            feat.sessionId !== null
            && typeof id === 'number'
            && Number.isFinite(id)
            && (matchedMissing >= 1 || matchedUnlinked >= 1 || matchedBridge >= 1)
        ) {
            for (const delta of [-1, 1]) {
                const nb = rowById.get(id + delta);
                if (!nb) continue;
                const nbFeat = extractClueItemStems(nb);
                if (nbFeat.sessionId !== feat.sessionId) continue;
                const nbHasAnchorOrBridge =
                    [...anchorStemSet].some(s => nbFeat.allStems.has(s))
                    || [...bridgeStemSet].some(s => nbFeat.allStems.has(s));
                const nbHasGap =
                    [...missingStemSet].some(s => nbFeat.allStems.has(s))
                    || [...unlinkedStemSet].some(s => nbFeat.allStems.has(s));
                if (
                    ((matchedMissing >= 1 || matchedUnlinked >= 1) && nbHasAnchorOrBridge)
                    || (matchedBridge >= 1 && nbHasGap)
                ) {
                    hasAdjacentJointLink = true;
                    break;
                }
            }
        }

        const baseScore = Number(cand.score || 0);
        const rescuesUnlinkedSide =
            matchedUnlinked >= 1
            && (matchedAnchor >= 1 || (matchedBridge >= 1 && !packedLinksUnlinkedToBridge) || hasAdjacentJointLink);
        const rescuesAnchorSide =
            !packedLinksPureAnchorToBridge
            && (unlinkedStemSet.size >= 1 || attributeGrounding?.status === 'UNATTESTED_ATTRIBUTE')
            && matchedAnchor >= 1
            && matchedBridge >= 1;
        const passesJointGate =
            (matchedMissing >= 1 && (matchedAnchor >= 1 || matchedBridge >= 1 || hasAdjacentJointLink || matchedMissing >= 2))
            || rescuesUnlinkedSide
            || rescuesAnchorSide;
        if (!passesJointGate) continue;

        const supportScore =
            baseScore
            + 0.24 * Math.min(2, matchedMissing)
            + 0.18 * Math.min(2, matchedUnlinked)
            + 0.16 * Math.min(2, matchedBridge)
            + (rescuesAnchorSide || rescuesUnlinkedSide ? 0.14 : 0)
            + (hasAdjacentJointLink ? 0.10 : 0);
        if (supportScore < 0.58) continue;

        verifiedCandidates.push({
            id,
            cand,
            feat,
            supportScore,
            matchedMissing,
            coveredMissingStems
        });
    }

    if (verifiedCandidates.length === 0) {
        return {
            triggered: true,
            sub_clues: subClues,
            rescued_ids: [],
            dropped_ids: [],
            pre_packed_coverage: Number(prePackedCoverage.toFixed(4)),
            post_packed_coverage: Number(prePackedCoverage.toFixed(4))
        };
    }

    verifiedCandidates.sort((a, b) => (
        b.supportScore - a.supportScore
        || b.matchedMissing - a.matchedMissing
        || compareMemoryItemIds(b.id, a.id)
    ));

    // Select up to 2 complementary verified candidates
    const chosen = [];
    const newlyCoveredMissing = new Set();
    for (const vc of verifiedCandidates) {
        if (chosen.length >= 2) break;
        if (
            chosen.length === 1
            && vc.coveredMissingStems.length > 0
            && vc.coveredMissingStems.every(s => newlyCoveredMissing.has(s))
        ) {
            continue;
        }
        chosen.push(vc);
        for (const s of vc.coveredMissingStems) newlyCoveredMissing.add(s);
    }

    // 5. Token-Neutral Displacement: lock top-1 Hit@1 anchor (`idx === 0`), bridge-link items, nuggets, conflict pairs, and sole-carrier query stems
    const conflictedIdSet = new Set();
    for (const c of packed.conflicts || []) {
        for (const cid of c.memory_ids || []) conflictedIdSet.add(normalizeMemoryItemIdKey(cid));
    }

    const isLargeEpisodic = items.length >= 30 && safeLimitTokens >= 4000;
    const rescuedIds = [];
    const droppedIds = [];

    for (const vc of chosen) {
        const minPinnedIdx = packed.packedItems.length >= 6 ? 5 : 1;
        const immutableBase = Number(vc.cand.rawScore ?? vc.cand.score ?? 0);
        const canBoostScore = !vc.cand._isEntityOnlyIsotropicNeighbor && Number.isFinite(immutableBase) && immutableBase >= 0.46;
        const itemCeiling = immutableBase < 0.50 ? 0.4999 : 0.86;
        const rawCandidateScore = Number(vc.cand.score || 0);
        const adjustedScore = canBoostScore
            ? Math.max(rawCandidateScore, Math.min(itemCeiling, vc.supportScore * 0.85))
            : rawCandidateScore;
        const boostedItem = {
            ...vc.cand,
            rawScore: vc.cand.rawScore ?? vc.cand.score,
            score: immutableBase < 0.50 ? Math.min(0.4999, adjustedScore) : adjustedScore
        };
        const tailFormatted = formatCluePackedEntry(boostedItem, isLargeEpisodic, packed.packedItems.length);
        let projectedTokens = packed.totalTokens + tailFormatted.tokens;

        const evictIndices = [];
        const tempCarrierCounts = new Map(stemCarrierCounts);
        for (const s of activeQueryStemSet) {
            if (vc.feat.userStems.has(s)) {
                tempCarrierCounts.set(s, (tempCarrierCounts.get(s) || 0) + 1);
            }
        }

        if (projectedTokens > safeAvailableTokens) {
            const bridgeCarrierCount = new Map();
            for (const pIt of packed.packedItems) {
                if (!pIt || pIt.type !== 'memory') continue;
                const pf = extractClueItemStems(pIt);
                for (const b of bridgeStemSet) {
                    if (pf.allStems.has(b)) {
                        bridgeCarrierCount.set(b, (bridgeCarrierCount.get(b) || 0) + 1);
                    }
                }
            }
            const candidateEvictOrder = [];
            for (let idx = packed.packedItems.length - 1; idx >= minPinnedIdx; idx--) {
                const existing = packed.packedItems[idx];
                if (!existing || existing.type !== 'memory') continue;
                const existingKey = normalizeMemoryItemIdKey(existing.id);
                if (conflictedIdSet.has(existingKey)) continue;
                if (rescuedIds.includes(existingKey)) continue;
                const exScore = Number(existing.score || 0);
                // Pareto eviction floor: unembedded synthetic fallback rows (0.42) or low-base/isotropic rows
                // may fill slack budget but must never displace higher-scored Hop-1 items.
                const canEvictExisting =
                    !vc.cand._clueFtsFallback &&
                    !vc.cand._isEntityOnlyIsotropicNeighbor &&
                    Number.isFinite(immutableBase) &&
                    immutableBase >= 0.46 &&
                    vc.supportScore >= exScore;
                if (!canEvictExisting) continue;
                const exFeat = extractClueItemStems(existing);
                // Protect items that share a bridge entity with incoming `vc` or across >= 2 packed items
                const isActiveBridgePartner = [...bridgeStemSet].some(
                    b => exFeat.allStems.has(b) && (vc.feat.allStems.has(b) || (bridgeCarrierCount.get(b) || 0) >= 2)
                );
                if (isActiveBridgePartner) continue;
                candidateEvictOrder.push({ idx, score: exScore, exFeat });
            }
            candidateEvictOrder.sort((a, b) => a.score - b.score || b.idx - a.idx);

            for (const candEv of candidateEvictOrder) {
                if (projectedTokens <= safeAvailableTokens) break;
                const { exFeat } = candEv;
                let wouldDropSoleStem = false;
                for (const s of activeQueryStemSet) {
                    if (exFeat.userStems.has(s) && (tempCarrierCounts.get(s) || 0) <= 1) {
                        wouldDropSoleStem = true;
                        break;
                    }
                }
                if (wouldDropSoleStem) continue;

                const entryToks = estimateTokens(packed.packedEntries[candEv.idx] || '');
                void entryToks;
                evictIndices.push(candEv.idx);
                const nextRank = packed.packedItems.length - evictIndices.length;
                const nextFormatted = formatCluePackedEntry(boostedItem, isLargeEpisodic, nextRank);
                const keptToks = packed.totalTokens - evictIndices.reduce((acc, ei) => acc + estimateTokens(packed.packedEntries[ei] || ''), 0);
                projectedTokens = keptToks + nextFormatted.tokens;
                void entryToks;
                for (const s of activeQueryStemSet) {
                    if (exFeat.userStems.has(s)) {
                        tempCarrierCounts.set(s, Math.max(0, (tempCarrierCounts.get(s) || 1) - 1));
                    }
                }
            }
        }

        const evictIndexSet = new Set(evictIndices);
        const postEvictRank = packed.packedItems.length - evictIndexSet.size;
        const finalFormatted = formatCluePackedEntry(boostedItem, isLargeEpisodic, postEvictRank);
        const keptEntriesText = packed.packedEntries
            .filter((_, idx) => !evictIndexSet.has(idx))
            .join('');
        const exactPostContextText = `${keptEntriesText}${finalFormatted.entryText}`;
        const exactPostTokens = estimateTokens(exactPostContextText);

        if (exactPostTokens > safeAvailableTokens) {
            continue;
        }

        // Apply evictions in descending index order so indices stay valid
        evictIndices.sort((a, b) => b - a);
        for (const evIdx of evictIndices) {
            const removed = packed.packedItems[evIdx];
            if (removed && removed.id !== undefined && removed.id !== null) {
                droppedIds.push(normalizeMemoryItemIdKey(removed.id));
            }
            packed.packedItems.splice(evIdx, 1);
            packed.packedEntries.splice(evIdx, 1);
            packed.citations.splice(evIdx, 1);
        }

        // Append at tail so pinned top-ranked precision (Hit@1 on small packs, top-5 on >=6 items) never degrades
        const safeInsertIdx = packed.packedItems.length;
        const retainedBoostedItem = buildRetainedEvidenceItem(boostedItem, finalFormatted.retainedBody, {
            stripLineage: !finalFormatted.allowItemLineage,
            renderedLineageText: finalFormatted.renderedLineageText,
            renderedLineageSteps: finalFormatted.renderedLineageSteps
        });
        packed.packedItems.splice(safeInsertIdx, 0, retainedBoostedItem);
        packed.packedEntries.splice(safeInsertIdx, 0, finalFormatted.entryText);
        packed.citations.splice(safeInsertIdx, 0, {
            type: boostedItem.type,
            id: boostedItem.id ?? null,
            category: boostedItem.category || null,
            key: boostedItem.key || null,
            title: boostedItem.title,
            score: Number(boostedItem.score.toFixed(3)),
            status: boostedItem.status || 'ACTIVE',
            ...(boostedItem._temporalMode && boostedItem.lineage && boostedItem.lineage.length > 1 ? { lineage: boostedItem.lineage } : {})
        });
        packed.packedCount = packed.packedEntries.length;
        packed.contextText = exactPostContextText;
        packed.totalTokens = exactPostTokens;
        for (const [k, v] of tempCarrierCounts.entries()) {
            stemCarrierCounts.set(k, v);
        }
        rescuedIds.push(vc.id);
    }

    const postUserStems = new Set();
    for (const it of packed.packedItems) {
        if (!it || it.type !== 'memory') continue;
        const feat = extractClueItemStems(it);
        for (const s of activeQueryStemSet) {
            if (feat.userStems.has(s)) postUserStems.add(s);
        }
    }
    const postPackedCoverage = postUserStems.size / activeQueryStemSet.size;

    return {
        triggered: true,
        sub_clues: subClues,
        rescued_ids: rescuedIds,
        dropped_ids: droppedIds,
        pre_packed_coverage: Number(prePackedCoverage.toFixed(4)),
        post_packed_coverage: Number(postPackedCoverage.toFixed(4))
    };
}

/**
 * Normalizes and validates an optional GovernRAG Knowledge-Scope Contract (`arXiv:2612.02208`).
 * Fails closed (`invalidReason !== null`) on malformed governance types, invalid snapshot IDs,
 * or non-SHA256 `expected_manifest_hash` strings so callers never silently fall back to unscoped retrieval.
 *
 * @param {object|null|undefined} rawGov
 * @param {boolean} [envExcludeDrifted=false]
 * @returns {{
 *   active: boolean,
 *   invalidReason: string|null,
 *   excludeDrifted: boolean,
 *   requireAnchored: boolean,
 *   hasSnapshotIds: boolean,
 *   snapshotSet: Set<number>|null,
 *   hasSnapshotNuggets: boolean,
 *   snapshotNuggetSet: Set<string>|null,
 *   allowNuggets: boolean,
 *   allowRemoteHydra: boolean,
 *   lockCorpusIndex: boolean,
 *   verifyLiveFileHashes: boolean,
 *   expectedManifestHash: string|null
 * }}
 */
export function normalizeGovernanceContract(rawGov, envExcludeDrifted = false) {
    if (rawGov === null || rawGov === undefined) {
        if (!envExcludeDrifted) {
            return {
                active: false,
                invalidReason: null,
                excludeDrifted: false,
                requireAnchored: false,
                hasSnapshotIds: false,
                snapshotSet: null,
                hasSnapshotNuggets: false,
                snapshotNuggetSet: null,
                allowNuggets: true,
                allowRemoteHydra: true,
                lockCorpusIndex: false,
                verifyLiveFileHashes: true,
                expectedManifestHash: null
            };
        }
        return {
            active: true,
            invalidReason: null,
            excludeDrifted: true,
            requireAnchored: false,
            hasSnapshotIds: false,
            snapshotSet: null,
            hasSnapshotNuggets: false,
            snapshotNuggetSet: null,
            allowNuggets: true,
            allowRemoteHydra: false,
            lockCorpusIndex: false,
            verifyLiveFileHashes: true,
            expectedManifestHash: null
        };
    }

    const isPlainPrototypeChain = (obj) => {
        try {
            let cur = Object.getPrototypeOf(obj);
            while (cur !== null && cur !== Object.prototype) {
                if (Object.prototype.hasOwnProperty.call(cur, 'constructor') && cur.constructor !== Object) {
                    return false;
                }
                cur = Object.getPrototypeOf(cur);
            }
            const tagDesc = Object.getOwnPropertyDescriptor(obj, Symbol.toStringTag);
            if (tagDesc && typeof tagDesc.get === 'function') return false;
            if (Object.prototype.toString.call(obj) !== '[object Object]') return false;
            const thenDesc = Object.getOwnPropertyDescriptor(obj, 'then');
            if (thenDesc && (typeof thenDesc.get === 'function' || typeof thenDesc.value === 'function')) return false;
            if (typeof obj.then === 'function') return false;
            return true;
        } catch {
            return false;
        }
    };
    if (typeof rawGov !== 'object' || Array.isArray(rawGov) || !isPlainPrototypeChain(rawGov)) {
        return {
            active: true,
            invalidReason: 'INVALID_GOVERNANCE_CONFIG: governance must be a plain object',
            excludeDrifted: false,
            requireAnchored: false,
            hasSnapshotIds: false,
            snapshotSet: null,
            hasSnapshotNuggets: false,
            snapshotNuggetSet: null,
            allowNuggets: false,
            allowRemoteHydra: false,
            lockCorpusIndex: false,
            verifyLiveFileHashes: true,
            expectedManifestHash: null
        };
    }

    const readOwn = (obj, k) => (Object.prototype.hasOwnProperty.call(obj, k) ? obj[k] : undefined);
    const makeInvalid = (reason, overrides = {}) => ({
        active: true,
        invalidReason: reason,
        excludeDrifted: false,
        requireAnchored: false,
        hasSnapshotIds: false,
        snapshotSet: null,
        hasSnapshotNuggets: false,
        snapshotNuggetSet: null,
        allowNuggets: false,
        allowRemoteHydra: false,
        lockCorpusIndex: false,
        verifyLiveFileHashes: true,
        expectedManifestHash: null,
        ...overrides
    });
    const readStrictBool = (fieldName, primary, secondary, fallback) => {
        const val = primary !== undefined ? primary : secondary;
        if (val === undefined) return { ok: true, value: fallback, provided: false };
        if (typeof val !== 'boolean') {
            return {
                ok: false,
                error: `INVALID_GOVERNANCE_CONFIG: ${fieldName} must be a strict boolean`
            };
        }
        return { ok: true, value: val, provided: true };
    };

    const exclRes = readStrictBool(
        'exclude_drifted',
        readOwn(rawGov, 'exclude_drifted'),
        readOwn(rawGov, 'excludeDrifted'),
        Boolean(envExcludeDrifted)
    );
    if (!exclRes.ok) return makeInvalid(exclRes.error);
    const excludeDrifted = exclRes.value;

    const anchRes = readStrictBool(
        'require_anchored',
        readOwn(rawGov, 'require_anchored'),
        readOwn(rawGov, 'requireAnchored'),
        false
    );
    if (!anchRes.ok) return makeInvalid(anchRes.error, { excludeDrifted });
    const requireAnchored = anchRes.value;

    const ownSnapSnake = readOwn(rawGov, 'snapshot_ids');
    const rawSnapIds = ownSnapSnake ?? readOwn(rawGov, 'snapshotIds');
    const hasSnapshotIds = rawSnapIds !== undefined && rawSnapIds !== null;
    let snapshotSet = null;
    if (hasSnapshotIds) {
        if (!Array.isArray(rawSnapIds) && !(rawSnapIds instanceof Set)) {
            return makeInvalid('INVALID_GOVERNANCE_CONFIG: snapshot_ids must be an Array or Set of positive integer IDs', {
                excludeDrifted,
                requireAnchored,
                hasSnapshotIds: true
            });
        }
        snapshotSet = new Set();
        for (const item of rawSnapIds) {
            let parsed = NaN;
            if (typeof item === 'number' && Number.isSafeInteger(item) && item > 0) {
                parsed = item;
            } else if (typeof item === 'string' && /^\d+$/.test(item.trim())) {
                const asNum = Number(item.trim());
                if (Number.isSafeInteger(asNum) && asNum > 0) parsed = asNum;
            }
            if (!Number.isFinite(parsed)) {
                return makeInvalid('INVALID_GOVERNANCE_CONFIG: snapshot_ids contains a non-positive or non-integer ID', {
                    excludeDrifted,
                    requireAnchored,
                    hasSnapshotIds: true
                });
            }
            snapshotSet.add(parsed);
        }
    }

    const ownNugSnake = readOwn(rawGov, 'snapshot_nugget_keys');
    const rawNuggetKeys = ownNugSnake ?? readOwn(rawGov, 'snapshotNuggetKeys');
    const hasSnapshotNuggets = rawNuggetKeys !== undefined && rawNuggetKeys !== null;
    let snapshotNuggetSet = null;
    if (hasSnapshotNuggets) {
        if (!Array.isArray(rawNuggetKeys) && !(rawNuggetKeys instanceof Set)) {
            return makeInvalid('INVALID_GOVERNANCE_CONFIG: snapshot_nugget_keys must be an Array or Set of strings', {
                excludeDrifted,
                requireAnchored,
                hasSnapshotIds,
                hasSnapshotNuggets: true
            });
        }
        snapshotNuggetSet = new Set();
        for (const k of rawNuggetKeys) {
            if (typeof k !== 'string' || !k.trim()) {
                return makeInvalid('INVALID_GOVERNANCE_CONFIG: snapshot_nugget_keys contains a non-empty-string violation', {
                    excludeDrifted,
                    requireAnchored,
                    hasSnapshotIds,
                    hasSnapshotNuggets: true
                });
            }
            snapshotNuggetSet.add(k.trim());
        }
    }

    const ownHashSnake = readOwn(rawGov, 'expected_manifest_hash');
    const rawExpectedHash = ownHashSnake ?? readOwn(rawGov, 'expectedManifestHash');
    let expectedManifestHash = null;
    if (rawExpectedHash !== undefined && rawExpectedHash !== null) {
        if (typeof rawExpectedHash !== 'string' || !/^[0-9a-f]{64}$/i.test(rawExpectedHash.trim())) {
            const safeEcho = (typeof rawExpectedHash === 'string' && rawExpectedHash.length <= 128)
                ? rawExpectedHash
                : null;
            return makeInvalid('INVALID_MANIFEST_HASH: expected_manifest_hash must be a 64-char SHA-256 hex digest', {
                excludeDrifted,
                requireAnchored,
                hasSnapshotIds,
                hasSnapshotNuggets,
                expectedManifestHash: safeEcho
            });
        }
        expectedManifestHash = rawExpectedHash.trim().toLowerCase();
    }

    const lockRes = readStrictBool(
        'lock_corpus_index',
        readOwn(rawGov, 'lock_corpus_index'),
        readOwn(rawGov, 'lockCorpusIndex'),
        !hasSnapshotIds
    );
    if (!lockRes.ok) return makeInvalid(lockRes.error, { excludeDrifted, requireAnchored, hasSnapshotIds, hasSnapshotNuggets });
    const lockCorpusIndex = lockRes.value;

    const verifyRes = readStrictBool(
        'verify_live_file_hashes',
        readOwn(rawGov, 'verify_live_file_hashes'),
        readOwn(rawGov, 'verifyLiveFileHashes'),
        true
    );
    if (!verifyRes.ok) return makeInvalid(verifyRes.error, { excludeDrifted, requireAnchored, hasSnapshotIds, hasSnapshotNuggets });
    const verifyLiveFileHashes = verifyRes.value;

    const incNugRes = readStrictBool(
        'include_nuggets',
        readOwn(rawGov, 'include_nuggets'),
        readOwn(rawGov, 'includeNuggets'),
        undefined
    );
    if (!incNugRes.ok) return makeInvalid(incNugRes.error, { excludeDrifted, requireAnchored, hasSnapshotIds, hasSnapshotNuggets });
    const allowNuggets = hasSnapshotNuggets
        ? true
        : (hasSnapshotIds ? Boolean(incNugRes.value === true) : incNugRes.value !== false);

    const allowHydraRes = readStrictBool(
        'allow_remote_hydra',
        readOwn(rawGov, 'allow_remote_hydra'),
        readOwn(rawGov, 'allowRemoteHydra'),
        undefined
    );
    if (!allowHydraRes.ok) return makeInvalid(allowHydraRes.error, { excludeDrifted, requireAnchored, hasSnapshotIds, hasSnapshotNuggets });

    const activeRes = readStrictBool('active', readOwn(rawGov, 'active'), undefined, false);
    if (!activeRes.ok) return makeInvalid(activeRes.error, { excludeDrifted, requireAnchored, hasSnapshotIds, hasSnapshotNuggets });

    const active = Boolean(
        excludeDrifted ||
        requireAnchored ||
        hasSnapshotIds ||
        hasSnapshotNuggets ||
        expectedManifestHash !== null ||
        lockRes.provided ||
        verifyRes.provided ||
        incNugRes.provided ||
        allowHydraRes.provided ||
        activeRes.value === true
    );
    const allowRemoteHydra = active ? Boolean(allowHydraRes.value === true) : allowHydraRes.value !== false;

    return {
        active,
        invalidReason: null,
        excludeDrifted,
        requireAnchored,
        hasSnapshotIds,
        snapshotSet,
        hasSnapshotNuggets,
        snapshotNuggetSet,
        allowNuggets,
        allowRemoteHydra,
        lockCorpusIndex,
        verifyLiveFileHashes,
        expectedManifestHash
    };
}

/**
 * Evaluates a single memory row's provenance drift in pure O(1)-cached read-only mode
 * (`0` SQLite writes and `0` cross-repo directory walks, preserving exact INV-12 SHA-256
 * `anchor_hash` + `quoted_sentence` auto-heal / drift semantics).
 *
 * @param {object} row
 * @param {string|null} targetProject
 * @param {boolean} [verifyLiveFileHashes=true]
 * @param {Map<string, object>|null} [provMemo=null]
 * @returns {{ anchored: boolean, is_drifted: boolean, drift_reason: string|null, anchor_hash: string|null, live_hash: string|null }}
 */
export function inspectRowDriftReadOnly(row, targetProject, verifyLiveFileHashes = true, provMemo = null) {
    if (!row || !row.provenance) {
        return { anchored: false, is_drifted: false, drift_reason: null, anchor_hash: null, live_hash: null };
    }
    const memoKey = provMemo && typeof row.provenance === 'string'
        ? `${targetProject || ''}|${verifyLiveFileHashes ? 1 : 0}|${row.provenance}`
        : null;
    if (memoKey && provMemo.has(memoKey)) {
        return provMemo.get(memoKey);
    }

    let parsedProv = null;
    try {
        parsedProv = typeof row.provenance === 'string' ? JSON.parse(row.provenance) : row.provenance;
    } catch {
        const malformed = { anchored: false, is_drifted: true, drift_reason: 'malformed_provenance_json', anchor_hash: null, live_hash: null };
        if (memoKey) provMemo.set(memoKey, malformed);
        return malformed;
    }
    if (!parsedProv || typeof parsedProv !== 'object') {
        const empty = { anchored: false, is_drifted: false, drift_reason: null, anchor_hash: null, live_hash: null };
        if (memoKey) provMemo.set(memoKey, empty);
        return empty;
    }
    const persistedDrifted = Boolean(parsedProv.is_drifted === true);
    const persistedReason = parsedProv.drift_reason ? String(parsedProv.drift_reason) : null;
    const storedAnchorHash = (typeof parsedProv.anchor_hash === 'string' && parsedProv.anchor_hash.trim())
        ? parsedProv.anchor_hash.trim()
        : null;
    const hasFileRef = Boolean(parsedProv.file && typeof parsedProv.file === 'string' && parsedProv.file.trim());
    const hasQuotedSentence = Boolean(parsedProv.quoted_sentence && typeof parsedProv.quoted_sentence === 'string' && parsedProv.quoted_sentence.trim().length > 0);
    const hasAnchorMaterial = hasFileRef && (Boolean(storedAnchorHash) || hasQuotedSentence);

    if (!hasAnchorMaterial) {
        const unanchored = {
            anchored: false,
            is_drifted: persistedDrifted,
            drift_reason: persistedDrifted ? (persistedReason || 'persisted_drift') : null,
            anchor_hash: storedAnchorHash,
            live_hash: null
        };
        if (memoKey) provMemo.set(memoKey, unanchored);
        return unanchored;
    }

    if (!verifyLiveFileHashes) {
        const staticRes = {
            anchored: true,
            is_drifted: persistedDrifted,
            drift_reason: persistedDrifted ? (persistedReason || 'persisted_drift') : null,
            anchor_hash: storedAnchorHash,
            live_hash: storedAnchorHash
        };
        if (memoKey) provMemo.set(memoKey, staticRes);
        return staticRes;
    }

    const absPath = resolveAnchoredFilePath(parsedProv.file, targetProject);
    if (!absPath || !fs.existsSync(absPath)) {
        const missing = {
            anchored: true,
            is_drifted: true,
            drift_reason: 'file_missing',
            anchor_hash: storedAnchorHash,
            live_hash: null
        };
        if (memoKey) provMemo.set(memoKey, missing);
        return missing;
    }

    let cachedFile = null;
    try {
        cachedFile = readAnchoredFileCached(absPath);
    } catch {
        const unreadableErr = {
            anchored: true,
            is_drifted: true,
            drift_reason: 'file_unreadable',
            anchor_hash: storedAnchorHash,
            live_hash: null
        };
        if (memoKey) provMemo.set(memoKey, unreadableErr);
        return unreadableErr;
    }
    if (!cachedFile) {
        const missingRace = {
            anchored: true,
            is_drifted: true,
            drift_reason: 'file_missing',
            anchor_hash: storedAnchorHash,
            live_hash: null
        };
        if (memoKey) provMemo.set(memoKey, missingRace);
        return missingRace;
    }

    const { fileText, currentHash } = cachedFile;
    const isRecoverableFileDrift =
        persistedReason === 'file_missing' ||
        persistedReason === 'file_hash_mutated' ||
        persistedReason === 'file_unreadable';
    // Preserve non-recoverable persisted drift (e.g. manual_audit_revoked) before either recovery branch
    if (persistedDrifted && !isRecoverableFileDrift) {
        const nonRecoverable = {
            anchored: true,
            is_drifted: true,
            drift_reason: persistedReason || 'persisted_drift',
            anchor_hash: storedAnchorHash,
            live_hash: currentHash
        };
        if (memoKey) provMemo.set(memoKey, nonRecoverable);
        return nonRecoverable;
    }
    if (storedAnchorHash && currentHash === storedAnchorHash && (!persistedDrifted || isRecoverableFileDrift)) {
        const exact = {
            anchored: true,
            is_drifted: false,
            drift_reason: null,
            anchor_hash: storedAnchorHash,
            live_hash: currentHash
        };
        if (memoKey) provMemo.set(memoKey, exact);
        return exact;
    }

    if (hasQuotedSentence) {
        const normalizedFileText = fileText.replace(/\r\n?/g, '\n');
        const normalizedQuote = normalizeQuoteSpan(parsedProv.quoted_sentence);
        if (normalizedQuote && normalizedFileText.includes(normalizedQuote)) {
            const healed = {
                anchored: true,
                is_drifted: false,
                drift_reason: null,
                anchor_hash: storedAnchorHash,
                live_hash: currentHash
            };
            if (memoKey) provMemo.set(memoKey, healed);
            return healed;
        }
        const reason = persistedReason === 'quoted_span_not_found' ? 'quoted_span_not_found' : 'quoted_span_mutated';
        const mutatedSpan = {
            anchored: true,
            is_drifted: true,
            drift_reason: reason,
            anchor_hash: storedAnchorHash,
            live_hash: currentHash
        };
        if (memoKey) provMemo.set(memoKey, mutatedSpan);
        return mutatedSpan;
    }

    if (storedAnchorHash && currentHash !== storedAnchorHash) {
        const mutatedHash = {
            anchored: true,
            is_drifted: true,
            drift_reason: 'file_hash_mutated',
            anchor_hash: storedAnchorHash,
            live_hash: currentHash
        };
        if (memoKey) provMemo.set(memoKey, mutatedHash);
        return mutatedHash;
    }

    const validOut = {
        anchored: true,
        is_drifted: persistedDrifted,
        drift_reason: persistedDrifted ? (persistedReason || 'persisted_drift') : null,
        anchor_hash: storedAnchorHash || currentHash,
        live_hash: currentHash
    };
    if (memoKey) provMemo.set(memoKey, validOut);
    return validOut;
}

/**
 * Computes a deterministic GovernRAG Knowledge-Scope Manifest (`arXiv:2612.02208`) over a SQLite
 * project memory store: hashes approved chunk IDs, content SHA-256 digests, source-file provenance
 * hashes, vector/FTS index counts, and retrieval scope settings without mutating the database.
 *
 * @param {object} db - `node:sqlite` DatabaseSync handle
 * @param {object} [options={}]
 * @returns {{
 *   manifest_hash: string,
 *   approved_ids: number[],
 *   drifted_ids: number[],
 *   drifted_reasons: Record<string, string>,
 *   unanchored_ids: number[],
 *   missing_snapshot_ids: number[],
 *   total_active_rows: number,
 *   approved_count: number,
 *   vector_count: number,
 *   fts_indexed_count: number|null,
 *   lock_corpus_index: boolean
 * }}
 */
const manifestDbDigestCache = new WeakMap();

function readDbChangeStamp(db) {
    try {
        const row = db.prepare(
            `SELECT total_changes() AS tc, (SELECT data_version FROM pragma_data_version) AS dv, (SELECT schema_version FROM pragma_schema_version) AS sv`
        ).get();
        return row ? `${row.tc}:${row.dv}:${row.sv}` : null;
    } catch {
        return null;
    }
}

export function computeKnowledgeScopeManifest(db, options = {}) {
    if (!db || typeof db.prepare !== 'function') {
        throw new Error('computeKnowledgeScopeManifest requires a valid SQLite DatabaseSync handle');
    }
    const targetProject = options.project || detectCurrentProject();
    const normCategory = options.category ? normalizeCategory(options.category) : null;
    const mode = String(options.mode || 'hybrid');
    const normGov = normalizeGovernanceContract(
        {
            active: true,
            exclude_drifted: options.exclude_drifted ?? options.excludeDrifted,
            require_anchored: options.require_anchored ?? options.requireAnchored ?? false,
            snapshot_ids: options.snapshot_ids ?? options.snapshotIds,
            snapshot_nugget_keys: options.snapshot_nugget_keys ?? options.snapshotNuggetKeys,
            include_nuggets: options.include_nuggets ?? options.includeNuggets,
            allow_remote_hydra: options.allow_remote_hydra ?? options.allowRemoteHydra,
            lock_corpus_index: options.lock_corpus_index ?? options.lockCorpusIndex,
            verify_live_file_hashes: options.verify_live_file_hashes ?? options.verifyLiveFileHashes
        },
        process.env.KRUSCH_EXCLUDE_DRIFTED === 'true'
    );
    if (normGov.invalidReason) {
        throw new Error(normGov.invalidReason);
    }

    const configuredDim = getConfiguredEmbeddingDim();
    const expectedBlobBytes = configuredDim * 4;
    const inTx = Boolean(db.isTransaction);
    let startedReadTx = false;
    if (!inTx) {
        try {
            db.exec('BEGIN');
            startedReadTx = true;
        } catch {}
    }

    let totalActiveRows = 0;
    let rows = [];
    let ftsIndexedCount = null;
    let nuggetDigests = [];
    let outOfScopeIds = [];

    const isValidVectorExact = (vec) => {
        if (!vec || typeof vec.length !== 'number' || vec.length !== configuredDim) return false;
        for (let i = 0; i < vec.length; i++) {
            const v = vec[i];
            if (typeof v !== 'number' || !Number.isFinite(v)) return false;
        }
        return !isSyntheticConstantVector(vec);
    };

    const hasValidRowVector = (r) => {
        if (r.embedding_blob != null) {
            const parsedBlob = getParsedEmbedding(null, r.embedding_blob);
            if (isValidVectorExact(parsedBlob)) return true;
        }
        if (typeof r.embedding === 'string' && r.embedding.length >= 4) {
            const parsed = getParsedEmbedding(r.embedding, null);
            return isValidVectorExact(parsed);
        }
        return false;
    };

    const readFtsCountStrict = (dbHasProjCol, projScope) => {
        const docsizeCheck = db.prepare(
            `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'ide_agent_memory_fts_docsize' LIMIT 1`
        ).get();
        if (docsizeCheck) {
            const ftsRow = dbHasProjCol
                ? (projScope
                    ? db.prepare(`
                        SELECT COUNT(*) AS cnt
                        FROM ide_agent_memory_fts_docsize d
                        JOIN ide_agent_memory m ON m.id = d.id
                        WHERE (m.project = ? OR m.project IS NULL)
                    `).get(projScope)
                    : db.prepare(`
                        SELECT COUNT(*) AS cnt
                        FROM ide_agent_memory_fts_docsize d
                        JOIN ide_agent_memory m ON m.id = d.id
                        WHERE m.project IS NULL
                    `).get())
                : db.prepare(`SELECT COUNT(*) AS cnt FROM ide_agent_memory_fts_docsize`).get();
            if (!ftsRow || !Number.isFinite(Number(ftsRow.cnt))) {
                throw new Error('FTS5 docsize index count returned a non-finite value');
            }
            return Number(ftsRow.cnt);
        }
        const tableCheck = db.prepare(
            `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'ide_agent_memory_fts' LIMIT 1`
        ).get();
        if (!tableCheck) return null;
        const ftsRow = dbHasProjCol
            ? (projScope
                ? db.prepare(`
                    SELECT COUNT(*) AS cnt
                    FROM ide_agent_memory_fts f
                    JOIN ide_agent_memory m ON m.id = f.rowid
                    WHERE (m.project = ? OR m.project IS NULL)
                `).get(projScope)
                : db.prepare(`
                    SELECT COUNT(*) AS cnt
                    FROM ide_agent_memory_fts f
                    JOIN ide_agent_memory m ON m.id = f.rowid
                    WHERE m.project IS NULL
                `).get())
            : db.prepare(`SELECT COUNT(*) AS cnt FROM ide_agent_memory_fts`).get();
        if (!ftsRow || !Number.isFinite(Number(ftsRow.cnt))) {
            throw new Error('FTS5 index count returned a non-finite value');
        }
        return Number(ftsRow.cnt);
    };

    try {
        const hasProjCol = Boolean(targetProject && hasMemoryProjectColumn(db));
        const changeStamp = !inTx ? readDbChangeStamp(db) : null;
        const cacheKey = changeStamp ? `${changeStamp}|dim:${configuredDim}|proj:${targetProject || ''}` : null;
        const useTargetedSnapshotLoad = !normGov.lockCorpusIndex && normGov.hasSnapshotIds;
        let cachedStore = cacheKey ? manifestDbDigestCache.get(db) : null;
        const provCol = hasProvenanceColumn(db) ? ', provenance' : '';

        if (useTargetedSnapshotLoad && (!cachedStore || cachedStore.cacheKey !== cacheKey)) {
            let countSql = `SELECT COUNT(*) AS cnt FROM ide_agent_memory WHERE status = 'ACTIVE'`;
            const countParams = [];
            if (hasProjCol) {
                countSql += ` AND (project = ? OR project IS NULL)`;
                countParams.push(targetProject);
            }
            if (normCategory) {
                countSql += ` AND category = ?`;
                countParams.push(normCategory);
            }
            const cntRow = db.prepare(countSql).get(...countParams);
            totalActiveRows = cntRow ? Number(cntRow.cnt) : 0;

            const snapList = [...normGov.snapshotSet].sort((a, b) => a - b);
            const rawSnapRows = [];
            for (let i = 0; i < snapList.length; i += 500) {
                const batch = snapList.slice(i, i + 500);
                const ph = batch.map(() => '?').join(',');
                let snapSql = `
                    SELECT
                        id,
                        category,
                        content,
                        status${provCol},
                        CASE
                            WHEN embedding_blob IS NOT NULL AND LENGTH(embedding_blob) = ?
                            THEN embedding_blob
                            ELSE NULL
                        END AS embedding_blob,
                        CASE
                            WHEN embedding_blob IS NOT NULL AND LENGTH(embedding_blob) = ?
                            THEN NULL
                            ELSE embedding
                        END AS embedding
                    FROM ide_agent_memory
                    WHERE status = 'ACTIVE' AND id IN (${ph})
                `;
                const snapParams = [expectedBlobBytes, expectedBlobBytes, ...batch];
                if (hasProjCol) {
                    snapSql += ` AND (project = ? OR project IS NULL)`;
                    snapParams.push(targetProject);
                }
                if (normCategory) {
                    snapSql += ` AND category = ?`;
                    snapParams.push(normCategory);
                }
                snapSql += ` ORDER BY id ASC`;
                rawSnapRows.push(...db.prepare(snapSql).all(...snapParams));
            }
            rows = rawSnapRows.map((r) => ({
                id: Number(r.id),
                category: r.category || 'decision',
                provenance: r.provenance ?? null,
                has_vec: hasValidRowVector(r),
                content_sha256: crypto
                    .createHash('sha256')
                    .update(String(r.content || ''), 'utf8')
                    .digest('hex')
            }));
            ftsIndexedCount = null;

            let oosSql = `SELECT id FROM ide_agent_memory WHERE status = 'ACTIVE'`;
            const oosParams = [];
            if (hasProjCol) {
                oosSql += ` AND (project = ? OR project IS NULL)`;
                oosParams.push(targetProject);
            }
            if (normCategory) {
                oosSql += ` AND category = ?`;
                oosParams.push(normCategory);
            }
            for (const oosRow of db.prepare(oosSql).all(...oosParams)) {
                const nid = Number(oosRow.id);
                if (!normGov.snapshotSet.has(nid)) outOfScopeIds.push(nid);
            }
        } else {
            if (!cachedStore || cachedStore.cacheKey !== cacheKey) {
                let allSql = `
                    SELECT
                        id,
                        category,
                        content,
                        status${provCol},
                        CASE
                            WHEN embedding_blob IS NOT NULL AND LENGTH(embedding_blob) = ?
                            THEN embedding_blob
                            ELSE NULL
                        END AS embedding_blob,
                        CASE
                            WHEN embedding_blob IS NOT NULL AND LENGTH(embedding_blob) = ?
                            THEN NULL
                            ELSE embedding
                        END AS embedding
                    FROM ide_agent_memory
                    WHERE status = 'ACTIVE'
                `;
                const allParams = [expectedBlobBytes, expectedBlobBytes];
                if (hasProjCol) {
                    allSql += ` AND (project = ? OR project IS NULL)`;
                    allParams.push(targetProject);
                }
                allSql += ` ORDER BY id ASC`;
                const allRows = db.prepare(allSql).all(...allParams);

                const measuredFtsCount = readFtsCountStrict(hasProjCol, targetProject);
                const rowDigests = allRows.map((r) => ({
                    id: Number(r.id),
                    category: r.category || 'decision',
                    provenance: r.provenance ?? null,
                    has_vec: hasValidRowVector(r),
                    content_sha256: crypto
                        .createHash('sha256')
                        .update(String(r.content || ''), 'utf8')
                        .digest('hex')
                }));

                cachedStore = {
                    cacheKey,
                    changeStamp,
                    ftsIndexedCount: measuredFtsCount,
                    rowDigests
                };
                if (cacheKey) {
                    manifestDbDigestCache.set(db, cachedStore);
                }
            }

            rows = normCategory
                ? cachedStore.rowDigests.filter(r => r.category === normCategory)
                : cachedStore.rowDigests;
            totalActiveRows = rows.length;
            ftsIndexedCount = useTargetedSnapshotLoad ? null : cachedStore.ftsIndexedCount;
            if (normGov.hasSnapshotIds) {
                for (const r of rows) {
                    if (!normGov.snapshotSet.has(r.id)) outOfScopeIds.push(r.id);
                }
            }
        }

        if (normGov.allowNuggets && !normCategory) {
            try {
                const nugTable = db.prepare(
                    `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'ide_agent_nuggets' LIMIT 1`
                ).get();
                if (nugTable) {
                    const scopedNugs = selectScopedNuggets(db, targetProject);
                    const sortedNugs = scopedNugs.slice().sort((a, b) => String(a.key).localeCompare(String(b.key)));
                    for (const n of sortedNugs) {
                        const k = String(n.key);
                        if (normGov.hasSnapshotNuggets && !normGov.snapshotNuggetSet.has(k)) continue;
                        nuggetDigests.push({
                            key: k,
                            kind: String(n.kind || 'project'),
                            value_sha256: crypto
                                .createHash('sha256')
                                .update(String(n.value || ''), 'utf8')
                                .digest('hex')
                        });
                    }
                }
            } catch (nugErr) {
                throw new Error(`Failed to evaluate governed nugget digests: ${nugErr.message}`);
            }
        }
    } finally {
        if (startedReadTx) {
            try {
                db.exec('COMMIT');
            } catch {
                try { db.exec('ROLLBACK'); } catch {}
            }
        }
    }

    const seenActiveIds = new Set();
    const approvedIds = [];
    const driftedIds = [];
    const driftedReasons = Object.create(null);
    const unanchoredIds = [];
    const approvedDescriptors = [];
    let vectorCount = 0;
    const provMemo = new Map();

    for (const row of rows) {
        const numId = row.id;
        seenActiveIds.add(numId);
        if (normGov.hasSnapshotIds && !normGov.snapshotSet.has(numId)) {
            continue;
        }
        const drift = inspectRowDriftReadOnly(row, targetProject, normGov.verifyLiveFileHashes, provMemo);
        if (drift.is_drifted) {
            driftedIds.push(numId);
            driftedReasons[String(numId)] = drift.drift_reason || 'drifted';
            if (normGov.excludeDrifted) continue;
        }
        if (normGov.requireAnchored && !drift.anchored) {
            unanchoredIds.push(numId);
            continue;
        }
        const hasVec = row.has_vec;
        if (hasVec) vectorCount += 1;

        approvedIds.push(numId);
        approvedDescriptors.push({
            id: numId,
            category: row.category,
            content_sha256: row.content_sha256,
            anchored: drift.anchored,
            is_drifted: drift.is_drifted,
            anchor_hash: drift.anchor_hash,
            live_hash: drift.live_hash,
            has_vector: hasVec
        });
    }

    const missingSnapshotIds = [];
    if (normGov.hasSnapshotIds) {
        for (const reqId of [...normGov.snapshotSet].sort((a, b) => a - b)) {
            if (!seenActiveIds.has(reqId)) {
                missingSnapshotIds.push(reqId);
            }
        }
    }

    const manifestPayload = {
        schema: 'governrag-scope-v1',
        target_project: targetProject,
        mode,
        category: normCategory,
        exclude_drifted: normGov.excludeDrifted,
        require_anchored: normGov.requireAnchored,
        verify_live_file_hashes: normGov.verifyLiveFileHashes,
        has_snapshot_ids: normGov.hasSnapshotIds,
        snapshot_ids: normGov.hasSnapshotIds ? [...normGov.snapshotSet].sort((a, b) => a - b) : null,
        include_nuggets: normGov.allowNuggets,
        has_snapshot_nuggets: normGov.hasSnapshotNuggets,
        snapshot_nugget_keys: normGov.hasSnapshotNuggets ? [...normGov.snapshotNuggetSet].sort() : null,
        allow_remote_hydra: normGov.allowRemoteHydra,
        lock_corpus_index: normGov.lockCorpusIndex,
        ...(normGov.lockCorpusIndex
            ? {
                total_active_rows: totalActiveRows,
                fts_indexed_count: ftsIndexedCount
            }
            : {}),
        missing_snapshot_ids: missingSnapshotIds,
        vector_count: vectorCount,
        nugget_digests: nuggetDigests,
        approved_rows: approvedDescriptors
    };

    const manifestHash = crypto
        .createHash('sha256')
        .update(JSON.stringify(manifestPayload), 'utf8')
        .digest('hex');

    return {
        manifest_hash: manifestHash,
        approved_ids: approvedIds,
        drifted_ids: driftedIds,
        drifted_reasons: driftedReasons,
        unanchored_ids: unanchoredIds,
        out_of_scope_ids: outOfScopeIds.sort((a, b) => a - b),
        missing_snapshot_ids: missingSnapshotIds,
        total_active_rows: totalActiveRows,
        approved_count: approvedIds.length,
        vector_count: vectorCount,
        fts_indexed_count: ftsIndexedCount,
        lock_corpus_index: normGov.lockCorpusIndex
    };
}

/**
 * Unified Context Retrieval Entry Point.
 * @param {object} args
 * @param {string} args.query - Natural language query or topic
 * @param {string} [args.mode='hybrid'] - 'hybrid' | 'memory' | 'state'
 * @param {string} [args.category] - Optional closed category filter: decision, bug, invariant, lesson, blocker
 * @param {number} [args.limit_tokens=4000] - Hard upper limit on tokens returned
 * @param {string} [args.project] - Optional project context (auto-detected if omitted)
 * @param {boolean} [args.include_state=false] - Prepend compiled project state briefing
 * @param {boolean} [args.include_lineage=null] - Include superseded lineage chains (auto-enabled on temporal/ordering queries)
 * @param {object|null} [args.governance=null] - Optional GovernRAG Knowledge-Scope Contract (`exclude_drifted`, `require_anchored`, `snapshot_ids`, `expected_manifest_hash`)
 * @returns {Promise<{content: Array, citations: Array, epistemic_status: string, conflicts: Array, chronological_order: Array}>}
 */
export async function unifiedRetrieve({
    query,
    mode = 'hybrid',
    category = null,
    limit_tokens = 4000,
    project = null,
    include_state = false,
    include_lineage = null,
    enable_calibrated_fusion = null,
    enable_info_rerank = null,
    info_rerank_weight = null,
    enable_conditional_clue_retry = null,
    governance = null,
    harness_config = null,
    _include_diagnostics = false,
    _embedding = null
} = {}) {
    const activeHarnessCfg = harness_config ? normalizeRetrievalHarnessConfig(harness_config) : null;
    const calibratedFusionEnabled =
        enable_calibrated_fusion !== false
        && process.env.KRUSCH_DISABLE_CALIBRATED_FUSION !== 'true';
    const infoRerankEnabled =
        enable_info_rerank === true
        || (enable_info_rerank !== false && process.env.KRUSCH_ENABLE_INFO_RERANK === 'true');
    const clueRetryEnabled =
        enable_conditional_clue_retry === true
        || (enable_conditional_clue_retry !== false && process.env.KRUSCH_ENABLE_CLUE_RETRY === 'true');
    const parseSafeLimitTokens = (raw) => {
        if (raw === undefined || raw === null) return 4000;
        if (typeof raw === 'string') {
            const trimmed = raw.trim();
            if (!trimmed) return 4000;
            const parsed = Number(trimmed);
            if (!Number.isFinite(parsed)) return 4000;
            return Math.min(Math.max(1, Math.floor(parsed)), 32000);
        }
        if (typeof raw === 'number' && Number.isFinite(raw)) {
            return Math.min(Math.max(1, Math.floor(raw)), 32000);
        }
        return 4000;
    };
    const safeLimitTokens = parseSafeLimitTokens(limit_tokens);
    assertValidExplicitProject(project);
    const targetProject = project || detectCurrentProject();
    const normCategory = category ? normalizeCategory(category) : null;
    const items = [];
    const rawQuery = typeof query === 'string' ? query.trim() : (query ? String(query).trim() : '*');
    const isWildcard = !rawQuery || rawQuery === '*';
    const cleanQuery = isWildcard ? '*' : prunePreRetrieval(rawQuery);
    const lowerQuery = cleanQuery.toLowerCase();
    const { queryTerms, domainTerms, distinctiveTerms } = !isWildcard
        ? extractQueryTokens(lowerQuery)
        : { queryTerms: [], domainTerms: [], distinctiveTerms: [] };

    const sequenceOrderAllowed = include_lineage !== false && !isWildcard && isSequenceOrderQuery(rawQuery);
    const temporalMode = include_lineage === true || (include_lineage !== false && !isWildcard && (isTemporalOrLineageQuery(rawQuery) || sequenceOrderAllowed));
    const gov = normalizeGovernanceContract(
        governance,
        process.env.KRUSCH_EXCLUDE_DRIFTED === 'true'
    );
    const filteredDriftedIds = new Set();
    const filteredOutOfScopeIds = new Set();
    const filteredUnanchoredIds = new Set();
    let verifiedManifestHash = null;
    let verifiedManifestApprovedIds = null;

    const buildGovernanceBlockResponse = (blockReason, detailMessage, extraGov = {}) => {
        const headerDisplay = rawQuery.length > 160 ? `${sliceUtf16Safe(rawQuery, 157)}...` : rawQuery;
        const blockText = clampTextToTokenBudget(
            `# 🔍 Unified Context Retrieval: "${headerDisplay}"\n` +
            `**Epistemic Status**: GOVERNANCE_BLOCKED | **Reason**: \`${blockReason}\`\n\n` +
            `> 🛑 **GOVERNANCE BLOCK (\`${blockReason}\`)**: ${detailMessage}\n`,
            safeLimitTokens
        );
        return {
            content: [{ type: "text", text: blockText }],
            citations: [],
            epistemic_status: 'GOVERNANCE_BLOCKED',
            conflicts: [],
            temporal_updates: [],
            chronological_order: [],
            unattested_query_terms: [],
            attribute_grounding: {
                status: 'UNSUPPORTED',
                attested_anchors: [],
                unattested_user_terms: [],
                unlinked_attribute_terms: [],
                max_joint_user_coverage: 0,
                max_raw_cosine: 0
            },
            governance: {
                active: true,
                blocked: true,
                block_reason: blockReason,
                expected_manifest_hash: gov.expectedManifestHash,
                actual_manifest_hash: null,
                filtered_drifted_ids: [],
                filtered_out_of_scope_ids: [],
                filtered_unanchored_ids: [],
                ...extraGov
            }
        };
    };

    if (gov.invalidReason) {
        const reasonCode = gov.invalidReason.startsWith('INVALID_MANIFEST_HASH')
            ? 'INVALID_MANIFEST_HASH'
            : 'INVALID_GOVERNANCE_CONFIG';
        return buildGovernanceBlockResponse(reasonCode, gov.invalidReason);
    }

    // Pre-verify Knowledge-Scope Manifest fail-closed BEFORE state compilation or embedding RPCs
    let preOpenedDb = null;
    if (gov.active) {
        if (!targetProject) {
            return buildGovernanceBlockResponse(
                'MISSING_SCOPE_STORE',
                'Governance contract requires a resolvable target project store.'
            );
        }
        try {
            preOpenedDb = await getProjectDb(targetProject);
        } catch (govDbErr) {
            return buildGovernanceBlockResponse(
                'MISSING_SCOPE_STORE',
                `Unable to open governed SQLite store for '${targetProject}': ${govDbErr.message}`
            );
        }
        if (!preOpenedDb) {
            return buildGovernanceBlockResponse(
                'MISSING_SCOPE_STORE',
                `No SQLite database handle available for governed project '${targetProject}'.`
            );
        }
        if (gov.expectedManifestHash !== null && !(mode === 'state' || include_state)) {
            let liveManifest;
            try {
                liveManifest = computeKnowledgeScopeManifest(preOpenedDb, {
                    project: targetProject,
                    category: normCategory,
                    mode,
                    exclude_drifted: gov.excludeDrifted,
                    require_anchored: gov.requireAnchored,
                    snapshot_ids: gov.hasSnapshotIds ? gov.snapshotSet : undefined,
                    snapshot_nugget_keys: gov.hasSnapshotNuggets ? gov.snapshotNuggetSet : undefined,
                    include_nuggets: gov.allowNuggets,
                    allow_remote_hydra: gov.allowRemoteHydra,
                    lock_corpus_index: gov.lockCorpusIndex,
                    verify_live_file_hashes: gov.verifyLiveFileHashes
                });
            } catch (manErr) {
                return buildGovernanceBlockResponse(
                    'MANIFEST_EVALUATION_ERROR',
                    `Failed to evaluate live Knowledge-Scope Manifest: ${manErr.message}`
                );
            }
            const expBuf = Buffer.from(gov.expectedManifestHash, 'hex');
            const actBuf = Buffer.from(liveManifest.manifest_hash, 'hex');
            const hashesMatch = expBuf.length === actBuf.length && crypto.timingSafeEqual(expBuf, actBuf);
            if (!hashesMatch) {
                return buildGovernanceBlockResponse(
                    'MANIFEST_MISMATCH',
                    `Knowledge-Scope Manifest hash mismatch for project \`${targetProject}\` (source fingerprint, index count, or approved chunk set drifted; human re-approval required).`,
                    {
                        actual_manifest_hash: liveManifest.manifest_hash,
                        drifted_ids: liveManifest.drifted_ids,
                        missing_snapshot_ids: liveManifest.missing_snapshot_ids
                    }
                );
            }
            verifiedManifestHash = liveManifest.manifest_hash;
            verifiedManifestApprovedIds = new Set(liveManifest.approved_ids.map(Number));
        }
    }

    // 1. If mode === 'state' or include_state is requested, compile state briefing within safeLimitTokens
    let stateHeader = "";
    let statePackedIds = new Set();
    let statePackedNuggets = new Set();
    if (mode === 'state' || include_state) {
        const stateMaxTokens = mode === 'state'
            ? safeLimitTokens
            : Math.max(1, Math.min(2400, Math.floor(safeLimitTokens * 0.44)));
        if (gov.active) {
            let scopedManifest = null;
            const approvedMemRows = [];
            const allowedNuggetRows = [];
            let stateGovBlock = null;
            let stateTxStarted = false;
            try {
                if (!preOpenedDb.isTransaction) {
                    preOpenedDb.exec('BEGIN');
                    stateTxStarted = true;
                }
                scopedManifest = computeKnowledgeScopeManifest(preOpenedDb, {
                    project: targetProject,
                    category: normCategory,
                    mode,
                    exclude_drifted: gov.excludeDrifted,
                    require_anchored: gov.requireAnchored,
                    snapshot_ids: gov.hasSnapshotIds ? gov.snapshotSet : undefined,
                    snapshot_nugget_keys: gov.hasSnapshotNuggets ? gov.snapshotNuggetSet : undefined,
                    include_nuggets: gov.allowNuggets,
                    allow_remote_hydra: gov.allowRemoteHydra,
                    lock_corpus_index: gov.lockCorpusIndex,
                    verify_live_file_hashes: gov.verifyLiveFileHashes
                });
                if (gov.expectedManifestHash !== null) {
                    const expBuf = Buffer.from(gov.expectedManifestHash, 'hex');
                    const actBuf = Buffer.from(scopedManifest.manifest_hash, 'hex');
                    const hashesMatch = expBuf.length === actBuf.length && crypto.timingSafeEqual(expBuf, actBuf);
                    if (!hashesMatch) {
                        stateGovBlock = buildGovernanceBlockResponse(
                            'MANIFEST_MISMATCH',
                            `Knowledge-Scope Manifest hash mismatch for project \`${targetProject}\` (source fingerprint, index count, or approved chunk set drifted; human re-approval required).`,
                            {
                                actual_manifest_hash: scopedManifest.manifest_hash,
                                drifted_ids: scopedManifest.drifted_ids,
                                missing_snapshot_ids: scopedManifest.missing_snapshot_ids
                            }
                        );
                    }
                }
                if (!stateGovBlock) {
                    verifiedManifestHash = verifiedManifestHash || scopedManifest.manifest_hash;
                    verifiedManifestApprovedIds = verifiedManifestApprovedIds || new Set(scopedManifest.approved_ids.map(Number));
                    const hasProjColState = Boolean(targetProject && hasMemoryProjectColumn(preOpenedDb));
                    if (scopedManifest.approved_ids.length > 0) {
                        const sortedApprovedIds = [...scopedManifest.approved_ids].sort((a, b) => b - a);
                        const provColState = hasProvenanceColumn(preOpenedDb) ? ', provenance' : '';
                        for (let i = 0; i < sortedApprovedIds.length; i += 500) {
                            const batch = sortedApprovedIds.slice(i, i + 500);
                            const ph = batch.map(() => '?').join(',');
                            let memStateSql = `SELECT id, category, content, status, created_at${provColState} FROM ide_agent_memory WHERE status = 'ACTIVE' AND id IN (${ph})`;
                            const memStateParams = [...batch];
                            if (hasProjColState) {
                                memStateSql += ` AND (project = ? OR project IS NULL)`;
                                memStateParams.push(targetProject);
                            }
                            if (normCategory) {
                                memStateSql += ` AND category = ?`;
                                memStateParams.push(normCategory);
                            }
                            approvedMemRows.push(...preOpenedDb.prepare(memStateSql).all(...memStateParams));
                        }
                    }
                    approvedMemRows.sort((a, b) => Number(b.id) - Number(a.id));

                    if (!normCategory && gov.allowNuggets) {
                        const nugTable = preOpenedDb.prepare(
                            `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'ide_agent_nuggets' LIMIT 1`
                        ).get();
                        if (nugTable) {
                            const scopedNugs = selectScopedNuggets(preOpenedDb, targetProject);
                            for (const n of scopedNugs) {
                                if (gov.hasSnapshotNuggets && !gov.snapshotNuggetSet.has(String(n.key))) continue;
                                allowedNuggetRows.push(n);
                            }
                            const isHandoff = (n) => {
                                const k = String(n?.key || '').toLowerCase();
                                return n?.kind === 'handoff' || k === 'handoff' || k.startsWith('handoff:');
                            };
                            allowedNuggetRows.sort((a, b) => {
                                const aHandoff = isHandoff(a) ? 0 : 1;
                                const bHandoff = isHandoff(b) ? 0 : 1;
                                if (aHandoff !== bHandoff) return aHandoff - bHandoff;
                                const updCmp = String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
                                if (updCmp !== 0) return updCmp;
                                return String(a.key).localeCompare(String(b.key));
                            });
                        }
                    }
                }
            } catch (stateMatErr) {
                stateGovBlock = buildGovernanceBlockResponse(
                    'MANIFEST_EVALUATION_ERROR',
                    `Failed to evaluate and materialize governed project state: ${stateMatErr.message}`
                );
            } finally {
                if (stateTxStarted) {
                    try {
                        preOpenedDb.exec('COMMIT');
                    } catch {
                        try { preOpenedDb.exec('ROLLBACK'); } catch {}
                    }
                }
            }
            if (stateGovBlock) {
                return stateGovBlock;
            }
            const outOfScopeIds = Array.isArray(scopedManifest.out_of_scope_ids) ? scopedManifest.out_of_scope_ids : [];
            const govHeaderLine =
                `# 🛡️ Knowledge-Scope Governed State: ${targetProject}\n` +
                `* **Approved Memories**: ${scopedManifest.approved_count} / ${scopedManifest.total_active_rows}` +
                ` | **Filtered Drifted**: ${scopedManifest.drifted_ids.length}` +
                ` | **Out-of-Scope**: ${outOfScopeIds.length}` +
                ` | **Manifest**: \`${scopedManifest.manifest_hash.slice(0, 16)}...\`\n`;

            const catOrder = ['invariant', 'decision', 'blocker', 'bug', 'lesson'];
            const catLabels = {
                invariant: 'Invariants',
                decision: 'Decisions',
                blocker: 'Blockers',
                bug: 'Bugs',
                lesson: 'Lessons'
            };
            const groupedState = new Map(catOrder.map(c => [c, []]));
            for (const row of approvedMemRows) {
                const cat = groupedState.has(row.category) ? row.category : 'decision';
                const list = groupedState.get(cat);
                if (list.length < 5) list.push(row);
            }
            const stateSuffix = mode === 'state' ? '' : '\n---\n\n';
            const stateTargetTokens = mode === 'state' ? safeLimitTokens : stateMaxTokens;
            const govSections = [govHeaderLine];
            let govCurrentText = govHeaderLine;
            const govCitations = [{ type: 'state', project: targetProject }];
            let budgetExhausted = false;
            const tryAppendGovSection = (chunk) => {
                const nextText = govCurrentText + chunk;
                if (estimateTokens(nextText + stateSuffix) <= stateTargetTokens) {
                    govSections.push(chunk);
                    govCurrentText = nextText;
                    return true;
                }
                return false;
            };
            for (const cat of catOrder) {
                if (budgetExhausted) break;
                const list = groupedState.get(cat);
                if (!list || list.length === 0) continue;
                const sectionHeading = `\n## ${catLabels[cat]}\n`;
                let headingAdded = false;
                for (const r of list) {
                    const snippet = prunePreSynthesis(String(r.content || ''), { maxChars: 280 }).replace(/\s+/g, ' ').trim();
                    const line = `- **#${r.id}**: ${snippet}\n`;
                    const piece = headingAdded ? line : `${sectionHeading}${line}`;
                    if (!tryAppendGovSection(piece)) {
                        budgetExhausted = true;
                        break;
                    }
                    headingAdded = true;
                    statePackedIds.add(Number(r.id));
                    govCitations.push({
                        type: 'memory',
                        id: Number(r.id),
                        category: r.category,
                        key: null,
                        title: `Memory #${r.id} (${r.category})`,
                        score: 1,
                        status: r.status || 'ACTIVE'
                    });
                }
            }
            if (!budgetExhausted && allowedNuggetRows.length > 0) {
                const nugHeading = `\n## Steering Nuggets\n`;
                let nugHeadingAdded = false;
                for (const n of allowedNuggetRows.slice(0, 20)) {
                    const valSnippet = prunePreSynthesis(String(n.value || ''), { maxChars: 200 }).replace(/\s+/g, ' ').trim();
                    const line = `- **${n.key}** (${n.kind || 'project'}): ${valSnippet}\n`;
                    const piece = nugHeadingAdded ? line : `${nugHeading}${line}`;
                    if (!tryAppendGovSection(piece)) {
                        break;
                    }
                    nugHeadingAdded = true;
                    statePackedNuggets.add(String(n.key));
                    govCitations.push({
                        type: 'nugget',
                        id: null,
                        category: null,
                        key: String(n.key),
                        title: `Nugget: ${n.key} (${n.kind || 'project'})`,
                        score: 1,
                        status: 'ACTIVE'
                    });
                }
            }
            const governedStateSummary = govSections.join('');
            if (mode === 'state') {
                const boundedGovState = clampTextToTokenBudget(governedStateSummary, safeLimitTokens);
                const packedStateIdsList = [...statePackedIds];
                const hasApprovedSupport = packedStateIdsList.length > 0 || statePackedNuggets.size > 0;
                return {
                    content: [{ type: "text", text: boundedGovState }],
                    citations: hasApprovedSupport ? govCitations : [],
                    epistemic_status: hasApprovedSupport ? 'SUPPORTED' : 'NO_KNOWN_SUPPORT',
                    conflicts: [],
                    chronological_order: packedStateIdsList,
                    attribute_grounding: {
                        status: hasApprovedSupport ? 'GROUNDED' : 'UNSUPPORTED',
                        attested_anchors: [],
                        unattested_user_terms: [],
                        unlinked_attribute_terms: [],
                        max_joint_user_coverage: hasApprovedSupport ? 1 : 0,
                        max_raw_cosine: 0
                    },
                    governance: {
                        active: true,
                        blocked: false,
                        block_reason: null,
                        expected_manifest_hash: gov.expectedManifestHash,
                        actual_manifest_hash: scopedManifest.manifest_hash,
                        filtered_drifted_ids: scopedManifest.drifted_ids,
                        filtered_out_of_scope_ids: outOfScopeIds,
                        filtered_unanchored_ids: scopedManifest.unanchored_ids
                    }
                };
            }
            stateHeader = clampTextToTokenBudget(`${governedStateSummary}\n---\n\n`, stateMaxTokens);
        } else {
            try {
                const stateRes = await compileProjectState({
                    project: targetProject,
                    category: normCategory || undefined,
                    max_tokens: stateMaxTokens,
                    reserve_chars: mode === 'state' ? 0 : 7
                });
                const stateText = stateRes?.content?.[0]?.text || "";
                if (mode === 'state') {
                    const boundedStateText = clampTextToTokenBudget(stateText, safeLimitTokens);
                    return {
                        content: [{ type: "text", text: boundedStateText }],
                        citations: [{ type: "state", project: targetProject }],
                        epistemic_status: 'SUPPORTED',
                        conflicts: [],
                        chronological_order: [],
                        attribute_grounding: {
                            status: 'GROUNDED',
                            attested_anchors: [],
                            unattested_user_terms: [],
                            unlinked_attribute_terms: [],
                            max_joint_user_coverage: 1,
                            max_raw_cosine: 1
                        }
                    };
                }
                const rawHeader = stateText ? `${stateText}\n\n---\n\n` : "";
                stateHeader = estimateTokens(rawHeader) <= stateMaxTokens
                    ? rawHeader
                    : `${clampTextToTokenBudget(stateText, Math.max(24, stateMaxTokens - 6)).trimEnd()}\n\n---\n\n`;
                if (estimateTokens(stateHeader) > stateMaxTokens) {
                    stateHeader = clampTextToTokenBudget(stateHeader, stateMaxTokens);
                }
                if (Array.isArray(stateRes?.packedIds)) {
                    statePackedIds = new Set(stateRes.packedIds);
                }
                if (Array.isArray(stateRes?.packedNuggetKeys)) {
                    statePackedNuggets = new Set(stateRes.packedNuggetKeys);
                }
            } catch (stateErr) {
                console.warn(`[unified-retrieval] State compilation warning: ${stateErr.message}`);
                if (mode === 'state') {
                    const fallbackState = clampTextToTokenBudget(
                        `# 🧠 Compiled Project State: ${targetProject}\n> ⚠️ State compilation warning: ${stateErr.message}`,
                        safeLimitTokens
                    );
                    return {
                        content: [{ type: "text", text: fallbackState }],
                        citations: [],
                        epistemic_status: 'STORAGE_ERROR',
                        conflicts: [],
                        chronological_order: [],
                        attribute_grounding: {
                            status: 'UNSUPPORTED',
                            attested_anchors: [],
                            unattested_user_terms: [],
                            unlinked_attribute_terms: [],
                            max_joint_user_coverage: 0,
                            max_raw_cosine: 0
                        },
                        storage_error: stateErr.message
                    };
                }
            }
        }
    }

    // 2. Fetch seed embedding for semantic matching (skip for universal wildcard)
    const configuredEmbedDim = getConfiguredEmbeddingDim();
    let embeddingArray = _embedding || null;
    if (!embeddingArray && !isWildcard) {
        const rawDeadline = process.env.KRUSCH_RETRIEVE_EMBED_TIMEOUT_MS;
        const embedDeadlineMs = (typeof rawDeadline === 'string' && /^\d+$/.test(rawDeadline.trim()))
            ? Math.min(15000, Math.max(250, Number(rawDeadline.trim())))
            : 4000;
        let deadlineTimer = null;
        try {
            const embedPromise = getEmbedding(cleanQuery, PRIORITY.HIGH, { mode: 'query', domain: 'memory' });
            embedPromise.catch(() => {});
            const timeoutPromise = new Promise((_, reject) => {
                deadlineTimer = setTimeout(() => {
                    reject(new Error(`Embedding retrieval deadline (${embedDeadlineMs}ms) exceeded`));
                }, embedDeadlineMs);
                if (typeof deadlineTimer.unref === 'function') deadlineTimer.unref();
            });
            embeddingArray = await Promise.race([embedPromise, timeoutPromise]);
        } catch (embErr) {
            console.warn(`[unified-retrieval] Embedding fallback warning: ${embErr.message}`);
            embeddingArray = null;
        } finally {
            if (deadlineTimer) clearTimeout(deadlineTimer);
        }
    }
    const isRealNonConstantVec = (vec, expectedDim = configuredEmbedDim) => {
        if (!vec || typeof vec.length !== 'number' || vec.length < 4) return false;
        if (typeof expectedDim === 'number' && Number.isFinite(expectedDim) && vec.length !== expectedDim) {
            return false;
        }
        const first = vec[0];
        if (typeof first !== 'number' || !Number.isFinite(first)) return false;
        let allSame = true;
        for (let i = 1; i < vec.length; i++) {
            const val = vec[i];
            if (typeof val !== 'number' || !Number.isFinite(val)) return false;
            if (allSame && Math.abs(val - first) >= 1e-9) {
                allSame = false;
            }
        }
        return !allSame;
    };
    const hasRealQueryEmbedding = Boolean(isRealNonConstantVec(embeddingArray, configuredEmbedDim));

    // 3. Search project memories from local SQLite cache (Full-Store Hybrid Pre-Filter + Lineage Resolution)
    let allCandidateRows = [];
    let storageError = null;
    const sequenceOrderMode = !isWildcard && isSequenceOrderQuery(rawQuery);
    const knowledgeUpdateMode = !isWildcard && isKnowledgeUpdateQuery(rawQuery);
    const generativeAdvisoryMode = !isWildcard && isGenerativeOrAdvisoryQuery(rawQuery);
    const evalTerms = domainTerms.length > 0 ? domainTerms : queryTerms;
    const evalTermStems = evalTerms.map(stemToken);
    const evalStems = [...new Set(evalTermStems)];
    const distinctiveTermStems = distinctiveTerms.map(stemToken);
    const distinctiveStems = [...new Set(distinctiveTermStems)];
    const isBroadQuery = !isWildcard && /\b(order|sequence|chronological|timeline|summary|summarize|comprehensive|throughout|across|progressed|progress)\b/i.test(rawQuery);
    const evaluatedNuggets = [];
    let rollupSearchResult = null;
    let scanWasCappedOrFiltered = Boolean(normCategory || mode === 'memory' || gov.active);
    const stateMatchedItems = [];
    let isPureDialogueTranscript = false;
    let activeDbRef = null;
    let checkCandidateRowApproval = null;
    let manifestRevalidateMismatch = null;
    let lockedGovRowMap = null;
    let hop1MetaById = null;
    if (targetProject) {
        let govSnapshotTxStarted = false;
        let govSnapshotDb = null;
        try {
            const db = preOpenedDb || await getProjectDb(targetProject);
            activeDbRef = db || null;
            const hasProjCol = Boolean(db && targetProject && hasMemoryProjectColumn(db));
            if (db) {
                if (gov.active && !db.isTransaction) {
                    try {
                        db.exec('BEGIN');
                        govSnapshotTxStarted = true;
                        govSnapshotDb = db;
                    } catch {}
                }
                if (gov.active) {
                    let revalidatedManifest;
                    try {
                        revalidatedManifest = computeKnowledgeScopeManifest(db, {
                            project: targetProject,
                            category: normCategory,
                            mode,
                            exclude_drifted: gov.excludeDrifted,
                            require_anchored: gov.requireAnchored,
                            snapshot_ids: gov.hasSnapshotIds ? gov.snapshotSet : undefined,
                            snapshot_nugget_keys: gov.hasSnapshotNuggets ? gov.snapshotNuggetSet : undefined,
                            include_nuggets: gov.allowNuggets,
                            allow_remote_hydra: gov.allowRemoteHydra,
                            lock_corpus_index: gov.lockCorpusIndex,
                            verify_live_file_hashes: gov.verifyLiveFileHashes
                        });
                    } catch (revalErr) {
                        manifestRevalidateMismatch = buildGovernanceBlockResponse(
                            'MANIFEST_EVALUATION_ERROR',
                            `Failed to revalidate live Knowledge-Scope Manifest inside read snapshot: ${revalErr.message}`
                        );
                    }
                    const requiredManifestHash = gov.expectedManifestHash !== null
                        ? gov.expectedManifestHash
                        : verifiedManifestHash;
                    if (!manifestRevalidateMismatch && requiredManifestHash !== null) {
                        const expBuf = Buffer.from(requiredManifestHash, 'hex');
                        const actBuf = Buffer.from(revalidatedManifest.manifest_hash, 'hex');
                        const hashesMatch = expBuf.length === actBuf.length && crypto.timingSafeEqual(expBuf, actBuf);
                        if (!hashesMatch) {
                            manifestRevalidateMismatch = buildGovernanceBlockResponse(
                                'MANIFEST_MISMATCH',
                                `Knowledge-Scope Manifest hash mismatch after async preparation for project \`${targetProject}\` (concurrent mutation detected; human re-approval required).`,
                                {
                                    actual_manifest_hash: revalidatedManifest.manifest_hash,
                                    drifted_ids: revalidatedManifest.drifted_ids,
                                    missing_snapshot_ids: revalidatedManifest.missing_snapshot_ids
                                }
                            );
                        } else {
                            verifiedManifestHash = revalidatedManifest.manifest_hash;
                            verifiedManifestApprovedIds = new Set(revalidatedManifest.approved_ids.map(Number));
                        }
                    } else if (!manifestRevalidateMismatch && revalidatedManifest) {
                        verifiedManifestHash = revalidatedManifest.manifest_hash;
                        verifiedManifestApprovedIds = new Set(revalidatedManifest.approved_ids.map(Number));
                    }
                }
            }
            if (db && !manifestRevalidateMismatch) {
                const rowCache = new Map();
                const hasProv = hasProvenanceColumn(db);
                const provCol = hasProv ? ', provenance' : '';
                const projSelectCol = hasProjCol ? ', project' : '';
                const selectCols = (isWildcard || !embeddingArray)
                    ? `id, category, content, tags, status, supersedes_id, superseded_by, invalidated_reason, created_at, updated_at${projSelectCol}${provCol}`
                    : `id, category, content, tags, status, supersedes_id, superseded_by, invalidated_reason, created_at, updated_at${projSelectCol}${provCol}, embedding, embedding_blob`;
                const isRowProjectAllowed = (row) => {
                    if (!hasProjCol) return true;
                    if (!row || row.project === undefined) return false;
                    return targetProject
                        ? (row.project === targetProject || row.project === null)
                        : row.project === null;
                };

                let provLookupStmt = null;
                const rowApprovalMemo = new Map();
                const rowProvDriftMemo = new Map();
                checkCandidateRowApproval = (row) => {
                    if (!gov.active) return true;
                    const numId = Number(row?.id);
                    if (!Number.isFinite(numId) || numId <= 0) return false;
                    if (String(row?.status || 'ACTIVE').toUpperCase() !== 'ACTIVE') {
                        filteredOutOfScopeIds.add(numId);
                        return false;
                    }
                    if (verifiedManifestApprovedIds !== null && !verifiedManifestApprovedIds.has(numId)) {
                        filteredOutOfScopeIds.add(numId);
                        return false;
                    }
                    if (rowApprovalMemo.has(numId)) {
                        return rowApprovalMemo.get(numId);
                    }
                    if (gov.hasSnapshotIds && !gov.snapshotSet.has(numId)) {
                        filteredOutOfScopeIds.add(numId);
                        rowApprovalMemo.set(numId, false);
                        return false;
                    }
                    if (gov.excludeDrifted || gov.requireAnchored) {
                        let targetRow = row;
                        if (hasProv && targetRow.provenance === undefined) {
                            const cached = rowCache.get(numId);
                            if (cached && cached.provenance !== undefined) {
                                targetRow = cached;
                            } else {
                                try {
                                    if (!provLookupStmt) {
                                        provLookupStmt = hasProjCol
                                            ? db.prepare(`SELECT id, provenance FROM ide_agent_memory WHERE id = ? AND (project = ? OR project IS NULL)`)
                                            : db.prepare(`SELECT id, provenance FROM ide_agent_memory WHERE id = ?`);
                                    }
                                    const fetched = hasProjCol
                                        ? provLookupStmt.get(numId, targetProject)
                                        : provLookupStmt.get(numId);
                                    if (fetched) {
                                        targetRow = { ...row, provenance: fetched.provenance };
                                    }
                                } catch {}
                            }
                        }
                        const drift = inspectRowDriftReadOnly(targetRow, targetProject, gov.verifyLiveFileHashes, rowProvDriftMemo);
                        if (gov.excludeDrifted && drift.is_drifted) {
                            filteredDriftedIds.add(numId);
                            rowApprovalMemo.set(numId, false);
                            return false;
                        }
                        if (gov.requireAnchored && !drift.anchored) {
                            filteredUnanchoredIds.add(numId);
                            rowApprovalMemo.set(numId, false);
                            return false;
                        }
                    }
                    rowApprovalMemo.set(numId, true);
                    return true;
                };

                const sanitizeLineageChain = (chain) => {
                    if (!Array.isArray(chain) || chain.length === 0) return chain;
                    let kept = chain;
                    if (normCategory) {
                        kept = kept.filter(step => !step?.category || step.category === normCategory);
                    }
                    if (gov.active) {
                        kept = kept.filter(step => {
                            if (String(step?.status || 'ACTIVE').toUpperCase() !== 'ACTIVE') return false;
                            if (verifiedManifestApprovedIds !== null && !verifiedManifestApprovedIds.has(Number(step?.id))) {
                                return false;
                            }
                            return checkCandidateRowApproval(step);
                        });
                    }
                    return kept.map((step, idx) => ({ ...step, step: idx + 1 }));
                };

                const candidateMap = new Map();
                let minVecId = Infinity;
                scanWasCappedOrFiltered = Boolean(normCategory || mode === 'memory' || gov.active);

                const fetchActiveRowsBySnapshot = (idSet) => {
                    const out = [];
                    const idList = [...idSet].sort((a, b) => b - a);
                    for (let i = 0; i < idList.length; i += 500) {
                        const batch = idList.slice(i, i + 500);
                        const ph = batch.map(() => '?').join(',');
                        let sql = `SELECT ${selectCols} FROM ide_agent_memory WHERE status = 'ACTIVE' AND id IN (${ph})`;
                        const params = [...batch];
                        if (hasProjCol) {
                            sql += ` AND (project = ? OR project IS NULL)`;
                            params.push(targetProject);
                        }
                        if (normCategory) {
                            sql += ` AND category = ?`;
                            params.push(normCategory);
                        }
                        sql += ` ORDER BY id DESC`;
                        out.push(...db.prepare(sql).all(...params));
                    }
                    return out;
                };

                const fetchApprovedDescendingPaginated = (targetCount) => {
                    const pageSize = Math.max(100, Math.min(1000, targetCount));
                    let cursorId = Infinity;
                    let sawMore = false;
                    let rawReadCount = 0;
                    while (candidateMap.size < targetCount) {
                        let sql = `SELECT ${selectCols} FROM ide_agent_memory WHERE status = 'ACTIVE'`;
                        const params = [];
                        if (hasProjCol) {
                            sql += ` AND (project = ? OR project IS NULL)`;
                            params.push(targetProject);
                        }
                        if (normCategory) {
                            sql += ` AND category = ?`;
                            params.push(normCategory);
                        }
                        if (Number.isFinite(cursorId)) {
                            sql += ` AND id < ?`;
                            params.push(cursorId);
                        }
                        sql += ` ORDER BY id DESC LIMIT ?`;
                        params.push(pageSize);
                        const pageRows = db.prepare(sql).all(...params);
                        if (pageRows.length === 0) {
                            sawMore = false;
                            break;
                        }
                        rawReadCount += pageRows.length;
                        let hitTargetEarly = false;
                        for (let i = 0; i < pageRows.length; i++) {
                            const row = pageRows[i];
                            const numId = Number(row.id);
                            if (numId < cursorId) cursorId = numId;
                            if (numId < minVecId) minVecId = numId;
                            rowCache.set(numId, row);
                            if (!checkCandidateRowApproval(row)) continue;
                            candidateMap.set(numId, row);
                            if (candidateMap.size >= targetCount) {
                                if (i + 1 < pageRows.length) {
                                    hitTargetEarly = true;
                                }
                                break;
                            }
                        }
                        if (hitTargetEarly) {
                            sawMore = true;
                            break;
                        }
                        if (pageRows.length < pageSize) {
                            sawMore = false;
                            break;
                        }
                        sawMore = true;
                    }
                    return { sawMore, rawReadCount };
                };

                if (isWildcard) {
                    if (gov.hasSnapshotIds) {
                        const snapRows = fetchActiveRowsBySnapshot(gov.snapshotSet);
                        for (const row of snapRows) {
                            const numId = Number(row.id);
                            rowCache.set(numId, row);
                            if (!checkCandidateRowApproval(row)) continue;
                            candidateMap.set(numId, row);
                            if (candidateMap.size >= 250) {
                                scanWasCappedOrFiltered = true;
                                break;
                            }
                        }
                    } else if (gov.excludeDrifted || gov.requireAnchored) {
                        const pag = fetchApprovedDescendingPaginated(250);
                        if (pag.sawMore) scanWasCappedOrFiltered = true;
                    } else {
                        let memSql = `SELECT ${selectCols} FROM ide_agent_memory WHERE status = 'ACTIVE'`;
                        const params = [];
                        if (hasProjCol) {
                            memSql += ` AND (project = ? OR project IS NULL)`;
                            params.push(targetProject);
                        }
                        if (normCategory) {
                            memSql += ` AND category = ?`;
                            params.push(normCategory);
                        }
                        memSql += ` ORDER BY id DESC LIMIT 250`;
                        const wildRows = db.prepare(memSql).all(...params);
                        if (wildRows.length === 250) scanWasCappedOrFiltered = true;
                        for (const row of wildRows) {
                            const numId = Number(row.id);
                            rowCache.set(numId, row);
                            if (!checkCandidateRowApproval(row)) continue;
                            candidateMap.set(numId, row);
                        }
                    }
                } else {
                    // 3a. Active semantic scan pool first (up to maxActiveVecScan active rows; default 5000)
                    const rawMaxScan = process.env.KRUSCH_MAX_ACTIVE_SCAN;
                    let parsedMaxScan = 5000;
                    if (typeof rawMaxScan === 'string' && /^\d+$/.test(rawMaxScan.trim())) {
                        const n = Number(rawMaxScan.trim());
                        if (Number.isSafeInteger(n) && n > 0) parsedMaxScan = n;
                    } else if (typeof rawMaxScan === 'number' && Number.isSafeInteger(rawMaxScan) && rawMaxScan > 0) {
                        parsedMaxScan = rawMaxScan;
                    }
                    const maxActiveVecScan = Math.max(400, parsedMaxScan);
                    let vecRows = [];
                    let hasMoreActiveBeyondScan = false;

                    if (gov.hasSnapshotIds) {
                        vecRows = fetchActiveRowsBySnapshot(gov.snapshotSet);
                        for (const row of vecRows) {
                            const numId = Number(row.id);
                            if (numId < minVecId) minVecId = numId;
                            rowCache.set(numId, row);
                            if (!checkCandidateRowApproval(row)) continue;
                            candidateMap.set(numId, row);
                        }
                        hasMoreActiveBeyondScan = false;
                    } else if (gov.excludeDrifted || gov.requireAnchored) {
                        const pag = fetchApprovedDescendingPaginated(maxActiveVecScan);
                        hasMoreActiveBeyondScan = pag.sawMore;
                        if (hasMoreActiveBeyondScan) scanWasCappedOrFiltered = true;
                    } else {
                        let vecSql = `SELECT ${selectCols} FROM ide_agent_memory WHERE status = 'ACTIVE'`;
                        const vecParams = [];
                        if (hasProjCol) {
                            vecSql += ` AND (project = ? OR project IS NULL)`;
                            vecParams.push(targetProject);
                        }
                        if (normCategory) {
                            vecSql += ` AND category = ?`;
                            vecParams.push(normCategory);
                        }
                        vecSql += ` ORDER BY id DESC LIMIT ?`;
                        vecParams.push(maxActiveVecScan);
                        vecRows = db.prepare(vecSql).all(...vecParams);
                        hasMoreActiveBeyondScan = vecRows.length === maxActiveVecScan;
                        if (hasMoreActiveBeyondScan) scanWasCappedOrFiltered = true;
                        for (const row of vecRows) {
                            const numId = Number(row.id);
                            if (numId < minVecId) minVecId = numId;
                            rowCache.set(numId, row);
                            if (!checkCandidateRowApproval(row)) continue;
                            candidateMap.set(numId, row);
                        }
                    }

                    // 3b. Full-store lexical scan across SUPERSEDED rows and any deep ACTIVE rows beyond maxActiveVecScan
                    // Uses Porter-stemmed SQLite FTS5 BM25 index first (O(log N) at 1M+ token scale), with LIKE fallback
                    const hasSuperseded = hasProjCol
                        ? db.prepare(`SELECT 1 FROM ide_agent_memory WHERE status = 'SUPERSEDED' AND (project = ? OR project IS NULL) LIMIT 1`).get(targetProject)
                        : db.prepare(`SELECT 1 FROM ide_agent_memory WHERE status = 'SUPERSEDED' LIMIT 1`).get();
                    const searchTerms = domainTerms.length > 0 ? domainTerms : queryTerms;
                    if (searchTerms.length > 0 && (hasSuperseded || hasMoreActiveBeyondScan)) {
                        let lexRows = null;
                        if (gov.hasSnapshotIds) {
                            if (hasSuperseded && gov.snapshotSet.size > 0) {
                                const supList = [...gov.snapshotSet].sort((a, b) => b - a);
                                const collectedSup = [];
                                for (let i = 0; i < supList.length; i += 500) {
                                    const batch = supList.slice(i, i + 500);
                                    const ph = batch.map(() => '?').join(',');
                                    let supSql = `SELECT ${selectCols} FROM ide_agent_memory WHERE status = 'SUPERSEDED' AND id IN (${ph})`;
                                    const supParams = [...batch];
                                    if (hasProjCol) {
                                        supSql += ` AND (project = ? OR project IS NULL)`;
                                        supParams.push(targetProject);
                                    }
                                    if (normCategory) {
                                        supSql += ` AND category = ?`;
                                        supParams.push(normCategory);
                                    }
                                    collectedSup.push(...db.prepare(supSql).all(...supParams));
                                }
                                lexRows = collectedSup;
                            } else {
                                lexRows = [];
                            }
                        } else {
                            lexRows = searchMemoryFts(db, searchTerms, {
                                includeSuperseded: Boolean(hasSuperseded),
                                includeActiveBeforeId: (hasMoreActiveBeyondScan && Number.isFinite(minVecId)) ? minVecId : null,
                                category: normCategory,
                                project: targetProject,
                                selectCols,
                                limit: 300
                            });
                            if (Array.isArray(lexRows) && lexRows.length === 300) {
                                scanWasCappedOrFiltered = true;
                            }
                            if (!lexRows || (lexRows.length === 0 && hasSuperseded)) {
                                const matchExprs = [];
                                const matchParams = [];
                                const likeClauses = [];
                                const whereParams = [];
                                for (const term of searchTerms.slice(0, 12)) {
                                    const rootTerm = stemToken(term);
                                    const escaped = rootTerm.replace(/[\\%_]/g, '\\$&');
                                    const pat = `%${escaped}%`;
                                    const clause = `(LOWER(content) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(tags, '')) LIKE ? ESCAPE '\\')`;
                                    matchExprs.push(`(CASE WHEN ${clause} THEN 1 ELSE 0 END)`);
                                    matchParams.push(pat, pat);
                                    likeClauses.push(clause);
                                    whereParams.push(pat, pat);
                                }
                                const scopeClause = (!lexRows && hasMoreActiveBeyondScan)
                                    ? `(status = 'SUPERSEDED' OR (status = 'ACTIVE' AND id < ${Number.isFinite(minVecId) ? minVecId : 0}))`
                                    : `status = 'SUPERSEDED'`;
                                let lexSql = `
                                    SELECT ${selectCols}, (${matchExprs.join(' + ')}) AS _lex_hits
                                    FROM ide_agent_memory
                                    WHERE ${scopeClause}
                                `;
                                const sqlParams = [...matchParams];
                                if (hasProjCol) {
                                    lexSql += ` AND (project = ? OR project IS NULL)`;
                                    sqlParams.push(targetProject);
                                }
                                if (normCategory) {
                                    lexSql += ` AND category = ?`;
                                    sqlParams.push(normCategory);
                                }
                                sqlParams.push(...whereParams);
                                lexSql += ` AND (${likeClauses.join(' OR ')}) ORDER BY _lex_hits DESC, id DESC LIMIT 300`;
                                lexRows = db.prepare(lexSql).all(...sqlParams);
                                if (Array.isArray(lexRows) && lexRows.length === 300) {
                                    scanWasCappedOrFiltered = true;
                                }
                            }
                        }
                        for (const row of lexRows) {
                            rowCache.set(Number(row.id), row);
                            if (row.status === 'ACTIVE') {
                                if (!checkCandidateRowApproval(row)) continue;
                                const existing = candidateMap.get(Number(row.id));
                                if (!existing) candidateMap.set(Number(row.id), row);
                            } else if (row.status === 'SUPERSEDED') {
                                const { chain, terminalActiveRow } = buildMemoryLineageChain(db, row, rowCache, { project: targetProject });
                                if (terminalActiveRow && isRowProjectAllowed(terminalActiveRow) && (!normCategory || terminalActiveRow.category === normCategory)) {
                                    const existing = candidateMap.get(Number(terminalActiveRow.id));
                                    const mergedTarget = existing || terminalActiveRow;
                                    if (!checkCandidateRowApproval(mergedTarget)) continue;
                                    if (temporalMode) {
                                        mergedTarget._lineageChain = sanitizeLineageChain(chain);
                                    } else {
                                        mergedTarget._lineageChain = null;
                                    }
                                    candidateMap.set(Number(terminalActiveRow.id), mergedTarget);
                                } else if (!gov.active && temporalMode && checkCandidateRowApproval(row)) {
                                    row._lineageChain = sanitizeLineageChain(chain);
                                    candidateMap.set(Number(row.id), row);
                                }
                            }
                        }
                    }

                    // 3c. Stage 1B (v2.0): Two-Level Hierarchical Episode Rollups (O(E) panorama, deep pre-scan child rescue & directive pinning)
                    // Bypassed strictly when gov.active === true or category filter is active so governed/restricted retrieval stays scope-isolated (C5-04).
                    if (!gov.active && !normCategory) {
                        rollupSearchResult = searchEpisodeRollups(db, {
                            project: targetProject,
                            category: normCategory,
                            queryEmbedding: hasRealQueryEmbedding ? embeddingArray : null,
                            evalTerms,
                            evalStems,
                            isBroadQuery,
                            sequenceOrderMode,
                            generativeAdvisoryMode,
                            maxPanoramaTokens: activeHarnessCfg ? activeHarnessCfg.maxPanoramaTokens : 240,
                            readOnly: Boolean(gov.active)
                        });
                        if (rollupSearchResult.active) {
                            const rescueIds = [];
                            const rescueSeen = new Set();
                            for (const cid of [...rollupSearchResult.childMemoryIds, ...rollupSearchResult.directiveMemoryIds]) {
                                const numCid = Number(cid);
                                if (Number.isFinite(numCid) && !candidateMap.has(numCid) && !rescueSeen.has(numCid)) {
                                    rescueSeen.add(numCid);
                                    rescueIds.push(numCid);
                                }
                            }
                            if (rescueIds.length > 0) {
                                const placeholders = rescueIds.map(() => '?').join(',');
                                let rescueSql = `SELECT ${selectCols} FROM ide_agent_memory WHERE id IN (${placeholders}) AND status = 'ACTIVE'`;
                                const rescueParams = [...rescueIds];
                                if (hasProjCol) {
                                    rescueSql += ` AND (project = ? OR project IS NULL)`;
                                    rescueParams.push(targetProject);
                                }
                                if (normCategory) {
                                    rescueSql += ` AND category = ?`;
                                    rescueParams.push(normCategory);
                                }
                                for (const row of db.prepare(rescueSql).all(...rescueParams)) {
                                    const numId = Number(row.id);
                                    rowCache.set(numId, row);
                                    if (!checkCandidateRowApproval(row)) continue;
                                    candidateMap.set(numId, row);
                                }
                            }
                        }
                    }
                }

                allCandidateRows = [...candidateMap.values()].sort((a, b) => Number(a.id) - Number(b.id));
                const nowMs = Date.now();
                const isEpisodicStore = !isWildcard && allCandidateRows.length >= 20;

                // Extract contiguous 2-word and 3-word content phrases (and stemmed equivalents) from the query
                const queryPhrases = [];
                const queryStemPhrases = [];
                if (!isWildcard && evalTerms.length >= 2) {
                    const rawWords = lowerQuery.split(/[^a-z0-9_.-]+/).filter(w => w.length >= 3 && !STOP_WORDS.has(w) && !META_QUERY_WORDS.has(w));
                    const rawStemWords = rawWords.map(stemToken);
                    for (let k = 0; k + 1 < rawWords.length; k++) {
                        queryPhrases.push(`${rawWords[k]} ${rawWords[k + 1]}`);
                        queryStemPhrases.push(`${rawStemWords[k]} ${rawStemWords[k + 1]}`);
                        if (k + 2 < rawWords.length) {
                            queryPhrases.push(`${rawWords[k]} ${rawWords[k + 1]} ${rawWords[k + 2]}`);
                            queryStemPhrases.push(`${rawStemWords[k]} ${rawStemWords[k + 1]} ${rawStemWords[k + 2]}`);
                        }
                    }
                }

                let featCache = dbRowFeatureCache.get(db);
                if (!featCache) {
                    featCache = new Map();
                    dbRowFeatureCache.set(db, featCache);
                }

                const sessionCounters = new Map();
                const sessionOpenerPosById = new Map();
                const sessionTrueStartId = new Map();
                if (!isWildcard) {
                    try {
                        if (!gov.active && rollupSearchResult?.active) {
                            const openerRollups = db.prepare(`
                                SELECT session_id, start_memory_id, child_ids_json
                                FROM ide_episode_rollups
                                WHERE session_id IS NOT NULL AND window_index = 0
                            `).all();
                            for (const orow of openerRollups) {
                                const sid = Number(orow.session_id);
                                const startId = Number(orow.start_memory_id);
                                if (Number.isFinite(sid) && Number.isFinite(startId)) {
                                    if (!sessionTrueStartId.has(sid) || startId < sessionTrueStartId.get(sid)) {
                                        sessionTrueStartId.set(sid, startId);
                                    }
                                    try {
                                        const cids = JSON.parse(orow.child_ids_json || '[]');
                                        if (Array.isArray(cids)) {
                                            for (let pos = 0; pos < Math.min(3, cids.length); pos++) {
                                                const cid = Number(cids[pos]);
                                                if (Number.isFinite(cid)) sessionOpenerPosById.set(cid, pos);
                                            }
                                        }
                                    } catch {}
                                }
                            }
                        } else if (gov.active) {
                            const perSessSeen = new Map();
                            for (const lr of allCandidateRows) {
                                const sid = parseSessionId(lr.content, null) ?? parseSessionId(lr.tags, null);
                                if (sid !== null) {
                                    const pos = perSessSeen.get(sid) || 0;
                                    if (pos === 0) sessionTrueStartId.set(sid, Number(lr.id));
                                    if (pos <= 2) sessionOpenerPosById.set(Number(lr.id), pos);
                                    perSessSeen.set(sid, pos + 1);
                                }
                            }
                        } else {
                            const lightRows = hasProjCol
                                ? db.prepare(`
                                    SELECT id, content, tags
                                    FROM ide_agent_memory
                                    WHERE status = 'ACTIVE' AND (project = ? OR project IS NULL)
                                    ORDER BY id ASC
                                    LIMIT 5000
                                `).all(targetProject)
                                : db.prepare(`
                                    SELECT id, content, tags
                                    FROM ide_agent_memory
                                    WHERE status = 'ACTIVE'
                                    ORDER BY id ASC
                                    LIMIT 5000
                                `).all();
                            const perSessSeen = new Map();
                            for (const lr of lightRows) {
                                const sid = parseSessionId(lr.content, null) ?? parseSessionId(lr.tags, null);
                                if (sid !== null) {
                                    const pos = perSessSeen.get(sid) || 0;
                                    if (pos === 0) sessionTrueStartId.set(sid, Number(lr.id));
                                    if (pos <= 2) sessionOpenerPosById.set(Number(lr.id), pos);
                                    perSessSeen.set(sid, pos + 1);
                                }
                            }
                        }
                    } catch {}
                }
                const dfMap = new Map();

                const populateRowFeatures = (r) => {
                    let lineage = temporalMode ? (r._lineageChain || null) : null;
                    if (temporalMode) {
                        if (!lineage && (r.supersedes_id || r.superseded_by)) {
                            lineage = sanitizeLineageChain(buildMemoryLineageChain(db, r, rowCache, { project: targetProject }).chain);
                            r._lineageChain = lineage;
                        } else if (lineage && (gov.active || normCategory)) {
                            lineage = sanitizeLineageChain(lineage);
                            r._lineageChain = lineage;
                        }
                    } else {
                        r._lineageChain = null;
                    }
                    r._lineageText = (temporalMode && lineage && lineage.length > 1)
                        ? lineage.map(step => step.content).join(' ')
                        : '';

                    const cacheKey = `${r.id}:${r.category || ''}:${r.updated_at || ''}:${fnv1a32(`${r.content || ''}|${r.tags || ''}|${r._lineageText || ''}`)}`;
                    let cachedFeat = featCache.get(cacheKey);
                    if (!cachedFeat) {
                        const lowerContent = (r.content || '').toLowerCase();
                        const lowerTags = r.tags ? String(r.tags).toLowerCase() : '';
                        const lowerLineage = r._lineageText.toLowerCase();
                        const combinedText = `${lowerContent} ${lowerTags} ${lowerLineage}`;
                        const rowStems = new Set(
                            combinedText.split(/[^a-z0-9_]+/).filter(w => w.length >= 2).map(stemToken)
                        );
                        const parsedDialogue = extractDialogueTurns(lowerContent);
                        const hasDialogueTurn = parsedDialogue.hasDialogue;
                        const userRaw = hasDialogueTurn ? parsedDialogue.userText : lowerContent;
                        const userStemsArr = userRaw.split(/[^a-z0-9_]+/).filter(w => w.length >= 2).map(stemToken);
                        const userStems = new Set(userStemsArr);
                        const userStemSeq = userStemsArr.join(' ');
                        const isStandingDirective = r.category === 'invariant' || (hasDialogueTurn && DIRECTIVE_REGEX.test(userRaw));
                        const hasStateTransition = hasDialogueTurn
                            ? STATE_TRANSITION_REGEX.test(userRaw)
                            : STATE_TRANSITION_REGEX.test(lowerContent);
                        const sessionId = parseSessionId(r.content, null) ?? parseSessionId(r.tags, null);
                        cachedFeat = {
                            lowerContent,
                            lowerTags,
                            lowerLineage,
                            combinedText,
                            rowStems,
                            userStems,
                            userStemSeq,
                            userRaw,
                            hasDialogueTurn,
                            isStandingDirective,
                            hasStateTransition,
                            sessionId
                        };
                        if (featCache.size >= MAX_FEAT_CACHE_ENTRIES) {
                            const oldestKey = featCache.keys().next().value;
                            if (oldestKey !== undefined) featCache.delete(oldestKey);
                        }
                        featCache.set(cacheKey, cachedFeat);
                    }

                    r._stems = cachedFeat.rowStems;
                    r._userStems = cachedFeat.userStems;
                    r._userStemSeq = cachedFeat.userStemSeq;
                    r._userRaw = cachedFeat.userRaw;
                    r._hasDialogueTurn = cachedFeat.hasDialogueTurn;
                    r._lowerContent = cachedFeat.lowerContent;
                    r._lowerTags = cachedFeat.lowerTags;
                    r._combinedText = cachedFeat.combinedText;
                    r._isStandingDirective = cachedFeat.isStandingDirective;
                    r._hasStateTransition = Boolean(cachedFeat.hasStateTransition);
                    r._sessionId = cachedFeat.sessionId;
                    if (r._sessionId !== null) {
                        const numId = Number(r.id);
                        const sPos = sessionCounters.get(r._sessionId) || 0;
                        if (sessionOpenerPosById.has(numId)) {
                            r._sessionPos = sessionOpenerPosById.get(numId);
                            sessionCounters.set(r._sessionId, Math.max(sPos, r._sessionPos + 1));
                        } else if (sessionTrueStartId.has(r._sessionId)) {
                            const idOffset = Math.max(0, numId - sessionTrueStartId.get(r._sessionId));
                            r._sessionPos = Math.max(3, sPos, idOffset);
                            sessionCounters.set(r._sessionId, sPos + 1);
                        } else {
                            r._sessionPos = sPos;
                            sessionCounters.set(r._sessionId, sPos + 1);
                        }
                    } else {
                        r._sessionPos = 999;
                    }

                    for (const s of evalStems) {
                        if (cachedFeat.rowStems.has(s) || hasBoundaryMatch(cachedFeat.combinedText, s)) {
                            dfMap.set(s, (dfMap.get(s) || 0) + 1);
                        }
                    }
                };

                // Precompute stemmed token sets and corpus IDF weights across candidateMap
                for (const r of allCandidateRows) {
                    populateRowFeatures(r);
                }

                let totalQueryIdf = 0;
                const idfWeights = new Map();
                const corpusN = Math.max(1, allCandidateRows.length);
                for (const s of evalStems) {
                    const w = Math.log(1 + corpusN / (1 + (dfMap.get(s) || 0)));
                    idfWeights.set(s, w);
                    totalQueryIdf += w;
                }

                const directivePinSet = rollupSearchResult?.active
                    ? new Set(rollupSearchResult.directiveMemoryIds.map(Number))
                    : null;
                isPureDialogueTranscript = !isWildcard
                    && allCandidateRows.length >= 30
                    && allCandidateRows.every(r => r._hasDialogueTurn);
                const skipStatePacked = include_state && Boolean(stateHeader) && !isPureDialogueTranscript && (isWildcard || allCandidateRows.length < 30);
                const rawScoredMemoryItems = [];

                const scoreCandidateRow = (r, rowIdx, totalRows) => {
                    const lineage = r._lineageChain || null;
                    const lineageText = r._lineageText || '';

                    let score = 0;
                    let semanticScore = 0;
                    let rawSemanticScore = 0;
                    let idfOverlap = 0;
                    let userOverlap = 0;
                    let unclampedScore = 0;
                    let isEntityOnlyIsotropicNeighbor = false;

                    if (isWildcard) {
                        score = 0.85;
                        unclampedScore = 0.85;
                        rawSemanticScore = 0;
                    } else {
                        if (hasRealQueryEmbedding) {
                            const rowsToScore = [r];
                            if (lineage && lineage.length > 1) {
                                for (const step of lineage) {
                                    const cachedStepRow = rowCache.get(Number(step.id));
                                    if (cachedStepRow && cachedStepRow !== r) rowsToScore.push(cachedStepRow);
                                }
                            }
                            for (const scoreRow of rowsToScore) {
                                if (scoreRow.embedding || scoreRow.embedding_blob) {
                                    const vec = getParsedEmbedding(scoreRow.embedding, scoreRow.embedding_blob);
                                    if (isRealNonConstantVec(vec, embeddingArray.length)) {
                                        const rawCos = cosineSimilarity(embeddingArray, vec);
                                        if (rawCos > rawSemanticScore) rawSemanticScore = rawCos;
                                        const sim = calibrateQuerySimilarity(rawCos, { queryVec: embeddingArray });
                                        if (sim > semanticScore) semanticScore = sim;
                                    }
                                }
                            }
                        }

                        const lowerContent = r._lowerContent;
                        const lowerTags = r._lowerTags;
                        const combinedHaystack = r._combinedText;
                        const rowStems = r._stems;
                        const userStems = r._userStems;

                        const matchesTerm = (term, stem) =>
                            rowStems.has(stem) || hasBoundaryMatch(combinedHaystack, term);

                        let directMatches = evalTerms.filter((t, idx) =>
                            rowStems.has(evalTermStems[idx]) || hasBoundaryMatch(lowerContent, t) || hasBoundaryMatch(lowerTags, t)
                        ).length;
                        if (temporalMode && lineage && lineage.length > 1) {
                            for (const step of lineage) {
                                const stepLower = String(step.content || '').toLowerCase();
                                const stepMatches = evalTerms.filter((t, idx) =>
                                    hasBoundaryMatch(stepLower, t) || (evalTermStems[idx] && hasBoundaryMatch(stepLower, evalTermStems[idx]))
                                ).length;
                                if (stepMatches > directMatches) directMatches = stepMatches;
                            }
                        }
                        const totalMatches = evalTerms.filter((t, idx) => matchesTerm(t, evalTermStems[idx])).length;
                        const matchedDistinctiveStemSet = new Set();
                        const matchedUserDistinctiveStemSet = new Set();
                        for (let idx = 0; idx < distinctiveTerms.length; idx++) {
                            const t = distinctiveTerms[idx];
                            const st = distinctiveTermStems[idx];
                            if (st && matchesTerm(t, st)) {
                                matchedDistinctiveStemSet.add(st);
                            }
                            if (st && ((userStems && userStems.has(st)) || (r._userRaw && hasBoundaryMatch(r._userRaw, t)))) {
                                matchedUserDistinctiveStemSet.add(st);
                            }
                        }
                        const distinctiveMatches = matchedDistinctiveStemSet.size;
                        const userDistinctiveMatches = matchedUserDistinctiveStemSet.size;

                        let matchedIdf = 0;
                        let matchedUserIdf = 0;
                        for (const s of evalStems) {
                            const w = idfWeights.get(s) || 0;
                            if (rowStems.has(s) || hasBoundaryMatch(combinedHaystack, s)) {
                                matchedIdf += w;
                            }
                            if (userStems && userStems.has(s)) {
                                matchedUserIdf += w;
                            }
                        }
                        const fullOverlap = totalQueryIdf > 0 ? matchedIdf / totalQueryIdf : 0;
                        userOverlap = totalQueryIdf > 0 ? matchedUserIdf / totalQueryIdf : 0;
                        idfOverlap = (isEpisodicStore && r._hasDialogueTurn)
                            ? (0.68 * userOverlap + 0.32 * fullOverlap)
                            : fullOverlap;

                        // Pillar 3 Part A (v2.0): Guard isotropic entity-only neighbor floor when raw cosine < 0.48
                        isEntityOnlyIsotropicNeighbor = Boolean(
                            hasRealQueryEmbedding &&
                            r._hasDialogueTurn &&
                            !isBroadQuery &&
                            !sequenceOrderMode &&
                            !generativeAdvisoryMode &&
                            rawSemanticScore < 0.48 &&
                            (
                                (distinctiveStems.length >= 3 && userDistinctiveMatches <= 1 && distinctiveMatches <= 1) ||
                                (distinctiveStems.length === 2 && userDistinctiveMatches === 0 && distinctiveMatches === 0 && rawSemanticScore < 0.44)
                            )
                        );
                        const effectiveDialogueSemanticFloor = isEntityOnlyIsotropicNeighbor
                            ? semanticScore * (0.64 + 0.16 * (userDistinctiveMatches / Math.max(1, distinctiveStems.length)))
                            : semanticScore;

                        const exactSubstringHaystack = r._hasDialogueTurn ? (r._userRaw || '') : lowerContent;
                        const allowExactSubstringFloor = evalTerms.length >= 1 && lowerQuery.length >= 3;
                        if (allowExactSubstringFloor && hasBoundaryMatch(exactSubstringHaystack, lowerQuery)) {
                            score = Math.max(semanticScore, 0.92);
                        } else if (totalMatches > 0 && evalTerms.length > 0) {
                            const directOverlap = directMatches / evalTerms.length;
                            const totalOverlap = totalMatches / evalTerms.length;
                            const blendedOverlap = Math.max(0.65 * directOverlap + 0.35 * totalOverlap, idfOverlap);

                            // Guard against single-word coincidence on unrecorded topics (Abstention precision)
                            if (distinctiveStems.length > 0 && distinctiveMatches === 0 && semanticScore < 0.68) {
                                score = Math.min(0.35, semanticScore * 0.5);
                            } else if (distinctiveStems.length >= 4 && distinctiveMatches === 1 && semanticScore < 0.66) {
                                score = Math.min(0.38, semanticScore * 0.55);
                            } else if (evalTerms.length >= 4 && totalMatches === 1 && totalOverlap < 0.25 && semanticScore < 0.66) {
                                score = Math.min(0.38, semanticScore * 0.55);
                            } else {
                                const baseSem = isEntityOnlyIsotropicNeighbor ? effectiveDialogueSemanticFloor : semanticScore;
                                const lexicalScore = 0.50 + blendedOverlap * 0.42;
                                const hybridScore = baseSem > 0
                                    ? baseSem * 0.48 + idfOverlap * 0.52 + 0.16 * Math.min(baseSem, idfOverlap)
                                    : lexicalScore;
                                unclampedScore = isEntityOnlyIsotropicNeighbor
                                    ? Math.max(baseSem, hybridScore)
                                    : Math.max(baseSem, lexicalScore, hybridScore);
                                score = Math.min(0.99, unclampedScore);
                            }
                        } else {
                            // Zero lexical term overlap: require strong genuine semantic similarity (>= 0.68) on atomic rules,
                            // or apply calibrated dialogue floor (damped on low-raw-cosine multi-term unattested neighbors)
                            score = r._hasDialogueTurn
                                ? effectiveDialogueSemanticFloor
                                : (semanticScore >= 0.68 ? semanticScore : semanticScore * 0.45);
                        }

                        if (r._hasDialogueTurn && effectiveDialogueSemanticFloor > score) {
                            score = effectiveDialogueSemanticFloor;
                        }
                        if (score > unclampedScore) {
                            unclampedScore = score;
                        }

                        // Pillar 1 (v2.0): Bounded parent-episode rollup boost & deep directive pinning
                        if (rollupSearchResult?.active) {
                            const parentEpScore = rollupSearchResult.parentScoreByMemoryId.get(Number(r.id)) || 0;
                            if (
                                parentEpScore >= 0.48 &&
                                score > 0.36 &&
                                !isEntityOnlyIsotropicNeighbor &&
                                (isBroadQuery || sequenceOrderMode || idfOverlap >= 0.15 || semanticScore >= 0.56)
                            ) {
                                const epBoost = (isBroadQuery || sequenceOrderMode)
                                    ? Math.min(0.05, 0.05 * parentEpScore)
                                    : Math.min(0.02, 0.024 * parentEpScore);
                                unclampedScore += epBoost;
                                score = Math.min(0.99, score + epBoost);
                            }
                            if (generativeAdvisoryMode && directivePinSet?.has(Number(r.id)) && r._isStandingDirective && (semanticScore >= 0.34 || idfOverlap >= 0.15)) {
                                const pinFloor = Math.max(semanticScore + 0.24, 0.68);
                                score = Math.max(score, pinFloor);
                                unclampedScore = Math.max(unclampedScore, pinFloor);
                            }
                        }

                        // Exact and stem-normalized multi-word query phrase match boost
                        if (queryPhrases.length > 0 && score > 0.42) {
                            const phraseHits = queryPhrases.filter(p => lowerContent.includes(p)).length;
                            const stemPhraseHits = r._userStemSeq
                                ? queryStemPhrases.filter(sp => r._userStemSeq.includes(sp)).length
                                : 0;
                            const bestPhraseHits = Math.max(phraseHits, stemPhraseHits);
                            if (bestPhraseHits > 0) {
                                const phraseBoost = Math.min(0.12, bestPhraseHits * 0.05);
                                unclampedScore += phraseBoost;
                                score = Math.min(0.99, score + phraseBoost);
                            }
                        }

                        // Boost explicit user state transitions and chronological progression on Knowledge Update queries
                        if (!isBroadQuery && !sequenceOrderMode && score > 0.46) {
                            if (knowledgeUpdateMode) {
                                if (r._hasStateTransition && (idfOverlap >= 0.16 || userOverlap >= 0.16 || semanticScore >= 0.56)) {
                                    unclampedScore += 0.07;
                                    score = Math.min(0.99, score + 0.07);
                                }
                                if ((idfOverlap >= 0.20 || semanticScore >= 0.58) && totalRows > 1) {
                                    const progBoost = 0.035 * (Math.max(0, rowIdx) / (totalRows - 1));
                                    unclampedScore += progBoost;
                                    score = Math.min(0.99, score + progBoost);
                                }
                            } else if (r._hasStateTransition && (userOverlap >= 0.24 || (idfOverlap >= 0.24 && semanticScore >= 0.58))) {
                                unclampedScore += 0.04;
                                score = Math.min(0.99, score + 0.04);
                            }
                        }

                        // Boost standing invariants/preferences when semantic embeddings are active on non-temporal or generative/advisory queries
                        if (hasRealQueryEmbedding && !isBroadQuery && (!temporalMode || generativeAdvisoryMode) && r._isStandingDirective) {
                            if ((r.category === 'invariant' || r._isStandingDirective) && score > 0.42) {
                                const invBoost = (allCandidateRows.length < 30 || idfOverlap >= 0.25 || semanticScore >= 0.66) ? 0.14 : 0.06;
                                unclampedScore += invBoost;
                                score = Math.min(0.98, score + invBoost);
                            }
                            if (isEpisodicStore && r._hasDialogueTurn && semanticScore >= 0.38) {
                                const dirFloor = Math.max(semanticScore + 0.22, 0.66);
                                score = Math.max(score, dirFloor);
                                unclampedScore = Math.max(unclampedScore, dirFloor);
                            }
                        }

                        // Boost session-opening turns (pos <= 2) which anchor persona, context, and session transitions
                        if (r._hasDialogueTurn && r._sessionPos <= 2 && score > 0.30 && !isEntityOnlyIsotropicNeighbor) {
                            const openerBoost = isBroadQuery
                                ? (r._sessionPos === 0 ? 0.14 : 0.11)
                                : 0.06;
                            unclampedScore += openerBoost;
                            score = Math.min(0.99, score + openerBoost);
                        }

                        // Boost items with multi-step lineage on explicit temporal/ordering queries
                        if (temporalMode && lineage && lineage.length > 1 && score > 0.45) {
                            unclampedScore += 0.06;
                            score = Math.min(0.99, score + 0.06);
                        }

                        // Gentle temporal recency factor (up to +0.02 for fresh records; state-transition updates allow +0.005 tie-break headroom)
                        const maxCeiling = (knowledgeUpdateMode && r._hasStateTransition) ? 1.0 : 0.995;
                        if (score > 0.4 && r.created_at && !isEntityOnlyIsotropicNeighbor) {
                            const ageDays = Math.max(0, (nowMs - new Date(r.created_at).getTime()) / 86_400_000);
                            if (Number.isFinite(ageDays)) {
                                const recencyBoost = 0.02 * Math.exp(-DECAY_RATE * ageDays);
                                unclampedScore += recencyBoost;
                                score = Math.min(maxCeiling, score + recencyBoost);
                            }
                        } else if (score > maxCeiling) {
                            score = maxCeiling;
                        }
                    }

                    const statusBadge = r.status && r.status !== 'ACTIVE' ? ` [${r.status}]` : '';
                    return {
                        type: 'memory',
                        id: r.id,
                        category: r.category,
                        status: r.status || 'ACTIVE',
                        title: `Memory #${r.id} (${r.category})${statusBadge}`,
                        content: r.content,
                        tags: r.tags || null,
                        provenance: r.provenance || null,
                        lineage: lineage && lineage.length > 1 ? lineage : null,
                        lineageText,
                        created_at: r.created_at || null,
                        rawScore: score,
                        score,
                        _unclampedScore: unclampedScore,
                        semanticScore,
                        rawSemanticScore,
                        idfOverlap,
                        userOverlap,
                        _isEntityOnlyIsotropicNeighbor: isEntityOnlyIsotropicNeighbor,
                        _stems: r._stems,
                        _userStems: r._userStems,
                        _userRaw: r._userRaw,
                        _hasDialogueTurn: r._hasDialogueTurn,
                        _isStandingDirective: r._isStandingDirective,
                        _hasStateTransition: r._hasStateTransition,
                        _sessionId: r._sessionId,
                        _sessionPos: r._sessionPos,
                        _isBroad: isBroadQuery,
                        _temporalMode: temporalMode,
                        _sequenceOrderMode: sequenceOrderMode,
                        _generativeAdvisoryMode: generativeAdvisoryMode
                    };
                };

                for (let rowIdx = 0; rowIdx < allCandidateRows.length; rowIdx++) {
                    const scoredItem = scoreCandidateRow(allCandidateRows[rowIdx], rowIdx, corpusN);
                    if (scoredItem) rawScoredMemoryItems.push(scoredItem);
                }

                // RM3 / Rocchio Pseudo-Relevance Feedback (PRF) over top first-pass episodic turns:
                // Discovers conversation-specific entity/synonym stems (e.g. "stephen", "michael", "2fa") that co-occur
                // across >= 2 of the top-8 first-pass turns and applies a bounded second-pass relevance boost.
                if (isEpisodicStore && rawScoredMemoryItems.length >= 20 && evalStems.length > 0) {
                    const evalStemSet = new Set(evalStems);
                    const topSeeds = [...rawScoredMemoryItems]
                        .sort((a, b) => (b._unclampedScore - a._unclampedScore) || (b.rawScore - a.rawScore))
                        .slice(0, 8)
                        .filter(x => x.rawScore >= 0.52);

                    if (topSeeds.length >= 2) {
                        const seedFreq = new Map();
                        for (const seed of topSeeds) {
                            const stems = seed._userStems || seed._stems;
                            if (!stems) continue;
                            for (const st of stems) {
                                if (st.length < 3 || evalStemSet.has(st) || STOP_WORDS.has(st) || TEMPORAL_CUE_WORDS.has(st) || GENERIC_INFRA_WORDS.has(st) || META_QUERY_WORDS.has(st)) {
                                    continue;
                                }
                                seedFreq.set(st, (seedFreq.get(st) || 0) + 1);
                            }
                        }

                        const prfCandidates = [];
                        for (const [st, sCount] of seedFreq.entries()) {
                            if (sCount < 2) continue;
                            let docFreq = 0;
                            for (const r of allCandidateRows) {
                                if (r._stems && r._stems.has(st)) docFreq++;
                            }
                            if (docFreq > corpusN * 0.50) continue;
                            const idf = Math.log(1 + corpusN / (1 + docFreq));
                            prfCandidates.push({ stem: st, weight: sCount * idf });
                        }

                        prfCandidates.sort((a, b) => b.weight - a.weight);
                        const topPrf = prfCandidates.slice(0, 6);
                        const totalPrfWeight = topPrf.reduce((acc, x) => acc + x.weight, 0);

                        if (totalPrfWeight > 0) {
                            for (const item of rawScoredMemoryItems) {
                                if (item.rawScore < 0.46 || item._isEntityOnlyIsotropicNeighbor) continue;
                                let matchedPrf = 0;
                                for (const { stem, weight } of topPrf) {
                                    if ((item._userStems && item._userStems.has(stem)) || (item._stems && item._stems.has(stem))) {
                                        matchedPrf += weight;
                                    }
                                }
                                if (matchedPrf > 0) {
                                    const prfOverlap = matchedPrf / totalPrfWeight;
                                    const itemCeiling = (knowledgeUpdateMode && item._hasStateTransition) ? 1.0 : 0.995;
                                    item._unclampedScore += 0.14 * prfOverlap;
                                    item.score = Math.min(itemCeiling, item.score + 0.14 * prfOverlap);
                                }
                            }
                        }
                    }
                }

                // Pillar 4A (INV-V2-09 / FERN arXiv:2611.14477): Zero-LLM Calibrated Multi-Arm Feature Fusion
                if (calibratedFusionEnabled && !isWildcard && rawScoredMemoryItems.length >= 2) {
                    calibrateMultiArmFusion(rawScoredMemoryItems, {
                        evalStems,
                        distinctiveStems,
                        hasRealQueryEmbedding,
                        knowledgeUpdateMode,
                        isBroadQuery,
                        harnessConfig: activeHarnessCfg
                    });
                }

                // Pillar 4C (Opt-In / Memanto arXiv:2611.28231): Zero-LLM Information-Theoretic Relevance Re-Ranker
                if (infoRerankEnabled && !isWildcard && rawScoredMemoryItems.length >= 2) {
                    calibrateInformationTheoreticRelevance(rawQuery, rawScoredMemoryItems, {
                        corpusRows: allCandidateRows,
                        infoWeight: info_rerank_weight ?? process.env.KRUSCH_INFO_RERANK_WEIGHT,
                        hasRealQueryEmbedding,
                        knowledgeUpdateMode
                    });
                }

                // Stage 2 (v2.0): Gated 2-Hop Multi-Session Bridge Expansion (FTS5 + Gram-Schmidt residual vector, 0 network RPCs)
                let bridgeExpansion = null;
                const newlyAddedBridgeIds = new Set();
                const deferredBridgeRows = [];
                if (isEpisodicStore && !isWildcard) {
                    bridgeExpansion = expandMultiHopBridges(db, {
                        rawQuery,
                        queryEmbedding: embeddingArray,
                        hasRealQueryEmbedding,
                        distinctiveTerms,
                        distinctiveStems,
                        hop1Items: rawScoredMemoryItems,
                        candidateMap,
                        allCandidateRows,
                        normCategory,
                        project: targetProject,
                        isRowEligible: gov.active ? checkCandidateRowApproval : null,
                        selectCols
                    });
                    if (bridgeExpansion.triggered && bridgeExpansion.rescuedRows.length > 0) {
                        for (const rescuedRow of bridgeExpansion.rescuedRows) {
                            const numId = Number(rescuedRow.id);
                            if (!checkCandidateRowApproval(rescuedRow)) {
                                bridgeExpansion.bridgeBoostById.delete(numId);
                                continue;
                            }
                            if (!candidateMap.has(numId)) {
                                deferredBridgeRows.push(rescuedRow);
                                newlyAddedBridgeIds.add(numId);
                            }
                        }
                    }
                }

                // In-session Episode Kernel Smoothing for multi-turn episodic stores with explicit session tags
                // Runs strictly on Hop-1 rawScores BEFORE merging/boosting Hop-2 bridge candidates (S6B-08)
                if (isEpisodicStore && rawScoredMemoryItems.length >= 20) {
                    const radius = isBroadQuery ? 8 : 2;
                    const CONTINUATION_CUE = /^(?:thanks|thank\s+you|sounds\s+good|got\s+it|yeah|yes|no,\s*i\s*think|sure|hmm|that\s+(?:plan|sounds|makes)|these\s+exercises|okay|ok\b|great|perfect|i\s+see|makes\s+sense|no\s+further)/i;
                    for (let i = 0; i < rawScoredMemoryItems.length; i++) {
                        const curr = rawScoredMemoryItems[i];
                        if (curr._sessionId === null) continue;
                        const isContinuationTurn = Boolean(curr._userRaw && CONTINUATION_CUE.test(curr._userRaw.trim()));
                        let neighborMax = 0;
                        let forwardAnchorMax = 0;
                        let neighborSum = 0;
                        let neighborCount = 0;
                        for (let d = -radius; d <= radius; d++) {
                            if (d === 0) continue;
                            const j = i + d;
                            if (
                                j >= 0 &&
                                j < rawScoredMemoryItems.length &&
                                rawScoredMemoryItems[j]._sessionId === curr._sessionId &&
                                Math.abs(Number(rawScoredMemoryItems[j].id) - Number(curr.id)) <= radius + 2
                            ) {
                                const dist = Math.abs(d);
                                const decay = Math.max(0.68, 0.94 - dist * 0.035);
                                const candRaw = rawScoredMemoryItems[j].rawScore;
                                if (candRaw * decay > neighborMax) neighborMax = candRaw * decay;
                                if (d < 0 && dist <= 2 && candRaw >= 0.62 && isContinuationTurn) {
                                    const contScore = candRaw * (dist === 1 ? 0.91 : 0.87);
                                    if (contScore > forwardAnchorMax) forwardAnchorMax = contScore;
                                }
                                neighborSum += candRaw;
                                neighborCount++;
                            }
                        }
                        const localAvg = neighborCount > 0 ? neighborSum / neighborCount : 0;
                        curr.score = Math.max(
                            curr.score,
                            curr.rawScore,
                            forwardAnchorMax,
                            0.50 * curr.rawScore + 0.50 * neighborMax,
                            0.58 * curr.rawScore + 0.42 * localAvg
                        );
                    }
                }

                // Merge deferred Hop-2 rescued bridge rows AFTER Hop-1 smoothing completes
                if (deferredBridgeRows.length > 0) {
                    for (const rescuedRow of deferredBridgeRows) {
                        const numId = Number(rescuedRow.id);
                        rowCache.set(numId, rescuedRow);
                        candidateMap.set(numId, rescuedRow);
                        populateRowFeatures(rescuedRow);
                        allCandidateRows.push(rescuedRow);
                    }
                    allCandidateRows.sort((a, b) => Number(a.id) - Number(b.id));
                    for (const addedRow of deferredBridgeRows) {
                        const scoredAdded = scoreCandidateRow(addedRow, allCandidateRows.indexOf(addedRow), allCandidateRows.length);
                        if (scoredAdded) rawScoredMemoryItems.push(scoredAdded);
                    }
                    rawScoredMemoryItems.sort((a, b) => Number(a.id) - Number(b.id));
                }

                // Apply calibrated post-smoothing Hop-2 bridge scores with rank ceilings so Hop-1 R@10/R@20 stay intact
                if (bridgeExpansion?.triggered && bridgeExpansion.bridgeBoostById.size > 0) {
                    const sortedPreBridgeScores = rawScoredMemoryItems
                        .map(x => x.score)
                        .sort((a, b) => b - a);
                    const facetRankCeiling = sortedPreBridgeScores.length >= 12
                        ? Math.max(0.52, sortedPreBridgeScores[11] - 0.002)
                        : 0.78;
                    const specRankCeiling = sortedPreBridgeScores.length >= 22
                        ? Math.max(0.42, sortedPreBridgeScores[21] - 0.002)
                        : 0.68;
                    const uncoveredBridgeStemSet = new Set(bridgeExpansion.uncoveredStems || []);
                    const hasMultiSessionCue = /\b(across|both|combined|total|together|compare|compared|difference\s+between|all\s+(?:the|my|our)|each\s+session|how\s+many)\b/i.test(rawQuery);

                    const matchedBridgeItems = rawScoredMemoryItems
                        .filter(it => bridgeExpansion.bridgeBoostById.has(Number(it.id)))
                        .sort((a, b) => (
                            (bridgeExpansion.bridgeBoostById.get(Number(b.id))?.bridgeScore || 0) -
                            (bridgeExpansion.bridgeBoostById.get(Number(a.id))?.bridgeScore || 0)
                        ));

                    let speculativeTagged = 0;
                    for (const item of matchedBridgeItems) {
                        const bInfo = bridgeExpansion.bridgeBoostById.get(Number(item.id));
                        if (!bInfo) continue;
                        const itemCeiling = (knowledgeUpdateMode && item._hasStateTransition) ? 1.0 : 0.995;
                        const coversMissingFacet = (bInfo.matchedBridgeStems || []).some(st => uncoveredBridgeStemSet.has(st));
                        const isNewlyRescued = newlyAddedBridgeIds.has(Number(item.id));

                        if (coversMissingFacet || hasMultiSessionCue || isNewlyRescued) {
                            item._isBridgeHop = true;
                            item._bridgeScore = bInfo.bridgeScore;
                            const targetBridge = Math.min(
                                itemCeiling,
                                facetRankCeiling,
                                Math.max(item.score + Math.min(0.08, bInfo.bonus * 0.55), bInfo.bridgeScore * 0.84)
                            );
                            if (targetBridge > item.score) {
                                item.score = targetBridge;
                                item._unclampedScore = Math.max(item._unclampedScore, targetBridge);
                            }
                        } else if (speculativeTagged < 3 && bInfo.bridgeScore >= 0.68) {
                            speculativeTagged++;
                            item._isBridgeHop = true;
                            item._bridgeScore = bInfo.bridgeScore;
                            const targetSpec = Math.min(
                                itemCeiling,
                                specRankCeiling,
                                Math.max(item.score, bInfo.bridgeScore * 0.62)
                            );
                            if (targetSpec > item.score) {
                                item.score = targetSpec;
                                item._unclampedScore = Math.max(item._unclampedScore, targetSpec);
                            }
                        }
                    }
                }

                // Pillar 4B (INV-V2-09 / SkinMind arXiv:2611.08935): Uncertainty-Gated Multi-Granularity Relational Graph Probe
                if (calibratedFusionEnabled && !isWildcard && rawScoredMemoryItems.length >= 1) {
                    const relProbe = probeRelationalMemoryGraph(db, {
                        rawQuery,
                        queryEmbedding: embeddingArray,
                        hasRealQueryEmbedding,
                        distinctiveTerms,
                        distinctiveStems,
                        evalStems,
                        hop1Items: rawScoredMemoryItems,
                        candidateMap,
                        allCandidateRows,
                        normCategory,
                        project: targetProject,
                        selectCols
                    });
                    if (relProbe.triggered) {
                        if (relProbe.rescuedRows.length > 0) {
                            const newlyProbedRows = [];
                            for (const rescuedRow of relProbe.rescuedRows) {
                                const numId = Number(rescuedRow.id);
                                if (!isRowProjectAllowed(rescuedRow) || !checkCandidateRowApproval(rescuedRow)) {
                                    relProbe.relationalBoostById.delete(numId);
                                    continue;
                                }
                                if (!candidateMap.has(numId)) {
                                    rowCache.set(numId, rescuedRow);
                                    candidateMap.set(numId, rescuedRow);
                                    populateRowFeatures(rescuedRow);
                                    allCandidateRows.push(rescuedRow);
                                    newlyProbedRows.push(rescuedRow);
                                }
                            }
                            if (newlyProbedRows.length > 0) {
                                allCandidateRows.sort((a, b) => Number(a.id) - Number(b.id));
                                for (const addedRow of newlyProbedRows) {
                                    const scoredAdded = scoreCandidateRow(
                                        addedRow,
                                        allCandidateRows.indexOf(addedRow),
                                        allCandidateRows.length
                                    );
                                    if (scoredAdded) rawScoredMemoryItems.push(scoredAdded);
                                }
                                rawScoredMemoryItems.sort((a, b) => Number(a.id) - Number(b.id));
                            }
                        }

                        const top1AnchorScore = rawScoredMemoryItems.reduce(
                            (mx, x) => (x.score > mx ? x.score : mx),
                            0
                        );
                        const relRankCeiling = Math.max(0.58, top1AnchorScore - 0.004);
                        for (const item of rawScoredMemoryItems) {
                            const rInfo = relProbe.relationalBoostById.get(Number(item.id));
                            if (!rInfo) continue;
                            if (String(item.status || 'ACTIVE').toUpperCase() !== 'ACTIVE') continue;
                            if (normCategory && item.category !== normCategory) continue;
                            const coversUncoveredStem = Array.isArray(rInfo.matchedUncoveredStems) && rInfo.matchedUncoveredStems.length > 0;
                            if (item._isEntityOnlyIsotropicNeighbor && !coversUncoveredStem) continue;
                            const itemCeiling = (knowledgeUpdateMode && item._hasStateTransition) ? 1.0 : 0.995;
                            item._isBridgeHop = true;
                            item._relationalEdges = rInfo.edgeTypes;
                            item._bridgeScore = Math.max(item._bridgeScore || 0, rInfo.probeScore);
                            const targetRel = Math.min(
                                itemCeiling,
                                relRankCeiling,
                                Math.max(item.score + rInfo.bonus, rInfo.probeScore * 0.92)
                            );
                            if (targetRel > item.score) {
                                item.score = targetRel;
                                item._unclampedScore = Math.max(item._unclampedScore, targetRel + 0.015);
                            }
                        }
                    }
                }

                hop1MetaById = new Map();
                for (const mItem of rawScoredMemoryItems) {
                    const mId = Number(mItem.id);
                    const passesFloor = mItem.score > (mItem._hasDialogueTurn ? 0.25 : 0.4);
                    if (Number.isFinite(mId)) {
                        hop1MetaById.set(mId, {
                            score: mItem.score,
                            rawScore: mItem.rawScore,
                            rawSemanticScore: mItem.rawSemanticScore,
                            _isEntityOnlyIsotropicNeighbor: Boolean(mItem._isEntityOnlyIsotropicNeighbor),
                            _rejectedInHop1: !passesFloor
                        });
                    }
                    if (passesFloor) {
                        if (skipStatePacked && statePackedIds.has(mId)) {
                            if (mItem.score >= 0.50) {
                                stateMatchedItems.push(mItem);
                            }
                            continue;
                        }
                        items.push(mItem);
                    }
                }
                if (gov.active) {
                    lockedGovRowMap = new Map();
                    for (const row of allCandidateRows) {
                        const nid = Number(row?.id);
                        if (Number.isFinite(nid)) lockedGovRowMap.set(nid, row);
                    }
                }

                // Search steering nuggets (scoped deterministically with project-over-global precedence)
                // only when not restricted to episodic memory or a specific category
                if (mode !== 'memory' && !normCategory && gov.allowNuggets) {
                    const nugLimit = isWildcard ? 250 : 2000;
                    const scopedNugs = selectScopedNuggets(db, targetProject);
                    const nugRows = [];
                    for (const n of scopedNugs) {
                        if (gov.hasSnapshotNuggets && !gov.snapshotNuggetSet.has(n.key)) {
                            continue;
                        }
                        nugRows.push(n);
                        if (nugRows.length >= nugLimit) break;
                    }
                    const allowExactNuggetSubstr = evalTerms.length >= 1 && lowerQuery.length >= 3;
                    for (const n of nugRows) {
                        evaluatedNuggets.push(n);
                        let score = isWildcard ? 0.85 : 0;
                        if (!isWildcard) {
                            const nugHaystack = `${n.key} ${n.value}`.toLowerCase();
                            const nugStems = new Set(nugHaystack.split(/[^a-z0-9_]+/).filter(w => w.length >= 2).map(stemToken));
                            const nugMatches = evalTerms.filter(t => nugStems.has(stemToken(t)) || hasBoundaryMatch(nugHaystack, t)).length;
                            if (allowExactNuggetSubstr && hasBoundaryMatch(nugHaystack, lowerQuery)) {
                                score = 0.88;
                            } else if (nugMatches > 0 && evalTerms.length > 0) {
                                const overlap = nugMatches / evalTerms.length;
                                if (evalTerms.length < 4 || nugMatches >= 2 || overlap >= 0.25) {
                                    score = 0.52 + overlap * 0.36;
                                } else if (hasRealQueryEmbedding && n.kind === 'preference') {
                                    score = 0.62;
                                }
                            }
                        }
                        if (score > 0.4) {
                            const nugItem = {
                                type: 'nugget',
                                key: n.key,
                                status: 'ACTIVE',
                                title: `Nugget: ${n.key} (${n.kind})`,
                                content: n.value,
                                score
                            };
                            if (include_state && Boolean(stateHeader) && !isPureDialogueTranscript && statePackedNuggets.has(String(n.key))) {
                                if (score >= 0.50) {
                                    stateMatchedItems.push(nugItem);
                                }
                                continue;
                            }
                            items.push(nugItem);
                        }
                    }
                }
            }
        } catch (e) {
            storageError = e;
            console.warn(`[unified-retrieval] SQLite retrieval warning: ${e.message}`);
        } finally {
            if (govSnapshotTxStarted && govSnapshotDb) {
                try {
                    govSnapshotDb.exec('COMMIT');
                } catch {
                    try { govSnapshotDb.exec('ROLLBACK'); } catch {}
                }
            }
        }
        if (manifestRevalidateMismatch) {
            return manifestRevalidateMismatch;
        }

        // 3b. Optional HydraDB v2 remote hybrid + knowledge-graph retrieval (road/travel sync mode)
        if (!isWildcard && gov.allowRemoteHydra && isHydraEnabled() && (!/^(test_|smoke_)/i.test(String(targetProject || '')) || isHydraTestPushAllowed())) {
            const hydraResult = await queryHydraProjectContext(targetProject, rawQuery, {
                maxResults: 6,
                mode: 'thinking'
            });
            if (hydraResult && Array.isArray(hydraResult.chunks)) {
                const closedCats = new Set(['decision', 'bug', 'invariant', 'lesson', 'blocker']);
                const localKnownIds = new Set();
                const localKnownSyncUuids = new Set();
                if (activeDbRef) {
                    const hydraProjCol = Boolean(targetProject && hasMemoryProjectColumn(activeDbRef));
                    try {
                        const knowRows = hydraProjCol
                            ? activeDbRef.prepare(`SELECT id, sync_uuid FROM ide_agent_memory WHERE (project = ? OR project IS NULL)`).all(targetProject)
                            : activeDbRef.prepare(`SELECT id, sync_uuid FROM ide_agent_memory`).all();
                        for (const kr of knowRows) {
                            localKnownIds.add(Number(kr.id));
                            if (kr.sync_uuid) localKnownSyncUuids.add(String(kr.sync_uuid));
                        }
                    } catch {
                        try {
                            const knowRows = hydraProjCol
                                ? activeDbRef.prepare(`SELECT id FROM ide_agent_memory WHERE (project = ? OR project IS NULL)`).all(targetProject)
                                : activeDbRef.prepare(`SELECT id FROM ide_agent_memory`).all();
                            for (const kr of knowRows) {
                                localKnownIds.add(Number(kr.id));
                            }
                        } catch {}
                    }
                }
                const existingEvidenceIdKeys = new Set();
                for (const lid of localKnownIds) {
                    existingEvidenceIdKeys.add(normalizeMemoryItemIdKey(lid));
                }
                for (const it of items) {
                    if (it && it.type === 'memory') {
                        if (it.id !== undefined && it.id !== null) {
                            existingEvidenceIdKeys.add(normalizeMemoryItemIdKey(it.id));
                        }
                        const nid = Number(it.id);
                        if (Number.isFinite(nid)) localKnownIds.add(nid);
                    }
                }
                for (const it of stateMatchedItems) {
                    if (it && it.type === 'memory') {
                        if (it.id !== undefined && it.id !== null) {
                            existingEvidenceIdKeys.add(normalizeMemoryItemIdKey(it.id));
                        }
                        const nid = Number(it.id);
                        if (Number.isFinite(nid)) localKnownIds.add(nid);
                    }
                }
                const existingContents = new Set(
                    [...items, ...stateMatchedItems].map(it => String(it.content || '').trim().toLowerCase())
                );
                const seenRemoteSyncUuids = new Set();
                const parseHydraLocalId = (val) => {
                    if (val === undefined || val === null) return null;
                    if (typeof val === 'number' && Number.isInteger(val) && val > 0) return val;
                    if (typeof val === 'string') {
                        const s = val.trim();
                        if (/^\d+$/.test(s)) return Number(s);
                        const m = s.match(/(?:^|[-_:])mem[-_:](\d+)$/i);
                        if (m) return Number(m[1]);
                    }
                    return null;
                };
                for (let idx = 0; idx < hydraResult.chunks.length; idx++) {
                    const chunk = hydraResult.chunks[idx];
                    const chunkText = String(chunk?.text ?? chunk?.content ?? '').trim();
                    if (!chunkText) continue;

                    const tenantMeta = (chunk?.tenant_metadata && typeof chunk.tenant_metadata === 'object')
                        ? chunk.tenant_metadata
                        : {};
                    const legacyMeta = (chunk?.metadata && typeof chunk.metadata === 'object')
                        ? chunk.metadata
                        : {};
                    const addlMeta = (chunk?.additional_metadata && typeof chunk.additional_metadata === 'object')
                        ? chunk.additional_metadata
                        : {};

                    const rawStatus = tenantMeta.status ?? legacyMeta.status ?? chunk?.status ?? 'ACTIVE';
                    if (String(rawStatus).toUpperCase() !== 'ACTIVE') continue;

                    const rawCatCandidate = tenantMeta.category ?? legacyMeta.category ?? chunk?.category;
                    const typeFallback = (typeof chunk?.type === 'string' && closedCats.has(chunk.type.toLowerCase()))
                        ? chunk.type.toLowerCase()
                        : 'decision';
                    const resolvedCategory = (typeof rawCatCandidate === 'string' && rawCatCandidate.trim())
                        ? normalizeCategory(rawCatCandidate)
                        : typeFallback;
                    if (normCategory && resolvedCategory !== normCategory) continue;

                    const syncUuidCandidates = [
                        tenantMeta.sync_uuid,
                        tenantMeta.syncUuid,
                        addlMeta.sync_uuid,
                        addlMeta.syncUuid,
                        legacyMeta.sync_uuid,
                        legacyMeta.syncUuid,
                        chunk?.sync_uuid,
                        chunk?.syncUuid
                    ]
                        .filter(v => v !== undefined && v !== null)
                        .map(v => String(v).trim())
                        .filter(Boolean);
                    if (syncUuidCandidates.length > 0) {
                        if (syncUuidCandidates.some(u => localKnownSyncUuids.has(u) || seenRemoteSyncUuids.has(u))) continue;
                    } else {
                        const localIdCandidates = [
                            parseHydraLocalId(tenantMeta.local_id),
                            parseHydraLocalId(legacyMeta.local_id),
                            parseHydraLocalId(addlMeta.local_id),
                            parseHydraLocalId(chunk?.local_id),
                            parseHydraLocalId(chunk?.source_id),
                            parseHydraLocalId(chunk?.sourceId),
                            parseHydraLocalId(chunk?.id)
                        ].filter(v => v !== null);
                        if (localIdCandidates.some(lid => localKnownIds.has(lid))) continue;
                    }

                    const normText = chunkText.toLowerCase();
                    if (existingContents.has(normText)) continue;

                    const primarySyncUuid = syncUuidCandidates.length > 0 ? syncUuidCandidates[0] : null;
                    let remoteEvidenceId = chunk.source_id || chunk.id || (primarySyncUuid ? `hydra-${primarySyncUuid}` : `hydra-${idx + 1}`);
                    let remoteEvidenceIdKey = normalizeMemoryItemIdKey(remoteEvidenceId);
                    const parsedRemoteLocalId = parseHydraLocalId(remoteEvidenceId);
                    const collidesWithExisting =
                        existingEvidenceIdKeys.has(remoteEvidenceIdKey) ||
                        (parsedRemoteLocalId !== null && localKnownIds.has(parsedRemoteLocalId));
                    if (collidesWithExisting) {
                        const baseId = primarySyncUuid ? `hydra-${primarySyncUuid}` : `hydra-remote-${idx + 1}`;
                        remoteEvidenceId = baseId;
                        remoteEvidenceIdKey = normalizeMemoryItemIdKey(remoteEvidenceId);
                        let suffix = 2;
                        while (existingEvidenceIdKeys.has(remoteEvidenceIdKey)) {
                            remoteEvidenceId = `${baseId}-${suffix++}`;
                            remoteEvidenceIdKey = normalizeMemoryItemIdKey(remoteEvidenceId);
                        }
                    }

                    existingContents.add(normText);
                    existingEvidenceIdKeys.add(remoteEvidenceIdKey);
                    for (const u of syncUuidCandidates) seenRemoteSyncUuids.add(u);

                    const hasValidRemoteScore = typeof chunk?.score === 'number' && Number.isFinite(chunk.score);
                    const honestHydraScore = hasValidRemoteScore
                        ? Math.max(0, Math.min(0.95, chunk.score))
                        : 0;
                    const explicitCosine = [
                        chunk?.raw_cosine,
                        chunk?.cosine_similarity,
                        chunk?.cosine,
                        tenantMeta.cosine_similarity,
                        legacyMeta.cosine_similarity
                    ].find(v => typeof v === 'number' && Number.isFinite(v) && v >= -1 && v <= 1);
                    const rawHydraCosine = explicitCosine !== undefined ? explicitCosine : null;
                    const rawHydraTimestamp =
                        chunk?.timestamp ||
                        chunk?.created_at ||
                        tenantMeta.created_at ||
                        tenantMeta.timestamp ||
                        addlMeta.created_at ||
                        addlMeta.timestamp ||
                        legacyMeta.created_at ||
                        legacyMeta.timestamp ||
                        null;
                    const parsedHydraTs = rawHydraTimestamp ? parseUtcTimestamp(rawHydraTimestamp) : null;
                    const validatedHydraCreatedAt = (parsedHydraTs && Number.isFinite(parsedHydraTs.getTime()))
                        ? parsedHydraTs.toISOString()
                        : null;
                    items.push({
                        type: 'memory',
                        id: remoteEvidenceId,
                        category: resolvedCategory,
                        status: 'ACTIVE',
                        title: `HydraDB Graph Memory (${chunk.title || remoteEvidenceId || `chunk-${idx + 1}`})`,
                        content: chunkText,
                        ...(validatedHydraCreatedAt ? { created_at: validatedHydraCreatedAt } : {}),
                        score: honestHydraScore,
                        rawScore: honestHydraScore,
                        rawSemanticScore: rawHydraCosine
                    });
                }
            }
        }
    }

    // 4. Pack token budget strictly within bounded limits using submodular query-facet coverage
    let stateHeaderActive = Boolean(stateHeader);
    const stateDeduction = estimateTokens(stateHeader);
    const remainingAfterState = Math.max(0, safeLimitTokens - stateDeduction);
    const hasActivePanorama = Boolean(
        !gov.active &&
        !normCategory &&
        rollupSearchResult?.active &&
        rollupSearchResult?.panoramaMarkdown &&
        isBroadQuery
    );
    const minChromeReserve = safeLimitTokens < 100
        ? Math.min(remainingAfterState, Math.floor(remainingAfterState * 0.36))
        : Math.min(Math.max(42, Math.floor(remainingAfterState * 0.36)), 180);
    let headerAndTimelineReserve = minChromeReserve;
    if (!isWildcard && safeLimitTokens >= 2000 && allCandidateRows.length >= 30) {
        const baseReserve = temporalMode ? 980 : (hasActivePanorama ? 400 : 280);
        headerAndTimelineReserve = Math.min(Math.floor(remainingAfterState * 0.50), baseReserve);
    } else if (!isWildcard && safeLimitTokens >= 400 && safeLimitTokens < 2000) {
        const targetReserve = temporalMode
            ? Math.min(450, Math.floor(remainingAfterState * 0.30))
            : Math.min(hasActivePanorama ? 220 : 140, Math.floor(remainingAfterState * (hasActivePanorama ? 0.22 : 0.16)));
        headerAndTimelineReserve = Math.max(minChromeReserve, targetReserve);
    }
    const availableTokens = Math.max(24, remainingAfterState - headerAndTimelineReserve);
    const packed = packTokenBudget(
        items,
        availableTokens,
        domainTerms.length > 0 ? domainTerms : queryTerms,
        activeHarnessCfg ? { submodularFacetBonus: activeHarnessCfg.submodularFacetBonus } : {}
    );

    // 5. Evaluate Epistemic Status (SUPPORTED | CONFLICTED | NO_KNOWN_SUPPORT | STORAGE_ERROR), Contradictions & Attribute Grounding
    let packedMemoryItems = [];
    let hasStrongNuggetSupport = false;
    let conflicts = [];
    let attributeGrounding = null;
    let epistemicStatus = 'SUPPORTED';
    let unattestedQueryTerms = [];
    let unattestedBadge = '';
    let fixedHeaderSample = '';
    let statusSection = '';
    let temporalUpdates = [];
    const corpusUnattestedTerms = (!isWildcard && safeLimitTokens >= 1200)
        ? computeCorpusUnattestedTerms(distinctiveTerms, allCandidateRows, evaluatedNuggets)
        : [];
    const headerQueryDisplay = rawQuery.length > 160 ? `${sliceUtf16Safe(rawQuery, 157)}...` : rawQuery;
    const stateBadge = (mode === 'state' || include_state) ? ' (State Included)' : '';
    let activeCitations = [];

    const recomputePackedDerivedState = () => {
        packed.packedCount = packed.packedEntries.length;
        packed.contextText = packed.packedEntries.join('');
        packed.totalTokens = estimateTokens(packed.contextText);

        const activeStateEvidence = stateHeaderActive
            ? stateMatchedItems
                .filter(it => it && it.score >= 0.50)
                .map(it => {
                    const retainedSnippet = extractRetainedStateSnippet(stateHeader, it);
                    if (retainedSnippet === null) return null;
                    return buildRetainedEvidenceItem(it, retainedSnippet, { stripTags: true, stripLineage: true });
                })
                .filter(Boolean)
            : [];
        const evidenceItems = [...packed.packedItems];
        const packedMemIdKeys = new Set(
            packed.packedItems.filter(it => it.type === 'memory').map(it => normalizeMemoryItemIdKey(it.id))
        );
        const packedNugKeys = new Set(
            packed.packedItems.filter(it => it.type === 'nugget').map(it => String(it.key))
        );
        const mergedCitations = [...packed.citations];
        const mergeStateIntoCitations = !isWildcard && packed.packedCount === 0;
        for (const sIt of activeStateEvidence) {
            if (sIt.type === 'memory') {
                const mk = normalizeMemoryItemIdKey(sIt.id);
                if (!packedMemIdKeys.has(mk)) {
                    packedMemIdKeys.add(mk);
                    evidenceItems.push(sIt);
                    if (mergeStateIntoCitations) {
                        mergedCitations.push({
                            type: sIt.type,
                            id: sIt.id ?? null,
                            category: sIt.category || null,
                            key: null,
                            title: sIt.title,
                            score: Number(sIt.score.toFixed(3)),
                            status: sIt.status || 'ACTIVE',
                            source: 'state'
                        });
                    }
                }
            } else if (sIt.type === 'nugget') {
                const nk = String(sIt.key);
                if (!packedNugKeys.has(nk)) {
                    packedNugKeys.add(nk);
                    evidenceItems.push(sIt);
                    if (mergeStateIntoCitations) {
                        mergedCitations.push({
                            type: sIt.type,
                            id: null,
                            category: null,
                            key: nk,
                            title: sIt.title,
                            score: Number(sIt.score.toFixed(3)),
                            status: sIt.status || 'ACTIVE',
                            source: 'state'
                        });
                    }
                }
            }
        }
        activeCitations = mergedCitations;

        packedMemoryItems = evidenceItems.filter(it => it.type === 'memory');
        hasStrongNuggetSupport = evidenceItems.some(it => it.type === 'nugget' && it.score >= 0.50);
        const packedIdSet = new Set(packedMemoryItems.map(it => normalizeMemoryItemIdKey(it.id)));
        conflicts = !isWildcard
            ? detectActiveConflicts(evidenceItems, domainTerms.length > 0 ? domainTerms : queryTerms)
            : [];
        const maxScore = evidenceItems.length > 0
            ? Math.max(...evidenceItems.map(it => it.score))
            : 0;
        const finiteRawCosines = packedMemoryItems
            .map(it => it.rawSemanticScore)
            .filter(v => typeof v === 'number' && Number.isFinite(v));
        const maxRawCosine = finiteRawCosines.length > 0
            ? Math.max(...finiteRawCosines)
            : 0;

        if (isWildcard) {
            attributeGrounding = {
                status: 'GROUNDED',
                attested_anchors: [],
                unattested_user_terms: [],
                unlinked_attribute_terms: [],
                max_joint_user_coverage: packedMemoryItems.length > 0 ? 1 : 0,
                max_raw_cosine: 0
            };
        } else if (packedMemoryItems.length === 0) {
            attributeGrounding = {
                status: 'UNSUPPORTED',
                attested_anchors: [],
                unattested_user_terms: [],
                unlinked_attribute_terms: [],
                max_joint_user_coverage: 0,
                max_raw_cosine: 0
            };
        } else {
            attributeGrounding = evaluateAttributeGrounding(distinctiveTerms, evidenceItems, allCandidateRows, {
                maxRawCosine: (hasRealQueryEmbedding && finiteRawCosines.length > 0) ? maxRawCosine : 0,
                isGenerativeAdvisory: generativeAdvisoryMode
            });
        }

        epistemicStatus = 'SUPPORTED';
        if (storageError && evidenceItems.length === 0) {
            epistemicStatus = 'STORAGE_ERROR';
        } else if (
            !isWildcard &&
            (
                evidenceItems.length === 0 ||
                maxScore < 0.50 ||
                (
                    attributeGrounding.status === 'UNSUPPORTED' &&
                    packedMemoryItems.some(it => it._hasDialogueTurn) &&
                    maxScore < 0.68 &&
                    !hasStrongNuggetSupport &&
                    conflicts.length === 0
                )
            )
        ) {
            epistemicStatus = 'NO_KNOWN_SUPPORT';
        } else if (conflicts.length > 0) {
            epistemicStatus = 'CONFLICTED';
        }

        unattestedQueryTerms = !isWildcard
            ? computeUnattestedQueryTerms(distinctiveTerms, evidenceItems, allCandidateRows)
            : [];
        unattestedBadge = unattestedQueryTerms.length > 0
            ? ` | **Unattested Query Terms**: \`${unattestedQueryTerms.join(', ')}\``
            : '';

        fixedHeaderSample = `# 🔍 Unified Context Retrieval: "${headerQueryDisplay}"${stateBadge}\n` +
            `**Epistemic Status**: ${epistemicStatus} | **Tokens**: ~9999 / Budget: ${safeLimitTokens} | ` +
            `**Items Packed**: ${packed.packedCount} / ${items.length} candidates${unattestedBadge}\n\n`;

        statusSection = '';
        if (storageError) {
            statusSection += `> ⚠️ **STORAGE WARNING**: SQLite retrieval encountered an error (\`${storageError.message}\`). Results may be incomplete.\n\n`;
        }
        if (epistemicStatus === 'NO_KNOWN_SUPPORT' && !isWildcard && !storageError) {
            statusSection += `> 🛑 **ABSTENTION (` + `NO_KNOWN_SUPPORT` + `)**: No grounded memory in project \`${targetProject}\` supports this query. Do not guess or fabricate unrecorded facts.\n\n`;
        } else if (epistemicStatus === 'CONFLICTED') {
            const conflictLines = conflicts.slice(0, 5).map(
                c => `- **Conflict between Memory #${c.older_id} and Memory #${c.newer_id}** (subject: \`${c.shared_subject.join(', ')}\`): ${c.resolution_hint}`
            ).join('\n');
            statusSection += `### ⚠️ Contradiction Resolution Alert (\`CONFLICTED\`)\n${conflictLines}\n\n`;
        }

        const getRemainingAuxTokens = () => safeLimitTokens - (
            packed.totalTokens +
            estimateTokens(stateHeader) +
            estimateTokens(statusSection) +
            estimateTokens(fixedHeaderSample) +
            6
        );

        temporalUpdates = [];
        if (epistemicStatus === 'SUPPORTED' && !isWildcard && safeLimitTokens >= 800) {
            if (!sequenceOrderMode && safeLimitTokens >= 1200) {
                temporalUpdates = detectTemporalUpdates(
                    evidenceItems,
                    domainTerms.length > 0 ? domainTerms : queryTerms
                );
                if (temporalUpdates.length > 0) {
                    const evoLines = temporalUpdates.slice(0, 3).map(
                        u => `- **#${u.older_id} → #${u.newer_id} (Latest)** [\`${u.shared_subject.join(', ')}\`]: Earlier *"${u.older_excerpt}"* → Updated *"${u.newer_excerpt}"*`
                    ).join('\n');
                    const evoBlock = `### 🔄 Chronological State Evolution (Earlier → Latest)\n${evoLines}\n\n`;
                    if (estimateTokens(evoBlock) <= getRemainingAuxTokens()) {
                        statusSection += evoBlock;
                    }
                }
            }

            let emittedAttrNote = false;
            if (attributeGrounding.status === 'UNATTESTED_ATTRIBUTE') {
                const missingAttrs = [...new Set([
                    ...attributeGrounding.unattested_user_terms,
                    ...attributeGrounding.unlinked_attribute_terms
                ])].slice(0, 6);
                const anchorsLabel = attributeGrounding.attested_anchors.slice(0, 4).join(', ');
                if (missingAttrs.length > 0 && anchorsLabel) {
                    const attrBlock = `> ⚠️ **Attribute Grounding Note**: Entity/topic anchor(s) \`${anchorsLabel}\` appear in memory, but queried attribute(s) \`${missingAttrs.join(', ')}\` are not jointly attested in any USER statement for that anchor. Verify explicit user attestation below; abstain on unrecorded specifics rather than inferring from assistant suggestions or unrelated sessions.\n\n`;
                    if (estimateTokens(attrBlock) <= getRemainingAuxTokens()) {
                        statusSection += attrBlock;
                        emittedAttrNote = true;
                    }
                }
            } else if (attributeGrounding.status === 'UNSUPPORTED') {
                const missingAttrs = [...new Set([
                    ...attributeGrounding.unattested_user_terms,
                    ...attributeGrounding.unlinked_attribute_terms,
                    ...unattestedQueryTerms
                ])].slice(0, 6);
                const detailSuffix = missingAttrs.length > 0
                    ? ` (unattested term(s): \`${missingAttrs.join(', ')}\`)`
                    : '';
                const unsupBlock = `> ⚠️ **Attribute Grounding Note**: Retrieved memory lacks strong joint USER-statement grounding for this query${detailSuffix}. Verify explicit user attestation below before asserting specifics as recorded fact.\n\n`;
                if (estimateTokens(unsupBlock) <= getRemainingAuxTokens()) {
                    statusSection += unsupBlock;
                    emittedAttrNote = true;
                }
            }

            if (safeLimitTokens >= 1200 && !emittedAttrNote && corpusUnattestedTerms.length > 0) {
                const scopePhrase = scanWasCappedOrFiltered
                    ? `in the searched/filtered scope of this project's memory store`
                    : `anywhere in this project's memory store`;
                const groundingBlock = `> ℹ️ **Lexical Grounding Note**: Query term(s) \`${corpusUnattestedTerms.slice(0, 6).join(', ')}\` have zero exact or stemmed occurrences ${scopePhrase}. Verify whether the exact queried detail is explicitly attested in the turns below before asserting it as recorded fact.\n\n`;
                if (estimateTokens(groundingBlock) <= getRemainingAuxTokens()) {
                    statusSection += groundingBlock;
                }
            }
        }

        return getRemainingAuxTokens();
    };

    let remainingTimelineTokens = recomputePackedDerivedState();
    let clueRetrySummary = null;
    if (clueRetryEnabled) {
        clueRetrySummary = executeBathysConditionalClueRetry({
            db: activeDbRef,
            packed,
            items,
            allCandidateRows,
            distinctiveTerms,
            distinctiveStems,
            corpusUnattestedTerms,
            attributeGrounding,
            epistemicStatus,
            availableTokens,
            limitTokens: safeLimitTokens,
            isWildcard,
            sequenceOrderMode,
            normCategory,
            project: targetProject,
            queryEmbedding: embeddingArray,
            hasRealQueryEmbedding,
            rowApprovalFilter: gov.active ? checkCandidateRowApproval : null,
            snapshotIds: gov.hasSnapshotIds ? gov.snapshotSet : null,
            lockedRowMap: gov.active ? lockedGovRowMap : null,
            hop1MetaById,
            temporalMode
        });
        if (clueRetrySummary.rescued_ids.length > 0) {
            remainingTimelineTokens = recomputePackedDerivedState();
        }
    }

    // 6. Build Chronological Event Ordering strictly from packed items
    let chronologicalEvents = [];
    if (packed.packedItems.length > 0) {
        const seenIds = new Set();
        for (const it of packed.packedItems) {
            const chronLineage = (Array.isArray(it.lineage) && it.lineage.length > 1)
                ? it.lineage
                : ((Array.isArray(it._renderedLineageSteps) && it._renderedLineageSteps.length > 1) ? it._renderedLineageSteps : null);
            if (chronLineage) {
                for (const step of chronLineage) {
                    const stepKey = normalizeMemoryItemIdKey(step.id);
                    if (!seenIds.has(stepKey)) {
                        seenIds.add(stepKey);
                        chronologicalEvents.push({
                            id: stepKey,
                            status: step.status,
                            category: step.category,
                            created_at: step.created_at,
                            content: step.content,
                            score: it.score || 0,
                            idfOverlap: it.idfOverlap || 0,
                                semanticScore: it.semanticScore || 0,
                                sessionId: (typeof it._sessionId === 'number' && Number.isInteger(it._sessionId) && it._sessionId >= 0) ? it._sessionId : null,
                                sessionPos: it._sessionPos ?? 999,
                                hasLineage: true
                            });
                        }
                    }
                } else if (it.type === 'memory') {
                    const memKey = normalizeMemoryItemIdKey(it.id);
                    if (!seenIds.has(memKey)) {
                        seenIds.add(memKey);
                        chronologicalEvents.push({
                            id: memKey,
                            status: it.status || 'ACTIVE',
                            category: it.category,
                            created_at: it.created_at || null,
                            content: it.content,
                            score: it.score || 0,
                            idfOverlap: it.idfOverlap || 0,
                            semanticScore: it.semanticScore || 0,
                            sessionId: (typeof it._sessionId === 'number' && Number.isInteger(it._sessionId) && it._sessionId >= 0) ? it._sessionId : null,
                            sessionPos: it._sessionPos ?? 999,
                            hasLineage: false
                        });
                    }
                }
            }
            chronologicalEvents.sort(compareChronologicalEvents);
        }

    let timelineSection = '';
    if (temporalMode && chronologicalEvents.length > 1 && remainingTimelineTokens >= 45) {
        // Select top-scoring events per session in round-robin fashion so all sessions are represented equally
        const bySess = new Map();
        for (const ev of chronologicalEvents) {
            const sKey = (typeof ev.sessionId === 'number' && Number.isInteger(ev.sessionId) && ev.sessionId >= 0)
                ? ev.sessionId
                : -1;
            if (!bySess.has(sKey)) bySess.set(sKey, []);
            bySess.get(sKey).push(ev);
        }
        for (const list of bySess.values()) {
            list.sort((a, b) => (b.score || 0) - (a.score || 0));
        }
        const sortedSessEntries = [...bySess.entries()].sort((a, b) => {
            if (a[0] === -1) return 1;
            if (b[0] === -1) return -1;
            return a[0] - b[0];
        });
        const sessLists = sortedSessEntries.map(e => e[1]);
        const selectedTimeline = [];
        for (let r = 0; r < 8 && selectedTimeline.length < 24; r++) {
            for (const list of sessLists) {
                if (r < list.length && selectedTimeline.length < 24) {
                    selectedTimeline.push(list[r]);
                }
            }
        }
        selectedTimeline.sort(compareChronologicalEvents);

        let macroSessionHeader = '';
        if (
            !gov.active &&
            rollupSearchResult?.active &&
            rollupSearchResult.panoramaMarkdown &&
            estimateTokens(`${rollupSearchResult.panoramaMarkdown}\n`) <= Math.floor(remainingTimelineTokens * 0.52)
        ) {
            macroSessionHeader = `${rollupSearchResult.panoramaMarkdown}\n`;
        } else if (sortedSessEntries.length >= 2 && remainingTimelineTokens >= 320) {
            const sessionFocusLines = sortedSessEntries.map(([sKey, list]) => {
                // Prefer session-opening turns (sessionPos <= 2) with substantial implementation/feature content
                const openers = list.filter(ev => ev.sessionPos <= 2 && String(ev.content || '').length >= 320);
                const pool = openers.length > 0 ? openers : list;
                const rep = [...pool].sort((a, b) => (b.score + (b.sessionPos === 0 ? 0.04 : 0)) - (a.score + (a.sessionPos === 0 ? 0.04 : 0)))[0];
                const compactRep = formatCompactTimelineEntry(rep.content, 195);
                const sessLabel = sKey === -1 ? 'Untagged' : `Session ${sKey}`;
                return `- **${sessLabel} Primary Focus (#${rep.id})**${compactRep.metaBadge}: ${compactRep.summary}`;
            }).join('\n');
            macroSessionHeader = `#### 🧭 Session-by-Session Macro Progression\n${sessionFocusLines}\n\n`;
        }

        const lineMaxChars = remainingTimelineTokens < 320 ? 110 : 175;
        const orderedLines = selectedTimeline.map((ev, idx) => {
            const compactEv = formatCompactTimelineEntry(ev.content, lineMaxChars);
            return `${idx + 1}. **#${ev.id}** [${ev.status}]${compactEv.metaBadge}: ${compactEv.summary}`;
        });
        const candidateFull = `${macroSessionHeader}### 📅 Chronological Event Sequence (Oldest → Newest)\n${orderedLines.join('\n')}\n\n`;
        if (estimateTokens(candidateFull) <= remainingTimelineTokens) {
            timelineSection = candidateFull;
        } else {
            const keepMacro = (macroSessionHeader && estimateTokens(macroSessionHeader) <= Math.floor(remainingTimelineTokens * 0.48))
                ? macroSessionHeader
                : '';
            const seqHeader = `${keepMacro}### 📅 Chronological Event Sequence (Oldest → Newest)\n`;
            const fittedLines = [];
            for (const line of orderedLines) {
                const nextCandidate = `${seqHeader}${[...fittedLines, line].join('\n')}\n\n`;
                if (estimateTokens(nextCandidate) > remainingTimelineTokens) break;
                fittedLines.push(line);
            }
            if (fittedLines.length > 0) {
                timelineSection = `${seqHeader}${fittedLines.join('\n')}\n\n`;
            }
        }
    } else if (!gov.active && !temporalMode && hasActivePanorama && remainingTimelineTokens >= 80) {
        const panoLines = rollupSearchResult.panoramaMarkdown.trim().split('\n');
        const panoHeader = `${panoLines[0]}\n`;
        const fittedPano = [];
        for (let i = 1; i < panoLines.length; i++) {
            const nextCandidate = `${panoHeader}${[...fittedPano, panoLines[i]].join('\n')}\n\n`;
            if (estimateTokens(nextCandidate) > remainingTimelineTokens) break;
            fittedPano.push(panoLines[i]);
        }
        if (fittedPano.length > 0) {
            timelineSection = `${panoHeader}${fittedPano.join('\n')}\n\n`;
        }
    }

    const renderAssembledPayload = (badgeStr = unattestedBadge) => {
        const bodySection = ((sequenceOrderMode || (!temporalMode && hasActivePanorama)) && timelineSection)
            ? `${timelineSection}---\n\n${packed.contextText}`
            : `${packed.contextText}${timelineSection ? `\n---\n${timelineSection}` : ''}`;
        const draftBody = `# 🔍 Unified Context Retrieval: "${headerQueryDisplay}"${stateBadge}\n` +
            `**Epistemic Status**: ${epistemicStatus} | **Tokens**: ~${safeLimitTokens} / Budget: ${safeLimitTokens} | ` +
            `**Items Packed**: ${packed.packedCount} / ${items.length} candidates${badgeStr}\n\n` +
            statusSection +
            bodySection;
        const draftPayload = (isPureDialogueTranscript && stateHeader)
            ? `${draftBody}\n---\n${stateHeader}`
            : `${stateHeader}${draftBody}`;
        const measured = estimateTokens(draftPayload);
        const finalBody = `# 🔍 Unified Context Retrieval: "${headerQueryDisplay}"${stateBadge}\n` +
            `**Epistemic Status**: ${epistemicStatus} | **Tokens**: ~${measured} / Budget: ${safeLimitTokens} | ` +
            `**Items Packed**: ${packed.packedCount} / ${items.length} candidates${badgeStr}\n\n` +
            statusSection +
            bodySection;
        const text = (isPureDialogueTranscript && stateHeader)
            ? `${finalBody}\n---\n${stateHeader}`
            : `${stateHeader}${finalBody}`;
        return { text, tokens: estimateTokens(text) };
    };

    let activeBadge = unattestedBadge;
    let badgeWasShed = false;

    const syncPoppedCollections = ({ itemsChanged = false } = {}) => {
        packed.packedCount = packed.packedEntries.length;
        packed.contextText = packed.packedEntries.join('');
        packed.totalTokens = estimateTokens(packed.contextText);
        if (!itemsChanged) return;

        const keepEventIds = new Set();
        for (const it of packed.packedItems) {
            if (it.type === 'memory') keepEventIds.add(normalizeMemoryItemIdKey(it.id));
            const chronLineage = (Array.isArray(it.lineage) && it.lineage.length > 1)
                ? it.lineage
                : ((Array.isArray(it._renderedLineageSteps) && it._renderedLineageSteps.length > 1) ? it._renderedLineageSteps : null);
            if (chronLineage) {
                for (const st of chronLineage) keepEventIds.add(normalizeMemoryItemIdKey(st.id));
            }
        }
        chronologicalEvents = chronologicalEvents.filter(ev => keepEventIds.has(normalizeMemoryItemIdKey(ev.id)));
        recomputePackedDerivedState();
        if (!badgeWasShed) {
            activeBadge = unattestedBadge;
        }
    };

    // Hard post-assembly INV-V2-06 ceiling guard: ensure estimateTokens(fullPayload) <= safeLimitTokens
    let assembled = renderAssembledPayload(activeBadge);

    if (assembled.tokens > safeLimitTokens && timelineSection) {
        timelineSection = '';
        assembled = renderAssembledPayload(activeBadge);
    }

    while (assembled.tokens > safeLimitTokens && packed.packedEntries.length > 1) {
        packed.packedEntries.pop();
        packed.packedItems.pop();
        packed.citations.pop();
        syncPoppedCollections({ itemsChanged: true });
        assembled = renderAssembledPayload(activeBadge);
    }

    if (assembled.tokens > safeLimitTokens && activeBadge) {
        badgeWasShed = true;
        activeBadge = '';
        assembled = renderAssembledPayload(activeBadge);
    }

    if (assembled.tokens > safeLimitTokens && statusSection) {
        const overTokens = assembled.tokens - safeLimitTokens;
        const targetStatusTokens = Math.max(0, estimateTokens(statusSection) - overTokens - 4);
        statusSection = targetStatusTokens >= 12
            ? `${clampTextToTokenBudget(statusSection, targetStatusTokens).trimEnd()}\n\n`
            : '';
        assembled = renderAssembledPayload(activeBadge);
    }

    if (assembled.tokens > safeLimitTokens && packed.packedEntries.length === 1) {
        const origItem = packed.packedItems[0];
        const origPrimaryLen = Number.isInteger(origItem?._primaryBodyLen) ? origItem._primaryBodyLen : null;
        const origHasRenderedLineage = Boolean(
            origItem?._hasRenderedLineage ||
            (Array.isArray(origItem?._renderedLineageSteps) && origItem._renderedLineageSteps.length > 1) ||
            (Array.isArray(origItem?.lineage) && origItem.lineage.length > 1)
        );
        const rawEntryText = packed.packedEntries[0];
        const entryNlIdx = rawEntryText.indexOf('\n');
        const baseEntryForClamp = (origItem && origItem.type === 'memory' && entryNlIdx >= 0)
            ? `${rawEntryText.slice(0, entryNlIdx + 1)}${stripRenderedLineageSuffix(extractBodyFromPackedEntry(rawEntryText), origPrimaryLen, { hasRenderedLineage: origHasRenderedLineage })}\n\n---\n`
            : rawEntryText;
        const overTokens = assembled.tokens - safeLimitTokens;
        const targetEntryTokens = Math.max(0, estimateTokens(rawEntryText) - overTokens - 3);
        const clampedEntry = targetEntryTokens >= 10
            ? `${clampTextToTokenBudget(baseEntryForClamp, targetEntryTokens).trimEnd()}\n`
            : '';
        const clampedLines = clampedEntry.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        const bodyLinesAfterHeading = clampedLines.length > 1
            ? clampedLines.slice(1).filter(l => l !== '---')
            : [];
        if (targetEntryTokens >= 10 && bodyLinesAfterHeading.length > 0) {
            packed.packedEntries[0] = clampedEntry;
            if (packed.citations[0]?.lineage) {
                delete packed.citations[0].lineage;
            }
            if (packed.packedItems[0] && packed.packedItems[0].type === 'memory') {
                const retainedBody = stripRenderedLineageSuffix(extractBodyFromPackedEntry(clampedEntry), origPrimaryLen, { hasRenderedLineage: origHasRenderedLineage });
                packed.packedItems[0] = buildRetainedEvidenceItem(packed.packedItems[0], retainedBody, {
                    stripLineage: true,
                    renderedLineageText: '',
                    renderedLineageSteps: null
                });
                syncPoppedCollections({ itemsChanged: true });
            } else {
                syncPoppedCollections({ itemsChanged: false });
            }
        } else {
            packed.packedEntries.pop();
            packed.packedItems.pop();
            packed.citations.pop();
            syncPoppedCollections({ itemsChanged: true });
        }
        assembled = renderAssembledPayload(activeBadge);
    }

    if (assembled.tokens > safeLimitTokens && activeBadge) {
        badgeWasShed = true;
        activeBadge = '';
        assembled = renderAssembledPayload(activeBadge);
    }

    if (assembled.tokens > safeLimitTokens && statusSection) {
        const overTokens = assembled.tokens - safeLimitTokens;
        const targetStatusTokens = Math.max(0, estimateTokens(statusSection) - overTokens - 4);
        statusSection = targetStatusTokens >= 12
            ? `${clampTextToTokenBudget(statusSection, targetStatusTokens).trimEnd()}\n\n`
            : '';
        assembled = renderAssembledPayload(activeBadge);
    }

    if (assembled.tokens > safeLimitTokens && stateHeader) {
        const overTokens = assembled.tokens - safeLimitTokens;
        const targetStateTokens = Math.max(0, estimateTokens(stateHeader) - overTokens - 3);
        if (targetStateTokens >= 12) {
            stateHeader = `${clampTextToTokenBudget(stateHeader, targetStateTokens).trimEnd()}\n\n`;
            syncPoppedCollections({ itemsChanged: true });
        } else {
            stateHeader = '';
            stateHeaderActive = false;
            syncPoppedCollections({ itemsChanged: true });
        }
        assembled = renderAssembledPayload(activeBadge);
    }

    const fullPayload = assembled.tokens <= safeLimitTokens
        ? assembled.text
        : clampTextToTokenBudget(assembled.text, safeLimitTokens);

    const finalManifestDb = activeDbRef || preOpenedDb;
    if (gov.active && finalManifestDb && !verifiedManifestHash) {
        try {
            verifiedManifestHash = computeKnowledgeScopeManifest(finalManifestDb, {
                project: targetProject,
                category: normCategory,
                mode,
                exclude_drifted: gov.excludeDrifted,
                require_anchored: gov.requireAnchored,
                snapshot_ids: gov.hasSnapshotIds ? gov.snapshotSet : undefined,
                snapshot_nugget_keys: gov.hasSnapshotNuggets ? gov.snapshotNuggetSet : undefined,
                include_nuggets: gov.allowNuggets,
                allow_remote_hydra: gov.allowRemoteHydra,
                lock_corpus_index: gov.lockCorpusIndex,
                verify_live_file_hashes: gov.verifyLiveFileHashes
            }).manifest_hash;
        } catch (finalManErr) {
            return buildGovernanceBlockResponse(
                'MANIFEST_EVALUATION_ERROR',
                `Failed to finalize Knowledge-Scope Manifest digest: ${finalManErr.message}`
            );
        }
    }

    let diagnosticPool = null;
    if (_include_diagnostics === true) {
        const memPool = items.filter(it => it && it.type === 'memory');
        const byScore = [...memPool].sort((a, b) => (
            (b.score - a.score)
            || ((b._unclampedScore ?? b.score) - (a._unclampedScore ?? a.score))
            || compareMemoryItemIds(normalizeMemoryItemIdKey(b.id ?? ''), normalizeMemoryItemIdKey(a.id ?? ''))
        ));
        const denseSorted = [...memPool]
            .filter(it => Number(it.rawSemanticScore ?? it.semanticScore ?? 0) > 0)
            .sort((a, b) => Number(b.rawSemanticScore ?? b.semanticScore ?? 0) - Number(a.rawSemanticScore ?? a.semanticScore ?? 0));
        const lexSorted = [...memPool]
            .filter(it => Number(it.idfOverlap ?? 0) > 0)
            .sort((a, b) => Number(b.idfOverlap ?? 0) - Number(a.idfOverlap ?? 0));
        const spanSorted = [...memPool]
            .filter(it => Number(it._spanTightness ?? 0) > 0)
            .sort((a, b) => Number(b._spanTightness ?? 0) - Number(a._spanTightness ?? 0));

        const denseRankMap = new Map(denseSorted.map((it, idx) => [normalizeMemoryItemIdKey(it.id), idx + 1]));
        const lexRankMap = new Map(lexSorted.map((it, idx) => [normalizeMemoryItemIdKey(it.id), idx + 1]));
        const spanRankMap = new Map(spanSorted.map((it, idx) => [normalizeMemoryItemIdKey(it.id), idx + 1]));

        diagnosticPool = byScore.slice(0, 48).map((it) => {
            const k = normalizeMemoryItemIdKey(it.id);
            return {
                id: it.id,
                score: Number(Number(it.score || 0).toFixed(4)),
                denseRank: denseRankMap.get(k) ?? null,
                lexRank: lexRankMap.get(k) ?? null,
                spanRank: spanRankMap.get(k) ?? null
            };
        });
    }

    return {
        content: [{ type: "text", text: fullPayload }],
        citations: activeCitations,
        epistemic_status: epistemicStatus,
        conflicts,
        temporal_updates: temporalUpdates,
        chronological_order: chronologicalEvents.map(e => e.id),
        unattested_query_terms: unattestedQueryTerms,
        attribute_grounding: attributeGrounding,
        ...(gov.active
            ? {
                governance: {
                    active: true,
                    blocked: false,
                    block_reason: null,
                    expected_manifest_hash: gov.expectedManifestHash,
                    actual_manifest_hash: verifiedManifestHash,
                    filtered_drifted_ids: [...filteredDriftedIds].sort((a, b) => a - b),
                    filtered_out_of_scope_ids: [...filteredOutOfScopeIds].sort((a, b) => a - b),
                    filtered_unanchored_ids: [...filteredUnanchoredIds].sort((a, b) => a - b)
                }
            }
            : {}),
        ...(clueRetrySummary ? { clue_retry: clueRetrySummary } : {}),
        ...(diagnosticPool ? { retrieval_diagnostics: { ranked_pool: diagnosticPool } } : {}),
        ...(storageError ? { storage_error: storageError.message } : {})
    };
}
