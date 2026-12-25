import { invoke } from "@tauri-apps/api/core";
import type { WorkspaceFileChunk, WorkspaceFileScope } from "../../packages/agent/protocol.ts";
import { tr } from "../shared/i18n.ts";
import { fileManagerName } from "../shared/platform-copy.ts";
import { fileExtension, inferPreviewMimeType } from "./artifact-preview-model";
import {
  base64ToBytes,
  bytesToBase64,
  draftAttachmentStreamUrl,
  type DraftAttachmentTarget,
} from "./draft-attachment-preview-helpers";

export {
  base64ToBytes,
  bytesToBase64,
  draftAttachmentStreamUrl,
  type DraftAttachmentTarget,
};

export interface WorkspaceFileTarget {
  scope: WorkspaceFileScope;
  agentId?: string;
  taskId?: string;
  orgId?: string;
  projectId?: string;
  rootKey?: string;
  rootPath?: string;
  relativePath: string;
  name: string;
  mimeType: string;
  size: number;
  updatedAt?: number;
}

export interface ToolImageTarget {
  runId: string;
  toolCallId?: string;
  path: string;
  name: string;
  mimeType?: string;
}

export function toolImageStreamUrl(target: ToolImageTarget): string {
  const isWin = typeof navigator !== "undefined" && navigator.platform.startsWith("Win");
  const origin = isWin ? "http://keyline-artifact.localhost" : "keyline-artifact://localhost";
  const ext = fileExtension(target.name) || fileExtension(target.path);
  const tail = ext ? `file.${ext}` : "file.png";
  const params = new URLSearchParams();
  params.set("runId", target.runId);
  if (target.toolCallId) params.set("toolCallId", target.toolCallId);
  params.set("path", target.path);
  return `${origin}/_tool_img/${tail}?${params.toString()}`;
}

export function artifactStreamUrl(artifact: { id: string; name: string }): string {
  const isWin = typeof navigator !== "undefined" && navigator.platform.startsWith("Win");
  const origin = isWin ? "http://keyline-artifact.localhost" : "keyline-artifact://localhost";
  const ext = fileExtension(artifact.name);
  const tail = ext ? `file.${ext}` : "file";
  return `${origin}/${encodeURIComponent(artifact.id)}/${tail}`;
}

export function artifactPosterUrl(artifact: { id: string }): string {
  const isWin = typeof navigator !== "undefined" && navigator.platform.startsWith("Win");
  const origin = isWin ? "http://keyline-artifact.localhost" : "keyline-artifact://localhost";
  return `${origin}/_poster/${encodeURIComponent(artifact.id)}.jpg`;
}

export function workspaceFileStreamUrl(target: WorkspaceFileTarget): string {
  const isWin = typeof navigator !== "undefined" && navigator.platform.startsWith("Win");
  const origin = isWin ? "http://keyline-artifact.localhost" : "keyline-artifact://localhost";
  const ext = fileExtension(target.name);
  const tail = ext ? `file.${ext}` : "file";
  const params = new URLSearchParams();
  params.set("scope", target.scope);
  if (target.agentId) params.set("agentId", target.agentId);
  if (target.taskId) params.set("taskId", target.taskId);
  if (target.orgId) params.set("orgId", target.orgId);
  if (target.projectId) params.set("projectId", target.projectId);
  if (target.rootKey) params.set("rootKey", target.rootKey);
  if (target.rootPath) params.set("rootPath", target.rootPath);
  params.set("path", target.relativePath);
  if (target.updatedAt) params.set("v", String(target.updatedAt));
  return `${origin}/_ws/${tail}?${params.toString()}`;
}

export function workspaceFilePosterUrl(target: WorkspaceFileTarget): string {
  const isWin = typeof navigator !== "undefined" && navigator.platform.startsWith("Win");
  const origin = isWin ? "http://keyline-artifact.localhost" : "keyline-artifact://localhost";
  const params = new URLSearchParams();
  params.set("scope", target.scope);
  if (target.agentId) params.set("agentId", target.agentId);
  if (target.taskId) params.set("taskId", target.taskId);
  if (target.orgId) params.set("orgId", target.orgId);
  if (target.projectId) params.set("projectId", target.projectId);
  if (target.rootKey) params.set("rootKey", target.rootKey);
  if (target.rootPath) params.set("rootPath", target.rootPath);
  params.set("path", target.relativePath);
  if (target.updatedAt) params.set("v", String(target.updatedAt));
  return `${origin}/_ws_poster/poster.jpg?${params.toString()}`;
}

