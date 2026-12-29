import type {
  SignalFieldPredicate, SignalFlowRule, SignalFlowRuleInput, SignalGovernorConfig, SignalSourceConfig,
  SignalTargetConfig, StagedActionTemplate,
} from "./protocol.ts";

/** A separate section keeps older readers from treating an event as a timer.
 * No source object, target parameters, source data, runtime state or capabilities travel. */
export interface PortableFlow {
  /** Synthetic examples only. The receiver regenerates these before showing a preview. */
  examples?: { title: string; fields: Record<string, string>; matches?: boolean }[];
  localKey: string;
  title: string;
  sourceKind: "folder" | "web_url" | "feishu_bitable" | "micro_tool";
  targetKind: "create_matter" | "wake_or_create_matter" | "run_micro_tool";
  preferredPartnerKey?: string;
  sourceToolSlug?: string;
  targetToolSlug?: string;
  needsProject?: boolean;
  needsAgent?: boolean;
  needsInput?: boolean;
  pollIntervalSec?: number;
  recursive?: boolean;
  extensions?: string[];
  extractMode?: "text" | "html" | "links" | "json";
  fieldPredicates?: SignalFieldPredicate[];
  textPattern?: string;
  excludePattern?: string;
  aiTriageEnabled?: boolean;
  aiTriageInstruction?: string;
  governor: SignalGovernorConfig;
  titleTemplate?: string;
  promptTemplate?: string;
  wakeInstructionTemplate?: string;
  updates?: Array<{title: string; fields: Record<string, string>}>;
}

const sources = ["folder", "web_url", "feishu_bitable", "micro_tool"];
const targets = ["create_matter", "wake_or_create_matter", "run_micro_tool"];
const operators = ["eq", "neq", "contains", "not_contains", "in", "not_in", "empty", "not_empty", "regex", "gt", "lt"];
const validField = (name: string) => typeof name === "string" && !!name.trim() && !["constructor", "prototype", "__proto__"].includes(name);
const validScalar = (v: unknown) => v == null || ["string", "boolean", "number"].includes(typeof v);
const validPredicate = (p: SignalFieldPredicate) => p && validField(p.field) && operators.includes(p.op)
  && (Array.isArray(p.value) ? p.value.every(validScalar) : validScalar(p.value));
const validFields = (fields: unknown): fields is Record<string, string> =>
  !!fields && typeof fields === "object" && !Array.isArray(fields)
  && Object.keys(fields).length > 0 && Object.entries(fields).every(([key, value]) => validField(key) && typeof value === "string");

export function canShareFlow(flow: SignalFlowRule) {
  const { source, target, filter } = flow;
  if (flow.id.startsWith("flow:plugin:") || filter.packBinding?.pending || filter.filterToolId
    || (Array.isArray(flow.triggers) && flow.triggers.length > 1)
    || !sources.includes(source.kind) || !targets.includes(target.kind)
    || (filter.fieldPredicates && !filter.fieldPredicates.every(validPredicate))) return false;
  // Don't silently broaden a rule by dropping constraints the receiving editor can't express.
  if (source.kind === "folder" && source.globPattern || source.kind === "web_url" && source.selector
    || source.kind === "feishu_bitable" && (source.filter || source.sort?.length || source.fieldNames?.length)
    || target.kind === "run_micro_tool" && Object.keys(target.inputTemplate ?? {}).length
    || (target.kind === "create_matter" || target.kind === "wake_or_create_matter")
      && (target.projectRouteRules?.length || target.playbookId || target.skillIds?.length)) return false;
  return (flow.effectPolicy.stagedActionTemplates ?? []).every(t => source.kind === "feishu_bitable"
    && t.actionType === "feishu_bitable_update" && validFields(t.paramsTemplate.fields)
    && t.paramsTemplate.recordId === "{{originRef.recordId}}" && t.paramsTemplate.tableId === "{{originRef.tableId}}"
    && t.paramsTemplate.urlOrToken === "{{originRef.urlOrToken}}");
}

