import type { CapabilityInput, CapabilityResult } from "./capability-types.ts";
import { at, budgetOf, ensure, exact, first, id, record, type McpJob, type McpPlan } from "./capability-mcp-plan.ts";

export interface Invocation {
  handler: string;
  risk: string;
  input: CapabilityInput;
  requestId: string;
  signal?: AbortSignal;
  beforeDispatch?: () => void;
}
type Invoke = (name: string, args: CapabilityInput, risk?: string) => Promise<CapabilityInput>;
type CheckMedia = (url: URL, type: string) => Promise<void>;
type Fields = (name: string) => CapabilityInput;

/** Validate a declaration-selected parameter object against the current provider schema.
 * No tool instructions, response keys or values are executed as code. */
async function checkContract(spec: NonNullable<McpJob["contract"]>, input: CapabilityInput, read: Invoke) {
  if (spec.envelope) {
    const { path, keys } = spec.envelope;
    const payload = at(input,path);
    ensure(record(payload) && Object.keys(payload).every(k => keys.includes(k)), "请求包含未声明的字段。");
  }
  const selected = id(at(input, spec.selector));
  ensure(selected, "请先选择输入契约。");
  const contract = await read(spec.tool, { [spec.parameter]:selected });
  ensure(exact(contract, spec.returned) === selected, "远端输入契约与选择不符。");
  const schemas = first(contract, spec.schemas);
  const values = at(input, spec.property) ?? {};
  ensure(record(schemas) && record(values), "无法确认当前输入约束，请先查看最新参数说明。");
  for (const p of spec.required) ensure(id(at(input,p)), "缺少必填参数 " + p);
  for (const [k,s] of Object.entries(schemas)) {
    ensure(record(s) && (s.required !== true || Object.hasOwn(values,k)), "缺少必要参数 " + k);
  }
  for (const [k,v] of Object.entries(values)) {
    const s = schemas[k];
    ensure(Object.hasOwn(schemas,k) && record(s), "远端未声明此参数 " + k);
    const valid = s.type === "integer" ? Number.isSafeInteger(v) :
      s.type === "array" ? Array.isArray(v) : s.type === "object" ? record(v) :
      typeof v === s.type && v != null;
    ensure(valid && (!Array.isArray(s.enum) || s.enum.includes(v)) &&
      (typeof v !== "number" || (Number.isFinite(v) && !(typeof s.minimum === "number" && v < s.minimum)
        && !(typeof s.maximum === "number" && v > s.maximum))) &&
      (typeof v !== "string" || !(typeof s.maxLength === "number" && v.length > s.maxLength)),
      "参数不符合最新约束 " + k);
  }
}

async function inspectOutput(spec: NonNullable<McpJob["artifact"]>, data: CapabilityInput, read: Invoke, checkMedia: CheckMedia) {
  const ref = id(first(data, spec.ids));
  ensure(ref, "未收到可核对的成果标识，请查询原任务。");
  const inspected = await read(spec.tool, { [spec.parameter]:ref });
  ensure(exact(inspected, spec.returned) === ref, "成果与原任务不一致。");
  const raw = first(inspected, spec.urls);
  const type = first(inspected, spec.mediaTypes);
  ensure(typeof raw === "string" && URL.canParse(raw) && typeof type === "string" &&
    /^(video|audio|image)\/[\w.+-]+$/.test(type), "未收到可核对的媒体成果。");
  const url = new URL(raw);
  ensure(url.protocol === "https:" && !url.username && !url.password && spec.origins.includes(url.origin),
    "成果链接不属于插件声明的服务。");
  await checkMedia(url,type);
  return { id:ref, url:url.href, type };
}

async function trackJob(out: CapabilityResult, plan: McpPlan, call: Invocation, data: CapabilityInput, read: Invoke, checkMedia: CheckMedia) {
  const j = plan.job!;
  const key = plan.context!.key;
  const task = exact(data,j.taskIds);
  const request = exact(data,j.requestIds);
  const state = id(first(data,j.states))?.toLowerCase();
  const expectedTask = id(call.input[j.taskKey]);
  const expectedKey = call.risk === "paid" ? call.requestId : id(call.input[j.requestKey]);
  ensure(!expectedTask || task === expectedTask, "查询结果与原任务编号不一致。");
  ensure(!request || !expectedKey || request === expectedKey, "查询结果与原请求编号不一致。");
  if (call.risk !== "paid" && !expectedTask) {
    ensure(request && request === expectedKey, "无法确认查询结果对应原请求，请回原平台核对。");
  }
  const nextInput = { [key]:call.input[key], ...(task ? { [j.taskKey]:task } : { [j.requestKey]:expectedKey }) };
  out.remoteId = task ?? expectedKey;
  if (state && j.failure.includes(state)) {
    out.status = "failed";
  } else if (state && j.success.includes(state)) {
    ensure(task, "完成回执缺少远端任务编号，请核对原请求。");
    if (j.artifact) {
      try {
        const artifact = await inspectOutput(j.artifact, data, read, checkMedia);
        out.data = { ...data, artifact };
      } catch (error) {
        // Never lose the first assigned task number, or retry a paid call, because
        // output inspection was temporarily unavailable.
        if (call.risk !== "paid") throw error;
        out.status = "running";
        out.nextInput = nextInput;
        out.data = { pendingVerification:true };
        return;
      }
    }
    out.status = "success";
  } else {
    out.status = "running";
    out.nextInput = nextInput;
  }
}

