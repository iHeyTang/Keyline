import { invoke, isTauri } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import type { Artifact } from "../../packages/agent/protocol.ts";
import { Button, Card, Tooltip } from "../../packages/ui/index.js";
import { AgentMarkdown } from "./AgentMarkdown";
import { AgentFileGlyph } from "./AgentGlyph";
import { AgentVisual } from "./AgentVisual";
import { visualSourceLimit } from "./agent-visual-source";
import {
  MAX_IN_MEMORY_PREVIEW_BYTES,
  artifactPosterUrl,
  artifactStreamUrl,
  readAgentArtifactBlob,
  readAgentArtifactBytes,
  readToolImageBlob,
  readToolImageBytes,
  readToolImageSliceRpc,
  readWorkspaceFileBlob,
  readWorkspaceFileBytes,
  readWorkspaceFileSliceRpc,
  toolImageStreamUrl,
  workspaceFilePosterUrl,
  workspaceFileStreamUrl,
  type ToolImageTarget,
  type WorkspaceFileTarget,
} from "./agent-image";
import {
  canOpenArtifactExternally,
  computeInlineMediaLayout,
  detectArtifactPreviewKind,
  extractZipEntryBytes,
  fileExtension,
  formatArtifactDetails,
  formatArtifactSize,
  formatMediaTime,
  inferPreviewMimeType,
  parseDelimitedTable,
  parseZipDirectory,
  pickSmartVideoPreviewTime,
  type ArtifactPreviewKind,
  type ZipEntryInfo,
} from "./artifact-preview-model";
import {
  findArtifactToolHandoff,
  openArtifactInTool,
} from "../shared/tool-launcher";
import {
  StreamCard,
  StreamCardAction,
  StreamCardHeader,
  StreamCardIcon,
} from "../shared/StreamCard";
import type { StreamCardIconTone } from "../shared/stream-card-model";
import "../../packages/ui/tooltip.css";
import "../../packages/ui/card.css";
import "./agent-artifact.css";

export type AgentArtifactFile = Pick<Artifact, "id" | "name" | "mimeType" | "size">;

const TEXT_PREVIEW_BYTES = 256 * 1024;
const PLAYBACK_RATES = [1, 1.25, 1.5, 2, 0.5] as const;

function supportsNativeVideoPoster(name: string): boolean {
  return isTauri() && !/\.(?:webm|ogv)$/i.test(name);
}

interface MediaDimensions {
  width: number;
  height: number;
}

const mediaDimensionsCache = new Map<string, MediaDimensions>();

function rememberMediaDimensions(id: string, width: number, height: number): MediaDimensions | null {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  const dims = { width: Math.round(width), height: Math.round(height) };
  mediaDimensionsCache.set(id, dims);
  if (mediaDimensionsCache.size > 120) {
    const oldest = mediaDimensionsCache.keys().next().value;
    if (oldest !== undefined) mediaDimensionsCache.delete(oldest);
  }
  return dims;
}

function PlayGlyph({ size = 13 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="currentColor">
      <path d="M4.3 2.9c0-.8.86-1.3 1.56-.9l7.7 4.45c.7.4.7 1.4 0 1.8l-7.7 4.45c-.7.4-1.56-.1-1.56-.9V2.9Z" />
    </svg>
  );
}

function PauseGlyph({ size = 13 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="currentColor">
      <rect x="3.5" y="2.6" width="3.2" height="10.8" rx="1" />
      <rect x="9.3" y="2.6" width="3.2" height="10.8" rx="1" />
    </svg>
  );
}

function VolumeGlyph({ muted, size = 13 }: { muted: boolean; size?: number }) {
  return muted ? (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2.6 6.2H5L8.4 3.4v9.2L5 9.8H2.6a.8.8 0 0 1-.8-.8V7a.8.8 0 0 1 .8-.8Z" fill="currentColor" stroke="none" />
      <path d="M10.8 5.8 14.2 10.2M14.2 5.8l-3.4 4.4" />
    </svg>
  ) : (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2.6 6.2H5L8.4 3.4v9.2L5 9.8H2.6a.8.8 0 0 1-.8-.8V7a.8.8 0 0 1 .8-.8Z" fill="currentColor" stroke="none" />
      <path d="M10.8 5.6a3.3 3.3 0 0 1 0 4.8M12.7 3.8a5.8 5.8 0 0 1 0 8.4" />
    </svg>
  );
}

function FullscreenGlyph({ size = 13 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2.8 6V3.6a.8.8 0 0 1 .8-.8H6M10 2.8h2.4a.8.8 0 0 1 .8.8V6M13.2 10v2.4a.8.8 0 0 1-.8.8H10M6 13.2H3.6a.8.8 0 0 1-.8-.8V10" />
    </svg>
  );
}

function FullscreenExitGlyph({ size = 13 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
      <path d="M6 2.8v2.4a.8.8 0 0 1-.8.8H2.8M13.2 6h-2.4a.8.8 0 0 1-.8-.8V2.8M10 13.2v-2.4a.8.8 0 0 1 .8-.8h2.4M2.8 10h2.4a.8.8 0 0 1 .8.8v2.4" />
    </svg>
  );
}

export function FileTypeIcon({ kind }: { kind: ArtifactPreviewKind }) {
  switch (kind) {
    case "video":
      return (
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <rect x="2.5" y="4" width="15" height="12" rx="2.6" />
          <path d="M8.5 7.4 13 10l-4.5 2.6V7.4Z" fill="currentColor" stroke="none" />
        </svg>
      );
    case "audio":
      return (
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
          <path d="M4 10v0M7 7v6M10 4.5v11M13 7.5v5M16 9.5v1" />
        </svg>
      );
    case "image":
      return <AgentFileGlyph size={20} image />;
    case "pdf":
      return (
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
          <path d="M5 2.8h6.4L15.8 7v10.2a1.4 1.4 0 0 1-1.4 1.4H5.6a1.4 1.4 0 0 1-1.4-1.4V4.2A1.4 1.4 0 0 1 5.6 2.8Z" />
          <path d="M11.2 2.8V7h4.4" />
          <path d="M7.2 12.6h5.6M7.2 15h3.8" />
        </svg>
      );
    case "zip":
      return (
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
          <rect x="3" y="3.5" width="14" height="13" rx="2.4" />
          <path d="M10 3.5v13M8.5 6.5h1.5M10 9h1.5M8.5 11.5h1.5" />
        </svg>
      );
    case "code":
    case "html":
      return (
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M7.2 6.5 3.6 10l3.6 3.5M12.8 6.5 16.4 10l-3.6 3.5M10.9 5.5 9.1 14.5" />
        </svg>
      );
    case "csv":
      return (
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
          <rect x="3" y="3.8" width="14" height="12.4" rx="2" />
          <path d="M3 8h14M3 12h14M8.5 8v8.2" />
        </svg>
      );
    default:
      return <AgentFileGlyph size={20} image={false} />;
  }
}

function FileMark({ file }: { file: AgentArtifactFile }) {
  const kind = detectArtifactPreviewKind(file);
  return (
    <span className="agent-file-mark" data-kind={kind} aria-hidden="true">
      <FileTypeIcon kind={kind} />
    </span>
  );
}

function SaveGlyph() {
  return (
    <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
      <path d="M8 2v7.5m-3-3 3 3 3-3M2.5 10.5v2a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-2" />
    </svg>
  );
}

function ExpandGlyph() {
  return (
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M9.8 2.8h3.4v3.4M6.2 13.2H2.8V9.8M13.2 2.8l-4 4M2.8 13.2l4-4" />
    </svg>
  );
}

function OpenExternalGlyph() {
  return (
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M6.8 3.2H4a1.2 1.2 0 0 0-1.2 1.2V12A1.2 1.2 0 0 0 4 13.2h7.6a1.2 1.2 0 0 0 1.2-1.2V9.2" />
      <path d="M9.5 2.8h3.7v3.7M13.2 2.8 7.6 8.4" />
    </svg>
  );
}

function errorText(error: unknown, fallback: string) {
  const message = typeof error === "string" ? error : error instanceof Error ? error.message : "";
  if (/ENOENT|未找到附件/.test(message)) return "找不到这个文件了。";
  return message || fallback;
}

