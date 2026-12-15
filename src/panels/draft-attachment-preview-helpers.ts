import { fileExtension } from "./artifact-preview-model.ts";

export interface DraftAttachmentTarget {
  id: string;
  name: string;
  type?: string;
  size?: number;
  file?: File;
  contextId?: string;
  artifactId?: string;
  nativeId?: string;
  base64?: string;
  previewUrl?: string;
  textExcerpt?: string;
  truncated?: boolean;
}

export function draftAttachmentStreamUrl(target: {
  contextId: string;
  id: string;
  name: string;
}): string {
  const isWin = typeof navigator !== "undefined" && navigator.platform.startsWith("Win");
  const origin = isWin ? "http://keyline-artifact.localhost" : "keyline-artifact://localhost";
  const ext = fileExtension(target.name);
  const tail = ext ? `file.${ext}` : "file";
  const params = new URLSearchParams();
  params.set("contextId", target.contextId);
  params.set("id", target.id);
  return `${origin}/_draft/${tail}?${params.toString()}`;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let text = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    text += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(text);
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}
