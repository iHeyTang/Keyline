import { invoke, isTauri } from "@tauri-apps/api/core";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { Artifact } from "../../packages/agent/protocol.ts";
import { formatArtifactProvenanceTooltip } from "../../packages/agent/media-provenance.ts";
import { Button, Card, Modal, Tooltip } from "../../packages/ui/index.js";
import { AgentMarkdown } from "./AgentMarkdown";
import { ConversationSelectionQuoteBar } from "./ConversationSelectionQuoteBar";
import type { DraftQuoteLike } from "../shared/conversation-selection-quote";
import { AgentFileGlyph } from "./AgentGlyph";
import { AgentVisual } from "./AgentVisual";
import { visualSourceLimit } from "./agent-visual-source";
import {
  MAX_IN_MEMORY_PREVIEW_BYTES,
  artifactPosterUrl,
  artifactStreamUrl,
  base64ToBytes,
  bytesToBase64,
  draftAttachmentStreamUrl,
  readAgentArtifactBlob,
  readAgentArtifactBytes,
  readDraftAttachmentBlob,
  readDraftAttachmentBytes,
  readDraftAttachmentSliceRpc,
  readToolImageBlob,
  readToolImageBytes,
  readToolImageSliceRpc,
  readWorkspaceFileBlob,
  readWorkspaceFileBytes,
  readWorkspaceFileSliceRpc,
  toolImageStreamUrl,
  workspaceFilePosterUrl,
  workspaceFileStreamUrl,
  type DraftAttachmentTarget,
  type ToolImageTarget,
  type WorkspaceFileTarget,
} from "./agent-image";
import {
  canOpenArtifactExternally,
  canSniffAsPlainText,
  computeInlineMediaLayout,
  computeMediaGalleryRows,
  detectArtifactPreviewKind,
  extractZipEntryBytes,
  fileExtension,
  formatArtifactDetails,
  formatArtifactSize,
  formatMediaTime,
  gunzipBytes,
  inferPreviewMimeType,
  isLikelyUtf8Text,
  parseDelimitedTable,
  parseTarArchive,
  parseZipDirectory,
  partitionArtifactGallerySegments,
  pickSmartVideoPreviewTime,
  resolvePreviewTextForCopy,
  supportsNativeVideoPoster as supportsNativeVideoPosterForPlatform,
  type ArtifactPreviewKind,
  type MediaGalleryItemInput,
  type MediaGalleryTileFit,
  type TarEntryInfo,
  type ZipEntryInfo,
} from "./artifact-preview-model";
import { copyTextToClipboard } from "../shared/clipboard-text";
import { fileManagerName, shortRevealInFileManagerLabel, showInFileManagerLabel } from "../shared/platform-copy";
import {
  parseDocxBytes,
  parseEmlBytes,
  parseEpubBytes,
  parseIworkBytes,
  parseOdpBytes,
  parseOdsBytes,
  parseOdtBytes,
  parsePptxBytes,
  parseRtfBytes,
  parseXlsxBytes,
  sniffLegacyDocFormat,
  type ParsedEmail,
  type ParsedEpub,
  type ParsedPresentation,
  type ParsedRichDocument,
  type ParsedSpreadsheet,
} from "./rich-document-parsers";
import {
  ArchiveExplorerView,
  EmailView,
  EpubView,
  FontSpecimenView,
  PresentationView,
  RichDocumentView,
  SpreadsheetView,
} from "./RichFileViewers";
import { HTML_PREVIEW_MAX_BYTES } from "./html-preview-frame";
import { SandboxedHtmlFrame } from "./SandboxedHtmlFrame";
import { getFileViewerSubState, patchFileViewerSubState } from "./file-preview-scroll-store";
import { usePersistentScrollPosition } from "./usePersistentScrollPosition";
import { A2UIDiffView } from "../a2ui/KeylineA2UIRenderer";
import { useInstalledTools } from "../shared/installed-tools-store";
import {
  findArtifactToolHandoff,
  openArtifactInTool,
} from "../shared/tool-launcher";
import { parseUnifiedDiffPatch } from "../shared/tool-triggers";
import {
  FileOpenMenuTrigger,
  FileOpenSplitButton,
  type FileOpenApp,
} from "./FileOpenMenu";
import { tr, useI18n } from "../shared/i18n";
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

export type AgentArtifactFile = Pick<Artifact, "id" | "name" | "mimeType" | "size" | "mediaProvenance">;

const TEXT_PREVIEW_BYTES = 256 * 1024;
const PLAYBACK_RATES = [1, 1.25, 1.5, 2, 0.5] as const;

function supportsNativeVideoPoster(name: string): boolean {
  return supportsNativeVideoPosterForPlatform(
    name,
    typeof navigator !== "undefined" ? navigator.platform : "",
    isTauri(),
  );
}

interface MediaDimensions {
  width: number;
  height: number;
}

type MediaFooterTone = "light" | "dark";

const mediaDimensionsCache = new Map<string, MediaDimensions>();
const mediaFooterToneCache = new Map<string, MediaFooterTone>();

function mediaFooterToneCacheKey(source: string, fit?: MediaGalleryTileFit): string {
  return `${source}\0${fit ?? ""}`;
}

function readCachedMediaFooterTone(
  source: string | null | undefined,
  fit?: MediaGalleryTileFit,
): MediaFooterTone | undefined {
  if (!source || source.startsWith("blob:")) return undefined;
  return mediaFooterToneCache.get(mediaFooterToneCacheKey(source, fit));
}

function rememberMediaFooterTone(
  source: string,
  tone: MediaFooterTone,
  fit?: MediaGalleryTileFit,
): MediaFooterTone {
  if (!source || source.startsWith("blob:")) return tone;
  const key = mediaFooterToneCacheKey(source, fit);
  mediaFooterToneCache.delete(key);
  mediaFooterToneCache.set(key, tone);
  if (mediaFooterToneCache.size > 120) {
    const oldest = mediaFooterToneCache.keys().next().value;
    if (oldest !== undefined) mediaFooterToneCache.delete(oldest);
  }
  return tone;
}

function sampleMediaFooterTone(
  media: HTMLImageElement | HTMLVideoElement,
  { width, height }: MediaDimensions,
  fit?: MediaGalleryTileFit,
): { tone: MediaFooterTone; cacheable: boolean } | null {
  const { clientWidth, clientHeight } = media;
  if (!width || !height || !clientWidth || !clientHeight) {
    return null;
  }

  // Sample the visible bottom strip behind the overlay controls, matching contain or cover fit.
  const isCover = fit === "exact" || fit === "cover-center" || fit === "cover-top";
  const scale = isCover
    ? Math.max(clientWidth / width, clientHeight / height)
    : Math.min(clientWidth / width, clientHeight / height);
  const drawnWidth = width * scale;
  const drawnHeight = height * scale;
  const stripHeight = Math.min(40, clientHeight);
  const drawX = (clientWidth - drawnWidth) / 2;
  const drawY = fit === "cover-top"
    ? stripHeight - clientHeight
    : stripHeight - (clientHeight + drawnHeight) / 2;
  const canvas = document.createElement("canvas");
  canvas.width = 24;
  canvas.height = 8;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return { tone: "dark", cacheable: false };

  try {
    context.scale(canvas.width / clientWidth, canvas.height / stripHeight);
    context.drawImage(media, drawX, drawY, drawnWidth, drawnHeight);
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    let brightness = 0;
    for (let i = 0; i < data.length; i += 4) {
      brightness += (0.2126 * data[i]! + 0.7152 * data[i + 1]! + 0.0722 * data[i + 2]!) * data[i + 3]! / 255;
    }
    return {
      tone: brightness / (canvas.width * canvas.height) >= 150 ? "light" : "dark",
      cacheable: true,
    };
  } catch {
    // Canvas readback is optional on webviews that restrict custom-scheme media.
    return { tone: "dark", cacheable: false };
  }
}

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
    case "docx":
    case "rtf":
    case "legacy-doc":
    case "iwork":
      return (
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
          <path d="M5.4 2.8h6L15.8 7v10.2a1.4 1.4 0 0 1-1.4 1.4H5.6a1.4 1.4 0 0 1-1.4-1.4V4.2A1.4 1.4 0 0 1 5.4 2.8Z" />
          <path d="M11.2 2.8V7h4.4" />
          <path d="M7.1 10.4h5.8M7.1 13h5.8M7.1 15.4h3.6" />
        </svg>
      );
    case "spreadsheet":
    case "csv":
      return (
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
          <rect x="3" y="3.8" width="14" height="12.4" rx="2" />
          <path d="M3 8h14M3 12h14M8.5 8v8.2" />
        </svg>
      );
    case "presentation":
      return (
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
          <rect x="2.8" y="3.6" width="14.4" height="10" rx="2" />
          <path d="M10 13.6v3.2M7.2 16.8h5.6M6.2 7.5h4.2M6.2 10.1h7.2" />
        </svg>
      );
    case "epub":
      return (
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3.2 4.6A2.2 2.2 0 0 1 5.4 3.4H10v13.2H5.4a2.2 2.2 0 0 0-2.2 1.2V4.6Z" />
          <path d="M16.8 4.6a2.2 2.2 0 0 0-2.2-1.2H10v13.2h4.6a2.2 2.2 0 0 1 2.2 1.2V4.6Z" />
        </svg>
      );
    case "email":
      return (
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
          <rect x="2.8" y="4.4" width="14.4" height="11.2" rx="2" />
          <path d="m3.6 5.6 6.4 5 6.4-5" />
        </svg>
      );
    case "font":
      return (
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M4.2 15.2 8.2 4.8l4 10.4M5.6 12h5.2M14.2 9.4c1.3 0 2.1.7 2.1 2v3.8M16.3 12.6c-.4-.3-1-.5-1.6-.5-1 0-1.7.6-1.7 1.5s.7 1.6 1.7 1.6c.7 0 1.2-.3 1.6-.8" />
        </svg>
      );
    case "zip":
    case "archive":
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

function CopyGlyph({ copied }: { copied: boolean }) {
  if (copied) {
    return (
      <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none"
        stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">
        <path d="M3.2 8.4 6.5 11.7 13 4.8" />
      </svg>
    );
  }
  return (
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <rect x="5.5" y="5.5" width="7.5" height="8" rx="1.6" />
      <path d="M10.5 5.5V4.1A1.6 1.6 0 0 0 8.9 2.5H4.1A1.6 1.6 0 0 0 2.5 4.1v4.8a1.6 1.6 0 0 0 1.6 1.6h1.4" />
    </svg>
  );
}

type CopyTextStatus = "idle" | "copying" | "copied" | "error";

function CopyTextAction({
  fileName,
  compact = false,
  status,
  copiedPartial = false,
  onCopy,
}: {
  fileName: string;
  compact?: boolean;
  status: CopyTextStatus;
  copiedPartial?: boolean;
  onCopy: () => void;
}) {
  const { tr } = useI18n();
  const copied = status === "copied";
  const copying = status === "copying";
  const errored = status === "error";
  const tooltip = copying
    ? tr("正在复制…", "Copying…")
    : copied
      ? (copiedPartial ? tr("已复制前 256 KiB", "Copied first 256 KiB") : tr("已复制", "Copied"))
      : errored
        ? tr("复制失败，请重试", "Copy failed, please retry")
        : tr("复制内容", "Copy content");
  const ariaLabel = copying
    ? tr("正在复制内容", "Copying content")
    : copied
      ? (copiedPartial ? tr("已复制前 256 KiB", "Copied first 256 KiB") : tr("已复制", "Copied"))
      : errored
        ? tr("复制失败，请重试", "Copy failed, please retry")
        : tr("复制 {fileName} 内容", "Copy {fileName} content", { fileName });

  if (compact) {
    return (
      <Tooltip content={tooltip} placement="down" renderAnchor={(props) => (
        <Button
          {...props}
          iconOnly
          variant="text"
          className="agent-file-copy-btn"
          data-copied={copied || undefined}
          data-copy-error={errored || undefined}
          aria-label={ariaLabel}
          disabled={copying}
          onClick={onCopy}
        >
          <CopyGlyph copied={copied} />
        </Button>
      )} />
    );
  }

  return (
    <Button
      variant="glass"
      size="small"
      className="agent-file-copy-btn"
      data-copied={copied || undefined}
      data-copy-error={errored || undefined}
      aria-label={ariaLabel}
      disabled={copying}
      onClick={onCopy}
    >
      <CopyGlyph copied={copied} />
      {copying
        ? tr("复制中…", "Copying…")
        : copied
          ? (copiedPartial ? tr("已复制预览", "Preview copied") : tr("已复制", "Copied"))
          : errored
            ? tr("复制失败", "Copy failed")
            : tr("复制", "Copy")}
    </Button>
  );
}

