import test from "node:test";
import assert from "node:assert/strict";
import {
  defaultAttachmentName,
  detectMimeFromBuffer,
  detectPlaintextMagicMime,
  inferMimeFromFilename,
} from "./media-utils.ts";

test("detectPlaintextMagicMime identifies MP4, QuickTime MOV, and WebM video containers", () => {
  const mp4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
  const mov = Buffer.from([0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20]);
  const webm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81]);

  assert.equal(detectPlaintextMagicMime(mp4), "video/mp4");
  assert.equal(detectPlaintextMagicMime(mov), "video/quicktime");
  assert.equal(detectPlaintextMagicMime(webm), "video/webm");
  assert.equal(detectMimeFromBuffer(mp4, "wechat-video.bin", "application/octet-stream"), "video/mp4");
  assert.equal(inferMimeFromFilename("clip.mov"), "video/quicktime");
  assert.equal(inferMimeFromFilename("clip.webm"), "video/webm");
});

test("defaultAttachmentName falls back to .mp4 for video attachments and aligns placeholder extensions", () => {
  assert.equal(defaultAttachmentName("video", "application/octet-stream"), "video.mp4");
  assert.equal(defaultAttachmentName("video", "video/quicktime", "wechat-video.mp4", "wechat-video"), "wechat-video.mov");
  assert.equal(defaultAttachmentName("video", "video/webm", "video.mp4"), "video.webm");
});
