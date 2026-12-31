# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.0.5] - 2026-12-31

### Fixed & Hardened
- **SQLite, PostgreSQL & Sync Authority**: Added UUID PostgreSQL `id` column and cursor support in pull/push sync, made durable ledger and migration markers strictly SQLite-authoritative with atomic CAS ledger and pending-ack transactions, fingerprinted legacy ledger imports by SHA-256 content hash for WAL safety, enforced microsecond monotonic global revisions and provisional baseline dominance, hardened clock-skew-safe guarded tombstone cleanup, and surfaced `scanIncomplete` stale-code status in `krusch_context_health`.
- **Guards, JSX/TS Scanner & CLI Hardening**: Eliminated quadratic regex, import, and assignment scans across `lego-boilerplate-guard` and `git-alignment-guard`, added brace-scoped JSX masking, spaced fragment openers and closers, TypeScript generic call, function-type, `satisfies`, and `as` disambiguation, `O(log N)` delimiter tracking, and BOM/CR/non-LF normalization.
- **Retrieval & Epistemic Grounding**: Repaired single-space temporal calendar year stripping, metric connector walkback bounds, primary-body clamp preservation, tail-eviction lineage, and single-item clamp grounding.
- **Verification**: Verified `301/301` passing tests and `5/5` BEAM zero-leakage gates across `100K`, `500K`, `1M`, and `10M` splits.

## [2.0.4] - 2026-12-27

### Fixed & Hardened
- **SQLite Lock Safety, Hermetic Tests & CLI/Embedding Resilience (Wave 1)**: Separated genuine corruption from transient `SQLITE_BUSY` errors via `isSqliteCorruptionError`, enforced `BEGIN IMMEDIATE` with nested savepoints (rejecting async/thenable transaction callbacks before invocation), fixed CWE-426 lookup/path hygiene, adopted `@krusch/toolkit/sqlite` `openSqliteDb` in `bin/cli.js` (with standalone `node:sqlite` fallback for `VACUUM INTO` migration), hardened `OllamaQueue` circuit breaking and URL redaction, and ensured offline hermetic tests via `MOCK_EMBEDDINGS=1`.
- **Dual-Mode PostgreSQL / HydraDB Sync Parity & Guards (Wave 2)**: Added `db/migrate_v21_sync_parity.sql` (idempotently adding `updated_at`, `invalidated_reason`, `provenance`, `sync_uuid`, `idx_agent_memory_project_sync_uuid`, `idx_agent_memory_project_updated`, and per-project `idx_agent_nuggets_project_key` while dropping legacy global `ide_agent_nuggets_key_key`), persisted pull cursors in `ide_agent_sync_state`, tightened `INV-12` symlink/project confinement, and hardened `proactive-engine`, `git-alignment-guard`, and `lego-boilerplate-guard`.
- **Retrieval Immutability, GovernRAG Scope & Epistemic Precision (Wave 3)**: Preserved `INV-V2-09A` `rawScore` immutability during calibration smoothing, pushed GovernRAG `snapshot_nugget_keys` allowlists into SQL before `LIMIT`, normalized `extractDialogueTurns` across lexical/rollup/bridge/epistemic/unified retrieval, tracked `allConflictedIds`, and tightened attribute grounding, unit-sum simplex projection, and metric swap conflict detection.
- **Doc Parity, Wire Footprint & Post-Fix Delta Convergence (Wave 4 & Delta Audit)**: Reconciled docs and packaging hygiene (`0` zero-leak findings, `0` Lego boilerplate findings, `0` `uncaughtException` listeners on import, `3,826 B` compact wire schema), returned defensive `Float64Array` copies from `getParsedEmbedding`, wrapped `CLOSED_CATEGORIES` as a frozen read-only facade, shared `normalizeQuoteSpan` and `compileProjectState` `reserve_chars` across `unified-retrieval.js`, and restored the M8ven score badge in `README.md`.

## [2.0.3] - 2026-11-23

