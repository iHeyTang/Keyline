import { canShareFlow } from "../../packages/agent/portable-flows.ts";
import { formatSignalSourceKindLabel } from "./automation-view-model";
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { Button, Modal } from "../../packages/ui/index.js";
import type {
  AgentProfile,
  QuickAction,
  TaskSchedule,
  SignalFlowRule,
  ToolRegistryRecord,
} from "../../packages/agent/protocol.ts";
import type { KeylinePluginRecord } from "../../packages/agent/plugins/types.ts";
import type { AgentSkill } from "../../packages/agent/skills.ts";
import type {
  ExportKpackResult,
  PackStart,
  KpackCategory,
  KpackPreflightResult,
  KpackRemixedFromRef,
} from "../../packages/agent/template-pack.ts";
import type {
  MarketplaceTemplateDetail,
  MarketplaceVisibilityMode,
} from "../../packages/agent/template-marketplace-client.ts";
import { CreateTeam } from "./TeamHub";
import type { CloudSpaceSummary } from "../../packages/agent/space-client.ts";
import { useNotice } from "../shared/FloatingNotice";
import { copyTextToClipboard } from "../shared/clipboard-text";
import { useI18n } from "../shared/i18n";
import { osCredentialStoreInline } from "../shared/platform-copy";
import { arrayBufferToBase64 } from "./MicroToolModals";
import "./marketplace.css";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

export interface TemplateShareInitialSelection {
  start?: PackStart;
  agentIds?: string[];
  playbookIds?: string[];
  toolIds?: string[];
  skillIds?: string[];
  scheduleIds?: string[];
  pluginSlugs?: string[];
  remixedFrom?: KpackRemixedFromRef;
  teamId?: string;
  defaultVisibility?: MarketplaceVisibilityMode;
}

export interface TemplateShareModalProps {
  open: boolean;
  teams: CloudSpaceSummary[];
  onTeamCreated: (team: CloudSpaceSummary) => void;
  agents: readonly AgentProfile[];
  playbooks: readonly QuickAction[];
  tools: readonly ToolRegistryRecord[];
  skills: readonly AgentSkill[];
  schedules: readonly TaskSchedule[];
  signalFlows?: readonly SignalFlowRule[];
  plugins?: readonly KeylinePluginRecord[];
  cloudSignedIn: boolean;
  canShareWithTeams?: boolean;
  initialSelection?: TemplateShareInitialSelection | null;
  onClose: () => void;
  onPublished?: (template: MarketplaceTemplateDetail) => void;
  onOpenCloudSignIn?: () => void;
}

const CATEGORY_OPTIONS: readonly { value: KpackCategory; zh: string; en: string }[] = [
  { value: "engineering", zh: "研发与工程", en: "Engineering" },
  { value: "product", zh: "产品与协作", en: "Product & Collaboration" },
  { value: "research", zh: "调研与分析", en: "Research & Analysis" },
  { value: "design", zh: "设计与视觉", en: "Design & Visuals" },
  { value: "writing", zh: "写作与内容", en: "Writing & Content" },
  { value: "ops", zh: "运维与自动化", en: "Ops & Automations" },
  { value: "personal", zh: "个人效率", en: "Personal Productivity" },
  { value: "other", zh: "其他", en: "Other" },
];

