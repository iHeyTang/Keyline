import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CONTENT_FILTER_REASON, LOCKED_RUNTIME_PAUSE_PREFIX } from "../../packages/agent/protocol.ts";
import { AI_ACCOUNT_LIMIT } from "../../packages/agent/service-entitlements.ts";
import {
  buildDirectChatResumePrompt,
  classifyRuntimeAnomaly,
} from "./runtime-recovery.ts";

test("classifyRuntimeAnomaly distinguishes interrupted restarts, network hiccups, timeouts, rate limits, and generic errors", () => {
  const restarted = classifyRuntimeAnomaly("interrupted", "应用关闭或重启，本次运行被中断。已有进展已保留。");
  assert.equal(restarted.kind, "interrupted");
  assert.equal(restarted.pillLabel, "进展已保留");
  assert.equal(restarted.primaryLabel, "继续运行");
  assert.equal(restarted.technicalDetail, undefined);

  const customInterrupted = classifyRuntimeAnomaly("interrupted", "SIGKILL from OS memory pressure");
  assert.equal(customInterrupted.kind, "interrupted");
  assert.equal(customInterrupted.technicalDetail, "SIGKILL from OS memory pressure");

  const network = classifyRuntimeAnomaly("failed", "fetch failed: ECONNRESET socket hang up");
  assert.equal(network.kind, "network");
  assert.equal(network.pillLabel, "网络波动");
  assert.equal(network.primaryLabel, "继续重试");
  assert.match(network.technicalDetail ?? "", /ECONNRESET/);

  const timeout = classifyRuntimeAnomaly("failed", "Request timed out after 120000ms");
  assert.equal(timeout.kind, "timeout");
  assert.equal(timeout.pillLabel, "执行超时");

  const idleTimeout = classifyRuntimeAnomaly("failed", "ACP 执行超时（连续 15 分钟无响应）。");
  assert.equal(idleTimeout.kind, "timeout");
  assert.equal(idleTimeout.pillLabel, "执行超时");
  assert.match(idleTimeout.description, /等待响应超过时限/);

  const ceilingTimeout = classifyRuntimeAnomaly("failed", "ACP 执行超时（已达单轮最长执行上限 120 分钟）。");
  assert.equal(ceilingTimeout.kind, "timeout");
  assert.equal(ceilingTimeout.pillLabel, "执行超时");
  assert.match(ceilingTimeout.description, /累计执行已达最长时限/);

  const rateLimit = classifyRuntimeAnomaly("failed", "HTTP 429 rate_limit_exceeded");
  assert.equal(rateLimit.kind, "rate_limit");
  assert.equal(rateLimit.pillLabel, "引擎受限");
  const locked = classifyRuntimeAnomaly("failed", LOCKED_RUNTIME_PAUSE_PREFIX + "HTTP 429 rate limit exceeded");
  assert.equal(locked.title, "主模型不可用，本轮已暂停");
  assert.equal(locked.primaryLabel, "重试当前模型");
  assert.equal(locked.technicalDetail, "HTTP 429 rate limit exceeded");
  const accountLimit = classifyRuntimeAnomaly("failed", AI_ACCOUNT_LIMIT);
  assert.equal(accountLimit.pillLabel, "个人额度");
  assert.match(accountLimit.description, /缩短上下文/);
  assert.equal(accountLimit.technicalDetail, undefined);

  const filter = classifyRuntimeAnomaly("failed", CONTENT_FILTER_REASON);
  assert.equal(filter.kind, "runtime_error");
  assert.match(filter.title, /内容过滤/);

  const chineseErr = classifyRuntimeAnomaly("failed", "外部工具返回非零退出码");
  assert.equal(chineseErr.kind, "runtime_error");
  assert.equal(chineseErr.description, "外部工具返回非零退出码");
  assert.equal(chineseErr.technicalDetail, undefined);

  const rawErr = classifyRuntimeAnomaly("failed", "Error: spawn ENOENT /usr/local/bin/codex");
  assert.equal(rawErr.kind, "runtime_error");
  assert.equal(rawErr.technicalDetail, "Error: spawn ENOENT /usr/local/bin/codex");
});

test("buildDirectChatResumePrompt preserves context for interrupted turns and resends cleanly on failure", () => {
  const resume = buildDirectChatResumePrompt("interrupted", "为啥看不到可购买的情况");
  assert.match(resume, /承接刚才的上下文与进展继续完成/);
  assert.match(resume, /为啥看不到可购买的情况/);

  const retry = buildDirectChatResumePrompt("failed", "为啥看不到可购买的情况");
  assert.equal(retry, "为啥看不到可购买的情况");
});

test("RuntimeRecoveryCard is wired only for software-level anomalies in both Matter and direct chat", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, "../..");
  const xraySrc = fs.readFileSync(path.join(repoRoot, "src/panels/MatterXrayView.tsx"), "utf8");
  const chatTurnSrc = fs.readFileSync(path.join(repoRoot, "src/panels/ChatTurnRow.tsx"), "utf8");
  const cardSrc = fs.readFileSync(path.join(repoRoot, "src/panels/RuntimeRecoveryCard.tsx"), "utf8");
  const cardCss = fs.readFileSync(path.join(repoRoot, "src/panels/runtime-recovery-card.css"), "utf8");

  assert.match(xraySrc, /<RuntimeRecoveryCard\b/);
  assert.match(chatTurnSrc, /<RuntimeRecoveryCard\b/);
  assert.match(cardSrc, /from\s+["']\.\.\/shared\/StreamCard["']/);
  assert.match(cardCss, /\.pp-recovery-actions \.kl-sc-action\s*\{[^}]*height:\s*28px;/s);
});