### Changed & Improved
- **Tightened 5-Verb Tool Schema Descriptions (`src/index.js`, `docs/TOOL_REFERENCE.md`)**: Trimmed verbose description prose across the 5 canonical MCP tool definitions without changing any tool name, parameter, enum, default, or `INV-STACK-03` annotation, reducing the exact `o200k_base` `tools/list` JSON footprint from `1,072` (`~1,100` audited on `v2.0.2`) to `947` (`~950`) tokens.
- **AddonAudit Gold Listing & Documentation Reconciliation (`README.md`, `docs/TOOL_REFERENCE.md`, `docs/WHAT_MAKES_IT_SPECIAL.md`)**: Added the [AddonAudit](https://addonaudit.com/addon/dev-krusch-krusch-context-mcp/) Gold "Audited" badge (`100/100` metadata score, `8/8` checks passed, `208 ms` offline handshake, `0` advisories across `111` scanned packages) and replaced stale `~350` token estimates with exact `o200k_base` serialized schema counts (`~950` tokens).
- **Release & Contract Hardening (`tests/tool-contract.test.js`, `server.json`, `package.json`)**: Shipped commit `1af487b` (`triggerBackgroundMemoryPush` structured stderr logging and dynamic `v${VERSION}` startup banner) to npm and Official MCP Registry, and extended the contract suite to assert `server.json` version parity and a compact serialized schema byte ceiling (`<= 4,500` bytes).

## [2.0.2] - 2026-11-21

### Fixed & Changed
- **Structured Background Sync Diagnostics (`src/memory-engine.js`)**: Replaced silent fire-and-forget `.catch(() => {})` handlers on `pushProjectMemory` with `triggerBackgroundMemoryPush`, emitting structured JSON diagnostics to `stderr` whenever asynchronous PostgreSQL or HydraDB mirror pushes reject without blocking local SQLite writes.
- **Official MCP Registry & Version Alignment (`server.json`, `src/index.js`, `package.json`)**: Aligned `VERSION` (`2.0.2`) across runtime exports, `package.json`, and Official Model Context Protocol Registry metadata (`dev.krusch/krusch-context-mcp`).

## [2.0.0] - 2026-10-26

### Added
- **Two-Level Hierarchical Episode Rollups (`src/episode-rollup.js`, `src/sqlite-engine.js`, `src/unified-retrieval.js`, `src/memory-engine.js`)**:
  - Added deterministic, zero-LLM RAPTOR-style episode summaries (`ide_episode_rollups`) paired with an external-content Porter-stemmed SQLite FTS5 index (`ide_episode_rollups_fts`) and `AFTER INSERT`/`AFTER DELETE`/`AFTER UPDATE` sync triggers.
  - Groups multi-session or `64`-turn windows into extractive episode digests (`<= 420` chars) strictly sanitized via `stripTurnCitations` so rollup panoramas never emit leaf Turn-ID citations, paired with salience-weighted L2-normalized `1024`-dim `Float32Array` centroids (`4,096` bytes) weighting standing directives (`1.40x`), session openers (`1.35x`), and explicit state transitions (`1.30x`).
  - Remains a `< 0.05 ms` no-op on stores under `KRUSCH_ROLLUP_MIN_ROWS` (`240` active rows default) with `O(1)` SQLite change-counter watermark caching on unchanged large stores.
  - Wired `searchEpisodeRollups` into Stage 1B of `unifiedRetrieve` to render `#### 🗂️ Hierarchical Episode Panorama` on macro summarization/ordering queries within `safeLimitTokens`, rescue deep pre-scan child turns beyond `KRUSCH_MAX_ACTIVE_SCAN`, and pin standing `USER:` directives on generative/advisory queries. Surfaced `rollupCount` in `krusch_context_health` and automatic rollup refresh after `consolidateMemories`.
- **Gated 2-Hop Multi-Session Bridge Expansion (`src/retrieval-bridge.js`, `src/unified-retrieval.js`)**:
  - Added synchronous, zero-RPC second-hop lexical + dense residual retrieval (`expandMultiHopBridges`, `extractBridgeCandidates`, `computeResidualBridgeVector`) to connect entities and uncovered query facets across disjoint sessions while holding the 5-verb tool contract constant.
  - Computes a damped Gram-Schmidt orthogonal residual vector (`v_bridge = normalize(v_hop1 - 0.75 * <v_hop1, v_q> * v_q)`) over existing `Float32Array` blobs and executes a targeted `searchMemoryFts` pass filtered to sessions outside the dominant Hop-1 session, gated on uncovered query stems or concentrated multi-session entity anchors (`rawScore >= 0.56`) so unanswerable Abstention queries never hop.
  - Enforced post-smoothing rank ceilings (`0.84` on uncovered-facet bridges, `0.76` on entity-only bridges) so rescued Hop-2 turns complement rather than displace direct Hop-1 Top-10 anchors, prioritized `_isBridgeHop` candidates in `packTokenBudget` submodular facet packing, and bounded Episode Kernel Smoothing adjacency (`|id_j - id_i| <= radius + 2`).
- **Corpus-Scale-Aware Attribute-Level Abstention Calibration (`src/retrieval-epistemic.js`, `src/unified-retrieval.js`)**:
  - Added `evaluateAttributeGrounding` using `USER:` clause stem frequencies and `±1` same-session turn window co-occurrence (`W_k = U_{k-1} U U_k U U_{k+1}`) with zero hardcoded word lists, distinguishing grounded multi-turn answers (`GROUNDED`), attested entities with unattested/disjoint attributes (`UNATTESTED_ATTRIBUTE`), and unattested multi-term queries (`UNSUPPORTED`).
  - Calibrated raw isotropic cosine ceilings with $\log_{10}(N)$ extreme-value scaling (`scaleShift = min(0.11, max(0, (log10(N) - 2) * 0.055))`) across both `evaluateAttributeGrounding` and `unifiedRetrieve`'s dialogue semantic override floor so `10,000+`-turn `snowflake-arctic-embed2` neighbor distractors (`0.48–0.59` max raw cosine) do not suppress `UNSUPPORTED` (`NO_KNOWN_SUPPORT`) or `UNATTESTED_ATTRIBUTE` (`> ⚠️ **Attribute Grounding Note**`) abstention signals.
- **Closed-System Multi-Split Empirical Verification (`benchmarks/g4_closed_system_v200/`, `124/124` Tests & `5/5` Zero-Leakage Gates)**:
  - Verified across all `2,000/2,000` Official ICLR 2026 BEAM questions (`100K`, `500K`, `1M`, `10M` on 96 GB NVIDIA RTX PRO 6000 Blackwell, `snowflake-arctic-embed2:latest` `8,192` ctx, constant `8K` budget): lifted `100K` Hybrid 8K recall to **`92.58%`** (`+0.21 pp` vs `v1.9.0`, beating Pure Dense `92.50%`; `R@10 = 57.79%`), `1M` `R@10` to **`42.23%`** (`+1.23 pp`; `IF R@10 +5.71 pp`, `TR R@10 +3.97 pp`), and `10M` Hybrid 8K recall to **`55.54%`** (`+0.76 pp` vs `v1.9.0`, **`+2.03 pp` vs Pure Dense `53.51%`**, **`93.00%` on Information Extraction** [`+28.00 pp` vs Dense]).
  - On full closed-system `BEAM-10M` E2E QA (`n = 200/200`, `gpt-oss:120b` + dual `qwen2.5:32b` & `hermes3:latest` Referees, `81.00%` binary inter-rater agreement), lifted `qwen2.5:32b` overall from `47.35%` → **`48.18%` (`+0.83 pp`)** (`58.71%` on `hermes3:latest`), highlighted by **`Multi-Session Reasoning` jumping `+11.79 pp` (`17.75%` → `29.54%`) on `qwen2.5:32b` and `+8.75 pp` (`29.58%` → `38.33%`) on `hermes3:latest` — surpassing proprietary cloud `past.dev` (`28.17%`) on BOTH Referees**, alongside `Abstention` **`+10.00 pp`** (`45.00%` → `55.00%`), `Event Ordering` **`+3.07 pp` / `+9.88 pp`** (`10.57%` / `39.88%`), `Instruction Following` **`+17.50 pp`** (`83.75%` `hermes3`), and `Information Extraction` **`+2.50 pp`** (`70.00%` `hermes3` vs `past.dev` `68.75%`).

## [1.9.0] - 2026-10-25

### Added
- **Sovereign 8K Embedding Engine Upgrade (`snowflake-arctic-embed2`)**:
  - Upgraded the default local Ollama embedding model from 512-token `bge-large` to `8,192`-token `snowflake-arctic-embed2` (`1024` dims, ~`664 MB` VRAM) across `src/embedding-helper.js`, `bin/cli.js`, `scripts/benchmark_official_beam.js`, and `scripts/run_beam_closed_g4.sh`.
  - Added modern Ollama `POST /api/embed` support with automatic HTTP `404` fallback to legacy `/api/embeddings`, model-aware chunk sizing, Matryoshka (`MRL`) dimension truncation (`dimensions: 1024`) for `qwen3-embedding` and `nomic-embed-text`, asymmetric query formatting (`formatEmbeddingQuery`, `mode: 'query'`), and isotropic contrastive cosine calibration (`calibrateQuerySimilarity`) wired across `unifiedRetrieve`, `searchMemory`, `nuggetNudges`, and `handleProactiveNudge`.
- **Compact Binary `Float32Array` Vector Storage (`embedding_blob`)**:
  - Added `embedding_blob BLOB` migration and lazy startup backfill (`encodeEmbeddingBlob` / `decodeEmbeddingBlob` with unaligned `Uint8Array` buffer slice handling) across `src/sqlite-engine.js`, `src/storage-adapter.js`, and `src/memory-engine.js`. Cuts 1024-dim SQLite vector storage footprint by ~4.5x (`4,096` bytes vs ~18–22 KB JSON text) and eliminates `JSON.parse` overhead on cold scans while maintaining full backward compatibility.
- **External-Content Porter-Stemmed SQLite FTS5 Index (`ide_agent_memory_fts`)**:
  - Provisioned `USING fts5(content, tags, content='ide_agent_memory', content_rowid='id', tokenize='porter unicode61')` with `AFTER INSERT`, `AFTER DELETE`, and `AFTER UPDATE OF content, tags` sync triggers plus BM25-ranked `searchMemoryFts` (`src/sqlite-engine.js`). Enables sub-millisecond deep lexical recall across multi-thousand-row stores beyond the active scan window (`KRUSCH_MAX_ACTIVE_SCAN`) with automatic `LIKE` fallback.
- **Passive State Evolution & Corpus-Wide Lexical Grounding (`src/retrieval-epistemic.js`, `src/unified-retrieval.js`)**:
  - Added `detectTemporalUpdates` to surface a bounded `### 🔄 Chronological State Evolution (Earlier → Latest)` header and `temporal_updates` array when passive conversational turns mutate a shared subject without explicit `supersede` lineage.
  - Added `computeCorpusUnattestedTerms` to emit a non-suppressing `> ℹ️ **Lexical Grounding Note**` whenever distinctive query terms have zero exact or stemmed occurrences anywhere in the project store (guarding against partial-entity hallucination on Abstention probes without suppressing retrieved turns).
- **Speech-Act Stratification, Top-Placed Compact Timelines & Continuous Relevance Tie-Breaking (`src/retrieval-lexical.js`, `src/unified-retrieval.js`)**:
  - Added `isSequenceOrderQuery`, `isKnowledgeUpdateQuery`, `isGenerativeOrAdvisoryQuery`, and `STATE_TRANSITION_REGEX` to stratify standing directives into Top-10/Top-20 slots on generative/advisory requests while preserving primary factual slots on retrospective recall queries.
  - Placed compact 24-milestone `### 📅 Chronological Event Sequence (Oldest → Newest)` summaries (`formatCompactTimelineEntry`) above relevance-ordered `[MEMORY]` blocks on explicit sequence-ordering queries, and tracked continuous `_unclampedScore` across hybrid boosts and RM3 pseudo-relevance feedback.
  - Validated across two hermetic single-box Closed-System Official ICLR 2026 `Mohammadta/BEAM` (`100K`, `n = 400/400` on 96 GB Blackwell G4) campaigns (`5/5` `verify_zero_leakage.js` checks passing on all Stock & QLoRA `400/400` audit logs):
    - Holding `bge-large` (`512` ctx) fixed against `v1.8.1`: lifted 9-category `Packed 8K` recall from **`91.99%` → `92.97%`** (`+0.98 pp`; `R@10 = 54.20%`) and full `400/400` Stock `gpt-oss:120b` E2E QA from **`63.92%` → `67.19%`** (`qwen2.5:32b`) and **`69.19%` → `73.53%`** (`hermes3:latest`).
    - Switching to `snowflake-arctic-embed2:latest` (`8,192` ctx, `40.62s` cold-room embedding, `-23.1%` time): lifted pure `Dense 8K` recall from **`91.48%` → `92.41%`** (`+0.93 pp`), `Hybrid R@10` from **`54.20%` → `57.69%`** (`+3.49 pp`), `R@20` from **`68.11%` → `70.88%`** (`+2.77 pp`), and `R@30` from **`76.67%` → `78.04%`** (`+1.37 pp`; `Packed 8K = 92.37%`), achieving **`64.26%`** (`qwen2.5:32b`) / **`70.60%`** (`hermes3:latest`) full `400/400` Stock `gpt-oss:120b` E2E QA (`88.00%` binary inter-rater agreement) with gains on `Contradiction Resolution` (**`85.94%` / `92.50%`** Stock; **`85.00%` / `98.13%`** QLoRA vs `past.dev` `78.13%`), `Summarization` (**`90.46%`** `hermes3`), `Temporal Reasoning` (**`82.50%`**), and `Event Ordering` (**`9.68%` / `43.17%`**).
    - Extended closed-system SQLite evaluation across all remaining higher-context splits (`Mohammadta/BEAM` `500K` [`700/700`], `1M` [`700/700`], and `Mohammadta/BEAM-10M` [`200/200`] — **all `100` conversations, `163,559` turns, `~178.34M` tokens, and `2,000/2,000` questions** via `scripts/benchmark_official_beam_long.js`, `scripts/prepare_beam_split.py`, and `benchmarks/verify_zero_leakage_long.js`): `unifiedRetrieve` achieves **`78.67%` question-weighted 9-cat recall** vs. **`76.88%` Pure Dense 8K** (`+1.79 pp` overall: `81.51%` [`+2.70 pp`] at `500K`, `74.15%` [`+1.91 pp`] at `1M`, `54.78%` [`+1.27 pp`, `88.00%` IE, `83.75%` KU] at `10M`) and **`62.02%` (`qwen2.5:32b`) / `70.64%` (`hermes3:latest`)** E2E QA across all `2,000` questions (`83.10%` binary agreement), exhibiting zero E2E degradation from `100K` → `500K` → `1M` (`70.60%` → `71.82%` → `72.86%` on `hermes3`) and beating cloud `past.dev` on `Contradiction Resolution` across all 4 splits (`100K`, `500K`, `1M`, `10M`).
- **Git-Blob Cryptographic Provenance Verification (`benchmarks/verify_zero_leakage.js`)**:
  - Upgraded Check 3 to verify `provenance_sha256` digests against either the live working tree or authentic committed Git history blobs (`git log` / `git show`) while auditing historical blobs against Check 1/2/5 anti-gaming invariants—allowing retrieval source evolution without invalidating archived `v1.8.1` G4 audit logs.

### Fixed
- **Production Hardening (`24c4b8f`)**:
  - Enforced finite-value validation and expected 1024-dim truncation/rejection in `src/embedding-helper.js`.
  - Scoped `ide_agent_nuggets` (`nuggetRemember`, `nuggetForget`, `nuggetList`) by `(key, project)` with automatic composite primary-key SQLite migration so distinct projects sharing `~/.krusch-context` never collide on steering keys (`handoff`, `style`, etc.).
  - Scoped `auditor_feedback` weight queries and updates by `project` in `src/proactive-engine.js`.
  - Fixed `supersedeMemory` (`src/memory-engine.js`) in SQLite mode so embedding outages fall back cleanly to `embedding = null` rather than failing the transaction, and wrapped `consolidateMemories` archival in an atomic transaction.

## [1.8.1] - 2026-10-17

### Added
- **Span-Grounded Provenance & Automatic Drift Detection (`INV-12`)**:
  - Extended `krusch_context_remember` provenance metadata (`file`, `locator`, `quoted_sentence`, `start_line`, `end_line`, `anchor_hash`) to anchor architectural decisions and invariants to exact source code or configuration spans without duplicating full file bodies in SQLite.
  - Added `evaluateMemorySpanDrift` in `src/memory-engine.js`: when `retrieve(include_state: true)` compiles project state, anchored memories verify their `anchor_hash` against disk. If lines shifted above the span (`quoted_sentence` still present verbatim), `start_line..end_line` self-heals automatically; if the anchored span was mutated or deleted, the memory is surfaced under `## ⚠️ Span-Grounded Drift Review` for `revise` review.
  - Enhanced `krusch_context_nudge` (`src/proactive-engine.js`) with deterministic file/span provenance matching so invariants anchored to a specific `provenance.file` or `provenance.quoted_sentence` trigger with high precision when that file or span is modified.
  - Added `anchored` and `drifted` span counts to `krusch_context_health`.
- **Pre-Write Secret Refusal, Fleet Attribution & Session Briefing Hygiene**:
  - Added deterministic secret refusal (`scanForSecretLeak`) in `addMemory` and `nuggetRemember` to block raw API keys, PATs, and private keys before persistence.
  - Enriched `provenance` with `host_node`, `client` (auto-detected via MCP handshake `server.getClientVersion()`), and `model` attribution.
  - Added dedicated `## 🤝 Active Session Handoff` banner (`key: 'handoff'`) and prioritized open `blocker` records ahead of resolved `bug` postmortems in `compileProjectState`.
  - Deduplicated state-packed memory IDs and nugget keys in `unifiedRetrieve({ include_state: true })` so wildcard session hydrations never double-pack the top state header records.
- **Database Connection String Support**:
  - Updated `db/pool.js` to accept `DATABASE_URL` or `DBOS_DATABASE_URL` directly when running in optional `postgres` storage mode.

## [1.8.0] - 2026-09-23

### ⚠️ Breaking Changes & Migration Guide
v1.8.0 collapses the tool surface to strictly 5 canonical verbs (`retrieve`, `remember`, `revise`, `nudge`, `health`). For backward compatibility, legacy tool invocations will log a deprecation warning and execute the appropriate verb for one minor release cycle.

| Old Tool (v1.7.0) | v1.8.0 Canonical Replacement | Migration Notes |
| :--- | :--- | :--- |
| `krusch_context_add_memory` | `krusch_context_remember({ content, category })` | Closed taxonomy (`decision`, `bug`, `invariant`, `lesson`, `blocker`). Non-blocking near-duplicate check. |
| `krusch_context_nugget_remember` | `krusch_context_remember({ key, content })` | Sets key-value persistent steering nugget. |
| `krusch_context_search_memory` | `krusch_context_retrieve({ query, mode: 'memory' })` | Packed within `limit_tokens` budget. |
| `krusch_context_compile_state` | `krusch_context_retrieve({ query: '*', include_state: true })` | State briefing prepended to retrieved context. |
| `krusch_context_supersede_memory` | `krusch_context_revise({ action: 'supersede', target_id, content })` | Preserves temporal lineage links. |
| `krusch_context_invalidate_memory` | `krusch_context_revise({ action: 'invalidate', target_id, reason })` | Strictly requires a non-empty `reason`. |
| `krusch_context_nugget_forget` | `krusch_context_revise({ action: 'forget_nugget', key })` | Retires persistent nugget by key. |
| `krusch_context_proactive_nudge` | `krusch_context_nudge({ trigger: 'pre_commit', code })` | Findings capped at 3. `every_turn` trigger is rejected. |
| `krusch_context_nudge_feedback` | `krusch_context_nudge({ action: 'feedback', rule_id, feedback })` | Persists dynamic rule weights in SQLite. |
| `krusch_context_nugget_nudges` | `krusch_context_retrieve({ query, category: 'invariant' })` | Unified retrieval with structured citations. |
| `krusch_context_search_code` | Moved to dedicated `krusch-git` or IDE search | Decoupled from memory engine. |
| `krusch_context_search_symbols` | Moved to dedicated `krusch-git` or IDE search | Decoupled from memory engine. |
| `krusch_context_symbol_graph` | Moved to dedicated `krusch-git` or IDE search | Decoupled from memory engine. |
| `krusch_context_semantic_route` | Moved to standalone `krusch-router` | Decoupled from memory engine. |
| Companion extensions (`law`, `nexus`, `biz`) | Standalone companion MCP servers | Run as independent processes. |

### Added
- **5-Verb Canonical Tool Surface**:
  - Collapsed the MCP default tool menu to strictly 5 canonical verbs:
    1. `retrieve` (`krusch_context_retrieve`): Project memory, persistent steering nuggets, and state briefing retrieval with strict `limit_tokens` budget packing and structured citations.
    2. `remember` (`krusch_context_remember`): Unified write API for episodic memory and steering nuggets with near-duplicate detection (`cosine >= 0.85`), closed taxonomy (`decision`, `bug`, `invariant`, `lesson`, `blocker`), and provenance tracking.
    3. `revise` (`krusch_context_revise`): Temporal superseding (with lineage links) or explicit invalidations (with mandatory reason).
    4. `nudge` (`krusch_context_nudge`): Lightweight invariant auditor (max 1–3 findings with code evidence) and feedback weight adjustment.
    5. `health` (`krusch_context_health`): Operational health, storage mode, category counts, and 30-day TTL decay review.
- **Zero-Docker On-Ramp (`npx krusch-context-mcp init`)**:
  - Implemented `bin/cli.js` providing instant workspace setup using Node 22 built-in `node:sqlite` (`.agent/context.db`).
  - Automatically writes `.env`, seeds starter context, installs `AGENTS.md` protocol in the project root, verifies health, and outputs copy-paste MCP configs for Cursor, Claude Code, and Claude Desktop.
- **Agent Operating Protocol Templates (`templates/`)**:
  - Added `templates/AGENTS.md`, `templates/.cursorrules`, and `templates/CLAUDE.md` providing concrete tool-calling instructions for agents to follow the 5-verb lifecycle.
- **Canonical Embedding Standardization**:
  - Standardized on `bge-large` (1024-d) with local Ollama (`OLLAMA_URL`) or cloud OpenRouter, preserving offline lexical fallback when no embedding service is configured.
- **Safe Memory Writes**:
  - Enforced closed taxonomy (`decision`, `bug`, `invariant`, `lesson`, `blocker`).
  - Implemented semantic near-duplicate detection (`cosine >= 0.85`) warning before twin insertion and proposing `revise(action: 'supersede')`.
  - Enforced mandatory justification reason for invalidating rules.
  - Added provenance tracking (`author`, `file`, `commit`, `pr`, `confidence`).
  - Added 30-day TTL decay review.
- **Automated Documentation Generator (`scripts/generate_docs.js`)**:
  - Generates `docs/TOOL_REFERENCE.md` directly from tool code schemas (`npm run docs:generate`).
- **2-Page Architecture Specification Note (`docs/ARCHITECTURE.md`)**:
  - Covers SQLite/Postgres schemas, indexes, embedding dimension invariants, and failure modes.

### Changed
- **Excised Non-Memory Engines**:
  - Quarantined companion extension bridges (`law`, `nexus`, `biz`, `polygres-cloud`, `semantic-router`) to their independent standalone repositories.
  - Moved Codebase RAG and AST chunking (`ast-chunker.js`, `git-engine.js`) to dedicated `krusch-git` repository.
  - Purged dead re-exports (`v2-engine.js`, `think-engine.js`, `polygres-cloud.js`, `session-engine.js`, `skills-engine.js`).
  - Rewrote `README.md` to be an honest, grounded 1-page guide without marketing buzzwords ("sovereign triad", "holographic", arXiv jargon).
- **Storage Layer Evolution**:
  - Migrated from `better-sqlite3` to Node 22 native `node:sqlite` (`DatabaseSync`).
  - Dropped `better-sqlite3`, `ml-pca`, and `@opentelemetry/*` packages. Zero native C++ compilation dependencies.
  - Added `engines.node >= 22.0.0` in `package.json`.
  - Added `src/storage-adapter.js` supporting dual-mode persistence (`node:sqlite` default, PostgreSQL fleet mode optional).

## [1.7.0] - 2026-09-23

### Added
- **Sovereign Triad Companion Suite**:
  - Integrated `krusch-nexus` (Universal Document Ingestion & Citation Spine, 6 tools).
  - Integrated `krusch-law` (Legal Intelligence & Statute-to-Code Traceability, 8 tools).
  - Integrated `krusch-biz` (Corporate Intelligence, Controlling Clause Precedence & Diffing, 7 tools).
  - Integrated L2 Neural Semantic Router (`krusch_context_semantic_route`, 3 tools) with calibrated centroids for code, deep reasoning, high-risk, and sovereign domains.
  - Added proactive trajectory auditor guardrails in `krusch_context_proactive_nudge` for ungrounded citations, contract drafting, and statutes.
  - Added Sovereign Triad presets (`sovereign`, `triad`, `ecosystem`) mounting Core + Law + Nexus + Biz + Semantic Router (37 tools total).

### Changed
- **Architectural Separation of Research Machinery**:
  - Extracted 15 experimental research engines (AgentDebugX, DataFlow, Setwise, AREX, ACM, Teacher Distillation, Multi-Agent Resilience Gate) to the dedicated standalone companion package [`krusch-research-mcp`](https://github.com/kruschdev/krusch-research-mcp).
  - Folded in-memory token deduplication (`selectMinimalCoveringSet`) directly into `src/prune-helper.js` for server-side token budget packing in `unifiedRetrieve`.
  - Moved `src/extensions/company-brain/v2-engine.js` to internal `src/v2-engine.js` for interaction memory writes, eliminating exposed extension overhead.
  - Pruned stale companion servers (`skills-docs`, `session-bridge`, `company-brain`).
  - Streamlined `krusch-context-mcp` product surface to strictly 13 core daily driver tools (~900 tokens) and companion sovereign domain extensions.
  - Updated tool contract tests (`tests/tool-contract.test.js`) to enforce 0 research tools, 0 collisions, and audited documentation against stale full-suite claims.

## [1.6.3] - 2026-09-18

### Added
- **Embedding Dimension Single Source of Truth & Runtime Poison Guard**:
  - Enforced `getConfiguredEmbeddingDim()` resolving `EMBED_DIMS` (default: 1024) across the entire engine.
  - Implemented `validateVectorDimension()` runtime guard in `getEmbedding()` and `getOllamaEmbedding()`, immediately rejecting poison vectors with mismatched dimensions before database operations.
  - Added automated PostgreSQL vector column dimension inspection in `krusch_context_health`, dynamically validating `ide_agent_memory`, `ide_agent_nuggets`, and `blobs` against configured dimensions.
  - Added transactional schema migration script [`db/migrate_dimensions.sql`](db/migrate_dimensions.sql) to easily alter vector columns and rebuild HNSW indexes between 1024-d and 1536-d.
- **Frozen Benchmark Fixtures (`evals/fixtures/`)**:
  - Published frozen, versioned JSON benchmark fixtures:
    - [`evals/fixtures/corpus_14_ablation.json`](evals/fixtures/corpus_14_ablation.json) (14-query in-corpus ablation).
    - [`evals/fixtures/express_benchmark_10.json`](evals/fixtures/express_benchmark_10.json) (10-query foreign codebase benchmark on Express).
  - Added contract tests in `tests/eval-fixtures.test.js` verifying fixture schema and query invariants.
- **Public Foreign Codebase Evaluation (`npm run eval:foreign`)**:
  - Validated retrieval generalization on `expressjs/express` (206 files, 167 blobs, 3,354 symbols).
  - Empirical results show Hybrid RRF delivering **70.0% Recall@1 / 0.783 MRR (60.0% on code identifiers)**, outperforming Dense alone (60.0% R@1 / 0.733 MRR, 40.0% on code identifiers):
    | Method | Recall@1 | Recall@5 | Recall@10 | MRR | Identifiers R@1 | Semantic R@1 |
    |---|---|---|---|---|---|---|
    | **BM25 Lexical** | 10.0% (1/10) | 10.0% (1/10) | 10.0% (1/10) | 0.100 | 20.0% (1/5) | 0.0% (0/5) |
    | **Dense Cosine** (1024-d) | 60.0% (6/10) | 90.0% (9/10) | 90.0% (9/10) | 0.733 | 40.0% (2/5) | 80.0% (4/5) |
    | **Hybrid RRF** (`search_code`) | **70.0% (7/10)** | **90.0% (9/10)** | **90.0% (9/10)** | **0.783** | **60.0% (3/5)** | **80.0% (4/5)** |
- **AST Chunker CommonJS Support**:
  - Enhanced `src/ast-chunker.js` to extract CommonJS and prototype method assignments (`exports.foo = function`, `res.format = function`, etc.).

### Changed
- Aligned documentation, `.env.example`, and setup guides to emphasize `baai/bge-large-en-v1.5` (1024 dims) as the sovereign zero-VRAM drop-in model.
- Synchronized server version to `1.6.3` across `package.json`, core MCP server, and all 5 companion servers.

## [1.6.2] - 2026-09-18

### Added
- **3-Way Retrieval Accuracy Benchmark (`scripts/eval_accuracy.js`)**:
  - Implemented empirical 3-way ablation suite comparing pure BM25 lexical search, pure dense vector search (`bge-large` 1024-d), and Hybrid Reciprocal Rank Fusion (`search_code`).
  - Evaluated on 14 technical benchmarks across conceptual architecture and exact code identifiers, demonstrating Hybrid RRF delivering **92.9% Recall@1 (100% on code identifiers) and 0.964 MRR**, outperforming pure Dense (78.6% R@1 / 0.881 MRR) and pure BM25 (21.4% R@1 / 0.238 MRR).
- **Agent Ergonomics & Automatic Project Grounding**:
  - Implemented automatic git repository detection (`detectCurrentProject()`) across `compileProjectState`, `unifiedRetrieve`, `searchBlobs`, and memory engines, eliminating tedious manual project arguments.
  - Added compound single-turn retrieval (`unifiedRetrieve` with `include_state=true`) packing real-time git status, active episodic memories, and structural symbols into a single MCP turn.
  - Added core agent protocol prompts (`session_start`, `pre_commit`) for Cursor and Claude Code.
- **Zero-VRAM Inference & OpenRouter Auto-Routing**:
  - Added zero-VRAM cloud inference support with automatic OpenRouter routing for embeddings (`baai/bge-large-en-v1.5`, 1024-d drop-in matching sovereign schema) and chat completions (`google/gemini-2.5-flash`).
  - Added zero-dependency regex heuristic fallback tagger for keyword extraction when no local LLM or API keys are present.
- **Automated Tool Contract Invariants (`tests/tool-contract.test.js`)**:
  - Added CI contract tests enforcing tool counts (13 Core, 26 Extended Core, 35 Companion Extensions, 61 Full Suite), zero naming collisions, and documentation synchrony.

### Changed
- Synchronized server version to `1.6.2` across `package.json`, core MCP server, and all 5 companion servers (`company-brain`, `polygres-cloud`, `research`, `session-bridge`, `skills-docs`).
- Updated `docs/EVALS.md` with complete 3-way ablation tables and empirical analysis.

## [1.6.1] - 2026-09-18

### Security
- **CVE-2026-13676 Transitive Dependency Override**: Pinned `fast-uri` to `4.1.3` via npm overrides, neutralizing the URI parsing vulnerability in transitive `@modelcontextprotocol/sdk` and `ajv` dependencies.

### Fixed
- **Tool-Count Discrepancy & Registration Reconciliation**: Added `krusch_context_nudge_feedback` to the `EXTENDED_CORE_TOOLS` set (13 extended tools), bringing the Extended Core profile to 26 tools total (13 core + 13 extended) and the Full monolithic suite to exactly 61 tools (26 + 35 companion extensions). Eliminates runtime log and schema off-by-one discrepancies.
- **Server Version Synchronization**: Synchronized MCP server initialization handshake and health check reporting to version `1.6.1` across core and all companion extension servers (`polygres-cloud`, `company-brain`, `research`, `session-bridge`, `skills-docs`).
- **Documentation & Specification Alignment**: Aligned tool counts across `AGENTS.md`, `README.md`, and `docs/TOOL_REFERENCE.md` to reflect 13 Core, 26 Extended Core, 35 Companion Extensions, and 61 Full Suite tools.

## [1.6.0] - 2026-09-18

### Added
- **Decoupled Architecture (Core + 5 Modular Companion Extensions)**:
  - Reorganized monolith into a 13-tool Sovereign Core Engine with 5 independent companion extensions under `src/extensions/` (`company-brain`, `research`, `polygres-cloud`, `session-bridge`, `skills-docs`).
  - Added standalone runnable MCP servers for all 5 companion extensions (`npm run start:research`, `npm run start:company-brain`, `npm run start:cloud`, `npm run start:session`, `npm run start:skills`).
  - Dynamic extension loader in `src/extensions/index.js` supporting `--extensions=...` and `KRUSCH_EXTENSIONS=...`.
- **Memory Hygiene Promoted to Core**:
  - Promoted `krusch_context_supersede_memory` and `krusch_context_invalidate_memory` into the Sovereign Core profile (13 tools default), enabling active knowledge deprecation out-of-the-box.
- **Accuracy Benchmark**:
  - Added `scripts/eval_accuracy.js` (`npm run eval:accuracy`) evaluating retrieval Recall@k and publishing empirical evaluations.

### Changed
- **Sovereign Local-First Identity**:
  - Reaffirmed local PostgreSQL + Ollama (`bge-large`, 1024 dims) as the primary sovereign default (13 tools, ~900 prompt tokens).
  - Polygres Cloud cleanly decoupled as an optional high-throughput turnkey cloud runtime and companion extension (`npm run start:cloud`), eliminating automatic vendor push.
- **Accurate Profile Tiers**:
  - `core` (13 tools, default)
  - `extended` (26 tools: Core + memory lifecycle, Git DAG inspection, cited thinking, nudge feedback)
  - Companion Extensions (35 tools across 5 extensions: `research` [15], `company-brain` [8], `polygres-cloud` [5], `skills-docs` [5], `session-bridge` [2])
  - `full` (61 tools: Core + Extended + all 5 companion extensions in-process)
- **Backward-Compatibility Re-Exports**: Retained lightweight re-exports in `src/` (`v2-engine.js`, `agentdebugx-engine.js`, `session-engine.js`, etc.) pointing to `src/extensions/` to maintain 100% compatibility for external consumers.
- **Clean Server Startup**: Stripped unneeded experimental and v2 table migrations from core startup (`verifyDatabase()` now strictly checks only core memory and git tables).

### Fixed
- **Secrets and Configuration Hygiene**: Scrubbed all internal IPs, hostnames, and database credentials from `README.md`, `spec.md`, and sample configuration files.
- **Smoke Test Profiles Consistency**: Aligned standalone JSON-RPC test runners (`test_v2_memory.js`, `test_v2_lens_graph.js`, `test_v2_action_memory.js`, `test_teacher_distillation.js`, `test_think.js`, `test_feedback.js`) to default `KRUSCH_PROFILE` to `full` when executed individually.

## [1.5.0] - 2026-09-16

> *Archival Note*: Version 1.5.0 represents the pre-decoupling monolithic architecture (64 tools in-process). In version 1.6.0+, the server was refactored into a 13-tool Sovereign Core with 5 modular companion MCP extensions (61 tools total across the suite).

### Added
- **Polygres Cloud v0.5.0 Runtime Integration (`src/polygres-cloud.js`)**: Direct agent control over cloud collections, in-engine text vectorization, model discovery, and quota monitoring.
- **Native In-Engine Embeddings Out-of-the-Box**: Configured Polygres native in-engine embeddings (`text-embedding-3-small`, `text-embedding-3-large`) as the zero-config default, eliminating external embedding API keys, local VRAM requirements, and data movement.
- **5 New Polygres Cloud MCP Tools (64 Tools Total)**:
  - `polygres_cloud_usage`: Live quota monitoring tracking the 500M monthly free microcredits directly from Cursor & Claude Code.
  - `polygres_cloud_search`: Pure-text semantic and hybrid search with in-engine vectorization.
  - `polygres_cloud_models`: Discovers available in-engine embedding models and dimensions.
  - `polygres_cloud_capabilities`: Inspects server-side pgContext version, HNSW limits, and contract.
  - `polygres_cloud_embedding_configs`: Lists watched-table automated in-database embedding pipelines.
- **Dual-Engine Adapter (`@krusch/toolkit/polygres`)**: Seamless switching between direct local PostgreSQL wire pool and Polygres Cloud Runtime API.
- Automated integration test suite `tests/test_polygres_cloud.js`.

### Changed
- Expanded total MCP tool count from 59 to **64 tools**.
- Streamlined `README.md` into 5 core capability pillars, updated mermaid architecture diagram, and clarified dual-path setup.
- Updated `docs/TOOL_REFERENCE.md`, `docs/POLYGRES_DOCUMENTATION.md`, `docs/SETUP.md`, `docs/EPISODIC_MEMORY.md`, and `docs/KRUSCH_CONTEXT_MCP_DEEP_DIVE.md`.
- Bumped package version to `1.5.0`.

## [1.4.0] - 2026-09-16

### Added
- **Diverse Skill Routing (DSR, arXiv: 2609.05824)**: Added `krusch_context_route_skills` tool using Determinantal Point Processes (DPP) to retrieve orthogonal, non-redundant agent skills matching a task query without token bloat.
- **Emergence World Multi-Agent Resilience Gate (arXiv: 2609.17320)**: Added `krusch_context_evaluate_resilience` tool for auditing multi-agent execution traces, detecting cascading failure depth, circular delegation deadlocks, and credential leakage across agent handoffs.
- **Hierarchical Teacher Memory Distillation (arXiv: 2608.07169)**: Added `krusch_context_distill_teacher_memory`, `krusch_context_retrieve_teacher_distillation`, and `krusch_context_distill_function_memory` for logging and retrieving cross-model student trajectory corrections.
- **Temporal Fact Superseding & Invalidation (MobileMem, arXiv: 2608.13606)**: Added `krusch_context_supersede_memory` and `krusch_context_invalidate_memory` with lineage tracking and exclusion of superseded records from active semantic retrieval.
- Automated unit test suite `tests/research-tools.test.js` covering DSR and Resilience Gate evaluations.

### Fixed
- **Missing `session_handoffs` Migration**: Added `initSessionEngineTable()` in `src/session-engine.js` and wired into `src/index.js` database startup, resolving `relation "session_handoffs" does not exist` errors on fresh databases.
- **Homelab Path & Standalone Portability**: Generalized `HOMELAB_ROOT` in `src/session-engine.js` to dynamically resolve `process.env.HOMELAB_ROOT || (process.env.HOME ? path.join(process.env.HOME, 'homelab') : process.cwd())`. Embedded self-contained algorithms (`routeDiverseSkills`, `evaluateMultiAgentResilience`, `filterActiveMemories`, `prune-helper.js`) ensuring 100% standalone execution without monorepo dependencies.
- **Privacy & Secrets Sanitization**: Audited and scrubbed all private homelab IP addresses, real database passwords, internal node names, and internal configurations from git tracking and documentation.
- **Test Runner Environment**: Updated `npm test` script in `package.json` to load `--env-file=.env`, preventing PostgreSQL connection timeouts.
- **Defensive Repository Queries**: Updated `tests/memory-engine.test.js` to gracefully skip if the Git repository table has not been initialized.

### Changed
- Expanded total MCP tool count to **53 tools**.
- Bumped server and package version to `1.4.0`.

## [1.3.0] - 2026-07-24

### Added
- **AgentDebugX Engine (`src/agentdebugx-engine.js`)**: Failure observability, trajectory root-cause attribution, and Error Hub recovery patch retrieval (`krusch_context_log_agent_failure`, `krusch_context_search_failures`, `krusch_context_get_recovery_pattern`). Based on ArXiv: 2607.18754.
- **DataFlow-Harness Engine (`src/dataflow-engine.js`)**: Grounded code-agent platform for constructing editable data/ingestion pipelines via typed, schema-validated DAG mutations (`krusch_context_register_pipeline_operator`, `krusch_context_inspect_pipeline_registry`, `krusch_context_mutate_pipeline_dag`). Based on ArXiv: 2607.16617.
- **Rubric4Setwise Selection Engine (`src/setwise-engine.js`)**: Rubric-oriented document-set selection evaluating Redundancy, Conflict, and Complementarity into minimal covering context sets (`krusch_context_setwise_rerank` & `setwise_rerank` in `unifiedRetrieve`). Based on ArXiv: 2607.19238.
- **AREX Deep Research Engine (`src/arex-engine.js`)**: Recursively self-improving inner research evidence tracking paired with outer self-improvement constraint audits (`krusch_context_update_research_state`, `krusch_context_arex_audit`). Based on ArXiv: 2607.21461.
- Automated integration test suite `tests/test_ai_watch_integrations.js`.

### Changed
- Expanded total MCP tool count from 33 to 42 tools.
- Updated `README.md`, `INFLIGHT.md`, and project documentation with formal citations and paper acknowledgments.

## [1.2.0] - 2026-07-17

### Added
- Trajectory auditing and analysis tool `krusch_context_analyze_trajectory` utilizing STRACE for step-level execution path tracing and Causal Fault Isolation in versioned interaction memory.
- Multi-scale context block compilation (micro, meso, and macro scales) in the proactive auditor (`krusch_context_proactive_nudge`).
- Automated tests and client smoke tests for the trajectory analysis tool.
- Initial preparation for open-source release (SpectralQuant Ollama Bridge support).

### Changed
- Updated documentation across `AGENTS.md`, `README.md`, and `docs/TOOL_REFERENCE.md` to list and describe all 32 MCP tools.
- Optimistically truncated trace fields in memory state updates to prevent database bloat.
- Rewrote `README.md` to meet documentation standards (badges, capabilities table, setup instructions).
- Moved hardcoded database credentials to environment variables (`.env`).
- Updated `docker-compose` volume mounts for improved containerization.

### Fixed
- Stabilized MCP server by replacing hardcoded local paths with environment-aware configurations.

### Security
- Generated and applied standard MIT License.
- Ensured project directory and sensitive files are correctly ignored via `.gitignore`.