function CopyFileAction({
  fileName,
  kind,
  compact = false,
  tooltipPlacement = "down",
  status,
  onCopy,
}: {
  fileName: string;
  kind: ArtifactPreviewKind;
  compact?: boolean;
  tooltipPlacement?: "up" | "down";
  status: CopyTextStatus;
  onCopy: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const { tr } = useI18n();
  const copied = status === "copied";
  const copying = status === "copying";
  const errored = status === "error";
  const defaultLabel = kind === "video"
    ? tr("复制视频", "Copy video")
    : kind === "image"
      ? tr("复制图片", "Copy image")
      : tr("复制文件", "Copy file");
  const tooltip = copying
    ? tr("正在复制…", "Copying…")
    : copied
      ? tr("已复制到剪贴板", "Copied to clipboard")
      : errored
        ? tr("复制失败，请重试", "Copy failed, please retry")
        : defaultLabel;
  const ariaLabel = copying
    ? tr("正在复制 {fileName}", "Copying {fileName}", { fileName })
    : copied
      ? tr("已复制 {fileName}", "Copied {fileName}", { fileName })
      : errored
        ? tr("复制失败，请重试", "Copy failed, please retry")
        : `${defaultLabel} ${fileName}`;

  if (compact) {
    return (
      <Tooltip content={tooltip} placement={tooltipPlacement} renderAnchor={(props) => (
        <Button
          {...props}
          iconOnly
          variant="text"
          className="agent-file-copy-btn"
          data-copied={copied || undefined}
          data-copy-error={errored || undefined}
          aria-label={ariaLabel}
          disabled={copying}
          onClick={onCopy}
        >
          <CopyGlyph copied={copied} />
        </Button>
      )} />
    );
  }

  return (
    <Button
      variant="glass"
      size="small"
      className="agent-file-copy-btn"
      data-copied={copied || undefined}
      data-copy-error={errored || undefined}
      aria-label={ariaLabel}
      disabled={copying}
      onClick={onCopy}
    >
      <CopyGlyph copied={copied} />
      {copying
        ? tr("复制中…", "Copying…")
        : copied
          ? tr("已复制", "Copied")
          : errored
            ? tr("复制失败", "Copy failed")
            : tr("复制", "Copy")}
    </Button>
  );
}

function CopyArtifactFile({
  file,
  compact = false,
  tooltipPlacement = "up",
}: {
  file: AgentArtifactFile;
  compact?: boolean;
  tooltipPlacement?: "up" | "down";
}) {
  const [status, setStatus] = useState<CopyTextStatus>("idle");
  const timerRef = useRef<number | null>(null);
  const kind = detectArtifactPreviewKind(file);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  if (!isTauri()) return null;

  async function handleCopy(event: MouseEvent<HTMLButtonElement>) {
    event.stopPropagation();
    if (status === "copying") return;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setStatus("copying");
    try {
      await invoke("agent_artifact_copy_file", { id: file.id });
      setStatus("copied");
      timerRef.current = window.setTimeout(() => {
        setStatus("idle");
        timerRef.current = null;
      }, 1500);
    } catch {
      setStatus("error");
      timerRef.current = window.setTimeout(() => {
        setStatus("idle");
        timerRef.current = null;
      }, 2000);
    }
  }

  return (
    <CopyFileAction
      fileName={file.name}
      kind={kind}
      compact={compact}
      tooltipPlacement={tooltipPlacement}
      status={status}
      onCopy={(event) => { void handleCopy(event); }}
    />
  );
}

function errorText(error: unknown, fallback: string) {
  const message = typeof error === "string" ? error : error instanceof Error ? error.message : "";
  if (/ENOENT|未找到附件/.test(message)) return tr("找不到这个文件了。", "This file could not be found.");
  return message || fallback;
}

function SaveArtifact({ file, compact = false, tooltipPlacement = "up", onError }: {
  file: AgentArtifactFile;
  compact?: boolean;
  tooltipPlacement?: "up" | "down";
  onError?(message: string): void;
}) {
  const { tr } = useI18n();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  async function save() {
    setError("");
    onError?.("");
    setSaving(true);
    try {
      await invoke("agent_artifact_save", { id: file.id });
    } catch (failure) {
      const msg = errorText(failure, tr("保存失败，请再试一次。", "Failed to save. Please try again."));
      setError(msg);
      onError?.(msg);
    } finally {
      setSaving(false);
    }
  }
  return <>
    {compact ? <Tooltip content={tr("保存文件", "Save file")} placement={tooltipPlacement} renderAnchor={(props) =>
      <Button {...props} iconOnly variant="text" aria-label={tr("保存 {name}", "Save {name}", { name: file.name })}
        onClick={(event) => {
          event.stopPropagation();
          void save();
        }} disabled={saving}>
        <SaveGlyph />
      </Button>} /> : <Button variant="filled" size="small" aria-label={tr("保存文件", "Save file")} onClick={() => void save()} disabled={saving}>
      <SaveGlyph />{tr("保存", "Save")}
    </Button>}
    {!onError && error && <p className="agent-file-save-error keyline-error-text" role="alert">{error}</p>}
  </>;
}

function OpenExternalArtifact({
  file,
  compact = false,
  includeFileActions = true,
}: {
  file: AgentArtifactFile;
  compact?: boolean;
  includeFileActions?: boolean;
}) {
  const { tr } = useI18n();
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState("");
  const desktop = isTauri();
  const canOpen = canOpenArtifactExternally(file.name);

  if (desktop) {
    if (!canOpen && !compact) {
      return <>
        {includeFileActions && (
          <Button
            variant="glass"
            size="small"
            aria-label={showInFileManagerLabel()}
            onClick={() => {
              setError("");
              setOpening(true);
              void invoke("agent_artifact_reveal", { id: file.id })
                .catch((failure) => {
                  setError(errorText(failure, tr("无法在{fm}中显示该文件。", "Unable to reveal this file in {fm}.", { fm: fileManagerName() })));
                })
                .finally(() => setOpening(false));
            }}
            disabled={opening}
          >
            <FolderGlyph />{opening ? tr("打开中…", "Opening…") : shortRevealInFileManagerLabel()}
          </Button>
        )}
        {error && <p className="agent-file-save-error keyline-error-text" role="alert">{error}</p>}
      </>;
    }
    return (
      <FileOpenSplitButton
        fileName={file.name}
        mimeType={file.mimeType}
        size={compact ? "compact" : "default"}
        preferUp={false}
        onOpenDefault={canOpen ? () => invoke<void>("agent_artifact_open", { id: file.id }) : undefined}
        onOpenWithApp={canOpen ? (app: FileOpenApp) => invoke<void>("agent_artifact_open", { id: file.id, appPath: app.id }) : undefined}
        onRevealInFileManager={includeFileActions ? () => invoke<void>("agent_artifact_reveal", { id: file.id }) : undefined}
        onSaveCopy={includeFileActions && compact ? async () => { await invoke("agent_artifact_save", { id: file.id }); } : undefined}
        saveCopyLabel={tr("下载副本", "Download Copy")}
      />
    );
  }

  if (!canOpen) return null;
  async function openExternal() {
    setError("");
    setOpening(true);
    try {
      await invoke("agent_artifact_open", { id: file.id });
    } catch (failure) {
      setError(errorText(failure, tr("无法用系统应用打开该文件。", "Unable to open this file with a system app.")));
    } finally {
      setOpening(false);
    }
  }
  return <>
    {compact ? (
      <Tooltip content={tr("用系统应用打开", "Open with system app")} placement="down" renderAnchor={(props) => (
        <Button {...props} iconOnly variant="text" aria-label={tr("用系统应用打开", "Open with system app")} onClick={() => void openExternal()} disabled={opening}>
          <OpenExternalGlyph />
        </Button>
      )} />
    ) : (
      <Button variant="glass" size="small" aria-label={tr("用系统应用打开", "Open with system app")} onClick={() => void openExternal()} disabled={opening}>
        <OpenExternalGlyph />{opening ? tr("打开中…", "Opening…") : tr("系统打开", "Open in App")}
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

export function workspaceCommandPayload(target: WorkspaceFileTarget) {
  return {
    scope: target.scope,
    agentId: target.agentId ?? null,
    taskId: target.taskId ?? null,
    orgId: target.orgId ?? null,
    projectId: target.projectId ?? null,
    rootKey: target.rootKey ?? null,
    rootPath: target.rootPath ?? null,
    relativePath: target.relativePath,
  };
}

export function WorkspaceFileActions({ target, compact = false }: { target: WorkspaceFileTarget; compact?: boolean }) {
  const { tr } = useI18n();
  const [busy, setBusy] = useState<"reveal" | "open" | "save" | null>(null);
  const [error, setError] = useState("");
  const desktop = isTauri();
  const canOpen = canOpenArtifactExternally(target.name);
  const workspaceHint = useMemo(() => workspaceCommandPayload(target), [
    target.scope,
    target.agentId,
    target.taskId,
    target.orgId,
    target.projectId,
    target.rootKey,
    target.rootPath,
    target.relativePath,
  ]);

  async function revealInFinder() {
    setError("");
    setBusy("reveal");
    try {
      await invoke("agent_workspace_reveal", workspaceHint);
    } catch (failure) {
      setError(errorText(failure, tr("无法在{fm}中显示该文件。", "Unable to reveal this file in {fm}.", { fm: fileManagerName() })));
    } finally {
      setBusy(null);
    }
  }

  async function openExternal(app?: FileOpenApp) {
    setError("");
    setBusy("open");
    try {
      await invoke("agent_workspace_open_file", {
        ...workspaceHint,
        ...(app ? { appPath: app.id } : {}),
      });
    } catch (failure) {
      setError(errorText(failure, tr("无法用系统应用打开该文件。", "Unable to open this file with a system app.")));
    } finally {
      setBusy(null);
    }
  }

  async function saveAs() {
    setError("");
    setBusy("save");
    try {
      await invoke("agent_workspace_save_file", workspaceHint);
    } catch (failure) {
      setError(errorText(failure, tr("另存文件失败。", "Failed to save file as.")));
    } finally {
      setBusy(null);
    }
  }

  if (desktop) {
    if (!canOpen && !compact) {
      return <>
        <Button variant="glass" size="small" aria-label={showInFileManagerLabel()} onClick={() => void revealInFinder()} disabled={busy !== null}>
          <FolderGlyph />{busy === "reveal" ? tr("打开中…", "Opening…") : shortRevealInFileManagerLabel()}
        </Button>
        <Button variant="filled" size="small" aria-label={tr("另存为", "Save As")} onClick={() => void saveAs()} disabled={busy !== null}>
          <SaveGlyph />{busy === "save" ? tr("保存中…", "Saving…") : tr("另存为", "Save As")}
        </Button>
        {error && <p className="agent-file-save-error keyline-error-text" role="alert">{error}</p>}
      </>;
    }
    return <>
      <FileOpenSplitButton
        fileName={target.name}
        mimeType={target.mimeType}
        size={compact ? "compact" : "default"}
        preferUp={false}
        workspaceHint={workspaceHint}
        onOpenDefault={canOpen ? () => invoke<void>("agent_workspace_open_file", workspaceHint) : undefined}
        onOpenWithApp={canOpen ? (app) => invoke<void>("agent_workspace_open_file", { ...workspaceHint, appPath: app.id }) : undefined}
        onRevealInFileManager={() => invoke<void>("agent_workspace_reveal", workspaceHint)}
        onSaveCopy={compact ? async () => { await invoke("agent_workspace_save_file", workspaceHint); } : undefined}
        saveCopyLabel={tr("下载副本", "Download Copy")}
        onError={setError}
      />
      {!compact && (
        <Button variant="filled" size="small" aria-label={tr("另存为", "Save As")} onClick={() => void saveAs()} disabled={busy !== null}>
          <SaveGlyph />{busy === "save" ? tr("保存中…", "Saving…") : tr("另存为", "Save As")}
        </Button>
      )}
      {error && <p className="agent-file-save-error keyline-error-text" role="alert">{error}</p>}
    </>;
  }

  if (compact) {
    return <>
      <Tooltip content={showInFileManagerLabel()} placement="down" renderAnchor={(props) => (
        <Button {...props} iconOnly variant="text" aria-label={showInFileManagerLabel()} onClick={() => void revealInFinder()} disabled={busy !== null}>
          <FolderGlyph />
        </Button>
      )} />
      {canOpen && (
        <Tooltip content={tr("用系统应用打开", "Open with system app")} placement="down" renderAnchor={(props) => (
          <Button {...props} iconOnly variant="text" aria-label={tr("用系统应用打开", "Open with system app")} onClick={() => void openExternal()} disabled={busy !== null}>
            <OpenExternalGlyph />
          </Button>
        )} />
      )}
      <Tooltip content={tr("另存为", "Save As")} placement="down" renderAnchor={(props) => (
        <Button {...props} iconOnly variant="text" aria-label={tr("另存为", "Save As")} onClick={() => void saveAs()} disabled={busy !== null}>
          <SaveGlyph />
        </Button>
      )} />
      {error && <p className="agent-file-save-error keyline-error-text" role="alert">{error}</p>}
    </>;
  }

  return <>
    <Button variant="glass" size="small" aria-label={showInFileManagerLabel()} onClick={() => void revealInFinder()} disabled={busy !== null}>
      <FolderGlyph />{busy === "reveal" ? tr("打开中…", "Opening…") : shortRevealInFileManagerLabel()}
    </Button>
    {canOpen && (
      <Button variant="glass" size="small" aria-label={tr("用系统应用打开", "Open with system app")} onClick={() => void openExternal()} disabled={busy !== null}>
        <OpenExternalGlyph />{busy === "open" ? tr("打开中…", "Opening…") : tr("系统打开", "Open in App")}
      </Button>
    )}
    <Button variant="filled" size="small" aria-label={tr("另存为", "Save As")} onClick={() => void saveAs()} disabled={busy !== null}>
      <SaveGlyph />{busy === "save" ? tr("保存中…", "Saving…") : tr("另存为", "Save As")}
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
  const targetKey = `${sourceKey}\0${streamUrl}`;
  const [prevTargetKey, setPrevTargetKey] = useState(targetKey);
  const [stage, setStage] = useState<"stream" | "blob" | "failed">("stream");
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (prevTargetKey !== targetKey) {
    setPrevTargetKey(targetKey);
    setStage("stream");
    setBlobUrl(null);
    setError(null);
  }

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
          setError(errorText(err, tr("无法加载预览。", "Unable to load preview.")));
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
  const { tr } = useI18n();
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
      aria-label={tr("播放进度", "Playback progress")}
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

interface VideoPlaybackSnapshot {
  currentTime: number;
  playing: boolean;
  muted: boolean;
  volume: number;
  rateIndex: number;
}

function ArtifactVideoLightbox({
  url,
  poster,
  title,
  crossOrigin,
  initialPlayback,
  onClose,
  onError,
}: {
  url: string;
  poster?: string;
  title?: string;
  crossOrigin?: "anonymous";
  initialPlayback: VideoPlaybackSnapshot;
  onClose(snapshot: VideoPlaybackSnapshot): void;
  onError(): void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const snapshotRef = useRef<VideoPlaybackSnapshot>(initialPlayback);
  const closedRef = useRef(false);

  const finishClose = useCallback((snapshot?: VideoPlaybackSnapshot) => {
    if (closedRef.current) return;
    closedRef.current = true;
    const dialog = dialogRef.current;
    if (dialog?.open) {
      try {
        dialog.close();
      } catch {
        // Ignore if already closed
      }
    }
    onClose(snapshot ?? snapshotRef.current);
  }, [onClose]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) {
      try {
        dialog.showModal();
      } catch {
        // Fallback if top-layer showModal is unavailable in test DOMs
        dialog.setAttribute("open", "");
      }
    }
    return () => {
      if (dialog.open) {
        try {
          dialog.close();
        } catch {
          // Ignore teardown close errors
        }
      }
    };
  }, []);

  if (typeof document === "undefined") return null;

  return createPortal(
    <dialog
      ref={dialogRef}
      className="agent-video-lightbox"
      aria-label={title || "Video preview"}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (
          e.key === "Escape"
          && !e.repeat
          && !e.nativeEvent.isComposing
          && e.keyCode !== 229
        ) {
          e.preventDefault();
          finishClose();
        }
      }}
      onCancel={(e) => {
        e.preventDefault();
        e.stopPropagation();
        finishClose();
      }}
      onClick={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget) {
          finishClose();
        }
      }}
    >
      <ArtifactVideoPlayer
        url={url}
        poster={poster}
        title={title}
        autoPlay={false}
        variant="lightbox"
        crossOrigin={crossOrigin}
        initialPlayback={initialPlayback}
        onPlaybackSnapshotChange={(snap) => {
          snapshotRef.current = snap;
        }}
        onCloseLightbox={finishClose}
        onError={onError}
      />
    </dialog>,
    document.body,
  );
}

