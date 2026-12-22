// The desktop transport also imports this module. Keep it free of browser state.
export const ARTIFACT_BINARY = "workspace_artifact_binary.v1";
export const MAX_SLICE = 1024 * 1024;
type ArtifactInfo = { id: string; size: number; name?: string; mimeType?: string };
type Part = {
  artifact?: ArtifactInfo; offset?: number; nextOffset: number | null;
  total?: number; bytes?: Uint8Array; base64?: string;
};
type Read = <T>(method: string, args: Record<string, unknown>) => Promise<T>;
function incomplete(): never { throw new Error("文件内容不完整，请重新下载。"); }

export async function binaryArtifactResponse(response: Response) {
  const integer = (key: string) => {
    const value = response.headers.get("X-Keyline-" + key);
    if (value == null || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) incomplete();
    return Number(value);
  };
  const offset = integer("Offset");
  const total = integer("Total");
  const nextOffset = response.headers.get("X-Keyline-Next-Offset") === "null" ? null : integer("Next-Offset");
  const bytes = new Uint8Array(await response.arrayBuffer());
  const end = offset + bytes.length;
  if (bytes.length > MAX_SLICE || end > total ||
      (nextOffset === null ? end !== total : nextOffset !== end || end >= total || end === offset)) incomplete();
  return { bytes, offset, nextOffset, total };
}

function decode(part: Part) {
  if (part.bytes instanceof Uint8Array) return part.bytes;
  if (typeof part.base64 !== "string" || part.base64.length > Math.ceil(MAX_SLICE / 3) * 4) incomplete();
  const data = atob(part.base64);
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) out[i] = data.charCodeAt(i);
  return out;
}

/** A chunk can switch routes at any boundary. Never save a partial or mixed file. */
export async function readRemoteArtifact(id: string, rpc: Read) {
  const meta = await rpc<ArtifactInfo>("artifact_get", { id });
  if (!meta || meta.id !== id || !Number.isSafeInteger(meta.size) || meta.size < 0) incomplete();
  const parts: Blob[] = [];
  let offset = 0;
  while (offset < meta.size) {
    const length = Math.min(MAX_SLICE, meta.size - offset);
    const part = await rpc<Part>("artifact_read", { id, offset, length, binary: true });
    if (!part || (part.offset !== undefined && part.offset !== offset)
        || (part.total !== undefined && part.total !== meta.size)
        || (part.artifact && (part.artifact.id !== id || part.artifact.size !== meta.size))) incomplete();
    const bytes = decode(part);
    const end = offset + bytes.byteLength;
    if (!bytes.length || bytes.length > length || (end === meta.size ? part.nextOffset !== null : part.nextOffset !== end)) incomplete();
    // Give the browser ownership of each immutable part as it arrives; no
    // whole-file Uint8Array and no hard-coded chunk count.
    parts.push(new Blob([bytes as BlobPart]));
    offset = end;
  }
  const blob = new Blob(parts, { type: meta.mimeType || "application/octet-stream" });
  if (blob.size !== meta.size) incomplete();
  return { meta, blob };
}
