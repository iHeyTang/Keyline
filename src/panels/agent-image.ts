import { invoke } from "@tauri-apps/api/core";
import { fileExtension, inferPreviewMimeType } from "./artifact-preview-model";

export function artifactStreamUrl(artifact: { id: string; name: string }): string {
  const isWin = typeof navigator !== "undefined" && navigator.platform.startsWith("Win");
  const origin = isWin ? "http://keyline-artifact.localhost" : "keyline-artifact://localhost";
  const ext = fileExtension(artifact.name);
  const tail = ext ? `file.${ext}` : "file";
  return `${origin}/${encodeURIComponent(artifact.id)}/${tail}`;
}

const MAX_ARTIFACT_BYTES = 16 * 1024 * 1024;
const CHUNK_BYTES = 512 * 1024;
const CACHE_MAX_ENTRIES = 20;
const CACHE_MAX_BYTES = 64 * 1024 * 1024;

interface CachedArtifactBytes {
  bytes: Uint8Array;
  size: number;
}

const artifactBytesCache = new Map<string, CachedArtifactBytes>();
let cachedTotalBytes = 0;

function rememberArtifactBytes(id: string, bytes: Uint8Array) {
  const existing = artifactBytesCache.get(id);
  if (existing) {
    cachedTotalBytes -= existing.size;
    artifactBytesCache.delete(id);
  }
  artifactBytesCache.set(id, { bytes, size: bytes.byteLength });
  cachedTotalBytes += bytes.byteLength;
  while (artifactBytesCache.size > CACHE_MAX_ENTRIES || cachedTotalBytes > CACHE_MAX_BYTES) {
    const oldestKey = artifactBytesCache.keys().next().value;
    if (!oldestKey || oldestKey === id) break;
    const removed = artifactBytesCache.get(oldestKey);
    if (removed) cachedTotalBytes -= removed.size;
    artifactBytesCache.delete(oldestKey);
  }
}

export async function readAgentArtifactBytes(
  artifact: { id: string; name: string; mimeType: string; size: number },
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (!artifact.size || artifact.size > MAX_ARTIFACT_BYTES) {
    throw new Error("文件超出 16 MiB 在线预览限制，请保存到本地查看。");
  }
  const hit = artifactBytesCache.get(artifact.id);
  if (hit && hit.size === artifact.size) {
    // Refresh LRU position
    artifactBytesCache.delete(artifact.id);
    artifactBytesCache.set(artifact.id, hit);
    return hit.bytes;
  }

  const out = new Uint8Array(artifact.size);
  let offset = 0;
  while (offset < artifact.size) {
    signal?.throwIfAborted();
    const { base64 } = await invoke<{ base64: string }>("agent_artifact_read", {
      id: artifact.id,
      offset,
      length: Math.min(CHUNK_BYTES, artifact.size - offset),
    });
    const binary = atob(base64);
    const len = binary.length;
    if (!len || offset + len > artifact.size) {
      throw new Error("无法完整读取文件内容。");
    }
    for (let i = 0; i < len; i += 1) {
      out[offset + i] = binary.charCodeAt(i);
    }
    offset += len;
  }
  rememberArtifactBytes(artifact.id, out);
  return out;
}

export async function readAgentArtifactBlob(
  artifact: { id: string; name: string; mimeType: string; size: number },
  signal?: AbortSignal,
): Promise<Blob> {
  const bytes = await readAgentArtifactBytes(artifact, signal);
  const type = inferPreviewMimeType(artifact);
  return new Blob([bytes.slice().buffer], { type });
}

export async function readAgentImage(
  image: { id: string; name: string; mimeType: string; size: number },
  signal?: AbortSignal,
): Promise<File> {
  const bytes = await readAgentArtifactBytes(image, signal);
  return new File([bytes.slice().buffer], image.name, { type: inferPreviewMimeType(image) });
}
