#!/usr/bin/env node

/**
 * @module krusch-context-mcp
 * Universal Memory & Steering Engine for AI Agents.
 * Exposes exactly 5 canonical verbs:
 *   1. retrieve - hybrid context & state retrieval
 *   2. remember - unified memory & nugget write API with duplicate guard
 *   3. revise - temporal superseding and invalidation with mandatory reason
 *   4. nudge - invariant auditor and feedback weighting
 *   5. health - operational status and 30-day TTL decay review
 */

import { realpathSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { loadWorkspaceEnv, importToolkitModule } from './text-utils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
loadWorkspaceEnv(path.resolve(__dirname, '..'));

import { Server as McpServer } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
  ErrorCode,
  McpError
} from "@modelcontextprotocol/sdk/types.js";

import {
  addMemory,
  searchMemory,
  listMemories,
  consolidateMemories,
  compileProjectState,
  supersedeMemory,
  invalidateMemory,
  getHealthStats,
  CLOSED_CATEGORIES
} from './memory-engine.js';
import { nuggetRemember, nuggetNudges, nuggetForget, nuggetList } from './nuggets-engine.js';
import { handleProactiveNudge, recordNudgeFeedback } from './proactive-engine.js';
import { pool, endPoolIfInitialized } from '../db/pool.js';
import { unifiedRetrieve } from './unified-retrieval.js';
import { getStorageMode, setStorageMode, closeSqliteDb } from './storage-adapter.js';
import { getProjectDb, closeAllDatabases } from './sqlite-engine.js';