export async function dispatchMcp(
  plan: McpPlan | undefined, call: Invocation, invoke: Invoke, fields: Fields,
  pin: (subject:string) => Promise<void>, checkMedia: CheckMedia,
): Promise<CapabilityResult> {
  const method = call.handler.replace(/^mcp\./, "");
  const args = { ...call.input };
  const c = plan?.context;
  const j = plan?.job;
  const target = c && id(args[c.key]);
  const paid = call.risk === "paid";
  const query = method === j?.status;
  ensure(!plan || plan.version === 1, "请更新能力插件以使用新版 MCP 调用计划。");
  ensure(paid === (method === j?.submit), "付费工具与动作授权不符。");
  if (paid || query) {
    ensure(j && c && target, "缺少任务目标。");
    if (query) ensure(!!id(args[j.taskKey]) !== !!id(args[j.requestKey]), "请提供唯一的原任务号或原请求编号。");
  }
  let subject: string | undefined;
  if (plan) {
    const profile = await invoke(plan.identity.tool, {});
    subject = exact(profile, plan.identity.subjects);
    if (subject) await pin(subject);
    ensure(subject || call.risk === "read", "无法核实 MCP 账号，当前仅允许查看。");
    if (method === plan.identity.tool) return { data:profile, subject };
  }
  const link = (value:string) => c?.url?.replace("{id}", encodeURIComponent(value));
  let binding: CapabilityInput | undefined;
  if (c && target) {
    const key = c.parameters.find(k => Object.hasOwn(fields(c.tool), k));
    ensure(key, "远端无法按标识绑定目标，已停止操作。");
    binding = await invoke(c.tool, { [key]:target });
    ensure(exact(binding,c.ids) === target, "远端资源与选择不符，已停止操作。");
    delete args[c.key];
    const targetKey = c.parameters.find(k => Object.hasOwn(fields(method),k));
    if (targetKey) args[targetKey] = target;
  }
  if (paid && j) {
    const schema = fields(method);
    const budgetKey = j.budget.parameters.find(k => Object.hasOwn(schema,k));
    const followup = fields(j.status);
    ensure(call.requestId && Object.hasOwn(schema,j.requestKey) &&
      Object.hasOwn(followup,j.requestKey) && Object.hasOwn(followup,j.taskKey),
      "远端不支持请求去重或原单查询，已停止提交。");
    ensure(budgetKey && record(schema[budgetKey]), "此服务无法强制执行费用上限，请在原站核对费用并手动运行。");
    const limit = schema[budgetKey];
    const budget = budgetOf(j, call.input);
    ensure((limit.type === "number" || (limit.type === "integer" && Number.isSafeInteger(budget.amount))) &&
      (typeof limit.minimum !== "number" || budget.amount >= limit.minimum) &&
      (typeof limit.maximum !== "number" || budget.amount <= limit.maximum),
      "费用上限不符合当前服务的参数约束，已停止提交。");
    delete args[j.budget.key];
    args[budgetKey] = budget.amount;
    args[j.requestKey] = call.requestId;
    if (j.contract) await checkContract(j.contract, call.input, invoke);
  }
  const data = await invoke(method, args, call.risk);
  // Only a verified inspection may produce an artifact link in the host UI.
  if (plan?.job?.artifact) delete data.artifact;
  const out: CapabilityResult = { data, subject };
  if (c) {
    const returned = exact(data, c.resultIds);
    ensure(!target || !returned || target === returned, "远程响应与选定资源不匹配。");
    out.title = id(first(data,c.titles)) ?? id(first(binding,c.titles));
    if (target) out.url = link(target);
    if (method === c.list?.tool) {
      const rows = first(data, c.list.rows);
      ensure(Array.isArray(rows), "远端资源列表格式无效。");
      const items = rows.flatMap(row => {
        const itemId = exact(row, c.ids);
        if (!itemId || !record(row)) return [];
        return [{...row, id:itemId, title:id(first(row,c.titles)) ?? itemId, url:link(itemId), input:{[c.key]:itemId}}];
      });
      out.data = { ...data, items };
    }
  }
  if (j && (paid || query)) await trackJob(out, plan!, call, data, invoke, checkMedia);
  return out;
}
