import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildTurnDetails,
  buildTurnDetailsFromMatterRun,
  buildTurnDetailsFromRun,
  computeTurnDetailsPopoverPosition,
  resolveTurnProvider,
} from "./turn-details-presentation.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));

test("buildTurnDetails formats Codex-style usage with input, output, cache hit rate, reasoning, and model", () => {
  const details = buildTurnDetails({
    status: "completed",
    runtimeKind: "cli_process",
    runtimeProviderId: "rt:codex",
    runtimeModel: "gpt-5.4",
    usage: {
      model: "gpt-5.4",
      inputTokens: 120_000,
      cachedInputTokens: 100_000,
      outputTokens: 450,
      reasoningTokens: 120,
    },
    startedAt: 1_700_000_000_000,
    finishedAt: 1_700_000_156_000,
    durationMs: 156_000,
    tools: [
      { id: "t1", name: "bash", status: "completed" },
      { id: "t2", name: "read", status: "completed" },
      { id: "t3", name: "bash", status: "failed", error: "exit 1" },
    ],
    provider: {
      id: "rt:codex",
      name: "Codex CLI",
      kind: "cli_process",
      available: true,
    },
  });

  assert.equal(details.statusLabel, "已完成");
  assert.equal(details.statusTone, "done");
  assert.equal(details.engineLabel, "Codex CLI");
  assert.equal(details.modelLabel, "gpt-5.4");
  assert.equal(details.modelIsFallback, false);
  assert.equal(details.durationLabel, "2 分 36 秒");
  assert.equal(details.toolsSummary, "3 次（1 次失败）");
  assert.equal(details.tokens.hasTokenUsage, true);
  assert.equal(details.tokens.inputLabel, "120,000");
  assert.equal(details.tokens.outputLabel, "450");
  assert.equal(details.tokens.totalCompactLabel, "120.5k tok");
  assert.equal(details.tokens.cachedInputLabel, "100,000 (83%)");
  assert.equal(details.tokens.uncachedInputLabel, "20,000");
  assert.equal(details.tokens.reasoningLabel, "120");
  assert.equal(details.tokens.cacheWriteLabel, undefined);
  assert.equal(details.tokens.costLabel, undefined);
  assert.ok(details.finishedAtLabel);
});

test("a reported zero is distinct from unknown cache usage and cache accounting resolves across engines", () => {
  const show = (preset, cache) => buildTurnDetails({
    status: "completed", provider: { id: "rt:custom", preset },
    usage: { inputTokens: 100, ...cache },
  }).tokens;
  assert.equal(show("codex", {}).uncachedInputLabel, undefined);
  assert.equal(show("codex", {}).cachedInputLabel, undefined);
  assert.equal(show("codex", { cachedInputTokens: 0 }).cachedInputLabel, "0 (0%)");
  assert.equal(show("codex", { cachedInputTokens: 0 }).uncachedInputLabel, "100");
  assert.equal(show("codex", { cachedInputTokens: 100 }).uncachedInputLabel, "0");

  // Antigravity CLI (separate accounting): total input = 100 + 30 = 130, hit rate = 30/130 = 23%
  assert.equal(show("agy", { cachedInputTokens: 30 }).inputLabel, "130");
  assert.equal(show("agy", { cachedInputTokens: 30 }).uncachedInputLabel, "100");
  assert.equal(show("agy", { cachedInputTokens: 30 }).cachedInputLabel, "30 (23%)");
  assert.equal(show("agy", { cachedInputTokens: 30 }).totalCompactLabel, "130 tok");

  // Claude Code (separate accounting): total input = 100 + 20 + 10 = 130, hit rate = 20/130 = 15%
  assert.equal(show("claude", { cachedInputTokens: 20, cacheWriteTokens: 10 }).inputLabel, "130");
  assert.equal(show("claude", { cachedInputTokens: 20, cacheWriteTokens: 10 }).uncachedInputLabel, "100");
  assert.equal(show("claude", { cachedInputTokens: 20, cacheWriteTokens: 10 }).cachedInputLabel, "20 (15%)");
  assert.equal(show("claude", { cachedInputTokens: 20, cacheWriteTokens: 10 }).totalCompactLabel, "130 tok");

  // DeepSeek Harness (included accounting): input = 100, cacheRead = 60, cacheWrite = 10 -> uncached = 30, hit = 60%
  assert.equal(show("dsh", { cachedInputTokens: 60, cacheWriteTokens: 10 }).inputLabel, "100");
  assert.equal(show("dsh", { cachedInputTokens: 60, cacheWriteTokens: 10 }).uncachedInputLabel, "30");
  assert.equal(show("dsh", { cachedInputTokens: 60, cacheWriteTokens: 10 }).cachedInputLabel, "60 (60%)");

  // Unknown custom engine without totalTokens and ambiguous 0 < cached <= input avoids guessing a denominator
  assert.equal(show("custom", { cachedInputTokens: 30 }).uncachedInputLabel, undefined);
  assert.equal(show("custom", { cachedInputTokens: 30 }).cachedInputLabel, "30");
  // Unknown custom engine WITH totalTokens auto-detects separate vs included accounting
  assert.equal(show("custom", { cachedInputTokens: 30, outputTokens: 20, totalTokens: 150 }).cachedInputLabel, "30 (23%)");
  assert.equal(show("custom", { cachedInputTokens: 30, outputTokens: 20, totalTokens: 150 }).inputLabel, "130");
  assert.equal(show("custom", { cachedInputTokens: 30, outputTokens: 20, totalTokens: 120 }).cachedInputLabel, "30 (30%)");
  assert.equal(show("custom", { cachedInputTokens: 30, outputTokens: 20, totalTokens: 120 }).uncachedInputLabel, "70");
  // Unknown custom engine with zero cache is unambiguous
  assert.equal(show("custom", { cachedInputTokens: 0 }).cachedInputLabel, "0 (0%)");
  assert.equal(show("custom", { cachedInputTokens: 0 }).uncachedInputLabel, "100");
});

