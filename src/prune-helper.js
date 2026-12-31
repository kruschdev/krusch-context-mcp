/**
 * @module prune-helper
 * Stage-Aware Context Pruning Middleware (arXiv: 2608.08389).
 * Self-contained implementation for standalone public portability.
 */

import { sliceUtf16Safe } from './text-utils.js';
import { TECH_TWO_CHAR_TOKENS } from './retrieval-lexical.js';

/**
 * Pre-Retrieval Pruning: Cleans queries and removes conversational filler before search.
 * @param {string} query - Raw search query
 * @returns {string} Cleaned search query
 */
export function prunePreRetrieval(query) {
    if (!query || typeof query !== 'string') return query;
    let pruned = query
        .replace(/^(?:hey|hello|hi|greetings|dear|please)[,.\s]+/i, '')
        .replace(/^(?:could you please|can you please|would you kindly|would you please|i want you to|i need you to|tell me|show me)[,.\s]+/i, '')
        .replace(/\b(?:as we discussed earlier|like i mentioned before|as you know)\b/gi, '')
        .replace(/\b(?:thanks in advance|thank you very much|thank you|thanks|let me know what you think)[.!?\s]*$/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
    return pruned || query;
}

/**
 * Extracts a lowercase word set (words > 2 chars, numeric tokens, alphanumeric codes,
 * and whitelisted 2-char tech tokens) for Jaccard similarity.
 * @private
 */
function tokenizeWordSet(text = '') {
    if (!text) return new Set();
    return new Set(
        String(text)
            .toLowerCase()
            .split(/[^a-z0-9_]+/)
            .filter(w => w.length > 2 || /^\d+$/.test(w) || /^[a-z]\d+|\d+[a-z]$/i.test(w) || TECH_TWO_CHAR_TOKENS.has(w))
    );
}

function jaccardSimilaritySets(setA, setB) {
    if (!setA || !setB || setA.size === 0 || setB.size === 0) return 0;
    let inter = 0;
    for (const w of setA) {
        if (setB.has(w)) inter++;
    }
    const union = setA.size + setB.size - inter;
    return union === 0 ? 0 : inter / union;
}

/**
 * Computes word Jaccard similarity.
 * @private
 */
function computeSimilarity(textA = '', textB = '') {
    if (!textA || !textB) return 0;
    return jaccardSimilaritySets(tokenizeWordSet(textA), tokenizeWordSet(textB));
}

function assistantMatches(normA, normB) {
    if (!normA && !normB) return true;
    if (!normA || !normB) return false;
    return normA === normB;
}

function tokenizeOrderedWords(text = '') {
    if (!text) return [];
    return String(text)
        .toLowerCase()
        .split(/[^a-z0-9_]+/)
        .filter(w => w.length > 0);
}

function sharedTokenOrderMatches(seqA, seqB) {
    if (!Array.isArray(seqA) || !Array.isArray(seqB)) return true;
    const freqA = new Map();
    for (const w of seqA) freqA.set(w, (freqA.get(w) || 0) + 1);
    const freqB = new Map();
    for (const w of seqB) freqB.set(w, (freqB.get(w) || 0) + 1);
    const shared = new Set();
    for (const [w, cnt] of freqA) {
        if (cnt === freqB.get(w)) shared.add(w);
    }
    const orderA = seqA.filter(w => shared.has(w));
    const orderB = seqB.filter(w => shared.has(w));
    if (orderA.length !== orderB.length) return false;
    for (let i = 0; i < orderA.length; i++) {
        if (orderA[i] !== orderB[i]) return false;
    }
    return true;
}

/**
 * Post-Retrieval Pruning: Suppresses near-duplicate context items.
 * Precomputes word sets in O(K * L) to avoid repeated regex splitting in the pair loop.
 * Preserves structured turns whose ASSISTANT responses diverge, preserves distinct nugget
 * keys / item types, and preserves directional/ordered token relationships.
 * @param {Array<object>} items - Retrieved context chunks
 * @param {object} [options={}]
 * @param {number} [options.similarityThreshold=0.88]
 * @returns {Array<object>} Filtered items
 */
export function prunePostRetrieval(items = [], options = {}) {
    if (!Array.isArray(items) || items.length === 0) return [];
    const rawThreshold = options?.similarityThreshold ?? options?.redundancyThreshold;
    const threshold = (
        rawThreshold !== undefined &&
        rawThreshold !== null &&
        typeof rawThreshold !== 'boolean' &&
        !(typeof rawThreshold === 'string' && rawThreshold.trim() === '') &&
        Number.isFinite(Number(rawThreshold)) &&
        Number(rawThreshold) >= 0
    )
        ? Math.min(1, Number(rawThreshold))
        : 0.88;
    const result = [];
    const resultMeta = [];

    for (const item of items) {
        const itemType = typeof item?.type === 'string' ? item.type : null;
        const itemKey = (item && item.key !== undefined && item.key !== null) ? String(item.key) : null;
        const itemText = String(item?.content || item?.text || JSON.stringify(item));
        const userMatch = itemText.match(/\bUSER:\s*([\s\S]*?)(?:(?:\||\r?\n)\s*ASSISTANT:\s*([\s\S]*)|$)/i);
        const primaryText = userMatch ? userMatch[1] : itemText;
        const assistantNorm = (userMatch && userMatch[2])
            ? userMatch[2].replace(/\s+/g, ' ').trim().toLowerCase()
            : '';
        const setA = tokenizeWordSet(primaryText);
        const orderedSeqA = tokenizeOrderedWords(primaryText);
        let isDuplicate = false;
        if (itemType === 'nugget') {
            if (itemKey !== null) {
                for (let i = 0; i < resultMeta.length; i++) {
                    const prev = resultMeta[i];
                    if (prev.itemType === 'nugget' && prev.itemKey === itemKey) {
                        isDuplicate = true;
                        break;
                    }
                }
            }
        } else if (setA.size >= (userMatch ? 6 : 1)) {
            for (let i = 0; i < resultMeta.length; i++) {
                const prev = resultMeta[i];
                if (prev.itemType === 'nugget') continue;
                if (itemType && prev.itemType && itemType !== prev.itemType) continue;
                if (jaccardSimilaritySets(setA, prev.set) > threshold) {
                    if (!sharedTokenOrderMatches(orderedSeqA, prev.orderedSeq)) {
                        continue;
                    }
                    if (userMatch || prev.isStructured) {
                        if (assistantMatches(assistantNorm, prev.assistantNorm)) {
                            isDuplicate = true;
                            break;
                        }
                    } else {
                        isDuplicate = true;
                        break;
                    }
                }
            }
        }
        if (!isDuplicate) {
            result.push(item);
            resultMeta.push({
                set: setA,
                orderedSeq: orderedSeqA,
                itemType,
                itemKey,
                isStructured: Boolean(userMatch),
                assistantNorm
            });
        }
    }
    return result;
}

function condenseCodeBlocks(raw, maxKeep = 5) {
    if (!raw) return '';
    return String(raw).replace(/```([\w-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
        const label = lang ? `${lang} code` : 'code';
        const keep = code
            .split('\n')
            .map(l => l.trim())
            .filter(l => /^(CREATE|ALTER|ADD COLUMN|DROP|INSERT|SELECT|def |class |@app\.|revision|op\.|git |const |function |export )/i.test(l))
            .slice(0, maxKeep);
        return keep.length > 0 ? `[${label}: ${keep.join('; ')}]` : `[${label} block]`;
    });
}

/**
 * Pre-Synthesis Pruning: Strips boilerplate, condenses verbose code blocks, and balances
 * dialogue segments when a character budget (`options.maxChars`) is provided.
 * @param {string} text - Raw content text
 * @param {object} [options={}]
 * @param {number} [options.maxChars] - Optional maximum character budget
 * @returns {string} Condensed text
 */
export function prunePreSynthesis(text = '', options = {}) {
    if (typeof text !== 'string') return '';
    const boilerplatePatterns = [
        /Copyright\s+(?:\(c\)|©)?\s*\d{4}.*$/gim,
        /All\s+rights\s+reserved\.?/gim,
        /<!--[\s\S]*?-->/g
    ];
    let cleaned = text;
    for (const pat of boilerplatePatterns) {
        cleaned = cleaned.replace(pat, '');
    }

    const hasMaxChars = options?.maxChars !== undefined && options?.maxChars !== null;
    if (!hasMaxChars) {
        return cleaned;
    }
    const rawMax = options.maxChars;
    if (typeof rawMax === 'boolean' || (typeof rawMax === 'string' && rawMax.trim() === '')) {
        return cleaned;
    }
    const parsedMax = Number(rawMax);
    if (!Number.isFinite(parsedMax)) {
        return cleaned;
    }
    const maxChars = Math.floor(parsedMax);
    if (maxChars <= 0) {
        return '';
    }
    if (cleaned.length <= maxChars) {
        return cleaned;
    }

    // Check if the memory is a structured USER / ASSISTANT turn
    const turnMatch = cleaned.match(/^([\s\S]*?\bUSER:\s*)([\s\S]*?)(\s*(?:\||\r?\n)\s*ASSISTANT:\s*)([\s\S]*)$/i);
    if (turnMatch) {
        const prefix = turnMatch[1];
        const uRaw = turnMatch[2];
        const aSep = turnMatch[3].includes('|') ? ' | ASSISTANT: ' : '\nASSISTANT: ';
        const aRaw = turnMatch[4];
        const overhead = prefix.length + aSep.length;
        if (maxChars <= overhead + 4) {
            return sliceUtf16Safe(cleaned, maxChars);
        }
        const avail = maxChars - overhead;
        const uRatio = maxChars <= 260 ? 0.68 : 0.62;
        const uBudget = Math.max(0, Math.floor(avail * uRatio));
        const aBudget = Math.max(0, avail - uBudget);

        const uCondText = maxChars <= 360
            ? String(uRaw).replace(/```[\s\S]*?```/g, ' ')
            : condenseCodeBlocks(uRaw, 5);
        const uCondensed = uCondText.replace(/\s+/g, ' ').trim();
        let uFinal;
        if (uCondensed.length <= uBudget) {
            uFinal = uCondensed;
        } else {
            const uDateLines = uCondText
                .split('\n')
                .map(l => l.trim().replace(/^[-*]\s*/, '').replace(/\*\*/g, '').replace(/\s*\([^)]*\)/g, ''))
                .filter(l => /\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2}/i.test(l));
            if (uDateLines.length >= 2 && uBudget >= 220) {
                const dateSummary = uDateLines.join(' | ');
                const remHead = uBudget - dateSummary.length - 3;
                if (remHead >= 16) {
                    uFinal = `${sliceUtf16Safe(uCondensed, remHead)} | ${dateSummary}`;
                } else {
                    uFinal = sliceUtf16Safe(dateSummary, uBudget, true);
                }
            } else if (uBudget >= 16) {
                const headLen = Math.floor(uBudget * 0.78);
                const tailLen = Math.max(0, uBudget - headLen - 5);
                if (tailLen >= 2) {
                    uFinal = `${sliceUtf16Safe(uCondensed, headLen)} ... ${sliceUtf16Safe(uCondensed, tailLen, true)}`;
                } else {
                    uFinal = sliceUtf16Safe(uCondensed, uBudget);
                }
            } else {
                uFinal = sliceUtf16Safe(uCondensed, uBudget);
            }
        }

        const aCondText = condenseCodeBlocks(aRaw, 4);
        const aLines = aCondText.split('\n').map(l => l.trim()).filter(Boolean);
        const headingsAndDates = [];
        const priority = [];
        const secondary = [];
        for (const l of aLines) {
            const cleanLine = l.replace(/^#{1,6}\s*/, '').replace(/\*\*/g, '');
            if (/\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2}/i.test(l) || /^#{1,6}\s/.test(l)) {
                headingsAndDates.push(cleanLine);
            } else if (/^(\d+\.\s+|-\s+[A-Z])/i.test(l)) {
                priority.push(cleanLine);
            } else {
                secondary.push(cleanLine);
            }
        }
        const aCombined = [...headingsAndDates.slice(0, 14), ...priority.slice(0, 12), ...secondary.slice(0, 3)].join(' | ')
            .replace(/\s{2,}/g, ' ')
            .trim();
        const aFinal = sliceUtf16Safe(aCombined, aBudget);
        const assembled = `${prefix}${uFinal}${aSep}${aFinal}`;
        return assembled.length <= maxChars ? assembled : sliceUtf16Safe(assembled, maxChars);
    }

    return sliceUtf16Safe(cleaned, maxChars);
}

/**
 * Minimal non-redundant set cover selection for context packing.
 * @param {Array<{id: string, title?: string, content: string, score: number}>} candidates 
 * @param {string} query 
 * @param {number} [targetCount=5] 
 * @param {number} [redundancyThreshold=0.6] 
 * @returns {Array} Minimal covering set of candidates
 */
export function selectMinimalCoveringSet(candidates, query, targetCount = 5, redundancyThreshold = 0.6) {
    if (!Array.isArray(candidates) || candidates.length === 0) return [];
    const safeTarget = Number.isFinite(Number(targetCount)) ? Math.max(0, Math.floor(Number(targetCount))) : 5;
    if (safeTarget === 0) return [];
    const safeThreshold = Number.isFinite(Number(redundancyThreshold)) && Number(redundancyThreshold) >= 0
        ? Number(redundancyThreshold)
        : 0.6;

    const querySet = (typeof query === 'string' && query.trim().length > 0)
        ? tokenizeWordSet(query)
        : new Set();

    const ranked = candidates.map((item) => {
        const baseScore = Number.isFinite(Number(item?.score)) ? Number(item.score) : 0;
        const itemSet = tokenizeWordSet(item?.content || item?.text || '');
        const queryRel = querySet.size > 0 ? jaccardSimilaritySets(querySet, itemSet) : 0;
        return { item, combinedScore: baseScore + queryRel * 0.15, baseScore };
    }).sort((a, b) => (b.combinedScore - a.combinedScore) || (b.baseScore - a.baseScore));

    const sorted = ranked.map(entry => entry.item);
    const selected = [];

    for (const item of sorted) {
        if (selected.length >= safeTarget) break;
        let isRedundant = false;
        for (const sel of selected) {
            if (computeSimilarity(item.content, sel.content) >= safeThreshold) {
                isRedundant = true;
                break;
            }
        }
        if (!isRedundant) {
            selected.push(item);
        }
    }

    if (selected.length < safeTarget && sorted.length > selected.length) {
        for (const item of sorted) {
            if (!selected.includes(item)) {
                selected.push(item);
                if (selected.length >= safeTarget) break;
            }
        }
    }
    return selected;
}
