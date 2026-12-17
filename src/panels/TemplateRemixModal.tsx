import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState, type ReactNode } from "react";
import { Button, Modal } from "../../packages/ui/index.js";
import {
  MICRO_TOOL_ELEVATED_PERMISSIONS,
  MICRO_TOOL_PERMISSION_LABELS,
} from "../../packages/agent/micro-tool-host-api.ts";
import { KEYLINE_PLUGIN_ELEVATED_PERMISSIONS } from "../../packages/agent/plugins/types.ts";
import type {
  InstallKpackResult,
  KpackConflictMode,
  KpackInstallPreview,
  KpackPartnerOverride,
} from "../../packages/agent/template-pack.ts";
import type { MarketplaceTemplateDetail } from "../../packages/agent/template-marketplace-client.ts";
import { copyTextToClipboard } from "../shared/clipboard-text";
import "./marketplace.css";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

const ELEVATED_SET = new Set<string>(MICRO_TOOL_ELEVATED_PERMISSIONS);
const PLUGIN_ELEVATED_SET = new Set<string>(KEYLINE_PLUGIN_ELEVATED_PERMISSIONS);

const KIND_SPEC_LABELS: Record<string, string> = {
  plugin: "能力插件 (.kplugin)",
  tool: "小工具 (.ktool)",
  partner: "AI 伙伴",
  playbook: "快捷指令",
  skill: "技能 (SKILL)",
  bundle: "场景套件",
};

const KIND_SHORT_LABELS: Record<string, string> = {
  plugin: "能力插件",
  tool: "小工具",
  partner: "AI 伙伴",
  playbook: "快捷指令",
  skill: "技能",
  bundle: "场景套件",
};

const KIND_FALLBACK_ICONS: Record<string, string> = {
  plugin: "🔌",
  tool: "🧰",
  partner: "🤖",
  playbook: "⚡",
  skill: "📘",
  bundle: "🧩",
};

const PLUGIN_PERMISSION_LABELS: Record<string, string> = {
  "net:localhost": "本机网络",
  "net:all": "公网访问",
  "fs:data": "插件独立数据目录",
  "fs:project": "项目目录读写",
  "process:sidecar": "托管 Sidecar 进程",
  "process:exec": "执行本地命令",
  "pty:spawn": "创建交互终端 PTY",
  "workspace:hooks": "Worktree 生命周期钩子",
  "workspace:backend": "远程 / 容器执行后端",
  "ui:webview": "工作台 WebView 面板",
  storage: "持久化存储",
  secrets: "密钥存储",
};

const OS_LABELS: Record<string, string> = {
  macos: "macOS",
  windows: "Windows",
  linux: "Linux",
};

function isImageDataUrl(value?: string | null): value is string {
  return Boolean(value && value.startsWith("data:image/"));
}

function renderFormattedDescription(raw: string): ReactNode {
  const lines = raw.split(/\r?\n/);
  const nodes: ReactNode[] = [];
  let bulletBuf: string[] = [];
  let keyIdx = 0;

  const flushBullets = () => {
    if (bulletBuf.length === 0) return;
    const items = bulletBuf;
    bulletBuf = [];
    nodes.push(
      <ul key={`ul-${keyIdx++}`} className="kl-pd-desc-list">
        {items.map((text, i) => (
          <li key={i}>{text}</li>
        ))}
      </ul>,
    );
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      flushBullets();
      continue;
    }
    const bulletMatch = line.match(/^(?:[•·*-]|\d+\.)\s+(.+)$/);
    if (bulletMatch) {
      bulletBuf.push(bulletMatch[1]!);
      continue;
    }
    flushBullets();
    if (line.length <= 28 && (line.endsWith("：") || line.endsWith(":"))) {
      nodes.push(
        <div key={`h-${keyIdx++}`} className="kl-pd-desc-subheading">
          {line.replace(/[：:]$/, "")}
        </div>,
      );
    } else {
      nodes.push(<p key={`p-${keyIdx++}`}>{line}</p>);
    }
  }
  flushBullets();
  return nodes;
}

export interface TemplateInspectTarget {
  slug?: string;
  archiveBase64?: string;
  filename?: string;
}

export interface TemplateRemixModalProps {
  target: TemplateInspectTarget | null;
  activeOrgId?: string | null;
  cloudSignedIn: boolean;
  onClose: () => void;
  onOpenRelatedSlug?: (slug: string) => void;
  onInstalled?: (result: InstallKpackResult) => void;
  onJumpAfterInstall?: (dest: {
    section: "chat" | "tools" | "automations" | "plugins" | "connections";
    agentId?: string;
    toolId?: string;
    pluginSlug?: string;
  }) => void;
}

interface InspectRpcResponse {
  source: "cloud" | "file";
  detail?: MarketplaceTemplateDetail;
  preview: KpackInstallPreview;
  archiveBase64: string;
}

