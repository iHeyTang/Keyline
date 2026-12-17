import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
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
        setConflictMode(res.preview.isNativeKplugin || res.preview.manifest.kind === "plugin" ? "overwrite" : "rename_copy");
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

  const isNativeKplugin = Boolean(data?.preview.isNativeKplugin || manifest?.kind === "plugin");
  const displayTitle = data?.detail?.title || manifest?.title;
  const displaySummary = data?.detail?.summary || manifest?.summary;
  const displayDescription = data?.detail?.description || manifest?.description;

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

  const elevatedPerms = manifest?.securitySummary.elevatedToolPermissions ?? [];
  const pluginPerms = manifest?.securitySummary.pluginPermissions ?? [];
  const hasPluginRisks = Boolean(
    manifest?.securitySummary.hasPluginDaemon
    || manifest?.securitySummary.hasPluginSidecar
    || pluginPerms.some((p) => PLUGIN_ELEVATED_SET.has(p)),
  );
  const hasScripts = Boolean(
    manifest?.securitySummary.hasMicroToolScripts || manifest?.securitySummary.hasSkillScripts,
  );
  const firstInstalledPlugin = installResult?.created.plugins?.[0];

  return (
    <Modal
      open={Boolean(target)}
      title={
        installResult
          ? `${isNativeKplugin ? "已安装能力插件" : "已安装并 Remix"}「${installResult.templateTitle}」`
          : displayTitle
            ? `${(data?.detail?.icon || manifest?.icon) ? `${data?.detail?.icon || manifest?.icon} ` : ""}${displayTitle}`
            : "加载模板预览…"
      }
      onCancel={() => {
        if (!installing) onClose();
      }}
      actions={
        installResult ? (
          <div className="kl-pack-modal-footer">
            <Button variant="text" onClick={onClose}>
              留在广场
            </Button>
            <div className="kl-pack-modal-footer-right">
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
                <Button
                  variant="filled"
                  onClick={() => {
                    onClose();
                    onJumpAfterInstall({ section: "plugins", pluginSlug: firstInstalledPlugin.slug });
                  }}
                >
                  去插件管理查看
                </Button>
              )}
              {!firstInstalledPlugin && installResult.created.partners[0] && onJumpAfterInstall && (
                <Button
                  variant="filled"
                  onClick={() => {
                    onClose();
                    onJumpAfterInstall({ section: "chat", agentId: installResult.created.partners[0]!.id });
                  }}
                >
                  去和「{installResult.created.partners[0].name}」对话
                </Button>
              )}
              {!firstInstalledPlugin && !installResult.created.partners[0] && installResult.created.tools[0] && onJumpAfterInstall && (
                <Button
                  variant="filled"
                  onClick={() => {
                    onClose();
                    onJumpAfterInstall({ section: "tools", toolId: installResult.created.tools[0]!.id });
                  }}
                >
                  去工具台打开小工具
                </Button>
              )}
              {!firstInstalledPlugin && !installResult.created.partners[0] && !installResult.created.tools[0] && (
                <Button variant="filled" onClick={onClose}>
                  完成
                </Button>
              )}
            </div>
          </div>
        ) : (
          <div className="kl-pack-modal-footer">
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              {data?.source === "cloud" && data.detail?.shareUrl && (
                <Button
                  size="small"
                  variant="text"
                  onClick={async () => {
                    await copyTextToClipboard(data.detail!.shareUrl!);
                    setCopiedShare(true);
                    window.setTimeout(() => setCopiedShare(false), 1800);
                  }}
                >
                  {copiedShare ? "已复制分享链接" : "复制分享链接"}
                </Button>
              )}
              {data?.source === "cloud" && cloudSignedIn && (
                <Button size="small" variant="text" onClick={handleStar}>
                  {starred ? `★ 已赞 (${starCount})` : `☆ 赞 (${starCount})`}
                </Button>
              )}
              {data?.source === "cloud" && cloudSignedIn && !data.detail?.official && !data.detail?.isMine && (
                <Button size="small" variant="text" disabled={reporting || reportDone} onClick={handleReport}>
                  {reportDone ? "已提交举报" : "举报"}
                </Button>
              )}
            </div>
            <div className="kl-pack-modal-footer-right">
              <Button variant="text" disabled={installing} onClick={onClose}>
                取消
              </Button>
              <Button
                variant="filled"
                disabled={loading || installing || !data || totalChecked === 0}
                onClick={handleInstall}
              >
                {installing
                  ? "安装中…"
                  : isNativeKplugin
                    ? "确认权限并安装插件"
                    : `一键安装并 Remix (${totalChecked})`}
              </Button>
            </div>
          </div>
        )
      }
    >
      <div className="kl-pack-modal-body">
        {loading && <div className="kl-market-empty">正在读取模板包并执行安全检查…</div>}

        {error && (
          <div className="kl-market-banner" data-tone="warn">
            <span>{error}</span>
          </div>
        )}

        {installResult && (
          <div className="kl-pack-section">
            <div className="kl-market-banner" data-tone="ok" style={{ marginBottom: 4 }}>
              <span>
                {isNativeKplugin
                  ? "能力插件安装完成！已启用并挂载至 Keyline 插件宿主，可在「设置 → 插件」查看状态或安装 Sidecar。"
                  : "导入完成！已在本地自动建立伙伴、技能、快捷指令、小工具与能力插件的绑定关系，并记录 Remix 谱系。"}
              </span>
            </div>
            <ul className="kl-pack-sanitize-list">
              {(installResult.created.plugins?.length ?? 0) > 0 && (
                <li>
                  新增/更新能力插件：
                  {installResult.created.plugins!.map((p) => `${p.name} (v${p.version})`).join("、")}
                </li>
              )}
              {installResult.created.partners.length > 0 && (
                <li>新增/更新伙伴：{installResult.created.partners.map((p) => p.name).join("、")}</li>
              )}
              {installResult.created.playbooks.length > 0 && (
                <li>新增/更新快捷指令：{installResult.created.playbooks.map((p) => p.title).join("、")}</li>
              )}
              {installResult.created.tools.length > 0 && (
                <li>新增/更新小工具：{installResult.created.tools.map((t) => t.title).join("、")}</li>
              )}
              {installResult.created.skills.length > 0 && (
                <li>新增/更新技能：{installResult.created.skills.map((s) => s.name).join("、")}</li>
              )}
              {installResult.created.automations.length > 0 && (
                <li>
                  导入自动化草稿（已默认暂停）：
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
        )}

        {!loading && data && manifest && !installResult && (
          <>
            {/* Overview & Lineage */}
            <div className="kl-pack-section">
              <div className="kl-market-card-meta" style={{ marginTop: 0 }}>
                <span className="kl-market-badge" data-tone="accent">
                  v{manifest.version}
                </span>
                {data.detail?.official && (
                  <span className="kl-market-badge" data-tone="official">官方精选</span>
                )}
                <span>作者：{data.detail?.authorName || manifest.author?.name || (isNativeKplugin ? "本地 .kplugin" : "本地 .kpack")}</span>
                {data.detail && (
                  <>
                    <span>· {data.detail.installCount} 安装</span>
                    <span>· {data.detail.remixCount} Remix</span>
                  </>
                )}
              </div>
              {displaySummary && (
                <p style={{ margin: 0, fontSize: 13, color: "var(--keyline-text-primary)" }}>
                  {displaySummary}
                </p>
              )}
              {displayDescription && (
                <p
                  style={{
                    margin: 0,
                    fontSize: 12,
                    color: "var(--keyline-text-secondary)",
                    whiteSpace: "pre-wrap",
                  }}
                >
                  {displayDescription}
                </p>
              )}
              {(data.detail?.remixedFrom || manifest.remixedFrom) && (
                <div style={{ fontSize: 12, color: "var(--keyline-text-secondary)" }}>
                  Remix 自{" "}
                  <button
                    type="button"
                    style={{
                      border: 0,
                      background: "transparent",
                      color: "var(--keyline-accent)",
                      cursor: "pointer",
                      padding: 0,
                      fontSize: 12,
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
                  <span style={{ fontSize: 11, color: "var(--keyline-text-secondary)" }}>社区 Remix：</span>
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
            </div>

            {/* Security & Permission Review */}
            <div
              className="kl-pack-sanitize-box"
              data-has-findings={elevatedPerms.length > 0 || hasScripts || hasPluginRisks ? "true" : "false"}
            >
              <div style={{ fontWeight: 600 }}>
                {elevatedPerms.length > 0 || hasScripts || hasPluginRisks
                  ? "安全与权限审查提示（含脚本、插件守护进程或扩展权限）"
                  : "安全校验通过 · 纯声明式配置或低风险沙盒"}
              </div>
              <ul className="kl-pack-sanitize-list">
                <li>
                  包完整性：{data.preview.checksumVerified ? "SHA-256 校验通过" : "未附带校验清单"}（
                  {(data.preview.sizeBytes / 1024).toFixed(1)} KB）
                </li>
                {manifest.securitySummary.hasPluginDaemon && (
                  <li>包含能力插件守护进程（daemon），将在独立隔离进程中运行，可随时在「设置 → 插件」停用或卸载。</li>
                )}
                {manifest.securitySummary.hasPluginSidecar && (
                  <li>插件声明了外部 Sidecar 服务，需你明确授权后按需安装或拉起。</li>
                )}
                {pluginPerms.length > 0 && (
                  <li>
                    插件申请权限：
                    {pluginPerms.map((p) => PLUGIN_PERMISSION_LABELS[p] || p).join("、")}
                  </li>
                )}
                {elevatedPerms.length > 0 && (
                  <li>
                    小工具申请高风险权限：
                    {elevatedPerms.map((p) => MICRO_TOOL_PERMISSION_LABELS[p] || p).join("、")}
                  </li>
                )}
                {hasScripts && <li>包含小工具/技能可执行脚本，运行仍受 Keyline 本地沙箱与审批策略约束。</li>}
                {(contents?.automations?.length ?? 0) > 0 && (
                  <li>包含 {contents!.automations.length} 条自动化草稿，导入后默认暂停，需你手动确认再启用。</li>
                )}
                {data.preview.warnings.map((w, i) => (
                  <li key={`pw-${i}`}>{w}</li>
                ))}
              </ul>
            </div>

            {/* Selective Install + Inline Partner Remix */}
            <div className="kl-pack-section">
              <div className="kl-pack-section-title">
                <span>
                  {isNativeKplugin
                    ? "确认能力插件详情与申请权限"
                    : "勾选要导入的内容（可在安装前直接微调伙伴人设）"}
                </span>
                <select
                  className="kl-market-select"
                  value={conflictMode}
                  onChange={(e) => setConflictMode(e.target.value as KpackConflictMode)}
                >
                  {!isNativeKplugin && <option value="rename_copy">同名时保留副本 (Remix)</option>}
                  <option value="overwrite">{isNativeKplugin ? "已安装时升级覆盖" : "覆盖本地同名项"}</option>
                  <option value="skip">跳过本地已有项</option>
                </select>
              </div>

              {(contents?.plugins ?? []).length > 0 && (
                <div className="kl-pack-checklist">
                  <div style={{ fontSize: 11.5, fontWeight: 600, color: "var(--keyline-text-secondary)" }}>
                    能力插件 (.kplugin) ({selectedPlugins.size}/{contents!.plugins!.length})
                  </div>
                  {contents!.plugins!.map((pl) => {
                    const pp = data.preview.pluginPreviews?.[pl.slug];
                    const perms = pp?.permissions ?? pl.permissions ?? [];
                    const riskNotice = pp?.riskNotice ?? pl.riskNotice;
                    const sidecarCommand = pp?.sidecarCommand ?? pl.sidecarCommand;
                    const sidecarInstallPkg = pp?.sidecarInstallPackage ?? pl.sidecarInstallPackage;
                    const contribs = pl.contributesSummary ?? [];
                    return (
                      <label key={pl.slug} className="kl-pack-check-item">
                        <input
                          type="checkbox"
                          checked={selectedPlugins.has(pl.slug)}
                          onChange={() => toggleInSet(setSelectedPlugins, pl.slug)}
                        />
                        <div className="kl-pack-check-main">
                          <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                            <strong>{pp?.name || pl.name}</strong>
                            <span style={{ opacity: 0.65 }}>v{pp?.version || pl.version}</span>
                            {pp?.runtimeMode && (
                              <span className="kl-market-chip">{pp.runtimeMode}</span>
                            )}
                            {pp?.isUpgrade && (
                              <span className="kl-market-badge" data-tone="warn">
                                将从 v{pp.existingVersion} 升级
                              </span>
                            )}
                            {!pp?.isUpgrade && data.preview.conflicts.plugins?.includes(pl.slug) && (
                              <span className="kl-market-badge" data-tone="warn">本地已装</span>
                            )}
                          </div>
                          {(pp?.tagline || pl.tagline) && (
                            <div className="kl-pack-check-sub">{pp?.tagline || pl.tagline}</div>
                          )}
                          {contribs.length > 0 && (
                            <div className="kl-market-chips" style={{ marginTop: 4 }}>
                              {contribs.map((c) => (
                                <span key={c} className="kl-market-chip">{c}</span>
                              ))}
                            </div>
                          )}
                          {sidecarCommand && (
                            <div className="kl-pack-check-sub" style={{ marginTop: 4 }}>
                              托管 Sidecar：<code>{sidecarCommand}</code>
                              {sidecarInstallPkg ? `（支持一键安装 ${sidecarInstallPkg}）` : ""}
                            </div>
                          )}
                          {perms.length > 0 && (
                            <div className="kl-market-chips" style={{ marginTop: 4 }}>
                              {perms.map((perm) => (
                                <span
                                  key={perm}
                                  className="kl-market-badge"
                                  data-tone={PLUGIN_ELEVATED_SET.has(perm) ? "warn" : undefined}
                                >
                                  {PLUGIN_PERMISSION_LABELS[perm] || perm}
                                </span>
                              ))}
                            </div>
                          )}
                          {riskNotice && (
                            <div
                              className="kl-market-banner"
                              data-tone="warn"
                              style={{ marginTop: 6, padding: "6px 8px", fontSize: 11.5 }}
                            >
                              <span>{riskNotice}</span>
                            </div>
                          )}
                        </div>
                      </label>
                    );
                  })}
                </div>
              )}

              {(contents?.partners ?? []).length > 0 && (
                <div className="kl-pack-checklist">
                  <div style={{ fontSize: 11.5, fontWeight: 600, color: "var(--keyline-text-secondary)" }}>
                    AI 伙伴 ({selectedPartners.size}/{contents!.partners.length})
                  </div>
                  {contents!.partners.map((p) => {
                    const ov = partnerOverrides[p.localKey] ?? {};
                    const isConflict = data.preview.conflicts.partners.includes(p.localKey);
                    const isEditing = editingPartnerKey === p.localKey;
                    return (
                      <div key={p.localKey} className="kl-pack-check-item" style={{ flexDirection: "column" }}>
                        <div style={{ display: "flex", alignItems: "flex-start", gap: 8, width: "100%" }}>
                          <input
                            type="checkbox"
                            checked={selectedPartners.has(p.localKey)}
                            onChange={() => toggleInSet(setSelectedPartners, p.localKey)}
                          />
                          <div className="kl-pack-check-main">
                            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                              <strong>{ov.name || p.name}</strong>
                              {(ov.roleTitle || p.roleTitle) && (
                                <span style={{ opacity: 0.7 }}>· {ov.roleTitle || p.roleTitle}</span>
                              )}
                              {isConflict && <span className="kl-market-badge" data-tone="warn">本地同名</span>}
                            </div>
                            <div className="kl-pack-check-sub">{p.description}</div>
                          </div>
                          <Button
                            size="small"
                            variant="text"
                            onClick={() => setEditingPartnerKey(isEditing ? null : p.localKey)}
                          >
                            {isEditing ? "收起定制" : "Remix 定制"}
                          </Button>
                        </div>
                        {isEditing && (
                          <div style={{ width: "100%", display: "grid", gap: 8, marginTop: 8, paddingTop: 8, borderTop: "1px solid var(--keyline-dialog-border, rgb(128 128 128 / 12%))" }}>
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
                              <label>系统提示词（按你的工作流微调）</label>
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
                </div>
              )}

              {(contents?.playbooks ?? []).length > 0 && (
                <div className="kl-pack-checklist">
                  <div style={{ fontSize: 11.5, fontWeight: 600, color: "var(--keyline-text-secondary)" }}>
                    快捷指令 Playbook ({selectedPlaybooks.size}/{contents!.playbooks.length})
                  </div>
                  {contents!.playbooks.map((pb) => (
                    <label key={pb.localKey} className="kl-pack-check-item">
                      <input
                        type="checkbox"
                        checked={selectedPlaybooks.has(pb.localKey)}
                        onChange={() => toggleInSet(setSelectedPlaybooks, pb.localKey)}
                      />
                      <div className="kl-pack-check-main">
                        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                          <strong>{pb.title}</strong>
                          {pb.slashSlug && <span style={{ opacity: 0.65 }}>/{pb.slashSlug}</span>}
                          {data.preview.conflicts.playbooks.includes(pb.localKey) && (
                            <span className="kl-market-badge" data-tone="warn">本地同名</span>
                          )}
                        </div>
                        {pb.description && <div className="kl-pack-check-sub">{pb.description}</div>}
                      </div>
                    </label>
                  ))}
                </div>
              )}

              {(contents?.tools ?? []).length > 0 && (
                <div className="kl-pack-checklist">
                  <div style={{ fontSize: 11.5, fontWeight: 600, color: "var(--keyline-text-secondary)" }}>
                    A2UI 小工具 ({selectedTools.size}/{contents!.tools.length})
                  </div>
                  {contents!.tools.map((tool) => {
                    const tp = data.preview.toolPreviews[tool.slug];
                    const perms = tp?.permissions ?? tool.permissions ?? [];
                    return (
                      <label key={tool.slug} className="kl-pack-check-item">
                        <input
                          type="checkbox"
                          checked={selectedTools.has(tool.slug)}
                          onChange={() => toggleInSet(setSelectedTools, tool.slug)}
                        />
                        <div className="kl-pack-check-main">
                          <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                            <strong>{tool.title}</strong>
                            <span style={{ opacity: 0.65 }}>v{tool.version}</span>
                            {data.preview.conflicts.tools.includes(tool.slug) && (
                              <span className="kl-market-badge" data-tone="warn">本地同名</span>
                            )}
                          </div>
                          {tool.description && <div className="kl-pack-check-sub">{tool.description}</div>}
                          {perms.length > 0 && (
                            <div className="kl-market-chips" style={{ marginTop: 4 }}>
                              {perms.map((perm) => (
                                <span
                                  key={perm}
                                  className="kl-market-badge"
                                  data-tone={ELEVATED_SET.has(perm) ? "warn" : undefined}
                                >
                                  {MICRO_TOOL_PERMISSION_LABELS[perm] || perm}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      </label>
                    );
                  })}
                </div>
              )}

              {(contents?.skills ?? []).length > 0 && (
                <div className="kl-pack-checklist">
                  <div style={{ fontSize: 11.5, fontWeight: 600, color: "var(--keyline-text-secondary)" }}>
                    技能 SKILL ({selectedSkills.size}/{contents!.skills.length})
                  </div>
                  {contents!.skills.map((sk) => (
                    <label key={sk.id} className="kl-pack-check-item">
                      <input
                        type="checkbox"
                        checked={selectedSkills.has(sk.id)}
                        onChange={() => toggleInSet(setSelectedSkills, sk.id)}
                      />
                      <div className="kl-pack-check-main">
                        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                          <strong>{sk.name}</strong>
                          <span style={{ opacity: 0.65 }}>{sk.fileCount} 个文件</span>
                          {data.preview.conflicts.skills.includes(sk.id) && (
                            <span className="kl-market-badge" data-tone="warn">本地同名</span>
                          )}
                        </div>
                        {sk.description && <div className="kl-pack-check-sub">{sk.description}</div>}
                      </div>
                    </label>
                  ))}
                </div>
              )}

              {(contents?.automations ?? []).length > 0 && (
                <div className="kl-pack-checklist">
                  <div style={{ fontSize: 11.5, fontWeight: 600, color: "var(--keyline-text-secondary)" }}>
                    定时自动化草稿 ({selectedAutomations.size}/{contents!.automations.length})
                  </div>
                  {contents!.automations.map((auto) => (
                    <label key={auto.localKey} className="kl-pack-check-item">
                      <input
                        type="checkbox"
                        checked={selectedAutomations.has(auto.localKey)}
                        onChange={() => toggleInSet(setSelectedAutomations, auto.localKey)}
                      />
                      <div className="kl-pack-check-main">
                        <div>
                          <strong>{auto.title}</strong>
                          <span style={{ opacity: 0.65 }}> · 导入后默认暂停</span>
                        </div>
                        <div className="kl-pack-check-sub">{auto.text}</div>
                      </div>
                    </label>
                  ))}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