function SaveArtifact({ file, compact = false, tooltipPlacement = "up", onError }: {
  file: AgentArtifactFile;
  compact?: boolean;
  tooltipPlacement?: "up" | "down";
  onError?(message: string): void;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  async function save() {
    setError("");
    onError?.("");
    setSaving(true);
    try {
      await invoke("agent_artifact_save", { id: file.id });
    } catch (failure) {
      const msg = errorText(failure, "保存失败，请再试一次。");
      setError(msg);
      onError?.(msg);
    } finally {
      setSaving(false);
    }
  }
  return <>
    {compact ? <Tooltip content="保存文件" placement={tooltipPlacement} renderAnchor={(props) =>
      <Button {...props} iconOnly variant="text" aria-label={`保存 ${file.name}`}
        onClick={(event) => {
          event.stopPropagation();
          void save();
        }} disabled={saving}>
        <SaveGlyph />
      </Button>} /> : <Button variant="filled" size="small" aria-label="保存文件" onClick={() => void save()} disabled={saving}>
      <SaveGlyph />保存
    </Button>}
    {!onError && error && <p className="agent-file-save-error keyline-error-text" role="alert">{error}</p>}
  </>;
}

function OpenExternalArtifact({ file, compact = false }: { file: AgentArtifactFile; compact?: boolean }) {
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState("");
  if (!canOpenArtifactExternally(file.name)) return null;
  async function openExternal() {
    setError("");
    setOpening(true);
    try {
      await invoke("agent_artifact_open", { id: file.id });
    } catch (failure) {
      setError(errorText(failure, "无法用系统应用打开该文件。"));
    } finally {
      setOpening(false);
    }
  }
  return <>
    {compact ? (
      <Tooltip content="用系统应用打开" placement="down" renderAnchor={(props) => (
        <Button {...props} iconOnly variant="text" aria-label="用系统应用打开" onClick={() => void openExternal()} disabled={opening}>
          <OpenExternalGlyph />
        </Button>
      )} />
    ) : (
      <Button variant="glass" size="small" aria-label="用系统应用打开" onClick={() => void openExternal()} disabled={opening}>
        <OpenExternalGlyph />{opening ? "打开中…" : "系统打开"}
      </Button>
    )}
    {error && <p className="agent-file-save-error keyline-error-text" role="alert">{error}</p>}
  </>;
}

function FolderGlyph() {
  return (
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2.2 4.8A1.3 1.3 0 0 1 3.5 3.5h2.7l1.3 1.3h5a1.3 1.3 0 0 1 1.3 1.3v5.1a1.3 1.3 0 0 1-1.3 1.3h-9a1.3 1.3 0 0 1-1.3-1.3V4.8Z" />
    </svg>
  );
}

function CloseGlyph() {
  return (
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.55" strokeLinecap="round">
      <path d="M4.2 4.2 11.8 11.8M11.8 4.2 4.2 11.8" />
    </svg>
  );
}

function workspaceCommandPayload(target: WorkspaceFileTarget) {
  return {
    scope: target.scope,
    agentId: target.agentId ?? null,
    taskId: target.taskId ?? null,
    orgId: target.orgId ?? null,
    rootKey: target.rootKey ?? null,
    relativePath: target.relativePath,
  };
}

function WorkspaceFileActions({ target, compact = false }: { target: WorkspaceFileTarget; compact?: boolean }) {
  const [busy, setBusy] = useState<"reveal" | "open" | "save" | null>(null);
  const [error, setError] = useState("");
  const canOpen = canOpenArtifactExternally(target.name);

  async function revealInFinder() {
    setError("");
    setBusy("reveal");
    try {
      await invoke("agent_workspace_reveal", workspaceCommandPayload(target));
    } catch (failure) {
      setError(errorText(failure, "无法在访达中显示该文件。"));
    } finally {
      setBusy(null);
    }
  }

  async function openExternal() {
    setError("");
    setBusy("open");
    try {
      await invoke("agent_workspace_open_file", workspaceCommandPayload(target));
    } catch (failure) {
      setError(errorText(failure, "无法用系统应用打开该文件。"));
    } finally {
      setBusy(null);
    }
  }

  async function saveAs() {
    setError("");
    setBusy("save");
    try {
      await invoke("agent_workspace_save_file", workspaceCommandPayload(target));
    } catch (failure) {
      setError(errorText(failure, "另存文件失败。"));
    } finally {
      setBusy(null);
    }
  }

  if (compact) {
    return <>
      <Tooltip content="在访达中显示" placement="down" renderAnchor={(props) => (
        <Button {...props} iconOnly variant="text" aria-label="在访达中显示" onClick={() => void revealInFinder()} disabled={busy !== null}>
          <FolderGlyph />
        </Button>
      )} />
      {canOpen && (
        <Tooltip content="用系统应用打开" placement="down" renderAnchor={(props) => (
          <Button {...props} iconOnly variant="text" aria-label="用系统应用打开" onClick={() => void openExternal()} disabled={busy !== null}>
            <OpenExternalGlyph />
          </Button>
        )} />
      )}
      <Tooltip content="另存为" placement="down" renderAnchor={(props) => (
        <Button {...props} iconOnly variant="text" aria-label="另存为" onClick={() => void saveAs()} disabled={busy !== null}>
          <SaveGlyph />
        </Button>
      )} />
      {error && <p className="agent-file-save-error keyline-error-text" role="alert">{error}</p>}
    </>;
  }

  return <>
    <Button variant="glass" size="small" aria-label="在访达中显示" onClick={() => void revealInFinder()} disabled={busy !== null}>
      <FolderGlyph />{busy === "reveal" ? "打开中…" : "访达显示"}
    </Button>
    {canOpen && (
      <Button variant="glass" size="small" aria-label="用系统应用打开" onClick={() => void openExternal()} disabled={busy !== null}>
        <OpenExternalGlyph />{busy === "open" ? "打开中…" : "系统打开"}
      </Button>
    )}
    <Button variant="filled" size="small" aria-label="另存为" onClick={() => void saveAs()} disabled={busy !== null}>
      <SaveGlyph />{busy === "save" ? "保存中…" : "另存为"}
    </Button>
    {error && <p className="agent-file-save-error keyline-error-text" role="alert">{error}</p>}
  </>;
}

export function useMediaStreamSource(options: {
  sourceKey: string;
  streamUrl: string;
  loadBlob: (signal: AbortSignal) => Promise<Blob>;
  enabled: boolean;
  allowBlobFallback?: boolean;
}) {
  const { sourceKey, streamUrl, loadBlob, enabled, allowBlobFallback = true } = options;
  const loadBlobRef = useRef(loadBlob);
  loadBlobRef.current = loadBlob;
  const [stage, setStage] = useState<"stream" | "blob" | "failed">("stream");
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setStage("stream");
    setBlobUrl(null);
    setError(null);
  }, [sourceKey, streamUrl]);

  useEffect(() => {
    if (!enabled || stage !== "blob") return;
    const controller = new AbortController();
    let created: string | undefined;
    setBlobUrl(null);
    setError(null);
    void loadBlobRef.current(controller.signal)
      .then((blob) => {
        if (controller.signal.aborted) return;
        created = URL.createObjectURL(blob);
        setBlobUrl(created);
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setError(errorText(err, "无法加载预览。"));
          setStage("failed");
        }
      });
    return () => {
      controller.abort();
      if (created) URL.revokeObjectURL(created);
    };
  }, [enabled, stage, sourceKey]);

  const handleMediaError = () => {
    setStage((current) => (current === "stream" && allowBlobFallback ? "blob" : "failed"));
  };

  const url = stage === "stream" ? streamUrl : stage === "blob" ? blobUrl : null;
  return { url, stage, error, handleMediaError };
}

export function useArtifactMediaSource(artifact: AgentArtifactFile, enabled: boolean) {
  const { id, name, mimeType, size } = artifact;
  const streamUrl = useMemo(() => artifactStreamUrl({ id, name }), [id, name]);
  return useMediaStreamSource({
    sourceKey: `artifact:${id}:${name}`,
    streamUrl,
    enabled,
    allowBlobFallback: size > 0 && size <= MAX_IN_MEMORY_PREVIEW_BYTES,
    loadBlob: (signal) => readAgentArtifactBlob({ id, name, mimeType, size }, signal),
  });
}

