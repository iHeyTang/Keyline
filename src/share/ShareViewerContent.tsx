import { useCallback, useEffect, useMemo, useState } from "react";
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
  type SharedViewReadResult,
  type ShareViewAssetRef,
} from "../shared/share-view";
import "./share-viewer.css";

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

function defaultOpenExternalLink(rawHref: string): void {
  const safe = browserLinkHref(isSafeA2UIHref(rawHref));
  if (!safe) return;
  window.open(safe, "_blank", "noopener,noreferrer");
}

function SharedToolSurfaceView({
  payload,
  assetUrlById,
  onPreviewAsset,
  onOpenExternalLink,
}: {
  payload: SharedToolSurfacePayload;
  assetUrlById: ReadonlyMap<string, string>;
  onPreviewAsset: (asset: ShareViewAssetRef) => void;
  onOpenExternalLink: (rawHref: string) => void;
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
      if (href) onOpenExternalLink(href);
    }
  }, [onOpenExternalLink, showNotice, tr]);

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
          onOpenLink={onOpenExternalLink}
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
  onOpenExternalLink,
}: {
  payload: SharedConversationPayload;
  assetUrlById: ReadonlyMap<string, string>;
  onPreviewAsset: (asset: ShareViewAssetRef) => void;
  onOpenExternalLink: (rawHref: string) => void;
}) {
  const { tr } = useI18n();
  const docs = payload.documents ?? [];
  const [activeTab, setActiveTab] = useState<"thread" | "docs">("thread");
  const [activeDocKey, setActiveDocKey] = useState<string>(docs[0]?.docKey ?? "");

  useEffect(() => {
    if (docs.length === 0) {
      setActiveTab("thread");
      setActiveDocKey("");
    } else if (!docs.some((d) => d.docKey === activeDocKey)) {
      setActiveDocKey(docs[0]!.docKey);
    }
  }, [docs, activeDocKey]);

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
              onOpenLink={onOpenExternalLink}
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
                      onOpenLink={onOpenExternalLink}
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

export interface ShareViewerPreviewOptions {
  appearance: "light" | "dark";
  viewport: "desktop" | "mobile";
  onToggleAppearance?: () => void;
}

export function ShareViewerContent({
  data,
  assetUrlById,
  onDownloadAsset,
  onOpenExternalLink = defaultOpenExternalLink,
  preview,
}: {
  data: SharedViewReadResult;
  assetUrlById: ReadonlyMap<string, string>;
  onDownloadAsset: (asset: ShareViewAssetRef) => void;
  onOpenExternalLink?: (rawHref: string) => void;
  /** When set, renders the exact published viewer locally inside desktop pre-publish preview. */
  preview?: ShareViewerPreviewOptions;
}) {
  const { tr } = useI18n();
  const showNotice = useNotice();
  const [previewAsset, setPreviewAsset] = useState<ShareViewAssetRef | null>(null);
  const [standaloneDarkMode, setStandaloneDarkMode] = useState(
    () => document.documentElement.dataset.keylineAppearance === "dark",
  );

  const isPreview = Boolean(preview);
  const darkMode = preview ? preview.appearance === "dark" : standaloneDarkMode;

  const toggleAppearance = () => {
    if (preview) {
      preview.onToggleAppearance?.();
      return;
    }
    const next = !standaloneDarkMode;
    setStandaloneDarkMode(next);
    document.documentElement.dataset.keylineAppearance = next ? "dark" : "light";
  };

  const handleCopyUrl = () => {
    if (isPreview) {
      showNotice(tr("发布生成链接后，对方可点击此处复制分享地址", "Viewers can copy the share link here once published"), { tone: "info" });
      return;
    }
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
    <div
      className="kl-share-shell"
      data-preview-mode={isPreview ? "true" : undefined}
      data-preview-appearance={preview?.appearance}
      data-preview-viewport={preview?.viewport}
    >
      <header className="kl-share-header">
        <div className="kl-share-header-inner">
          <div className="kl-share-brand-row">
            {isPreview ? (
              <span className="kl-share-brand-mark" aria-hidden="true">K</span>
            ) : (
              <a className="kl-share-brand-mark" href="/" title="Keyline">K</a>
            )}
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
            onOpenExternalLink={onOpenExternalLink}
          />
        ) : (
          <SharedConversationView
            payload={payload}
            assetUrlById={assetUrlById}
            onPreviewAsset={setPreviewAsset}
            onOpenExternalLink={onOpenExternalLink}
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
