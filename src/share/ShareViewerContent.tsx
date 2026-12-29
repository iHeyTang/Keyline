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
import { PartnerAvatar } from "../panels/PartnerAvatar";
import { UserMessageText } from "../panels/UserMessageText";
import { useNotice } from "../shared/FloatingNotice";
import { getIntlLocale, useI18n } from "../shared/i18n";
import {
  SHARE_ASSET_URI_PREFIX,
  SHARE_VIEW_INLINE_IMAGE_MIMES,
  resolveSurfaceAssetUrls,
  type SharedConversationPayload,
  type SharedConversationStepSummary,
  type SharedInlineToolSnapshot,
  type SharedToolSurfacePayload,
  type SharedViewReadResult,
  type ShareViewAssetRef,
} from "../shared/share-view";
import "./share-viewer.css";

function formatCompactDateTime(ts: number): string {
  try {
    const d = new Date(ts);
    const now = new Date();
    const sameYear = d.getFullYear() === now.getFullYear();
    return new Intl.DateTimeFormat(getIntlLocale(), {
      ...(sameYear ? {} : { year: "numeric" }),
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(d);
  } catch {
    return new Date(ts).toLocaleString();
  }
}

function formatMessageTime(ts: number, referenceTs: number): string {
  try {
    const d = new Date(ts);
    const ref = new Date(referenceTs);
    const sameDay =
      d.getFullYear() === ref.getFullYear()
      && d.getMonth() === ref.getMonth()
      && d.getDate() === ref.getDate();
    if (sameDay) {
      return new Intl.DateTimeFormat(getIntlLocale(), {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).format(d);
    }
    const sameYear = d.getFullYear() === ref.getFullYear();
    return new Intl.DateTimeFormat(getIntlLocale(), {
      ...(sameYear ? {} : { year: "numeric" }),
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(d);
  } catch {
    return new Date(ts).toLocaleTimeString();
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

function CopyGlyph({ copied }: { copied: boolean }) {
  if (copied) {
    return (
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3.2 8.4 6.5 11.7 13 4.8" />
      </svg>
    );
  }
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="5.5" y="5.5" width="7.5" height="8" rx="1.6" />
      <path d="M10.5 5.5V4.1A1.6 1.6 0 0 0 8.9 2.5H4.1A1.6 1.6 0 0 0 2.5 4.1v4.8a1.6 1.6 0 0 0 1.6 1.6h1.4" />
    </svg>
  );
}

function FileChipGlyph() {
  return (
    <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9.5 2.5H4.8A1.3 1.3 0 0 0 3.5 3.8v8.4a1.3 1.3 0 0 0 1.3 1.3h6.4a1.3 1.3 0 0 0 1.3-1.3V5.5L9.5 2.5Z" />
      <path d="M9.5 2.5v3h3" />
    </svg>
  );
}

function SharedStepTrace({
  steps,
  headerLeading,
}: {
  steps: readonly SharedConversationStepSummary[];
  headerLeading: React.ReactNode;
}) {
  const { tr } = useI18n();
  const [open, setOpen] = useState(false);

  return (
    <div className="pp-trace pp-trace-with-header" data-open={open || undefined}>
      <div className="pp-assistant-header">
        {headerLeading}
        <button
          type="button"
          className="pp-trace-trigger"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <span className="pp-trace-summary">
            {tr("已执行 {n} 步", "{n} steps", { n: steps.length })}
          </span>
          <span className="pp-trace-chev" data-open={open || undefined} aria-hidden="true">›</span>
        </button>
      </div>
      {open && (
        <div className="pp-trace-rail">
          <ol className="pp-trace-list">
            {steps.map((step, idx) => (
              <li
                key={idx}
                className="pp-trace-item"
                data-kind={step.kind}
                data-status={step.status}
              >
                <span className="pp-trace-glyph" aria-hidden="true">
                  {step.kind === "thinking" ? (
                    <svg width="11.5" height="11.5" viewBox="0 0 16 16" fill="currentColor">
                      <circle cx="4" cy="8" r="1.2" />
                      <circle cx="8" cy="8" r="1.2" />
                      <circle cx="12" cy="8" r="1.2" />
                    </svg>
                  ) : (
                    <svg width="11.5" height="11.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
                      <path d="m4.2 5.2 3 2.8-3 2.8" />
                      <path d="M8.6 10.8h3.4" />
                    </svg>
                  )}
                </span>
                <div className="pp-trace-item-body">
                  <div className="pp-trace-row">
                    <span className="pp-trace-row-text">{step.label}</span>
                    {step.status && <span className="pp-trace-row-sub">{step.status}</span>}
                  </div>
                  {step.detail && (
                    <div className="pp-trace-step-detail">{step.detail}</div>
                  )}
                </div>
              </li>
            ))}
          </ol>
        </div>
      )}
    </div>
  );
}

function SharedAttachmentsStrip({
  assets,
  assetUrlById,
  align,
  onPreviewAsset,
}: {
  assets: readonly ShareViewAssetRef[];
  assetUrlById: ReadonlyMap<string, string>;
  align: "start" | "end";
  onPreviewAsset: (asset: ShareViewAssetRef) => void;
}) {
  if (assets.length === 0) return null;
  const images = assets.filter((a) => SHARE_VIEW_INLINE_IMAGE_MIMES.has(a.mimeType) && assetUrlById.get(a.assetId));
  const files = assets.filter((a) => !(SHARE_VIEW_INLINE_IMAGE_MIMES.has(a.mimeType) && assetUrlById.get(a.assetId)));

  return (
    <div className="kl-share-att-group" data-align={align}>
      {images.length > 0 && (
        <div className="kl-share-image-gallery" data-align={align}>
          {images.map((asset) => {
            const url = assetUrlById.get(asset.assetId)!;
            return (
              <button
                key={asset.assetId}
                type="button"
                className="kl-share-image-thumb"
                data-single={images.length === 1 || undefined}
                title={asset.name}
                onClick={() => onPreviewAsset(asset)}
              >
                <img src={url} alt={asset.name} loading="lazy" />
              </button>
            );
          })}
        </div>
      )}
      {files.length > 0 && (
        <div className="kl-share-file-strip" data-align={align}>
          {files.map((asset) => (
            <button
              key={asset.assetId}
              type="button"
              className="kl-share-file-chip"
              onClick={() => onPreviewAsset(asset)}
            >
              <span className="kl-share-file-chip-icon"><FileChipGlyph /></span>
              <span className="kl-share-file-chip-name">{asset.name}</span>
              <span className="kl-share-file-chip-size">{formatBytes(asset.sizeBytes)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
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
        <span className="kl-share-tool-origin">
          <span>{payload.origin.toolTitle}</span>
          <code className="kl-share-tool-slug">{payload.origin.toolSlug}</code>
        </span>
        <span className="kl-share-tool-readonly-hint">
          {tr("只读交互快照 · 支持筛选、排序与复制", "Read-only · filter, sort & copy")}
        </span>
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
        <div className="kl-share-tool-files">
          <SharedAttachmentsStrip
            assets={nonInlineAssets}
            assetUrlById={assetUrlById}
            align="start"
            onPreviewAsset={onPreviewAsset}
          />
        </div>
      )}
    </section>
  );
}

function SharedConversationView({
  payload,
  activeTab,
  assetUrlById,
  onPreviewAsset,
  onOpenExternalLink,
}: {
  payload: SharedConversationPayload;
  activeTab: "thread" | "docs";
  assetUrlById: ReadonlyMap<string, string>;
  onPreviewAsset: (asset: ShareViewAssetRef) => void;
  onOpenExternalLink: (rawHref: string) => void;
}) {
  const { tr } = useI18n();
  const showNotice = useNotice();
  const docs = payload.documents ?? [];
  const [activeDocKey, setActiveDocKey] = useState<string>(docs[0]?.docKey ?? "");
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);

  useEffect(() => {
    if (docs.length === 0) {
      setActiveDocKey("");
    } else if (!docs.some((d) => d.docKey === activeDocKey)) {
      setActiveDocKey(docs[0]!.docKey);
    }
  }, [docs, activeDocKey]);

  const participantById = useMemo(
    () => new Map(payload.conversation.participants.map((p) => [p.id, p])),
    [payload.conversation.participants],
  );

  const assetRefById = useMemo(
    () => new Map(payload.assets.map((a) => [a.assetId, a])),
    [payload.assets],
  );

  const currentDoc = useMemo(
    () => docs.find((d) => d.docKey === activeDocKey) ?? docs[0],
    [docs, activeDocKey],
  );

  const handleCopyMessage = useCallback((msgId: string, text: string) => {
    if (!text.trim()) return;
    void navigator.clipboard?.writeText(text).then(
      () => {
        setCopiedMsgId(msgId);
        showNotice(tr("已复制正文", "Copied"), { tone: "success" });
        window.setTimeout(() => setCopiedMsgId((curr) => (curr === msgId ? null : curr)), 1500);
      },
      () => {},
    );
  }, [showNotice, tr]);

  return (
    <KeylineMarkdownWorkspaceProvider
      agents={[]}
      matters={[]}
      tools={[]}
      readOnlySnapshot
    >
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
                <span className="kl-share-doc-nav-title">{doc.title}</span>
                <span className="kl-share-doc-nav-meta">{doc.kind} · {doc.docKey}</span>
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
            const displayName =
              msg.senderName
              || participant?.name
              || (msg.role === "user" ? tr("我", "Me") : tr("伙伴", "Partner"));
            const monogram = participant?.monogram || displayName.slice(0, 1);
            const attachedRefs = (msg.attachmentAssetIds ?? [])
              .map((id) => assetRefById.get(id))
              .filter((a): a is ShareViewAssetRef => Boolean(a));
            const timeLabel = formatMessageTime(msg.createdAt, payload.capturedAt);

            if (msg.role === "user") {
              const userText = rewriteShareAssetText(msg.content, assetUrlById);
              return (
                <article
                  key={msg.id}
                  className="pp-user-msg-wrap"
                  aria-label={displayName}
                >
                  {attachedRefs.length > 0 && (
                    <SharedAttachmentsStrip
                      assets={attachedRefs}
                      assetUrlById={assetUrlById}
                      align="end"
                      onPreviewAsset={onPreviewAsset}
                    />
                  )}
                  {userText.trim() && (
                    <div className="pp-chat-user-bubble">
                      <UserMessageText
                        text={userText}
                        onOpenLink={onOpenExternalLink}
                      />
                    </div>
                  )}
                  <div className="pp-user-foot">
                    {userText.trim() && (
                      <div className="pp-user-actions">
                        <button
                          type="button"
                          className="pp-msg-action-btn pp-msg-icon-btn"
                          data-copied={copiedMsgId === msg.id || undefined}
                          title={copiedMsgId === msg.id ? tr("已复制", "Copied") : tr("复制", "Copy")}
                          aria-label={copiedMsgId === msg.id ? tr("已复制", "Copied") : tr("复制", "Copy")}
                          onClick={() => handleCopyMessage(msg.id, userText)}
                        >
                          <CopyGlyph copied={copiedMsgId === msg.id} />
                        </button>
                      </div>
                    )}
                    <time className="pp-msg-rel-time">{timeLabel}</time>
                  </div>
                </article>
              );
            }

            const inlineToolMap = new Map<string, SharedInlineToolSnapshot>();
            for (const snap of msg.inlineTools ?? []) {
              inlineToolMap.set(snap.embedKey, {
                ...snap,
                ...(snap.surface ? { surface: resolveSurfaceAssetUrls(snap.surface, assetUrlById) } : {}),
              });
            }

            const partnerIdentity = {
              id: participant?.id ?? msg.senderId ?? displayName,
              name: displayName,
              ...(participant?.roleTitle ? { roleTitle: participant.roleTitle } : {}),
              ...(participant?.avatar ? { avatar: participant.avatar } : {}),
            };
            const headerLeading = (
              <>
                <PartnerAvatar
                  agent={partnerIdentity}
                  size="md"
                  fallbackLabel={monogram}
                />
                <strong className="pp-assistant-name">{displayName}</strong>
              </>
            );
            const bodyText = rewriteShareAssetText(msg.content, assetUrlById);

            return (
              <article
                key={msg.id}
                className="pp-assistant-msg"
                aria-label={displayName}
              >
                {msg.steps && msg.steps.length > 0 ? (
                  <SharedStepTrace steps={msg.steps} headerLeading={headerLeading} />
                ) : (
                  <div className="pp-assistant-header">{headerLeading}</div>
                )}

                {bodyText.trim() && (
                  <div className="pp-assistant-body">
                    <AgentMarkdown
                      text={bodyText}
                      incomplete={false}
                      superseded
                      sharedInlineTools={inlineToolMap.size > 0 ? inlineToolMap : undefined}
                      onOpenLink={onOpenExternalLink}
                    />
                  </div>
                )}

                {attachedRefs.length > 0 && (
                  <SharedAttachmentsStrip
                    assets={attachedRefs}
                    assetUrlById={assetUrlById}
                    align="start"
                    onPreviewAsset={onPreviewAsset}
                  />
                )}

                <div className="pp-assistant-foot">
                  {bodyText.trim() && (
                    <div className="pp-assistant-actions">
                      <button
                        type="button"
                        className="pp-msg-action-btn pp-msg-icon-btn"
                        data-copied={copiedMsgId === msg.id || undefined}
                        title={copiedMsgId === msg.id ? tr("已复制", "Copied") : tr("复制", "Copy")}
                        aria-label={copiedMsgId === msg.id ? tr("已复制", "Copied") : tr("复制", "Copy")}
                        onClick={() => handleCopyMessage(msg.id, bodyText)}
                      >
                        <CopyGlyph copied={copiedMsgId === msg.id} />
                      </button>
                    </div>
                  )}
                  <div className="pp-msg-meta">
                    <time className="pp-msg-rel-time">{timeLabel}</time>
                  </div>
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
  const [convTab, setConvTab] = useState<"thread" | "docs">("thread");
  const [standaloneDarkMode, setStandaloneDarkMode] = useState(
    () => document.documentElement.dataset.keylineAppearance === "dark",
  );

  const isPreview = Boolean(preview);
  const darkMode = preview ? preview.appearance === "dark" : standaloneDarkMode;
  const { share, payload } = data;
  const docCount = payload.kind === "conversation" ? (payload.documents?.length ?? 0) : 0;

  useEffect(() => {
    if (docCount === 0 && convTab !== "thread") {
      setConvTab("thread");
    }
  }, [docCount, convTab]);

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

  const scopeLabel = share.spaceName
    ? tr("团队 · {name}", "Team · {name}", { name: share.spaceName })
    : tr("公开只读", "Public read-only");
  const compactMetaItems = [
    share.authorName,
    formatCompactDateTime(payload.capturedAt),
    scopeLabel,
  ].filter(Boolean);

  const previewUrl = previewAsset ? assetUrlById.get(previewAsset.assetId) : undefined;
  const isPreviewImage = Boolean(previewAsset && SHARE_VIEW_INLINE_IMAGE_MIMES.has(previewAsset.mimeType));

  return (
    <div
      className="kl-share-shell"
      data-kind={payload.kind}
      data-preview-mode={isPreview ? "true" : undefined}
      data-preview-appearance={preview?.appearance}
      data-preview-viewport={preview?.viewport}
    >
      <header className="kl-share-header">
        <div className="kl-share-header-inner" data-kind={payload.kind}>
          <div className="kl-share-header-lead">
            {!isPreview && (
              <a className="kl-share-brand-mark" href="/" title="Keyline" aria-label="Keyline">K</a>
            )}
            <div className="kl-share-title-block">
              <h1 className="kl-share-title" title={share.title}>{share.title}</h1>
              <div className="kl-share-meta-line">
                {compactMetaItems.map((item, idx) => (
                  <span key={idx} className="kl-share-meta-item">
                    {idx > 0 && <span className="kl-share-meta-dot" aria-hidden="true">·</span>}
                    <span>{item}</span>
                  </span>
                ))}
              </div>
            </div>
          </div>

          {(docCount > 0 || !isPreview) && (
            <div className="kl-share-header-actions">
              {payload.kind === "conversation" && docCount > 0 && (
                <SegmentedCapsule>
                  <Button
                    variant="capsule"
                    size="small"
                    aria-pressed={convTab === "thread"}
                    onClick={() => setConvTab("thread")}
                  >
                    {tr("对话", "Chat")}
                  </Button>
                  <Button
                    variant="capsule"
                    size="small"
                    aria-pressed={convTab === "docs"}
                    onClick={() => setConvTab("docs")}
                  >
                    {tr("文档 ({n})", "Docs ({n})", { n: docCount })}
                  </Button>
                </SegmentedCapsule>
              )}

              {!isPreview && (
                <>
                  <Button variant="glass" size="small" onClick={toggleAppearance}>
                    {darkMode ? tr("浅色", "Light") : tr("深色", "Dark")}
                  </Button>
                  <Button variant="capsule" size="small" onClick={handleCopyUrl}>
                    {tr("复制链接", "Copy link")}
                  </Button>
                </>
              )}
            </div>
          )}
        </div>
      </header>

      <main className="kl-share-main" data-kind={payload.kind}>
        {share.summary?.trim() && (
          <p className="kl-share-note">{share.summary.trim()}</p>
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
            activeTab={convTab}
            assetUrlById={assetUrlById}
            onPreviewAsset={setPreviewAsset}
            onOpenExternalLink={onOpenExternalLink}
          />
        )}
      </main>

      <footer className="kl-share-footer">
        {payload.redaction.redactedCount > 0
          ? tr("由 Keyline 生成的只读快照 · 已自动隐藏 {n} 处敏感信息", "Read-only snapshot by Keyline · {n} sensitive items hidden", { n: payload.redaction.redactedCount })
          : tr("由 Keyline 生成的只读快照 · 不含本机实时状态或凭据", "Read-only snapshot by Keyline · Contains no live host state or credentials")}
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
                <p style={{ margin: 0, fontSize: "calc(13.5px * var(--keyline-font-scale, 1))" }}>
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
