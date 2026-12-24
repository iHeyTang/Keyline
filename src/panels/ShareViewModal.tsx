import { invoke, isTauri } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { A2UISurfaceState } from "../../packages/agent/a2ui.ts";
import type { ToolSourceKind } from "../../packages/agent/protocol.ts";
import type { CloudSpaceSummary } from "../../packages/agent/space-client.ts";
import { Button, Modal, Switch } from "../../packages/ui/index.js";
import { copyTextToClipboard } from "../shared/clipboard-text";
import { useNotice } from "../shared/FloatingNotice";
import { useI18n } from "../shared/i18n";
import {
  SHARE_VIEW_MAX_PAYLOAD_BYTES,
  type ShareViewConversationInspectResult,
  type ShareViewPreflightResult,
  type ShareViewPublishResult,
  type ShareViewSchemaResultInput,
  type SharedViewSummaryDto,
} from "../shared/share-view";
import { sharingChanged } from "./PersonalResources";
import { CreateTeam } from "./TeamHub";
import "./share-view-modal.css";

function rpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

export type ShareViewModalTarget =
  | {
      kind: "tool_surface";
      toolId?: string;
      toolSlug?: string;
      toolTitle: string;
      toolIcon?: string;
      sourceKind?: ToolSourceKind;
      surface?: A2UISurfaceState;
      schemaResult?: ShareViewSchemaResultInput;
    }
  | {
      kind: "conversation";
      sourceType: "channel" | "matter";
      channelId?: string;
      rootTaskId?: string;
      defaultTitle?: string;
    };

export interface ShareViewModalProps {
  open: boolean;
  target: ShareViewModalTarget | null;
  teams: CloudSpaceSummary[];
  cloudSignedIn: boolean;
  onTeamCreated?: (team: CloudSpaceSummary) => void;
  onOpenCloudSignIn?: () => void;
  onClose: () => void;
  onPublished?: (result: ShareViewPublishResult) => void;
}

const EXPIRY_OPTIONS: ReadonlyArray<{ value: string; days: number | null; zh: string; en: string }> = [
  { value: "7", days: 7, zh: "7 天", en: "7 days" },
  { value: "30", days: 30, zh: "30 天（推荐）", en: "30 days (Recommended)" },
  { value: "90", days: 90, zh: "90 天", en: "90 days" },
  { value: "never", days: null, zh: "永久有效", en: "Never expires" },
];