function MediaScrubber({
  currentTime,
  duration,
  bufferedEnd,
  onSeek,
  onScrubStateChange,
  tone,
}: {
  currentTime: number;
  duration: number;
  bufferedEnd: number;
  onSeek(time: number): void;
  onScrubStateChange?(scrubbing: boolean): void;
  tone: "overlay" | "surface";
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [dragRatio, setDragRatio] = useState<number | null>(null);

  const ratioFromPointer = useCallback((clientX: number) => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return 0;
    return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  }, []);

  const commitRatio = useCallback((ratio: number) => {
    if (Number.isFinite(duration) && duration > 0) {
      onSeek(ratio * duration);
    }
  }, [duration, onSeek]);

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    const ratio = ratioFromPointer(e.clientX);
    setDragRatio(ratio);
    onScrubStateChange?.(true);
    commitRatio(ratio);
  };

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (dragRatio === null) return;
    e.stopPropagation();
    const ratio = ratioFromPointer(e.clientX);
    setDragRatio(ratio);
    commitRatio(ratio);
  };

  const finishDrag = (e: PointerEvent<HTMLDivElement>) => {
    if (dragRatio === null) return;
    e.stopPropagation();
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    setDragRatio(null);
    onScrubStateChange?.(false);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!Number.isFinite(duration) || duration <= 0) return;
    const step = duration <= 30 ? 1 : 5;
    if (e.key === "ArrowRight") {
      e.preventDefault();
      onSeek(Math.min(duration, currentTime + step));
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      onSeek(Math.max(0, currentTime - step));
    } else if (e.key === "Home") {
      e.preventDefault();
      onSeek(0);
    } else if (e.key === "End") {
      e.preventDefault();
      onSeek(duration);
    }
  };

  const playedRatio = dragRatio !== null
    ? dragRatio
    : (Number.isFinite(duration) && duration > 0 ? Math.min(1, Math.max(0, currentTime / duration)) : 0);
  const bufferedRatio = Number.isFinite(duration) && duration > 0
    ? Math.min(1, Math.max(0, bufferedEnd / duration))
    : 0;

  return (
    <div
      ref={trackRef}
      className="agent-media-scrubber"
      data-tone={tone}
      data-dragging={dragRatio !== null || undefined}
      role="slider"
      tabIndex={0}
      aria-label="播放进度"
      aria-valuemin={0}
      aria-valuemax={Math.round(duration || 0)}
      aria-valuenow={Math.round(currentTime || 0)}
      aria-valuetext={`${formatMediaTime(currentTime)} / ${formatMediaTime(duration)}`}
      onClick={(e) => e.stopPropagation()}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      onKeyDown={handleKeyDown}
    >
      <div className="agent-media-scrubber-rail">
        <div className="agent-media-scrubber-buffered" style={{ width: `${bufferedRatio * 100}%` }} />
        <div className="agent-media-scrubber-fill" style={{ width: `${playedRatio * 100}%` }} />
        <div className="agent-media-scrubber-thumb" style={{ left: `${playedRatio * 100}%` }} />
      </div>
    </div>
  );
}

type FullscreenDocument = Document & {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
};

type FullscreenElement = HTMLElement & {
  webkitRequestFullscreen?: () => Promise<void> | void;
};

type WebkitVideoElement = HTMLVideoElement & {
  webkitDisplayingFullscreen?: boolean;
  webkitEnterFullscreen?: () => void;
  webkitExitFullscreen?: () => void;
};

function currentFullscreenElement(): Element | null {
  const doc = document as FullscreenDocument;
  return doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
}

