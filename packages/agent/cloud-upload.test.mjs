import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  isCloudUploadFrame,
  MAX_UPLOAD_CHUNK_BYTES,
  MAX_UPLOAD_TOTAL_BYTES,
  parseCloudUploadFrame,
  STAGED_UPLOAD_TTL_MS,
  StagedUploadManager,
} from "./cloud-upload.ts";

function encodeKlu1(header, payload) {
  return Buffer.concat([Buffer.from("KLU1\n"), Buffer.from(JSON.stringify(header)), Buffer.from("\n"), payload]);
}

test("parseCloudUploadFrame validates KLU1 header, bounds, and sanitizes filenames", () => {
  const uploadId = randomUUID();
  const payload = Buffer.from("hello world");
  const frame = encodeKlu1({
    reqId: "req-1",
    uploadId,
    offset: 0,
    total: payload.byteLength,
    filename: "../secret/a:b.txt",
    mimeType: "text/plain",
  }, payload);

  assert.equal(isCloudUploadFrame(frame), true);
  assert.equal(isCloudUploadFrame(Buffer.from("KLA1\n{}")), false);

  const parsed = parseCloudUploadFrame(frame);
  assert.ok(parsed);
  assert.equal(parsed.reqId, "req-1");
  assert.equal(parsed.uploadId, uploadId);
  assert.equal(parsed.offset, 0);
  assert.equal(parsed.total, payload.byteLength);
  assert.equal(parsed.filename, ".._secret_a_b.txt");
  assert.equal(parsed.mimeType, "text/plain");
  assert.deepEqual(parsed.bytes, payload);

  // Rejects bad UUID, overflow total, empty chunk, and offset past total.
  assert.equal(parseCloudUploadFrame(encodeKlu1({ reqId: "r", uploadId: "not-a-uuid", offset: 0, total: 1 }, Buffer.from("a"))), null);
  assert.equal(parseCloudUploadFrame(encodeKlu1({ reqId: "r", uploadId, offset: 0, total: MAX_UPLOAD_TOTAL_BYTES + 1 }, Buffer.from("a"))), null);
  assert.equal(parseCloudUploadFrame(encodeKlu1({ reqId: "r", uploadId, offset: 0, total: 5 }, Buffer.alloc(0))), null);
  assert.equal(parseCloudUploadFrame(encodeKlu1({ reqId: "r", uploadId, offset: 3, total: 5 }, Buffer.from("123"))), null);
  assert.equal(parseCloudUploadFrame(encodeKlu1({ reqId: "r", uploadId, offset: 0, total: MAX_UPLOAD_CHUNK_BYTES + 2 }, Buffer.alloc(MAX_UPLOAD_CHUNK_BYTES + 1))), null);
});

test("StagedUploadManager reassembles multi-chunk files, enforces offset/TTL/single-use consume, and cleans up on dispose", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-klu1-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manager = new StagedUploadManager(dir);

  const uploadId = randomUUID();
  const part1 = Buffer.from("first-chunk-");
  const part2 = Buffer.from("second-chunk");
  const total = part1.byteLength + part2.byteLength;

  // Must start at offset 0.
  assert.throws(() => manager.acceptChunk(parseCloudUploadFrame(encodeKlu1({
    reqId: "r0", uploadId, offset: 4, total, filename: "doc.txt", mimeType: "text/plain",
  }, part2))), /偏移 0/);

  const first = manager.acceptChunk(parseCloudUploadFrame(encodeKlu1({
    reqId: "r1", uploadId, offset: 0, total, filename: "doc.txt", mimeType: "text/plain",
  }, part1)), 1000);
  assert.equal(first.complete, false);
  assert.equal(first.nextOffset, part1.byteLength);

  // Cannot consume incomplete upload.
  assert.throws(() => manager.consume(first.stagedAttachmentId, 1001), /未完成/);

  // Non-contiguous offset rejected.
  assert.throws(() => manager.acceptChunk(parseCloudUploadFrame(encodeKlu1({
    reqId: "r-bad", uploadId, offset: part1.byteLength + 1, total, filename: "doc.txt", mimeType: "text/plain",
  }, part2.subarray(1))), 1001), /不连续/);

  const second = manager.acceptChunk(parseCloudUploadFrame(encodeKlu1({
    reqId: "r2", uploadId, offset: part1.byteLength, total, filename: "doc.txt", mimeType: "text/plain",
  }, part2)), 1002);
  assert.equal(second.complete, true);
  assert.equal(second.nextOffset, null);
  assert.equal(second.stagedAttachmentId, first.stagedAttachmentId);

  // Duplicate chunk after completion rejected.
  assert.throws(() => manager.acceptChunk(parseCloudUploadFrame(encodeKlu1({
    reqId: "r3", uploadId, offset: 0, total, filename: "doc.txt", mimeType: "text/plain",
  }, part1)), 1003), /已完成/);

  const consumed = manager.consume(second.stagedAttachmentId, 1004);
  assert.equal(consumed.filename, "doc.txt");
  assert.equal(consumed.sizeBytes, total);
  assert.equal(readFileSync(consumed.localPath, "utf8"), "first-chunk-second-chunk");

  // Single-use consume.
  assert.throws(() => manager.consume(second.stagedAttachmentId, 1005), /找不到/);

  // Expired upload is swept and unlinked.
  const expUploadId = randomUUID();
  const expReceipt = manager.acceptChunk(parseCloudUploadFrame(encodeKlu1({
    reqId: "r-exp", uploadId: expUploadId, offset: 0, total: 4, filename: "exp.bin", mimeType: "application/octet-stream",
  }, Buffer.from("1234"))), 2000);
  const expPath = join(dir, "staged-uploads", `klu1-${expReceipt.stagedAttachmentId}`);
  assert.equal(existsSync(expPath), true);
  manager.sweepExpired(2000 + STAGED_UPLOAD_TTL_MS + 1);
  assert.equal(existsSync(expPath), false);

  // Unconsumed upload is deleted on dispose.
  const dispUploadId = randomUUID();
  const dispReceipt = manager.acceptChunk(parseCloudUploadFrame(encodeKlu1({
    reqId: "r-disp", uploadId: dispUploadId, offset: 0, total: 4, filename: "disp.bin", mimeType: "application/octet-stream",
  }, Buffer.from("abcd"))), 3000);
  const dispPath = join(dir, "staged-uploads", `klu1-${dispReceipt.stagedAttachmentId}`);
  assert.equal(existsSync(dispPath), true);
  manager.dispose();
  assert.equal(existsSync(dispPath), false);
});
