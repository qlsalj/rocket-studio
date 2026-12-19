// MCP over JSON-RPC 2.0, the part that does not depend on transport (DESIGN §19). The app's local HTTP
// endpoint and the stdio bridge both deliver one message at a time here.

import { sha256Hex } from '../meta';
import { sanitizeAgentError, ToolInputError } from './resolve';
import { findTool, TOOLS, type ToolContext, type ToolHost, type ToolOutcome } from './tools';

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

/** Stable fingerprint of the exposed MCP tool catalog (names, descriptions, input schemas). */
export const TOOLS_VERSION = sha256Hex(
  JSON.stringify(
    TOOLS.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    })),
  ),
).slice(0, 16);

export function buildToolsListChangedNotification() {
  return {
    jsonrpc: '2.0' as const,
    method: 'notifications/tools/list_changed' as const,
  };
}

export const SERVER_INSTRUCTIONS = `Rocket Studio edits a proxy routing config (Shadowrocket .conf and Mihomo YAML) for the project open in the app.
Routes (分流) are matched top to bottom, first match wins; FINAL catches the rest. Exits are policy groups (策略组), chains (链路), DIRECT, REJECT, PROXY, or a node.
Start with get_overview / list_routes / list_exits. Describe the purpose of each group of edits in plain language using intent (up to 40 characters). Do not repeat the tool action or include credentials. Use begin_change({ title, intent }) and end_change() around related edits, or repeat the same intent for adjacent calls. Exact group, chain and node names take precedence over built-in aliases. Use PROXY, DIRECT and REJECT for built-ins. Intent is logged for every edit, but only creation and routing changes automatically update notes. For a deliberate note edit use update_route with just route and intent. A user-edited or cleared note is retained (noteKept: "user-edited"). The user can undo a group together.
Configuration tools default to the active UI layer. The result's layer identifies the data used. Pass layer by exact name, id or "main" to inspect another configuration.
View layers share main. Sandbox edits stay in the draft until applied in the app. Switch to main before changing shared subscriptions or writing main while a sandbox is active.
Subscription links and node credentials are never returned.`;

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface McpSession {
  /** The project open in the app, or null when none is (home screen). */
  context(): ToolContext | null;
  host: ToolHost;
  /** Commit a change as one undo step and tell the user; returns false if the project changed meanwhile. */
  commit(outcome: Required<Pick<ToolOutcome, 'next' | 'summary'>> & Pick<ToolOutcome, 'intent' | 'details'>, base: ToolContext['project']): boolean;
  version: string;
}

const ok = (id: JsonRpcRequest['id'], result: unknown) => ({ jsonrpc: '2.0', id, result });
const fail = (id: JsonRpcRequest['id'], code: number, message: string) => ({
  jsonrpc: '2.0',
  id: id ?? null,
  error: { code, message },
});

const textResult = (value: unknown, isError = false) => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
  ...(isError ? { isError: true } : {}),
});

/** Handle one JSON-RPC message; returns the response, or null for a notification. */
export async function handleMcpMessage(raw: unknown, session: McpSession): Promise<unknown | null> {
  if (Array.isArray(raw)) return fail(null, -32600, 'Batch requests are not supported');
  if (!raw || typeof raw !== 'object') return fail(null, -32700, 'Parse error');
  const msg = raw as JsonRpcRequest;
  const isNotification = msg.id === undefined;
  if (typeof msg.method !== 'string') return isNotification ? null : fail(msg.id, -32600, 'Invalid request');
  if (
    msg.params !== undefined &&
    (typeof msg.params !== 'object' || msg.params === null || Array.isArray(msg.params))
  ) {
    return isNotification ? null : fail(msg.id, -32602, 'Invalid params: expected an object');
  }

  switch (msg.method) {
    case 'initialize': {
      const asked = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '';
      return ok(msg.id, {
        protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(asked) ? asked : SUPPORTED_PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'rocket-studio', title: 'Rocket Studio', version: session.version },
        instructions: SERVER_INSTRUCTIONS,
      });
    }
    case 'ping':
      return isNotification ? null : ok(msg.id, {});
    case 'tools/list':
      return ok(msg.id, {
        tools: TOOLS.map((t) => ({
          name: t.name,
          title: t.title,
          description: t.description,
          inputSchema: t.inputSchema,
          annotations: {
            title: t.title,
            readOnlyHint: t.readOnly,
            destructiveHint:
              t.name === 'delete_route' ||
              t.name === 'delete_layer' ||
              t.name === 'delete_policy_group' ||
              t.name === 'delete_chain',
            openWorldHint: t.name === 'search_rulesets',
          },
        })),
      });
    case 'tools/call': {
      const name = msg.params?.name;
      const tool = typeof name === 'string' ? findTool(name) : undefined;
      if (!tool) return fail(msg.id, -32602, `Unknown tool: ${String(name)}`);
      const rawArgs = msg.params?.arguments;
      if (
        rawArgs !== undefined &&
        (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs))
      ) {
        return fail(msg.id, -32602, 'Invalid params: arguments must be an object');
      }
      const ctx = session.context();
      if (!ctx) return ok(msg.id, textResult('Rocket Studio 里还没有打开项目：请先在应用里打开或新建一个项目。', true));
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      try {
        const outcome = await tool.run(args, ctx, session.host);
        if (outcome.next && outcome.next !== ctx.project) {
          if (session.context()?.activeLayer !== ctx.activeLayer) {
            return ok(msg.id, textResult('当前图层已切换，修改未应用，请重新读取后再试。', true));
          }
          const committed = session.commit({ next: outcome.next, summary: outcome.summary ?? tool.title, intent: outcome.intent, details: outcome.details }, ctx.project);
          if (!committed)
            return ok(msg.id, textResult('项目刚被修改过（用户在操作），这次改动没有应用，请重新读取后再试。', true));
        }
        return ok(msg.id, textResult(outcome.result));
      } catch (err) {
        if (err instanceof ToolInputError) return ok(msg.id, textResult(err.message, true));
        const rawErr = err instanceof Error ? err.message : String(err);
        return ok(msg.id, textResult(`执行 ${tool.name} 出错：${sanitizeAgentError(rawErr)}`, true));
      }
    }
    default:
      if (isNotification) return null; // notifications/initialized, notifications/cancelled, …
      return fail(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}
