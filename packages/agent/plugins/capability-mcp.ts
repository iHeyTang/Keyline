import { McpAuthorization, type McpAccount } from "./capability-mcp-auth.ts";
import { isRecord, requireCapability } from "./capability-manifest.ts";
import type { CapabilityInput, CapabilityResult } from "./capability-types.ts";

export type { McpAccount };
type Dict = Record<string, unknown>;
type Invocation = { handler: string; risk: string; input: CapabilityInput; requestId: string; signal?: AbortSignal };
const dict = (x: unknown): Dict => isRecord(x) ? x : {};
const str = (x: unknown) => typeof x === "string" && x.trim() ? x.trim() : undefined;
const asciiId = (x: unknown) => typeof x === "number" ? String(x) : str(x);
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

function projectId(row: Dict) { return asciiId(row.projectId ?? row.project_id ?? dict(row.project).id); }
function link(row: Dict) {
  return str(row.url ?? row.canvasUrl ?? row.canvas_url ?? row.projectUrl ?? row.project_url ?? dict(row.project).url);
}

function mapResult(data: Dict, binding: Dict, a: McpAccount, call: Invocation): CapabilityResult {
  const p = a.mcpPlan;
  const projectLink = (id?: string) => id && p?.projectUrl
    ? p.projectUrl.replace("{id}", encodeURIComponent(id)) : undefined;
  const rows = data.items ?? data.projects;
  const items = Array.isArray(rows) ? rows.flatMap(row => {
    if (!isRecord(row)) return [];
    const id = projectId(row) ?? asciiId(row.id);
    if (!id) return [];
    const title = str(row.title ?? row.name ?? row.projectName ?? row.project_name) || id;
    return [{ id, title, url: link(row) ?? projectLink(id), description: str(row.description), input: p ? { [p.projectKey]: id } : {} }];
  }) : undefined;
  const out: CapabilityResult = {
    data: items ? { ...data, items } : data,
    title: str(data.title ?? data.name ?? dict(data.project).name ?? binding.name),
    url: projectLink(projectId(binding) ?? asciiId(binding.id)) ?? link(binding) ?? link(data),
  };
  if (!p) return out;
  const state = String(data.status ?? data.state ?? dict(data.task).status ?? "").toLowerCase();
  const task = asciiId(data[p.taskKey] ?? data.taskId ?? data.task_id ?? dict(data.task).id ?? call.input[p.taskKey]);
  const request = call.risk === "paid" ? call.requestId : str(call.input[p.requestKey]);
  if (!task && !request) return out;
  const project = call.input[p.projectKey];
  out.remoteId = task ?? request;
  out.status = ["failed","error","cancelled","canceled"].includes(state) ? "failed"
    : ["completed","complete","done","success","succeeded","finished"].includes(state) ? "success" : "running";
  if (out.status === "running") out.nextInput = {
    ...(project ? { [p.projectKey]: project } : {}),
    ...(task ? { [p.taskKey]: task } : { [p.requestKey]: request }),
  };
  return out;
}

// Fresh sessions isolate concurrent project bindings. Never retry a tools/call
// automatically, including a timeout after a paid submission.
export class CapabilityMcp extends McpAuthorization {
  async invoke(account: McpAccount, call: Invocation): Promise<CapabilityResult> {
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
    const method = call.handler.replace(/^mcp\./, "");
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
      return decodeToolResult(await rpc("tools/call", { name, arguments: input }));
    };
    const fields = (name: string) => dict(dict(tools.get(name)?.inputSchema).properties);
    const plan = account.mcpPlan;
    const args = { ...call.input };
    let binding: Dict = {};
    if (plan) {
      // Only permit a preflight probe and an exact context selection here.
      requireCapability(plan.doctor === "doctor" && plan.target === "target_project",
        "不支持此 MCP 环境检查或目标绑定。");
      const profile = await invoke(plan.doctor, {});
      const subject = asciiId(profile.userId ?? profile.user_id ?? profile.accountId ?? profile.account_id
        ?? dict(profile.user).id ?? dict(profile.account).id ?? dict(profile.identity).id);
      if (subject) await this.assertSubject(account, token, subject, signal);
      if (method === plan.doctor) {
        if (JSON.stringify(profile).includes(token.access)) throw transportError();
        return { data: profile };
      }
      const project = str(args[plan.projectKey]);
      if (project) {
        const key = [plan.projectKey, "project_id", "projectId"].find(k => Object.hasOwn(fields(plan.target), k));
        requireCapability(key, "远端无法按项目 ID 绑定，已停止操作。");
        binding = await invoke(plan.target, { [key]: project });
        requireCapability(projectId(binding) === project || (!projectId(binding) && binding.id === project), "远端项目与选择不符，已停止操作。");
        delete args[plan.projectKey];
        const targetKey = [plan.projectKey, "project_id", "projectId"].find(k => Object.hasOwn(fields(method), k));
        if (targetKey) args[targetKey] = project;
      }
      if (call.risk === "paid") {
        requireCapability(project && call.requestId && Object.hasOwn(fields(method), plan.requestKey), "缺少唯一项目或远端不支持请求去重，已停止提交。");
        args[plan.requestKey] = call.requestId;
      }
    }
    const result = await invoke(method, args, call.risk);
    if (JSON.stringify([result, binding]).includes(token.access)) throw transportError();
    if (plan && projectId(result) && call.input[plan.projectKey]) {
      requireCapability(projectId(result) === call.input[plan.projectKey], "远程响应与选定项目不匹配。");
    }
    return mapResult(result, binding, account, call);
  }
}