function formatKb(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function openExternalShareUrl(url: string): void {
  if (isTauri()) {
    void invoke("agent_open_link", { url }).catch(() => {
      window.open(url, "_blank", "noopener,noreferrer");
    });
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

export function ShareViewModal({
  open,
  target,
  teams,
  cloudSignedIn,
  onTeamCreated,
  onOpenCloudSignIn,
  onClose,
  onPublished,
}: ShareViewModalProps) {
  const { tr } = useI18n();
  const showNotice = useNotice();

  const [inspectData, setInspectData] = useState<ShareViewConversationInspectResult | null>(null);
  const [inspectBusy, setInspectBusy] = useState(false);

  const [selectedTurnIds, setSelectedTurnIds] = useState<string[]>([]);
  const [includeInlineTools, setIncludeInlineTools] = useState(true);
  const [includeArtifacts, setIncludeArtifacts] = useState(true);
  const [selectedArtifactIds, setSelectedArtifactIds] = useState<string[] | null>(null);
  const [includeDocuments, setIncludeDocuments] = useState(false);
  const [selectedDocKeys, setSelectedDocKeys] = useState<string[]>([]);
  const [includeStepSummaries, setIncludeStepSummaries] = useState(false);
  const [includeMarketplaceOrigin, setIncludeMarketplaceOrigin] = useState(true);

  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const editedMetaRef = useRef({ title: false, summary: false });

  const [preflight, setPreflight] = useState<ShareViewPreflightResult | null>(null);
  const [preflightBusy, setPreflightBusy] = useState(false);
  const [publishMode, setPublishMode] = useState<"create" | "update">("create");
  const [publicEnabled, setPublicEnabled] = useState(true);
  const [selectedSpaceIds, setSelectedSpaceIds] = useState<string[]>([]);
  const [expiryChoice, setExpiryChoice] = useState<string>("30");

  const [creatingTeam, setCreatingTeam] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [published, setPublished] = useState<ShareViewPublishResult | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const initializedAudienceRef = useRef(false);

  // Reset modal state whenever opened for a new target
  useEffect(() => {
    if (!open || !target) return;
    setInspectData(null);
    setPreflight(null);
    setPublished(null);
    setError(null);
    setCopiedKey(null);
    setPublishMode("create");
    setPublicEnabled(true);
    setSelectedSpaceIds([]);
    setExpiryChoice("30");
    setIncludeInlineTools(true);
    setIncludeArtifacts(true);
    setSelectedArtifactIds(null);
    setIncludeDocuments(false);
    setSelectedDocKeys([]);
    setIncludeStepSummaries(false);
    setIncludeMarketplaceOrigin(true);
    editedMetaRef.current = { title: false, summary: false };
    initializedAudienceRef.current = false;
    setTitle(target.kind === "tool_surface" ? target.toolTitle : (target.defaultTitle ?? ""));
    setSummary("");
  }, [open, target]);

  const applyExistingShareDefaults = useCallback((existing: SharedViewSummaryDto | null | undefined) => {
    if (!existing || initializedAudienceRef.current) return;
    initializedAudienceRef.current = true;
    setPublishMode("update");
    setPublicEnabled(existing.publicEnabled);
    setSelectedSpaceIds(existing.spaces.map((s) => s.spaceId));
    if (!editedMetaRef.current.title && existing.title) setTitle(existing.title);
    if (!editedMetaRef.current.summary && existing.summary) setSummary(existing.summary);
  }, []);

  // Step 1 (Conversation): inspect available turns, artifacts, documents
  useEffect(() => {
    if (!open || !target || target.kind !== "conversation") return;
    let cancelled = false;
    setInspectBusy(true);
    setError(null);
    void rpc<ShareViewConversationInspectResult>("share_view_inspect_conversation", {
      sourceType: target.sourceType,
      channelId: target.channelId,
      rootTaskId: target.rootTaskId,
    })
      .then((res) => {
        if (cancelled) return;
        setInspectData(res);
        // Default select recent up to 20 turns
        const defaultTurns = res.turns.slice(-20).map((t) => t.turnId);
        setSelectedTurnIds(defaultTurns);
        setSelectedArtifactIds(res.artifacts.filter((a) => a.supported).map((a) => a.id));
        setSelectedDocKeys(res.documents.map((d) => d.docKey));
        if (!editedMetaRef.current.title) setTitle(res.defaultTitle);
        if (!editedMetaRef.current.summary) setSummary(res.defaultSummary);
        applyExistingShareDefaults(res.existingShare);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setInspectBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, target, applyExistingShareDefaults]);

  // Step 2: Run local sanitization preflight whenever target / selection changes
  useEffect(() => {
    if (!open || !target || published) return;
    if (target.kind === "conversation") {
      if (!inspectData) return;
      if (selectedTurnIds.length === 0) {
        setPreflight(null);
        return;
      }
    }

    let cancelled = false;
    const timer = window.setTimeout(() => {
      setPreflightBusy(true);
      setError(null);
      const appearance = document.documentElement.dataset.keylineAppearance === "dark" ? "dark" : "light";
      const call = target.kind === "tool_surface"
        ? rpc<ShareViewPreflightResult>("share_view_preflight_tool", {
            toolId: target.toolId,
            toolSlug: target.toolSlug,
            toolTitle: target.toolTitle,
            toolIcon: target.toolIcon,
            sourceKind: target.sourceKind,
            surface: target.surface,
            schemaResult: target.schemaResult,
            includeMarketplaceOrigin,
            themeHint: { appearance },
          })
        : rpc<ShareViewPreflightResult>("share_view_preflight_conversation", {
            sourceType: target.sourceType,
            channelId: target.channelId,
            rootTaskId: target.rootTaskId,
            selectedTurnIds,
            includeInlineTools,
            includeArtifacts,
            ...(selectedArtifactIds ? { selectedArtifactIds } : {}),
            includeDocuments,
            ...(includeDocuments ? { selectedDocKeys } : {}),
            includeStepSummaries,
            themeHint: { appearance },
          });

      void call
        .then((res) => {
          if (cancelled) return;
          setPreflight(res);
          if (!editedMetaRef.current.title && res.title) setTitle(res.title);
          if (!editedMetaRef.current.summary && res.summary) setSummary(res.summary);
          applyExistingShareDefaults(res.existingShare);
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
    }, target.kind === "conversation" ? 180 : 0);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    open,
    target,
    published,
    inspectData,
    selectedTurnIds,
    includeInlineTools,
    includeArtifacts,
    selectedArtifactIds,
    includeDocuments,
    selectedDocKeys,
    includeStepSummaries,
    includeMarketplaceOrigin,
    applyExistingShareDefaults,
  ]);

  const existingShare = preflight?.existingShare ?? inspectData?.existingShare ?? null;
  const payloadTooLarge = Boolean(preflight && preflight.estimatedPayloadBytes > SHARE_VIEW_MAX_PAYLOAD_BYTES);
  const hasAudience = publicEnabled || selectedSpaceIds.length > 0;
  const canPublish = Boolean(
    cloudSignedIn
    && preflight
    && !preflightBusy
    && !publishing
    && !payloadTooLarge
    && hasAudience
    && title.trim().length > 0,
  );

  const toggleTurn = (turnId: string) => {
    setSelectedTurnIds((prev) => (
      prev.includes(turnId) ? prev.filter((id) => id !== turnId) : [...prev, turnId]
    ));
  };

  const toggleSpace = (spaceId: string) => {
    setSelectedSpaceIds((prev) => (
      prev.includes(spaceId) ? prev.filter((id) => id !== spaceId) : [...prev, spaceId]
    ));
  };

  const handlePublish = async () => {
    if (!canPublish || !preflight) return;
    setPublishing(true);
    setError(null);
    try {
      const expiryObj = EXPIRY_OPTIONS.find((opt) => opt.value === expiryChoice);
      const res = await rpc<ShareViewPublishResult>("share_view_publish", {
        mode: publishMode === "update" && existingShare ? "update" : "create",
        shareId: publishMode === "update" && existingShare ? existingShare.id : undefined,
        sourceKey: preflight.sourceKey,
        kind: preflight.kind,
        title: title.trim(),
        summary: summary.trim(),
        publicEnabled,
        spaceIds: selectedSpaceIds,
        expiresInDays: expiryObj ? expiryObj.days : 30,
        payload: preflight.payload,
        assets: preflight.assets,
      });
      setPublished(res);
      sharingChanged();
      onPublished?.(res);
      showNotice(
        publishMode === "update" && existingShare
          ? tr("已同步更新原链接快照", "Snapshot updated on existing link")
          : tr("已生成只读分享链接", "Read-only share link created"),
        { tone: "success" },
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPublishing(false);
    }
  };

  const handleRotatePublishedToken = async () => {
    if (!published?.share.id || rotating) return;
    setRotating(true);
    setError(null);
    try {
      const res = await rpc<{ share: SharedViewSummaryDto }>("share_view_rotate_token", {
        shareId: published.share.id,
        enablePublic: true,
      });
      setPublished((prev) => (prev ? { ...prev, share: res.share } : prev));
      sharingChanged();
      showNotice(tr("已生成新的公开链接，旧链接立即失效", "Public link rotated; previous link revoked"), { tone: "success" });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRotating(false);
    }
  };

  const handleCopy = (key: string, text: string) => {
    void copyTextToClipboard(text).then(() => {
      setCopiedKey(key);
      showNotice(tr("链接已复制到剪贴板", "Link copied to clipboard"), { tone: "success" });
      window.setTimeout(() => setCopiedKey((curr) => (curr === key ? null : curr)), 1600);
    }).catch(() => {});
  };

  const modalTitle = useMemo(() => {
    if (!target) return tr("分享视图快照", "Share View Snapshot");
    return target.kind === "tool_surface"
      ? tr("分享工具界面快照", "Share Tool View Snapshot")
      : tr("分享对话流快照", "Share Conversation Snapshot");
  }, [target, tr]);

  if (!open || !target) return null;

  return (
    <>
      <Modal
        open={open}
        className="kl-share-modal"
        title={modalTitle}
        description={
          published
            ? tr("静态只读快照已托管到 Keyline 云端，收件人无需进入你的工作区即可直接查看。", "Your static read-only snapshot is hosted on Keyline Cloud. Viewers can inspect it without accessing your workspace.")
            : tr("生成 1:1 静态只读快照，本地自动脱敏密钥与路径。对方可交互筛选、展开与复制，不会触发你本机操作。", "Creates a 1:1 static read-only snapshot with automatic local redaction of secrets and paths. Viewers can filter, expand, and copy without affecting your computer.")
        }
        onCancel={() => { if (!publishing) onClose(); }}
        actions={
          published ? (
            <Button variant="filled" onClick={onClose}>{tr("完成", "Done")}</Button>
          ) : (
            <>
              <Button variant="text" disabled={publishing} onClick={onClose}>
                {tr("取消", "Cancel")}
              </Button>
              {!cloudSignedIn ? (
                <Button variant="filled" onClick={() => onOpenCloudSignIn?.()}>
                  {tr("登录 Keyline 账号后分享", "Sign in to Share")}
                </Button>
              ) : (
                <Button variant="filled" disabled={!canPublish} onClick={() => { void handlePublish(); }}>
                  {publishing
                    ? tr("正在发布快照…", "Publishing…")
                    : publishMode === "update" && existingShare
                      ? tr("同步更新已有快照", "Update Existing Snapshot")
                      : tr("生成分享链接", "Create Share Link")}
                </Button>
              )}
            </>
          )
        }
      >
        {published ? (
          <div className="kl-share-result-panel">
            {published.share.publicEnabled && published.share.publicUrl && (
              <div className="kl-share-field">
                <span className="kl-share-field-label">
                  <span>{tr("公开只读链接（持链接可见）", "Public Read-Only Link")}</span>
                  <Button variant="text" size="small" disabled={rotating} onClick={() => { void handleRotatePublishedToken(); }}>
                    {rotating ? tr("重置中…", "Rotating…") : tr("重置公开链接", "Rotate Link")}
                  </Button>
                </span>
                <div className="kl-share-link-row">
                  <span className="kl-share-link-url" title={published.share.publicUrl}>{published.share.publicUrl}</span>
                  <Button
                    variant="filled"
                    size="small"
                    onClick={() => handleCopy("public", published.share.publicUrl!)}
                  >
                    {copiedKey === "public" ? tr("已复制", "Copied") : tr("复制链接", "Copy")}
                  </Button>
                  <Button
                    variant="glass"
                    size="small"
                    onClick={() => openExternalShareUrl(published.share.publicUrl!)}
                  >
                    {tr("打开查看", "Open")}
                  </Button>
                </div>
              </div>
            )}

            {published.share.spaces.length > 0 && (
              <div className="kl-share-field">
                <span className="kl-share-field-label">
                  {tr("团队直达链接（仅团队成员登录后可见）", "Team Links (Members Only)")}
                </span>
                {published.share.spaces.map((sp) => (
                  <div key={sp.spaceId} className="kl-share-link-row">
                    <strong style={{ fontSize: 12.5, flexShrink: 0 }}>{sp.spaceName}</strong>
                    <span className="kl-share-link-url" title={sp.shareUrl}>{sp.shareUrl}</span>
                    <Button
                      variant="glass"
                      size="small"
                      onClick={() => handleCopy(sp.spaceId, sp.shareUrl)}
                    >
                      {copiedKey === sp.spaceId ? tr("已复制", "Copied") : tr("复制", "Copy")}
                    </Button>
                    <Button
                      variant="text"
                      size="small"
                      onClick={() => openExternalShareUrl(sp.shareUrl)}
                    >
                      {tr("打开", "Open")}
                    </Button>
                  </div>
                ))}
              </div>
            )}

            {published.quota && (
              <div className="kl-share-audit" data-tone="ok">
                <span>
                  {tr("快照配额：已使用 {used} / {limit} 份 · 可随时在「账号 → 我的共享视图」撤回或管理。", "Quota: {used} / {limit} snapshots used · Manage or revoke anytime in Account → My Shared Views.", {
                    used: published.quota.used,
                    limit: published.quota.limit,
                  })}
                </span>
              </div>
            )}

            {error && <p className="kl-share-error" role="alert">{error}</p>}
          </div>
        ) : (
          <div className="kl-share-modal-grid">
            {/* Left column: Metadata, scope selection & sanitization audit */}
            <div className="kl-share-col">
              <label className="kl-share-field">
                <span className="kl-share-field-label">{tr("分享标题", "Title")}</span>
                <input
                  type="text"
                  className="kl-share-input"
                  maxLength={120}
                  value={title}
                  onChange={(e) => {
                    editedMetaRef.current.title = true;
                    setTitle(e.target.value);
                  }}
                  placeholder={tr("输入展示在分享页顶部的标题", "Title shown on the shared page")}
                />
              </label>

              <label className="kl-share-field">
                <span className="kl-share-field-label">
                  <span>{tr("简介（选填）", "Summary (Optional)")}</span>
                </span>
                <textarea
                  className="kl-share-textarea"
                  maxLength={500}
                  rows={2}
                  value={summary}
                  onChange={(e) => {
                    editedMetaRef.current.summary = true;
                    setSummary(e.target.value);
                  }}
                  placeholder={tr("补充一段说明，方便同事快速看懂这份界面或对话结论", "Optional summary to give viewers context")}
                />
              </label>

              {target.kind === "tool_surface" ? (
                <div className="kl-share-box">
                  <div className="kl-share-box-head">
                    <span>{tr("工具界面快照范围", "Tool View Snapshot")}</span>
                    <span className="kl-share-field-sub">{target.toolSlug || target.toolId}</span>
                  </div>
                  <div className="kl-share-toggle-row">
                    <span>{tr("附带工具来源标识（方便查看者识别同款工具）", "Include tool origin badge")}</span>
                    <Switch
                      checked={includeMarketplaceOrigin}
                      aria-label={tr("附带工具来源标识", "Include tool origin badge")}
                      onChange={(e) => setIncludeMarketplaceOrigin(e.target.checked)}
                    />
                  </div>
                </div>
              ) : (
                <div className="kl-share-box">
                  <div className="kl-share-box-head">
                    <span>
                      {tr("对话轮次选择 ({sel}/{total})", "Conversation Turns ({sel}/{total})", {
                        sel: selectedTurnIds.length,
                        total: inspectData?.turns.length ?? 0,
                      })}
                    </span>
                    {inspectData && inspectData.turns.length > 0 && (
                      <div className="kl-share-presets">
                        <button
                          type="button"
                          className="kl-share-preset-btn"
                          onClick={() => setSelectedTurnIds(inspectData.turns.map((t) => t.turnId))}
                        >
                          {tr("全选", "All")}
                        </button>
                        <button
                          type="button"
                          className="kl-share-preset-btn"
                          onClick={() => setSelectedTurnIds(inspectData.turns.slice(-5).map((t) => t.turnId))}
                        >
                          {tr("最近 5 轮", "Last 5")}
                        </button>
                        <button
                          type="button"
                          className="kl-share-preset-btn"
                          onClick={() => setSelectedTurnIds(inspectData.turns.slice(-10).map((t) => t.turnId))}
                        >
                          {tr("最近 10 轮", "Last 10")}
                        </button>
                      </div>
                    )}
                  </div>

                  {inspectBusy ? (
                    <span className="kl-share-field-sub">{tr("正在读取对话轮次…", "Loading conversation turns…")}</span>
                  ) : inspectData && inspectData.turns.length > 0 ? (
                    <div className="kl-share-turn-list">
                      {inspectData.turns.map((turn, idx) => {
                        const checked = selectedTurnIds.includes(turn.turnId);
                        return (
                          <label key={turn.turnId} className="kl-share-check-row">
                            <input
                              type="checkbox"
                              className="keyline-checkbox"
                              checked={checked}
                              onChange={() => toggleTurn(turn.turnId)}
                            />
                            <span className="kl-share-check-copy">
                              <span className="kl-share-check-title">
                                #{idx + 1} · {turn.preview}
                              </span>
                              <span className="kl-share-check-meta">
                                {turn.senderName ? `${turn.senderName}` : ""}
                                {turn.hasInlineTools ? tr(" · 含工具界面", " · Has tool view") : ""}
                                {turn.artifactCount > 0 ? tr(" · {n} 附件", " · {n} files", { n: turn.artifactCount }) : ""}
                              </span>
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  ) : (
                    <span className="kl-share-field-sub">{tr("当前对话暂无可分享的轮次。", "No shareable turns in this conversation yet.")}</span>
                  )}

                  <div className="kl-share-toggle-row">
                    <span>{tr("冻结内嵌 A2UI 工具小窗界面", "Freeze embedded A2UI tool windows")}</span>
                    <Switch checked={includeInlineTools} onChange={(e) => setIncludeInlineTools(e.target.checked)} />
                  </div>
                  <div className="kl-share-toggle-row">
                    <span>
                      {tr("附带图片与文本附件 ({n})", "Include images & text attachments ({n})", {
                        n: inspectData?.artifacts.filter((a) => a.supported).length ?? 0,
                      })}
                    </span>
                    <Switch checked={includeArtifacts} onChange={(e) => setIncludeArtifacts(e.target.checked)} />
                  </div>
                  {(inspectData?.documents.length ?? 0) > 0 && (
                    <div className="kl-share-toggle-row">
                      <span>
                        {tr("附带任务文档 ({n})", "Include documents ({n})", { n: inspectData?.documents.length ?? 0 })}
                      </span>
                      <Switch checked={includeDocuments} onChange={(e) => setIncludeDocuments(e.target.checked)} />
                    </div>
                  )}
                  <div className="kl-share-toggle-row">
                    <span>{tr("附带精简执行步骤摘要（默认关闭）", "Include compact step summaries (off by default)")}</span>
                    <Switch checked={includeStepSummaries} onChange={(e) => setIncludeStepSummaries(e.target.checked)} />
                  </div>
                </div>
              )}

              {/* Local Sanitization Audit */}
              <div
                className="kl-share-audit"
                data-tone={payloadTooLarge || (preflight?.warnings.length ?? 0) > 0 ? "warn" : "ok"}
              >
                <div className="kl-share-audit-stats">
                  <strong>
                    {preflightBusy
                      ? tr("正在本地捕获并执行脱敏检查…", "Capturing and scanning locally…")
                      : preflight
                        ? (preflight.redaction.redactedCount > 0
                          ? tr("本地脱敏已自动隐藏 {n} 处敏感信息", "Automatically redacted {n} sensitive items locally", { n: preflight.redaction.redactedCount })
                          : tr("本地脱敏预检通过，未命中密钥或本机路径", "Local redaction check passed (no secrets or local paths found)"))
                        : tr("等待生成快照预览", "Waiting for snapshot preflight")}
                  </strong>
                  {preflight && (
                    <span>
                      {tr("正文 {p} · 附件 {a} ({c} 项)", "Body {p} · Assets {a} ({c})", {
                        p: formatKb(preflight.estimatedPayloadBytes),
                        a: formatKb(preflight.estimatedAssetsBytes),
                        c: preflight.assets.length,
                      })}
                    </span>
                  )}
                </div>

                {preflight && preflight.findings.length > 0 && (
                  <ul className="kl-share-findings">
                    {preflight.findings.slice(0, 12).map((f, i) => (
                      <li key={i}>
                        [{f.category}] {f.preview} {f.count > 1 ? `×${f.count}` : ""}
                      </li>
                    ))}
                  </ul>
                )}

                {preflight && preflight.warnings.length > 0 && (
                  <ul className="kl-share-findings">
                    {preflight.warnings.map((w, i) => (
                      <li key={i}>{w}</li>
                    ))}
                  </ul>
                )}
              </div>
            </div>

            {/* Right column: Mode, Public Link, Team Access, Expiry */}
            <div className="kl-share-col">
              {existingShare && (
                <div className="kl-share-box">
                  <div className="kl-share-box-head">
                    <span>{tr("已有分享记录", "Existing Snapshot Found")}</span>
                    <span className="kl-share-field-sub">
                      {tr("已查看 {n} 次", "{n} views", { n: existingShare.viewCount })}
                    </span>
                  </div>
                  <div className="kl-share-mode-switch">
                    <button
                      type="button"
                      className="kl-share-mode-btn"
                      aria-pressed={publishMode === "update"}
                      onClick={() => setPublishMode("update")}
                    >
                      {tr("更新原链接快照", "Update Existing Link")}
                    </button>
                    <button
                      type="button"
                      className="kl-share-mode-btn"
                      aria-pressed={publishMode === "create"}
                      onClick={() => setPublishMode("create")}
                    >
                      {tr("另建新链接", "Create New Link")}
                    </button>
                  </div>
                </div>
              )}

              <div className="kl-share-box">
                <div className="kl-share-toggle-row">
                  <div>
                    <div style={{ fontWeight: 600 }}>{tr("公开只读链接", "Public Read-Only Link")}</div>
                    <div className="kl-share-field-sub">
                      {tr("任何持链接的人均可直接查看（默认不进入搜索引擎）", "Anyone with the link can view (noindex by default)")}
                    </div>
                  </div>
                  <Switch
                    checked={publicEnabled}
                    aria-label={tr("开启公开只读链接", "Enable public read-only link")}
                    onChange={(e) => setPublicEnabled(e.target.checked)}
                  />
                </div>
              </div>

              <div className="kl-share-box">
                <div className="kl-share-box-head">
                  <span>{tr("分享给指定团队（可多选）", "Share with Teams")}</span>
                  {cloudSignedIn && onTeamCreated && (
                    <Button variant="text" size="small" onClick={() => setCreatingTeam(true)}>
                      {tr("+ 创建团队", "+ New Team")}
                    </Button>
                  )}
                </div>
                {teams.length === 0 ? (
                  <span className="kl-share-field-sub">
                    {tr("你尚未加入任何团队。可点击右上角创建团队，或直接开启公开链接分享。", "You are not in any team yet. Create a team or use a public link.")}
                  </span>
                ) : (
                  <div className="kl-share-check-list">
                    {teams.map((t) => {
                      const checked = selectedSpaceIds.includes(t.id);
                      return (
                        <label key={t.id} className="kl-share-check-row">
                          <input
                            type="checkbox"
                            className="keyline-checkbox"
                            checked={checked}
                            onChange={() => toggleSpace(t.id)}
                          />
                          <span className="kl-share-check-copy">
                            <span className="kl-share-check-title">{t.name}</span>
                            <span className="kl-share-check-meta">
                              {tr("{n} 位成员", "{n} members", { n: t.memberCount })}
                            </span>
                          </span>
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>

              <label className="kl-share-field">
                <span className="kl-share-field-label">{tr("快照有效期", "Expiration")}</span>
                <select
                  className="kl-share-select"
                  value={expiryChoice}
                  onChange={(e) => setExpiryChoice(e.target.value)}
                >
                  {EXPIRY_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {tr(opt.zh, opt.en)}
                    </option>
                  ))}
                </select>
              </label>

              {!hasAudience && (
                <p className="kl-share-error" role="alert">
                  {tr("请至少开启「公开只读链接」或选择 1 个团队。", "Enable Public Link or select at least 1 team.")}
                </p>
              )}

              {error && <p className="kl-share-error" role="alert">{error}</p>}
            </div>
          </div>
        )}
      </Modal>

      {creatingTeam && (
        <CreateTeam
          onCreated={(team) => {
            setCreatingTeam(false);
            onTeamCreated?.(team);
            setSelectedSpaceIds((prev) => (prev.includes(team.id) ? prev : [...prev, team.id]));
          }}
          onCancel={() => setCreatingTeam(false)}
        />
      )}
    </>
  );
}
