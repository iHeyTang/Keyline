import { useState } from "react";
import {
  FileTypeIcon,
  useArtifactMediaSource,
  type AgentArtifactFile,
} from "./AgentArtifactPreview";
import {
  detectArtifactPreviewKind,
  formatArtifactSize,
} from "./artifact-preview-model";

const LEGACY_ATTACHMENT_SUFFIX_RE = /(?:\r?\n){1,2}\[附件[：:][^\]]+\]\s*$/u;
const LEGACY_ATTACHMENT_ONLY_RE = /^\[附件[：:][^\]]+\]\s*$/u;
const SYNTHETIC_ATTACHMENT_PROMPT_RE = /^(?:附上\s+.+?，请结合这些文件继续推进。|请结合附件继续推进。)$/u;

/**
 * Strips redundant legacy `[附件：...]` suffix or auto-generated attachment placeholder text
 * when the structured attachments are rendered directly alongside the user bubble.
 */
export function stripLegacyAttachmentDisplayText(
  text: string,
  hasAttachments: boolean,
  emptyTextFlag?: boolean,
): string {
  if (!hasAttachments) return text;
  if (emptyTextFlag) return "";
  const trimmed = text.trim();
  if (!trimmed) return "";
  if (LEGACY_ATTACHMENT_ONLY_RE.test(trimmed) || SYNTHETIC_ATTACHMENT_PROMPT_RE.test(trimmed)) {
    return "";
  }
  return trimmed.replace(LEGACY_ATTACHMENT_SUFFIX_RE, "").trimEnd();
}

function UserImageThumb({
  artifact,
  single,
  onOpenPreview,
}: {
  artifact: AgentArtifactFile;
  single: boolean;
  onOpenPreview(artifact: AgentArtifactFile): void;
}) {
  const { url, stage, handleMediaError } = useArtifactMediaSource(artifact, true);
  const [loaded, setLoaded] = useState(false);

  return (
    <button
      type="button"
      className="pp-user-image-thumb"
      data-single={single || undefined}
      data-loaded={loaded || undefined}
      data-failed={stage === "failed" || undefined}
      title={`查看图片 ${artifact.name}`}
      aria-label={`预览图片 ${artifact.name}`}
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
        <span className="pp-user-image-loading" role="status" aria-label="正在加载图片" />
      )}
      {stage !== "failed" && (
        <span className="pp-user-image-caption">{artifact.name}</span>
      )}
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
  if (!attachments.length) return null;

  const images: AgentArtifactFile[] = [];
  const files: AgentArtifactFile[] = [];
  for (const att of attachments) {
    if (detectArtifactPreviewKind(att) === "image") {
      images.push(att);
    } else {
      files.push(att);
    }
  }

  return (
    <div className="pp-user-attachments">
      {images.length > 0 && (
        <div className="pp-user-image-strip" data-count={images.length === 1 ? "1" : "many"}>
          {images.map((img) => (
            <UserImageThumb
              key={img.id}
              artifact={img}
              single={images.length === 1}
              onOpenPreview={onOpenPreview}
            />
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
                title={`预览 ${file.name}`}
                aria-label={`预览附件 ${file.name}`}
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
