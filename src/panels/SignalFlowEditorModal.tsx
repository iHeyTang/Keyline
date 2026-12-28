import { bindingFields, checkPortableBinding, remapBindingField } from "../../packages/agent/portable-flows.ts";
import { useProviderUis } from "../plugins/provider-ui";
import { automationSource, automationSources } from "../plugins/automation.ts";
import { AutomationFields, type AutomationFieldsProps } from "../plugins/automation-fields";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { formatSignalSourceKindLabel, formatSignalTriggerRoleLabel } from "./automation-view-model";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  CapsuleSelect,
  Modal,
  SegmentedCapsule,
  Switch,
} from "../../packages/ui/index.js";
import type { AutomationDraft } from "../../packages/agent/automation-draft.ts";
import { KEYLINE_RUNTIME_ID } from "../../packages/agent/runtime-catalog.ts";
import {
  normalizeReasoningEffort,
  type AgentProfile,
  type MatterSummary,
  type PlatformEndpoint,
  type ReasoningEffortLevel,
  type RuntimeProviderRecord,
  type SignalDedupMode,
  SignalEffectWriteMode,
  SignalFieldOp,
  SignalFieldPredicate,
  SignalFlowDryRunResult,
  SignalFlowRule,
  SignalFlowRuleInput,
  SignalSourceConfig,
  SignalSourceKind,
  SignalTargetConfig,
  SignalTriggerBinding,
  SignalTriggerBindingInput,
  SignalTriggerRole,
  StagedActionTemplate,
  TaskProject,
  ToolRegistryRecord,
} from "../../packages/agent/protocol.ts";
import { mergeTriggerEdit, triggerProject } from "../shared/trigger-editor";
import { isIssueSource, isTaskTarget, issueAccount, issueDraft, issuePolicy, issueRepository, issueSite, prepareIssueFlow, prepareIssueMaintenanceSource } from "./issue-delivery.ts";
import { IssueDeliveryFields, IssueDeliveryReview, IssueDeliveryStatus, useIssueDelivery, useIssueMaintenanceScope, type DeliveryReview } from "./IssueDelivery";
import { useImeCompositionGuard } from "../shared/useImeGuard";
import { RuntimeSelectionPicker } from "./ComposerRuntimePicker";
import { isExternalRuntimeProvider } from "./runtime-provider-picker";
import { tr as i18nTr, useI18n } from "../shared/i18n";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

function errorMessageText(err: unknown): string {
  if (typeof err === "string" && err.trim()) return err.trim();
  if (
    err
    && typeof err === "object"
    && "message" in err
    && typeof (err as { message?: unknown }).message === "string"
    && (err as { message: string }).message.trim()
  ) {
    return (err as { message: string }).message.trim();
  }
  return i18nTr("操作失败，请稍后重试。", "Operation failed. Please try again later.");
}

export interface SignalFlowEditorModalProps {
  open: boolean;
  initialMode?: "ai" | "manual";
  initialFlow?: SignalFlowRule | SignalFlowRuleInput | null;
  orgId?: string | null;
  defaultProjectId?: string;
  activeChannelId?: string;
  projects: readonly TaskProject[];
  agents: readonly AgentProfile[];
  endpoints: readonly PlatformEndpoint[];
  providers?: readonly RuntimeProviderRecord[];
  tools?: readonly ToolRegistryRecord[];
  onClose: () => void;
  onSaved: (saved?: SignalFlowRule) => Promise<void> | void;
  onAutomationApplied?: (result: { kind: "schedule" | "watcher" | "signal_flow"; title: string }) => Promise<void> | void;
  onFineTuneExternalDraft?: (draft: AutomationDraft) => void;
  onSwitchToSchedule?: () => void;
  onSetupSource?: (page: "plugins" | "connectors") => void;
  onOpenRuntimeSettings?: () => void;
  onOpenMatter?: (matterId: string) => void;
}

function getAiInspirationPills(t: typeof i18nTr): string[] {
  return [
    t(
      "盯住表格里状态为待排查的缺陷，自动排查修复并把 PR 和状态更新存草稿等我确认",
      "Watch our table for bugs marked Pending Investigation, auto-investigate and fix them, and stage the PR and status update as drafts for my review",
    ),
    t(
      "工作日早上 9:00 汇总昨日重要进展",
      "Summarize yesterday's key updates every weekday at 9:00 AM",
    ),
    ...automationSources.flatMap(source => source.inspiration ? [source.inspiration()] : []),
  ];
}

function getSourceOptions(t: typeof i18nTr): Array<{ value: SignalSourceKind; label: string }> {
  return [
    ...automationSources.map(source => ({ value: source.kind, label: source.label() })),
    { value: "connector_event", label: t("外部渠道消息（实时）", "External Channel Messages (Real-time)") },
    { value: "web_url", label: t("网页内容变更", "Webpage Content Changes") },
    { value: "folder", label: t("本地文件夹", "Local Folder") },
    { value: "micro_tool", label: t("小工具轮询", "Micro-Tool Polling") },
    { value: "webhook", label: t("Webhook 回调", "Webhook Callback") },
  ];
}

function getFieldOps(t: typeof i18nTr): Array<{ value: SignalFieldOp; label: string }> {
  return [
    { value: "eq", label: t("等于", "Equals") },
    { value: "neq", label: t("不等于", "Does not equal") },
    { value: "contains", label: t("包含", "Contains") },
    { value: "not_contains", label: t("不包含", "Does not contain") },
    { value: "in", label: t("属于（逗号分隔）", "In (comma-separated)") },
    { value: "not_in", label: t("不属于（逗号分隔）", "Not in (comma-separated)") },
    { value: "gt", label: t("大于", "Greater than") },
    { value: "lt", label: t("小于", "Less than") },
    { value: "not_empty", label: t("非空", "Is not empty") },
    { value: "empty", label: t("为空", "Is empty") },
    { value: "regex", label: t("正则匹配", "Matches regex") },
  ];
}

function getDedupOptions(t: typeof i18nTr): Array<{ value: SignalDedupMode; label: string }> {
  return [
    { value: "on_change_update_linked", label: t("内容更新时续接原任务（推荐）", "Resume existing task on update (Recommended)") },
    { value: "once_per_entity", label: t("每条记录仅触发一次", "Trigger once per record") },
    { value: "on_change_new", label: t("每次更新都新建任务", "Create a new task on every update") },
    { value: "always", label: t("不去重（每次命中都触发）", "No deduplication (trigger on every match)") },
  ];
}

function getTargetModeOptions(t: typeof i18nTr): Array<{ value: Exclude<SignalTargetConfig["kind"], "execute_action">; label: string }> {
  return [
    { value: "wake_or_create_matter", label: t("智能体任务（同来源自动续接，推荐）", "Agent Task (auto-resume same source, Recommended)") },
    { value: "create_matter", label: t("智能体任务（每次新建独立任务）", "Agent Task (create new task each time)") },
    { value: "run_micro_tool", label: t("仅运行 0-Token 小工具", "Run 0-Token Micro-Tool only") },
    { value: "write_knowledge", label: t("写入项目 Wiki / 长期记忆", "Write to Project Wiki / Long-term Memory") },
  ];
}

function isRuleWithId(flow?: SignalFlowRule | SignalFlowRuleInput | null): flow is SignalFlowRule {
  return Boolean(flow && "id" in flow && typeof flow.id === "string" && flow.id.trim().length > 0);
}

function buildPartnerSetupPrompt(userIntent: string): string {
  return i18nTr(
    [
      "请帮主人配置并验证一条自动化规则。",
      "",
      "【主人的需求】",
      "{intent}",
      "",
      "【配置步骤与原则】",
      "1. 按「触发器（何时触发）+ 任务（触发后做什么）」的灵活方式设计，任务说明保持自然清晰，不要套用僵硬流程。",
      "2. 如涉及外部数据，请先使用已授权的插件工具核对字段和样例；若需要自定义三方接口采集，可用 `keyline_save_micro_tool` 沉淀一个 0-Token 小工具。",
      "3. 用 `signal_flow_dry_run` 试跑真实样本，核对筛选条件是否准确、会不会误触历史记录；如果有不明确的链接、字段或权限，直接在对话里向主人确认。",
      "4. 确认无误后调用 `signal_flow_upsert`（或 `schedule_upsert` / `watcher_upsert`）落盘启用；对外写操作默认开启「先存草稿等主人收尾（stage_for_review）」，并在回复中简明汇报触发条件、任务说明与试跑结果。",
    ].join("\n"),
    [
      "Please help configure and verify an automation rule.",
      "",
      "[Requirements]",
      "{intent}",
      "",
      "[Setup Steps & Guidelines]",
      "1. Design it flexibly as Trigger (when to fire) + Task (what to do), keeping the task instructions natural and clear without rigid boilerplate.",
      "2. For external data, use authorized plugin tools to inspect fields and sample records; if custom third-party polling is needed, use `keyline_save_micro_tool` to save a 0-Token Micro-Tool.",
      "3. Run `signal_flow_dry_run` against real samples to verify filter accuracy and avoid triggering historical records; if any links, fields, or permissions are unclear, ask the user directly in the chat.",
      "4. Once verified, call `signal_flow_upsert` (or `schedule_upsert` / `watcher_upsert`) to save and enable it; default external write operations to draft staging for review (`stage_for_review`), and briefly summarize the trigger, task instructions, and dry-run results in your reply.",
    ].join("\n"),
    { intent: userIntent.trim() },
  );
}

const MAX_EXTRA_TRIGGERS = 5;

interface ExtraTriggerDraft {
  id: string;
  role: SignalTriggerRole;
  label?: string;
  sourceKind: SignalSourceKind;
  pluginSource?: SignalSourceConfig;
  connectorEndpointId: string;
  connectorChatId: string;
  includeNonMention: boolean;
  sourceToolId: string;
  webUrl: string;
  folderPath: string;
  webhookSlug: string;
  webhookSecret: string;
  pollIntervalSec: number;
  seedExisting: boolean;
}

function createExtraTriggerDraftFromBinding(
  binding: SignalTriggerBinding | SignalTriggerBindingInput,
  index: number,
  fallbackToolId: string,
): ExtraTriggerDraft {
  const src = binding.source;
  const base: ExtraTriggerDraft = {
    id: binding.id?.trim() || `strg_${Date.now().toString(36)}_${index}`,
    role: binding.role === "primary" ? "primary" : "fallback",
    ...(binding.label?.trim() ? { label: binding.label.trim() } : {}),
    sourceKind: src.kind,
    pluginSource: src,
    connectorEndpointId: "",
    connectorChatId: "",
    includeNonMention: true,
    sourceToolId: fallbackToolId,
    webUrl: "",
    folderPath: "",
    webhookSlug: `hook-${Date.now().toString(36).slice(-5)}-${index + 1}`,
    webhookSecret: "",
    pollIntervalSec: 300,
    seedExisting: true,
  };
  if (src.kind === "connector_event") {
    base.connectorEndpointId = src.endpointId || "";
    base.connectorChatId = src.externalChatId || "";
    base.includeNonMention = src.includeNonMention !== false;
  } else if (src.kind === "micro_tool") {
    base.sourceToolId = src.toolId || fallbackToolId;
    base.pollIntervalSec = src.pollIntervalSec ?? 300;
    base.seedExisting = src.seedExisting !== false;
  } else if (src.kind === "web_url") {
    base.webUrl = src.url || "";
    base.pollIntervalSec = src.pollIntervalSec ?? 300;
    base.seedExisting = src.seedExisting !== false;
  } else if (src.kind === "folder") {
    base.folderPath = src.folderPath || "";
    base.seedExisting = src.seedExisting !== false;
  } else if (src.kind === "webhook") {
    base.webhookSlug = src.pathSlug || "";
    base.webhookSecret = src.secretToken || "";
  } else {
    base.pollIntervalSec = ("pollIntervalSec" in src && src.pollIntervalSec) || 300;
    base.seedExisting = !("seedExisting" in src) || src.seedExisting !== false;
  }
  return base;
}

function buildExtraTriggerSource(
  draft: ExtraTriggerDraft,
  endpoints: readonly PlatformEndpoint[],
  tr: typeof i18nTr,
): SignalSourceConfig {
  const editor = automationSource(draft.sourceKind);
  if (editor) {
    return editor.build(draft.pluginSource, draft.pollIntervalSec, draft.seedExisting, endpoints);
  }
  if (draft.sourceKind === "connector_event") {
    const ep = endpoints.find((e) => e.id === draft.connectorEndpointId);
    return {
      kind: "connector_event",
      ...(draft.connectorEndpointId ? { endpointId: draft.connectorEndpointId } : {}),
      ...(ep ? { platform: ep.platform } : {}),
      ...(draft.connectorChatId.trim() ? { externalChatId: draft.connectorChatId.trim() } : {}),
      includeNonMention: draft.includeNonMention,
      ignoreLocalBots: true,
    };
  }
  if (draft.sourceKind === "micro_tool") {
    return {
      kind: "micro_tool",
      toolId: draft.sourceToolId,
      pollIntervalSec: Math.max(30, draft.pollIntervalSec),
      seedExisting: draft.seedExisting,
    };
  }
  if (draft.sourceKind === "web_url") {
    return {
      kind: "web_url",
      url: draft.webUrl.trim(),
      extractMode: draft.pluginSource?.kind === "web_url" && draft.pluginSource.extractMode
        ? draft.pluginSource.extractMode
        : "text",
      pollIntervalSec: Math.max(60, draft.pollIntervalSec),
      seedExisting: draft.seedExisting,
    };
  }
  if (draft.sourceKind === "folder") {
    return {
      kind: "folder",
      folderPath: draft.folderPath.trim(),
      seedExisting: draft.seedExisting,
    };
  }
  if (draft.sourceKind === "webhook") {
    return {
      kind: "webhook",
      pathSlug: draft.webhookSlug.trim() || `hook-${Date.now().toString(36).slice(-5)}`,
      ...(draft.webhookSecret.trim() ? { secretToken: draft.webhookSecret.trim() } : {}),
    };
  }
  throw new Error(tr("请先安装并启用该自动化来源的插件。", "Enable the plugin for this source first."));
}

