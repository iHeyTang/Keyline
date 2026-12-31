import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DEFAULT_ENGAGEMENT_SCORE,
  adjustEngagementScore,
  computeEffectiveCooldownMs,
  computeEffectiveDailyBudget,
  evaluatePresenceGate,
} from "./gatekeeper.ts";
import { PresenceEngine } from "./engine.ts";

function makeBaseState(overrides = {}) {
  return {
    version: 1,
    settings: {
      level: "balanced",
      learnSchedule: true,
      snoozedUntil: null,
      ...(overrides.settings ?? {}),
    },
    engagementScore: overrides.engagementScore ?? DEFAULT_ENGAGEMENT_SCORE,
    lastCueAt: overrides.lastCueAt ?? null,
    cuesTodayDate: overrides.cuesTodayDate ?? "2026-12-30",
    cuesTodayCount: overrides.cuesTodayCount ?? 0,
    lastSignalAtByKind: overrides.lastSignalAtByKind ?? {},
    todayDateKey: "2026-12-30",
    todayFirstActiveAt: null,
    todayLastActiveAt: null,
    typicalStartMinute: null,
    typicalEndMinute: null,
    observedDays: 0,
  };
}

function makeRhythm(overrides = {}) {
  return {
    now: new Date(2026, 11, 30, 10, 30, 0).getTime(),
    localDateKey: "2026-12-30",
    hourOfDay: 10,
    minuteOfDay: 10 * 60 + 30,
    dayOfWeek: 3,
    isFirstActiveToday: false,
    continuousActiveMinutes: 95,
    idleSeconds: 15,
    returnedAfterBreakMinutes: null,
    isFullscreenOrMeeting: false,
    isWindowFocused: true,
    activeRunningTasks: 0,
    pendingAttentionCount: 0,
    lastChatTurnMinutesAgo: 30,
    typicalStartMinute: null,
    typicalEndMinute: null,
    observedDays: 0,
    ...overrides,
  };
}

test("gatekeeper suppresses during quiet mode, fullscreen, pending approvals, and active typing", () => {
  const rhythm = makeRhythm();

  assert.equal(
    evaluatePresenceGate(rhythm, makeBaseState({ settings: { level: "quiet" } })).reason,
    "level_quiet",
  );
  assert.equal(
    evaluatePresenceGate(makeRhythm({ isFullscreenOrMeeting: true }), makeBaseState()).reason,
    "fullscreen_or_meeting",
  );
  assert.equal(
    evaluatePresenceGate(makeRhythm({ pendingAttentionCount: 1 }), makeBaseState()).reason,
    "pending_attention",
  );
  assert.equal(
    evaluatePresenceGate(makeRhythm({ activeRunningTasks: 1 }), makeBaseState()).reason,
    "active_running_tasks",
  );
  assert.equal(
    evaluatePresenceGate(makeRhythm({ idleSeconds: 2 }), makeBaseState()).reason,
    "user_actively_typing",
  );

  const ok = evaluatePresenceGate(rhythm, makeBaseState());
  assert.equal(ok.allow, true);
  assert.equal(ok.signalKind, "long_focus_stretch");
});

test("engagement attenuation stretches cooldown and halves budget after repeated ignores", () => {
  let score = DEFAULT_ENGAGEMENT_SCORE;
  const baseCooldown = computeEffectiveCooldownMs("balanced", score);
  for (let i = 0; i < 3; i += 1) {
    score = adjustEngagementScore(score, "ignored");
  }
  assert.ok(score < 0.7, `expected score < 0.7 after 3 ignores, got ${score}`);
  assert.ok(computeEffectiveCooldownMs("balanced", score) > baseCooldown * 1.4);

  // Further ignores hit low-engagement threshold and cut daily budget
  for (let i = 0; i < 3; i += 1) {
    score = adjustEngagementScore(score, "ignored");
  }
  assert.equal(computeEffectiveDailyBudget("balanced", score), 1);
  assert.equal(computeEffectiveDailyBudget("active", score), 3);

  // Engaging recovers score
  const boosted = adjustEngagementScore(score, "reply");
  assert.ok(boosted > score);
});

test("PresenceEngine full L1 ephemeral -> L2 reply & snooze lifecycle + skip respect", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-presence-test-"));
  let currentNow = new Date(2026, 11, 30, 9, 0, 0).getTime();
  let modelPayload = JSON.stringify({
    skip: false,
    mood: "warm",
    text: "早，今天节奏先稳着来？",
    quickReplies: [
      { label: "早呀", action: "reply" },
      { label: "先忙会儿", action: "snooze", snoozeMinutes: 120 },
    ],
  });

  try {
    const engine = new PresenceEngine({
      dataDir: dir,
      disableTimer: true,
      now: () => currentNow,
      getPrimaryPartner: () => ({
        agentId: "agent:chief",
        name: "幕僚长",
        channelId: "channel:general",
      }),
      getWorkPulse: () => ({ activeRunningTasks: 0, pendingAttentionCount: 0 }),
      completeCueJson: async () => modelPayload,
    });

    // First activity of the day triggers first_active_today
    engine.reportActivity({ isWindowFocused: true, idleSeconds: 0, now: currentNow });
    const cue = await engine.evaluateNow({ now: currentNow });
    assert.ok(cue, "expected first_active_today cue");
    assert.equal(cue.signalKind, "first_active_today");
    assert.equal(cue.text, "早，今天节奏先稳着来？");
    assert.equal(cue.quickReplies.length, 2);

    // Reply materializes cue (L1 -> L2) and clears activeCue
    const replyRes = engine.respond({
      cueId: cue.id,
      action: "reply",
      replyLabel: "早呀",
    });
    assert.equal(replyRes.materializedCue?.id, cue.id);
    assert.equal(replyRes.replyText, "早呀");
    assert.equal(replyRes.state.activeCue, null);
    assert.ok(replyRes.state.engagementScore > DEFAULT_ENGAGEMENT_SCORE);

    // Advance 3 hours of continuous work -> model chooses skip: true
    currentNow += 180 * 60_000;
    modelPayload = JSON.stringify({ skip: true });
    const skipped = await engine.evaluateNow({ now: currentNow });
    assert.equal(skipped, null);
    assert.equal(engine.getSnapshot().activeCue, null);

    // Snooze via settings suppresses evaluation
    engine.updateSettings({ snoozeMinutes: 90 });
    assert.ok(engine.getSnapshot().settings.snoozedUntil > currentNow);

    // triggerPreview bypasses snooze/budget for instant user preview without consuming daily count
    const countBeforePreview = engine.getSnapshot().cuesToday;
    modelPayload = JSON.stringify({
      skip: false,
      mood: "calm",
      text: "刚忙完一阵，要不要喘口气？",
      quickReplies: [{ label: "歇会儿", action: "reply" }],
    });
    const previewRes = await engine.triggerPreview({ now: currentNow });
    assert.equal(previewRes.ok, true);
    assert.equal(previewRes.cue?.text, "刚忙完一阵，要不要喘口气？");
    assert.equal(previewRes.state.cuesToday, countBeforePreview);

    engine.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
