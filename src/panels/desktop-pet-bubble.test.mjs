import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  DESKTOP_PET_DEFAULT_SIZE,
  DESKTOP_PET_MAX_SIZE,
  DESKTOP_PET_MIN_SIZE,
  DESKTOP_PET_SIZE_PRESETS,
  clampDesktopPetSize,
  dismissPetBubble,
  enqueuePetBubble,
  pruneResolvedApprovalBubbles,
  resolveApprovalDisplayOptions,
  resolveDesktopPetCompactSize,
  resolvePetBubbleActionHint,
  resolvePetBubbleAutoDismissMs,
  resolvePetBubbleWindowSize,
  resolvePetExpandedWindowSize,
} from "./desktop-pet-bubble.ts";

function makeBubble(overrides = {}) {
  return {
    id: "n-1",
    title: "任务已完成",
    body: "内容已交付",
    tone: "ready",
    kind: "task_done",
    createdAt: 1000,
    ...overrides,
  };
}

test("enqueuePetBubble prioritizes sticky approvals ahead of routine notices and deduplicates by id", () => {
  let queue = [];
  queue = enqueuePetBubble(queue, makeBubble({ id: "done-1", kind: "task_done" }));
  queue = enqueuePetBubble(queue, makeBubble({ id: "chat-1", kind: "chat" }));
  assert.deepEqual(queue.map((b) => b.id), ["chat-1", "done-1"]);

  // Sticky approval jumps immediately to front
  queue = enqueuePetBubble(queue, makeBubble({
    id: "live-approval:ap-1",
    kind: "approval",
    tone: "warn",
    approvalId: "ap-1",
  }));
  assert.deepEqual(queue.map((b) => b.id), ["live-approval:ap-1", "chat-1", "done-1"]);

  // Routine notice arriving while an approval is active stays queued behind the approval
  queue = enqueuePetBubble(queue, makeBubble({ id: "done-2", kind: "task_done" }));
  assert.deepEqual(queue.map((b) => b.id), ["live-approval:ap-1", "done-2", "chat-1", "done-1"]);

  // Duplicate id replaces without duplicating
  queue = enqueuePetBubble(queue, makeBubble({ id: "done-2", kind: "task_done", title: "更新后" }));
  assert.equal(queue.filter((b) => b.id === "done-2").length, 1);
  assert.equal(queue[1]?.title, "更新后");

  // Dismiss advances cleanly
  queue = dismissPetBubble(queue, "live-approval:ap-1");
  assert.equal(queue[0]?.id, "done-2");
});

test("resolvePetBubbleAutoDismissMs keeps approvals/decisions sticky and auto-dismisses routine notices", () => {
  assert.equal(resolvePetBubbleAutoDismissMs({ kind: "approval" }), null);
  assert.equal(resolvePetBubbleAutoDismissMs({ kind: "decision" }), null);
  assert.ok((resolvePetBubbleAutoDismissMs({ kind: "task_done" }) ?? 0) >= 5000);
  assert.ok((resolvePetBubbleAutoDismissMs({ kind: "task_failed" }) ?? 0) >= 7000);
  assert.ok((resolvePetBubbleAutoDismissMs({ kind: "test" }) ?? 0) >= 4000);
  assert.equal(resolvePetBubbleActionHint({ kind: "task_done" }), "查看交付 →");
  assert.equal(resolvePetBubbleActionHint({ kind: "task_failed" }), "查看原因 →");
});

test("pruneResolvedApprovalBubbles waits for hydration before evicting resolved approvals", () => {
  const queue = [
    makeBubble({ id: "live-approval:ap-new", kind: "approval", approvalId: "ap-new" }),
    makeBubble({ id: "live-approval:ap-done", kind: "approval", approvalId: "ap-done" }),
    makeBubble({ id: "done-1", kind: "task_done" }),
  ];

  // ap-new has not yet been seen in bundle (still loading) -> must stay!
  // ap-done was previously seen and is now gone from liveApprovalIds -> must prune!
  const pruned = pruneResolvedApprovalBubbles(
    queue,
    new Set(["ap-other"]),
    new Set(["ap-done"]),
  );
  assert.deepEqual(pruned.map((b) => b.id), ["live-approval:ap-new", "done-1"]);
});

