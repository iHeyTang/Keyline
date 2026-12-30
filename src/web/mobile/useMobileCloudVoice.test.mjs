import assert from "node:assert/strict";
import test from "node:test";
import {
  formatVoiceDuration,
  insertTranscriptAtSelection,
  mergeTranscriptIntoDraft,
  normalizeVoiceErrorMessage,
  pickSupportedAudioMimeType,
} from "./useMobileCloudVoice.ts";
import { resolveHoldGestureZone } from "../../shared/voice-audio.ts";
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

test("insertTranscriptAtSelection inserts at caret and preserves CJK/Latin boundaries", () => {
  const mid = insertTranscriptAtSelection("今天发布日志", "先看报错", { start: 2, end: 2 });
  assert.equal(mid.nextText, "今天先看报错发布日志");
  assert.equal(mid.insertStart, 2);
  assert.equal(mid.insertEnd, 6);

  const latin = insertTranscriptAtSelection("CheckPWA", "Keyline", { start: 5, end: 5 });
  assert.equal(latin.nextText, "Check Keyline PWA");
  assert.equal(latin.insertedText, "Keyline");

  const replaced = insertTranscriptAtSelection("旧内容草稿", "新语音", { start: 0, end: 3 });
  assert.equal(replaced.nextText, "新语音草稿");
});

test("resolveHoldGestureZone maps swipe up to cancel, swipe right to send, and center to transcribe", () => {
  assert.equal(resolveHoldGestureZone(0, 0, true), "transcribe");
  assert.equal(resolveHoldGestureZone(10, -50, true), "cancel");
  assert.equal(resolveHoldGestureZone(60, -50, true), "cancel");
  assert.equal(resolveHoldGestureZone(56, 0, true), "send");
  assert.equal(resolveHoldGestureZone(56, 0, false), "transcribe");
});
