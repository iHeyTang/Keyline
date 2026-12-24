import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  classifyInlineA2UIAction,
  isSafeA2UIHref,
  type A2UISurfaceState,
  type A2UIUserAction,
} from "../../packages/agent/a2ui.ts";
import { Button, SegmentedCapsule } from "../../packages/ui/index.js";
import "../../packages/ui/button.css";
import { KeylineA2UIRenderer } from "../a2ui/KeylineA2UIRenderer";
import { AgentMarkdown } from "../panels/AgentMarkdown";
import { KeylineMarkdownWorkspaceProvider } from "../panels/AgentSnippetCard";
import { browserLinkHref } from "../panels/browser-links";
import { useNotice } from "../shared/FloatingNotice";
import { getIntlLocale, useI18n } from "../shared/i18n";
import {
  SHARE_ASSET_URI_PREFIX,
  SHARE_VIEW_INLINE_IMAGE_MIMES,
  resolveSurfaceAssetUrls,
  type SharedConversationPayload,
  type SharedInlineToolSnapshot,
  type SharedToolSurfacePayload,
  type SharedViewAssetMetaDto,
  type SharedViewReadResult,
  type ShareViewAssetRef,
} from "../shared/share-view";
import { cloudBridge } from "../web/cloud-bridge";
import { WebAuthGate } from "../web/WebAuthGate";
import "./share-viewer.css";

export type ParsedShareRoute =
  | { kind: "public"; publicToken: string }
  | { kind: "space"; spaceId: string; shareId: string }
  | { kind: "invalid" };

export function parseShareRoute(pathname: string): ParsedShareRoute {
  const clean = pathname.replace(/\/+$/, "");
  const pubMatch = /^\/share\/([a-zA-Z0-9_-]{8,128})$/.exec(clean);
  if (pubMatch) {
    return { kind: "public", publicToken: decodeURIComponent(pubMatch[1]!) };
  }
  const spaceMatch = /^\/s\/([^/]+)\/share\/([a-zA-Z0-9_-]{4,128})$/.exec(clean);
  if (spaceMatch) {
    return {
      kind: "space",
      spaceId: decodeURIComponent(spaceMatch[1]!),
      shareId: decodeURIComponent(spaceMatch[2]!),
    };
  }
  return { kind: "invalid" };
}