function ArtifactVideoPlayer({
  url,
  poster,
  title,
  autoPlay = false,
  variant,
  crossOrigin,
  initialPlayback,
  onPlaybackSnapshotChange,
  onCloseLightbox,
  onPreviewFrame,
  onDimensions,
  onError,
}: {
  url: string;
  poster?: string;
  title?: string;
  autoPlay?: boolean;
  variant: "inline" | "modal" | "lightbox";
  crossOrigin?: "anonymous";
  initialPlayback?: VideoPlaybackSnapshot;
  onPlaybackSnapshotChange?(snapshot: VideoPlaybackSnapshot): void;
  onCloseLightbox?(snapshot: VideoPlaybackSnapshot): void;
  onPreviewFrame?(video: HTMLVideoElement): void;
  onDimensions?(dims: MediaDimensions): void;
  onError(): void;
}) {
  const { tr } = useI18n();
  const shellRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const hideTimerRef = useRef<number | null>(null);
  const showingPreviewFrameRef = useRef(false);
  const userInteractedRef = useRef(Boolean(initialPlayback));
  const autoPlayedRef = useRef(false);
  const appliedInitialPlaybackRef = useRef(false);
  const manualPlayStateRef = useRef<"play" | "pause" | null>(null);

  const [playing, setPlaying] = useState(Boolean(initialPlayback?.playing));
  const [currentTime, setCurrentTime] = useState(initialPlayback?.currentTime ?? 0);
  const [duration, setDuration] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [muted, setMuted] = useState(initialPlayback?.muted ?? false);
  const [volume, setVolume] = useState(initialPlayback?.volume ?? 1);
  const [rateIndex, setRateIndex] = useState(initialPlayback?.rateIndex ?? 0);
  const [pointerActive, setPointerActive] = useState(variant === "lightbox");
  const [scrubbing, setScrubbing] = useState(false);
  const [focusedInside, setFocusedInside] = useState(false);
  const [lightboxPlayback, setLightboxPlayback] = useState<VideoPlaybackSnapshot | null>(null);
  const isFullscreen = variant === "lightbox";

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
    userInteractedRef.current = Boolean(initialPlayback);
    autoPlayedRef.current = false;
    appliedInitialPlaybackRef.current = false;
    manualPlayStateRef.current = null;
    setPlaying(Boolean(initialPlayback?.playing));
    setCurrentTime(initialPlayback?.currentTime ?? 0);
    setDuration(0);
    setBufferedEnd(0);
    setMuted(initialPlayback?.muted ?? false);
    setVolume(initialPlayback?.volume ?? 1);
    setRateIndex(initialPlayback?.rateIndex ?? 0);
    setLightboxPlayback(null);
    clearHideTimer();
  }, [url, crossOrigin, clearHideTimer]);

  useLayoutEffect(() => {
    const el = videoRef.current;
    if (!el || !initialPlayback) return;
    el.muted = initialPlayback.muted;
    el.volume = initialPlayback.volume;
    el.playbackRate = PLAYBACK_RATES[initialPlayback.rateIndex] ?? 1;
  }, [initialPlayback, url, crossOrigin]);

  useEffect(() => {
    if (variant === "lightbox") {
      shellRef.current?.focus({ preventScroll: true });
      revealControlsBriefly();
    }
  }, [variant, revealControlsBriefly]);

  useEffect(() => {
    if (!autoPlay || initialPlayback || autoPlayedRef.current) return;
    const el = videoRef.current;
    if (!el) return;
    autoPlayedRef.current = true;
    userInteractedRef.current = true;
    void el.play().catch(() => {});
  }, [autoPlay, initialPlayback, url, crossOrigin]);

  useEffect(() => () => clearHideTimer(), [clearHideTimer]);

  const captureSnapshot = useCallback((): VideoPlaybackSnapshot => {
    const el = videoRef.current;
    return {
      currentTime: showingPreviewFrameRef.current
        ? 0
        : (el && Number.isFinite(el.currentTime) ? el.currentTime : currentTime),
      playing: el ? (!el.paused && !el.ended) : playing,
      muted: el ? el.muted : muted,
      volume: el ? el.volume : volume,
      rateIndex,
    };
  }, [currentTime, playing, muted, volume, rateIndex]);

  useEffect(() => {
    if (variant === "lightbox") {
      onPlaybackSnapshotChange?.(captureSnapshot());
    }
  }, [variant, captureSnapshot, onPlaybackSnapshotChange]);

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
      manualPlayStateRef.current = "play";
      if (el.ended || showingPreviewFrameRef.current) {
        showingPreviewFrameRef.current = false;
        el.currentTime = 0;
        setCurrentTime(0);
      }
      void el.play().catch(() => {});
      revealControlsBriefly();
    } else {
      manualPlayStateRef.current = "pause";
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
    const snapshot = captureSnapshot();
    if (variant === "lightbox") {
      onCloseLightbox?.(snapshot);
      return;
    }
    const el = videoRef.current;
    if (el && !el.paused) {
      el.pause();
    }
    setLightboxPlayback(snapshot);
  }, [captureSnapshot, variant, onCloseLightbox]);

  const handleCloseLightbox = useCallback((snapshot: VideoPlaybackSnapshot) => {
    setLightboxPlayback(null);
    const el = videoRef.current;
    if (!el) return;
    showingPreviewFrameRef.current = false;
    userInteractedRef.current = true;
    el.muted = snapshot.muted;
    el.volume = snapshot.volume;
    el.playbackRate = PLAYBACK_RATES[snapshot.rateIndex] ?? 1;
    setMuted(snapshot.muted);
    setVolume(snapshot.volume);
    setRateIndex(snapshot.rateIndex);
    if (Number.isFinite(snapshot.currentTime)) {
      const clamped = Number.isFinite(el.duration)
        ? Math.min(Math.max(0, snapshot.currentTime), el.duration)
        : Math.max(0, snapshot.currentTime);
      try {
        el.currentTime = clamped;
      } catch {
        // Ignore seek errors if metadata is not yet ready
      }
      setCurrentTime(clamped);
    }
    if (snapshot.playing) {
      void el.play().catch(() => {});
    }
  }, []);

  const expandedControls = variant === "modal" || isFullscreen;

  const handleShellKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!expandedControls) return;
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLButtonElement) return;
    if (e.key === " " || e.key === "k" || e.key === "K") {
      e.preventDefault();
      e.stopPropagation();
      togglePlay();
    } else if (e.key === "m" || e.key === "M") {
      e.preventDefault();
      e.stopPropagation();
      toggleMute();
    } else if (e.key === "f" || e.key === "F") {
      e.preventDefault();
      e.stopPropagation();
      toggleFullscreen();
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      e.stopPropagation();
      seekTo(currentTime + (duration <= 30 ? 2 : 5));
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      e.stopPropagation();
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
      data-fullscreen={isFullscreen || undefined}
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
        key={`${url}:${crossOrigin ?? ""}`}
        ref={videoRef}
        className="agent-video-element"
        crossOrigin={crossOrigin}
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
          if (initialPlayback && !appliedInitialPlaybackRef.current) {
            appliedInitialPlaybackRef.current = true;
            el.muted = initialPlayback.muted;
            el.volume = initialPlayback.volume;
            el.playbackRate = PLAYBACK_RATES[initialPlayback.rateIndex] ?? 1;
            if (initialPlayback.currentTime > 0) {
              const clamped = d > 0 ? Math.min(initialPlayback.currentTime, d) : initialPlayback.currentTime;
              try {
                el.currentTime = clamped;
                setCurrentTime(clamped);
              } catch {
                // Ignore seek error before ready
              }
            }
            if (initialPlayback.playing && manualPlayStateRef.current !== "pause") {
              void el.play().catch(() => {});
            }
            return;
          }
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
        onLoadedData={(e) => {
          syncDimensions(e.currentTarget);
          onPreviewFrame?.(e.currentTarget);
        }}
        onSeeked={(e) => {
          if (e.currentTarget.paused) onPreviewFrame?.(e.currentTarget);
        }}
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
        onPause={(e) => {
          if (e.currentTarget.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) onPreviewFrame?.(e.currentTarget);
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

      {isFullscreen && (
        <div
          className="agent-video-lightbox-bar"
          onClick={(e) => e.stopPropagation()}
        >
          <span className="agent-video-lightbox-title" title={title}>
            {title || ""}
          </span>
          <Tooltip content={tr("退出全屏 (Esc)", "Exit fullscreen (Esc)")} placement="down" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className="agent-video-lightbox-close"
              aria-label={tr("退出全屏", "Exit fullscreen")}
              onClick={toggleFullscreen}
            >
              <CloseGlyph />
            </button>
          )} />
        </div>
      )}

      {!playing && (
        <button
          type="button"
          className="agent-video-center-play"
          aria-label={tr("播放视频", "Play video")}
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
          <Tooltip content={playing ? tr("暂停", "Pause") : tr("播放", "Play")} placement="up" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className="agent-video-ctl-btn"
              aria-label={playing ? tr("暂停", "Pause") : tr("播放", "Play")}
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
            <Tooltip content={tr("切换倍速", "Playback speed")} placement="up" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className="agent-video-rate-btn"
                aria-label={tr("倍速 {rate}x", "Playback speed {rate}x", { rate: playbackRate })}
                onClick={cycleRate}
              >
                {playbackRate}×
              </button>
            )} />
          )}

          <Tooltip content={effectiveMuted ? tr("取消静音", "Unmute") : tr("静音", "Mute")} placement="up" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className="agent-video-ctl-btn"
              aria-label={effectiveMuted ? tr("取消静音", "Unmute") : tr("静音", "Mute")}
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
              aria-label={tr("音量", "Volume")}
              onChange={(e) => setAudioVolume(Number(e.target.value))}
            />
          )}

          <Tooltip content={isFullscreen ? tr("退出全屏 (Esc)", "Exit fullscreen (Esc)") : tr("全屏播放", "Fullscreen")} placement="up" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className="agent-video-ctl-btn"
              aria-label={isFullscreen ? tr("退出全屏", "Exit fullscreen") : tr("全屏播放", "Fullscreen")}
              onClick={toggleFullscreen}
            >
              {isFullscreen ? <FullscreenExitGlyph size={13} /> : <FullscreenGlyph size={13} />}
            </button>
          )} />
        </div>
      </div>

      {variant !== "lightbox" && lightboxPlayback && (
        <ArtifactVideoLightbox
          url={url}
          poster={poster}
          title={title}
          crossOrigin={crossOrigin}
          initialPlayback={lightboxPlayback}
          onClose={handleCloseLightbox}
          onError={onError}
        />
      )}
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
  const { tr } = useI18n();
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
      <Tooltip content={playing ? tr("暂停", "Pause") : tr("播放", "Play")} placement="up" renderAnchor={(props) => (
        <button
          {...props}
          type="button"
          className="agent-audio-play-btn"
          aria-label={playing ? tr("暂停音频", "Pause audio") : tr("播放音频", "Play audio")}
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
      <Tooltip content={muted ? tr("取消静音", "Unmute") : tr("静音", "Mute")} placement="up" renderAnchor={(props) => (
        <button
          {...props}
          type="button"
          className="agent-audio-mute-btn"
          aria-label={muted ? tr("取消静音", "Unmute") : tr("静音", "Mute")}
          onClick={toggleMute}
        >
          <VolumeGlyph muted={muted} size={13} />
        </button>
      )} />
    </div>
  );
}

interface InlineMediaGalleryTileProps {
  widthCss: string;
  height: number;
  fit: MediaGalleryTileFit;
  marginInlineEnd?: string;
}

function InlineMediaArtifactCard({
  artifact,
  kind,
  active = false,
  galleryTile,
  onDimensionsChange,
  onOpenPreview,
}: {
  artifact: AgentArtifactFile;
  kind: "video" | "audio" | "image";
  active?: boolean;
  galleryTile?: InlineMediaGalleryTileProps;
  onDimensionsChange?(artifactId: string, dims: MediaDimensions): void;
  onOpenPreview(artifact: AgentArtifactFile): void;
}) {
  const { tr } = useI18n();
  const posterUrl = useMemo(
    () => (kind === "video" && supportsNativeVideoPoster(artifact.name) ? artifactPosterUrl(artifact) : undefined),
    [artifact.id, artifact.name, kind],
  );
  const [prevArtifactId, setPrevArtifactId] = useState(artifact.id);
  const [playingInline, setPlayingInline] = useState(false);
  const [posterFailed, setPosterFailed] = useState(false);
  const [posterLoaded, setPosterLoaded] = useState(false);
  const [unsampleableSource, setUnsampleableSource] = useState<string>();
  const [footer, setFooter] = useState<{ source: string; tone: MediaFooterTone }>();
  const [pendingLayoutSample, setPendingLayoutSample] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [dimensions, setDimensions] = useState<MediaDimensions | null>(
    () => mediaDimensionsCache.get(artifact.id) ?? null,
  );
  const imageRef = useRef<HTMLImageElement | null>(null);
  const posterImageRef = useRef<HTMLImageElement | null>(null);

  // Reset synchronously during render only when artifact.id actually changes in place,
  // avoiding a passive mount useEffect race that can wipe out a fast cached img.onLoad.
  if (prevArtifactId !== artifact.id) {
    setPrevArtifactId(artifact.id);
    setDimensions(mediaDimensionsCache.get(artifact.id) ?? null);
    setPlayingInline(false);
    setPosterFailed(false);
    setPosterLoaded(false);
    setUnsampleableSource(undefined);
    setFooter(undefined);
    setPendingLayoutSample(false);
    setSaveError("");
  }

  const showPosterCover = kind === "video" && Boolean(posterUrl) && !playingInline && !posterFailed;
  const { url, stage, error, handleMediaError } = useArtifactMediaSource(artifact, !showPosterCover);

  const handleDimensions = useCallback((dims: MediaDimensions) => {
    const saved = rememberMediaDimensions(artifact.id, dims.width, dims.height);
    if (saved) {
      setDimensions((prev) => (prev && prev.width === saved.width && prev.height === saved.height ? prev : saved));
      onDimensionsChange?.(artifact.id, saved);
    }
  }, [artifact.id, onDimensionsChange]);

  const mediaLayout = useMemo(
    () => (!galleryTile && dimensions && (kind === "video" || kind === "image")
      ? computeInlineMediaLayout(dimensions.width, dimensions.height, kind)
      : null),
    [galleryTile, dimensions, kind],
  );

  const visibleSource = showPosterCover ? posterUrl : url;
  const currentFit = galleryTile?.fit ?? mediaLayout?.fit;
  const cachedTone = readCachedMediaFooterTone(visibleSource, currentFit);
  const matchedFooterTone = footer && (footer.source === visibleSource
    || (url && posterLoaded && !posterFailed && footer.source === posterUrl))
    ? footer.tone
    : undefined;
  const footerOverlay = stage !== "failed";
  const overlayTone = footerOverlay ? (matchedFooterTone ?? cachedTone) : undefined;
  const visualActionsClass = `agent-media-bar-actions${footerOverlay ? " keyline-action-capsule" : ""}`;

  function mediaCrossOrigin(source: string): "anonymous" | undefined {
    return source === unsampleableSource ? undefined : "anonymous";
  }

  const layoutSettled = Boolean(galleryTile ? dimensions : mediaLayout);

  const handleVisualLoad = useCallback((element: HTMLImageElement | HTMLVideoElement, source: string) => {
    const dims = element instanceof HTMLImageElement
      ? { width: element.naturalWidth, height: element.naturalHeight }
      : { width: element.videoWidth, height: element.videoHeight };
    if (!dims.width || !dims.height) return;
    handleDimensions(dims);
    const resolvedFit = galleryTile?.fit
      ?? (kind === "video" || kind === "image"
        ? computeInlineMediaLayout(dims.width, dims.height, kind)?.fit
        : undefined);
    const sampled = sampleMediaFooterTone(element, dims, resolvedFit);
    if (!sampled) {
      setPendingLayoutSample(true);
      return;
    }
    setPendingLayoutSample(false);
    const existingCached = readCachedMediaFooterTone(source, resolvedFit);
    if (!sampled.cacheable && existingCached) {
      setFooter((prev) => (prev && prev.source === source && prev.tone === existingCached
        ? prev
        : { source, tone: existingCached }));
      return;
    }
    if (sampled.cacheable && layoutSettled) {
      rememberMediaFooterTone(source, sampled.tone, resolvedFit);
    }
    setFooter((prev) => (prev && prev.source === source && prev.tone === sampled.tone
      ? prev
      : { source, tone: sampled.tone }));
  }, [galleryTile?.fit, handleDimensions, kind, layoutSettled]);

  // Recover dimensions and footer tone when a cached <img> is already complete on mount,
  // after mediaLayout/gallery sizing settles, or once an offscreen content-visibility turn gains layout.
  useLayoutEffect(() => {
    let img: HTMLImageElement | null = null;
    let source: string | undefined;
    let markPosterLoaded = false;

    if (kind === "image" && url && stage !== "failed") {
      img = imageRef.current;
      source = url;
    } else if (kind === "video" && showPosterCover && posterUrl) {
      img = posterImageRef.current;
      source = posterUrl;
      markPosterLoaded = true;
    }

    if (!img || !source || !img.complete || !img.naturalWidth || !img.naturalHeight) return;
    if (markPosterLoaded) setPosterLoaded(true);
    if (img.clientWidth > 0 && img.clientHeight > 0) {
      handleVisualLoad(img, source);
      return;
    }

    // Still record natural dimensions immediately; defer tone sampling until laid out.
    handleDimensions({ width: img.naturalWidth, height: img.naturalHeight });
    if (typeof ResizeObserver === "undefined") return;
    const targetImg = img;
    const targetSource = source;
    const observer = new ResizeObserver(() => {
      if (targetImg.clientWidth > 0 && targetImg.clientHeight > 0) {
        observer.disconnect();
        handleVisualLoad(targetImg, targetSource);
      }
    });
    observer.observe(targetImg);
    return () => observer.disconnect();
  }, [
    kind,
    url,
    stage,
    showPosterCover,
    posterUrl,
    unsampleableSource,
    galleryTile?.height,
    mediaLayout?.fit,
    mediaLayout?.stageWidth,
    mediaLayout?.stageHeight,
    pendingLayoutSample,
    handleDimensions,
    handleVisualLoad,
  ]);

  function handleVisualError(source: string, onError: () => void) {
    // Preserve the normal media request when a webview rejects anonymous CORS mode.
    if (source !== unsampleableSource) setUnsampleableSource(source);
    else onError();
  }

  if (kind === "video") {
    const cardStyle: CSSProperties | undefined = galleryTile
      ? {
          width: galleryTile.widthCss,
          ...(galleryTile.marginInlineEnd ? { marginInlineEnd: galleryTile.marginInlineEnd } : undefined),
        }
      : mediaLayout
        ? { width: `min(100%, ${mediaLayout.cardWidth}px)` }
        : undefined;
    const stageStyle: CSSProperties | undefined = galleryTile
      ? { height: `${galleryTile.height}px` }
      : mediaLayout
        ? mediaLayout.exactFit
          ? { aspectRatio: mediaLayout.aspectRatio, maxHeight: `${mediaLayout.stageHeight}px` }
          : { height: `${mediaLayout.stageHeight}px` }
        : undefined;
    const isSized = Boolean(galleryTile || mediaLayout);
    const showPosterBackdrop = galleryTile
      ? galleryTile.fit === "contain"
      : Boolean(mediaLayout && !mediaLayout.exactFit);

    return (
      <Card
        className="agent-media-card"
        data-media="video"
        data-active={active ? "true" : undefined}
        data-sized={isSized || undefined}
        data-gallery-tile={galleryTile ? "true" : undefined}
        data-gallery-fit={galleryTile?.fit}
        style={cardStyle}
      >
        <div
          className="agent-media-visual"
          data-footer-overlay={footerOverlay ? "true" : undefined}
          data-footer-tone={overlayTone}
        >
          <div className="agent-media-stage" data-sized={isSized || undefined} style={stageStyle}>
            {showPosterCover && posterUrl ? (
              <button
                type="button"
                className="agent-media-poster-stage"
                aria-label={tr("播放视频 {name}", "Play video {name}", { name: artifact.name })}
                onClick={() => setPlayingInline(true)}
              >
                {posterLoaded && showPosterBackdrop && (
                  <img
                    className="agent-media-poster-backdrop"
                    src={posterUrl}
                    alt=""
                    aria-hidden="true"
                  />
                )}
                <img
                  key={`${posterUrl}:${mediaCrossOrigin(posterUrl) ?? ""}`}
                  ref={posterImageRef}
                  className="agent-media-poster-img"
                  data-loaded={posterLoaded || undefined}
                  crossOrigin={mediaCrossOrigin(posterUrl)}
                  src={posterUrl}
                  alt={artifact.name}
                  onLoad={(e) => {
                    setPosterLoaded(true);
                    handleVisualLoad(e.currentTarget, posterUrl);
                  }}
                  onError={() => handleVisualError(posterUrl, () => setPosterFailed(true))}
                />
                <span className="agent-video-center-play" aria-hidden="true">
                  <PlayGlyph size={15} />
                </span>
              </button>
            ) : url && stage !== "failed" ? (
              <ArtifactVideoPlayer
                url={url}
                poster={!posterFailed ? posterUrl : undefined}
                title={artifact.name}
                autoPlay={playingInline}
                variant="inline"
                crossOrigin={mediaCrossOrigin(url)}
                onPreviewFrame={(video) => handleVisualLoad(video, url)}
                onDimensions={handleDimensions}
                onError={() => handleVisualError(url, handleMediaError)}
              />
            ) : stage === "failed" ? (
              <button type="button" className="agent-media-fallback" onClick={() => onOpenPreview(artifact)}>
                <FileMark file={artifact} />
                <span>{error || tr("内嵌播放器暂不支持该编码，点击打开预览或用系统应用播放", "This codec is not supported by the built-in player. Click to preview or play in a system app")}</span>
              </button>
            ) : (
              <div className="agent-media-loading" role="status">{tr("正在加载视频预览…", "Loading video preview…")}</div>
            )}
          </div>
          <div className="agent-media-bar">
            <button type="button" className="agent-media-bar-open" onClick={() => onOpenPreview(artifact)}>
              <FileMark file={artifact} />
              <span className="agent-file-meta">
                <strong title={artifact.name}>{artifact.name}</strong>
                <small title={formatArtifactProvenanceTooltip(artifact.mediaProvenance, tr)}>{formatArtifactDetails(artifact)}</small>
              </span>
            </button>
            <div className={visualActionsClass}>
              <FileOpenMenuTrigger
                fileName={artifact.name}
                mimeType={artifact.mimeType}
                onOpenWithApp={(app) => invoke<void>("agent_artifact_open", { id: artifact.id, appPath: app.id })}
                onRevealInFileManager={() => invoke<void>("agent_artifact_reveal", { id: artifact.id })}
                onSaveCopy={async () => { await invoke("agent_artifact_save", { id: artifact.id }); }}
                onError={setSaveError}
              />
              <CopyArtifactFile file={artifact} compact />
              <SaveArtifact file={artifact} compact onError={setSaveError} />
            </div>
          </div>
        </div>
        {saveError && <p className="agent-file-save-error keyline-error-text" role="alert">{saveError}</p>}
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
              <small title={formatArtifactProvenanceTooltip(artifact.mediaProvenance, tr)}>{formatArtifactDetails(artifact)}</small>
            </span>
          </button>
          <div className="agent-media-bar-actions">
            <Tooltip content={tr("展开预览", "Expand preview")} placement="up" renderAnchor={(props) => (
              <Button {...props} iconOnly variant="text" aria-label={tr("预览 {name}", "Preview {name}", { name: artifact.name })}
                onClick={() => onOpenPreview(artifact)}>
                <ExpandGlyph />
              </Button>
            )} />
            <FileOpenMenuTrigger
              fileName={artifact.name}
              mimeType={artifact.mimeType}
              onOpenWithApp={(app) => invoke<void>("agent_artifact_open", { id: artifact.id, appPath: app.id })}
              onRevealInFileManager={() => invoke<void>("agent_artifact_reveal", { id: artifact.id })}
              onSaveCopy={async () => { await invoke("agent_artifact_save", { id: artifact.id }); }}
              onError={setSaveError}
            />
            <CopyArtifactFile file={artifact} compact />
            <SaveArtifact file={artifact} compact onError={setSaveError} />
          </div>
        </div>
        <div className="agent-audio-inline-wrap">
          {url && stage !== "failed" ? (
            <ArtifactAudioPlayer url={url} onError={handleMediaError} />
          ) : stage === "failed" ? (
            <p className="agent-file-notice">{error || tr("暂无法播放该音频，可点击右侧按钮保存或系统打开。", "Unable to play this audio. Save it or open in a system app using the buttons on the right.")}</p>
          ) : (
            <div className="agent-media-loading-compact" role="status">{tr("正在加载音频…", "Loading audio…")}</div>
          )}
        </div>
        {saveError && <p className="agent-file-save-error keyline-error-text" role="alert">{saveError}</p>}
      </Card>
    );
  }

  // Image inline thumbnail card
  const imageCardStyle: CSSProperties | undefined = galleryTile
    ? {
        width: galleryTile.widthCss,
        ...(galleryTile.marginInlineEnd ? { marginInlineEnd: galleryTile.marginInlineEnd } : undefined),
      }
    : mediaLayout
      ? { width: `min(100%, ${mediaLayout.cardWidth}px)` }
      : undefined;
  const imageStageStyle: CSSProperties | undefined = galleryTile
    ? { height: `${galleryTile.height}px` }
    : mediaLayout
      ? mediaLayout.exactFit
        ? { aspectRatio: mediaLayout.aspectRatio, maxHeight: `${mediaLayout.stageHeight}px` }
        : { height: `${mediaLayout.stageHeight}px` }
      : undefined;
  const imageIsSized = Boolean(galleryTile || mediaLayout);
  const imageFit = galleryTile?.fit ?? mediaLayout?.fit;

  return (
    <Card
      className="agent-media-card"
      data-media="image"
      data-active={active ? "true" : undefined}
      data-sized={imageIsSized || undefined}
      data-gallery-tile={galleryTile ? "true" : undefined}
      data-gallery-fit={galleryTile?.fit}
      data-media-fit={imageFit}
      style={imageCardStyle}
    >
      <div
        className="agent-media-visual"
        data-footer-overlay={footerOverlay ? "true" : undefined}
        data-footer-tone={overlayTone}
      >
        <button
          type="button"
          className="agent-image-inline-stage"
          data-sized={imageIsSized || undefined}
          style={imageStageStyle}
          aria-label={tr("预览图片 {name}", "Preview image {name}", { name: artifact.name })}
          onClick={() => onOpenPreview(artifact)}
        >
          {url && stage !== "failed" ? (
            <img
              key={`${url}:${mediaCrossOrigin(url) ?? ""}`}
              ref={imageRef}
              className="agent-media-image"
              crossOrigin={mediaCrossOrigin(url)}
              src={url}
              alt={artifact.name}
              onLoad={(e) => handleVisualLoad(e.currentTarget, url)}
              onError={() => handleVisualError(url, handleMediaError)}
            />
          ) : stage === "failed" ? (
            <span className="agent-media-fallback-inline">{error || tr("点击查看图片", "Click to view image")}</span>
          ) : (
            <span className="agent-media-loading-compact" role="status">{tr("正在加载图片…", "Loading image…")}</span>
          )}
        </button>
        <div className="agent-media-bar">
          <button type="button" className="agent-media-bar-open" onClick={() => onOpenPreview(artifact)}>
            <span className="agent-file-meta">
              <strong title={artifact.name}>{artifact.name}</strong>
              <small title={formatArtifactProvenanceTooltip(artifact.mediaProvenance, tr)}>{formatArtifactDetails(artifact)}</small>
            </span>
          </button>
          <div className={visualActionsClass}>
            <ArtifactExtensionButton artifact={artifact} />
            <FileOpenMenuTrigger
              fileName={artifact.name}
              mimeType={artifact.mimeType}
              onOpenWithApp={(app) => invoke<void>("agent_artifact_open", { id: artifact.id, appPath: app.id })}
              onRevealInFileManager={() => invoke<void>("agent_artifact_reveal", { id: artifact.id })}
              onSaveCopy={async () => { await invoke("agent_artifact_save", { id: artifact.id }); }}
              onError={setSaveError}
            />
            <CopyArtifactFile file={artifact} compact />
            <SaveArtifact file={artifact} compact onError={setSaveError} />
          </div>
        </div>
      </div>
      {saveError && <p className="agent-file-save-error keyline-error-text" role="alert">{saveError}</p>}
    </Card>
  );
}

