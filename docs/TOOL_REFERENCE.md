# 📖 Krusch Context MCP Tool Reference (v2.0.4)

> Auto-generated from source definitions in `src/index.js`. Run `npm run docs:generate` to synchronize.

Krusch Context MCP enforces a strict **5-verb public contract** (`<= 4,500 B` / `~900` `o200k_base` schema tokens across the full `tools/list` JSON) to maximize host agent accuracy and eliminate tool hallucination.

## ⚡ The 5 Canonical Verbs

| Verb | Short Alias | Purpose |
| :--- | :--- | :--- |
| `krusch_context_retrieve` | `retrieve` | Hydrate project decisions, invariants, and state briefings within a strict token budget. |
| `krusch_context_remember` | `remember` | Persist lasting facts with closed categories (`decision`, `bug`, `invariant`, `lesson`, `blocker`) and duplicate warning. |
| `krusch_context_revise` | `revise` | Update facts via temporal superseding (`supersede`) or retire rules with mandatory justification (`invalidate`). |
| `krusch_context_nudge` | `nudge` | Pre-edit / pre-commit invariant auditor and alignment feedback weighting. |
| `krusch_context_health` | `health` | Operational diagnostics, closed-category counts, and 30-day TTL decay review. |

---

## 🔄 Internal Alias Mapping

For backward compatibility, host agent aliases and legacy invocations are automatically intercepted and routed to the corresponding verb:

| Invocation / Alias | Canonical Replacement | Notes |
| :--- | :--- | :--- |
| `retrieve` | `krusch_context_retrieve` | Direct shorthand |
| `remember` | `krusch_context_remember` | Direct shorthand |
| `revise` | `krusch_context_revise` | Direct shorthand |
| `nudge` | `krusch_context_nudge` | Direct shorthand |
| `health` | `krusch_context_health` | Direct shorthand |
| `krusch_context_add_memory` | `krusch_context_remember({ content, category })` | Enforces closed taxonomy |
| `krusch_context_nugget_remember` | `krusch_context_remember({ key, content })` | Sets persistent steering nugget |
| `krusch_context_search_memory` | `krusch_context_retrieve({ query, mode: 'memory' })` | Legacy alias calls `searchMemory` directly |
| `krusch_context_compile_state` | `krusch_context_retrieve({ query: '*', include_state: true })` | Prepends state briefing |
| `krusch_context_supersede_memory` | `krusch_context_revise({ action: 'supersede', target_id, content })` | Preserves temporal lineage |
| `krusch_context_invalidate_memory` | `krusch_context_revise({ action: 'invalidate', target_id, reason })` | Mandatory reason required |
| `krusch_context_nugget_forget` | `krusch_context_revise({ action: 'forget_nugget', key })` | Retires persistent nugget |
| `krusch_context_proactive_nudge` | `krusch_context_nudge({ trigger: 'pre_commit', code })` | Capped at 3 findings |
| `krusch_context_nudge_feedback` | `krusch_context_nudge({ action: 'feedback', rule_id, feedback })` | Dynamic weight adjustment |
| `krusch_context_nugget_nudges` | `krusch_context_retrieve({ query, category: 'invariant' })` | Legacy alias queries `ide_agent_nuggets` |

---

## 🛠️ Detailed Verb Specifications

### `krusch_context_retrieve`

**Description**: Retrieve active memories, rules, and state within a token budget.

#### Parameters

| Parameter | Type | Required | Description |
| :--- | :--- | :---: | :--- |
| `query` | `string` | **Yes** | Search or "*" |
| `mode` | `string` | No |  [hybrid, memory, state] (default: `hybrid`) |
| `category` | `string` | No |  [decision, bug, invariant, lesson, blocker] |
| `limit_tokens` | `number` | No | Max tokens (default: `4000`) |
| `include_state` | `boolean` | No | Include state (default: `false`) |
| `project` | `string` | No | Project |

#### Example Return Shape

