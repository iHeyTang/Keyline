import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { Artifact } from "../../../packages/agent/protocol.ts";
import { detectArtifactPreviewKind, formatArtifactDetails, inferPreviewMimeType } from "../../panels/artifact-preview-model.ts";
import { useI18n } from "../../shared/i18n.ts";
import type { MobileUploadedAttachment } from "./MobilePrimitives.tsx";
import { MAX_MOBILE_MEDIA_PREVIEW_BYTES, isMobilePreviewableArtifact, mobileDraftImages, readMobileArtifactForPreview } from "./mobile-attachment-source.ts";
import "./mobile-attachments.css";

type Attachment = Pick<Artifact, "id" | "name" | "mimeType" | "size"> & { file?: Blob };
type ImageState = { url: string; failed?: never } | { url?: never; failed: true };

function AttachmentIcon({ kind }: { kind: "file" | "image" | "download" }) {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {kind === "file" ? <path d="M7 3h7l4 4v14H6V3h1Zm7 0v5h4M9 12h6m-6 4h6" />
        : kind === "image" ? <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="m4 16 5-5 4 4 3-3 5 5" /><circle cx="15.5" cy="8.5" r="1" /></>
        : <path d="M12 3v12m-4-4 4 4 4-4M5 15v5h14v-5" />}
    </svg>
  );
}

function AttachmentImage({ item, online, selected, viewerOpen, attempt, onOpen, onState, children }: {
  item: Attachment;
  online: boolean;
  selected: boolean;
  viewerOpen: boolean;
  attempt: number;
  onOpen: () => void;
  onState: (state: ImageState | undefined) => void;
  children?: ReactNode;
}) {
  const { tr } = useI18n();
  const target = useRef<HTMLButtonElement>(null);
  const update = useRef(onState);
  update.current = onState;
  const [visible, setVisible] = useState(false);
  const [image, setImage] = useState<ImageState>();
  const { id, file, name, mimeType } = item;

  useEffect(() => {
    if (!target.current || typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), { rootMargin: "120px" });
    observer.observe(target.current);
    return () => observer.disconnect();
  }, []);

  // Keep loaded images available while the viewer is open, including across a
  // disconnect. Hidden, unopened images are still fetched only as needed.
  const loaded = Boolean(image?.url);
  const load = (visible || selected || (viewerOpen && loaded)) && (online || loaded);
  useEffect(() => {
    if (!load) return;
    const controller = new AbortController();
    let url: string | undefined;
    const publish = (state: ImageState) => {
      setImage(state);
      update.current(state);
    };
    const source = file
      ? Promise.resolve(file.slice(0, file.size, inferPreviewMimeType({ name, mimeType })))
      : readMobileArtifactForPreview(id, MAX_MOBILE_MEDIA_PREVIEW_BYTES, controller.signal).then(({ blob, mimeType: type }) => blob.slice(0, blob.size, type));
    void source.then((blob) => {
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(blob);
      publish({ url });
    }).catch(() => {
      if (!controller.signal.aborted) publish({ failed: true });
    });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
      setImage(undefined);
      update.current(undefined);
    };
  }, [load, id, file, name, mimeType, attempt]);

  return (
    <div className="m-attachment-tile">
      <button ref={target} type="button" className="m-attachment-thumb" onClick={onOpen}
        aria-label={tr("查看图片 {name}", "View image {name}", { name })}>
        {image?.url ? (
          <img src={image.url} alt="" decoding="async" onError={() => {
            setImage({ failed: true });
            update.current({ failed: true });
          }} />
        ) : <AttachmentIcon kind="image" />}
      </button>
      {children}
    </div>
  );
}