export function TemplateRemixModal({
  target,
  activeOrgId,
  cloudSignedIn,
  onClose,
  onOpenRelatedSlug,
  onInstalled,
  onJumpAfterInstall,
}: TemplateRemixModalProps) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<InspectRpcResponse | null>(null);

  const [selectedPartners, setSelectedPartners] = useState<Set<string>>(() => new Set());
  const [selectedPlaybooks, setSelectedPlaybooks] = useState<Set<string>>(() => new Set());
  const [selectedTools, setSelectedTools] = useState<Set<string>>(() => new Set());
  const [selectedSkills, setSelectedSkills] = useState<Set<string>>(() => new Set());
  const [selectedAutomations, setSelectedAutomations] = useState<Set<string>>(() => new Set());
  const [selectedPlugins, setSelectedPlugins] = useState<Set<string>>(() => new Set());
  const [partnerOverrides, setPartnerOverrides] = useState<Record<string, KpackPartnerOverride>>({});
  const [editingPartnerKey, setEditingPartnerKey] = useState<string | null>(null);
  const [conflictMode, setConflictMode] = useState<KpackConflictMode>("rename_copy");

  const [installing, setInstalling] = useState(false);
  const [installResult, setInstallResult] = useState<InstallKpackResult | null>(null);
  const [starred, setStarred] = useState(false);
  const [starCount, setStarCount] = useState(0);
  const [copiedShare, setCopiedShare] = useState(false);
  const [reporting, setReporting] = useState(false);
  const [reportDone, setReportDone] = useState(false);

  useEffect(() => {
    if (!target) {
      setData(null);
      setError(null);
      setInstallResult(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    setInstallResult(null);
    setEditingPartnerKey(null);
    setReportDone(false);

    void workspaceRpc<InspectRpcResponse>("marketplace_inspect_template", {
      ...(target.slug ? { slug: target.slug } : {}),
      ...(target.archiveBase64 ? { archiveBase64: target.archiveBase64 } : {}),
    })
      .then((res) => {
        if (cancelled) return;
        setData(res);
        const contents = res.preview.manifest.contents;
        setSelectedPartners(new Set((contents.partners ?? []).map((p) => p.localKey)));
        setSelectedPlaybooks(new Set((contents.playbooks ?? []).map((pb) => pb.localKey)));
        setSelectedTools(new Set((contents.tools ?? []).map((t) => t.slug)));
        setSelectedSkills(new Set((contents.skills ?? []).map((s) => s.id)));
        setSelectedAutomations(new Set((contents.automations ?? []).map((a) => a.localKey)));
        setSelectedPlugins(new Set((contents.plugins ?? []).map((pl) => pl.slug)));
        setConflictMode(
          res.preview.isNativeKplugin || res.preview.manifest.kind === "plugin"
            ? "overwrite"
            : "rename_copy",
        );
        setPartnerOverrides({});
        setStarred(Boolean(res.detail?.starredByMe));
        setStarCount(res.detail?.starCount ?? 0);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [target]);

  if (!target) return null;

  const manifest = data?.preview.manifest;
  const contents = manifest?.contents;

  const toggleInSet = (setter: React.Dispatch<React.SetStateAction<Set<string>>>, key: string) => {
    setter((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const totalChecked =
    selectedPartners.size
    + selectedPlaybooks.size
    + selectedTools.size
    + selectedSkills.size
    + selectedAutomations.size
    + selectedPlugins.size;

  const kind = data?.detail?.kind || manifest?.kind || "bundle";
  const pluginEntries = contents?.plugins ?? [];
  const primaryPluginEntry = pluginEntries[0];
  const primaryPluginPreview = primaryPluginEntry
    ? data?.preview.pluginPreviews?.[primaryPluginEntry.slug]
    : undefined;

  const isStandalonePlugin = Boolean(
    (data?.preview.isNativeKplugin || kind === "plugin")
    && pluginEntries.length === 1
    && (contents?.partners.length ?? 0) === 0
    && (contents?.playbooks.length ?? 0) === 0
    && (contents?.tools.length ?? 0) === 0
    && (contents?.skills.length ?? 0) === 0
    && (contents?.automations.length ?? 0) === 0,
  );

  const displayTitle = data?.detail?.title || manifest?.title || "加载中…";
  const displaySummary = data?.detail?.summary || manifest?.summary || "";
  const displayDescription = data?.detail?.description || manifest?.description || "";
  const displayVersion = data?.detail?.version || manifest?.version || "1.0.0";
  const displayAuthor = data?.detail?.authorName || manifest?.author?.name || (isStandalonePlugin ? "本地 .kplugin" : "本地 .kpack");
  const displayIcon =
    (isImageDataUrl(data?.detail?.icon) ? data?.detail?.icon : undefined)
    || (isImageDataUrl(manifest?.icon) ? manifest?.icon : undefined)
    || primaryPluginPreview?.iconDataUrl
    || data?.detail?.icon
    || manifest?.icon
    || KIND_FALLBACK_ICONS[kind]
    || "🧩";
  const displayTags = (data?.detail?.tags?.length ? data.detail.tags : manifest?.tags) ?? [];

  const handleInstall = async () => {
    if (!data || totalChecked === 0) return;
    setInstalling(true);
    setError(null);
    try {
      const res = await workspaceRpc<InstallKpackResult>("marketplace_install_remix", {
        archiveBase64: data.archiveBase64,
        source: data.source,
        slug: data.detail?.slug || manifest?.slug,
        authorName: data.detail?.authorName || manifest?.author?.name,
        ...(activeOrgId ? { orgId: activeOrgId } : {}),
        conflictMode,
        selectedPartnerKeys: [...selectedPartners],
        selectedPlaybookKeys: [...selectedPlaybooks],
        selectedToolSlugs: [...selectedTools],
        selectedSkillIds: [...selectedSkills],
        selectedAutomationKeys: [...selectedAutomations],
        selectedPluginSlugs: [...selectedPlugins],
        partnerOverrides,
      });
      setInstallResult(res);
      onInstalled?.(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setInstalling(false);
    }
  };

  const handleStar = async () => {
    if (!data?.detail?.slug || data.source !== "cloud" || !cloudSignedIn) return;
    try {
      const res = await workspaceRpc<{ starred: boolean; starCount: number }>("marketplace_toggle_star", {
        slug: data.detail.slug,
      });
      setStarred(res.starred);
      setStarCount(res.starCount);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleReport = async () => {
    if (!data?.detail?.slug || data.source !== "cloud" || !cloudSignedIn || reporting) return;
    setReporting(true);
    try {
      await workspaceRpc("marketplace_report", {
        slug: data.detail.slug,
        reason: "safety_or_quality",
        detail: "用户通过桌面端模板预览页发起举报复核",
      });
      setReportDone(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setReporting(false);
    }
  };

  // Deduplicated permissions across plugins & tools
  const combinedPermissions: Array<{ id: string; label: string; elevated: boolean }> = [];
  const seenPermIds = new Set<string>();
  for (const perm of manifest?.securitySummary.pluginPermissions ?? primaryPluginPreview?.permissions ?? []) {
    if (seenPermIds.has(perm)) continue;
    seenPermIds.add(perm);
    combinedPermissions.push({
      id: perm,
      label: PLUGIN_PERMISSION_LABELS[perm] || perm,
      elevated: PLUGIN_ELEVATED_SET.has(perm),
    });
  }
  for (const perm of manifest?.securitySummary.elevatedToolPermissions ?? []) {
    if (seenPermIds.has(perm)) continue;
    seenPermIds.add(perm);
    combinedPermissions.push({
      id: perm,
      label: MICRO_TOOL_PERMISSION_LABELS[perm] || perm,
      elevated: ELEVATED_SET.has(perm),
    });
  }

  const riskNotice = primaryPluginPreview?.riskNotice || primaryPluginEntry?.riskNotice;
  const sidecarCommand = primaryPluginPreview?.sidecarCommand || primaryPluginEntry?.sidecarCommand;
  const sidecarInstallPkg = primaryPluginPreview?.sidecarInstallPackage || primaryPluginEntry?.sidecarInstallPackage;
  const pluginContribs = primaryPluginEntry?.contributesSummary ?? [];
  const pluginOsList = primaryPluginPreview?.os ?? primaryPluginEntry?.os;
  const hasScripts = Boolean(
    manifest?.securitySummary.hasMicroToolScripts || manifest?.securitySummary.hasSkillScripts,
  );
  const firstInstalledPlugin = installResult?.created.plugins?.[0];

  const primaryCtaLabel = installing
    ? "安装中…"
    : isStandalonePlugin
      ? primaryPluginPreview?.isUpgrade
        ? `升级到 v${displayVersion}`
        : "安装并启用"
      : totalChecked > 1
        ? `安装并 Remix (${totalChecked})`
        : "一键安装";

  const showAssetsSection = !isStandalonePlugin && Boolean(
    (contents?.plugins?.length ?? 0) > 0
    || (contents?.partners?.length ?? 0) > 0
    || (contents?.playbooks?.length ?? 0) > 0
    || (contents?.tools?.length ?? 0) > 0
    || (contents?.skills?.length ?? 0) > 0
    || (contents?.automations?.length ?? 0) > 0,
  );

  return (
    <Modal
      open={Boolean(target)}
      className="kl-market-detail-modal"
      title={displayTitle}
      onCancel={() => {
        if (!installing) onClose();
      }}
    >
      <div className="kl-pd-shell">
        {loading && (
          <div className="kl-pd-loading">正在读取并校验内容…</div>
        )}

        {!loading && error && !data && (
          <div className="kl-pd-installed-panel">
            <div className="kl-market-banner" data-tone="warn">
              <span>{error}</span>
            </div>
            <div className="kl-pd-installed-actions">
              <Button variant="glass" onClick={onClose}>关闭</Button>
            </div>
          </div>
        )}

        {!loading && data && manifest && (
          <>
            {/* Unified App-Store-grade Hero Header */}
            <header className="kl-pd-hero">
              <button
                type="button"
                className="kl-pd-close-btn"
                aria-label="关闭详情"
                disabled={installing}
                onClick={onClose}
              >
                <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
                  <path d="M3 3l8 8M11 3l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                </svg>
              </button>

              <div
                className="kl-pd-icon"
                data-has-image={isImageDataUrl(displayIcon) ? "true" : "false"}
                aria-hidden="true"
              >
                {isImageDataUrl(displayIcon) ? (
                  <img src={displayIcon} alt="" />
                ) : (
                  displayIcon
                )}
              </div>

              <div className="kl-pd-hero-main">
                <div className="kl-pd-title-row">
                  <h2 className="kl-pd-title">{displayTitle}</h2>
                  {data.detail?.official && (
                    <span className="kl-market-badge" data-tone="official">官方精选</span>
                  )}
                  {installResult ? (
                    <span className="kl-market-badge" data-tone="official">已安装</span>
                  ) : isStandalonePlugin && primaryPluginPreview?.isUpgrade ? (
                    <span className="kl-market-badge" data-tone="warn">
                      已装 v{primaryPluginPreview.existingVersion}
                    </span>
                  ) : null}
                </div>

                <div className="kl-pd-subtitle-meta">
                  <span>{KIND_SHORT_LABELS[kind] || "套件"}</span>
                  <span className="kl-pd-dot">·</span>
                  <span>v{displayVersion}</span>
                  <span className="kl-pd-dot">·</span>
                  <span>{displayAuthor}</span>
                  {data.detail && (
                    <>
                      <span className="kl-pd-dot">·</span>
                      <span>{data.detail.installCount} 安装</span>
                    </>
                  )}
                </div>

                {displaySummary && (
                  <p className="kl-pd-tagline">{displaySummary}</p>
                )}
              </div>

              {!installResult && (
                <div className="kl-pd-hero-actions">
                  <button
                    type="button"
                    className="kl-pd-primary-btn"
                    disabled={installing || totalChecked === 0}
                    onClick={() => void handleInstall()}
                  >
                    {primaryCtaLabel}
                  </button>
                  <div className="kl-pd-hero-sub-actions">
                    {data.source === "cloud" && (
                      <button
                        type="button"
                        className="kl-pd-ghost-btn"
                        data-active={starred ? "true" : "false"}
                        disabled={!cloudSignedIn}
                        title={cloudSignedIn ? "点赞" : "登录后可点赞"}
                        onClick={() => void handleStar()}
                      >
                        {starred ? "★" : "☆"} {starCount}
                      </button>
                    )}
                    {data.source === "cloud" && data.detail?.shareUrl && (
                      <button
                        type="button"
                        className="kl-pd-ghost-btn"
                        onClick={async () => {
                          await copyTextToClipboard(data.detail!.shareUrl!);
                          setCopiedShare(true);
                          window.setTimeout(() => setCopiedShare(false), 1800);
                        }}
                      >
                        {copiedShare ? "已复制" : "分享"}
                      </button>
                    )}
                    {data.source === "cloud" && cloudSignedIn && !data.detail?.official && !data.detail?.isMine && (
                      <button
                        type="button"
                        className="kl-pd-ghost-btn"
                        disabled={reporting || reportDone}
                        onClick={() => void handleReport()}
                      >
                        {reportDone ? "已举报" : "举报"}
                      </button>
                    )}
                  </div>
                </div>
              )}
            </header>

            {error && (
              <div style={{ padding: "12px 24px 0" }}>
                <div className="kl-market-banner" data-tone="warn">
                  <span>{error}</span>
                </div>
              </div>
            )}

            {/* Installed Confirmation View */}
            {installResult ? (
              <div className="kl-pd-installed-panel">
                <div className="kl-pd-installed-card">
                  <div style={{ fontWeight: 600, fontSize: 13.5, color: "#059669" }}>
                    {isStandalonePlugin
                      ? "能力插件已安装并启用"
                      : "模板套件已安装完成"}
                  </div>
                  <div style={{ fontSize: 12.5, color: "var(--keyline-text-secondary)", lineHeight: 1.55 }}>
                    {isStandalonePlugin
                      ? "已挂载至 Keyline 插件宿主。前往「设置 → 插件」可查看运行状态或一键安装 Sidecar，前往「设置 → 连接器」可完成绑定配置。"
                      : "已在本地自动建立伙伴、技能、快捷指令、小工具与能力插件的绑定关系，并记录 Remix 来源谱系。"}
                  </div>
                  <ul className="kl-pack-sanitize-list" style={{ marginTop: 4 }}>
                    {(installResult.created.plugins?.length ?? 0) > 0 && (
                      <li>
                        能力插件：
                        {installResult.created.plugins!.map((p) => `${p.name} (v${p.version})`).join("、")}
                      </li>
                    )}
                    {installResult.created.partners.length > 0 && (
                      <li>AI 伙伴：{installResult.created.partners.map((p) => p.name).join("、")}</li>
                    )}
                    {installResult.created.playbooks.length > 0 && (
                      <li>快捷指令：{installResult.created.playbooks.map((p) => p.title).join("、")}</li>
                    )}
                    {installResult.created.tools.length > 0 && (
                      <li>小工具：{installResult.created.tools.map((t) => t.title).join("、")}</li>
                    )}
                    {installResult.created.skills.length > 0 && (
                      <li>技能：{installResult.created.skills.map((s) => s.name).join("、")}</li>
                    )}
                    {installResult.created.automations.length > 0 && (
                      <li>
                        自动化草稿（已默认暂停）：
                        {installResult.created.automations.map((a) => a.title).join("、")}
                      </li>
                    )}
                    {installResult.skipped.map((msg, i) => (
                      <li key={`skip-${i}`}>{msg}</li>
                    ))}
                    {installResult.warnings.map((msg, i) => (
                      <li key={`warn-${i}`}>{msg}</li>
                    ))}
                  </ul>
                </div>

                <div className="kl-pd-installed-actions">
                  <Button variant="text" onClick={onClose}>
                    留在广场
                  </Button>
                  {firstInstalledPlugin && firstInstalledPlugin.hasConnectors && onJumpAfterInstall && (
                    <Button
                      variant="glass"
                      onClick={() => {
                        onClose();
                        onJumpAfterInstall({ section: "connections", pluginSlug: firstInstalledPlugin.slug });
                      }}
                    >
                      去配置连接器
                    </Button>
                  )}
                  {firstInstalledPlugin && onJumpAfterInstall && (
                    <button
                      type="button"
                      className="kl-pd-primary-btn"
                      onClick={() => {
                        onClose();
                        onJumpAfterInstall({ section: "plugins", pluginSlug: firstInstalledPlugin.slug });
                      }}
                    >
                      去插件管理查看
                    </button>
                  )}
                  {!firstInstalledPlugin && installResult.created.partners[0] && onJumpAfterInstall && (
                    <button
                      type="button"
                      className="kl-pd-primary-btn"
                      onClick={() => {
                        onClose();
                        onJumpAfterInstall({ section: "chat", agentId: installResult.created.partners[0]!.id });
                      }}
                    >
                      去和「{installResult.created.partners[0].name}」对话
                    </button>
                  )}
                  {!firstInstalledPlugin && !installResult.created.partners[0] && installResult.created.tools[0] && onJumpAfterInstall && (
                    <button
                      type="button"
                      className="kl-pd-primary-btn"
                      onClick={() => {
                        onClose();
                        onJumpAfterInstall({ section: "tools", toolId: installResult.created.tools[0]!.id });
                      }}
                    >
                      去工具台打开小工具
                    </button>
                  )}
                </div>
              </div>
            ) : (
              /* Unified Two-Column Product Body */
              <div className="kl-pd-body">
                <div className="kl-pd-main">
                  {/* Editorial Overview */}
                  {displayDescription ? (
                    <section>
                      <h3 className="kl-pd-block-heading">介绍</h3>
                      <div className="kl-pd-desc">
                        {renderFormattedDescription(displayDescription)}
                      </div>
                    </section>
                  ) : !showAssetsSection ? (
                    <section>
                      <h3 className="kl-pd-block-heading">介绍</h3>
                      <div className="kl-pd-desc">
                        <p>{displaySummary || "暂无详细说明。"}</p>
                      </div>
                    </section>
                  ) : null}

                  {/* Single Clean Risk Notice Callout (never duplicated) */}
                  {riskNotice && (
                    <div className="kl-pd-risk">
                      <div className="kl-pd-risk-title">使用与风控提示</div>
                      <div>{riskNotice}</div>
                    </div>
                  )}

                  {/* Warnings from package preflight */}
                  {data.preview.warnings.length > 0 && (
                    <div className="kl-pd-risk">
                      <div className="kl-pd-risk-title">校验提示</div>
                      <ul className="kl-pd-desc-list" style={{ marginTop: 4 }}>
                        {data.preview.warnings.map((w, i) => (
                          <li key={`pw-${i}`}>{w}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {/* Included Assets & Inline Remix (for bundles, partners, tools, skills, playbooks) */}
                  {showAssetsSection && (
                    <section className="kl-pd-asset-group">
                      <div className="kl-pd-block-heading">
                        <span>包含内容与定制（已选 {totalChecked} 项）</span>
                        <select
                          className="kl-market-select"
                          value={conflictMode}
                          onChange={(e) => setConflictMode(e.target.value as KpackConflictMode)}
                        >
                          <option value="rename_copy">同名保留副本 (Remix)</option>
                          <option value="overwrite">覆盖本地同名项</option>
                          <option value="skip">跳过本地已有项</option>
                        </select>
                      </div>

                      <div className="kl-pd-asset-list">
                        {(contents?.plugins ?? []).map((pl) => {
                          const pp = data.preview.pluginPreviews?.[pl.slug];
                          return (
                            <div key={`pl-${pl.slug}`} className="kl-pd-asset-row">
                              <label className="kl-pd-asset-row-main">
                                <input
                                  type="checkbox"
                                  checked={selectedPlugins.has(pl.slug)}
                                  onChange={() => toggleInSet(setSelectedPlugins, pl.slug)}
                                />
                                <div className="kl-pack-check-main">
                                  <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                                    <span className="kl-market-chip">能力插件</span>
                                    <strong>{pp?.name || pl.name}</strong>
                                    <span style={{ opacity: 0.65 }}>v{pp?.version || pl.version}</span>
                                    {pp?.isUpgrade && (
                                      <span className="kl-market-badge" data-tone="warn">
                                        将从 v{pp.existingVersion} 升级
                                      </span>
                                    )}
                                  </div>
                                  {(pp?.tagline || pl.tagline) && (
                                    <div className="kl-pack-check-sub">{pp?.tagline || pl.tagline}</div>
                                  )}
                                </div>
                              </label>
                            </div>
                          );
                        })}

                        {(contents?.partners ?? []).map((p) => {
                          const ov = partnerOverrides[p.localKey] ?? {};
                          const isConflict = data.preview.conflicts.partners.includes(p.localKey);
                          const isEditing = editingPartnerKey === p.localKey;
                          return (
                            <div key={`ag-${p.localKey}`} className="kl-pd-asset-row">
                              <div style={{ display: "flex", alignItems: "flex-start", gap: 9 }}>
                                <input
                                  type="checkbox"
                                  style={{ marginTop: 3 }}
                                  checked={selectedPartners.has(p.localKey)}
                                  onChange={() => toggleInSet(setSelectedPartners, p.localKey)}
                                />
                                <div className="kl-pack-check-main">
                                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                    <span className="kl-market-chip">AI 伙伴</span>
                                    <strong>{ov.name || p.name}</strong>
                                    {(ov.roleTitle || p.roleTitle) && (
                                      <span style={{ opacity: 0.65 }}>· {ov.roleTitle || p.roleTitle}</span>
                                    )}
                                    {isConflict && <span className="kl-market-badge" data-tone="warn">本地同名</span>}
                                  </div>
                                  {p.description && <div className="kl-pack-check-sub">{p.description}</div>}
                                </div>
                                <Button
                                  size="small"
                                  variant="text"
                                  onClick={() => setEditingPartnerKey(isEditing ? null : p.localKey)}
                                >
                                  {isEditing ? "收起" : "Remix 定制"}
                                </Button>
                              </div>
                              {isEditing && (
                                <div style={{ display: "grid", gap: 8, padding: "8px 0 4px 22px" }}>
                                  <div className="kl-pack-field-grid">
                                    <div className="kl-pack-field">
                                      <label>自定义伙伴名称</label>
                                      <input
                                        className="kl-pack-input"
                                        value={ov.name ?? p.name}
                                        onChange={(e) =>
                                          setPartnerOverrides((prev) => ({
                                            ...prev,
                                            [p.localKey]: { ...prev[p.localKey], name: e.target.value },
                                          }))
                                        }
                                      />
                                    </div>
                                    <div className="kl-pack-field">
                                      <label>自定义角色定位</label>
                                      <input
                                        className="kl-pack-input"
                                        value={ov.roleTitle ?? p.roleTitle ?? ""}
                                        onChange={(e) =>
                                          setPartnerOverrides((prev) => ({
                                            ...prev,
                                            [p.localKey]: { ...prev[p.localKey], roleTitle: e.target.value },
                                          }))
                                        }
                                      />
                                    </div>
                                  </div>
                                  <div className="kl-pack-field">
                                    <label>系统提示词</label>
                                    <textarea
                                      className="kl-pack-textarea"
                                      value={ov.systemPrompt ?? p.systemPrompt}
                                      onChange={(e) =>
                                        setPartnerOverrides((prev) => ({
                                          ...prev,
                                          [p.localKey]: { ...prev[p.localKey], systemPrompt: e.target.value },
                                        }))
                                      }
                                    />
                                  </div>
                                </div>
                              )}
                            </div>
                          );
                        })}

                        {(contents?.playbooks ?? []).map((pb) => (
                          <div key={`pb-${pb.localKey}`} className="kl-pd-asset-row">
                            <label className="kl-pd-asset-row-main">
                              <input
                                type="checkbox"
                                checked={selectedPlaybooks.has(pb.localKey)}
                                onChange={() => toggleInSet(setSelectedPlaybooks, pb.localKey)}
                              />
                              <div className="kl-pack-check-main">
                                <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                                  <span className="kl-market-chip">快捷指令</span>
                                  <strong>{pb.title}</strong>
                                  {pb.slashSlug && <span style={{ opacity: 0.65 }}>/{pb.slashSlug}</span>}
                                  {data.preview.conflicts.playbooks.includes(pb.localKey) && (
                                    <span className="kl-market-badge" data-tone="warn">本地同名</span>
                                  )}
                                </div>
                                {pb.description && <div className="kl-pack-check-sub">{pb.description}</div>}
                              </div>
                            </label>
                          </div>
                        ))}

                        {(contents?.tools ?? []).map((tool) => (
                          <div key={`tl-${tool.slug}`} className="kl-pd-asset-row">
                            <label className="kl-pd-asset-row-main">
                              <input
                                type="checkbox"
                                checked={selectedTools.has(tool.slug)}
                                onChange={() => toggleInSet(setSelectedTools, tool.slug)}
                              />
                              <div className="kl-pack-check-main">
                                <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                                  <span className="kl-market-chip">小工具</span>
                                  <strong>{tool.title}</strong>
                                  <span style={{ opacity: 0.65 }}>v{tool.version}</span>
                                  {data.preview.conflicts.tools.includes(tool.slug) && (
                                    <span className="kl-market-badge" data-tone="warn">本地同名</span>
                                  )}
                                </div>
                                {tool.description && <div className="kl-pack-check-sub">{tool.description}</div>}
                              </div>
                            </label>
                          </div>
                        ))}

                        {(contents?.skills ?? []).map((sk) => (
                          <div key={`sk-${sk.id}`} className="kl-pd-asset-row">
                            <label className="kl-pd-asset-row-main">
                              <input
                                type="checkbox"
                                checked={selectedSkills.has(sk.id)}
                                onChange={() => toggleInSet(setSelectedSkills, sk.id)}
                              />
                              <div className="kl-pack-check-main">
                                <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                                  <span className="kl-market-chip">技能</span>
                                  <strong>{sk.name}</strong>
                                  <span style={{ opacity: 0.65 }}>{sk.fileCount} 文件</span>
                                  {data.preview.conflicts.skills.includes(sk.id) && (
                                    <span className="kl-market-badge" data-tone="warn">本地同名</span>
                                  )}
                                </div>
                                {sk.description && <div className="kl-pack-check-sub">{sk.description}</div>}
                              </div>
                            </label>
                          </div>
                        ))}

                        {(contents?.automations ?? []).map((auto) => (
                          <div key={`au-${auto.localKey}`} className="kl-pd-asset-row">
                            <label className="kl-pd-asset-row-main">
                              <input
                                type="checkbox"
                                checked={selectedAutomations.has(auto.localKey)}
                                onChange={() => toggleInSet(setSelectedAutomations, auto.localKey)}
                              />
                              <div className="kl-pack-check-main">
                                <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                                  <span className="kl-market-chip">自动化草稿</span>
                                  <strong>{auto.title}</strong>
                                  <span style={{ opacity: 0.65 }}>导入后默认暂停</span>
                                </div>
                                <div className="kl-pack-check-sub">{auto.text}</div>
                              </div>
                            </label>
                          </div>
                        ))}
                      </div>
                    </section>
                  )}

                  {/* Remix Lineage */}
                  {((data.detail?.remixedFrom || manifest.remixedFrom)
                    || (data.detail && data.detail.recentRemixes.length > 0)) && (
                    <section>
                      <h3 className="kl-pd-block-heading">Remix 谱系</h3>
                      {(data.detail?.remixedFrom || manifest.remixedFrom) && (
                        <div style={{ fontSize: 12.5, color: "var(--keyline-text-secondary)", marginBottom: 8 }}>
                          Remix 自{" "}
                          <button
                            type="button"
                            style={{
                              border: 0,
                              background: "transparent",
                              color: "var(--keyline-accent)",
                              cursor: "pointer",
                              padding: 0,
                              fontSize: 12.5,
                              fontWeight: 500,
                            }}
                            onClick={() => {
                              const parentSlug = (data.detail?.remixedFrom ?? manifest.remixedFrom)?.slug;
                              if (parentSlug) onOpenRelatedSlug?.(parentSlug);
                            }}
                          >
                            {(data.detail?.remixedFrom ?? manifest.remixedFrom)?.title}
                          </button>
                        </div>
                      )}
                      {data.detail && data.detail.recentRemixes.length > 0 && (
                        <div className="kl-market-chips">
                          {data.detail.recentRemixes.map((rm) => (
                            <button
                              key={rm.slug}
                              type="button"
                              className="kl-market-pill"
                              onClick={() => onOpenRelatedSlug?.(rm.slug)}
                            >
                              {rm.title} · @{rm.authorName}
                            </button>
                          ))}
                        </div>
                      )}
                    </section>
                  )}
                </div>

                {/* Right Specification & Permissions Inspector Sidebar */}
                <aside className="kl-pd-sidebar">
                  <div className="kl-pd-side-group">
                    <h4 className="kl-pd-block-heading">安全校验</h4>
                    <div className="kl-pd-check-rows">
                      <div className="kl-pd-check-row">
                        <span
                          className="kl-pd-status-dot"
                          data-tone={data.preview.checksumVerified ? "ok" : "warn"}
                        />
                        <span>
                          {data.preview.checksumVerified ? "SHA-256 校验通过" : "未附带校验清单"}
                        </span>
                      </div>
                      <div className="kl-pd-check-row">
                        <span className="kl-pd-status-dot" data-tone="ok" />
                        <span>已通过本地脱敏 · 不含凭据</span>
                      </div>
                      {manifest.securitySummary.hasPluginDaemon && (
                        <div className="kl-pd-check-row">
                          <span className="kl-pd-status-dot" data-tone="accent" />
                          <span>独立隔离进程 · 可随时停用</span>
                        </div>
                      )}
                      {hasScripts && (
                        <div className="kl-pd-check-row">
                          <span className="kl-pd-status-dot" data-tone="warn" />
                          <span>含可执行脚本 · 受沙箱约束</span>
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="kl-pd-side-group">
                    <h4 className="kl-pd-block-heading">信息</h4>
                    <div className="kl-pd-spec-list">
                      <div className="kl-pd-spec-row">
                        <span className="kl-pd-spec-key">类型</span>
                        <span className="kl-pd-spec-val">{KIND_SPEC_LABELS[kind] || "场景套件"}</span>
                      </div>
                      <div className="kl-pd-spec-row">
                        <span className="kl-pd-spec-key">大小</span>
                        <span className="kl-pd-spec-val">{(data.preview.sizeBytes / 1024).toFixed(1)} KB</span>
                      </div>
                      {primaryPluginPreview?.runtimeMode && (
                        <div className="kl-pd-spec-row">
                          <span className="kl-pd-spec-key">运行模式</span>
                          <span className="kl-pd-spec-val">
                            {primaryPluginPreview.runtimeMode === "daemon" ? "守护进程 (daemon)" : "沙箱函数"}
                          </span>
                        </div>
                      )}
                      {sidecarCommand && (
                        <>
                          <div className="kl-pd-spec-row">
                            <span className="kl-pd-spec-key">Sidecar</span>
                            <span className="kl-pd-spec-val"><code>{sidecarCommand}</code></span>
                          </div>
                          {sidecarInstallPkg && (
                            <div className="kl-pd-spec-sub">支持一键安装 {sidecarInstallPkg}</div>
                          )}
                        </>
                      )}
                      {pluginContribs.length > 0 && (
                        <div className="kl-pd-spec-row">
                          <span className="kl-pd-spec-key">扩展能力</span>
                          <span className="kl-pd-spec-val">{pluginContribs.join("、")}</span>
                        </div>
                      )}
                      {pluginOsList && pluginOsList.length > 0 && (
                        <div className="kl-pd-spec-row">
                          <span className="kl-pd-spec-key">支持系统</span>
                          <span className="kl-pd-spec-val">
                            {pluginOsList.map((o) => OS_LABELS[o] || o).join(" / ")}
                          </span>
                        </div>
                      )}
                      {isStandalonePlugin && primaryPluginPreview?.isUpgrade && (
                        <div className="kl-pd-spec-row" style={{ alignItems: "center", marginTop: 2 }}>
                          <span className="kl-pd-spec-key">更新策略</span>
                          <select
                            className="kl-market-select"
                            style={{ fontSize: 11.5, padding: "2px 6px" }}
                            value={conflictMode}
                            onChange={(e) => setConflictMode(e.target.value as KpackConflictMode)}
                          >
                            <option value="overwrite">升级覆盖</option>
                            <option value="skip">保持当前版本</option>
                          </select>
                        </div>
                      )}
                    </div>
                  </div>

                  {combinedPermissions.length > 0 && (
                    <div className="kl-pd-side-group">
                      <h4 className="kl-pd-block-heading">申请权限 ({combinedPermissions.length})</h4>
                      <div className="kl-pd-perm-list">
                        {combinedPermissions.map((perm) => (
                          <div
                            key={perm.id}
                            className="kl-pd-perm-item"
                            data-elevated={perm.elevated ? "true" : "false"}
                          >
                            <span
                              className="kl-pd-status-dot"
                              data-tone={perm.elevated ? "warn" : "accent"}
                            />
                            <span>{perm.label}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {displayTags.length > 0 && (
                    <div className="kl-pd-side-group">
                      <h4 className="kl-pd-block-heading">标签</h4>
                      <div className="kl-market-chips">
                        {displayTags.map((tag) => (
                          <span key={tag} className="kl-market-chip">#{tag}</span>
                        ))}
                      </div>
                    </div>
                  )}
                </aside>
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