async function loadMcpToolkit() {
  const loaded = await importToolkitModule('@krusch/toolkit/mcp', '../../../lib/mcp-server.js', import.meta.url);
  if (loaded) {
    return loaded;
  }
  const fallbackToolkit = {
      defineMcpTool({
        name,
        title,
        description = '',
        inputSchema = { type: 'object', properties: {} },
        annotations = {},
        readOnlyHint,
        destructiveHint,
        idempotentHint,
        openWorldHint,
        ...rest
      } = {}) {
        if (typeof name !== 'string' || name.trim().length === 0) {
          throw new Error('[defineMcpTool] Tool "name" must be a non-empty string.');
        }
        const cleanName = name.trim();
        const rawAnnotations = annotations && typeof annotations === 'object' ? annotations : {};
        const normalizedSchema =
          inputSchema && typeof inputSchema === 'object' && !Array.isArray(inputSchema)
            ? {
                ...inputSchema,
                type: inputSchema.type || 'object',
                properties:
                  inputSchema.properties && typeof inputSchema.properties === 'object'
                    ? inputSchema.properties
                    : {},
              }
            : { type: 'object', properties: {} };

        return {
          ...rest,
          name: cleanName,
          description: String(description ?? ''),
          inputSchema: normalizedSchema,
          annotations: {
            ...rawAnnotations,
            title: String(rawAnnotations.title || title || cleanName),
            readOnlyHint: Boolean(readOnlyHint ?? rawAnnotations.readOnlyHint ?? true),
            destructiveHint: Boolean(destructiveHint ?? rawAnnotations.destructiveHint ?? false),
            idempotentHint: Boolean(idempotentHint ?? rawAnnotations.idempotentHint ?? true),
            openWorldHint: Boolean(openWorldHint ?? rawAnnotations.openWorldHint ?? false),
          },
        };
      },
      registerMcpHandlers(targetServer, tools = [], toolHandler, options = {}) {
        const normalizedTools = Array.isArray(tools)
          ? tools.map((tool) => fallbackToolkit.defineMcpTool(tool))
          : [];
        const fallbackServerName = String(options.serverName || 'mcp-server');

        const listToolsHandler = async () => ({ tools: normalizedTools });
        const callToolHandler = async (request) => {
          const toolName = String(request?.params?.name ?? '');
          const toolArgs = request?.params?.arguments ?? {};
          try {
            const result = await toolHandler(toolName, toolArgs, request);
            if (result && typeof result === 'object' && Array.isArray(result.content)) {
              return result;
            }
            if (result && typeof result === 'object') {
              return {
                content: [{ type: 'text', text: JSON.stringify(result) }],
                ...(result.ok === false ? { isError: true } : {}),
              };
            }
            return {
              content: [{
                type: 'text',
                text: JSON.stringify({
                  ok: true,
                  tool: toolName,
                  summary: 'Completed',
                  data: { result: result ?? null },
                }),
              }],
            };
          } catch (error) {
            if (
              options.rethrowMcpError === true &&
              error &&
              typeof error === 'object' &&
              (error instanceof McpError ||
                error.name === 'McpError' ||
                (typeof error.code === 'number' && error.code <= -32000))
            ) {
              throw error;
            }
            const code = error?.code ? String(error.code) : 'TOOL_ERROR';
            const msg = error instanceof Error ? error.message : String(error);
            return {
              isError: true,
              content: [{
                type: 'text',
                text: JSON.stringify({
                  ok: false,
                  tool: toolName || fallbackServerName,
                  summary: `Error executing tool: ${msg}`,
                  error: { code, message: `Error executing tool: ${msg}` },
                }),
              }],
            };
          }
        };

        targetServer.setRequestHandler(ListToolsRequestSchema, listToolsHandler);
        targetServer.setRequestHandler(CallToolRequestSchema, callToolHandler);

        return {
          server: targetServer,
          normalizedTools,
          listTools: listToolsHandler,
          callTool: callToolHandler,
        };
      },
      async createMcpServer(name, version, tools = [], toolHandler, options = {}) {
        const host = options.server || new McpServer(
          { name, version },
          { capabilities: options.capabilities || { tools: {} } }
        );
        const handle = fallbackToolkit.registerMcpHandlers(host, tools, toolHandler, {
          ...options,
          serverName: name,
        });
        if (options.connect === false) {
          return handle;
        }
        const { StdioServerTransport: McpTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
        const transport = options.transport || new McpTransport();
        await host.connect(transport);
        console.error(`[${name}] MCP Server started on stdio.`);
        return host;
      },
    };
    return fallbackToolkit;
}

const { defineMcpTool, registerMcpHandlers, createMcpServer } = await loadMcpToolkit();

// Verify storage initialization (SQLite default, Postgres fallback)
async function verifyDatabase() {
    const mode = getStorageMode();
    if (mode === 'postgres') {
        try {
            await pool.query('SELECT 1');
            console.error('[krusch-context-mcp] PostgreSQL connection verified.');
        } catch (err) {
            console.warn('[krusch-context-mcp] PostgreSQL unreachable. Falling back to local SQLite (.agent/context.db).');
            setStorageMode('sqlite');
        }
    }
    // Ensure active project SQLite storage is ready using unified handle
    await getProjectDb();
}

export const VERSION = "2.0.4";
export const server = new McpServer(
  { name: "krusch-context-mcp", version: VERSION },
  { capabilities: { tools: {}, prompts: {} } }
);

// Core 5 Verbs
export const CORE_TOOLS = new Set([
  "krusch_context_retrieve",
  "krusch_context_remember",
  "krusch_context_revise",
  "krusch_context_nudge",
  "krusch_context_health"
]);

// 5 Core Tool Definitions
const RAW_CORE_TOOL_DEFINITIONS = [
  {
    name: "krusch_context_retrieve",
    description: "Retrieve active memories, rules, and state within a token budget.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search or \"*\"" },
        mode: { type: "string", enum: ['hybrid', 'memory', 'state'], default: 'hybrid' },
        category: { type: "string", enum: ['decision', 'bug', 'invariant', 'lesson', 'blocker'] },
        limit_tokens: { type: "number", default: 4000, description: "Max tokens" },
        include_state: { type: "boolean", default: false, description: "Include state" },
        project: { type: "string", description: "Project" }
      },
      required: ["query"]
    }
  },
  {
    name: "krusch_context_remember",
    description: "Store memory or nugget with dedup check and provenance.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        content: { type: "string", description: "Memory text" },
        category: { type: "string", enum: ['decision', 'bug', 'invariant', 'lesson', 'blocker'], default: 'lesson' },
        key: { type: "string", description: "Nugget key" },
        provenance: {
          type: "object",
          properties: {
            file: { type: "string" },
            commit: { type: "string" },
            pr: { type: "string" },
            locator: { type: "string" },
            quoted_sentence: { type: "string" },
            start_line: { type: "number" },
            end_line: { type: "number" },
            anchor_hash: { type: "string" },
            author: { type: "string", enum: ['human', 'agent'], default: 'agent' },
            host_node: { type: "string" },
            client: { type: "string" },
            model: { type: "string" },
            confidence: { type: "number", default: 1.0 }
          }
        },
        tags: { type: "array", items: { type: "string" } },
        force: { type: "boolean", default: false, description: "Skip dedup" },
        project: { type: "string", description: "Project" }
      },
      required: ["content"]
    }
  },
  {
    name: "krusch_context_revise",
    description: "Supersede/invalidate a memory or forget a nugget.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ['supersede', 'invalidate', 'forget_nugget'] },
        target_id: { type: "number", description: "Memory ID" },
        reason: { type: "string", description: "Reason" },
        content: { type: "string", description: "New content" },
        key: { type: "string", description: "Nugget key" },
        category: { type: "string", enum: ['decision', 'bug', 'invariant', 'lesson', 'blocker'] },
        provenance: { type: "object" },
        project: { type: "string", description: "Project" }
      },
      required: ["action"]
    }
  },
  {
    name: "krusch_context_nudge",
    description: "Audit code/diff against invariants or record feedback.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ['audit', 'feedback'], default: 'audit' },
        code: { type: "string", description: "Code or diff" },
        file_path: { type: "string" },
        trigger: { type: "string", enum: ['pre_commit', 'pre_edit', 'manual'], default: 'manual' },
        hook: { type: "string", enum: ['pre_commit', 'pre_edit', 'manual'], description: "Trigger alias" },
        rule_id: { type: "string" },
        feedback: { type: "string", enum: ['helpful', 'unhelpful', 'false_positive'] },
        project: { type: "string", description: "Project" }
      }
    }
  },
  {
    name: "krusch_context_health",
    description: "Report storage mode, counts, drift, and decay review.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Project" }
      }
    }
  }
];

