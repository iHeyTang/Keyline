import { invoke, isTauri } from "@tauri-apps/api/core";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { A2UISurfaceState } from "../../packages/agent/a2ui.ts";
import type { ToolSourceKind } from "../../packages/agent/protocol.ts";
import type { CloudSpaceSummary } from "../../packages/agent/space-client.ts";
import {
  Button,
  CapsuleSelect,
  Modal,
  SegmentedCapsule,
  Switch,
} from "../../packages/ui/index.js";
import { copyTextToClipboard } from "../shared/clipboard-text";
import { useNotice } from "../shared/FloatingNotice";
import { useI18n } from "../shared/i18n";
import {
  SHARE_VIEW_MAX_PAYLOAD_BYTES,
  type ShareViewAssetRef,
  type ShareViewConversationInspectResult,
  type ShareViewPreflightResult,
  type ShareViewPublishResult,
  type ShareViewRedactionCategory,
  type ShareViewSchemaResultInput,
  type SharedViewReadResult,
  type SharedViewSummaryDto,
} from "../shared/share-view";
import { sharingChanged } from "./PersonalResources";
import { CreateTeam } from "./TeamHub";
import "./share-view-modal.css";

const LazyShareViewerContent = lazy(() =>
  import("../share/ShareViewerContent").then((mod) => ({ default: mod.ShareViewerContent })),
);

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
      /** Exact messages selected directly inside the conversation stream. */
      selectedMessageIds?: string[];
      /** Re-opens in-stream selection preserving the user's current selection. */
      onReselect?: () => void;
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
  { value: "30", days: 30, zh: "30 天", en: "30 days" },
  { value: "90", days: 90, zh: "90 天", en: "90 days" },
  { value: "never", days: null, zh: "永久有效", en: "Never expires" },
];

type FallbackRangePreset = "recent5" | "recent10" | "all";

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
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

