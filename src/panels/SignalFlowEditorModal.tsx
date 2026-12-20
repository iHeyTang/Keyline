import { bindingFields, checkPortableBinding, remapBindingField } from "../../packages/agent/portable-flows.ts";
import { useProviderUis } from "../plugins/provider-ui";
import { automationSource, automationSources } from "../plugins/automation.ts";
import { AutomationFields, type AutomationFieldsProps } from "../plugins/automation-fields";
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  CapsuleSelect,
  Modal,
  SegmentedCapsule,
  Switch,
} from "../../packages/ui/index.js";
import type { AutomationDraft } from "../../packages/agent/automation-draft.ts";
import type {
  AgentProfile,
  MatterSummary,
  PlatformEndpoint,
  SignalDedupMode,
  SignalEffectWriteMode,
  SignalFieldOp,
  SignalFieldPredicate,
  SignalFlowDryRunResult,
  SignalFlowRule,
  SignalFlowRuleInput,
  SignalSourceConfig,
  SignalSourceKind,
  SignalTargetConfig,
  StagedActionTemplate,
  TaskProject,
  ToolRegistryRecord,
} from "../../packages/agent/protocol.ts";
import { useImeCompositionGuard } from "../shared/useImeGuard";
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
  tools?: readonly ToolRegistryRecord[];
  onClose: () => void;
  onSaved: (saved?: SignalFlowRule) => Promise<void> | void;
  onAutomationApplied?: (result: { kind: "schedule" | "watcher" | "signal_flow"; title: string }) => Promise<void> | void;
  onFineTuneExternalDraft?: (draft: AutomationDraft) => void;
  onSwitchToSchedule?: () => void;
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
  tools = [],
  onClose,
  onSaved,
  onAutomationApplied,
  onFineTuneExternalDraft,
  onSwitchToSchedule,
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
  const [webhookSlug, setWebhookSlug] = useState("");
  const [webhookSecret, setWebhookSecret] = useState("");

  const [pollIntervalSec, setPollIntervalSec] = useState(180);
  const [seedExisting, setSeedExisting] = useState(true);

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

  const activeAgents = useMemo(() => agents.filter((a) => !a.archived), [agents]);
  const activeProjects = useMemo(() => projects.filter((p) => !p.archived), [projects]);
  const enabledMicroTools = useMemo(
    () => tools.filter((t) => t.enabled && t.sourceKind !== "builtin"),
    [tools],
  );

  const hydrateManualFromFlow = (flow: SignalFlowRule | SignalFlowRuleInput) => {
    setTitle(flow.title || "");
    setProjectId(flow.projectId ?? (flow.filter?.packBinding ? "" : defaultProjectId ?? ""));
    setLocalToolInput(flow.source.kind === "micro_tool" && flow.source.toolInput
      ? JSON.stringify(flow.source.toolInput, null, 2) : "");
    setCheckedKeys({source:"", preview:""});
    setInspectedFields([]);
    setSourceKind(flow.source.kind);
    setPluginSource(automationSource(flow.source.kind) ? flow.source : undefined);
    setDryRunResult(null);
    setManualError(null);

    const src = flow.source;
    if (automationSource(src.kind)) {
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
        flow.filter?.packBinding?.pending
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

    if (initialFlow) {
      setMode("manual");
      hydrateManualFromFlow(initialFlow);
      return;
    }

    setMode(initialMode);
    setTitle("");
    setProjectId(defaultProjectId ?? "");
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
  }, [open, initialFlow, initialMode, defaultProjectId]);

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
        pathSlug: webhookSlug.trim() || `hook-${Date.now().toString(36).slice(-5)}`,
        ...(webhookSecret.trim() ? { secretToken: webhookSecret.trim() } : {}),
      };
    } else {
      throw new Error(tr("请先安装并启用该自动化来源的插件。","Enable the plugin for this source first."));
    }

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
    } else if (targetKind === "create_matter") {
      target = {
        kind: "create_matter",
        ...(projectId ? { projectId } : {}),
        ...(ownerAgentId ? { ownerAgentId } : {}),
        ...(promptTemplate.trim() ? { promptTemplate: promptTemplate.trim() } : {}),
      };
    } else {
      target = {
        kind: "wake_or_create_matter",
        ...(projectId ? { projectId } : {}),
        ...(ownerAgentId ? { ownerAgentId } : {}),
        ...(promptTemplate.trim() ? { promptTemplate: promptTemplate.trim() } : {}),
      };
    }

    const previousTarget = initialFlow?.target;
    if (binding && (target.kind === "create_matter" || target.kind === "wake_or_create_matter")
      && (previousTarget?.kind === "create_matter" || previousTarget?.kind === "wake_or_create_matter")) {
      target.titleTemplate = previousTarget.titleTemplate;
      if (target.kind === "wake_or_create_matter" && previousTarget.kind === "wake_or_create_matter") {
        target.wakeInstructionTemplate = previousTarget.wakeInstructionTemplate;
      }
    }

    const cleanPreds = fieldPredicates.filter((p) => p.field.trim().length > 0);
    const effectiveTitle = deriveManualFlowTitle(
      title,
      sourceKind,
      promptTemplate,
      sourceEditor?.titleHint(source),
    );

    return {
      ...(isEditingExisting ? { id: initialFlow.id } : {}),
      title: effectiveTitle,
      ...(projectId ? { projectId } : {}),
      enabled: isEditingExisting ? initialFlow.enabled : true,
      source,
      filter: {
        ...(binding ? {packBinding: {...binding, pending: false}} : {}),
        ...(cleanPreds.length > 0 ? { fieldPredicates: cleanPreds } : {}),
        ...(textPattern.trim() ? { textPattern: textPattern.trim() } : {}),
        ...(excludePattern.trim() ? { excludePattern: excludePattern.trim() } : {}),
        ...(aiTriageEnabled ? { aiTriageEnabled: true } : {}),
        ...(aiTriageEnabled && aiTriageInstruction.trim() ? { aiTriageInstruction: aiTriageInstruction.trim() } : {}),
      },
      governor: {
        dedupMode,
        maxConcurrentActive: Math.max(1, maxConcurrentActive),
        maxDispatchPerRun: initialFlow?.governor?.maxDispatchPerRun ?? 5,
        dailyDispatchLimit: Math.max(1, dailyDispatchLimit),
        cooldownSec: initialFlow?.governor?.cooldownSec ?? 0,
        batchWindowSec: Math.max(0, batchWindowSec),
      },
      target,
      effectPolicy: {
        defaultWriteMode: writeMode,
        ...(stagedTemplates.length > 0 ? { stagedActionTemplates: stagedTemplates } : {}),
      },
    };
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
  const sourceKey = JSON.stringify([sourceKind, pluginSource, folderPath, webUrl, sourceToolId]);
  const previewKey = JSON.stringify([sourceKey, seedExisting, fieldPredicates, textPattern, excludePattern, stagedTemplates,
    projectId, ownerAgentId, targetKind, targetToolId, dedupMode, promptTemplate, aiTriageEnabled, aiTriageInstruction]);
  const sampleFields = inspectedFields.length ? inspectedFields
    : checkedKeys.source === sourceKey ? dryRunResult?.schemaHints?.fields ?? [] : [];
  const mappedFields = binding && sourceEditor?.spec.inspect ? bindingFields(fieldPredicates, stagedTemplates) : [];
  const currentPreview = !binding || checkedKeys.preview === previewKey;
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
  const handleManualDryRun = async () => {
    const pluginError = sourceEditor?.validate(pluginSource, endpoints);
    if (pluginError) return setManualError(pluginError);
    setDryRunning(true);
    setManualError(null);
    setDryRunResult(null);
    try {
      const input = buildManualInput();
      const res = await workspaceRpc<SignalFlowDryRunResult>("signal_flow_dry_run", {
        flow: input,
        limit: 5,
      });
      setCheckedKeys({source:sourceKey, preview:previewKey});
      setDryRunResult(res);
      if (!res.ok && res.error) setManualError(res.error);
    } catch (err) {
      setManualError(errorMessageText(err));
    } finally {
      setDryRunning(false);
    }
  };

  const handleManualSave = async () => {
    const pluginError = sourceEditor?.validate(pluginSource, endpoints);
    if (pluginError) {
      setManualError(pluginError);
      return;
    }
    if (sourceKind === "web_url" && !webUrl.trim()) {
      setManualError(tr("请填写要监测的网址。", "Please enter a webpage URL to monitor."));
      return;
    }
    if (sourceKind === "folder" && !folderPath.trim()) {
      setManualError(tr("请填写本地文件夹路径。", "Please enter a local folder path."));
      return;
    }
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
      const input = buildManualInput();
      if (binding) {
        checkPortableBinding(input);
        const missing = inspectedFields.length ? mappedFields.filter(f => !inspectedFields.includes(f)) : [];
        if (missing.length) throw new Error(tr("请映射本机表中缺少的字段：{fields}", "Map missing fields: {fields}", {fields: missing.join(", ")}));
        if ((sourceKind === "micro_tool" && !selectedSourceTool) || (targetKind === "run_micro_tool" && !selectedTargetTool)) {
          throw new Error(tr("请先启用或选择本机可用的小工具。", "Enable or select an available local tool first."));
        }
        if (binding.pending && canManualDryRun && (!dryRunResult?.ok || !currentPreview)) {
          throw new Error(tr("请用当前配置完成一次只读预检。", "Run a read-only preview with the current settings first."));
        }
      }
      const saved = await workspaceRpc<SignalFlowRule>("signal_flow_upsert", { flow: input, orgId });
      await Promise.resolve(onSaved(saved));
      onClose();
    } catch (err) {
      setManualError(errorMessageText(err));
    } finally {
      setSaving(false);
    }
  };

  const canManualDryRun = !(binding && sourceKind === "micro_tool") && sourceOptions.some(option => option.value === sourceKind) && sourceKind !== "connector_event" && sourceKind !== "webhook";
  const needsPreview = binding?.pending && canManualDryRun && (!dryRunResult?.ok || !currentPreview);
  const canNlDryRun = Boolean(
    nlDraft?.kind === "signal_flow"
    && nlDraft.signalFlow
    && sourceOptions.some(option => option.value === nlDraft.signalFlow?.source.kind)
    && nlDraft.signalFlow.source.kind !== "connector_event"
    && nlDraft.signalFlow.source.kind !== "webhook"
    && !automationSource(nlDraft.signalFlow.source.kind)?.validate(nlDraft.signalFlow.source, endpoints),
  );

  const selectedSourceLabel = sourceOptions.find((s) => s.value === sourceKind)?.label ?? sourceKind;
  const selectedAgent = activeAgents.find((a) => a.id === ownerAgentId);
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
  const selectedDedupLabel = dedupOptions.find((d) => d.value === dedupMode)?.label ?? dedupOptions[0]!.label;
  const selectedTargetModeLabel = targetModeOptions.find((t) => t.value === targetKind)?.label
    ?? (targetKind === "execute_action" ? tr("直接执行/暂存外部动作", "Execute / Stage External Action") : targetModeOptions[0]!.label);

  const advancedCount = [
    Boolean(ownerAgentId),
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

  const modalTitle = isEditingExisting ? tr("编辑自动化", "Edit Automation") : tr("新建自动化", "New Automation");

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
          disabled={saving || dryRunning || (binding?.pending && !sourceOptions.some(s => s.value === sourceKind))}
          onClick={() => { void (needsPreview ? handleManualDryRun() : handleManualSave()); }}
        >
          {needsPreview ? (dryRunning ? tr("预检中…", "Previewing…") : tr("只读预检", "Read-only preview")) :
            saving ? tr("保存中…", "Saving…") : binding?.pending ? tr("保存并保持暂停", "Save paused") :
            isEditingExisting ? tr("保存", "Save") : tr("创建", "Create")}
        </button>
      </div>
    </div>
  );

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
            void handleManualSave();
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
                {tr("触发器", "Trigger")}
                <span className="pp-onboard-optional">{tr("什么时候触发", "When to trigger")}</span>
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

            {binding?.pending && (
              <div className="pp-auto-readonly-note">
                {!sourceOptions.some(option => option.value === sourceKind)
                  ? tr("请先安装并启用对应来源插件，再回来配置。", "Install and enable the source plugin before setup.")
                  : sourceKind === "micro_tool"
                  ? tr("请确认本机小工具和参数。预检会运行脚本，因此这里跳过预检。保存后仍需手动开启。", "Review the local tool and inputs. Script execution is excluded from preview. Enable manually after saving.")
                  : tr("绑定本机来源后先预检，不建任务、不回写。保存后仍需手动开启。", "Preview the local source without creating tasks or writing back. Enable manually after saving.")}
                {binding.needsProject && tr(" 请在更多设置中选择项目。", " Choose a project under More Settings.")}
                {binding.needsAgent && !selectedAgent && tr(" 请在更多设置中选择伙伴。", " Choose a partner under More Settings.")}
              </div>
            )}
            {binding && manualError && <div className="pp-auto-inline-error" role="alert">{manualError}</div>}
            {binding && currentPreview && dryRunResult?.ok && (
              <div className="pp-auto-readonly-note" role="status">
                {tr("读取 {total} 条，命中 {matched} 条。未创建任务或回写。", "Read {total}, matched {matched}. No tasks created or data changed.",
                  { total: dryRunResult.totalFetched, matched: dryRunResult.matchedCount })}
                {seedExisting && tr(" 首次开启只记录现有数据。", " The first poll only records existing items.")}
              </div>
            )}
            <CapsuleSelect
              id="auto-trigger-kind"
              disabled={!!binding}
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
                  onChange={(e) => setConnectorEndpointId(e.target.value)}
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
                onChange={(e) => setWebUrl(e.target.value)}
              />
            )}

            {sourceKind === "folder" && (
              <input
                type="text"
                className="pp-onboard-input"
                value={folderPath}
                placeholder={tr("本地文件夹绝对路径，例如 /Users/you/Downloads", "Absolute local folder path, e.g. /Users/you/Downloads")}
                onChange={(e) => setFolderPath(e.target.value)}
              />
            )}

            {sourceKind === "micro_tool" && (
              enabledMicroTools.length > 0 ? (
                <CapsuleSelect
                  aria-label={tr("数据采集小工具", "Data collection Micro-Tool")}
                  className="pp-onboard-select"
                  variant="compact"
                  selectedLabel={selectedSourceTool ? selectedSourceTool.title : tr("选择小工具", "Select Micro-Tool")}
                  value={sourceToolId}
                  onChange={(e) => setSourceToolId(e.target.value)}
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
                <datalist id="event-local-fields">
                  {sampleFields.map(field => <option key={field} value={field} />)}
                </datalist>
                {mappedFields.map(field => (
                  <label key={field} className="pp-auto-modal-grid">
                    <span>{field}{sampleFields.length && !sampleFields.includes(field)
                      ? tr("（未找到，请映射）", " (not found, map field)") : ""}</span>
                    <input className="pp-onboard-input" list="event-local-fields" defaultValue={field}
                      onBlur={e => applyMapping(field, e.target.value)}
                      onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); e.currentTarget.blur(); } }} />
                  </label>
                ))}
                {stagedTemplates.map((t, i) => <div key={i} className="pp-auto-readonly-note">
                  {Object.entries(t.paramsTemplate.fields ?? {}).map(([name, value]) => name + " → " + String(value)).join(" · ")}
                </div>)}
                {!!stagedTemplates.length && <button className="pp-auto-inline-link" type="button" onClick={() => setStagedTemplates([])}>
                  {tr("移除回写建议", "Remove draft updates")}
                </button>}
              </div>
            )}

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

            <div>
              <button
                type="button"
                className="pp-auto-inline-link"
                onClick={() => setFieldPredicates((prev) => [...prev, { field: "", op: "eq", value: "" }])}
              >
                {tr("+ 添加字段筛选条件", "+ Add field filter")}
              </button>
            </div>
          </div>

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
                placeholder={tr(
                  "像平时派活一样自然描述，例如：先排查问题根因，在隔离工作区修复并跑通测试；完成后整理修复结论，把提 PR 和更新表格状态暂存到草稿箱等我确认。",
                  "Describe the work naturally, e.g. Investigate the root cause, fix it in an isolated workspace, and verify tests; then summarize the fix and stage the PR and table update as drafts for my approval.",
                )}
                onChange={(e) => setPromptTemplate(e.target.value)}
              />
            </div>
          )}

          {/* 4. Single clean review switch */}
          <div className="pp-auto-flat-switch">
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
          </div>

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
                <div className="pp-auto-modal-grid">
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label" htmlFor="auto-adv-agent">{tr("负责伙伴", "Assigned Partner")}</label>
                    <CapsuleSelect
                      id="auto-adv-agent"
                      className="pp-onboard-select"
                      variant="compact"
                      selectedLabel={selectedAgent ? selectedAgent.name : tr("自动指派", "Auto-assign")}
                      value={ownerAgentId}
                      onChange={(e) => setOwnerAgentId(e.target.value)}
                    >
                      <option value="">{tr("自动指派", "Auto-assign")}</option>
                      {activeAgents.map((a) => (
                        <option key={a.id} value={a.id}>{a.name}</option>
                      ))}
                    </CapsuleSelect>
                  </div>

                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label" htmlFor="auto-adv-project">{tr("所属项目", "Project")}</label>
                    <CapsuleSelect
                      id="auto-adv-project"
                      className="pp-onboard-select"
                      variant="compact"
                      selectedLabel={selectedProject ? selectedProject.name : tr("不归属项目", "No project")}
                      value={projectId}
                      onChange={(e) => setProjectId(e.target.value)}
                    >
                      <option value="">{tr("不归属项目", "No project")}</option>
                      {activeProjects.map((p) => (
                        <option key={p.id} value={p.id}>{p.name}</option>
                      ))}
                    </CapsuleSelect>
                  </div>
                </div>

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
                  {(canManualDryRun || (binding && sourceKind === "micro_tool")) && sourceKind !== "folder" && (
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
                      value={dedupMode}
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
                    disabled={!!binding}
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

                {(binding || (canManualDryRun && sourceKind !== "web_url")) && (
                  <div className="pp-auto-flat-switch">
                    <div className="pp-auto-flat-switch-copy">
                      <span className="pp-auto-flat-switch-title">{tr("首次启用不追溯历史旧数据", "Skip existing history on first enable")}</span>
                      <span className="pp-auto-flat-switch-sub">{tr("开启后先记住当前内容，只处理后续新增或变化", "Snapshots current items first and only processes future additions or updates")}</span>
                    </div>
                    <Switch
                      checked={seedExisting}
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

                {stagedTemplates.length > 0 && (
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
            <div className="pp-auto-inline-error" role="alert">{manualError}</div>
          )}

          {dryRunResult && currentPreview && dryRunResult.ok && (
            <div className="pp-auto-dryrun-box">
              {binding && seedExisting && !(isEditingExisting && initialFlow.seeded) && <div className="pp-auto-readonly-note">
                {tr("首次开启只记录现有数据，随后按规则触发。", "The first poll saves a baseline. Future events will trigger the rule.")}
              </div>}
              <div className="pp-auto-dryrun-summary">
                {isEn ? (
                  <>
                    Dry run: fetched <strong>{dryRunResult.totalFetched}</strong> · matched <strong>{dryRunResult.matchedCount}</strong> · would trigger <strong>{dryRunResult.wouldDispatchCount}</strong> (no tasks created)
                  </>
                ) : (
                  <>
                    试跑结果：读取 <strong>{dryRunResult.totalFetched}</strong> 条 · 命中 <strong>{dryRunResult.matchedCount}</strong> 条 · 将触发 <strong>{dryRunResult.wouldDispatchCount}</strong> 条（未建任务）
                  </>
                )}
              </div>
              {dryRunResult.samples.length > 0 && (
                <div className="pp-auto-dryrun-samples">
                  {dryRunResult.samples.map((s, idx) => (
                    <div key={idx} className="pp-auto-dryrun-item">
                      <div className="pp-auto-dryrun-item-head">
                        <span className="pp-auto-dryrun-item-title">{s.signal.title || s.signal.entityKey}</span>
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
          )}
        </form>
      )}
    </Modal>
  );
}