function MobileImageViewer({ items, active, image, online, onMove, onClose, onDownload, onRetry }: {
  items: Attachment[];
  active: Attachment;
  image?: ImageState;
  online: boolean;
  onRetry: () => void;
  onMove: (id: string) => void;
  onClose: () => void;
  onDownload?: () => void;
}) {
  const { tr } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const touch = useRef<{ x: number; y: number } | null>(null);
  const suppressTapUntil = useRef(0);
  const [controlsVisible, setControlsVisible] = useState(true);
  const showControls = controlsVisible || !image?.url;
  const index = items.findIndex(({ id }) => id === active.id);
  const move = (delta: number) => {
    const next = items[index + delta];
    if (next) onMove(next.id);
  };

  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  return (
    <dialog ref={dialog} className="m-attachment-viewer" aria-label={tr("图片浏览", "Image viewer")}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onKeyDown={(event) => {
        if (event.key === "Escape") event.stopPropagation();
        if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
          event.preventDefault();
          move(event.key === "ArrowLeft" ? -1 : 1);
        }
      }}>
      <div className="m-attachment-viewer-toolbar" hidden={!showControls}>
        <button type="button" onClick={onClose} autoFocus aria-label={tr("关闭图片", "Close image")}>×</button>
        {items.length > 1 && <span role="status">{index + 1} / {items.length}</span>}
        {onDownload && <button type="button" aria-label={tr("下载图片", "Download image")} disabled={!online} onClick={onDownload}>
          <AttachmentIcon kind="download" />
        </button>}
      </div>
      <div className="m-attachment-viewer-stage"
        onTouchStart={(event) => {
          const point = event.touches[0];
          touch.current = event.touches.length === 1 ? { x: point.clientX, y: point.clientY } : null;
        }}
        onTouchMove={(event) => { if (event.touches.length !== 1) touch.current = null; }}
        onTouchCancel={() => { touch.current = null; }}
        onTouchEnd={(event) => {
          const start = touch.current;
          touch.current = null;
          if (!start) return;
          const point = event.changedTouches[0];
          const dx = point.clientX - start.x;
          const dy = point.clientY - start.y;
          if (Math.hypot(dx, dy) >= 16) suppressTapUntil.current = performance.now() + 350;
          if (Math.abs(dx) >= 45 && Math.abs(dx) > Math.abs(dy) * 1.3) move(dx < 0 ? 1 : -1);
        }}>
        {image?.url ? (
          <button type="button" className="m-attachment-image-surface"
            aria-label={showControls ? tr("隐藏图片控件", "Hide image controls") : tr("显示图片控件", "Show image controls")}
            onClick={(event) => {
              if (event.detail !== 0 && performance.now() < suppressTapUntil.current) return;
              setControlsVisible((visible) => !visible);
            }}>
            <img src={image.url} alt={active.name} draggable={false} />
          </button>
        ) : (
          <div className="m-attachment-viewer-state">
            <span role="status">{!online
              ? tr("电脑离线，上线后可查看此图片", "Computer offline. This image will load when it reconnects.")
              : image?.failed ? tr("无法预览此图片", "Unable to preview image") : tr("图片加载中…", "Loading image…")}</span>
            {image?.failed && online && (
              <button className="m-attachment-viewer-retry" type="button" onClick={onRetry}>
                {tr("重新加载", "Reload image")}
              </button>
            )}
          </div>
        )}
      </div>
      <div className="m-attachment-viewer-footer" hidden={!showControls}>
        {items.length > 1 && <button type="button" disabled={index === 0}
          aria-label={tr("上一张", "Previous image")} onClick={() => move(-1)}>‹</button>}
        <span>{active.name}</span>
        {items.length > 1 && <button type="button" disabled={index === items.length - 1}
          aria-label={tr("下一张", "Next image")} onClick={() => move(1)}>›</button>}
      </div>
    </dialog>
  );
}

