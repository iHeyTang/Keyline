import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { McpToolDescriptor } from "./mcp/types.ts";
import { boundText, errorMessage } from "./protocol.ts";
import type { RuntimeLaunchRequest, RuntimeMcpEndpoint } from "./runtime-adapter.ts";
import {
  buildRuntimePermissionOptions,
  classifyKeylineNativeMcpPermission,
  classifyPluginTool,
  type PauseableTimeout,
} from "./runtime-permissions.ts";

const DISCOVER = "keyline_find_tools";
const GATEWAY = new Set(["keyline_toolset_help", "keyline_toolset_read", "keyline_toolset_exec"]);
const MAX_INITIAL_BYTES = 6_000;
const MAX_RESULT_BYTES = 10_240;
const MAX_TOOL_CALLS = 16;
const DENIED = "该工具操作未获授权，已停止执行。";

function redact(text: string, token?: string): string {
  return (token ? text.replaceAll(token, "[已隐藏]") : text)
    .replace(/\bBearer\s+[^\s"',}]+/gi, "Bearer [已隐藏]")
    .replace(/\bsk-[A-Za-z0-9_-]{12,}/g, "[已隐藏]")
    .replace(/("(?:access[_-]?token|refresh[_-]?token|token|api[_-]?key|password|secret|authorization|cookie)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi, '$1"[已隐藏]"');
}

function textResult(text: string, isError = false): AgentToolResult {
  return { content: [{ type: "text", text }], details: undefined, isError };
}

// Only a run-scoped LocalMcpBridge (or its local broker) can see the host grant.
// Neither the cloud fetch function nor a model-supplied address participates here.
async function rpc<T>(endpoint: RuntimeMcpEndpoint, signal: AbortSignal, method: string, params = {}): Promise<T> {
  if (!/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(endpoint.url) || !endpoint.token) {
    throw new Error("本机工具授权地址无效。");
  }
  const response = await fetch(endpoint.url, {
    method: "POST", signal, redirect: "error",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + endpoint.token },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!response.ok) throw new Error("本机工具连接或授权已失效。");
  const packet = await response.json() as { error?: { message?: string }; result?: T };
  if (packet.error || !packet.result) throw new Error(packet.error?.message || "本机工具未返回结果。");
  return packet.result;
}

// Native descriptions are English. Pick common Chinese intents locally instead
// of paying for a separate model request to identify a tool.
const INTENTS = new Map<string, RegExp>([
  ["memory_search", /记忆|还记得|偏好|之前提到/],
  ["memory_write", /记住|记下来|忘掉/],
  ["skill_read", /技能|\$[a-z]/],
  ["keyline_list_tools", /小工具|微工具/],
  ["keyline_run_tool", /小工具|微工具/],
  ["team_list_agents", /伙伴|团队成员/],
  ["project_wiki_read", /资料库|项目文档/],
  ["artifact_list", /附件|上传的文件/],
  ["artifact_read", /附件|上传的文件/],
]);

function rank(tool: McpToolDescriptor, query: string) {
  const name = tool.name.toLowerCase();
  const terms = query.split(/[^\p{L}\d_-]+/u).filter(t => t.length > 1).slice(0, 48);
  if (terms.includes(name)) return 100;
  if (INTENTS.get(name)?.test(query)) return 50;
  const description = tool.description.toLowerCase();
  return terms.reduce((score, term) => score + (name.includes(term) ? 3 : term.length > 3 && description.includes(term) ? 1 : 0), 0);
}

function signature(name: string, input: unknown): string {
  const payload = JSON.stringify(input, (_, value) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
    : value);
  return name + ":" + payload;
}

function approvalDenied(text: string, failed: boolean): boolean {
  if (failed) return /用户(?:已)?(?:拒绝|未批准|取消)|主人(?:已)?拒绝|user (?:denied|rejected)/i.test(text);
  try {
    const result = JSON.parse(text);
    return result?.approved === false || result?.status === "rejected"
      || (typeof result?.message === "string" && /用户(?:已)?(?:拒绝|未批准|取消)/.test(result.message));
  } catch { return false; }
}

export class PiTools {
  private readonly catalog = new Map<string, McpToolDescriptor>();
  private readonly initial: AgentTool[] = [];
  private readonly discovered = new Map<string, AgentTool>();
  private readonly repeats = new Map<string, number>();
  private calls = 0;
  stopped?: string;

  private readonly request: RuntimeLaunchRequest;
  private readonly signal: AbortSignal;
  private readonly timer: PauseableTimeout;

  constructor(request: RuntimeLaunchRequest, signal: AbortSignal, timer: PauseableTimeout) {
    this.request = request;
    this.signal = signal;
    this.timer = timer;
  }

  async load() {
    const { mcpEndpoint, prompt, quickMode } = this.request;
    if (!mcpEndpoint || quickMode) return;
    const { tools } = await rpc<{ tools: McpToolDescriptor[] }>(mcpEndpoint, this.signal, "tools/list");
    const query = (prompt + (this.request.attachments.length ? " 附件" : "")).toLowerCase();
    for (const tool of tools) {
      if (tool.name === DISCOVER || !/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name) || !tool.inputSchema) continue;
      this.catalog.set(tool.name, tool);
    }
    // Keep the native, permission-filtered gateway available. Add direct matches
    // without sending every plugin's full schema on every model request.
    const ranked = [...this.catalog.values()].map(tool => ({
      tool, score: GATEWAY.has(tool.name) ? 1_000 : rank(tool, query),
    })).sort((a, b) => b.score - a.score);
    let remaining = MAX_INITIAL_BYTES;
    const deferred: string[] = [];
    for (const { tool, score } of ranked) {
      const size = Buffer.byteLength(JSON.stringify(tool));
      if (!GATEWAY.has(tool.name) && (this.initial.length >= 7 || size > remaining || (score === 0 && ranked.length > 7))) {
        deferred.push(tool.name);
        continue;
      }
      this.initial.push(this.wrap(tool));
      remaining -= size;
    }
    if (deferred.length) this.initial.push(this.findTool(deferred));
    this.initial.sort((a, b) => a.name.localeCompare(b.name));
  }

  current() {
    return [...this.initial, ...this.discovered.values()];
  }

  private findTool(names: string[]): AgentTool {
    return {
      name: DISCOVER, label: "查找工具",
      description: "按名称或关键词加载最多 4 个已授权工具，下轮可直接调用。可选工具含 " + boundText(names.sort().join(", "), 1_500),
      parameters: { type: "object", properties: { query: { type: "string", minLength: 1, maxLength: 256 } }, required: ["query"], additionalProperties: false },
      execute: async (_, args) => {
        const query = String((args as { query: string }).query).trim().toLowerCase();
        const selected = names.map(name => this.catalog.get(name)!)
          .map(tool => ({ tool, score: rank(tool, query) }))
          .filter(item => item.score > 0).sort((a, b) => b.score - a.score).slice(0, 4);
        for (const { tool } of selected) {
          this.discovered.delete(tool.name);
          this.discovered.set(tool.name, this.wrap(tool));
        }
        while (this.discovered.size > 6) this.discovered.delete(this.discovered.keys().next().value!);
        return textResult(selected.length
          ? "已加载 " + selected.map(({ tool }) => tool.name).join(", ")
          : "没有匹配项。请换用简短关键词，或查看 keyline_toolset_help 可用的工具包。");
      },
    };
  }

  private wrap(tool: McpToolDescriptor): AgentTool {
    return {
      name: tool.name, label: tool.name, description: boundText(tool.description, 750),
      parameters: tool.inputSchema,
      execute: async (_, args) => {
        this.signal.throwIfAborted();
        if (this.stopped) return textResult(this.stopped, true);
        const endpoint = this.request.mcpEndpoint!;
        let text: string;
        let failed: boolean;
        try {
          const result = await rpc<{ content: { type: string; text?: string }[]; isError?: boolean }>(
            endpoint, this.signal, "tools/call", { name: tool.name, arguments: args },
          );
          text = result.content.filter(c => c.type === "text").map(c => c.text).join("\n");
          failed = !!result.isError;
        } catch (err) {
          this.signal.throwIfAborted();
          text = errorMessage(err, endpoint.token);
          failed = true;
        }
        if (approvalDenied(text, failed)) {
          this.stopped = DENIED;
          return textResult(DENIED, true);
        }
        const safe = redact(text, endpoint.token);
        const clipped = boundText(safe, MAX_RESULT_BYTES);
        return textResult(clipped === safe ? safe : clipped + "\n[内容已截短。如需更多，请缩小范围或分页读取。]", failed);
      },
    };
  }

  async before(name: string, args: unknown) {
    this.signal.throwIfAborted();
    if (this.stopped) return this.block(this.stopped);
    const key = signature(name, args);
    const count = (this.repeats.get(key) ?? 0) + 1;
    this.repeats.set(key, count);
    if (++this.calls > MAX_TOOL_CALLS || count > 2) {
      return this.block("已停止重复或过多的工具调用，请缩小任务范围后继续。");
    }
    if (name === DISCOVER) return;
    const tool = this.catalog.get(name);
    if (!tool) return this.block(DENIED);
    const mode = this.request.executionSafetyMode ?? this.request.agent.executionSafetyMode ?? "workspace_write";
    // Only native descriptors have host annotations. Plugin authority comes from
    // the run's grant lookup, never from arguments or a trusted-looking name.
    const decision = tool.annotations
      ? classifyKeylineNativeMcpPermission(name, mode, { server: "keyline", toolName: name, arguments: args })
      : classifyPluginTool(name, mode, this.request.resolvePluginToolRisk);
    if (decision?.decision === "reject") return this.block(DENIED);
    const read = tool.annotations ? tool.annotations.readOnlyHint : this.request.resolvePluginToolRisk?.(name) === "read";
    if (count > 1 && !read) return this.block("检测到相同的写入请求，已停止以避免重复执行。");
    if (read || decision?.decision === "allow") return; // Native writes use the host's own approval cards.
    if (mode === "readonly" || !this.request.onPermissionRequest) return this.block(DENIED);
    this.timer.pause();
    try {
      const result = await this.request.onPermissionRequest({
        actionKind: decision?.actionKind ?? "extension_write", title: "允许调用 " + name + "？",
        options: buildRuntimePermissionOptions({ allowSession: false }),
        detail: { engine: "Keyline AI", toolName: name, toolInput: boundText(redact(JSON.stringify(args), this.request.mcpEndpoint?.token), 4_000) },
      });
      if (result !== "approved" && (typeof result === "string" || result?.status !== "approved")) return this.block(DENIED);
    } catch {
      return this.block(DENIED);
    } finally {
      this.timer.resume();
    }
  }

  private block(reason: string) {
    this.stopped = reason;
    return { block: true, terminate: true, reason };
  }
}
