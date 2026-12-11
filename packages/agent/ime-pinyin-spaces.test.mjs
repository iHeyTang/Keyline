import test from "node:test";
import assert from "node:assert/strict";
import {
  applySanitizedCompositionToText,
  createCompositionSession,
  recordSessionKeyDown,
  recordSessionUpdate,
  resolveCommittedText,
  resolveSanitizedComposition,
} from "../../src/shared/ime-pinyin-spaces.ts";

function simulatePinyinTyping(steps, options = {}) {
  const {
    beforeValue = "",
    selectionStart = beforeValue.length,
    selectionEnd = selectionStart,
    keydowns = true,
  } = options;
  const session = createCompositionSession(beforeValue, selectionStart, selectionEnd);
  for (const step of steps) {
    if (keydowns) {
      recordSessionKeyDown(session, { key: "Process", code: "KeyA", keyCode: 229 });
    }
    recordSessionUpdate(session, step, keydowns);
  }
  return session;
}

test("strips ASCII syllable space when macOS Pinyin commits 'bai du' via CapsLock/Shift/Enter", () => {
  const session = simulatePinyinTyping(["b", "ba", "bai", "bai d", "bai du"]);

  // CapsLock / Shift modifier press before compositionend must not suppress cleanup.
  recordSessionKeyDown(session, { key: "CapsLock", code: "CapsLock", keyCode: 20 });
  recordSessionKeyDown(session, { key: "Shift", code: "ShiftLeft", keyCode: 16 });

  const cleaned = resolveSanitizedComposition(session, "bai du", true);
  assert.equal(cleaned, "baidu");
});

test("strips ASCII syllable space when switching input source with Ctrl+Space", () => {
  const session = simulatePinyinTyping(["b", "ba", "bai", "bai d", "bai du"]);
  recordSessionKeyDown(session, { key: " ", code: "Space", keyCode: 32, ctrlKey: true });

  assert.equal(session.sawSpaceKeyDown, false);
  assert.equal(resolveSanitizedComposition(session, "bai du", true), "baidu");
});

test("strips U+2006 six-per-em space unconditionally", () => {
  const session = simulatePinyinTyping(["b", "ba", "bai", "bai\u2006d", "bai\u2006du"]);
  assert.equal(resolveSanitizedComposition(session, "bai\u2006du", true), "baidu");

  // Even without session metadata, U+2006 is always stripped.
  assert.equal(resolveSanitizedComposition(undefined, "bai\u2006du", false), "baidu");
});

test("strips multiple syllable spaces in longer English words, URLs, and Shuangpin", () => {
  const github = simulatePinyinTyping(["g", "gi", "gi t", "gi th", "gi thu", "gi t hu b"]);
  assert.equal(resolveSanitizedComposition(github, "gi t hu b", true), "github");

  const url = simulatePinyinTyping(["b", "ba", "bai", "bai d", "bai du", "bai du.", "bai du.c", "bai du.co", "bai du.com"]);
  assert.equal(resolveSanitizedComposition(url, "bai du.com", true), "baidu.com");

  const shuangpin = simulatePinyinTyping(["b", "b d"]);
  assert.equal(resolveSanitizedComposition(shuangpin, "b d", true), "bd");
});

test("handles re-segmentation, backspace, trailing punctuation, partial Chinese, and case shift", () => {
  // Re-segmentation: "nin" -> "ni na"
  const reseg = simulatePinyinTyping(["n", "ni", "nin", "ni na"]);
  assert.equal(resolveSanitizedComposition(reseg, "ni na", true), "nina");

  // Backspace after split: "bai du" -> "bai d"
  const bs = simulatePinyinTyping(["b", "ba", "bai", "bai d", "bai du", "bai d"]);
  assert.equal(resolveSanitizedComposition(bs, "bai d", true), "baid");

  // Trailing punctuation appended on commit: "bai du" -> "bai du." / "bai du。"
  const punct = simulatePinyinTyping(["b", "ba", "bai", "bai d", "bai du"]);
  assert.equal(resolveSanitizedComposition(punct, "bai du.", true), "baidu.");
  assert.equal(resolveSanitizedComposition(punct, "bai du。", true), "baidu。");

  // Partial Chinese candidate kept with remaining Pinyin syllables
  const partial = simulatePinyinTyping(["w", "wo", "wo x", "wo xi", "wo xi h", "我 xi huan"]);
  assert.equal(resolveSanitizedComposition(partial, "我 xi huan", true), "我xihuan");

  // Case difference after Shift/CapsLock toggle
  const shifted = simulatePinyinTyping(["b", "ba", "bai", "bai d", "bai du"]);
  assert.equal(resolveSanitizedComposition(shifted, "Bai du", true), "Baidu");
});

