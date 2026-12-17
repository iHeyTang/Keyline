import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { Button, Modal } from "../../packages/ui/index.js";
import type {
  AgentProfile,
  QuickAction,
  TaskSchedule,
  ToolRegistryRecord,
} from "../../packages/agent/protocol.ts";
import type { KeylinePluginRecord } from "../../packages/agent/plugins/types.ts";
import type { AgentSkill } from "../../packages/agent/skills.ts";
import type {
  ExportKpackResult,
  KpackCategory,
  KpackPreflightResult,
  KpackRemixedFromRef,
} from "../../packages/agent/template-pack.ts";
import type {
  MarketplaceTemplateDetail,
  MarketplaceVisibilityMode,
} from "../../packages/agent/template-marketplace-client.ts";
import { copyTextToClipboard } from "../shared/clipboard-text";
import { arrayBufferToBase64 } from "./MicroToolModals";
import "./marketplace.css";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

export interface TemplateShareInitialSelection {
  agentIds?: string[];
  playbookIds?: string[];
  toolIds?: string[];
  skillIds?: string[];
  scheduleIds?: string[];
  pluginSlugs?: string[];
  remixedFrom?: KpackRemixedFromRef;
}

export interface TemplateShareModalProps {
  open: boolean;
  agents: readonly AgentProfile[];
  playbooks: readonly QuickAction[];
  tools: readonly ToolRegistryRecord[];
  skills: readonly AgentSkill[];
  schedules: readonly TaskSchedule[];
  plugins?: readonly KeylinePluginRecord[];
  cloudSignedIn: boolean;
  initialSelection?: TemplateShareInitialSelection | null;
  onClose: () => void;
  onPublished?: (template: MarketplaceTemplateDetail) => void;
  onOpenCloudSignIn?: () => void;
}

