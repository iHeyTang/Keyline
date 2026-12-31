import { invokeMobileDeviceWorkspace } from "./mobile-device-routing.ts";
import type { Artifact } from "../../../packages/agent/protocol.ts";
import { detectArtifactPreviewKind, inferPreviewMimeType, type ArtifactPreviewKind } from "../../panels/artifact-preview-model.ts";
import { readRemoteArtifact } from "../../shared/artifact-download.ts";
import { cloudBridge } from "../cloud-bridge.ts";
import type { MobileUploadedAttachment } from "./MobilePrimitives.tsx";

export const MAX_MOBILE_TEXT_PREVIEW_BYTES = 1024 * 1024;
export const MAX_MOBILE_MEDIA_PREVIEW_BYTES = 20 * 1024 * 1024;

export const INLINE_PREVIEW_KINDS = new Set<ArtifactPreviewKind>([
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

// Relay uploads do not retain the original Blob. Keep it only for the lifetime
// of the draft attachment, outside of anything that crosses the RPC boundary.
export const mobileDraftImages = new WeakMap<MobileUploadedAttachment, Blob>();

export async function readMobileArtifactForPreview(artifactId: string, maxBytes = Infinity, signal?: AbortSignal, deviceId?: string): Promise<{
  name: string;
  mimeType: string;
  size: number;
  blob: Blob;
}> {
  const ensureCurrent = cloudBridge.captureWorkstation();
  const { meta, blob } = await readRemoteArtifact(artifactId, async <T,>(method: string, args: Record<string, unknown>) => {
    signal?.throwIfAborted();
    ensureCurrent();
    const result = await invokeMobileDeviceWorkspace<T>(method, args, deviceId);
    ensureCurrent();
    signal?.throwIfAborted();
    if (method === "artifact_get" && Number((result as { size?: number } | null)?.size) > maxBytes) {
      throw new Error("Attachment exceeds the preview size limit.");
    }
    return result;
  });
  return {
    name: meta.name || `artifact-${artifactId}`,
    mimeType: inferPreviewMimeType({ name: meta.name || "", mimeType: meta.mimeType || blob.type || "" }),
    size: meta.size,
    blob,
  };
}