export const CORE_TOOL_DEFINITIONS = RAW_CORE_TOOL_DEFINITIONS.map((tool) => defineMcpTool(tool));

// MCP Prompts
export const CORE_PROMPTS = [
  {
    name: "session_start",
    description: "Initialize an agent session by retrieving project state briefing and active invariants.",
    arguments: [
      { name: "project", description: "Target project context", required: false }
    ],
    generateMessages: (args = {}) => {
      const projArg = args.project ? `, project: ${JSON.stringify(args.project)}` : '';
      return [
        {
          role: "user",
          content: {
            type: "text",
            text: `Starting session for project '${args.project || "detected"}'. Call krusch_context_retrieve with { query: "*", include_state: true${projArg} } to load active decisions, invariants, and recent lessons.`
          }
        }
      ];
    }
  },
  {
    name: "pre_commit",
    description: "Audit staged changes against active project invariants before commit.",
    arguments: [
      { name: "project", description: "Target project context", required: false }
    ],
    generateMessages: (args = {}) => {
      const projClause = args.project ? ` for project '${args.project}'` : '';
      const projArg = args.project ? `, project: ${JSON.stringify(args.project)}` : '';
      return [
        {
          role: "user",
          content: {
            type: "text",
            text: `Reviewing staged changes${projClause}. Call krusch_context_nudge with { trigger: "pre_commit"${projArg}, code: "<staged diff>" } to verify all active invariants and blockers are respected.`
          }
        }
      ];
    }
  }
];

// MCP Prompt Listing Handlers
server.setRequestHandler(ListPromptsRequestSchema, async () => {
  return {
    prompts: CORE_PROMPTS.map(p => ({
      name: p.name,
      description: p.description,
      arguments: p.arguments
    }))
  };
});

server.setRequestHandler(GetPromptRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  const prompt = CORE_PROMPTS.find(p => p.name === name);
  if (!prompt) {
    throw new McpError(ErrorCode.InvalidParams, `Prompt '${name}' not found.`);
  }
  return {
    description: prompt.description,
    messages: prompt.generateMessages(args || {})
  };
});

const VALID_RETRIEVE_MODES = new Set(['hybrid', 'memory', 'state']);
const VALID_REVISE_ACTIONS = new Set(['supersede', 'invalidate', 'forget_nugget']);
const VALID_NUDGE_ACTIONS = new Set(['audit', 'feedback']);
const VALID_NUDGE_TRIGGERS = new Set(['pre_commit', 'pre_edit', 'manual']);
const VALID_LEGACY_NUDGE_TRIGGERS = new Set(['pre_commit', 'pre_edit', 'manual', 'every_turn']);
const VALID_FEEDBACK_VALUES = new Set(['helpful', 'unhelpful', 'false_positive']);
const GOVERNANCE_BOOLEAN_KEYS = [
  'require_anchored', 'requireAnchored',
  'exclude_drifted', 'excludeDrifted',
  'lock_corpus_index', 'lockCorpusIndex',
  'include_nuggets', 'includeNuggets',
  'allow_remote_hydra', 'allowRemoteHydra',
  'active'
];
const FORBIDDEN_ARG_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function hasOwn(obj, key) {
  return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function stripInternalArgs(raw) {
  if (!isPlainObject(raw)) return {};
  const clean = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k.startsWith('_') || FORBIDDEN_ARG_KEYS.has(k)) continue;
    clean[k] = v;
  }
  return clean;
}

