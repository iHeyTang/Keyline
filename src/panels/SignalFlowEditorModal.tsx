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
  return "操作失败，请稍后重试。";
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

const AI_INSPIRATION_PILLS: readonly string[] = [
  "盯住飞书表格里状态为待排查的缺陷，自动排查修复并把 PR 和状态更新存草稿等我确认",
  "工作日早上 9:00 汇总昨日重要进展",
  "GitHub 仓库有新 Issue 时自动分析根因并整理修复建议",
];

const SOURCE_OPTIONS: Array<{ value: SignalSourceKind; label: string }> = [
  { value: "feishu_bitable", label: "飞书多维表格" },
  { value: "connector_event", label: "外部渠道消息（实时）" },
  { value: "github_repo", label: "GitHub 仓库动态" },
  { value: "web_url", label: "网页内容变更" },
  { value: "folder", label: "本地文件夹" },
  { value: "micro_tool", label: "小工具轮询" },
  { value: "webhook", label: "Webhook 回调" },
];

const FIELD_OPS: Array<{ value: SignalFieldOp; label: string }> = [
  { value: "eq", label: "等于" },
  { value: "neq", label: "不等于" },
  { value: "contains", label: "包含" },
  { value: "not_contains", label: "不包含" },
  { value: "in", label: "属于（逗号分隔）" },
  { value: "not_empty", label: "非空" },
  { value: "empty", label: "为空" },
  { value: "regex", label: "正则匹配" },
];

const DEDUP_OPTIONS: Array<{ value: SignalDedupMode; label: string }> = [
  { value: "on_change_update_linked", label: "内容更新时续接原任务（推荐）" },
  { value: "once_per_entity", label: "每条记录仅触发一次" },
  { value: "on_change_new", label: "每次更新都新建任务" },
  { value: "always", label: "不去重（每次命中都触发）" },
];

const TARGET_MODE_OPTIONS: Array<{ value: Exclude<SignalTargetConfig["kind"], "execute_action">; label: string }> = [
  { value: "wake_or_create_matter", label: "智能体任务（同来源自动续接，推荐）" },
  { value: "create_matter", label: "智能体任务（每次新建独立任务）" },
  { value: "run_micro_tool", label: "仅运行 0-Token 小工具" },
  { value: "write_knowledge", label: "写入项目 Wiki / 长期记忆" },
];

function isRuleWithId(flow?: SignalFlowRule | SignalFlowRuleInput | null): flow is SignalFlowRule {
  return Boolean(flow && "id" in flow && typeof flow.id === "string" && flow.id.trim().length > 0);
}

function buildPartnerSetupPrompt(userIntent: string): string {
  return [
    "请帮主人配置并验证一条自动化规则。",
    "",
    "【主人的需求】",
    userIntent.trim(),
    "",
    "【配置步骤与原则】",
    "1. 按「触发器（何时触发）+ 任务（触发后做什么）」的灵活方式设计，任务说明保持自然清晰，不要套用僵硬流程。",
    "2. 如涉及飞书多维表格、外部群聊或三方数据，先调用 `feishu_bitable_inspect` / `feishu_bitable_list_records` 等工具探查真实表头与样例；若需要自定义三方接口采集，可用 `keyline_save_micro_tool` 沉淀一个 0-Token 小工具。",
    "3. 用 `signal_flow_dry_run` 试跑真实样本，核对筛选条件是否准确、会不会误触历史记录；如果有不明确的链接、字段或权限，直接在对话里向主人确认。",
    "4. 确认无误后调用 `signal_flow_upsert`（或 `schedule_upsert` / `watcher_upsert`）落盘启用；对外写操作默认开启「先存草稿等主人收尾（stage_for_review）」，并在回复中简明汇报触发条件、任务说明与试跑结果。",
  ].join("\n");
}