const CATEGORY_OPTIONS: readonly { value: KpackCategory; label: string }[] = [
  { value: "engineering", label: "研发与工程" },
  { value: "product", label: "产品与协作" },
  { value: "research", label: "调研与分析" },
  { value: "design", label: "设计与视觉" },
  { value: "writing", label: "写作与内容" },
  { value: "ops", label: "运维与自动化" },
  { value: "personal", label: "个人效率" },
  { value: "other", label: "其他" },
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
  agents,
  playbooks,
  tools,
  skills,
  schedules,
  plugins = [],
  cloudSignedIn,
  initialSelection,
  onClose,
  onPublished,
  onOpenCloudSignIn,
}: TemplateShareModalProps) {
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

  const [title, setTitle] = useState("");
  const [slug, setSlug] = useState("");
  const [summary, setSummary] = useState("");
  const [description, setDescription] = useState("");
  const [category, setCategory] = useState<KpackCategory>("engineering");
  const [tagsRaw, setTagsRaw] = useState("");
  const [icon, setIcon] = useState("🧩");
  const [version, setVersion] = useState("1.0.0");
  const [visibility, setVisibility] = useState<MarketplaceVisibilityMode>("public");
  const [keepRemixAttribution, setKeepRemixAttribution] = useState(true);
  const [touchedMeta, setTouchedMeta] = useState(false);

  const [preflight, setPreflight] = useState<KpackPreflightResult | null>(null);
  const [preflightBusy, setPreflightBusy] = useState(false);
  const [busy, setBusy] = useState<"export" | "publish" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [publishedResult, setPublishedResult] = useState<{
    template: MarketplaceTemplateDetail;
    updatedExisting: boolean;
  } | null>(null);
  const [copiedField, setCopiedField] = useState<"share" | "deep" | null>(null);
  const [exportNotice, setExportNotice] = useState<string | null>(null);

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
    setTitle("");
    setSlug("");
    setSummary("");
    setDescription("");
    setTagsRaw("");
    setIcon("🧩");
    setVersion("1.0.0");
    setVisibility("public");
    setKeepRemixAttribution(true);
    setTouchedMeta(false);
    setPublishedResult(null);
    setError(null);
    setExportNotice(null);
  }, [open, initialSelection]);

  const totalSelected =
    selectedAgents.size
    + selectedPlaybooks.size
    + selectedTools.size
    + selectedSkills.size
    + selectedSchedules.size
    + selectedPlugins.size
    + (uploadedPluginBase64 ? 1 : 0);

  useEffect(() => {
    if (!open || totalSelected === 0) {
      setPreflight(null);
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
        if (!touchedMeta) {
          setTitle(res.suggestedTitle || "");
          setSlug(res.suggestedSlug || "");
          setSummary(res.suggestedSummary || "");
          setCategory(res.suggestedCategory || "engineering");
          if (res.suggestedVersion) setVersion(res.suggestedVersion);
          if (res.suggestedIcon) setIcon(res.suggestedIcon);
        }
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
    touchedMeta,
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

  const linkedExtraCount = preflight
    ? preflight.linkedSuggestions.playbookIds.length
      + preflight.linkedSuggestions.toolIds.length
      + preflight.linkedSuggestions.skillIds.length
      + preflight.linkedSuggestions.scheduleIds.length
    : 0;

  const includeLinkedSuggestions = () => {
    if (!preflight) return;
    setSelectedPlaybooks((prev) => new Set([...prev, ...preflight.linkedSuggestions.playbookIds]));
    setSelectedTools((prev) => new Set([...prev, ...preflight.linkedSuggestions.toolIds]));
    setSelectedSkills((prev) => new Set([...prev, ...preflight.linkedSuggestions.skillIds]));
    setSelectedSchedules((prev) => new Set([...prev, ...preflight.linkedSuggestions.scheduleIds]));
  };

  const handlePluginFileUpload = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      const b64 = arrayBufferToBase64(buf);
      setTouchedMeta(false);
      setUploadedPluginBase64(b64);
      setUploadedPluginFilename(file.name);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "读取 .kplugin 文件失败。");
    }
  };

  const handleIconFileUpload = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (file.size > 48 * 1024) {
      setError("图标文件不能超过 48 KB（推荐使用 SVG 或小尺寸 PNG/WebP）。");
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
      setError("仅支持 SVG / PNG / JPEG / WebP 格式图标。");
      return;
    }
    try {
      const buf = await file.arrayBuffer();
      const b64 = arrayBufferToBase64(buf);
      setTouchedMeta(true);
      setIcon(`data:${mime};base64,${b64}`);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "读取图标文件失败。");
    }
  };

  const isStandalonePlugin = Boolean(preflight?.isStandalonePlugin);
  const hasPluginsSelected = (preflight?.counts.plugins ?? 0) > 0 || selectedPlugins.size > 0 || Boolean(uploadedPluginBase64);

  const effectiveRemixedFrom = keepRemixAttribution
    ? (initialSelection?.remixedFrom ?? preflight?.detectedRemixedFrom)
    : undefined;

  const buildPayload = () => ({
    title: title.trim() || preflight?.suggestedTitle || "我的 Keyline 模板",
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
      setError("请至少勾选一项要分享的能力，或上传一个 .kplugin 插件包。");
      return;
    }
    setBusy("export");
    setError(null);
    setExportNotice(null);
    try {
      const exported = await workspaceRpc<ExportKpackResult>("marketplace_export_kpack", buildPayload());
      downloadKpackBase64(exported.filename, exported.archiveBase64);
      setExportNotice(`已导出离线包 ${exported.filename}（已自动完成本地脱敏体检）。`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const handlePublishCloud = async () => {
    if (totalSelected === 0) {
      setError("请至少勾选一项要分享的能力，或上传一个 .kplugin 插件包。");
      return;
    }
    setBusy("publish");
    setError(null);
    setExportNotice(null);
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
          ? "发布成功，分享链接已就绪"
          : isStandalonePlugin
            ? "发布能力插件 (.kplugin)"
            : "一键分享与打包模板 (.kpack / .kplugin)"
      }
      onCancel={() => {
        if (!busy) onClose();
      }}
      actions={
        publishedResult ? (
          <div className="kl-pack-modal-footer">
            <Button variant="text" onClick={handleExportOffline} disabled={Boolean(busy)}>
              {isStandalonePlugin ? "同时导出离线 .kplugin" : "同时导出离线 .kpack"}
            </Button>
            <Button variant="filled" onClick={onClose}>
              完成
            </Button>
          </div>
        ) : (
          <div className="kl-pack-modal-footer">
            <Button
              variant="text"
              disabled={Boolean(busy) || totalSelected === 0}
              onClick={handleExportOffline}
            >
              {busy === "export"
                ? "导出中…"
                : isStandalonePlugin
                  ? "导出离线 .kplugin"
                  : "导出离线 .kpack"}
            </Button>
            <div className="kl-pack-modal-footer-right">
              <Button variant="text" disabled={Boolean(busy)} onClick={onClose}>
                取消
              </Button>
              {cloudSignedIn ? (
                <button
                  type="button"
                  className="kl-pd-primary-btn"
                  disabled={Boolean(busy) || totalSelected === 0 || !title.trim()}
                  onClick={() => void handlePublishCloud()}
                >
                  {busy === "publish"
                    ? "发布中…"
                    : visibility === "public"
                      ? "发布到广场并生成链接"
                      : "生成直链分享链接"}
                </button>
              ) : (
                <button type="button" className="kl-pd-primary-btn" onClick={onOpenCloudSignIn}>
                  登录 Keyline 账号以生成分享链接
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
              {publishedResult.updatedExisting ? "已更新你的模板版本" : "发布成功"} ·{" "}
              {publishedResult.template.visibility === "unlisted"
                ? "仅持链接可见（不展示在公开广场）"
                : publishedResult.template.moderationStatus === "pending"
                  ? "已提交公开广场审核，审核通过后立即展示"
                  : "已上架到 Keyline 模板广场"}
            </span>
          </div>

          {publishedResult.template.shareUrl && (
            <div className="kl-pack-field">
              <label>网页分享链接（发给同事或社媒，打开即可预览并一键唤起 Keyline）</label>
              <div className="kl-pack-link-row">
                <code className="kl-pack-link-code">{publishedResult.template.shareUrl}</code>
                <Button
                  size="small"
                  variant="filled"
                  onClick={() => void copyLink("share", publishedResult.template.shareUrl!)}
                >
                  {copiedField === "share" ? "已复制" : "复制链接"}
                </Button>
              </div>
            </div>
          )}

          <div className="kl-pack-field">
            <label>Keyline 桌面深链（已装用户点击秒开安装页）</label>
            <div className="kl-pack-link-row">
              <code className="kl-pack-link-code">{publishedResult.template.deepLink}</code>
              <Button
                size="small"
                variant="glass"
                onClick={() => void copyLink("deep", publishedResult.template.deepLink)}
              >
                {copiedField === "deep" ? "已复制" : "复制深链"}
              </Button>
            </div>
          </div>

          {exportNotice && (
            <div className="kl-market-banner" data-tone="ok">
              <span>{exportNotice}</span>
            </div>
          )}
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
                <span>选择打包内容</span>
                <span className="kl-market-badge" data-tone="accent">
                  已选 {totalSelected} 项
                </span>
              </span>
              <Button
                size="small"
                variant="glass"
                onClick={() => pluginFileInputRef.current?.click()}
              >
                {uploadedPluginFilename ? "更换 .kplugin" : "上传本地 .kplugin"}
              </Button>
            </div>

            {error && (
              <div className="kl-market-banner" data-tone="warn">
                <span>{error}</span>
              </div>
            )}
            {exportNotice && (
              <div className="kl-market-banner" data-tone="ok">
                <span>{exportNotice}</span>
              </div>
            )}

            {uploadedPluginFilename && (
              <div className="kl-market-banner" data-tone="ok">
                <span>
                  已载入本地包：<strong>{uploadedPluginFilename}</strong>
                  {preflight?.pluginPreviews && Object.values(preflight.pluginPreviews)[0]
                    ? `（v${Object.values(preflight.pluginPreviews)[0]!.version} · ${Object.values(preflight.pluginPreviews)[0]!.checksumVerified ? "SHA-256 ✓" : "未含校验"}）`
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
                  移除
                </Button>
              </div>
            )}

            {plugins.length > 0 && (
              <div className="kl-pack-checklist">
                <div style={{ fontSize: 11.5, color: "var(--keyline-text-secondary)", fontWeight: 600 }}>
                  已安装的能力插件 (.kplugin) ({selectedPlugins.size}/{plugins.length})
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

            {linkedExtraCount > 0 && (
              <div className="kl-market-banner" data-tone="ok">
                <span>检测到所选伙伴绑定了 {linkedExtraCount} 项关联指令/技能/小工具或定时任务</span>
                <Button size="small" variant="glass" onClick={includeLinkedSuggestions}>
                  一键连带打包
                </Button>
              </div>
            )}

            {agents.length > 0 && (
              <div className="kl-pack-checklist">
                <div style={{ fontSize: 11.5, color: "var(--keyline-text-secondary)", fontWeight: 600 }}>
                  AI 伙伴 ({selectedAgents.size}/{agents.length})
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
                  快捷指令 Playbook ({selectedPlaybooks.size}/{shareablePlaybooks.length})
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
                  自定义 A2UI 小工具 ({selectedTools.size}/{shareableTools.length})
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
                  自定义技能 SKILL ({selectedSkills.size}/{shareableSkills.length})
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

            {schedules.length > 0 && (
              <div className="kl-pack-checklist">
                <div style={{ fontSize: 11.5, color: "var(--keyline-text-secondary)", fontWeight: 600 }}>
                  定时自动化草稿（他人导入后默认关闭） ({selectedSchedules.size}/{schedules.length})
                </div>
                {schedules.map((sch) => (
                  <label key={sch.id} className="kl-pack-check-item">
                    <input
                      type="checkbox"
                      checked={selectedSchedules.has(sch.id)}
                      onChange={() => toggleId(setSelectedSchedules, sch.id)}
                    />
                    <div className="kl-pack-check-main">
                      <div><strong>{sch.title}</strong></div>
                      <div className="kl-pack-check-sub">{sch.text.slice(0, 90)}</div>
                    </div>
                  </label>
                ))}
              </div>
            )}
          </div>

          {/* Right Column: Always-visible Metadata, Icon, Visibility & Sanitization */}
          <div className="kl-share-col-right">
            <div className="kl-share-col-header">
              <span className="kl-share-col-title">模板信息与发布设置</span>
            </div>

            {hasPluginsSelected && (
              <div className="kl-market-banner" data-tone="warn">
                <span>
                  能力插件 (.kplugin) 公开上架时，社区账号提交将进入审核队列，管理员账号可直接发布；直链模式立即可用。
                </span>
              </div>
            )}

            {/* Metadata & Visibility */}
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div className="kl-pack-field-grid">
              <div className="kl-pack-field">
                <label>模板名称</label>
                <input
                  className="kl-pack-input"
                  value={title}
                  placeholder="例如：全栈代码审查套件"
                  onChange={(e) => {
                    setTouchedMeta(true);
                    setTitle(e.target.value);
                  }}
                />
              </div>
              <div className="kl-pack-field">
                <label>URL 标识（Slug，留空自动生成）</label>
                <input
                  className="kl-pack-input"
                  value={slug}
                  placeholder="pr-review-kit"
                  onChange={(e) => {
                    setTouchedMeta(true);
                    setSlug(e.target.value);
                  }}
                />
              </div>
              <div className="kl-pack-field">
                <label>分类</label>
                <select
                  className="kl-pack-input"
                  value={category}
                  onChange={(e) => setCategory(e.target.value as KpackCategory)}
                >
                  {CATEGORY_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
              </div>
              <div className="kl-pack-field">
                <label>图标 / 版本号</label>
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
                    上传图标
                  </Button>
                  {!icon.startsWith("data:image/") ? (
                    <input
                      className="kl-pack-input"
                      style={{ width: 52, textAlign: "center" }}
                      value={icon}
                      onChange={(e) => {
                        setTouchedMeta(true);
                        setIcon(e.target.value);
                      }}
                    />
                  ) : (
                    <Button
                      size="small"
                      variant="text"
                      onClick={() => {
                        setTouchedMeta(true);
                        setIcon("🧩");
                      }}
                    >
                      重置
                    </Button>
                  )}
                  <input
                    className="kl-pack-input"
                    style={{ flex: "1 1 80px" }}
                    value={version}
                    placeholder="1.0.0"
                    onChange={(e) => setVersion(e.target.value)}
                  />
                </div>
              </div>
            </div>

            <div className="kl-pack-field">
              <label>一句话简介</label>
              <input
                className="kl-pack-input"
                value={summary}
                placeholder="说明这套模板解决什么场景、包含哪些核心能力"
                onChange={(e) => {
                  setTouchedMeta(true);
                  setSummary(e.target.value);
                }}
              />
            </div>

            <div className="kl-pack-field">
              <label>使用说明（可选，展示在分享页与安装弹窗）</label>
              <textarea
                className="kl-pack-textarea"
                value={description}
                placeholder="推荐用法、适用前提或 Remix 定制建议…"
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>

            <div className="kl-pack-field-grid">
              <div className="kl-pack-field">
                <label>标签（逗号或空格分隔）</label>
                <input
                  className="kl-pack-input"
                  value={tagsRaw}
                  placeholder="code-review, weekly, a2ui"
                  onChange={(e) => setTagsRaw(e.target.value)}
                />
              </div>
              <div className="kl-pack-field">
                <label>云端可见性</label>
                <select
                  className="kl-pack-input"
                  value={visibility}
                  onChange={(e) => setVisibility(e.target.value as MarketplaceVisibilityMode)}
                >
                  <option value="public">公开上架模板广场（所有人可搜到并安装）</option>
                  <option value="unlisted">仅持链接可见（Unlisted，适合内部或好友分享）</option>
                </select>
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
                    ? "正在执行本地脱敏体检…"
                    : preflight.sanitization.redactedCount > 0
                      ? `自动脱敏体检已处理 ${preflight.sanitization.redactedCount} 处敏感信息 / 本机路径`
                      : "本地脱敏体检通过 · 未检出密钥或本机绝对路径"}
                </div>
                <ul className="kl-pack-sanitize-list">
                  {preflight.sanitization.findings.slice(0, 4).map((f, idx) => (
                    <li key={`${f.sourceLabel}-${idx}`}>
                      <strong>{f.sourceLabel}</strong>：{f.preview}（×{f.count}）
                    </li>
                  ))}
                  <li>已自动排除：系统钥匙串、小工具密钥、个人长期记忆与连接器凭据。</li>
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
                    自动标注 Remix 来源：
                    <strong>
                      {(initialSelection?.remixedFrom ?? preflight?.detectedRemixedFrom)?.title}
                    </strong>
                  </div>
                  <div className="kl-pack-check-sub">
                    发布后将在详情页建立 Remix 谱系链接并计入原作者统计。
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
