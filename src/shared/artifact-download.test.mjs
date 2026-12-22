import test from "node:test";
import assert from "node:assert/strict";
import { binaryArtifactResponse, MAX_SLICE, readRemoteArtifact } from "./artifact-download.ts";

test("artifact downloads can cross the old cap and switch routes between any slices", async () => {
  const size = 34 * MAX_SLICE + 83;
  const original = Buffer.alloc(size);
  let n = 0;
  const { blob } = await readRemoteArtifact("file", async (method, { id, offset, length, binary }) => {
    assert.equal(id, "file");
    if (method === "artifact_get") return { id, size, mimeType: "text/plain" };
    assert.equal(method, "artifact_read");
    assert.equal(binary, true);
    assert.equal(length, Math.min(MAX_SLICE, size - offset));
    const end = offset + Math.min(524288, length);
    const bytes = original.subarray(offset, end).fill(++n);
    return { offset, nextOffset: end === size ? null : end, ...(n % 2 ? { base64: bytes.toString("base64") } : { bytes, total: size }) };
  });
  assert.equal(n, 69);
  assert.equal(blob.type, "text/plain");
  assert.deepEqual(Buffer.from(await blob.arrayBuffer()), original);
});

test("empty files need no data read; invalid slices never produce truncated downloads", async () => {
  const empty = await readRemoteArtifact("a", async method => {
    assert.equal(method, "artifact_get");
    return { id: "a", size: 0 };
  });
  assert.equal(empty.blob.size, 0);
  const valid = { offset: 0, nextOffset: 1, bytes: new Uint8Array([0]) };
  for (const item of [{ offset: 1 }, { nextOffset: 0 }, { nextOffset: 2 }, { nextOffset: null },
    { bytes: new Uint8Array() }, { total: 3 }, { artifact: { id: "b", size: 2 } }, { bytes: undefined, base64: "bad!" }]) {
    await assert.rejects(readRemoteArtifact("a", async method => method === "artifact_get"
      ? { id: "a", size: 2 } : { ...valid, ...item }));
  }
});

test("binary HTTP range requires an exact offset, total and EOF", async () => {
  function read(offset, next, total) {
    return binaryArtifactResponse(new Response(new Uint8Array([1, 2]), { headers: {
      "X-Keyline-Offset": offset, "X-Keyline-Next-Offset": next, "X-Keyline-Total": total,
    } }));
  }
  assert.equal((await read("9", "null", "11")).nextOffset, null);
  for (const values of [["9", "null", "12"], ["9", "11", "11"], ["9", "10", "13"], ["-1", "null", "1"], ["9", "null", "foo"]]) {
    await assert.rejects(read(...values));
  }
});
