import type { CapabilityAction, CapabilityDeclarations, CapabilityInput } from "./capability-types.ts";

import { validateMcpPlan, validatePaidMcp } from "./capability-mcp-plan.ts";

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
  requireCapability(accounts.length > 0 && (actions.length || eventSources.length || accounts.some(a => a.mcpDiscovery === true)),
    "v2 需要账号及动作、动态 MCP 工具或事件源");
  for (const a of accounts) {
    requireCapability(Boolean(a.connectorId) !== Boolean(a.mcpUrl), "账号需绑定唯一的连接器或 MCP");
    if (a.connectorId) requireCapability(connectorIds.includes(a.connectorId), "账号关联的连接器不存在");
    if (a.mcpUrl) https(a.mcpUrl);
    requireCapability(a.mcpDiscovery === undefined || typeof a.mcpDiscovery === "boolean", "MCP 工具发现标识无效");
    if (a.mcpDiscovery) {
      requireCapability(typeof a.mcpUrl === "string" && a.mcpUrl && a.connectorId === undefined && a.mcpPlan === undefined &&
        !actions.some(action => action.account === a.id), "动态 MCP 账号必须独立声明服务地址，不可混用静态动作、计划或连接器");
    }
    if (a.mcpTimeoutSeconds !== undefined) {
      requireCapability(a.mcpUrl && Number.isInteger(a.mcpTimeoutSeconds) && a.mcpTimeoutSeconds >= 1 && a.mcpTimeoutSeconds <= 1200,
        "MCP 超时必须是 1 至 1200 秒的整数");
    }
    if (a.mcpPlan) {
      requireCapability(a.mcpUrl && isRecord(a.mcpPlan), "MCP 计划缺少账号");
      validateMcpPlan(a.mcpPlan, webApps.filter(w => w.account === a.id).flatMap(w => w.origins));
    }
  }
  for (const r of resources) {
    requireCapability(r.idFormat === undefined || r.idFormat === "uuid", "未识别的资源编号格式");
    requireCapability(accounts.some(a => a.id === r.account) &&
      (!r.hosts || (Array.isArray(r.hosts) && r.hosts.every(h => typeof h === "string" && /^[\w.-]+$/.test(h)))), "资源账号或站点无效");
    if (r.view) {
      const v = r.view;
      if (v.panelEntry !== undefined) {
        requireCapability(typeof v.panelEntry === "string" && /^[a-zA-Z0-9][\w-]{0,80}\.html$/.test(v.panelEntry) &&
          !resources.some(other => other.view?.id === v.id && other.view.panelEntry !== v.panelEntry),
          "同一资源视图需声明相同的包内 HTML 入口");
      }
      requireCapability(validId(v.id) && [v.title, v.section].every(x => typeof x === "string" && x.trim() && x.length <= 80)
        && Array.isArray(v.actions) && v.actions.length && new Set(v.actions).size === v.actions.length
        && v.actions.every(id => actions.some(a => a.account === r.account && a.id === id && a.expose?.includes("panel"))),
        "资源视图必须指向同一账号下开放给面板的动作");
      requireCapability(!resources.some(other => other.view?.id === v.id && other.view.title !== v.title), "同一面板的标题必须一致");
    }
  }
  for (const app of webApps) {
    requireCapability(accounts.some(a => a.id === app.account) && Array.isArray(app.origins) && app.origins.length, "网页应用缺少账号或站点");
    for (const origin of app.origins) https(origin,true);
    if (app.homeUrl !== undefined) {
      requireCapability(typeof app.homeUrl === "string" && app.homeUrl.length <= 2048 &&
        URL.canParse(app.homeUrl) && app.origins.includes(new URL(app.homeUrl).origin), "网页入口需位于声明的站点");
      https(app.homeUrl);
    }
    if (app.hosts !== undefined) {
      requireCapability(Array.isArray(app.hosts) && app.hosts.length <= 20 && app.hosts.every(h =>
        typeof h === "string" && h.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(h) &&
        app.origins.some(origin => new URL(origin).hostname === h || new URL(origin).hostname.endsWith("." + h))),
        "租户域名需匹配已声明的网页站点");
    }
    if (app.urlKeys !== undefined) {
      requireCapability(Array.isArray(app.urlKeys) && app.urlKeys.length <= 20 &&
        app.urlKeys.every(key => validId(key) && !key.includes(".")), "网页结果字段无效");
    }
    if (app.referenceResources !== undefined) {
      requireCapability(Array.isArray(app.referenceResources) && app.referenceResources.every(id =>
        resources.some(r => r.id === id && r.account === app.account)), "网页参考资源与账号不匹配");
    }
    if (app.sessionTarget !== undefined) {
      const target = app.sessionTarget;
      const locator = (v:unknown) => validId(v) && !/secret|token|auth|api.?key|password/i.test(v);
      requireCapability(accounts.some(a => a.id === app.account && a.mcpDiscovery) &&
        webApps.filter(w => w.account === app.account && w.sessionTarget).length === 1 &&
        isRecord(target) && locator(target.query) && Array.isArray(target.keys) && target.keys.length > 0 &&
        target.keys.length <= 20 && target.keys.every(locator) && Array.isArray(target.selectors) &&
        target.selectors.length > 0 && target.selectors.length <= 20 && target.selectors.every(validId),
        "动态网页目标需声明唯一的查询参数、标识字段和选择工具");
    }
  }
  for (const event of eventSources) {
    requireCapability(resources.some(r => r.id === event.resource) && Array.isArray(event.delivery) &&
      event.delivery.length && event.delivery.every(d => ["poll","stream","webhook"].includes(d)), "事件源无效");
    requireCapability(event.changeDigest === undefined || typeof event.changeDigest === "boolean", "变更摘要声明无效");
    if (event.actionId || event.paramsTemplate || event.filters || event.changeDigest || event.pollInputFields) {
      const read = actions.find(a => a.id === event.actionId && a.resource === event.resource &&
        a.expose?.includes("automation") && a.risk === "read");
      requireCapability(read && isRecord(event.paramsTemplate) &&
        Object.entries(event.paramsTemplate).every(([k,v]) => Object.hasOwn(read.inputSchema.properties,k) &&
          typeof v === "string" && v.length <= 1024) &&
        (!event.filters || (Array.isArray(event.filters) && event.filters.length <= 20 &&
          event.filters.every(f => validId(f.key) && (f.idFormat === undefined || f.idFormat === "uuid") && typeof f.title === "string" && f.title.trim() && f.title.length <= 80))) &&
        (!event.pollInputFields || (Array.isArray(event.pollInputFields) && event.pollInputFields.length > 0 && event.pollInputFields.length <= 20 &&
          event.pollInputFields.every(k => typeof k === "string" && Object.hasOwn(read.inputSchema.properties, k)))),
        "事件模板必须对应同一资源的只读动作");
    }
  }
  for (const action of actions) {
    const a = accounts.find(account => account.id === action.account);
    requireCapability(a && typeof action.handler === "string" &&
      action.handler.startsWith(a.mcpUrl ? "mcp." : "connector.") && validId(action.handler.slice(action.handler.indexOf(".")+1)),
      "动作执行方式与账号不匹配：" + action.id);
    requireCapability(["read","write","send","delete","paid"].includes(action.risk) &&
      Array.isArray(action.expose) && (action.expose.length || (action.risk === "read" && actions.some(a => a.previewAction === action.id))) && action.expose.every(k => ["panel","agent","automation"].includes(k)), "未声明动作风险或入口");
    requireCapability(!action.resource || resources.some(r => r.id === action.resource && r.account === action.account), "动作资源与账号不匹配");
    requireCapability(!action.followUp || actions.some(f => f.id === action.followUp && f.risk === "read" &&
      f.account === action.account && f.id !== action.id), "查单动作必须是同账号的只读动作");
    requireCapability(!action.previewAction || actions.some(f => f.id === action.previewAction && f.risk === "read" &&
      f.account === action.account && f.resource === action.resource && f.resourceKey === action.resourceKey && f.id !== action.id),
      "预览动作必须只读且对应相同账号与资源");
    if (action.paginated !== undefined) {
      requireCapability(typeof action.paginated === "boolean", "paginated 声明无效");
    }
    if (action.customPreview !== undefined) {
      requireCapability(typeof action.customPreview === "boolean", "customPreview 声明无效");
    }
    if (action.referenceIdTemplate !== undefined) {
      requireCapability(typeof action.referenceIdTemplate === "string" && action.referenceIdTemplate.length > 0 && action.referenceIdTemplate.length <= 240, "referenceIdTemplate 声明无效");
    }
    const s = action.inputSchema;
    requireCapability(s?.type === "object" && isRecord(s.properties) && Object.keys(s.properties).length <= 64 &&
      (!s.required || (Array.isArray(s.required) && s.required.every(k => Object.hasOwn(s.properties,k)))) &&
      (!action.resourceKey || (Object.hasOwn(s.properties,action.resourceKey) && s.properties[action.resourceKey]?.type === "string")), "动作参数声明无效");
    for (const [key,field] of Object.entries(s.properties)) {
      requireCapability(validId(key) && field && ["string","integer","number","boolean","object","array"].includes(field.type) &&
        (!field.enum || Array.isArray(field.enum)), "不支持的动作字段：" + key);
    }
    if (action.risk !== "paid") {
      requireCapability(action.paidPolicy === undefined, "只有付费动作才能声明 paidPolicy");
    }
    if (action.risk === "paid") {
      requireCapability(action.followUp && action.previewAction && action.resourceKey, "付费动作必须声明预览、目标与原单查询");
      const query = actions.find(f => f.id === action.followUp);
      requireCapability(query && query.resourceKey === action.resourceKey && query.resource === action.resource,
        "付费和查单目标必须一致");
      if (a.mcpUrl) {
        requireCapability(action.paidPolicy === undefined, "MCP 付费动作请通过账号 mcpPlan 声明预算与原单查询");
        validatePaidMcp(a.mcpPlan,action,query);
      } else {
        const policy = action.paidPolicy;
        requireCapability(isRecord(policy), "连接器付费动作必须声明 paidPolicy 费用上限与原单恢复字段");
        const budgetKey = policy.budgetKey;
        const budgetUnit = policy.budgetUnit;
        const recoveryRequestKey = policy.recoveryRequestKey;
        requireCapability(Boolean(s.required?.includes(action.resourceKey)),
          "付费动作必须在必填参数中声明目标资源字段");
        requireCapability(validId(budgetKey) && Object.hasOwn(s.properties, budgetKey) &&
          s.required?.includes(budgetKey) && ["number", "integer"].includes(s.properties[budgetKey]!.type),
          "付费动作必须在必填参数中声明数值类型的费用上限字段");
        requireCapability(typeof budgetUnit === "string" && budgetUnit.trim().length > 0 && /^[\p{L}\d _-]{1,40}$/u.test(budgetUnit),
          "付费动作费用单位无效");
        const qs = query.inputSchema;
        const recoveryField = qs?.type === "object" && isRecord(qs.properties) && validId(recoveryRequestKey)
          ? qs.properties[recoveryRequestKey]
          : undefined;
        requireCapability(Boolean(recoveryField) &&
          recoveryRequestKey !== action.resourceKey &&
          recoveryField!.type === "string" &&
          !recoveryField!.enum &&
          (recoveryField!.maxLength === undefined || recoveryField!.maxLength >= 36) &&
          (!qs.required || (Array.isArray(qs.required) && qs.required.every(k => k === action.resourceKey || k === recoveryRequestKey))),
          "付费查单动作必须支持按目标与原请求编号恢复查询");
      }
    }
  }
  if (raw.skills !== undefined) {
    requireCapability(Array.isArray(raw.skills) && raw.skills.length <= 128, "无效的 contributes.skills");
    const seen = new Set<string>();
    parsed.skills = raw.skills.map(skill => {
      requireCapability(isRecord(skill) && validId(skill.id) && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill.id) &&
        !seen.has(skill.id), "技能需要唯一的小写标识");
      seen.add(skill.id);
      const { id, path, title, summary, actionIds } = skill;
      requireCapability(typeof path === "string" && path === `skills/${id}/SKILL.md`, "技能入口必须为 skills/<id>/SKILL.md");
      requireCapability(title === undefined || (typeof title === "string" && title.trim() && title.length <= 120 &&
        !/[\u0000-\u001f\u007f]/u.test(title)), "技能显示名称无效");
      requireCapability(summary === undefined || (typeof summary === "string" && summary.trim() && summary.length <= 160 &&
        !/[\u0000-\u001f\u007f\u2028\u2029]/u.test(summary)), "技能摘要无效");
      requireCapability(actionIds === undefined || (Array.isArray(actionIds) && actionIds.length && actionIds.length <= 128 &&
        new Set(actionIds).size === actionIds.length &&
        actionIds.every(key => actions.some(a => a.id === key && a.expose.includes("agent")))),
        "技能只能关联已开放给伙伴的动作");
      return { id, path, ...(title ? { title: title.trim() } : {}), ...(summary ? {summary:summary.trim()} : {}), ...(actionIds ? { actionIds } : {}) };
    });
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