function deriveManualFlowTitle(
  explicitTitle: string,
  sourceKind: SignalSourceKind,
  taskPrompt: string,
  extraHint?: string,
): string {
  const clean = explicitTitle.trim();
  if (clean) return clean;
  if (extraHint?.trim()) return i18nTr("{hint} · 自动处理", "{hint} · Auto-handle", { hint: extraHint.trim() });
  const firstLine = taskPrompt.trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (firstLine) return firstLine.slice(0, 32);
  const srcLabel = getSourceOptions(i18nTr).find((s) => s.value === sourceKind)?.label ?? i18nTr("自动触发", "Auto Trigger");
  return i18nTr("{srcLabel}自动任务", "{srcLabel} Automation", { srcLabel });
}

export function SignalFlowEditorModal({
  open,
  initialMode = "ai",
  initialFlow,
  orgId = null,
  defaultProjectId,
  activeChannelId,
  projects,
  agents,
  endpoints,
  providers = [],
  tools = [],
  onClose,
  onSaved,
  onAutomationApplied,
  onFineTuneExternalDraft,
  onSwitchToSchedule,
  onSetupSource,
  onOpenRuntimeSettings,
  onOpenMatter,
}: SignalFlowEditorModalProps) {
  const { tr, isEn } = useI18n();
  const providerEntries = useProviderUis();
  const aiInspirationPills = useMemo(() => getAiInspirationPills(tr), [tr,providerEntries]);
  const sourceOptions = useMemo(() => getSourceOptions(tr), [tr,providerEntries]);
  const fieldOps = useMemo(() => getFieldOps(tr), [tr]);
  const dedupOptions = useMemo(() => getDedupOptions(tr), [tr]);
  const targetModeOptions = useMemo(() => getTargetModeOptions(tr), [tr]);
  const isEditingExisting = isRuleWithId(initialFlow);
  const binding = initialFlow?.filter?.packBinding;
  const [localToolInput, setLocalToolInput] = useState("");
  const [inspectedFields, setInspectedFields] = useState<string[]>([]);
  const [checkedKeys, setCheckedKeys] = useState({ source: "", preview: "" });
  const [mode, setMode] = useState<"ai" | "manual">(isEditingExisting ? "manual" : initialMode);

  // ---- AI one-sentence creation state ----
  const [nlPrompt, setNlPrompt] = useState("");
  const [nlDraft, setNlDraft] = useState<AutomationDraft | null>(null);
  const [nlEditedTitle, setNlEditedTitle] = useState("");
  const [nlDrafting, setNlDrafting] = useState(false);
  const [nlApplying, setNlApplying] = useState(false);
  const [nlDelegating, setNlDelegating] = useState(false);
  const [nlDryRunning, setNlDryRunning] = useState(false);
  const [nlDryRunResult, setNlDryRunResult] = useState<SignalFlowDryRunResult | null>(null);
  const [nlError, setNlError] = useState<string | null>(null);
  const nlTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const ime = useImeCompositionGuard();

  // ---- Manual Trigger + Task state ----
  const [title, setTitle] = useState("");
  const [projectId, setProjectId] = useState(defaultProjectId ?? "");
  const [runtimeProviderId, setRuntimeProviderId] = useState("");
  const [runtimeModel, setRuntimeModel] = useState("");
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffortLevel | "">("");
  const [sourceKind, setSourceKind] = useState<SignalSourceKind>("web_url");

  // Source-specific fields
  const [pluginSource, setPluginSource] = useState<SignalSourceConfig>();
  const sourceEditor = automationSource(sourceKind);

  const [connectorEndpointId, setConnectorEndpointId] = useState("");
  const [connectorChatId, setConnectorChatId] = useState("");
  const [includeNonMention, setIncludeNonMention] = useState(true);

  const [sourceToolId, setSourceToolId] = useState("");
  const [webUrl, setWebUrl] = useState("");
  const [folderPath, setFolderPath] = useState("");
  const [pickingFolder, setPickingFolder] = useState(false);
  const folderRequest = useRef(0);
  const previewRequest = useRef(0);
  const [webhookSlug, setWebhookSlug] = useState("");
  const [webhookSecret, setWebhookSecret] = useState("");

  const [pollIntervalSec, setPollIntervalSec] = useState(180);
  const [seedExisting, setSeedExisting] = useState(true);
  const [primaryTriggerId, setPrimaryTriggerId] = useState("primary");
  const [extraTriggers, setExtraTriggers] = useState<ExtraTriggerDraft[]>([]);

  // Filter
  const [fieldPredicates, setFieldPredicates] = useState<SignalFieldPredicate[]>([]);
  const [textPattern, setTextPattern] = useState("");
  const [excludePattern, setExcludePattern] = useState("");
  const [aiTriageEnabled, setAiTriageEnabled] = useState(false);
  const [aiTriageInstruction, setAiTriageInstruction] = useState("");

  // Governor
  const [dedupMode, setDedupMode] = useState<SignalDedupMode>("on_change_update_linked");
  const [maxConcurrentActive, setMaxConcurrentActive] = useState(2);
  const [dailyDispatchLimit, setDailyDispatchLimit] = useState(30);
  const [batchWindowSec, setBatchWindowSec] = useState(0);

  // Task / Target
  const [targetKind, setTargetKind] = useState<SignalTargetConfig["kind"]>("wake_or_create_matter");
  const [ownerAgentId, setOwnerAgentId] = useState("");
  const [promptTemplate, setPromptTemplate] = useState("");
  const [targetToolId, setTargetToolId] = useState("");
  const [wikiDest, setWikiDest] = useState<"project_wiki" | "memory">("project_wiki");
  const [wikiPath, setWikiPath] = useState("notes/signal-digest.md");
  const [preservedExecuteTarget, setPreservedExecuteTarget] = useState<Extract<SignalTargetConfig, { kind: "execute_action" }> | null>(null);

  // Write policy
  const [writeMode, setWriteMode] = useState<SignalEffectWriteMode>("stage_for_review");
  const [stagedTemplates, setStagedTemplates] = useState<StagedActionTemplate[]>([]);

  // UI state
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dryRunning, setDryRunning] = useState(false);
  const [dryRunResult, setDryRunResult] = useState<SignalFlowDryRunResult | null>(null);
  const [manualError, setManualError] = useState<string | null>(null);

  const [manualBase, setManualBase] = useState<SignalFlowRuleInput>();
  const localEditor = isTauri() && !!orgId && !binding;
  const existingDeliveryFlow = localEditor && isEditingExisting && isIssueSource(initialFlow.source.kind)
    ? initialFlow.id : undefined;
  const delivery = useIssueDelivery(open, existingDeliveryFlow, orgId);
  const showDelivery = localEditor && !delivery.legacy && isIssueSource(sourceKind) && isTaskTarget(targetKind);
  const localProcessing = showDelivery && delivery.enabled;
  const canConfigureMultiTriggers = !binding && !localProcessing && !delivery.inspection?.policy && preservedExecuteTarget?.actionType !== "plugin_action";
  const storedSource = initialFlow?.source;
  const storedEndpoint = storedSource && "endpointId" in storedSource ?
    endpoints.find(endpoint => endpoint.id === storedSource.endpointId) : undefined;
  const [review, setReview] = useState<DeliveryReview | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);

  const activeAgents = useMemo(() => agents.filter((a) => !a.archived), [agents]);
  const activeProjects = useMemo(() => projects.filter((p) => !p.archived), [projects]);
  const enabledMicroTools = useMemo(
    () => tools.filter((t) => t.enabled && t.sourceKind !== "builtin"),
    [tools],
  );

  const hydrateManualFromFlow = (flow: SignalFlowRule | SignalFlowRuleInput) => {
    setManualBase(flow);
    setTitle(flow.title || "");
    const targetProject = "projectId" in flow.target ? flow.target.projectId : undefined;
    setProjectId(isRuleWithId(flow) ? triggerProject(flow) : flow.projectId ?? targetProject ?? (flow.filter?.packBinding ? "" : defaultProjectId ?? ""));
    setRuntimeProviderId(flow.runtimeProviderId ?? "");
    setRuntimeModel(typeof flow.runtimeOverride?.model === "string" ? flow.runtimeOverride.model.trim() : "");
    setReasoningEffort(normalizeReasoningEffort(flow.runtimeOverride?.reasoningEffort) ?? "");
    // This modal is reused across rules. Start unrelated controls empty so a
    // source change cannot pick up the last rule's channel, webhook or tool.
    setConnectorEndpointId("");
    setConnectorChatId("");
    setIncludeNonMention(true);
    setSourceToolId("");
    setWebUrl("");
    setFolderPath("");
    setWebhookSlug("");
    setWebhookSecret("");
    setPollIntervalSec(180);
    setSeedExisting(true);
    setOwnerAgentId("");
    setTargetToolId("");
    setWikiDest("project_wiki");
    setWikiPath("notes/signal-digest.md");
    setLocalToolInput(flow.source.kind === "micro_tool" && flow.source.toolInput
      ? JSON.stringify(flow.source.toolInput, null, 2) : "");
    setCheckedKeys({source:"", preview:""});
    setInspectedFields([]);
    setSourceKind(flow.source.kind);
    setPluginSource(flow.source);
    setPrimaryTriggerId(flow.triggers?.[0]?.id?.trim() || "primary");
    setExtraTriggers(
      Array.isArray(flow.triggers) && flow.triggers.length > 1
        ? flow.triggers.slice(1).map((t, idx) => createExtraTriggerDraftFromBinding(t, idx, enabledMicroTools[0]?.id ?? ""))
        : [],
    );
    setDryRunResult(null);
    setManualError(null);

    const src = flow.source;
    if (automationSource(src.kind) || isIssueSource(src.kind)) {
      setPollIntervalSec(("pollIntervalSec" in src && src.pollIntervalSec) || 180);
      setSeedExisting(!("seedExisting" in src) || src.seedExisting !== false);
    } else if (src.kind === "connector_event") {
      setConnectorEndpointId(src.endpointId || "");
      setConnectorChatId(src.externalChatId || "");
      setIncludeNonMention(src.includeNonMention !== false);
    } else if (src.kind === "micro_tool") {
      setSourceToolId(src.toolId || "");
      setPollIntervalSec(src.pollIntervalSec ?? 180);
      setSeedExisting(src.seedExisting !== false);
    } else if (src.kind === "web_url") {
      setWebUrl(src.url || "");
      setSeedExisting(src.seedExisting !== false);
      setPollIntervalSec(src.pollIntervalSec ?? 300);
    } else if (src.kind === "folder") {
      setFolderPath(src.folderPath || "");
      setSeedExisting(src.seedExisting !== false);
    } else if (src.kind === "webhook") {
      setWebhookSlug(src.pathSlug || "");
      setWebhookSecret(src.secretToken || "");
    }

    setFieldPredicates(flow.filter?.fieldPredicates ? [...flow.filter.fieldPredicates] : []);
    setTextPattern(flow.filter?.textPattern || "");
    setExcludePattern(flow.filter?.excludePattern || "");
    setAiTriageEnabled(Boolean(flow.filter?.aiTriageEnabled));
    setAiTriageInstruction(flow.filter?.aiTriageInstruction || "");

    setDedupMode(flow.governor?.dedupMode ?? "on_change_update_linked");
    setMaxConcurrentActive(flow.governor?.maxConcurrentActive ?? 2);
    setDailyDispatchLimit(flow.governor?.dailyDispatchLimit ?? 30);
    setBatchWindowSec(flow.governor?.batchWindowSec ?? 0);

    const tgt = flow.target;
    setTargetKind(tgt.kind);
    if (tgt.kind === "wake_or_create_matter" || tgt.kind === "create_matter") {
      setOwnerAgentId(tgt.ownerAgentId || "");
      setPromptTemplate(tgt.promptTemplate || "");
      setPreservedExecuteTarget(null);
    } else if (tgt.kind === "run_micro_tool") {
      setTargetToolId(tgt.toolId || "");
      setPromptTemplate("");
      setPreservedExecuteTarget(null);
    } else if (tgt.kind === "write_knowledge") {
      setWikiDest(tgt.destination);
      setWikiPath(tgt.wikiPath || "notes/signal-digest.md");
      setPromptTemplate(tgt.promptTemplate || "");
      setPreservedExecuteTarget(null);
    } else if (tgt.kind === "execute_action") {
      setPreservedExecuteTarget(tgt);
      setPromptTemplate("");
    }

    setWriteMode(flow.effectPolicy?.defaultWriteMode ?? "stage_for_review");
    setStagedTemplates(flow.effectPolicy?.stagedActionTemplates ? [...flow.effectPolicy.stagedActionTemplates] : []);
    setShowAdvanced(
      Boolean(
        flow.filter?.packBinding?.needsAgent || flow.filter?.packBinding?.needsProject
        || flow.filter?.textPattern
        || flow.filter?.excludePattern
        || flow.filter?.aiTriageEnabled
        || tgt.kind === "run_micro_tool"
        || tgt.kind === "write_knowledge",
      ),
    );
  };

  useEffect(() => {
    if (!open) return;
    setNlPrompt("");
    setNlDraft(null);
    setNlEditedTitle("");
    setNlDryRunResult(null);
    setNlError(null);
    setDryRunResult(null);
    setManualError(null);

    setReview(null);
    setAcknowledged(false);
    setManualBase(undefined);

    if (initialFlow) {
      setMode("manual");
      hydrateManualFromFlow(initialFlow);
      return;
    }

    setMode(initialMode);
    setLocalToolInput("");
    setCheckedKeys({ source:"", preview:"" });
    setInspectedFields([]);
    setTitle("");
    setProjectId(defaultProjectId ?? "");
    setRuntimeProviderId("");
    setRuntimeModel("");
    setReasoningEffort("");
    setSourceKind("web_url");
    setPluginSource(undefined);
    setConnectorEndpointId("");
    setConnectorChatId("");
    setIncludeNonMention(true);
    setSourceToolId(enabledMicroTools[0]?.id ?? "");
    setWebUrl("");
    setFolderPath("");
    setWebhookSlug(`hook-${Date.now().toString(36).slice(-5)}`);
    setWebhookSecret("");
    setPollIntervalSec(180);
    setSeedExisting(true);
    setPrimaryTriggerId("primary");
    setExtraTriggers([]);
    setFieldPredicates([]);
    setTextPattern("");
    setExcludePattern("");
    setAiTriageEnabled(false);
    setAiTriageInstruction("");
    setDedupMode("on_change_update_linked");
    setMaxConcurrentActive(2);
    setDailyDispatchLimit(30);
    setBatchWindowSec(0);
    setTargetKind("wake_or_create_matter");
    setOwnerAgentId("");
    setPromptTemplate("");
    setTargetToolId(enabledMicroTools[0]?.id ?? "");
    setWikiDest("project_wiki");
    setWikiPath("notes/signal-digest.md");
    setPreservedExecuteTarget(null);
    setWriteMode("stage_for_review");
    setStagedTemplates([]);
    setShowAdvanced(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialFlow, initialMode, defaultProjectId, orgId]);

  const buildManualInput = (): SignalFlowRuleInput => {
    let source: SignalSourceConfig;
    if (sourceEditor) {
      source = sourceEditor.build(pluginSource, pollIntervalSec, seedExisting, endpoints);
    } else if (sourceKind === "connector_event") {
      const ep = endpoints.find((e) => e.id === connectorEndpointId);
      source = {
        kind: "connector_event",
        ...(connectorEndpointId ? { endpointId: connectorEndpointId } : {}),
        ...(ep ? { platform: ep.platform } : {}),
        ...(connectorChatId.trim() ? { externalChatId: connectorChatId.trim() } : {}),
        includeNonMention,
        ignoreLocalBots: true,
      };
    } else if (sourceKind === "micro_tool") {
      let toolInput: Record<string, unknown> | undefined;
      if (binding && localToolInput.trim()) {
        try {
          toolInput = JSON.parse(localToolInput);
          if (!toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) throw new Error();
        } catch {
          throw new Error(tr("小工具输入应为 JSON 对象。", "Enter a JSON object for the tool input."));
        }
      }
      source = {
        ...(toolInput ? {toolInput} : {}),
        kind: "micro_tool",
        toolId: sourceToolId,
        pollIntervalSec: Math.max(30, pollIntervalSec),
        seedExisting,
      };
    } else if (sourceKind === "web_url") {
      source = {
        kind: "web_url",
        url: webUrl.trim(),
        extractMode: binding && initialFlow?.source.kind === "web_url" ? initialFlow.source.extractMode : "text",
        ...(binding ? {seedExisting} : {}),
        pollIntervalSec: Math.max(60, pollIntervalSec),
      };
    } else if (sourceKind === "folder") {
      source = {
        kind: "folder",
        ...(binding && initialFlow?.source.kind === "folder"
          ? { extensions: initialFlow.source.extensions, recursive: initialFlow.source.recursive, seedExisting } : {}),
        folderPath: folderPath.trim(),
      };
    } else if (sourceKind === "webhook") {
      source = {
        kind: "webhook",
        pathSlug: webhookSlug.trim() || (isEditingExisting && initialFlow.source.kind === "webhook"
          ? undefined : `hook-${Date.now().toString(36).slice(-5)}`),
        ...(webhookSecret.trim() ? { secretToken: webhookSecret.trim() } : {}),
      };
    } else {
      throw new Error(tr("请先安装并启用该自动化来源的插件。","Enable the plugin for this source first."));
    }

    const previousTarget = manualBase?.target;
    let target: SignalTargetConfig;
    if (targetKind === "run_micro_tool") {
      target = { kind: "run_micro_tool", toolId: targetToolId };
    } else if (targetKind === "write_knowledge") {
      target = {
        kind: "write_knowledge",
        destination: wikiDest,
        ...(projectId ? { projectId } : {}),
        ...(wikiDest === "project_wiki" && wikiPath.trim() ? { wikiPath: wikiPath.trim() } : {}),
        ...(promptTemplate.trim() ? { promptTemplate: promptTemplate.trim() } : {}),
        stageForReview: writeMode === "stage_for_review",
      };
    } else if (targetKind === "execute_action" && preservedExecuteTarget) {
      target = preservedExecuteTarget;
    } else {
      const task = previousTarget?.kind === "create_matter" || previousTarget?.kind === "wake_or_create_matter"
        ? previousTarget : undefined;
      target = {
        ...task,
        kind: targetKind === "create_matter" ? "create_matter" : "wake_or_create_matter",
        projectId: projectId || undefined,
        ownerAgentId: (ownerAgentId || activeAgents[0]?.id) || undefined,
        promptTemplate: promptTemplate.trim() || undefined,
      };
      if (target.kind === "create_matter" && "wakeInstructionTemplate" in target) delete target.wakeInstructionTemplate;
    }

    const cleanPreds = fieldPredicates.filter((p) => p.field.trim().length > 0);
    const effectiveTitle = deriveManualFlowTitle(
      title,
      sourceKind,
      promptTemplate,
      sourceEditor?.titleHint(source),
    );

    const builtExtras: SignalTriggerBindingInput[] = canConfigureMultiTriggers && extraTriggers.length > 0
      ? extraTriggers.map((draft) => ({
          id: draft.id,
          role: draft.role,
          ...(draft.label ? { label: draft.label } : {}),
          source: buildExtraTriggerSource(draft, endpoints, tr),
        }))
      : [];

    const input: SignalFlowRuleInput = {
      ...(isEditingExisting ? { id: initialFlow.id } : {}),
      title: effectiveTitle,
      description: manualBase?.description,
      ...(projectId ? { projectId } : {}),
      enabled: isEditingExisting ? initialFlow.enabled : true,
      source,
      ...(builtExtras.length > 0
        ? {
            triggers: [
              { id: primaryTriggerId || "primary", role: "primary", source },
              ...builtExtras,
            ],
          }
        : {}),
      filter: {
        ...(binding ? {packBinding: {...binding, pending: false}} : {}),
        filterToolId: manualBase?.filter?.filterToolId,
        ...(cleanPreds.length > 0 ? { fieldPredicates: cleanPreds } : {}),
        ...(textPattern.trim() ? { textPattern: textPattern.trim() } : {}),
        ...(excludePattern.trim() ? { excludePattern: excludePattern.trim() } : {}),
        ...(aiTriageEnabled ? { aiTriageEnabled: true } : {}),
        ...(aiTriageEnabled && aiTriageInstruction.trim() ? { aiTriageInstruction: aiTriageInstruction.trim() } : {}),
      },
      governor: {
        dedupMode,
        maxConcurrentActive: Math.max(1, maxConcurrentActive),
        maxDispatchPerRun: manualBase?.governor?.maxDispatchPerRun ?? 5,
        dailyDispatchLimit: Math.max(1, dailyDispatchLimit),
        cooldownSec: manualBase?.governor?.cooldownSec ?? 0,
        batchWindowSec: Math.max(0, batchWindowSec),
      },
      target,
      effectPolicy: {
        defaultWriteMode: writeMode,
        autoNotifyOnStage: manualBase?.effectPolicy?.autoNotifyOnStage,
        ...(stagedTemplates.length > 0 ? { stagedActionTemplates: stagedTemplates } : {}),
      },
      runtimeProviderId: runtimeProviderId.trim() || null,
      runtimeOverride: (runtimeModel.trim() || reasoningEffort)
        ? {
            ...(runtimeModel.trim() ? { model: runtimeModel.trim() } : {}),
            ...(reasoningEffort ? { reasoningEffort } : {}),
          }
        : null,
    };
    // Explicit Issue approval uses its own constrained preview and save.
    // Reapplying hidden routing or write grants here would defeat that scope.
    if (localProcessing) return prepareIssueFlow(input);
    return isEditingExisting ? mergeTriggerEdit(initialFlow,input,{
      pollIntervalSec, seedExisting, providerSource:pluginSource,
      providerFields:sourceEditor && [sourceEditor.spec.input,...(sourceEditor.spec.advanced ?? []).map(field=>field.key)],
    }) : input;
  };

  // ---- AI handlers ----
  const handleNlGenerate = async (overrideText?: string) => {
    const text = (overrideText ?? nlPrompt).trim();
    if (!text || nlDrafting || nlApplying || nlDelegating) return;
    if (overrideText !== undefined) setNlPrompt(overrideText);
    setNlDrafting(true);
    setNlError(null);
    setNlDryRunResult(null);
    try {
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";
      const result = await workspaceRpc<AutomationDraft>("automation_draft_from_text", {
        prompt: text,
        ...(defaultProjectId ? { projectId: defaultProjectId } : {}),
        timeZone,
      });
      setNlDraft(result);
      setNlEditedTitle(result.title);
    } catch (err) {
      setNlError(errorMessageText(err));
    } finally {
      setNlDrafting(false);
    }
  };

  const handleNlApply = async () => {
    if (!nlDraft || nlApplying) return;
    const src = nlDraft.signalFlow?.source;
    if (src && !sourceOptions.some(option=>option.value===src.kind)) return setNlError(tr("请先启用此来源的插件。","Enable the source plugin first."));
    const pluginError = src && automationSource(src.kind)?.validate(src, endpoints);
    if (pluginError) return setNlError(pluginError);
    const finalTitle = nlEditedTitle.trim() || nlDraft.title;
    const effective: AutomationDraft = { ...nlDraft, title: finalTitle };
    setNlApplying(true);
    setNlError(null);
    try {
      await workspaceRpc("automation_apply_draft", {
        draft: effective,
        ...(defaultProjectId ? { projectId: defaultProjectId } : {}),
        ...(activeChannelId ? { channelId: activeChannelId } : {}),
      });
      await Promise.resolve(onAutomationApplied?.({ kind: effective.kind, title: effective.title }));
      await Promise.resolve(onSaved());
      onClose();
    } catch (err) {
      setNlError(errorMessageText(err));
    } finally {
      setNlApplying(false);
    }
  };

  const handleNlDryRun = async () => {
    if (!nlDraft || nlDraft.kind !== "signal_flow" || !nlDraft.signalFlow || nlDryRunning) return;
    setNlDryRunning(true);
    setNlError(null);
    setNlDryRunResult(null);
    try {
      const res = await workspaceRpc<SignalFlowDryRunResult>("signal_flow_dry_run", {
        flow: { ...nlDraft.signalFlow, title: nlEditedTitle.trim() || nlDraft.title },
        limit: 4,
      });
      setNlDryRunResult(res);
      if (!res.ok && res.error) setNlError(res.error);
    } catch (err) {
      setNlError(errorMessageText(err));
    } finally {
      setNlDryRunning(false);
    }
  };

  const handleNlFineTune = () => {
    if (!nlDraft) return;
    const finalTitle = nlEditedTitle.trim() || nlDraft.title;
    if (nlDraft.kind === "signal_flow" && nlDraft.signalFlow) {
      delivery.setEnabled(false);
      delivery.setDraft(issueDraft());
      hydrateManualFromFlow({ ...nlDraft.signalFlow, title: finalTitle });
      setMode("manual");
      return;
    }
    onClose();
    onFineTuneExternalDraft?.({ ...nlDraft, title: finalTitle });
  };

  const handleDelegateToPartner = async () => {
    const intent = nlPrompt.trim();
    if (!intent || nlDelegating) return;
    setNlDelegating(true);
    setNlError(null);
    try {
      const created = await workspaceRpc<MatterSummary>("matter_create", {
        ...(orgId ? { orgId } : {}),
        ...(defaultProjectId ? { projectId: defaultProjectId } : {}),
        requestId: crypto.randomUUID(),
        title: tr(
          "配置自动化：{name}",
          "Configure Automation: {name}",
          { name: intent.replace(/https?:\/\/\S+/g, "").trim().slice(0, 26) || tr("新规则", "New Rule") },
        ),
        autoTitle: false,
        text: buildPartnerSetupPrompt(intent),
      });
      await Promise.resolve(onSaved());
      onClose();
      if (created?.task?.id) {
        onOpenMatter?.(created.task.id);
      }
    } catch (err) {
      setNlError(errorMessageText(err));
    } finally {
      setNlDelegating(false);
    }
  };

  // Retain sampled column names while remapping, but invalidate counts as soon as the rule changes.
  const selectedEndpoint = sourceEditor?.active(pluginSource, endpoints);
  const repo = sourceEditor && !sourceEditor.validate(pluginSource) ? issueRepository(pluginSource) : undefined;
  const {scope: maintenanceScope, pending: maintenancePending} = useIssueMaintenanceScope(
    open && mode === "manual" && localProcessing && delivery.draft.autoPr && !review,
    orgId, selectedEndpoint?.id, repo,
  );
  const checkingMaintenance = maintenancePending && !!delivery.draft.maintenance;
  const sourceKey = JSON.stringify([sourceKind, pluginSource, selectedEndpoint?.id, folderPath, webUrl, sourceToolId, extraTriggers]);
  const previewKey = JSON.stringify([sourceKey, localProcessing, seedExisting, fieldPredicates, textPattern, excludePattern, stagedTemplates,
    projectId, ownerAgentId, targetKind, targetToolId, dedupMode, promptTemplate, aiTriageEnabled, aiTriageInstruction,
    pollIntervalSec, maxConcurrentActive, dailyDispatchLimit, batchWindowSec, writeMode, wikiDest, wikiPath]);
  const sampleFields = inspectedFields.length ? inspectedFields
    : checkedKeys.source === sourceKey ? dryRunResult?.schemaHints?.fields ?? [] : [];
  const mappedFields = binding && sourceEditor?.spec.inspect ? bindingFields(fieldPredicates, stagedTemplates) : [];
  const currentPreview = checkedKeys.preview === previewKey;
  const missingFields = inspectedFields.length ? mappedFields.filter(field => !inspectedFields.includes(field)) : [];
  const sourceAvailable = sourceOptions.some(option => option.value === sourceKind);
  const setupPage = !sourceAvailable ? "plugins" : (sourceEditor && !sourceEditor.available(endpoints).length ? "connectors" : null);
  const unavailable = !!(binding && setupPage);
  const errorRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (manualError) errorRef.current?.scrollIntoView({ block: "nearest" });
  }, [manualError]);
  useEffect(() => {
    setPickingFolder(false);
    setDryRunning(false);
    return () => { folderRequest.current++; previewRequest.current++; };
  }, [open, initialFlow, sourceKind]);
  useEffect(() => { setManualError(null); }, [previewKey]);
  const pickFolder = async () => {
    if (pickingFolder) return;
    const id = ++folderRequest.current;
    setPickingFolder(true);
    setManualError(null);
    try {
      const next = await invoke<string | null>("agent_pick_directory", {
        title: tr("选择要监听的本地文件夹", "Choose a local folder to watch"),
      });
      if (id === folderRequest.current && next?.trim()) setFolderPath(next.trim());
    } catch (err) {
      if (id === folderRequest.current) setManualError(errorMessageText(err));
    } finally {
      if (id === folderRequest.current) setPickingFolder(false);
    }
  };
  const pickExtraFolder = async (extraId: string) => {
    if (pickingFolder) return;
    const id = ++folderRequest.current;
    setPickingFolder(true);
    setManualError(null);
    try {
      const next = await invoke<string | null>("agent_pick_directory", {
        title: tr("选择要监听的本地文件夹", "Choose a local folder to watch"),
      });
      if (id === folderRequest.current && next?.trim()) {
        setExtraTriggers((prev) => prev.map((item) => (
          item.id === extraId ? { ...item, folderPath: next.trim() } : item
        )));
      }
    } catch (err) {
      if (id === folderRequest.current) setManualError(errorMessageText(err));
    } finally {
      if (id === folderRequest.current) setPickingFolder(false);
    }
  };
  const handleAddExtraTrigger = () => {
    if (!canConfigureMultiTriggers || extraTriggers.length >= MAX_EXTRA_TRIGGERS) return;
    const isPrimaryPush = sourceKind === "connector_event" || sourceKind === "webhook";
    const defaultKind: SignalSourceKind = isPrimaryPush
      ? (enabledMicroTools.length > 0 ? "micro_tool" : "web_url")
      : "webhook";
    const nextIdx = extraTriggers.length + 1;
    setExtraTriggers((prev) => [
      ...prev,
      {
        id: `strg_${Date.now().toString(36)}_${nextIdx}`,
        role: "fallback",
        sourceKind: defaultKind,
        connectorEndpointId: "",
        connectorChatId: "",
        includeNonMention: true,
        sourceToolId: enabledMicroTools[0]?.id ?? "",
        webUrl: "",
        folderPath: "",
        webhookSlug: `hook-${Date.now().toString(36).slice(-5)}-${nextIdx}`,
        webhookSecret: "",
        pollIntervalSec: 300,
        seedExisting: true,
      },
    ]);
    setDryRunResult(null);
    setManualError(null);
  };
  const updateExtraTrigger = (extraId: string, patch: Partial<ExtraTriggerDraft>) => {
    setExtraTriggers((prev) => prev.map((item) => (item.id === extraId ? { ...item, ...patch } : item)));
    setDryRunResult(null);
    setManualError(null);
  };
  const removeExtraTrigger = (extraId: string) => {
    setExtraTriggers((prev) => prev.filter((item) => item.id !== extraId));
    setDryRunResult(null);
    setManualError(null);
  };
  const applyMapping = (field: string, to: string) => {
    if (field === to.trim()) return;
    try {
      const result = remapBindingField(field, to.trim(), fieldPredicates, stagedTemplates);
      setFieldPredicates(result.predicates);
      setStagedTemplates(result.templates);
      setManualError(null);
    } catch (err) {
      setManualError(errorMessageText(err));
    }
  };

  // ---- Manual handlers ----
  const sourceError = () => {
    if (sourceKind === "folder" && !folderPath.trim()) return tr("请选择本机文件夹或输入绝对路径。", "Choose a local folder or enter its absolute path.");
    if (sourceKind === "web_url" && !/^https?:\/\/[^\s]+$/i.test(webUrl.trim())) return tr("请输入以 http 或 https 开头的完整网址。", "Enter a full http or https URL.");
    if (missingFields.length) return tr("请先选择与「{fields}」对应的本机列。", "Map these fields to local columns first: {fields}", {fields: missingFields.join(", ")});
    const primaryPluginErr = sourceEditor?.validate(pluginSource, endpoints);
    if (primaryPluginErr) return primaryPluginErr;
    if (canConfigureMultiTriggers && extraTriggers.length > 0) {
      for (let i = 0; i < extraTriggers.length; i += 1) {
        const extra = extraTriggers[i]!;
        const prefix = tr("第 {n} 路补充触发源：", "Trigger #{n}: ", { n: i + 2 });
        if (extra.sourceKind === "folder" && !extra.folderPath.trim()) {
          return `${prefix}${tr("请选择本机文件夹或输入绝对路径。", "Choose a local folder or enter its absolute path.")}`;
        }
        if (extra.sourceKind === "web_url" && !/^https?:\/\/[^\s]+$/i.test(extra.webUrl.trim())) {
          return `${prefix}${tr("请输入以 http 或 https 开头的完整网址。", "Enter a full http or https URL.")}`;
        }
        if (extra.sourceKind === "micro_tool" && !extra.sourceToolId) {
          return `${prefix}${tr("请选择用于拉取数据的小工具。", "Select a Micro-Tool to fetch data.")}`;
        }
        const extraEditor = automationSource(extra.sourceKind);
        const extraPluginErr = extraEditor?.validate(extra.pluginSource, endpoints);
        if (extraPluginErr) return `${prefix}${extraPluginErr}`;
      }
    }
    return undefined;
  };

  const handleManualDryRun = async () => {
    if (dryRunning || saving || unavailable || pickingFolder) return;
    const problem = sourceError();
    if (problem) return setManualError(problem);
    const request = ++previewRequest.current;
    setDryRunning(true);
    setManualError(null);
    setDryRunResult(null);
    try {
      const input = buildManualInput();
      const res = await workspaceRpc<SignalFlowDryRunResult>("signal_flow_dry_run", {
        flow: input,
        limit: 5,
      });
      if (request !== previewRequest.current) return;
      setCheckedKeys({source:sourceKey, preview:previewKey});
      setDryRunResult(res);
      if (!res.ok) setManualError(res.error || tr("未能读取来源，请核对配置后重试。","Could not read the source. Check its settings and retry."));
    } catch (err) {
      if (request === previewRequest.current) setManualError(errorMessageText(err));
    } finally {
      if (request === previewRequest.current) setDryRunning(false);
    }
  };

  const handleManualSave = async () => {
    if (dryRunning || saving || unavailable || pickingFolder || delivery.blocked || delivery.busy || checkingMaintenance) return;
    const problem = sourceError();
    if (!localProcessing && delivery.inspection?.policy && initialFlow && (!sourceEditor || problem) && isIssueSource(sourceKind)) {
      // A missing connection or plugin must not prevent revocation. Keep the saved rule intact.
      const {id, title, description, enabled, projectId, source, filter, governor, target, effectPolicy} = initialFlow;
      setReview({flow:{id, title, description, enabled, projectId, source, filter, governor, target, effectPolicy},
        policy:null, account:"", partner:"", project:"", revokeOnly:true});
      setManualError(null);
      return;
    }
    if (problem) return setManualError(problem);
    if (sourceKind === "micro_tool" && !sourceToolId) {
      setManualError(tr("请选择一个用于拉取数据的小工具。", "Please select a Micro-Tool to fetch data."));
      return;
    }
    if (targetKind === "run_micro_tool" && !targetToolId) {
      setManualError(tr("请在「更多设置」中选择要执行的小工具。", "Please select a Micro-Tool to run under More Settings."));
      return;
    }
    setSaving(true);
    setManualError(null);
    try {
      let input = buildManualInput();
      if (binding) {
        checkPortableBinding(input);
        if ((sourceKind === "micro_tool" && !selectedSourceTool) || (targetKind === "run_micro_tool" && !selectedTargetTool)) {
          throw new Error(tr("请先启用或选择本机可用的小工具。", "Enable or select an available local tool first."));
        }
        if (binding.pending && canManualDryRun && (!dryRunResult?.ok || !currentPreview)) {
          throw new Error(tr("请用当前配置完成一次只读预检。", "Run a read-only preview with the current settings first."));
        }
      }
      if (localProcessing || delivery.inspection?.policy) {
        if (localProcessing && (!selectedAgent || !selectedProject || !selectedEndpoint)) {
          throw new Error(tr("请选择有效的账号和本机空间。", "Select an active account and local Space."));
        }
        const policy = localProcessing ? issuePolicy(delivery.draft, maintenanceScope) : null;
        if (policy?.maintenance) {
          if (selectedAgent?.runtimeProviderId !== KEYLINE_RUNTIME_ID) {
            throw new Error(tr("常驻维护需要使用 Keyline 内置 AI，请在「设置 → 我的伙伴」切换引擎。", "Continuous maintenance requires built-in Keyline AI. Switch engines in Settings → My Partner."));
          }
          input = { ...input, source: prepareIssueMaintenanceSource(input.source, maintenanceScope) };
        }
        if (localProcessing && !selectedProject?.defaultCwd) {
          throw new Error(policy?.maintenance
            ? tr("请先在空间设置中配置本机默认目录。", "Set a local default folder in Space settings first.")
            : tr("请先在空间设置中将默认目录绑定到本机 Git 仓库。", "Point the Space's default folder to your local Git repository first."));
        }
        setAcknowledged(false);
        setReview({
          flow: input, policy,
          maintenanceScope: policy?.maintenance ? maintenanceScope ?? undefined : undefined,
          account: selectedEndpoint ? issueAccount(selectedEndpoint) : "", partner: selectedAgent?.name ?? "",
          project: selectedProject?.name ?? "", directory: selectedProject?.defaultCwd,
          maintenanceRevoked: !!(policy && !policy.maintenance && delivery.inspection?.policy?.maintenance),
        });
        return;
      }
      const saved = await workspaceRpc<SignalFlowRule>("signal_flow_upsert", {
        flow: input, orgId, ...(isEditingExisting ? { editingBase: initialFlow } : {}),
      });
      await Promise.resolve(onSaved(saved));
      onClose();
    } catch (err) {
      setManualError(errorMessageText(err));
    } finally {
      setSaving(false);
    }
  };

  const confirmDelivery = async () => {
    if (!review || saving || (review.policy && !acknowledged)) return;
    setSaving(true);
    setManualError(null);
    try {
      const saved = await workspaceRpc<SignalFlowRule>("signal_flow_delivery_save", {
        flow: review.flow, policy: review.policy, orgId,
        ...(review.maintenanceScope ? {maintenanceRevision: review.maintenanceScope.revision} : {}),
        ...(isEditingExisting ? { editingBase: initialFlow } : {}),
      });
      await Promise.resolve(onSaved(saved));
      onClose();
    } catch (err) {
      setManualError(errorMessageText(err));
    } finally {
      setSaving(false);
    }
  };

  const primaryPullable = !(binding && sourceKind === "micro_tool")
    && sourceOptions.some((option) => option.value === sourceKind)
    && sourceKind !== "connector_event"
    && sourceKind !== "webhook";
  const extraPullable = canConfigureMultiTriggers && extraTriggers.some(
    (extra) => sourceOptions.some((option) => option.value === extra.sourceKind)
      && extra.sourceKind !== "connector_event"
      && extra.sourceKind !== "webhook",
  );
  const canManualDryRun = primaryPullable || extraPullable;
  const needsPreview = binding?.pending && canManualDryRun && (!dryRunResult?.ok || !currentPreview);
  const canNlDryRun = Boolean(
    nlDraft?.kind === "signal_flow"
    && nlDraft.signalFlow
    && sourceOptions.some(option => option.value === nlDraft.signalFlow?.source.kind)
    && nlDraft.signalFlow.source.kind !== "connector_event"
    && nlDraft.signalFlow.source.kind !== "webhook"
    && !automationSource(nlDraft.signalFlow.source.kind)?.validate(nlDraft.signalFlow.source, endpoints),
  );

  const selectedSourceLabel = sourceOptions.find((s) => s.value === sourceKind)?.label ?? formatSignalSourceKindLabel(sourceKind);
  const selectedAgent = activeAgents.find((a) => a.id === ownerAgentId) ?? activeAgents[0];
  const selectedProject = activeProjects.find((p) => p.id === projectId);
  const fieldProps: AutomationFieldsProps = {
    source: pluginSource, setSource: source => { setInspectedFields([]); setPluginSource(source); }, endpoints, setManualError,
    onInspectedFields: setInspectedFields,
    suggestTitle: hint => setTitle(prev => prev.trim() ? prev :
      tr("{title} · 自动处理", "{title} · Auto-handle", { title: hint })),
    addFilter: field => setFieldPredicates(prev => [...prev, { field, op: "eq", value: "" }]),
  };
  const selectedConnectorEndpoint = endpoints.find((ep) => ep.id === connectorEndpointId);
  const selectedSourceTool = enabledMicroTools.find((t) => t.id === sourceToolId);
  const selectedTargetTool = enabledMicroTools.find((t) => t.id === targetToolId);
  const effectiveDedup = localProcessing ? "once_per_entity" : dedupMode;
  const selectedDedupLabel = dedupOptions.find((d) => d.value === effectiveDedup)?.label ?? dedupOptions[0]!.label;
  const selectedTargetModeLabel = targetModeOptions.find((t) => t.value === targetKind)?.label
    ?? (targetKind === "execute_action" ? tr("直接执行/暂存外部动作", "Execute / Stage External Action") : targetModeOptions[0]!.label);

  const advancedCount = [
    Boolean(projectId),
    Boolean(textPattern.trim() || excludePattern.trim()),
    pollIntervalSec !== 180 || maxConcurrentActive !== 2 || dailyDispatchLimit !== 30 || dedupMode !== "on_change_update_linked",
    !seedExisting,
    aiTriageEnabled,
    targetKind !== "wake_or_create_matter",
    sourceEditor?.hasAdvanced(pluginSource),
  ].filter(Boolean).length;

  const nlTaskPreview = useMemo(() => {
    if (!nlDraft) return "";
    if (nlDraft.kind === "schedule") return nlDraft.schedule?.text || nlDraft.summary;
    if (nlDraft.kind === "watcher") return nlDraft.watcher?.promptTemplate || nlDraft.summary;
    const tgt = nlDraft.signalFlow?.target;
    if (tgt && ("promptTemplate" in tgt) && tgt.promptTemplate?.trim()) {
      return tgt.promptTemplate.trim();
    }
    return nlDraft.summary;
  }, [nlDraft]);

  const preview = dryRunResult && currentPreview && dryRunResult.ok ? (
    <div className="pp-auto-dryrun-box">
      {binding && seedExisting && !(isEditingExisting && initialFlow.seeded) && <div>
        {tr("首次开启只记录现有数据，随后按规则触发。", "The first poll saves a baseline. Future events will trigger the rule.")}
      </div>}
      <div className="pp-auto-dryrun-summary" role="status">
        {binding ? (
          <>{tr("读取 {total} 条，命中 {matched} 条。预计触发 {count} 条。未建任务或回写。", "Read {total}, matched {matched}. Would trigger {count}. No tasks or writes.", {
            total: dryRunResult.totalFetched, matched: dryRunResult.matchedCount, count: dryRunResult.wouldDispatchCount,
          })}</>
        ) : isEn ? (
          <>
            Dry run: fetched <strong>{dryRunResult.totalFetched}</strong> · matched <strong>{dryRunResult.matchedCount}</strong> · would trigger <strong>{dryRunResult.wouldDispatchCount}</strong> (no tasks created)
          </>
        ) : (
          <>
            试跑结果：读取 <strong>{dryRunResult.totalFetched}</strong> 条 · 命中 <strong>{dryRunResult.matchedCount}</strong> 条 · 将触发 <strong>{dryRunResult.wouldDispatchCount}</strong> 条（未建任务）
          </>
        )}
      </div>
      {binding && !dryRunResult.totalFetched && <div>{tr("暂未读到符合来源范围的数据。可添加一条样本再预检，也可先保存。", "No items found in this source. Add a sample and preview again, or save now.")}</div>}
      {dryRunResult.samples.length > 0 && (
        <div className="pp-auto-dryrun-samples">
          {dryRunResult.samples.map((s, idx) => (
            <div key={idx} className="pp-auto-dryrun-item">
              <div className="pp-auto-dryrun-item-head">
                <span className="pp-auto-dryrun-item-title">
                  {extraTriggers.length > 0 && s.signal.triggerRole && (
                    <span className="pp-auto-trigger-role-tag" style={{ marginInlineEnd: 6 }}>
                      {formatSignalTriggerRoleLabel(s.signal.triggerRole)} · {formatSignalSourceKindLabel(s.signal.sourceKind)}
                    </span>
                  )}
                  {s.signal.title || s.signal.entityKey}
                </span>
                <span
                  className="pp-auto-dryrun-item-status"
                  data-matched={(s.matched && (s.dedupAction === "new" || s.dedupAction === "update_linked")) || undefined}
                >
                  {s.matched && (s.dedupAction === "new" || s.dedupAction === "update_linked")
                    ? tr("将触发（{target}）", "Will trigger ({target})", { target: s.resolvedTargetPreview || tr("任务", "Task") })
                    : (s.skipReason || tr("跳过", "Skipped"))}
                </span>
              </div>
              {s.signal.summary && (
                <div className="pp-auto-dryrun-item-sub">{s.signal.summary.slice(0, 140)}</div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  ) : null;

  const modalTitle = binding?.pending ? tr("配置自动化", "Set up automation") : isEditingExisting ? tr("编辑自动化", "Edit Automation") : tr("新建自动化", "New Automation");

  const footerActions = mode === "ai" ? (
    nlDraft ? (
      <div className="pp-org-modal-footer pp-auto-modal-footer-split">
        <div className="pp-auto-modal-footer-group">
          <button
            type="button"
            className="pp-org-ghost-btn"
            disabled={nlApplying || nlDryRunning}
            onClick={handleNlFineTune}
          >
            {tr("转手工微调", "Fine-Tune Manually")}
          </button>
          {canNlDryRun && (
            <button
              type="button"
              className="pp-org-ghost-btn"
              disabled={nlApplying || nlDryRunning}
              onClick={() => { void handleNlDryRun(); }}
            >
              {nlDryRunning ? tr("试跑中…", "Testing…") : tr("试跑看看", "Dry Run")}
            </button>
          )}
        </div>
        <div className="pp-auto-modal-footer-group">
          <button
            type="button"
            className="pp-org-ghost-btn"
            disabled={nlApplying}
            onClick={() => {
              setNlDraft(null);
              setNlDryRunResult(null);
              setNlError(null);
              requestAnimationFrame(() => nlTextareaRef.current?.focus());
            }}
          >
            {tr("重新描述", "Describe Again")}
          </button>
          <button
            type="button"
            className="pp-onboard-primary-btn pp-org-save-btn"
            disabled={nlApplying}
            onClick={() => { void handleNlApply(); }}
          >
            {nlApplying ? tr("启用中…", "Enabling…") : tr("确认启用", "Enable Automation")}
          </button>
        </div>
      </div>
    ) : (
      <div className="pp-org-modal-footer pp-auto-modal-footer-split">
        <button
          type="button"
          className="pp-org-ghost-btn"
          disabled={!nlPrompt.trim() || nlDrafting || nlDelegating}
          title={tr("创建一个任务，让伙伴先探查外部数据并帮你对话式配好规则", "Create a Task so your Partner can inspect external data and configure this rule with you interactively")}
          onClick={() => { void handleDelegateToPartner(); }}
        >
          {nlDelegating ? tr("派发中…", "Dispatching…") : tr("交给伙伴对话配置", "Configure with Partner")}
        </button>
        <div className="pp-auto-modal-footer-group">
          <button
            type="button"
            className="pp-org-ghost-btn"
            disabled={nlDrafting || nlDelegating}
            onClick={onClose}
          >
            {tr("取消", "Cancel")}
          </button>
          <button
            type="button"
            className="pp-onboard-primary-btn pp-org-save-btn"
            disabled={!nlPrompt.trim() || nlDrafting || nlDelegating}
            onClick={() => { void handleNlGenerate(); }}
          >
            {nlDrafting ? tr("生成中…", "Generating…") : tr("生成配置", "Generate Config")}
          </button>
        </div>
      </div>
    )
  ) : (
    <div className="pp-org-modal-footer pp-auto-modal-footer-split">
      <div>
        {canManualDryRun && (!binding?.pending || (dryRunResult?.ok && currentPreview)) && (
          <button
            type="button"
            className="pp-org-ghost-btn"
            disabled={saving || dryRunning}
            onClick={() => { void handleManualDryRun(); }}
          >
            {dryRunning ? tr("试跑中…", "Testing…") : binding ? tr("只读预检", "Read-only preview") : tr("试跑看看", "Dry Run")}
          </button>
        )}
      </div>
      <div className="pp-auto-modal-footer-group">
        <button
          type="button"
          className="pp-org-ghost-btn"
          disabled={saving}
          onClick={onClose}
        >
          {tr("取消", "Cancel")}
        </button>
        <button
          type="button"
          className="pp-onboard-primary-btn pp-org-save-btn"
          disabled={saving || dryRunning || pickingFolder || delivery.blocked || delivery.busy || checkingMaintenance}
          onClick={() => { void (needsPreview ? handleManualDryRun() : handleManualSave()); }}
        >
          {needsPreview ? (dryRunning ? tr("预检中…", "Previewing…") : tr("只读预检", "Read-only preview")) :
            saving ? tr("保存中…", "Saving…") : binding?.pending ? tr("保存并保持暂停", "Save paused") :
            localProcessing ? tr("预览授权", "Review permissions") :
            delivery.inspection?.policy ? tr("预览撤销", "Review revocation") :
            isEditingExisting ? tr("保存", "Save") : tr("创建", "Create")}
        </button>
      </div>
    </div>
  );

  if (open && review) {
    const {policy} = review;
    const back = () => {
      if (saving) return;
      setReview(null);
      setManualError(null);
      setAcknowledged(false);
    };
    return <Modal open className="pp-org-modal pp-auto-form-modal pp-auto-unified-modal"
      title={policy?.maintenance ? tr("确认仓库维护授权", "Authorize repository maintenance")
        : policy ? tr("确认本机自动处理授权", "Authorize automatic processing") : tr("撤销本机授权", "Revoke local permission")}
      onCancel={back}
      actions={<div className="pp-org-modal-footer">
        <button type="button" className="pp-org-ghost-btn" disabled={saving} onClick={back}>
          {tr("返回修改", "Back to edit")}
        </button>
        <button type="button" className="pp-onboard-primary-btn pp-org-save-btn"
          disabled={saving || (!!policy && !acknowledged)} onClick={() => void confirmDelivery()}>
          {saving ? tr("保存中…", "Saving…") : policy
            ? tr("确认授权并保存", "Authorize and save") : tr("撤销授权并保存", "Revoke and save")}
        </button>
      </div>}>
      <IssueDeliveryReview review={review} checked={acknowledged} onChange={setAcknowledged}
        onResume={isEditingExisting && !initialFlow.enabled ? enabled => {
          setAcknowledged(false);
          setReview({...review, flow:{...review.flow, enabled}});
        } : undefined} />
      {manualError && <div ref={errorRef} className="pp-auto-inline-error" role="alert">{manualError}</div>}
    </Modal>;
  }

  const externalProviders = providers.filter(isExternalRuntimeProvider);
  const noProject = localProcessing ? tr("请选择空间", "Select Space") : tr("不关联空间", "None");
  const assignmentFields = (
    <>
      <div className="pp-onboard-field">
        <label className="pp-onboard-label" htmlFor="auto-adv-project">
          {tr("关联空间", "Linked Space")}
          {!localProcessing && <span className="pp-onboard-optional">{tr("选填", "Optional")}</span>}
        </label>
        <CapsuleSelect
          id="auto-adv-project"
          className="pp-onboard-select"
          variant="compact"
          selectedLabel={selectedProject ? selectedProject.name : noProject}
          value={projectId}
          onChange={(e) => setProjectId(e.target.value)}
        >
          <option value="">{noProject}</option>
          {activeProjects.map((p) => (
            <option key={p.id} value={p.id}>{p.name}</option>
          ))}
        </CapsuleSelect>
      </div>
      {externalProviders.length > 0 && isTaskTarget(targetKind) && (
        <div className="pp-onboard-field">
          <div className="pp-space-runtime-header">
            <label className="pp-onboard-label">
              {tr("执行引擎与基模", "Runtime & Model")}
              <span className="pp-onboard-optional">{tr("选填 · 留空跟随关联空间或全局主力", "Optional · Follows linked Space or global default")}</span>
            </label>
          </div>
          <RuntimeSelectionPicker
            providers={externalProviders}
            space={selectedProject ?? null}
            partner={activeAgents[0] ?? null}
            variant="field"
            popoverPlacement="down"
            scopeLabel={tr("此规则", "this rule")}
            value={{
              runtimeProviderId: runtimeProviderId || null,
              runtimeModel: runtimeModel || null,
              reasoningEffort: reasoningEffort || null,
            }}
            onChange={(next) => {
              setRuntimeProviderId(next.runtimeProviderId ?? "");
              setRuntimeModel(next.runtimeModel ?? "");
              setReasoningEffort(next.reasoningEffort ?? "");
            }}
            onResetToDefault={() => {
              setRuntimeProviderId("");
              setRuntimeModel("");
              setReasoningEffort("");
            }}
            onOpenRuntimeSettings={onOpenRuntimeSettings ? () => {
              onClose();
              onOpenRuntimeSettings();
            } : undefined}
          />
        </div>
      )}
    </>
  );

  if (open && unavailable && setupPage) {
    const plugin = setupPage === "plugins";
    return (
      <Modal open className="pp-org-modal pp-auto-form-modal"
        title={title || selectedSourceLabel}
        onCancel={onClose}
        actions={<div className="pp-org-modal-footer">
          <Button variant="glass" onClick={onClose}>{tr("稍后配置", "Set up later")}</Button>
          {onSetupSource && <Button variant="filled" onClick={() => { onClose(); onSetupSource(setupPage); }}>
            {plugin ? tr("去管理插件", "Manage plugins") : tr("去配置连接", "Set up connection")}
          </Button>}
        </div>}>
        <div className="pp-org-modal-form">
          <div>{plugin
            ? tr("请在设置的插件管理中安装或启用「{name}」所需插件。", "Install or enable the provider for {name} in plugin settings.", {name:selectedSourceLabel})
            : tr("请先添加或启用一个「{name}」账号，才能读取本机表格字段。", "Add or enable a {name} connection to read its fields.", {name:sourceEditor?.name() || selectedSourceLabel})}</div>
          <div className="pp-auto-readonly-note">{tr("设置后回到「自动化」打开这条规则，再绑定自己的来源。", "After setup, return to this rule under Automations and bind your source.")}</div>
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      open={open}
      className="pp-org-modal pp-auto-form-modal pp-auto-unified-modal"
      title={modalTitle}
      onCancel={onClose}
      actions={footerActions}
    >
      {!isEditingExisting && (
        <div className="pp-auto-mode-bar">
          <SegmentedCapsule aria-label={tr("创建方式", "Creation mode")}>
            <Button
              variant="capsule"
              aria-pressed={mode === "ai"}
              onClick={() => setMode("ai")}
            >
              {tr("一句话新建", "Quick Create")}
            </Button>
            <Button
              variant="capsule"
              aria-pressed={mode === "manual"}
              onClick={() => setMode("manual")}
            >
              {tr("手工配置", "Manual Setup")}
            </Button>
          </SegmentedCapsule>
          <span className="pp-auto-mode-note">
            {mode === "ai"
              ? tr("自然描述即可，或交给伙伴对话配置", "Describe in plain language, or configure with your Partner")
              : tr("按触发器 + 任务手工微调", "Fine-tune Trigger + Task manually")}
          </span>
        </div>
      )}

      {mode === "ai" ? (
        <div className="pp-org-modal-form">
          <div className="pp-onboard-field">
            <label className="pp-onboard-label" htmlFor="auto-nl-prompt">
              {tr("想让伙伴自动帮你做什么？", "What would you like your Partner to automate?")}
            </label>
            <textarea
              ref={nlTextareaRef}
              id="auto-nl-prompt"
              autoFocus
              rows={4}
              className="pp-onboard-textarea pp-auto-ai-textarea"
              disabled={nlDrafting || nlApplying || nlDelegating}
              value={nlPrompt}
              placeholder={tr(
                "直接写触发时机和想做的事，可粘贴表格链接、定时时间、仓库或群名…\n例如：盯住表格 里状态为「待排查」的记录，自动排查并修复，提 PR 和回写表格先存草稿等我确认",
                "Describe when to trigger and what to do—paste a table URL, schedule, repo, or group name…\nExample: Watch table for records marked \"Pending Investigation\", fix them automatically, and stage the PR and table update as drafts for my review",
              )}
              onChange={(e) => {
                setNlPrompt(e.target.value);
                if (nlError) setNlError(null);
              }}
              onCompositionStart={ime.onCompositionStart}
              onCompositionEnd={ime.onCompositionEnd}
              onBlur={ime.onBlur}
              onKeyDown={(e) => {
                if (ime.shouldIgnoreKeyDown(e)) return;
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  void handleNlGenerate();
                }
              }}
            />
          </div>

          {!nlPrompt.trim() && !nlDraft && (
            <div className="pp-auto-ai-pills" role="group" aria-label={tr("常见示例", "Examples")}>
              {aiInspirationPills.map((pill) => (
                <button
                  key={pill}
                  type="button"
                  className="pp-nl-auto-pill"
                  onClick={() => setNlPrompt(pill)}
                >
                  {pill}
                </button>
              ))}
            </div>
          )}

          {!nlDraft && (
            <p className="pp-auto-ai-hint">
              {tr(
                "简单规则点「生成配置」即可预览启用；涉及复杂三方表头、多步脚本或需要边聊边配时，直接点左下角「交给伙伴对话配置」。",
                "Click \"Generate Config\" to preview and enable simple rules. For complex schemas, multi-step scripts, or guided setup, click \"Configure with Partner\" below.",
              )}
            </p>
          )}

          {nlDraft && (
            <div className="pp-auto-draft-card">
              <div className="pp-auto-draft-head">
                <span className="pp-nl-auto-kind-badge" data-kind={nlDraft.kind}>
                  {nlDraft.kind === "schedule"
                    ? tr("定时执行", "Scheduled")
                    : nlDraft.kind === "watcher"
                      ? tr("文件夹监听", "Folder Watch")
                      : tr("事件触发", "Event Trigger")}
                </span>
                <input
                  type="text"
                  className="pp-onboard-input"
                  aria-label={tr("规则名称", "Rule name")}
                  value={nlEditedTitle}
                  disabled={nlApplying}
                  onChange={(e) => setNlEditedTitle(e.target.value)}
                />
              </div>

              <div className="pp-auto-draft-rows">
                <div className="pp-auto-draft-row">
                  <span className="pp-auto-draft-label">{tr("触发器", "Trigger")}</span>
                  <span className="pp-auto-draft-value">{nlDraft.triggerLabel}</span>
                </div>
                <div className="pp-auto-draft-row">
                  <span className="pp-auto-draft-label">{tr("任务", "Task")}</span>
                  <span className="pp-auto-draft-value">{nlTaskPreview}</span>
                </div>
              </div>

              <div className="pp-auto-draft-chips">
                <span className="pp-auto-draft-chip">
                  {tr("伙伴：{name}", "Partner: {name}", { name: nlDraft.targetAgentName || tr("自动指派", "Auto-assign") })}
                </span>
                {nlDraft.projectName && (
                  <span className="pp-auto-draft-chip">
                    {tr("项目：{name}", "Project: {name}", { name: nlDraft.projectName })}
                  </span>
                )}
                {nlDraft.kind === "signal_flow" && nlDraft.signalFlow?.effectPolicy?.defaultWriteMode === "stage_for_review" && (
                  <span className="pp-auto-draft-chip">{tr("写操作先存草稿确认", "Stage writes as drafts")}</span>
                )}
                {nlDraft.notifyChannelLabel && (
                  <span className="pp-auto-draft-chip">
                    {tr("推送：{label}", "Notify: {label}", { label: nlDraft.notifyChannelLabel })}
                  </span>
                )}
                <button
                  type="button"
                  className="pp-auto-inline-link"
                  style={{ marginLeft: "auto" }}
                  disabled={nlDelegating || nlApplying}
                  onClick={() => { void handleDelegateToPartner(); }}
                >
                  {nlDelegating ? tr("派发中…", "Dispatching…") : tr("交给伙伴继续完善 →", "Refine with Partner →")}
                </button>
              </div>

              {nlDraft.warnings && nlDraft.warnings.length > 0 && (
                <div className="pp-nl-auto-warnings" role="note">
                  <div className="pp-nl-auto-warning-list">
                    {nlDraft.warnings.map((w) => (
                      <span key={w}>{w}</span>
                    ))}
                  </div>
                </div>
              )}

              {nlDryRunResult && (
                <div className="pp-auto-dryrun-box">
                  <div className="pp-auto-dryrun-summary">
                    {isEn ? (
                      <>
                        Dry run: fetched <strong>{nlDryRunResult.totalFetched}</strong> · matched <strong>{nlDryRunResult.matchedCount}</strong> · would trigger <strong>{nlDryRunResult.wouldDispatchCount}</strong> (no tasks created)
                      </>
                    ) : (
                      <>
                        试跑结果：读取 <strong>{nlDryRunResult.totalFetched}</strong> 条 · 命中 <strong>{nlDryRunResult.matchedCount}</strong> 条 · 将触发 <strong>{nlDryRunResult.wouldDispatchCount}</strong> 条（未建任务）
                      </>
                    )}
                  </div>
                  {nlDryRunResult.samples.length > 0 && (
                    <div className="pp-auto-dryrun-samples">
                      {nlDryRunResult.samples.map((s, idx) => (
                        <div key={idx} className="pp-auto-dryrun-item">
                          <div className="pp-auto-dryrun-item-head">
                            <span className="pp-auto-dryrun-item-title">{s.signal.title || s.signal.entityKey}</span>
                            <span
                              className="pp-auto-dryrun-item-status"
                              data-matched={(s.matched && (s.dedupAction === "new" || s.dedupAction === "update_linked")) || undefined}
                            >
                              {s.matched && (s.dedupAction === "new" || s.dedupAction === "update_linked")
                                ? tr("将触发", "Will trigger")
                                : (s.skipReason || tr("跳过", "Skipped"))}
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {nlError && (
            <div className="pp-auto-inline-error" role="alert">{nlError}</div>
          )}
        </div>
      ) : (
        <form
          className="pp-org-modal-form"
          onSubmit={(e) => {
            e.preventDefault();
            void (needsPreview ? handleManualDryRun() : handleManualSave());
          }}
        >
          {/* 1. Name */}
          <div className="pp-onboard-field">
            <label className="pp-onboard-label" htmlFor="auto-manual-title">
              {tr("名称", "Name")}
              <span className="pp-onboard-optional">{tr("选填，留空自动生成", "Optional, auto-generated if empty")}</span>
            </label>
            <input
              id="auto-manual-title"
              type="text"
              className="pp-onboard-input"
              value={title}
              placeholder={tr("例如：缺陷自动排查", "e.g. Auto-investigate bugs")}
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>

          {/* 2. Trigger */}
          <div className="pp-onboard-field">
            <div className="pp-auto-label-row">
              <label className="pp-onboard-label" htmlFor="auto-trigger-kind">
                {binding ? selectedSourceLabel : tr("触发器", "Trigger")}
                <span className="pp-onboard-optional">{binding
                  ? tr("本机来源", "Local source") : tr("什么时候触发", "When to trigger")}</span>
              </label>
              {!isEditingExisting && onSwitchToSchedule && (
                <button
                  type="button"
                  className="pp-auto-inline-link"
                  onClick={() => {
                    onClose();
                    onSwitchToSchedule();
                  }}
                >
                  {tr("改为定时执行 →", "Switch to schedule →")}
                </button>
              )}
            </div>

            {(() => {
              const multiActive = canConfigureMultiTriggers && extraTriggers.length > 0;
              const primaryContent = (
                <>
                  {multiActive ? (
                    <div className="pp-auto-trigger-card-head pp-auto-trigger-card-head-primary">
                      <span className="pp-auto-trigger-role-tag">{tr("主触发", "Primary")}</span>
                      {!binding && (
                        <CapsuleSelect
                          id="auto-trigger-kind"
                          disabled={localProcessing}
                          className="pp-onboard-select pp-auto-trigger-head-select"
                          variant="compact"
                          selectedLabel={selectedSourceLabel}
                          value={sourceKind}
                          onChange={(e) => {
                            setSourceKind(e.target.value as SignalSourceKind);
                            setDryRunResult(null);
                            setManualError(null);
                          }}
                        >
                          {sourceOptions.map((opt) => (
                            <option key={opt.value} value={opt.value}>{opt.label}</option>
                          ))}
                        </CapsuleSelect>
                      )}
                    </div>
                  ) : (
                    !binding && <CapsuleSelect
                      id="auto-trigger-kind"
                      disabled={localProcessing}
                      className="pp-onboard-select"
                      variant="compact"
                      selectedLabel={selectedSourceLabel}
                      value={sourceKind}
                      onChange={(e) => {
                        setSourceKind(e.target.value as SignalSourceKind);
                        setDryRunResult(null);
                        setManualError(null);
                      }}
                    >
                      {sourceOptions.map((opt) => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </CapsuleSelect>
                  )}

                  {sourceEditor && <AutomationFields key={sourceKind} editor={sourceEditor} {...fieldProps} />}

                  {sourceKind === "connector_event" && (
                    <div className="pp-auto-modal-grid">
                      <CapsuleSelect
                        aria-label={tr("外部渠道连接", "External channel connection")}
                        className="pp-onboard-select"
                        variant="compact"
                        selectedLabel={selectedConnectorEndpoint
                          ? `${selectedConnectorEndpoint.platform} · ${selectedConnectorEndpoint.label}`
                          : tr("全部已连接渠道", "All connected channels")}
                        value={connectorEndpointId}
                        onChange={(e) => {
                          setConnectorEndpointId(e.target.value);
                          if (e.target.value !== connectorEndpointId) setConnectorChatId("");
                        }}
                      >
                        <option value="">{tr("全部已连接渠道", "All connected channels")}</option>
                        {endpoints.filter((ep) => ep.enabled).map((ep) => (
                          <option key={ep.id} value={ep.id}>{ep.platform} · {ep.label}</option>
                        ))}
                      </CapsuleSelect>
                      <input
                        type="text"
                        className="pp-onboard-input"
                        value={connectorChatId}
                        placeholder={tr("群 / 会话 ID（留空监听全部）", "Group / chat ID (leave empty for all)")}
                        onChange={(e) => setConnectorChatId(e.target.value)}
                      />
                    </div>
                  )}

                  {sourceKind === "web_url" && (
                    <input
                      type="url"
                      className="pp-onboard-input"
                      value={webUrl}
                      placeholder="https://example.com/status"
                      id={binding ? "auto-trigger-kind" : undefined}
                      onChange={(e) => setWebUrl(e.target.value)}
                    />
                  )}

                  {sourceKind === "folder" && (
                    <>
                      <div className="pp-auto-trigger-input-row">
                        <input
                          id={binding ? "auto-trigger-kind" : undefined}
                          type="text"
                          aria-label={tr("本地文件夹路径", "Local folder path")}
                          className="pp-onboard-input"
                          value={folderPath}
                          placeholder={tr("本地文件夹绝对路径，例如 /Users/you/Downloads", "Absolute local folder path, e.g. /Users/you/Downloads")}
                          disabled={pickingFolder}
                          onChange={(e) => setFolderPath(e.target.value)}
                        />
                        {isTauri() && <Button type="button" variant="glass" size="small" disabled={saving || pickingFolder || dryRunning}
                          onClick={() => void pickFolder()}>{tr("选择文件夹", "Choose folder")}</Button>}
                      </div>
                      {initialFlow?.source.kind === "folder" && <small className="pp-onboard-optional">
                        {initialFlow.source.extensions?.length
                          ? tr("仅监听 {extensions} 文件", "Watch {extensions} files only", { extensions: initialFlow.source.extensions.join(", ").toUpperCase() })
                          : tr("监听所有文件类型", "Watch all file types")}
                        {initialFlow.source.recursive ? tr(" · 包含子文件夹", " · Includes subfolders") : tr(" · 不含子文件夹", " · Excludes subfolders")}
                        {initialFlow.source.globPattern && " · " + initialFlow.source.globPattern}
                      </small>}
                    </>
                  )}

                  {sourceKind === "micro_tool" && (
                    enabledMicroTools.length > 0 ? (
                      <CapsuleSelect
                        aria-label={tr("数据采集小工具", "Data collection Micro-Tool")}
                        className="pp-onboard-select"
                        variant="compact"
                        selectedLabel={selectedSourceTool ? selectedSourceTool.title : tr("选择小工具", "Select Micro-Tool")}
                        value={sourceToolId}
                        onChange={(e) => {
                          setSourceToolId(e.target.value);
                          if (e.target.value !== sourceToolId) setLocalToolInput("");
                        }}
                      >
                        <option value="">{tr("选择小工具…", "Select Micro-Tool…")}</option>
                        {enabledMicroTools.map((t) => (
                          <option key={t.id} value={t.id}>{t.title}</option>
                        ))}
                      </CapsuleSelect>
                    ) : (
                      <div className="pp-auto-readonly-note">
                        {tr(
                          "当前还没有自定义小工具。可以先切换到「一句话新建」，点击「交给伙伴对话配置」让伙伴帮你写一个。",
                          "No custom Micro-Tools yet. Switch to \"Quick Create\" and click \"Configure with Partner\" to have a Partner build one for you.",
                        )}
                      </div>
                    )
                  )}

                  {sourceKind === "webhook" && (
                    <div className="pp-auto-readonly-note">
                      {isEn ? (
                        <>
                          After saving, send JSON events to the local callback URL <code>/api/webhooks/signal/{webhookSlug || "your-slug"}</code>.
                        </>
                      ) : (
                        <>
                          保存后可向本地回调地址 <code>/api/webhooks/signal/{webhookSlug || "your-slug"}</code> 推送 JSON 事件。
                        </>
                      )}
                    </div>
                  )}
                </>
              );

              if (!multiActive) return primaryContent;

              return (
                <div className="pp-auto-trigger-list">
                  <div className="pp-auto-trigger-card" data-role="primary">
                    {primaryContent}
                  </div>
                  {extraTriggers.map((extra, idx) => {
                    const extraEditor = automationSource(extra.sourceKind);
                    const extraSourceLabel = sourceOptions.find((o) => o.value === extra.sourceKind)?.label
                      ?? formatSignalSourceKindLabel(extra.sourceKind);
                    const extraConnectorEp = endpoints.find((ep) => ep.id === extra.connectorEndpointId);
                    const extraTool = enabledMicroTools.find((t) => t.id === extra.sourceToolId);
                    const extraNeedsInterval = extra.sourceKind === "web_url"
                      || extra.sourceKind === "micro_tool"
                      || Boolean(extraEditor);
                    const roleLabel = extra.role === "primary"
                      ? tr("主触发", "Primary")
                      : tr("兜底触发", "Fallback");

                    return (
                      <div key={extra.id} className="pp-auto-trigger-card" data-role={extra.role}>
                        <div className="pp-auto-trigger-card-head">
                          <CapsuleSelect
                            aria-label={tr("第 {n} 路触发角色", "Trigger #{n} role", { n: idx + 2 })}
                            className="pp-onboard-select pp-auto-trigger-role-select"
                            variant="compact"
                            selectedLabel={roleLabel}
                            value={extra.role}
                            onChange={(e) => updateExtraTrigger(extra.id, { role: e.target.value as SignalTriggerRole })}
                          >
                            <option value="fallback">{tr("兜底触发", "Fallback")}</option>
                            <option value="primary">{tr("主触发", "Primary")}</option>
                          </CapsuleSelect>
                          <CapsuleSelect
                            aria-label={tr("第 {n} 路触发源类型", "Trigger #{n} source type", { n: idx + 2 })}
                            className="pp-onboard-select pp-auto-trigger-head-select"
                            variant="compact"
                            selectedLabel={extraSourceLabel}
                            value={extra.sourceKind}
                            onChange={(e) => updateExtraTrigger(extra.id, {
                              sourceKind: e.target.value as SignalSourceKind,
                              pluginSource: undefined,
                            })}
                          >
                            {sourceOptions.map((opt) => (
                              <option key={opt.value} value={opt.value}>{opt.label}</option>
                            ))}
                          </CapsuleSelect>
                          <button
                            type="button"
                            className="pp-auto-predicate-remove"
                            aria-label={tr("移除此触发源", "Remove trigger")}
                            onClick={() => removeExtraTrigger(extra.id)}
                          >
                            ×
                          </button>
                        </div>

                        {extraEditor && (
                          <AutomationFields
                            key={`${extra.id}:${extra.sourceKind}`}
                            editor={extraEditor}
                            source={extra.pluginSource}
                            setSource={(nextSource) => updateExtraTrigger(extra.id, { pluginSource: nextSource })}
                            endpoints={endpoints}
                            setManualError={setManualError}
                            suggestTitle={() => {}}
                            addFilter={() => {}}
                          />
                        )}

                        {extra.sourceKind === "connector_event" && (
                          <div className="pp-auto-modal-grid">
                            <CapsuleSelect
                              aria-label={tr("补充外部渠道连接", "Extra channel connection")}
                              className="pp-onboard-select"
                              variant="compact"
                              selectedLabel={extraConnectorEp
                                ? `${extraConnectorEp.platform} · ${extraConnectorEp.label}`
                                : tr("全部已连接渠道", "All connected channels")}
                              value={extra.connectorEndpointId}
                              onChange={(e) => updateExtraTrigger(extra.id, {
                                connectorEndpointId: e.target.value,
                                ...(e.target.value !== extra.connectorEndpointId ? { connectorChatId: "" } : {}),
                              })}
                            >
                              <option value="">{tr("全部已连接渠道", "All connected channels")}</option>
                              {endpoints.filter((ep) => ep.enabled).map((ep) => (
                                <option key={ep.id} value={ep.id}>{ep.platform} · {ep.label}</option>
                              ))}
                            </CapsuleSelect>
                            <input
                              type="text"
                              className="pp-onboard-input"
                              value={extra.connectorChatId}
                              placeholder={tr("群 / 会话 ID（留空监听全部）", "Group / chat ID (leave empty for all)")}
                              onChange={(e) => updateExtraTrigger(extra.id, { connectorChatId: e.target.value })}
                            />
                          </div>
                        )}

                        {extra.sourceKind === "web_url" && (
                          <div className="pp-auto-trigger-interval-row">
                            <input
                              type="url"
                              className="pp-onboard-input"
                              value={extra.webUrl}
                              placeholder="https://example.com/status"
                              onChange={(e) => updateExtraTrigger(extra.id, { webUrl: e.target.value })}
                            />
                            <div className="pp-auto-trigger-interval-wrap">
                              <input
                                type="number"
                                min={60}
                                max={86400}
                                aria-label={tr("轮询间隔（秒）", "Poll interval (sec)")}
                                className="pp-onboard-input"
                                value={extra.pollIntervalSec}
                                onChange={(e) => updateExtraTrigger(extra.id, { pollIntervalSec: Math.max(60, Number(e.target.value) || 300) })}
                              />
                              <span className="pp-auto-trigger-interval-unit">{tr("秒/次", "s")}</span>
                            </div>
                          </div>
                        )}

                        {extra.sourceKind === "folder" && (
                          <div className="pp-auto-trigger-input-row">
                            <input
                              type="text"
                              aria-label={tr("补充本地文件夹路径", "Extra local folder path")}
                              className="pp-onboard-input"
                              value={extra.folderPath}
                              placeholder={tr("本地文件夹绝对路径，例如 /Users/you/Downloads", "Absolute local folder path, e.g. /Users/you/Downloads")}
                              disabled={pickingFolder}
                              onChange={(e) => updateExtraTrigger(extra.id, { folderPath: e.target.value })}
                            />
                            {isTauri() && (
                              <Button
                                type="button"
                                variant="glass"
                                size="small"
                                disabled={saving || pickingFolder || dryRunning}
                                onClick={() => void pickExtraFolder(extra.id)}
                              >
                                {tr("选择文件夹", "Choose folder")}
                              </Button>
                            )}
                          </div>
                        )}

                        {extra.sourceKind === "micro_tool" && (
                          enabledMicroTools.length > 0 ? (
                            <div className="pp-auto-trigger-interval-row">
                              <CapsuleSelect
                                aria-label={tr("补充小工具", "Extra Micro-Tool")}
                                className="pp-onboard-select"
                                variant="compact"
                                selectedLabel={extraTool ? extraTool.title : tr("选择小工具", "Select Micro-Tool")}
                                value={extra.sourceToolId}
                                onChange={(e) => updateExtraTrigger(extra.id, { sourceToolId: e.target.value })}
                              >
                                <option value="">{tr("选择小工具…", "Select Micro-Tool…")}</option>
                                {enabledMicroTools.map((t) => (
                                  <option key={t.id} value={t.id}>{t.title}</option>
                                ))}
                              </CapsuleSelect>
                              <div className="pp-auto-trigger-interval-wrap">
                                <input
                                  type="number"
                                  min={30}
                                  max={86400}
                                  aria-label={tr("轮询间隔（秒）", "Poll interval (sec)")}
                                  className="pp-onboard-input"
                                  value={extra.pollIntervalSec}
                                  onChange={(e) => updateExtraTrigger(extra.id, { pollIntervalSec: Math.max(30, Number(e.target.value) || 300) })}
                                />
                                <span className="pp-auto-trigger-interval-unit">{tr("秒/次", "s")}</span>
                              </div>
                            </div>
                          ) : (
                            <div className="pp-auto-readonly-note">
                              {tr("暂无可用自定义小工具。", "No custom Micro-Tools available yet.")}
                            </div>
                          )
                        )}

                        {extra.sourceKind === "webhook" && (
                          <>
                            <div className="pp-auto-modal-grid">
                              <input
                                type="text"
                                className="pp-onboard-input"
                                value={extra.webhookSlug}
                                placeholder={tr("回调路径标识，如 hook-ops", "Callback slug, e.g. hook-ops")}
                                onChange={(e) => updateExtraTrigger(extra.id, { webhookSlug: e.target.value })}
                              />
                              <input
                                type="text"
                                className="pp-onboard-input"
                                value={extra.webhookSecret}
                                placeholder={tr("验签密钥 X-Keyline-Secret（选填）", "X-Keyline-Secret (optional)")}
                                onChange={(e) => updateExtraTrigger(extra.id, { webhookSecret: e.target.value })}
                              />
                            </div>
                            <div className="pp-auto-readonly-note">
                              {isEn ? (
                                <>
                                  Local callback URL: <code>/api/webhooks/signal/{extra.webhookSlug || "your-slug"}</code>
                                </>
                              ) : (
                                <>
                                  本地回调地址：<code>/api/webhooks/signal/{extra.webhookSlug || "your-slug"}</code>
                                </>
                              )}
                            </div>
                          </>
                        )}

                        {extraEditor && extraNeedsInterval && (
                          <div className="pp-auto-trigger-interval-wrap">
                            <span className="pp-auto-trigger-interval-unit">{tr("检查间隔", "Interval")}</span>
                            <input
                              type="number"
                              min={30}
                              max={86400}
                              aria-label={tr("轮询间隔（秒）", "Poll interval (sec)")}
                              className="pp-onboard-input"
                              style={{ maxWidth: 100 }}
                              value={extra.pollIntervalSec}
                              onChange={(e) => updateExtraTrigger(extra.id, { pollIntervalSec: Math.max(30, Number(e.target.value) || 300) })}
                            />
                            <span className="pp-auto-trigger-interval-unit">{tr("秒", "sec")}</span>
                          </div>
                        )}
                      </div>
                    );
                  })}
                  <div className="pp-auto-trigger-dedup-hint">
                    {tr(
                      "多路触发共享筛选、去重与并发限流；相同实体（entityKey）自动跨源去重，兜底轮询只补漏不重复建任务。",
                      "All triggers share the same filter, deduplication, and concurrency limits. Matching entities (entityKey) are deduplicated across sources so fallback polls only catch missed items.",
                    )}
                  </div>
                </div>
              );
            })()}

            {binding && sourceKind === "micro_tool" && (
              <div className="pp-onboard-field">
                <label className="pp-onboard-label" htmlFor="event-local-tool-input">
                  {binding.needsInput ? tr("本机输入参数（必填）", "Local input (required)") : tr("本机输入参数（选填）", "Local input (optional)")}
                </label>
                <textarea className="pp-onboard-textarea" rows={3} id="event-local-tool-input" placeholder="{}"
                  value={localToolInput} onChange={e => setLocalToolInput(e.target.value)} />
              </div>
            )}

            {mappedFields.length > 0 && (
              <div className="pp-onboard-field">
                <div className="pp-onboard-label">{tr("字段映射 · 同步调整筛选和回写草稿", "Map fields in filters and draft updates")}</div>
                {!sampleFields.length && <small className="pp-onboard-optional">{tr("先探测表头，再选择本机对应的列。", "Inspect the header, then select the corresponding local columns.")}</small>}
                {mappedFields.map(field => {
                  const found = sampleFields.includes(field);
                  const label = tr("「{name}」对应的本机列", "Local column for {name}", {name:field});
                  return <div key={field} className="pp-auto-modal-grid">
                    <span>{field}{sampleFields.length > 0 && !found
                      ? tr("（未找到）", " (not found)") : ""}</span>
                    {sampleFields.length > 0 ? (
                      <CapsuleSelect className="pp-onboard-select" aria-label={label} variant="compact"
                        selectedLabel={found ? field : tr("选择对应列", "Select column")}
                        value={found ? field : ""}
                        onChange={e => applyMapping(field, e.target.value)}>
                        {!found && <option disabled value="">{tr("选择对应列", "Select column")}</option>}
                        {sampleFields.map(name => <option key={name} value={name}>{name}</option>)}
                      </CapsuleSelect>
                    ) : (
                      <input className="pp-onboard-input" aria-label={label} defaultValue={field}
                        onBlur={e => { if (!e.target.value.trim()) e.target.value = field; else applyMapping(field, e.target.value); }}
                        onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); e.currentTarget.blur(); } }} />
                    )}
                  </div>;
                })}
                {stagedTemplates.map((t, i) => <div key={i} className="pp-auto-readonly-note">
                  {Object.entries(t.paramsTemplate.fields ?? {}).map(([name, value]) => name + " → " + String(value)).join(" · ")}
                </div>)}
                {!!stagedTemplates.length && <button className="pp-auto-inline-link" type="button" onClick={() => setStagedTemplates([])}>
                  {tr("移除回写建议", "Remove draft updates")}
                </button>}
              </div>
            )}

            {binding && manualError && <div ref={errorRef} className="pp-auto-inline-error" role="alert">{manualError}</div>}
            {binding?.pending && !preview && !manualError && (
              <div className="pp-auto-readonly-note">
                {sourceKind === "micro_tool"
                  ? tr("请核对本机小工具和参数。预检会运行脚本，此处只保存配置。", "Review the local tool and inputs. Preview would execute code, so only setup is available.")
                  : tr("先只读预检，不建任务、不回写。保存后仍需手动开启。", "Preview without creating tasks or writing back. Enable manually after saving.")}
                {binding.needsProject && !selectedProject && tr(" 请在更多设置中选择空间。", " Choose a Space under More Settings.")}
              </div>
            )}
            {binding && !manualError && preview}
            {/* Lightweight optional field filters */}
            {fieldPredicates.length > 0 && (
              <div className="pp-auto-predicate-list">
                {fieldPredicates.map((pred, idx) => {
                  const valueless = pred.op === "empty" || pred.op === "not_empty";
                  const opLabel = fieldOps.find((o) => o.value === pred.op)?.label ?? tr("等于", "Equals");
                  return (
                    <div
                      key={idx}
                      className="pp-auto-predicate-row"
                      data-valueless={valueless || undefined}
                    >
                      <input
                        type="text"
                        className="pp-onboard-input"
                        value={pred.field}
                        placeholder={tr("字段名，如 状态", "Field name, e.g. Status")}
                        onChange={(e) => setFieldPredicates((prev) => prev.map((p, i) => (i === idx ? { ...p, field: e.target.value } : p)))}
                      />
                      <CapsuleSelect
                        aria-label={tr("筛选条件", "Filter operator")}
                        className="pp-onboard-select"
                        variant="compact"
                        selectedLabel={opLabel}
                        value={pred.op}
                        onChange={(e) => setFieldPredicates((prev) => prev.map((p, i) => (i === idx ? { ...p, op: e.target.value as SignalFieldOp } : p)))}
                      >
                        {fieldOps.map((o) => (
                          <option key={o.value} value={o.value}>{o.label}</option>
                        ))}
                      </CapsuleSelect>
                      {!valueless && (
                        <input
                          type="text"
                          className="pp-onboard-input"
                          value={String(pred.value ?? "")}
                          placeholder={tr("匹配值，如 待排查", "Match value, e.g. Pending")}
                          onChange={(e) => setFieldPredicates((prev) => prev.map((p, i) => (i === idx ? { ...p, value: e.target.value } : p)))}
                        />
                      )}
                      <button
                        type="button"
                        className="pp-auto-predicate-remove"
                        aria-label={tr("移除筛选条件", "Remove filter condition")}
                        onClick={() => setFieldPredicates((prev) => prev.filter((_, i) => i !== idx))}
                      >
                        ×
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="pp-auto-inline-actions">
              {canConfigureMultiTriggers && extraTriggers.length < MAX_EXTRA_TRIGGERS && (
                <button
                  type="button"
                  className="pp-auto-inline-link"
                  onClick={handleAddExtraTrigger}
                >
                  {extraTriggers.length > 0
                    ? tr("+ 再添加一路触发源", "+ Add another trigger")
                    : tr("+ 添加兜底/补充触发源", "+ Add fallback / extra trigger")}
                </button>
              )}
              <button
                type="button"
                className="pp-auto-inline-link"
                onClick={() => setFieldPredicates((prev) => [...prev, { field: "", op: "eq", value: "" }])}
              >
                {tr("+ 添加字段筛选条件", "+ Add field filter")}
              </button>
            </div>
          </div>

          {existingDeliveryFlow && <IssueDeliveryStatus control={delivery} site={issueSite(storedEndpoint)}
            onOpenMatter={onOpenMatter && (id => { onClose(); onOpenMatter(id); })} />}
          {showDelivery && !delivery.blocked && <IssueDeliveryFields control={delivery} project={selectedProject}
            maintenanceScope={maintenanceScope} maintenancePending={maintenancePending}>
            {assignmentFields}
          </IssueDeliveryFields>}
          {!localProcessing && delivery.inspection?.policy && <div className="pp-auto-readonly-note">
            {tr("保存后将撤销本机自动处理授权。", "Saving will revoke automatic processing on this computer.")}
          </div>}

          {/* 3. Task instruction */}
          {targetKind !== "run_micro_tool" && targetKind !== "execute_action" && (
            <div className="pp-onboard-field">
              <label className="pp-onboard-label" htmlFor="auto-task-prompt">
                {tr("任务说明", "Task Instructions")}
                <span className="pp-onboard-optional">{tr("触发后让伙伴做什么", "What your Partner should do when triggered")}</span>
              </label>
              <textarea
                id="auto-task-prompt"
                rows={4}
                className="pp-onboard-textarea"
                value={promptTemplate}
                placeholder={localProcessing
                  ? tr("可选，补充分类依据或项目约定。", "Optional classification criteria or project conventions.")
                  : tr(
                  "像平时派活一样自然描述，例如：先排查问题根因，在隔离工作区修复并跑通测试；完成后整理修复结论，把提 PR 和更新表格状态暂存到草稿箱等我确认。",
                  "Describe the work naturally, e.g. Investigate the root cause, fix it in an isolated workspace, and verify tests; then summarize the fix and stage the PR and table update as drafts for my approval.",
                )}
                onChange={(e) => setPromptTemplate(e.target.value)}
              />
            </div>
          )}

          {/* 4. Single clean review switch */}
          {!localProcessing && <div className="pp-auto-flat-switch">
            <div className="pp-auto-flat-switch-copy">
              <span className="pp-auto-flat-switch-title">{tr("对外写操作先存草稿，等我确认收尾", "Stage external writes as drafts for review")}</span>
              <span className="pp-auto-flat-switch-sub">
                {tr(
                  "提 PR、改表格、发群回复等会打包到收尾清单里，不中途打断也不盲目外发",
                  "PRs, table edits, and group replies are bundled into a review checklist—no mid-run interruptions or unintended sends",
                )}
              </span>
            </div>
            <Switch
              checked={writeMode === "stage_for_review"}
              disabled={!!binding?.pending}
              aria-label={tr("对外写操作先存草稿", "Stage external writes as drafts")}
              onChange={(e) => setWriteMode(e.target.checked ? "stage_for_review" : "auto")}
            />
          </div>}

          {/* 5. Collapsed Advanced Settings */}
          <div className="pp-project-advanced-wrap">
            <button
              type="button"
              className="pp-project-advanced-toggle"
              aria-expanded={showAdvanced}
              onClick={() => setShowAdvanced((v) => !v)}
            >
              <svg
                width="10"
                height="10"
                viewBox="0 0 12 12"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
                style={{ transform: showAdvanced ? "rotate(90deg)" : undefined, transition: "transform 120ms ease" }}
                aria-hidden="true"
              >
                <path d="m4.3 2.5 3.5 3.5-3.5 3.5" />
              </svg>
              <span>{tr("更多设置", "More Settings")}</span>
              {!showAdvanced && advancedCount > 0 && (
                <span className="pp-auto-advanced-badge">
                  {tr("已设 {count} 项", "{count} set", { count: advancedCount })}
                </span>
              )}
            </button>

            {showAdvanced && (
              <div className="pp-project-advanced-body">
                {!localProcessing && assignmentFields}

                <div className="pp-auto-modal-grid">
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label" htmlFor="auto-adv-include">{tr("包含关键词", "Include Keywords")}</label>
                    <input
                      id="auto-adv-include"
                      type="text"
                      className="pp-onboard-input"
                      value={textPattern}
                      placeholder={tr("选填，支持正则", "Optional, regex supported")}
                      onChange={(e) => setTextPattern(e.target.value)}
                    />
                  </div>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label" htmlFor="auto-adv-exclude">{tr("排除关键词", "Exclude Keywords")}</label>
                    <input
                      id="auto-adv-exclude"
                      type="text"
                      className="pp-onboard-input"
                      value={excludePattern}
                      placeholder={tr("选填，支持正则", "Optional, regex supported")}
                      onChange={(e) => setExcludePattern(e.target.value)}
                    />
                  </div>
                </div>

                <div className="pp-auto-modal-grid">
                  {(primaryPullable || (binding && sourceKind === "micro_tool")) && sourceKind !== "folder" && (
                    <div className="pp-onboard-field">
                      <label className="pp-onboard-label" htmlFor="auto-adv-interval">{tr("检查间隔（秒）", "Check Interval (sec)")}</label>
                      <input
                        id="auto-adv-interval"
                        type="number"
                        min={30}
                        max={86400}
                        className="pp-onboard-input"
                        value={pollIntervalSec}
                        onChange={(e) => setPollIntervalSec(Math.max(30, Number(e.target.value) || 180))}
                      />
                    </div>
                  )}
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label" htmlFor="auto-adv-dedup">{tr("重复变化处理", "Deduplication")}</label>
                    <CapsuleSelect
                      id="auto-adv-dedup"
                      className="pp-onboard-select"
                      variant="compact"
                      selectedLabel={selectedDedupLabel}
                      value={effectiveDedup}
                      disabled={localProcessing}
                      onChange={(e) => setDedupMode(e.target.value as SignalDedupMode)}
                    >
                      {dedupOptions.map((opt) => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </CapsuleSelect>
                  </div>
                </div>

                <div className="pp-auto-modal-grid">
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label" htmlFor="auto-adv-conc">{tr("同时运行上限", "Max Concurrent Runs")}</label>
                    <input
                      id="auto-adv-conc"
                      type="number"
                      min={1}
                      max={20}
                      className="pp-onboard-input"
                      value={maxConcurrentActive}
                      onChange={(e) => setMaxConcurrentActive(Math.max(1, Number(e.target.value) || 2))}
                    />
                  </div>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label" htmlFor="auto-adv-daily">{tr("每日触发上限", "Daily Trigger Limit")}</label>
                    <input
                      id="auto-adv-daily"
                      type="number"
                      min={1}
                      max={500}
                      className="pp-onboard-input"
                      value={dailyDispatchLimit}
                      onChange={(e) => setDailyDispatchLimit(Math.max(1, Number(e.target.value) || 30))}
                    />
                  </div>
                </div>

                <div className="pp-onboard-field">
                  <label className="pp-onboard-label" htmlFor="auto-adv-target-mode">{tr("执行方式", "Execution Mode")}</label>
                  <CapsuleSelect
                    id="auto-adv-target-mode"
                    disabled={!!binding || localProcessing}
                    className="pp-onboard-select"
                    variant="compact"
                    selectedLabel={selectedTargetModeLabel}
                    value={targetKind}
                    onChange={(e) => setTargetKind(e.target.value as SignalTargetConfig["kind"])}
                  >
                    {targetModeOptions.map((opt) => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                    {preservedExecuteTarget && (
                      <option value="execute_action">{tr("直接执行/暂存外部动作", "Execute / Stage External Action")}</option>
                    )}
                  </CapsuleSelect>
                </div>

                {targetKind === "run_micro_tool" && (
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label" htmlFor="auto-adv-target-tool">{tr("执行小工具", "Micro-Tool to Run")}</label>
                    <CapsuleSelect
                      id="auto-adv-target-tool"
                      className="pp-onboard-select"
                      variant="compact"
                      selectedLabel={selectedTargetTool ? selectedTargetTool.title : tr("选择小工具", "Select Micro-Tool")}
                      value={targetToolId}
                      onChange={(e) => setTargetToolId(e.target.value)}
                    >
                      <option value="">{tr("选择小工具…", "Select Micro-Tool…")}</option>
                      {enabledMicroTools.map((t) => (
                        <option key={t.id} value={t.id}>{t.title}</option>
                      ))}
                    </CapsuleSelect>
                  </div>
                )}

                {targetKind === "write_knowledge" && (
                  <div className="pp-auto-modal-grid">
                    <div className="pp-onboard-field">
                      <label className="pp-onboard-label" htmlFor="auto-adv-wiki-dest">{tr("写入去向", "Destination")}</label>
                      <CapsuleSelect
                        id="auto-adv-wiki-dest"
                        className="pp-onboard-select"
                        variant="compact"
                        selectedLabel={wikiDest === "project_wiki" ? tr("项目 Wiki 文档", "Project Wiki Doc") : tr("长期记忆", "Long-term Memory")}
                        value={wikiDest}
                        onChange={(e) => setWikiDest(e.target.value as "project_wiki" | "memory")}
                      >
                        <option value="project_wiki">{tr("项目 Wiki 文档", "Project Wiki Doc")}</option>
                        <option value="memory">{tr("长期记忆", "Long-term Memory")}</option>
                      </CapsuleSelect>
                    </div>
                    {wikiDest === "project_wiki" && (
                      <div className="pp-onboard-field">
                        <label className="pp-onboard-label" htmlFor="auto-adv-wiki-path">{tr("文档路径", "Document Path")}</label>
                        <input
                          id="auto-adv-wiki-path"
                          type="text"
                          className="pp-onboard-input"
                          value={wikiPath}
                          placeholder="notes/signal-digest.md"
                          onChange={(e) => setWikiPath(e.target.value)}
                        />
                      </div>
                    )}
                  </div>
                )}

                {sourceEditor && <AutomationFields key={sourceKind} editor={sourceEditor} {...fieldProps} advanced />}

                {sourceKind === "webhook" && (
                  <div className="pp-auto-modal-grid">
                    <div className="pp-onboard-field">
                      <label className="pp-onboard-label" htmlFor="auto-adv-slug">{tr("回调路径标识", "Callback Path Slug")}</label>
                      <input
                        id="auto-adv-slug"
                        type="text"
                        className="pp-onboard-input"
                        value={webhookSlug}
                        onChange={(e) => setWebhookSlug(e.target.value)}
                      />
                    </div>
                    <div className="pp-onboard-field">
                      <label className="pp-onboard-label" htmlFor="auto-adv-secret">{tr("验签密钥（选填）", "Signing Secret (Optional)")}</label>
                      <input
                        id="auto-adv-secret"
                        type="text"
                        className="pp-onboard-input"
                        value={webhookSecret}
                        placeholder="X-Keyline-Secret"
                        onChange={(e) => setWebhookSecret(e.target.value)}
                      />
                    </div>
                  </div>
                )}

                {sourceKind === "connector_event" && (
                  <div className="pp-auto-flat-switch">
                    <div className="pp-auto-flat-switch-copy">
                      <span className="pp-auto-flat-switch-title">{tr("包含未 @ 机器人的群消息", "Include group messages without @mention")}</span>
                      <span className="pp-auto-flat-switch-sub">{tr("关闭后仅在明确 @ 伙伴时触发", "When off, only triggers when a Partner is explicitly @mentioned")}</span>
                    </div>
                    <Switch
                      checked={includeNonMention}
                      aria-label={tr("包含未 @ 机器人的群消息", "Include group messages without @mention")}
                      onChange={(e) => setIncludeNonMention(e.target.checked)}
                    />
                  </div>
                )}

                {(binding || (primaryPullable && sourceKind !== "web_url")) && (
                  <div className="pp-auto-flat-switch">
                    <div className="pp-auto-flat-switch-copy">
                      <span className="pp-auto-flat-switch-title">{tr("首次启用不追溯历史旧数据", "Skip existing history on first enable")}</span>
                      <span className="pp-auto-flat-switch-sub">{tr("开启后先记住当前内容，只处理后续新增或变化", "Snapshots current items first and only processes future additions or updates")}</span>
                    </div>
                    <Switch
                      checked={localProcessing || seedExisting}
                      disabled={localProcessing}
                      aria-label={tr("首次启用不追溯历史旧数据", "Skip existing history on first enable")}
                      onChange={(e) => setSeedExisting(e.target.checked)}
                    />
                  </div>
                )}

                <div className="pp-auto-flat-switch">
                  <div className="pp-auto-flat-switch-copy">
                    <span className="pp-auto-flat-switch-title">{tr("触发前用轻量 AI 二次筛查", "Lightweight AI triage before triggering")}</span>
                    <span className="pp-auto-flat-switch-sub">{tr("过滤闲聊与噪音，仅对真正值得处理的内容建任务", "Filters out chatter and noise so tasks are only created for actionable items")}</span>
                  </div>
                  <Switch
                    checked={aiTriageEnabled}
                    aria-label={tr("触发前用轻量 AI 二次筛查", "Lightweight AI triage before triggering")}
                    onChange={(e) => setAiTriageEnabled(e.target.checked)}
                  />
                </div>

                {aiTriageEnabled && (
                  <input
                    type="text"
                    className="pp-onboard-input"
                    value={aiTriageInstruction}
                    placeholder={tr("判断标准，例如：仅当消息包含明确报错或客户投诉时放行", "Criteria, e.g. Only pass when message reports a clear error or customer complaint")}
                    onChange={(e) => setAiTriageInstruction(e.target.value)}
                  />
                )}

                {!localProcessing && stagedTemplates.length > 0 && (
                  <div className="pp-auto-readonly-link">
                    <span className="pp-auto-readonly-link-copy">
                      {tr(
                        "已附带 {count} 项收尾草稿建议（{titles}）",
                        "{count} staged draft templates attached ({titles})",
                        {
                          count: stagedTemplates.length,
                          titles: stagedTemplates.map((t) => t.title).join(isEn ? ", " : "、"),
                        },
                      )}
                    </span>
                    <button
                      type="button"
                      className="pp-auto-inline-link"
                      onClick={() => setStagedTemplates([])}
                    >
                      {tr("清空", "Clear")}
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          {manualError && !binding && (
            <div ref={errorRef} className="pp-auto-inline-error" role="alert">{manualError}</div>
          )}

          {!binding && preview}
        </form>
      )}
    </Modal>
  );
}