test("buildTurnDetails handles Anthropic and Antigravity separate cache accounting with unified total input and hit rate", () => {
  const details = buildTurnDetails({
    status: "completed",
    runtimeKind: "cli_process",
    runtimeProviderId: "rt:claude",
    usage: {
      model: "claude-sonnet-4-6",
      inputTokens: 120,
      cachedInputTokens: 45_000,
      cacheWriteTokens: 8_000,
      outputTokens: 900,
      costUsd: 0.0084,
    },
    durationMs: 850,
    provider: {
      id: "rt:claude",
      name: "Claude Code",
      kind: "cli_process",
      available: true,
    },
  });

  assert.equal(details.modelLabel, "claude-sonnet-4-6");
  assert.equal(details.durationLabel, "< 1 秒");
  assert.equal(details.tokens.hasTokenUsage, true);
  assert.equal(details.tokens.inputLabel, "53,120");
  assert.equal(details.tokens.outputLabel, "900");
  assert.equal(details.tokens.cachedInputLabel, "45,000 (85%)");
  assert.equal(details.tokens.uncachedInputLabel, "120");
  assert.equal(details.tokens.cacheWriteLabel, "8,000");
  assert.equal(details.tokens.totalCompactLabel, "54k tok");
  assert.equal(details.tokens.costLabel, "$0.0084");

  const agyTurn = buildTurnDetails({
    status: "completed",
    runtimeKind: "acp_local",
    runtimeProviderId: "rt:agy",
    usage: {
      model: "gemini-4-neon-xhigh",
      inputTokens: 88_451,
      cachedInputTokens: 303_329,
      cacheWriteTokens: 0,
      outputTokens: 6_407,
      reasoningTokens: 4_423,
    },
    provider: {
      id: "rt:agy",
      name: "Antigravity CLI",
      preset: "agy",
      kind: "acp_local",
      available: true,
    },
  });
  assert.equal(agyTurn.tokens.inputLabel, "391,780");
  assert.equal(agyTurn.tokens.outputLabel, "6,407");
  assert.equal(agyTurn.tokens.cachedInputLabel, "303,329 (77%)");
  assert.equal(agyTurn.tokens.uncachedInputLabel, "88,451");
  assert.equal(agyTurn.tokens.totalCompactLabel, "398.2k tok");

  // Warmup AGY run where cachedInputTokens <= inputTokens and legacy row lacks totalTokens
  const agyWarmup = buildTurnDetails({
    status: "completed",
    runtimeKind: "acp_local",
    runtimeProviderId: "rt:agy",
    usage: {
      model: "gemini-4-neon-xhigh",
      inputTokens: 195_454,
      cachedInputTokens: 190_817,
      cacheWriteTokens: 0,
      outputTokens: 2_895,
    },
  });
  assert.equal(agyWarmup.tokens.inputLabel, "386,271");
  assert.equal(agyWarmup.tokens.cachedInputLabel, "190,817 (49%)");
  assert.equal(agyWarmup.tokens.uncachedInputLabel, "195,454");
  assert.equal(agyWarmup.tokens.totalCompactLabel, "389.2k tok");
});

