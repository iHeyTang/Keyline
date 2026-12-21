import { randomUUID } from "node:crypto";
import { McpAuthorization, keyOf, isCodexBinding, type CodexBinding, type McpAccount } from "./capability-mcp-auth.ts";
import { readMcpProfile } from "./capability-mcp-profile.ts";
import { CodexMcpMissingUrl, openCodexMcp, type CodexMcpSession } from "./codex-mcp-client.ts";
import { detectCodexMcp } from "./codex-mcp-options.ts";
import { isRecord, requireCapability } from "./capability-manifest.ts";
import { readMediaSample, verifyMediaSample } from "./capability-mcp-media.ts";
import { McpPreflightError } from "./capability-mcp-plan.ts";
import { dispatchMcp, type Invocation } from "./capability-mcp-dispatch.ts";
import type { CapabilityResult, McpLocalOptions } from "./capability-types.ts";
import { reconcileTools, validateDiscoveredInput, type McpDiscovery, type McpDiscoveredTool } from "./capability-mcp-discovery.ts";

export type { McpAccount, McpDiscovery, McpDiscoveredTool };
type Dict = Record<string, unknown>;
const dict = (x: unknown): Dict => isRecord(x) ? x : {};
const str = (x: unknown) => typeof x === "string" && x.trim() ? x.trim() : undefined;
const protocol = "2025-11-25";
const transportError = () => new Error("MCP 会话或响应无效，请检查服务与授权。");

function parseFrame(text: string) {
  // JSON.parse errors may otherwise echo a response fragment into the UI.
  try { return JSON.parse(text); } catch { throw transportError(); }
}

export async function responseFrame(res: Response, id: number): Promise<Dict> {
  if (!res.body) throw transportError();
  const sse = res.headers.get("content-type")?.includes("text/event-stream");
  const decoder = new TextDecoder();
  let pending = "", size = 0;
  for await (const bytes of res.body) {
    size += bytes.length;
    if (size > 4 * 1024 * 1024) throw new Error("MCP 结果过大，请按资源分页读取。");
    pending += decoder.decode(bytes, { stream: true });
    if (!sse) continue;
    const frames = pending.split(/\r?\n\r?\n/);
    pending = frames.pop()!;
    for (const frame of frames) {
      const data = frame.split(/\r?\n/).filter(l => l.startsWith("data:")).map(l => l.slice(5)).join("\n").trim();
      if (!data) continue;
      const obj = parseFrame(data);
      if (obj?.id === id) return obj;
    }
  }
  if (sse) throw transportError();
  return parseFrame(pending + decoder.decode());
}

function decodeToolResult(result: Dict, direct = false): Dict {
  const content = Array.isArray(result.content) ? result.content : [];
  const text = content.flatMap(c => c?.type === "text" ? [c.text] : []).join("\n");
  if (result.isError) throw new Error("远端 MCP 工具拒绝了请求，请核对参数、权限和目标。");
  let data: unknown = result.structuredContent ?? undefined;
  if (direct && data === undefined && content.some(c => c?.type !== "text")) data = { content };
  if (data === undefined) {
    try { data = JSON.parse(text); } catch { data = { text }; }
  }
  if (Array.isArray(data)) return { items: data };
  const obj = dict(data);
  if (obj.ok === false || obj.success === false || obj.error) throw new Error("远端 MCP 操作未成功，请核对授权与参数。");
  return !direct && isRecord(obj.data) ? { ...obj, ...obj.data } : obj;
}

class WireSession {
  serial = 0;
  id = "";
  version = "";
  instructions?: string;
}

const idleMs = 30 * 60_000;
const maxSessions = 32;
class ScopedSession extends WireSession {
  local?: CodexMcpSession;
  accountKey = "";
  resource = "";
  identity?: string;
  catalog = new Map<string, McpDiscoveredTool>();
  queue: Promise<void> = Promise.resolve();
  waiting = 0;
  touched = Date.now();
  idleTimer?: NodeJS.Timeout;
}

function localTransport(session:CodexMcpSession, raw:unknown[], signal:AbortSignal) {
  const tools = new Map<string,Dict>();
  for (const tool of raw) {
    if (!isRecord(tool) || typeof tool.name !== "string" || tools.has(tool.name)) throw transportError();
    tools.set(tool.name,tool);
  }
  if (!tools.size) throw transportError();
  return { tools, callTool:async (name:string,input:Dict) => {
    signal.throwIfAborted();
    const result = await session.call(name,input,signal);
    if (!isRecord(result) || !Array.isArray(result.content)) throw transportError();
    return decodeToolResult(result,true);
  }};
}

