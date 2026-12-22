// artifactBinary v1 is negotiated on the ordered channel. Keep the existing
// artifact_read range checks and JSON response for every other transport.
const MAX_READ = 1024 * 1024; // Same limit as MAX_ARTIFACT_READ_BYTES on the host.
const MAX_HEADER = 64 * 1024;
export const MAX_ARTIFACT_PACKET = 4 + MAX_HEADER + MAX_READ;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
type Fields = Record<string, unknown>;

function validRange(offset: unknown, next: unknown, length: number, artifact: unknown) {
  const size = artifact && typeof artifact === "object" && "size" in artifact ? artifact.size : undefined;
  return typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0
    && length <= MAX_READ && Number.isSafeInteger(offset + length)
    && (size === undefined || (typeof size === "number" && Number.isSafeInteger(size)
      && (next === null ? offset + length === size : offset + length < size)))
    && (next === null || (length > 0 && next === offset + length));
}

// Four-byte big-endian UTF-8 header length, JSON routing/range metadata,
// then the original bytes. Empty final reads are valid even for empty files.
export function packArtifactReply(id: number, result: Fields) {
  const { artifact, offset, nextOffset, base64 } = result;
  if (typeof base64 !== "string" || base64.length > Math.ceil(MAX_READ / 3) * 4) return;
  try {
    const header = encoder.encode(JSON.stringify({ id, artifact, offset, nextOffset }));
    if (header.length > MAX_HEADER) return;
    const payload = atob(base64);
    if (!validRange(offset, nextOffset, payload.length, artifact)) return;
    const packet = new Uint8Array(4 + header.length + payload.length);
    new DataView(packet.buffer).setUint32(0, header.length);
    packet.set(header, 4);
    for (let i = 0; i < payload.length; i++) packet[4 + header.length + i] = payload.charCodeAt(i);
    return packet;
  } catch { return; } // Unexpected legacy responses can still travel as JSON.
}

export function unpackArtifactReply(packet: Uint8Array) {
  if (packet.length < 4 || packet.length > MAX_ARTIFACT_PACKET) return;
  const size = new DataView(packet.buffer, packet.byteOffset, packet.byteLength).getUint32(0);
  if (size > MAX_HEADER || 4 + size > packet.length) return;
  try {
    const { id, artifact, offset, nextOffset } = JSON.parse(decoder.decode(packet.subarray(4, 4 + size)));
    const bytes = packet.subarray(4 + size);
    if (!Number.isSafeInteger(id) || id < 1 || !validRange(offset, nextOffset, bytes.length, artifact)) return;
    return { id, result: { artifact, offset, nextOffset, bytes } };
  } catch { return; }
}
