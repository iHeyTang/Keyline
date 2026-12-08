import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useState } from "react";
import type { Artifact } from "../../packages/agent/protocol.ts";
import { Button, Card, Tooltip } from "../../packages/ui/index.js";
import { AgentMarkdown } from "./AgentMarkdown";
import { AgentFileGlyph } from "./AgentGlyph";
import { AgentVisual } from "./AgentVisual";
import { visualSourceLimit } from "./agent-visual-source";
import { artifactStreamUrl, readAgentArtifactBlob, readAgentArtifactBytes } from "./agent-image";
import {
  canOpenArtifactExternally,
  detectArtifactPreviewKind,
  extractZipEntryBytes,
  fileExtension,
  formatArtifactDetails,
  formatArtifactSize,
  inferPreviewMimeType,
  parseDelimitedTable,
  parseZipDirectory,
  type ArtifactPreviewKind,
  type ZipEntryInfo,
} from "./artifact-preview-model";
import "../../packages/ui/tooltip.css";
import "../../packages/ui/card.css";
import "./agent-artifact.css";

export type AgentArtifactFile = Pick<Artifact, "id" | "name" | "mimeType" | "size">;

const TEXT_PREVIEW_BYTES = 256 * 1024;

function FileTypeIcon({ kind }: { kind: ArtifactPreviewKind }) {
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

function SaveArtifact({ file, compact = false }: { file: AgentArtifactFile; compact?: boolean }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  async function save() {
    setError("");
    setSaving(true);
    try {
      await invoke("agent_artifact_save", { id: file.id });
    } catch (failure) {
      setError(errorText(failure, "保存失败，请再试一次。"));
    } finally {
      setSaving(false);
    }
  }
  return <>
    {compact ? <Tooltip content="保存文件" placement="up" renderAnchor={(props) =>
      <Button {...props} iconOnly variant="text" aria-label={`保存 ${file.name}`}
        onClick={() => void save()} disabled={saving}>
        <SaveGlyph />
      </Button>} /> : <Button variant="filled" aria-label="保存文件" onClick={() => void save()} disabled={saving}>
      <SaveGlyph />保存
    </Button>}
    {error && <p className="agent-file-save-error keyline-error-text" role="alert">{error}</p>}
  </>;
}

function OpenExternalArtifact({ file }: { file: AgentArtifactFile }) {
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
    <Button variant="glass" aria-label="用系统应用打开" onClick={() => void openExternal()} disabled={opening}>
      <OpenExternalGlyph />{opening ? "打开中…" : "系统打开"}
    </Button>
    {error && <p className="agent-file-save-error keyline-error-text" role="alert">{error}</p>}
  </>;
}

function useArtifactMediaSource(artifact: AgentArtifactFile, enabled: boolean) {
  const { id, name, mimeType, size } = artifact;
  const streamUrl = useMemo(() => artifactStreamUrl({ id, name }), [id, name]);
  const [stage, setStage] = useState<"stream" | "blob" | "failed">("stream");
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setStage("stream");
    setBlobUrl(null);
    setError(null);
  }, [id, name]);

  useEffect(() => {
    if (!enabled || stage !== "blob") return;
    const controller = new AbortController();
    let created: string | undefined;
    setBlobUrl(null);
    setError(null);
    void readAgentArtifactBlob({ id, name, mimeType, size }, controller.signal)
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
  }, [enabled, stage, id, name, mimeType, size]);

  const handleMediaError = () => {
    setStage((current) => (current === "stream" ? "blob" : "failed"));
  };

  const url = stage === "stream" ? streamUrl : stage === "blob" ? blobUrl : null;
  return { url, stage, error, handleMediaError };
}

