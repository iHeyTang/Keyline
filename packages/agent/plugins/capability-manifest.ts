import type { CapabilityAction, CapabilityDeclarations, CapabilityInput } from "./capability-types.ts";

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const names = ["accounts", "actions", "resources", "eventSources", "webApps"] as const;

export function requireCapability(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function validId(s: unknown): s is string {
  return typeof s === "string" && identifier.test(s) && !["constructor","prototype","__proto__"].includes(s);
}

function https(value: string, originOnly = false) {
  const url = new URL(value);
  requireCapability(url.protocol === "https:" && !url.username && !url.password &&
    !url.hash && !url.search && (!originOnly || url.origin === value), "需要可信 HTTPS 地址");
}

export function parseCapabilities(raw: Record<string, unknown>, connectorIds: string[]): CapabilityDeclarations {
  const parsed = {} as CapabilityDeclarations;
  for (const key of names) {
    const entries = raw[key] === undefined ? [] : raw[key];
    requireCapability(Array.isArray(entries) && entries.length <= 128, "无效的 contributes." + key);
    const seen = new Set<string>();
    for (const entry of entries) {
      requireCapability(isRecord(entry) && validId(entry.id) && !seen.has(entry.id) &&
        typeof entry.title === "string" && !!entry.title.trim() && entry.title.length <= 120,
        "声明必须有唯一标识和标题：" + key);
      seen.add(entry.id);
    }
    Object.assign(parsed, { [key]: entries });
  }
  const { accounts, actions, resources, eventSources, webApps } = parsed;
  requireCapability(accounts.length > 0 && (actions.length || eventSources.length), "v2 需要账号及动作或事件源");
  for (const a of accounts) {
    requireCapability(Boolean(a.connectorId) !== Boolean(a.mcpUrl), "账号需绑定唯一的连接器或 MCP");
    if (a.connectorId) requireCapability(connectorIds.includes(a.connectorId), "账号关联的连接器不存在");
    if (a.mcpUrl) https(a.mcpUrl);
    if (a.mcpPlan) {
      const p = a.mcpPlan;
      requireCapability(a.mcpUrl && [p.doctor,p.target,p.projectKey,p.requestKey,p.taskKey].every(validId)
        && (!p.scopes || (Array.isArray(p.scopes) && p.scopes.every(s => typeof s === "string" && /^[\w:.-]{1,100}$/.test(s)))),
        "MCP 授权计划无效");
      if (p.projectUrl) {
        const url = new URL(p.projectUrl);
        requireCapability(p.projectUrl.includes("{id}") && url.protocol === "https:" && !url.username && !url.password &&
          webApps.some(w => w.account === a.id && w.origins.includes(url.origin)), "项目链接必须指向已声明的网页应用");
      }
    }
  }
  for (const r of resources) {
    requireCapability(accounts.some(a => a.id === r.account) &&
      (!r.hosts || (Array.isArray(r.hosts) && r.hosts.every(h => typeof h === "string" && /^[\w.-]+$/.test(h)))), "资源账号或站点无效");
  }
  for (const app of webApps) {
    requireCapability(accounts.some(a => a.id === app.account) && Array.isArray(app.origins) && app.origins.length, "网页应用缺少账号或站点");
    for (const origin of app.origins) https(origin,true);
  }
  for (const event of eventSources) {
    requireCapability(resources.some(r => r.id === event.resource) && Array.isArray(event.delivery) &&
      event.delivery.length && event.delivery.every(d => ["poll","stream","webhook"].includes(d)), "事件源无效");
  }
  for (const action of actions) {
    const a = accounts.find(account => account.id === action.account);
    requireCapability(a && typeof action.handler === "string" &&
      action.handler.startsWith(a.mcpUrl ? "mcp." : "connector.") && validId(action.handler.slice(action.handler.indexOf(".")+1)),
      "动作执行方式与账号不匹配：" + action.id);
    requireCapability(["read","write","send","delete","paid"].includes(action.risk) &&
      Array.isArray(action.expose) && action.expose.length && action.expose.every(k => ["panel","agent","automation"].includes(k)), "未声明动作风险或入口");
    requireCapability(!action.resource || resources.some(r => r.id === action.resource && r.account === action.account), "动作资源与账号不匹配");
    requireCapability(!action.followUp || actions.some(f => f.id === action.followUp && f.risk === "read" &&
      f.account === action.account && f.id !== action.id), "查单动作必须是同账号的只读动作");
    requireCapability(!action.previewAction || actions.some(f => f.id === action.previewAction && f.risk === "read" &&
      f.account === action.account && f.resource === action.resource && f.resourceKey === action.resourceKey && f.id !== action.id),
      "预览动作必须只读且对应相同账号与资源");
    const s = action.inputSchema;
    requireCapability(s?.type === "object" && isRecord(s.properties) && Object.keys(s.properties).length <= 64 &&
      (!s.required || (Array.isArray(s.required) && s.required.every(k => Object.hasOwn(s.properties,k)))) &&
      (!action.resourceKey || (Object.hasOwn(s.properties,action.resourceKey) && s.properties[action.resourceKey]?.type === "string")), "动作参数声明无效");
    for (const [key,field] of Object.entries(s.properties)) {
      requireCapability(validId(key) && field && ["string","integer","number","boolean","object","array"].includes(field.type) &&
        (!field.enum || Array.isArray(field.enum)), "不支持的动作字段：" + key);
    }
  }
  return parsed;
}

export function validateInput(action: CapabilityAction, input: unknown): asserts input is CapabilityInput {
  requireCapability(isRecord(input) && Buffer.byteLength(JSON.stringify(input)) <= 256 * 1024, "动作参数必须是有效对象且小于 256 KB");
  const { properties, required = [] } = action.inputSchema;
  for (const key of required) {
    requireCapability(Object.hasOwn(input,key) && (typeof input[key] !== "string" || input[key].trim()), "缺少必要参数：" + key);
  }
  for (const [key,value] of Object.entries(input)) {
    const field = properties[key];
    requireCapability(Object.hasOwn(properties,key) && field, "未声明的参数：" + key);
    const valid = field.type === "array" ? Array.isArray(value) : field.type === "object" ? isRecord(value)
      : field.type === "integer" ? Number.isSafeInteger(value) : typeof value === field.type;
    requireCapability(valid && (!field.enum || field.enum.includes(value)) &&
      (typeof value !== "string" || value.length <= (field.maxLength ?? 100000)) &&
      (typeof value !== "number" || (Number.isFinite(value) && value >= (field.minimum ?? -Infinity) && value <= (field.maximum ?? Infinity))),
      "参数不符合声明：" + key);
  }
}
