import { createHash } from "node:crypto";
import type { CapabilityAction, CapabilityInput, CapabilityResult } from "./capability-types.ts";

/** A plan only selects fields, tool names and single-purpose read checks.
 * It cannot supply code, control OAuth, interpolate arbitrary URLs, or retry writes. */
type Paths = string[];
type Context = {
  tool: string;
  key: string;
  parameters: string[];
  ids: Paths;
  resultIds: Paths;
  titles: Paths;
  url?: string;
  list?: { tool: string; rows: Paths };
  versions: Paths;
  snapshot: Paths;
};
export interface McpJob {
  submit: string;
  status: string;
  requestKey: string;
  taskKey: string;
  requestIds: Paths;
  taskIds: Paths;
  states: Paths;
  success: string[];
  failure: string[];
  budget: { key: string; parameters: string[]; unit: string };
  /** Read a named input schema, then validate a parameter bag against it. */
  contract?: {
    tool: string; parameter: string; selector: string; property: string;
    returned: Paths; schemas: Paths; required: Paths; envelope?: { path:string; keys:string[] };
  };
  /** Do not declare completion until the selected output has been independently inspected. */
  artifact?: {
    tool: string; parameter: string; ids: Paths; returned: Paths;
    urls: Paths; mediaTypes: Paths; origins: string[];
  };
}
export interface McpPlan {
  version: 1;
  scopes?: readonly string[];
  identity: { tool: string; subjects: Paths };
  context?: Context;
  job?: McpJob;
}

/** Reserved JSON-RPC error code emitted by out-of-process workers strictly before primary submission. */
export const CAPABILITY_PREFLIGHT_RPC_CODE = -32010;

/** Thrown only while the primary write has not yet left the process. */
export class CapabilityPreflightError extends Error {}

/** Backwards-compatible alias for MCP preflight failures. */
export class McpPreflightError extends CapabilityPreflightError {}

export function ensure(value: unknown, message = "MCP 调用计划无效。"): asserts value {
  if (!value) throw new Error(message);
}
export const record = (value: unknown): value is CapabilityInput =>
  !!value && typeof value === "object" && !Array.isArray(value);
const key = (value: unknown) => typeof value === "string" && /^[a-zA-Z0-9][\w-]{0,63}$/.test(value)
  && !["constructor", "prototype", "__proto__"].includes(value);
const path = (value: unknown) => typeof value === "string" && value.split(".").length <= 8 && value.split(".").every(key);
const paths = (value: unknown, valid = path) => Array.isArray(value) && value.length > 0 && value.length <= 32 && value.every(valid);
const tool = (value: unknown) => path(value) && String(value).length <= 64;

export function validateMcpPlan(plan: McpPlan, origins: string[]) {
  ensure(record(plan) && (plan.scopes === undefined || (Array.isArray(plan.scopes) && plan.scopes.length <= 64 &&
    plan.scopes.every(s => typeof s === "string" && /^[\w:.-]{1,100}$/.test(s)))));
  // Initial development builds stored unversioned plans. Read these so they can be
  // replaced in place, but never authorize or dispatch a tool on their behalf.
  if (!Object.hasOwn(plan, "version")) {
    ensure(record(plan) && key(plan.requestKey) && key(plan.taskKey) && typeof plan.target === "string",
      "MCP 调用计划缺少版本。");
    return;
  }
  const { identity, context: c, job: j } = plan;
  ensure(plan.version === 1 && tool(identity?.tool) && paths(identity?.subjects));
  if (c !== undefined) {
    ensure(tool(c?.tool) && key(c.key) && paths(c.parameters, key) && paths(c.ids) && paths(c.resultIds) &&
      paths(c.titles) && paths(c.versions) && paths(c.snapshot));
    if (c.url !== undefined) {
      const url = new URL(c.url);
      ensure(c.url.split("{id}").length === 2 && url.protocol === "https:" && !url.username && !url.password &&
        origins.includes(url.origin), "目标链接必须指向已声明的网页应用。");
    }
    if (c.list !== undefined) ensure(tool(c.list?.tool) && paths(c.list?.rows));
  }
  if (j !== undefined) {
    ensure(c && tool(j?.submit) && tool(j.status) && key(j.taskKey) && key(j.requestKey) &&
      [j.requestIds, j.taskIds, j.states, j.success, j.failure].every(v => paths(v)) &&
      key(j.budget?.key) && paths(j.budget.parameters, key) && typeof j.budget.unit === "string" &&
      /^[\p{L}\d _-]{1,40}$/u.test(j.budget.unit));
    const { contract, artifact } = j;
    if (contract !== undefined) ensure(tool(contract?.tool) && key(contract.parameter) && path(contract.selector) &&
      path(contract.property) && paths(contract.returned) && paths(contract.schemas) && paths(contract.required) &&
      (contract.envelope === undefined || (path(contract.envelope?.path) && paths(contract.envelope.keys,key))));
    if (artifact !== undefined) ensure(tool(artifact?.tool) && key(artifact.parameter) && paths(artifact.ids) &&
      paths(artifact.returned) && paths(artifact.urls) && paths(artifact.mediaTypes) &&
      paths(artifact.origins, o => typeof o === "string" && o.startsWith("https://") && new URL(o).origin === o));
    const keys = [c.key, j.taskKey, j.requestKey, j.budget.key];
    ensure(new Set(keys).size === keys.length && j.budget.parameters.every(k => !c.parameters.includes(k) &&
      ![j.requestKey, j.taskKey].includes(k)));
    const methods = [identity.tool, c.tool, c.list?.tool, j.submit, j.status, contract?.tool, artifact?.tool].filter(Boolean);
    ensure(new Set(methods).size === methods.length, "MCP 检查工具与业务工具不可重复。");
  }
}

