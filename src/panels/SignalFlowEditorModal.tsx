import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { Button, Modal } from "../../packages/ui/index.js";
import type {
  AgentProfile,
  PlatformEndpoint,
  SignalAutonomyLevel,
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
  StagedActionType,
  TaskProject,
  ToolRegistryRecord,
} from "../../packages/agent/protocol.ts";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

export interface SignalFlowEditorModalProps {
  open: boolean;
  initialFlow?: SignalFlowRule | SignalFlowRuleInput | null;
  defaultProjectId?: string;
  projects: readonly TaskProject[];
  agents: readonly AgentProfile[];
  endpoints: readonly PlatformEndpoint[];
  tools?: readonly ToolRegistryRecord[];
  onClose: () => void;
  onSaved: (saved: SignalFlowRule) => Promise<void> | void;
}

const SOURCE_OPTIONS: Array<{ value: SignalSourceKind; label: string; hint: string }> = [
  { value: "feishu_bitable", label: "飞书多维表格", hint: "周期增量拉取多维表格/知识库表格记录，支持表头探测与精确字段筛选" },
  { value: "connector_event", label: "外部渠道消息（实时）", hint: "监听飞书群、企微、钉钉、微信、Slack 等实时消息事件" },
  { value: "micro_tool", label: "0-Token 微工具轮询", hint: "用本地微工具对接任意三方 API / 内部系统，返回标准记录列表" },
  { value: "github_repo", label: "GitHub 仓库动态", hint: "监听仓库新 Issue、PR 与评论" },
  { value: "web_url", label: "网页内容变更", hint: "按 SHA-1 指纹检测网页/接口正文变化" },
  { value: "folder", label: "本地文件夹", hint: "监测指定目录的新增或更新文件" },
  { value: "webhook", label: "Webhook 回调", hint: "接收外部系统主动推送的 JSON 事件" },
];