export async function readWorkspaceFileSliceRpc(
  target: Pick<WorkspaceFileTarget, "scope" | "agentId" | "taskId" | "orgId" | "projectId" | "rootKey" | "rootPath" | "relativePath">,
  offset = 0,
  length = 256 * 1024,
): Promise<WorkspaceFileChunk> {
  return invoke<WorkspaceFileChunk>("agent_workspace_rpc", {
    method: "workspace_file_read",
    args: {
      scope: target.scope,
      ...(target.agentId ? { agentId: target.agentId } : {}),
      ...(target.taskId ? { taskId: target.taskId } : {}),
      ...(target.orgId ? { orgId: target.orgId } : {}),
      ...(target.projectId ? { projectId: target.projectId } : {}),
      ...(target.rootKey ? { rootKey: target.rootKey } : {}),
      ...(target.rootPath ? { rootPath: target.rootPath } : {}),
      relativePath: target.relativePath,
      offset,
      length,
    },
  });
}

export const MAX_IN_MEMORY_PREVIEW_BYTES = 64 * 1024 * 1024;
const CHUNK_BYTES = 512 * 1024;
const CACHE_MAX_ENTRIES = 20;
const CACHE_MAX_BYTES = 128 * 1024 * 1024;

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
  if (!artifact.size || artifact.size > MAX_IN_MEMORY_PREVIEW_BYTES) {
    throw new Error(tr(
      "文件超出 64 MiB 浏览器内存展开上限，请点击「系统打开」或「保存」查看。",
      'File exceeds the 64 MiB in-browser preview limit. Click "Open in System" or "Save" to view it.',
    ));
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
      throw new Error(tr("无法完整读取文件内容。", "Unable to read the full file contents."));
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

export async function readWorkspaceFileBytes(
  target: WorkspaceFileTarget,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (!target.size || target.size > MAX_IN_MEMORY_PREVIEW_BYTES) {
    throw new Error(tr(
      "文件超出 64 MiB 浏览器内存展开上限，请用系统应用打开或在{fm}中查看。",
      "File exceeds the 64 MiB in-browser preview limit. Open it with a system app or reveal it in {fm}.",
      { fm: fileManagerName() },
    ));
  }
  const cacheKey = `ws:${target.scope}:${target.agentId ?? ""}:${target.taskId ?? ""}:${target.orgId ?? ""}:${target.projectId ?? ""}:${target.rootKey ?? ""}:${target.rootPath ?? ""}:${target.relativePath}:${target.updatedAt ?? 0}`;
  const hit = artifactBytesCache.get(cacheKey);
  if (hit && hit.size === target.size) {
    artifactBytesCache.delete(cacheKey);
    artifactBytesCache.set(cacheKey, hit);
    return hit.bytes;
  }

  const out = new Uint8Array(target.size);
  let offset = 0;
  while (offset < target.size) {
    signal?.throwIfAborted();
    const { base64 } = await readWorkspaceFileSliceRpc(
      target,
      offset,
      Math.min(CHUNK_BYTES, target.size - offset),
    );
    const binary = atob(base64);
    const len = binary.length;
    if (!len || offset + len > target.size) {
      throw new Error(tr("无法完整读取工作区文件内容。", "Unable to read the full workspace file contents."));
    }
    for (let i = 0; i < len; i += 1) {
      out[offset + i] = binary.charCodeAt(i);
    }
    offset += len;
  }
  rememberArtifactBytes(cacheKey, out);
  return out;
}

export async function readWorkspaceFileBlob(
  target: WorkspaceFileTarget,
  signal?: AbortSignal,
): Promise<Blob> {
  const bytes = await readWorkspaceFileBytes(target, signal);
  const type = inferPreviewMimeType(target);
  return new Blob([bytes.slice().buffer], { type });
}

interface ToolImageSliceResponse {
  name: string;
  mimeType: string;
  size: number;
  offset: number;
  nextOffset: number | null;
  base64: string;
}

export async function readToolImageSliceRpc(
  target: Pick<ToolImageTarget, "runId" | "toolCallId" | "path">,
  offset = 0,
  length = CHUNK_BYTES,
): Promise<ToolImageSliceResponse> {
  return invoke<ToolImageSliceResponse>("agent_workspace_rpc", {
    method: "run_tool_image_read",
    args: {
      runId: target.runId,
      ...(target.toolCallId ? { toolCallId: target.toolCallId } : {}),
      path: target.path,
      offset,
      length,
    },
  });
}

export async function readToolImageBytes(
  target: ToolImageTarget,
  signal?: AbortSignal,
): Promise<{ bytes: Uint8Array; name: string; mimeType: string }> {
  const cacheKey = `tool-img:${target.runId}:${target.toolCallId ?? ""}:${target.path}`;
  const hit = artifactBytesCache.get(cacheKey);
  if (hit) {
    artifactBytesCache.delete(cacheKey);
    artifactBytesCache.set(cacheKey, hit);
    return {
      bytes: hit.bytes,
      name: target.name,
      mimeType: inferPreviewMimeType({ name: target.name, mimeType: target.mimeType || "" }),
    };
  }

  let offset = 0;
  let totalSize = 0;
  let resolvedName = target.name;
  let resolvedMime = target.mimeType || "";
  const chunks: Uint8Array[] = [];

  for (;;) {
    signal?.throwIfAborted();
    const res = await readToolImageSliceRpc(target, offset, CHUNK_BYTES);
    totalSize = res.size;
    if (res.name) resolvedName = res.name;
    if (res.mimeType) resolvedMime = res.mimeType;
    if (!totalSize || totalSize > MAX_IN_MEMORY_PREVIEW_BYTES) {
      throw new Error(tr("图片超出 64 MiB 浏览器内存展开上限。", "Image exceeds the 64 MiB in-browser preview limit."));
    }
    const binary = atob(res.base64);
    const chunk = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      chunk[i] = binary.charCodeAt(i);
    }
    chunks.push(chunk);
    if (res.nextOffset == null || res.nextOffset <= offset) break;
    offset = res.nextOffset;
  }

  const out = new Uint8Array(chunks.reduce((sum, c) => sum + c.byteLength, 0));
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  rememberArtifactBytes(cacheKey, out);
  const mimeType = inferPreviewMimeType({ name: resolvedName, mimeType: resolvedMime });
  return { bytes: out, name: resolvedName, mimeType };
}