test("infers committed text when compositionend omits event.data", () => {
  const session = simulatePinyinTyping(["b", "ba", "bai", "bai d", "bai du"], {
    beforeValue: "https://old/path",
    selectionStart: 8,
    selectionEnd: 11,
  });

  const committed = resolveCommittedText(session, "https://bai du/path", "");
  assert.equal(committed, "bai du");
  assert.equal(resolveSanitizedComposition(session, committed, true), "baidu");

  // Canceled composition (Escape reverted text back to beforeValue without "old"):
  const canceled = resolveCommittedText(session, "https:///path", "");
  assert.equal(canceled, "");
  assert.equal(resolveSanitizedComposition(session, canceled, true), null);
});

test("preserves surrounding text, existing spaces, and adjusts caret accurately", () => {
  const middle = applySanitizedCompositionToText("hello bai du world", 12, "bai du", "baidu", 6);
  assert.deepEqual(middle, { nextValue: "hello baidu world", nextCaret: 11 });

  const urlBar = applySanitizedCompositionToText("https://bai du/s", 14, "bai du", "baidu", 8);
  assert.deepEqual(urlBar, { nextValue: "https://baidu/s", nextCaret: 13 });

  // Fallback to sessionStartOffset when selectionStart is unavailable (e.g. email input).
  const email = applySanitizedCompositionToText("user@bai du.com", null, "bai du", "baidu", 5);
  assert.deepEqual(email, { nextValue: "user@baidu.com", nextCaret: 10 });

  // Does not touch unrelated occurrences if neither caret nor session offset matches.
  const mismatch = applySanitizedCompositionToText("bai du other", 12, "bai du", "baidu", 9);
  assert.equal(mismatch, null);
});

test("does not strip legitimate spaces from candidates, dictation, or explicit Space presses", () => {
  // Normal Chinese candidate selection ("bai du" -> "百度")
  const chinese = simulatePinyinTyping(["b", "ba", "bai", "bai d", "bai du"]);
  assert.equal(resolveSanitizedComposition(chinese, "百度", true), null);

  // Multi-word English candidate selected from Pinyin ("he l lo wo r l d" -> "hello world")
  const englishCandidate = simulatePinyinTyping(["h", "he", "he l", "he l lo", "he l lo wo", "he l lo wo r l d"]);
  assert.equal(resolveSanitizedComposition(englishCandidate, "hello world", true), null);

  // macOS Voice Dictation (no keydown events, whole phrase inserted at once)
  const dictation = simulatePinyinTyping(["hello world"], { keydowns: false });
  assert.equal(resolveSanitizedComposition(dictation, "hello world", false), null);

  // macOS Voice Dictation adding a single-letter word ("hello" -> "hello a") without keydowns
  const dictationSingleLetter = simulatePinyinTyping(["hello", "hello a"], { keydowns: false });
  assert.equal(resolveSanitizedComposition(dictationSingleLetter, "hello a", false), null);

  // Even if an IME suppresses DOM keydown events, letter-by-letter Pinyin typing still cleans up
  const noKeydownPinyin = simulatePinyinTyping(["b", "ba", "bai", "bai d", "bai du"], { keydowns: false });
  assert.equal(resolveSanitizedComposition(noKeydownPinyin, "bai du", false), "baidu");

  // Explicit unmodified Space key pressed during composition
  const explicitSpace = simulatePinyinTyping(["b", "ba", "bai"]);
  recordSessionKeyDown(explicitSpace, { key: " ", code: "Space", keyCode: 32 });
  recordSessionUpdate(explicitSpace, "bai du", true);
  assert.equal(resolveSanitizedComposition(explicitSpace, "bai du", true), null);
});
