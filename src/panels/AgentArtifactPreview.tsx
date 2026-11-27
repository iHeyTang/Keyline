import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import type { Artifact } from "../../packages/agent/protocol.ts";
import { Button, Card, Tooltip } from "../../packages/ui/index.js";
import { AgentMarkdown } from "./AgentMarkdown";
import { AgentVisual } from "./AgentVisual";
import { visualSourceLimit } from "./agent-visual-source";
import { readAgentImage } from "./agent-image";
import "../../packages/ui/tooltip.css";
import "../../packages/ui/card.css";
import "./agent-artifact.css";

export type AgentArtifactFile = Pick<Artifact, "id" | "name" | "mimeType" | "size">;

const TEXT_PREVIEW_BYTES = 64 * 1024;
const imageTypes = /^image\/(png|jpeg|gif|webp|avif|bmp|tiff|heic|heif|x-icon|vnd\.microsoft\.icon)$/;

function previewKind({ mimeType, name }: AgentArtifactFile) {
  if (imageTypes.test(mimeType)) return "image";
  if (/\.(?:vl|vega-lite|vegalite)\.json$/i.test(name) || /^application\/vnd\.vegalite(?:\.v\d+)?\+json$/i.test(mimeType)) return "vega-lite";
  if (/\.(?:mmd|mermaid)$/i.test(name) || mimeType === "text/vnd.mermaid") return "mermaid";
  if (mimeType === "text/markdown" || mimeType === "text/x-markdown") return "markdown";
  if (mimeType.startsWith("text/") || mimeType === "application/json" || mimeType.endsWith("+json")) return "text";
  return "unsupported";
}

function fileDetails(file: AgentArtifactFile) {
  const suffix = file.name.match(/\.([a-z0-9]{1,8})$/i)?.[1].toUpperCase();
  const kind = previewKind(file);
  const type = kind === "markdown" ? "Markdown 文档" : kind === "vega-lite" ? "Vega-Lite 图表" : kind === "mermaid" ? "Mermaid 图解"
    : file.mimeType === "text/plain" ? "文本文档"
    : imageTypes.test(file.mimeType) ? (suffix ?? file.mimeType.slice(6).toUpperCase()) + " 图片"
    : suffix ? suffix + " 文件" : file.mimeType;
  const size = file.size < 1024 ? `${file.size} B`
    : file.size < 1024 * 1024 ? `${Number((file.size / 1024).toFixed(1))} KiB`
    : `${Number((file.size / (1024 * 1024)).toFixed(1))} MiB`;
  return `${type} · ${size}`;
}

function FileMark({ file }: { file: AgentArtifactFile }) {
  return <span className="agent-file-mark" aria-hidden="true">
    <svg width="21" height="21" viewBox="0 0 20 20" fill="none"
      stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5.5 2.5H11l4.5 4.5v9a1.5 1.5 0 0 1-1.5 1.5H5.5A1.5 1.5 0 0 1 4 16V4a1.5 1.5 0 0 1 1.5-1.5Z" />
      <path d="M10.75 2.75v3A1.5 1.5 0 0 0 12.25 7.25h3" />
      <path d={imageTypes.test(file.mimeType) ? "m6.5 13.5 2.75-3 1.75 2 1-1 1.5 2"
        : "M6.75 10.5h5.75m-5.75 2.75h3.75"} />
    </svg>
  </span>;
}

function SaveGlyph() {
  return <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="none"
    stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
    <path d="M8 2v7.5m-3-3 3 3 3-3M2.5 10.5v2a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-2" />
  </svg>;
}

export function AgentArtifactCard({ artifact, onOpenPreview }: {
  artifact: AgentArtifactFile;
  onOpenPreview(artifact: AgentArtifactFile): void;
}) {
  return <Card className="agent-file-card">
    <button type="button" className="agent-file-open" aria-label={`预览 ${artifact.name}`}
      onClick={() => onOpenPreview(artifact)}>
      <FileMark file={artifact} />
      <span className="agent-file-meta"><strong title={artifact.name}>{artifact.name}</strong><small>{fileDetails(artifact)}</small></span>
    </button>
    <SaveArtifact file={artifact} compact />
  </Card>;
}