test("buildTurnDetails falls back cleanly when CLI omits model and token usage", () => {
  const details = buildTurnDetails({
    status: "interrupted",
    runtimeKind: "acp_local",
    runtimeProviderId: "rt:custom-acp",
    durationMs: 12_000,
  });

  assert.equal(details.statusLabel, "已中断");
  assert.equal(details.statusTone, "warn");
  assert.equal(details.engineLabel, "ACP 本地代理");
  assert.equal(details.modelLabel, "引擎默认");
  assert.equal(details.modelIsFallback, true);
  assert.equal(details.tokens.hasTokenUsage, false);
  assert.equal(details.durationLabel, "12 秒");
});

test("resolveTurnProvider prefers run runtimeProviderId over agent default and guards stale agent model overrides", () => {
  const codexProvider = { id: "rt:codex", name: "Codex CLI", kind: "cli_process", available: true };
  const claudeProvider = {
    id: "rt:claude",
    name: "Claude Code",
    kind: "cli_process",
    available: true,
    config: { model: "claude-opus-4-6" },
  };
  const providersById = new Map([
    [codexProvider.id, codexProvider],
    [claudeProvider.id, claudeProvider],
  ]);
  const agent = {
    id: "agent-dev",
    name: "开发工程师",
    runtimeProviderId: "rt:codex",
    runtimeOverride: { model: "gpt-5.4" },
  };

  // Run failed over to Claude: must resolve Claude provider and NOT leak agent's Codex model override
  const resolved = resolveTurnProvider("rt:claude", providersById, agent, codexProvider);
  assert.equal(resolved?.id, "rt:claude");

  const details = buildTurnDetailsFromMatterRun(
    {
      runId: "run-1",
      taskId: "task-1",
      status: "completed",
      runtimeKind: "cli_process",
      runtimeProviderId: "rt:claude",
      startedAt: 1000,
      updatedAt: 5000,
      finishedAt: 5000,
      durationMs: 4000,
      tools: [],
      cliLogCount: 0,
    },
    { provider: resolved, agent },
  );
  assert.equal(details.engineLabel, "Claude Code");
  assert.equal(details.modelLabel, "claude-opus-4-6");
  assert.equal(details.modelIsFallback, false);

  // Direct chat run adapter
  const chatDetails = buildTurnDetailsFromRun(
    {
      id: "run-2",
      status: "completed",
      createdAt: 10_000,
      updatedAt: 25_000,
      runtimeKind: "cli_process",
      runtimeProviderId: "rt:codex",
      usage: { inputTokens: 2_500, outputTokens: 600, costUsd: 0.05 },
      tools: [{ id: "tool-1", name: "read", status: "completed" }],
      artifacts: [],
    },
    { provider: codexProvider, agent },
  );
  assert.equal(chatDetails.modelLabel, "gpt-5.4");
  assert.equal(chatDetails.durationLabel, "15 秒");
  assert.equal(chatDetails.toolsSummary, "1 次");
  assert.equal(chatDetails.tokens.costLabel, "$0.05");
});

test("computeTurnDetailsPopoverPosition opens upward near bottom and flips downward near top", () => {
  const bottomPos = computeTurnDetailsPopoverPosition(
    { top: 720, bottom: 742, left: 48, right: 70 },
    { width: 1200, height: 800 },
  );
  assert.equal(bottomPos.placement, "up");
  assert.equal(bottomPos.bottom, 800 - 720 + 6);
  assert.equal(bottomPos.left, 48);

  const topPos = computeTurnDetailsPopoverPosition(
    { top: 50, bottom: 72, left: 1120, right: 1142 },
    { width: 1200, height: 800 },
  );
  assert.equal(topPos.placement, "down");
  assert.equal(topPos.top, 78);
  // Clamped horizontally inside viewport
  assert.equal(topPos.left, 1200 - 272 - 12);
});

