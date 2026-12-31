/**
 * @module retrieval-calibration
 * Pillar 4 (INV-V2-09): Zero-LLM Calibrated Multi-Arm Feature Fusion & Adaptive Relational Graph Probing.
 *
 * Grounded in:
 *   1. FERN ("Cross-Benchmark Retrieval with Frozen Retrievers and Learned Ranking", arXiv:2611.14477):
 *      Replaces uncalibrated raw-scale max/linear score saturation with within-query distributional
 *      z-score normalization, 4-arm Reciprocal Rank Agreement (Dense Vector, User-IDF, Full-IDF,
 *      and Minimum-Window Span Tightness), and cross-arm concordance while strictly preserving
 *      epistemic abstention thresholds (INV-V2-09A).
 *   2. SkinMind ("Agentic RAG with Human-Inspired Graph Probing", arXiv:2611.08935):
 *      Performs uncertainty-gated, multi-granularity relational graph probing across typed memory
 *      edges (provenance file anchors, INV-* rule codes, explicit #<id> cross-references, lineage
 *      links, and high-IDF structured tags) in pure CPU + SQLite (0 LLM calls, 0 network RPCs).
 */

import {
    getParsedEmbedding,
    cosineSimilarity,
    searchMemoryFts,
    buildFtsMatchQuery
} from './sqlite-engine.js';
import { calibrateQuerySimilarity } from './embedding-helper.js';
import {
    STOP_WORDS,
    GENERIC_INFRA_WORDS,
    META_QUERY_WORDS,
    stemToken,
    isSequenceOrderQuery
} from './retrieval-lexical.js';
import { computeResidualBridgeVector } from './retrieval-bridge.js';

const RRF_K = 60;
const MIN_STD_FLOOR = 0.04;
const EPISTEMIC_SAFE_FLOOR = 0.46;

export const DEFAULT_RETRIEVAL_HARNESS_CONFIG = Object.freeze({
    rrfK: 60,
    rrfWeight: 0.26,
    semZWeight: 0.22,
    idfZWeight: 0.16,
    spanWeight: 0.20,
    concordanceWeight: 0.12,
    priorWeight: 0.04,
    deltaScale: 0.16,
    frontierSlope: 0.11,
    submodularFacetBonus: 0.32,
    maxPanoramaTokens: 240,
    epistemicSafeFloor: EPISTEMIC_SAFE_FLOOR
});

function clampFiniteNumber(val, fallback, min, max) {
    if (typeof val === 'number') {
        if (!Number.isFinite(val)) return fallback;
        return Math.min(max, Math.max(min, val));
    }
    if (typeof val === 'string') {
        const trimmed = val.trim();
        if (trimmed === '') return fallback;
        const num = Number(trimmed);
        if (!Number.isFinite(num)) return fallback;
        return Math.min(max, Math.max(min, num));
    }
    return fallback;
}

/**
 * Projects a non-negative weight vector onto the bounded probability simplex:
 * sum(w_i) === 1 and min_i <= w_i <= max_i for every component.
 * Guarantees idempotent normalization without violating per-weight bounds.
 */
function projectBoundedSimplex(rawWeights, mins, maxs) {
    const n = rawWeights.length;
    const w = rawWeights.slice();
    const fixed = new Array(n).fill(false);

    let total = w.reduce((acc, v) => acc + v, 0);
    if (!Number.isFinite(total) || total <= 0) {
        return [
            DEFAULT_RETRIEVAL_HARNESS_CONFIG.rrfWeight,
            DEFAULT_RETRIEVAL_HARNESS_CONFIG.semZWeight,
            DEFAULT_RETRIEVAL_HARNESS_CONFIG.idfZWeight,
            DEFAULT_RETRIEVAL_HARNESS_CONFIG.spanWeight,
            DEFAULT_RETRIEVAL_HARNESS_CONFIG.concordanceWeight,
            DEFAULT_RETRIEVAL_HARNESS_CONFIG.priorWeight
        ];
    }

    // Normalize first so proportional ratios are preserved before enforcing bounds
    for (let i = 0; i < n; i++) w[i] = w[i] / total;

    for (let iter = 0; iter < n + 2; iter++) {
        let clampedAny = false;
        let fixedSum = 0;
        let freeSum = 0;
        for (let i = 0; i < n; i++) {
            if (fixed[i]) {
                fixedSum += w[i];
            } else {
                freeSum += w[i];
            }
        }
        const targetFree = Math.max(0, 1 - fixedSum);
        if (freeSum > 0) {
            const scale = targetFree / freeSum;
            for (let i = 0; i < n; i++) {
                if (!fixed[i]) w[i] *= scale;
            }
        } else {
            break;
        }
        for (let i = 0; i < n; i++) {
            if (fixed[i]) continue;
            if (w[i] < mins[i] - 1e-12) {
                w[i] = mins[i];
                fixed[i] = true;
                clampedAny = true;
            } else if (w[i] > maxs[i] + 1e-12) {
                w[i] = maxs[i];
                fixed[i] = true;
                clampedAny = true;
            }
        }
        if (!clampedAny) break;
    }

    // Water-fill any remaining mass deficit or surplus across ALL components with available headroom
    // (including those previously clamped to a min or max bound) so sum(w) === 1.0 and projection is idempotent.
    for (let pass = 0; pass < n * 2 + 4; pass++) {
        const currentSum = w.reduce((acc, v) => acc + v, 0);
        const delta = 1 - currentSum;
        if (Math.abs(delta) <= 1e-12) break;
        const increasing = delta > 0;
        const eligible = [];
        for (let i = 0; i < n; i++) {
            if (increasing ? w[i] < maxs[i] - 1e-12 : w[i] > mins[i] + 1e-12) {
                eligible.push(i);
            }
        }
        if (eligible.length === 0) break;
        let remaining = Math.abs(delta);
        while (remaining > 1e-12 && eligible.length > 0) {
            const share = remaining / eligible.length;
            let capped = false;
            for (let k = eligible.length - 1; k >= 0; k--) {
                const idx = eligible[k];
                const headroom = increasing ? (maxs[idx] - w[idx]) : (w[idx] - mins[idx]);
                if (headroom <= share + 1e-12) {
                    w[idx] = increasing ? maxs[idx] : mins[idx];
                    remaining -= Math.max(0, headroom);
                    eligible.splice(k, 1);
                    capped = true;
                }
            }
            if (!capped) {
                for (const idx of eligible) {
                    w[idx] += increasing ? share : -share;
                }
                remaining = 0;
            }
        }
    }

    const rounded = w.map(v => Number(v.toFixed(6)));
    // Absorb rounding residual across components with headroom so sum === 1.0 strictly and idempotently
    for (let rPass = 0; rPass < n + 4; rPass++) {
        const roundedSum = rounded.reduce((acc, v) => acc + v, 0);
        const residual = Number((1 - roundedSum).toFixed(6));
        if (residual === 0) break;
        const increasing = residual > 0;
        let bestIdx = -1;
        let bestHeadroom = 0;
        let bestVal = -Infinity;
        for (let i = 0; i < n; i++) {
            const headroom = increasing
                ? Number((maxs[i] - rounded[i]).toFixed(6))
                : Number((rounded[i] - mins[i]).toFixed(6));
            if (headroom > 1e-12 && (headroom > bestHeadroom + 1e-12 || (Math.abs(headroom - bestHeadroom) <= 1e-12 && rounded[i] > bestVal))) {
                bestHeadroom = headroom;
                bestVal = rounded[i];
                bestIdx = i;
            }
        }
        if (bestIdx < 0) break;
        const step = increasing
            ? Math.min(residual, bestHeadroom)
            : -Math.min(Math.abs(residual), bestHeadroom);
        rounded[bestIdx] = Number((rounded[bestIdx] + step).toFixed(6));
    }
    return rounded;
}

/**
 * Normalizes an evolvable MemRSI Retrieval Policy-Harness configuration (`arXiv:2611.36706`)
 * while strictly locking `EPISTEMIC_SAFE_FLOOR = 0.46` (`INV-V2-09A`) so harness search can
 * never weaken abstention safety.
 *
 * @param {object|null|undefined} rawConfig
 * @returns {Readonly<typeof DEFAULT_RETRIEVAL_HARNESS_CONFIG>}
 */
export function normalizeRetrievalHarnessConfig(rawConfig) {
    if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
        return DEFAULT_RETRIEVAL_HARNESS_CONFIG;
    }
    const readOwn = (k) => (Object.prototype.hasOwnProperty.call(rawConfig, k) ? rawConfig[k] : undefined);
    const rrfK = Math.round(
        clampFiniteNumber(readOwn('rrfK') ?? readOwn('rrf_k'), DEFAULT_RETRIEVAL_HARNESS_CONFIG.rrfK, 8, 200)
    );
    const rawWeights = [
        clampFiniteNumber(readOwn('rrfWeight') ?? readOwn('rrf_weight'), DEFAULT_RETRIEVAL_HARNESS_CONFIG.rrfWeight, 0.0, 100.0),
        clampFiniteNumber(readOwn('semZWeight') ?? readOwn('sem_z_weight'), DEFAULT_RETRIEVAL_HARNESS_CONFIG.semZWeight, 0.0, 100.0),
        clampFiniteNumber(readOwn('idfZWeight') ?? readOwn('idf_z_weight'), DEFAULT_RETRIEVAL_HARNESS_CONFIG.idfZWeight, 0.0, 100.0),
        clampFiniteNumber(readOwn('spanWeight') ?? readOwn('span_weight'), DEFAULT_RETRIEVAL_HARNESS_CONFIG.spanWeight, 0.0, 100.0),
        clampFiniteNumber(readOwn('concordanceWeight') ?? readOwn('concordance_weight'), DEFAULT_RETRIEVAL_HARNESS_CONFIG.concordanceWeight, 0.0, 100.0),
        clampFiniteNumber(readOwn('priorWeight') ?? readOwn('prior_weight'), DEFAULT_RETRIEVAL_HARNESS_CONFIG.priorWeight, 0.0, 100.0)
    ];
    const [rrfWeight, semZWeight, idfZWeight, spanWeight, concordanceWeight, priorWeight] = projectBoundedSimplex(
        rawWeights,
        [0.02, 0.02, 0.02, 0.02, 0.0, 0.0],
        [0.70, 0.70, 0.70, 0.70, 0.50, 0.30]
    );

    return Object.freeze({
        rrfK,
        rrfWeight,
        semZWeight,
        idfZWeight,
        spanWeight,
        concordanceWeight,
        priorWeight,
        deltaScale: Number(
            clampFiniteNumber(readOwn('deltaScale') ?? readOwn('delta_scale'), DEFAULT_RETRIEVAL_HARNESS_CONFIG.deltaScale, 0.06, 0.28).toFixed(6)
        ),
        frontierSlope: Number(
            clampFiniteNumber(readOwn('frontierSlope') ?? readOwn('frontier_slope'), DEFAULT_RETRIEVAL_HARNESS_CONFIG.frontierSlope, 0.02, 0.22).toFixed(6)
        ),
        submodularFacetBonus: Number(
            clampFiniteNumber(
                readOwn('submodularFacetBonus') ?? readOwn('submodular_facet_bonus'),
                DEFAULT_RETRIEVAL_HARNESS_CONFIG.submodularFacetBonus,
                0.08,
                0.60
            ).toFixed(6)
        ),
        maxPanoramaTokens: Math.round(
            clampFiniteNumber(
                readOwn('maxPanoramaTokens') ?? readOwn('max_panorama_tokens'),
                DEFAULT_RETRIEVAL_HARNESS_CONFIG.maxPanoramaTokens,
                80,
                480
            )
        ),
        // INV-V2-09A hard invariant: callers/evolvers can NEVER lower the epistemic abstention floor
        epistemicSafeFloor: EPISTEMIC_SAFE_FLOOR
    });
}

