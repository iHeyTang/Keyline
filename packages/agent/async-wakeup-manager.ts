import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, readdirSync, statSync, watch as fsWatch, type FSWatcher } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { stripAnsi } from "./async-command-manager.ts";
import { evaluateTwoStageGate } from "./automation-pipeline.ts";
import {
  boundText,
  errorMessage,
  type ActiveWakeupWatchSummary,
  type WakeupMatchMode,
  type WakeupTimeoutAction,
  type WakeupWatchConfig,
  type WakeupWatchKind,
  type WakeupWatchStatus,
} from "./protocol.ts";
import { buildEnhancedShellEnv } from "./runtime-adapter.ts";
import { computeWebDiffSummary, extractWebWatcherContent } from "./web-watcher.ts";

export interface WakeupWatchRecord {
  id: string;
  groupId?: string;
  kind: WakeupWatchKind;
  status: WakeupWatchStatus;
  label: string;
  reason?: string;
  channelId: string;
  agentId: string;
  targetAgentId: string;
  taskId?: string;
  rootTaskId?: string;
  createdByRunId?: string;
  config: WakeupWatchConfig;
  wakePrompt: string;
  intervalSec?: number;
  maxTriggers: number;
  triggerCount: number;
  checkCount: number;
  consecutiveErrors: number;
  maxConsecutiveErrors: number;
  baselineHash?: string;
  lastOutputPreview?: string;
  lastSummary?: string;
  lastError?: string;
  lastCheckedAt?: number;
  nextCheckAt?: number;
  lastTriggeredAt?: number;
  expiresAt?: number;
  onTimeout: WakeupTimeoutAction;
  cancelGroupOnTrigger: boolean;
  signalToken?: string;
  createdAt: number;
  updatedAt: number;
}

export interface CreateWakeupWatchInput {
  kind: WakeupWatchKind;
  label: string;
  wakePrompt: string;
  reason?: string;
  groupId?: string;
  cancelGroupOnTrigger?: boolean;
  channelId: string;
  agentId: string;
  targetAgentId?: string;
  taskId?: string;
  rootTaskId?: string;
  createdByRunId?: string;
  config: WakeupWatchConfig;
  intervalSec?: number;
  maxDurationSec?: number;
  expiresAt?: number;
  onTimeout?: WakeupTimeoutAction;
  maxTriggers?: number;
  maxConsecutiveErrors?: number;
  baselineText?: string;
  defaultCwd?: string;
}

export type AsyncWakeupTriggerReason =
  | "matched"
  | "timeout"
  | "error_threshold"
  | "manual_trigger";

export interface AsyncWakeupEvent {
  watch: ActiveWakeupWatchSummary;
  triggerReason: AsyncWakeupTriggerReason;
  triggerSequence: number;
  summary: string;
  evidence?: string;
  payload?: Record<string, unknown>;
  triggeredAt: number;
}

export interface ConnectorEventObservation {
  sourceId?: string;
  /** Provider-normalized resource key. Keep external chat/message IDs unchanged for links. */
  resourceId?: string;
  filters?: Record<string, string | string[]>;
  /** Local receipt only. Does not cross the connector RPC boundary. */
  flowDelivery?: { completed(id: string): boolean; complete(id: string): void };
  externalEventId: string;
  platform: string;
  endpointId: string;
  externalChatId: string;
  externalMessageId?: string;
  sourceKind?: string;
  mentionsBotSelf?: boolean;
  chatTitle?: string;
  senderName?: string;
  senderOpenId?: string;
  senderType?: "user" | "bot" | "app";
  isLocalManagedBot?: boolean;
  text: string;
  sourceUrl?: string;
  replyContext?: Record<string, unknown>;
  timestamp: number;
}

export interface WakeupCheckNowResult {
  watch: ActiveWakeupWatchSummary;
  matched: boolean;
  summary: string;
  outputPreview?: string;
  error?: string;
}

export interface AsyncWakeupManagerDeps {
  store: AsyncWakeupStore;
  onWakeup: (event: AsyncWakeupEvent) => void;
  onStateChanged?: (channelId: string, rootTaskId?: string) => void;
  onSilentExpire?: (watch: ActiveWakeupWatchSummary) => void;
  runMicroTool?: (
    toolId: string,
    input: Record<string, unknown>,
    scope: { agentId: string; channelId: string; rootTaskId?: string },
  ) => Promise<{ outputText: string; rawOutput: unknown }>;
  isMatterReady?: (matterId: string) => { ready: boolean; title: string; summary: string };
  getSignalBaseUrl?: () => string | undefined;
  fetcher?: (
    url: string,
    init: RequestInit,
  ) => Promise<{ ok: boolean; status: number; text: string }>;
  maxActivePerScope?: number;
  maxActiveGlobal?: number;
  tickIntervalMs?: number;
}

const VALID_KINDS = new Set<WakeupWatchKind>([
  "command_poll",
  "http_poll",
  "tool_poll",
  "connector_event",
  "file_event",
  "webhook_signal",
  "timer",
  "matter_event",
]);

const DEFAULT_POLL_INTERVAL_SEC = 60;
const MIN_POLL_INTERVAL_SEC = 15;
const MAX_POLL_INTERVAL_SEC = 86_400;
const DEFAULT_FILE_FALLBACK_INTERVAL_SEC = 30;
const DEFAULT_MAX_DURATION_SEC = 86_400; // 24 hours
const MAX_DURATION_SEC = 30 * 86_400;    // 30 days
const DEFAULT_PROBE_TIMEOUT_SEC = 30;
const MAX_PROBE_TIMEOUT_SEC = 120;
const DEFAULT_MAX_CONSECUTIVE_ERRORS = 5;
const DEFAULT_MAX_ACTIVE_PER_SCOPE = 12;
const DEFAULT_MAX_ACTIVE_GLOBAL = 64;
const MAX_CONCURRENT_PROBES = 8;
const MAX_PROBE_CAPTURE_BYTES = 64 * 1024;
const MAX_PREVIEW_CHARS = 3_600;
const MAX_SEEN_CONNECTOR_EVENTS = 512;

export function isWakeupWatchKind(raw: unknown): raw is WakeupWatchKind {
  return typeof raw === "string" && VALID_KINDS.has(raw as WakeupWatchKind);
}

export function formatWakeupWatchKindLabel(kind: WakeupWatchKind): string {
  switch (kind) {
    case "command_poll": return "命令轮询";
    case "http_poll": return "接口轮询";
    case "tool_poll": return "小工具预筛";
    case "connector_event": return "外部消息订阅";
    case "file_event": return "文件监听";
    case "webhook_signal": return "回调信号";
    case "timer": return "定时复检";
    case "matter_event": return "前置任务依赖";
  }
}

export function formatWakeupDurationCompact(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  if (safe < 1_000) return "不足 1 秒";
  const totalSec = Math.floor(safe / 1_000);
  if (totalSec < 60) return `${totalSec} 秒`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins} 分 ${secs} 秒` : `${mins} 分钟`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `${hours} 小时 ${remMins} 分` : `${hours} 小时`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days} 天 ${remHours} 小时` : `${days} 天`;
}

function sha1Normalized(text: string): string {
  return createHash("sha1").update(text.replace(/\r\n/g, "\n").trim()).digest("hex");
}

function safeTokenEqual(candidate: string, expected: string): boolean {
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function expandHomePath(raw: string, baseCwd?: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return resolve(join(homedir(), trimmed.slice(2)));
  }
  if (isAbsolute(trimmed)) return resolve(trimmed);
  return baseCwd ? resolve(baseCwd, trimmed) : resolve(trimmed);
}

function compileRegex(pattern: string, flags = "i"): RegExp {
  const cleanedFlags = flags.replace(/[^gimsu]/g, "") || "i";
  if (pattern.length > 500) {
    throw new Error("匹配正则表达式过长（上限 500 字符）。");
  }
  try {
    return new RegExp(pattern, cleanedFlags);
  } catch (err) {
    throw new Error(`匹配正则表达式无效：${errorMessage(err)}`);
  }
}

function matchesPatternOrSubstring(target: string, pattern: string, flags = "i"): boolean {
  try {
    return new RegExp(pattern, flags.replace(/[^gimsu]/g, "") || "i").test(target);
  } catch {
    return target.toLowerCase().includes(pattern.toLowerCase());
  }
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

function resolvePosixShell(): string {
  const preferred = process.env.SHELL?.trim();
  if (preferred && (preferred.endsWith("/zsh") || preferred.endsWith("/bash") || preferred.endsWith("/sh")) && existsSync(preferred)) {
    return preferred;
  }
  for (const candidate of ["/bin/zsh", "/bin/bash", "/bin/sh"]) {
    if (existsSync(candidate)) return candidate;
  }
  return "/bin/sh";
}

function terminateProbeTree(pid: number | undefined, child: ReturnType<typeof spawn> | undefined): void {
  if (process.platform === "win32" && typeof pid === "number" && pid > 0) {
    try {
      execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {});
    } catch { /* ignore */ }
    return;
  }
  if (process.platform !== "win32" && typeof pid === "number" && pid > 0) {
    try {
      process.kill(-pid, "SIGTERM");
      const force = setTimeout(() => {
        try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
      }, 1_000);
      force.unref?.();
      return;
    } catch { /* fall back */ }
  }
  try { child?.kill("SIGTERM"); } catch { /* ignore */ }
}

async function runShellProbe(params: {
  command: string;
  cwd: string;
  timeoutSec: number;
}): Promise<{ exitCode: number | null; signal: string | null; output: string; timedOut: boolean }> {
  const env = buildEnhancedShellEnv({ CI: process.env.CI ?? "1" });
  const isWin = process.platform === "win32";
  const child = isWin
    ? spawn(process.env.COMSPEC || "cmd.exe", ["/d", "/s", "/c", params.command], {
      cwd: params.cwd,
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    })
    : spawn(resolvePosixShell(), ["-c", params.command], {
      cwd: params.cwd,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let timedOut = false;
    let settled = false;

    const onChunk = (chunk: Buffer) => {
      if (totalBytes >= MAX_PROBE_CAPTURE_BYTES) return;
      const take = chunk.subarray(0, Math.max(0, MAX_PROBE_CAPTURE_BYTES - totalBytes));
      if (take.byteLength > 0) {
        chunks.push(take);
        totalBytes += take.byteLength;
      }
    };

    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);

    const timer = setTimeout(() => {
      timedOut = true;
      terminateProbeTree(child.pid, child);
    }, Math.max(1_000, params.timeoutSec * 1_000));
    timer.unref?.();

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    });

    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const raw = Buffer.concat(chunks).toString("utf8");
      const output = stripAnsi(raw).trim();
      resolvePromise({
        exitCode: code,
        signal,
        output,
        timedOut,
      });
    });
  });
}

export function buildWakeupConfigSummary(
  kind: WakeupWatchKind,
  config: WakeupWatchConfig,
  intervalSec?: number,
): string {
  const everyText = intervalSec
    ? (intervalSec >= 60 ? `每 ${Math.round(intervalSec / 60)} 分钟` : `每 ${intervalSec} 秒`)
    : "";
  switch (kind) {
    case "command_poll": {
      const cmd = boundText((config.command ?? "").replace(/\s+/g, " ").trim(), 120);
      const mode = config.matchMode ?? "exit_zero";
      return `${everyText ? `${everyText} · ` : ""}${cmd}（条件：${mode}${config.matchPattern ? ` / ${boundText(config.matchPattern, 40)}` : ""}）`;
    }
    case "http_poll": {
      const url = boundText((config.url ?? "").trim(), 120);
      const mode = config.matchMode ?? "output_change";
      return `${everyText ? `${everyText} · ` : ""}${config.method ?? "GET"} ${url}（${mode}）`;
    }
    case "tool_poll": {
      const mode = config.matchMode ?? "on_non_empty";
      return `${everyText ? `${everyText} · ` : ""}小工具 ${config.toolId ?? ""}（${mode}）`;
    }
    case "connector_event": {
      const parts: string[] = [];
      if (config.platform) parts.push(config.platform);
      if (config.chatTitleContains) parts.push(`群/会话含「${config.chatTitleContains}」`);
      else if (config.externalChatId) parts.push(`chat:${boundText(config.externalChatId, 28)}`);
      if (config.senderMatch) parts.push(`发送人匹配「${boundText(config.senderMatch, 32)}」`);
      if (config.textPattern) parts.push(`内容匹配 /${boundText(config.textPattern, 40)}/`);
      return parts.join(" · ") || "监听已连接外部渠道的新消息";
    }
    case "file_event": {
      const modeLabel = config.fileEventMode === "exists"
        ? "等待文件出现"
        : config.fileEventMode === "modified"
          ? "监听文件变更"
          : "监听新文件";
      return `${modeLabel} · ${boundText(config.targetPath ?? "", 120)}`;
    }
    case "webhook_signal":
      return "等待本地 HTTP 回调或 CLI 信号触发";
    case "timer": {
      if (config.wakeAt) {
        const dt = new Date(config.wakeAt);
        const hh = String(dt.getHours()).padStart(2, "0");
        const mm = String(dt.getMinutes()).padStart(2, "0");
        return `定时唤醒 · ${dt.getMonth() + 1}/${dt.getDate()} ${hh}:${mm}${everyText ? `（间隔 ${everyText}）` : ""}`;
      }
      return everyText ? `定时复检 · ${everyText}` : "定时唤醒";
    }
    case "matter_event": {
      const count = config.waitForMatterIds?.length ?? 0;
      const mode = config.waitMode === "any" ? "任意一个" : "全部";
      return `等待 ${count} 个前置任务${mode}完成`;
    }
  }
}

