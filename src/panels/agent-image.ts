import { invoke } from "@tauri-apps/api/core";

export async function readAgentImage(image: { id: string; name: string; mimeType: string; size: number }, signal?: AbortSignal) {
  if (!image.size || image.size > 16 * 1024 * 1024) throw new Error("图片超出读取限制。");
  const parts: ArrayBuffer[] = [];
  let offset = 0;
  while (offset < image.size) {
    signal?.throwIfAborted();
    const { base64 } = await invoke<{ base64: string }>("agent_artifact_read", {
      id: image.id, offset, length: Math.min(256 * 1024, image.size - offset),
    });
    const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
    if (!bytes.length || offset + bytes.length > image.size) throw new Error("无法完整读取图片。");
    parts.push(bytes.buffer);
    offset += bytes.length;
  }
  return new File(parts, image.name, { type: image.mimeType });
}
