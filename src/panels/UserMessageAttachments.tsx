import { isTauri } from "@tauri-apps/api/core";
import { useState } from "react";
import { useI18n } from "../shared/i18n";
import { artifactPosterUrl } from "./agent-image";
import {
  FileTypeIcon,
  useArtifactMediaSource,
  type AgentArtifactFile,
} from "./AgentArtifactPreview";
import {
  detectArtifactPreviewKind,
  formatArtifactSize,
} from "./artifact-preview-model";
import { stripLegacyAttachmentDisplayText } from "../shared/matter-queue-dock";

export { stripLegacyAttachmentDisplayText };

function UserImageThumb({
  artifact,
  single,
  onOpenPreview,
}: {
  artifact: AgentArtifactFile;
  single: boolean;
  onOpenPreview(artifact: AgentArtifactFile): void;
}) {
  const { tr } = useI18n();
  const { url, stage, handleMediaError } = useArtifactMediaSource(artifact, true);
  const [loaded, setLoaded] = useState(false);

  return (
    <button
      type="button"
      className="pp-user-image-thumb"
      data-single={single || undefined}
      data-loaded={loaded || undefined}
      data-failed={stage === "failed" || undefined}
      title={tr("查看图片 {name}", "View image {name}", { name: artifact.name })}
      aria-label={tr("预览图片 {name}", "Preview image {name}", { name: artifact.name })}
      onClick={() => onOpenPreview(artifact)}
    >
      {url && stage !== "failed" ? (
        <img
          key={url}
          src={url}
          alt={artifact.name}
          loading="lazy"
          onLoad={() => setLoaded(true)}
          onError={handleMediaError}
        />
      ) : stage === "failed" ? (
        <span className="pp-user-image-fallback">
          <FileTypeIcon kind="image" />
          <span>{artifact.name}</span>
        </span>
      ) : (
        <span className="pp-user-image-loading" role="status" aria-label={tr("正在加载图片", "Loading image")} />
      )}
      {stage !== "failed" && (
        <span className="pp-user-image-caption">{artifact.name}</span>
      )}
    </button>
  );
}

function UserVideoThumb({
  artifact,
  single,
  onOpenPreview,
}: {
  artifact: AgentArtifactFile;
  single: boolean;
  onOpenPreview(artifact: AgentArtifactFile): void;
}) {
  const { tr } = useI18n();
  const posterUrl = artifactPosterUrl(artifact);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);

  if (failed) {
    return (
      <button
        type="button"
        className="pp-user-file-chip"
        title={tr("预览 {name}", "Preview {name}", { name: artifact.name })}
        aria-label={tr("预览附件 {name}", "Preview attachment {name}", { name: artifact.name })}
        onClick={() => onOpenPreview(artifact)}
      >
        <span className="pp-user-file-chip-icon" aria-hidden="true">
          <FileTypeIcon kind="video" />
        </span>
        <span className="pp-user-file-chip-name">{artifact.name}</span>
        {artifact.size > 0 && (
          <span className="pp-user-file-chip-size">{formatArtifactSize(artifact.size)}</span>
        )}
      </button>
    );
  }

  return (
    <button
      type="button"
      className="pp-user-image-thumb pp-user-video-thumb"
      data-single={single || undefined}
      data-loaded={loaded || undefined}
      title={tr("查看视频 {name}", "View video {name}", { name: artifact.name })}
      aria-label={tr("预览视频 {name}", "Preview video {name}", { name: artifact.name })}
      onClick={() => onOpenPreview(artifact)}
    >
      <img
        key={posterUrl}
        src={posterUrl}
        alt={artifact.name}
        loading="lazy"
        onLoad={() => setLoaded(true)}
        onError={() => setFailed(true)}
      />
      <span className="pp-user-video-play" aria-hidden="true">
        <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor">
          <path d="M4.3 2.9c0-.8.86-1.3 1.56-.9l7.7 4.45c.7.4.7 1.4 0 1.8l-7.7 4.45c-.7.4-1.56-.1-1.56-.9V2.9Z" />
        </svg>
      </span>
      <span className="pp-user-image-caption">{artifact.name}</span>
    </button>
  );
}

export function UserMessageAttachments({
  attachments,
  onOpenPreview,
}: {
  attachments: AgentArtifactFile[];
  onOpenPreview(artifact: AgentArtifactFile): void;
}) {
  const { tr } = useI18n();
  if (!attachments.length) return null;

  const tauri = isTauri();
  const visualMedia: { artifact: AgentArtifactFile; kind: "image" | "video" }[] = [];
  const files: AgentArtifactFile[] = [];
  for (const att of attachments) {
    const kind = detectArtifactPreviewKind(att);
    if (kind === "image") {
      visualMedia.push({ artifact: att, kind: "image" });
    } else if (kind === "video" && tauri && /\.(?:mp4|m4v|mov|3gp)$/i.test(att.name)) {
      visualMedia.push({ artifact: att, kind: "video" });
    } else {
      files.push(att);
    }
  }

  return (
    <div className="pp-user-attachments">
      {visualMedia.length > 0 && (
        <div className="pp-user-image-strip" data-count={visualMedia.length === 1 ? "1" : "many"}>
          {visualMedia.map(({ artifact, kind }) => (
            kind === "video" ? (
              <UserVideoThumb
                key={artifact.id}
                artifact={artifact}
                single={visualMedia.length === 1}
                onOpenPreview={onOpenPreview}
              />
            ) : (
              <UserImageThumb
                key={artifact.id}
                artifact={artifact}
                single={visualMedia.length === 1}
                onOpenPreview={onOpenPreview}
              />
            )
          ))}
        </div>
      )}
      {files.length > 0 && (
        <div className="pp-user-file-strip">
          {files.map((file) => {
            const kind = detectArtifactPreviewKind(file);
            return (
              <button
                key={file.id}
                type="button"
                className="pp-user-file-chip"
                title={tr("预览 {name}", "Preview {name}", { name: file.name })}
                aria-label={tr("预览附件 {name}", "Preview attachment {name}", { name: file.name })}
                onClick={() => onOpenPreview(file)}
              >
                <span className="pp-user-file-chip-icon" aria-hidden="true">
                  <FileTypeIcon kind={kind} />
                </span>
                <span className="pp-user-file-chip-name">{file.name}</span>
                {file.size > 0 && (
                  <span className="pp-user-file-chip-size">{formatArtifactSize(file.size)}</span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