export async function readToolImageBlob(
  target: ToolImageTarget,
  signal?: AbortSignal,
): Promise<Blob> {
  const { bytes, mimeType } = await readToolImageBytes(target, signal);
  return new Blob([bytes.slice().buffer], { type: mimeType });
}

interface DraftAttachmentSliceResponse {
  name: string;
  mimeType: string;
  size: number;
  offset: number;
  nextOffset: number | null;
  base64: string;
}

export async function readDraftAttachmentSliceRpc(
  target: { contextId: string; id: string },
  offset = 0,
  length = 256 * 1024,
): Promise<DraftAttachmentSliceResponse> {
  return invoke<DraftAttachmentSliceResponse>("agent_draft_attachment_read", {
    contextId: target.contextId,
    id: target.id,
    offset,
    length,
  });
}

export async function readDraftAttachmentBytes(
  target: { contextId: string; id: string; name: string; mimeType?: string; size?: number },
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (target.size && target.size > MAX_IN_MEMORY_PREVIEW_BYTES) {
    throw new Error(tr(
      "文件超出 64 MiB 浏览器内存展开上限，请点击「系统打开」查看。",
      'File exceeds the 64 MiB in-browser preview limit. Click "Open in System" to view it.',
    ));
  }
  const cacheKey = `draft:${target.contextId}:${target.id}`;
  const hit = artifactBytesCache.get(cacheKey);
  if (hit && (!target.size || hit.size === target.size)) {
    artifactBytesCache.delete(cacheKey);
    artifactBytesCache.set(cacheKey, hit);
    return hit.bytes;
  }

  let offset = 0;
  let totalSize = target.size ?? 0;
  const chunks: Uint8Array[] = [];

  for (;;) {
    signal?.throwIfAborted();
    const res = await readDraftAttachmentSliceRpc(
      { contextId: target.contextId, id: target.id },
      offset,
      CHUNK_BYTES,
    );
    totalSize = res.size;
    if (!totalSize || totalSize > MAX_IN_MEMORY_PREVIEW_BYTES) {
      throw new Error(tr(
        "文件超出 64 MiB 浏览器内存展开上限，请点击「系统打开」查看。",
        'File exceeds the 64 MiB in-browser preview limit. Click "Open in System" to view it.',
      ));
    }
    const chunk = base64ToBytes(res.base64);
    chunks.push(chunk);
    if (res.nextOffset == null || res.nextOffset <= offset) break;
    offset = res.nextOffset;
  }

  const out = new Uint8Array(chunks.reduce((sum, c) => sum + c.byteLength, 0));
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  rememberArtifactBytes(cacheKey, out);
  return out;
}

export async function readDraftAttachmentBlob(
  target: { contextId: string; id: string; name: string; mimeType?: string; size?: number },
  signal?: AbortSignal,
): Promise<Blob> {
  const bytes = await readDraftAttachmentBytes(target, signal);
  const type = inferPreviewMimeType({ name: target.name, mimeType: target.mimeType || "" });
  return new Blob([bytes.slice().buffer], { type });
}