// Only a single call holds credentials. Session state never stores tokens, remote
// request headers, or closures over a completed request.
async function connect(account: McpAccount, token: { access: string; refresh?: string }, signal: AbortSignal,
  wire: WireSession, claimSession?: (id: string) => void) {
  if (!/^[\x21-\x7e]+$/.test(token.access)) throw transportError();
  function checkSecrets(value: unknown) {
    const text = JSON.stringify(value);
    if ([token.access, token.refresh].some(v => v && text.includes(JSON.stringify(v).slice(1,-1)))) throw transportError();
  }
  const rpc = async (method: string, params: Dict, notify = false): Promise<Dict> => {
    signal.throwIfAborted();
    const id = ++wire.serial;
    const res = await fetch(account.mcpUrl, {
      method: "POST", signal, redirect: "error",
      headers: {
        "Content-Type": "application/json", Accept: "application/json, text/event-stream",
        Authorization: "Bearer " + token.access,
        ...(wire.version ? { "MCP-Protocol-Version": wire.version } : {}),
        ...(wire.id ? { "MCP-Session-Id": wire.id } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", method, params, ...(notify ? {} : { id }) }),
    });
    const serverId = res.headers.get("MCP-Session-Id");
    if (!res.ok || (method !== "initialize" && serverId && serverId !== wire.id)) {
      await res.body?.cancel();
      if (!res.ok) throw new Error("MCP 请求失败，HTTP " + res.status + "。");
      throw transportError();
    }
    if (notify) { await res.body?.cancel(); return {}; }
    const frame = await responseFrame(res, id);
    if (frame?.id !== id || frame.jsonrpc !== "2.0" || frame.error || !isRecord(frame.result)) throw transportError();
    checkSecrets(frame.result);
    if (method === "initialize" && serverId) {
      if (!/^[\x21-\x7e]{1,4096}$/.test(serverId)) throw transportError();
      claimSession?.(serverId);
      wire.id = serverId;
    }
    return frame.result;
  };
  if (!wire.version) {
    const init = await rpc("initialize", { protocolVersion: protocol, capabilities: {}, clientInfo: { name: "Keyline", version: "1" } });
    wire.version = str(init.protocolVersion) ?? "";
    if (![protocol, "2025-06-18", "2025-03-26"].includes(wire.version)) throw transportError();
    if (typeof init.instructions === "string") wire.instructions = init.instructions;
    await rpc("notifications/initialized", {}, true);
  }
  const tools = new Map<string, Dict>();
  let cursor: string | undefined;
  let total = 0;
  const seen = new Set<string>();
  do {
    const list = await rpc("tools/list", cursor ? { cursor } : {});
    total += Buffer.byteLength(JSON.stringify(list));
    if (!Array.isArray(list.tools) || (account.mcpDiscovery && total > 4 * 1024 * 1024)) throw transportError();
    for (const t of list.tools) {
      if (typeof t?.name !== "string" || tools.has(t.name)) throw transportError();
      tools.set(t.name, t);
    }
    cursor = str(list.nextCursor);
    if (cursor && (seen.size > 32 || seen.has(cursor))) throw transportError();
    if (cursor) seen.add(cursor);
  } while (cursor);
  const callTool = async (name: string, input: Dict) => {
    const data = decodeToolResult(await rpc("tools/call", { name, arguments: input }), account.mcpDiscovery);
    checkSecrets(data);
    return data;
  };
  return { tools, callTool };
}

// Independent lifetimes for declared HTTP plans and per-task discovery sessions.
export class CapabilityMcp extends McpAuthorization {
  protected readMediaSample = readMediaSample;
  protected detectCodex = detectCodexMcp;
  protected openCodex = openCodexMcp;

  private readonly sessions = new Map<string, ScopedSession>();
  private readonly disconnects = new Map<string, Promise<void>>();
  private closed = false;

  async localOptions(a:McpAccount):Promise<McpLocalOptions> {
    if (!a.mcpDiscovery || a.mcpPlan || this.closed) return {sources:[]};
    const {sources,unavailable} = await this.detectCodex(a.mcpUrl,this.signal(a));
    return {sources,...(unavailable ? {unavailable} : {})};
  }

  private async openLocal(a:McpAccount, server:string, signal:AbortSignal) {
    requireCapability(!this.closed && a.mcpDiscovery && !a.mcpPlan,"该账号不支持本机连接。");
    // Never trust a cached candidate, a path or an address sent by the UI.
    const {command,sources} = await this.detectCodex(a.mcpUrl,signal);
    signal.throwIfAborted();
    requireCapability(command && sources.some(s=>s.name === server && s.provider === "codex"),
      "Codex 中的连接已变化，请检查本机授权后重试。");
    try {
      return await this.openCodex({command,server,url:a.mcpUrl,signal});
    } catch (error) {
      // Only negotiate an older status protocol before any tool call. The
      // installer-managed CLI must independently match the same registration.
      if (!(error instanceof CodexMcpMissingUrl) || signal.aborted) throw error;
      const managed = await this.detectCodex(a.mcpUrl,signal,"managed");
      signal.throwIfAborted();
      if (!managed.command || managed.command === command ||
          !managed.sources.some(s=>s.name === server && s.provider === "codex")) throw error;
      return this.openCodex({command:managed.command,server,url:a.mcpUrl,signal});
    }
  }

  // A fresh, short-lived session for setup and manual tests. Never run a
  // task using this connection or persist a binding before verification.
  private async inspectLocal(a:McpAccount, server:string, signal:AbortSignal, expected?:CodexBinding) {
    const client = await this.openLocal(a,server,signal);
    try {
      const {tools,callTool} = localTransport(client,client.tools,signal);
      const catalog = reconcileTools(tools,new Map());
      const profile = await readMcpProfile(catalog,callTool,expected);
      signal.throwIfAborted();
      requireCapability(profile,"此服务未提供可核对的账号标识，请单独授权 Keyline。");
      return {discovery:{tools:[...catalog.values()]}, profile};
    } finally { client.close(); }
  }

  async reuse(a:McpAccount, server:string) {
    return this.startConnection(a, async parent => {
      const signal = AbortSignal.any([parent, AbortSignal.timeout(35_000)]);
      const {discovery,profile} = await this.inspectLocal(a,server,signal);
      const identity = randomUUID();
      await this.save(keyOf(a),signal,{provider:"codex",server,identity,...profile});
      return {identity,discovery};
    });
  }

  async testConnection(a:McpAccount) {
    const signal = AbortSignal.any([this.signal(a), AbortSignal.timeout(35_000)]);
    const key = keyOf(a);
    const saved = await this.load(key);
    requireCapability(!this.closed && saved?.identity,"请先连接账号。");
    if (isCodexBinding(saved)) {
      const {discovery,profile} = await this.inspectLocal(a,saved.server,signal,saved);
      if (profile.accountLabel && profile.accountLabel !== saved.accountLabel) {
        await this.save(key,signal,saved,undefined,profile.accountLabel);
      }
      return {identity:saved.identity, discovery, toolCount:discovery.tools.length, accountLabel:profile.accountLabel};
    }
    const token = await this.credential(a,saved);
    const {tools,callTool} = await connect(a,token,signal,new WireSession());
    if (!a.mcpDiscovery) return {identity:token.identity,toolCount:tools.size};
    const catalog = reconcileTools(tools,new Map());
    const profile = await readMcpProfile(catalog,callTool);
    signal.throwIfAborted();
    if (profile?.accountLabel) await this.save(key,signal,token,undefined,profile.accountLabel);
    return {identity:token.identity,discovery:{tools:[...catalog.values()]},toolCount:catalog.size,accountLabel:profile?.accountLabel};
  }

  private drop(key: string, slot: ScopedSession) {
    if (this.sessions.get(key) !== slot) return;
    clearTimeout(slot.idleTimer);
    slot.local?.close();
    this.sessions.delete(key);
  }

  override suspend(account: McpAccount) {
    super.suspend(account);
    const accountKey = keyOf(account);
    for (const [key,slot] of this.sessions) if (slot.accountKey === accountKey) this.drop(key,slot);
  }

  override async disconnect(account: McpAccount) {
    const key = keyOf(account);
    const pending = this.disconnects.get(key);
    if (pending) return pending;
    const request = super.disconnect(account);
    this.disconnects.set(key, request);
    try { await request; } finally { this.disconnects.delete(key); }
  }

  override close() {
    this.closed = true;
    super.close();
    for (const [key,slot] of this.sessions) this.drop(key,slot);
  }

  private scoped(account: McpAccount, scopeKey: string, create = false) {
    if (this.closed || !account.mcpDiscovery || typeof scopeKey !== "string" ||
        !scopeKey.trim() || scopeKey.length > 4096) return;
    const accountKey = keyOf(account);
    if (this.disconnects.has(accountKey)) return;
    const key = JSON.stringify([accountKey,scopeKey]);
    const known = this.sessions.get(key);
    if (known) {
      if (known.waiting || Date.now() - known.touched < idleMs) return { key, slot: known };
      this.drop(key,known);
    }
    if (!create) return;
    if (this.sessions.size >= maxSessions) {
      const oldest = [...this.sessions].filter(([,s]) => !s.waiting).sort((a,b) => a[1].touched - b[1].touched)[0];
      requireCapability(oldest, "MCP 活动会话过多，请等待其他任务完成。");
      this.drop(...oldest);
    }
    const slot = new ScopedSession();
    slot.accountKey = accountKey;
    slot.resource = account.mcpUrl;
    this.sessions.set(key,slot);
    return { key, slot };
  }

  isDiscoveryActive(account: McpAccount, scopeKey: string, tool: McpDiscoveredTool): boolean {
    return !!tool && this.scoped(account,scopeKey)?.slot.catalog.get(tool.name) === tool;
  }

  // Serializing discovery, target selection and tool execution within a single
  // task avoids races without sharing server-side targets with other tasks.
  private async inSession<T>(account: McpAccount, scopeKey: string, discovery: boolean,
    run: (slot: ScopedSession, call: (name: string, input: Dict) => Promise<Dict>) => T | Promise<T>): Promise<T> {
    const live = this.scoped(account,scopeKey,discovery);
    requireCapability(live,"MCP 会话已失效，请重新发现工具并核对目标。");
    const { key, slot } = live;
    requireCapability(slot.waiting < 32, "该 MCP 会话等待请求过多。");
    clearTimeout(slot.idleTimer);
    slot.waiting++;
    const parent = this.signal(account);
    const work = slot.queue.then(async () => {
      parent.throwIfAborted();
      if (this.sessions.get(key) !== slot) throw transportError();
      const timeout = discovery ? 90 : account.mcpTimeoutSeconds ?? 90;
      requireCapability(Number.isInteger(timeout) && timeout >= 1 && timeout <= 1200, "MCP 超时设置无效。");
      let signal = AbortSignal.any([parent,AbortSignal.timeout(timeout*1000)]);
      let client;
      try {
        const saved = await this.load(slot.accountKey);
        signal.throwIfAborted();
        if (!saved?.identity || (slot.identity && slot.identity !== saved.identity)) throw transportError();
        slot.identity = saved.identity;
        if (isCodexBinding(saved)) {
          // The desktop list RPC has a 15s deadline, including a cold CLI start.
          if (scopeKey === "catalog") signal = AbortSignal.any([signal,AbortSignal.timeout(12_000)]);
          const existing = slot.local;
          const local = existing ?? await this.openLocal(account,saved.server,signal);
          if (signal.aborted || this.sessions.get(key) !== slot) { local.close(); throw transportError(); }
          slot.local = local;
          client = localTransport(local,existing ? await local.refresh(signal) : local.tools,signal);
        } else {
          const token = await this.credential(account,saved);
          client = await connect(account,token,signal,slot,id => {
            for (const other of this.sessions.values()) {
              if (other !== slot && other.resource === slot.resource && other.id === id) throw transportError();
            }
          });
        }
        signal.throwIfAborted();
        slot.catalog = reconcileTools(client.tools,slot.catalog);
        if (isCodexBinding(saved)) {
          requireCapability(saved.probe && saved.subject,"请重新连接并核对账号。");
          await readMcpProfile(slot.catalog,client.callTool,saved);
          signal.throwIfAborted();
        }
      } catch (error) {
        this.drop(key,slot);
        throw error;
      }
      const call = async (name: string, input: Dict) => {
        try {
          signal.throwIfAborted();
          const result = await client.callTool(name,input);
          signal.throwIfAborted();
          return result;
        } catch (error) {
          // Never reinitialize and replay. In particular, an expired session
          // cannot silently move an approved operation onto a fresh target.
          this.drop(key,slot);
          throw error;
        }
      };
      return run(slot,call);
    }).finally(() => {
      slot.touched = Date.now();
      slot.waiting--;
      if (!slot.waiting && this.sessions.get(key) === slot) {
        if (slot.local && scopeKey === "catalog") this.drop(key,slot);
        else slot.idleTimer = setTimeout(() => this.drop(key,slot),idleMs).unref();
      }
    });
    slot.queue = work.then(() => {},() => {});
    return work;
  }

  async discover(account: McpAccount, scopeKey: string): Promise<McpDiscovery> {
    return this.inSession(account,scopeKey,true,slot => ({
      ...(slot.instructions ? { instructions:slot.instructions } : {}), tools:[...slot.catalog.values()],
    }));
  }

  async invokeDiscovered(account: McpAccount, scopeKey: string, name: string, input: Dict,
    beforeDispatch: () => void, expectedTool: McpDiscoveredTool): Promise<CapabilityResult> {
    let dispatched = false;
    try {
      requireCapability(this.isDiscoveryActive(account,scopeKey,expectedTool) && name === expectedTool.name,
        "MCP 工具或会话已变化，请重新发现并核对。");
      const json = JSON.stringify(input);
      requireCapability(json && Buffer.byteLength(json) <= 256 * 1024, "MCP 参数必须是有效对象且不超过 256 KB。");
      const args: unknown = JSON.parse(json);
      requireCapability(isRecord(args), "MCP 参数必须是 JSON 对象。");
      return await this.inSession(account,scopeKey,false,async (slot,call) => {
        requireCapability(slot.catalog.get(name) === expectedTool, "远端 MCP 工具声明已变化，请重新发现并授权。");
        validateDiscoveredInput(expectedTool.inputSchema,args);
        beforeDispatch();
        dispatched = true;
        return { data:await call(name,args) };
      });
    } catch (error) {
      if (dispatched) throw error;
      throw new McpPreflightError(error instanceof Error ? error.message : "远端预检失败，未提交。");
    }
  }

  async invoke(account: McpAccount, call: Invocation): Promise<CapabilityResult> {
    let dispatched = false;
    try {
      return await this.session(account,call,() => {
        call.beforeDispatch?.();
        dispatched = true;
      });
    } catch (error) {
      if (dispatched || call.risk === "read") throw error;
      throw new McpPreflightError(error instanceof Error ? error.message : "远端预检失败，未提交。");
    }
  }

  private async session(account: McpAccount, call: Invocation, beforeWrite: () => void) {
    requireCapability(!account.mcpDiscovery, "请使用已发现的远程 MCP 工具。");
    requireCapability(!account.mcpPlan || account.mcpPlan.version === 1, "请更新能力插件以使用新版 MCP 调用计划。");
    const signal = AbortSignal.any([this.signal(account), AbortSignal.timeout(90_000), ...(call.signal ? [call.signal] : [])]);
    const token = await this.credential(account);
    const { tools, callTool } = await connect(account, token, signal, new WireSession());
    const invoke = async (name: string, input: Dict, risk = "read") => {
      const tool = tools.get(name);
      requireCapability(tool, "远程 MCP 未提供已声明的工具：" + name);
      const policy = dict(tool.annotations);
      if (risk === "read" && (policy.readOnlyHint === false || policy.destructiveHint === true)) {
        throw new Error("远端工具的读写属性与授权不符。");
      }
      const schema = dict(tool.inputSchema);
      if (Array.isArray(schema.required) && schema.required.some(k => !Object.hasOwn(input, k))) {
        throw new Error("远端工具的必填参数已变更，请更新插件或补全参数。");
      }
      if (risk !== "read") beforeWrite();
      return callTool(name, input);
    };
    const fields = (name: string) => dict(dict(tools.get(name)?.inputSchema).properties);
    if (call.risk === "read") call.beforeDispatch?.();
    return dispatchMcp(account.mcpPlan, call, invoke, fields,
      subject => this.assertSubject(account, token, subject, signal),
      async (url,type) => verifyMediaSample(type,await this.readMediaSample(url,signal)));
  }
}
