import { useCallback, useEffect, useMemo, useState } from "react";
import {
  formatCode,
  normalizeCodeLanguage,
  shouldAutoFormatCode,
} from "../../../packages/agent/code-syntax.ts";
import type { Artifact } from "../../../packages/agent/protocol.ts";
import {
  detectArtifactPreviewKind,
  fileExtension,
  inferPreviewMimeType,
  isLikelyUtf8Text,
  parseDelimitedTable,
  type ArtifactPreviewKind,
} from "../../panels/artifact-preview-model.ts";
import { readRemoteArtifact } from "../../shared/artifact-download.ts";
import { renderHighlightedCode } from "../../shared/code-highlight.tsx";
import { useI18n } from "../../shared/i18n.ts";
import { cloudBridge } from "../cloud-bridge.ts";
import { formatMobileBytes } from "./mobile-helpers.ts";
import { MobileBottomSheet, MobileMarkdown } from "./MobilePrimitives.tsx";

const MAX_MOBILE_TEXT_PREVIEW_BYTES = 1 * 1024 * 1024;
const MAX_MOBILE_MEDIA_PREVIEW_BYTES = 20 * 1024 * 1024;
const TOOL_IMAGE_CHUNK_BYTES = 512 * 1024;

export interface MobileToolImageTarget {
  runId: string;
  toolCallId?: string;
  path: string;
  name: string;
  mimeType?: string;
}

const INLINE_PREVIEW_KINDS = new Set<ArtifactPreviewKind>([
  "image",
  "markdown",
  "code",
  "text",
  "csv",
  "audio",
  "video",
  "mermaid",
  "vega-lite",
]);

export function isMobilePreviewableArtifact(artifact: Pick<Artifact, "name" | "mimeType" | "size">): boolean {
  const kind = detectArtifactPreviewKind(artifact);
  if (!INLINE_PREVIEW_KINDS.has(kind)) return false;
  const maxBytes = kind === "image" || kind === "audio" || kind === "video"
    ? MAX_MOBILE_MEDIA_PREVIEW_BYTES
    : MAX_MOBILE_TEXT_PREVIEW_BYTES;
  if (typeof artifact.size === "number" && artifact.size > maxBytes) return false;
  return true;
}

interface ToolImageSliceResponse {
  name: string;
  mimeType: string;
  size: number;
  offset: number;
  nextOffset: number | null;
  base64: string;
}

export async function readMobileToolImageBlob(
  target: MobileToolImageTarget,
): Promise<{ blob: Blob; name: string; mimeType: string }> {
  const ensureCurrent = cloudBridge.captureWorkstation();
  let offset = 0;
  let resolvedName = target.name;
  let resolvedMime = target.mimeType || "";
  const chunks: BlobPart[] = [];

  for (;;) {
    ensureCurrent();
    const res = await cloudBridge.invokeCloudWorkspaceRpc<ToolImageSliceResponse>("run_tool_image_read", {
      runId: target.runId,
      ...(target.toolCallId ? { toolCallId: target.toolCallId } : {}),
      path: target.path,
      offset,
      length: TOOL_IMAGE_CHUNK_BYTES,
    });
    ensureCurrent();
    if (!res || typeof res.base64 !== "string") {
      throw new Error("Unable to load tool image.");
    }
    if (res.name) resolvedName = res.name;
    if (res.mimeType) resolvedMime = res.mimeType;
    if (res.size > MAX_MOBILE_MEDIA_PREVIEW_BYTES) {
      throw new Error("Image exceeds mobile preview limit.");
    }
    const binary = atob(res.base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    chunks.push(bytes);
    if (res.nextOffset === null || res.nextOffset <= offset) break;
    offset = res.nextOffset;
  }

  const mimeType = inferPreviewMimeType({ name: resolvedName, mimeType: resolvedMime });
  return {
    blob: new Blob(chunks, { type: mimeType }),
    name: resolvedName,
    mimeType,
  };
}

export async function readMobileArtifactForPreview(artifactId: string): Promise<{
  name: string;
  mimeType: string;
  size: number;
  blob: Blob;
}> {
  const ensureCurrent = cloudBridge.captureWorkstation();
  const { meta, blob } = await readRemoteArtifact(artifactId, async <T,>(method: string, args: Record<string, unknown>) => {
    ensureCurrent();
    const result = await cloudBridge.invokeCloudWorkspaceRpc<T>(method, args);
    ensureCurrent();
    return result;
  });
  return {
    name: meta.name || `artifact-${artifactId}`,
    mimeType: inferPreviewMimeType({ name: meta.name || "", mimeType: meta.mimeType || blob.type || "" }),
    size: meta.size,
    blob,
  };
}

type ArtifactPreviewState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "too_large"; size: number }
  | { status: "unsupported" }
  | { status: "error"; message: string }
  | { status: "media"; kind: "image" | "audio" | "video"; url: string; mimeType: string }
  | { status: "text"; kind: "markdown" | "code" | "text" | "csv" | "mermaid" | "vega-lite"; content: string; truncated: boolean };

