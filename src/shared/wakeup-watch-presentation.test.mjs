import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  hasActiveWakeupWatches,
  partitionTaskRailMatters,
  resolveMatterInteractionState,
  resolveMatterSidebarStatus,
} from "./matter-disposition.ts";
import { classifyMatterTimelineItem } from "./matter-thread-presentation.ts";
import {
  buildWakeupWatchDockSummary,
  formatWakeupKindShortLabel,
  formatWakeupNextCheckLabel,
  supportsWakeupManualCheck,
} from "./wakeup-watch-presentation.ts";

function makeMatter(overrides = {}) {
  const now = Date.now();
  return {
    task: {
      id: "matter-1",
      title: "v3.5.3 双站正式发布",
      text: "发布",
      status: "completed",
      createdAt: now - 60_000,
      updatedAt: now,
    },
    ownerAgentId: "agent:ops",
    collaboratorIds: [],
    matterPhase: "running",
    disposition: "in_progress",
    progressDone: 0,
    progressTotal: 1,
    bossSummary: "等待唤醒中：轮询双站 OPS 审批单状态（命中后自动续跑）",
    pendingDecisionCount: 0,
    subtaskCount: 0,
    artifactCount: 0,
    ...overrides,
  };
}

function makeWatch(overrides = {}) {
  const now = Date.now();
  return {
    watchId: "aw_test123",
    kind: "command_poll",
    status: "active",
    label: "轮询双站 OPS 审批单状态",
    agentId: "agent:ops",
    targetAgentId: "agent:ops",
    channelId: "channel:general",
    rootTaskId: "matter-1",
    intervalSec: 120,
    maxTriggers: 1,
    triggerCount: 0,
    checkCount: 2,
    consecutiveErrors: 0,
    maxConsecutiveErrors: 5,
    nextCheckAt: now + 95_000,
    onTimeout: "wake",
    cancelGroupOnTrigger: true,
    wakePrompt: "两站审批通过后执行并行部署",
    configSummary: "每 2 分钟 · check-ops.sh",
    createdAt: now - 300_000,
    updatedAt: now - 25_000,
    ...overrides,
  };
}

test("Matter with active wakeup watches stays in active rail with 「等待唤醒中」 and does not pollute myTurn badge", () => {
  const watch = makeWatch();
  const matter = makeMatter({ activeWakeupWatches: [watch] });

  assert.equal(hasActiveWakeupWatches(matter), true);
  assert.equal(resolveMatterInteractionState(matter), "in_progress");

  const status = resolveMatterSidebarStatus(matter, "推进中");
  assert.equal(status.statusLabel, "等待唤醒中");
  assert.equal(status.railTag?.label, "等待唤醒中");
  assert.equal(status.statusTone, "busy");

  const partitioned = partitionTaskRailMatters([matter]);
  assert.equal(partitioned.myTurn.allMyTurn.length, 0);
  assert.equal(partitioned.waiting.length, 0);
  assert.equal(partitioned.inProgress.length, 1);
  assert.equal(partitioned.activeOrdered.length, 1);
});

test("A running followup takes precedence over an active wakeup watch in the task list", () => {
  const matter = makeMatter({ activeWakeupWatches: [makeWatch()], hasActiveTaskWork: true });

  const running = resolveMatterSidebarStatus(matter, "推进中");
  assert.equal(running.railTag?.label, "推进中");
  assert.equal(running.backgroundActivity, undefined);

  const waiting = resolveMatterSidebarStatus({ ...matter, hasActiveTaskWork: false }, "推进中");
  assert.equal(waiting.railTag?.label, "等待唤醒中");
  assert.equal(waiting.backgroundActivity, "wakeup");
});

