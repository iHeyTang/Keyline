import test from "node:test";
import assert from "node:assert/strict";
import { createImeCompositionGuard } from "../../src/shared/ime-guard.ts";

test("swallows macOS WKWebView ghost Enter arriving right after compositionend and lets the next real Enter send", () => {
  let clock = 1000;
  const guard = createImeCompositionGuard({ windowMs: 120, now: () => clock });

  // 1. User types "review" in Chinese Pinyin IME
  guard.onCompositionStart();
  assert.equal(guard.isComposing(), true);

  // 2. User presses Enter to insert raw English chars -> WebKit fires compositionend FIRST
  guard.onCompositionEnd({ timeStamp: 1000.0 });
  assert.equal(guard.isComposing(), false);

  // 3. WebKit immediately fires trailing keydown(Enter) with isComposing=false, keyCode=13
  clock = 1001;
  let prevented = false;
  const ignored = guard.shouldIgnoreKeyDown({
    key: "Enter",
    keyCode: 13,
    isComposing: false,
    timeStamp: 1000.6,
    preventDefault: () => { prevented = true; },
  });
  assert.equal(ignored, true, "ghost Enter immediately after compositionend must be ignored");
  assert.equal(prevented, true, "ghost Enter must call preventDefault to stop form submit / stray newline");

  // 4. User immediately presses Enter a second time to actually send -> must NOT be blocked!
  clock = 1060;
  let preventedSecond = false;
  const ignoredSecond = guard.shouldIgnoreKeyDown({
    key: "Enter",
    keyCode: 13,
    isComposing: false,
    timeStamp: 1060.0,
    preventDefault: () => { preventedSecond = true; },
  });
  assert.equal(ignoredSecond, false, "second genuine Enter must be allowed immediately after ghost Enter is consumed");
  assert.equal(preventedSecond, false);
});

test("swallows ghost Enter even if React render delayed wall clock by 200ms while native event timestamps are 1ms apart", () => {
  let clock = 2000;
  const guard = createImeCompositionGuard({ windowMs: 120, now: () => clock });

  guard.onCompositionStart();
  guard.onCompositionEnd({ nativeEvent: { timeStamp: 2000.0 } });

  // Simulate main-thread render stall before React runs onKeyDown, while DOM event timeStamp is still 2001.2ms
  clock = 2250;
  let prevented = false;
  const ignored = guard.shouldIgnoreKeyDown({
    key: "Enter",
    nativeEvent: { isComposing: false, keyCode: 13, timeStamp: 2001.2 },
    preventDefault: () => { prevented = true; },
  });
  assert.equal(ignored, true);
  assert.equal(prevented, true);
});

test("does not block fast human Enter after Space candidate confirmation", () => {
  let clock = 3000;
  const guard = createImeCompositionGuard({ windowMs: 120, now: () => clock });

  guard.onCompositionStart();
  guard.onCompositionEnd({ timeStamp: 3000 });

  // Space keydown clears the post-composition window immediately
  clock = 3001;
  assert.equal(guard.shouldIgnoreKeyDown({ key: " ", keyCode: 32, timeStamp: 3001 }), false);

  // Even a very fast Enter 40ms later goes through immediately
  clock = 3041;
  assert.equal(guard.shouldIgnoreKeyDown({ key: "Enter", keyCode: 13, timeStamp: 3041 }), false);
});

test("ignores active IME keydown (isComposing / keyCode 229 / Process) without calling preventDefault", () => {
  const guard = createImeCompositionGuard();

  let prevented = false;
  assert.equal(
    guard.shouldIgnoreKeyDown({
      key: "Enter",
      nativeEvent: { isComposing: true, keyCode: 229 },
      preventDefault: () => { prevented = true; },
    }),
    true,
  );
  assert.equal(prevented, false, "active IME keydown must never call preventDefault");

  assert.equal(
    guard.shouldIgnoreKeyDown({
      key: "Process",
      preventDefault: () => { prevented = true; },
    }),
    true,
  );
  assert.equal(prevented, false);
});

test("blocks ghost Escape after compositionend when configured with stopPropagationOnGhost", () => {
  let clock = 4000;
  const guard = createImeCompositionGuard({ windowMs: 120, now: () => clock });

  guard.onCompositionStart();
  guard.onCompositionEnd({ timeStamp: 4000 });

  clock = 4002;
  let prevented = false;
  let stopped = false;
  const ignored = guard.shouldIgnoreKeyDown(
    {
      key: "Escape",
      keyCode: 27,
      timeStamp: 4002,
      preventDefault: () => { prevented = true; },
      stopPropagation: () => { stopped = true; },
    },
    { keys: ["Enter", "Escape"], preventDefaultOnGhost: true, stopPropagationOnGhost: true },
  );
  assert.equal(ignored, true);
  assert.equal(prevented, true);
  assert.equal(stopped, true);
});

test("does not swallow modified Enter (Shift+Enter / Cmd+Enter) or Enter after window expires", () => {
  let clock = 5000;
  const guard = createImeCompositionGuard({ windowMs: 120, now: () => clock });

  guard.onCompositionStart();
  guard.onCompositionEnd({ timeStamp: 5000 });

  // Shift+Enter right after compositionend is not swallowed as a ghost plain Enter
  clock = 5005;
  assert.equal(guard.shouldIgnoreKeyDown({ key: "Enter", shiftKey: true, timeStamp: 5005 }), false);

  // Genuine Enter after window expires (>120ms) goes through
  guard.onCompositionStart();
  guard.onCompositionEnd({ timeStamp: 6000 });
  clock = 6150;
  assert.equal(guard.shouldIgnoreKeyDown({ key: "Enter", timeStamp: 6150 }), false);
});

test("resets composition state cleanly on blur", () => {
  let clock = 7000;
  const guard = createImeCompositionGuard({ windowMs: 120, now: () => clock });

  guard.onCompositionStart();
  assert.equal(guard.isComposing(), true);
  guard.onBlur();
  assert.equal(guard.isComposing(), false);

  clock = 7005;
  assert.equal(guard.shouldIgnoreKeyDown({ key: "Enter", timeStamp: 7005 }), false);
});