function ArtifactVideoPlayer({
  url,
  poster,
  autoPlay = false,
  variant,
  onDimensions,
  onError,
}: {
  url: string;
  poster?: string;
  autoPlay?: boolean;
  variant: "inline" | "modal";
  onDimensions?(dims: MediaDimensions): void;
  onError(): void;
}) {
  const shellRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const hideTimerRef = useRef<number | null>(null);
  const showingPreviewFrameRef = useRef(false);
  const userInteractedRef = useRef(false);
  const autoPlayedRef = useRef(false);

  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [rateIndex, setRateIndex] = useState(0);
  const [pointerActive, setPointerActive] = useState(false);
  const [scrubbing, setScrubbing] = useState(false);
  const [focusedInside, setFocusedInside] = useState(false);
  const [domFullscreen, setDomFullscreen] = useState(false);
  const [nativeFullscreen, setNativeFullscreen] = useState(false);
  const isFullscreen = domFullscreen || nativeFullscreen;

  const clearHideTimer = useCallback(() => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);

  const revealControlsBriefly = useCallback(() => {
    setPointerActive(true);
    clearHideTimer();
    hideTimerRef.current = window.setTimeout(() => {
      setPointerActive(false);
      hideTimerRef.current = null;
    }, 1800);
  }, [clearHideTimer]);

  useEffect(() => {
    showingPreviewFrameRef.current = false;
    userInteractedRef.current = false;
    autoPlayedRef.current = false;
    setPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    setBufferedEnd(0);
    setRateIndex(0);
    clearHideTimer();
  }, [url, clearHideTimer]);

  useEffect(() => {
    if (!autoPlay || autoPlayedRef.current) return;
    const el = videoRef.current;
    if (!el) return;
    autoPlayedRef.current = true;
    userInteractedRef.current = true;
    void el.play().catch(() => {});
  }, [autoPlay, url]);

  useEffect(() => () => clearHideTimer(), [clearHideTimer]);

  useEffect(() => {
    const syncFullscreen = () => {
      const shell = shellRef.current;
      const video = videoRef.current as WebkitVideoElement | null;
      const fsEl = currentFullscreenElement();
      const inDomFs = Boolean(shell && fsEl && (fsEl === shell || shell.contains(fsEl)));
      const inNativeFs = Boolean(video?.webkitDisplayingFullscreen);
      setDomFullscreen(inDomFs);
      setNativeFullscreen(inNativeFs);
      if (inDomFs) {
        shell?.focus({ preventScroll: true });
        revealControlsBriefly();
      }
    };

    const video = videoRef.current;
    document.addEventListener("fullscreenchange", syncFullscreen);
    document.addEventListener("webkitfullscreenchange", syncFullscreen);
    video?.addEventListener("webkitbeginfullscreen", syncFullscreen);
    video?.addEventListener("webkitendfullscreen", syncFullscreen);
    syncFullscreen();
    return () => {
      document.removeEventListener("fullscreenchange", syncFullscreen);
      document.removeEventListener("webkitfullscreenchange", syncFullscreen);
      video?.removeEventListener("webkitbeginfullscreen", syncFullscreen);
      video?.removeEventListener("webkitendfullscreen", syncFullscreen);
    };
  }, [url, revealControlsBriefly]);

  const syncDimensions = useCallback((el: HTMLVideoElement) => {
    if (el.videoWidth > 0 && el.videoHeight > 0) {
      onDimensions?.({ width: el.videoWidth, height: el.videoHeight });
    }
  }, [onDimensions]);

  const syncBuffered = useCallback((el: HTMLVideoElement) => {
    if (el.buffered.length > 0) {
      setBufferedEnd(el.buffered.end(el.buffered.length - 1));
    }
  }, []);

  const togglePlay = useCallback(() => {
    const el = videoRef.current;
    if (!el) return;
    userInteractedRef.current = true;
    if (el.paused || el.ended) {
      if (el.ended || showingPreviewFrameRef.current) {
        showingPreviewFrameRef.current = false;
        el.currentTime = 0;
        setCurrentTime(0);
      }
      void el.play().catch(() => {});
      revealControlsBriefly();
    } else {
      el.pause();
    }
  }, [revealControlsBriefly]);

  const seekTo = useCallback((time: number) => {
    const el = videoRef.current;
    if (!el || !Number.isFinite(time)) return;
    userInteractedRef.current = true;
    showingPreviewFrameRef.current = false;
    const clamped = Math.min(Math.max(0, time), Number.isFinite(el.duration) ? el.duration : time);
    el.currentTime = clamped;
    setCurrentTime(clamped);
  }, []);

  const toggleMute = useCallback(() => {
    const el = videoRef.current;
    if (!el) return;
    if (el.muted || el.volume === 0) {
      el.muted = false;
      if (el.volume === 0) el.volume = 0.8;
    } else {
      el.muted = true;
    }
  }, []);

  const setAudioVolume = useCallback((next: number) => {
    const el = videoRef.current;
    if (!el) return;
    const clamped = Math.min(1, Math.max(0, next));
    el.volume = clamped;
    el.muted = clamped === 0;
  }, []);

  const cycleRate = useCallback(() => {
    const el = videoRef.current;
    if (!el) return;
    const nextIndex = (rateIndex + 1) % PLAYBACK_RATES.length;
    el.playbackRate = PLAYBACK_RATES[nextIndex]!;
    setRateIndex(nextIndex);
  }, [rateIndex]);

  const toggleFullscreen = useCallback(() => {
    const shell = shellRef.current as FullscreenElement | null;
    const video = videoRef.current as WebkitVideoElement | null;
    if (!shell) return;

    const doc = document as FullscreenDocument;
    const fsEl = currentFullscreenElement();

    if (fsEl && (fsEl === shell || shell.contains(fsEl))) {
      if (typeof doc.exitFullscreen === "function") {
        void doc.exitFullscreen().catch(() => {
          doc.webkitExitFullscreen?.();
        });
      } else {
        doc.webkitExitFullscreen?.();
      }
      return;
    }

    if (video?.webkitDisplayingFullscreen) {
      video.webkitExitFullscreen?.();
      return;
    }

    const enterNativeVideo = () => {
      try {
        video?.webkitEnterFullscreen?.();
      } catch {
        // Ignore if WebKit native video fullscreen is unavailable
      }
    };

    if (typeof shell.requestFullscreen === "function") {
      try {
        const result = shell.requestFullscreen();
        if (result && typeof result.catch === "function") {
          void result.catch(() => {
            if (typeof shell.webkitRequestFullscreen === "function") {
              try {
                shell.webkitRequestFullscreen();
                return;
              } catch {
                // Fall through to native video fullscreen
              }
            }
            enterNativeVideo();
          });
        }
        return;
      } catch {
        // Fall through to prefixed/native fullscreen
      }
    }

    if (typeof shell.webkitRequestFullscreen === "function") {
      try {
        shell.webkitRequestFullscreen();
        return;
      } catch {
        // Fall through to native video fullscreen
      }
    }

    enterNativeVideo();
  }, []);

  const expandedControls = variant === "modal" || isFullscreen;

  const handleShellKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!expandedControls) return;
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLButtonElement) return;
    if (e.key === " " || e.key === "k" || e.key === "K") {
      e.preventDefault();
      togglePlay();
    } else if (e.key === "m" || e.key === "M") {
      e.preventDefault();
      toggleMute();
    } else if (e.key === "f" || e.key === "F") {
      e.preventDefault();
      toggleFullscreen();
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      seekTo(currentTime + (duration <= 30 ? 2 : 5));
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      seekTo(currentTime - (duration <= 30 ? 2 : 5));
    }
  };

  const controlsVisible = !playing || pointerActive || scrubbing || focusedInside;
  const effectiveMuted = muted || volume === 0;
  const playbackRate = PLAYBACK_RATES[rateIndex]!;

  return (
    <div
      ref={shellRef}
      className="agent-video-shell"
      data-variant={variant}
      data-fullscreen={domFullscreen || undefined}
      data-controls-visible={controlsVisible || undefined}
      tabIndex={expandedControls ? 0 : -1}
      onKeyDown={handleShellKeyDown}
      onPointerMove={() => {
        if (playing) revealControlsBriefly();
      }}
      onPointerLeave={() => {
        if (playing) {
          clearHideTimer();
          setPointerActive(false);
        }
      }}
      onFocusCapture={() => setFocusedInside(true)}
      onBlurCapture={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setFocusedInside(false);
        }
      }}
    >
      <video
        key={url}
        ref={videoRef}
        className="agent-video-element"
        src={url}
        poster={poster}
        autoPlay={autoPlay}
        playsInline
        preload={autoPlay ? "auto" : "metadata"}
        onClick={(e) => {
          e.stopPropagation();
          togglePlay();
        }}
        onDoubleClick={(e) => {
          e.stopPropagation();
          toggleFullscreen();
        }}
        onLoadedMetadata={(e) => {
          const el = e.currentTarget;
          syncDimensions(el);
          const d = Number.isFinite(el.duration) ? el.duration : 0;
          setDuration(d);
          syncBuffered(el);
          if (!poster && !autoPlay && !userInteractedRef.current && d > 0.4) {
            const previewTime = pickSmartVideoPreviewTime(d);
            if (previewTime > 0) {
              showingPreviewFrameRef.current = true;
              try {
                el.currentTime = previewTime;
              } catch {
                showingPreviewFrameRef.current = false;
              }
            }
          }
        }}
        onLoadedData={(e) => syncDimensions(e.currentTarget)}
        onDurationChange={(e) => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d)) setDuration(d);
        }}
        onTimeUpdate={(e) => {
          if (showingPreviewFrameRef.current && e.currentTarget.paused) return;
          setCurrentTime(e.currentTarget.currentTime);
        }}
        onProgress={(e) => syncBuffered(e.currentTarget)}
        onPlay={() => {
          userInteractedRef.current = true;
          showingPreviewFrameRef.current = false;
          setPlaying(true);
        }}
        onPause={() => {
          setPlaying(false);
          clearHideTimer();
          setPointerActive(false);
        }}
        onEnded={() => {
          setPlaying(false);
          clearHideTimer();
          setPointerActive(false);
        }}
        onVolumeChange={(e) => {
          setMuted(e.currentTarget.muted);
          setVolume(e.currentTarget.volume);
        }}
        onError={onError}
      />

      {!playing && (
        <button
          type="button"
          className="agent-video-center-play"
          aria-label="播放视频"
          onClick={(e) => {
            e.stopPropagation();
            togglePlay();
          }}
        >
          <PlayGlyph size={expandedControls ? 20 : 16} />
        </button>
      )}

      <div
        className="agent-video-controls"
        onClick={(e) => e.stopPropagation()}
      >
        <MediaScrubber
          currentTime={currentTime}
          duration={duration}
          bufferedEnd={bufferedEnd}
          onSeek={seekTo}
          onScrubStateChange={setScrubbing}
          tone="overlay"
        />
        <div className="agent-video-controls-row">
          <Tooltip content={playing ? "暂停" : "播放"} placement="up" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className="agent-video-ctl-btn"
              aria-label={playing ? "暂停" : "播放"}
              onClick={togglePlay}
            >
              {playing ? <PauseGlyph size={12} /> : <PlayGlyph size={12} />}
            </button>
          )} />

          <span className="agent-video-time">
            {formatMediaTime(currentTime)} / {formatMediaTime(duration)}
          </span>

          <span className="agent-video-spacer" />

          {expandedControls && (
            <Tooltip content="切换倍速" placement="up" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className="agent-video-rate-btn"
                aria-label={`倍速 ${playbackRate}x`}
                onClick={cycleRate}
              >
                {playbackRate}×
              </button>
            )} />
          )}

          <Tooltip content={effectiveMuted ? "取消静音" : "静音"} placement="up" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className="agent-video-ctl-btn"
              aria-label={effectiveMuted ? "取消静音" : "静音"}
              onClick={toggleMute}
            >
              <VolumeGlyph muted={effectiveMuted} size={13} />
            </button>
          )} />

          {expandedControls && (
            <input
              type="range"
              className="agent-video-volume-slider"
              min={0}
              max={1}
              step={0.05}
              value={effectiveMuted ? 0 : volume}
              aria-label="音量"
              onChange={(e) => setAudioVolume(Number(e.target.value))}
            />
          )}

          <Tooltip content={isFullscreen ? "退出全屏 (Esc)" : "全屏播放"} placement="up" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className="agent-video-ctl-btn"
              aria-label={isFullscreen ? "退出全屏" : "全屏播放"}
              onClick={toggleFullscreen}
            >
              {isFullscreen ? <FullscreenExitGlyph size={13} /> : <FullscreenGlyph size={13} />}
            </button>
          )} />
        </div>
      </div>
    </div>
  );
}

function ArtifactAudioPlayer({
  url,
  onError,
}: {
  url: string;
  onError(): void;
}) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [muted, setMuted] = useState(false);

  useEffect(() => {
    setPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    setBufferedEnd(0);
  }, [url]);

  const togglePlay = () => {
    const el = audioRef.current;
    if (!el) return;
    if (el.paused || el.ended) {
      if (el.ended) el.currentTime = 0;
      void el.play().catch(() => {});
    } else {
      el.pause();
    }
  };

  const seekTo = useCallback((time: number) => {
    const el = audioRef.current;
    if (!el || !Number.isFinite(time)) return;
    const clamped = Math.min(Math.max(0, time), Number.isFinite(el.duration) ? el.duration : time);
    el.currentTime = clamped;
    setCurrentTime(clamped);
  }, []);

  const toggleMute = () => {
    const el = audioRef.current;
    if (!el) return;
    el.muted = !el.muted;
  };

  return (
    <div className="agent-audio-player-bar">
      <audio
        key={url}
        ref={audioRef}
        src={url}
        preload="metadata"
        onLoadedMetadata={(e) => {
          const el = e.currentTarget;
          if (Number.isFinite(el.duration)) setDuration(el.duration);
          if (el.buffered.length > 0) setBufferedEnd(el.buffered.end(el.buffered.length - 1));
        }}
        onDurationChange={(e) => {
          if (Number.isFinite(e.currentTarget.duration)) setDuration(e.currentTarget.duration);
        }}
        onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
        onProgress={(e) => {
          if (e.currentTarget.buffered.length > 0) {
            setBufferedEnd(e.currentTarget.buffered.end(e.currentTarget.buffered.length - 1));
          }
        }}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onVolumeChange={(e) => setMuted(e.currentTarget.muted)}
        onError={onError}
      />
      <Tooltip content={playing ? "暂停" : "播放"} placement="up" renderAnchor={(props) => (
        <button
          {...props}
          type="button"
          className="agent-audio-play-btn"
          aria-label={playing ? "暂停音频" : "播放音频"}
          onClick={togglePlay}
        >
          {playing ? <PauseGlyph size={11} /> : <PlayGlyph size={11} />}
        </button>
      )} />
      <MediaScrubber
        currentTime={currentTime}
        duration={duration}
        bufferedEnd={bufferedEnd}
        onSeek={seekTo}
        tone="surface"
      />
      <span className="agent-audio-time">
        {formatMediaTime(currentTime)} / {formatMediaTime(duration)}
      </span>
      <Tooltip content={muted ? "取消静音" : "静音"} placement="up" renderAnchor={(props) => (
        <button
          {...props}
          type="button"
          className="agent-audio-mute-btn"
          aria-label={muted ? "取消静音" : "静音"}
          onClick={toggleMute}
        >
          <VolumeGlyph muted={muted} size={13} />
        </button>
      )} />
    </div>
  );
}