test("Wakeup dock summary and thread presentation format cleanly", () => {
  const now = Date.now();
  const w1 = makeWatch({ kind: "command_poll", nextCheckAt: now + 95_000 });
  const w2 = makeWatch({ watchId: "aw_test456", kind: "connector_event", label: "监听飞书发布群", nextCheckAt: undefined });

  const single = buildWakeupWatchDockSummary([w1], "superun 运维工程师");
  assert.equal(single.headline, "等待唤醒中 · 轮询双站 OPS 审批单状态");
  assert.equal(single.modeChip, "命令轮询");
  assert.equal(single.wakeBadge, "命中后自动唤醒");

  const multi = buildWakeupWatchDockSummary([w1, w2], "superun 运维工程师");
  assert.match(multi.headline, /等待唤醒中（2 项）/);
  assert.equal(multi.modeChip, "2 路触发");

  // Single unified wait with 2 triggers shows 1 clear goal headline + combined modeChip
  const unifiedWait = makeWatch({
    label: "等待 uxarts-agents MR !780 合入 master",
    convergenceMode: "any",
    triggers: [
      {
        triggerId: "trg_poll_1",
        role: "primary",
        kind: "command_poll",
        status: "active",
        label: "GitLab MR !780 状态",
        maxTriggers: 1,
        triggerCount: 0,
        checkCount: 6,
        consecutiveErrors: 0,
        maxConsecutiveErrors: 5,
        nextCheckAt: now + 29_000,
        configSummary: "每 1 分钟 · glab api projects/15281/merge_requests/780",
        createdAt: now - 360_000,
        updatedAt: now - 30_000,
      },
      {
        triggerId: "trg_feishu_2",
        role: "progress",
        kind: "connector_event",
        status: "active",
        label: "知擎 A2A 群 @砚仔 回复",
        maxTriggers: 5,
        triggerCount: 0,
        checkCount: 0,
        consecutiveErrors: 0,
        maxConsecutiveErrors: 5,
        configSummary: "feishu · 发送人匹配「砚仔」",
        createdAt: now - 360_000,
        updatedAt: now - 360_000,
      },
    ],
  });
  const unifiedSummary = buildWakeupWatchDockSummary([unifiedWait], "幕僚长");
  assert.equal(unifiedSummary.headline, "等待唤醒中 · 等待 uxarts-agents MR !780 合入 master");
  assert.equal(unifiedSummary.modeChip, "2 路触发");
  assert.equal(unifiedSummary.triggerCount, 2);
  assert.equal(unifiedSummary.soonestNextCheckAt, now + 29_000);

  // Empty label falls back cleanly without trailing separator or raw placeholder
  const emptySingle = buildWakeupWatchDockSummary([makeWatch({ label: "   " })]);
  assert.equal(emptySingle.headline, "等待唤醒中 · 异步监听");
  const emptyMulti = buildWakeupWatchDockSummary([makeWatch({ label: "" }), w2]);
  assert.equal(emptyMulti.headline, "等待唤醒中（2 项）· 异步监听 等");

  assert.equal(formatWakeupKindShortLabel("connector_event"), "外部消息订阅");
  assert.equal(supportsWakeupManualCheck("command_poll"), true);
  assert.equal(supportsWakeupManualCheck("connector_event"), false);
  assert.equal(formatWakeupNextCheckLabel(now + 1_000, now), "即将检测");
  assert.equal(formatWakeupNextCheckLabel(now + 95_000, now), "1 分 35 秒后检测");

  const notice = classifyMatterTimelineItem({
    id: "mail-1",
    kind: "mail",
    at: now,
    subKind: "boss_instruction",
    title: "异步唤醒续跑",
    body: "触发详情",
    metadata: {
      triggerKind: "async_wakeup_triggered",
      triggerLabel: "命令轮询命中（轮询双站 OPS 审批单状态），已自动唤醒续跑",
      wakeupTriggerReason: "matched",
    },
  }, {});
  assert.equal(notice.kind, "system_notice");
  assert.equal(notice.icon, "clock");
  assert.equal(notice.tone, "accent");
  assert.match(notice.label, /命令轮询命中/);

  // Minimalist dock copy guard: no redundant partner name in wakeup dock copy & technical config stays collapsible
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, "../..");
  const desktopDockSrc = fs.readFileSync(path.join(repoRoot, "src/panels/ActiveWakeupWatchDock.tsx"), "utf8");
  const mobileDockSrc = fs.readFileSync(path.join(repoRoot, "src/web/mobile/MobileLiveDocks.tsx"), "utf8");
  assert.doesNotMatch(desktopDockSrc, /自动唤醒\s*\{partner\}|automatically wake\s*\{partner\}/i);
  assert.doesNotMatch(mobileDockSrc, /唤醒\s*\{partner\}|Auto-wakes\s*\{partner\}/i);
  assert.match(desktopDockSrc, /pp-wakeup-tech-toggle/);
  assert.match(mobileDockSrc, /m-wakeup-tech-toggle/);
});