export function buildWakeupWatchTriggerLabel(event: AsyncWakeupEvent): string {
  const kindLabel = formatWakeupWatchKindLabel(event.watch.kind);
  if (event.triggerReason === "timeout") {
    return `异步监听已达等待上限（${event.watch.label}），已自动唤醒处理`;
  }
  if (event.triggerReason === "error_threshold") {
    return `异步监听连续检测异常（${event.watch.label}），已自动唤醒排查`;
  }
  if (event.triggerReason === "manual_trigger") {
    return `已手动提前唤醒（${event.watch.label}）`;
  }
  return `${kindLabel}命中（${event.watch.label}），已自动唤醒续跑`;
}

export function buildWakeupWatchPrompt(event: AsyncWakeupEvent): string {
  const { watch } = event;
  const kindLabel = formatWakeupWatchKindLabel(watch.kind);
  const waitedMs = Math.max(0, event.triggeredAt - watch.createdAt);
  const reasonHeadline = event.triggerReason === "timeout"
    ? "已达到你预设的最长等待时间（超时唤醒）"
    : event.triggerReason === "error_threshold"
      ? `连续 ${watch.consecutiveErrors} 次探测异常，已停止该监听并唤醒你排查`
      : event.triggerReason === "manual_trigger"
        ? "用户主动点击「立即唤醒」提前恢复执行"
        : `监听条件已命中（第 ${event.triggerSequence}/${watch.maxTriggers} 次触发）`;

  const lines: string[] = [
    `【Keyline 长周期异步唤醒通知】`,
    `- 监听名称：${watch.label}（watchId: ${watch.watchId}${watch.groupId ? ` · groupId: ${watch.groupId}` : ""}）`,
    `- 监测方式：${kindLabel}（${watch.configSummary}）`,
    `- 唤醒原因：${reasonHeadline}`,
    `- 等待耗时：${formatWakeupDurationCompact(waitedMs)}${watch.checkCount > 0 ? `（共 0-Token 检测 ${watch.checkCount} 次）` : ""}`,
    `- 触发摘要：${event.summary}`,
  ];

  if (event.evidence?.trim()) {
    lines.push(`触发证据 / 最新探测内容：\n\`\`\`\n${boundText(event.evidence.trim(), 3_600)}\n\`\`\``);
  }

  lines.push(`你挂起监听时留下的唤醒指令：\n${watch.wakePrompt}`);

  if (event.triggerReason === "timeout") {
    lines.push("请先核查当前外部实际状态，并自主决定下一步：如仍需继续等待（例如先催办再续挂监听），调用 `wakeup_watch_create` 挂载新一轮监听后，只需用一句话简述当前进展与后续等待即可结束本轮；若确认无法继续或需老板决策，再向老板完整汇报。");
  } else if (event.triggerReason === "error_threshold") {
    lines.push("请先排查探测失败原因（如凭据过期、命令报错或接口变化）；若可修复并改用更稳妥的监测方式，重新调用 `wakeup_watch_create` 后一句话说明即可结束本轮；若确实需要老板介入，再向老板说明。");
  } else {
    lines.push("请直接基于上述触发事实核实最新状态并继续推进后续步骤：若后续还有新的长周期外部等待，调用 `wakeup_watch_create` 挂载监听后只需用一句话交代当前进展与去向即可结束本轮；全部完成后再输出完整交付。");
  }

  return lines.join("\n\n");
}

export function buildActiveWakeupWatchesContextNote(
  watches: readonly ActiveWakeupWatchSummary[],
): string | undefined {
  const active = watches.filter((w) => w.status === "active");
  if (active.length === 0) return undefined;
  const lines = active.slice(0, 6).map((w) => {
    const kindLabel = formatWakeupWatchKindLabel(w.kind);
    const checks = w.checkCount > 0 ? `已检 ${w.checkCount} 次` : "等待中";
    const last = w.lastSummary ? ` · 最近：${boundText(w.lastSummary, 80)}` : "";
    return `- [${w.watchId}] ${w.label}（${kindLabel} · ${checks}${last}）`;
  });
  return [
    `【当前任务已有 ${active.length} 个正在值守的异步唤醒监听】`,
    ...lines,
    "如用户本轮要求取消等待、调整条件或状态已人工完结，可调用 `wakeup_watch_cancel` 清理不再需要的监听，避免重复唤醒。",
  ].join("\n");
}

interface WatchRow {
  id: string;
  group_id: string | null;
  kind: string;
  status: string;
  label: string;
  reason: string | null;
  channel_id: string;
  agent_id: string;
  target_agent_id: string;
  task_id: string | null;
  root_task_id: string | null;
  created_by_run_id: string | null;
  config_json: string;
  wake_prompt: string;
  interval_sec: number | null;
  max_triggers: number;
  trigger_count: number;
  check_count: number;
  consecutive_errors: number;
  max_consecutive_errors: number;
  baseline_hash: string | null;
  last_output_preview: string | null;
  last_summary: string | null;
  last_error: string | null;
  last_checked_at: number | null;
  next_check_at: number | null;
  last_triggered_at: number | null;
  expires_at: number | null;
  on_timeout: string;
  cancel_group_on_trigger: number;
  signal_token: string | null;
  created_at: number;
  updated_at: number;
}