function InlineMediaArtifactCard({
  artifact,
  kind,
  active = false,
  onOpenPreview,
}: {
  artifact: AgentArtifactFile;
  kind: "video" | "audio" | "image";
  active?: boolean;
  onOpenPreview(artifact: AgentArtifactFile): void;
}) {
  const posterUrl = useMemo(
    () => (kind === "video" && supportsNativeVideoPoster(artifact.name) ? artifactPosterUrl(artifact) : undefined),
    [artifact.id, artifact.name, kind],
  );
  const [playingInline, setPlayingInline] = useState(false);
  const [posterFailed, setPosterFailed] = useState(false);
  const [posterLoaded, setPosterLoaded] = useState(false);
  const showPosterCover = kind === "video" && Boolean(posterUrl) && !playingInline && !posterFailed;

  const { url, stage, error, handleMediaError } = useArtifactMediaSource(artifact, !showPosterCover);
  const [dimensions, setDimensions] = useState<MediaDimensions | null>(
    () => mediaDimensionsCache.get(artifact.id) ?? null,
  );

  useEffect(() => {
    setDimensions(mediaDimensionsCache.get(artifact.id) ?? null);
    setPlayingInline(false);
    setPosterFailed(false);
    setPosterLoaded(false);
  }, [artifact.id]);

  const handleDimensions = useCallback((dims: MediaDimensions) => {
    const saved = rememberMediaDimensions(artifact.id, dims.width, dims.height);
    if (saved) setDimensions(saved);
  }, [artifact.id]);

  const mediaLayout = useMemo(
    () => (dimensions && (kind === "video" || kind === "image")
      ? computeInlineMediaLayout(dimensions.width, dimensions.height, kind)
      : null),
    [dimensions, kind],
  );

  if (kind === "video") {
    const cardStyle: CSSProperties | undefined = mediaLayout
      ? { width: `min(100%, ${mediaLayout.cardWidth}px)` }
      : undefined;
    const stageStyle: CSSProperties | undefined = mediaLayout
      ? mediaLayout.exactFit
        ? { aspectRatio: mediaLayout.aspectRatio, maxHeight: `${mediaLayout.stageHeight}px` }
        : { height: `${mediaLayout.stageHeight}px` }
      : undefined;

    return (
      <Card className="agent-media-card" data-media="video" data-active={active ? "true" : undefined} data-sized={Boolean(mediaLayout) || undefined} style={cardStyle}>
        <div className="agent-media-stage" data-sized={Boolean(mediaLayout) || undefined} style={stageStyle}>
          {showPosterCover && posterUrl ? (
            <button
              type="button"
              className="agent-media-poster-stage"
              aria-label={`播放视频 ${artifact.name}`}
              onClick={() => setPlayingInline(true)}
            >
              {posterLoaded && mediaLayout && !mediaLayout.exactFit && (
                <img
                  className="agent-media-poster-backdrop"
                  src={posterUrl}
                  alt=""
                  aria-hidden="true"
                />
              )}
              <img
                key={posterUrl}
                className="agent-media-poster-img"
                data-loaded={posterLoaded || undefined}
                src={posterUrl}
                alt={artifact.name}
                onLoad={(e) => {
                  const el = e.currentTarget;
                  setPosterLoaded(true);
                  if (el.naturalWidth > 0 && el.naturalHeight > 0) {
                    handleDimensions({ width: el.naturalWidth, height: el.naturalHeight });
                  }
                }}
                onError={() => setPosterFailed(true)}
              />
              <span className="agent-video-center-play" aria-hidden="true">
                <PlayGlyph size={15} />
              </span>
            </button>
          ) : url && stage !== "failed" ? (
            <ArtifactVideoPlayer
              url={url}
              poster={!posterFailed ? posterUrl : undefined}
              autoPlay={playingInline}
              variant="inline"
              onDimensions={handleDimensions}
              onError={handleMediaError}
            />
          ) : stage === "failed" ? (
            <button type="button" className="agent-media-fallback" onClick={() => onOpenPreview(artifact)}>
              <FileMark file={artifact} />
              <span>{error || "内嵌播放器暂不支持该编码，点击打开预览或用系统应用播放"}</span>
            </button>
          ) : (
            <div className="agent-media-loading" role="status">正在加载视频预览…</div>
          )}
        </div>
        <div className="agent-media-bar">
          <button type="button" className="agent-media-bar-open" onClick={() => onOpenPreview(artifact)}>
            <FileMark file={artifact} />
            <span className="agent-file-meta">
              <strong title={artifact.name}>{artifact.name}</strong>
              <small>{formatArtifactDetails(artifact)}</small>
            </span>
          </button>
          <div className="agent-media-bar-actions">
            <SaveArtifact file={artifact} compact />
          </div>
        </div>
      </Card>
    );
  }

  if (kind === "audio") {
    return (
      <Card className="agent-media-card" data-media="audio" data-active={active ? "true" : undefined}>
        <div className="agent-media-bar">
          <button type="button" className="agent-media-bar-open" onClick={() => onOpenPreview(artifact)}>
            <FileMark file={artifact} />
            <span className="agent-file-meta">
              <strong title={artifact.name}>{artifact.name}</strong>
              <small>{formatArtifactDetails(artifact)}</small>
            </span>
          </button>
          <div className="agent-media-bar-actions">
            <Tooltip content="展开预览" placement="up" renderAnchor={(props) => (
              <Button {...props} iconOnly variant="text" aria-label={`预览 ${artifact.name}`}
                onClick={() => onOpenPreview(artifact)}>
                <ExpandGlyph />
              </Button>
            )} />
            <SaveArtifact file={artifact} compact />
          </div>
        </div>
        <div className="agent-audio-inline-wrap">
          {url && stage !== "failed" ? (
            <ArtifactAudioPlayer url={url} onError={handleMediaError} />
          ) : stage === "failed" ? (
            <p className="agent-file-notice">{error || "暂无法播放该音频，可点击右侧按钮保存或系统打开。"}</p>
          ) : (
            <div className="agent-media-loading-compact" role="status">正在加载音频…</div>
          )}
        </div>
      </Card>
    );
  }

  // Image inline thumbnail card
  const imageCardStyle: CSSProperties | undefined = mediaLayout
    ? { width: `min(100%, ${mediaLayout.cardWidth}px)` }
    : undefined;
  const imageStageStyle: CSSProperties | undefined = mediaLayout
    ? mediaLayout.exactFit
      ? { aspectRatio: mediaLayout.aspectRatio, maxHeight: `${mediaLayout.stageHeight}px` }
      : { height: `${mediaLayout.stageHeight}px` }
    : undefined;

  return (
    <Card className="agent-media-card" data-media="image" data-active={active ? "true" : undefined} data-sized={Boolean(mediaLayout) || undefined} style={imageCardStyle}>
      <button
        type="button"
        className="agent-image-inline-stage"
        data-sized={Boolean(mediaLayout) || undefined}
        style={imageStageStyle}
        aria-label={`预览图片 ${artifact.name}`}
        onClick={() => onOpenPreview(artifact)}
      >
        {url && stage !== "failed" ? (
          <img
            key={url}
            className="agent-media-image"
            src={url}
            alt={artifact.name}
            onLoad={(e) => {
              const el = e.currentTarget;
              if (el.naturalWidth > 0 && el.naturalHeight > 0) {
                handleDimensions({ width: el.naturalWidth, height: el.naturalHeight });
              }
            }}
            onError={handleMediaError}
          />
        ) : stage === "failed" ? (
          <span className="agent-media-fallback-inline">{error || "点击查看图片"}</span>
        ) : (
          <span className="agent-media-loading-compact" role="status">正在加载图片…</span>
        )}
      </button>
      <div className="agent-media-bar">
        <button type="button" className="agent-media-bar-open" onClick={() => onOpenPreview(artifact)}>
          <span className="agent-file-meta">
            <strong title={artifact.name}>{artifact.name}</strong>
            <small>{formatArtifactDetails(artifact)}</small>
          </span>
        </button>
        <div className="agent-media-bar-actions">
          <ArtifactExtensionButton artifact={artifact} />
          <SaveArtifact file={artifact} compact />
        </div>
      </div>
    </Card>
  );
}

