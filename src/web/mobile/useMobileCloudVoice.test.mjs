import assert from "node:assert/strict";
import test from "node:test";
import {
  formatVoiceDuration,
  mergeTranscriptIntoDraft,
  normalizeVoiceErrorMessage,
  pickSupportedAudioMimeType,
} from "./useMobileCloudVoice.ts";
import { CloudApiError } from "../cloud-bridge.ts";

test("pickSupportedAudioMimeType prefers opus webm on Android/Chrome and mp4 on iOS Safari", () => {
  assert.equal(
    pickSupportedAudioMimeType((mime) => mime === "audio/webm;codecs=opus" || mime === "audio/webm"),
    "audio/webm;codecs=opus",
  );
  assert.equal(
    pickSupportedAudioMimeType((mime) => mime === "audio/mp4"),
    "audio/mp4",
  );
  assert.equal(
    pickSupportedAudioMimeType(() => false),
    "",
  );
});

test("mergeTranscriptIntoDraft appends cleanly with CJK/Latin spacing", () => {
  assert.equal(mergeTranscriptIntoDraft("", "  帮我查下日志  "), "帮我查下日志");
  assert.equal(mergeTranscriptIntoDraft("今天先看", "发布进度"), "今天先看发布进度");
  assert.equal(mergeTranscriptIntoDraft("Check", "Keyline PWA"), "Check Keyline PWA");
  assert.equal(mergeTranscriptIntoDraft("检查 Keyline", "PWA 语音"), "检查 Keyline PWA 语音");
  assert.equal(mergeTranscriptIntoDraft("保留原文", "   "), "保留原文");
});

test("formatVoiceDuration formats mm:ss with clamping", () => {
  assert.equal(formatVoiceDuration(-2), "00:00");
  assert.equal(formatVoiceDuration(5), "00:05");
  assert.equal(formatVoiceDuration(73), "01:13");
});

test("normalizeVoiceErrorMessage maps permission, hardware, and cloud errors", () => {
  const denied = Object.assign(new Error("Permission denied"), { name: "NotAllowedError" });
  assert.match(normalizeVoiceErrorMessage(denied), /麦克风权限|Microphone permission/i);

  const missing = Object.assign(new Error("Not found"), { name: "NotFoundError" });
  assert.match(normalizeVoiceErrorMessage(missing), /麦克风|No microphone/i);

  const cloudErr = new CloudApiError("AI 余额不足，无法完成语音转写。", { status: 402, code: "insufficient_ai_balance" });
  assert.equal(normalizeVoiceErrorMessage(cloudErr), "AI 余额不足，无法完成语音转写。");
});