function categoryHumanLabel(category: ShareViewRedactionCategory, tr: (zh: string, en: string) => string): string {
  switch (category) {
    case "local_path":
      return tr("本机路径", "Local paths");
    case "secret":
      return tr("密钥或令牌", "API keys & tokens");
    case "private_key":
      return tr("私钥内容", "Private keys");
    case "webhook":
      return tr("Webhook 地址", "Webhook URLs");
    default:
      return tr("敏感信息", "Sensitive items");
  }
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

  const [fallbackRange, setFallbackRange] = useState<FallbackRangePreset>("recent10");
  const [includeInlineTools, setIncludeInlineTools] = useState(true);
  const [includeArtifacts, setIncludeArtifacts] = useState(true);
  const [includeDocuments, setIncludeDocuments] = useState(false);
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

  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [redactionDetailOpen, setRedactionDetailOpen] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewViewport, setPreviewViewport] = useState<"desktop" | "mobile">("desktop");
  const [previewAppearance, setPreviewAppearance] = useState<"light" | "dark">(() => (
    typeof document !== "undefined" && document.documentElement.dataset.keylineAppearance === "dark"
      ? "dark"
      : "light"
  ));
  const [previewAssetUrls, setPreviewAssetUrls] = useState<Map<string, string>>(() => new Map());

  const [creatingTeam, setCreatingTeam] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [published, setPublished] = useState<ShareViewPublishResult | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const initializedAudienceRef = useRef(false);

  const hasExplicitSelection = Boolean(
    target?.kind === "conversation" && target.selectedMessageIds && target.selectedMessageIds.length > 0,
  );
  const explicitSelectionKey = target?.kind === "conversation" && target.selectedMessageIds?.length
    ? target.selectedMessageIds.join(",")
    : "";

  // Reset state whenever opened for a new target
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
    setFallbackRange("recent10");
    setIncludeInlineTools(true);
    setIncludeArtifacts(true);
    setIncludeDocuments(false);
    setIncludeStepSummaries(false);
    setIncludeMarketplaceOrigin(true);
    setAdvancedOpen(false);
    setRedactionDetailOpen(false);
    setPreviewOpen(false);
    setPreviewViewport("desktop");
    setPreviewAppearance(
      document.documentElement.dataset.keylineAppearance === "dark" ? "dark" : "light",
    );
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

  // Inspect conversation metadata (documents count, existing share, fallback turn range)
  useEffect(() => {
    if (!open || !target || target.kind !== "conversation") return;
    let cancelled = false;
    setInspectBusy(true);
    void rpc<ShareViewConversationInspectResult>("share_view_inspect_conversation", {
      sourceType: target.sourceType,
      channelId: target.channelId,
      rootTaskId: target.rootTaskId,
    })
      .then((res) => {
        if (cancelled) return;
        setInspectData(res);
        if (!editedMetaRef.current.title && res.defaultTitle) setTitle(res.defaultTitle);
        applyExistingShareDefaults(res.existingShare);
      })
      .catch((err) => {
        if (!cancelled && !hasExplicitSelection) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setInspectBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, target, hasExplicitSelection, applyExistingShareDefaults]);

  const fallbackTurnIds = useMemo(() => {
    if (!inspectData?.turns.length) return [];
    if (fallbackRange === "recent5") return inspectData.turns.slice(-5).map((t) => t.turnId);
    if (fallbackRange === "recent10") return inspectData.turns.slice(-10).map((t) => t.turnId);
    return inspectData.turns.map((t) => t.turnId);
  }, [inspectData, fallbackRange]);

  // Run local sanitization preflight whenever target / options change
  useEffect(() => {
    if (!open || !target || published) return;
    if (target.kind === "conversation" && !hasExplicitSelection) {
      if (!inspectData || fallbackTurnIds.length === 0) {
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
            ...(hasExplicitSelection
              ? { selectedMessageIds: target.selectedMessageIds }
              : { selectedTurnIds: fallbackTurnIds }),
            includeInlineTools,
            includeArtifacts,
            includeDocuments,
            ...(includeDocuments && inspectData?.documents.length
              ? { selectedDocKeys: inspectData.documents.map((d) => d.docKey) }
              : {}),
            includeStepSummaries,
            themeHint: { appearance },
          });

      void call
        .then((res) => {
          if (cancelled) return;
          setPreflight(res);
          if (!editedMetaRef.current.title && res.title) setTitle(res.title);
          if (!editedMetaRef.current.summary && target.kind === "tool_surface" && res.summary) {
            setSummary(res.summary);
          }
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
    }, target.kind === "conversation" && !hasExplicitSelection ? 120 : 0);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    open,
    target,
    published,
    hasExplicitSelection,
    explicitSelectionKey,
    inspectData,
    fallbackTurnIds,
    includeInlineTools,
    includeArtifacts,
    includeDocuments,
    includeStepSummaries,
    includeMarketplaceOrigin,
    applyExistingShareDefaults,
  ]);

  const existingShare = preflight?.existingShare ?? inspectData?.existingShare ?? null;

  // Materialize local Blob URLs for extracted images/attachments only while previewing
  useEffect(() => {
    if (!open || !previewOpen || !preflight?.assets.length) {
      setPreviewAssetUrls(new Map());
      return;
    }
    const created: string[] = [];
    const next = new Map<string, string>();
    for (const asset of preflight.assets) {
      if (!asset.dataBase64) continue;
      try {
        const bin = atob(asset.dataBase64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) {
          bytes[i] = bin.charCodeAt(i);
        }
        const blob = new Blob([bytes], { type: asset.mimeType || "application/octet-stream" });
        const url = URL.createObjectURL(blob);
        created.push(url);
        next.set(asset.assetId, url);
      } catch {
        // Skip malformed base64
      }
    }
    setPreviewAssetUrls(next);
    return () => {
      for (const u of created) URL.revokeObjectURL(u);
    };
  }, [open, previewOpen, preflight]);

  const previewReadResult = useMemo<SharedViewReadResult | null>(() => {
    if (!previewOpen || !preflight) return null;
    const expiryObj = EXPIRY_OPTIONS.find((opt) => opt.value === expiryChoice);
    const expiresAt = expiryObj?.days ? Date.now() + expiryObj.days * 86_400_000 : null;
    const cleanTitle = title.trim() || preflight.title;
    const cleanSummary = summary.trim();
    const firstTeam = !publicEnabled && selectedSpaceIds.length > 0
      ? teams.find((t) => t.id === selectedSpaceIds[0])
      : undefined;
    return {
      share: {
        id: existingShare?.id ?? "preview",
        kind: preflight.kind,
        title: cleanTitle,
        summary: cleanSummary,
        authorName: tr("我", "Me"),
        ...(firstTeam ? { spaceId: firstTeam.id, spaceName: firstTeam.name } : {}),
        meta: {},
        viewCount: existingShare?.viewCount ?? 0,
        expiresAt,
        createdAt: preflight.payload.capturedAt,
        updatedAt: preflight.payload.capturedAt,
      },
      payload: {
        ...preflight.payload,
        title: cleanTitle,
        ...(cleanSummary ? { summary: cleanSummary } : { summary: undefined }),
      },
      assets: preflight.payload.assets.map((a) => ({
        assetId: a.assetId,
        name: a.name,
        mimeType: a.mimeType,
        sizeBytes: a.sizeBytes,
        sha256: a.sha256,
        url: previewAssetUrls.get(a.assetId) ?? "",
      })),
    };
  }, [
    previewOpen,
    preflight,
    expiryChoice,
    title,
    summary,
    publicEnabled,
    selectedSpaceIds,
    teams,
    existingShare,
    previewAssetUrls,
    tr,
  ]);

  const handlePreviewDownloadAsset = useCallback((asset: ShareViewAssetRef) => {
    const url = previewAssetUrls.get(asset.assetId);
    if (!url) return;
    const link = document.createElement("a");
    link.href = url;
    link.download = asset.name;
    link.click();
  }, [previewAssetUrls]);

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
      setPreviewOpen(false);
      sharingChanged();
      onPublished?.(res);
      showNotice(
        publishMode === "update" && existingShare
          ? tr("已更新原分享链接", "Existing share link updated")
          : tr("分享链接已生成", "Share link created"),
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
      showNotice(tr("已重置公开链接，旧链接立即失效", "Public link rotated; previous link revoked"), { tone: "success" });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRotating(false);
    }
  };

  const handleCopy = (key: string, text: string) => {
    void copyTextToClipboard(text).then(() => {
      setCopiedKey(key);
      showNotice(tr("链接已复制", "Link copied"), { tone: "success" });
      window.setTimeout(() => setCopiedKey((curr) => (curr === key ? null : curr)), 1600);
    }).catch(() => {});
  };

  const selectedExpiry = EXPIRY_OPTIONS.find((opt) => opt.value === expiryChoice) ?? EXPIRY_OPTIONS[1]!;
  const selectedExpiryLabel = tr(selectedExpiry.zh, selectedExpiry.en);

  const selectedMessageCount = useMemo(() => {
    if (target?.kind !== "conversation") return 0;
    if (preflight?.payload.kind === "conversation") {
      return preflight.payload.conversation.messages.length;
    }
    return target.selectedMessageIds?.length ?? 0;
  }, [target, preflight]);

  const redactionSummaryLines = useMemo(() => {
    if (!preflight) return [];
    const cats = Object.entries(preflight.redaction.categories ?? {})
      .filter(([, count]) => typeof count === "number" && count > 0) as Array<[ShareViewRedactionCategory, number]>;
    return cats.map(([cat, count]) => ({
      category: cat,
      label: categoryHumanLabel(cat, tr),
      count,
    }));
  }, [preflight, tr]);

  const advancedHint = useMemo(() => {
    if (!target) return "";
    if (target.kind === "tool_surface") {
      return includeMarketplaceOrigin ? "" : tr("隐藏来源", "Origin hidden");
    }
    const tags: string[] = [];
    if (includeDocuments && (inspectData?.documents.length ?? 0) > 0) tags.push(tr("含文档", "Docs"));
    if (includeStepSummaries) tags.push(tr("含步骤", "Steps"));
    if (!includeInlineTools) tags.push(tr("不含工具", "No tools"));
    if (!includeArtifacts) tags.push(tr("不含附件", "No files"));
    return tags.join(" · ");
  }, [target, includeMarketplaceOrigin, includeDocuments, inspectData?.documents.length, includeStepSummaries, includeInlineTools, includeArtifacts, tr]);

  const modalTitle = useMemo(() => {
    if (published) return tr("分享链接已生成", "Share Link Ready");
    if (!target) return tr("分享", "Share");
    return target.kind === "tool_surface"
      ? tr("分享工具界面", "Share Tool View")
      : tr("分享对话", "Share Conversation");
  }, [published, target, tr]);

  const modalDescription = useMemo(() => {
    if (published) {
      return tr("对方可在浏览器直接查看只读内容，随时可在「账号 → 我的共享视图」撤回。", "Viewers can open this read-only page in any browser. Revoke anytime in Account → My Shared Views.");
    }
    return tr("生成只读网页链接，本机路径与密钥将自动隐藏。", "Creates a read-only web link with local paths and secrets automatically hidden.");
  }, [published, tr]);

  const canPreview = Boolean(preflight && !preflightBusy && !published);

  if (!open || !target) return null;

  const docCount = inspectData?.documents.length ?? 0;
  const assetCount = preflight?.assets.length ?? 0;

  return (
    <>
      <Modal
        open={open}
        className={previewOpen && !published ? "kl-share-modal kl-share-modal-preview" : "kl-share-modal"}
        title={previewOpen && !published ? "" : modalTitle}
        description={previewOpen && !published ? undefined : modalDescription}
        onCancel={() => {
          if (publishing) return;
          if (previewOpen && !published) {
            setPreviewOpen(false);
            return;
          }
          onClose();
        }}
        actions={
          previewOpen && !published ? undefined : published ? (
            <Button variant="filled" className="kl-share-accent-btn" onClick={onClose}>
              {tr("完成", "Done")}
            </Button>
          ) : (
            <div className="kl-share-footer-bar">
              <Button
                variant="glass"
                size="small"
                disabled={!canPreview || publishing}
                onClick={() => setPreviewOpen(true)}
              >
                <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M1.6 8s2.4-4.2 6.4-4.2S14.4 8 14.4 8 12 12.2 8 12.2 1.6 8 1.6 8Z" />
                  <circle cx="8" cy="8" r="2" />
                </svg>
                <span>{tr("预览效果", "Preview")}</span>
              </Button>
              <div className="kl-share-footer-right">
                <Button variant="text" disabled={publishing} onClick={onClose}>
                  {tr("取消", "Cancel")}
                </Button>
                {!cloudSignedIn ? (
                  <Button variant="filled" className="kl-share-accent-btn" onClick={() => onOpenCloudSignIn?.()}>
                    {tr("登录后分享", "Sign in to Share")}
                  </Button>
                ) : (
                  <Button
                    variant="filled"
                    className="kl-share-accent-btn"
                    disabled={!canPublish}
                    onClick={() => { void handlePublish(); }}
                  >
                    {publishing
                      ? tr("生成中…", "Creating…")
                      : publishMode === "update" && existingShare
                        ? tr("更新链接", "Update Link")
                        : tr("生成链接", "Create Link")}
                  </Button>
                )}
              </div>
            </div>
          )
        }
      >
        {previewOpen && !published && previewReadResult ? (
          <div className="kl-share-preview-root">
            <div className="kl-share-preview-bar">
              <div className="kl-share-preview-bar-left">
                <Button variant="glass" size="small" disabled={publishing} onClick={() => setPreviewOpen(false)}>
                  {tr("← 返回设置", "← Back")}
                </Button>
                <span className="kl-share-preview-hint">
                  {preflight && preflight.redaction.redactedCount > 0
                    ? tr("已自动隐藏 {n} 处敏感信息", "{n} sensitive items hidden", { n: preflight.redaction.redactedCount })
                    : tr("发布前实景预览", "Pre-publish preview")}
                </span>
              </div>

              <div className="kl-share-preview-bar-center">
                <SegmentedCapsule aria-label={tr("预览设备尺寸", "Preview viewport")}>
                  <Button
                    variant="capsule"
                    size="small"
                    aria-pressed={previewViewport === "desktop"}
                    onClick={() => setPreviewViewport("desktop")}
                  >
                    {tr("桌面端", "Desktop")}
                  </Button>
                  <Button
                    variant="capsule"
                    size="small"
                    aria-pressed={previewViewport === "mobile"}
                    onClick={() => setPreviewViewport("mobile")}
                  >
                    {tr("手机端", "Mobile")}
                  </Button>
                </SegmentedCapsule>

                <Button
                  variant="glass"
                  size="small"
                  onClick={() => setPreviewAppearance((a) => (a === "dark" ? "light" : "dark"))}
                >
                  {previewAppearance === "dark" ? tr("浅色", "Light") : tr("深色", "Dark")}
                </Button>
              </div>

              <div className="kl-share-preview-bar-right">
                {!cloudSignedIn ? (
                  <Button variant="filled" size="small" className="kl-share-accent-btn" onClick={() => onOpenCloudSignIn?.()}>
                    {tr("登录后分享", "Sign in")}
                  </Button>
                ) : (
                  <Button
                    variant="filled"
                    size="small"
                    className="kl-share-accent-btn"
                    disabled={!canPublish}
                    onClick={() => { void handlePublish(); }}
                  >
                    {publishing
                      ? tr("生成中…", "Creating…")
                      : publishMode === "update" && existingShare
                        ? tr("确认更新链接", "Update Link")
                        : tr("确认生成链接", "Publish Link")}
                  </Button>
                )}
              </div>
            </div>

            {error && <p className="kl-share-error kl-share-preview-err" role="alert">{error}</p>}

            <div className="kl-share-preview-stage" data-viewport={previewViewport} data-appearance={previewAppearance}>
              <div className="kl-share-preview-frame" data-viewport={previewViewport} data-appearance={previewAppearance}>
                <Suspense
                  fallback={(
                    <div className="kl-share-preview-loading">
                      {tr("正在渲染发布预览…", "Rendering preview…")}
                    </div>
                  )}
                >
                  <LazyShareViewerContent
                    data={previewReadResult}
                    assetUrlById={previewAssetUrls}
                    onDownloadAsset={handlePreviewDownloadAsset}
                    onOpenExternalLink={openExternalShareUrl}
                    preview={{
                      appearance: previewAppearance,
                      viewport: previewViewport,
                      onToggleAppearance: () => setPreviewAppearance((a) => (a === "dark" ? "light" : "dark")),
                    }}
                  />
                </Suspense>
              </div>
            </div>
          </div>
        ) : published ? (
          <div className="kl-share-result">
            {published.share.publicEnabled && published.share.publicUrl && (
              <div className="kl-share-result-block">
                <div className="kl-share-result-head">
                  <span>{tr("公开链接", "Public Link")}</span>
                  <button
                    type="button"
                    className="kl-share-inline-link"
                    disabled={rotating}
                    onClick={() => { void handleRotatePublishedToken(); }}
                  >
                    {rotating ? tr("重置中…", "Rotating…") : tr("重置链接", "Rotate")}
                  </button>
                </div>
                <div className="kl-share-link-card">
                  <span className="kl-share-link-url" title={published.share.publicUrl}>
                    {published.share.publicUrl}
                  </span>
                  <Button
                    variant="filled"
                    size="small"
                    className="kl-share-accent-btn"
                    onClick={() => handleCopy("public", published.share.publicUrl!)}
                  >
                    {copiedKey === "public" ? tr("已复制", "Copied") : tr("复制", "Copy")}
                  </Button>
                  <Button
                    variant="glass"
                    size="small"
                    onClick={() => openExternalShareUrl(published.share.publicUrl!)}
                  >
                    {tr("打开", "Open")}
                  </Button>
                </div>
              </div>
            )}

            {published.share.spaces.length > 0 && (
              <div className="kl-share-result-block">
                <div className="kl-share-result-head">
                  <span>{tr("团队链接", "Team Links")}</span>
                  <span className="kl-share-muted">{tr("仅团队成员可见", "Members only")}</span>
                </div>
                <div className="kl-share-team-links">
                  {published.share.spaces.map((sp) => (
                    <div key={sp.spaceId} className="kl-share-link-card">
                      <span className="kl-share-team-link-name">{sp.spaceName}</span>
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
              </div>
            )}

            {published.quota && (
              <div className="kl-share-quota-note">
                {tr("云端分享配额已用 {used} / {limit}", "Cloud share quota: {used} / {limit} used", {
                  used: published.quota.used,
                  limit: published.quota.limit,
                })}
              </div>
            )}

            {error && <p className="kl-share-error" role="alert">{error}</p>}
          </div>
        ) : (
          <div className="kl-share-sheet">
            {/* Compact selection / source context bar */}
            {target.kind === "conversation" ? (
              hasExplicitSelection ? (
                <div className="kl-share-context-pill">
                  <span className="kl-share-context-main">
                    <span className="kl-share-context-dot" aria-hidden="true">
                      <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M2.2 6.3 4.8 8.9 9.8 3.4" />
                      </svg>
                    </span>
                    <span>
                      {tr("已选 {n} 条对话内容", "{n} messages selected", { n: selectedMessageCount })}
                    </span>
                  </span>
                  {target.onReselect && (
                    <button
                      type="button"
                      className="kl-share-inline-link"
                      onClick={() => {
                        const reselect = target.onReselect;
                        onClose();
                        reselect?.();
                      }}
                    >
                      {tr("重新选择", "Change")}
                    </button>
                  )}
                </div>
              ) : (
                <div className="kl-share-context-pill">
                  <span className="kl-share-context-main">
                    {inspectBusy
                      ? tr("正在读取对话…", "Loading conversation…")
                      : tr("对话范围（共 {n} 轮）", "Range ({n} turns)", { n: inspectData?.turns.length ?? 0 })}
                  </span>
                  {inspectData && inspectData.turns.length > 0 && (
                    <SegmentedCapsule className="kl-share-range-seg" aria-label={tr("对话范围", "Conversation range")}>
                      <Button
                        variant="capsule"
                        size="small"
                        aria-pressed={fallbackRange === "recent5"}
                        onClick={() => setFallbackRange("recent5")}
                      >
                        {tr("近 5 轮", "Last 5")}
                      </Button>
                      <Button
                        variant="capsule"
                        size="small"
                        aria-pressed={fallbackRange === "recent10"}
                        onClick={() => setFallbackRange("recent10")}
                      >
                        {tr("近 10 轮", "Last 10")}
                      </Button>
                      <Button
                        variant="capsule"
                        size="small"
                        aria-pressed={fallbackRange === "all"}
                        onClick={() => setFallbackRange("all")}
                      >
                        {tr("全部", "All")}
                      </Button>
                    </SegmentedCapsule>
                  )}
                </div>
              )
            ) : (
              <div className="kl-share-context-pill">
                <span className="kl-share-context-main">
                  <span className="kl-share-tool-badge" aria-hidden="true">
                    {target.toolIcon || "⌘"}
                  </span>
                  <span className="kl-share-context-title">{target.toolTitle}</span>
                </span>
                <span className="kl-share-muted">{tr("当前界面状态", "Current view")}</span>
              </div>
            )}

            {/* Single clean title field */}
            <label className="kl-share-field">
              <span className="kl-share-label">{tr("标题", "Title")}</span>
              <input
                type="text"
                className="kl-share-input"
                maxLength={120}
                value={title}
                onChange={(e) => {
                  editedMetaRef.current.title = true;
                  setTitle(e.target.value);
                }}
                placeholder={tr("展示在分享页顶部的标题", "Title shown on the shared page")}
              />
            </label>

            {/* Update existing share vs create new (only when previously shared) */}
            {existingShare && (
              <div className="kl-share-existing-row">
                <SegmentedCapsule className="kl-share-mode-seg" aria-label={tr("分享方式", "Share mode")}>
                  <Button
                    variant="capsule"
                    size="small"
                    aria-pressed={publishMode === "update"}
                    onClick={() => setPublishMode("update")}
                  >
                    {tr("更新原链接", "Update existing")}
                  </Button>
                  <Button
                    variant="capsule"
                    size="small"
                    aria-pressed={publishMode === "create"}
                    onClick={() => setPublishMode("create")}
                  >
                    {tr("新建链接", "Create new")}
                  </Button>
                </SegmentedCapsule>
                <span className="kl-share-muted">
                  {tr("原链接已浏览 {n} 次", "{n} views", { n: existingShare.viewCount })}
                </span>
              </div>
            )}

            {/* Unified Apple-native grouped settings surface: Audience & Expiry */}
            <div className="kl-share-group">
              <div className="kl-share-row">
                <div className="kl-share-row-copy">
                  <span className="kl-share-row-title">{tr("公开链接", "Public link")}</span>
                  <span className="kl-share-row-sub">
                    {tr("知道链接的人均可直接查看", "Anyone with the link can view")}
                  </span>
                </div>
                <Switch
                  checked={publicEnabled}
                  aria-label={tr("开启公开链接", "Enable public link")}
                  onChange={(e) => setPublicEnabled(e.target.checked)}
                />
              </div>

              {teams.length === 0 ? (
                <div className="kl-share-row">
                  <div className="kl-share-row-copy">
                    <span className="kl-share-row-title">{tr("分享给团队", "Share with team")}</span>
                    <span className="kl-share-row-sub">
                      {tr("创建或加入团队后可仅限成员查看", "Create or join a team to restrict access")}
                    </span>
                  </div>
                  {cloudSignedIn && onTeamCreated && (
                    <Button variant="glass" size="small" onClick={() => setCreatingTeam(true)}>
                      {tr("创建团队", "New Team")}
                    </Button>
                  )}
                </div>
              ) : (
                <div className="kl-share-row kl-share-row-stack">
                  <div className="kl-share-row-head">
                    <span className="kl-share-row-title">{tr("分享给团队", "Share with teams")}</span>
                    {cloudSignedIn && onTeamCreated && (
                      <button
                        type="button"
                        className="kl-share-inline-link"
                        onClick={() => setCreatingTeam(true)}
                      >
                        {tr("+ 新建团队", "+ New")}
                      </button>
                    )}
                  </div>
                  <div className="kl-share-team-chips" role="group" aria-label={tr("选择团队", "Select teams")}>
                    {teams.map((t) => {
                      const active = selectedSpaceIds.includes(t.id);
                      return (
                        <button
                          key={t.id}
                          type="button"
                          className="kl-share-team-chip"
                          aria-pressed={active}
                          onClick={() => toggleSpace(t.id)}
                        >
                          <span className="kl-share-team-chip-check" aria-hidden="true">
                            {active ? (
                              <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M2.2 6.3 4.8 8.9 9.8 3.4" />
                              </svg>
                            ) : null}
                          </span>
                          <span className="kl-share-team-chip-name">{t.name}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="kl-share-row">
                <span className="kl-share-row-title">{tr("链接有效期", "Link expires")}</span>
                <CapsuleSelect
                  variant="compact"
                  aria-label={tr("链接有效期", "Link expiration")}
                  selectedLabel={selectedExpiryLabel}
                  value={expiryChoice}
                  onChange={(e) => setExpiryChoice(e.target.value)}
                >
                  {EXPIRY_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {tr(opt.zh, opt.en)}
                    </option>
                  ))}
                </CapsuleSelect>
              </div>
            </div>

            {/* Quiet collapsible More Options */}
            <div className="kl-share-more-wrap">
              <button
                type="button"
                className="kl-share-more-toggle"
                aria-expanded={advancedOpen}
                onClick={() => setAdvancedOpen((v) => !v)}
              >
                <span className="kl-share-more-left">
                  <svg
                    className="kl-share-chev"
                    data-open={advancedOpen || undefined}
                    width="12"
                    height="12"
                    viewBox="0 0 12 12"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="m4.5 2.75 3.25 3.25-3.25 3.25" />
                  </svg>
                  <span>{tr("更多选项", "More options")}</span>
                </span>
                {advancedHint && <span className="kl-share-muted">{advancedHint}</span>}
              </button>

              {advancedOpen && (
                <div className="kl-share-more-panel">
                  <div className="kl-share-group">
                    {target.kind === "tool_surface" ? (
                      <div className="kl-share-row">
                        <span className="kl-share-row-title">{tr("展示工具来源标识", "Show tool origin badge")}</span>
                        <Switch
                          checked={includeMarketplaceOrigin}
                          aria-label={tr("展示工具来源标识", "Show tool origin badge")}
                          onChange={(e) => setIncludeMarketplaceOrigin(e.target.checked)}
                        />
                      </div>
                    ) : (
                      <>
                        <div className="kl-share-row">
                          <span className="kl-share-row-title">{tr("包含内嵌工具界面", "Include embedded tool views")}</span>
                          <Switch
                            checked={includeInlineTools}
                            aria-label={tr("包含内嵌工具界面", "Include embedded tool views")}
                            onChange={(e) => setIncludeInlineTools(e.target.checked)}
                          />
                        </div>
                        <div className="kl-share-row">
                          <span className="kl-share-row-title">
                            {assetCount > 0
                              ? tr("包含图片与附件 ({n})", "Include images & files ({n})", { n: assetCount })
                              : tr("包含图片与附件", "Include images & files")}
                          </span>
                          <Switch
                            checked={includeArtifacts}
                            aria-label={tr("包含图片与附件", "Include images & files")}
                            onChange={(e) => setIncludeArtifacts(e.target.checked)}
                          />
                        </div>
                        {docCount > 0 && (
                          <div className="kl-share-row">
                            <span className="kl-share-row-title">
                              {tr("包含任务文档 ({n})", "Include task documents ({n})", { n: docCount })}
                            </span>
                            <Switch
                              checked={includeDocuments}
                              aria-label={tr("包含任务文档", "Include task documents")}
                              onChange={(e) => setIncludeDocuments(e.target.checked)}
                            />
                          </div>
                        )}
                        <div className="kl-share-row">
                          <span className="kl-share-row-title">{tr("包含执行步骤摘要", "Include execution step summary")}</span>
                          <Switch
                            checked={includeStepSummaries}
                            aria-label={tr("包含执行步骤摘要", "Include execution step summary")}
                            onChange={(e) => setIncludeStepSummaries(e.target.checked)}
                          />
                        </div>
                      </>
                    )}
                    <div className="kl-share-row kl-share-row-stack">
                      <span className="kl-share-row-title">{tr("简介备注（选填）", "Note (optional)")}</span>
                      <input
                        type="text"
                        className="kl-share-input kl-share-input-compact"
                        maxLength={240}
                        value={summary}
                        onChange={(e) => {
                          editedMetaRef.current.summary = true;
                          setSummary(e.target.value);
                        }}
                        placeholder={tr("给查看者的一句补充说明", "Optional short note for viewers")}
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Quiet single-line privacy / redaction status (expandable on demand) */}
            <div
              className="kl-share-privacy"
              data-tone={payloadTooLarge || (preflight?.warnings.length ?? 0) > 0 ? "warn" : "ok"}
            >
              <div className="kl-share-privacy-head">
                <span className="kl-share-privacy-main">
                  <svg
                    className="kl-share-shield-icon"
                    width="13"
                    height="13"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M8 1.8 13 3.9v3.7c0 3.2-2.1 5.6-5 6.6-2.9-1-5-3.4-5-6.6V3.9L8 1.8Z" />
                    <path d="m5.8 8.1 1.5 1.5 3-3.1" />
                  </svg>
                  <span>
                    {preflightBusy
                      ? tr("正在准备并检查敏感信息…", "Preparing and checking privacy…")
                      : preflight
                        ? (preflight.redaction.redactedCount > 0
                          ? tr("已自动隐藏 {n} 处本机路径或密钥", "Automatically hid {n} local paths or secrets", { n: preflight.redaction.redactedCount })
                          : tr("隐私检查通过，未含本机路径或密钥", "Privacy check passed · no sensitive data found"))
                        : tr("等待确认分享范围", "Waiting for share selection")}
                  </span>
                </span>
                {preflight && (preflight.redaction.redactedCount > 0 || preflight.warnings.length > 0) && (
                  <button
                    type="button"
                    className="kl-share-inline-link"
                    onClick={() => setRedactionDetailOpen((v) => !v)}
                  >
                    {redactionDetailOpen ? tr("收起", "Hide") : tr("详情", "Details")}
                  </button>
                )}
              </div>

              {redactionDetailOpen && preflight && (
                <div className="kl-share-privacy-details">
                  <div className="kl-share-privacy-meta">
                    {tr("体积 {body}{assets}", "Size {body}{assets}", {
                      body: formatSize(preflight.estimatedPayloadBytes),
                      assets: preflight.assets.length > 0
                        ? tr(" · 附件 {n} 项 ({size})", " · {n} files ({size})", {
                            n: preflight.assets.length,
                            size: formatSize(preflight.estimatedAssetsBytes),
                          })
                        : "",
                    })}
                  </div>
                  {redactionSummaryLines.length > 0 && (
                    <div className="kl-share-privacy-tags">
                      {redactionSummaryLines.map((item) => (
                        <span key={item.category} className="kl-share-privacy-tag">
                          {item.label} · {item.count}
                        </span>
                      ))}
                    </div>
                  )}
                  {preflight.warnings.length > 0 && (
                    <ul className="kl-share-privacy-warnings">
                      {preflight.warnings.map((w, i) => (
                        <li key={i}>{w}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>

            {!hasAudience && (
              <p className="kl-share-error" role="alert">
                {tr("请至少开启「公开链接」或选择一个团队。", "Enable Public Link or select at least one team.")}
              </p>
            )}

            {payloadTooLarge && (
              <p className="kl-share-error" role="alert">
                {tr("所选内容超过 2 MB 上限，请减少选中的对话条数或关闭部分选项。", "Selected content exceeds the 2 MB limit. Select fewer messages or turn off optional items.")}
              </p>
            )}

            {error && <p className="kl-share-error" role="alert">{error}</p>}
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