function fileKindIconTone(kind: ArtifactPreviewKind): StreamCardIconTone {
  switch (kind) {
    case "code":
    case "html":
    case "csv":
      return "accent";
    case "pdf":
    case "zip":
      return "warn";
    default:
      return "neutral";
  }
}

function ArtifactExtensionButton({ artifact }: { artifact: AgentArtifactFile }) {
  const handoff = useMemo(() => findArtifactToolHandoff(artifact), [artifact.name, artifact.mimeType]);
  const [opening, setOpening] = useState(false);

  if (!handoff) return null;

  return (
    <Tooltip
      content={`在「${handoff.label}」中打开`}
      delay="slow"
      renderAnchor={(anchorProps) => (
        <StreamCardAction
          {...anchorProps}
          tone="ghost"
          size="sm"
          className="agent-file-tool-btn"
          disabled={opening}
          onClick={(event) => {
            event.stopPropagation();
            if (opening) return;
            setOpening(true);
            void openArtifactInTool(artifact, handoff)
              .catch(() => {})
              .finally(() => setOpening(false));
          }}
        >
          {opening ? "打开中…" : handoff.label}
        </StreamCardAction>
      )}
    />
  );
}

export function AgentArtifactCard({
  artifact,
  onOpenPreview,
  inlineMedia = true,
  active = false,
}: {
  artifact: AgentArtifactFile;
  onOpenPreview(artifact: AgentArtifactFile): void;
  inlineMedia?: boolean;
  active?: boolean;
}) {
  const [saveError, setSaveError] = useState("");
  const kind = detectArtifactPreviewKind(artifact);
  if (inlineMedia && (kind === "video" || kind === "audio" || kind === "image")) {
    return <InlineMediaArtifactCard artifact={artifact} kind={kind} active={active} onOpenPreview={onOpenPreview} />;
  }
  return (
    <StreamCard category="resource" tone="neutral" size="compact" active={active} className="agent-file-card">
      <StreamCardHeader
        onPrimaryClick={() => onOpenPreview(artifact)}
        primaryAriaLabel={`预览 ${artifact.name}`}
        leading={(
          <StreamCardIcon tone={fileKindIconTone(kind)}>
            <FileTypeIcon kind={kind} />
          </StreamCardIcon>
        )}
        title={artifact.name}
        titleAttr={artifact.name}
        subtitle={formatArtifactDetails(artifact)}
        trailing={(
          <>
            <ArtifactExtensionButton artifact={artifact} />
            <SaveArtifact file={artifact} compact onError={setSaveError} />
          </>
        )}
      />
      {saveError && <p className="agent-file-save-error keyline-error-text" role="alert">{saveError}</p>}
    </StreamCard>
  );
}

type PreviewState =
  | { kind: "image"; url: string }
  | { kind: "video"; url: string }
  | { kind: "audio"; url: string }
  | { kind: "pdf"; url: string }
  | { kind: "zip"; bytes: Uint8Array; entries: ZipEntryInfo[] }
  | { kind: "text"; text: string; truncated: boolean }
  | { kind: "error"; message: string };

type ZipEntryPreviewState =
  | { kind: "image"; url: string }
  | { kind: "text"; text: string; entryKind: ArtifactPreviewKind; truncated: boolean }
  | { kind: "error"; message: string };