function assertBooleanArg(val, fieldName) {
  if (typeof val !== 'boolean') {
    throw new McpError(ErrorCode.InvalidParams, `Invalid '${fieldName}': expected boolean.`);
  }
}

function assertEnumArg(val, allowedSet, fieldName) {
  if (typeof val !== 'string' || !allowedSet.has(val)) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Invalid '${fieldName}': '${typeof val === 'string' ? val : typeof val}'. Permitted: ${[...allowedSet].join(', ')}.`
    );
  }
}

function assertPositiveSafeIntArg(val, fieldName) {
  if (typeof val !== 'number' || !Number.isSafeInteger(val) || val <= 0) {
    throw new McpError(ErrorCode.InvalidParams, `Invalid '${fieldName}': expected a positive safe integer.`);
  }
}

function validateGovernanceArg(gov) {
  if (gov === undefined || gov === null) return;
  if (!isPlainObject(gov)) {
    throw new McpError(ErrorCode.InvalidParams, `Invalid 'governance': expected a plain object.`);
  }
  for (const boolKey of GOVERNANCE_BOOLEAN_KEYS) {
    if (hasOwn(gov, boolKey) && gov[boolKey] !== undefined) {
      assertBooleanArg(gov[boolKey], `governance.${boolKey}`);
    }
  }
  for (const hashKey of ['expected_manifest_hash', 'expectedManifestHash']) {
    if (hasOwn(gov, hashKey) && gov[hashKey] !== undefined && gov[hashKey] !== null) {
      if (typeof gov[hashKey] !== 'string') {
        throw new McpError(ErrorCode.InvalidParams, `Invalid 'governance.${hashKey}': expected a string.`);
      }
    }
  }
}

function validateCommonOptionalArgs(args) {
  if (hasOwn(args, 'project') && args.project !== undefined && args.project !== null && typeof args.project !== 'string') {
    throw new McpError(ErrorCode.InvalidParams, `Invalid 'project': expected a string.`);
  }
  if (hasOwn(args, 'provenance') && args.provenance !== undefined && args.provenance !== null) {
    if (!isPlainObject(args.provenance)) {
      throw new McpError(ErrorCode.InvalidParams, `Invalid 'provenance': expected a plain object.`);
    }
    for (const strKey of ['file', 'locator', 'quoted_sentence']) {
      if (hasOwn(args.provenance, strKey) && args.provenance[strKey] !== undefined && args.provenance[strKey] !== null) {
        if (typeof args.provenance[strKey] !== 'string') {
          throw new McpError(ErrorCode.InvalidParams, `Invalid 'provenance.${strKey}': expected a string.`);
        }
      }
    }
  }
  if (hasOwn(args, 'category') && args.category !== undefined) {
    assertEnumArg(args.category, CLOSED_CATEGORIES, 'category');
  }
}

function validateRememberArgs(args, { allowValueAlias = false } = {}) {
  validateCommonOptionalArgs(args);
  if (hasOwn(args, 'supersedes_id') && args.supersedes_id !== undefined) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Invalid 'supersedes_id': supersession is reserved for 'krusch_context_revise({ action: "supersede", target_id, content })'.`
    );
  }
  if (hasOwn(args, 'key')) {
    if (typeof args.key !== 'string' || args.key.trim().length === 0) {
      throw new McpError(ErrorCode.InvalidParams, `Invalid 'key': must be a non-empty string.`);
    }
  }
  if (hasOwn(args, 'force') && args.force !== undefined) {
    assertBooleanArg(args.force, 'force');
  }
  if (hasOwn(args, 'tags') && args.tags !== undefined && args.tags !== null) {
    if (!Array.isArray(args.tags) || args.tags.some((t) => typeof t !== 'string')) {
      throw new McpError(ErrorCode.InvalidParams, `Invalid 'tags': expected an array of strings.`);
    }
  }
  if (hasOwn(args, 'key') && allowValueAlias) {
    const val = args.content ?? args.value;
    if (typeof val !== 'string' || val.trim().length === 0) {
      throw new McpError(ErrorCode.InvalidParams, `Invalid 'content': must be a non-empty string.`);
    }
  } else if (hasOwn(args, 'content') && args.content !== undefined && typeof args.content !== 'string') {
    throw new McpError(ErrorCode.InvalidParams, `Invalid 'content': expected a string.`);
  }
}