test("TurnDetails popover lives on TurnAvatarWithEngine for both running and completed turns in MatterXrayView and ChatTurnRow", () => {
  const matterView = readFileSync(join(__dirname, "../panels/MatterXrayView.tsx"), "utf8");
  const chatTurnRow = readFileSync(join(__dirname, "../panels/ChatTurnRow.tsx"), "utf8");
  const avatarSrc = readFileSync(join(__dirname, "../panels/TurnRuntimeBadge.tsx"), "utf8");
  const buttonSrc = readFileSync(join(__dirname, "../panels/TurnDetailsButton.tsx"), "utf8");

  assert.match(matterView, /<TurnAvatarWithEngine[\s\S]*matterRun=\{rootRunSummary\}/);
  assert.match(matterView, /<TurnAvatarWithEngine[\s\S]*matterRun=\{followupRunSummary\}/);
  assert.match(matterView, /<TurnAvatarWithEngine[\s\S]*matterRun=\{linkedRunSummary\}/);
  assert.doesNotMatch(matterView, /<TurnDetailsButton\b/);

  assert.match(chatTurnRow, /<TurnAvatarWithEngine[\s\S]*run=\{run\}/);
  assert.doesNotMatch(chatTurnRow, /<TurnDetailsButton\b/);
  assert.doesNotMatch(chatTurnRow, /DeepRetryButton/);
  assert.doesNotMatch(matterView, /DeepRetryButton/);

  assert.match(avatarSrc, /TurnDetailsCardContent/);
  assert.match(avatarSrc, /pp-turn-details-popover/);
  assert.match(avatarSrc, /createPortal/);
  assert.match(buttonSrc, /export function TurnDetailsCardContent/);
  assert.match(buttonSrc, /createPortal/);
});

test("buildTurnDetails computes live elapsed duration and partial tokens while a turn is still running", () => {
  const agyProvider = { id: "rt:agy", name: "Antigravity CLI", preset: "agy", kind: "cli_process" };
  const startedAt = 1_700_000_000_000;
  const nowMs = startedAt + 65_000;

  const liveRun = buildTurnDetailsFromMatterRun(
    {
      runId: "run-live-1",
      taskId: "task-1",
      status: "running",
      runtimeKind: "cli_process",
      runtimeProviderId: "rt:agy",
      runtimeModel: "gemini-4-neon-xhigh",
      usage: { inputTokens: 120_000, outputTokens: 3_400, cachedInputTokens: 90_000, reasoningTokens: 1_200 },
      startedAt,
      updatedAt: startedAt + 5_000,
      durationMs: 5_000,
      tools: [],
      cliLogCount: 0,
    },
    { provider: agyProvider, nowMs },
  );

  assert.equal(liveRun.isRunning, true);
  assert.equal(liveRun.statusTone, "accent");
  assert.equal(liveRun.modelLabel, "gemini-4-neon-xhigh");
  assert.equal(liveRun.tokens.hasTokenUsage, true);
  assert.equal(liveRun.tokens.inputLabel, "210,000");
  assert.equal(liveRun.tokens.cachedInputLabel, "90,000 (43%)");
  assert.equal(liveRun.tokens.uncachedInputLabel, "120,000");
  assert.equal(liveRun.tokens.outputLabel, "3,400");
  assert.equal(liveRun.tokens.reasoningLabel, "1,200");
  assert.equal(liveRun.finishedAtLabel, undefined);
  // Uses live nowMs - startedAt (65s) instead of stale 5s snapshot durationMs
  assert.match(liveRun.durationLabel ?? "", /1 分 5 秒|1m 5s/);
});