export function MobileArtifactPreviewSheet({
  artifact,
  workstationOnline,
  onClose,
  onDownload,
  onOpenLink,
}: {
  artifact: Artifact | null;
  workstationOnline: boolean;
  onClose: () => void;
  onDownload: (artifactId: string, fallbackName?: string) => Promise<void> | void;
  onOpenLink?: (href: string) => void;
}) {
  const { tr } = useI18n();
  const [state, setState] = useState<ArtifactPreviewState>({ status: "idle" });
  const [reloadNonce, setReloadNonce] = useState(0);
  const [formattedMode, setFormattedMode] = useState(true);
  const [copied, setCopied] = useState(false);

  const kind = useMemo(
    () => (artifact ? detectArtifactPreviewKind(artifact) : "unsupported"),
    [artifact],
  );

  useEffect(() => {
    if (!artifact) {
      setState({ status: "idle" });
      return;
    }
    if (!INLINE_PREVIEW_KINDS.has(kind)) {
      setState({ status: "unsupported" });
      return;
    }
    const maxBytes = kind === "image" || kind === "audio" || kind === "video"
      ? MAX_MOBILE_MEDIA_PREVIEW_BYTES
      : MAX_MOBILE_TEXT_PREVIEW_BYTES;
    if (typeof artifact.size === "number" && artifact.size > maxBytes) {
      setState({ status: "too_large", size: artifact.size });
      return;
    }
    if (!workstationOnline) {
      setState({
        status: "error",
        message: tr("电脑离线，暂时无法预览此文件。", "This computer is offline. Preview is unavailable."),
      });
      return;
    }

    let cancelled = false;
    let createdUrl: string | null = null;
    setState({ status: "loading" });

    void readMobileArtifactForPreview(artifact.id)
      .then(async ({ blob, mimeType, size }) => {
        if (cancelled) return;
        if (size > maxBytes) {
          setState({ status: "too_large", size });
          return;
        }
        if (kind === "image" || kind === "audio" || kind === "video") {
          const typedBlob = blob.type === mimeType ? blob : new Blob([blob], { type: mimeType });
          createdUrl = URL.createObjectURL(typedBlob);
          setState({ status: "media", kind, url: createdUrl, mimeType });
          return;
        }
        const buf = new Uint8Array(await blob.arrayBuffer());
        if (cancelled) return;
        if (!isLikelyUtf8Text(buf)) {
          setState({ status: "unsupported" });
          return;
        }
        const rawText = new TextDecoder("utf-8", { fatal: false }).decode(buf);
        const maxChars = 160_000;
        const truncated = rawText.length > maxChars;
        const content = truncated ? rawText.slice(0, maxChars) : rawText;
        const ext = fileExtension(artifact.name);
        setFormattedMode(shouldAutoFormatCode(content, ext));
        setState({
          status: "text",
          kind: kind as "markdown" | "code" | "text" | "csv" | "mermaid" | "vega-lite",
          content,
          truncated,
        });
      })
      .catch((err) => {
        if (cancelled) return;
        setState({
          status: "error",
          message: err instanceof Error ? err.message : tr("预览加载失败，请重试或直接下载。", "Failed to load preview."),
        });
      });

    return () => {
      cancelled = true;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [artifact, kind, workstationOnline, reloadNonce, tr]);

  const ext = artifact ? fileExtension(artifact.name) : "";
  const codeLang = normalizeCodeLanguage(ext);
  const formattedText = useMemo(() => {
    if (state.status !== "text" || state.kind !== "code") return null;
    return formatCode(state.content, ext);
  }, [state, ext]);

  const csvTable = useMemo(() => {
    if (state.status !== "text" || state.kind !== "csv") return null;
    const delimiter = ext === "tsv" ? "\t" : ",";
    return parseDelimitedTable(state.content, delimiter, 150);
  }, [state, ext]);

  const handleCopyText = useCallback((text: string) => {
    if (!navigator.clipboard?.writeText) return;
    void navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    }).catch(() => {});
  }, []);

  return (
    <MobileBottomSheet
      open={Boolean(artifact)}
      tall
      title={artifact?.name}
      onClose={onClose}
      footer={artifact ? (
        <div className="m-preview-footer">
          <span className="m-preview-meta">
            {formatMobileBytes(artifact.size)}
            {artifact.mimeType ? ` · ${artifact.mimeType.split(";")[0]}` : ""}
          </span>
          <button
            type="button"
            className="m-btn m-btn-primary m-btn-sm"
            disabled={!workstationOnline}
            onClick={() => { void onDownload(artifact.id, artifact.name); }}
          >
            {tr("下载原文件", "Download")}
          </button>
        </div>
      ) : undefined}
    >
      {state.status === "loading" && (
        <div className="m-preview-status" role="status">
          <span className="m-spinner is-sm" />
          <span>{tr("正在加载预览…", "Loading preview…")}</span>
        </div>
      )}

      {state.status === "error" && (
        <div className="m-preview-fallback">
          <p>{state.message}</p>
          <button
            type="button"
            className="m-btn m-btn-secondary m-btn-sm"
            disabled={!workstationOnline}
            onClick={() => setReloadNonce((n) => n + 1)}
          >
            {tr("重新加载", "Retry")}
          </button>
        </div>
      )}

      {state.status === "too_large" && (
        <div className="m-preview-fallback">
          <p>
            {tr(
              "文件体积较大（{size}），为节省移动端内存暂不在线展开，请点击下方下载查看。",
              "File is large ({size}). Tap Download below to view it directly.",
              { size: formatMobileBytes(state.size) },
            )}
          </p>
        </div>
      )}

      {state.status === "unsupported" && (
        <div className="m-preview-fallback">
          <p>
            {tr(
              "此文件类型暂不支持移动端内联预览，请点击下方下载原文件查看。",
              "Inline preview is unavailable for this file type on mobile. Tap Download below.",
            )}
          </p>
        </div>
      )}

      {state.status === "media" && state.kind === "image" && (
        <div className="m-preview-media-wrap">
          <img src={state.url} alt={artifact?.name || ""} className="m-preview-image" />
        </div>
      )}

      {state.status === "media" && state.kind === "audio" && (
        <div className="m-preview-media-wrap">
          <audio controls src={state.url} className="m-preview-audio" />
        </div>
      )}

      {state.status === "media" && state.kind === "video" && (
        <div className="m-preview-media-wrap">
          <video controls playsInline src={state.url} className="m-preview-video" />
        </div>
      )}

      {state.status === "text" && state.kind === "markdown" && (
        <div className="m-preview-md-wrap">
          <MobileMarkdown text={state.content} superseded onOpenLink={onOpenLink} />
          {state.truncated && (
            <p className="m-preview-truncated">{tr("文件过长，仅展示前 160K 字符，完整内容请下载查看。", "Truncated at 160K characters. Download for the full file.")}</p>
          )}
        </div>
      )}

      {state.status === "text" && (state.kind === "mermaid" || state.kind === "vega-lite") && (
        <div className="m-preview-md-wrap">
          <MobileMarkdown
            text={`\`\`\`${state.kind}\n${state.content}\n\`\`\``}
            superseded
            onOpenLink={onOpenLink}
          />
        </div>
      )}

      {state.status === "text" && state.kind === "csv" && csvTable && (
        <div className="m-md-table-wrap">
          <table>
            {csvTable.headers.length > 0 && (
              <thead>
                <tr>
                  {csvTable.headers.map((head, idx) => (
                    <th key={idx}>{head}</th>
                  ))}
                </tr>
              </thead>
            )}
            <tbody>
              {csvTable.rows.map((row, rIdx) => (
                <tr key={rIdx}>
                  {row.map((cell, cIdx) => (
                    <td key={cIdx}>{cell}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {state.status === "text" && (state.kind === "code" || state.kind === "text") && (() => {
        const displayCode = formattedMode && formattedText ? formattedText : state.content;
        const highlighted = codeLang !== "plain" ? renderHighlightedCode(displayCode, codeLang) : displayCode;
        return (
          <div className="m-md-code-card">
            <div className="m-md-code-head">
              <span>{ext ? ext.toUpperCase() : "TEXT"}</span>
              <div className="m-md-code-actions">
                {formattedText && (
                  <button
                    type="button"
                    className="m-md-code-copy"
                    onClick={() => setFormattedMode((v) => !v)}
                  >
                    {formattedMode ? tr("原文", "Raw") : tr("格式化", "Format")}
                  </button>
                )}
                <button
                  type="button"
                  className="m-md-code-copy"
                  onClick={() => handleCopyText(displayCode)}
                >
                  {copied ? tr("已复制", "Copied") : tr("复制", "Copy")}
                </button>
              </div>
            </div>
            <pre>
              <code>{highlighted}</code>
            </pre>
            {state.truncated && (
              <p className="m-preview-truncated">{tr("仅预览前 160K 字符，完整内容请下载。", "Showing first 160K characters. Download for the full file.")}</p>
            )}
          </div>
        );
      })()}
    </MobileBottomSheet>
  );
}

export function MobileToolImagePreviewSheet({
  target,
  workstationOnline,
  onClose,
}: {
  target: MobileToolImageTarget | null;
  workstationOnline: boolean;
  onClose: () => void;
}) {
  const { tr } = useI18n();
  const [url, setUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [reloadNonce, setReloadNonce] = useState(0);

  useEffect(() => {
    if (!target) {
      setUrl(null);
      setError("");
      return;
    }
    if (!workstationOnline) {
      setError(tr("电脑离线，暂时无法读取截图。", "This computer is offline. Image unavailable."));
      return;
    }
    let cancelled = false;
    let objectUrl: string | null = null;
    setLoading(true);
    setError("");
    void readMobileToolImageBlob(target)
      .then(({ blob }) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : tr("读取图片失败", "Failed to load image"));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [target, workstationOnline, reloadNonce, tr]);

  return (
    <MobileBottomSheet
      open={Boolean(target)}
      tall
      title={target?.name}
      onClose={onClose}
      footer={target && url ? (
        <div className="m-preview-footer">
          <span className="m-preview-meta">{target.path}</span>
          <a
            href={url}
            download={target.name || "image.png"}
            className="m-btn m-btn-secondary m-btn-sm"
            style={{ textDecoration: "none" }}
          >
            {tr("保存图片", "Save")}
          </a>
        </div>
      ) : undefined}
    >
      {loading && (
        <div className="m-preview-status" role="status">
          <span className="m-spinner is-sm" />
          <span>{tr("正在加载图片…", "Loading image…")}</span>
        </div>
      )}
      {error && (
        <div className="m-preview-fallback">
          <p>{error}</p>
          <button
            type="button"
            className="m-btn m-btn-secondary m-btn-sm"
            disabled={!workstationOnline}
            onClick={() => setReloadNonce((n) => n + 1)}
          >
            {tr("重试", "Retry")}
          </button>
        </div>
      )}
      {url && !loading && (
        <div className="m-preview-media-wrap">
          <img src={url} alt={target?.name || ""} className="m-preview-image" />
        </div>
      )}
    </MobileBottomSheet>
  );
}