function rowToRecord(row: WatchRow): WakeupWatchRecord {
  let config: WakeupWatchConfig = {};
  try {
    const parsed = JSON.parse(row.config_json);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      config = parsed as WakeupWatchConfig;
    }
  } catch { /* fallback empty */ }

  return {
    id: row.id,
    ...(row.group_id ? { groupId: row.group_id } : {}),
    kind: (isWakeupWatchKind(row.kind) ? row.kind : "timer"),
    status: (row.status as WakeupWatchStatus) || "active",
    label: row.label,
    ...(row.reason ? { reason: row.reason } : {}),
    channelId: row.channel_id,
    agentId: row.agent_id,
    targetAgentId: row.target_agent_id,
    ...(row.task_id ? { taskId: row.task_id } : {}),
    ...(row.root_task_id ? { rootTaskId: row.root_task_id } : {}),
    ...(row.created_by_run_id ? { createdByRunId: row.created_by_run_id } : {}),
    config,
    wakePrompt: row.wake_prompt,
    ...(row.interval_sec !== null ? { intervalSec: row.interval_sec } : {}),
    maxTriggers: row.max_triggers,
    triggerCount: row.trigger_count,
    checkCount: row.check_count,
    consecutiveErrors: row.consecutive_errors,
    maxConsecutiveErrors: row.max_consecutive_errors,
    ...(row.baseline_hash !== null ? { baselineHash: row.baseline_hash } : {}),
    ...(row.last_output_preview !== null ? { lastOutputPreview: row.last_output_preview } : {}),
    ...(row.last_summary !== null ? { lastSummary: row.last_summary } : {}),
    ...(row.last_error !== null ? { lastError: row.last_error } : {}),
    ...(row.last_checked_at !== null ? { lastCheckedAt: row.last_checked_at } : {}),
    ...(row.next_check_at !== null ? { nextCheckAt: row.next_check_at } : {}),
    ...(row.last_triggered_at !== null ? { lastTriggeredAt: row.last_triggered_at } : {}),
    ...(row.expires_at !== null ? { expiresAt: row.expires_at } : {}),
    onTimeout: row.on_timeout === "expire" ? "expire" : "wake",
    cancelGroupOnTrigger: Boolean(row.cancel_group_on_trigger),
    ...(row.signal_token ? { signalToken: row.signal_token } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class AsyncWakeupStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  initialize(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS async_wakeup_watches (
        id TEXT PRIMARY KEY,
        group_id TEXT,
        kind TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        label TEXT NOT NULL,
        reason TEXT,
        channel_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        target_agent_id TEXT NOT NULL,
        task_id TEXT,
        root_task_id TEXT,
        created_by_run_id TEXT,
        config_json TEXT NOT NULL,
        wake_prompt TEXT NOT NULL,
        interval_sec INTEGER,
        max_triggers INTEGER NOT NULL DEFAULT 1,
        trigger_count INTEGER NOT NULL DEFAULT 0,
        check_count INTEGER NOT NULL DEFAULT 0,
        consecutive_errors INTEGER NOT NULL DEFAULT 0,
        max_consecutive_errors INTEGER NOT NULL DEFAULT 5,
        baseline_hash TEXT,
        last_output_preview TEXT,
        last_summary TEXT,
        last_error TEXT,
        last_checked_at INTEGER,
        next_check_at INTEGER,
        last_triggered_at INTEGER,
        expires_at INTEGER,
        on_timeout TEXT NOT NULL DEFAULT 'wake',
        cancel_group_on_trigger INTEGER NOT NULL DEFAULT 1,
        signal_token TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS async_wakeup_watches_status_next_idx
        ON async_wakeup_watches(status, next_check_at);
      CREATE INDEX IF NOT EXISTS async_wakeup_watches_root_idx
        ON async_wakeup_watches(root_task_id, status);
      CREATE INDEX IF NOT EXISTS async_wakeup_watches_channel_idx
        ON async_wakeup_watches(channel_id, status);
      CREATE INDEX IF NOT EXISTS async_wakeup_watches_token_idx
        ON async_wakeup_watches(signal_token);
      CREATE INDEX IF NOT EXISTS async_wakeup_watches_group_idx
        ON async_wakeup_watches(group_id, status);
    `);
  }

  insert(record: WakeupWatchRecord): WakeupWatchRecord {
    this.db.prepare(`INSERT INTO async_wakeup_watches (
      id, group_id, kind, status, label, reason, channel_id, agent_id, target_agent_id,
      task_id, root_task_id, created_by_run_id, config_json, wake_prompt,
      interval_sec, max_triggers, trigger_count, check_count, consecutive_errors, max_consecutive_errors,
      baseline_hash, last_output_preview, last_summary, last_error,
      last_checked_at, next_check_at, last_triggered_at, expires_at,
      on_timeout, cancel_group_on_trigger, signal_token, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      record.id,
      record.groupId ?? null,
      record.kind,
      record.status,
      record.label,
      record.reason ?? null,
      record.channelId,
      record.agentId,
      record.targetAgentId,
      record.taskId ?? null,
      record.rootTaskId ?? null,
      record.createdByRunId ?? null,
      JSON.stringify(record.config),
      record.wakePrompt,
      record.intervalSec ?? null,
      record.maxTriggers,
      record.triggerCount,
      record.checkCount,
      record.consecutiveErrors,
      record.maxConsecutiveErrors,
      record.baselineHash ?? null,
      record.lastOutputPreview ?? null,
      record.lastSummary ?? null,
      record.lastError ?? null,
      record.lastCheckedAt ?? null,
      record.nextCheckAt ?? null,
      record.lastTriggeredAt ?? null,
      record.expiresAt ?? null,
      record.onTimeout,
      record.cancelGroupOnTrigger ? 1 : 0,
      record.signalToken ?? null,
      record.createdAt,
      record.updatedAt,
    );
    return this.get(record.id)!;
  }

  get(id: string): WakeupWatchRecord | undefined {
    const row = this.db.prepare("SELECT * FROM async_wakeup_watches WHERE id = ?").get(id) as unknown as WatchRow | undefined;
    return row ? rowToRecord(row) : undefined;
  }

  findActiveBySignalToken(token: string): WakeupWatchRecord | undefined {
    const trimmed = token.trim();
    if (!trimmed) return undefined;
    const rows = this.db.prepare(
      "SELECT * FROM async_wakeup_watches WHERE status = 'active' AND kind = 'webhook_signal' AND signal_token IS NOT NULL",
    ).all() as unknown as WatchRow[];
    for (const row of rows) {
      if (row.signal_token && safeTokenEqual(trimmed, row.signal_token)) {
        return rowToRecord(row);
      }
    }
    return undefined;
  }

  list(filter?: {
    status?: WakeupWatchStatus;
    onlyActive?: boolean;
    rootTaskId?: string;
    channelId?: string;
    agentId?: string;
    kind?: WakeupWatchKind;
    groupId?: string;
    limit?: number;
  }): WakeupWatchRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter?.onlyActive) {
      clauses.push("status = 'active'");
    } else if (filter?.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    if (filter?.rootTaskId) {
      clauses.push("(root_task_id = ? OR task_id = ?)");
      params.push(filter.rootTaskId, filter.rootTaskId);
    } else if (filter?.channelId) {
      clauses.push("channel_id = ?");
      params.push(filter.channelId);
    }
    if (filter?.agentId) {
      clauses.push("(agent_id = ? OR target_agent_id = ?)");
      params.push(filter.agentId, filter.agentId);
    }
    if (filter?.kind) {
      clauses.push("kind = ?");
      params.push(filter.kind);
    }
    if (filter?.groupId) {
      clauses.push("group_id = ?");
      params.push(filter.groupId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const cap = Math.max(1, Math.min(200, filter?.limit ?? 100));
    params.push(cap);
    const rows = this.db.prepare(
      `SELECT * FROM async_wakeup_watches ${where} ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, created_at ASC LIMIT ?`,
    ).all(...params) as unknown as WatchRow[];
    return rows.map(rowToRecord);
  }

  countActive(scope?: { rootTaskId?: string; channelId?: string }): { global: number; scope: number } {
    const globalRow = this.db.prepare("SELECT COUNT(*) AS cnt FROM async_wakeup_watches WHERE status = 'active'").get() as { cnt: number };
    let scopeCount = 0;
    if (scope?.rootTaskId) {
      const row = this.db.prepare(
        "SELECT COUNT(*) AS cnt FROM async_wakeup_watches WHERE status = 'active' AND (root_task_id = ? OR task_id = ?)",
      ).get(scope.rootTaskId, scope.rootTaskId) as { cnt: number };
      scopeCount = Number(row?.cnt ?? 0);
    } else if (scope?.channelId) {
      const row = this.db.prepare(
        "SELECT COUNT(*) AS cnt FROM async_wakeup_watches WHERE status = 'active' AND channel_id = ? AND root_task_id IS NULL",
      ).get(scope.channelId) as { cnt: number };
      scopeCount = Number(row?.cnt ?? 0);
    }
    return { global: Number(globalRow?.cnt ?? 0), scope: scopeCount };
  }

  listDueOrExpired(now: number): WakeupWatchRecord[] {
    const rows = this.db.prepare(
      `SELECT * FROM async_wakeup_watches
       WHERE status = 'active'
         AND ((expires_at IS NOT NULL AND expires_at <= ?)
              OR (next_check_at IS NOT NULL AND next_check_at <= ?))
       ORDER BY COALESCE(expires_at, next_check_at, created_at) ASC
       LIMIT 64`,
    ).all(now, now) as unknown as WatchRow[];
    return rows.map(rowToRecord);
  }

  recordCheck(
    id: string,
    update: {
      checkedAt: number;
      nextCheckAt?: number | null;
      baselineHash?: string;
      lastOutputPreview?: string;
      lastSummary?: string;
      lastError?: string | null;
      consecutiveErrors: number;
      incrementCheckCount?: boolean;
    },
  ): WakeupWatchRecord | undefined {
    this.db.prepare(`UPDATE async_wakeup_watches SET
      check_count = CASE WHEN ? = 1 THEN check_count + 1 ELSE check_count END,
      consecutive_errors = ?,
      baseline_hash = COALESCE(?, baseline_hash),
      last_output_preview = COALESCE(?, last_output_preview),
      last_summary = COALESCE(?, last_summary),
      last_error = ?,
      last_checked_at = ?,
      next_check_at = CASE WHEN ? = 1 THEN ? ELSE next_check_at END,
      updated_at = ?
      WHERE id = ? AND status = 'active'`).run(
      update.incrementCheckCount === false ? 0 : 1,
      update.consecutiveErrors,
      update.baselineHash ?? null,
      update.lastOutputPreview ?? null,
      update.lastSummary ?? null,
      update.lastError ?? null,
      update.checkedAt,
      update.nextCheckAt !== undefined ? 1 : 0,
      update.nextCheckAt ?? null,
      update.checkedAt,
      id,
    );
    return this.get(id);
  }

  markTriggered(
    id: string,
    update: {
      triggeredAt: number;
      lastSummary: string;
      lastOutputPreview?: string;
      baselineHash?: string;
      nextStatus: WakeupWatchStatus;
      nextCheckAt?: number | null;
      incrementCheckCount?: boolean;
    },
  ): WakeupWatchRecord | undefined {
    const res = this.db.prepare(`UPDATE async_wakeup_watches SET
      status = ?,
      trigger_count = trigger_count + 1,
      check_count = CASE WHEN ? = 1 THEN check_count + 1 ELSE check_count END,
      consecutive_errors = 0,
      baseline_hash = COALESCE(?, baseline_hash),
      last_output_preview = COALESCE(?, last_output_preview),
      last_summary = ?,
      last_error = NULL,
      last_checked_at = ?,
      last_triggered_at = ?,
      next_check_at = ?,
      updated_at = ?
      WHERE id = ? AND status = 'active'`).run(
      update.nextStatus,
      update.incrementCheckCount ? 1 : 0,
      update.baselineHash ?? null,
      update.lastOutputPreview ?? null,
      update.lastSummary,
      update.triggeredAt,
      update.triggeredAt,
      update.nextCheckAt ?? null,
      update.triggeredAt,
      id,
    );
    if (res.changes !== 1) return undefined;
    return this.get(id);
  }

  markTerminal(
    id: string,
    status: Exclude<WakeupWatchStatus, "active">,
    update: {
      at: number;
      lastSummary?: string;
      lastError?: string | null;
      consecutiveErrors?: number;
    },
  ): WakeupWatchRecord | undefined {
    const res = this.db.prepare(`UPDATE async_wakeup_watches SET
      status = ?,
      consecutive_errors = COALESCE(?, consecutive_errors),
      last_summary = COALESCE(?, last_summary),
      last_error = CASE WHEN ? = 1 THEN ? ELSE last_error END,
      next_check_at = NULL,
      updated_at = ?
      WHERE id = ? AND status = 'active'`).run(
      status,
      update.consecutiveErrors ?? null,
      update.lastSummary ?? null,
      update.lastError !== undefined ? 1 : 0,
      update.lastError ?? null,
      update.at,
      id,
    );
    if (res.changes !== 1) return undefined;
    return this.get(id);
  }

  cancelGroupSiblings(
    groupId: string,
    excludeId: string,
    scope: { rootTaskId?: string; channelId: string },
    reason: string,
    at: number,
  ): number {
    if (scope.rootTaskId) {
      const res = this.db.prepare(`UPDATE async_wakeup_watches SET
        status = 'cancelled', last_summary = ?, next_check_at = NULL, updated_at = ?
        WHERE status = 'active' AND group_id = ? AND id != ? AND (root_task_id = ? OR task_id = ?)`).run(
        reason,
        at,
        groupId,
        excludeId,
        scope.rootTaskId,
        scope.rootTaskId,
      );
      return Number(res.changes ?? 0);
    }
    const res = this.db.prepare(`UPDATE async_wakeup_watches SET
      status = 'cancelled', last_summary = ?, next_check_at = NULL, updated_at = ?
      WHERE status = 'active' AND group_id = ? AND id != ? AND channel_id = ? AND root_task_id IS NULL`).run(
      reason,
      at,
      groupId,
      excludeId,
      scope.channelId,
    );
    return Number(res.changes ?? 0);
  }

  cancelForMatter(rootTaskId: string, reason: string, at: number): number {
    const res = this.db.prepare(`UPDATE async_wakeup_watches SET
      status = 'cancelled', last_summary = ?, next_check_at = NULL, updated_at = ?
      WHERE status = 'active' AND (root_task_id = ? OR task_id = ?)`).run(
      reason,
      at,
      rootTaskId,
      rootTaskId,
    );
    return Number(res.changes ?? 0);
  }

  cancelForChannel(channelId: string, reason: string, at: number): number {
    const res = this.db.prepare(`UPDATE async_wakeup_watches SET
      status = 'cancelled', last_summary = ?, next_check_at = NULL, updated_at = ?
      WHERE status = 'active' AND channel_id = ? AND root_task_id IS NULL`).run(
      reason,
      at,
      channelId,
    );
    return Number(res.changes ?? 0);
  }
}

interface FileBaselineSnapshot {
  mode: "exists" | "modified" | "new_file";
  exists?: boolean;
  sig?: string;
  files?: string[];
}

function listMatchingDirFiles(dirPath: string, extensions?: string[], globPattern?: string): string[] {
  if (!existsSync(dirPath)) return [];
  const extSet = extensions && extensions.length > 0
    ? new Set(extensions.map((e) => (e.startsWith(".") ? e.toLowerCase() : `.${e.toLowerCase()}`)))
    : null;
  const globRe = globPattern?.trim() ? globToRegExp(globPattern.trim()) : null;
  try {
    return readdirSync(dirPath, { withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .filter((name) => {
        if (extSet && !extSet.has(extname(name).toLowerCase())) return false;
        if (globRe && !globRe.test(name)) return false;
        return true;
      })
      .sort();
  } catch {
    return [];
  }
}

function captureFileBaseline(targetPath: string, mode: "exists" | "modified" | "new_file", extensions?: string[], globPattern?: string): FileBaselineSnapshot {
  if (mode === "new_file") {
    return {
      mode,
      files: listMatchingDirFiles(targetPath, extensions, globPattern).slice(0, 500),
    };
  }
  if (!existsSync(targetPath)) {
    return { mode, exists: false };
  }
  try {
    const st = statSync(targetPath);
    return { mode, exists: true, sig: `${Math.round(st.mtimeMs)}:${st.size}` };
  } catch {
    return { mode, exists: false };
  }
}

export class AsyncWakeupManager {
  private readonly deps: AsyncWakeupManagerDeps;
  private readonly store: AsyncWakeupStore;
  private readonly maxActivePerScope: number;
  private readonly maxActiveGlobal: number;
  private readonly tickIntervalMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly inflight = new Set<string>();
  private readonly fileWatchers = new Map<string, { watcher: FSWatcher; debounce?: ReturnType<typeof setTimeout> }>();
  private readonly seenConnectorEventIds: string[] = [];
  private readonly seenConnectorEventSet = new Set<string>();
  private closed = false;

  constructor(deps: AsyncWakeupManagerDeps) {
    this.deps = deps;
    this.store = deps.store;
    this.maxActivePerScope = deps.maxActivePerScope ?? DEFAULT_MAX_ACTIVE_PER_SCOPE;
    this.maxActiveGlobal = deps.maxActiveGlobal ?? DEFAULT_MAX_ACTIVE_GLOBAL;
    this.tickIntervalMs = Math.max(500, deps.tickIntervalMs ?? 5_000);
  }

  start(): void {
    if (this.closed) return;
    if (!this.timer) {
      this.timer = setInterval(() => {
        void this.tickDue();
      }, this.tickIntervalMs);
      this.timer.unref?.();
    }
    this.syncFileWatchers();
  }

  stop(): void {
    this.closed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    for (const entry of this.fileWatchers.values()) {
      if (entry.debounce) clearTimeout(entry.debounce);
      try { entry.watcher.close(); } catch { /* ignore */ }
    }
    this.fileWatchers.clear();
  }

  toSummary(record: WakeupWatchRecord): ActiveWakeupWatchSummary {
    const baseUrl = record.kind === "webhook_signal" && record.signalToken
      ? this.deps.getSignalBaseUrl?.()
      : undefined;
    const signalUrl = baseUrl && record.signalToken
      ? `${baseUrl.replace(/\/+$/, "")}/wake/${record.signalToken}`
      : undefined;

    return {
      watchId: record.id,
      ...(record.groupId ? { groupId: record.groupId } : {}),
      kind: record.kind,
      status: record.status,
      label: record.label,
      ...(record.reason ? { reason: record.reason } : {}),
      agentId: record.agentId,
      targetAgentId: record.targetAgentId,
      channelId: record.channelId,
      ...(record.taskId ? { taskId: record.taskId } : {}),
      ...(record.rootTaskId ? { rootTaskId: record.rootTaskId } : {}),
      ...(record.intervalSec !== undefined ? { intervalSec: record.intervalSec } : {}),
      maxTriggers: record.maxTriggers,
      triggerCount: record.triggerCount,
      checkCount: record.checkCount,
      consecutiveErrors: record.consecutiveErrors,
      maxConsecutiveErrors: record.maxConsecutiveErrors,
      ...(record.lastCheckedAt !== undefined ? { lastCheckedAt: record.lastCheckedAt } : {}),
      ...(record.nextCheckAt !== undefined ? { nextCheckAt: record.nextCheckAt } : {}),
      ...(record.lastTriggeredAt !== undefined ? { lastTriggeredAt: record.lastTriggeredAt } : {}),
      ...(record.lastSummary ? { lastSummary: record.lastSummary } : {}),
      ...(record.lastOutputPreview ? { lastOutputPreview: record.lastOutputPreview } : {}),
      ...(record.lastError ? { lastError: record.lastError } : {}),
      ...(record.expiresAt !== undefined ? { expiresAt: record.expiresAt } : {}),
      onTimeout: record.onTimeout,
      cancelGroupOnTrigger: record.cancelGroupOnTrigger,
      wakePrompt: record.wakePrompt,
      configSummary: buildWakeupConfigSummary(record.kind, record.config, record.intervalSec),
      ...(signalUrl ? { signalUrl } : {}),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  create(input: CreateWakeupWatchInput, now = Date.now()): ActiveWakeupWatchSummary {
    if (this.closed) {
      throw new Error("Keyline 正在关闭，无法创建异步唤醒监听。");
    }
    if (!isWakeupWatchKind(input.kind)) {
      throw new Error(`不支持的异步唤醒方式：${String(input.kind)}`);
    }
    const label = boundText(input.label.replace(/\s+/g, " ").trim(), 100);
    if (!label) throw new Error("请提供简短清晰的监听名称（label）。");
    const wakePrompt = boundText(input.wakePrompt.trim(), 4_000);
    if (!wakePrompt) throw new Error("请提供触发唤醒后的续跑指令（wakePrompt）。");

    const counts = this.store.countActive({
      rootTaskId: input.rootTaskId,
      channelId: input.channelId,
    });
    if (counts.scope >= this.maxActivePerScope) {
      throw new Error(`当前任务/会话中已有 ${counts.scope} 个活跃的异步唤醒监听（上限 ${this.maxActivePerScope} 个），请先取消不再需要的监听。`);
    }
    if (counts.global >= this.maxActiveGlobal) {
      throw new Error(`全局活跃的异步唤醒监听已达上限（${this.maxActiveGlobal} 个），请先清理旧监听。`);
    }

    const maxTriggers = Math.max(1, Math.min(20, Math.round(Number(input.maxTriggers) || 1)));
    const maxConsecutiveErrors = Math.max(1, Math.min(20, Math.round(Number(input.maxConsecutiveErrors) || DEFAULT_MAX_CONSECUTIVE_ERRORS)));
    const onTimeout: WakeupTimeoutAction = input.onTimeout === "expire" ? "expire" : "wake";
    const cancelGroupOnTrigger = input.cancelGroupOnTrigger !== false;
    const groupId = input.groupId?.trim() ? boundText(input.groupId.trim(), 64) : undefined;
    const reason = input.reason?.trim() ? boundText(input.reason.replace(/\s+/g, " ").trim(), 240) : undefined;

    const rawConfig: WakeupWatchConfig = { ...input.config };
    let intervalSec: number | undefined;
    let nextCheckAt: number | undefined;
    let baselineHash: string | undefined;
    let signalToken: string | undefined;
    let initialSummary = `已启动${formatWakeupWatchKindLabel(input.kind)}，等待条件触发`;

    const clampInterval = (raw: number | undefined, fallback: number): number => {
      const n = typeof raw === "number" && Number.isFinite(raw) ? Math.round(raw) : fallback;
      return Math.max(MIN_POLL_INTERVAL_SEC, Math.min(MAX_POLL_INTERVAL_SEC, n));
    };

    switch (input.kind) {
      case "command_poll": {
        const command = rawConfig.command?.trim() ?? "";
        if (!command) throw new Error("command_poll 必须提供要定时探测的命令（command）。");
        const cwd = expandHomePath(rawConfig.cwd?.trim() || input.defaultCwd || process.cwd());
        if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
          throw new Error(`探测命令的工作目录不存在或不是目录：${cwd}`);
        }
        const matchMode: WakeupMatchMode = rawConfig.matchMode ?? (rawConfig.matchPattern ? "regex_match" : "exit_zero");
        if ((matchMode === "regex_match" || matchMode === "regex_not_match") && !rawConfig.matchPattern?.trim()) {
          throw new Error(`matchMode="${matchMode}" 必须提供 matchPattern 正则表达式。`);
        }
        if (rawConfig.matchPattern?.trim()) {
          compileRegex(rawConfig.matchPattern.trim(), rawConfig.matchFlags ?? "i");
        }
        rawConfig.command = command;
        rawConfig.cwd = cwd;
        rawConfig.matchMode = matchMode;
        rawConfig.probeTimeoutSec = Math.max(
          3,
          Math.min(MAX_PROBE_TIMEOUT_SEC, Math.round(Number(rawConfig.probeTimeoutSec) || DEFAULT_PROBE_TIMEOUT_SEC)),
        );
        intervalSec = clampInterval(input.intervalSec, DEFAULT_POLL_INTERVAL_SEC);
        nextCheckAt = now + intervalSec * 1_000;
        if (input.baselineText !== undefined) {
          baselineHash = sha1Normalized(input.baselineText);
        }
        initialSummary = `每 ${intervalSec >= 60 ? `${Math.round(intervalSec / 60)} 分钟` : `${intervalSec} 秒`}执行探测命令`;
        break;
      }

      case "http_poll": {
        const url = rawConfig.url?.trim() ?? "";
        if (!/^https?:\/\/\S+$/i.test(url)) {
          throw new Error("http_poll 必须提供合法的 http:// 或 https:// URL。");
        }
        const matchMode: WakeupMatchMode = rawConfig.matchMode ?? (rawConfig.matchPattern ? "regex_match" : "output_change");
        if ((matchMode === "regex_match" || matchMode === "regex_not_match") && !rawConfig.matchPattern?.trim()) {
          throw new Error(`matchMode="${matchMode}" 必须提供 matchPattern 正则表达式。`);
        }
        if (matchMode === "json_equals" && rawConfig.matchPattern === undefined) {
          throw new Error('matchMode="json_equals" 必须提供期望值（matchPattern）。');
        }
        if ((matchMode === "regex_match" || matchMode === "regex_not_match") && rawConfig.matchPattern?.trim()) {
          compileRegex(rawConfig.matchPattern.trim(), rawConfig.matchFlags ?? "i");
        }
        rawConfig.url = url;
        rawConfig.method = rawConfig.method === "POST" || rawConfig.method === "HEAD" ? rawConfig.method : "GET";
        rawConfig.extractMode = rawConfig.extractMode === "html" || rawConfig.extractMode === "links" || rawConfig.extractMode === "json"
          ? rawConfig.extractMode
          : "text";
        rawConfig.matchMode = matchMode;
        intervalSec = clampInterval(input.intervalSec, DEFAULT_POLL_INTERVAL_SEC);
        nextCheckAt = now + intervalSec * 1_000;
        if (input.baselineText !== undefined) {
          baselineHash = sha1Normalized(input.baselineText);
        }
        initialSummary = `每 ${intervalSec >= 60 ? `${Math.round(intervalSec / 60)} 分钟` : `${intervalSec} 秒`}轮询接口状态`;
        break;
      }

      case "tool_poll": {
        const toolId = rawConfig.toolId?.trim() ?? "";
        if (!toolId) throw new Error("tool_poll 必须提供要调用的 Keyline 小工具标识（toolId）。");
        rawConfig.toolId = toolId;
        rawConfig.matchMode = rawConfig.matchMode === "on_change" ? "on_change" : "on_non_empty";
        intervalSec = clampInterval(input.intervalSec, DEFAULT_POLL_INTERVAL_SEC);
        nextCheckAt = now + intervalSec * 1_000;
        if (input.baselineText !== undefined) {
          baselineHash = sha1Normalized(input.baselineText);
        }
        initialSummary = `每 ${intervalSec >= 60 ? `${Math.round(intervalSec / 60)} 分钟` : `${intervalSec} 秒`}运行小工具 ${toolId} 预筛`;
        break;
      }

      case "connector_event": {
        const hasFilter = Boolean(
          rawConfig.platform?.trim()
          || rawConfig.endpointId?.trim()
          || rawConfig.externalChatId?.trim()
          || rawConfig.chatTitleContains?.trim()
          || rawConfig.senderMatch?.trim()
          || rawConfig.textPattern?.trim(),
        );
        if (!hasFilter) {
          throw new Error("connector_event 至少需指定一项过滤条件（platform / externalChatId / chatTitleContains / senderMatch / textPattern）。");
        }
        if (rawConfig.textPattern?.trim()) {
          compileRegex(rawConfig.textPattern.trim(), rawConfig.matchFlags ?? "i");
        }
        if (rawConfig.senderMatch?.trim()) {
          compileRegex(rawConfig.senderMatch.trim(), "i");
        }
        initialSummary = "正在实时订阅外部渠道消息，匹配后立即唤醒";
        break;
      }

      case "file_event": {
        const resolvedTarget = expandHomePath(rawConfig.targetPath ?? "", input.defaultCwd);
        if (!resolvedTarget) {
          throw new Error("file_event 必须提供本地文件或目录路径（targetPath）。");
        }
        let mode = rawConfig.fileEventMode;
        if (!mode) {
          if (existsSync(resolvedTarget) && statSync(resolvedTarget).isDirectory()) {
            mode = "new_file";
          } else if (existsSync(resolvedTarget)) {
            mode = "modified";
          } else {
            mode = "exists";
          }
        }
        rawConfig.targetPath = resolvedTarget;
        rawConfig.fileEventMode = mode;
        const snapshot = captureFileBaseline(resolvedTarget, mode, rawConfig.extensions, rawConfig.globPattern);
        baselineHash = JSON.stringify(snapshot);
        intervalSec = clampInterval(input.intervalSec, DEFAULT_FILE_FALLBACK_INTERVAL_SEC);
        nextCheckAt = now + intervalSec * 1_000;
        initialSummary = `正在监听本地路径：${basename(resolvedTarget) || resolvedTarget}`;
        break;
      }

      case "webhook_signal": {
        signalToken = randomBytes(24).toString("hex");
        rawConfig.signalToken = signalToken;
        initialSummary = "等待本地回调 URL 或 CLI 信号唤醒";
        break;
      }

      case "timer": {
        const explicitWakeAt = typeof rawConfig.wakeAt === "number" && Number.isFinite(rawConfig.wakeAt)
          ? Math.round(rawConfig.wakeAt)
          : undefined;
        const delaySec = typeof rawConfig.delaySec === "number" && Number.isFinite(rawConfig.delaySec)
          ? Math.max(5, Math.min(MAX_DURATION_SEC, Math.round(rawConfig.delaySec)))
          : undefined;
        const rawInterval = typeof input.intervalSec === "number" && Number.isFinite(input.intervalSec)
          ? Math.max(15, Math.min(MAX_DURATION_SEC, Math.round(input.intervalSec)))
          : undefined;

        const targetTime = explicitWakeAt ?? (delaySec !== undefined
          ? now + delaySec * 1_000
          : (rawInterval !== undefined ? now + rawInterval * 1_000 : undefined));
        if (!targetTime) {
          throw new Error("timer 必须提供 wakeAt（时间戳）、delaySec（延迟秒数）或 intervalSec。");
        }
        rawConfig.wakeAt = targetTime;
        if (delaySec !== undefined) rawConfig.delaySec = delaySec;
        if (maxTriggers > 1) {
          intervalSec = rawInterval ?? delaySec ?? DEFAULT_POLL_INTERVAL_SEC;
        }
        nextCheckAt = targetTime;
        initialSummary = `预计 ${formatWakeupDurationCompact(Math.max(0, targetTime - now))}后唤醒`;
        break;
      }

      case "matter_event": {
        const deps = Array.isArray(rawConfig.waitForMatterIds)
          ? [...new Set(rawConfig.waitForMatterIds.map((x) => String(x).trim()).filter(Boolean))]
          : [];
        if (deps.length === 0) {
          throw new Error("matter_event 必须提供至少一个前置任务 ID（waitForMatterIds）。");
        }
        rawConfig.waitForMatterIds = deps;
        rawConfig.waitMode = rawConfig.waitMode === "any" ? "any" : "all";
        intervalSec = 30;
        nextCheckAt = now + 5_000;
        initialSummary = `等待 ${deps.length} 个前置任务完成`;
        break;
      }
    }

    let expiresAt: number | undefined;
    if (typeof input.expiresAt === "number" && Number.isFinite(input.expiresAt) && input.expiresAt > now) {
      expiresAt = Math.min(now + MAX_DURATION_SEC * 1_000, Math.round(input.expiresAt));
    } else if (typeof input.maxDurationSec === "number" && Number.isFinite(input.maxDurationSec)) {
      if (input.maxDurationSec > 0) {
        const clampedSec = Math.max(30, Math.min(MAX_DURATION_SEC, Math.round(input.maxDurationSec)));
        expiresAt = now + clampedSec * 1_000;
      }
    } else if (input.kind !== "timer") {
      expiresAt = now + DEFAULT_MAX_DURATION_SEC * 1_000;
    }

    // For a one-shot timer, make sure expiresAt doesn't expire before the scheduled wakeAt.
    if (input.kind === "timer" && nextCheckAt && expiresAt && expiresAt < nextCheckAt + 60_000) {
      expiresAt = nextCheckAt + 60_000;
    }

    const record: WakeupWatchRecord = {
      id: `aw_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
      ...(groupId ? { groupId } : {}),
      kind: input.kind,
      status: "active",
      label,
      ...(reason ? { reason } : {}),
      channelId: input.channelId,
      agentId: input.agentId,
      targetAgentId: input.targetAgentId?.trim() || input.agentId,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.rootTaskId ? { rootTaskId: input.rootTaskId } : {}),
      ...(input.createdByRunId ? { createdByRunId: input.createdByRunId } : {}),
      config: rawConfig,
      wakePrompt,
      ...(intervalSec !== undefined ? { intervalSec } : {}),
      maxTriggers,
      triggerCount: 0,
      checkCount: 0,
      consecutiveErrors: 0,
      maxConsecutiveErrors,
      ...(baselineHash !== undefined ? { baselineHash } : {}),
      lastSummary: initialSummary,
      ...(nextCheckAt !== undefined ? { nextCheckAt } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      onTimeout,
      cancelGroupOnTrigger,
      ...(signalToken ? { signalToken } : {}),
      createdAt: now,
      updatedAt: now,
    };

    const inserted = this.store.insert(record);
    if (inserted.kind === "file_event") {
      this.syncFileWatchers();
    }
    this.deps.onStateChanged?.(inserted.channelId, inserted.rootTaskId);
    return this.toSummary(inserted);
  }

  getSummary(watchId: string): ActiveWakeupWatchSummary | undefined {
    const rec = this.store.get(watchId);
    return rec ? this.toSummary(rec) : undefined;
  }

  listSummaries(filter?: {
    onlyActive?: boolean;
    rootTaskId?: string;
    channelId?: string;
    agentId?: string;
    groupId?: string;
    limit?: number;
  }): ActiveWakeupWatchSummary[] {
    return this.store.list(filter).map((r) => this.toSummary(r));
  }

  listActiveSummaries(filter?: {
    rootTaskId?: string;
    channelId?: string;
    agentId?: string;
  }): ActiveWakeupWatchSummary[] {
    return this.store.list({ ...filter, onlyActive: true }).map((r) => this.toSummary(r));
  }

  listActiveForMatter(rootTaskId: string): ActiveWakeupWatchSummary[] {
    return this.listActiveSummaries({ rootTaskId });
  }

  cancel(watchId: string, reason = "已取消异步唤醒监听"): ActiveWakeupWatchSummary | undefined {
    const existing = this.store.get(watchId);
    if (!existing) return undefined;
    if (existing.status !== "active") return this.toSummary(existing);
    const updated = this.store.markTerminal(watchId, "cancelled", { at: Date.now(), lastSummary: reason });
    this.closeFileWatcher(watchId);
    if (updated) {
      this.deps.onStateChanged?.(updated.channelId, updated.rootTaskId);
      return this.toSummary(updated);
    }
    return this.toSummary(existing);
  }

  cancelGroup(groupId: string, scope: { rootTaskId?: string; channelId: string }, reason = "已取消同组异步唤醒监听"): number {
    const active = this.store.list({ onlyActive: true, groupId, ...(scope.rootTaskId ? { rootTaskId: scope.rootTaskId } : { channelId: scope.channelId }) });
    let count = 0;
    const now = Date.now();
    for (const w of active) {
      if (this.store.markTerminal(w.id, "cancelled", { at: now, lastSummary: reason })) {
        this.closeFileWatcher(w.id);
        count += 1;
      }
    }
    if (count > 0) {
      this.deps.onStateChanged?.(scope.channelId, scope.rootTaskId);
    }
    return count;
  }

  cancelForMatter(rootTaskId: string, reason = "所属任务已关闭或取消"): number {
    const active = this.store.list({ onlyActive: true, rootTaskId });
    if (active.length === 0) return 0;
    const count = this.store.cancelForMatter(rootTaskId, reason, Date.now());
    for (const w of active) this.closeFileWatcher(w.id);
    if (count > 0 && active[0]) {
      this.deps.onStateChanged?.(active[0].channelId, rootTaskId);
    }
    return count;
  }

  cancelForChannel(channelId: string, reason = "所属会话监听已取消"): number {
    const active = this.store.list({ onlyActive: true, channelId }).filter((w) => !w.rootTaskId);
    if (active.length === 0) return 0;
    const count = this.store.cancelForChannel(channelId, reason, Date.now());
    for (const w of active) this.closeFileWatcher(w.id);
    if (count > 0) {
      this.deps.onStateChanged?.(channelId, undefined);
    }
    return count;
  }

  async tickDue(now = Date.now()): Promise<number> {
    if (this.closed) return 0;
    const due = this.store.listDueOrExpired(now);
    let processed = 0;
    for (const watch of due) {
      if (this.closed) break;
      if (this.inflight.has(watch.id)) continue;
      if (this.inflight.size >= MAX_CONCURRENT_PROBES) break;

      // Check expiration first (except for timers whose wakeAt <= expiresAt, which fire normally)
      if (
        watch.expiresAt !== undefined
        && watch.expiresAt <= now
        && !(watch.kind === "timer" && watch.nextCheckAt !== undefined && watch.nextCheckAt <= now)
      ) {
        this.handleExpiration(watch, now);
        processed += 1;
        continue;
      }

      if (watch.nextCheckAt !== undefined && watch.nextCheckAt <= now) {
        processed += 1;
        void this.evaluateWatch(watch, now).catch(() => {});
      }
    }
    return processed;
  }

  async checkNow(watchId: string): Promise<WakeupCheckNowResult> {
    const watch = this.store.get(watchId);
    if (!watch) throw new Error(`找不到异步唤醒监听：${watchId}`);
    if (watch.status !== "active") {
      return {
        watch: this.toSummary(watch),
        matched: watch.status === "triggered",
        summary: watch.lastSummary ?? `监听当前状态为 ${watch.status}`,
        ...(watch.lastOutputPreview ? { outputPreview: watch.lastOutputPreview } : {}),
        ...(watch.lastError ? { error: watch.lastError } : {}),
      };
    }
    if (watch.kind === "connector_event" || watch.kind === "webhook_signal") {
      return {
        watch: this.toSummary(watch),
        matched: false,
        summary: watch.kind === "connector_event"
          ? "该监听为外部消息实时订阅，收到匹配消息时会自动触发。"
          : "该监听为回调信号等待，收到本地回调或 CLI 信号时会自动触发。",
      };
    }
    return this.evaluateWatch(watch, Date.now(), { forceTimerCheck: false });
  }

  triggerNow(watchId: string, note?: string): ActiveWakeupWatchSummary {
    const watch = this.store.get(watchId);
    if (!watch) throw new Error(`找不到异步唤醒监听：${watchId}`);
    if (watch.status !== "active") {
      throw new Error(`该监听已处于非活跃状态（${watch.status}），无法再次唤醒。`);
    }
    const now = Date.now();
    const summary = note?.trim() ? `手动触发唤醒：${boundText(note.trim(), 160)}` : "用户手动触发立即唤醒";
    const fired = this.fireWakeup(watch, {
      reason: "manual_trigger",
      summary,
      evidence: note?.trim(),
      at: now,
      forceComplete: true,
    });
    return fired ? this.toSummary(fired) : this.toSummary(watch);
  }

  handleConnectorEvent(obs: ConnectorEventObservation): number {
    if (this.closed) return 0;
    const dedupKey = `${obs.endpointId}:${obs.externalEventId}`;
    if (this.seenConnectorEventSet.has(dedupKey)) return 0;
    this.seenConnectorEventSet.add(dedupKey);
    this.seenConnectorEventIds.push(dedupKey);
    if (this.seenConnectorEventIds.length > MAX_SEEN_CONNECTOR_EVENTS) {
      const oldest = this.seenConnectorEventIds.shift();
      if (oldest) this.seenConnectorEventSet.delete(oldest);
    }

    const active = this.store.list({ onlyActive: true, kind: "connector_event" });
    if (active.length === 0) return 0;

    let matchedCount = 0;
    const now = Date.now();
    for (const watch of active) {
      const cfg = watch.config;
      if (obs.isLocalManagedBot && !cfg.includeLocalBots) continue;
      if (cfg.platform && cfg.platform.trim().toLowerCase() !== obs.platform.toLowerCase()) continue;
      if (cfg.endpointId && cfg.endpointId.trim() !== obs.endpointId) continue;
      if (cfg.externalChatId && cfg.externalChatId.trim() !== obs.externalChatId) continue;
      if (cfg.chatTitleContains) {
        const hay = (obs.chatTitle ?? "").toLowerCase();
        if (!hay.includes(cfg.chatTitleContains.trim().toLowerCase())) continue;
      }
      if (cfg.senderMatch) {
        const senderHay = [obs.senderName ?? "", obs.senderOpenId ?? ""].join(" ").trim();
        if (!senderHay || !matchesPatternOrSubstring(senderHay, cfg.senderMatch.trim(), "i")) continue;
      }
      if (cfg.textPattern) {
        if (!matchesPatternOrSubstring(obs.text, cfg.textPattern.trim(), cfg.matchFlags ?? "i")) continue;
      }

      const chatLabel = obs.chatTitle?.trim() || obs.externalChatId;
      const senderLabel = obs.senderName?.trim() || obs.senderOpenId || "外部发送人";
      const summary = `收到 ${obs.platform}「${chatLabel}」来自 ${senderLabel} 的匹配消息`;
      const evidence = [
        `平台：${obs.platform}`,
        `会话：${chatLabel} (${obs.externalChatId})`,
        `发送人：${senderLabel}${obs.senderOpenId ? ` (${obs.senderOpenId})` : ""}`,
        ...(obs.sourceUrl ? [`链接：${obs.sourceUrl}`] : []),
        `内容：\n${boundText(obs.text, 2_800)}`,
      ].join("\n");

      const fired = this.fireWakeup(watch, {
        reason: "matched",
        summary,
        evidence,
        payload: {
          platform: obs.platform,
          endpointId: obs.endpointId,
          externalChatId: obs.externalChatId,
          chatTitle: obs.chatTitle,
          senderName: obs.senderName,
          senderOpenId: obs.senderOpenId,
          text: obs.text,
          sourceUrl: obs.sourceUrl,
          timestamp: obs.timestamp,
        },
        at: now,
      });
      if (fired) matchedCount += 1;
    }
    return matchedCount;
  }

  handleWebhookSignal(
    token: string,
    payload: unknown,
    meta?: { source?: string },
  ): { ok: boolean; watch?: ActiveWakeupWatchSummary; error?: string } {
    if (this.closed) return { ok: false, error: "Keyline 正在关闭。" };
    const watch = this.store.findActiveBySignalToken(token);
    if (!watch) return { ok: false, error: "无效或已失效的唤醒信号令牌。" };
    return this.triggerWithSignalPayload(watch, payload, meta);
  }

  signalByWatchId(
    watchId: string,
    payload: unknown,
    meta?: { source?: string },
  ): { ok: boolean; watch?: ActiveWakeupWatchSummary; error?: string } {
    if (this.closed) return { ok: false, error: "Keyline 正在关闭。" };
    const watch = this.store.get(watchId);
    if (!watch) return { ok: false, error: `找不到异步唤醒监听：${watchId}` };
    if (watch.status !== "active") {
      return { ok: false, error: `监听 ${watchId} 当前不可触发（状态：${watch.status}）。` };
    }
    return this.triggerWithSignalPayload(watch, payload, meta);
  }

  private triggerWithSignalPayload(
    watch: WakeupWatchRecord,
    payload: unknown,
    meta?: { source?: string },
  ): { ok: boolean; watch?: ActiveWakeupWatchSummary; error?: string } {
    const now = Date.now();
    const formattedPayload = payload === undefined || payload === null
      ? ""
      : (typeof payload === "string" ? payload : JSON.stringify(payload, null, 2));
    const summary = meta?.source
      ? `收到来自 ${meta.source} 的唤醒信号`
      : "收到外部回调/CLI 唤醒信号";
    const fired = this.fireWakeup(watch, {
      reason: "matched",
      summary,
      evidence: formattedPayload ? boundText(formattedPayload, MAX_PREVIEW_CHARS) : "(无附加载荷)",
      payload: payload && typeof payload === "object" && !Array.isArray(payload)
        ? (payload as Record<string, unknown>)
        : (formattedPayload ? { raw: formattedPayload } : undefined),
      at: now,
    });
    return fired
      ? { ok: true, watch: this.toSummary(fired) }
      : { ok: false, error: "该监听已被其他事件触发或取消。" };
  }

  handleMatterCompleted(completedMatterId: string): number {
    if (this.closed) return 0;
    const active = this.store.list({ onlyActive: true, kind: "matter_event" });
    let firedCount = 0;
    const now = Date.now();
    for (const watch of active) {
      const deps = watch.config.waitForMatterIds ?? [];
      if (!deps.includes(completedMatterId)) continue;
      if (this.evaluateMatterWatch(watch, now)) {
        firedCount += 1;
      }
    }
    return firedCount;
  }

  syncFileWatchers(): void {
    if (this.closed) return;
    const activeFiles = this.store.list({ onlyActive: true, kind: "file_event" });
    const activeIds = new Set(activeFiles.map((w) => w.id));

    for (const existingId of [...this.fileWatchers.keys()]) {
      if (!activeIds.has(existingId)) {
        this.closeFileWatcher(existingId);
      }
    }

    for (const watch of activeFiles) {
      if (this.fileWatchers.has(watch.id)) continue;
      const targetPath = watch.config.targetPath;
      if (!targetPath) continue;
      const dirToWatch = existsSync(targetPath) && statSync(targetPath).isDirectory()
        ? targetPath
        : dirname(targetPath);
      if (!existsSync(dirToWatch)) continue;
      try {
        const watcher = fsWatch(dirToWatch, { persistent: false }, () => {
          const entry = this.fileWatchers.get(watch.id);
          if (!entry) return;
          if (entry.debounce) clearTimeout(entry.debounce);
          entry.debounce = setTimeout(() => {
            const fresh = this.store.get(watch.id);
            if (fresh && fresh.status === "active" && !this.inflight.has(fresh.id)) {
              void this.evaluateWatch(fresh, Date.now()).catch(() => {});
            }
          }, 350);
          entry.debounce.unref?.();
        });
        watcher.on("error", () => {
          this.closeFileWatcher(watch.id);
        });
        this.fileWatchers.set(watch.id, { watcher });
      } catch {
        // Fallback periodic polling still covers this file_event watch.
      }
    }
  }

  private closeFileWatcher(watchId: string): void {
    const entry = this.fileWatchers.get(watchId);
    if (!entry) return;
    if (entry.debounce) clearTimeout(entry.debounce);
    try { entry.watcher.close(); } catch { /* ignore */ }
    this.fileWatchers.delete(watchId);
  }

  private handleExpiration(watch: WakeupWatchRecord, now: number): void {
    const summary = `等待已达上限（共检测 ${watch.checkCount} 次${watch.lastSummary ? `，最近：${watch.lastSummary}` : ""}）`;
    const updated = this.store.markTerminal(watch.id, "expired", { at: now, lastSummary: summary });
    this.closeFileWatcher(watch.id);
    if (!updated) return;

    const summaryObj = this.toSummary(updated);
    this.deps.onStateChanged?.(updated.channelId, updated.rootTaskId);

    if (updated.onTimeout === "wake") {
      this.deps.onWakeup({
        watch: summaryObj,
        triggerReason: "timeout",
        triggerSequence: updated.triggerCount + 1,
        summary,
        evidence: updated.lastOutputPreview || updated.lastError,
        triggeredAt: now,
      });
    } else {
      this.deps.onSilentExpire?.(summaryObj);
    }
  }

  private async evaluateWatch(
    watch: WakeupWatchRecord,
    now: number,
    opts?: { forceTimerCheck?: boolean },
  ): Promise<WakeupCheckNowResult> {
    if (this.inflight.has(watch.id)) {
      return {
        watch: this.toSummary(watch),
        matched: false,
        summary: "正在检测中，请稍候…",
      };
    }
    this.inflight.add(watch.id);
    try {
      switch (watch.kind) {
        case "command_poll":
          return await this.evaluateCommandPoll(watch, now);
        case "http_poll":
          return await this.evaluateHttpPoll(watch, now);
        case "tool_poll":
          return await this.evaluateToolPoll(watch, now);
        case "file_event":
          return this.evaluateFileEvent(watch, now);
        case "matter_event": {
          const matched = this.evaluateMatterWatch(watch, now);
          const fresh = this.store.get(watch.id) ?? watch;
          return {
            watch: this.toSummary(fresh),
            matched,
            summary: fresh.lastSummary ?? (matched ? "前置任务条件已满足" : "前置任务仍在进行中"),
          };
        }
        case "timer": {
          if (opts?.forceTimerCheck === false && watch.nextCheckAt && watch.nextCheckAt > now) {
            return {
              watch: this.toSummary(watch),
              matched: false,
              summary: `距离下次定时唤醒还有 ${formatWakeupDurationCompact(watch.nextCheckAt - now)}`,
            };
          }
          const fired = this.fireWakeup(watch, {
            reason: "matched",
            summary: `已到约定唤醒时间（第 ${watch.triggerCount + 1}/${watch.maxTriggers} 次）`,
            at: now,
            incrementCheckCount: true,
          });
          const latest = fired ?? this.store.get(watch.id) ?? watch;
          return {
            watch: this.toSummary(latest),
            matched: Boolean(fired),
            summary: latest.lastSummary ?? "已到定时唤醒时间",
          };
        }
        default:
          return {
            watch: this.toSummary(watch),
            matched: false,
            summary: watch.lastSummary ?? "等待事件触发",
          };
      }
    } finally {
      this.inflight.delete(watch.id);
    }
  }

  private async evaluateCommandPoll(watch: WakeupWatchRecord, now: number): Promise<WakeupCheckNowResult> {
    const command = watch.config.command ?? "";
    const cwd = watch.config.cwd || process.cwd();
    const timeoutSec = watch.config.probeTimeoutSec ?? DEFAULT_PROBE_TIMEOUT_SEC;
    const matchMode = watch.config.matchMode ?? "exit_zero";
    const nextCheckAt = now + (watch.intervalSec ?? DEFAULT_POLL_INTERVAL_SEC) * 1_000;

    try {
      const res = await runShellProbe({ command, cwd, timeoutSec });
      if (res.timedOut) {
        return this.handleProbeError(watch, `探测命令超时（>${timeoutSec}s）`, res.output, now, nextCheckAt);
      }

      const preview = boundText(res.output, MAX_PREVIEW_CHARS);

      if (matchMode === "exit_zero") {
        if (res.exitCode === 0) {
          const summary = "探测命令返回退出码 0，条件已满足";
          const fired = this.fireWakeup(watch, {
            reason: "matched",
            summary,
            evidence: preview || "(退出码 0，无标准输出)",
            payload: { exitCode: 0, output: preview },
            at: now,
            incrementCheckCount: true,
          });
          const latest = fired ?? this.store.get(watch.id) ?? watch;
          return { watch: this.toSummary(latest), matched: Boolean(fired), summary, outputPreview: preview };
        }
        const summary = `未命中（退出码 ${res.exitCode ?? "null"}${preview ? `：${boundText(preview.split("\n")[0] ?? "", 90)}` : ""}）`;
        const updated = this.store.recordCheck(watch.id, {
          checkedAt: now,
          nextCheckAt,
          lastOutputPreview: preview,
          lastSummary: summary,
          lastError: null,
          consecutiveErrors: 0,
        }) ?? watch;
        this.deps.onStateChanged?.(updated.channelId, updated.rootTaskId);
        return { watch: this.toSummary(updated), matched: false, summary, outputPreview: preview };
      }

      if (matchMode === "exit_nonzero") {
        if (res.exitCode !== 0) {
          const summary = `探测命令返回非零退出码（${res.exitCode ?? "null"}），条件已满足`;
          const fired = this.fireWakeup(watch, {
            reason: "matched",
            summary,
            evidence: preview || `(退出码 ${res.exitCode ?? "null"})`,
            payload: { exitCode: res.exitCode, output: preview },
            at: now,
            incrementCheckCount: true,
          });
          const latest = fired ?? this.store.get(watch.id) ?? watch;
          return { watch: this.toSummary(latest), matched: Boolean(fired), summary, outputPreview: preview };
        }
        const summary = "未命中（退出码 0，状态未变化）";
        const updated = this.store.recordCheck(watch.id, {
          checkedAt: now,
          nextCheckAt,
          lastOutputPreview: preview,
          lastSummary: summary,
          lastError: null,
          consecutiveErrors: 0,
        }) ?? watch;
        this.deps.onStateChanged?.(updated.channelId, updated.rootTaskId);
        return { watch: this.toSummary(updated), matched: false, summary, outputPreview: preview };
      }

      // For regex_match / regex_not_match / output_change, non-zero exit code indicates a probe failure
      // (especially critical for regex_not_match so auth/network failures never falsely wake!).
      if (res.exitCode !== 0 && (matchMode !== "regex_match" || !res.output)) {
        return this.handleProbeError(
          watch,
          `探测命令执行失败（exitCode=${res.exitCode ?? "null"}）`,
          preview,
          now,
          nextCheckAt,
        );
      }

      if (matchMode === "regex_match") {
        const re = compileRegex(watch.config.matchPattern ?? "", watch.config.matchFlags ?? "i");
        if (re.test(res.output)) {
          const summary = `探测输出命中规则 /${watch.config.matchPattern}/`;
          const fired = this.fireWakeup(watch, {
            reason: "matched",
            summary,
            evidence: preview,
            payload: { exitCode: res.exitCode, output: preview },
            at: now,
            incrementCheckCount: true,
          });
          const latest = fired ?? this.store.get(watch.id) ?? watch;
          return { watch: this.toSummary(latest), matched: Boolean(fired), summary, outputPreview: preview };
        }
        const summary = `未命中正则（最新：${boundText(preview.replace(/\s+/g, " "), 80) || "无输出"}）`;
        const updated = this.store.recordCheck(watch.id, {
          checkedAt: now,
          nextCheckAt,
          lastOutputPreview: preview,
          lastSummary: summary,
          lastError: null,
          consecutiveErrors: 0,
        }) ?? watch;
        this.deps.onStateChanged?.(updated.channelId, updated.rootTaskId);
        return { watch: this.toSummary(updated), matched: false, summary, outputPreview: preview };
      }

      if (matchMode === "regex_not_match") {
        const re = compileRegex(watch.config.matchPattern ?? "", watch.config.matchFlags ?? "i");
        if (!re.test(res.output)) {
          const summary = `探测输出已不再包含 /${watch.config.matchPattern}/（状态已转变）`;
          const fired = this.fireWakeup(watch, {
            reason: "matched",
            summary,
            evidence: preview || "(命令正常返回空输出)",
            payload: { exitCode: res.exitCode, output: preview },
            at: now,
            incrementCheckCount: true,
          });
          const latest = fired ?? this.store.get(watch.id) ?? watch;
          return { watch: this.toSummary(latest), matched: Boolean(fired), summary, outputPreview: preview };
        }
        const summary = `仍处于等待态（匹配 /${boundText(watch.config.matchPattern ?? "", 32)}/）`;
        const updated = this.store.recordCheck(watch.id, {
          checkedAt: now,
          nextCheckAt,
          lastOutputPreview: preview,
          lastSummary: summary,
          lastError: null,
          consecutiveErrors: 0,
        }) ?? watch;
        this.deps.onStateChanged?.(updated.channelId, updated.rootTaskId);
        return { watch: this.toSummary(updated), matched: false, summary, outputPreview: preview };
      }

      // output_change
      const hash = sha1Normalized(res.output);
      if (!watch.baselineHash) {
        const summary = "已采集首次探测基线，继续监测后续变化";
        const updated = this.store.recordCheck(watch.id, {
          checkedAt: now,
          nextCheckAt,
          baselineHash: hash,
          lastOutputPreview: preview,
          lastSummary: summary,
          lastError: null,
          consecutiveErrors: 0,
        }) ?? watch;
        this.deps.onStateChanged?.(updated.channelId, updated.rootTaskId);
        return { watch: this.toSummary(updated), matched: false, summary, outputPreview: preview };
      }
      if (watch.baselineHash !== hash) {
        const diff = computeWebDiffSummary(watch.lastOutputPreview, preview);
        const summary = "探测命令输出发生变更";
        const evidence = `${diff}\n\n最新输出：\n${preview}`;
        const fired = this.fireWakeup(watch, {
          reason: "matched",
          summary,
          evidence,
          baselineHash: hash,
          payload: { exitCode: res.exitCode, diff, output: preview },
          at: now,
          incrementCheckCount: true,
        });
        const latest = fired ?? this.store.get(watch.id) ?? watch;
        return { watch: this.toSummary(latest), matched: Boolean(fired), summary, outputPreview: preview };
      }

      const summary = "探测输出与基线一致，继续等待";
      const updated = this.store.recordCheck(watch.id, {
        checkedAt: now,
        nextCheckAt,
        lastOutputPreview: preview,
        lastSummary: summary,
        lastError: null,
        consecutiveErrors: 0,
      }) ?? watch;
      this.deps.onStateChanged?.(updated.channelId, updated.rootTaskId);
      return { watch: this.toSummary(updated), matched: false, summary, outputPreview: preview };
    } catch (err) {
      return this.handleProbeError(watch, errorMessage(err), undefined, now, nextCheckAt);
    }
  }

  private async evaluateHttpPoll(watch: WakeupWatchRecord, now: number): Promise<WakeupCheckNowResult> {
    const url = watch.config.url ?? "";
    const method = watch.config.method ?? "GET";
    const matchMode = watch.config.matchMode ?? "output_change";
    const nextCheckAt = now + (watch.intervalSec ?? DEFAULT_POLL_INTERVAL_SEC) * 1_000;

    try {
      const fetcher = this.deps.fetcher ?? (async (targetUrl: string, init: RequestInit) => {
        const resp = await fetch(targetUrl, {
          ...init,
          signal: AbortSignal.timeout(15_000),
        });
        const text = method === "HEAD" ? "" : await resp.text();
        return { ok: resp.ok, status: resp.status, text };
      });

      const headers: Record<string, string> = {
        "User-Agent": "Keyline-AsyncWakeup/1.0",
        Accept: "application/json, text/html, text/plain, */*",
        ...(watch.config.headers ?? {}),
      };
      const init: RequestInit = {
        method,
        headers,
        ...(method === "POST" && watch.config.body !== undefined ? { body: watch.config.body } : {}),
      };

      const resp = await fetcher(url, init);
      if (matchMode === "status_ok") {
        const preview = boundText(resp.text.trim(), MAX_PREVIEW_CHARS);
        if (resp.ok) {
          const summary = `HTTP ${resp.status} 就绪，条件已满足`;
          const fired = this.fireWakeup(watch, {
            reason: "matched",
            summary,
            evidence: preview || `HTTP ${resp.status}`,
            payload: { status: resp.status, url, body: preview },
            at: now,
            incrementCheckCount: true,
          });
          const latest = fired ?? this.store.get(watch.id) ?? watch;
          return { watch: this.toSummary(latest), matched: Boolean(fired), summary, outputPreview: preview };
        }
        const summary = `接口尚未就绪（HTTP ${resp.status}）`;
        const updated = this.store.recordCheck(watch.id, {
          checkedAt: now,
          nextCheckAt,
          lastOutputPreview: preview,
          lastSummary: summary,
          lastError: null,
          consecutiveErrors: 0,
        }) ?? watch;
        this.deps.onStateChanged?.(updated.channelId, updated.rootTaskId);
        return { watch: this.toSummary(updated), matched: false, summary, outputPreview: preview };
      }

      if (!resp.ok) {
        return this.handleProbeError(watch, `HTTP ${resp.status}`, boundText(resp.text, 600), now, nextCheckAt);
      }

      const { extracted, hash } = extractWebWatcherContent(resp.text, {
        selector: watch.config.selector,
        extractMode: watch.config.extractMode ?? "text",
      });
      const preview = boundText(extracted, MAX_PREVIEW_CHARS);

      if (matchMode === "json_equals") {
        const expected = String(watch.config.matchPattern ?? "").trim();
        let actual = extracted.trim();
        try {
          const parsed = JSON.parse(actual);
          actual = typeof parsed === "string" ? parsed : JSON.stringify(parsed);
        } catch { /* compare raw trimmed */ }
        if (actual === expected) {
          const summary = `接口字段值已等于「${boundText(expected, 48)}」`;
          const fired = this.fireWakeup(watch, {
            reason: "matched",
            summary,
            evidence: preview,
            payload: { status: resp.status, url, value: actual },
            at: now,
            incrementCheckCount: true,
          });
          const latest = fired ?? this.store.get(watch.id) ?? watch;
          return { watch: this.toSummary(latest), matched: Boolean(fired), summary, outputPreview: preview };
        }
        const summary = `当前值「${boundText(actual, 48)}」≠ 目标「${boundText(expected, 48)}」`;
        const updated = this.store.recordCheck(watch.id, {
          checkedAt: now,
          nextCheckAt,
          lastOutputPreview: preview,
          lastSummary: summary,
          lastError: null,
          consecutiveErrors: 0,
        }) ?? watch;
        this.deps.onStateChanged?.(updated.channelId, updated.rootTaskId);
        return { watch: this.toSummary(updated), matched: false, summary, outputPreview: preview };
      }

      if (matchMode === "regex_match" || matchMode === "regex_not_match") {
        const re = compileRegex(watch.config.matchPattern ?? "", watch.config.matchFlags ?? "i");
        const matched = matchMode === "regex_match" ? re.test(extracted) : !re.test(extracted);
        if (matched) {
          const summary = matchMode === "regex_match"
            ? `接口内容命中规则 /${watch.config.matchPattern}/`
            : `接口内容已不再包含 /${watch.config.matchPattern}/`;
          const fired = this.fireWakeup(watch, {
            reason: "matched",
            summary,
            evidence: preview,
            payload: { status: resp.status, url, excerpt: preview },
            at: now,
            incrementCheckCount: true,
          });
          const latest = fired ?? this.store.get(watch.id) ?? watch;
          return { watch: this.toSummary(latest), matched: Boolean(fired), summary, outputPreview: preview };
        }
        const summary = `接口内容未满足条件（HTTP ${resp.status}）`;
        const updated = this.store.recordCheck(watch.id, {
          checkedAt: now,
          nextCheckAt,
          lastOutputPreview: preview,
          lastSummary: summary,
          lastError: null,
          consecutiveErrors: 0,
        }) ?? watch;
        this.deps.onStateChanged?.(updated.channelId, updated.rootTaskId);
        return { watch: this.toSummary(updated), matched: false, summary, outputPreview: preview };
      }

      // output_change
      if (!watch.baselineHash) {
        const summary = "已采集接口初始基线，等待变更";
        const updated = this.store.recordCheck(watch.id, {
          checkedAt: now,
          nextCheckAt,
          baselineHash: hash,
          lastOutputPreview: preview,
          lastSummary: summary,
          lastError: null,
          consecutiveErrors: 0,
        }) ?? watch;
        this.deps.onStateChanged?.(updated.channelId, updated.rootTaskId);
        return { watch: this.toSummary(updated), matched: false, summary, outputPreview: preview };
      }

      if (watch.baselineHash !== hash) {
        const diff = computeWebDiffSummary(watch.lastOutputPreview, preview);
        const summary = "接口/网页目标内容发生变更";
        const evidence = `${diff}\n\n最新摘录：\n${preview}`;
        const fired = this.fireWakeup(watch, {
          reason: "matched",
          summary,
          evidence,
          baselineHash: hash,
          payload: { status: resp.status, url, diff, excerpt: preview },
          at: now,
          incrementCheckCount: true,
        });
        const latest = fired ?? this.store.get(watch.id) ?? watch;
        return { watch: this.toSummary(latest), matched: Boolean(fired), summary, outputPreview: preview };
      }

      const summary = "接口内容无变化，继续等待";
      const updated = this.store.recordCheck(watch.id, {
        checkedAt: now,
        nextCheckAt,
        lastOutputPreview: preview,
        lastSummary: summary,
        lastError: null,
        consecutiveErrors: 0,
      }) ?? watch;
      this.deps.onStateChanged?.(updated.channelId, updated.rootTaskId);
      return { watch: this.toSummary(updated), matched: false, summary, outputPreview: preview };
    } catch (err) {
      return this.handleProbeError(watch, errorMessage(err), undefined, now, nextCheckAt);
    }
  }

  private async evaluateToolPoll(watch: WakeupWatchRecord, now: number): Promise<WakeupCheckNowResult> {
    const nextCheckAt = now + (watch.intervalSec ?? DEFAULT_POLL_INTERVAL_SEC) * 1_000;
    if (!this.deps.runMicroTool) {
      return this.handleProbeError(watch, "当前运行时未挂载小工具预筛执行器", undefined, now, nextCheckAt);
    }
    const toolId = watch.config.toolId ?? "";
    const gateMode = watch.config.matchMode === "on_change" ? "on_change" : "on_non_empty";

    try {
      const res = await this.deps.runMicroTool(toolId, watch.config.toolInput ?? {}, {
        agentId: watch.agentId,
        channelId: watch.channelId,
        rootTaskId: watch.rootTaskId,
      });
      const preview = boundText(res.outputText, MAX_PREVIEW_CHARS);
      const gate = evaluateTwoStageGate({
        mode: gateMode,
        toolOutputText: res.outputText,
        rawOutput: res.rawOutput,
        previousHash: watch.baselineHash,
      });

      if (gateMode === "on_change" && !watch.baselineHash && gate.shouldWakeAgent) {
        // Seed first non-empty output as baseline if no baseline was supplied
        const summary = "已采集小工具初始基线，等待变更";
        const updated = this.store.recordCheck(watch.id, {
          checkedAt: now,
          nextCheckAt,
          baselineHash: gate.hash,
          lastOutputPreview: preview,
          lastSummary: summary,
          lastError: null,
          consecutiveErrors: 0,
        }) ?? watch;
        this.deps.onStateChanged?.(updated.channelId, updated.rootTaskId);
        return { watch: this.toSummary(updated), matched: false, summary, outputPreview: preview };
      }

      if (gate.shouldWakeAgent) {
        const summary = `小工具 ${toolId} 预筛命中唤醒条件`;
        const fired = this.fireWakeup(watch, {
          reason: "matched",
          summary,
          evidence: preview,
          baselineHash: gate.hash,
          payload: { toolId, output: res.rawOutput },
          at: now,
          incrementCheckCount: true,
        });
        const latest = fired ?? this.store.get(watch.id) ?? watch;
        return { watch: this.toSummary(latest), matched: Boolean(fired), summary, outputPreview: preview };
      }

      const summary = gate.skipReason ?? "小工具预筛未命中条件，继续等待";
      const updated = this.store.recordCheck(watch.id, {
        checkedAt: now,
        nextCheckAt,
        baselineHash: gate.hash,
        lastOutputPreview: preview,
        lastSummary: summary,
        lastError: null,
        consecutiveErrors: 0,
      }) ?? watch;
      this.deps.onStateChanged?.(updated.channelId, updated.rootTaskId);
      return { watch: this.toSummary(updated), matched: false, summary, outputPreview: preview };
    } catch (err) {
      return this.handleProbeError(watch, errorMessage(err), undefined, now, nextCheckAt);
    }
  }

  private evaluateFileEvent(watch: WakeupWatchRecord, now: number): WakeupCheckNowResult {
    const targetPath = watch.config.targetPath ?? "";
    const mode = watch.config.fileEventMode ?? "exists";
    const nextCheckAt = now + (watch.intervalSec ?? DEFAULT_FILE_FALLBACK_INTERVAL_SEC) * 1_000;

    let prev: FileBaselineSnapshot = { mode };
    if (watch.baselineHash) {
      try {
        prev = JSON.parse(watch.baselineHash) as FileBaselineSnapshot;
      } catch { /* ignore */ }
    }

    if (mode === "new_file") {
      const currentFiles = listMatchingDirFiles(targetPath, watch.config.extensions, watch.config.globPattern);
      const prevSet = new Set(prev.files ?? []);
      const added = currentFiles.filter((name) => !prevSet.has(name));
      if (added.length > 0) {
        const addedPaths = added.slice(0, 10).map((name) => join(targetPath, name));
        const nextSnapshot: FileBaselineSnapshot = { mode, files: currentFiles.slice(0, 500) };
        const summary = `检测到 ${added.length} 个新文件：${added.slice(0, 3).join("、")}`;
        const fired = this.fireWakeup(watch, {
          reason: "matched",
          summary,
          evidence: addedPaths.join("\n"),
          baselineHash: JSON.stringify(nextSnapshot),
          payload: { directory: targetPath, addedFiles: addedPaths },
          at: now,
          incrementCheckCount: true,
        });
        const latest = fired ?? this.store.get(watch.id) ?? watch;
        return { watch: this.toSummary(latest), matched: Boolean(fired), summary, outputPreview: addedPaths.join("\n") };
      }
      const updated = this.store.recordCheck(watch.id, {
        checkedAt: now,
        nextCheckAt,
        lastSummary: `目录暂无新匹配文件（共 ${currentFiles.length} 个已有文件）`,
        lastError: null,
        consecutiveErrors: 0,
      }) ?? watch;
      return { watch: this.toSummary(updated), matched: false, summary: updated.lastSummary ?? "暂无新文件" };
    }

    const exists = existsSync(targetPath);
    if (mode === "exists") {
      if (exists) {
        const st = statSync(targetPath);
        const summary = `目标文件已出现：${basename(targetPath)}（${st.size} 字节）`;
        const fired = this.fireWakeup(watch, {
          reason: "matched",
          summary,
          evidence: `${targetPath}\nsize=${st.size}\nmtime=${new Date(st.mtimeMs).toISOString()}`,
          payload: { path: targetPath, size: st.size, mtimeMs: st.mtimeMs },
          at: now,
          incrementCheckCount: true,
        });
        const latest = fired ?? this.store.get(watch.id) ?? watch;
        return { watch: this.toSummary(latest), matched: Boolean(fired), summary };
      }
      const updated = this.store.recordCheck(watch.id, {
        checkedAt: now,
        nextCheckAt,
        lastSummary: "目标路径尚未出现，继续等待",
        lastError: null,
        consecutiveErrors: 0,
      }) ?? watch;
      return { watch: this.toSummary(updated), matched: false, summary: updated.lastSummary ?? "等待文件出现" };
    }

    // mode === "modified"
    if (exists) {
      const st = statSync(targetPath);
      const nextSig = `${Math.round(st.mtimeMs)}:${st.size}`;
      if (prev.sig && prev.sig !== nextSig) {
        const nextSnapshot: FileBaselineSnapshot = { mode, exists: true, sig: nextSig };
        const summary = `目标文件已更新：${basename(targetPath)}（${st.size} 字节）`;
        const fired = this.fireWakeup(watch, {
          reason: "matched",
          summary,
          evidence: `${targetPath}\nsize=${st.size}\nmtime=${new Date(st.mtimeMs).toISOString()}`,
          baselineHash: JSON.stringify(nextSnapshot),
          payload: { path: targetPath, size: st.size, mtimeMs: st.mtimeMs },
          at: now,
          incrementCheckCount: true,
        });
        const latest = fired ?? this.store.get(watch.id) ?? watch;
        return { watch: this.toSummary(latest), matched: Boolean(fired), summary };
      }
      if (!prev.sig) {
        const nextSnapshot: FileBaselineSnapshot = { mode, exists: true, sig: nextSig };
        const updated = this.store.recordCheck(watch.id, {
          checkedAt: now,
          nextCheckAt,
          baselineHash: JSON.stringify(nextSnapshot),
          lastSummary: "已记录文件基线，等待更新",
          lastError: null,
          consecutiveErrors: 0,
        }) ?? watch;
        return { watch: this.toSummary(updated), matched: false, summary: updated.lastSummary ?? "等待更新" };
      }
    }

    const updated = this.store.recordCheck(watch.id, {
      checkedAt: now,
      nextCheckAt,
      lastSummary: "目标文件未变更，继续等待",
      lastError: null,
      consecutiveErrors: 0,
    }) ?? watch;
    return { watch: this.toSummary(updated), matched: false, summary: updated.lastSummary ?? "文件未变更" };
  }

  private evaluateMatterWatch(watch: WakeupWatchRecord, now: number): boolean {
    const depIds = watch.config.waitForMatterIds ?? [];
    if (depIds.length === 0 || !this.deps.isMatterReady) return false;
    const statuses = depIds.map((id) => ({ id, ...this.deps.isMatterReady!(id) }));
    const satisfied = watch.config.waitMode === "any"
      ? statuses.some((s) => s.ready)
      : statuses.every((s) => s.ready);

    if (!satisfied) {
      const done = statuses.filter((s) => s.ready).length;
      this.store.recordCheck(watch.id, {
        checkedAt: now,
        nextCheckAt: now + 30_000,
        lastSummary: `前置任务进度 ${done}/${statuses.length}`,
        lastError: null,
        consecutiveErrors: 0,
      });
      return false;
    }

    const readyLines = statuses
      .filter((s) => s.ready)
      .map((s) => `- 「${s.title}」：${s.summary || "已完成"}`);
    const titles = statuses.filter((s) => s.ready).map((s) => `「${s.title}」`).join("、");
    const fired = this.fireWakeup(watch, {
      reason: "matched",
      summary: `前置任务${titles}已完成`,
      evidence: readyLines.join("\n"),
      payload: { dependencies: statuses },
      at: now,
      incrementCheckCount: true,
    });
    return Boolean(fired);
  }

  private handleProbeError(
    watch: WakeupWatchRecord,
    errText: string,
    outputPreview: string | undefined,
    now: number,
    nextCheckAt: number,
  ): WakeupCheckNowResult {
    const nextConsecutive = watch.consecutiveErrors + 1;
    const cleanErr = boundText(errText, 400);

    if (nextConsecutive >= watch.maxConsecutiveErrors) {
      const summary = `连续 ${nextConsecutive} 次探测失败（${cleanErr}），已暂停并唤醒排查`;
      const updated = this.store.markTerminal(watch.id, "failed", {
        at: now,
        lastSummary: summary,
        lastError: cleanErr,
        consecutiveErrors: nextConsecutive,
      });
      this.closeFileWatcher(watch.id);
      if (updated) {
        const summaryObj = this.toSummary(updated);
        this.deps.onStateChanged?.(updated.channelId, updated.rootTaskId);
        this.deps.onWakeup({
          watch: summaryObj,
          triggerReason: "error_threshold",
          triggerSequence: updated.triggerCount + 1,
          summary,
          evidence: outputPreview ? `${cleanErr}\n\n${outputPreview}` : cleanErr,
          triggeredAt: now,
        });
        return { watch: summaryObj, matched: false, summary, error: cleanErr, outputPreview };
      }
    }

    const summary = `第 ${nextConsecutive}/${watch.maxConsecutiveErrors} 次探测出错（${cleanErr}），稍后自动重试`;
    const updated = this.store.recordCheck(watch.id, {
      checkedAt: now,
      nextCheckAt,
      ...(outputPreview ? { lastOutputPreview: outputPreview } : {}),
      lastSummary: summary,
      lastError: cleanErr,
      consecutiveErrors: nextConsecutive,
    }) ?? watch;
    this.deps.onStateChanged?.(updated.channelId, updated.rootTaskId);
    return { watch: this.toSummary(updated), matched: false, summary, error: cleanErr, outputPreview };
  }

  private fireWakeup(
    watch: WakeupWatchRecord,
    opts: {
      reason: AsyncWakeupTriggerReason;
      summary: string;
      evidence?: string;
      baselineHash?: string;
      payload?: Record<string, unknown>;
      at: number;
      incrementCheckCount?: boolean;
      forceComplete?: boolean;
    },
  ): WakeupWatchRecord | undefined {
    const nextTriggerCount = watch.triggerCount + 1;
    const done = opts.forceComplete || nextTriggerCount >= watch.maxTriggers;
    const nextStatus: WakeupWatchStatus = done ? "triggered" : "active";
    const nextCheckAt = !done && watch.intervalSec
      ? opts.at + watch.intervalSec * 1_000
      : null;

    const updated = this.store.markTriggered(watch.id, {
      triggeredAt: opts.at,
      lastSummary: boundText(opts.summary, 280),
      ...(opts.evidence ? { lastOutputPreview: boundText(opts.evidence, MAX_PREVIEW_CHARS) } : {}),
      ...(opts.baselineHash !== undefined ? { baselineHash: opts.baselineHash } : {}),
      nextStatus,
      nextCheckAt,
      incrementCheckCount: opts.incrementCheckCount,
    });
    if (!updated) return undefined;

    if (done) {
      this.closeFileWatcher(watch.id);
    }

    if (done && watch.cancelGroupOnTrigger && watch.groupId) {
      const siblings = this.store.list({
        onlyActive: true,
        groupId: watch.groupId,
        ...(watch.rootTaskId ? { rootTaskId: watch.rootTaskId } : { channelId: watch.channelId }),
      });
      this.store.cancelGroupSiblings(
        watch.groupId,
        watch.id,
        { rootTaskId: watch.rootTaskId, channelId: watch.channelId },
        `同组监听「${watch.label}」已命中，自动撤销`,
        opts.at,
      );
      for (const s of siblings) {
        if (s.id !== watch.id) this.closeFileWatcher(s.id);
      }
    }

    const summaryObj = this.toSummary(updated);
    this.deps.onStateChanged?.(updated.channelId, updated.rootTaskId);
    this.deps.onWakeup({
      watch: summaryObj,
      triggerReason: opts.reason,
      triggerSequence: updated.triggerCount,
      summary: opts.summary,
      ...(opts.evidence ? { evidence: opts.evidence } : {}),
      ...(opts.payload ? { payload: opts.payload } : {}),
      triggeredAt: opts.at,
    });
    return updated;
  }
}