const TARGET_OPTIONS: Array<{ value: SignalTargetConfig["kind"]; label: string }> = [
  { value: "wake_or_create_matter", label: "续接已有任务 / 自动建新任务（推荐）" },
  { value: "create_matter", label: "每次新建独立任务（Matter）" },
  { value: "write_knowledge", label: "沉淀写入项目 Wiki / 长期记忆" },
  { value: "run_micro_tool", label: "直接运行 0-Token 微工具（不唤起大模型）" },
  { value: "execute_action", label: "直接触发或暂存外部写动作" },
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

const STAGED_TEMPLATE_PRESETS: Array<{ label: string; template: StagedActionTemplate }> = [
  {
    label: "+ 提 Pull Request",
    template: {
      actionType: "git_create_pr",
      title: "推送修复分支并创建 PR",
      paramsTemplate: { title: "fix: {{title}}", body: "来源：{{url}}\n\n{{summary}}" },
      defaultSelected: true,
    },
  },
  {
    label: "+ 回写飞书表格状态",
    template: {
      actionType: "feishu_bitable_update",
      title: "更新飞书表格记录状态",
      paramsTemplate: {
        urlOrToken: "{{originRef.urlOrToken}}",
        tableId: "{{originRef.tableId}}",
        recordId: "{{originRef.recordId}}",
        fields: { 状态: "待验证", 处理说明: "{{summary}}", PR链接: "{{prUrl}}" },
      },
      defaultSelected: true,
    },
  },
  {
    label: "+ 回复原外部群/线程",
    template: {
      actionType: "connector_reply",
      title: "回复原渠道通知处理结果",
      paramsTemplate: {
        endpointId: "{{originRef.endpointId}}",
        externalChatId: "{{originRef.externalChatId}}",
        replyToMessageId: "{{originRef.externalMessageId}}",
        text: "已完成处理：{{summary}}\n{{prUrl}}",
      },
      defaultSelected: true,
    },
  },
  {
    label: "+ 写入项目 Wiki",
    template: {
      actionType: "project_wiki_write",
      title: "将结论沉淀写入项目 Wiki",
      paramsTemplate: {
        projectId: "{{projectId}}",
        relativePath: "notes/{{entityKey}}.md",
        content: "# {{title}}\n\n{{summary}}",
      },
      defaultSelected: true,
    },
  },
];

export function SignalFlowEditorModal({
  open,
  initialFlow,
  defaultProjectId,
  projects,
  agents,
  endpoints,
  tools = [],
  onClose,
  onSaved,
}: SignalFlowEditorModalProps) {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [projectId, setProjectId] = useState("");
  const [sourceKind, setSourceKind] = useState<SignalSourceKind>("feishu_bitable");

  // Source params
  const [feishuEndpointId, setFeishuEndpointId] = useState("");
  const [feishuUrl, setFeishuUrl] = useState("");
  const [feishuTableId, setFeishuTableId] = useState("");
  const [feishuViewId, setFeishuViewId] = useState("");
  const [feishuTitleField, setFeishuTitleField] = useState("");
  const [pollIntervalSec, setPollIntervalSec] = useState(180);
  const [seedExisting, setSeedExisting] = useState(true);
  const [schemaFields, setSchemaFields] = useState<string[]>([]);
  const [schemaTables, setSchemaTables] = useState<Array<{ tableId: string; name: string }>>([]);
  const [schemaViews, setSchemaViews] = useState<Array<{ viewId: string; viewName: string }>>([]);
  const [inspectingSchema, setInspectingSchema] = useState(false);

  const [connPlatform, setConnPlatform] = useState("feishu");
  const [connEndpointId, setConnEndpointId] = useState("");
  const [connChatId, setConnChatId] = useState("");
  const [connIncludeNonMention, setConnIncludeNonMention] = useState(true);

  const [sourceToolId, setSourceToolId] = useState("");
  const [ghEndpointId, setGhEndpointId] = useState("");
  const [ghRepo, setGhRepo] = useState("");
  const [webUrl, setWebUrl] = useState("");
  const [webSelector, setWebSelector] = useState("");
  const [folderPath, setFolderPath] = useState("");
  const [webhookSlug, setWebhookSlug] = useState("");

  // Stage 2: Filter & Governor
  const [predicates, setPredicates] = useState<SignalFieldPredicate[]>([]);
  const [textPattern, setTextPattern] = useState("");
  const [excludePattern, setExcludePattern] = useState("");
  const [aiTriageEnabled, setAiTriageEnabled] = useState(false);
  const [aiTriageInstruction, setAiTriageInstruction] = useState("");
  const [dedupMode, setDedupMode] = useState<SignalDedupMode>("on_change_update_linked");
  const [maxConcurrentActive, setMaxConcurrentActive] = useState(2);
  const [maxDispatchPerRun, setMaxDispatchPerRun] = useState(5);
  const [dailyDispatchLimit, setDailyDispatchLimit] = useState(30);
  const [batchWindowSec, setBatchWindowSec] = useState(0);

  // Stage 3: Target
  const [targetKind, setTargetKind] = useState<SignalTargetConfig["kind"]>("wake_or_create_matter");
  const [targetAgentId, setTargetAgentId] = useState("");
  const [autonomyLevel, setAutonomyLevel] = useState<SignalAutonomyLevel>("L2_isolated_work");
  const [promptTemplate, setPromptTemplate] = useState("");
  const [targetToolId, setTargetToolId] = useState("");
  const [knowledgeDest, setKnowledgeDest] = useState<"project_wiki" | "memory">("project_wiki");
  const [wikiPath, setWikiPath] = useState("");
  const [directActionType, setDirectActionType] = useState<StagedActionType>("connector_reply");
  const [directActionParamsJson, setDirectActionParamsJson] = useState("{}");

  // Stage 4: Effect policy & write-back templates
  const [defaultWriteMode, setDefaultWriteMode] = useState<SignalEffectWriteMode>("stage_for_review");
  const [stagedTemplates, setStagedTemplates] = useState<StagedActionTemplate[]>([]);

  // Dry-run & save state
  const [dryRunning, setDryRunning] = useState(false);
  const [dryRunResult, setDryRunResult] = useState<SignalFlowDryRunResult | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setDryRunResult(null);
    setSchemaFields([]);
    setSchemaTables([]);
    setSchemaViews([]);

    const f = initialFlow;
    setTitle(f?.title ?? "");
    setDescription(f?.description ?? "");
    setProjectId((f?.projectId ?? defaultProjectId ?? "") || "");

    const src = f?.source ?? { kind: "feishu_bitable" as const, urlOrToken: "", pollIntervalSec: 180, seedExisting: true };
    setSourceKind(src.kind);
    if (src.kind === "feishu_bitable") {
      setFeishuEndpointId(src.endpointId ?? "");
      setFeishuUrl(src.urlOrToken ?? "");
      setFeishuTableId(src.tableId ?? "");
      setFeishuViewId(src.viewId ?? "");
      setFeishuTitleField(src.titleField ?? "");
      setPollIntervalSec(src.pollIntervalSec ?? 180);
      setSeedExisting(src.seedExisting !== false);
    } else if (src.kind === "connector_event") {
      setConnPlatform(src.platform ?? "feishu");
      setConnEndpointId(src.endpointId ?? "");
      setConnChatId(src.externalChatId ?? "");
      setConnIncludeNonMention(src.includeNonMention !== false);
    } else if (src.kind === "micro_tool") {
      setSourceToolId(src.toolId ?? "");
      setPollIntervalSec(src.pollIntervalSec ?? 180);
      setSeedExisting(Boolean(src.seedExisting));
    } else if (src.kind === "github_repo") {
      setGhEndpointId(src.endpointId ?? "");
      setGhRepo(src.repo ?? "");
      setPollIntervalSec(src.pollIntervalSec ?? 120);
      setSeedExisting(src.seedExisting !== false);
    } else if (src.kind === "web_url") {
      setWebUrl(src.url ?? "");
      setWebSelector(src.selector ?? "");
      setPollIntervalSec(src.pollIntervalSec ?? 600);
    } else if (src.kind === "folder") {
      setFolderPath(src.folderPath ?? "");
    } else if (src.kind === "webhook") {
      setWebhookSlug(src.pathSlug ?? "");
    }

    setPredicates(f?.filter?.fieldPredicates ? [...f.filter.fieldPredicates] : []);
    setTextPattern(f?.filter?.textPattern ?? "");
    setExcludePattern(f?.filter?.excludePattern ?? "");
    setAiTriageEnabled(Boolean(f?.filter?.aiTriageEnabled));
    setAiTriageInstruction(f?.filter?.aiTriageInstruction ?? "");

    setDedupMode(f?.governor?.dedupMode ?? "on_change_update_linked");
    setMaxConcurrentActive(f?.governor?.maxConcurrentActive ?? 2);
    setMaxDispatchPerRun(f?.governor?.maxDispatchPerRun ?? 5);
    setDailyDispatchLimit(f?.governor?.dailyDispatchLimit ?? 30);
    setBatchWindowSec(f?.governor?.batchWindowSec ?? 0);

    const tgt = f?.target ?? { kind: "wake_or_create_matter" as const, autonomyLevel: "L2_isolated_work" as const };
    setTargetKind(tgt.kind);
    if (tgt.kind === "create_matter" || tgt.kind === "wake_or_create_matter") {
      setTargetAgentId(tgt.ownerAgentId ?? "");
      setAutonomyLevel(tgt.autonomyLevel ?? "L2_isolated_work");
      setPromptTemplate(tgt.promptTemplate ?? "");
    } else if (tgt.kind === "run_micro_tool") {
      setTargetToolId(tgt.toolId ?? "");
    } else if (tgt.kind === "write_knowledge") {
      setKnowledgeDest(tgt.destination ?? "project_wiki");
      setWikiPath(tgt.wikiPath ?? "");
      setTargetAgentId(tgt.agentId ?? "");
      setPromptTemplate(tgt.promptTemplate ?? "");
    } else if (tgt.kind === "execute_action") {
      setDirectActionType(tgt.actionType);
      setDirectActionParamsJson(JSON.stringify(tgt.paramsTemplate ?? {}, null, 2));
    }

    setDefaultWriteMode(f?.effectPolicy?.defaultWriteMode ?? "stage_for_review");
    setStagedTemplates(f?.effectPolicy?.stagedActionTemplates ? [...f.effectPolicy.stagedActionTemplates] : []);
  }, [open, initialFlow, defaultProjectId]);

  const feishuEndpoints = endpoints.filter((e) => e.platform === "feishu");
  const ghEndpoints = endpoints.filter((e) => e.platform === "github");

  const buildFlowInput = (): SignalFlowRuleInput => {
    let source: SignalSourceConfig;
    if (sourceKind === "feishu_bitable") {
      source = {
        kind: "feishu_bitable",
        ...(feishuEndpointId ? { endpointId: feishuEndpointId } : {}),
        urlOrToken: feishuUrl.trim(),
        ...(feishuTableId.trim() ? { tableId: feishuTableId.trim() } : {}),
        ...(feishuViewId.trim() ? { viewId: feishuViewId.trim() } : {}),
        ...(feishuTitleField.trim() ? { titleField: feishuTitleField.trim() } : {}),
        pollIntervalSec,
        seedExisting,
      };
    } else if (sourceKind === "connector_event") {
      source = {
        kind: "connector_event",
        ...(connPlatform ? { platform: connPlatform } : {}),
        ...(connEndpointId ? { endpointId: connEndpointId } : {}),
        ...(connChatId.trim() ? { externalChatId: connChatId.trim() } : {}),
        includeNonMention: connIncludeNonMention,
        ignoreLocalBots: true,
      };
    } else if (sourceKind === "micro_tool") {
      source = {
        kind: "micro_tool",
        toolId: sourceToolId,
        pollIntervalSec,
        seedExisting,
      };
    } else if (sourceKind === "github_repo") {
      source = {
        kind: "github_repo",
        endpointId: ghEndpointId || ghEndpoints[0]?.id || "",
        repo: ghRepo.trim(),
        events: ["issues_opened", "issue_comments"],
        ignoreSelf: true,
        pollIntervalSec,
        seedExisting,
      };
    } else if (sourceKind === "web_url") {
      source = {
        kind: "web_url",
        url: webUrl.trim(),
        ...(webSelector.trim() ? { selector: webSelector.trim() } : {}),
        pollIntervalSec,
      };
    } else if (sourceKind === "folder") {
      source = {
        kind: "folder",
        folderPath: folderPath.trim(),
      };
    } else {
      source = {
        kind: "webhook",
        ...(webhookSlug.trim() ? { pathSlug: webhookSlug.trim() } : {}),
      };
    }

    let target: SignalTargetConfig;
    if (targetKind === "run_micro_tool") {
      target = { kind: "run_micro_tool", toolId: targetToolId };
    } else if (targetKind === "write_knowledge") {
      target = {
        kind: "write_knowledge",
        destination: knowledgeDest,
        ...(projectId ? { projectId } : {}),
        ...(wikiPath.trim() ? { wikiPath: wikiPath.trim() } : {}),
        ...(targetAgentId ? { agentId: targetAgentId } : {}),
        ...(promptTemplate.trim() ? { promptTemplate: promptTemplate.trim() } : {}),
        stageForReview: defaultWriteMode === "stage_for_review",
      };
    } else if (targetKind === "execute_action") {
      let parsedParams: Record<string, unknown> = {};
      try {
        parsedParams = JSON.parse(directActionParamsJson || "{}") as Record<string, unknown>;
      } catch {
        throw new Error("动作参数模板 JSON 格式有误。");
      }
      target = {
        kind: "execute_action",
        actionType: directActionType,
        paramsTemplate: parsedParams,
        stageForReview: defaultWriteMode === "stage_for_review",
      };
    } else {
      target = {
        kind: targetKind,
        ...(projectId ? { projectId } : {}),
        ...(targetAgentId ? { ownerAgentId: targetAgentId } : {}),
        autonomyLevel,
        ...(promptTemplate.trim() ? { promptTemplate: promptTemplate.trim() } : {}),
      };
    }

    const cleanPredicates = predicates.filter((p) => p.field.trim().length > 0);
    return {
      ...(initialFlow && "id" in initialFlow && initialFlow.id ? { id: initialFlow.id } : {}),
      title: title.trim() || "未命名连线流",
      ...(description.trim() ? { description: description.trim() } : {}),
      projectId: projectId || null,
      enabled: initialFlow && "enabled" in initialFlow ? Boolean(initialFlow.enabled) : true,
      source,
      filter: {
        ...(cleanPredicates.length > 0 ? { fieldPredicates: cleanPredicates } : {}),
        ...(textPattern.trim() ? { textPattern: textPattern.trim() } : {}),
        ...(excludePattern.trim() ? { excludePattern: excludePattern.trim() } : {}),
        ...(aiTriageEnabled ? { aiTriageEnabled: true, ...(aiTriageInstruction.trim() ? { aiTriageInstruction: aiTriageInstruction.trim() } : {}) } : {}),
      },
      governor: {
        dedupMode,
        maxConcurrentActive,
        maxDispatchPerRun,
        dailyDispatchLimit,
        cooldownSec: 0,
        batchWindowSec,
      },
      target,
      effectPolicy: {
        defaultWriteMode,
        ...(stagedTemplates.length > 0 ? { stagedActionTemplates: stagedTemplates } : {}),
      },
    };
  };

  const handleInspectFeishuSchema = async () => {
    if (!feishuUrl.trim() || inspectingSchema) return;
    setInspectingSchema(true);
    setError(null);
    try {
      const res = await workspaceRpc<{
        ok: boolean;
        title?: string;
        activeTableId?: string;
        activeViewId?: string;
        tables?: Array<{ tableId: string; name: string }>;
        views?: Array<{ viewId: string; viewName: string }>;
        fields?: Array<{ fieldName: string }>;
        guidance?: { message?: string };
      }>("feishu_bitable_inspect", {
        urlOrToken: feishuUrl.trim(),
        ...(feishuEndpointId ? { endpointId: feishuEndpointId } : {}),
        ...(feishuTableId.trim() ? { tableId: feishuTableId.trim() } : {}),
        ...(feishuViewId.trim() ? { viewId: feishuViewId.trim() } : {}),
        sampleCount: 3,
      });
      if (!res.ok) {
        setError(res.guidance?.message || "探测表头失败，请检查飞书连接器权限。");
        return;
      }
      if (!title.trim() && res.title) setTitle(`${res.title} · 连线流`);
      if (res.activeTableId) setFeishuTableId(res.activeTableId);
      if (res.activeViewId) setFeishuViewId(res.activeViewId);
      setSchemaTables(res.tables ?? []);
      setSchemaViews(res.views ?? []);
      setSchemaFields((res.fields ?? []).map((f) => f.fieldName));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setInspectingSchema(false);
    }
  };

  const handleDryRun = async () => {
    if (dryRunning) return;
    setDryRunning(true);
    setError(null);
    setDryRunResult(null);
    try {
      const flow = buildFlowInput();
      const res = await workspaceRpc<SignalFlowDryRunResult>("signal_flow_dry_run", { flow, limit: 6 });
      setDryRunResult(res);
      if (!res.ok && res.error) setError(res.error);
      if (res.schemaHints?.fields?.length && schemaFields.length === 0) {
        setSchemaFields(res.schemaHints.fields);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDryRunning(false);
    }
  };

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const flow = buildFlowInput();
      if (flow.source.kind === "feishu_bitable" && !flow.source.urlOrToken) {
        throw new Error("请填写飞书多维表格链接或 Token。");
      }
      if (flow.source.kind === "micro_tool" && !flow.source.toolId) {
        throw new Error("请选择用作数据源的微工具。");
      }
      if (flow.target.kind === "run_micro_tool" && !flow.target.toolId) {
        throw new Error("请选择要触发的目标微工具。");
      }
      const saved = await workspaceRpc<SignalFlowRule>("signal_flow_upsert", { flow });
      await Promise.resolve(onSaved(saved));
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const fieldStyle = {
    width: "100%",
    padding: "6px 9px",
    borderRadius: 8,
    border: "1px solid var(--border)",
    background: "var(--bg)",
    color: "var(--fg)",
    fontSize: 12.5,
  } as const;

  const sectionStyle = {
    border: "1px solid var(--border)",
    borderRadius: 10,
    padding: "10px 12px",
    background: "var(--surface)",
    display: "flex",
    flexDirection: "column",
    gap: 8,
  } as const;

  return (
    <Modal
      open={open}
      onCancel={onClose}
      title={initialFlow && "id" in initialFlow && initialFlow.id ? "编辑可组合连线流" : "新建可组合连线流"}
      style={{ width: 720, maxWidth: "92vw" }}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 12, maxHeight: "74vh", overflowY: "auto", paddingRight: 4 }}>
        {/* Basic title & project */}
        <div style={{ display: "grid", gridTemplateColumns: "1.4fr 1fr", gap: 10 }}>
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>连线流名称</div>
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="例如：飞书缺陷台账自动排查与回写"
              style={fieldStyle}
            />
          </div>
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>默认归属项目（可选）</div>
            <select value={projectId} onChange={(e) => setProjectId(e.target.value)} style={fieldStyle}>
              <option value="">不限定项目（全局）</option>
              {projects.filter((p) => !p.archived).map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
          </div>
        </div>

        {/* Stage 1: Source */}
        <div style={sectionStyle}>
          <div style={{ fontSize: 12.5, fontWeight: 700 }}>① 当 · 数据源（只管把外部变化接进来）</div>
          <select
            value={sourceKind}
            onChange={(e) => setSourceKind(e.target.value as SignalSourceKind)}
            style={fieldStyle}
          >
            {SOURCE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label} — {opt.hint}</option>
            ))}
          </select>

          {sourceKind === "feishu_bitable" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div style={{ display: "flex", gap: 6 }}>
                <input
                  value={feishuUrl}
                  onChange={(e) => setFeishuUrl(e.target.value)}
                  placeholder="粘贴飞书多维表格或知识库嵌入表格链接（https://xxx.feishu.cn/base/...）"
                  style={{ ...fieldStyle, flex: 1 }}
                />
                <Button variant="glass" size="small" disabled={inspectingSchema || !feishuUrl.trim()} onClick={() => { void handleInspectFeishuSchema(); }}>
                  {inspectingSchema ? "探测中…" : "探测表头"}
                </Button>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8 }}>
                {feishuEndpoints.length > 0 && (
                  <select value={feishuEndpointId} onChange={(e) => setFeishuEndpointId(e.target.value)} style={fieldStyle}>
                    <option value="">自动选择飞书连接</option>
                    {feishuEndpoints.map((ep) => (
                      <option key={ep.id} value={ep.id}>{ep.label || ep.id}</option>
                    ))}
                  </select>
                )}
                {schemaTables.length > 0 ? (
                  <select value={feishuTableId} onChange={(e) => setFeishuTableId(e.target.value)} style={fieldStyle}>
                    {schemaTables.map((t) => (
                      <option key={t.tableId} value={t.tableId}>{t.name} ({t.tableId})</option>
                    ))}
                  </select>
                ) : (
                  <input value={feishuTableId} onChange={(e) => setFeishuTableId(e.target.value)} placeholder="tableId（可选，URL 自动识别）" style={fieldStyle} />
                )}
                {schemaViews.length > 0 ? (
                  <select value={feishuViewId} onChange={(e) => setFeishuViewId(e.target.value)} style={fieldStyle}>
                    <option value="">全部记录（不限视图）</option>
                    {schemaViews.map((v) => (
                      <option key={v.viewId} value={v.viewId}>{v.viewName}</option>
                    ))}
                  </select>
                ) : (
                  <input value={feishuViewId} onChange={(e) => setFeishuViewId(e.target.value)} placeholder="viewId（可选）" style={fieldStyle} />
                )}
              </div>
              {schemaFields.length > 0 && (
                <div style={{ fontSize: 11.5, color: "var(--muted)" }}>
                  已识别字段（{schemaFields.length}）：{schemaFields.slice(0, 12).join("、")}{schemaFields.length > 12 ? "…" : ""}
                </div>
              )}
              <div style={{ display: "flex", alignItems: "center", gap: 14, fontSize: 12 }}>
                <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  轮询间隔（秒）
                  <input
                    type="number"
                    min={30}
                    max={86400}
                    value={pollIntervalSec}
                    onChange={(e) => setPollIntervalSec(Math.max(30, Number(e.target.value) || 180))}
                    style={{ ...fieldStyle, width: 84 }}
                  />
                </label>
                <label style={{ display: "flex", alignItems: "center", gap: 5, cursor: "pointer" }}>
                  <input type="checkbox" checked={seedExisting} onChange={(e) => setSeedExisting(e.target.checked)} />
                  首次启用仅基线建档（不追溯存量旧记录）
                </label>
              </div>
            </div>
          )}

          {sourceKind === "connector_event" && (
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
              <select value={connPlatform} onChange={(e) => setConnPlatform(e.target.value)} style={fieldStyle}>
                <option value="">全部外部平台</option>
                <option value="feishu">飞书</option>
                <option value="wecom">企业微信</option>
                <option value="dingtalk">钉钉</option>
                <option value="wechat">微信</option>
                <option value="slack">Slack</option>
                <option value="email">邮箱</option>
              </select>
              <input value={connChatId} onChange={(e) => setConnChatId(e.target.value)} placeholder="限定群/会话 ID（留空监听全部）" style={fieldStyle} />
              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, gridColumn: "1 / -1" }}>
                <input type="checkbox" checked={connIncludeNonMention} onChange={(e) => setConnIncludeNonMention(e.target.checked)} />
                包含群内未 @ 机器人的普通消息
              </label>
            </div>
          )}

          {sourceKind === "micro_tool" && (
            <div style={{ display: "grid", gridTemplateColumns: "1.4fr 1fr", gap: 8 }}>
              <select value={sourceToolId} onChange={(e) => setSourceToolId(e.target.value)} style={fieldStyle}>
                <option value="">选择 0-Token 数据源微工具…</option>
                {tools.map((t) => (
                  <option key={t.id} value={t.id}>{t.title} ({t.slug})</option>
                ))}
              </select>
              <input
                type="number"
                min={30}
                value={pollIntervalSec}
                onChange={(e) => setPollIntervalSec(Math.max(30, Number(e.target.value) || 180))}
                placeholder="轮询秒数"
                style={fieldStyle}
              />
            </div>
          )}

          {sourceKind === "github_repo" && (
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1.4fr", gap: 8 }}>
              <select value={ghEndpointId} onChange={(e) => setGhEndpointId(e.target.value)} style={fieldStyle}>
                <option value="">选择 GitHub 连接</option>
                {ghEndpoints.map((ep) => <option key={ep.id} value={ep.id}>{ep.label || ep.id}</option>)}
              </select>
              <input value={ghRepo} onChange={(e) => setGhRepo(e.target.value)} placeholder="owner/repo" style={fieldStyle} />
            </div>
          )}

          {sourceKind === "web_url" && (
            <div style={{ display: "grid", gridTemplateColumns: "1.5fr 1fr", gap: 8 }}>
              <input value={webUrl} onChange={(e) => setWebUrl(e.target.value)} placeholder="https://..." style={fieldStyle} />
              <input value={webSelector} onChange={(e) => setWebSelector(e.target.value)} placeholder="CSS 选择器 / JSON 路径（可选）" style={fieldStyle} />
            </div>
          )}

          {sourceKind === "folder" && (
            <input value={folderPath} onChange={(e) => setFolderPath(e.target.value)} placeholder="监听目录绝对路径（如 ~/Downloads）" style={fieldStyle} />
          )}

          {sourceKind === "webhook" && (
            <input value={webhookSlug} onChange={(e) => setWebhookSlug(e.target.value)} placeholder="Webhook 自定义 Slug（如 sentry-alerts）" style={fieldStyle} />
          )}
        </div>

        {/* Stage 2: Filter & Governor */}
        <div style={sectionStyle}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <div style={{ fontSize: 12.5, fontWeight: 700 }}>② 筛 · 过滤条件、去重账本与防风暴闸门</div>
            <Button
              variant="glass"
              size="small"
              onClick={() => setPredicates((prev) => [...prev, { field: schemaFields[0] ?? "状态", op: "eq", value: "" }])}
            >
              + 添加字段条件
            </Button>
          </div>

          {predicates.map((pred, idx) => (
            <div key={idx} style={{ display: "grid", gridTemplateColumns: "1fr 0.9fr 1fr auto", gap: 6, alignItems: "center" }}>
              <input
                list="kl-flow-schema-fields"
                value={pred.field}
                onChange={(e) => setPredicates((prev) => prev.map((p, i) => (i === idx ? { ...p, field: e.target.value } : p)))}
                placeholder="字段名（如 状态）"
                style={fieldStyle}
              />
              <select
                value={pred.op}
                onChange={(e) => setPredicates((prev) => prev.map((p, i) => (i === idx ? { ...p, op: e.target.value as SignalFieldOp } : p)))}
                style={fieldStyle}
              >
                {FIELD_OPS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
              <input
                value={typeof pred.value === "string" || typeof pred.value === "number" ? String(pred.value) : ""}
                disabled={pred.op === "empty" || pred.op === "not_empty"}
                onChange={(e) => setPredicates((prev) => prev.map((p, i) => (i === idx ? { ...p, value: e.target.value } : p)))}
                placeholder="匹配值（如 待排查）"
                style={fieldStyle}
              />
              <Button variant="glass" size="small" onClick={() => setPredicates((prev) => prev.filter((_, i) => i !== idx))}>删除</Button>
            </div>
          ))}
          <datalist id="kl-flow-schema-fields">
            {schemaFields.map((f) => <option key={f} value={f} />)}
          </datalist>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            <input value={textPattern} onChange={(e) => setTextPattern(e.target.value)} placeholder="包含关键词/正则（可选）" style={fieldStyle} />
            <input value={excludePattern} onChange={(e) => setExcludePattern(e.target.value)} placeholder="排除关键词/正则（可选）" style={fieldStyle} />
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1.3fr 0.7fr 0.7fr 0.8fr", gap: 8, fontSize: 12 }}>
            <label>
              去重与续接策略
              <select value={dedupMode} onChange={(e) => setDedupMode(e.target.value as SignalDedupMode)} style={{ ...fieldStyle, marginTop: 3 }}>
                <option value="on_change_update_linked">内容变更时续接原任务</option>
                <option value="once_per_entity">每条外部记录仅触发一次</option>
                <option value="on_change_new">内容变更时开新任务</option>
                <option value="always">每次命都触发</option>
              </select>
            </label>
            <label>
              并发上限
              <input type="number" min={1} max={20} value={maxConcurrentActive} onChange={(e) => setMaxConcurrentActive(Math.max(1, Number(e.target.value) || 2))} style={{ ...fieldStyle, marginTop: 3 }} />
            </label>
            <label>
              每日上限
              <input type="number" min={1} max={500} value={dailyDispatchLimit} onChange={(e) => setDailyDispatchLimit(Math.max(1, Number(e.target.value) || 30))} style={{ ...fieldStyle, marginTop: 3 }} />
            </label>
            <label>
              聚合窗口(秒)
              <input type="number" min={0} max={86400} value={batchWindowSec} onChange={(e) => setBatchWindowSec(Math.max(0, Number(e.target.value) || 0))} style={{ ...fieldStyle, marginTop: 3 }} />
            </label>
          </div>

          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}>
            <input type="checkbox" checked={aiTriageEnabled} onChange={(e) => setAiTriageEnabled(e.target.checked)} />
            开启轻量 AI 语义复筛（仅在 0-Token 规则通过后触发）
          </label>
          {aiTriageEnabled && (
            <input
              value={aiTriageInstruction}
              onChange={(e) => setAiTriageInstruction(e.target.value)}
              placeholder="告诉 AI 什么样的信号才值得进入下一步（例如：仅放行明确反馈产品 Bug 的消息）"
              style={fieldStyle}
            />
          )}
        </div>

        {/* Stage 3: Target */}
        <div style={sectionStyle}>
          <div style={{ fontSize: 12.5, fontWeight: 700 }}>③ 做 · 触发目标（自由接任意 Keyline 模块）</div>
          <select value={targetKind} onChange={(e) => setTargetKind(e.target.value as SignalTargetConfig["kind"])} style={fieldStyle}>
            {TARGET_OPTIONS.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
          </select>

          {(targetKind === "create_matter" || targetKind === "wake_or_create_matter") && (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                <select value={targetAgentId} onChange={(e) => setTargetAgentId(e.target.value)} style={fieldStyle}>
                  <option value="">自动路由最合适伙伴</option>
                  {agents.filter((a) => !a.archived).map((a) => (
                    <option key={a.id} value={a.id}>{a.name}{a.roleTitle ? ` · ${a.roleTitle}` : ""}</option>
                  ))}
                </select>
                <select value={autonomyLevel} onChange={(e) => setAutonomyLevel(e.target.value as SignalAutonomyLevel)} style={fieldStyle}>
                  <option value="L1_readonly">L1 · 只读排查出方案（不动代码）</option>
                  <option value="L2_isolated_work">L2 · 隔离工作区改完验证（推荐）</option>
                  <option value="L3_draft_delivery">L3 · 允许草稿交付与暂存回写</option>
                </select>
              </div>
              <textarea
                rows={3}
                value={promptTemplate}
                onChange={(e) => setPromptTemplate(e.target.value)}
                placeholder="可选任务说明模板（支持 {{title}}、{{summary}}、{{url}}、{{fields.字段名}}；留空自动带入完整结构化数据）"
                style={fieldStyle}
              />
            </div>
          )}

          {targetKind === "run_micro_tool" && (
            <select value={targetToolId} onChange={(e) => setTargetToolId(e.target.value)} style={fieldStyle}>
              <option value="">选择 0-Token 目标微工具…</option>
              {tools.map((t) => <option key={t.id} value={t.id}>{t.title} ({t.slug})</option>)}
            </select>
          )}

          {targetKind === "write_knowledge" && (
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
              <select value={knowledgeDest} onChange={(e) => setKnowledgeDest(e.target.value as "project_wiki" | "memory")} style={fieldStyle}>
                <option value="project_wiki">项目 Wiki 文档</option>
                <option value="memory">全局长期记忆</option>
              </select>
              {knowledgeDest === "project_wiki" && (
                <input value={wikiPath} onChange={(e) => setWikiPath(e.target.value)} placeholder="Wiki 相对路径（可选，如 notes/inbox.md）" style={fieldStyle} />
              )}
            </div>
          )}

          {targetKind === "execute_action" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <select value={directActionType} onChange={(e) => setDirectActionType(e.target.value as StagedActionType)} style={fieldStyle}>
                <option value="feishu_bitable_update">更新飞书表格记录</option>
                <option value="feishu_bitable_create">新增飞书表格记录</option>
                <option value="feishu_doc_comment">发表飞书文档评论</option>
                <option value="connector_reply">发送外部渠道消息</option>
                <option value="project_wiki_write">写入项目 Wiki</option>
                <option value="micro_tool_run">运行微工具动作</option>
              </select>
              <textarea rows={3} value={directActionParamsJson} onChange={(e) => setDirectActionParamsJson(e.target.value)} style={{ ...fieldStyle, fontFamily: "monospace" }} />
            </div>
          )}
        </div>

        {/* Stage 4: Effect Policy & Staged Write-Back Templates */}
        <div style={sectionStyle}>
          <div style={{ fontSize: 12.5, fontWeight: 700 }}>④ 拦 · 写操作门控与预设收尾动作模板</div>
          <select value={defaultWriteMode} onChange={(e) => setDefaultWriteMode(e.target.value as SignalEffectWriteMode)} style={fieldStyle}>
            <option value="stage_for_review">写操作先存草稿箱（stage_for_review · 推荐：不卡流程，集中一键收尾）</option>
            <option value="block_for_approval">每次写操作实时弹窗审批</option>
            <option value="auto">允许自动执行写操作</option>
          </select>

          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {STAGED_TEMPLATE_PRESETS.map((preset) => (
              <Button
                key={preset.label}
                variant="glass"
                size="small"
                onClick={() => setStagedTemplates((prev) => [...prev, { ...preset.template }])}
              >
                {preset.label}
              </Button>
            ))}
          </div>

          {stagedTemplates.map((tpl, idx) => (
            <div key={idx} style={{ border: "1px solid var(--border)", borderRadius: 8, padding: 8, background: "var(--bg)", display: "flex", flexDirection: "column", gap: 5 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <input
                  value={tpl.title}
                  onChange={(e) => setStagedTemplates((prev) => prev.map((t, i) => (i === idx ? { ...t, title: e.target.value } : t)))}
                  style={{ ...fieldStyle, flex: 1 }}
                />
                <span style={{ fontSize: 11, color: "var(--muted)" }}>{tpl.actionType}</span>
                <Button variant="glass" size="small" onClick={() => setStagedTemplates((prev) => prev.filter((_, i) => i !== idx))}>移除</Button>
              </div>
              <textarea
                rows={3}
                value={JSON.stringify(tpl.paramsTemplate, null, 2)}
                onChange={(e) => {
                  try {
                    const parsed = JSON.parse(e.target.value);
                    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                      setStagedTemplates((prev) => prev.map((t, i) => (i === idx ? { ...t, paramsTemplate: parsed } : t)));
                    }
                  } catch {
                    // Wait for valid JSON
                  }
                }}
                style={{ ...fieldStyle, fontFamily: "monospace", fontSize: 11.5 }}
              />
            </div>
          ))}
        </div>

        {/* Dry-run preview */}
        {dryRunResult && (
          <div style={{ ...sectionStyle, borderColor: dryRunResult.ok ? "rgba(34, 197, 94, 0.35)" : "rgba(239, 68, 68, 0.35)" }}>
            <div style={{ fontSize: 12.5, fontWeight: 700 }}>
              试跑预览结果（未建任务、未改写任何外部数据）
            </div>
            <div style={{ fontSize: 12, color: "var(--muted)" }}>
              共拉取 <strong>{dryRunResult.totalFetched}</strong> 条 · 命中筛选 <strong>{dryRunResult.matchedCount}</strong> 条 · 预计实际触发 <strong>{dryRunResult.wouldDispatchCount}</strong> 条 · 跳过 <strong>{dryRunResult.skippedCount}</strong> 条
            </div>
            {dryRunResult.samples.length > 0 && (
              <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                {dryRunResult.samples.map((s, idx) => (
                  <div key={idx} style={{ fontSize: 11.5, padding: "6px 8px", borderRadius: 7, background: "var(--bg)", border: "1px solid var(--border)" }}>
                    <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                      <strong>{s.signal.title || s.signal.entityKey}</strong>
                      <span style={{ color: s.matched && (s.dedupAction === "new" || s.dedupAction === "update_linked") ? "#15803d" : "var(--muted)" }}>
                        {s.matched && (s.dedupAction === "new" || s.dedupAction === "update_linked")
                          ? `✓ ${s.resolvedTargetPreview || "命中"}`
                          : `跳过：${s.skipReason || s.dedupAction}`}
                      </span>
                    </div>
                    {s.signal.summary && (
                      <div style={{ color: "var(--muted)", marginTop: 2 }}>{s.signal.summary.slice(0, 140)}</div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {error && (
          <div style={{ fontSize: 12, color: "#b91c1c", background: "rgba(239, 68, 68, 0.08)", padding: "7px 10px", borderRadius: 8 }}>
            {error}
          </div>
        )}

        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", paddingTop: 4 }}>
          <Button variant="glass" size="small" disabled={dryRunning || saving} onClick={() => { void handleDryRun(); }}>
            {dryRunning ? "试跑拉取中…" : "试跑预览（Dry-run）"}
          </Button>
          <div style={{ display: "flex", gap: 8 }}>
            <Button variant="glass" size="small" disabled={saving} onClick={onClose}>取消</Button>
            <Button variant="filled" size="small" disabled={saving} onClick={() => { void handleSave(); }}>
              {saving ? "保存中…" : "保存连线流"}
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  );
}