function deriveManualFlowTitle(
  explicitTitle: string,
  sourceKind: SignalSourceKind,
  taskPrompt: string,
  extraHint?: string,
): string {
  const clean = explicitTitle.trim();
  if (clean) return clean;
  if (extraHint?.trim()) return `${extraHint.trim()} · 自动处理`;
  const firstLine = taskPrompt.trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (firstLine) return firstLine.slice(0, 32);
  const srcLabel = SOURCE_OPTIONS.find((s) => s.value === sourceKind)?.label ?? "自动触发";
  return `${srcLabel}自动任务`;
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
  const isEditingExisting = isRuleWithId(initialFlow);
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
  const [sourceKind, setSourceKind] = useState<SignalSourceKind>("feishu_bitable");

  // Source-specific fields
  const [feishuUrl, setFeishuUrl] = useState("");
  const [feishuEndpointId, setFeishuEndpointId] = useState("");
  const [feishuTableId, setFeishuTableId] = useState("");
  const [feishuViewId, setFeishuViewId] = useState("");
  const [inspectedFields, setInspectedFields] = useState<Array<{ fieldName: string; type?: number }>>([]);
  const [inspectedTitle, setInspectedTitle] = useState("");
  const [inspecting, setInspecting] = useState(false);

  const [connectorEndpointId, setConnectorEndpointId] = useState("");
  const [connectorChatId, setConnectorChatId] = useState("");
  const [includeNonMention, setIncludeNonMention] = useState(true);

  const [sourceToolId, setSourceToolId] = useState("");
  const [githubRepo, setGithubRepo] = useState("");
  const [githubEndpointId, setGithubEndpointId] = useState("");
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

  const feishuEndpoints = useMemo(
    () => endpoints.filter((ep) => ep.platform === "feishu" && ep.enabled),
    [endpoints],
  );
  const githubEndpoints = useMemo(
    () => endpoints.filter((ep) => ep.platform === "github" && ep.enabled),
    [endpoints],
  );
  const activeAgents = useMemo(() => agents.filter((a) => !a.archived), [agents]);
  const activeProjects = useMemo(() => projects.filter((p) => !p.archived), [projects]);
  const enabledMicroTools = useMemo(
    () => tools.filter((t) => t.enabled && t.sourceKind !== "builtin"),
    [tools],
  );

  const hydrateManualFromFlow = (flow: SignalFlowRule | SignalFlowRuleInput) => {
    setTitle(flow.title || "");
    setProjectId(flow.projectId ?? defaultProjectId ?? "");
    setSourceKind(flow.source.kind);
    setInspectedFields([]);
    setInspectedTitle("");
    setDryRunResult(null);
    setManualError(null);

    const src = flow.source;
    if (src.kind === "feishu_bitable") {
      setFeishuUrl(src.urlOrToken || "");
      setFeishuEndpointId(src.endpointId || "");
      setFeishuTableId(src.tableId || "");
      setFeishuViewId(src.viewId || "");
      setPollIntervalSec(src.pollIntervalSec ?? 180);
      setSeedExisting(src.seedExisting !== false);
    } else if (src.kind === "connector_event") {
      setConnectorEndpointId(src.endpointId || "");
      setConnectorChatId(src.externalChatId || "");
      setIncludeNonMention(src.includeNonMention !== false);
    } else if (src.kind === "micro_tool") {
      setSourceToolId(src.toolId || "");
      setPollIntervalSec(src.pollIntervalSec ?? 180);
      setSeedExisting(src.seedExisting !== false);
    } else if (src.kind === "github_repo") {
      setGithubRepo(src.repo || "");
      setGithubEndpointId(src.endpointId || "");
      setPollIntervalSec(src.pollIntervalSec ?? 300);
      setSeedExisting(src.seedExisting !== false);
    } else if (src.kind === "web_url") {
      setWebUrl(src.url || "");
      setPollIntervalSec(src.pollIntervalSec ?? 300);
    } else if (src.kind === "folder") {
      setFolderPath(src.folderPath || "");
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
        flow.filter?.textPattern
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
    setSourceKind("feishu_bitable");
    setFeishuUrl("");
    setFeishuEndpointId("");
    setFeishuTableId("");
    setFeishuViewId("");
    setInspectedFields([]);
    setInspectedTitle("");
    setConnectorEndpointId("");
    setConnectorChatId("");
    setIncludeNonMention(true);
    setSourceToolId(enabledMicroTools[0]?.id ?? "");
    setGithubRepo("");
    setGithubEndpointId(githubEndpoints[0]?.id ?? "");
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
    if (sourceKind === "feishu_bitable") {
      source = {
        kind: "feishu_bitable",
        ...(feishuEndpointId ? { endpointId: feishuEndpointId } : {}),
        urlOrToken: feishuUrl.trim(),
        ...(feishuTableId.trim() ? { tableId: feishuTableId.trim() } : {}),
        ...(feishuViewId.trim() ? { viewId: feishuViewId.trim() } : {}),
        pollIntervalSec: Math.max(30, pollIntervalSec),
        seedExisting,
      };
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
      source = {
        kind: "micro_tool",
        toolId: sourceToolId,
        pollIntervalSec: Math.max(30, pollIntervalSec),
        seedExisting,
      };
    } else if (sourceKind === "github_repo") {
      source = {
        kind: "github_repo",
        endpointId: githubEndpointId || githubEndpoints[0]?.id || "",
        repo: githubRepo.trim(),
        events: ["issues_opened", "pr_opened", "issue_comments", "pr_comments"],
        pollIntervalSec: Math.max(60, pollIntervalSec),
        seedExisting,
      };
    } else if (sourceKind === "web_url") {
      source = {
        kind: "web_url",
        url: webUrl.trim(),
        extractMode: "text",
        pollIntervalSec: Math.max(60, pollIntervalSec),
      };
    } else if (sourceKind === "folder") {
      source = {
        kind: "folder",
        folderPath: folderPath.trim(),
      };
    } else {
      source = {
        kind: "webhook",
        pathSlug: webhookSlug.trim() || `hook-${Date.now().toString(36).slice(-5)}`,
        ...(webhookSecret.trim() ? { secretToken: webhookSecret.trim() } : {}),
      };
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

    const cleanPreds = fieldPredicates.filter((p) => p.field.trim().length > 0);
    const effectiveTitle = deriveManualFlowTitle(
      title,
      sourceKind,
      promptTemplate,
      inspectedTitle || (sourceKind === "github_repo" ? githubRepo : ""),
    );

    return {
      ...(isEditingExisting ? { id: initialFlow.id } : {}),
      title: effectiveTitle,
      ...(projectId ? { projectId } : {}),
      enabled: isEditingExisting ? initialFlow.enabled : true,
      source,
      filter: {
        ...(cleanPreds.length > 0 ? { fieldPredicates: cleanPreds } : {}),
        ...(textPattern.trim() ? { textPattern: textPattern.trim() } : {}),
        ...(excludePattern.trim() ? { excludePattern: excludePattern.trim() } : {}),
        ...(aiTriageEnabled ? { aiTriageEnabled: true } : {}),
        ...(aiTriageEnabled && aiTriageInstruction.trim() ? { aiTriageInstruction: aiTriageInstruction.trim() } : {}),
      },
      governor: {
        dedupMode,
        maxConcurrentActive: Math.max(1, maxConcurrentActive),
        maxDispatchPerRun: 5,
        dailyDispatchLimit: Math.max(1, dailyDispatchLimit),
        cooldownSec: 0,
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
        title: `配置自动化：${intent.replace(/https?:\/\/\S+/g, "").trim().slice(0, 26) || "新规则"}`,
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

  // ---- Manual handlers ----
  const handleInspectFeishu = async () => {
    if (!feishuUrl.trim()) {
      setManualError("请先粘贴飞书多维表格或知识库表格链接。");
      return;
    }
    setInspecting(true);
    setManualError(null);
    try {
      const res = await workspaceRpc<{
        ok: boolean;
        title?: string;
        tableId?: string;
        viewId?: string;
        fields?: Array<{ fieldName: string; type?: number }>;
        guidance?: { message?: string };
      }>("feishu_bitable_inspect", {
        ...(feishuEndpointId ? { endpointId: feishuEndpointId } : {}),
        urlOrToken: feishuUrl.trim(),
        ...(feishuTableId.trim() ? { tableId: feishuTableId.trim() } : {}),
      });
      if (!res.ok) {
        setManualError(res.guidance?.message || "无法读取表格结构，请确认飞书已授权多维表格只读权限。");
        return;
      }
      if (res.tableId && !feishuTableId) setFeishuTableId(res.tableId);
      if (res.viewId && !feishuViewId) setFeishuViewId(res.viewId);
      if (res.title) {
        setInspectedTitle(res.title);
        if (!title.trim()) setTitle(`${res.title} · 自动处理`);
      }
      setInspectedFields(res.fields ?? []);
    } catch (err) {
      setManualError(errorMessageText(err));
    } finally {
      setInspecting(false);
    }
  };

  const handleManualDryRun = async () => {
    setDryRunning(true);
    setManualError(null);
    setDryRunResult(null);
    try {
      const input = buildManualInput();
      const res = await workspaceRpc<SignalFlowDryRunResult>("signal_flow_dry_run", {
        flow: input,
        limit: 5,
      });
      setDryRunResult(res);
      if (!res.ok && res.error) setManualError(res.error);
    } catch (err) {
      setManualError(errorMessageText(err));
    } finally {
      setDryRunning(false);
    }
  };

  const handleManualSave = async () => {
    if (sourceKind === "feishu_bitable" && !feishuUrl.trim()) {
      setManualError("请粘贴飞书多维表格或知识库表格链接。");
      return;
    }
    if (sourceKind === "github_repo" && !githubRepo.trim()) {
      setManualError("请填写 GitHub 仓库（如 owner/repo）。");
      return;
    }
    if (sourceKind === "web_url" && !webUrl.trim()) {
      setManualError("请填写要监测的网址。");
      return;
    }
    if (sourceKind === "folder" && !folderPath.trim()) {
      setManualError("请填写本地文件夹路径。");
      return;
    }
    if (sourceKind === "micro_tool" && !sourceToolId) {
      setManualError("请选择一个用于拉取数据的小工具。");
      return;
    }
    if (targetKind === "run_micro_tool" && !targetToolId) {
      setManualError("请在「更多设置」中选择要执行的小工具。");
      return;
    }
    setSaving(true);
    setManualError(null);
    try {
      const input = buildManualInput();
      const saved = await workspaceRpc<SignalFlowRule>("signal_flow_upsert", { input });
      await Promise.resolve(onSaved(saved));
      onClose();
    } catch (err) {
      setManualError(errorMessageText(err));
    } finally {
      setSaving(false);
    }
  };

  const canManualDryRun = sourceKind !== "connector_event" && sourceKind !== "webhook";
  const canNlDryRun = Boolean(
    nlDraft?.kind === "signal_flow"
    && nlDraft.signalFlow
    && nlDraft.signalFlow.source.kind !== "connector_event"
    && nlDraft.signalFlow.source.kind !== "webhook"
    && (nlDraft.signalFlow.source.kind !== "feishu_bitable" || Boolean(nlDraft.signalFlow.source.urlOrToken?.trim())),
  );

  const selectedSourceLabel = SOURCE_OPTIONS.find((s) => s.value === sourceKind)?.label ?? "飞书多维表格";
  const selectedAgent = activeAgents.find((a) => a.id === ownerAgentId);
  const selectedProject = activeProjects.find((p) => p.id === projectId);
  const selectedFeishuEndpoint = feishuEndpoints.find((ep) => ep.id === feishuEndpointId);
  const selectedConnectorEndpoint = endpoints.find((ep) => ep.id === connectorEndpointId);
  const selectedGithubEndpoint = githubEndpoints.find((ep) => ep.id === githubEndpointId);
  const selectedSourceTool = enabledMicroTools.find((t) => t.id === sourceToolId);
  const selectedTargetTool = enabledMicroTools.find((t) => t.id === targetToolId);
  const selectedDedupLabel = DEDUP_OPTIONS.find((d) => d.value === dedupMode)?.label ?? DEDUP_OPTIONS[0]!.label;
  const selectedTargetModeLabel = TARGET_MODE_OPTIONS.find((t) => t.value === targetKind)?.label
    ?? (targetKind === "execute_action" ? "直接执行/暂存外部动作" : TARGET_MODE_OPTIONS[0]!.label);

  const advancedCount = [
    Boolean(ownerAgentId),
    Boolean(projectId),
    Boolean(textPattern.trim() || excludePattern.trim()),
    pollIntervalSec !== 180 || maxConcurrentActive !== 2 || dailyDispatchLimit !== 30 || dedupMode !== "on_change_update_linked",
    !seedExisting,
    aiTriageEnabled,
    targetKind !== "wake_or_create_matter",
    Boolean(feishuTableId.trim() || feishuViewId.trim()),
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

  const modalTitle = isEditingExisting ? "编辑自动化" : "新建自动化";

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
            转手工微调
          </button>
          {canNlDryRun && (
            <button
              type="button"
              className="pp-org-ghost-btn"
              disabled={nlApplying || nlDryRunning}
              onClick={() => { void handleNlDryRun(); }}
            >
              {nlDryRunning ? "试跑中…" : "试跑看看"}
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
            重新描述
          </button>
          <button
            type="button"
            className="pp-onboard-primary-btn pp-org-save-btn"
            disabled={nlApplying}
            onClick={() => { void handleNlApply(); }}
          >
            {nlApplying ? "启用中…" : "确认启用"}
          </button>
        </div>
      </div>
    ) : (
      <div className="pp-org-modal-footer pp-auto-modal-footer-split">
        <button
          type="button"
          className="pp-org-ghost-btn"
          disabled={!nlPrompt.trim() || nlDrafting || nlDelegating}
          title="创建一个任务，让伙伴先探查外部数据并帮你对话式配好规则"
          onClick={() => { void handleDelegateToPartner(); }}
        >
          {nlDelegating ? "派发中…" : "交给伙伴对话配置"}
        </button>
        <div className="pp-auto-modal-footer-group">
          <button
            type="button"
            className="pp-org-ghost-btn"
            disabled={nlDrafting || nlDelegating}
            onClick={onClose}
          >
            取消
          </button>
          <button
            type="button"
            className="pp-onboard-primary-btn pp-org-save-btn"
            disabled={!nlPrompt.trim() || nlDrafting || nlDelegating}
            onClick={() => { void handleNlGenerate(); }}
          >
            {nlDrafting ? "生成中…" : "生成配置"}
          </button>
        </div>
      </div>
    )
  ) : (
    <div className="pp-org-modal-footer pp-auto-modal-footer-split">
      <div>
        {canManualDryRun && (
          <button
            type="button"
            className="pp-org-ghost-btn"
            disabled={saving || dryRunning}
            onClick={() => { void handleManualDryRun(); }}
          >
            {dryRunning ? "试跑中…" : "试跑看看"}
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
          取消
        </button>
        <button
          type="button"
          className="pp-onboard-primary-btn pp-org-save-btn"
          disabled={saving}
          onClick={() => { void handleManualSave(); }}
        >
          {saving ? "保存中…" : isEditingExisting ? "保存" : "创建"}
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
          <SegmentedCapsule aria-label="创建方式">
            <Button
              variant="capsule"
              aria-pressed={mode === "ai"}
              onClick={() => setMode("ai")}
            >
              一句话新建
            </Button>
            <Button
              variant="capsule"
              aria-pressed={mode === "manual"}
              onClick={() => setMode("manual")}
            >
              手工配置
            </Button>
          </SegmentedCapsule>
          <span className="pp-auto-mode-note">
            {mode === "ai" ? "自然描述即可，或交给伙伴对话配置" : "按触发器 + 任务手工微调"}
          </span>
        </div>
      )}

      {mode === "ai" ? (
        <div className="pp-org-modal-form">
          <div className="pp-onboard-field">
            <label className="pp-onboard-label" htmlFor="auto-nl-prompt">
              想让伙伴自动帮你做什么？
            </label>
            <textarea
              ref={nlTextareaRef}
              id="auto-nl-prompt"
              autoFocus
              rows={4}
              className="pp-onboard-textarea pp-auto-ai-textarea"
              disabled={nlDrafting || nlApplying || nlDelegating}
              value={nlPrompt}
              placeholder={"直接写触发时机和想做的事，可粘贴飞书表格链接、定时时间、仓库或群名…\n例如：盯住飞书表格 https://xxx.feishu.cn/base/... 里状态为「待排查」的记录，自动排查并修复，提 PR 和回写表格先存草稿等我确认"}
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
            <div className="pp-auto-ai-pills" role="group" aria-label="常见示例">
              {AI_INSPIRATION_PILLS.map((pill) => (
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
              简单规则点「生成配置」即可预览启用；涉及复杂三方表头、多步脚本或需要边聊边配时，直接点左下角「交给伙伴对话配置」。
            </p>
          )}

          {nlDraft && (
            <div className="pp-auto-draft-card">
              <div className="pp-auto-draft-head">
                <span className="pp-nl-auto-kind-badge" data-kind={nlDraft.kind}>
                  {nlDraft.kind === "schedule" ? "定时执行" : nlDraft.kind === "watcher" ? "文件夹监听" : "事件触发"}
                </span>
                <input
                  type="text"
                  className="pp-onboard-input"
                  aria-label="规则名称"
                  value={nlEditedTitle}
                  disabled={nlApplying}
                  onChange={(e) => setNlEditedTitle(e.target.value)}
                />
              </div>

              <div className="pp-auto-draft-rows">
                <div className="pp-auto-draft-row">
                  <span className="pp-auto-draft-label">触发器</span>
                  <span className="pp-auto-draft-value">{nlDraft.triggerLabel}</span>
                </div>
                <div className="pp-auto-draft-row">
                  <span className="pp-auto-draft-label">任务</span>
                  <span className="pp-auto-draft-value">{nlTaskPreview}</span>
                </div>
              </div>

              <div className="pp-auto-draft-chips">
                <span className="pp-auto-draft-chip">
                  伙伴：{nlDraft.targetAgentName || "自动指派"}
                </span>
                {nlDraft.projectName && (
                  <span className="pp-auto-draft-chip">项目：{nlDraft.projectName}</span>
                )}
                {nlDraft.kind === "signal_flow" && nlDraft.signalFlow?.effectPolicy?.defaultWriteMode === "stage_for_review" && (
                  <span className="pp-auto-draft-chip">写操作先存草稿确认</span>
                )}
                {nlDraft.notifyChannelLabel && (
                  <span className="pp-auto-draft-chip">推送：{nlDraft.notifyChannelLabel}</span>
                )}
                <button
                  type="button"
                  className="pp-auto-inline-link"
                  style={{ marginLeft: "auto" }}
                  disabled={nlDelegating || nlApplying}
                  onClick={() => { void handleDelegateToPartner(); }}
                >
                  {nlDelegating ? "派发中…" : "交给伙伴继续完善 →"}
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
                    试跑结果：读取 <strong>{nlDryRunResult.totalFetched}</strong> 条 · 命中 <strong>{nlDryRunResult.matchedCount}</strong> 条 · 将触发 <strong>{nlDryRunResult.wouldDispatchCount}</strong> 条（未建任务）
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
                                ? "将触发"
                                : (s.skipReason || "跳过")}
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
              名称
              <span className="pp-onboard-optional">选填，留空自动生成</span>
            </label>
            <input
              id="auto-manual-title"
              type="text"
              className="pp-onboard-input"
              value={title}
              placeholder="例如：飞书缺陷自动排查"
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>

          {/* 2. Trigger */}
          <div className="pp-onboard-field">
            <div className="pp-auto-label-row">
              <label className="pp-onboard-label" htmlFor="auto-trigger-kind">
                触发器
                <span className="pp-onboard-optional">什么时候触发</span>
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
                  改为定时执行 →
                </button>
              )}
            </div>

            <CapsuleSelect
              id="auto-trigger-kind"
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
              {SOURCE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </CapsuleSelect>

            {sourceKind === "feishu_bitable" && (
              <>
                <div className="pp-auto-trigger-input-row">
                  <input
                    type="text"
                    className="pp-onboard-input"
                    value={feishuUrl}
                    placeholder="粘贴飞书多维表格或知识库表格链接（https://xxx.feishu.cn/base/...）"
                    onChange={(e) => setFeishuUrl(e.target.value)}
                  />
                  <Button
                    type="button"
                    variant="glass"
                    size="small"
                    disabled={inspecting || !feishuUrl.trim()}
                    onClick={() => { void handleInspectFeishu(); }}
                  >
                    {inspecting ? "探测中…" : "探测表头"}
                  </Button>
                </div>

                {feishuEndpoints.length > 1 && (
                  <CapsuleSelect
                    aria-label="飞书连接"
                    className="pp-onboard-select"
                    variant="compact"
                    selectedLabel={selectedFeishuEndpoint ? `飞书 · ${selectedFeishuEndpoint.label}` : "自动选择飞书连接"}
                    value={feishuEndpointId}
                    onChange={(e) => setFeishuEndpointId(e.target.value)}
                  >
                    <option value="">自动选择飞书连接</option>
                    {feishuEndpoints.map((ep) => (
                      <option key={ep.id} value={ep.id}>飞书 · {ep.label}</option>
                    ))}
                  </CapsuleSelect>
                )}

                {inspectedFields.length > 0 && (
                  <div className="pp-auto-field-chips">
                    <span className="pp-auto-field-chips-label">点击字段添加筛选：</span>
                    {inspectedFields.slice(0, 10).map((f) => (
                      <button
                        key={f.fieldName}
                        type="button"
                        className="pp-auto-field-chip"
                        onClick={() => setFieldPredicates((prev) => [...prev, { field: f.fieldName, op: "eq", value: "" }])}
                      >
                        + {f.fieldName}
                      </button>
                    ))}
                  </div>
                )}
              </>
            )}

            {sourceKind === "connector_event" && (
              <div className="pp-auto-modal-grid">
                <CapsuleSelect
                  aria-label="外部渠道连接"
                  className="pp-onboard-select"
                  variant="compact"
                  selectedLabel={selectedConnectorEndpoint ? `${selectedConnectorEndpoint.platform} · ${selectedConnectorEndpoint.label}` : "全部已连接渠道"}
                  value={connectorEndpointId}
                  onChange={(e) => setConnectorEndpointId(e.target.value)}
                >
                  <option value="">全部已连接渠道</option>
                  {endpoints.filter((ep) => ep.enabled).map((ep) => (
                    <option key={ep.id} value={ep.id}>{ep.platform} · {ep.label}</option>
                  ))}
                </CapsuleSelect>
                <input
                  type="text"
                  className="pp-onboard-input"
                  value={connectorChatId}
                  placeholder="群 / 会话 ID（留空监听全部）"
                  onChange={(e) => setConnectorChatId(e.target.value)}
                />
              </div>
            )}

            {sourceKind === "github_repo" && (
              <div className={githubEndpoints.length > 1 ? "pp-auto-modal-grid" : undefined}>
                <input
                  type="text"
                  className="pp-onboard-input"
                  value={githubRepo}
                  placeholder="仓库地址，例如 owner/repo"
                  onChange={(e) => setGithubRepo(e.target.value)}
                />
                {githubEndpoints.length > 1 && (
                  <CapsuleSelect
                    aria-label="GitHub 账号"
                    className="pp-onboard-select"
                    variant="compact"
                    selectedLabel={selectedGithubEndpoint ? selectedGithubEndpoint.label : "选择 GitHub 连接"}
                    value={githubEndpointId}
                    onChange={(e) => setGithubEndpointId(e.target.value)}
                  >
                    {githubEndpoints.map((ep) => (
                      <option key={ep.id} value={ep.id}>{ep.label}</option>
                    ))}
                  </CapsuleSelect>
                )}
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
                placeholder="本地文件夹绝对路径，例如 /Users/you/Downloads"
                onChange={(e) => setFolderPath(e.target.value)}
              />
            )}

            {sourceKind === "micro_tool" && (
              enabledMicroTools.length > 0 ? (
                <CapsuleSelect
                  aria-label="数据采集小工具"
                  className="pp-onboard-select"
                  variant="compact"
                  selectedLabel={selectedSourceTool ? selectedSourceTool.title : "选择小工具"}
                  value={sourceToolId}
                  onChange={(e) => setSourceToolId(e.target.value)}
                >
                  <option value="">选择小工具…</option>
                  {enabledMicroTools.map((t) => (
                    <option key={t.id} value={t.id}>{t.title}</option>
                  ))}
                </CapsuleSelect>
              ) : (
                <div className="pp-auto-readonly-note">
                  当前还没有自定义小工具。可以先切换到「一句话新建」，点击「交给伙伴对话配置」让伙伴帮你写一个。
                </div>
              )
            )}

            {sourceKind === "webhook" && (
              <div className="pp-auto-readonly-note">
                保存后可向本地回调地址 <code>/api/webhooks/signal/{webhookSlug || "your-slug"}</code> 推送 JSON 事件。
              </div>
            )}

            {/* Lightweight optional field filters */}
            {fieldPredicates.length > 0 && (
              <div className="pp-auto-predicate-list">
                {fieldPredicates.map((pred, idx) => {
                  const valueless = pred.op === "empty" || pred.op === "not_empty";
                  const opLabel = FIELD_OPS.find((o) => o.value === pred.op)?.label ?? "等于";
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
                        placeholder="字段名，如 状态"
                        onChange={(e) => setFieldPredicates((prev) => prev.map((p, i) => (i === idx ? { ...p, field: e.target.value } : p)))}
                      />
                      <CapsuleSelect
                        aria-label="筛选条件"
                        className="pp-onboard-select"
                        variant="compact"
                        selectedLabel={opLabel}
                        value={pred.op}
                        onChange={(e) => setFieldPredicates((prev) => prev.map((p, i) => (i === idx ? { ...p, op: e.target.value as SignalFieldOp } : p)))}
                      >
                        {FIELD_OPS.map((o) => (
                          <option key={o.value} value={o.value}>{o.label}</option>
                        ))}
                      </CapsuleSelect>
                      {!valueless && (
                        <input
                          type="text"
                          className="pp-onboard-input"
                          value={String(pred.value ?? "")}
                          placeholder="匹配值，如 待排查"
                          onChange={(e) => setFieldPredicates((prev) => prev.map((p, i) => (i === idx ? { ...p, value: e.target.value } : p)))}
                        />
                      )}
                      <button
                        type="button"
                        className="pp-auto-predicate-remove"
                        aria-label="移除筛选条件"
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
                + 添加字段筛选条件
              </button>
            </div>
          </div>

          {/* 3. Task instruction */}
          {targetKind !== "run_micro_tool" && targetKind !== "execute_action" && (
            <div className="pp-onboard-field">
              <label className="pp-onboard-label" htmlFor="auto-task-prompt">
                任务说明
                <span className="pp-onboard-optional">触发后让伙伴做什么</span>
              </label>
              <textarea
                id="auto-task-prompt"
                rows={4}
                className="pp-onboard-textarea"
                value={promptTemplate}
                placeholder="像平时派活一样自然描述，例如：先排查问题根因，在隔离工作区修复并跑通测试；完成后整理修复结论，把提 PR 和更新飞书表格状态暂存到草稿箱等我确认。"
                onChange={(e) => setPromptTemplate(e.target.value)}
              />
            </div>
          )}

          {/* 4. Single clean review switch */}
          <div className="pp-auto-flat-switch">
            <div className="pp-auto-flat-switch-copy">
              <span className="pp-auto-flat-switch-title">对外写操作先存草稿，等我确认收尾</span>
              <span className="pp-auto-flat-switch-sub">
                提 PR、改飞书表格、发群回复等会打包到收尾清单里，不中途打断也不盲目外发
              </span>
            </div>
            <Switch
              checked={writeMode === "stage_for_review"}
              aria-label="对外写操作先存草稿"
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
              <span>更多设置</span>
              {!showAdvanced && advancedCount > 0 && (
                <span className="pp-auto-advanced-badge">已设 {advancedCount} 项</span>
              )}
            </button>

            {showAdvanced && (
              <div className="pp-project-advanced-body">
                <div className="pp-auto-modal-grid">
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label" htmlFor="auto-adv-agent">负责伙伴</label>
                    <CapsuleSelect
                      id="auto-adv-agent"
                      className="pp-onboard-select"
                      variant="compact"
                      selectedLabel={selectedAgent ? selectedAgent.name : "自动指派"}
                      value={ownerAgentId}
                      onChange={(e) => setOwnerAgentId(e.target.value)}
                    >
                      <option value="">自动指派</option>
                      {activeAgents.map((a) => (
                        <option key={a.id} value={a.id}>{a.name}</option>
                      ))}
                    </CapsuleSelect>
                  </div>

                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label" htmlFor="auto-adv-project">所属项目</label>
                    <CapsuleSelect
                      id="auto-adv-project"
                      className="pp-onboard-select"
                      variant="compact"
                      selectedLabel={selectedProject ? selectedProject.name : "不归属项目"}
                      value={projectId}
                      onChange={(e) => setProjectId(e.target.value)}
                    >
                      <option value="">不归属项目</option>
                      {activeProjects.map((p) => (
                        <option key={p.id} value={p.id}>{p.name}</option>
                      ))}
                    </CapsuleSelect>
                  </div>
                </div>

                <div className="pp-auto-modal-grid">
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label" htmlFor="auto-adv-include">包含关键词</label>
                    <input
                      id="auto-adv-include"
                      type="text"
                      className="pp-onboard-input"
                      value={textPattern}
                      placeholder="选填，支持正则"
                      onChange={(e) => setTextPattern(e.target.value)}
                    />
                  </div>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label" htmlFor="auto-adv-exclude">排除关键词</label>
                    <input
                      id="auto-adv-exclude"
                      type="text"
                      className="pp-onboard-input"
                      value={excludePattern}
                      placeholder="选填，支持正则"
                      onChange={(e) => setExcludePattern(e.target.value)}
                    />
                  </div>
                </div>

                <div className="pp-auto-modal-grid">
                  {canManualDryRun && (
                    <div className="pp-onboard-field">
                      <label className="pp-onboard-label" htmlFor="auto-adv-interval">检查间隔（秒）</label>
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
                    <label className="pp-onboard-label" htmlFor="auto-adv-dedup">重复变化处理</label>
                    <CapsuleSelect
                      id="auto-adv-dedup"
                      className="pp-onboard-select"
                      variant="compact"
                      selectedLabel={selectedDedupLabel}
                      value={dedupMode}
                      onChange={(e) => setDedupMode(e.target.value as SignalDedupMode)}
                    >
                      {DEDUP_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </CapsuleSelect>
                  </div>
                </div>

                <div className="pp-auto-modal-grid">
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label" htmlFor="auto-adv-conc">同时运行上限</label>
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
                    <label className="pp-onboard-label" htmlFor="auto-adv-daily">每日触发上限</label>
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
                  <label className="pp-onboard-label" htmlFor="auto-adv-target-mode">执行方式</label>
                  <CapsuleSelect
                    id="auto-adv-target-mode"
                    className="pp-onboard-select"
                    variant="compact"
                    selectedLabel={selectedTargetModeLabel}
                    value={targetKind}
                    onChange={(e) => setTargetKind(e.target.value as SignalTargetConfig["kind"])}
                  >
                    {TARGET_MODE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                    {preservedExecuteTarget && (
                      <option value="execute_action">直接执行/暂存外部动作</option>
                    )}
                  </CapsuleSelect>
                </div>

                {targetKind === "run_micro_tool" && (
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label" htmlFor="auto-adv-target-tool">执行小工具</label>
                    <CapsuleSelect
                      id="auto-adv-target-tool"
                      className="pp-onboard-select"
                      variant="compact"
                      selectedLabel={selectedTargetTool ? selectedTargetTool.title : "选择小工具"}
                      value={targetToolId}
                      onChange={(e) => setTargetToolId(e.target.value)}
                    >
                      <option value="">选择小工具…</option>
                      {enabledMicroTools.map((t) => (
                        <option key={t.id} value={t.id}>{t.title}</option>
                      ))}
                    </CapsuleSelect>
                  </div>
                )}

                {targetKind === "write_knowledge" && (
                  <div className="pp-auto-modal-grid">
                    <div className="pp-onboard-field">
                      <label className="pp-onboard-label" htmlFor="auto-adv-wiki-dest">写入去向</label>
                      <CapsuleSelect
                        id="auto-adv-wiki-dest"
                        className="pp-onboard-select"
                        variant="compact"
                        selectedLabel={wikiDest === "project_wiki" ? "项目 Wiki 文档" : "长期记忆"}
                        value={wikiDest}
                        onChange={(e) => setWikiDest(e.target.value as "project_wiki" | "memory")}
                      >
                        <option value="project_wiki">项目 Wiki 文档</option>
                        <option value="memory">长期记忆</option>
                      </CapsuleSelect>
                    </div>
                    {wikiDest === "project_wiki" && (
                      <div className="pp-onboard-field">
                        <label className="pp-onboard-label" htmlFor="auto-adv-wiki-path">文档路径</label>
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

                {sourceKind === "feishu_bitable" && (
                  <div className="pp-auto-modal-grid">
                    <div className="pp-onboard-field">
                      <label className="pp-onboard-label" htmlFor="auto-adv-table-id">
                        指定数据表 ID
                        <span className="pp-onboard-optional">选填</span>
                      </label>
                      <input
                        id="auto-adv-table-id"
                        type="text"
                        className="pp-onboard-input"
                        value={feishuTableId}
                        placeholder="留空自动识别"
                        onChange={(e) => setFeishuTableId(e.target.value)}
                      />
                    </div>
                    <div className="pp-onboard-field">
                      <label className="pp-onboard-label" htmlFor="auto-adv-view-id">
                        指定视图 ID
                        <span className="pp-onboard-optional">选填</span>
                      </label>
                      <input
                        id="auto-adv-view-id"
                        type="text"
                        className="pp-onboard-input"
                        value={feishuViewId}
                        placeholder="留空拉取全表"
                        onChange={(e) => setFeishuViewId(e.target.value)}
                      />
                    </div>
                  </div>
                )}

                {sourceKind === "webhook" && (
                  <div className="pp-auto-modal-grid">
                    <div className="pp-onboard-field">
                      <label className="pp-onboard-label" htmlFor="auto-adv-slug">回调路径标识</label>
                      <input
                        id="auto-adv-slug"
                        type="text"
                        className="pp-onboard-input"
                        value={webhookSlug}
                        onChange={(e) => setWebhookSlug(e.target.value)}
                      />
                    </div>
                    <div className="pp-onboard-field">
                      <label className="pp-onboard-label" htmlFor="auto-adv-secret">验签密钥（选填）</label>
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
                      <span className="pp-auto-flat-switch-title">包含未 @ 机器人的群消息</span>
                      <span className="pp-auto-flat-switch-sub">关闭后仅在明确 @ 伙伴时触发</span>
                    </div>
                    <Switch
                      checked={includeNonMention}
                      aria-label="包含未 @ 机器人的群消息"
                      onChange={(e) => setIncludeNonMention(e.target.checked)}
                    />
                  </div>
                )}

                {canManualDryRun && sourceKind !== "web_url" && (
                  <div className="pp-auto-flat-switch">
                    <div className="pp-auto-flat-switch-copy">
                      <span className="pp-auto-flat-switch-title">首次启用不追溯历史旧数据</span>
                      <span className="pp-auto-flat-switch-sub">开启后先记住当前内容，只处理后续新增或变化</span>
                    </div>
                    <Switch
                      checked={seedExisting}
                      aria-label="首次启用不追溯历史旧数据"
                      onChange={(e) => setSeedExisting(e.target.checked)}
                    />
                  </div>
                )}

                <div className="pp-auto-flat-switch">
                  <div className="pp-auto-flat-switch-copy">
                    <span className="pp-auto-flat-switch-title">触发前用轻量 AI 二次筛查</span>
                    <span className="pp-auto-flat-switch-sub">过滤闲聊与噪音，仅对真正值得处理的内容建任务</span>
                  </div>
                  <Switch
                    checked={aiTriageEnabled}
                    aria-label="触发前用轻量 AI 二次筛查"
                    onChange={(e) => setAiTriageEnabled(e.target.checked)}
                  />
                </div>

                {aiTriageEnabled && (
                  <input
                    type="text"
                    className="pp-onboard-input"
                    value={aiTriageInstruction}
                    placeholder="判断标准，例如：仅当消息包含明确报错或客户投诉时放行"
                    onChange={(e) => setAiTriageInstruction(e.target.value)}
                  />
                )}

                {stagedTemplates.length > 0 && (
                  <div className="pp-auto-readonly-link">
                    <span className="pp-auto-readonly-link-copy">
                      已附带 {stagedTemplates.length} 项收尾草稿建议（{stagedTemplates.map((t) => t.title).join("、")}）
                    </span>
                    <button
                      type="button"
                      className="pp-auto-inline-link"
                      onClick={() => setStagedTemplates([])}
                    >
                      清空
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          {manualError && (
            <div className="pp-auto-inline-error" role="alert">{manualError}</div>
          )}

          {dryRunResult && (
            <div className="pp-auto-dryrun-box">
              <div className="pp-auto-dryrun-summary">
                试跑结果：读取 <strong>{dryRunResult.totalFetched}</strong> 条 · 命中 <strong>{dryRunResult.matchedCount}</strong> 条 · 将触发 <strong>{dryRunResult.wouldDispatchCount}</strong> 条（未建任务）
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
                            ? `将触发（${s.resolvedTargetPreview || "任务"}）`
                            : (s.skipReason || "跳过")}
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
