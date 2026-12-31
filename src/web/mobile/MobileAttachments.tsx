import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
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

function ViewerIcon({ kind }: { kind: "close" | "prev" | "next" }) {
  const size = kind === "close" ? 20 : 24;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {kind === "close" ? (
        <path d="M18 6 6 18M6 6l12 12" />
      ) : kind === "prev" ? (
        <path d="m14.5 6.5-5.5 5.5 5.5 5.5" />
      ) : (
        <path d="m9.5 6.5 5.5 5.5-5.5 5.5" />
      )}
    </svg>
  );
}

const VIEWER_SLIDE_GAP = 16;
const VIEWER_TRANSITION_MS = 280;
const VIEWER_DISMISS_TRANSITION_MS = 200;
const VIEWER_BACKDROP_MAX_BLUR = 24;

type ViewerDismissState = "idle" | "dragging" | "snapping" | "closing";

function MobileImageViewer({ items, active, images, online, onMove, onClose, onRetry }: {
  items: Attachment[];
  active: Attachment;
  images: Record<string, ImageState | undefined>;
  online: boolean;
  onRetry: (id: string) => void;
  onMove: (id: string) => void;
  onClose: () => void;
}) {
  const { tr } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const touch = useRef<{ x: number; y: number; time: number; axis: "x" | "y" | null } | null>(null);
  const suppressTapUntil = useRef(0);
  const transitionTimer = useRef<number | null>(null);
  const pendingTargetRef = useRef<string | null>(null);
  const closingRef = useRef(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [dragOffset, setDragOffset] = useState(0);
  const [animating, setAnimating] = useState(false);
  const [dismissOffset, setDismissOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [dismissState, setDismissState] = useState<ViewerDismissState>("idle");

  const index = items.findIndex(({ id }) => id === active.id);
  const prevItem = index > 0 ? items[index - 1] : undefined;
  const nextItem = index >= 0 && index < items.length - 1 ? items[index + 1] : undefined;
  const activeImage = images[active.id];
  const showControls = (controlsVisible || !activeImage?.url) && dismissState === "idle";

  const clearTimer = () => {
    if (transitionTimer.current !== null) {
      window.clearTimeout(transitionTimer.current);
      transitionTimer.current = null;
    }
  };

  const commitTransition = () => {
    clearTimer();
    const targetId = pendingTargetRef.current;
    pendingTargetRef.current = null;
    setAnimating(false);
    setDragOffset(0);
    if (targetId && targetId !== active.id) {
      onMove(targetId);
    }
  };

  const commitDismissClose = () => {
    clearTimer();
    if (!closingRef.current) return;
    closingRef.current = false;
    onClose();
  };

  const animateTo = (delta: -1 | 1) => {
    const target = items[index + delta];
    if (!target || pendingTargetRef.current || closingRef.current) return;
    const width = stageRef.current?.clientWidth || window.innerWidth || 375;
    pendingTargetRef.current = target.id;
    setAnimating(true);
    setDragOffset(-delta * (width + VIEWER_SLIDE_GAP));
    clearTimer();
    transitionTimer.current = window.setTimeout(commitTransition, VIEWER_TRANSITION_MS + 40);
  };

  const snapBack = () => {
    pendingTargetRef.current = null;
    setAnimating(true);
    setDragOffset(0);
    clearTimer();
    transitionTimer.current = window.setTimeout(() => {
      clearTimer();
      setAnimating(false);
    }, VIEWER_TRANSITION_MS + 40);
  };

  const snapDismissBack = () => {
    setDismissState("snapping");
    setDismissOffset({ x: 0, y: 0 });
    clearTimer();
    transitionTimer.current = window.setTimeout(() => {
      clearTimer();
      setDismissState("idle");
    }, VIEWER_DISMISS_TRANSITION_MS + 40);
  };

  const animateDismissClose = (currentX: number, currentY: number) => {
    if (closingRef.current) return;
    closingRef.current = true;
    const height = stageRef.current?.clientHeight || window.innerHeight || 667;
    const exitY = Math.max(currentY + 140, height * 0.45);
    setDismissState("closing");
    setDismissOffset({ x: currentX, y: exitY });
    clearTimer();
    transitionTimer.current = window.setTimeout(commitDismissClose, VIEWER_DISMISS_TRANSITION_MS + 40);
  };

  useEffect(() => () => clearTimer(), []);

  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    element?.focus({ preventScroll: true });
    return () => element?.close();
  }, []);

  const dismissProgress = dismissState === "closing"
    ? 1
    : Math.min(1, Math.max(0, dismissOffset.y) / 240);
  const backdropBlur = dismissState === "closing"
    ? 0
    : VIEWER_BACKDROP_MAX_BLUR * (1 - dismissProgress * 0.85);
  const dismissScale = dismissState === "closing"
    ? 0.84
    : 1 - dismissProgress * 0.14;
  const isDismissActive = dismissState !== "idle";
  const dialogStyle = {
    "--m-viewer-backdrop-blur": `${backdropBlur.toFixed(1)}px`,
  } as CSSProperties;
  const trackStyle: CSSProperties = isDismissActive
    ? {
        transform: `translate3d(${dismissOffset.x}px, ${dismissOffset.y}px, 0) scale(${dismissScale.toFixed(3)})`,
        opacity: dismissState === "closing" ? 0 : 1,
      }
    : {
        transform: `translate3d(${dragOffset}px, 0, 0)`,
      };
  const isTrackAnimating = animating || dismissState === "snapping" || dismissState === "closing";

  const renderSlide = (item: Attachment, slot: "prev" | "current" | "next") => {
    const img = images[item.id];
    const isCurrent = slot === "current";
    return (
      <div key={`${slot}-${item.id}`} className={`m-attachment-viewer-slide is-${slot}`} aria-hidden={!isCurrent}>
        {img?.url ? (
          isCurrent ? (
            <button
              type="button"
              className="m-attachment-image-surface"
              aria-label={showControls ? tr("隐藏图片控件", "Hide image controls") : tr("显示图片控件", "Show image controls")}
              onClick={(event) => {
                if (event.detail !== 0 && performance.now() < suppressTapUntil.current) return;
                setControlsVisible((visible) => !visible);
              }}
            >
              <img src={img.url} alt={item.name} draggable={false} />
            </button>
          ) : (
            <div className="m-attachment-image-surface">
              <img src={img.url} alt="" draggable={false} />
            </div>
          )
        ) : (
          <div className="m-attachment-viewer-state">
            <span role={isCurrent ? "status" : undefined}>{!online
              ? tr("电脑离线，上线后可查看此图片", "Computer offline. This image will load when it reconnects.")
              : img?.failed ? tr("无法预览此图片", "Unable to preview image") : tr("图片加载中…", "Loading image…")}</span>
            {isCurrent && img?.failed && online && (
              <button className="m-attachment-viewer-retry" type="button" onClick={() => onRetry(item.id)}>
                {tr("重新加载", "Reload image")}
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <dialog
      ref={dialog}
      tabIndex={-1}
      className={`m-attachment-viewer${showControls ? "" : " is-hud-hidden"}${dismissState === "snapping" || dismissState === "closing" ? " is-dismiss-animating" : ""}`}
      style={dialogStyle}
      aria-label={tr("图片浏览", "Image viewer")}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onKeyDown={(event) => {
        if (event.key === "Escape") event.stopPropagation();
        if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
          event.preventDefault();
          animateTo(event.key === "ArrowLeft" ? -1 : 1);
        }
      }}
    >
      <div className="m-attachment-viewer-topbar" aria-hidden={!showControls}>
        {items.length > 1 && (
          <span className="m-attachment-viewer-counter" role="status">
            {index + 1} / {items.length}
          </span>
        )}
        <button
          type="button"
          className="m-attachment-viewer-icon-btn is-close"
          onClick={onClose}
          tabIndex={showControls ? 0 : -1}
          aria-label={tr("关闭图片", "Close image")}
        >
          <ViewerIcon kind="close" />
        </button>
      </div>

      <div
        ref={stageRef}
        className="m-attachment-viewer-stage"
        onTouchStart={(event) => {
          if (pendingTargetRef.current || closingRef.current) return;
          const point = event.touches[0];
          if (event.touches.length === 1 && point) {
            clearTimer();
            setAnimating(false);
            if (dismissState === "snapping") {
              setDismissState("idle");
              setDismissOffset({ x: 0, y: 0 });
            }
            touch.current = { x: point.clientX, y: point.clientY, time: performance.now(), axis: null };
          } else {
            touch.current = null;
          }
        }}
        onTouchMove={(event) => {
          const start = touch.current;
          if (!start || event.touches.length !== 1) {
            touch.current = null;
            return;
          }
          const point = event.touches[0];
          const dx = point.clientX - start.x;
          const dy = point.clientY - start.y;
          if (!start.axis) {
            if (Math.hypot(dx, dy) < 6) return;
            if (Math.abs(dx) >= Math.abs(dy)) {
              start.axis = "x";
            } else if (dy > 0) {
              start.axis = "y";
            } else {
              return;
            }
          }
          if (start.axis === "x") {
            if (event.cancelable) event.preventDefault();
            const atEdge = (dx > 0 && !prevItem) || (dx < 0 && !nextItem);
            setDragOffset(atEdge ? dx * 0.28 : dx);
            return;
          }
          if (start.axis === "y") {
            if (event.cancelable) event.preventDefault();
            const clampedY = dy < 0 ? dy * 0.18 : dy;
            setDismissState("dragging");
            setDismissOffset({ x: dx * 0.35, y: clampedY });
          }
        }}
        onTouchCancel={() => {
          touch.current = null;
          if (dragOffset !== 0) snapBack();
          if (dismissState === "dragging") snapDismissBack();
        }}
        onTouchEnd={(event) => {
          const start = touch.current;
          touch.current = null;
          if (!start) return;
          const point = event.changedTouches[0];
          const dx = point.clientX - start.x;
          const dy = point.clientY - start.y;
          if (Math.hypot(dx, dy) >= 12) suppressTapUntil.current = performance.now() + 320;
          const elapsed = Math.max(16, performance.now() - start.time);
          if (start.axis === "x") {
            const width = stageRef.current?.clientWidth || window.innerWidth || 375;
            const velocity = dx / elapsed;
            const threshold = Math.min(84, width * 0.2);
            if (dx < 0 && nextItem && (Math.abs(dx) >= threshold || velocity <= -0.4)) {
              animateTo(1);
            } else if (dx > 0 && prevItem && (Math.abs(dx) >= threshold || velocity >= 0.4)) {
              animateTo(-1);
            } else {
              snapBack();
            }
            return;
          }
          if (start.axis === "y") {
            const height = stageRef.current?.clientHeight || window.innerHeight || 667;
            const velocityY = dy / elapsed;
            const dismissThreshold = Math.min(120, height * 0.18);
            if (dy >= dismissThreshold || (dy > 32 && velocityY >= 0.45)) {
              animateDismissClose(dx * 0.35, Math.max(0, dy));
            } else {
              snapDismissBack();
            }
          }
        }}
      >
        <div
          className={`m-attachment-viewer-track${isTrackAnimating ? " is-animating" : ""}${dismissState === "closing" ? " is-dismissing" : ""}`}
          style={trackStyle}
          onTransitionEnd={(event) => {
            if (event.target !== event.currentTarget || event.propertyName !== "transform") return;
            if (closingRef.current) {
              commitDismissClose();
            } else if (pendingTargetRef.current) {
              commitTransition();
            } else {
              setAnimating(false);
              if (dismissState === "snapping") setDismissState("idle");
            }
          }}
        >
          {prevItem && renderSlide(prevItem, "prev")}
          {renderSlide(active, "current")}
          {nextItem && renderSlide(nextItem, "next")}
        </div>
      </div>

      {prevItem && (
        <button
          type="button"
          className="m-attachment-viewer-icon-btn is-nav is-prev"
          tabIndex={showControls ? 0 : -1}
          aria-hidden={!showControls}
          aria-label={tr("上一张", "Previous image")}
          onClick={() => animateTo(-1)}
        >
          <ViewerIcon kind="prev" />
        </button>
      )}
      {nextItem && (
        <button
          type="button"
          className="m-attachment-viewer-icon-btn is-nav is-next"
          tabIndex={showControls ? 0 : -1}
          aria-hidden={!showControls}
          aria-label={tr("下一张", "Next image")}
          onClick={() => animateTo(1)}
        >
          <ViewerIcon kind="next" />
        </button>
      )}

      {active.name && (
        <div className="m-attachment-viewer-caption" aria-hidden={!showControls}>
          <span>{active.name}</span>
        </div>
      )}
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
  const activeIndex = gallery.findIndex(({ id }) => id === selected);
  const active = activeIndex >= 0 ? gallery[activeIndex] : undefined;
  useEffect(() => {
    if (selected && !active) setSelected(undefined);
  }, [active, selected]);
  const renderImage = (item: Attachment) => {
    const galleryIndex = gallery.findIndex(({ id }) => id === item.id);
    const isNearActive = activeIndex >= 0 && galleryIndex >= 0 && Math.abs(galleryIndex - activeIndex) <= 1;
    return (
      <AttachmentImage key={item.id} item={item} online={online} selected={isNearActive}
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
  };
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
      {active && <MobileImageViewer items={gallery} active={active} images={images} online={online}
        onMove={setSelected} onClose={() => setSelected(undefined)}
        onRetry={(id) => setAttempts((previous) => ({ ...previous, [id]: (previous[id] ?? 0) + 1 }))} />}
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