export function exportPortableFlow(flow: SignalFlowRule, localKey: string, clean: (s: string) => string,
  partnerKeys: Map<string, string>, tools: {id: string; slug: string}[]): PortableFlow {
  if (!canShareFlow(flow)) throw new Error("该事件含本机专属来源、授权或高级配置，不能打包。");
  const { source, target, filter, governor } = flow;
  const matter = target.kind === "create_matter" || target.kind === "wake_or_create_matter" ? target : undefined;
  const toolSlug = (id: string) => tools.find(t => t.id === id || t.slug === id)?.slug;
  const text = (s?: string) => s ? clean(s) : undefined;
  const value = (v: unknown) => typeof v === "string" ? clean(v) : v;
  return {
    localKey, title: clean(flow.title), sourceKind: source.kind as PortableFlow["sourceKind"],
    targetKind: target.kind as PortableFlow["targetKind"],
    preferredPartnerKey: matter?.ownerAgentId ? partnerKeys.get(matter.ownerAgentId) : undefined,
    needsAgent: !!matter?.ownerAgentId, needsProject: !!(flow.projectId || matter?.projectId),
    needsInput: source.kind === "micro_tool" && !!Object.keys(source.toolInput ?? {}).length,
    sourceToolSlug: source.kind === "micro_tool" ? toolSlug(source.toolId) : undefined,
    targetToolSlug: target.kind === "run_micro_tool" ? toolSlug(target.toolId) : undefined,
    pollIntervalSec: "pollIntervalSec" in source ? source.pollIntervalSec : undefined,
    recursive: source.kind === "folder" ? source.recursive : undefined,
    extensions: source.kind === "folder" ? source.extensions?.map(clean) : undefined,
    extractMode: source.kind === "web_url" ? source.extractMode : undefined,
    fieldPredicates: filter.fieldPredicates?.map(p => ({
      field: clean(p.field), op: p.op, value: Array.isArray(p.value) ? p.value.map(value) : value(p.value),
    })),
    textPattern: text(filter.textPattern), excludePattern: text(filter.excludePattern),
    aiTriageEnabled: filter.aiTriageEnabled, aiTriageInstruction: text(filter.aiTriageInstruction),
    governor: {
      dedupMode: governor.dedupMode, maxConcurrentActive: governor.maxConcurrentActive,
      maxDispatchPerRun: governor.maxDispatchPerRun, dailyDispatchLimit: governor.dailyDispatchLimit,
      cooldownSec: governor.cooldownSec, batchWindowSec: governor.batchWindowSec,
    },
    titleTemplate: text(matter?.titleTemplate), promptTemplate: text(matter?.promptTemplate),
    wakeInstructionTemplate: text(matter?.kind === "wake_or_create_matter" ? matter.wakeInstructionTemplate : undefined),
    updates: flow.effectPolicy.stagedActionTemplates?.map(t => ({
      title: clean(t.title),
      fields: Object.fromEntries(Object.entries(t.paramsTemplate.fields as Record<string,string>).map(([k,v]) => [clean(k), clean(v)])),
    })),
  };
}

export function validatePortableFlows(events: PortableFlow[] | undefined, schedules: {localKey: string}[]) {
  if (events === undefined) return;
  const keys = new Set(schedules.map(s => s.localKey));
  if (!Array.isArray(events) || events.length > 500) throw new Error("事件规则清单无效。");
  for (const e of events) {
    if (!e || typeof e.localKey !== "string" || !/^event-\d+$/.test(e.localKey) || keys.has(e.localKey)
      || typeof e.title !== "string" || !e.title.trim() || !sources.includes(e.sourceKind) || !targets.includes(e.targetKind)
      || !e.governor || typeof e.governor !== "object"
      || [e.preferredPartnerKey,e.sourceToolSlug,e.targetToolSlug,e.textPattern,e.excludePattern,e.aiTriageInstruction,
        e.titleTemplate,e.promptTemplate,e.wakeInstructionTemplate].some(v => v !== undefined && typeof v !== "string")
      || e.pollIntervalSec !== undefined && !Number.isFinite(e.pollIntervalSec)
      || e.extractMode && !["html","text","links","json"].includes(e.extractMode)
      || e.extensions && (!Array.isArray(e.extensions) || !e.extensions.every(s => typeof s === "string"))
      || e.fieldPredicates && (!Array.isArray(e.fieldPredicates) || !e.fieldPredicates.every(validPredicate))
      || e.updates && (!Array.isArray(e.updates) || e.updates.some(t =>
        e.sourceKind !== "feishu_bitable" || typeof t?.title !== "string" || !validFields(t.fields)))) {
      throw new Error("事件规则草稿无效或包含不受支持的来源或操作。");
    }
    keys.add(e.localKey);
  }
}