// MCP Tool Execution Dispatcher
export async function dispatchContextTool(name, rawArgs = {}, _request = null) {
  const safeRawArgs = stripInternalArgs(rawArgs);
  const connectedClient = server.getClientVersion?.()?.name || null;
  const rawProv = isPlainObject(safeRawArgs.provenance) ? stripInternalArgs(safeRawArgs.provenance) : safeRawArgs.provenance;
  const args = (connectedClient && isPlainObject(rawProv) && !rawProv.client)
    ? { ...safeRawArgs, provenance: { ...rawProv, client: connectedClient } }
    : (connectedClient && !hasOwn(safeRawArgs, 'provenance'))
      ? { ...safeRawArgs, provenance: { client: connectedClient } }
      : { ...safeRawArgs, ...(hasOwn(safeRawArgs, 'provenance') ? { provenance: rawProv } : {}) };

  try {
    // 1. krusch_context_retrieve (alias: retrieve)
    if (name === "krusch_context_retrieve" || name === "retrieve") {
      validateCommonOptionalArgs(args);
      if (hasOwn(args, 'query') && args.query !== undefined && typeof args.query !== 'string') {
        throw new McpError(ErrorCode.InvalidParams, `Invalid 'query': expected a string.`);
      }
      if (hasOwn(args, 'mode') && args.mode !== undefined) {
        assertEnumArg(args.mode, VALID_RETRIEVE_MODES, 'mode');
      }
      if (hasOwn(args, 'limit_tokens') && args.limit_tokens !== undefined) {
        if (typeof args.limit_tokens !== 'number' || !Number.isFinite(args.limit_tokens) || args.limit_tokens <= 0) {
          throw new McpError(ErrorCode.InvalidParams, `Invalid 'limit_tokens': expected a positive finite number.`);
        }
      }
      if (hasOwn(args, 'include_state') && args.include_state !== undefined) {
        assertBooleanArg(args.include_state, 'include_state');
      }
      if (hasOwn(args, 'include_superseded') && args.include_superseded !== undefined) {
        assertBooleanArg(args.include_superseded, 'include_superseded');
      }
      if (hasOwn(args, 'governance')) {
        validateGovernanceArg(args.governance);
      }
      if (args.mode === 'state' && args.category !== undefined && args.category !== null && !args.governance) {
        const targetProject = args.project || args.active_project;
        const rawLimit = Number(args.limit_tokens);
        const safeLimitTokens = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 4000;
        const stateRes = await compileProjectState({
          project: targetProject,
          category: args.category,
          max_tokens: safeLimitTokens,
          reserve_chars: 0
        });
        const stateText = stateRes?.content?.[0]?.text || '';
        const maxChars = Math.max(1, safeLimitTokens * 4);
        const boundedStateText = stateText.length > maxChars ? stateText.slice(0, maxChars) : stateText;
        return {
          content: [{ type: 'text', text: boundedStateText }],
          citations: [{ type: 'state', project: targetProject || null }],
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
      return await unifiedRetrieve(args);
    }

    // 2. krusch_context_remember (alias: remember, add_memory, nugget_remember)
    if (name === "krusch_context_remember" || name === "remember") {
      validateRememberArgs(args, { allowValueAlias: true });
      if (hasOwn(args, 'key')) {
        return await nuggetRemember({
          key: args.key,
          value: args.content ?? args.value,
          kind: 'project',
          active_project: args.project
        });
      }
      return await addMemory(args);
    }
    if (name === "krusch_context_add_memory" || name === "krusch_context_write_state") {
      validateRememberArgs(args);
      console.warn(`[krusch-context-mcp] ⚠️ DEPRECATED: '${name}' is deprecated in v1.8.0. Use 'krusch_context_remember({ content, category })' instead.`);
      return await addMemory(args);
    }
    if (name === "krusch_context_nugget_remember") {
      validateCommonOptionalArgs(args);
      if (!hasOwn(args, 'key') || typeof args.key !== 'string' || args.key.trim().length === 0) {
        throw new McpError(ErrorCode.InvalidParams, `Invalid 'key': must be a non-empty string.`);
      }
      const val = args.value ?? args.content;
      if (typeof val !== 'string' || val.trim().length === 0) {
        throw new McpError(ErrorCode.InvalidParams, `Invalid 'value': must be a non-empty string.`);
      }
      console.warn(`[krusch-context-mcp] ⚠️ DEPRECATED: 'krusch_context_nugget_remember' is deprecated in v1.8.0. Use 'krusch_context_remember({ key, content })' instead.`);
      return await nuggetRemember({
        key: args.key,
        value: val,
        kind: 'project',
        active_project: args.project ?? args.active_project
      });
    }

    // 3. krusch_context_revise (alias: revise, supersede_memory, invalidate_memory, nugget_forget)
    if (name === "krusch_context_revise" || name === "revise") {
      validateCommonOptionalArgs(args);
      const { action } = args;
      if (typeof action !== 'string' || !VALID_REVISE_ACTIONS.has(action)) {
        throw new McpError(ErrorCode.InvalidParams, `Unknown revise action: '${action}'. Permitted: supersede, invalidate, forget_nugget`);
      }
      const targetId = args.target_id ?? args.id;
      if (action === 'supersede') {
        assertPositiveSafeIntArg(targetId, 'target_id');
        return await supersedeMemory({
          id: targetId,
          category: args.category,
          content: args.content,
          project: args.project,
          provenance: args.provenance
        });
      }
      if (action === 'invalidate') {
        assertPositiveSafeIntArg(targetId, 'target_id');
        return await invalidateMemory({
          id: targetId,
          reason: args.reason,
          project: args.project
        });
      }
      if (action === 'forget_nugget') {
        if (typeof args.key !== 'string' || args.key.trim().length === 0) {
          throw new McpError(ErrorCode.InvalidParams, `Invalid 'key': must be a non-empty string.`);
        }
        return await nuggetForget({ key: args.key, project: args.project });
      }
    }

    // Legacy revise aliases
    if (name === "krusch_context_supersede_memory") {
      validateCommonOptionalArgs(args);
      const targetId = args.target_id ?? args.id;
      assertPositiveSafeIntArg(targetId, 'target_id');
      console.warn(`[krusch-context-mcp] ⚠️ DEPRECATED: 'krusch_context_supersede_memory' is deprecated in v1.8.0. Use 'krusch_context_revise({ action: "supersede", target_id, content })' instead.`);
      return await supersedeMemory({ ...args, id: targetId });
    }
    if (name === "krusch_context_invalidate_memory") {
      validateCommonOptionalArgs(args);
      const targetId = args.target_id ?? args.id;
      assertPositiveSafeIntArg(targetId, 'target_id');
      console.warn(`[krusch-context-mcp] ⚠️ DEPRECATED: 'krusch_context_invalidate_memory' is deprecated in v1.8.0. Use 'krusch_context_revise({ action: "invalidate", target_id, reason })' instead.`);
      return await invalidateMemory({ ...args, id: targetId });
    }
    if (name === "krusch_context_nugget_forget") {
      validateCommonOptionalArgs(args);
      if (typeof args.key !== 'string' || args.key.trim().length === 0) {
        throw new McpError(ErrorCode.InvalidParams, `Invalid 'key': must be a non-empty string.`);
      }
      console.warn(`[krusch-context-mcp] ⚠️ DEPRECATED: 'krusch_context_nugget_forget' is deprecated in v1.8.0. Use 'krusch_context_revise({ action: "forget_nugget", key })' instead.`);
      return await nuggetForget(args);
    }

    // 4. krusch_context_nudge (alias: nudge, proactive_nudge, nugget_nudges, nudge_feedback)
    if (name === "krusch_context_nudge" || name === "nudge") {
      validateCommonOptionalArgs(args);
      if (hasOwn(args, 'action') && args.action !== undefined) {
        assertEnumArg(args.action, VALID_NUDGE_ACTIONS, 'action');
      }
      if (hasOwn(args, 'code') && args.code !== undefined && typeof args.code !== 'string') {
        throw new McpError(ErrorCode.InvalidParams, `Invalid 'code': expected a string.`);
      }
      if (hasOwn(args, 'file_path') && args.file_path !== undefined && typeof args.file_path !== 'string') {
        throw new McpError(ErrorCode.InvalidParams, `Invalid 'file_path': expected a string.`);
      }
      if (hasOwn(args, 'trigger') && args.trigger !== undefined) {
        assertEnumArg(args.trigger, VALID_NUDGE_TRIGGERS, 'trigger');
      }
      if (hasOwn(args, 'hook') && args.hook !== undefined) {
        assertEnumArg(args.hook, VALID_NUDGE_TRIGGERS, 'hook');
      }
      if (hasOwn(args, 'feedback') && args.feedback !== undefined) {
        assertEnumArg(args.feedback, VALID_FEEDBACK_VALUES, 'feedback');
      }
      if (args.action === 'feedback') {
        assertEnumArg(args.feedback, VALID_FEEDBACK_VALUES, 'feedback');
      }
      if (args.action === 'audit' && ((hasOwn(args, 'feedback') && args.feedback !== undefined) || (hasOwn(args, 'rule_id') && args.rule_id !== undefined))) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Conflicting parameters: 'rule_id' and 'feedback' cannot be combined with action 'audit'. Use action 'feedback' to record nudge feedback.`
        );
      }
      const normalizedTrigger = args.trigger ?? args.hook;
      return await handleProactiveNudge({
        ...args,
        ...(normalizedTrigger !== undefined ? { trigger: normalizedTrigger } : {})
      });
    }
    if (name === "krusch_context_proactive_nudge") {
      validateCommonOptionalArgs(args);
      if (hasOwn(args, 'action') && args.action !== undefined) {
        assertEnumArg(args.action, VALID_NUDGE_ACTIONS, 'action');
      }
      if (hasOwn(args, 'code') && args.code !== undefined && typeof args.code !== 'string') {
        throw new McpError(ErrorCode.InvalidParams, `Invalid 'code': expected a string.`);
      }
      if (hasOwn(args, 'file_path') && args.file_path !== undefined && typeof args.file_path !== 'string') {
        throw new McpError(ErrorCode.InvalidParams, `Invalid 'file_path': expected a string.`);
      }
      if (hasOwn(args, 'trigger') && args.trigger !== undefined) {
        assertEnumArg(args.trigger, VALID_LEGACY_NUDGE_TRIGGERS, 'trigger');
      }
      if (hasOwn(args, 'hook') && args.hook !== undefined) {
        assertEnumArg(args.hook, VALID_LEGACY_NUDGE_TRIGGERS, 'hook');
      }
      if (hasOwn(args, 'feedback') && args.feedback !== undefined) {
        assertEnumArg(args.feedback, VALID_FEEDBACK_VALUES, 'feedback');
      }
      if (args.action === 'feedback') {
        assertEnumArg(args.feedback, VALID_FEEDBACK_VALUES, 'feedback');
      }
      if (args.action === 'audit' && ((hasOwn(args, 'feedback') && args.feedback !== undefined) || (hasOwn(args, 'rule_id') && args.rule_id !== undefined))) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Conflicting parameters: 'rule_id' and 'feedback' cannot be combined with action 'audit'. Use action 'feedback' to record nudge feedback.`
        );
      }
      const normalizedTrigger = args.trigger ?? args.hook;
      console.warn(`[krusch-context-mcp] ⚠️ DEPRECATED: 'krusch_context_proactive_nudge' is deprecated in v1.8.0. Use 'krusch_context_nudge({ trigger: "pre_commit", code })' instead.`);
      return await handleProactiveNudge({
        ...args,
        ...(normalizedTrigger !== undefined ? { trigger: normalizedTrigger } : {})
      });
    }
    if (name === "krusch_context_nudge_feedback") {
      validateCommonOptionalArgs(args);
      assertEnumArg(args.feedback, VALID_FEEDBACK_VALUES, 'feedback');
      console.warn(`[krusch-context-mcp] ⚠️ DEPRECATED: 'krusch_context_nudge_feedback' is deprecated in v1.8.0. Use 'krusch_context_nudge({ action: "feedback", rule_id, feedback })' instead.`);
      return await recordNudgeFeedback(args);
    }
    if (name === "krusch_context_nugget_nudges") {
      validateCommonOptionalArgs(args);
      console.warn(`[krusch-context-mcp] ⚠️ DEPRECATED: 'krusch_context_nugget_nudges' is deprecated in v1.8.0. Use 'krusch_context_retrieve({ query, category: "invariant" })' instead.`);
      return await nuggetNudges(args);
    }

    // 5. krusch_context_health (alias: health, status, krusch_context_health_check)
    if (name === "krusch_context_health" || name === "health" || name === "status" || name === "krusch_context_health_check") {
      validateCommonOptionalArgs(args);
      return await getHealthStats(args);
    }

    // Legacy retrieval & inspection aliases
    if (name === "krusch_context_search_memory") {
      validateCommonOptionalArgs(args);
      if (hasOwn(args, 'include_superseded') && args.include_superseded !== undefined) {
        assertBooleanArg(args.include_superseded, 'include_superseded');
      }
      console.warn(`[krusch-context-mcp] ⚠️ DEPRECATED: 'krusch_context_search_memory' is deprecated in v1.8.0. Use 'krusch_context_retrieve({ query, mode: "memory" })' instead.`);
      return await searchMemory(args);
    }
    if (name === "krusch_context_compile_state") {
      validateCommonOptionalArgs(args);
      console.warn(`[krusch-context-mcp] ⚠️ DEPRECATED: 'krusch_context_compile_state' is deprecated in v1.8.0. Use 'krusch_context_retrieve({ query: "*", include_state: true })' instead.`);
      return await compileProjectState(args);
    }
    if (name === "krusch_context_list_memories") {
      validateCommonOptionalArgs(args);
      if (hasOwn(args, 'include_superseded') && args.include_superseded !== undefined) {
        assertBooleanArg(args.include_superseded, 'include_superseded');
      }
      return await listMemories(args);
    }
    if (name === "krusch_context_delete_memory") {
      return {
        isError: true,
        content: [{
          type: "text",
          text: "[krusch-context] ❌ 'krusch_context_delete_memory' is disabled to preserve lineage and sync consistency. Use krusch_context_revise({ action: 'invalidate', target_id, reason }) instead."
        }]
      };
    }
    if (name === "krusch_context_consolidate") {
      validateCommonOptionalArgs(args);
      return await consolidateMemories(args);
    }
    if (name === "krusch_context_nugget_list") {
      validateCommonOptionalArgs(args);
      return await nuggetList(args);
    }

    throw new McpError(ErrorCode.MethodNotFound, `Tool '${name}' not recognized.`);
  } catch (err) {
    if (
      err instanceof McpError ||
      err?.name === 'McpError' ||
      (typeof err?.code === 'number' && err.code <= -32000)
    ) {
      throw err;
    }
    console.error(`[krusch-context-mcp] Tool error (${name}):`, err);
    return {
      content: [{ type: "text", text: `[krusch-context] ❌ Error executing ${name}: ${err.message}` }],
      isError: true
    };
  }
}