export function validatePaidMcp(plan: McpPlan | undefined, action: CapabilityAction, followUp?: CapabilityAction) {
  if (plan && !Object.hasOwn(plan, "version")) return; // Unexecutable migration record.
  const j = plan?.job;
  const c = plan?.context;
  const required = action.inputSchema?.required;
  ensure(j && c && action.previewAction && action.handler === "mcp." + j.submit && action.resourceKey === c.key &&
    required?.includes(c.key) && required.includes(j.budget.key) &&
    ["number", "integer"].includes(action.inputSchema.properties[j.budget.key]?.type) &&
    followUp?.handler === "mcp." + j.status && followUp.resourceKey === c.key &&
    followUp.resource === action.resource && followUp.inputSchema?.required?.includes(c.key) &&
    [j.taskKey, j.requestKey].every(k => followUp.inputSchema.properties[k]?.type === "string"),
    "付费 MCP 动作必须声明目标、预览、费用上限、去重键及原单查询。");
}

export function at(data: unknown, property: string): unknown {
  for (const segment of property.split(".")) {
    if (!record(data) || !Object.hasOwn(data, segment)) return undefined;
    data = data[segment];
  }
  return data;
}
export function first(data: unknown, selectors: Paths) {
  for (const selector of selectors) {
    const value = at(data, selector);
    if (value !== undefined && value !== null) return value;
  }
}
export const id = (value: unknown) => Number.isSafeInteger(value) ? String(value) :
  typeof value === "string" && value.trim() && value.length <= 512 ? value.trim() : undefined;

export function exact(data: unknown, selectors: Paths) {
  const ids = new Set(selectors.map(p => id(at(data,p))).filter(Boolean));
  ensure(ids.size <= 1, "远端响应包含互相冲突的标识。");
  return ids.values().next().value;
}
export function budgetOf(job: McpJob, input: CapabilityInput) {
  const amount = input[job.budget.key];
  ensure(typeof amount === "number" && Number.isFinite(amount) && amount > 0, "缺少可核实的费用上限。");
  return { amount, unit: job.budget.unit };
}
export function validateConnectorPaidBudget(action: CapabilityAction, input: CapabilityInput) {
  const policy = action.paidPolicy;
  if (!policy) throw new CapabilityPreflightError("付费动作缺少费用上限策略。");
  const amount = input[policy.budgetKey];
  const field = action.inputSchema.properties[policy.budgetKey];
  if (
    typeof amount !== "number"
    || !Number.isFinite(amount)
    || amount <= 0
    || (field?.type === "integer" && !Number.isSafeInteger(amount))
    || (typeof field?.minimum === "number" && amount < field.minimum)
    || (typeof field?.maximum === "number" && amount > field.maximum)
  ) {
    throw new CapabilityPreflightError("缺少可核实的费用上限。");
  }
  return { amount, unit: policy.budgetUnit };
}
export function connectorPaidRecovery(action: CapabilityAction, input: CapabilityInput, requestId: string) {
  const policy = action.paidPolicy;
  if (policy && action.resourceKey && Object.hasOwn(input, action.resourceKey)) {
    return { [action.resourceKey]: input[action.resourceKey], [policy.recoveryRequestKey]: requestId };
  }
}
export function mcpRecovery(plan: McpPlan | undefined, input: CapabilityInput, requestId: string) {
  const c = plan?.context;
  const j = plan?.job;
  if (c && j) return { [j.requestKey]:requestId, [c.key]:input[c.key] };
}
export function mcpPreview(plan: McpPlan | undefined, result: CapabilityResult, input: CapabilityInput) {
  const c = plan?.context;
  ensure(c && result.subject && record(result.data), "未核实 MCP 身份和目标，请更新插件并重新连接。");
  const target = id(input[c.key]);
  const actual = exact(result.data, c.resultIds);
  ensure(target && (!actual || actual === target), "读取结果与预览目标不符。");
  const revision = id(first(result.data, c.versions));
  const content = c.snapshot.map(p => at(result.data, p));
  const snapshot = content.some(v => v != null)
    ? createHash("sha256").update(JSON.stringify(content)).digest("hex") : undefined;
  ensure(revision || snapshot, "目标缺少可核对的版本或内容，已停止写入。");
  const budget = plan.job && Object.hasOwn(input, plan.job.budget.key) ? budgetOf(plan.job, input) : undefined;
  return { subject:result.subject, target, title:result.title, revision, snapshot, budget };
}