function ZipArchivePreview({
  bytes,
  entries,
  onOpenLink,
}: {
  bytes: Uint8Array;
  entries: ZipEntryInfo[];
  onOpenLink(href: string): void;
}) {
  const fileEntries = useMemo(() => entries.filter((e) => !e.isDirectory), [entries]);
  const totalUncompressed = useMemo(
    () => fileEntries.reduce((sum, e) => sum + e.uncompressedSize, 0),
    [fileEntries],
  );
  const [selectedName, setSelectedName] = useState<string>(() => fileEntries[0]?.name ?? "");
  const [entryPreview, setEntryPreview] = useState<ZipEntryPreviewState | null>(null);
  const [loadingEntry, setLoadingEntry] = useState(false);

  const selectedEntry = useMemo(
    () => fileEntries.find((e) => e.name === selectedName) ?? fileEntries[0],
    [fileEntries, selectedName],
  );

  useEffect(() => {
    if (!selectedEntry) {
      setEntryPreview(null);
      return;
    }
    const entryKind = detectArtifactPreviewKind({ name: selectedEntry.name, mimeType: "" });
    if (entryKind === "unsupported" || entryKind === "zip" || entryKind === "video" || entryKind === "audio" || entryKind === "pdf") {
      setEntryPreview({ kind: "error", message: "此条目格式不支持在压缩包内直接展开，可保存压缩包后解压查看。" });
      return;
    }
    let cancelled = false;
    let blobUrl: string | undefined;
    setLoadingEntry(true);
    setEntryPreview(null);
    void extractZipEntryBytes(bytes, selectedEntry)
      .then((extracted) => {
        if (cancelled) return;
        if (entryKind === "image") {
          const blob = new Blob([extracted.slice().buffer], {
            type: inferPreviewMimeType({ name: selectedEntry.name, mimeType: "" }),
          });
          blobUrl = URL.createObjectURL(blob);
          setEntryPreview({ kind: "image", url: blobUrl });
        } else {
          const truncated = extracted.byteLength > TEXT_PREVIEW_BYTES;
          const slice = truncated ? extracted.subarray(0, TEXT_PREVIEW_BYTES) : extracted;
          const text = new TextDecoder("utf-8", { fatal: false }).decode(slice);
          setEntryPreview({ kind: "text", text, entryKind, truncated });
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setEntryPreview({ kind: "error", message: errorText(err, "无法解压预览此文件。") });
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingEntry(false);
      });
    return () => {
      cancelled = true;
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    };
  }, [bytes, selectedEntry]);

  if (fileEntries.length === 0) {
    return <p role="status">压缩包内没有可列出的文件，可保存到本地后解压查看。</p>;
  }

  return (
    <div className="agent-zip-explorer">
      <div className="agent-zip-sidebar">
        <div className="agent-zip-summary">
          共 {fileEntries.length} 个文件 · 解压约 {formatArtifactSize(totalUncompressed)}
        </div>
        <div className="agent-zip-list" role="listbox" aria-label="压缩包文件列表">
          {fileEntries.map((entry) => {
            const active = selectedEntry?.name === entry.name;
            return (
              <button
                key={entry.name}
                type="button"
                role="option"
                aria-selected={active}
                className="agent-zip-entry"
                data-active={active || undefined}
                onClick={() => setSelectedName(entry.name)}
              >
                <span className="agent-zip-entry-name" title={entry.name}>{entry.name}</span>
                <span className="agent-zip-entry-size">{formatArtifactSize(entry.uncompressedSize)}</span>
              </button>
            );
          })}
        </div>
      </div>
      <div className="agent-zip-pane">
        {selectedEntry && (
          <div className="agent-zip-pane-head">
            <strong title={selectedEntry.name}>{selectedEntry.name}</strong>
            <span>{formatArtifactSize(selectedEntry.uncompressedSize)}</span>
          </div>
        )}
        <div className="agent-zip-pane-body">
          {loadingEntry ? (
            <p role="status">正在读取条目…</p>
          ) : !entryPreview ? null : entryPreview.kind === "error" ? (
            <p className="agent-file-notice">{entryPreview.message}</p>
          ) : entryPreview.kind === "image" ? (
            <div className="agent-zip-image-wrap">
              <img src={entryPreview.url} alt={selectedEntry?.name ?? ""} />
            </div>
          ) : entryPreview.entryKind === "markdown" ? (
            <div className="agent-file-document agent-zip-doc">
              <AgentMarkdown text={entryPreview.text} incomplete={false} onOpenLink={onOpenLink} />
            </div>
          ) : (
            <div className="agent-file-document agent-zip-doc">
              <pre>{entryPreview.text || "（空文件）"}</pre>
              {entryPreview.truncated && (
                <p className="agent-file-notice">已显示前 {TEXT_PREVIEW_BYTES / 1024} KiB。</p>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

interface PreviewProps {
  artifact: AgentArtifactFile;
  compact?: boolean;
  leadingAction?: ReactNode;
  onClose?: () => void;
  onOpenLink(href: string): void;
}

export function AgentArtifactPreview({
  artifact,
  compact = false,
  leadingAction,
  onClose,
  onOpenLink,
}: PreviewProps) {
  return (
    <FilePreviewCore
      key={`artifact:${artifact.id}`}
      cacheKey={`artifact:${artifact.id}`}
      file={artifact}
      compact={compact}
      leadingAction={leadingAction}
      onClose={onClose}
      streamUrl={artifactStreamUrl(artifact)}
      posterUrl={supportsNativeVideoPoster(artifact.name) ? artifactPosterUrl(artifact) : undefined}
      loadBlob={(signal) => readAgentArtifactBlob(artifact, signal)}
      loadBytes={(signal) => readAgentArtifactBytes(artifact, signal)}
      readTextSlice={async (length) => invoke<{ base64: string; nextOffset: number | null }>(
        "agent_artifact_read", { id: artifact.id, offset: 0, length },
      )}
      headerActions={<>
        <OpenExternalArtifact file={artifact} compact={compact} />
        <SaveArtifact file={artifact} compact={compact} tooltipPlacement="down" />
      </>}
      onOpenLink={onOpenLink}
    />
  );
}

export function WorkspaceFilePreview({
  target,
  compact = false,
  leadingAction,
  onClose,
  onOpenLink,
}: {
  target: WorkspaceFileTarget;
  compact?: boolean;
  leadingAction?: ReactNode;
  onClose?: () => void;
  onOpenLink(href: string): void;
}) {
  const key = `ws:${target.scope}:${target.agentId ?? ""}:${target.taskId ?? ""}:${target.rootKey ?? ""}:${target.relativePath}:${target.updatedAt ?? 0}`;
  const file = useMemo<AgentArtifactFile>(() => ({
    id: key,
    name: target.name,
    mimeType: target.mimeType,
    size: target.size,
  }), [key, target.mimeType, target.name, target.size]);
  const streamUrl = useMemo(() => workspaceFileStreamUrl(target), [target]);

  return (
    <FilePreviewCore
      key={key}
      cacheKey={key}
      file={file}
      compact={compact}
      leadingAction={leadingAction}
      onClose={onClose}
      subtitlePrefix={!compact && target.relativePath !== target.name ? target.relativePath : undefined}
      streamUrl={streamUrl}
      posterUrl={supportsNativeVideoPoster(target.name) ? workspaceFilePosterUrl(target) : undefined}
      loadBlob={(signal) => readWorkspaceFileBlob(target, signal)}
      loadBytes={(signal) => readWorkspaceFileBytes(target, signal)}
      readTextSlice={(length) => readWorkspaceFileSliceRpc(target, 0, length)}
      headerActions={<WorkspaceFileActions target={target} compact={compact} />}
      onOpenLink={onOpenLink}
    />
  );
}

export function ToolImagePreview({
  target,
  onClose,
  onOpenLink,
}: {
  target: ToolImageTarget;
  onClose?: () => void;
  onOpenLink(href: string): void;
}) {
  const [resolved, setResolved] = useState<
    | { kind: "file"; name: string; mimeType: string; size: number }
    | { kind: "artifact"; artifact: AgentArtifactFile }
    | null
  >(null);

  useEffect(() => {
    let active = true;
    setResolved(null);
    void invoke<
      | { kind: "file"; name: string; mimeType: string; size: number }
      | { kind: "artifact"; artifact: AgentArtifactFile }
    >("agent_workspace_rpc", {
      method: "run_tool_image_resolve",
      args: {
        runId: target.runId,
        ...(target.toolCallId ? { toolCallId: target.toolCallId } : {}),
        path: target.path,
      },
    })
      .then((info) => {
        if (active && info) setResolved(info);
      })
      .catch(() => {});
    return () => { active = false; };
  }, [target.runId, target.toolCallId, target.path]);

  const key = `tool-img:${target.runId}:${target.toolCallId ?? ""}:${target.path}`;
  const inferredMime = inferPreviewMimeType({ name: target.name, mimeType: target.mimeType || "" });
  const fallbackMime = inferredMime.startsWith("image/") ? inferredMime : "image/png";
  const file = useMemo<AgentArtifactFile>(() => ({
    id: key,
    name: resolved?.kind === "file" ? resolved.name : target.name,
    mimeType: resolved?.kind === "file" ? resolved.mimeType : fallbackMime,
    size: resolved?.kind === "file" ? resolved.size : 0,
  }), [fallbackMime, key, resolved, target.name]);
  const streamUrl = useMemo(() => toolImageStreamUrl(target), [target]);

  if (resolved?.kind === "artifact") {
    return (
      <AgentArtifactPreview
        artifact={resolved.artifact}
        onClose={onClose}
        onOpenLink={onOpenLink}
      />
    );
  }

  return (
    <FilePreviewCore
      key={key}
      cacheKey={key}
      file={file}
      onClose={onClose}
      subtitlePrefix={target.path !== file.name ? target.path : undefined}
      streamUrl={streamUrl}
      loadBlob={(signal) => readToolImageBlob(target, signal)}
      loadBytes={async (signal) => (await readToolImageBytes(target, signal)).bytes}
      readTextSlice={(length) => readToolImageSliceRpc(target, 0, length)}
      headerActions={null}
      onOpenLink={onOpenLink}
    />
  );
}

function FilePreviewCore({
  cacheKey,
  file,
  compact = false,
  leadingAction,
  onClose,
  subtitlePrefix,
  streamUrl,
  posterUrl,
  loadBlob,
  loadBytes,
  readTextSlice,
  headerActions,
  onOpenLink,
}: {
  cacheKey: string;
  file: AgentArtifactFile;
  compact?: boolean;
  leadingAction?: ReactNode;
  onClose?: () => void;
  subtitlePrefix?: string;
  streamUrl: string;
  posterUrl?: string;
  loadBlob: (signal: AbortSignal) => Promise<Blob>;
  loadBytes: (signal: AbortSignal) => Promise<Uint8Array>;
  readTextSlice: (length: number) => Promise<{ base64: string; nextOffset: number | null }>;
  headerActions: ReactNode;
  onOpenLink(href: string): void;
}) {
  const [preview, setPreview] = useState<PreviewState>();
  const [retry, setRetry] = useState(0);
  const [htmlViewMode, setHtmlViewMode] = useState<"render" | "source">("render");
  const [csvViewMode, setCsvViewMode] = useState<"table" | "raw">("table");
  const { name, mimeType, size } = file;
  const kind = detectArtifactPreviewKind(file);
  const isStreamMediaKind = kind === "image" || kind === "video" || kind === "audio" || kind === "pdf";
  const [mediaDimensions, setMediaDimensions] = useState<MediaDimensions | null>(
    () => mediaDimensionsCache.get(cacheKey) ?? null,
  );
  const loadBytesRef = useRef(loadBytes);
  loadBytesRef.current = loadBytes;
  const readTextSliceRef = useRef(readTextSlice);
  readTextSliceRef.current = readTextSlice;

  useEffect(() => {
    setMediaDimensions(mediaDimensionsCache.get(cacheKey) ?? null);
  }, [cacheKey]);

  const handleModalMediaDimensions = useCallback((dims: MediaDimensions) => {
    const saved = rememberMediaDimensions(cacheKey, dims.width, dims.height);
    if (saved) setMediaDimensions(saved);
  }, [cacheKey]);

  const mediaSource = useMediaStreamSource({
    sourceKey: cacheKey,
    streamUrl,
    loadBlob,
    enabled: isStreamMediaKind,
    allowBlobFallback: size === 0 || size <= MAX_IN_MEMORY_PREVIEW_BYTES,
  });
  const previewBytes = kind === "vega-lite" || kind === "mermaid"
    ? visualSourceLimit[kind] * 4
    : TEXT_PREVIEW_BYTES;

  useEffect(() => {
    if (kind === "unsupported" || isStreamMediaKind) return;
    const controller = new AbortController();

    async function read() {
      setPreview(undefined);
      try {
        if (kind === "zip") {
          const bytes = await loadBytesRef.current(controller.signal);
          if (controller.signal.aborted) return;
          setPreview({ kind: "zip", bytes, entries: parseZipDirectory(bytes) });
        } else {
          const { base64, nextOffset } = await readTextSliceRef.current(previewBytes);
          if (controller.signal.aborted) return;
          const bytes = Uint8Array.from(atob(base64), (ch) => ch.charCodeAt(0));
          const truncated = nextOffset != null;
          const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes, { stream: truncated });
          setPreview({ kind: "text", text, truncated });
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          setPreview({ kind: "error", message: errorText(error, "读取文件失败。") });
        }
      }
    }

    void read();
    return () => {
      controller.abort();
    };
  }, [cacheKey, name, mimeType, size, kind, isStreamMediaKind, previewBytes, retry]);

  const effectivePreview: PreviewState | undefined = useMemo(() => {
    if (!isStreamMediaKind) return preview;
    if (mediaSource.stage === "failed") {
      const msg = mediaSource.error || (
        kind === "video"
          ? "内置播放器暂不支持此视频编码，请点击右上角「系统打开」或「保存」播放。"
          : kind === "audio"
            ? "内置播放器暂不支持此音频编码，请点击右上角「系统打开」或「保存」播放。"
            : kind === "image"
              ? "图片无法显示，可用系统应用打开或保存后查看。"
              : "PDF 预览加载失败，请点击右上角「系统打开」或「保存」查看。"
      );
      return { kind: "error", message: msg };
    }
    if (!mediaSource.url) return undefined;
    if (kind === "image") return { kind: "image", url: mediaSource.url };
    if (kind === "video") return { kind: "video", url: mediaSource.url };
    if (kind === "audio") return { kind: "audio", url: mediaSource.url };
    return { kind: "pdf", url: mediaSource.url };
  }, [isStreamMediaKind, kind, mediaSource.error, mediaSource.stage, mediaSource.url, preview]);

  const parsedCsv = useMemo(() => {
    if (kind !== "csv" || effectivePreview?.kind !== "text") return null;
    const delimiter = fileExtension(name) === "tsv" || mimeType.includes("tab-separated") ? "\t" : ",";
    return parseDelimitedTable(effectivePreview.text, delimiter, 200);
  }, [kind, mimeType, name, effectivePreview]);

  const isMediaStage = effectivePreview?.kind === "image" || effectivePreview?.kind === "video" || effectivePreview?.kind === "audio";
  const isFullBleed = effectivePreview?.kind === "pdf" || effectivePreview?.kind === "zip" || (kind === "html" && htmlViewMode === "render");

  return (
    <section
      className="agent-file-preview"
      data-compact={compact || undefined}
      aria-label={`预览 ${name}`}
    >
      <header className="agent-file-header">
        {leadingAction}
        {!compact && <FileMark file={file} />}
        <div className="agent-file-meta">
          <strong title={name}>{name}</strong>
          <small title={subtitlePrefix}>
            {subtitlePrefix ? `${subtitlePrefix} · ` : ""}
            {formatArtifactDetails(file)}
            {mediaDimensions ? ` · ${mediaDimensions.width} × ${mediaDimensions.height}` : ""}
          </small>
        </div>
        <div className="agent-file-header-actions">
          {kind === "html" && effectivePreview?.kind === "text" && (
            <div className="agent-file-mode-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={htmlViewMode === "render"}
                className="agent-file-mode-tab"
                onClick={() => setHtmlViewMode("render")}
              >
                {compact ? "预览" : "页面预览"}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={htmlViewMode === "source"}
                className="agent-file-mode-tab"
                onClick={() => setHtmlViewMode("source")}
              >
                源码
              </button>
            </div>
          )}
          {kind === "csv" && effectivePreview?.kind === "text" && (
            <div className="agent-file-mode-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={csvViewMode === "table"}
                className="agent-file-mode-tab"
                onClick={() => setCsvViewMode("table")}
              >
                表格
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={csvViewMode === "raw"}
                className="agent-file-mode-tab"
                onClick={() => setCsvViewMode("raw")}
              >
                原文
              </button>
            </div>
          )}
          {headerActions}
          {onClose && (
            <Tooltip content="关闭 (Esc)" placement="down" renderAnchor={(props) => (
              <Button
                {...props}
                iconOnly
                variant="text"
                className="agent-file-close-btn"
                aria-label="关闭预览"
                onClick={onClose}
              >
                <CloseGlyph />
              </Button>
            )} />
          )}
        </div>
      </header>
      <div
        className="agent-file-content"
        data-image={isMediaStage || undefined}
        data-full-bleed={isFullBleed || undefined}
        tabIndex={0}
        role="region"
        aria-label="文件内容"
      >
        {kind === "unsupported" ? (
          <div className="agent-file-empty-stage">
            <FileMark file={file} />
            <p role="status">当前格式暂不支持内置渲染，可直接用系统应用打开或保存到电脑查看。</p>
          </div>
        ) : !effectivePreview ? (
          <p role="status">正在读取文件…</p>
        ) : effectivePreview.kind === "error" ? (
          <div className="agent-file-notice" role="alert">
            <span>{effectivePreview.message}</span>
            {!isStreamMediaKind && (
              <Button variant="text" onClick={() => setRetry((n) => n + 1)}>重试</Button>
            )}
          </div>
        ) : effectivePreview.kind === "image" ? (
          <img
            key={effectivePreview.url}
            src={effectivePreview.url}
            alt={name}
            onLoad={(e) => {
              const el = e.currentTarget;
              if (el.naturalWidth > 0 && el.naturalHeight > 0) {
                handleModalMediaDimensions({ width: el.naturalWidth, height: el.naturalHeight });
              }
            }}
            onError={mediaSource.handleMediaError}
          />
        ) : effectivePreview.kind === "video" ? (
          <ArtifactVideoPlayer
            url={effectivePreview.url}
            poster={posterUrl}
            variant="modal"
            onDimensions={handleModalMediaDimensions}
            onError={mediaSource.handleMediaError}
          />
        ) : effectivePreview.kind === "audio" ? (
          <div className="agent-file-audio-stage">
            <div className="agent-file-audio-emblem" aria-hidden="true">
              <FileTypeIcon kind="audio" />
            </div>
            <strong>{name}</strong>
            <small>{formatArtifactDetails(file)}</small>
            <div className="agent-file-audio-player">
              <ArtifactAudioPlayer url={effectivePreview.url} onError={mediaSource.handleMediaError} />
            </div>
          </div>
        ) : effectivePreview.kind === "pdf" ? (
          <iframe className="agent-file-pdf" src={effectivePreview.url} title={name} />
        ) : effectivePreview.kind === "zip" ? (
          <ZipArchivePreview bytes={effectivePreview.bytes} entries={effectivePreview.entries} onOpenLink={onOpenLink} />
        ) : !effectivePreview.text ? (
          <p>文件为空。</p>
        ) : kind === "html" && htmlViewMode === "render" ? (
          <iframe className="agent-file-html-frame" sandbox="" srcDoc={effectivePreview.text} title={name} />
        ) : kind === "csv" && csvViewMode === "table" && parsedCsv && parsedCsv.headers.length > 0 ? (
          <div className="agent-csv-wrap">
            <table className="agent-csv-table">
              <thead>
                <tr>
                  {parsedCsv.headers.map((header, idx) => (
                    <th key={idx}>{header}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {parsedCsv.rows.map((cells, rIdx) => (
                  <tr key={rIdx}>
                    {parsedCsv.headers.map((_, cIdx) => (
                      <td key={cIdx}>{cells[cIdx] ?? ""}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            {(parsedCsv.truncatedRows || effectivePreview.truncated) && (
              <p className="agent-file-notice">表格已截断显示前 200 行，保存文件可查看全部数据。</p>
            )}
          </div>
        ) : (kind === "mermaid" || kind === "vega-lite") && !effectivePreview.truncated ? (
          <AgentVisual visual={{ kind, source: effectivePreview.text }} />
        ) : (
          <article className="agent-file-document">
            {kind === "markdown" ? (
              <AgentMarkdown text={effectivePreview.text} incomplete={false} onOpenLink={onOpenLink} />
            ) : (
              <pre data-plain-text={(kind === "text" && mimeType === "text/plain") || undefined}>{effectivePreview.text}</pre>
            )}
            {effectivePreview.truncated && (
              <p className="agent-file-notice">已显示前 {previewBytes / 1024} KiB，保存文件可查看全部内容。</p>
            )}
          </article>
        )}
      </div>
    </section>
  );
}
