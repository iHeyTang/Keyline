import { MAX_UPLOAD_BYTES } from "../../packages/agent/protocol.ts";

// One complete write per packet. Keep attachment order (including existing
// artifact references), requestId and all other fields in the JSON header.
const MAX_HEADER = 64 * 1024;
export const MAX_UPLOAD_PACKET = MAX_UPLOAD_BYTES + MAX_HEADER + 4;
const methods = new Set(["send", "matter_create", "matter_instruct"]);
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
type Fields = Record<string, unknown>;

export function packUpload(msg: Fields) {
  const args = msg.args as Fields;
  const files = args?.attachments;
  if (msg.type !== "call" || typeof msg.method !== "string" || !methods.has(msg.method)
      || !Array.isArray(files) || !files.length || files.length > 6) return;
  const sizes: number[] = [];
  const attachments = [];
  let total = 0;
  for (const file of files) {
    if (!file || typeof file !== "object" || Array.isArray(file)) return;
    const { base64, ...meta } = file;
    attachments.push(meta);
    if (base64 === undefined) {
      sizes.push(0);
      continue;
    }
    if (typeof base64 !== "string" || !base64 || base64.length % 4) return;
    const size = base64.length / 4 * 3 - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0);
    total += size;
    if (total > MAX_UPLOAD_BYTES) return;
    sizes.push(size);
  }
  if (!total) return;
  const header = encoder.encode(JSON.stringify({ ...msg, args: { ...args, attachments }, sizes }));
  if (header.length > MAX_HEADER) return;
  const packet = new Uint8Array(4 + header.length + total);
  new DataView(packet.buffer).setUint32(0, header.length);
  packet.set(header, 4);
  let pos = 4 + header.length;
  // Limit temporary strings to one block, even for a 16 MiB file.
  try {
    for (const file of files) {
      const src = file.base64;
      if (!src) continue;
      for (let i = 0; i < src.length; i += 32768) {
        const part = atob(src.slice(i, i + 32768));
        for (let j = 0; j < part.length; j++) packet[pos++] = part.charCodeAt(j);
      }
    }
  } catch { return; }
  if (pos === packet.length) return packet;
}

// Consume the RTC fragments in place. Never concatenate another full copy
// of the upload, or execute the write until every byte has been checked.
export function unpackUpload(parts: Uint8Array[]): Fields | undefined {
  const first = parts[0];
  const length = parts.reduce((n, item) => n + item.length, 0);
  if (!first || first.length < 4 || length > MAX_UPLOAD_PACKET) return;
  const size = new DataView(first.buffer, first.byteOffset, 4).getUint32(0);
  if (size > MAX_HEADER || size + 4 >= length || length - size - 4 > MAX_UPLOAD_BYTES) return;
  let index = 0, offset = 4;
  function read(n: number) {
    const block = new Uint8Array(n);
    for (let i = 0; i < n;) {
      const item = parts[index];
      const count = Math.min(n - i, item.length - offset);
      block.set(item.subarray(offset, offset + count), i);
      i += count;
      offset += count;
      if (offset === item.length) {
        parts[index++] = new Uint8Array(0);
        offset = 0;
      }
    }
    return block;
  }
  try {
    const { sizes, ...msg } = JSON.parse(decoder.decode(read(size)));
    const files = msg.args?.attachments;
    if (msg.type !== "call" || !methods.has(msg.method) || !Array.isArray(files) || files.length > 6
        || !Array.isArray(sizes) || sizes.length !== files.length
        || sizes.some(n => !Number.isSafeInteger(n) || n < 0 || n > MAX_UPLOAD_BYTES)
        || sizes.reduce((n, size) => n + size, 0) !== length - size - 4) return;
    for (const [i, file] of files.entries()) {
      if (!file || typeof file !== "object" || Array.isArray(file) || "base64" in file) return;
      let base64 = "";
      // Multiples of three bytes keep padding confined to the final block.
      for (let left = sizes[i]; left > 0; left -= 24576) {
        base64 += btoa(String.fromCharCode(...read(Math.min(left, 24576))));
      }
      if (base64) file.base64 = base64;
    }
    return msg;
  } catch { return; }
}