export function restorePortableFlow(e: PortableFlow, lineage: string, orgId: string | undefined,
  partners: Map<string, string>, tools: Map<string, string>): SignalFlowRuleInput {
  const poll = { seedExisting: true, pollIntervalSec: Math.max(60, e.pollIntervalSec ?? 180) };
  const source: SignalSourceConfig = e.sourceKind === "feishu_bitable" ? {kind: "feishu_bitable", urlOrToken: "", ...poll}
    : e.sourceKind === "folder" ? {kind: "folder", folderPath: "", recursive: e.recursive === true, extensions: e.extensions, seedExisting: true}
    : e.sourceKind === "web_url" ? {kind: "web_url", url: "", extractMode: e.extractMode, ...poll}
    : {kind: "micro_tool", toolId: tools.get(e.sourceToolSlug ?? "") ?? "", ...poll};
  const target: SignalTargetConfig = e.targetKind === "run_micro_tool"
    ? {kind: "run_micro_tool", toolId: tools.get(e.targetToolSlug ?? "") ?? ""}
    : {kind: e.targetKind, ownerAgentId: partners.get(e.preferredPartnerKey ?? ""),
      promptTemplate: e.promptTemplate, titleTemplate: e.titleTemplate,
      ...(e.targetKind === "wake_or_create_matter" ? {wakeInstructionTemplate: e.wakeInstructionTemplate} : {})};
  const g = e.governor;
  return {
    title: e.title, orgId, enabled: false, source, target,
    governor: {dedupMode:g.dedupMode,maxConcurrentActive:g.maxConcurrentActive,maxDispatchPerRun:g.maxDispatchPerRun,
      dailyDispatchLimit:g.dailyDispatchLimit,cooldownSec:g.cooldownSec,batchWindowSec:g.batchWindowSec},
    filter: {
      packBinding: {lineage, pending: true, needsAgent: !!e.needsAgent,
        needsProject: !!e.needsProject, needsInput: !!e.needsInput},
      fieldPredicates: e.fieldPredicates?.map(({field, op, value}) => ({field, op, value})),
      textPattern: e.textPattern, excludePattern: e.excludePattern,
      aiTriageEnabled: e.aiTriageEnabled === true, aiTriageInstruction: e.aiTriageInstruction,
    },
    effectPolicy: { defaultWriteMode: "stage_for_review",
      stagedActionTemplates: e.updates?.map(t => ({
        actionType: "feishu_bitable_update", title: t.title, defaultSelected: false,
        paramsTemplate: {urlOrToken: "{{originRef.urlOrToken}}", tableId: "{{originRef.tableId}}",
          recordId: "{{originRef.recordId}}", fields: t.fields},
      })) },
  };
}

export function portableSourceKey(s: SignalSourceConfig) {
  if (s.kind === "folder") return s.folderPath.trim().replace(/\/+$/, "");
  if (s.kind === "web_url") {
    try {
      const url = new URL(s.url.trim());
      if (!["http:", "https:"].includes(url.protocol)) return "";
      url.hash = "";
      return url.href;
    } catch { return ""; }
  }
  if (s.kind === "micro_tool") return s.toolId.trim() && JSON.stringify([s.toolId, s.toolInput ?? {}]);
  if (s.kind === "feishu_bitable") {
    let token = s.urlOrToken.trim();
    if (!token) return "";
    let table = s.tableId?.trim(), view = s.viewId?.trim();
    try {
      const url = new URL(token);
      token = url.pathname.match(/\/base\/([^/]+)/)?.[1] || url.origin + url.pathname;
      table ||= url.searchParams.get("table") || "";
      view ||= url.searchParams.get("view") || "";
    } catch { /* A raw base token has no embedded table or view. */ }
    return JSON.stringify([token, table || "", view || ""]);
  }
  return "";
}

export function checkPortableBinding(input: SignalFlowRuleInput) {
  const binding = input.filter?.packBinding;
  if (!binding) return;
  const { source, target, triggers } = input;
  if (Array.isArray(triggers) && triggers.length > 1) throw new Error("导入套装规则仅支持单一事件来源。");
  if (binding.pending || !portableSourceKey(source)) throw new Error("请先配置并保存本机事件来源。");
  if (source.kind === "web_url" && !/^https?:\/\/[^\s]+$/i.test(source.url)) throw new Error("请填写有效的网页地址。");
  if (binding.needsInput && source.kind === "micro_tool" && !Object.keys(source.toolInput ?? {}).length) throw new Error("请重新填写小工具输入参数。");
  if (binding.needsProject && !input.projectId && !("projectId" in target && target.projectId)) throw new Error("请先选择关联空间。");
  if (binding.needsAgent && (target.kind === "create_matter" || target.kind === "wake_or_create_matter") && !target.ownerAgentId) throw new Error("请先选择负责伙伴。");
  if (target.kind === "run_micro_tool" && !target.toolId) throw new Error("请选择要运行的小工具。");
}

export function bindingFields(predicates: SignalFieldPredicate[], templates: StagedActionTemplate[]) {
  return [...new Set([...predicates.map(p => p.field), ...templates.flatMap(t => Object.keys(t.paramsTemplate.fields ?? {}))])].filter(validField);
}
export function remapBindingField(from: string, to: string, predicates: SignalFieldPredicate[], templates: StagedActionTemplate[]) {
  if (!validField(to)) throw new Error("字段名称无效。");
  return {
    predicates: predicates.map(p => p.field === from ? {...p, field: to} : p),
    templates: templates.map(t => {
      const fields = t.paramsTemplate.fields;
      if (!validFields(fields) || !Object.hasOwn(fields, from)) return t;
      if (from !== to && Object.hasOwn(fields, to)) throw new Error("两个回写字段不能映射到同一列。");
      return {...t, title:t.title.replaceAll(from, to), paramsTemplate: {...t.paramsTemplate, fields: Object.fromEntries(
        Object.entries(fields).map(([k,v]) => [k === from ? to : k, v]))}};
    }),
  };
}