```markdown
=== 🧠 Active Context Briefing ===
📦 Persistent Invariants & Steering Rules:
• [invariant] architecture.db_mode: SQLite by default with Node 22

📝 Relevant Episodic Memories:
[#42] (decision) | Relevance: 0.942 | file: src/index.js
Decision to standardize on 5 canonical verbs.

--- Budget: 412 / 4000 tokens used ---
```

---

### `krusch_context_remember`

**Description**: Store memory or nugget with dedup check and provenance.

#### Parameters

| Parameter | Type | Required | Description |
| :--- | :--- | :---: | :--- |
| `content` | `string` | **Yes** | Memory text |
| `category` | `string` | No |  [decision, bug, invariant, lesson, blocker] (default: `lesson`) |
| `key` | `string` | No | Nugget key |
| `provenance` | `object` | No |  |
| `tags` | `array` | No |  |
| `force` | `boolean` | No | Skip dedup (default: `false`) |
| `project` | `string` | No | Project |

#### Example Return Shape

```text
[krusch-context] ✅ Successfully saved memory to SQLite project DB: my-project (decision) #43

⚠️ Near-duplicate memory detected (88.0% match with Memory #12 [decision]: "Use SQLite without native addons.").
If this memory supersedes or contradicts #12, call 'revise' with action: 'supersede', target_id: 12.
```
_(When a near-duplicate with cosine >= 0.85 is found, the tool result also includes metadata fields `warning: "near_duplicate"`, `candidate_id`, `candidate_content`, `similarity`, and `suggested_action`.)_

---

### `krusch_context_revise`

**Description**: Supersede/invalidate a memory or forget a nugget.

#### Parameters

| Parameter | Type | Required | Description |
| :--- | :--- | :---: | :--- |
| `action` | `string` | **Yes** |  [supersede, invalidate, forget_nugget] |
| `target_id` | `number` | No | Memory ID |
| `reason` | `string` | No | Reason |
| `content` | `string` | No | New content |
| `key` | `string` | No | Nugget key |
| `category` | `string` | No |  [decision, bug, invariant, lesson, blocker] |
| `provenance` | `object` | No |  |
| `project` | `string` | No | Project |

#### Example Return Shape

```text
# action: "supersede"
[krusch-context] ✅ Successfully saved memory to SQLite project DB: my-project (decision) #43 (supersedes ID 12)

# action: "invalidate"
[krusch-context] 🗑️ Memory #12 marked as INVALIDATED.
Reason: "Superseded by SQLite WAL architecture."
```

---

### `krusch_context_nudge`

**Description**: Audit code/diff against invariants or record feedback.

#### Parameters

| Parameter | Type | Required | Description |
| :--- | :--- | :---: | :--- |
| `action` | `string` | No |  [audit, feedback] (default: `audit`) |
| `code` | `string` | No | Code or diff |
| `file_path` | `string` | No |  |
| `trigger` | `string` | No |  [pre_commit, pre_edit, manual] (default: `manual`) |
| `hook` | `string` | No | Trigger alias [pre_commit, pre_edit, manual] |
| `rule_id` | `string` | No |  |
| `feedback` | `string` | No |  [helpful, unhelpful, false_positive] |
| `project` | `string` | No | Project |

#### Example Return Shape

```markdown
🛡️ Pre-Commit Invariant Findings (2 active constraints checked):
1. [VIOLATION] invariant:db_query_parameterization
   Line 42 of src/db.js contains raw string template in query.
   Recommendation: Use parameterized $1 bindings.
```

---

### `krusch_context_health`

**Description**: Report storage mode, counts, drift, and decay review.

#### Parameters

| Parameter | Type | Required | Description |
| :--- | :--- | :---: | :--- |
| `project` | `string` | No | Project |

#### Example Return Shape

```markdown
=== 🏥 Krusch Context MCP Health Report ===
* Store Mode: SQLite (.agent/context.db)
* Total Active Memories: 142
  - Decisions: 38
  - Invariants: 44
  - Bugs: 22
  - Lessons: 31
  - Blockers: 7
* Memories > 30 Days Old: 14 (candidates for review or invalidation)
* Status: HEALTHY (Operational)
```

---