type Preview = { kind: "image"; url: string } | { kind: "text"; text: string; truncated: boolean } | { kind: "error"; message: string };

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

interface PreviewProps {
  artifact: AgentArtifactFile;
  onOpenLink(href: string): void;
}

export function AgentArtifactPreview({ artifact, onOpenLink }: PreviewProps) {
  // A different file starts with its own read, save state, and scroll position.
  return <FilePreview key={artifact.id} artifact={artifact} onOpenLink={onOpenLink} />;
}

function FilePreview({ artifact, onOpenLink }: PreviewProps) {
  const [preview, setPreview] = useState<Preview>();
  const [retry, setRetry] = useState(0);
  const { id, name, mimeType, size } = artifact;
  const kind = previewKind(artifact);
  // A source character may occupy up to four UTF-8 bytes in the saved file.
  const previewBytes = kind === "vega-lite" || kind === "mermaid"
    ? visualSourceLimit[kind] * 4 : TEXT_PREVIEW_BYTES;

  useEffect(() => {
    if (kind === "unsupported") return;
    const controller = new AbortController();
    let imageUrl: string | undefined;
    async function read() {
      setPreview(undefined);
      try {
        if (kind === "image") {
          const image = await readAgentImage({ id, name, mimeType, size }, controller.signal);
          if (controller.signal.aborted) return;
          imageUrl = URL.createObjectURL(image);
          setPreview({ kind: "image", url: imageUrl });
        } else {
          const { base64, nextOffset } = await invoke<{ base64: string; nextOffset: number | null }>(
            "agent_artifact_read", { id, offset: 0, length: previewBytes });
          if (controller.signal.aborted) return;
          const bytes = Uint8Array.from(atob(base64), (ch) => ch.charCodeAt(0));
          const truncated = nextOffset != null;
          const text = new TextDecoder().decode(bytes, { stream: truncated });
          setPreview({ kind: "text", text, truncated });
        }
      } catch (error) {
        if (!controller.signal.aborted) setPreview({ kind: "error", message: errorText(error, "读取文件失败。") });
      }
    }
    void read();
    return () => {
      controller.abort();
      if (imageUrl) URL.revokeObjectURL(imageUrl);
    };
  }, [id, name, mimeType, size, kind, previewBytes, retry]);

  return <section className="agent-file-preview" aria-label={`预览 ${name}`}>
    <header className="agent-file-header">
      <FileMark file={artifact} />
      <div className="agent-file-meta"><strong>{name}</strong><small>{fileDetails(artifact)}</small></div>
      <SaveArtifact file={artifact} />
    </header>
    <div className="agent-file-content" data-image={preview?.kind === "image" || undefined} tabIndex={0} role="region" aria-label="文件内容">
      {kind === "unsupported" ? <p role="status">这个格式可以保存到电脑后打开。</p>
        : !preview ? <p role="status">正在读取文件…</p>
        : preview.kind === "error" ? <div className="agent-file-notice" role="alert">
          <span>{preview.message}</span>
          <Button variant="text" onClick={() => setRetry((n) => n + 1)}>重试</Button>
        </div>
        : preview.kind === "image" ? <img src={preview.url} alt={name}
          onError={() => setPreview({ kind: "error", message: "图片无法显示，可以保存后打开。" })} />
        : !preview.text ? <p>文件为空。</p>
        : (kind === "mermaid" || kind === "vega-lite") && !preview.truncated
          ? <AgentVisual visual={{ kind, source: preview.text }} />
        : <article className="agent-file-document">
          {kind === "markdown" ? <AgentMarkdown text={preview.text} incomplete={false} onOpenLink={onOpenLink} />
            : <pre data-plain-text={mimeType === "text/plain" || undefined}>{preview.text}</pre>}
          {preview.truncated && <p className="agent-file-notice">已显示前 {previewBytes / 1024} KiB，保存文件可查看全部内容。</p>}
        </article>}
    </div>
  </section>;
}