// Register canonical MCP tool listing & execution handlers synchronously on server
registerMcpHandlers(server, CORE_TOOL_DEFINITIONS, dispatchContextTool, {
  validateArgs: false,
  rethrowMcpError: true,
  serverName: 'krusch-context-mcp',
});

let isShuttingDown = false;
let shutdownPromise = null;
let signalsRegistered = false;

export async function shutdown(exitCode = 0) {
  if (isShuttingDown) return shutdownPromise;
  isShuttingDown = true;
  shutdownPromise = (async () => {
    console.error('[krusch-context-mcp] Shutting down cleanly...');
    try {
      let timer;
      const timeoutPromise = new Promise((resolve) => {
        timer = setTimeout(resolve, 3000);
        timer.unref?.();
      });
      await Promise.race([
        Promise.resolve().then(() => endPoolIfInitialized()),
        timeoutPromise
      ]);
      clearTimeout(timer);
    } catch (_) {}
    try { closeAllDatabases(); } catch (_) {}
    try { closeSqliteDb(); } catch (_) {}
    const code = typeof exitCode === 'number' && Number.isInteger(exitCode) ? exitCode : 0;
    process.exit(code);
  })();
  return shutdownPromise;
}

function registerServerSignals() {
  if (signalsRegistered) return;
  signalsRegistered = true;
  process.on('SIGINT', () => { shutdown(0); });
  process.on('SIGTERM', () => { shutdown(0); });
  process.on('uncaughtException', (err) => {
    console.error('[krusch-context-mcp] Uncaught exception:', err?.stack || err?.message || err);
    shutdown(1);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[krusch-context-mcp] Unhandled rejection:', reason?.stack || reason?.message || reason);
  });
}

export async function runServer() {
  registerServerSignals();
  await verifyDatabase();
  process.stdin.on('end', () => {
    shutdown(0).catch(() => process.exit(0));
  });
  await createMcpServer(
    'krusch-context-mcp',
    VERSION,
    CORE_TOOL_DEFINITIONS,
    dispatchContextTool,
    {
      server,
      validateArgs: false,
      rethrowMcpError: true,
      capabilities: { tools: {}, prompts: {} },
    }
  );
  const mode = getStorageMode();
  console.error(`[krusch-context-mcp] v${VERSION} running on stdio (${CORE_TOOLS.size} core tools, storage: ${mode})`);
}

function resolveEntryRealPath(targetPath) {
  try {
    return realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

// Auto-run if executed directly as script
const isDirectRun = Boolean(
  process.argv[1] &&
  (import.meta.url === `file://${process.argv[1]}` ||
    resolveEntryRealPath(__filename) === resolveEntryRealPath(process.argv[1]))
);

if (isDirectRun) {
  runServer().catch(err => {
    console.error("[krusch-context-mcp] Fatal error starting server:", err);
    process.exit(1);
  });
}