function formatDateTime(ts: number): string {
  try {
    return new Intl.DateTimeFormat(getIntlLocale(), {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(ts));
  } catch {
    return new Date(ts).toLocaleString();
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function rewriteShareAssetText(text: string, assetUrlById: ReadonlyMap<string, string>): string {
  if (!text.includes(SHARE_ASSET_URI_PREFIX) || assetUrlById.size === 0) return text;
  return text.replace(/share-asset:\/\/([a-zA-Z0-9_-]{1,64})/g, (match, id: string) => (
    assetUrlById.get(id) ?? match
  ));
}

function handleSafeBrowserLink(rawHref: string): void {
  const safe = browserLinkHref(isSafeA2UIHref(rawHref));
  if (!safe) return;
  window.open(safe, "_blank", "noopener,noreferrer");
}

function SharedToolSurfaceView({
  payload,
  assetUrlById,
  onPreviewAsset,
}: {
  payload: SharedToolSurfacePayload;
  assetUrlById: ReadonlyMap<string, string>;
  onPreviewAsset: (asset: ShareViewAssetRef) => void;
}) {
  const { tr } = useI18n();
  const showNotice = useNotice();
  const resolvedBaseSurface = useMemo<A2UISurfaceState>(
    () => resolveSurfaceAssetUrls(payload.surface, assetUrlById),
    [payload.surface, assetUrlById],
  );
  const [localDataModel, setLocalDataModel] = useState<Record<string, unknown>>(() => ({
    ...resolvedBaseSurface.dataModel,
  }));

  useEffect(() => {
    setLocalDataModel({ ...resolvedBaseSurface.dataModel });
  }, [resolvedBaseSurface]);

  const liveSurface = useMemo<A2UISurfaceState>(
    () => ({ ...resolvedBaseSurface, dataModel: localDataModel }),
    [resolvedBaseSurface, localDataModel],
  );

  const handleSafeAction = useCallback((action: A2UIUserAction) => {
    const kind = classifyInlineA2UIAction(action.actionName);
    if (kind === "copy") {
      const raw = action.context?.text ?? action.context?.value ?? action.context?.code ?? "";
      const text = typeof raw === "string" ? raw : JSON.stringify(raw);
      if (text) {
        void navigator.clipboard?.writeText(text).then(
          () => showNotice(tr("已复制到剪贴板", "Copied to clipboard"), { tone: "success" }),
          () => {},
        );
      }
      return;
    }
    if (kind === "link") {
      const href = isSafeA2UIHref(action.context?.href ?? action.context?.url);
      if (href) handleSafeBrowserLink(href);
    }
  }, [showNotice, tr]);

  const nonInlineAssets = useMemo(
    () => payload.assets.filter((a) => !SHARE_VIEW_INLINE_IMAGE_MIMES.has(a.mimeType)),
    [payload.assets],
  );

  return (
    <section className="kl-share-tool-stage">
      <div className="kl-share-tool-stage-bar">
        <span>
          {tr("工具来源：{title}", "Tool: {title}", { title: payload.origin.toolTitle })}
          {" · "}
          <code>{payload.origin.toolSlug}</code>
        </span>
        <span>{tr("只读交互快照（支持筛选、排序、展开与复制）", "Read-only snapshot (filter, sort, expand & copy)")}</span>
      </div>
      <div className="kl-share-tool-stage-body">
        <KeylineA2UIRenderer
          surface={liveSurface}
          readOnly
          onDataChange={setLocalDataModel}
          onUserAction={handleSafeAction}
          onOpenLink={handleSafeBrowserLink}
        />
      </div>
      {nonInlineAssets.length > 0 && (
        <div className="kl-share-attachments" style={{ padding: "0 16px 16px" }}>
          {nonInlineAssets.map((asset) => (
            <button
              key={asset.assetId}
              type="button"
              className="kl-share-file-chip"
              onClick={() => onPreviewAsset(asset)}
            >
              <span>{asset.name}</span>
              <span style={{ opacity: 0.65 }}>{formatBytes(asset.sizeBytes)}</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

function SharedConversationView({
  payload,
  assetUrlById,
  onPreviewAsset,
}: {
  payload: SharedConversationPayload;
  assetUrlById: ReadonlyMap<string, string>;
  onPreviewAsset: (asset: ShareViewAssetRef) => void;
}) {
  const { tr } = useI18n();
  const docs = payload.documents ?? [];
  const [activeTab, setActiveTab] = useState<"thread" | "docs">("thread");
  const [activeDocKey, setActiveDocKey] = useState<string>(docs[0]?.docKey ?? "");

  const participantById = useMemo(() => {
    const map = new Map(payload.conversation.participants.map((p) => [p.id, p]));
    return map;
  }, [payload.conversation.participants]);

  const assetRefById = useMemo(() => {
    const map = new Map(payload.assets.map((a) => [a.assetId, a]));
    return map;
  }, [payload.assets]);

  const currentDoc = useMemo(
    () => docs.find((d) => d.docKey === activeDocKey) ?? docs[0],
    [docs, activeDocKey],
  );

  return (
    <KeylineMarkdownWorkspaceProvider
      agents={[]}
      matters={[]}
      tools={[]}
      readOnlySnapshot
    >
      {docs.length > 0 && (
        <div className="kl-share-tabs-bar">
          <SegmentedCapsule>
            <Button
              variant="capsule"
              size="small"
              aria-pressed={activeTab === "thread"}
              onClick={() => setActiveTab("thread")}
            >
              {tr("对话流 ({n})", "Conversation ({n})", { n: payload.conversation.messages.length })}
            </Button>
            <Button
              variant="capsule"
              size="small"
              aria-pressed={activeTab === "docs"}
              onClick={() => setActiveTab("docs")}
            >
              {tr("附带文档 ({n})", "Documents ({n})", { n: docs.length })}
            </Button>
          </SegmentedCapsule>
        </div>
      )}

      {activeTab === "docs" && currentDoc ? (
        <div className="kl-share-docs-layout">
          <nav className="kl-share-docs-list" aria-label={tr("文档列表", "Documents")}>
            {docs.map((doc) => (
              <button
                key={doc.docKey}
                type="button"
                className="kl-share-doc-nav-btn"
                data-active={doc.docKey === currentDoc.docKey ? "true" : undefined}
                onClick={() => setActiveDocKey(doc.docKey)}
              >
                <span>{doc.title}</span>
                <span style={{ fontSize: 11, opacity: 0.7 }}>{doc.kind} · {doc.docKey}</span>
              </button>
            ))}
          </nav>
          <article className="kl-share-doc-view">
            <AgentMarkdown
              text={rewriteShareAssetText(currentDoc.content, assetUrlById)}
              incomplete={false}
              superseded
              onOpenLink={handleSafeBrowserLink}
            />
          </article>
        </div>
      ) : (
        <div className="kl-share-thread">
          {payload.conversation.messages.map((msg) => {
            const participant = msg.senderId ? participantById.get(msg.senderId) : undefined;
            const displayName = msg.senderName || participant?.name || (msg.role === "user" ? tr("我", "Me") : tr("伙伴", "Partner"));
            const monogram = participant?.monogram || displayName.slice(0, 1);

            const inlineToolMap = new Map<string, SharedInlineToolSnapshot>();
            for (const snap of msg.inlineTools ?? []) {
              inlineToolMap.set(snap.embedKey, {
                ...snap,
                ...(snap.surface ? { surface: resolveSurfaceAssetUrls(snap.surface, assetUrlById) } : {}),
              });
            }

            const attachedRefs = (msg.attachmentAssetIds ?? [])
              .map((id) => assetRefById.get(id))
              .filter((a): a is ShareViewAssetRef => Boolean(a));

            return (
              <article key={msg.id} className="kl-share-msg" data-role={msg.role}>
                <header className="kl-share-msg-head">
                  {msg.role !== "user" && (
                    <span className="kl-share-msg-avatar" aria-hidden="true">{monogram}</span>
                  )}
                  <span className="kl-share-msg-name">{displayName}</span>
                  {participant?.roleTitle && (
                    <span className="kl-share-msg-role">{participant.roleTitle}</span>
                  )}
                  <time className="kl-share-msg-time">{formatDateTime(msg.createdAt)}</time>
                </header>

                <div className="kl-share-msg-card">
                  {msg.steps && msg.steps.length > 0 && (
                    <details className="kl-share-steps">
                      <summary>
                        {tr("执行步骤摘要 · {n} 步", "Execution steps · {n}", { n: msg.steps.length })}
                      </summary>
                      <ol className="kl-share-steps-list">
                        {msg.steps.map((step, idx) => (
                          <li key={idx}>
                            <strong>{step.label}</strong>
                            {step.status ? ` (${step.status})` : ""}
                            {step.detail ? ` — ${step.detail}` : ""}
                          </li>
                        ))}
                      </ol>
                    </details>
                  )}

                  {msg.content && (
                    <AgentMarkdown
                      text={rewriteShareAssetText(msg.content, assetUrlById)}
                      incomplete={false}
                      superseded
                      sharedInlineTools={inlineToolMap.size > 0 ? inlineToolMap : undefined}
                      onOpenLink={handleSafeBrowserLink}
                    />
                  )}

                  {attachedRefs.length > 0 && (
                    <div className="kl-share-attachments">
                      {attachedRefs.map((asset) => {
                        const resolvedUrl = assetUrlById.get(asset.assetId);
                        if (SHARE_VIEW_INLINE_IMAGE_MIMES.has(asset.mimeType) && resolvedUrl) {
                          return (
                            <button
                              key={asset.assetId}
                              type="button"
                              className="kl-share-image-thumb"
                              title={asset.name}
                              onClick={() => onPreviewAsset(asset)}
                            >
                              <img src={resolvedUrl} alt={asset.name} loading="lazy" />
                            </button>
                          );
                        }
                        return (
                          <button
                            key={asset.assetId}
                            type="button"
                            className="kl-share-file-chip"
                            onClick={() => onPreviewAsset(asset)}
                          >
                            <span>{asset.name}</span>
                            <span style={{ opacity: 0.65 }}>{formatBytes(asset.sizeBytes)}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </KeylineMarkdownWorkspaceProvider>
  );
}

export function ShareViewerContent({
  data,
  assetUrlById,
  onDownloadAsset,
}: {
  data: SharedViewReadResult;
  assetUrlById: ReadonlyMap<string, string>;
  onDownloadAsset: (asset: ShareViewAssetRef) => void;
}) {
  const { tr } = useI18n();
  const showNotice = useNotice();
  const [previewAsset, setPreviewAsset] = useState<ShareViewAssetRef | null>(null);
  const [darkMode, setDarkMode] = useState(() => document.documentElement.dataset.keylineAppearance === "dark");

  const toggleAppearance = () => {
    const next = !darkMode;
    setDarkMode(next);
    document.documentElement.dataset.keylineAppearance = next ? "dark" : "light";
  };

  const handleCopyUrl = () => {
    void navigator.clipboard?.writeText(window.location.href).then(
      () => showNotice(tr("已复制分享链接", "Share link copied"), { tone: "success" }),
      () => {},
    );
  };

  const { share, payload } = data;
  const kindLabel = share.kind === "tool_surface"
    ? tr("工具界面快照", "Tool Surface Snapshot")
    : tr("对话流快照", "Conversation Snapshot");
  const scopeLabel = share.spaceName
    ? tr("团队 · {name}", "Team · {name}", { name: share.spaceName })
    : tr("公开只读快照", "Public Read-Only Snapshot");

  const previewUrl = previewAsset ? assetUrlById.get(previewAsset.assetId) : undefined;
  const isPreviewImage = Boolean(previewAsset && SHARE_VIEW_INLINE_IMAGE_MIMES.has(previewAsset.mimeType));

  return (
    <div className="kl-share-shell">
      <header className="kl-share-header">
        <div className="kl-share-header-inner">
          <div className="kl-share-brand-row">
            <a className="kl-share-brand-mark" href="/" title="Keyline">K</a>
            <div className="kl-share-title-block">
              <div className="kl-share-title-line">
                <h1 className="kl-share-title" title={share.title}>{share.title}</h1>
                <span className="kl-share-pill" data-tone="accent">{kindLabel}</span>
                <span className="kl-share-pill">{scopeLabel}</span>
                {payload.redaction.redactedCount > 0 && (
                  <span className="kl-share-pill" data-tone="ok">
                    {tr("已自动脱敏 {n} 处", "{n} redacted", { n: payload.redaction.redactedCount })}
                  </span>
                )}
              </div>
              <div className="kl-share-meta-line">
                <span>{tr("作者：{name}", "By {name}", { name: share.authorName })}</span>
                <span>{tr("捕获于 {time}", "Captured {time}", { time: formatDateTime(payload.capturedAt) })}</span>
                {share.expiresAt && (
                  <span>{tr("有效期至 {time}", "Expires {time}", { time: formatDateTime(share.expiresAt) })}</span>
                )}
              </div>
            </div>
          </div>

          <div className="kl-share-header-actions">
            <Button variant="glass" size="small" onClick={toggleAppearance}>
              {darkMode ? tr("浅色", "Light") : tr("深色", "Dark")}
            </Button>
            <Button variant="capsule" size="small" onClick={handleCopyUrl}>
              {tr("复制链接", "Copy link")}
            </Button>
          </div>
        </div>
      </header>

      <main className="kl-share-main" data-kind={payload.kind}>
        {share.summary && (
          <div className="kl-share-summary-banner">{share.summary}</div>
        )}

        {payload.kind === "tool_surface" ? (
          <SharedToolSurfaceView
            payload={payload}
            assetUrlById={assetUrlById}
            onPreviewAsset={setPreviewAsset}
          />
        ) : (
          <SharedConversationView
            payload={payload}
            assetUrlById={assetUrlById}
            onPreviewAsset={setPreviewAsset}
          />
        )}
      </main>

      <footer className="kl-share-footer">
        {tr("由 Keyline 生成的静态只读视图快照 · 不含作者本机实时状态或凭据", "Static read-only snapshot generated by Keyline · Contains no live host state or credentials")}
      </footer>

      {previewAsset && (
        <div
          className="kl-share-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label={previewAsset.name}
          onClick={() => setPreviewAsset(null)}
        >
          <div className="kl-share-lightbox-panel" onClick={(e) => e.stopPropagation()}>
            <div className="kl-share-lightbox-head">
              <span>{previewAsset.name} ({formatBytes(previewAsset.sizeBytes)})</span>
              <div style={{ display: "flex", gap: 8 }}>
                <Button variant="glass" size="small" onClick={() => onDownloadAsset(previewAsset)}>
                  {tr("下载", "Download")}
                </Button>
                <Button variant="text" size="small" onClick={() => setPreviewAsset(null)}>
                  {tr("关闭", "Close")}
                </Button>
              </div>
            </div>
            <div className="kl-share-lightbox-body">
              {isPreviewImage && previewUrl ? (
                <img src={previewUrl} alt={previewAsset.name} />
              ) : previewAsset.inlineText !== undefined ? (
                <pre>{previewAsset.inlineText}</pre>
              ) : (
                <p style={{ margin: 0, fontSize: 13.5 }}>
                  {tr("点击上方「下载」以查看完整文件。", "Click Download above to view the full file.")}
                </p>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function ShareViewerApp() {
  const { tr } = useI18n();
  const route = useMemo(() => parseShareRoute(window.location.pathname), []);
  const bridgeSnap = useSyncExternalStore(cloudBridge.subscribeState, cloudBridge.getSnapshot);

  const [loading, setLoading] = useState(true);
  const [authRequired, setAuthRequired] = useState(false);
  const [errorState, setErrorState] = useState<{ status: number; message: string } | null>(null);
  const [shareData, setShareData] = useState<SharedViewReadResult | null>(null);
  const [assetUrlById, setAssetUrlById] = useState<Map<string, string>>(() => new Map());

  // Initialize cloud bridge only when viewing a team snapshot
  useEffect(() => {
    if (route.kind === "space") {
      void cloudBridge.init();
    }
  }, [route.kind]);

  // Load snapshot JSON
  useEffect(() => {
    if (route.kind === "invalid") {
      setLoading(false);
      setErrorState({ status: 404, message: tr("分享链接格式无效。", "Invalid share URL.") });
      return;
    }

    let cancelled = false;
    setLoading(true);
    setErrorState(null);

    void (async () => {
      try {
        if (route.kind === "public") {
          const res = await fetch(`/v1/shares/public/${encodeURIComponent(route.publicToken)}`, {
            headers: { Accept: "application/json" },
          });
          const json = (await res.json().catch(() => ({}))) as Partial<SharedViewReadResult> & { message?: string };
          if (cancelled) return;
          if (!res.ok || !json.share || !json.payload) {
            setShareData(null);
            setErrorState({
              status: res.status,
              message: json.message || tr("该分享快照不存在、已撤回或已过期。", "This shared snapshot was not found, revoked, or expired."),
            });
            return;
          }
          setShareData({
            share: json.share,
            payload: json.payload,
            assets: json.assets ?? [],
          });
          document.title = `${json.share.title} · Keyline`;
          return;
        }

        // Team (space) share requires authenticated cloud session
        if (!bridgeSnap.session) {
          setAuthRequired(true);
          setShareData(null);
          setLoading(false);
          return;
        }
        setAuthRequired(false);
        try {
          const res = await cloudBridge.authedJson<SharedViewReadResult & { ok?: boolean }>(
            `/v1/spaces/${encodeURIComponent(route.spaceId)}/shares/${encodeURIComponent(route.shareId)}`,
          );
          if (cancelled) return;
          setShareData({
            share: res.share,
            payload: res.payload,
            assets: res.assets ?? [],
          });
          document.title = `${res.share.title} · Keyline`;
        } catch (err) {
          if (cancelled) return;
          const status = (err as { status?: number } | null)?.status ?? 500;
          if (status === 401) {
            setAuthRequired(true);
            setShareData(null);
            return;
          }
          setShareData(null);
          setErrorState({
            status,
            message: err instanceof Error ? err.message : tr("团队共享视图不存在或您暂无权限查看。", "Shared view not found or access denied."),
          });
        }
      } catch (err) {
        if (cancelled) return;
        setErrorState({
          status: 500,
          message: err instanceof Error ? err.message : tr("加载分享快照失败。", "Failed to load shared snapshot."),
        });
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [route, bridgeSnap.session?.user.id, tr]);

  // Resolve asset URLs (public uses direct URL; private team shares fetch authenticated blobs for inline images)
  useEffect(() => {
    const assets: SharedViewAssetMetaDto[] = shareData?.assets ?? [];
    if (assets.length === 0) {
      setAssetUrlById(new Map());
      return;
    }

    if (route.kind === "public") {
      const next = new Map<string, string>();
      for (const a of assets) next.set(a.assetId, a.url);
      setAssetUrlById(next);
      return;
    }

    // Team share: fetch image assets with Bearer token -> object URLs so <img> tags render seamlessly
    let cancelled = false;
    const createdBlobUrls: string[] = [];
    const token = bridgeSnap.session?.accessToken;
    const next = new Map<string, string>();
    for (const a of assets) next.set(a.assetId, a.url);
    setAssetUrlById(new Map(next));

    if (!token) return;

    void Promise.all(
      assets
        .filter((a) => SHARE_VIEW_INLINE_IMAGE_MIMES.has(a.mimeType))
        .map(async (a) => {
          try {
            const resp = await fetch(a.url, {
              headers: { Authorization: `Bearer ${token}` },
            });
            if (!resp.ok || cancelled) return;
            const blob = await resp.blob();
            if (cancelled) return;
            const objUrl = URL.createObjectURL(blob);
            createdBlobUrls.push(objUrl);
            next.set(a.assetId, objUrl);
          } catch {
            // Keep fallback URL
          }
        }),
    ).then(() => {
      if (!cancelled) setAssetUrlById(new Map(next));
    });

    return () => {
      cancelled = true;
      for (const u of createdBlobUrls) URL.revokeObjectURL(u);
    };
  }, [shareData, route.kind, bridgeSnap.session?.accessToken]);

  // Apply author theme hint once on initial load if user hasn't explicitly toggled
  useEffect(() => {
    const hint = shareData?.payload.themeHint?.appearance;
    if (hint === "dark" || hint === "light") {
      document.documentElement.dataset.keylineAppearance = hint;
    }
  }, [shareData?.payload.themeHint?.appearance]);

  const handleDownloadAsset = useCallback((asset: ShareViewAssetRef) => {
    const meta = shareData?.assets.find((a) => a.assetId === asset.assetId);
    const rawUrl = meta?.url ?? assetUrlById.get(asset.assetId);
    if (!rawUrl) return;

    if (route.kind === "public") {
      const a = document.createElement("a");
      a.href = rawUrl;
      a.download = asset.name;
      a.rel = "noopener noreferrer";
      a.click();
      return;
    }

    const token = bridgeSnap.session?.accessToken;
    if (!token) return;
    void fetch(rawUrl, { headers: { Authorization: `Bearer ${token}` } })
      .then((res) => {
        if (!res.ok) throw new Error("download failed");
        return res.blob();
      })
      .then((blob) => {
        const objUrl = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = objUrl;
        a.download = asset.name;
        a.click();
        window.setTimeout(() => URL.revokeObjectURL(objUrl), 10_000);
      })
      .catch(() => {});
  }, [assetUrlById, bridgeSnap.session?.accessToken, route.kind, shareData?.assets]);

  if (route.kind === "space" && authRequired) {
    return (
      <div className="kl-share-shell">
        <WebAuthGate meta={bridgeSnap.meta} kickedReason={bridgeSnap.kickedReason} isMobileWeb={false} />
      </div>
    );
  }

  if (loading) {
    return (
      <div className="kl-share-shell">
        <div className="kl-share-state-center">
          <div className="kl-share-state-card">
            <h1>{tr("正在加载共享视图…", "Loading shared view…")}</h1>
            <p>{tr("正在验证访问权限并准备只读快照。", "Verifying access and preparing read-only snapshot.")}</p>
          </div>
        </div>
      </div>
    );
  }

  if (errorState || !shareData) {
    return (
      <div className="kl-share-shell">
        <div className="kl-share-state-center">
          <div className="kl-share-state-card">
            <h1>
              {errorState?.status === 404
                ? tr("分享视图不存在或已失效", "Shared view not found or expired")
                : tr("暂时无法加载共享视图", "Unable to load shared view")}
            </h1>
            <p>{errorState?.message || tr("该快照可能已被撤回、关闭公开访问或您尚未加入对应团队。", "This snapshot may have been revoked, made private, or requires team membership.")}</p>
            <div className="kl-share-state-actions">
              {route.kind === "space" && bridgeSnap.session && (
                <Button variant="glass" size="small" onClick={() => void cloudBridge.logout()}>
                  {tr("切换账号", "Switch account")}
                </Button>
              )}
              <Button variant="capsule" size="small" onClick={() => { window.location.href = "/"; }}>
                {tr("返回 Keyline", "Back to Keyline")}
              </Button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <ShareViewerContent
      data={shareData}
      assetUrlById={assetUrlById}
      onDownloadAsset={handleDownloadAsset}
    />
  );
}