test("resolveApprovalDisplayOptions enriches external_send approvals with approve_and_auto_send", () => {
  const opts = resolveApprovalDisplayOptions({
    id: "ap-ext",
    agentId: "ag-1",
    title: "发送外部消息",
    summary: "向群聊回复",
    status: "pending",
    actionKind: "external_send",
    detail: { endpointId: "ep-1", externalChatId: "oc_123" },
    options: [
      { id: "approve", label: "批准发送", tone: "primary" },
      { id: "reject", label: "拒绝", tone: "destructive" },
    ],
    createdAt: 1,
    updatedAt: 1,
  });
  assert.deepEqual(opts.map((o) => o.id), ["approve", "approve_and_auto_send", "reject"]);
});

test("resolveApprovalDisplayOptions suppresses 1-click actions for secret_input approvals", () => {
  const opts = resolveApprovalDisplayOptions({
    id: "ap-secret",
    agentId: "ag-1",
    title: "配置统计令牌",
    summary: "机密盲填",
    status: "pending",
    actionKind: "secret_input",
    detail: { desktopOnly: true },
    options: [
      { id: "secret_saved", label: "安全保存", tone: "primary" },
      { id: "cancel", label: "暂不配置", tone: "destructive" },
    ],
    createdAt: 1,
    updatedAt: 1,
  });
  assert.deepEqual(opts, []);
});

test("resolvePetBubbleWindowSize reserves room for stacked peeking layers and fanned-out deck", () => {
  const single = resolvePetBubbleWindowSize({ queueLength: 1, hasInlineActions: false, fanned: false });
  const twoStacked = resolvePetBubbleWindowSize({ queueLength: 2, hasInlineActions: false, fanned: false });
  const threeStacked = resolvePetBubbleWindowSize({ queueLength: 4, hasInlineActions: false, fanned: false });
  const fannedTwo = resolvePetBubbleWindowSize({ queueLength: 2, hasInlineActions: false, fanned: true });
  const fannedFour = resolvePetBubbleWindowSize({ queueLength: 4, hasInlineActions: false, fanned: true });

  assert.ok(twoStacked.height > single.height);
  assert.ok(threeStacked.height > twoStacked.height);
  assert.ok(fannedTwo.height > threeStacked.height);
  assert.ok(fannedFour.height >= fannedTwo.height);
  assert.ok(
    resolvePetBubbleWindowSize({ queueLength: 3, hasInlineActions: true, fanned: false }).height
      > threeStacked.height,
  );
});

test("desktop pet size helpers clamp safely and preserve popover room across all pet sizes", () => {
  assert.equal(clampDesktopPetSize(undefined), DESKTOP_PET_DEFAULT_SIZE);
  assert.equal(clampDesktopPetSize(null), DESKTOP_PET_DEFAULT_SIZE);
  assert.equal(clampDesktopPetSize(0), DESKTOP_PET_DEFAULT_SIZE);
  assert.equal(clampDesktopPetSize(Number.NaN), DESKTOP_PET_DEFAULT_SIZE);
  assert.equal(clampDesktopPetSize(24), DESKTOP_PET_MIN_SIZE);
  assert.equal(clampDesktopPetSize(92), 92);
  assert.equal(clampDesktopPetSize(320), DESKTOP_PET_MAX_SIZE);
  assert.equal(DESKTOP_PET_SIZE_PRESETS.length, 4);

  // Must match Rust desktop_pet_compact_size identically
  assert.deepEqual(resolveDesktopPetCompactSize(64), { width: 132, height: 114, anchorWidth: 100, petSize: 64 });
  assert.deepEqual(resolveDesktopPetCompactSize(92), { width: 132, height: 142, anchorWidth: 100, petSize: 92 });
  assert.deepEqual(resolveDesktopPetCompactSize(118), { width: 158, height: 168, anchorWidth: 126, petSize: 118 });
  assert.deepEqual(resolveDesktopPetCompactSize(144), { width: 184, height: 194, anchorWidth: 152, petSize: 144 });
  assert.deepEqual(resolveDesktopPetCompactSize(156), { width: 196, height: 206, anchorWidth: 164, petSize: 156 });

  const smallBubble = resolvePetBubbleWindowSize({ queueLength: 1, hasInlineActions: false, fanned: false, petSize: 72 });
  const defaultBubble = resolvePetBubbleWindowSize({ queueLength: 1, hasInlineActions: false, fanned: false, petSize: 92 });
  const largeBubble = resolvePetBubbleWindowSize({ queueLength: 1, hasInlineActions: false, fanned: false, petSize: 144 });
  assert.equal(defaultBubble.height - smallBubble.height, 20);
  assert.equal(largeBubble.height - defaultBubble.height, 52);

  const defaultExpanded = resolvePetExpandedWindowSize(92);
  const largeExpanded = resolvePetExpandedWindowSize(144);
  assert.deepEqual(defaultExpanded, { width: 396, height: 488 });
  assert.equal(largeExpanded.height - defaultExpanded.height, 52);
});

