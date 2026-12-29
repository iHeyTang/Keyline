import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { SignalFlowRuleInput, SignalPluginBinding, SignalTargetConfig } from "../protocol.ts";
import type { SignalFlowStore } from "../signal-flow-store.ts";
import { isRecord, requireCapability as check } from "./capability-manifest.ts";

const fixed = (s: unknown): s is string => typeof s === "string" && /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,239}$/.test(s);
const templateFields = /\{\{\s*(?:title|summary|url|payload\.(?:externalMessageId|externalChatId|resourceId|text|timestamp))\s*\}\}/g;

export function isPluginTarget(t: SignalTargetConfig): t is Extract<SignalTargetConfig, { actionType: "plugin_action" }> {
  return t?.kind === "execute_action" && t.actionType === "plugin_action";
}

function staticBinding(value: Record<string, unknown>): SignalPluginBinding {
  const {slug, endpointId, actionId, agentId, channelId} = value;
  check(fixed(slug) && fixed(endpointId) && fixed(actionId) && fixed(agentId) && fixed(channelId),
    "插件、账号、动作、伙伴和本地会话必须明确选定，不能由事件指定。");
  const { sourceId, filters, delivery } = value;
  check(delivery === undefined || delivery === "summary" || delivery === "matter", "变更处理方式无效。");
  check(!delivery || sourceId, "请先选择变更事件源。");
  check(sourceId === undefined || fixed(sourceId), "事件源无效。");
  check(filters === undefined || isRecord(filters), "过滤条件无效。");
  const entries = Object.entries(filters ?? {});
  check(entries.length <= 32, "过滤条件过多。");
  const selected: Record<string,string> = {};
  for (const [key, item] of entries) {
    check(fixed(key) && !["prototype", "constructor"].includes(key) && typeof item === "string" && item.length <= 512, "过滤条件无效。");
    if (item.trim()) selected[key] = item.trim();
  }
  return { slug, endpointId, actionId, agentId, channelId,
    ...(sourceId ? { sourceId } : {}),
    ...(delivery ? { delivery } : {}),
    ...(Object.keys(selected).length ? { filters: selected } : {}),
  };
}

function validateTemplate(value: unknown, depth = 0): void {
  check(depth < 10, "动作模板嵌套过深。");
  if (typeof value === "string") {
    check(!/\{\{|\}\}/.test(value.replace(templateFields, "")), "动作模板包含未获准的事件字段。");
  } else if (Array.isArray(value)) {
    for (const item of value) validateTemplate(item, depth + 1);
  } else if (isRecord(value)) {
    for (const [key, child] of Object.entries(value)) {
      check(fixed(key) && !["__proto__", "constructor", "prototype"].includes(key), "动作字段名无效。");
      validateTemplate(child, depth + 1);
    }
  } else {
    check(value === null || typeof value === "boolean" || Number.isFinite(value), "动作模板包含无效值。");
  }
}

/** Revalidated before each dispatch so a restored or old record cannot bypass today's policy. */
export function validatePluginFlow(flow: SignalFlowRuleInput) {
  const { source, target, triggers } = flow;
  check(isPluginTarget(target) && isRecord(target.plugin) && target.stageForReview === true &&
    flow.effectPolicy?.defaultWriteMode !== "auto" && !flow.effectPolicy?.autoApproveActions?.length,
    "插件写入必须交给本体审批。");
  if (triggers !== undefined) {
    check(
      Array.isArray(triggers)
      && triggers.length === 1
      && (triggers[0]?.role === undefined || triggers[0]?.role === "primary")
      && isDeepStrictEqual(triggers[0]?.source, source),
      "插件动作仅支持单一受信任业务事件源，禁止配置多触发源。",
    );
  }
  const binding = staticBinding(target.plugin);
  check(source?.kind === "connector_event" && fixed(source.platform) && source.endpointId === binding.endpointId &&
    Array.isArray(source.sourceKinds) && source.sourceKinds.length === 1 && source.sourceKinds[0] === "feed" &&
    source.ignoreLocalBots !== false, "只允许绑定账号的业务事件触发插件动作。");
  check(!flow.governor?.batchWindowSec && !flow.filter?.filterToolId && !flow.filter?.aiTriageEnabled,
    "插件事件不得聚合或委派其他工具处理。");
  check(isRecord(target.paramsTemplate) && Buffer.byteLength(JSON.stringify(target.paramsTemplate)) <= 65536,
    "请选择有效的参数模板。");
  validateTemplate(target.paramsTemplate);
  return { binding, sourcePlatform: source.platform };
}

/** Only local capability RPCs may opt in. MCP signal_flow_upsert cannot create these rules. */
export function handleCapabilityFlow(
  store: SignalFlowStore,
  method: string,
  args: Record<string, unknown>,
  authorize: (target: SignalPluginBinding, sourcePlatform: string) => void,
  // Supplied by the host from the bound local channel, never from caller input.
  channelOrgId: string,
) {
  check(!!channelOrgId, "未找到订阅所属组织。");
  const plugin = staticBinding(args);
  const { sourceId, filters: _filters, delivery: _delivery, ...base } = plugin;
  const key = (value: object) => "flow:plugin:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");
  // Preserve legacy no-source flow IDs while making different sources independent.
  const previous = store.getFlow(key(base));
  const reuse = previous && isPluginTarget(previous.target) &&
    (!previous.target.plugin.sourceId || previous.target.plugin.sourceId === sourceId);
  const id = reuse || !sourceId ? key(base) : key({ ...base, sourceId });
  const existing = store.getFlow(id);
  check(!existing?.orgId || existing.orgId === channelOrgId, "订阅不属于当前组织。");
  check(!existing || isPluginTarget(existing.target), "规则标识已占用。");
  if (method === "plugin_capability_flow_status") return { enabled: existing?.enabled ?? false, id: existing?.id,
    filters: existing && isPluginTarget(existing.target) ? existing.target.plugin.filters : undefined,
    delivery: existing && isPluginTarget(existing.target) ? existing.target.plugin.delivery : undefined };
  check(method === "plugin_capability_flow_upsert" && typeof args.enabled === "boolean", "无效的订阅操作。");
  if (!args.enabled) {
    if (existing) store.setFlowEnabled(id, false);
    return { enabled: false, id: existing?.id };
  }
  const platform = args.platform ?? "ext:" + plugin.slug;
  check(fixed(platform) && isRecord(args.paramsTemplate), "缺少业务来源或参数。");
  const flow: SignalFlowRuleInput = {
    id, orgId: channelOrgId, title: typeof args.title === "string" && args.title.trim() ? args.title.trim().slice(0, 120) : plugin.actionId,
    enabled: true,
    source: { kind: "connector_event", endpointId: plugin.endpointId, platform, sourceKinds: ["feed"] },
    target: { kind: "execute_action", actionType: "plugin_action", plugin, paramsTemplate: args.paramsTemplate, stageForReview: true },
  };
  validatePluginFlow(flow);
  authorize(plugin, platform);
  store.upsertPluginActionFlow(flow);
  return { enabled: true, id };
}