function fileKindIconTone(kind: ArtifactPreviewKind): StreamCardIconTone {
  switch (kind) {
    case "docx":
    case "rtf":
    case "legacy-doc":
    case "iwork":
    case "code":
    case "html":
    case "csv":
    case "spreadsheet":
    case "epub":
    case "email":
      return "accent";
    case "pdf":
    case "presentation":
    case "zip":
    case "archive":
      return "warn";
    default:
      return "neutral";
  }
}

function ArtifactExtensionButton({ artifact }: { artifact: AgentArtifactFile }) {
  const { tr, locale } = useI18n();
  const installedTools = useInstalledTools();
  const handoff = useMemo(
    () => findArtifactToolHandoff(artifact, installedTools),
    [artifact.name, artifact.mimeType, installedTools, locale],
  );
  const [opening, setOpening] = useState(false);

  if (!handoff) return null;

  return (
    <Tooltip
      content={tr("在「{label}」中打开", "Open in \"{label}\"", { label: handoff.label })}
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
          {opening ? tr("打开中…", "Opening…") : handoff.label}
        </StreamCardAction>
      )}
    />
  );
}

const MEDIA_GALLERY_GAP = 8;
const MEDIA_GALLERY_FALLBACK_WIDTH = 704;

function AgentMediaGallery({
  items,
  isActive,
  onOpenPreview,
}: {
  items: { artifact: AgentArtifactFile; kind: "image" | "video" }[];
  isActive?: (artifactId: string) => boolean;
  onOpenPreview(artifact: AgentArtifactFile): void;
}) {
  const galleryRef = useRef<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = useState<number>(MEDIA_GALLERY_FALLBACK_WIDTH);
  const [dimsById, setDimsById] = useState<Record<string, MediaDimensions>>(() => {
    const initial: Record<string, MediaDimensions> = {};
    for (const item of items) {
      const cached = mediaDimensionsCache.get(item.artifact.id);
      if (cached) initial[item.artifact.id] = cached;
    }
    return initial;
  });

  useEffect(() => {
    setDimsById((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const item of items) {
        if (!next[item.artifact.id]) {
          const cached = mediaDimensionsCache.get(item.artifact.id);
          if (cached) {
            next[item.artifact.id] = cached;
            changed = true;
          }
        }
      }
      return changed ? next : prev;
    });
  }, [items]);

  useLayoutEffect(() => {
    const el = galleryRef.current;
    if (!el) return;
    const measure = (rawWidth: number) => {
      const floored = Math.floor(rawWidth);
      if (floored > 0) {
        setContainerWidth((prev) => (Math.abs(prev - floored) >= 1 ? floored : prev));
      }
    };
    measure(el.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      measure(entry.contentRect.width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const handleTileDimensions = useCallback((artifactId: string, dims: MediaDimensions) => {
    setDimsById((prev) => {
      const existing = prev[artifactId];
      if (existing && existing.width === dims.width && existing.height === dims.height) {
        return prev;
      }
      return { ...prev, [artifactId]: dims };
    });
  }, []);

  const tilePropsById = useMemo(() => {
    const inputs: MediaGalleryItemInput[] = items.map((item) => {
      const dims = dimsById[item.artifact.id] ?? mediaDimensionsCache.get(item.artifact.id);
      return {
        id: item.artifact.id,
        kind: item.kind,
        width: dims?.width ?? null,
        height: dims?.height ?? null,
      };
    });
    const rows = computeMediaGalleryRows(inputs, containerWidth, { gap: MEDIA_GALLERY_GAP });
    const map = new Map<string, InlineMediaGalleryTileProps>();

    rows.forEach((row, rowIndex) => {
      const count = row.items.length;
      const ratioSum = row.items.reduce((sum, tile) => sum + tile.effectiveRatio, 0);
      const gapTotal = MEDIA_GALLERY_GAP * Math.max(0, count - 1);
      const rowUsedWidth = row.items.reduce((sum, tile) => sum + tile.width, 0) + gapTotal;
      const isLastRow = rowIndex === rows.length - 1;

      row.items.forEach((tile, tileIndex) => {
        let widthCss: string;
        if (row.justified) {
          if (count === 1) {
            widthCss = "calc(100% - 1px)";
          } else {
            const share = Math.floor((tile.effectiveRatio / ratioSum) * 1_000_000) / 1_000_000;
            widthCss = `calc((100% - ${gapTotal + 1}px) * ${share})`;
          }
        } else {
          widthCss = `min(100%, ${tile.width}px)`;
        }

        const marginInlineEnd = (!row.justified && !isLastRow && tileIndex === count - 1)
          ? `${Math.max(0, Math.floor(containerWidth) - rowUsedWidth)}px`
          : undefined;

        map.set(tile.id, {
          widthCss,
          height: row.height,
          fit: tile.fit,
          marginInlineEnd,
        });
      });
    });

    return map;
  }, [items, dimsById, containerWidth]);

  return (
    <div ref={galleryRef} className="agent-media-gallery">
      {items.map((entry) => (
        <InlineMediaArtifactCard
          key={entry.artifact.id}
          artifact={entry.artifact}
          kind={entry.kind}
          active={isActive ? isActive(entry.artifact.id) : false}
          galleryTile={tilePropsById.get(entry.artifact.id)}
          onDimensionsChange={handleTileDimensions}
          onOpenPreview={onOpenPreview}
        />
      ))}
    </div>
  );
}

export function AgentArtifactList<T extends AgentArtifactFile = AgentArtifactFile>({
  artifacts,
  onOpenPreview,
  inlineMedia = true,
  isActive,
}: {
  artifacts: readonly T[];
  onOpenPreview(artifact: NoInfer<T>): void;
  inlineMedia?: boolean;
  isActive?: (artifactId: string) => boolean;
}) {
  const segments = useMemo(
    () => partitionArtifactGallerySegments(artifacts, inlineMedia),
    [artifacts, inlineMedia],
  );
  const handleOpenPreview = useCallback(
    (artifact: AgentArtifactFile) => onOpenPreview(artifact as T),
    [onOpenPreview],
  );

  if (artifacts.length === 0) return null;

  return (
    <div className="agent-artifacts">
      {segments.map((segment) => (
        segment.type === "gallery" ? (
          <AgentMediaGallery
            key={`gallery:${segment.items[0]!.artifact.id}`}
            items={segment.items}
            isActive={isActive}
            onOpenPreview={handleOpenPreview}
          />
        ) : (
          <AgentArtifactCard
            key={segment.artifact.id}
            artifact={segment.artifact}
            inlineMedia={inlineMedia}
            active={isActive ? isActive(segment.artifact.id) : false}
            onOpenPreview={handleOpenPreview}
          />
        )
      ))}
    </div>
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
  const { tr } = useI18n();
  const [saveError, setSaveError] = useState("");
  const kind = detectArtifactPreviewKind(artifact);
  const desktop = isTauri();
  const canOpenExternally = canOpenArtifactExternally(artifact.name);
  if (inlineMedia && (kind === "video" || kind === "audio" || kind === "image")) {
    return <InlineMediaArtifactCard artifact={artifact} kind={kind} active={active} onOpenPreview={onOpenPreview} />;
  }
  return (
    <div className="agent-file-card-row">
      <StreamCard category="resource" tone="neutral" size="compact" active={active} className="agent-file-card">
        <StreamCardHeader
          onPrimaryClick={() => onOpenPreview(artifact)}
          primaryAriaLabel={tr("预览 {name}", "Preview {name}", { name: artifact.name })}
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
              {desktop ? (
                <FileOpenSplitButton
                  fileName={artifact.name}
                  mimeType={artifact.mimeType}
                  onOpenDefault={canOpenExternally ? () => invoke<void>("agent_artifact_open", { id: artifact.id }) : undefined}
                  onOpenWithApp={canOpenExternally ? (app) => invoke<void>("agent_artifact_open", { id: artifact.id, appPath: app.id }) : undefined}
                  onPreviewFallback={() => onOpenPreview(artifact)}
                  onRevealInFileManager={() => invoke<void>("agent_artifact_reveal", { id: artifact.id })}
                  onSaveCopy={async () => { await invoke("agent_artifact_save", { id: artifact.id }); }}
                  saveCopyLabel={tr("下载副本", "Download Copy")}
                  onError={setSaveError}
                />
              ) : (
                <SaveArtifact file={artifact} compact onError={setSaveError} />
              )}
            </>
          )}
        />
        {saveError && <p className="agent-file-save-error keyline-error-text" role="alert">{saveError}</p>}
      </StreamCard>
    </div>
  );
}

type PreviewState =
  | { kind: "image"; url: string }
  | { kind: "video"; url: string }
  | { kind: "audio"; url: string }
  | { kind: "pdf"; url: string }
  | { kind: "rich-doc"; doc: ParsedRichDocument; rawText?: string }
  | { kind: "legacy-html"; html: string }
  | { kind: "spreadsheet"; data: ParsedSpreadsheet }
  | { kind: "presentation"; data: ParsedPresentation }
  | { kind: "epub"; data: ParsedEpub }
  | { kind: "email"; data: ParsedEmail }
  | { kind: "font"; bytes: Uint8Array }
  | { kind: "zip"; bytes: Uint8Array; entries: ZipEntryInfo[] }
  | { kind: "tar"; bytes: Uint8Array; entries: TarEntryInfo[] }
  | { kind: "text"; text: string; truncated: boolean; detectedKind?: ArtifactPreviewKind; renderHtml?: string }
  | { kind: "unsupported"; reason?: "legacy-doc" | "iwork" | "gzip-binary"; message?: string }
  | { kind: "error"; message: string };

interface PreviewProps {
  artifact: AgentArtifactFile;
  compact?: boolean;
  leadingAction?: ReactNode;
  onClose?: () => void;
  onOpenLink(href: string): void;
  onQuoteSelection?: (quote: DraftQuoteLike) => void;
  scrollScopeKey?: string;
  scrollVisible?: boolean;
}

const IMAGE_ZOOM_MIN = 0.1;
const IMAGE_ZOOM_MAX = 8;
const IMAGE_ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4, 6, 8];

function clampImageZoom(value: number, minScale = IMAGE_ZOOM_MIN): number {
  return Math.min(IMAGE_ZOOM_MAX, Math.max(minScale, value));
}

function ArtifactImageViewer({
  url,
  alt,
  onDimensions,
  onError,
}: {
  url: string;
  alt: string;
  onDimensions?: (dims: { width: number; height: number }) => void;
  onError?: () => void;
}) {
  const { tr } = useI18n();
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null);
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  /** `null` means fit-to-viewport mode; a positive number is absolute scale relative to natural pixels (1 = 100%). */
  const [zoom, setZoom] = useState<number | null>(null);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const dragOriginRef = useRef<{ pointerId: number; startX: number; startY: number; panX: number; panY: number } | null>(null);

  useEffect(() => {
    setZoom(null);
    setPan({ x: 0, y: 0 });
    setNaturalSize(null);
    setDragging(false);
    dragOriginRef.current = null;
  }, [url]);

  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const update = () => {
      setStageSize({ width: el.clientWidth, height: el.clientHeight });
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const fitScale = useMemo(() => {
    if (!naturalSize || stageSize.width <= 0 || stageSize.height <= 0) return 1;
    const availW = Math.max(32, stageSize.width - 28);
    const availH = Math.max(32, stageSize.height - 28);
    return Math.min(availW / naturalSize.width, availH / naturalSize.height, 1);
  }, [naturalSize, stageSize.height, stageSize.width]);

  const effectiveScale = zoom ?? fitScale;
  const minZoom = Math.min(IMAGE_ZOOM_MIN, fitScale);
  const isZoomedBeyondFit = zoom !== null && zoom > fitScale + 0.005;
  const zoomPercent = Math.round(effectiveScale * 100);

  const clampPan = useCallback((nextPan: { x: number; y: number }, scale: number) => {
    if (!naturalSize || stageSize.width <= 0 || stageSize.height <= 0) return { x: 0, y: 0 };
    const renderedW = naturalSize.width * scale;
    const renderedH = naturalSize.height * scale;
    const maxX = Math.max(0, (renderedW - stageSize.width) / 2 + 48);
    const maxY = Math.max(0, (renderedH - stageSize.height) / 2 + 48);
    return {
      x: Math.min(maxX, Math.max(-maxX, nextPan.x)),
      y: Math.min(maxY, Math.max(-maxY, nextPan.y)),
    };
  }, [naturalSize, stageSize.height, stageSize.width]);

  const applyZoomAt = useCallback((targetScale: number, anchor?: { clientX: number; clientY: number }) => {
    const nextScale = clampImageZoom(targetScale, minZoom);
    const prevScale = effectiveScale;
    setZoom(nextScale);
    if (!anchor || !stageRef.current || prevScale <= 0) {
      setPan((prev) => clampPan(prev, nextScale));
      return;
    }
    const rect = stageRef.current.getBoundingClientRect();
    const cx = anchor.clientX - (rect.left + rect.width / 2);
    const cy = anchor.clientY - (rect.top + rect.height / 2);
    const ratio = nextScale / prevScale;
    setPan((prev) => clampPan({
      x: cx - (cx - prev.x) * ratio,
      y: cy - (cy - prev.y) * ratio,
    }, nextScale));
  }, [clampPan, effectiveScale, minZoom]);

  const resetFit = useCallback(() => {
    setZoom(null);
    setPan({ x: 0, y: 0 });
  }, []);

  const stepZoom = useCallback((direction: 1 | -1) => {
    const current = effectiveScale;
    if (direction > 0) {
      const next = IMAGE_ZOOM_STEPS.find((s) => s > current + 0.02) ?? Math.min(IMAGE_ZOOM_MAX, current * 1.25);
      applyZoomAt(next);
    } else {
      const prev = [...IMAGE_ZOOM_STEPS].reverse().find((s) => s < current - 0.02) ?? Math.max(minZoom, current / 1.25);
      applyZoomAt(prev);
    }
  }, [applyZoomAt, effectiveScale, minZoom]);

  const toggleFitOrActual = useCallback((anchor?: { clientX: number; clientY: number }) => {
    if (zoom !== null && Math.abs(zoom - fitScale) > 0.02) {
      resetFit();
      return;
    }
    const target = fitScale < 0.95 ? 1 : Math.min(IMAGE_ZOOM_MAX, Math.max(2, fitScale * 2));
    applyZoomAt(target, anchor);
  }, [applyZoomAt, fitScale, resetFit, zoom]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        const factor = Math.exp(-event.deltaY * 0.008);
        applyZoomAt(effectiveScale * factor, { clientX: event.clientX, clientY: event.clientY });
      } else if (isZoomedBeyondFit) {
        event.preventDefault();
        setPan((prev) => clampPan({
          x: prev.x - event.deltaX,
          y: prev.y - event.deltaY,
        }, effectiveScale));
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [applyZoomAt, clampPan, effectiveScale, isZoomedBeyondFit]);

  const handlePointerDown = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !isZoomedBeyondFit) return;
    if ((event.target as HTMLElement | null)?.closest(".agent-image-zoom-bar")) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragOriginRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      panX: pan.x,
      panY: pan.y,
    };
    setDragging(true);
  }, [isZoomedBeyondFit, pan.x, pan.y]);

  const handlePointerMove = useCallback((event: PointerEvent<HTMLDivElement>) => {
    const origin = dragOriginRef.current;
    if (!origin || origin.pointerId !== event.pointerId) return;
    setPan(clampPan({
      x: origin.panX + (event.clientX - origin.startX),
      y: origin.panY + (event.clientY - origin.startY),
    }, effectiveScale));
  }, [clampPan, effectiveScale]);

  const handlePointerEnd = useCallback((event: PointerEvent<HTMLDivElement>) => {
    const origin = dragOriginRef.current;
    if (!origin || origin.pointerId !== event.pointerId) return;
    dragOriginRef.current = null;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }, []);

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      stepZoom(1);
    } else if (event.key === "-" || event.key === "_") {
      event.preventDefault();
      stepZoom(-1);
    } else if (event.key === "0") {
      event.preventDefault();
      resetFit();
    } else if (event.key === "1") {
      event.preventDefault();
      applyZoomAt(1);
    }
  }, [applyZoomAt, resetFit, stepZoom]);

  const imgStyle: CSSProperties | undefined = naturalSize && zoom !== null
    ? {
        width: `${naturalSize.width}px`,
        height: `${naturalSize.height}px`,
        maxWidth: "none",
        maxHeight: "none",
        transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${effectiveScale})`,
      }
    : undefined;

  return (
    <div
      ref={stageRef}
      className="agent-image-stage"
      data-zoomed={isZoomedBeyondFit || undefined}
      data-dragging={dragging || undefined}
      tabIndex={0}
      aria-label={tr("图片预览，支持双指缩放、滚轮平移与双击放大", "Image preview; pinch or Cmd+scroll to zoom, double-click to toggle size")}
      onKeyDown={handleKeyDown}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerEnd}
      onPointerCancel={handlePointerEnd}
      onDoubleClick={(event) => {
        if ((event.target as HTMLElement | null)?.closest(".agent-image-zoom-bar")) return;
        toggleFitOrActual({ clientX: event.clientX, clientY: event.clientY });
      }}
    >
      <img
        key={url}
        src={url}
        alt={alt}
        draggable={false}
        style={imgStyle}
        onLoad={(e) => {
          const el = e.currentTarget;
          if (el.naturalWidth > 0 && el.naturalHeight > 0) {
            const dims = { width: el.naturalWidth, height: el.naturalHeight };
            setNaturalSize(dims);
            onDimensions?.(dims);
          }
        }}
        onError={onError}
      />
      <div className="agent-image-zoom-bar" role="toolbar" aria-label={tr("图片缩放控制", "Image zoom controls")}>
        <button
          type="button"
          className="agent-image-zoom-btn"
          onClick={() => stepZoom(-1)}
          disabled={effectiveScale <= minZoom + 0.005}
          title={tr("缩小 (-)", "Zoom out (-)")}
          aria-label={tr("缩小", "Zoom out")}
        >
          −
        </button>
        <button
          type="button"
          className="agent-image-zoom-pct"
          onClick={() => toggleFitOrActual()}
          title={tr("切换适应窗口 / 原始尺寸", "Toggle fit / actual size")}
        >
          {zoomPercent}%
        </button>
        <button
          type="button"
          className="agent-image-zoom-btn"
          onClick={() => stepZoom(1)}
          disabled={effectiveScale >= IMAGE_ZOOM_MAX - 0.005}
          title={tr("放大 (+)", "Zoom in (+)")}
          aria-label={tr("放大", "Zoom in")}
        >
          +
        </button>
        <span className="agent-image-zoom-sep" aria-hidden="true" />
        <button
          type="button"
          className="agent-image-zoom-text-btn"
          data-active={zoom !== null && Math.abs(zoom - 1) < 0.01 ? "true" : undefined}
          onClick={() => applyZoomAt(1)}
          title={tr("原始像素尺寸 (1)", "Actual size 1:1 (1)")}
        >
          1:1
        </button>
        <button
          type="button"
          className="agent-image-zoom-text-btn"
          data-active={zoom === null ? "true" : undefined}
          onClick={resetFit}
          disabled={zoom === null}
          title={tr("适应窗口 (0)", "Fit to view (0)")}
        >
          {tr("适应", "Fit")}
        </button>
      </div>
    </div>
  );
}

export function AgentArtifactPreview({
  artifact,
  compact = false,
  leadingAction,
  onClose,
  onOpenLink,
  onQuoteSelection,
  scrollScopeKey,
  scrollVisible = true,
}: PreviewProps) {
  return (
    <FilePreviewCore
      key={`artifact:${artifact.id}`}
      cacheKey={`artifact:${artifact.id}`}
      scrollIdentity={`artifact:${artifact.id}`}
      scrollScopeKey={scrollScopeKey}
      scrollVisible={scrollVisible}
      file={artifact}
      compact={compact}
      leadingAction={leadingAction}
      onClose={onClose}
      onQuoteSelection={onQuoteSelection}
      quoteSourceLabel={artifact.name}
      streamUrl={artifactStreamUrl(artifact)}
      posterUrl={supportsNativeVideoPoster(artifact.name) ? artifactPosterUrl(artifact) : undefined}
      loadBlob={(signal) => readAgentArtifactBlob(artifact, signal)}
      loadBytes={(signal) => readAgentArtifactBytes(artifact, signal)}
      readTextSlice={async (length) => invoke<{ base64: string; nextOffset: number | null }>(
        "agent_artifact_read", { id: artifact.id, offset: 0, length },
      )}
      convertLegacyDocHtml={isTauri()
        ? () => invoke<string>("agent_artifact_preview_html", { id: artifact.id })
        : undefined}
      onCopyFile={isTauri()
        ? () => invoke<void>("agent_artifact_copy_file", { id: artifact.id })
        : undefined}
      headerActions={<>
        <OpenExternalArtifact file={artifact} compact={compact} />
        {(!compact || !isTauri()) && <SaveArtifact file={artifact} compact={compact} tooltipPlacement="down" />}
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
  onQuoteSelection,
  scrollScopeKey,
  scrollVisible = true,
}: {
  target: WorkspaceFileTarget;
  compact?: boolean;
  leadingAction?: ReactNode;
  onClose?: () => void;
  onOpenLink(href: string): void;
  onQuoteSelection?: (quote: DraftQuoteLike) => void;
  scrollScopeKey?: string;
  scrollVisible?: boolean;
}) {
  const scrollIdentity = `ws:${target.scope}:${target.agentId ?? ""}:${target.taskId ?? ""}:${target.orgId ?? ""}:${target.projectId ?? ""}:${target.rootKey ?? ""}:${target.rootPath ?? ""}:${target.relativePath}`;
  const key = `${scrollIdentity}:${target.updatedAt ?? 0}`;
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
      scrollIdentity={scrollIdentity}
      scrollScopeKey={scrollScopeKey}
      scrollVisible={scrollVisible}
      file={file}
      compact={compact}
      leadingAction={leadingAction}
      onClose={onClose}
      onQuoteSelection={onQuoteSelection}
      quoteSourceLabel={target.relativePath || target.name}
      subtitlePrefix={!compact && target.relativePath !== target.name ? target.relativePath : undefined}
      streamUrl={streamUrl}
      posterUrl={supportsNativeVideoPoster(target.name) ? workspaceFilePosterUrl(target) : undefined}
      loadBlob={(signal) => readWorkspaceFileBlob(target, signal)}
      loadBytes={(signal) => readWorkspaceFileBytes(target, signal)}
      readTextSlice={(length) => readWorkspaceFileSliceRpc(target, 0, length)}
      convertLegacyDocHtml={isTauri()
        ? () => invoke<string>("agent_workspace_preview_html", workspaceCommandPayload(target))
        : undefined}
      onCopyFile={isTauri()
        ? () => invoke<void>("agent_workspace_copy_file", workspaceCommandPayload(target))
        : undefined}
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

function OpenExternalDraftAttachment({
  contextId,
  id,
  name,
  compact = false,
}: {
  contextId: string;
  id: string;
  name: string;
  compact?: boolean;
}) {
  const { tr } = useI18n();
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState("");
  const desktop = isTauri();
  const canOpen = canOpenArtifactExternally(name);

  if (!canOpen) return null;
  if (desktop) {
    return (
      <FileOpenSplitButton
        fileName={name}
        size={compact ? "compact" : "default"}
        preferUp={false}
        onOpenDefault={() => invoke<void>("agent_draft_attachment_open", { contextId, id })}
        onOpenWithApp={(app) => invoke<void>("agent_draft_attachment_open", { contextId, id, appPath: app.id })}
      />
    );
  }
  async function openExternal() {
    setError("");
    setOpening(true);
    try {
      await invoke("agent_draft_attachment_open", { contextId, id });
    } catch (failure) {
      setError(errorText(failure, tr("无法用系统应用打开该文件。", "Unable to open this file with a system app.")));
    } finally {
      setOpening(false);
    }
  }
  return <>
    {compact ? (
      <Tooltip content={tr("用系统应用打开", "Open with system app")} placement="down" renderAnchor={(props) => (
        <Button {...props} iconOnly variant="text" aria-label={tr("用系统应用打开", "Open with system app")} onClick={() => void openExternal()} disabled={opening}>
          <OpenExternalGlyph />
        </Button>
      )} />
    ) : (
      <Button variant="glass" size="small" aria-label={tr("用系统应用打开", "Open with system app")} onClick={() => void openExternal()} disabled={opening}>
        <OpenExternalGlyph />{opening ? tr("打开中…", "Opening…") : tr("系统打开", "Open in App")}
      </Button>
    )}
    {error && <p className="agent-file-save-error keyline-error-text" role="alert">{error}</p>}
  </>;
}

export function DraftAttachmentPreview({
  target,
  compact = false,
  leadingAction,
  headerActions,
  onClose,
  onOpenLink,
}: {
  target: DraftAttachmentTarget;
  compact?: boolean;
  leadingAction?: ReactNode;
  headerActions?: ReactNode;
  onClose?: () => void;
  onOpenLink?: (href: string) => void;
}) {
  const { tr } = useI18n();
  const nativeId = target.nativeId || target.id;
  const hasContextGrant = Boolean(target.contextId && nativeId && isTauri());
  const hasArtifactRef = Boolean(target.artifactId && isTauri());
  const effectiveMime = useMemo(
    () => inferPreviewMimeType({ name: target.name, mimeType: target.type || target.file?.type || "" }),
    [target.name, target.type, target.file],
  );
  const effectiveSize = target.size
    ?? target.file?.size
    ?? (target.base64 ? Math.floor((target.base64.length * 3) / 4) : 0);
  const key = `draft:${target.id}:${target.contextId ?? ""}:${target.artifactId ?? ""}:${nativeId}:${target.name}:${effectiveSize}`;
  const file = useMemo<AgentArtifactFile>(() => ({
    id: key,
    name: target.name,
    mimeType: effectiveMime,
    size: effectiveSize,
  }), [effectiveMime, effectiveSize, key, target.name]);
  const kind = detectArtifactPreviewKind(file);
  const isStreamMediaKind = kind === "image" || kind === "video" || kind === "audio" || kind === "pdf";

  const [localObjectUrl, setLocalObjectUrl] = useState("");
  useEffect(() => {
    if (!isStreamMediaKind) {
      setLocalObjectUrl("");
      return;
    }
    if (target.file) {
      const typedBlob = target.file.type === effectiveMime
        ? target.file
        : new Blob([target.file], { type: effectiveMime });
      const created = URL.createObjectURL(typedBlob);
      setLocalObjectUrl(created);
      return () => {
        URL.revokeObjectURL(created);
      };
    }
    if (!target.previewUrl && target.base64) {
      try {
        const bytes = base64ToBytes(target.base64);
        const created = URL.createObjectURL(new Blob([bytes.slice().buffer], { type: effectiveMime }));
        setLocalObjectUrl(created);
        return () => {
          URL.revokeObjectURL(created);
        };
      } catch {
        setLocalObjectUrl("");
        return;
      }
    }
    setLocalObjectUrl("");
  }, [effectiveMime, isStreamMediaKind, target.base64, target.file, target.previewUrl]);

  const streamUrl = useMemo(() => {
    if (target.file) return localObjectUrl;
    if (target.previewUrl && kind === "image") return target.previewUrl;
    if (localObjectUrl) return localObjectUrl;
    if (hasArtifactRef) {
      return artifactStreamUrl({
        id: target.artifactId!,
        name: target.name,
      });
    }
    if (hasContextGrant) {
      return draftAttachmentStreamUrl({
        contextId: target.contextId!,
        id: nativeId,
        name: target.name,
      });
    }
    return "";
  }, [hasArtifactRef, hasContextGrant, kind, localObjectUrl, nativeId, target.artifactId, target.contextId, target.file, target.name, target.previewUrl]);

  const loadBlob = useCallback(async (signal: AbortSignal): Promise<Blob> => {
    if (target.file) {
      return target.file.type === effectiveMime
        ? target.file
        : new Blob([target.file], { type: effectiveMime });
    }
    if (target.base64) {
      const bytes = base64ToBytes(target.base64);
      return new Blob([bytes.slice().buffer], { type: effectiveMime });
    }
    if (hasArtifactRef) {
      return readAgentArtifactBlob({
        id: target.artifactId!,
        name: target.name,
        mimeType: effectiveMime,
        size: effectiveSize,
      }, signal);
    }
    if (hasContextGrant) {
      return readDraftAttachmentBlob({
        contextId: target.contextId!,
        id: nativeId,
        name: target.name,
        mimeType: effectiveMime,
        size: effectiveSize,
      }, signal);
    }
    throw new Error(tr("找不到该待发送附件内容。", "Could not find the pending attachment content."));
  }, [effectiveMime, effectiveSize, hasArtifactRef, hasContextGrant, nativeId, target.artifactId, target.base64, target.contextId, target.file, target.name, tr]);

  const loadBytes = useCallback(async (signal: AbortSignal): Promise<Uint8Array> => {
    if (target.file) {
      if (target.file.size > MAX_IN_MEMORY_PREVIEW_BYTES) {
        throw new Error(tr("文件超出 64 MiB 浏览器内存展开上限。", "File exceeds the 64 MiB in-memory browser preview limit."));
      }
      signal.throwIfAborted();
      const buf = await target.file.arrayBuffer();
      signal.throwIfAborted();
      return new Uint8Array(buf);
    }
    if (target.base64) {
      return base64ToBytes(target.base64);
    }
    if (hasArtifactRef) {
      return readAgentArtifactBytes({
        id: target.artifactId!,
        name: target.name,
        mimeType: effectiveMime,
        size: effectiveSize,
      }, signal);
    }
    if (hasContextGrant) {
      return readDraftAttachmentBytes({
        contextId: target.contextId!,
        id: nativeId,
        name: target.name,
        mimeType: effectiveMime,
        size: effectiveSize,
      }, signal);
    }
    if (target.textExcerpt !== undefined) {
      return new TextEncoder().encode(target.textExcerpt);
    }
    throw new Error(tr("找不到该待发送附件内容。", "Could not find the pending attachment content."));
  }, [effectiveMime, effectiveSize, hasArtifactRef, hasContextGrant, nativeId, target.artifactId, target.base64, target.contextId, target.file, target.name, target.textExcerpt, tr]);

  const readTextSlice = useCallback(async (length: number): Promise<{ base64: string; nextOffset: number | null }> => {
    if (target.file) {
      const slice = target.file.slice(0, length);
      const buf = await slice.arrayBuffer();
      return {
        base64: bytesToBase64(new Uint8Array(buf)),
        nextOffset: length < target.file.size ? length : null,
      };
    }
    if (target.base64) {
      const all = base64ToBytes(target.base64);
      const slice = all.length > length ? all.subarray(0, length) : all;
      return {
        base64: bytesToBase64(slice),
        nextOffset: all.length > length ? length : null,
      };
    }
    if (hasArtifactRef) {
      const res = await invoke<{ base64: string; nextOffset: number | null }>("agent_artifact_read", {
        id: target.artifactId!,
        offset: 0,
        length,
      });
      return { base64: res.base64, nextOffset: res.nextOffset };
    }
    if (hasContextGrant) {
      const res = await readDraftAttachmentSliceRpc(
        { contextId: target.contextId!, id: nativeId },
        0,
        length,
      );
      return { base64: res.base64, nextOffset: res.nextOffset };
    }
    if (target.textExcerpt !== undefined) {
      const bytes = new TextEncoder().encode(target.textExcerpt);
      return {
        base64: bytesToBase64(bytes),
        nextOffset: target.truncated ? bytes.byteLength : null,
      };
    }
    throw new Error(tr("找不到该待发送附件内容。", "Could not find the pending attachment content."));
  }, [hasArtifactRef, hasContextGrant, nativeId, target.artifactId, target.base64, target.contextId, target.file, target.textExcerpt, target.truncated, tr]);

  const combinedHeaderActions = (
    <>
      {headerActions}
      {hasContextGrant && (
        <OpenExternalDraftAttachment
          contextId={target.contextId!}
          id={nativeId}
          name={target.name}
          compact={compact}
        />
      )}
    </>
  );

  return (
    <FilePreviewCore
      key={key}
      cacheKey={key}
      file={file}
      compact={compact}
      leadingAction={leadingAction}
      onClose={onClose}
      streamUrl={streamUrl}
      loadBlob={loadBlob}
      loadBytes={loadBytes}
      readTextSlice={readTextSlice}
      onCopyFile={hasArtifactRef
        ? () => invoke<void>("agent_artifact_copy_file", { id: target.artifactId! })
        : hasContextGrant
          ? () => invoke<void>("agent_draft_attachment_copy", { contextId: target.contextId!, id: nativeId })
          : undefined}
      headerActions={combinedHeaderActions}
      onOpenLink={onOpenLink ?? (() => {})}
    />
  );
}

export function DraftAttachmentPreviewModal({
  attachments,
  activeId,
  onSelectId,
  onClose,
  onOpenLink,
}: {
  attachments: readonly DraftAttachmentTarget[];
  activeId: string | null;
  onSelectId?: (id: string) => void;
  onClose: () => void;
  onOpenLink?: (href: string) => void;
}) {
  const { tr } = useI18n();
  const backdropDownRef = useRef(false);
  const activeIdx = activeId ? attachments.findIndex((item) => item.id === activeId) : -1;
  const active = activeIdx >= 0 ? attachments[activeIdx] : null;
  const count = attachments.length;

  useEffect(() => {
    if (activeId && !active) {
      onClose();
    }
  }, [active, activeId, onClose]);

  if (!active || typeof document === "undefined") return null;

  const canStep = count > 1 && Boolean(onSelectId);
  const step = (delta: -1 | 1) => {
    if (!canStep || !onSelectId) return;
    const nextIdx = (activeIdx + delta + count) % count;
    const nextItem = attachments[nextIdx];
    if (nextItem) onSelectId(nextItem.id);
  };

  return createPortal(
    <Modal
      open
      className="agent-form-modal agent-preview-modal"
      title={active.name}
      onCancel={onClose}
      onPointerDown={(event) => {
        event.stopPropagation();
        backdropDownRef.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        event.stopPropagation();
        const clickedBackdrop = backdropDownRef.current && event.target === event.currentTarget;
        backdropDownRef.current = false;
        if (clickedBackdrop) {
          onClose();
        }
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (!canStep) return;
        const target = event.target as HTMLElement | null;
        if (
          target
          && (target.tagName === "INPUT"
            || target.tagName === "TEXTAREA"
            || target.getAttribute("role") === "slider")
        ) {
          return;
        }
        if (event.key === "ArrowLeft") {
          event.preventDefault();
          step(-1);
        } else if (event.key === "ArrowRight") {
          event.preventDefault();
          step(1);
        }
      }}
    >
      <DraftAttachmentPreview
        target={active}
        onClose={onClose}
        onOpenLink={onOpenLink}
        headerActions={canStep ? (
          <div className="agent-file-pager" role="group" aria-label={tr("切换预览附件", "Switch attachment preview")}>
            <Tooltip content={tr("上一个附件 (←)", "Previous attachment (←)")} placement="down" renderAnchor={(props) => (
              <Button
                {...props}
                iconOnly
                variant="text"
                size="small"
                aria-label={tr("上一个附件", "Previous attachment")}
                onClick={() => step(-1)}
              >
                <svg aria-hidden="true" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M9.8 3.5 5.3 8l4.5 4.5" />
                </svg>
              </Button>
            )} />
            <span className="agent-file-pager-count" aria-live="polite">
              {activeIdx + 1} / {count}
            </span>
            <Tooltip content={tr("下一个附件 (→)", "Next attachment (→)")} placement="down" renderAnchor={(props) => (
              <Button
                {...props}
                iconOnly
                variant="text"
                size="small"
                aria-label={tr("下一个附件", "Next attachment")}
                onClick={() => step(1)}
              >
                <svg aria-hidden="true" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M6.2 3.5 10.7 8l-4.5 4.5" />
                </svg>
              </Button>
            )} />
          </div>
        ) : undefined}
      />
    </Modal>,
    document.body,
  );
}

function FilePreviewCore({
  cacheKey,
  scrollIdentity,
  scrollScopeKey,
  scrollVisible = true,
  file,
  compact = false,
  leadingAction,
  onClose,
  onQuoteSelection,
  quoteSourceLabel,
  subtitlePrefix,
  streamUrl,
  posterUrl,
  loadBlob,
  loadBytes,
  readTextSlice,
  convertLegacyDocHtml,
  onCopyFile,
  headerActions,
  onOpenLink,
}: {
  cacheKey: string;
  scrollIdentity?: string;
  scrollScopeKey?: string;
  scrollVisible?: boolean;
  file: AgentArtifactFile;
  compact?: boolean;
  leadingAction?: ReactNode;
  onClose?: () => void;
  onQuoteSelection?: (quote: DraftQuoteLike) => void;
  quoteSourceLabel?: string;
  subtitlePrefix?: string;
  streamUrl: string;
  posterUrl?: string;
  loadBlob: (signal: AbortSignal) => Promise<Blob>;
  loadBytes: (signal: AbortSignal) => Promise<Uint8Array>;
  readTextSlice: (length: number) => Promise<{ base64: string; nextOffset: number | null }>;
  convertLegacyDocHtml?: () => Promise<string>;
  onCopyFile?: () => Promise<void>;
  headerActions: ReactNode;
  onOpenLink(href: string): void;
}) {
  const { tr } = useI18n();
  const fileViewScopeKey = scrollScopeKey ? `${scrollScopeKey}::${scrollIdentity ?? cacheKey}` : null;
  const [preview, setPreview] = useState<PreviewState>();
  const [retry, setRetry] = useState(0);
  const [htmlViewMode, setHtmlViewMode] = useState<"render" | "source">(() => (
    (fileViewScopeKey ? getFileViewerSubState(fileViewScopeKey)?.htmlViewMode : undefined) ?? "render"
  ));
  const [csvViewMode, setCsvViewMode] = useState<"table" | "raw">(() => (
    (fileViewScopeKey ? getFileViewerSubState(fileViewScopeKey)?.csvViewMode : undefined) ?? "table"
  ));
  const [jsonViewMode, setJsonViewMode] = useState<"formatted" | "raw">(() => (
    (fileViewScopeKey ? getFileViewerSubState(fileViewScopeKey)?.jsonViewMode : undefined) ?? "formatted"
  ));
  const [diffViewMode, setDiffViewMode] = useState<"diff" | "raw">(() => (
    (fileViewScopeKey ? getFileViewerSubState(fileViewScopeKey)?.diffViewMode : undefined) ?? "diff"
  ));
  const [rtfViewMode, setRtfViewMode] = useState<"render" | "raw">(() => (
    (fileViewScopeKey ? getFileViewerSubState(fileViewScopeKey)?.rtfViewMode : undefined) ?? "render"
  ));
  const [showDocRevisions, setShowDocRevisions] = useState<boolean>(() => (
    Boolean(fileViewScopeKey && getFileViewerSubState(fileViewScopeKey)?.showDocRevisions)
  ));
  const [copyStatus, setCopyStatus] = useState<CopyTextStatus>("idle");
  const [copiedPartial, setCopiedPartial] = useState(false);
  const { name, mimeType, size } = file;
  const kind = detectArtifactPreviewKind(file);
  const ext = fileExtension(name);
  const isStreamMediaKind = kind === "image" || kind === "video" || kind === "audio" || kind === "pdf";
  const [mediaDimensions, setMediaDimensions] = useState<MediaDimensions | null>(
    () => mediaDimensionsCache.get(cacheKey) ?? null,
  );
  const loadBytesRef = useRef(loadBytes);
  loadBytesRef.current = loadBytes;
  const readTextSliceRef = useRef(readTextSlice);
  readTextSliceRef.current = readTextSlice;
  const convertLegacyDocHtmlRef = useRef(convertLegacyDocHtml);
  convertLegacyDocHtmlRef.current = convertLegacyDocHtml;
  const copyAbortRef = useRef<AbortController | null>(null);
  const copyResetTimerRef = useRef<number | null>(null);

  const resetCopyFeedback = useCallback(() => {
    copyAbortRef.current?.abort();
    copyAbortRef.current = null;
    if (copyResetTimerRef.current !== null) {
      window.clearTimeout(copyResetTimerRef.current);
      copyResetTimerRef.current = null;
    }
    setCopyStatus("idle");
    setCopiedPartial(false);
  }, []);

  useEffect(() => {
    setMediaDimensions(mediaDimensionsCache.get(cacheKey) ?? null);
    const saved = fileViewScopeKey ? getFileViewerSubState(fileViewScopeKey) : null;
    setHtmlViewMode(saved?.htmlViewMode ?? "render");
    setCsvViewMode(saved?.csvViewMode ?? "table");
    setShowDocRevisions(Boolean(saved?.showDocRevisions));
    setRtfViewMode(saved?.rtfViewMode ?? "render");
    setJsonViewMode(saved?.jsonViewMode ?? "formatted");
    setDiffViewMode(saved?.diffViewMode ?? "diff");
    resetCopyFeedback();
  }, [cacheKey, fileViewScopeKey, resetCopyFeedback]);

  const selectHtmlViewMode = useCallback((next: "render" | "source") => {
    setHtmlViewMode(next);
    if (fileViewScopeKey) {
      patchFileViewerSubState(fileViewScopeKey, { htmlViewMode: next !== "render" ? next : undefined });
    }
  }, [fileViewScopeKey]);

  const selectCsvViewMode = useCallback((next: "table" | "raw") => {
    setCsvViewMode(next);
    if (fileViewScopeKey) {
      patchFileViewerSubState(fileViewScopeKey, { csvViewMode: next !== "table" ? next : undefined });
    }
  }, [fileViewScopeKey]);

  const selectJsonViewMode = useCallback((next: "formatted" | "raw") => {
    setJsonViewMode(next);
    if (fileViewScopeKey) {
      patchFileViewerSubState(fileViewScopeKey, { jsonViewMode: next !== "formatted" ? next : undefined });
    }
  }, [fileViewScopeKey]);

  const selectDiffViewMode = useCallback((next: "diff" | "raw") => {
    setDiffViewMode(next);
    if (fileViewScopeKey) {
      patchFileViewerSubState(fileViewScopeKey, { diffViewMode: next !== "diff" ? next : undefined });
    }
  }, [fileViewScopeKey]);

  const selectRtfViewMode = useCallback((next: "render" | "raw") => {
    setRtfViewMode(next);
    if (fileViewScopeKey) {
      patchFileViewerSubState(fileViewScopeKey, { rtfViewMode: next !== "render" ? next : undefined });
    }
  }, [fileViewScopeKey]);

  const selectShowDocRevisions = useCallback((next: boolean) => {
    setShowDocRevisions(next);
    if (fileViewScopeKey) {
      patchFileViewerSubState(fileViewScopeKey, { showDocRevisions: next ? true : undefined });
    }
  }, [fileViewScopeKey]);

  useEffect(() => () => {
    copyAbortRef.current?.abort();
    if (copyResetTimerRef.current !== null) {
      window.clearTimeout(copyResetTimerRef.current);
    }
  }, []);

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
    if (isStreamMediaKind) return;
    const controller = new AbortController();
    let createdBlobUrl: string | undefined;

    async function read() {
      setPreview(undefined);
      try {
        if (kind === "unsupported") {
          if (!canSniffAsPlainText(name) || (size > 0 && size > TEXT_PREVIEW_BYTES)) {
            setPreview({ kind: "unsupported" });
            return;
          }
          const { base64, nextOffset } = await readTextSliceRef.current(previewBytes);
          if (controller.signal.aborted) return;
          const bytes = Uint8Array.from(atob(base64), (ch) => ch.charCodeAt(0));
          if (!isLikelyUtf8Text(bytes)) {
            setPreview({ kind: "unsupported" });
            return;
          }
          const truncated = nextOffset != null;
          const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes, { stream: truncated });
          setPreview({ kind: "text", text, truncated, detectedKind: "text" });
          return;
        }

        if (kind === "docx") {
          const bytes = await loadBytesRef.current(controller.signal);
          if (controller.signal.aborted) return;
          const doc = ext === "odt" ? await parseOdtBytes(bytes) : await parseDocxBytes(bytes);
          if (!controller.signal.aborted) setPreview({ kind: "rich-doc", doc });
          return;
        }

        if (kind === "rtf") {
          const bytes = await loadBytesRef.current(controller.signal);
          if (controller.signal.aborted) return;
          const doc = parseRtfBytes(bytes);
          const rawSlice = bytes.byteLength > TEXT_PREVIEW_BYTES ? bytes.subarray(0, TEXT_PREVIEW_BYTES) : bytes;
          const rawText = new TextDecoder("utf-8", { fatal: false }).decode(rawSlice);
          setPreview({ kind: "rich-doc", doc, rawText });
          return;
        }

        if (kind === "legacy-doc") {
          if (ext === "webarchive") {
            if (convertLegacyDocHtmlRef.current) {
              const html = await convertLegacyDocHtmlRef.current();
              if (!controller.signal.aborted) setPreview({ kind: "legacy-html", html });
              return;
            }
            setPreview({ kind: "unsupported" });
            return;
          }
          const bytes = await loadBytesRef.current(controller.signal);
          if (controller.signal.aborted) return;
          const sniffed = sniffLegacyDocFormat(bytes);
          if (sniffed === "docx") {
            const doc = await parseDocxBytes(bytes);
            if (!controller.signal.aborted) setPreview({ kind: "rich-doc", doc });
            return;
          }
          if (sniffed === "rtf") {
            const doc = parseRtfBytes(bytes);
            const rawSlice = bytes.byteLength > TEXT_PREVIEW_BYTES ? bytes.subarray(0, TEXT_PREVIEW_BYTES) : bytes;
            setPreview({ kind: "rich-doc", doc, rawText: new TextDecoder("utf-8", { fatal: false }).decode(rawSlice) });
            return;
          }
          if (sniffed === "html") {
            const html = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
            setPreview({ kind: "legacy-html", html });
            return;
          }
          if (sniffed === "text") {
            const truncated = bytes.byteLength > TEXT_PREVIEW_BYTES;
            const slice = truncated ? bytes.subarray(0, TEXT_PREVIEW_BYTES) : bytes;
            setPreview({ kind: "text", text: new TextDecoder("utf-8", { fatal: false }).decode(slice), truncated, detectedKind: "text" });
            return;
          }
          if (convertLegacyDocHtmlRef.current) {
            try {
              const html = await convertLegacyDocHtmlRef.current();
              if (!controller.signal.aborted && html.trim()) {
                setPreview({ kind: "legacy-html", html });
                return;
              }
            } catch {
              // Fall through to graceful unsupported state below
            }
          }
          if (!controller.signal.aborted) {
            setPreview({
              kind: "unsupported",
              reason: "legacy-doc",
            });
          }
          return;
        }

        if (kind === "spreadsheet") {
          const bytes = await loadBytesRef.current(controller.signal);
          if (controller.signal.aborted) return;
          const data = ext === "ods" ? await parseOdsBytes(bytes) : await parseXlsxBytes(bytes);
          if (!controller.signal.aborted) setPreview({ kind: "spreadsheet", data });
          return;
        }

        if (kind === "presentation") {
          const bytes = await loadBytesRef.current(controller.signal);
          if (controller.signal.aborted) return;
          const data = ext === "odp" ? await parseOdpBytes(bytes) : await parsePptxBytes(bytes);
          if (!controller.signal.aborted) setPreview({ kind: "presentation", data });
          return;
        }

        if (kind === "iwork") {
          const bytes = await loadBytesRef.current(controller.signal);
          if (controller.signal.aborted) return;
          const parsed = await parseIworkBytes(bytes);
          if (controller.signal.aborted) return;
          if (parsed.kind === "pdf") {
            createdBlobUrl = URL.createObjectURL(new Blob([parsed.bytes.slice().buffer], { type: "application/pdf" }));
            setPreview({ kind: "pdf", url: createdBlobUrl });
          } else if (parsed.kind === "image") {
            createdBlobUrl = URL.createObjectURL(new Blob([parsed.bytes.slice().buffer], { type: parsed.mimeType }));
            setPreview({ kind: "image", url: createdBlobUrl });
          } else {
            setPreview({
              kind: "unsupported",
              reason: "iwork",
            });
          }
          return;
        }

        if (kind === "epub") {
          const bytes = await loadBytesRef.current(controller.signal);
          if (controller.signal.aborted) return;
          const data = await parseEpubBytes(bytes);
          if (!controller.signal.aborted) setPreview({ kind: "epub", data });
          return;
        }

        if (kind === "email") {
          const bytes = await loadBytesRef.current(controller.signal);
          if (controller.signal.aborted) return;
          setPreview({ kind: "email", data: parseEmlBytes(bytes) });
          return;
        }

        if (kind === "font") {
          const bytes = await loadBytesRef.current(controller.signal);
          if (controller.signal.aborted) return;
          setPreview({ kind: "font", bytes });
          return;
        }

        if (kind === "zip") {
          const bytes = await loadBytesRef.current(controller.signal);
          if (controller.signal.aborted) return;
          setPreview({ kind: "zip", bytes, entries: parseZipDirectory(bytes) });
          return;
        }

        if (kind === "archive") {
          const bytes = await loadBytesRef.current(controller.signal);
          if (controller.signal.aborted) return;
          const lowerName = name.toLowerCase();
          if (lowerName.endsWith(".tar")) {
            setPreview({ kind: "tar", bytes, entries: parseTarArchive(bytes) });
            return;
          }
          const decompressed = await gunzipBytes(bytes);
          if (controller.signal.aborted) return;
          if (lowerName.endsWith(".tar.gz") || lowerName.endsWith(".tgz")) {
            setPreview({ kind: "tar", bytes: decompressed, entries: parseTarArchive(decompressed) });
            return;
          }
          // Standalone .gz file (e.g. server.log.gz, dump.json.gz)
          const innerName = name.replace(/\.gz$/i, "");
          const innerKind = detectArtifactPreviewKind({ name: innerName, mimeType: "" });
          if (innerKind === "csv" || innerKind === "html" || innerKind === "markdown" || innerKind === "code" || innerKind === "text" || isLikelyUtf8Text(decompressed)) {
            const truncated = decompressed.byteLength > TEXT_PREVIEW_BYTES;
            const slice = truncated ? decompressed.subarray(0, TEXT_PREVIEW_BYTES) : decompressed;
            const text = new TextDecoder("utf-8", { fatal: false }).decode(slice);
            const renderHtml = innerKind === "html" && truncated && decompressed.byteLength <= HTML_PREVIEW_MAX_BYTES
              ? new TextDecoder("utf-8", { fatal: false }).decode(decompressed)
              : undefined;
            setPreview({ kind: "text", text, truncated, detectedKind: innerKind === "unsupported" ? "text" : innerKind, renderHtml });
            return;
          }
          setPreview({ kind: "unsupported", reason: "gzip-binary" });
          return;
        }

        if (kind === "html" && (size === 0 || size <= HTML_PREVIEW_MAX_BYTES)) {
          const bytes = await loadBytesRef.current(controller.signal);
          if (controller.signal.aborted) return;
          const truncated = bytes.byteLength > TEXT_PREVIEW_BYTES;
          const slice = truncated ? bytes.subarray(0, TEXT_PREVIEW_BYTES) : bytes;
          const text = new TextDecoder("utf-8", { fatal: false }).decode(slice, { stream: truncated });
          const renderHtml = truncated && bytes.byteLength <= HTML_PREVIEW_MAX_BYTES
            ? new TextDecoder("utf-8", { fatal: false }).decode(bytes)
            : undefined;
          setPreview({ kind: "text", text, truncated, renderHtml });
          return;
        }

        const { base64, nextOffset } = await readTextSliceRef.current(previewBytes);
        if (controller.signal.aborted) return;
        const bytes = Uint8Array.from(atob(base64), (ch) => ch.charCodeAt(0));
        const truncated = nextOffset != null;
        const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes, { stream: truncated });
        setPreview({ kind: "text", text, truncated });
      } catch (error) {
        if (!controller.signal.aborted) {
          setPreview({ kind: "error", message: errorText(error, tr("读取文件失败。", "Failed to read file.")) });
        }
      }
    }

    void read();
    return () => {
      controller.abort();
      if (createdBlobUrl) URL.revokeObjectURL(createdBlobUrl);
    };
  }, [cacheKey, name, ext, mimeType, size, kind, isStreamMediaKind, previewBytes, retry]);

  const effectivePreview: PreviewState | undefined = useMemo(() => {
    if (!isStreamMediaKind) return preview;
    if (mediaSource.stage === "failed") {
      const msg = mediaSource.error || (
        kind === "video"
          ? tr("内置播放器暂不支持此视频编码，请点击右上角「系统打开」或「保存」播放。", "This video codec is not supported by the built-in player. Click \"Open in App\" or \"Save\" in the top right to play.")
          : kind === "audio"
            ? tr("内置播放器暂不支持此音频编码，请点击右上角「系统打开」或「保存」播放。", "This audio codec is not supported by the built-in player. Click \"Open in App\" or \"Save\" in the top right to play.")
            : kind === "image"
              ? tr("图片无法显示，可用系统应用打开或保存后查看。", "Unable to display image. Open in a system app or save to view.")
              : tr("PDF 预览加载失败，请点击右上角「系统打开」或「保存」查看。", "Failed to load PDF preview. Click \"Open in App\" or \"Save\" in the top right to view.")
      );
      return { kind: "error", message: msg };
    }
    if (!mediaSource.url) return undefined;
    if (kind === "image") return { kind: "image", url: mediaSource.url };
    if (kind === "video") return { kind: "video", url: mediaSource.url };
    if (kind === "audio") return { kind: "audio", url: mediaSource.url };
    return { kind: "pdf", url: mediaSource.url };
  }, [isStreamMediaKind, kind, mediaSource.error, mediaSource.stage, mediaSource.url, preview, tr]);

  const effectiveTextKind: ArtifactPreviewKind =
    effectivePreview?.kind === "text" && effectivePreview.detectedKind
      ? effectivePreview.detectedKind
      : kind;

  const parsedCsv = useMemo(() => {
    if (effectiveTextKind !== "csv" || effectivePreview?.kind !== "text") return null;
    const innerName = kind === "archive" ? name.replace(/\.gz$/i, "") : name;
    const delimiter = fileExtension(innerName) === "tsv" || mimeType.includes("tab-separated") ? "\t" : ",";
    return parseDelimitedTable(effectivePreview.text, delimiter, 200);
  }, [effectiveTextKind, kind, mimeType, name, effectivePreview]);

  const isJsonLike = useMemo(() => {
    if (effectivePreview?.kind !== "text" || effectivePreview.truncated) return false;
    const innerExt = kind === "archive" ? fileExtension(name.replace(/\.gz$/i, "")) : ext;
    return innerExt === "json" || innerExt === "geojson" || innerExt === "webmanifest" || mimeType.includes("json");
  }, [effectivePreview, ext, kind, mimeType, name]);

  const formattedJson = useMemo(() => {
    if (!isJsonLike || effectivePreview?.kind !== "text") return null;
    try {
      const pretty = JSON.stringify(JSON.parse(effectivePreview.text), null, 2);
      return pretty !== effectivePreview.text ? pretty : null;
    } catch {
      return null;
    }
  }, [isJsonLike, effectivePreview]);

  const isDiffLike = useMemo(() => {
    if (effectivePreview?.kind !== "text") return false;
    const innerExt = kind === "archive" ? fileExtension(name.replace(/\.gz$/i, "")) : ext;
    const cleanMime = (mimeType || "").toLowerCase();
    return innerExt === "diff"
      || innerExt === "patch"
      || cleanMime.includes("text/x-diff")
      || cleanMime.includes("text/x-patch");
  }, [effectivePreview, ext, kind, mimeType, name]);

  const parsedDiffSections = useMemo(() => {
    if (!isDiffLike || effectivePreview?.kind !== "text") return null;
    return parseUnifiedDiffPatch(effectivePreview.text);
  }, [isDiffLike, effectivePreview]);

  const canCopyText = effectivePreview?.kind === "text" && effectivePreview.text.length > 0;
  const canCopyFile = !canCopyText && Boolean(onCopyFile) && isTauri();
  const onCopyFileRef = useRef(onCopyFile);
  onCopyFileRef.current = onCopyFile;

  const handleCopyFile = useCallback(async () => {
    const copyFn = onCopyFileRef.current;
    if (!copyFn || copyStatus === "copying") return;
    copyAbortRef.current?.abort();
    const controller = new AbortController();
    copyAbortRef.current = controller;
    if (copyResetTimerRef.current !== null) {
      window.clearTimeout(copyResetTimerRef.current);
      copyResetTimerRef.current = null;
    }
    setCopyStatus("copying");
    try {
      await copyFn();
      if (controller.signal.aborted) return;
      setCopiedPartial(false);
      setCopyStatus("copied");
      copyResetTimerRef.current = window.setTimeout(() => {
        setCopyStatus("idle");
        copyResetTimerRef.current = null;
      }, 1500);
    } catch {
      if (controller.signal.aborted) return;
      setCopiedPartial(false);
      setCopyStatus("error");
      copyResetTimerRef.current = window.setTimeout(() => {
        setCopyStatus("idle");
        copyResetTimerRef.current = null;
      }, 2000);
    } finally {
      if (copyAbortRef.current === controller) {
        copyAbortRef.current = null;
      }
    }
  }, [copyStatus]);

  const handleCopyText = useCallback(async () => {
    if (effectivePreview?.kind !== "text" || effectivePreview.text.length === 0) return;
    if (copyStatus === "copying") return;
    copyAbortRef.current?.abort();
    const controller = new AbortController();
    copyAbortRef.current = controller;
    if (copyResetTimerRef.current !== null) {
      window.clearTimeout(copyResetTimerRef.current);
      copyResetTimerRef.current = null;
    }
    if (effectivePreview.truncated) {
      setCopyStatus("copying");
    }
    try {
      const resolved = await resolvePreviewTextForCopy({
        text: effectivePreview.text,
        truncated: effectivePreview.truncated,
        formattedJson,
        jsonViewMode,
        fileSize: size,
        isGzipTextArchive: kind === "archive",
        loadFullBytes: () => loadBytesRef.current(controller.signal),
        gunzip: gunzipBytes,
      });
      if (controller.signal.aborted) return;
      await copyTextToClipboard(resolved.text);
      if (controller.signal.aborted) return;
      setCopiedPartial(!resolved.copiedFullFile);
      setCopyStatus("copied");
      copyResetTimerRef.current = window.setTimeout(() => {
        setCopyStatus("idle");
        setCopiedPartial(false);
        copyResetTimerRef.current = null;
      }, 1500);
    } catch {
      if (controller.signal.aborted) return;
      setCopiedPartial(false);
      setCopyStatus("error");
      copyResetTimerRef.current = window.setTimeout(() => {
        setCopyStatus("idle");
        copyResetTimerRef.current = null;
      }, 2000);
    } finally {
      if (copyAbortRef.current === controller) {
        copyAbortRef.current = null;
      }
    }
  }, [copyStatus, effectivePreview, formattedJson, jsonViewMode, kind, size]);

  const zipEntries = useMemo(() => {
    if (effectivePreview?.kind !== "zip") return [];
    return effectivePreview.entries.map((entry) => ({
      ...entry,
      size: entry.uncompressedSize,
    }));
  }, [effectivePreview]);

  const extractZipEntry = useCallback(
    (entry: ZipEntryInfo & { size: number }) => {
      if (effectivePreview?.kind !== "zip") return Promise.reject(new Error(tr("压缩包不可用。", "Archive is unavailable.")));
      return extractZipEntryBytes(effectivePreview.bytes, entry);
    },
    [effectivePreview, tr],
  );

  const extractTarEntry = useCallback(
    (entry: TarEntryInfo) => {
      if (effectivePreview?.kind !== "tar") return Promise.reject(new Error(tr("归档不可用。", "Archive is unavailable.")));
      return Promise.resolve(effectivePreview.bytes.subarray(entry.dataOffset, entry.dataOffset + entry.size).slice());
    },
    [effectivePreview, tr],
  );

  const isMediaStage = effectivePreview?.kind === "image" || effectivePreview?.kind === "video" || effectivePreview?.kind === "audio";
  const isFullBleed = effectivePreview?.kind === "pdf"
    || effectivePreview?.kind === "zip"
    || effectivePreview?.kind === "tar"
    || effectivePreview?.kind === "spreadsheet"
    || effectivePreview?.kind === "epub"
    || effectivePreview?.kind === "email"
    || effectivePreview?.kind === "legacy-html"
    || (effectiveTextKind === "html" && effectivePreview?.kind === "text" && htmlViewMode === "render");

  const contentViewVariant = effectiveTextKind === "html"
    ? `html:${htmlViewMode}`
    : effectiveTextKind === "csv"
      ? `csv:${csvViewMode}`
      : parsedDiffSections
        ? `diff:${diffViewMode}`
        : formattedJson
          ? `json:${jsonViewMode}`
          : effectivePreview?.kind === "rich-doc"
            ? `doc:${rtfViewMode}:${showDocRevisions ? "rev" : "final"}`
            : "default";
  const contentPreviewReady = Boolean(
    effectivePreview
    && effectivePreview.kind !== "error"
    && effectivePreview.kind !== "unsupported",
  );
  const [contentScrollEl, setContentScrollEl] = useState<HTMLDivElement | null>(null);
  const contentScrollRef = usePersistentScrollPosition<HTMLDivElement>({
    storageKey: fileViewScopeKey && !isFullBleed && !isMediaStage
      ? `${fileViewScopeKey}::content:${contentViewVariant}`
      : null,
    ready: contentPreviewReady,
    visible: scrollVisible,
  });
  const bindContentScrollRef = useCallback((node: HTMLDivElement | null) => {
    contentScrollRef(node);
    setContentScrollEl(node);
  }, [contentScrollRef]);
  const csvTableVisible = Boolean(
    effectivePreview?.kind === "text"
    && effectiveTextKind === "csv"
    && csvViewMode === "table"
    && parsedCsv
    && parsedCsv.headers.length > 0,
  );
  const csvWrapScrollRef = usePersistentScrollPosition<HTMLDivElement>({
    storageKey: fileViewScopeKey && csvTableVisible ? `${fileViewScopeKey}::csv-wrap` : null,
    ready: csvTableVisible,
    visible: scrollVisible,
  });

  const unsupportedMessage = effectivePreview?.kind === "unsupported"
    ? effectivePreview.message
      || (effectivePreview.reason === "legacy-doc"
        ? tr("此旧版二进制 .doc 文档无法内置解析，请点击右上角「系统打开」或「保存」查看。", "This legacy binary .doc file cannot be parsed inline. Click \"Open in App\" or \"Save\" in the top right to view.")
        : effectivePreview.reason === "iwork"
          ? tr("该 Apple iWork 文件未包含内嵌预览，可直接用系统应用打开查看。", "This Apple iWork file does not include an embedded preview. Open it directly with a system app to view.")
          : effectivePreview.reason === "gzip-binary"
            ? tr("此 GZIP 文件解压后为二进制内容，请保存后解压查看。", "This GZIP archive decompresses to binary data. Save and extract it to view.")
            : tr("当前格式暂不支持直接预览，可直接用系统应用打开或保存到电脑查看。", "This format is not supported for direct preview. Open it with a system app or save it to your computer to view."))
    : "";

  return (
    <section
      className="agent-file-preview"
      data-compact={compact || undefined}
      aria-label={tr("预览 {name}", "Preview {name}", { name })}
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
          {effectivePreview?.kind === "rich-doc" && effectivePreview.doc.hasRevisions && (
            <div className="agent-file-mode-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={!showDocRevisions}
                className="agent-file-mode-tab"
                onClick={() => selectShowDocRevisions(false)}
              >
                {tr("最终稿", "Final")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={showDocRevisions}
                className="agent-file-mode-tab"
                onClick={() => selectShowDocRevisions(true)}
              >
                {tr("修订", "Revisions")}
              </button>
            </div>
          )}
          {effectivePreview?.kind === "rich-doc" && effectivePreview.rawText !== undefined && (
            <div className="agent-file-mode-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={rtfViewMode === "render"}
                className="agent-file-mode-tab"
                onClick={() => selectRtfViewMode("render")}
              >
                {tr("排版", "Formatted")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={rtfViewMode === "raw"}
                className="agent-file-mode-tab"
                onClick={() => selectRtfViewMode("raw")}
              >
                {tr("源码", "Source")}
              </button>
            </div>
          )}
          {effectiveTextKind === "html" && effectivePreview?.kind === "text" && (
            <div className="agent-file-mode-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={htmlViewMode === "render"}
                className="agent-file-mode-tab"
                onClick={() => selectHtmlViewMode("render")}
              >
                {compact ? tr("预览", "Preview") : tr("页面预览", "Page Preview")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={htmlViewMode === "source"}
                className="agent-file-mode-tab"
                onClick={() => selectHtmlViewMode("source")}
              >
                {tr("源码", "Source")}
              </button>
            </div>
          )}
          {effectiveTextKind === "csv" && effectivePreview?.kind === "text" && (
            <div className="agent-file-mode-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={csvViewMode === "table"}
                className="agent-file-mode-tab"
                onClick={() => selectCsvViewMode("table")}
              >
                {tr("表格", "Table")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={csvViewMode === "raw"}
                className="agent-file-mode-tab"
                onClick={() => selectCsvViewMode("raw")}
              >
                {tr("原文", "Raw")}
              </button>
            </div>
          )}
          {parsedDiffSections && parsedDiffSections.length > 0 && effectivePreview?.kind === "text" && (
            <div className="agent-file-mode-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={diffViewMode === "diff"}
                className="agent-file-mode-tab"
                onClick={() => selectDiffViewMode("diff")}
              >
                {tr("对比", "Diff")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={diffViewMode === "raw"}
                className="agent-file-mode-tab"
                onClick={() => selectDiffViewMode("raw")}
              >
                {tr("原文", "Raw")}
              </button>
            </div>
          )}
          {formattedJson && effectivePreview?.kind === "text" && (
            <div className="agent-file-mode-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={jsonViewMode === "formatted"}
                className="agent-file-mode-tab"
                onClick={() => selectJsonViewMode("formatted")}
              >
                {tr("格式化", "Formatted")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={jsonViewMode === "raw"}
                className="agent-file-mode-tab"
                onClick={() => selectJsonViewMode("raw")}
              >
                {tr("原文", "Raw")}
              </button>
            </div>
          )}
          {canCopyText && (
            <CopyTextAction
              fileName={name}
              compact={compact}
              status={copyStatus}
              copiedPartial={copiedPartial}
              onCopy={() => { void handleCopyText(); }}
            />
          )}
          {canCopyFile && (
            <CopyFileAction
              fileName={name}
              kind={kind}
              compact={compact}
              status={copyStatus}
              onCopy={(event) => {
                event.stopPropagation();
                void handleCopyFile();
              }}
            />
          )}
          {headerActions}
          {onClose && (
            <Tooltip content={tr("关闭 (Esc)", "Close (Esc)")} placement="down" renderAnchor={(props) => (
              <Button
                {...props}
                iconOnly
                variant="text"
                className="agent-file-close-btn"
                aria-label={tr("关闭预览", "Close preview")}
                onClick={onClose}
              >
                <CloseGlyph />
              </Button>
            )} />
          )}
        </div>
      </header>
      <div
        ref={bindContentScrollRef}
        className="agent-file-content"
        data-image={isMediaStage || undefined}
        data-full-bleed={isFullBleed || undefined}
        tabIndex={0}
        role="region"
        aria-label={tr("文件内容", "File content")}
      >
        {!effectivePreview ? (
          <p role="status">{tr("正在读取文件…", "Reading file…")}</p>
        ) : effectivePreview.kind === "unsupported" ? (
          <div className="agent-file-empty-stage">
            <FileMark file={file} />
            <p role="status">{unsupportedMessage}</p>
          </div>
        ) : effectivePreview.kind === "error" ? (
          <div className="agent-file-notice" role="alert">
            <span>{effectivePreview.message}</span>
            {!isStreamMediaKind && (
              <Button variant="text" onClick={() => setRetry((n) => n + 1)}>{tr("重试", "Retry")}</Button>
            )}
          </div>
        ) : effectivePreview.kind === "image" ? (
          <ArtifactImageViewer
            url={effectivePreview.url}
            alt={name}
            onDimensions={handleModalMediaDimensions}
            onError={isStreamMediaKind ? mediaSource.handleMediaError : undefined}
          />
        ) : effectivePreview.kind === "video" ? (
          <ArtifactVideoPlayer
            url={effectivePreview.url}
            poster={posterUrl}
            title={name}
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
            <small title={formatArtifactProvenanceTooltip(file.mediaProvenance, tr)}>{formatArtifactDetails(file)}</small>
            <div className="agent-file-audio-player">
              <ArtifactAudioPlayer url={effectivePreview.url} onError={mediaSource.handleMediaError} />
            </div>
          </div>
        ) : effectivePreview.kind === "pdf" ? (
          <iframe className="agent-file-pdf" src={effectivePreview.url} title={name} />
        ) : effectivePreview.kind === "rich-doc" ? (
          rtfViewMode === "raw" && effectivePreview.rawText !== undefined ? (
            <article className="agent-file-document">
              <pre>{effectivePreview.rawText}</pre>
            </article>
          ) : (
            <RichDocumentView
              doc={effectivePreview.doc}
              showRevisions={showDocRevisions}
              onOpenLink={onOpenLink}
            />
          )
        ) : effectivePreview.kind === "legacy-html" ? (
          <SandboxedHtmlFrame className="agent-file-html-frame" mode="static" html={effectivePreview.html} title={name} />
        ) : effectivePreview.kind === "spreadsheet" ? (
          <SpreadsheetView
            data={effectivePreview.data}
            scrollScopeKey={fileViewScopeKey ?? undefined}
            scrollVisible={scrollVisible}
          />
        ) : effectivePreview.kind === "presentation" ? (
          <PresentationView
            data={effectivePreview.data}
            onOpenLink={onOpenLink}
            scrollScopeKey={fileViewScopeKey ?? undefined}
          />
        ) : effectivePreview.kind === "epub" ? (
          <EpubView
            data={effectivePreview.data}
            onOpenLink={onOpenLink}
            scrollScopeKey={fileViewScopeKey ?? undefined}
            scrollVisible={scrollVisible}
          />
        ) : effectivePreview.kind === "email" ? (
          <EmailView
            data={effectivePreview.data}
            scrollScopeKey={fileViewScopeKey ?? undefined}
            scrollVisible={scrollVisible}
          />
        ) : effectivePreview.kind === "font" ? (
          <FontSpecimenView bytes={effectivePreview.bytes} name={name} />
        ) : effectivePreview.kind === "zip" ? (
          <ArchiveExplorerView
            compact={compact}
            entries={zipEntries}
            extractEntry={extractZipEntry}
            onOpenLink={onOpenLink}
            scrollScopeKey={fileViewScopeKey ?? undefined}
            scrollVisible={scrollVisible}
          />
        ) : effectivePreview.kind === "tar" ? (
          <ArchiveExplorerView
            compact={compact}
            entries={effectivePreview.entries}
            extractEntry={extractTarEntry}
            onOpenLink={onOpenLink}
            scrollScopeKey={fileViewScopeKey ?? undefined}
            scrollVisible={scrollVisible}
          />
        ) : !effectivePreview.text ? (
          <p>{tr("文件为空。", "File is empty.")}</p>
        ) : effectiveTextKind === "html" && htmlViewMode === "render" ? (
          effectivePreview.truncated && !effectivePreview.renderHtml ? (
            <div className="agent-file-notice" role="alert">
              <span>{tr("该 HTML 文件超过 16 MiB 内置预览上限，请切换「源码」或保存后使用浏览器查看。", "This HTML file exceeds the 16 MiB built-in preview limit. Switch to \"Source\" or save it to view in a browser.")}</span>
            </div>
          ) : (
            <SandboxedHtmlFrame
              className="agent-file-html-frame"
              mode="interactive"
              html={effectivePreview.renderHtml ?? effectivePreview.text}
              onOpenLink={onOpenLink}
              title={name}
            />
          )
        ) : effectiveTextKind === "csv" && csvViewMode === "table" && parsedCsv && parsedCsv.headers.length > 0 ? (
          <div ref={csvWrapScrollRef} className="agent-csv-wrap">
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
              <p className="agent-file-notice">{tr("表格已截断显示前 200 行，保存文件可查看全部数据。", "Table truncated to the first 200 rows. Save the file to view all data.")}</p>
            )}
          </div>
        ) : (effectiveTextKind === "mermaid" || effectiveTextKind === "vega-lite") && !effectivePreview.truncated ? (
          <AgentVisual visual={{ kind: effectiveTextKind, source: effectivePreview.text }} />
        ) : parsedDiffSections && parsedDiffSections.length > 0 && diffViewMode === "diff" ? (
          <article className="agent-file-document agent-file-diff-document">
            <div className="agent-file-diff-stack a2ui-root">
              {parsedDiffSections.map((section, idx) => (
                <A2UIDiffView
                  key={`${idx}:${section.beforeLabel ?? ""}:${section.afterLabel ?? ""}`}
                  before={section.before}
                  after={section.after}
                  initialMode="auto"
                  showHeaderBar
                  allowModeSwitch
                  ignoreWhitespace={false}
                  changesOnly={false}
                  beforeLabel={section.beforeLabel}
                  afterLabel={section.afterLabel}
                />
              ))}
            </div>
            {effectivePreview.truncated && (
              <p className="agent-file-notice">{tr("已显示前 {kib} KiB，保存文件可查看全部内容。", "Showing first {kib} KiB. Save the file to view the full content.", { kib: previewBytes / 1024 })}</p>
            )}
          </article>
        ) : (
          <article className="agent-file-document">
            {effectiveTextKind === "markdown" ? (
              <AgentMarkdown text={effectivePreview.text} incomplete={false} onOpenLink={onOpenLink} />
            ) : (
              <pre data-plain-text={(effectiveTextKind === "text" && (mimeType === "text/plain" || effectivePreview.detectedKind === "text")) || undefined}>
                {formattedJson && jsonViewMode === "formatted" ? formattedJson : effectivePreview.text}
              </pre>
            )}
            {effectivePreview.truncated && (
              <p className="agent-file-notice">{tr("已显示前 {kib} KiB，保存文件可查看全部内容。", "Showing first {kib} KiB. Save the file to view the full content.", { kib: previewBytes / 1024 })}</p>
            )}
          </article>
        )}
      </div>
      <ConversationSelectionQuoteBar
        container={contentScrollEl}
        disabled={
          !onQuoteSelection
          || !scrollVisible
          || !effectivePreview
          || isMediaStage
          || effectivePreview.kind === "pdf"
          || effectivePreview.kind === "unsupported"
          || effectivePreview.kind === "error"
        }
        primaryAction={{
          label: tr("引用", "Quote"),
          shortcutKey: "L",
          onSelect: (quotedText) => {
            if (!onQuoteSelection) return;
            onQuoteSelection({
              text: quotedText,
              sourceLabel: quoteSourceLabel || name,
              includeSourceInPrompt: true,
            });
          },
        }}
      />
    </section>
  );
}