const INLINE_FILE_PATH_RE =
    /(?:^|[\s`"'(\[])((?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]+\.(?:m?js|cjs|tsx?|jsx?|py|sql|ya?ml|toml|rs|go|sh))(?=$|[\s`"')\].,:;!?#])/g;

const INVARIANT_CODE_RE =
    /\b((?:INV-[A-Z0-9]+(?:-[A-Z0-9.]+)*)|(?:CTX-\d{1,4})|(?:GH-EVO-\d{1,4})|(?:SEC-\d{1,4})|(?:ARCH-\d{1,4}))\b/g;

const EXPLICIT_MEMORY_ID_RE =
    /\b(?:memory|mem|rule|decision|invariant|lesson|bug|blocker|ref)\s*#(\d{1,7})\b/gi;

const GENERIC_TAG_RE = /^(?:session[\s_:-]*\d+|turn[\s_:-]*\d+|general|note|notes|default|misc|memory)$/i;

const CALIBRATION_VECTOR_DIM = 1024;
const DEFAULT_SELECT_COLS = 'id, category, content, tags, provenance, status, supersedes_id, superseded_by, invalidated_reason, created_at, updated_at, embedding, embedding_blob';
const ALLOWED_SELECT_COLS = new Set([
    'id', 'category', 'content', 'tags', 'provenance', 'status',
    'supersedes_id', 'superseded_by', 'invalidated_reason',
    'created_at', 'updated_at', 'embedding', 'embedding_blob', 'project'
]);

function isValidCalibrationVec1024(vec) {
    if (!vec || typeof vec.length !== 'number' || vec.length !== CALIBRATION_VECTOR_DIM) return false;
    const first = vec[0];
    if (typeof first !== 'number' || !Number.isFinite(first)) return false;
    let allSame = true;
    for (let i = 1; i < CALIBRATION_VECTOR_DIM; i++) {
        const val = vec[i];
        if (typeof val !== 'number' || !Number.isFinite(val)) return false;
        if (allSame && Math.abs(val - first) >= 1e-9) {
            allSame = false;
        }
    }
    return !allSame;
}

function sanitizeSelectCols(rawCols, dbHasProv = true) {
    const parts = String(rawCols || '').split(',').map(c => c.trim()).filter(Boolean);
    const safe = parts.filter(c => ALLOWED_SELECT_COLS.has(c) && (c !== 'provenance' || dbHasProv));
    if (safe.length > 0) return safe.join(', ');
    return DEFAULT_SELECT_COLS
        .split(',')
        .map(c => c.trim())
        .filter(c => c !== 'provenance' || dbHasProv)
        .join(', ');
}

function expandSpanQueryStems(queryStems) {
    const out = new Set();
    for (const raw of Array.isArray(queryStems) ? queryStems : []) {
        const clean = String(raw || '').toLowerCase().trim();
        if (!clean) continue;
        if (/[.-]/.test(clean)) {
            for (const part of clean.split(/[^a-z0-9_]+/)) {
                if (part.length >= 2) out.add(stemToken(part));
            }
        } else if (clean.length >= 2) {
            // Preserve already-stemmed non-compound tokens without double-stemming (e.g. 'clos' stays 'clos')
            out.add(clean);
        }
    }
    return [...out];
}

function expandRawTermsToStems(rawTerms) {
    const out = new Set();
    for (const raw of Array.isArray(rawTerms) ? rawTerms : []) {
        const clean = String(raw || '').toLowerCase().trim();
        if (!clean) continue;
        if (/[.-]/.test(clean)) {
            for (const part of clean.split(/[^a-z0-9_]+/)) {
                if (part.length >= 2) out.add(stemToken(part));
            }
        } else if (clean.length >= 2) {
            out.add(stemToken(clean));
        }
    }
    return [...out];
}

const relationalAnchorCache = new WeakMap();
const provenanceColumnSupportCache = new WeakMap();

/**
 * Checks once per SQLite handle whether `ide_agent_memory` exposes a `provenance` column.
 * Does not cache `false` on transient `PRAGMA` errors so subsequent calls can retry.
 *
 * @param {object} db
 * @returns {boolean}
 */
export function hasProvenanceColumn(db) {
    if (!db || typeof db.prepare !== 'function') return false;
    if (provenanceColumnSupportCache.has(db)) {
        return provenanceColumnSupportCache.get(db);
    }
    try {
        const cols = db.prepare(`PRAGMA table_info(ide_agent_memory)`).all();
        const supported = Array.isArray(cols) && cols.some(c => String(c?.name || '').toLowerCase() === 'provenance');
        provenanceColumnSupportCache.set(db, supported);
        return supported;
    } catch {
        return false;
    }
}

/**
 * Computes O(L) minimum-window token-span proximity for query stems inside `textLower`
 * (and optionally `userTextLower` for dialogue/structured clauses).
 *
 * @param {string} [textLower='']
 * @param {string[]} [queryStems=[]]
 * @param {string} [userTextLower='']
 * @returns {{
 *   matchedStemCount: number,
 *   coverageRatio: number,
 *   minWindowTokens: number,
 *   spanTightness: number
 * }}
 */
export function computeSpanProximityFeatures(textLower = '', queryStems = [], userTextLower = '') {
    const uniqueStems = expandSpanQueryStems(queryStems);
    if (uniqueStems.length === 0 || (!textLower && !userTextLower)) {
        return {
            matchedStemCount: 0,
            coverageRatio: 0,
            minWindowTokens: Infinity,
            spanTightness: 0
        };
    }

    const stemSet = new Set(uniqueStems);

    const scoreSingleText = (rawText) => {
        if (!rawText || typeof rawText !== 'string') {
            return { matchedStemCount: 0, coverageRatio: 0, minWindowTokens: Infinity, spanTightness: 0 };
        }
        const bounded = rawText.length <= 6000 ? rawText : rawText.slice(0, 6000);
        const rawTokens = bounded.split(/[^a-z0-9_]+/).filter(w => w.length >= 2);
        if (rawTokens.length === 0) {
            return { matchedStemCount: 0, coverageRatio: 0, minWindowTokens: Infinity, spanTightness: 0 };
        }

        /** @type {Array<{ pos: number, stem: string }>} */
        const hits = [];
        const allMatched = new Set();
        for (let idx = 0; idx < rawTokens.length; idx++) {
            const st = stemToken(rawTokens[idx]);
            if (stemSet.has(st)) {
                hits.push({ pos: idx, stem: st });
                allMatched.add(st);
            }
        }

        const matchedStemCount = allMatched.size;
        if (matchedStemCount === 0) {
            return { matchedStemCount: 0, coverageRatio: 0, minWindowTokens: Infinity, spanTightness: 0 };
        }

        const coverageRatio = matchedStemCount / uniqueStems.length;
        if (matchedStemCount === 1) {
            const singleTightness = uniqueStems.length === 1 ? 0.85 : coverageRatio * 0.45;
            return {
                matchedStemCount: 1,
                coverageRatio,
                minWindowTokens: 1,
                spanTightness: singleTightness
            };
        }

        // Two-pointer O(H) minimum token window covering all `matchedStemCount` distinct query stems
        const counts = new Map();
        let distinctInWindow = 0;
        let left = 0;
        let minWindowTokens = Infinity;

        for (let right = 0; right < hits.length; right++) {
            const rStem = hits[right].stem;
            const prev = counts.get(rStem) || 0;
            if (prev === 0) distinctInWindow++;
            counts.set(rStem, prev + 1);

            while (distinctInWindow === matchedStemCount && left <= right) {
                const spanTokens = hits[right].pos - hits[left].pos + 1;
                if (spanTokens < minWindowTokens) {
                    minWindowTokens = spanTokens;
                }
                const lStem = hits[left].stem;
                const nextCnt = (counts.get(lStem) || 1) - 1;
                if (nextCnt === 0) {
                    counts.delete(lStem);
                    distinctInWindow--;
                } else {
                    counts.set(lStem, nextCnt);
                }
                left++;
            }
        }

        const excessSlack = Math.max(0, minWindowTokens - matchedStemCount);
        const windowTightness = coverageRatio / (1 + 0.16 * excessSlack);
        const docFocus = coverageRatio * Math.min(1, (matchedStemCount * 2.2) / Math.max(4, rawTokens.length));
        const spanTightness = Math.min(1, 0.82 * windowTightness + 0.18 * docFocus);
        return {
            matchedStemCount,
            coverageRatio,
            minWindowTokens,
            spanTightness
        };
    };

    const fullFeat = scoreSingleText(textLower);
    if (!userTextLower) {
        return fullFeat;
    }
    const userFeat = scoreSingleText(userTextLower);
    if (userFeat.spanTightness >= fullFeat.spanTightness) {
        return userFeat;
    }
    const bestCountFeat = userFeat.matchedStemCount > fullFeat.matchedStemCount ? userFeat : fullFeat;
    const minWindowTokens = Number.isFinite(bestCountFeat.minWindowTokens)
        ? Math.max(bestCountFeat.matchedStemCount, bestCountFeat.minWindowTokens)
        : Infinity;
    return {
        matchedStemCount: bestCountFeat.matchedStemCount,
        coverageRatio: bestCountFeat.coverageRatio,
        minWindowTokens,
        spanTightness: 0.62 * userFeat.spanTightness + 0.38 * fullFeat.spanTightness
    };
}

function normalizeModuleAnchor(rawPath) {
    const clean = String(rawPath || '')
        .trim()
        .replace(/^file:\/\//i, '')
        .replace(/^\.?\//, '')
        .replace(/#L\d+(?:-L?\d+)?$/i, '')
        .toLowerCase();
    if (!clean || clean.length < 4) return [];
    const parts = clean.split('/').filter(Boolean);
    if (parts.length === 0) return [];
    const base = parts[parts.length - 1];
    // Ignore overly generic filenames when bare, unless qualified by parent dir
    const isGenericBase = /^(?:index|main|app|server|utils|helpers|config|types|schema|readme|spec|test)\.[a-z0-9]+$/i.test(base);
    const anchors = [];
    if (parts.length >= 2) {
        anchors.push(`${parts[parts.length - 2]}/${base}`);
    }
    if (!isGenericBase) {
        anchors.push(base);
    }
    return [...new Set(anchors)];
}

/**
 * Extracts typed relational graph anchors (`provenanceFiles`, `invariantCodes`,
 * `explicitMemoryIds`, `structuredTags`) from a memory row or scored item.
 *
 * @param {object} row
 * @returns {{
 *   provenanceFiles: string[],
 *   invariantCodes: string[],
 *   explicitMemoryIds: number[],
 *   structuredTags: string[]
 * }}
 */
export function extractRelationalGraphAnchors(row) {
    if (!row || typeof row !== 'object') {
        return { provenanceFiles: [], invariantCodes: [], explicitMemoryIds: [], structuredTags: [] };
    }
    const cached = relationalAnchorCache.get(row);
    if (cached) return cached;

    const rawContent = String(row.content || '');
    const selfId = Number(row.id);
    const fileSet = new Set();
    const invSet = new Set();
    const idSet = new Set();
    const tagSet = new Set();

    // 1. Provenance JSON anchor
    if (row.provenance) {
        try {
            const prov = typeof row.provenance === 'string' ? JSON.parse(row.provenance) : row.provenance;
            if (prov && typeof prov.file === 'string') {
                for (const anchor of normalizeModuleAnchor(prov.file)) {
                    fileSet.add(anchor);
                }
            }
        } catch {
            // Ignore malformed provenance JSON
        }
    }

    // 2. Inline file/module paths in content
    if (rawContent) {
        INLINE_FILE_PATH_RE.lastIndex = 0;
        let fm;
        while ((fm = INLINE_FILE_PATH_RE.exec(rawContent)) !== null) {
            for (const anchor of normalizeModuleAnchor(fm[1])) {
                fileSet.add(anchor);
            }
        }

        // 3. Invariant / rule identifiers (case-sensitive uppercase codes)
        INVARIANT_CODE_RE.lastIndex = 0;
        let im;
        while ((im = INVARIANT_CODE_RE.exec(rawContent)) !== null) {
            invSet.add(im[1].toUpperCase());
        }

        // 4. Explicit cross-memory citations (requires explicit noun/ref prefix)
        EXPLICIT_MEMORY_ID_RE.lastIndex = 0;
        let mm;
        while ((mm = EXPLICIT_MEMORY_ID_RE.exec(rawContent)) !== null) {
            const refId = Number(mm[1]);
            if (Number.isFinite(refId) && refId > 0 && refId !== selfId) {
                idSet.add(refId);
            }
        }
    }

    // Direct lineage pointers
    for (const linId of [row.supersedes_id, row.superseded_by]) {
        const n = Number(linId);
        if (Number.isFinite(n) && n > 0 && n !== selfId) {
            idSet.add(n);
        }
    }

    // 5. Structured tags
    if (row.tags) {
        const rawTags = String(row.tags).trim();
        let parsedTags = [];
        if (rawTags.startsWith('[')) {
            try {
                const arr = JSON.parse(rawTags);
                if (Array.isArray(arr)) parsedTags = arr.map(x => String(x || ''));
            } catch {
                parsedTags = rawTags.split(/[,;|]+/);
            }
        } else {
            parsedTags = rawTags.split(/[,;|]+/);
        }
        for (const rawT of parsedTags) {
            const cleanT = rawT.trim().toLowerCase().replace(/^["']+|["']+$/g, '');
            if (
                cleanT.length >= 3 &&
                cleanT.length <= 48 &&
                !GENERIC_TAG_RE.test(cleanT) &&
                !STOP_WORDS.has(cleanT) &&
                !GENERIC_INFRA_WORDS.has(cleanT) &&
                !META_QUERY_WORDS.has(cleanT)
            ) {
                tagSet.add(cleanT);
            }
        }
    }

    const result = {
        provenanceFiles: [...fileSet],
        invariantCodes: [...invSet],
        explicitMemoryIds: [...idSet],
        structuredTags: [...tagSet]
    };
    relationalAnchorCache.set(row, result);
    return result;
}

function computeMeanAndStd(values) {
    if (!Array.isArray(values) || values.length === 0) {
        return { mean: 0, std: MIN_STD_FLOOR };
    }
    let sum = 0;
    for (let i = 0; i < values.length; i++) sum += values[i];
    const mean = sum / values.length;
    let sq = 0;
    for (let i = 0; i < values.length; i++) {
        const d = values[i] - mean;
        sq += d * d;
    }
    const std = Math.max(MIN_STD_FLOOR, Math.sqrt(sq / values.length));
    return { mean, std };
}

function buildPositiveArmRanks(items, getter) {
    const valid = [];
    for (let i = 0; i < items.length; i++) {
        const v = parseFiniteNum(getter(items[i]), 0);
        if (Number.isFinite(v) && v > 1e-6) {
            valid.push({ idx: i, val: v, id: parseFiniteNum(items[i]?.id, 0) });
        }
    }
    valid.sort((a, b) => {
        const diff = b.val - a.val;
        if (Math.abs(diff) > 1e-9) return diff;
        return b.id - a.id;
    });
    const ranks = new Map();
    for (let r = 0; r < valid.length; r++) {
        ranks.set(valid[r].idx, r + 1);
    }
    return ranks;
}

/**
 * Applies Zero-LLM Calibrated Multi-Arm Feature Fusion (FERN, arXiv:2611.14477) across scored
 * memory candidates. Normalizes incompatible per-query cosine and lexical distributions via
 * bounded z-scores, 4-arm RRF consensus, and minimum-window span proximity while strictly
 * preserving epistemic abstention floors (`INV-V2-09A`).
 *
 * @param {Array<object>} [candidates=[]]
 * @param {object} [options={}]
 * @param {string[]} [options.evalStems=[]]
 * @param {string[]} [options.distinctiveStems=[]]
 * @param {boolean} [options.hasRealQueryEmbedding=false]
 * @param {boolean} [options.knowledgeUpdateMode=false]
 * @param {boolean} [options.isBroadQuery=false]
 * @returns {{
 *   calibratedCount: number,
 *   activeArms: number,
 *   topFernScore: number
 * }}
 */
export function calibrateMultiArmFusion(candidates = [], options = {}) {
    if (!Array.isArray(candidates) || candidates.length < 2) {
        return { calibratedCount: 0, activeArms: 0, topFernScore: 0 };
    }

    const {
        evalStems = [],
        distinctiveStems = [],
        hasRealQueryEmbedding = false,
        knowledgeUpdateMode = false,
        isBroadQuery = false,
        harnessConfig = null
    } = options;

    const resolvedCfg = harnessConfig ? normalizeRetrievalHarnessConfig(harnessConfig) : DEFAULT_RETRIEVAL_HARNESS_CONFIG;
    const activeRrfK = resolvedCfg.rrfK;

    const queryStems = distinctiveStems.length > 0 ? distinctiveStems : evalStems;

    // 1. Extract per-candidate multi-arm feature vector (finite-guarded to avoid NaN pool poisoning)
    const features = candidates.map((item) => {
        const rawSem = hasRealQueryEmbedding
            ? parseFiniteNum(item.rawSemanticScore ?? item.semanticScore, 0)
            : 0;
        const calSem = hasRealQueryEmbedding
            ? parseFiniteNum(item.semanticScore, 0)
            : 0;
        const userOverlap = parseFiniteNum(item.userOverlap, 0);
        const idfOverlap = parseFiniteNum(item.idfOverlap, 0);

        const lowerContent = typeof item._lowerContent === 'string'
            ? item._lowerContent
            : String(item.content || '').toLowerCase();
        const userRaw = typeof item._userRaw === 'string' ? item._userRaw : '';

        const span = computeSpanProximityFeatures(lowerContent, queryStems, userRaw);
        item._spanTightness = span.spanTightness;
        item._minSpanTokens = span.minWindowTokens;

        let distHits = 0;
        if (distinctiveStems.length > 0) {
            const stems = item._stems instanceof Set ? item._stems : null;
            for (const ds of distinctiveStems) {
                const expandedDs = expandSpanQueryStems([ds]);
                if (expandedDs.length > 0 && stems && expandedDs.every(s => stems.has(s))) {
                    distHits++;
                } else if (!stems && lowerContent.includes(ds)) {
                    distHits++;
                }
            }
        }
        const distinctiveCoverage = distinctiveStems.length > 0
            ? distHits / distinctiveStems.length
            : span.coverageRatio;

        let structuralPrior = 0;
        if (item.category === 'invariant' || item._isStandingDirective) {
            structuralPrior += 0.35;
        }
        if (knowledgeUpdateMode && item._hasStateTransition) {
            structuralPrior += 0.40;
        }
        if (Array.isArray(item.lineage) && item.lineage.length > 1) {
            structuralPrior += 0.25;
        }

        return {
            id: parseFiniteNum(item.id, 0),
            rawSem,
            calSem,
            userOverlap,
            idfOverlap,
            spanTightness: parseFiniteNum(span.spanTightness, 0),
            distinctiveCoverage,
            structuralPrior: Math.min(1, structuralPrior)
        };
    });

    // 2. Compute within-query distributional statistics over active candidate pool
    const semStats = computeMeanAndStd(features.map(f => f.rawSem));
    const idfStats = computeMeanAndStd(features.map(f => f.idfOverlap));
    const spanStats = computeMeanAndStd(features.map(f => f.spanTightness));

    // 3. Build 4-arm Reciprocal Rank maps (only positive non-zero signals participate)
    const semRanks = hasRealQueryEmbedding
        ? buildPositiveArmRanks(features, f => f.rawSem)
        : new Map();
    const userRanks = buildPositiveArmRanks(features, f => f.userOverlap);
    const idfRanks = buildPositiveArmRanks(features, f => f.idfOverlap);
    const spanRanks = buildPositiveArmRanks(features, f => f.spanTightness);

    const activeArms =
        (semRanks.size > 0 ? 1 : 0) +
        (userRanks.size > 0 ? 1 : 0) +
        (idfRanks.size > 0 ? 1 : 0) +
        (spanRanks.size > 0 ? 1 : 0);

    if (activeArms === 0) {
        return { calibratedCount: 0, activeArms: 0, topFernScore: 0 };
    }

    const maxPossibleRrf = activeArms / (activeRrfK + 1);
    let calibratedCount = 0;
    let topFernScore = 0;

    const nonSemSum = resolvedCfg.rrfWeight + resolvedCfg.idfZWeight + resolvedCfg.spanWeight + resolvedCfg.priorWeight;
    const lexRrfW = nonSemSum > 0 ? resolvedCfg.rrfWeight / nonSemSum : 0.393939;
    const lexIdfW = nonSemSum > 0 ? resolvedCfg.idfZWeight / nonSemSum : 0.242424;
    const lexSpanW = nonSemSum > 0 ? resolvedCfg.spanWeight / nonSemSum : 0.303030;
    const lexPriorW = nonSemSum > 0 ? resolvedCfg.priorWeight / nonSemSum : 0.060606;

    const fernScores = new Float64Array(candidates.length);
    for (let i = 0; i < candidates.length; i++) {
        const item = candidates[i];
        const f = features[i];

        let rrfRaw = 0;
        if (semRanks.has(i)) rrfRaw += 1 / (activeRrfK + semRanks.get(i));
        if (userRanks.has(i)) rrfRaw += 1 / (activeRrfK + userRanks.get(i));
        if (idfRanks.has(i)) rrfRaw += 1 / (activeRrfK + idfRanks.get(i));
        if (spanRanks.has(i)) rrfRaw += 1 / (activeRrfK + spanRanks.get(i));
        const rrfNorm = maxPossibleRrf > 0 ? Math.min(1, rrfRaw / maxPossibleRrf) : 0;

        const zSemUnit = hasRealQueryEmbedding
            ? 0.5 * (Math.tanh((f.rawSem - semStats.mean) / (2 * semStats.std)) + 1)
            : 0.5;
        const zIdfUnit = 0.5 * (Math.tanh((f.idfOverlap - idfStats.mean) / (2 * idfStats.std)) + 1);
        const zSpanUnit = 0.5 * (Math.tanh((f.spanTightness - spanStats.mean) / (2 * spanStats.std)) + 1);

        const lexicalStrength = Math.max(f.idfOverlap, f.spanTightness, f.userOverlap);
        const concordance = hasRealQueryEmbedding
            ? Math.sqrt(Math.max(0, f.calSem) * Math.max(0, lexicalStrength))
            : lexicalStrength;

        const fernScore = hasRealQueryEmbedding
            ? (
                resolvedCfg.rrfWeight * rrfNorm +
                resolvedCfg.semZWeight * zSemUnit +
                resolvedCfg.idfZWeight * zIdfUnit +
                resolvedCfg.spanWeight * (0.68 * f.spanTightness + 0.32 * zSpanUnit) +
                resolvedCfg.concordanceWeight * concordance +
                resolvedCfg.priorWeight * f.structuralPrior
            )
            : (
                lexRrfW * rrfNorm +
                lexIdfW * zIdfUnit +
                lexSpanW * (0.68 * f.spanTightness + 0.32 * zSpanUnit) +
                lexPriorW * f.structuralPrior
            );

        fernScores[i] = fernScore;
        item._fernScore = fernScore;
        const baseRaw = parseFiniteNum(item.rawScore ?? item.score, 0);
        if (baseRaw >= EPISTEMIC_SAFE_FLOOR && !item._isEntityOnlyIsotropicNeighbor && fernScore > topFernScore) {
            topFernScore = fernScore;
        }
    }

    for (let i = 0; i < candidates.length; i++) {
        const item = candidates[i];
        const fernScore = fernScores[i];
        const baseRaw = parseFiniteNum(item.rawScore ?? item.score, 0);
        // INV-V2-09A: Never lift ungrounded / low-support candidates across epistemic abstention gates
        if (baseRaw < EPISTEMIC_SAFE_FLOOR || item._isEntityOnlyIsotropicNeighbor) {
            continue;
        }

        // Centered bounded rank adjustment + frontier-relative de-saturation for ceiling-clamped top ties
        const centeredSignal = fernScore - (isBroadQuery ? 0.44 : 0.46);
        const rawDelta = centeredSignal * resolvedCfg.deltaScale;
        const boundedDelta = Math.max(-0.022, Math.min(0.082, rawDelta));
        const itemCeiling = (knowledgeUpdateMode && item._hasStateTransition) ? 1.0 : 0.995;
        const preCapCeiling = baseRaw < 0.50 ? Math.min(itemCeiling, 0.4999) : itemCeiling;
        const frontierGap = Math.max(0, topFernScore - fernScore);
        const frontierRelief = baseRaw >= 0.85 ? Math.min(0.045, frontierGap * resolvedCfg.frontierSlope) : 0;

        item._unclampedScore =
            parseFiniteNum(item._unclampedScore, baseRaw) +
            boundedDelta +
            0.22 * fernScore -
            0.14 * frontierGap;
        const currentScore = parseFiniteNum(item.score, baseRaw);
        const rawTarget = Math.min(preCapCeiling, currentScore + boundedDelta) - frontierRelief;
        const adjusted = baseRaw < 0.50
            ? Math.max(EPISTEMIC_SAFE_FLOOR, Math.min(0.4999, rawTarget))
            : Math.max(EPISTEMIC_SAFE_FLOOR, rawTarget);
        // Keep pre-calibration item.rawScore strictly immutable (C4-01)
        item.score = adjusted;
        calibratedCount++;
    }

    return {
        calibratedCount,
        activeArms,
        topFernScore: Number(topFernScore.toFixed(4))
    };
}

/**
 * Uncertainty-Gated Multi-Granularity Relational Graph Probe (SkinMind, arXiv:2611.08935).
 * Traverses typed engineering & episodic graph edges (`EXPLICIT_ID_REF`, `INVARIANT_CODE_EDGE`,
 * `PROVENANCE_FILE_EDGE`, `STRUCTURED_TAG_EDGE`) from grounded Hop-1 seeds in SQLite + CPU,
 * rescuing linked rules/root-causes even when stores lack `[Session N]` dialogue brackets.
 *
 * @param {object} db - Synchronous node:sqlite DatabaseSync handle
 * @param {object} [options={}]
 * @returns {{
 *   ok: boolean,
 *   triggered: boolean,
 *   uncertaintyScore: number,
 *   probedEdgeCount: number,
 *   rescuedRows: Array<object>,
 *   relationalBoostById: Map<number, { bonus: number, probeScore: number, edgeTypes: string[], matchedUncoveredStems: string[] }>
 * }}
 */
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

export function probeRelationalMemoryGraph(db, options = {}) {
    const {
        rawQuery = '',
        queryEmbedding = null,
        hasRealQueryEmbedding = false,
        distinctiveTerms = [],
        distinctiveStems = [],
        evalStems = [],
        hop1Items = [],
        candidateMap = new Map(),
        allCandidateRows = [],
        normCategory = null,
        project = null,
        selectCols = DEFAULT_SELECT_COLS
    } = options || {};

    const emptyResult = (ok = true) => ({
        ok,
        triggered: false,
        uncertaintyScore: 0,
        probedEdgeCount: 0,
        rescuedRows: [],
        relationalBoostById: new Map()
    });

    if (
        !db ||
        !Array.isArray(hop1Items) ||
        hop1Items.length === 0 ||
        isSequenceOrderQuery(rawQuery)
    ) {
        return emptyResult();
    }

    const scopeProject = (typeof project === 'string' && project.trim()) ? project.trim() : null;
    let hasProjCol = false;
    try {
        hasProjCol = hasMemoryProjectColumn(db);
    } catch {
        return emptyResult(false);
    }
    const isRowProjectAllowed = (row) => {
        if (!hasProjCol) return true;
        if (row?.project === undefined) return false;
        if (scopeProject) return row.project === scopeProject || row.project === null;
        return row.project === null;
    };
    const dbHasProv = hasProvenanceColumn(db);
    const baseSafeSelectCols = sanitizeSelectCols(selectCols, dbHasProv);
    const safeSelectCols = (hasProjCol && !baseSafeSelectCols.split(',').map(c => c.trim()).includes('project'))
        ? `project, ${baseSafeSelectCols}`
        : baseSafeSelectCols;

    const sortedHop1 = [...hop1Items]
        .filter(it => it && !it._isEntityOnlyIsotropicNeighbor)
        .sort((a, b) => {
            const uDiff = parseFiniteNum(b?._unclampedScore ?? b?.score, 0) - parseFiniteNum(a?._unclampedScore ?? a?.score, 0);
            if (Math.abs(uDiff) > 1e-9) return uDiff;
            return parseFiniteNum(b?.id, 0) - parseFiniteNum(a?.id, 0);
        });

    const top1 = sortedHop1[0];
    const top1Base = parseFiniteNum(top1?.rawScore ?? top1?.score, 0);
    // Epistemic Abstention Gate: never probe graph edges if eligible Hop-1 lacks grounded support
    if (!top1 || top1Base < 0.52) {
        return emptyResult();
    }

    const topSeeds = sortedHop1
        .filter(it => parseFiniteNum(it?.rawScore ?? it?.score, 0) >= 0.50)
        .slice(0, 5);
    if (topSeeds.length === 0) {
        return emptyResult();
    }

    // 1. Compute Hop-1 Uncertainty & Uncovered Query Stems
    const coveredByTopSeeds = new Set();
    for (const seed of topSeeds.slice(0, 3)) {
        const srcRow = (candidateMap instanceof Map ? candidateMap.get(Number(seed.id)) : null) || seed;
        const stems = seed._stems instanceof Set
            ? seed._stems
            : new Set(String(srcRow?.content || '').toLowerCase().split(/[^a-z0-9_]+/).filter(w => w.length >= 2).map(stemToken));
        for (const st of stems) coveredByTopSeeds.add(st);
    }

    const rawTargetStems = distinctiveStems.length > 0 ? distinctiveStems : evalStems;
    const targetStems = distinctiveStems.length > 0 || evalStems.length > 0
        ? expandSpanQueryStems(rawTargetStems)
        : expandRawTermsToStems(distinctiveTerms);
    const uncoveredStems = targetStems.filter(st => st && !coveredByTopSeeds.has(st));
    const uncoveredRatio = targetStems.length > 0 ? uncoveredStems.length / targetStems.length : 0;

    const top4Score = sortedHop1.length >= 4
        ? parseFiniteNum(sortedHop1[3]?.score, 0)
        : 0;
    const scoreDispersion = top4Score > 0 ? Math.max(0, 1 - Math.min(1, (parseFiniteNum(top1.score, 0) - top4Score) / 0.18)) : 0.25;

    // 2. Harvest Typed Relational Graph Edges from Top Seeds
    const seedIdSet = new Set(topSeeds.map(s => Number(s.id)));
    const topSeed0Id = Number(topSeeds[0]?.id);
    const topSeed1Id = topSeeds[1] ? Number(topSeeds[1].id) : NaN;
    const explicitTargetIds = new Map(); // targetId -> seedWeight
    const invariantEdgeWeights = new Map(); // invCode -> seedWeight
    const fileEdgeWeights = new Map(); // fileAnchor -> seedWeight
    const tagEdgeWeights = new Map(); // tag -> seedWeight

    // Compute document frequencies of files/tags across candidate pool so overly common tags don't fan out noisily
    // Also detect reverse ID citations so seeds without outgoing links still probe REVERSE_ID_REF edges (S5-15)
    const corpusN = Math.max(1, allCandidateRows.length);
    const fileDf = new Map();
    const tagDf = new Map();
    let reverseRefCandidateCount = 0;
    for (let i = 0; i < allCandidateRows.length; i++) {
        const row = allCandidateRows[i];
        const anchors = extractRelationalGraphAnchors(row);
        for (const f of anchors.provenanceFiles) fileDf.set(f, (fileDf.get(f) || 0) + 1);
        for (const t of anchors.structuredTags) tagDf.set(t, (tagDf.get(t) || 0) + 1);
        if (!seedIdSet.has(Number(row?.id))) {
            for (const refId of anchors.explicitMemoryIds) {
                if (refId === topSeed0Id || refId === topSeed1Id) {
                    reverseRefCandidateCount++;
                    break;
                }
            }
        }
    }
    const maxFileDf = Math.max(5, Math.floor(corpusN * 0.18));
    const maxTagDf = Math.max(4, Math.floor(corpusN * 0.12));

    for (let sIdx = 0; sIdx < topSeeds.length; sIdx++) {
        const seed = topSeeds[sIdx];
        const srcRow = (candidateMap instanceof Map ? candidateMap.get(Number(seed.id)) : null) || seed;
        const rankDecay = Math.max(0.55, 1 - sIdx * 0.12);
        const seedWeight = parseFiniteNum(seed.score, 0.6) * rankDecay;
        const anchors = extractRelationalGraphAnchors(srcRow);

        if (sIdx < 3) {
            for (const targetId of anchors.explicitMemoryIds) {
                if (!seedIdSet.has(targetId)) {
                    explicitTargetIds.set(targetId, Math.max(explicitTargetIds.get(targetId) || 0, seedWeight));
                }
            }
            for (const inv of anchors.invariantCodes) {
                invariantEdgeWeights.set(inv, Math.max(invariantEdgeWeights.get(inv) || 0, seedWeight));
            }
            for (const fileAnchor of anchors.provenanceFiles) {
                if ((fileDf.get(fileAnchor) || 0) <= maxFileDf) {
                    fileEdgeWeights.set(fileAnchor, Math.max(fileEdgeWeights.get(fileAnchor) || 0, seedWeight));
                }
            }
        }
        if (uncoveredStems.length > 0) {
            for (const tag of anchors.structuredTags) {
                if ((tagDf.get(tag) || 0) <= maxTagDf) {
                    tagEdgeWeights.set(tag, Math.max(tagEdgeWeights.get(tag) || 0, seedWeight * 0.85));
                }
            }
        }
    }

    const probedEdgeCount =
        explicitTargetIds.size +
        invariantEdgeWeights.size +
        fileEdgeWeights.size +
        tagEdgeWeights.size +
        reverseRefCandidateCount;

    const uncertaintyScore = Number(
        Math.min(1, 0.55 * uncoveredRatio + 0.25 * scoreDispersion + (probedEdgeCount > 0 ? 0.20 : 0)).toFixed(4)
    );

    if (probedEdgeCount === 0) {
        return emptyResult();
    }

    // Trigger only when direct structural edges exist OR Hop-1 leaves query facets uncovered
    const hasHighPrecisionStructuralEdge =
        explicitTargetIds.size > 0 ||
        invariantEdgeWeights.size > 0 ||
        fileEdgeWeights.size > 0 ||
        reverseRefCandidateCount > 0;
    if (!hasHighPrecisionStructuralEdge && uncoveredStems.length === 0) {
        return emptyResult();
    }

    // 3. Off-Scan SQLite Graph Rescue (explicit IDs + FTS5 lookup on invariant/file/uncovered tokens)
    const rescuedRows = [];
    const seenRescueIds = new Set();
    let hadSqlError = false;

    const missingExplicitIds = [...explicitTargetIds.keys()].filter(
        id => !(candidateMap instanceof Map && candidateMap.has(id))
    );
    if (missingExplicitIds.length > 0) {
        try {
            const boundedIds = missingExplicitIds.slice(0, 16);
            const placeholders = boundedIds.map(() => '?').join(',');
            let idSql = `SELECT ${safeSelectCols} FROM ide_agent_memory WHERE id IN (${placeholders}) AND status = 'ACTIVE'`;
            const idParams = [...boundedIds];
            if (hasProjCol) {
                if (scopeProject) {
                    idSql += ` AND (project = ? OR project IS NULL)`;
                    idParams.push(scopeProject);
                } else {
                    idSql += ` AND project IS NULL`;
                }
            }
            if (normCategory) {
                idSql += ` AND category = ?`;
                idParams.push(normCategory);
            }
            for (const row of db.prepare(idSql).all(...idParams)) {
                if (!isRowProjectAllowed(row)) continue;
                const numId = Number(row.id);
                if (!candidateMap.has(numId) && !seenRescueIds.has(numId)) {
                    seenRescueIds.add(numId);
                    rescuedRows.push(row);
                }
            }
        } catch {
            hadSqlError = true;
        }
    }

    if (fileEdgeWeights.size > 0 && dbHasProv && allCandidateRows.length >= 25) {
        try {
            const fileBasenames = [...new Set(
                [...fileEdgeWeights.keys()].map(f => f.split('/').pop()).filter(Boolean)
            )].slice(0, 6);
            if (fileBasenames.length > 0) {
                const likeClauses = fileBasenames.map(() => `LOWER(provenance) LIKE ? ESCAPE '\\'`);
                const likeParams = fileBasenames.map(fn => `%${fn.replace(/[\\%_]/g, '\\$&')}%`);
                let provSql = `SELECT ${safeSelectCols} FROM ide_agent_memory WHERE status = 'ACTIVE' AND provenance IS NOT NULL AND (${likeClauses.join(' OR ')})`;
                if (hasProjCol) {
                    if (scopeProject) {
                        provSql += ` AND (project = ? OR project IS NULL)`;
                        likeParams.push(scopeProject);
                    } else {
                        provSql += ` AND project IS NULL`;
                    }
                }
                if (normCategory) {
                    provSql += ` AND category = ?`;
                    likeParams.push(normCategory);
                }
                provSql += ` ORDER BY id DESC LIMIT 24`;
                for (const row of db.prepare(provSql).all(...likeParams)) {
                    if (!isRowProjectAllowed(row)) continue;
                    const numId = Number(row.id);
                    if (!candidateMap.has(numId) && !seenRescueIds.has(numId)) {
                        seenRescueIds.add(numId);
                        rescuedRows.push(row);
                    }
                }
            }
        } catch {
            hadSqlError = true;
        }
    }

    const uncoveredSet = new Set(uncoveredStems);
    const ftsProbeTerms = [
        ...invariantEdgeWeights.keys(),
        ...[...fileEdgeWeights.keys()].map(f => f.split('/').pop()),
        ...distinctiveTerms.filter(t => expandRawTermsToStems([t]).some(st => uncoveredSet.has(st)))
    ].filter(Boolean).slice(0, 8);

    if (ftsProbeTerms.length > 0 && allCandidateRows.length >= 25) {
        try {
            let ftsRows = null;
            if (hasProjCol && !scopeProject) {
                const matchExpr = buildFtsMatchQuery(ftsProbeTerms);
                if (matchExpr) {
                    const qualCols = safeSelectCols.split(',').map(c => c.trim()).filter(Boolean).map(c => `m.${c}`).join(', ');
                    let nullFtsSql = `
                        SELECT ${qualCols}, (-bm25(ide_agent_memory_fts, 1.0, 0.5)) AS _fts_score
                        FROM ide_agent_memory_fts
                        JOIN ide_agent_memory m ON m.id = ide_agent_memory_fts.rowid
                        WHERE ide_agent_memory_fts MATCH ?
                          AND m.status = 'ACTIVE'
                          AND m.project IS NULL
                    `;
                    const nullFtsParams = [matchExpr];
                    if (normCategory) {
                        nullFtsSql += ` AND m.category = ?`;
                        nullFtsParams.push(normCategory);
                    }
                    nullFtsSql += ` ORDER BY _fts_score DESC, m.id DESC LIMIT 36`;
                    ftsRows = db.prepare(nullFtsSql).all(...nullFtsParams);
                }
            } else {
                ftsRows = searchMemoryFts(db, ftsProbeTerms, {
                    includeSuperseded: false,
                    includeAllActive: true,
                    category: normCategory,
                    project: hasProjCol ? scopeProject : null,
                    selectCols: safeSelectCols,
                    limit: 36
                });
            }
            if (Array.isArray(ftsRows)) {
                for (const row of ftsRows) {
                    if (!isRowProjectAllowed(row)) continue;
                    const numId = Number(row.id);
                    if (!candidateMap.has(numId) && !seenRescueIds.has(numId)) {
                        seenRescueIds.add(numId);
                        rescuedRows.push(row);
                    }
                }
            } else if (ftsRows === null) {
                hadSqlError = true;
            }
        } catch {
            hadSqlError = true;
        }
    }

    // Compute optional Gram-Schmidt residual vector for semantic verification of probed graph neighbors (1024d validated)
    const validQueryVec = hasRealQueryEmbedding && isValidCalibrationVec1024(queryEmbedding)
        ? queryEmbedding
        : null;
    let residualVector = null;
    if (validQueryVec) {
        const seedVecs = [];
        for (const seed of topSeeds.slice(0, 3)) {
            const srcRow = (candidateMap instanceof Map ? candidateMap.get(Number(seed.id)) : null) || seed;
            const vec = getParsedEmbedding(srcRow?.embedding, srcRow?.embedding_blob);
            if (isValidCalibrationVec1024(vec)) seedVecs.push(vec);
        }
        residualVector = computeResidualBridgeVector(validQueryVec, seedVecs, 0.72);
    }

    // 4. Fine-Grained Relational Evidence Verification across candidate pool + rescued rows
    const evalPool = [...allCandidateRows, ...rescuedRows];
    const evalStemSet = new Set(targetStems);
    const relationalBoostById = new Map();

    for (const row of evalPool) {
        const numId = Number(row?.id);
        if (!Number.isFinite(numId) || seedIdSet.has(numId)) continue;
        if (String(row?.status || 'ACTIVE').toUpperCase() !== 'ACTIVE') continue;
        if (normCategory && row?.category !== normCategory) continue;
        if (hasProjCol && row?.project !== undefined && !isRowProjectAllowed(row)) continue;

        const anchors = extractRelationalGraphAnchors(row);
        const edgeTypes = [];
        let edgeStrength = 0;

        if (explicitTargetIds.has(numId)) {
            edgeTypes.push('EXPLICIT_ID_REF');
            edgeStrength = Math.max(edgeStrength, 0.92 * explicitTargetIds.get(numId));
        }

        // Reverse check: does this candidate explicitly cite one of our top-2 Hop-1 seed IDs?
        for (const refId of anchors.explicitMemoryIds) {
            if (refId === topSeed0Id) {
                edgeTypes.push('REVERSE_ID_REF');
                edgeStrength = Math.max(edgeStrength, 0.84 * parseFiniteNum(topSeeds[0]?.score, 0.7));
            } else if (refId === topSeed1Id) {
                edgeTypes.push('REVERSE_ID_REF');
                edgeStrength = Math.max(edgeStrength, 0.84 * parseFiniteNum(topSeeds[1]?.score, 0.7));
            }
        }

        for (const inv of anchors.invariantCodes) {
            if (invariantEdgeWeights.has(inv)) {
                edgeTypes.push('INVARIANT_CODE_EDGE');
                edgeStrength = Math.max(edgeStrength, 0.88 * invariantEdgeWeights.get(inv));
            }
        }

        for (const f of anchors.provenanceFiles) {
            if (fileEdgeWeights.has(f)) {
                edgeTypes.push('PROVENANCE_FILE_EDGE');
                edgeStrength = Math.max(edgeStrength, 0.80 * fileEdgeWeights.get(f));
            }
        }

        for (const t of anchors.structuredTags) {
            if (tagEdgeWeights.has(t)) {
                edgeTypes.push('STRUCTURED_TAG_EDGE');
                edgeStrength = Math.max(edgeStrength, 0.68 * tagEdgeWeights.get(t));
            }
        }

        if (edgeTypes.length === 0 || edgeStrength <= 0) continue;

        const lowerContent = typeof row._lowerContent === 'string'
            ? row._lowerContent
            : String(row.content || '').toLowerCase();
        const rowStems = row._stems instanceof Set
            ? row._stems
            : new Set(lowerContent.split(/[^a-z0-9_]+/).filter(w => w.length >= 2).map(stemToken));

        const matchedUncoveredStems = [];
        let matchedAnyQueryStem = 0;
        for (const st of evalStemSet) {
            if (rowStems.has(st)) {
                matchedAnyQueryStem++;
                if (uncoveredSet.has(st)) {
                    matchedUncoveredStems.push(st);
                }
            }
        }

        // Exclude isotropic entity-only neighbors unless they cover at least one uncovered stem (S5-03)
        if (row?._isEntityOnlyIsotropicNeighbor && matchedUncoveredStems.length === 0) {
            continue;
        }

        let directCalSim = 0;
        let residualCalSim = 0;
        let hasMeasuredVecSim = false;
        if (validQueryVec && (row.embedding || row.embedding_blob)) {
            const vec = getParsedEmbedding(row.embedding, row.embedding_blob);
            if (isValidCalibrationVec1024(vec)) {
                hasMeasuredVecSim = true;
                const rawCos = cosineSimilarity(validQueryVec, vec);
                directCalSim = calibrateQuerySimilarity(rawCos, { queryVec: validQueryVec });
                if (residualVector) {
                    const resCos = cosineSimilarity(residualVector, vec);
                    residualCalSim = calibrateQuerySimilarity(resCos, { queryVec: residualVector });
                }
            }
        }

        const isDirectCitationOrInvariant =
            edgeTypes.includes('EXPLICIT_ID_REF') ||
            edgeTypes.includes('REVERSE_ID_REF') ||
            edgeTypes.includes('INVARIANT_CODE_EDGE');
        const isAuthoritativeRule =
            row.category === 'invariant' ||
            row.category === 'bug' ||
            Boolean(row._isStandingDirective);

        // Verification Gate: prevent noisy co-file chatter from rising without semantic, facet, or rule grounding
        const passesEvidenceGate =
            matchedUncoveredStems.length >= 1 ||
            (isDirectCitationOrInvariant && (matchedAnyQueryStem >= 1 || directCalSim >= 0.42 || residualCalSim >= 0.45 || isAuthoritativeRule)) ||
            (edgeTypes.includes('PROVENANCE_FILE_EDGE') && (
                (isAuthoritativeRule && (directCalSim >= 0.38 || residualCalSim >= 0.42 || matchedAnyQueryStem >= 1)) ||
                residualCalSim >= 0.55 ||
                (matchedAnyQueryStem >= 1 && (directCalSim >= 0.48 || residualCalSim >= 0.50))
            ));

        if (!passesEvidenceGate) continue;

        const uniqueEdges = [...new Set(edgeTypes)];
        const multiEdgeBonus = Math.min(0.10, Math.max(0, uniqueEdges.length - 1) * 0.06);
        const uncoveredBonus = uncoveredSet.size > 0
            ? (matchedUncoveredStems.length / uncoveredSet.size) * 0.16
            : 0;
        const semSupport = Math.max(directCalSim, residualCalSim * 0.95);
        // Apply 0.58 neutral prior ONLY when candidate lacks a valid measured embedding (C4-05)
        const semTerm = hasMeasuredVecSim ? semSupport : 0.58;
        const ruleBonus = isAuthoritativeRule ? 0.06 : 0;

        const probeScore = Math.min(
            0.94,
            0.52 * edgeStrength +
            0.30 * semTerm +
            multiEdgeBonus +
            uncoveredBonus +
            ruleBonus
        );

        if (probeScore >= 0.52) {
            const bonus = Math.min(
                0.16,
                0.05 + multiEdgeBonus * 0.5 + uncoveredBonus * 0.5 + (isDirectCitationOrInvariant ? 0.04 : 0.015) + (isAuthoritativeRule ? 0.02 : 0)
            );
            relationalBoostById.set(numId, {
                bonus,
                probeScore: Number(probeScore.toFixed(4)),
                edgeTypes: uniqueEdges,
                matchedUncoveredStems
            });
        }
    }

    const rescuedVerifiedRows = rescuedRows.filter(r => relationalBoostById.has(Number(r.id)));

    return {
        ok: !hadSqlError,
        triggered: relationalBoostById.size > 0,
        uncertaintyScore,
        probedEdgeCount,
        rescuedRows: rescuedVerifiedRows,
        relationalBoostById
    };
}

const INFO_TOKEN_RE = /[a-z0-9_'-]{2,}/gi;
const INFO_EXTRA_STOPWORDS = new Set([
    'please', 'need', 'needs', 'want', 'wants', 'make', 'just', 'also',
    'appropriate', 'today', 'right', 'now', 'yours', 'ours', 'hers'
]);
const infoTokenSetCache = new WeakMap();

function parseFiniteNum(value, fallback = null) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : fallback;
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (trimmed === '') return fallback;
        const num = Number(trimmed);
        return Number.isFinite(num) ? num : fallback;
    }
    return fallback;
}

function tokenizeInfoTerms(text) {
    if (typeof text !== 'string' || text.length === 0) return [];
    const out = [];
    INFO_TOKEN_RE.lastIndex = 0;
    let match;
    while ((match = INFO_TOKEN_RE.exec(text)) !== null) {
        const clean = match[0].toLowerCase().replace(/^['_-]+|['_-]+$/g, '');
        if (clean.length < 2) continue;
        if (STOP_WORDS.has(clean) || INFO_EXTRA_STOPWORDS.has(clean)) continue;
        out.push(clean);
    }
    return out;
}

function getCachedInfoTokenSet(rowOrItem) {
    if (rowOrItem && typeof rowOrItem === 'object') {
        const cached = infoTokenSetCache.get(rowOrItem);
        if (cached) return cached;
        const text = typeof rowOrItem.content === 'string'
            ? rowOrItem.content
            : (typeof rowOrItem.text === 'string' ? rowOrItem.text : '');
        const set = new Set(tokenizeInfoTerms(text));
        infoTokenSetCache.set(rowOrItem, set);
        return set;
    }
    return new Set(tokenizeInfoTerms(typeof rowOrItem === 'string' ? rowOrItem : ''));
}

function normalizedSignalEntropy(weights) {
    if (!Array.isArray(weights) || weights.length <= 1) return 0;
    const valid = weights
        .map(w => parseFiniteNum(w, null))
        .filter(w => w !== null && w >= 0);
    if (valid.length <= 1) return 0;
    const positives = valid.filter(w => w > 0);
    if (positives.length <= 1) return 0;
    const total = positives.reduce((acc, v) => acc + v, 0);
    if (total <= 0) return 0;
    let h = 0;
    for (const w of positives) {
        const p = w / total;
        h -= p * Math.log2(p);
    }
    return Math.min(1, h / Math.log2(valid.length));
}

/**
 * Opt-in Zero-LLM Information-Theoretic Relevance Re-Ranker (Memanto, arXiv:2611.28231).
 *
 * Parity-aligned with `@krusch/toolkit/raw-rag` (`rerankWithInformationTheoreticRelevance`):
 *   1. Corpus Shannon Surprisal (`corpusInfoGain`, 0.35)
 *   2. Candidate-Pool Discriminative Mutual Information (`poolInfoGain`, 0.25)
 *   3. Information Density (`infoDensity`, 0.15 — penalizes verbose low-signal dumps)
 *   4. Multi-View Signal Consensus Entropy (`signalConsensus`, 0.15)
 *   5. Calibrated Dense Z-Score Surprisal (`denseSurprisal`, 0.10)
 *
 * Strictly preserves `INV-V2-09A` epistemic abstention floors: candidates below
 * `EPISTEMIC_SAFE_FLOOR` (0.46) or flagged `_isEntityOnlyIsotropicNeighbor` are never lifted.
 *
 * @param {string} query
 * @param {Array<object>} [candidates=[]]
 * @param {object} [options={}]
 * @param {Array<object>} [options.corpusRows=null]
 * @param {number} [options.infoWeight=0.40]
 * @param {boolean} [options.hasRealQueryEmbedding=false]
 * @param {boolean} [options.knowledgeUpdateMode=false]
 * @returns {{ calibratedCount: number, topInfoScore: number, infoWeight: number }}
 */
export function calibrateInformationTheoreticRelevance(query, candidates = [], options = {}) {
    if (!Array.isArray(candidates) || candidates.length < 2) {
        return { calibratedCount: 0, topInfoScore: 0, infoWeight: 0 };
    }
    const opts = options && typeof options === 'object' ? options : {};
    const parsedWeight = parseFiniteNum(opts.infoWeight, null);
    const infoWeight = parsedWeight !== null ? Math.max(0, Math.min(1, parsedWeight)) : 0.40;
    if (infoWeight <= 0) {
        return { calibratedCount: 0, topInfoScore: 0, infoWeight: 0 };
    }
    const hasRealQueryEmbedding = Boolean(opts.hasRealQueryEmbedding);
    const knowledgeUpdateMode = Boolean(opts.knowledgeUpdateMode);

    const qTokens = new Set(tokenizeInfoTerms(typeof query === 'string' ? query : ''));
    if (qTokens.size === 0) {
        return { calibratedCount: 0, topInfoScore: 0, infoWeight };
    }

    // 1. Unsupervised corpus Shannon self-information I(w) = log2((N + 1) / (df(w) + 1))
    const corpusSource = Array.isArray(opts.corpusRows) && opts.corpusRows.length > 0
        ? opts.corpusRows
        : candidates;
    const corpusN = Math.max(1, corpusSource.length);
    const corpusDf = new Map();
    for (let i = 0; i < corpusSource.length; i++) {
        const toks = getCachedInfoTokenSet(corpusSource[i]);
        for (const tok of toks) {
            corpusDf.set(tok, (corpusDf.get(tok) || 0) + 1);
        }
    }
    const defaultIdf = Math.log2(corpusN + 1);
    const getCorpusIdf = (tok) => {
        const df = corpusDf.get(tok);
        return df !== undefined ? Math.log2((corpusN + 1) / (df + 1)) : defaultIdf;
    };

    let qTotalInfo = 0;
    for (const tok of qTokens) {
        qTotalInfo += getCorpusIdf(tok);
    }
    if (qTotalInfo <= 0) qTotalInfo = 1;

    // 2. Candidate-pool document frequency & dense statistics
    const poolDf = new Map();
    const candTokenSets = candidates.map((cand) => {
        const toks = getCachedInfoTokenSet(cand);
        for (const tok of toks) {
            poolDf.set(tok, (poolDf.get(tok) || 0) + 1);
        }
        return toks;
    });
    const poolN = Math.max(1, candidates.length);

    const denseVals = candidates.map((c) => {
        if (!hasRealQueryEmbedding) return 0;
        const raw = c?.rawSemanticScore ?? c?.semanticScore ?? c?.denseScore ?? 0;
        return parseFiniteNum(raw, 0);
    });
    const denseStats = computeMeanAndStd(denseVals);
    const denseStd = Math.max(denseStats.std, 1e-4);

    let calibratedCount = 0;
    let topInfoScore = 0;

    for (let i = 0; i < candidates.length; i++) {
        const item = candidates[i];
        if (!item || typeof item !== 'object') continue;
        const cToks = candTokenSets[i];

        let sharedCorpusInfo = 0;
        let poolInfoSum = 0;
        for (const tok of qTokens) {
            if (cToks.has(tok)) {
                sharedCorpusInfo += getCorpusIdf(tok);
                poolInfoSum += Math.log2((poolN + 1) / ((poolDf.get(tok) || 0) + 1));
            }
        }

        const corpusInfoGain = Math.min(1, sharedCorpusInfo / qTotalInfo);
        const poolNormDenom = Math.max(1, Math.log2(poolN + 1) * Math.max(1, Math.min(qTokens.size, 4)));
        const poolInfoGain = Math.min(1, poolInfoSum / poolNormDenom);

        const tokenLen = Math.max(12, cToks.size);
        const infoDensity = Math.min(1, (corpusInfoGain * 18) / Math.log2(tokenLen + 2));

        const channelWeights = [];
        if (hasRealQueryEmbedding) {
            channelWeights.push(Math.max(0, parseFiniteNum(item.semanticScore ?? item.rawSemanticScore, 0)));
        }
        channelWeights.push(Math.max(0, parseFiniteNum(item.userOverlap, 0)));
        channelWeights.push(Math.max(0, parseFiniteNum(item.idfOverlap, 0)));
        if (item._spanTightness !== undefined) {
            channelWeights.push(Math.max(0, parseFiniteNum(item._spanTightness, 0)));
        }
        let signalConsensus = 0.5;
        if (channelWeights.length > 0) {
            const active = channelWeights.filter(w => w > 0).length;
            signalConsensus = (active / channelWeights.length) * (0.5 + 0.5 * normalizedSignalEntropy(channelWeights));
        }

        const zDense = hasRealQueryEmbedding
            ? Math.max(-6, Math.min(6, (denseVals[i] - denseStats.mean) / denseStd))
            : 0;
        const denseSurprisal = 1 / (1 + Math.exp(-zDense));

        const infoRelevanceScore = Number(
            Math.max(
                0,
                Math.min(
                    1,
                    0.35 * corpusInfoGain +
                    0.25 * poolInfoGain +
                    0.15 * infoDensity +
                    0.15 * signalConsensus +
                    0.10 * denseSurprisal
                )
            ).toFixed(6)
        );

        item._infoRelevanceScore = infoRelevanceScore;
        item._infoBreakdown = {
            corpusInfoGain: Number(corpusInfoGain.toFixed(6)),
            poolInfoGain: Number(poolInfoGain.toFixed(6)),
            infoDensity: Number(infoDensity.toFixed(6)),
            signalConsensus: Number(signalConsensus.toFixed(6)),
            denseSurprisal: Number(denseSurprisal.toFixed(6))
        };

        const baseRaw = parseFiniteNum(item.rawScore ?? item.score, 0);
        // INV-V2-09A: Never lift ungrounded / low-support candidates across epistemic abstention gates
        if (baseRaw < EPISTEMIC_SAFE_FLOOR || item._isEntityOnlyIsotropicNeighbor) {
            continue;
        }
        if (infoRelevanceScore > topInfoScore) {
            topInfoScore = infoRelevanceScore;
        }

        const clampedBase = Math.max(0, Math.min(1, baseRaw));
        const blendedTarget = (1 - infoWeight) * clampedBase + infoWeight * infoRelevanceScore;
        const maxShift = Math.min(0.18, Math.max(0.04, infoWeight * 0.30));
        const boundedDelta = Math.max(-maxShift, Math.min(maxShift, blendedTarget - clampedBase));
        const itemCeiling = (knowledgeUpdateMode && item._hasStateTransition) ? 1.0 : 0.995;
        const preCapCeiling = baseRaw < 0.50 ? Math.min(itemCeiling, 0.4999) : itemCeiling;

        const currentScore = parseFiniteNum(item.score, clampedBase);
        const adjusted = Math.max(
            EPISTEMIC_SAFE_FLOOR,
            Math.min(preCapCeiling, currentScore + boundedDelta)
        );
        item._unclampedScore =
            parseFiniteNum(item._unclampedScore, clampedBase) +
            boundedDelta +
            0.18 * (infoRelevanceScore - 0.5);
        // Keep pre-calibration item.rawScore strictly immutable (C4-01)
        item.score = Number(adjusted.toFixed(6));
        calibratedCount++;
    }

    return {
        calibratedCount,
        topInfoScore: Number(topInfoScore.toFixed(4)),
        infoWeight
    };
}

/**
 * Pillar 4F (MemRSI arXiv:2611.36706): Diagnoses a single query's retrieval & token-packing
 * outcome into actionable harness failure modes (`hit_top1`, `top5_not_top1_rrf_inversion`,
 * `dense_dominant_lex_miss`, `lexical_span_dominant_dense_miss`, `packing_crowding_miss`,
 * `deep_rank_miss`, or `out_of_pool_miss`).
 *
 * @param {object} [trace={}]
 * @param {Array<string|number>} [trace.goldIds=[]]
 * @param {Array<string|number>} [trace.packedIds=[]]
 * @param {Array<{ id: string|number, denseRank?: number|null, lexRank?: number|null, spanRank?: number|null }>} [trace.rankedPool=[]]
 * @returns {{
 *   resolved_top1: boolean,
 *   resolved_top5: boolean,
 *   packed_recall: number,
 *   best_packed_rank: number|null,
 *   best_pool_rank: number|null,
 *   failure_mode: string
 * }}
 */
export function diagnoseRetrievalFailureTrace(trace = {}) {
    const normKey = (v) => String(v ?? '').trim();
    const goldList = [...new Set((Array.isArray(trace.goldIds) ? trace.goldIds : []).map(normKey).filter(Boolean))];
    const packedList = (Array.isArray(trace.packedIds) ? trace.packedIds : []).map(normKey).filter(Boolean);
    const rankedPool = Array.isArray(trace.rankedPool) ? trace.rankedPool : [];

    if (goldList.length === 0) {
        return {
            resolved_top1: true,
            resolved_top5: true,
            packed_recall: 1,
            best_packed_rank: 1,
            best_pool_rank: 1,
            failure_mode: 'no_gold_required'
        };
    }

    const goldSet = new Set(goldList);
    const packedSet = new Set(packedList);
    let packedHits = 0;
    for (const g of goldSet) {
        if (packedSet.has(g)) packedHits += 1;
    }
    const packedRecall = packedHits / goldSet.size;

    let bestPackedRank = null;
    let bestPackedId = null;
    for (let i = 0; i < packedList.length; i++) {
        if (goldSet.has(packedList[i])) {
            bestPackedRank = i + 1;
            bestPackedId = packedList[i];
            break;
        }
    }

    let bestPoolRank = null;
    let bestPoolEntry = null;
    let bestPackedGoldEntry = null;
    for (let i = 0; i < rankedPool.length; i++) {
        const entry = rankedPool[i];
        const k = normKey(entry?.id);
        if (goldSet.has(k)) {
            if (bestPoolRank === null) {
                bestPoolRank = i + 1;
                bestPoolEntry = entry;
            }
            if (bestPackedId !== null && k === bestPackedId) {
                bestPackedGoldEntry = entry;
            }
        }
        if (bestPoolRank !== null && (bestPackedId === null || bestPackedGoldEntry !== null)) {
            break;
        }
    }
    const bestGoldEntry = bestPackedId !== null ? bestPackedGoldEntry : bestPoolEntry;

    if (bestPackedRank === 1 && packedRecall >= 1) {
        return {
            resolved_top1: true,
            resolved_top5: true,
            packed_recall: Number(packedRecall.toFixed(4)),
            best_packed_rank: 1,
            best_pool_rank: bestPoolRank ?? 1,
            failure_mode: 'hit_top1_complete'
        };
    }

    if (bestPackedRank === 1 && packedRecall < 1) {
        return {
            resolved_top1: true,
            resolved_top5: true,
            packed_recall: Number(packedRecall.toFixed(4)),
            best_packed_rank: 1,
            best_pool_rank: bestPoolRank ?? 1,
            failure_mode: 'multi_evidence_partial_pack'
        };
    }

    if (bestPackedRank !== null && bestPackedRank <= 5) {
        const dRank = Number(bestGoldEntry?.denseRank ?? Infinity);
        const sRank = Number(bestGoldEntry?.spanRank ?? bestGoldEntry?.lexRank ?? Infinity);
        let mode = 'top5_not_top1_rrf_inversion';
        if (dRank <= 2 && sRank > 8) mode = 'dense_dominant_lex_miss';
        else if (sRank <= 2 && dRank > 8) mode = 'lexical_span_dominant_dense_miss';
        return {
            resolved_top1: false,
            resolved_top5: true,
            packed_recall: Number(packedRecall.toFixed(4)),
            best_packed_rank: bestPackedRank,
            best_pool_rank: bestPoolRank ?? bestPackedRank,
            failure_mode: mode
        };
    }

    if (bestPackedRank === null && bestPoolRank !== null && bestPoolRank <= 25) {
        return {
            resolved_top1: false,
            resolved_top5: false,
            packed_recall: Number(packedRecall.toFixed(4)),
            best_packed_rank: null,
            best_pool_rank: bestPoolRank,
            failure_mode: 'packing_crowding_miss'
        };
    }

    if (bestPoolRank !== null || bestPackedRank !== null) {
        const dRank = Number(bestGoldEntry?.denseRank ?? Infinity);
        const sRank = Number(bestGoldEntry?.spanRank ?? bestGoldEntry?.lexRank ?? Infinity);
        let mode = 'deep_rank_miss';
        if (dRank <= 5 && sRank > 15) mode = 'dense_dominant_lex_miss';
        else if (sRank <= 5 && dRank > 15) mode = 'lexical_span_dominant_dense_miss';
        return {
            resolved_top1: false,
            resolved_top5: false,
            packed_recall: Number(packedRecall.toFixed(4)),
            best_packed_rank: bestPackedRank,
            best_pool_rank: bestPoolRank,
            failure_mode: mode
        };
    }

    return {
        resolved_top1: false,
        resolved_top5: false,
        packed_recall: Number(packedRecall.toFixed(4)),
        best_packed_rank: null,
        best_pool_rank: null,
        failure_mode: 'out_of_pool_miss'
    };
}

/**
 * Aggregates per-query MemRSI diagnostic traces into failure-mode counts and shares.
 *
 * @param {Array<ReturnType<typeof diagnoseRetrievalFailureTrace>>} [diagnostics=[]]
 * @returns {{ total_queries: number, failure_counts: Record<string, number>, dominant_failure_mode: string|null }}
 */
export function summarizeMemRsiFailureCohort(diagnostics = []) {
    const counts = Object.create(null);
    let total = 0;
    for (const d of Array.isArray(diagnostics) ? diagnostics : []) {
        if (!d || typeof d.failure_mode !== 'string') continue;
        total += 1;
        counts[d.failure_mode] = (counts[d.failure_mode] || 0) + 1;
    }
    let dominant = null;
    let dominantCount = 0;
    for (const [mode, cnt] of Object.entries(counts)) {
        if (mode === 'hit_top1_complete' || mode === 'no_gold_required') continue;
        if (cnt > dominantCount) {
            dominantCount = cnt;
            dominant = mode;
        }
    }
    return {
        total_queries: total,
        failure_counts: counts,
        dominant_failure_mode: dominant
    };
}

/**
 * Evaluates MemRSI's keep-if-better gate (`arXiv:2611.36706`): accepts a candidate harness
 * revision ONLY when composite retrieval utility (`0.40 * hit_at_1_pct + 0.35 * mrr_pct + 0.25 * packed_recall_pct`)
 * strictly improves by at least `minUtilityGainPct` without increasing false abstentions or degrading `hit_at_5_pct`
 * beyond `maxHit5DropPct`.
 *
 * @param {{ hit_at_1_pct: number, hit_at_5_pct: number, mrr_pct: number, packed_recall_pct: number, abstention_rate_pct?: number }} baseline
 * @param {{ hit_at_1_pct: number, hit_at_5_pct: number, mrr_pct: number, packed_recall_pct: number, abstention_rate_pct?: number }} candidate
 * @param {{ minUtilityGainPct?: number, maxHit5DropPct?: number }} [options={}]
 * @returns {{ keep: boolean, utility_baseline: number, utility_candidate: number, utility_delta: number, reason: string }}
 */
export function evaluateMemRsiKeepGate(baseline, candidate, options = {}) {
    const minGain = clampFiniteNumber(options?.minUtilityGainPct, 0.05, 0.0, 5.0);
    const maxHit5Drop = clampFiniteNumber(options?.maxHit5DropPct, 0.15, 0.0, 2.0);
    const parsePct = (val) => {
        const n = parseFiniteNum(val, null);
        return (n !== null && n >= 0 && n <= 100) ? n : null;
    };
    const parseOptionalPct = (obj, key) => {
        if (!obj || typeof obj !== 'object' || !Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === undefined) {
            return 0;
        }
        return parsePct(obj[key]);
    };

    const baseHit1 = parsePct(baseline?.hit_at_1_pct);
    const baseHit5 = parsePct(baseline?.hit_at_5_pct);
    const baseMrr = parsePct(baseline?.mrr_pct);
    const baseRecall = parsePct(baseline?.packed_recall_pct);
    const baseAbst = parseOptionalPct(baseline, 'abstention_rate_pct');

    const candHit1 = parsePct(candidate?.hit_at_1_pct);
    const candHit5 = parsePct(candidate?.hit_at_5_pct);
    const candMrr = parsePct(candidate?.mrr_pct);
    const candRecall = parsePct(candidate?.packed_recall_pct);
    const candAbst = parseOptionalPct(candidate, 'abstention_rate_pct');

    if (
        baseHit1 === null || baseHit5 === null || baseMrr === null || baseRecall === null || baseAbst === null ||
        candHit1 === null || candHit5 === null || candMrr === null || candRecall === null || candAbst === null
    ) {
        return {
            keep: false,
            utility_baseline: NaN,
            utility_candidate: NaN,
            utility_delta: NaN,
            reason: 'REJECTED_INVALID_METRICS'
        };
    }

    const uBase = 0.40 * baseHit1 + 0.35 * baseMrr + 0.25 * baseRecall;
    const uCand = 0.40 * candHit1 + 0.35 * candMrr + 0.25 * candRecall;
    const uDelta = uCand - uBase;
    const hit5Delta = candHit5 - baseHit5;

    if (candAbst > baseAbst + 1e-6) {
        return {
            keep: false,
            utility_baseline: Number(uBase.toFixed(4)),
            utility_candidate: Number(uCand.toFixed(4)),
            utility_delta: Number(uDelta.toFixed(4)),
            reason: `REJECTED_ABSTENTION_REGRESSION (+${(candAbst - baseAbst).toFixed(2)} pp)`
        };
    }
    if (hit5Delta + 1e-9 < -maxHit5Drop) {
        return {
            keep: false,
            utility_baseline: Number(uBase.toFixed(4)),
            utility_candidate: Number(uCand.toFixed(4)),
            utility_delta: Number(uDelta.toFixed(4)),
            reason: `REJECTED_HIT5_DROP (${hit5Delta.toFixed(2)} pp)`
        };
    }
    const insufficientGain = minGain <= 0
        ? (uDelta <= 1e-9)
        : (uDelta + 1e-9 < minGain);
    if (insufficientGain) {
        return {
            keep: false,
            utility_baseline: Number(uBase.toFixed(4)),
            utility_candidate: Number(uCand.toFixed(4)),
            utility_delta: Number(uDelta.toFixed(4)),
            reason: `REJECTED_MARGINAL_OR_NEGATIVE_UTILITY (${uDelta >= 0 ? '+' : ''}${uDelta.toFixed(4)} < +${minGain.toFixed(4)})`
        };
    }

    return {
        keep: true,
        utility_baseline: Number(uBase.toFixed(4)),
        utility_candidate: Number(uCand.toFixed(4)),
        utility_delta: Number(uDelta.toFixed(4)),
        reason: `KEPT_UTILITY_IMPROVED (+${uDelta.toFixed(4)} pts)`
    };
}