test("buildTurnDetails formats native reasoningEffort values cleanly without synthetic Auto labels", () => {
  const codexProvider = { id: "rt:codex", name: "Codex CLI", preset: "codex", kind: "cli_process" };

  const ultra = buildTurnDetails({
    status: "completed",
    runtimeKind: "cli_process",
    runtimeProviderId: "rt:codex",
    runtimeModel: "gpt-6.2-sol",
    reasoningEffort: "ultra",
    provider: codexProvider,
  });
  assert.equal(ultra.modelLabel, "gpt-6.2-sol");
  assert.equal(ultra.effortLabel, "Ultra");

  const maxEffort = buildTurnDetails({
    status: "completed",
    runtimeKind: "cli_process",
    runtimeProviderId: "rt:codex",
    runtimeModel: "gpt-6.2-sol",
    reasoningEffort: "max",
    provider: codexProvider,
  });
  assert.equal(maxEffort.effortLabel, "Max");

  const unset = buildTurnDetails({
    status: "completed",
    runtimeKind: "cli_process",
    runtimeProviderId: "rt:codex",
    runtimeModel: "gpt-6.2-sol",
    provider: codexProvider,
  });
  assert.equal(unset.effortLabel, undefined);
});

test("buildTurnDetails surfaces sessionMode labels for resumed, clean, and fresh sessions", () => {
  const agyProvider = { id: "rt:agy", name: "Antigravity CLI", preset: "agy", kind: "cli_process" };

  const resumed = buildTurnDetailsFromMatterRun(
    {
      runId: "run-resumed",
      taskId: "t-1",
      status: "completed",
      runtimeKind: "cli_process",
      runtimeProviderId: "rt:agy",
      sessionMode: "resumed",
      startedAt: 1_000,
      updatedAt: 2_000,
      finishedAt: 2_000,
      durationMs: 1_000,
      tools: [],
      cliLogCount: 0,
    },
    { provider: agyProvider },
  );
  assert.equal(resumed.sessionTone, "done");
  assert.match(resumed.sessionLabel ?? "", /续接原会话|Resumed session/);

  const clean = buildTurnDetailsFromMatterRun(
    {
      runId: "run-clean",
      taskId: "t-2",
      status: "completed",
      runtimeKind: "cli_process",
      runtimeProviderId: "rt:agy",
      sessionMode: "clean",
      startedAt: 1_000,
      updatedAt: 2_000,
      finishedAt: 2_000,
      durationMs: 1_000,
      tools: [],
      cliLogCount: 0,
    },
    { provider: agyProvider },
  );
  assert.equal(clean.sessionTone, "accent");
  assert.match(clean.sessionLabel ?? "", /干净独立会话|Clean isolated session/);

  const fresh = buildTurnDetailsFromMatterRun(
    {
      runId: "run-fresh",
      taskId: "t-3",
      status: "completed",
      runtimeKind: "cli_process",
      runtimeProviderId: "rt:agy",
      sessionMode: "fresh",
      startedAt: 1_000,
      updatedAt: 2_000,
      finishedAt: 2_000,
      durationMs: 1_000,
      tools: [],
      cliLogCount: 0,
    },
    { provider: agyProvider },
  );
  assert.equal(fresh.sessionTone, "muted");
  assert.match(fresh.sessionLabel ?? "", /新建会话|Fresh session/);

  const pickerSrc = readFileSync(join(__dirname, "../panels/ComposerRuntimePicker.tsx"), "utf8");
  const detailsSrc = readFileSync(join(__dirname, "../panels/TurnDetailsButton.tsx"), "utf8");
  const subagentSrc = readFileSync(join(__dirname, "../panels/CrossEngineSubagentCard.tsx"), "utf8");
  const xraySrc = readFileSync(join(__dirname, "../panels/MatterXrayView.tsx"), "utf8");
  assert.match(pickerSrc, /engineSessions/);
  assert.match(pickerSrc, /onContextModeChange/);
  assert.match(pickerSrc, /onAutoReturnChange/);
  assert.match(pickerSrc, /切换主大脑/);
  assert.match(pickerSrc, /派单并交回/);
  assert.match(detailsSrc, /details\.sessionLabel/);
  assert.match(subagentSrc, /export \{ isDelegatedCrossEngineTurn \}/);
  assert.match(subagentSrc, /export const CrossEngineSubagentCard/);
  assert.match(xraySrc, /CrossEngineSubagentCard/);
  assert.match(xraySrc, /isDelegatedCrossEngineTurn/);
});
