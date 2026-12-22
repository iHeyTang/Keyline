// Cloud negotiates this only on the source workstation's authenticated socket.
// Keep the frame header independent of attachment names, paths and content.
export function cloudArtifactFrame(reqId: string, args: Record<string, unknown>, result: unknown) {
  if (!result || typeof result !== "object") return;
  const { artifact, offset, nextOffset, base64 } = result as {
    artifact?: { id: string; size: number }; offset: number; nextOffset: number | null; base64: string;
  };
  if (!artifact || typeof artifact.id !== "string" || artifact.id !== args.id ||
      !Number.isSafeInteger(artifact.size) || !Number.isSafeInteger(offset) || offset < 0 ||
      offset !== args.offset || offset > artifact.size || typeof args.length !== "number" ||
      !Number.isInteger(args.length) || args.length < 1 || args.length > 1024 * 1024) return;
  const size = Math.min(args.length, artifact.size - offset);
  if (nextOffset !== (offset + size < artifact.size ? offset + size : null) ||
      typeof base64 !== "string" || base64.length !== Math.ceil(size / 3) * 4) return;
  const metadata = JSON.stringify({ reqId, id: artifact.id, offset, nextOffset, total: artifact.size });
  if (Buffer.byteLength(metadata) > 1024) return;
  const payload = Buffer.from(base64, "base64");
  if (payload.length !== size || payload.toString("base64") !== base64) return;
  return Buffer.concat([Buffer.from("KLA1\n" + metadata + "\n"), payload]);
}