test("DesktopPetWindow uses unified popover slot, stacked bubble deck, dynamic pet size vars, and unclipped shadow padding", () => {
  const source = readFileSync(join(import.meta.dirname, "DesktopPetWindow.tsx"), "utf8");
  assert.match(source, /listen<DesktopPetNotificationPayload>\("desktop-pet-notify"/);
  assert.match(source, /showOnStartup:\s*true/);
  assert.match(source, /className="dp-popover-slot"/);
  assert.match(source, /className="dp-bubble-stack"/);
  assert.match(source, /dp-bubble-card-behind/);
  assert.match(source, /收起堆叠/);
  assert.match(source, /全部清除/);
  assert.match(source, /--dp-pet-size/);
  assert.match(source, /--dp-pet-anchor-w/);
  assert.match(source, /--dp-pet-compact-w/);
  assert.match(source, /--dp-pet-offset-x/);
  assert.match(source, /dryRun:\s*true/);
  assert.match(source, /mode:\s*petWindowMode/);

  const css = readFileSync(join(import.meta.dirname, "desktop-pet.css"), "utf8");
  assert.match(css, /\.dp-popover-slot\s*\{/);
  assert.match(css, /\.dp-bubble-stack\[data-fanned="false"\]\s+\.dp-bubble-stack-deck\s*\{[^}]*display:\s*grid;/);
  assert.match(css, /\.dp-bubble-card-behind\[data-stack-index="1"\]/);
  assert.match(css, /\.dp-bubble-card-behind\[data-stack-index="2"\]/);
  assert.match(css, /:root\[data-window="desktop-pet"\]\s+\.pp-mofli-avatar\[data-size="pet"\]\s*\{[^}]*width:\s*var\(--dp-pet-size,\s*92px\);/);
  assert.match(css, /\.dp-pet-anchor\s*\{[^}]*width:\s*var\(--dp-pet-anchor-w,\s*100px\);[^}]*margin-left:\s*clamp\(0px,\s*var\(--dp-pet-offset-x,\s*0px\),\s*calc\(100vw - var\(--dp-pet-compact-w,\s*132px\)\)\);/);
  assert.match(css, /\.dp-root\s*\{[^}]*padding:\s*12px 16px 14px;/);
  assert.match(css, /\.dp-bubble-card\s*\{/);
  assert.match(css, /\.dp-bubble-timer-bar\s*\{/);

  const settingsSource = readFileSync(join(import.meta.dirname, "../settings/DesktopPetSettings.tsx"), "utf8");
  assert.match(settingsSource, /showOnStartup:\s*true/);
  assert.match(settingsSource, /id="desktop-pet-size"/);
  assert.match(settingsSource, /DESKTOP_PET_SIZE_PRESETS/);
  assert.match(settingsSource, /size:\s*normalized\.size/);

  const notifyPrefsSource = readFileSync(join(import.meta.dirname, "../settings/NotificationsPreferences.tsx"), "utf8");
  assert.match(notifyPrefsSource, /showOnStartup:\s*true/);
  assert.match(notifyPrefsSource, /size:\s*clampDesktopPetSize\(nextSettings\.size\)/);
});