function downloadKpackBase64(filename: string, archiveBase64: string): void {
  const binary = atob(archiveBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function TemplateShareModal({
  open,
  teams,
  onTeamCreated,
  agents,
  playbooks,
  tools,
  skills,
  schedules,
  signalFlows = [],
  plugins = [],
  cloudSignedIn,
  canShareWithTeams = true,
  initialSelection,
  onClose,
  onPublished,
  onOpenCloudSignIn,
}: TemplateShareModalProps) {
  const { tr } = useI18n();
  const shareableFlows = signalFlows.filter(canShareFlow);
  const shareablePlaybooks = useMemo(() => playbooks.filter((p) => !p.isBuiltin), [playbooks]);
  const shareableTools = useMemo(() => tools.filter((t) => t.sourceKind !== "builtin"), [tools]);
  const shareableSkills = useMemo(() => skills.filter((s) => s.source === "custom"), [skills]);

  const [selectedAgents, setSelectedAgents] = useState<Set<string>>(() => new Set());
  const [selectedPlaybooks, setSelectedPlaybooks] = useState<Set<string>>(() => new Set());
  const [selectedTools, setSelectedTools] = useState<Set<string>>(() => new Set());
  const [selectedSkills, setSelectedSkills] = useState<Set<string>>(() => new Set());
  const [selectedSchedules, setSelectedSchedules] = useState<Set<string>>(() => new Set());
  const [selectedPlugins, setSelectedPlugins] = useState<Set<string>>(() => new Set());
  const [uploadedPluginBase64, setUploadedPluginBase64] = useState<string | null>(null);
  const [uploadedPluginFilename, setUploadedPluginFilename] = useState<string | null>(null);
  const pluginFileInputRef = useRef<HTMLInputElement>(null);
  const iconFileInputRef = useRef<HTMLInputElement>(null);

  const [startChoice, setStartChoice] = useState("");
  const [title, setTitle] = useState("");
  const [slug, setSlug] = useState("");
  const [summary, setSummary] = useState("");
  const [description, setDescription] = useState("");
  const [category, setCategory] = useState<KpackCategory>("engineering");
  const [tagsRaw, setTagsRaw] = useState("");
  const [icon, setIcon] = useState("🧩");
  const [version, setVersion] = useState("1.0.0");
  const [teamId, setTeamId] = useState("");
  const [creatingTeam, setCreatingTeam] = useState(false);
  const selectedTeam = teams.find(team => team.id === teamId);
  const [visibility, setVisibility] = useState<MarketplaceVisibilityMode>("public");
  const [keepRemixAttribution, setKeepRemixAttribution] = useState(true);
  const edited = useRef(new Set<"title" | "slug" | "summary" | "category" | "version" | "icon">());

  const [preflight, setPreflight] = useState<KpackPreflightResult | null>(null);
  const [preflightBusy, setPreflightBusy] = useState(false);
  const [busy, setBusy] = useState<"export" | "publish" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [publishedResult, setPublishedResult] = useState<{
    template: MarketplaceTemplateDetail;
    updatedExisting: boolean;
  } | null>(null);
  const [copiedField, setCopiedField] = useState<"share" | "deep" | null>(null);
  const showNotice = useNotice();

  useEffect(() => {
    if (!open) return;
    setSelectedAgents(new Set(initialSelection?.agentIds ?? []));
    setSelectedPlaybooks(new Set(initialSelection?.playbookIds ?? []));
    setSelectedTools(new Set(initialSelection?.toolIds ?? []));
    setSelectedSkills(new Set(initialSelection?.skillIds ?? []));
    setSelectedSchedules(new Set(initialSelection?.scheduleIds ?? []));
    setSelectedPlugins(new Set(initialSelection?.pluginSlugs ?? []));
    setUploadedPluginBase64(null);
    setUploadedPluginFilename(null);
    const entry = initialSelection?.start;
    setStartChoice(entry ? entry.kind + ":" + entry.key : "");
    setTitle("");
    setSlug("");
    setSummary("");
    setDescription("");
    setTagsRaw("");
    setIcon("🧩");
    setVersion("1.0.0");
    setTeamId(initialSelection?.teamId ?? "");
    setCreatingTeam(false);
    setVisibility(
      initialSelection?.defaultVisibility === "space"
        ? "space"
        : initialSelection?.defaultVisibility === "unlisted"
          ? "unlisted"
          : "public",
    );
    setKeepRemixAttribution(true);
    edited.current.clear();
    setCategory("engineering");
    setPublishedResult(null);
    setError(null);
    showNotice(null);
  }, [open, initialSelection, showNotice]);

  const totalSelected =
    selectedAgents.size
    + selectedPlaybooks.size
    + selectedTools.size
    + selectedSkills.size
    + selectedSchedules.size
    + selectedPlugins.size
    + (uploadedPluginBase64 ? 1 : 0);

  // The selection and export button must update in the same frame, even on a slow preflight.
  useLayoutEffect(() => {
    if (!open || totalSelected === 0) {
      setPreflight(null);
      setPreflightBusy(false);
      return;
    }
    let cancelled = false;
    setPreflightBusy(true);
    setError(null);
    void workspaceRpc<KpackPreflightResult>("marketplace_preflight_pack", {
      agentIds: [...selectedAgents],
      playbookIds: [...selectedPlaybooks],
      toolIds: [...selectedTools],
      skillIds: [...selectedSkills],
      scheduleIds: [...selectedSchedules],
      pluginSlugs: [...selectedPlugins],
      ...(uploadedPluginBase64 ? { pluginArchiveBase64: uploadedPluginBase64 } : {}),
    })
      .then((res) => {
        if (cancelled) return;
        setPreflight(res);
        if (!edited.current.has("title")) setTitle(res.suggestedTitle || "");
        if (!edited.current.has("slug")) setSlug(res.suggestedSlug || "");
        if (!edited.current.has("summary")) setSummary(res.suggestedSummary || "");
        if (!edited.current.has("category")) setCategory(res.suggestedCategory || "engineering");
        if (!edited.current.has("version")) setVersion(res.suggestedVersion || "1.0.0");
        if (!edited.current.has("icon")) setIcon(res.suggestedIcon || "🧩");
      })
      .catch((err) => {
        if (!cancelled) {
          setPreflight(null);
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setPreflightBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    open,
    selectedAgents,
    selectedPlaybooks,
    selectedTools,
    selectedSkills,
    selectedSchedules,
    selectedPlugins,
    uploadedPluginBase64,
    totalSelected,
  ]);

  if (!open) return null;

  const toggleId = (setter: React.Dispatch<React.SetStateAction<Set<string>>>, id: string) => {
    setter((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const ready = Boolean(preflight && !preflightBusy && totalSelected > 0 && !busy);
  const links = ready ? preflight?.linkedSuggestions : undefined;
  // Only offer items visible in this workspace, and list exactly what the button will select.
  const additions = [
    ...agents.filter(a => links?.agentIds?.includes(a.id)).map(a => ({ id: a.id, label: a.name, set: setSelectedAgents })),
    ...shareablePlaybooks.filter(p => links?.playbookIds.includes(p.id)).map(p => ({ id: p.id, label: p.title, set: setSelectedPlaybooks })),
    ...shareableTools.filter(t => links?.toolIds.includes(t.id)).map(t => ({ id: t.id, label: t.title, set: setSelectedTools })),
    ...shareableSkills.filter(s => links?.skillIds.includes(s.id)).map(s => ({ id: s.id, label: s.name, set: setSelectedSkills })),
    ...schedules.filter(s => links?.scheduleIds.includes(s.id)).map(s => ({ id: s.id, label: s.title, set: setSelectedSchedules })),
  ];

  const includeLinkedSuggestions = () => {
    for (const { id, set } of additions) set(prev => new Set(prev).add(id));
  };

  const handlePluginFileUpload = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      const b64 = arrayBufferToBase64(buf);
      setUploadedPluginBase64(b64);
      setUploadedPluginFilename(file.name);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : tr("读取 .kplugin 文件失败。", "Failed to read .kplugin file."));
    }
  };

  const handleIconFileUpload = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (file.size > 48 * 1024) {
      setError(tr("图标文件不能超过 48 KB（推荐使用 SVG 或小尺寸 PNG/WebP）。", "Icon file must be 48 KB or smaller (SVG or small PNG/WebP recommended)."));
      return;
    }
    const ext = file.name.toLowerCase();
    const mime = file.type
      || (ext.endsWith(".svg") ? "image/svg+xml"
        : ext.endsWith(".png") ? "image/png"
          : ext.endsWith(".webp") ? "image/webp"
            : ext.endsWith(".jpg") || ext.endsWith(".jpeg") ? "image/jpeg"
              : "");
    if (!["image/svg+xml", "image/png", "image/jpeg", "image/webp"].includes(mime)) {
      setError(tr("仅支持 SVG / PNG / JPEG / WebP 格式图标。", "Only SVG, PNG, JPEG, and WebP icon formats are supported."));
      return;
    }
    try {
      const buf = await file.arrayBuffer();
      const b64 = arrayBufferToBase64(buf);
      edited.current.add("icon");
      setIcon(`data:${mime};base64,${b64}`);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : tr("读取图标文件失败。", "Failed to read icon file."));
    }
  };

  const isStandalonePlugin = Boolean(preflight?.isStandalonePlugin);
  const hasPluginsSelected = (preflight?.counts.plugins ?? 0) > 0 || selectedPlugins.size > 0 || Boolean(uploadedPluginBase64);

  const effectiveRemixedFrom = keepRemixAttribution
    ? (initialSelection?.remixedFrom ?? preflight?.detectedRemixedFrom)
    : undefined;

  const starts: (PackStart & { name: string })[] = [
    ...shareableTools.filter(t => selectedTools.has(t.id)).map(t => ({ kind: "tool" as const, key: t.id, name: tr("打开工具 · ", "Open tool · ") + t.title })),
    ...agents.filter(a => selectedAgents.has(a.id)).map(a => ({ kind: "partner" as const, key: a.id, name: tr("开始对话 · ", "Chat · ") + a.name })),
    ...shareablePlaybooks.filter(p => selectedPlaybooks.has(p.id)).map(p => ({ kind: "playbook" as const, key: p.id, name: tr("预览指令 · ", "Preview shortcut · ") + p.title })),
    ...[...schedules, ...shareableFlows].filter(a => selectedSchedules.has(a.id)).map(a => ({ kind: "automation" as const, key: a.id, name: tr("配置规则 · ", "Configure · ") + a.title })),
    ...(plugins ?? []).filter(p => selectedPlugins.has(p.slug)).map(p => ({ kind: "plugin" as const, key: p.slug, name: tr("管理插件 · ", "Manage · ") + p.manifest.name })),
  ];
  const selectedStart = !isStandalonePlugin && starts.find(s => s.kind + ":" + s.key === startChoice);
  const start = selectedStart && (initialSelection?.start?.kind === selectedStart.kind && initialSelection.start.key === selectedStart.key
    ? initialSelection.start : { kind: selectedStart.kind, key: selectedStart.key });
  const buildPayload = () => ({
    ...(start ? { start } : {}),
    title: title.trim() || preflight?.suggestedTitle || tr("我的 Keyline 模板", "My Keyline Template"),
    slug: slug.trim() || undefined,
    summary: summary.trim(),
    description: description.trim(),
    category,
    tags: tagsRaw
      .split(/[,，\s]+/)
      .map((t) => t.trim().replace(/^#/, ""))
      .filter(Boolean),
    icon: icon.trim() || (isStandalonePlugin ? "🔌" : "🧩"),
    version: version.trim() || preflight?.suggestedVersion || "1.0.0",
    visibility,
    ...(visibility === "space" ? { requireTeam: true, spaceId: selectedTeam?.id } : {}),
    ...(effectiveRemixedFrom ? { remixedFrom: effectiveRemixedFrom } : {}),
    agentIds: [...selectedAgents],
    playbookIds: [...selectedPlaybooks],
    toolIds: [...selectedTools],
    skillIds: [...selectedSkills],
    scheduleIds: [...selectedSchedules],
    pluginSlugs: [...selectedPlugins],
    ...(uploadedPluginBase64 ? { pluginArchiveBase64: uploadedPluginBase64 } : {}),
  });

  const handleExportOffline = async () => {
    if (totalSelected === 0) {
      setError(tr("请至少勾选一项要分享的能力，或上传一个 .kplugin 插件包。", "Select at least one item to share, or upload a .kplugin package."));
      return;
    }
    setBusy("export");
    setError(null);
    showNotice(null);
    try {
      const exported = await workspaceRpc<ExportKpackResult>("marketplace_export_kpack", buildPayload());
      downloadKpackBase64(exported.filename, exported.archiveBase64);
      showNotice(tr(
        "已导出离线包 {filename}（已自动完成本地脱敏体检）。",
        "Exported offline package {filename} (local sanitization check completed).",
        { filename: exported.filename },
      ));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const handlePublishCloud = async () => {
    if (totalSelected === 0) {
      setError(tr("请至少勾选一项要分享的能力，或上传一个 .kplugin 插件包。", "Select at least one item to share, or upload a .kplugin package."));
      return;
    }
    if (visibility === "space" && (!canShareWithTeams || !selectedTeam)) return;
    setBusy("publish");
    setError(null);
    showNotice(null);
    try {
      const res = await workspaceRpc<{
        template: MarketplaceTemplateDetail;
        updatedExisting: boolean;
      }>("marketplace_publish", buildPayload());
      setPublishedResult(res);
      onPublished?.(res.template);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const copyLink = async (kind: "share" | "deep", value: string) => {
    await copyTextToClipboard(value);
    setCopiedField(kind);
    window.setTimeout(() => setCopiedField((prev) => (prev === kind ? null : prev)), 2000);
  };

  return (
    <Modal
      open={open}
      className="kl-market-share-modal"
      title={
        publishedResult
          ? tr("发布成功，分享链接已就绪", "Published — Share Link Ready")
          : isStandalonePlugin
            ? tr("发布能力插件 (.kplugin)", "Publish Plugin (.kplugin)")
            : tr("一键分享与打包模板 (.kpack / .kplugin)", "Share & Package Template (.kpack / .kplugin)")
      }
      onCancel={() => {
        if (!busy) onClose();
      }}
      actions={
        publishedResult ? (
          <div className="kl-pack-modal-footer">
            <Button variant="text" onClick={handleExportOffline} disabled={Boolean(busy)}>
              {isStandalonePlugin
                ? tr("同时导出离线 .kplugin", "Also Export Offline .kplugin")
                : tr("同时导出离线 .kpack", "Also Export Offline .kpack")}
            </Button>
            <Button variant="filled" onClick={onClose}>
              {tr("完成", "Done")}
            </Button>
          </div>
        ) : (
          <div className="kl-pack-modal-footer">
            <Button
              variant="text"
              disabled={!ready}
              onClick={handleExportOffline}
            >
              {preflightBusy ? tr("正在检查…", "Checking…") : busy === "export"
                ? tr("导出中…", "Exporting…")
                : isStandalonePlugin
                  ? tr("导出离线 .kplugin", "Export Offline .kplugin")
                  : tr("导出离线 .kpack", "Export Offline .kpack")}
            </Button>
            <div className="kl-pack-modal-footer-right">
              <Button variant="text" disabled={Boolean(busy)} onClick={onClose}>
                {tr("取消", "Cancel")}
              </Button>
              {cloudSignedIn ? (
                <button
                  type="button"
                  className="kl-pd-primary-btn"
                  disabled={!ready || !title.trim() || (visibility === "space" && (!canShareWithTeams || !selectedTeam))}
                  onClick={() => void handlePublishCloud()}
                >
                  {busy === "publish"
                    ? tr("发布中…", "Publishing…")
                    : visibility === "space"
                      ? tr("分享给所选团队", "Share with selected team")
                      : visibility === "public"
                        ? tr("发布到广场并生成链接", "Publish to Marketplace & Get Link")
                        : tr("生成直链分享链接", "Create Unlisted Share Link")}
                </button>
              ) : (
                <button type="button" className="kl-pd-primary-btn" onClick={onOpenCloudSignIn}>
                  {tr("登录并生成分享链接", "Sign in to Keyline to Create Share Link")}
                </button>
              )}
            </div>
          </div>
        )
      }
    >
      {publishedResult ? (
        <div className="kl-share-result-wrap">
          <div className="kl-pack-share-result">
          <div className="kl-market-banner" data-tone="ok">
            <span>
              {publishedResult.updatedExisting
                ? tr("已更新你的模板版本", "Updated your template version")
                : tr("发布成功", "Published")} ·{" "}
              {publishedResult.template.visibility === "space"
                ? tr(
                    "已授权「{name}」的成员访问",
                    "Shared with members of “{name}”",
                    { name: selectedTeam?.name || tr("所选团队", "Selected team") },
                  )
                : publishedResult.template.visibility === "unlisted"
                  ? tr("仅持链接可见（不展示在公开广场）", "Unlisted (accessible via link only, hidden from public Marketplace)")
                  : publishedResult.template.moderationStatus === "pending"
                    ? tr("已提交公开广场审核，审核通过后立即展示", "Submitted for public Marketplace review; will appear once approved")
                    : tr("已上架到 Keyline 模板广场", "Now live on Keyline Marketplace")}
            </span>
          </div>

          {publishedResult.template.shareUrl && (
            <div className="kl-pack-field">
              <label>{tr("网页分享链接（发给同事或社媒，打开即可预览并一键唤起 Keyline）", "Web Share Link (share with teammates or social media to preview and open in Keyline)")}</label>
              <div className="kl-pack-link-row">
                <code className="kl-pack-link-code">{publishedResult.template.shareUrl}</code>
                <Button
                  size="small"
                  variant="filled"
                  onClick={() => void copyLink("share", publishedResult.template.shareUrl!)}
                >
                  {copiedField === "share" ? tr("已复制", "Copied") : tr("复制链接", "Copy Link")}
                </Button>
              </div>
            </div>
          )}

          <div className="kl-pack-field">
            <label>{tr("Keyline 桌面深链（已装用户点击秒开安装页）", "Keyline Desktop Deep Link (opens installer directly for Keyline users)")}</label>
            <div className="kl-pack-link-row">
              <code className="kl-pack-link-code">{publishedResult.template.deepLink}</code>
              <Button
                size="small"
                variant="glass"
                onClick={() => void copyLink("deep", publishedResult.template.deepLink)}
              >
                {copiedField === "deep" ? tr("已复制", "Copied") : tr("复制深链", "Copy Deep Link")}
              </Button>
            </div>
          </div>
          </div>
        </div>
      ) : (
        <div className="kl-share-grid">
          <input
            ref={pluginFileInputRef}
            type="file"
            accept=".kplugin,.zip"
            style={{ display: "none" }}
            onChange={(e) => void handlePluginFileUpload(e)}
          />

          {/* Left Column: Asset Selection */}
          <div className="kl-share-col-left">
            <div className="kl-share-col-header">
              <span className="kl-share-col-title">
                <span>{tr("选择打包内容", "Select Content to Package")}</span>
                <span className="kl-market-badge" data-tone="accent">
                  {tr("已选 {count} 项", "{count} selected", { count: totalSelected })}
                </span>
              </span>
              <Button
                size="small"
                variant="glass"
                onClick={() => pluginFileInputRef.current?.click()}
              >
                {uploadedPluginFilename ? tr("更换 .kplugin", "Replace .kplugin") : tr("上传本地 .kplugin", "Upload Local .kplugin")}
              </Button>
            </div>

            {error && (
              <div className="kl-market-banner" data-tone="warn">
                <span>{error}</span>
              </div>
            )}

            {uploadedPluginFilename && (
              <div className="kl-market-banner" data-tone="ok">
                <span>
                  {tr("已载入本地包：", "Loaded local package: ")}<strong>{uploadedPluginFilename}</strong>
                  {preflight?.pluginPreviews && Object.values(preflight.pluginPreviews)[0]
                    ? tr("（v{version} · {checksum}）", " (v{version} · {checksum})", {
                        version: Object.values(preflight.pluginPreviews)[0]!.version,
                        checksum: Object.values(preflight.pluginPreviews)[0]!.checksumVerified
                          ? "SHA-256 ✓"
                          : tr("未含校验", "No checksum"),
                      })
                    : ""}
                </span>
                <Button
                  size="small"
                  variant="text"
                  onClick={() => {
                    setUploadedPluginBase64(null);
                    setUploadedPluginFilename(null);
                  }}
                >
                  {tr("移除", "Remove")}
                </Button>
              </div>
            )}

            {additions.length > 0 && (
              <div className="kl-pack-dependencies" role="status">
                <div>
                  <strong>{tr("可一起分享 {count} 项关联内容", "Include {count} linked items", { count: additions.length })}</strong>
                  <div className="kl-pack-dependency-names">{additions.map(item => item.label).join(tr("、", ", "))}</div>
                </div>
                <Button size="small" variant="glass" onClick={includeLinkedSuggestions}>
                  {tr("一起打包", "Include all")}
                </Button>
              </div>
            )}

            <div className="kl-share-assets">
            {plugins.length > 0 && (
              <div className="kl-pack-checklist">
                <div style={{ fontSize: 11.5, color: "var(--keyline-text-secondary)", fontWeight: 600 }}>
                  {tr("已安装的能力插件 (.kplugin) ({selected}/{total})", "Installed Plugins (.kplugin) ({selected}/{total})", {
                    selected: selectedPlugins.size,
                    total: plugins.length,
                  })}
                </div>
                {plugins.map((pl) => (
                  <label key={pl.slug} className="kl-pack-check-item">
                    <input
                      type="checkbox"
                      checked={selectedPlugins.has(pl.slug)}
                      onChange={() => toggleId(setSelectedPlugins, pl.slug)}
                    />
                    <div className="kl-pack-check-main">
                      <div>
                        <strong>{pl.manifest.name}</strong>
                        <span style={{ opacity: 0.7 }}> · {pl.slug} v{pl.manifest.version}</span>
                      </div>
                      {pl.manifest.tagline && <div className="kl-pack-check-sub">{pl.manifest.tagline}</div>}
                    </div>
                  </label>
                ))}
              </div>
            )}

            {agents.length > 0 && (
              <div className="kl-pack-checklist">
                <div style={{ fontSize: 11.5, color: "var(--keyline-text-secondary)", fontWeight: 600 }}>
                  {tr("AI 伙伴 ({selected}/{total})", "AI Partners ({selected}/{total})", {
                    selected: selectedAgents.size,
                    total: agents.length,
                  })}
                </div>
                {agents.map((a) => (
                  <label key={a.id} className="kl-pack-check-item">
                    <input
                      type="checkbox"
                      checked={selectedAgents.has(a.id)}
                      onChange={() => toggleId(setSelectedAgents, a.id)}
                    />
                    <div className="kl-pack-check-main">
                      <div>
                        <strong>{a.name}</strong>
                        {a.roleTitle ? <span style={{ opacity: 0.7 }}> · {a.roleTitle}</span> : null}
                      </div>
                      {a.description && <div className="kl-pack-check-sub">{a.description}</div>}
                    </div>
                  </label>
                ))}
              </div>
            )}

            {shareablePlaybooks.length > 0 && (
              <div className="kl-pack-checklist">
                <div style={{ fontSize: 11.5, color: "var(--keyline-text-secondary)", fontWeight: 600 }}>
                  {tr("快捷指令 Playbook ({selected}/{total})", "Quick Actions ({selected}/{total})", {
                    selected: selectedPlaybooks.size,
                    total: shareablePlaybooks.length,
                  })}
                </div>
                {shareablePlaybooks.map((pb) => (
                  <label key={pb.id} className="kl-pack-check-item">
                    <input
                      type="checkbox"
                      checked={selectedPlaybooks.has(pb.id)}
                      onChange={() => toggleId(setSelectedPlaybooks, pb.id)}
                    />
                    <div className="kl-pack-check-main">
                      <div>
                        <strong>{pb.title}</strong>
                        {pb.slashSlug ? <span style={{ opacity: 0.7 }}> · /{pb.slashSlug}</span> : null}
                      </div>
                      {pb.description && <div className="kl-pack-check-sub">{pb.description}</div>}
                    </div>
                  </label>
                ))}
              </div>
            )}

            {shareableTools.length > 0 && (
              <div className="kl-pack-checklist">
                <div style={{ fontSize: 11.5, color: "var(--keyline-text-secondary)", fontWeight: 600 }}>
                  {tr("自定义 A2UI 小工具 ({selected}/{total})", "Custom A2UI Micro-Tools ({selected}/{total})", {
                    selected: selectedTools.size,
                    total: shareableTools.length,
                  })}
                </div>
                {shareableTools.map((tool) => (
                  <label key={tool.id} className="kl-pack-check-item">
                    <input
                      type="checkbox"
                      checked={selectedTools.has(tool.id)}
                      onChange={() => toggleId(setSelectedTools, tool.id)}
                    />
                    <div className="kl-pack-check-main">
                      <div>
                        <strong>{tool.title}</strong>
                        <span style={{ opacity: 0.7 }}> · {tool.slug}</span>
                      </div>
                      {tool.description && <div className="kl-pack-check-sub">{tool.description}</div>}
                    </div>
                  </label>
                ))}
              </div>
            )}

            {shareableSkills.length > 0 && (
              <div className="kl-pack-checklist">
                <div style={{ fontSize: 11.5, color: "var(--keyline-text-secondary)", fontWeight: 600 }}>
                  {tr("自定义技能 SKILL ({selected}/{total})", "Custom Skills ({selected}/{total})", {
                    selected: selectedSkills.size,
                    total: shareableSkills.length,
                  })}
                </div>
                {shareableSkills.map((sk) => (
                  <label key={sk.id} className="kl-pack-check-item">
                    <input
                      type="checkbox"
                      checked={selectedSkills.has(sk.id)}
                      onChange={() => toggleId(setSelectedSkills, sk.id)}
                    />
                    <div className="kl-pack-check-main">
                      <div><strong>{sk.name}</strong></div>
                      {sk.description && <div className="kl-pack-check-sub">{sk.description}</div>}
                    </div>
                  </label>
                ))}
              </div>
            )}

            {schedules.length + shareableFlows.length > 0 && (
              <div className="kl-pack-checklist" data-priority={initialSelection?.scheduleIds?.length ? "true" : undefined}>
                <div style={{ fontSize: 11.5, color: "var(--keyline-text-secondary)", fontWeight: 600 }}>
                  {tr(
                    "自动化规则（导入后暂停） ({selected}/{total})",
                    "Automations (paused on import) ({selected}/{total})",
                    { selected: selectedSchedules.size, total: schedules.length + shareableFlows.length },
                  )}
                </div>
                {shareableFlows.some(f => selectedSchedules.has(f.id)) && (
                  <div className="kl-pack-check-sub">{tr(
                    "事件会分享筛选条件、字段名、回写建议和指令，请检查内容。接收人需自行绑定来源、项目和账号。",
                    "Event filters, field names, draft updates and instructions are shared. Check them first. Recipients bind their own source, project and account.",
                  )}</div>
                )}
                {[...schedules, ...shareableFlows].map((sch) => (
                  <label key={sch.id} className="kl-pack-check-item"
                    data-priority={initialSelection?.scheduleIds?.includes(sch.id) ? "true" : undefined}>
                    <input
                      type="checkbox"
                      checked={selectedSchedules.has(sch.id)}
                      onChange={() => toggleId(setSelectedSchedules, sch.id)}
                    />
                    <div className="kl-pack-check-main">
                      <div><strong>{sch.title}</strong></div>
                      <div className="kl-pack-check-sub">{"text" in sch ? sch.text.slice(0, 90) :
                        [formatSignalSourceKindLabel(sch.source.kind), sch.filter.textPattern,
                          ...((sch.filter.fieldPredicates ?? []).map(p => [p.field, p.op, p.value].join(" "))),
                          "promptTemplate" in sch.target && sch.target.promptTemplate].filter(Boolean).join(" · ")}</div>
                    </div>
                  </label>
                ))}
              </div>
            )}
            </div>
          </div>

          {/* Right Column: Always-visible Metadata, Icon, Visibility & Sanitization */}
          <div className="kl-share-col-right">
            <div className="kl-share-col-header">
              <span className="kl-share-col-title">{tr("模板信息与发布设置", "Template Details & Publishing")}</span>
            </div>

            {hasPluginsSelected && (
              <div className="kl-market-banner" data-tone="warn">
                <span>
                  {tr(
                    "能力插件 (.kplugin) 公开上架时，社区账号提交将进入审核队列，管理员账号可直接发布；直链模式立即可用。",
                    "Public plugin (.kplugin) submissions from community accounts enter a review queue, while admin accounts publish immediately. Unlisted links are available right away.",
                  )}
                </span>
              </div>
            )}

            {/* Metadata & Visibility */}
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div className="kl-pack-field-grid">
              <div className="kl-pack-field">
                <label>{tr("模板名称", "Template Name")}</label>
                <input
                  className="kl-pack-input"
                  value={title}
                  placeholder={tr("例如：全栈代码审查套件", "e.g., Full-Stack Code Review Kit")}
                  onChange={(e) => {
                    edited.current.add("title");
                    setTitle(e.target.value);
                  }}
                />
              </div>
              <div className="kl-pack-field">
                <label>{tr("网址标识", "URL slug")}</label>
                <input
                  className="kl-pack-input"
                  value={slug}
                  placeholder={tr("留空自动生成", "Generated if blank")}
                  onChange={(e) => {
                    edited.current.add("slug");
                    setSlug(e.target.value);
                  }}
                />
              </div>
              <div className="kl-pack-field">
                <label>{tr("分类", "Category")}</label>
                <select
                  className="kl-pack-input"
                  value={category}
                  onChange={(e) => {
                    edited.current.add("category");
                    setCategory(e.target.value as KpackCategory);
                  }}
                >
                  {CATEGORY_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>{tr(opt.zh, opt.en)}</option>
                  ))}
                </select>
              </div>
              <div className="kl-pack-field">
                <label>{tr("版本号", "Version")}</label>
                <input
                  className="kl-pack-input"
                  value={version}
                  placeholder="1.0.0"
                  onChange={(e) => {
                    edited.current.add("version");
                    setVersion(e.target.value);
                  }}
                />
              </div>
            </div>
              <div className="kl-pack-field">
                <label>{tr("图标", "Icon")}</label>
                <input
                  ref={iconFileInputRef}
                  type="file"
                  accept=".svg,.png,.jpg,.jpeg,.webp,image/svg+xml,image/png,image/jpeg,image/webp"
                  style={{ display: "none" }}
                  onChange={(e) => void handleIconFileUpload(e)}
                />
                <div className="kl-pack-icon-picker">
                  <div
                    className="kl-pack-icon-preview"
                    data-has-image={icon.startsWith("data:image/") ? "true" : "false"}
                  >
                    {icon.startsWith("data:image/") ? (
                      <img src={icon} alt="" />
                    ) : (
                      icon || "🧩"
                    )}
                  </div>
                  <Button
                    size="small"
                    variant="glass"
                    onClick={() => iconFileInputRef.current?.click()}
                  >
                    {tr("上传图标", "Upload Icon")}
                  </Button>
                  {!icon.startsWith("data:image/") ? (
                    <input
                      className="kl-pack-input"
                      style={{ width: 52, textAlign: "center" }}
                      value={icon}
                      onChange={(e) => {
                        edited.current.add("icon");
                        setIcon(e.target.value);
                      }}
                    />
                  ) : (
                    <Button
                      size="small"
                      variant="text"
                      onClick={() => {
                        edited.current.add("icon");
                        setIcon("🧩");
                      }}
                    >
                      {tr("重置", "Reset")}
                    </Button>
                  )}
                </div>
              </div>

            <div className="kl-pack-field">
              <label>{tr("一句话简介", "One-Line Summary")}</label>
              <input
                className="kl-pack-input"
                value={summary}
                placeholder={tr("说明这套模板解决什么场景、包含哪些核心能力", "Describe what problem this template solves and its core capabilities")}
                onChange={(e) => {
                  edited.current.add("summary");
                  setSummary(e.target.value);
                }}
              />
            </div>

            {!isStandalonePlugin && starts.length > 0 && (
              <div className="kl-pack-field">
                <label htmlFor="pack-start">{tr("安装后的首选操作", "First action after installation")}</label>
                <select id="pack-start" className="kl-pack-input" value={selectedStart ? startChoice : ""}
                  onChange={event => setStartChoice(event.target.value)}>
                  <option value="">{tr("仅展示已安装内容", "Show installed items only")}</option>
                  {starts.map(item => <option key={item.kind + item.key} value={item.kind + ":" + item.key}>{item.name}</option>)}
                </select>
              </div>
            )}
            <div className="kl-pack-field">
              <label>{tr("使用说明（可选，展示在分享页与安装弹窗）", "Usage Notes (optional, shown on share page and install modal)")}</label>
              <textarea
                className="kl-pack-textarea"
                value={description}
                placeholder={tr("推荐用法、适用前提或 Remix 定制建议…", "Recommended usage, prerequisites, or remix customization tips…")}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>

            <div className="kl-pack-field-grid">
              <div className="kl-pack-field">
                <label>{tr("标签（逗号或空格分隔）", "Tags (comma or space separated)")}</label>
                <input
                  className="kl-pack-input"
                  value={tagsRaw}
                  placeholder="code-review, weekly, a2ui"
                  onChange={(e) => setTagsRaw(e.target.value)}
                />
              </div>
              <div className="kl-pack-field">
                <label>{tr("云端可见性", "Cloud Visibility")}</label>
                <select
                  className="kl-pack-input"
                  value={visibility}
                  onChange={(e) => setVisibility(e.target.value as MarketplaceVisibilityMode)}
                >
                  <option value="public">{tr("公开上架模板广场（所有人可搜到并安装）", "Public on Marketplace (discoverable and installable by everyone)")}</option>
                  <option value="space">{tr("仅分享给指定团队", "Share with selected teams only")}</option>
                  <option value="unlisted">{tr("仅持链接可见（Unlisted，适合内部或好友分享）", "Unlisted (accessible via link only, ideal for internal or private sharing)")}</option>
                </select>
                {visibility === "space" && cloudSignedIn && !canShareWithTeams && (
                  <small>{tr("向团队分享需开通个人云服务，接收分享免费。", "Activate personal cloud to share with a team. Receiving is free.")}</small>
                )}
                {visibility === "space" && cloudSignedIn && canShareWithTeams && (
                  <div className="kl-pack-field">
                    <label htmlFor="share-team-id">{tr("分享到团队", "Share with team")}</label>
                    <select id="share-team-id" className="kl-pack-input" value={selectedTeam?.id ?? ""}
                      disabled={Boolean(busy)} onChange={e => setTeamId(e.target.value)}>
                      <option value="">{tr("请选择团队", "Choose a team")}</option>
                      {teams.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
                    </select>
                    <Button variant="text" size="small" disabled={Boolean(busy)} onClick={() => setCreatingTeam(true)}>
                      {tr("创建团队", "Create team")}
                    </Button>
                    {creatingTeam && <CreateTeam onCancel={() => setCreatingTeam(false)}
                      onCreated={t => { onTeamCreated(t); setTeamId(t.id); setCreatingTeam(false); }}/>}
                  </div>
                )}
              </div>
            </div>
            </div>

            {/* Sanitization Preflight */}
            {preflight && (
              <div
                className="kl-pack-sanitize-box"
                data-has-findings={preflight.sanitization.redactedCount > 0 ? "true" : "false"}
              >
                <div style={{ fontWeight: 600 }}>
                  {preflightBusy
                    ? tr("正在执行本地脱敏体检…", "Running local sanitization check…")
                    : preflight.sanitization.redactedCount > 0
                      ? tr(
                          "自动脱敏体检已处理 {count} 处敏感信息 / 本机路径",
                          "Auto-sanitization redacted {count} sensitive items / local paths",
                          { count: preflight.sanitization.redactedCount },
                        )
                      : tr(
                          "本地脱敏体检通过 · 未检出密钥或本机绝对路径",
                          "Local sanitization passed · No secrets or local absolute paths found",
                        )}
                </div>
                <ul className="kl-pack-sanitize-list">
                  {preflight.sanitization.findings.slice(0, 4).map((f, idx) => (
                    <li key={`${f.sourceLabel}-${idx}`}>
                      <strong>{f.sourceLabel}</strong>
                      {tr("：{preview}（×{count}）", ": {preview} (×{count})", { preview: f.preview, count: f.count })}
                    </li>
                  ))}
                  <li>{tr("已自动排除：{store}、小工具密钥、个人长期记忆与连接器凭据。", "Automatically excluded: {store}, Micro-Tool secrets, personal long-term memory, and connection credentials.", { store: osCredentialStoreInline() })}</li>
                  {selectedSchedules.size > 0 && (
                    <li>{tr(
                      "指令正文会随包分享，请先检查其中的私人内容。工具输入、变量值、项目和通知对象由接收者设置。",
                      "Check the shared instructions for private text. Recipients supply their own inputs, variables, projects and notification destinations.",
                    )}</li>
                  )}
                  {preflight.warnings.map((warning, i) => <li key={i}>{warning}</li>)}
                </ul>
              </div>
            )}

            {/* Remix Attribution */}
            {(initialSelection?.remixedFrom || preflight?.detectedRemixedFrom) && (
              <label className="kl-pack-check-item">
                <input
                  type="checkbox"
                  checked={keepRemixAttribution}
                  onChange={(e) => setKeepRemixAttribution(e.target.checked)}
                />
                <div className="kl-pack-check-main">
                  <div>
                    {tr("自动标注 Remix 来源：", "Attribute Remix source: ")}
                    <strong>
                      {(initialSelection?.remixedFrom ?? preflight?.detectedRemixedFrom)?.title}
                    </strong>
                  </div>
                  <div className="kl-pack-check-sub">
                    {tr(
                      "发布后将在详情页建立 Remix 谱系链接并计入原作者统计。",
                      "Creates a Remix lineage link on the detail page and credits the original author.",
                    )}
                  </div>
                </div>
              </label>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}