function AttachmentList({ items, online = true, draft = false, onOpen, onDownload, onRemove, removeDisabled }: {
  items: Attachment[];
  online?: boolean;
  draft?: boolean;
  onOpen?: (id: string) => void;
  onDownload?: (id: string) => void;
  onRemove?: (id: string) => void;
  removeDisabled?: boolean;
}) {
  const { tr } = useI18n();
  const [selected, setSelected] = useState<string>();
  const [attempts, setAttempts] = useState<Record<string, number>>({});
  const [images, setImages] = useState<Record<string, ImageState>>({});
  const isImage = (item: Attachment) => detectArtifactPreviewKind(item) === "image"
    && item.size <= MAX_MOBILE_MEDIA_PREVIEW_BYTES && (!draft || !!item.file);
  const gallery = items.filter(isImage);
  const active = gallery.find(({ id }) => id === selected);
  useEffect(() => {
    if (selected && !active) setSelected(undefined);
  }, [active, selected]);
  const renderImage = (item: Attachment) => (
    <AttachmentImage key={item.id} item={item} online={online} selected={active?.id === item.id}
      viewerOpen={Boolean(active)} attempt={attempts[item.id] ?? 0} onOpen={() => setSelected(item.id)} onState={(image) => {
        setImages((current) => {
          if (!image && !current[item.id]) return current;
          const next = { ...current };
          if (image) next[item.id] = image;
          else delete next[item.id];
          return next;
        });
      }}>
      {remove(item)}
    </AttachmentImage>
  );
  const remove = (item: Attachment) => onRemove && (
    <button type="button" className="m-attachment-remove" disabled={removeDisabled}
      aria-label={tr("移除 {name}", "Remove {name}", { name: item.name })}
      onClick={() => onRemove(item.id)}>×</button>
  );
  const groups: Array<{ kind: "images" | "files"; items: Attachment[] }> = [];
  for (const item of items) {
    const kind = isImage(item) ? "images" : "files";
    const group = groups.at(-1);
    if (group?.kind === kind) group.items.push(item);
    else groups.push({ kind, items: [item] });
  }

  if (!items.length) return null;
  return (
    <div className={draft ? "m-attachments is-draft" : "m-attachments"}>
      {groups.map((group) => group.kind === "images" ? (
        <div key={group.items[0].id} className="m-attachment-grid" data-single={group.items.length === 1}>
          {group.items.map(renderImage)}
        </div>
      ) : group.items.map((item) => {
        const details = <>
          <span className="m-attachment-file-icon"><AttachmentIcon kind="file" /></span>
          <span className="m-attachment-file-copy"><strong>{item.name}</strong><small>{formatArtifactDetails(item)}</small></span>
        </>;
        return (
          <div key={item.id} className="m-attachment-file">
            {onOpen ? <button type="button" className="m-attachment-file-main" disabled={!online}
              onClick={() => onOpen(item.id)}>{details}
                {!isMobilePreviewableArtifact(item) && <AttachmentIcon kind="download" />}
              </button> : <div className="m-attachment-file-main">{details}</div>}
            {onDownload && isMobilePreviewableArtifact(item) && <button type="button" className="m-attachment-download"
              disabled={!online} onClick={() => onDownload(item.id)} aria-label={tr("下载 {name}", "Download {name}", { name: item.name })}>
              <AttachmentIcon kind="download" />
            </button>}
            {remove(item)}
          </div>
        );
      }))}
      {active && <MobileImageViewer items={gallery} active={active} image={images[active.id]} online={online}
        onMove={setSelected} onClose={() => setSelected(undefined)}
        onRetry={() => setAttempts((previous) => ({ ...previous, [active.id]: (previous[active.id] ?? 0) + 1 }))}
        onDownload={onDownload && (() => onDownload(active.id))} />}
    </div>
  );
}

export function MobileMessageAttachments({ artifacts, workstationOnline, onPreview, onDownload }: {
  artifacts: readonly Artifact[];
  workstationOnline: boolean;
  onPreview?: (artifact: Artifact) => void;
  onDownload: (id: string, name?: string) => Promise<void> | void;
}) {
  const download = (id: string) => { void onDownload(id, artifacts.find((artifact) => artifact.id === id)?.name); };
  return <AttachmentList items={[...artifacts]} online={workstationOnline} onDownload={download}
    onOpen={(id) => {
      const artifact = artifacts.find((item) => item.id === id);
      if (artifact && onPreview && isMobilePreviewableArtifact(artifact)) onPreview(artifact);
      else download(id);
    }} />;
}

export function MobileDraftAttachments({ attachments, onRemove, removeDisabled }: {
  attachments: readonly MobileUploadedAttachment[];
  onRemove: (id: string) => void;
  removeDisabled?: boolean;
}) {
  return <AttachmentList draft items={attachments.map((item) => ({
    id: item.stagedAttachmentId, size: item.sizeBytes ?? 0, name: item.name, mimeType: item.mimeType,
    file: mobileDraftImages.get(item) ?? item.localFile,
  }))} onRemove={onRemove} removeDisabled={removeDisabled} />;
}