function InlineMediaArtifactCard({
  artifact,
  kind,
  onOpenPreview,
}: {
  artifact: AgentArtifactFile;
  kind: "video" | "audio" | "image";
  onOpenPreview(artifact: AgentArtifactFile): void;
}) {
  const { url, stage, error, handleMediaError } = useArtifactMediaSource(artifact, true);

  if (kind === "video") {
    return (
      <Card className="agent-media-card" data-media="video">
        <div className="agent-media-stage">
          {url && stage !== "failed" ? (
            <video
              key={url}
              className="agent-media-video"
              src={url}
              controls
              playsInline
              preload="metadata"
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
            <Tooltip content="放大预览" placement="up" renderAnchor={(props) => (
              <Button {...props} iconOnly variant="text" aria-label={`放大预览 ${artifact.name}`}
                onClick={() => onOpenPreview(artifact)}>
                <ExpandGlyph />
              </Button>
            )} />
            <SaveArtifact file={artifact} compact />
          </div>
        </div>
      </Card>
    );
  }

  if (kind === "audio") {
    return (
      <Card className="agent-media-card" data-media="audio">
        <div className="agent-media-bar">
          <button type="button" className="agent-media-bar-open" onClick={() => onOpenPreview(artifact)}>
            <FileMark file={artifact} />
            <span className="agent-file-meta">
              <strong title={artifact.name}>{artifact.name}</strong>
              <small>{formatArtifactDetails(artifact)}</small>
            </span>
          </button>
          <div className="agent-media-bar-actions">
            <Tooltip content="放大预览" placement="up" renderAnchor={(props) => (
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
            <audio
              key={url}
              className="agent-media-audio"
              src={url}
              controls
              preload="metadata"
              onError={handleMediaError}
            />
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
  return (
    <Card className="agent-media-card" data-media="image">
      <button type="button" className="agent-image-inline-stage" aria-label={`预览图片 ${artifact.name}`}
        onClick={() => onOpenPreview(artifact)}>
        {url && stage !== "failed" ? (
          <img
            key={url}
            className="agent-media-image"
            src={url}
            alt={artifact.name}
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
          <SaveArtifact file={artifact} compact />
        </div>
      </div>
    </Card>
  );
}

export function AgentArtifactCard({
  artifact,
  onOpenPreview,
  inlineMedia = true,
}: {
  artifact: AgentArtifactFile;
  onOpenPreview(artifact: AgentArtifactFile): void;
  inlineMedia?: boolean;
}) {
  const kind = detectArtifactPreviewKind(artifact);
  if (inlineMedia && (kind === "video" || kind === "audio" || kind === "image")) {
    return <InlineMediaArtifactCard artifact={artifact} kind={kind} onOpenPreview={onOpenPreview} />;
  }
  return (
    <Card className="agent-file-card">
      <button type="button" className="agent-file-open" aria-label={`预览 ${artifact.name}`}
        onClick={() => onOpenPreview(artifact)}>
        <FileMark file={artifact} />
        <span className="agent-file-meta">
          <strong title={artifact.name}>{artifact.name}</strong>
          <small>{formatArtifactDetails(artifact)}</small>
        </span>
      </button>
      <SaveArtifact file={artifact} compact />
    </Card>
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
  onOpenLink(href: string): void;
}

export function AgentArtifactPreview({ artifact, onOpenLink }: PreviewProps) {
  return <FilePreview key={artifact.id} artifact={artifact} onOpenLink={onOpenLink} />;
}

function FilePreview({ artifact, onOpenLink }: PreviewProps) {
  const [preview, setPreview] = useState<PreviewState>();
  const [retry, setRetry] = useState(0);
  const [htmlViewMode, setHtmlViewMode] = useState<"render" | "source">("render");
  const [csvViewMode, setCsvViewMode] = useState<"table" | "raw">("table");
  const { id, name, mimeType, size } = artifact;
  const kind = detectArtifactPreviewKind(artifact);
  const isStreamMediaKind = kind === "image" || kind === "video" || kind === "audio" || kind === "pdf";
  const mediaSource = useArtifactMediaSource(artifact, isStreamMediaKind);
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
          const bytes = await readAgentArtifactBytes({ id, name, mimeType, size }, controller.signal);
          if (controller.signal.aborted) return;
          setPreview({ kind: "zip", bytes, entries: parseZipDirectory(bytes) });
        } else {
          const { base64, nextOffset } = await invoke<{ base64: string; nextOffset: number | null }>(
            "agent_artifact_read", { id, offset: 0, length: previewBytes },
          );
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
  }, [id, name, mimeType, size, kind, isStreamMediaKind, previewBytes, retry]);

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
    <section className="agent-file-preview" aria-label={`预览 ${name}`}>
      <header className="agent-file-header">
        <FileMark file={artifact} />
        <div className="agent-file-meta">
          <strong>{name}</strong>
          <small>{formatArtifactDetails(artifact)}</small>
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
                页面预览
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
          <OpenExternalArtifact file={artifact} />
          <SaveArtifact file={artifact} />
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
            <FileMark file={artifact} />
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
            onError={mediaSource.handleMediaError}
          />
        ) : effectivePreview.kind === "video" ? (
          <video
            key={effectivePreview.url}
            className="agent-file-video-player"
            src={effectivePreview.url}
            controls
            playsInline
            preload="metadata"
            onError={mediaSource.handleMediaError}
          />
        ) : effectivePreview.kind === "audio" ? (
          <div className="agent-file-audio-stage">
            <div className="agent-file-audio-emblem" aria-hidden="true">
              <FileTypeIcon kind="audio" />
            </div>
            <strong>{name}</strong>
            <small>{formatArtifactDetails(artifact)}</small>
            <audio
              key={effectivePreview.url}
              className="agent-file-audio-player"
              src={effectivePreview.url}
              controls
              preload="metadata"
              onError={mediaSource.handleMediaError}
            />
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
