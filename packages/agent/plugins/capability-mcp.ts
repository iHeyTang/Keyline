import { McpAuthorization, type McpAccount } from "./capability-mcp-auth.ts";
import { isRecord, requireCapability } from "./capability-manifest.ts";
import { readMediaSample, verifyMediaSample } from "./capability-mcp-media.ts";
import { McpPreflightError } from "./capability-mcp-plan.ts";
import { dispatchMcp, type Invocation } from "./capability-mcp-dispatch.ts";
import type { CapabilityResult } from "./capability-types.ts";

export type { McpAccount };
type Dict = Record<string, unknown>;
const dict = (x: unknown): Dict => isRecord(x) ? x : {};
const str = (x: unknown) => typeof x === "string" && x.trim() ? x.trim() : undefined;
const protocol = "2025-11-25";
const transportError = () => new Error("MCP 会话或响应无效，请检查服务与授权。");

async function responseFrame(res: Response, id: number): Promise<Dict> {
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
      const obj = JSON.parse(data);
      if (obj?.id === id) return obj;
    }
  }
  if (sse) throw transportError();
  return JSON.parse(pending + decoder.decode());
}

function decodeToolResult(result: Dict): Dict {
  const content = Array.isArray(result.content) ? result.content : [];
  const text = content.flatMap(c => c?.type === "text" ? [c.text] : []).join("\n");
  if (result.isError) throw new Error("远端 MCP 工具拒绝了请求，请核对参数、权限和目标。");
  let data: unknown = result.structuredContent;
  if (data === undefined) {
    try { data = JSON.parse(text); } catch { data = { text }; }
  }
  if (Array.isArray(data)) return { items: data };
  const obj = dict(data);
  if (obj.ok === false || obj.success === false || obj.error) throw new Error("远端 MCP 操作未成功，请核对授权与参数。");
  return isRecord(obj.data) ? { ...obj, ...obj.data } : obj;
}

// Fresh sessions isolate concurrent project bindings. Never retry a tools/call
// automatically, including a timeout after a paid submission.
export class CapabilityMcp extends McpAuthorization {
  protected readMediaSample = readMediaSample;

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
    requireCapability(!account.mcpPlan || account.mcpPlan.version === 1, "请更新能力插件以使用新版 MCP 调用计划。");
    const signal = AbortSignal.any([this.signal(account), AbortSignal.timeout(90_000), ...(call.signal ? [call.signal] : [])]);
    const token = await this.credential(account);
    let serial = 0, session = "", version = "";
    const rpc = async (method: string, params: Dict, notify = false): Promise<Dict> => {
      const id = ++serial;
      const res = await fetch(account.mcpUrl, {
        method: "POST", signal, redirect: "error",
        headers: {
          "Content-Type": "application/json", Accept: "application/json, text/event-stream",
          Authorization: "Bearer " + token.access,
          ...(version ? { "MCP-Protocol-Version": version } : {}),
          ...(session ? { "MCP-Session-Id": session } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", method, params, ...(notify ? {} : { id }) }),
      });
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error("MCP 请求失败，HTTP " + res.status + "。");
      }
      if (method === "initialize") session = res.headers.get("MCP-Session-Id") || "";
      if (notify) { await res.body?.cancel(); return {}; }
      const frame = await responseFrame(res, id);
      if (frame?.id !== id || frame.jsonrpc !== "2.0" || frame.error || !isRecord(frame.result)) throw transportError();
      return frame.result;
    };
    const init = await rpc("initialize", { protocolVersion: protocol, capabilities: {}, clientInfo: { name: "Keyline", version: "1" } });
    version = str(init.protocolVersion) ?? "";
    if (![protocol, "2025-06-18", "2025-03-26"].includes(version)) throw transportError();
    await rpc("notifications/initialized", {}, true);
    const tools = new Map<string, Dict>();
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      const list = await rpc("tools/list", cursor ? { cursor } : {});
      if (!Array.isArray(list.tools)) throw transportError();
      for (const t of list.tools) {
        if (typeof t?.name !== "string" || tools.has(t.name)) throw transportError();
        tools.set(t.name, t);
      }
      cursor = str(list.nextCursor);
      if (cursor && (seen.size > 32 || seen.has(cursor))) throw transportError();
      if (cursor) seen.add(cursor);
    } while (cursor);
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
      const data = decodeToolResult(await rpc("tools/call", { name, arguments: input }));
      if (JSON.stringify(data).includes(token.access)) throw transportError();
      return data;
    };
    const fields = (name: string) => dict(dict(tools.get(name)?.inputSchema).properties);
    if (call.risk === "read") call.beforeDispatch?.();
    return dispatchMcp(account.mcpPlan, call, invoke, fields,
      subject => this.assertSubject(account, token, subject, signal),
      async (url,type) => verifyMediaSample(type,await this.readMediaSample(url,signal)));
  }
}
