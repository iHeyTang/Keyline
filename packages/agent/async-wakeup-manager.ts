import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  boundText,
  type ActiveWakeupTriggerSummary,
  type ActiveWakeupWatchSummary,
  type WakeupConvergenceMode,
  type WakeupTimeoutAction,
  type WakeupTriggerRole,
  type WakeupTriggerStatus,
  type WakeupWatchConfig,
  type WakeupWatchKind,
  type WakeupWatchStatus,
} from "./protocol.ts";
import {
  buildTriggerConfigSummary,
  DEFAULT_FILE_FALLBACK_INTERVAL_SEC,
  DEFAULT_MAX_DURATION_SEC,
  DEFAULT_POLL_INTERVAL_SEC,
  formatDurationCompact,
  formatTriggerKindLabel,
  formatTriggerRoleLabel,
  isTriggerRole,
  isWakeupTriggerKind,
  matchConnectorEventTrigger,
  MAX_DURATION_SEC,
  MAX_TRIGGER_PREVIEW_CHARS,
  normalizeAndValidateTriggerSpec,
  probeCommandTrigger,
  probeFileTrigger,
  probeHttpTrigger,
  probeMatterTrigger,
  probeToolTrigger,
  safeSignalTokenEqual,
  SharedTriggerRuntime,
  type ConnectorEventObservation,
  type TriggerEvalDeps,
  type TriggerProbeOutcome,
} from "./triggers/index.ts";

export type { ConnectorEventObservation };

export interface WakeupWaitRecord {
  id: string;
  groupId?: string;
  status: WakeupWatchStatus;
  label: string;
  reason?: string;
  channelId: string;
  agentId: string;
  targetAgentId: string;
  taskId?: string;
  rootTaskId?: string;
  createdByRunId?: string;
  wakePrompt: string;
  convergenceMode: WakeupConvergenceMode;
  maxWakeups: number;
  wakeupCount: number;
  maxProgressWakeups: number;
  progressWakeupCount: number;
  lastSummary?: string;
  lastError?: string;
  lastTriggeredAt?: number;
  expiresAt?: number;
  onTimeout: WakeupTimeoutAction;
  cancelGroupOnTrigger: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface WakeupTriggerRecord {
  id: string;
  waitId: string;
  legacyWatchId?: string;
  role: WakeupTriggerRole;
  label: string;
  branchHint?: string;
  kind: WakeupWatchKind;
  status: WakeupTriggerStatus;
  config: WakeupWatchConfig;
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
  signalToken?: string;
  createdAt: number;
  updatedAt: number;
}

/** @deprecated Prefer WakeupWaitRecord. Kept for backward compatibility. */
export type WakeupWatchRecord = WakeupWaitRecord;

export interface CreateWakeupTriggerInput {
  kind: WakeupWatchKind;
  role?: WakeupTriggerRole;
  label?: string;
  branchHint?: string;
  config: WakeupWatchConfig;
  intervalSec?: number;
  maxTriggers?: number;
  maxConsecutiveErrors?: number;
  baselineText?: string;
  defaultCwd?: string;
}

export interface CreateWakeupWatchInput {
  /** Attach new trigger(s) to an existing active wait instead of creating a new one. */
  waitId?: string;
  /** Single-trigger shorthand kind (optional when `triggers` array is supplied). */
  kind?: WakeupWatchKind;
  /** Single-trigger shorthand role (defaults to "primary", or "progress" when cancelGroupOnTrigger === false on grouped attach). */
  role?: WakeupTriggerRole;
  /** Single-trigger shorthand branch hint. */
  branchHint?: string;
  /** Multi-trigger declaration: attach 1..6 triggers under a single wait goal. */
  triggers?: CreateWakeupTriggerInput[];
  label: string;
  wakePrompt: string;
  reason?: string;
  groupId?: string;
  cancelGroupOnTrigger?: boolean;
  convergenceMode?: WakeupConvergenceMode;
  maxWakeups?: number;
  maxProgressWakeups?: number;
  channelId: string;
  agentId: string;
  targetAgentId?: string;
  taskId?: string;
  rootTaskId?: string;
  createdByRunId?: string;
  config?: WakeupWatchConfig;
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
  | "progress"
  | "timeout"
  | "error_threshold"
  | "manual_trigger";

export interface AsyncWakeupEvent {
  watch: ActiveWakeupWatchSummary;
  matchedTrigger?: ActiveWakeupTriggerSummary;
  triggerReason: AsyncWakeupTriggerReason;
  triggerSequence: number;
  summary: string;
  evidence?: string;
  payload?: Record<string, unknown>;
  triggeredAt: number;
}

export interface WakeupCheckNowResult {
  watch: ActiveWakeupWatchSummary;
  trigger?: ActiveWakeupTriggerSummary;
  matched: boolean;
  summary: string;
  outputPreview?: string;
  error?: string;
}

export interface AsyncWakeupManagerDeps extends TriggerEvalDeps {
  store: AsyncWakeupStore;
  triggerRuntime?: SharedTriggerRuntime;
  onWakeup: (event: AsyncWakeupEvent) => void;
  onStateChanged?: (channelId: string, rootTaskId?: string) => void;
  onSilentExpire?: (watch: ActiveWakeupWatchSummary) => void;
  getSignalBaseUrl?: () => string | undefined;
  maxActivePerScope?: number;
  maxActiveGlobal?: number;
  tickIntervalMs?: number;
}

const DEFAULT_MAX_CONSECUTIVE_ERRORS = 5;
const DEFAULT_MAX_PROGRESS_WAKEUPS = 5;
const MAX_TRIGGERS_PER_WAIT = 6;
const DEFAULT_MAX_ACTIVE_PER_SCOPE = 12;
const DEFAULT_MAX_ACTIVE_GLOBAL = 64;
const WAKEUP_FILE_PREFIX = "wakeup";

export function isWakeupWatchKind(raw: unknown): raw is WakeupWatchKind {
  return isWakeupTriggerKind(raw);
}

export function formatWakeupWatchKindLabel(kind: WakeupWatchKind): string {
  return formatTriggerKindLabel(kind);
}

export function formatWakeupDurationCompact(ms: number): string {
  return formatDurationCompact(ms);
}

export function buildWakeupConfigSummary(
  kind: WakeupWatchKind,
  config: WakeupWatchConfig,
  intervalSec?: number,
): string {
  return buildTriggerConfigSummary(kind, config, intervalSec);
}

export function buildWakeupWatchTriggerLabel(event: AsyncWakeupEvent): string {
  const effectiveKind = event.matchedTrigger?.kind ?? event.watch.kind;
  const kindLabel = formatWakeupWatchKindLabel(effectiveKind);
  const triggerCount = event.watch.triggers?.length ?? 1;
  const triggerSuffix = triggerCount > 1 && event.matchedTrigger?.label && event.matchedTrigger.label !== event.watch.label
    ? ` · ${event.matchedTrigger.label}`
    : "";

  if (event.triggerReason === "timeout") {
    return `异步监听已达等待上限（${event.watch.label}），已自动唤醒处理`;
  }
  if (event.triggerReason === "error_threshold") {
    return `异步监听连续检测异常（${event.watch.label}${triggerSuffix}），已自动唤醒排查`;
  }
  if (event.triggerReason === "manual_trigger") {
    return `已手动提前唤醒（${event.watch.label}）`;
  }
  if (event.triggerReason === "progress") {
    return `进展通知命中（${event.watch.label}${triggerSuffix}），已自动唤醒同步（其余监听继续保持）`;
  }
  return `${kindLabel}命中（${event.watch.label}${triggerSuffix}），已自动唤醒续跑`;
}

export function buildWakeupWatchPrompt(event: AsyncWakeupEvent): string {
  const { watch, matchedTrigger } = event;
  const effectiveKind = matchedTrigger?.kind ?? watch.kind;
  const kindLabel = formatWakeupWatchKindLabel(effectiveKind);
  const waitedMs = Math.max(0, event.triggeredAt - watch.createdAt);
  const reasonHeadline = event.triggerReason === "timeout"
    ? "已达到你预设的最长等待时间（超时唤醒）"
    : event.triggerReason === "error_threshold"
      ? `触发通道连续 ${matchedTrigger?.consecutiveErrors ?? watch.consecutiveErrors} 次探测异常，已暂停该通道并唤醒你排查`
      : event.triggerReason === "manual_trigger"
        ? "用户主动点击「立即唤醒」提前恢复执行"
        : event.triggerReason === "progress"
          ? `进展通道触发（第 ${watch.progressWakeupCount ?? event.triggerSequence}/${watch.maxProgressWakeups ?? DEFAULT_MAX_PROGRESS_WAKEUPS} 次进展同步，本等待单与其余终态监听仍在运行）`
          : `监听条件已命中（第 ${event.triggerSequence}/${watch.maxTriggers} 次触发）`;

  const lines: string[] = [
    "【Keyline 长周期异步唤醒通知】",
    `- 等待目标：${watch.label}（waitId: ${watch.watchId}${watch.groupId ? ` · groupId: ${watch.groupId}` : ""}）`,
    matchedTrigger
      ? `- 触发通道：${matchedTrigger.label}（${kindLabel} · ${formatTriggerRoleLabel(matchedTrigger.role)} · triggerId: ${matchedTrigger.triggerId} · ${matchedTrigger.configSummary}）`
      : `- 监测方式：${kindLabel}（${watch.configSummary}）`,
    `- 唤醒原因：${reasonHeadline}`,
    `- 等待耗时：${formatWakeupDurationCompact(waitedMs)}${watch.checkCount > 0 ? `（共 0-Token 检测 ${watch.checkCount} 次）` : ""}`,
    `- 触发摘要：${event.summary}`,
  ];

  // Report sibling trigger status when wait has multiple triggers
  const allTriggers = watch.triggers ?? [];
  if (allTriggers.length > 1) {
    const activeSiblings = allTriggers.filter(
      (t) => t.status === "active" && t.triggerId !== matchedTrigger?.triggerId,
    );
    if (activeSiblings.length > 0) {
      const siblingDesc = activeSiblings
        .map((t) => `${t.label}（${formatWakeupWatchKindLabel(t.kind)} · ${formatTriggerRoleLabel(t.role)}${t.lastSummary ? ` · ${boundText(t.lastSummary, 60)}` : ""}）`)
        .join("；");
      lines.push(`- 其余触发通道仍保持值守（${activeSiblings.length} 路）：${siblingDesc}`);
    } else if (watch.status === "triggered") {
      lines.push("- 同单其余触发通道已随本等待单结案自动撤销。");
    }
  }

  if (matchedTrigger?.branchHint?.trim()) {
    lines.push(`该触发通道补充说明：\n${matchedTrigger.branchHint.trim()}`);
  }

  if (event.evidence?.trim()) {
    lines.push(`触发证据 / 最新探测内容：\n\`\`\`\n${boundText(event.evidence.trim(), MAX_TRIGGER_PREVIEW_CHARS)}\n\`\`\``);
  }

  lines.push(`你挂起监听时留下的唤醒指令：\n${watch.wakePrompt}`);

  if (event.triggerReason === "progress") {
    lines.push("本轮为进展型中间唤醒，原等待单与其余终态监听仍在继续值守。请结合最新触发证据核实：若事件已意味着最终完成或驳回，请处理完后调用 `wakeup_watch_cancel({ watchId })` 结案；若仍需继续等待，简明向用户同步最新进展并确认监听仍在运行，随后直接结束本轮继续等待（不要重复创建相同等待单，也不要发推进卡）。");
  } else if (event.triggerReason === "timeout") {
    lines.push("请先核查当前外部实际状态，并自主决定下一步：如仍需继续等待（例如先催办再续挂监听），调用 `wakeup_watch_create` 挂载新一轮监听后，只需用一句话简述当前进展与后续等待即可结束本轮；若确认无法继续或需老板决策，再向老板完整汇报。");
  } else if (event.triggerReason === "error_threshold") {
    lines.push("请先排查探测失败原因（如凭据过期、命令报错或接口变化）；若可修复并改用更稳妥的监测方式，重新调用 `wakeup_watch_create` 后一句话说明即可结束本轮；若确实需要老板介入，再向老板说明。");
  } else {
    lines.push("请直接基于上述触发事实核实最新状态并继续推进后续步骤：若后续还有新的长周期外部等待，调用 `wakeup_watch_create` 挂载监听后只需用一句话交代当前进展与去向即可结束本轮；全部完成后再输出完整交付。");
  }

  return lines.join("\n\n");
}

export function formatActiveWakeupBossSummary(
  watches: ReadonlyArray<{
    label: string;
    status?: string;
    triggers?: ReadonlyArray<{ status?: string }>;
  }>,
): string {
  const active = watches.filter((w) => !w.status || w.status === "active");
  if (active.length === 1) {
    const only = active[0]!;
    const activeTriggerCount = (only.triggers ?? []).filter((t) => !t.status || t.status === "active").length;
    return activeTriggerCount > 1
      ? `等待唤醒中：${only.label}（${activeTriggerCount} 路监听，命中后自动续跑）`
      : `等待唤醒中：${only.label}（命中后自动续跑）`;
  }
  return `等待唤醒中（${active.length} 项监听，命中后自动续跑）`;
}

export function buildActiveWakeupWatchesContextNote(
  watches: readonly ActiveWakeupWatchSummary[],
): string | undefined {
  const active = watches.filter((w) => w.status === "active");
  if (active.length === 0) return undefined;
  const lines = active.slice(0, 6).map((w) => {
    const activeTriggers = (w.triggers ?? []).filter((t) => t.status === "active");
    if (activeTriggers.length > 1) {
      const channelText = activeTriggers
        .map((t) => `${formatWakeupWatchKindLabel(t.kind)}[${formatTriggerRoleLabel(t.role)}]`)
        .join(" + ");
      const checks = w.checkCount > 0 ? `已检 ${w.checkCount} 次` : "实时值守";
      return `- [${w.watchId}] ${w.label}（${activeTriggers.length} 路触发：${channelText} · ${checks}）`;
    }
    const kindLabel = formatWakeupWatchKindLabel(w.kind);
    const checks = w.checkCount > 0 ? `已检 ${w.checkCount} 次` : "等待中";
    const last = w.lastSummary ? ` · 最近：${boundText(w.lastSummary, 80)}` : "";
    return `- [${w.watchId}] ${w.label}（${kindLabel} · ${checks}${last}）`;
  });
  return [
    `【当前任务已有 ${active.length} 个正在值守的异步唤醒等待】`,
    ...lines,
    "如用户本轮要求取消等待、调整条件或状态已人工完结，可调用 `wakeup_watch_cancel` 清理不再需要的监听，避免重复唤醒。",
  ].join("\n");
}

interface WaitRow {
  id: string;
  group_id: string | null;
  status: string;
  label: string;
  reason: string | null;
  channel_id: string;
  agent_id: string;
  target_agent_id: string;
  task_id: string | null;
  root_task_id: string | null;
  created_by_run_id: string | null;
  wake_prompt: string;
  convergence_mode: string;
  max_wakeups: number;
  wakeup_count: number;
  max_progress_wakeups: number;
  progress_wakeup_count: number;
  last_summary: string | null;
  last_error: string | null;
  last_triggered_at: number | null;
  expires_at: number | null;
  on_timeout: string;
  cancel_group_on_trigger: number;
  created_at: number;
  updated_at: number;
}

interface TriggerRow {
  id: string;
  wait_id: string;
  legacy_watch_id: string | null;
  role: string;
  label: string;
  branch_hint: string | null;
  kind: string;
  status: string;
  config_json: string;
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
  signal_token: string | null;
  created_at: number;
  updated_at: number;
}

function normalizeConvergenceMode(raw: unknown): WakeupConvergenceMode {
  if (raw === "all" || raw === "recurring") return raw;
  return "any";
}

function rowToWaitRecord(row: WaitRow): WakeupWaitRecord {
  return {
    id: row.id,
    ...(row.group_id ? { groupId: row.group_id } : {}),
    status: (row.status as WakeupWatchStatus) || "active",
    label: row.label,
    ...(row.reason ? { reason: row.reason } : {}),
    channelId: row.channel_id,
    agentId: row.agent_id,
    targetAgentId: row.target_agent_id,
    ...(row.task_id ? { taskId: row.task_id } : {}),
    ...(row.root_task_id ? { rootTaskId: row.root_task_id } : {}),
    ...(row.created_by_run_id ? { createdByRunId: row.created_by_run_id } : {}),
    wakePrompt: row.wake_prompt,
    convergenceMode: normalizeConvergenceMode(row.convergence_mode),
    maxWakeups: row.max_wakeups,
    wakeupCount: row.wakeup_count,
    maxProgressWakeups: row.max_progress_wakeups,
    progressWakeupCount: row.progress_wakeup_count,
    ...(row.last_summary !== null ? { lastSummary: row.last_summary } : {}),
    ...(row.last_error !== null ? { lastError: row.last_error } : {}),
    ...(row.last_triggered_at !== null ? { lastTriggeredAt: row.last_triggered_at } : {}),
    ...(row.expires_at !== null ? { expiresAt: row.expires_at } : {}),
    onTimeout: row.on_timeout === "expire" ? "expire" : "wake",
    cancelGroupOnTrigger: Boolean(row.cancel_group_on_trigger),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToTriggerRecord(row: TriggerRow): WakeupTriggerRecord {
  let config: WakeupWatchConfig = {};
  try {
    const parsed = JSON.parse(row.config_json);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      config = parsed as WakeupWatchConfig;
    }
  } catch { /* fallback empty */ }

  return {
    id: row.id,
    waitId: row.wait_id,
    ...(row.legacy_watch_id ? { legacyWatchId: row.legacy_watch_id } : {}),
    role: isTriggerRole(row.role) ? row.role : "primary",
    label: row.label,
    ...(row.branch_hint !== null ? { branchHint: row.branch_hint } : {}),
    kind: isWakeupTriggerKind(row.kind) ? row.kind : "timer",
    status: (row.status as WakeupTriggerStatus) || "active",
    config,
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
      CREATE TABLE IF NOT EXISTS wakeup_waits (
        id TEXT PRIMARY KEY,
        group_id TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        label TEXT NOT NULL,
        reason TEXT,
        channel_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        target_agent_id TEXT NOT NULL,
        task_id TEXT,
        root_task_id TEXT,
        created_by_run_id TEXT,
        wake_prompt TEXT NOT NULL,
        convergence_mode TEXT NOT NULL DEFAULT 'any',
        max_wakeups INTEGER NOT NULL DEFAULT 1,
        wakeup_count INTEGER NOT NULL DEFAULT 0,
        max_progress_wakeups INTEGER NOT NULL DEFAULT 5,
        progress_wakeup_count INTEGER NOT NULL DEFAULT 0,
        last_summary TEXT,
        last_error TEXT,
        last_triggered_at INTEGER,
        expires_at INTEGER,
        on_timeout TEXT NOT NULL DEFAULT 'wake',
        cancel_group_on_trigger INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS wakeup_waits_status_expires_idx
        ON wakeup_waits(status, expires_at);
      CREATE INDEX IF NOT EXISTS wakeup_waits_root_idx
        ON wakeup_waits(root_task_id, status);
      CREATE INDEX IF NOT EXISTS wakeup_waits_channel_idx
        ON wakeup_waits(channel_id, status);
      CREATE INDEX IF NOT EXISTS wakeup_waits_group_idx
        ON wakeup_waits(group_id, status);

      CREATE TABLE IF NOT EXISTS wakeup_triggers (
        id TEXT PRIMARY KEY,
        wait_id TEXT NOT NULL REFERENCES wakeup_waits(id) ON DELETE CASCADE,
        legacy_watch_id TEXT,
        role TEXT NOT NULL DEFAULT 'primary',
        label TEXT NOT NULL,
        branch_hint TEXT,
        kind TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        config_json TEXT NOT NULL,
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
        signal_token TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS wakeup_triggers_wait_idx
        ON wakeup_triggers(wait_id, created_at);
      CREATE INDEX IF NOT EXISTS wakeup_triggers_status_next_idx
        ON wakeup_triggers(status, next_check_at);
      CREATE INDEX IF NOT EXISTS wakeup_triggers_kind_status_idx
        ON wakeup_triggers(kind, status);
      CREATE INDEX IF NOT EXISTS wakeup_triggers_token_idx
        ON wakeup_triggers(signal_token);
      CREATE INDEX IF NOT EXISTS wakeup_triggers_legacy_idx
        ON wakeup_triggers(legacy_watch_id);
    `);
  }

  insertWait(wait: WakeupWaitRecord, triggers: WakeupTriggerRecord[]): {
    wait: WakeupWaitRecord;
    triggers: WakeupTriggerRecord[];
  } {
    this.db.prepare(`INSERT INTO wakeup_waits (
      id, group_id, status, label, reason, channel_id, agent_id, target_agent_id,
      task_id, root_task_id, created_by_run_id, wake_prompt,
      convergence_mode, max_wakeups, wakeup_count, max_progress_wakeups, progress_wakeup_count,
      last_summary, last_error, last_triggered_at, expires_at,
      on_timeout, cancel_group_on_trigger, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      wait.id,
      wait.groupId ?? null,
      wait.status,
      wait.label,
      wait.reason ?? null,
      wait.channelId,
      wait.agentId,
      wait.targetAgentId,
      wait.taskId ?? null,
      wait.rootTaskId ?? null,
      wait.createdByRunId ?? null,
      wait.wakePrompt,
      wait.convergenceMode,
      wait.maxWakeups,
      wait.wakeupCount,
      wait.maxProgressWakeups,
      wait.progressWakeupCount,
      wait.lastSummary ?? null,
      wait.lastError ?? null,
      wait.lastTriggeredAt ?? null,
      wait.expiresAt ?? null,
      wait.onTimeout,
      wait.cancelGroupOnTrigger ? 1 : 0,
      wait.createdAt,
      wait.updatedAt,
    );
    const insertedTriggers = triggers.map((t) => this.insertTrigger(t));
    return {
      wait: this.getWait(wait.id)!,
      triggers: insertedTriggers,
    };
  }

  insertTrigger(trigger: WakeupTriggerRecord): WakeupTriggerRecord {
    this.db.prepare(`INSERT INTO wakeup_triggers (
      id, wait_id, legacy_watch_id, role, label, branch_hint, kind, status, config_json,
      interval_sec, max_triggers, trigger_count, check_count, consecutive_errors, max_consecutive_errors,
      baseline_hash, last_output_preview, last_summary, last_error,
      last_checked_at, next_check_at, last_triggered_at, signal_token, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      trigger.id,
      trigger.waitId,
      trigger.legacyWatchId ?? null,
      trigger.role,
      trigger.label,
      trigger.branchHint ?? null,
      trigger.kind,
      trigger.status,
      JSON.stringify(trigger.config),
      trigger.intervalSec ?? null,
      trigger.maxTriggers,
      trigger.triggerCount,
      trigger.checkCount,
      trigger.consecutiveErrors,
      trigger.maxConsecutiveErrors,
      trigger.baselineHash ?? null,
      trigger.lastOutputPreview ?? null,
      trigger.lastSummary ?? null,
      trigger.lastError ?? null,
      trigger.lastCheckedAt ?? null,
      trigger.nextCheckAt ?? null,
      trigger.lastTriggeredAt ?? null,
      trigger.signalToken ?? null,
      trigger.createdAt,
      trigger.updatedAt,
    );
    return this.getTrigger(trigger.id)!;
  }

  getWait(waitId: string): WakeupWaitRecord | undefined {
    const row = this.db.prepare("SELECT * FROM wakeup_waits WHERE id = ?").get(waitId) as unknown as WaitRow | undefined;
    return row ? rowToWaitRecord(row) : undefined;
  }

  getTrigger(triggerId: string): WakeupTriggerRecord | undefined {
    const row = this.db.prepare(
      "SELECT * FROM wakeup_triggers WHERE id = ? OR legacy_watch_id = ? LIMIT 1",
    ).get(triggerId, triggerId) as unknown as TriggerRow | undefined;
    return row ? rowToTriggerRecord(row) : undefined;
  }

  listTriggersForWait(waitId: string): WakeupTriggerRecord[] {
    const rows = this.db.prepare(
      "SELECT * FROM wakeup_triggers WHERE wait_id = ? ORDER BY created_at ASC, rowid ASC",
    ).all(waitId) as unknown as TriggerRow[];
    return rows.map(rowToTriggerRecord);
  }

  listTriggersForWaitIds(waitIds: readonly string[]): Map<string, WakeupTriggerRecord[]> {
    const map = new Map<string, WakeupTriggerRecord[]>();
    if (waitIds.length === 0) return map;
    const placeholders = waitIds.map(() => "?").join(",");
    const rows = this.db.prepare(
      `SELECT * FROM wakeup_triggers WHERE wait_id IN (${placeholders}) ORDER BY created_at ASC, rowid ASC`,
    ).all(...waitIds) as unknown as TriggerRow[];
    for (const row of rows) {
      const rec = rowToTriggerRecord(row);
      const list = map.get(rec.waitId) ?? [];
      list.push(rec);
      map.set(rec.waitId, list);
    }
    return map;
  }

  findActiveWaitByGroup(
    groupId: string,
    scope: { rootTaskId?: string; channelId: string },
  ): WakeupWaitRecord | undefined {
    const row = scope.rootTaskId
      ? (this.db.prepare(
          `SELECT * FROM wakeup_waits
           WHERE status = 'active' AND group_id = ? AND (root_task_id = ? OR task_id = ?)
           ORDER BY created_at ASC LIMIT 1`,
        ).get(groupId, scope.rootTaskId, scope.rootTaskId) as unknown as WaitRow | undefined)
      : (this.db.prepare(
          `SELECT * FROM wakeup_waits
           WHERE status = 'active' AND group_id = ? AND channel_id = ? AND root_task_id IS NULL
           ORDER BY created_at ASC LIMIT 1`,
        ).get(groupId, scope.channelId) as unknown as WaitRow | undefined);
    return row ? rowToWaitRecord(row) : undefined;
  }

  findActiveTriggerBySignalToken(token: string): WakeupTriggerRecord | undefined {
    const trimmed = token.trim();
    if (!trimmed) return undefined;
    const rows = this.db.prepare(
      `SELECT t.* FROM wakeup_triggers t
       INNER JOIN wakeup_waits w ON w.id = t.wait_id
       WHERE t.status = 'active' AND w.status = 'active'
         AND t.kind = 'webhook_signal' AND t.signal_token IS NOT NULL`,
    ).all() as unknown as TriggerRow[];
    for (const row of rows) {
      if (row.signal_token && safeSignalTokenEqual(trimmed, row.signal_token)) {
        return rowToTriggerRecord(row);
      }
    }
    return undefined;
  }

  listWaits(filter?: {
    status?: WakeupWatchStatus;
    onlyActive?: boolean;
    rootTaskId?: string;
    channelId?: string;
    excludeMatters?: boolean;
    agentId?: string;
    groupId?: string;
    limit?: number;
  }): WakeupWaitRecord[] {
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
      if (filter.excludeMatters) {
        clauses.push("root_task_id IS NULL AND task_id IS NULL");
      }
    }
    if (filter?.agentId) {
      clauses.push("(agent_id = ? OR target_agent_id = ?)");
      params.push(filter.agentId, filter.agentId);
    }
    if (filter?.groupId) {
      clauses.push("group_id = ?");
      params.push(filter.groupId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const cap = Math.max(1, Math.min(200, filter?.limit ?? 100));
    params.push(cap);
    const rows = this.db.prepare(
      `SELECT * FROM wakeup_waits ${where} ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, created_at ASC LIMIT ?`,
    ).all(...params) as unknown as WaitRow[];
    return rows.map(rowToWaitRecord);
  }

  listActiveTriggersByKind(kind: WakeupWatchKind): WakeupTriggerRecord[] {
    // Prioritize terminal roles before progress roles so a single event matching both
    // settles the wait cleanly without emitting a redundant progress wakeup first.
    const rows = this.db.prepare(
      `SELECT t.* FROM wakeup_triggers t
       INNER JOIN wakeup_waits w ON w.id = t.wait_id
       WHERE t.status = 'active' AND w.status = 'active' AND t.kind = ?
       ORDER BY CASE t.role WHEN 'primary' THEN 0 WHEN 'fallback' THEN 1 WHEN 'prerequisite' THEN 2 ELSE 3 END, t.created_at ASC, t.rowid ASC`,
    ).all(kind) as unknown as TriggerRow[];
    return rows.map(rowToTriggerRecord);
  }

  countActive(scope?: { rootTaskId?: string; channelId?: string }): { global: number; scope: number } {
    const globalRow = this.db.prepare(
      "SELECT COUNT(*) AS cnt FROM wakeup_waits WHERE status = 'active'",
    ).get() as { cnt: number };
    let scopeCount = 0;
    if (scope?.rootTaskId) {
      const row = this.db.prepare(
        "SELECT COUNT(*) AS cnt FROM wakeup_waits WHERE status = 'active' AND (root_task_id = ? OR task_id = ?)",
      ).get(scope.rootTaskId, scope.rootTaskId) as { cnt: number };
      scopeCount = Number(row?.cnt ?? 0);
    } else if (scope?.channelId) {
      const row = this.db.prepare(
        "SELECT COUNT(*) AS cnt FROM wakeup_waits WHERE status = 'active' AND channel_id = ? AND root_task_id IS NULL",
      ).get(scope.channelId) as { cnt: number };
      scopeCount = Number(row?.cnt ?? 0);
    }
    return { global: Number(globalRow?.cnt ?? 0), scope: scopeCount };
  }

  listExpiredWaits(now: number): WakeupWaitRecord[] {
    const rows = this.db.prepare(
      `SELECT * FROM wakeup_waits
       WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?
       ORDER BY expires_at ASC LIMIT 64`,
    ).all(now) as unknown as WaitRow[];
    return rows.map(rowToWaitRecord);
  }

  listDueTriggers(now: number): WakeupTriggerRecord[] {
    const rows = this.db.prepare(
      `SELECT t.* FROM wakeup_triggers t
       INNER JOIN wakeup_waits w ON w.id = t.wait_id
       WHERE t.status = 'active' AND w.status = 'active'
         AND t.next_check_at IS NOT NULL AND t.next_check_at <= ?
       ORDER BY t.next_check_at ASC LIMIT 64`,
    ).all(now) as unknown as TriggerRow[];
    return rows.map(rowToTriggerRecord);
  }

  updateWaitMetadata(
    waitId: string,
    update: {
      expiresAt?: number;
      lastSummary?: string;
      lastError?: string | null;
      updatedAt: number;
    },
  ): WakeupWaitRecord | undefined {
    this.db.prepare(`UPDATE wakeup_waits SET
      expires_at = COALESCE(?, expires_at),
      last_summary = COALESCE(?, last_summary),
      last_error = CASE WHEN ? = 1 THEN ? ELSE last_error END,
      updated_at = ?
      WHERE id = ? AND status = 'active'`).run(
      update.expiresAt ?? null,
      update.lastSummary ?? null,
      update.lastError !== undefined ? 1 : 0,
      update.lastError ?? null,
      update.updatedAt,
      waitId,
    );
    return this.getWait(waitId);
  }

  recordTriggerCheck(
    triggerId: string,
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
  ): WakeupTriggerRecord | undefined {
    this.db.prepare(`UPDATE wakeup_triggers SET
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
      triggerId,
    );
    return this.getTrigger(triggerId);
  }

  markTriggerState(
    triggerId: string,
    update: {
      status: WakeupTriggerStatus;
      at: number;
      incrementTriggerCount?: boolean;
      incrementCheckCount?: boolean;
      lastSummary?: string;
      lastOutputPreview?: string;
      baselineHash?: string;
      lastError?: string | null;
      consecutiveErrors?: number;
      nextCheckAt?: number | null;
    },
  ): WakeupTriggerRecord | undefined {
    const res = this.db.prepare(`UPDATE wakeup_triggers SET
      status = ?,
      trigger_count = CASE WHEN ? = 1 THEN trigger_count + 1 ELSE trigger_count END,
      check_count = CASE WHEN ? = 1 THEN check_count + 1 ELSE check_count END,
      consecutive_errors = COALESCE(?, consecutive_errors),
      baseline_hash = COALESCE(?, baseline_hash),
      last_output_preview = COALESCE(?, last_output_preview),
      last_summary = COALESCE(?, last_summary),
      last_error = CASE WHEN ? = 1 THEN ? ELSE last_error END,
      last_checked_at = CASE WHEN ? = 1 OR ? = 1 THEN ? ELSE last_checked_at END,
      last_triggered_at = CASE WHEN ? = 1 THEN ? ELSE last_triggered_at END,
      next_check_at = ?,
      updated_at = ?
      WHERE id = ? AND status = 'active'`).run(
      update.status,
      update.incrementTriggerCount ? 1 : 0,
      update.incrementCheckCount ? 1 : 0,
      update.consecutiveErrors ?? null,
      update.baselineHash ?? null,
      update.lastOutputPreview ?? null,
      update.lastSummary ?? null,
      update.lastError !== undefined ? 1 : 0,
      update.lastError ?? null,
      update.incrementCheckCount ? 1 : 0,
      update.incrementTriggerCount ? 1 : 0,
      update.at,
      update.incrementTriggerCount ? 1 : 0,
      update.at,
      update.nextCheckAt ?? null,
      update.at,
      triggerId,
    );
    if (res.changes !== 1) return undefined;
    return this.getTrigger(triggerId);
  }

  markWaitWakeup(
    waitId: string,
    update: {
      nextStatus: WakeupWatchStatus;
      isProgress?: boolean;
      lastSummary: string;
      at: number;
    },
  ): WakeupWaitRecord | undefined {
    const res = this.db.prepare(`UPDATE wakeup_waits SET
      status = ?,
      wakeup_count = CASE WHEN ? = 1 THEN wakeup_count ELSE wakeup_count + 1 END,
      progress_wakeup_count = CASE WHEN ? = 1 THEN progress_wakeup_count + 1 ELSE progress_wakeup_count END,
      last_summary = ?,
      last_error = NULL,
      last_triggered_at = ?,
      updated_at = ?
      WHERE id = ? AND status = 'active'`).run(
      update.nextStatus,
      update.isProgress ? 1 : 0,
      update.isProgress ? 1 : 0,
      update.lastSummary,
      update.at,
      update.at,
      waitId,
    );
    if (res.changes !== 1) return undefined;
    return this.getWait(waitId);
  }

  markWaitTerminal(
    waitId: string,
    status: Exclude<WakeupWatchStatus, "active">,
    update: {
      at: number;
      lastSummary?: string;
      lastError?: string | null;
      triggerStatus?: Exclude<WakeupTriggerStatus, "active">;
      triggerReason?: string;
    },
  ): WakeupWaitRecord | undefined {
    const res = this.db.prepare(`UPDATE wakeup_waits SET
      status = ?,
      last_summary = COALESCE(?, last_summary),
      last_error = CASE WHEN ? = 1 THEN ? ELSE last_error END,
      updated_at = ?
      WHERE id = ? AND status = 'active'`).run(
      status,
      update.lastSummary ?? null,
      update.lastError !== undefined ? 1 : 0,
      update.lastError ?? null,
      update.at,
      waitId,
    );
    if (res.changes !== 1) return undefined;
    const childStatus = update.triggerStatus ?? status;
    this.db.prepare(`UPDATE wakeup_triggers SET
      status = ?,
      last_summary = COALESCE(?, last_summary),
      next_check_at = NULL,
      updated_at = ?
      WHERE wait_id = ? AND status IN ('active', 'satisfied')`).run(
      childStatus,
      update.triggerReason ?? update.lastSummary ?? null,
      update.at,
      waitId,
    );
    return this.getWait(waitId);
  }

  cancelSiblingTriggersOnWait(waitId: string, excludeTriggerId: string, reason: string, at: number): number {
    const res = this.db.prepare(`UPDATE wakeup_triggers SET
      status = 'cancelled',
      last_summary = ?,
      next_check_at = NULL,
      updated_at = ?
      WHERE wait_id = ? AND id != ? AND status = 'active'`).run(
      reason,
      at,
      waitId,
      excludeTriggerId,
    );
    return Number(res.changes ?? 0);
  }

  exhaustProgressTriggersOnWait(waitId: string, reason: string, at: number): WakeupTriggerRecord[] {
    const activeProgress = this.listTriggersForWait(waitId).filter(
      (t) => t.status === "active" && t.role === "progress",
    );
    if (activeProgress.length === 0) return [];
    this.db.prepare(`UPDATE wakeup_triggers SET
      status = 'triggered',
      last_summary = ?,
      next_check_at = NULL,
      updated_at = ?
      WHERE wait_id = ? AND role = 'progress' AND status = 'active'`).run(
      reason,
      at,
      waitId,
    );
    return activeProgress;
  }

  finalizeSatisfiedTriggersOnWait(waitId: string, at: number): void {
    this.db.prepare(`UPDATE wakeup_triggers SET
      status = 'triggered',
      next_check_at = NULL,
      updated_at = ?
      WHERE wait_id = ? AND status = 'satisfied'`).run(at, waitId);
  }

  cancelGroupSiblingWaits(
    groupId: string,
    excludeWaitId: string,
    scope: { rootTaskId?: string; channelId: string },
    reason: string,
    at: number,
  ): WakeupWaitRecord[] {
    const siblings = this.listWaits({
      onlyActive: true,
      groupId,
      ...(scope.rootTaskId ? { rootTaskId: scope.rootTaskId } : { channelId: scope.channelId }),
    }).filter((w) => w.id !== excludeWaitId && (scope.rootTaskId ? true : !w.rootTaskId));
    for (const s of siblings) {
      this.markWaitTerminal(s.id, "cancelled", { at, lastSummary: reason, triggerStatus: "cancelled" });
    }
    return siblings;
  }

  cancelForMatter(rootTaskId: string, reason: string, at: number): number {
    const active = this.listWaits({ onlyActive: true, rootTaskId });
    let count = 0;
    for (const w of active) {
      if (this.markWaitTerminal(w.id, "cancelled", { at, lastSummary: reason, triggerStatus: "cancelled" })) {
        count += 1;
      }
    }
    return count;
  }

  cancelForChannel(channelId: string, reason: string, at: number): number {
    const active = this.listWaits({ onlyActive: true, channelId }).filter((w) => !w.rootTaskId);
    let count = 0;
    for (const w of active) {
      if (this.markWaitTerminal(w.id, "cancelled", { at, lastSummary: reason, triggerStatus: "cancelled" })) {
        count += 1;
      }
    }
    return count;
  }
}

export class AsyncWakeupManager {
  private readonly deps: AsyncWakeupManagerDeps;
  private readonly store: AsyncWakeupStore;
  private readonly triggerRuntime: SharedTriggerRuntime;
  private readonly ownsTriggerRuntime: boolean;
  private readonly maxActivePerScope: number;
  private readonly maxActiveGlobal: number;
  private readonly tickIntervalMs: number;
  private unsubscribePeriodicTick?: () => void;
  private unsubscribeConnectorBus?: () => void;
  private unsubscribeWebhook?: () => void;
  private closed = false;

  constructor(deps: AsyncWakeupManagerDeps) {
    this.deps = deps;
    this.store = deps.store;
    this.ownsTriggerRuntime = !deps.triggerRuntime;
    this.triggerRuntime = deps.triggerRuntime ?? new SharedTriggerRuntime();
    this.maxActivePerScope = deps.maxActivePerScope ?? DEFAULT_MAX_ACTIVE_PER_SCOPE;
    this.maxActiveGlobal = deps.maxActiveGlobal ?? DEFAULT_MAX_ACTIVE_GLOBAL;
    this.tickIntervalMs = Math.max(500, deps.tickIntervalMs ?? 5_000);

    if (deps.triggerRuntime) {
      this.unsubscribeConnectorBus = deps.triggerRuntime.subscribeConnectorEvents(
        "async-wakeup",
        (obs) => {
          this.processConnectorEvent(obs);
        },
        { deduplicate: true, propagateErrors: false },
      );
    }
    this.unsubscribeWebhook = this.triggerRuntime.registerWebhookHandler(
      "wakeup_signal",
      (req) => this.handleWebhookSignal(req.slugOrToken, req.payload, { source: req.source ?? "webhook" }),
    );
  }

  start(): void {
    if (this.closed) return;
    if (!this.unsubscribePeriodicTick) {
      this.unsubscribePeriodicTick = this.triggerRuntime.registerPeriodicJob({
        id: "async_wakeups",
        intervalMs: this.tickIntervalMs,
        onTick: () => this.tickDue(),
      });
    }
    this.syncFileWatchers();
  }

  stop(): void {
    this.closed = true;
    this.unsubscribePeriodicTick?.();
    this.unsubscribePeriodicTick = undefined;
    this.unsubscribeConnectorBus?.();
    this.unsubscribeConnectorBus = undefined;
    this.unsubscribeWebhook?.();
    this.unsubscribeWebhook = undefined;
    this.triggerRuntime.unsubscribeFilePrefix(WAKEUP_FILE_PREFIX);
    if (this.ownsTriggerRuntime) {
      this.triggerRuntime.stop();
    }
  }

  toTriggerSummary(trigger: WakeupTriggerRecord): ActiveWakeupTriggerSummary {
    const baseUrl = trigger.kind === "webhook_signal" && trigger.signalToken
      ? this.deps.getSignalBaseUrl?.()
      : undefined;
    const signalUrl = baseUrl && trigger.signalToken
      ? `${baseUrl.replace(/\/+$/, "")}/wake/${trigger.signalToken}`
      : undefined;

    return {
      triggerId: trigger.id,
      ...(trigger.legacyWatchId ? { legacyWatchId: trigger.legacyWatchId } : {}),
      role: trigger.role,
      kind: trigger.kind,
      status: trigger.status,
      label: trigger.label,
      ...(trigger.branchHint ? { branchHint: trigger.branchHint } : {}),
      ...(trigger.intervalSec !== undefined ? { intervalSec: trigger.intervalSec } : {}),
      maxTriggers: trigger.maxTriggers,
      triggerCount: trigger.triggerCount,
      checkCount: trigger.checkCount,
      consecutiveErrors: trigger.consecutiveErrors,
      maxConsecutiveErrors: trigger.maxConsecutiveErrors,
      ...(trigger.lastCheckedAt !== undefined ? { lastCheckedAt: trigger.lastCheckedAt } : {}),
      ...(trigger.nextCheckAt !== undefined ? { nextCheckAt: trigger.nextCheckAt } : {}),
      ...(trigger.lastTriggeredAt !== undefined ? { lastTriggeredAt: trigger.lastTriggeredAt } : {}),
      ...(trigger.lastSummary ? { lastSummary: trigger.lastSummary } : {}),
      ...(trigger.lastOutputPreview ? { lastOutputPreview: trigger.lastOutputPreview } : {}),
      ...(trigger.lastError ? { lastError: trigger.lastError } : {}),
      configSummary: buildTriggerConfigSummary(trigger.kind, trigger.config, trigger.intervalSec),
      ...(signalUrl ? { signalUrl } : {}),
      createdAt: trigger.createdAt,
      updatedAt: trigger.updatedAt,
    };
  }

  toSummary(wait: WakeupWaitRecord, triggersInput?: WakeupTriggerRecord[]): ActiveWakeupWatchSummary {
    const triggers = triggersInput ?? this.store.listTriggersForWait(wait.id);
    const triggerSummaries = triggers.map((t) => this.toTriggerSummary(t));
    const activeTriggers = triggerSummaries.filter((t) => t.status === "active");
    const primary = activeTriggers.find((t) => t.role === "primary")
      ?? activeTriggers[0]
      ?? triggerSummaries.find((t) => t.role === "primary")
      ?? triggerSummaries[0];

    const checkCount = triggerSummaries.reduce((sum, t) => sum + t.checkCount, 0);
    const consecutiveErrors = triggerSummaries.reduce(
      (max, t) => (t.status === "active" || t.status === "failed" ? Math.max(max, t.consecutiveErrors) : max),
      0,
    );
    const maxConsecutiveErrors = primary?.maxConsecutiveErrors ?? DEFAULT_MAX_CONSECUTIVE_ERRORS;

    const checkedTimes = triggerSummaries
      .map((t) => t.lastCheckedAt)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    const lastCheckedAt = checkedTimes.length > 0 ? Math.max(...checkedTimes) : undefined;

    const nextChecks = activeTriggers
      .map((t) => t.nextCheckAt)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    const nextCheckAt = nextChecks.length > 0 ? Math.min(...nextChecks) : undefined;

    const lastTriggeredAt = wait.lastTriggeredAt ?? (() => {
      const times = triggerSummaries
        .map((t) => t.lastTriggeredAt)
        .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
      return times.length > 0 ? Math.max(...times) : undefined;
    })();

    const latestCheckedTrigger = [...triggerSummaries]
      .filter((t) => t.lastCheckedAt !== undefined || t.lastTriggeredAt !== undefined)
      .sort((a, b) => Math.max(b.lastCheckedAt ?? 0, b.lastTriggeredAt ?? 0) - Math.max(a.lastCheckedAt ?? 0, a.lastTriggeredAt ?? 0))[0];

    const lastSummary = wait.status !== "active"
      ? (wait.lastSummary ?? latestCheckedTrigger?.lastSummary ?? primary?.lastSummary)
      : (latestCheckedTrigger?.lastSummary ?? wait.lastSummary ?? primary?.lastSummary);
    const lastOutputPreview = latestCheckedTrigger?.lastOutputPreview ?? primary?.lastOutputPreview;
    const lastError = activeTriggers.find((t) => t.lastError)?.lastError
      ?? triggerSummaries.find((t) => t.status === "failed" && t.lastError)?.lastError
      ?? wait.lastError;
    const signalUrl = activeTriggers.find((t) => t.signalUrl)?.signalUrl
      ?? triggerSummaries.find((t) => t.signalUrl)?.signalUrl;
    const configSummary = triggerSummaries.length <= 1
      ? (primary?.configSummary ?? "")
      : (activeTriggers.length > 0 ? activeTriggers : triggerSummaries)
          .map((t) => `${formatTriggerKindLabel(t.kind)}：${t.configSummary}`)
          .join(" ｜ ");

    return {
      watchId: wait.id,
      ...(wait.groupId ? { groupId: wait.groupId } : {}),
      kind: primary?.kind ?? "timer",
      status: wait.status,
      label: wait.label,
      ...(wait.reason ? { reason: wait.reason } : {}),
      agentId: wait.agentId,
      targetAgentId: wait.targetAgentId,
      channelId: wait.channelId,
      ...(wait.taskId ? { taskId: wait.taskId } : {}),
      ...(wait.rootTaskId ? { rootTaskId: wait.rootTaskId } : {}),
      ...(primary?.intervalSec !== undefined ? { intervalSec: primary.intervalSec } : {}),
      maxTriggers: wait.maxWakeups,
      triggerCount: wait.wakeupCount,
      checkCount,
      consecutiveErrors,
      maxConsecutiveErrors,
      ...(lastCheckedAt !== undefined ? { lastCheckedAt } : {}),
      ...(nextCheckAt !== undefined ? { nextCheckAt } : {}),
      ...(lastTriggeredAt !== undefined ? { lastTriggeredAt } : {}),
      ...(lastSummary ? { lastSummary } : {}),
      ...(lastOutputPreview ? { lastOutputPreview } : {}),
      ...(lastError ? { lastError } : {}),
      ...(wait.expiresAt !== undefined ? { expiresAt: wait.expiresAt } : {}),
      onTimeout: wait.onTimeout,
      cancelGroupOnTrigger: wait.cancelGroupOnTrigger,
      convergenceMode: wait.convergenceMode,
      maxProgressWakeups: wait.maxProgressWakeups,
      progressWakeupCount: wait.progressWakeupCount,
      triggers: triggerSummaries,
      wakePrompt: wait.wakePrompt,
      configSummary,
      ...(signalUrl ? { signalUrl } : {}),
      createdAt: wait.createdAt,
      updatedAt: wait.updatedAt,
    };
  }

  create(input: CreateWakeupWatchInput, now = Date.now()): ActiveWakeupWatchSummary {
    if (this.closed) {
      throw new Error("Keyline 正在关闭，无法创建异步唤醒监听。");
    }

    // Build normalized list of trigger definitions (supports multi-trigger `triggers[]` or legacy flat form)
    const rawTriggers: CreateWakeupTriggerInput[] = Array.isArray(input.triggers) && input.triggers.length > 0
      ? input.triggers
      : (input.kind
        ? [{
            kind: input.kind,
            role: input.role,
            label: input.label,
            branchHint: input.branchHint,
            config: input.config ?? {},
            intervalSec: input.intervalSec,
            maxTriggers: input.maxTriggers,
            maxConsecutiveErrors: input.maxConsecutiveErrors,
            baselineText: input.baselineText,
            defaultCwd: input.defaultCwd,
          }]
        : []);

    if (rawTriggers.length === 0) {
      throw new Error("请提供触发方式（kind）或 triggers 触发源列表。");
    }
    if (rawTriggers.length > MAX_TRIGGERS_PER_WAIT) {
      throw new Error(`单个等待单最多挂载 ${MAX_TRIGGERS_PER_WAIT} 路触发源。`);
    }

    const groupId = input.groupId?.trim() ? boundText(input.groupId.trim(), 64) : undefined;
    const cancelGroupOnTrigger = input.cancelGroupOnTrigger !== false;

    // Resolve target wait if attaching via explicit waitId or auto-merging by active groupId
    let existingWait: WakeupWaitRecord | undefined;
    if (input.waitId?.trim()) {
      const found = this.store.getWait(input.waitId.trim());
      if (!found || found.status !== "active") {
        throw new Error(`找不到活跃的异步唤醒等待单：${input.waitId}`);
      }
      existingWait = found;
    } else if (groupId) {
      existingWait = this.store.findActiveWaitByGroup(groupId, {
        rootTaskId: input.rootTaskId,
        channelId: input.channelId,
      });
    }

    const defaultProgressCap = Math.max(1, Math.min(20, Math.round(Number(input.maxProgressWakeups) || DEFAULT_MAX_PROGRESS_WAKEUPS)));

    const buildTriggerRecords = (
      waitId: string,
      existingCount: number,
      waitLabel: string,
      waitWakePrompt: string,
      waitConvergence: WakeupConvergenceMode,
      waitMaxWakeups: number,
    ): WakeupTriggerRecord[] => {
      if (existingCount + rawTriggers.length > MAX_TRIGGERS_PER_WAIT) {
        throw new Error(`单个等待单最多挂载 ${MAX_TRIGGERS_PER_WAIT} 路触发源（当前已有 ${existingCount} 路）。`);
      }
      return rawTriggers.map((raw, idx) => {
        const defaultRole: WakeupTriggerRole = waitConvergence === "all"
          ? "prerequisite"
          : (existingCount > 0 && !cancelGroupOnTrigger
            ? "progress"
            : (existingCount === 0 && idx === 0 ? "primary" : "fallback"));
        const role: WakeupTriggerRole = raw.role && isTriggerRole(raw.role) ? raw.role : defaultRole;
        const maxConsecutiveErrors = Math.max(
          1,
          Math.min(20, Math.round(Number(raw.maxConsecutiveErrors ?? input.maxConsecutiveErrors) || DEFAULT_MAX_CONSECUTIVE_ERRORS)),
        );
        const maxTriggers = role === "progress"
          ? Math.max(1, Math.min(20, Math.round(Number(raw.maxTriggers) || defaultProgressCap)))
          : Math.max(1, Math.min(20, Math.round(Number(raw.maxTriggers ?? waitMaxWakeups) || 1)));

        const normalized = normalizeAndValidateTriggerSpec({
          kind: raw.kind,
          config: raw.config ?? {},
          intervalSec: raw.intervalSec ?? input.intervalSec,
          maxTriggers,
          baselineText: raw.baselineText ?? input.baselineText,
          defaultCwd: raw.defaultCwd ?? input.defaultCwd,
          now,
        });

        const triggerLabel = boundText(
          (raw.label?.trim() || `${formatTriggerKindLabel(raw.kind)} · ${waitLabel}`).replace(/\s+/g, " "),
          100,
        );
        let branchHint = raw.branchHint?.trim() ? boundText(raw.branchHint.trim(), 800) : undefined;
        // Preserve trigger-specific prompt instructions when merging a legacy grouped call with a different prompt
        if (!branchHint && existingCount > 0 && input.wakePrompt?.trim() && input.wakePrompt.trim() !== waitWakePrompt.trim()) {
          branchHint = boundText(input.wakePrompt.trim(), 800);
        }

        return {
          id: `trg_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
          waitId,
          role,
          label: triggerLabel,
          ...(branchHint ? { branchHint } : {}),
          kind: normalized.kind,
          status: "active",
          config: normalized.config,
          ...(normalized.intervalSec !== undefined ? { intervalSec: normalized.intervalSec } : {}),
          maxTriggers,
          triggerCount: 0,
          checkCount: 0,
          consecutiveErrors: 0,
          maxConsecutiveErrors,
          ...(normalized.baselineHash !== undefined ? { baselineHash: normalized.baselineHash } : {}),
          lastSummary: normalized.initialSummary,
          ...(normalized.nextCheckAt !== undefined ? { nextCheckAt: normalized.nextCheckAt } : {}),
          ...(normalized.signalToken ? { signalToken: normalized.signalToken } : {}),
          createdAt: now,
          updatedAt: now,
        };
      });
    };

    // Case 1: Attach trigger(s) to an existing active Wait (via waitId or same active groupId)
    if (existingWait) {
      const currentTriggers = this.store.listTriggersForWait(existingWait.id);
      const newTriggers = buildTriggerRecords(
        existingWait.id,
        currentTriggers.length,
        existingWait.label,
        existingWait.wakePrompt,
        existingWait.convergenceMode,
        existingWait.maxWakeups,
      );
      for (const t of newTriggers) {
        this.store.insertTrigger(t);
      }

      const candidateExpiresAt = this.resolveExpiresAt(input, newTriggers, now);
      let mergedExpiresAt = candidateExpiresAt !== undefined
        ? (existingWait.expiresAt !== undefined ? Math.max(existingWait.expiresAt, candidateExpiresAt) : candidateExpiresAt)
        : existingWait.expiresAt;
      // Ensure appended timer trigger(s) are never prematurely cut off by an existing shorter TTL
      const appendedTimerAt = Math.max(0, ...newTriggers.filter((t) => t.kind === "timer").map((t) => t.nextCheckAt ?? 0));
      if (mergedExpiresAt !== undefined && appendedTimerAt > 0 && mergedExpiresAt < appendedTimerAt + 60_000) {
        mergedExpiresAt = appendedTimerAt + 60_000;
      }
      this.store.updateWaitMetadata(existingWait.id, {
        ...(mergedExpiresAt !== undefined ? { expiresAt: mergedExpiresAt } : {}),
        updatedAt: now,
      });

      if (newTriggers.some((t) => t.kind === "file_event")) {
        this.syncFileWatchers();
      }
      this.deps.onStateChanged?.(existingWait.channelId, existingWait.rootTaskId);
      const refreshed = this.store.getWait(existingWait.id)!;
      return this.toSummary(refreshed);
    }

    // Case 2: Create a brand-new WakeupWait + its 1..N triggers
    const label = boundText(input.label.replace(/\s+/g, " ").trim(), 100);
    if (!label) throw new Error("请提供简短清晰的监听名称（label）。");
    const wakePrompt = boundText(input.wakePrompt.trim(), 4_000);
    if (!wakePrompt) throw new Error("请提供触发唤醒后的续跑指令（wakePrompt）。");

    const counts = this.store.countActive({
      rootTaskId: input.rootTaskId,
      channelId: input.channelId,
    });
    if (counts.scope >= this.maxActivePerScope) {
      throw new Error(`当前任务/会话中已有 ${counts.scope} 个活跃的异步唤醒等待（上限 ${this.maxActivePerScope} 个），请先取消不再需要的监听。`);
    }
    if (counts.global >= this.maxActiveGlobal) {
      throw new Error(`全局活跃的异步唤醒等待已达上限（${this.maxActiveGlobal} 个），请先清理旧监听。`);
    }

    const maxWakeups = Math.max(
      1,
      Math.min(20, Math.round(Number(input.maxWakeups ?? input.maxTriggers) || 1)),
    );
    const convergenceMode: WakeupConvergenceMode = input.convergenceMode
      ? normalizeConvergenceMode(input.convergenceMode)
      : (maxWakeups > 1 ? "recurring" : "any");
    const onTimeout: WakeupTimeoutAction = input.onTimeout === "expire" ? "expire" : "wake";
    const reason = input.reason?.trim() ? boundText(input.reason.replace(/\s+/g, " ").trim(), 240) : undefined;

    const waitId = `aw_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const triggerRecords = buildTriggerRecords(waitId, 0, label, wakePrompt, convergenceMode, maxWakeups);
    const expiresAt = this.resolveExpiresAt(input, triggerRecords, now);

    const waitRecord: WakeupWaitRecord = {
      id: waitId,
      ...(groupId ? { groupId } : {}),
      status: "active",
      label,
      ...(reason ? { reason } : {}),
      channelId: input.channelId,
      agentId: input.agentId,
      targetAgentId: input.targetAgentId?.trim() || input.agentId,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.rootTaskId ? { rootTaskId: input.rootTaskId } : {}),
      ...(input.createdByRunId ? { createdByRunId: input.createdByRunId } : {}),
      wakePrompt,
      convergenceMode,
      maxWakeups,
      wakeupCount: 0,
      maxProgressWakeups: defaultProgressCap,
      progressWakeupCount: 0,
      lastSummary: triggerRecords[0]?.lastSummary ?? "已启动异步唤醒监听，等待条件触发",
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      onTimeout,
      cancelGroupOnTrigger,
      createdAt: now,
      updatedAt: now,
    };

    const { wait: insertedWait, triggers: insertedTriggers } = this.store.insertWait(waitRecord, triggerRecords);
    if (insertedTriggers.some((t) => t.kind === "file_event")) {
      this.syncFileWatchers();
    }
    this.deps.onStateChanged?.(insertedWait.channelId, insertedWait.rootTaskId);
    return this.toSummary(insertedWait, insertedTriggers);
  }

  private resolveExpiresAt(
    input: CreateWakeupWatchInput,
    triggers: readonly WakeupTriggerRecord[],
    now: number,
  ): number | undefined {
    const allTimers = triggers.length > 0 && triggers.every((t) => t.kind === "timer");
    let expiresAt: number | undefined;
    if (typeof input.expiresAt === "number" && Number.isFinite(input.expiresAt) && input.expiresAt > now) {
      expiresAt = Math.min(now + MAX_DURATION_SEC * 1_000, Math.round(input.expiresAt));
    } else if (typeof input.maxDurationSec === "number" && Number.isFinite(input.maxDurationSec)) {
      if (input.maxDurationSec > 0) {
        const clampedSec = Math.max(30, Math.min(MAX_DURATION_SEC, Math.round(input.maxDurationSec)));
        expiresAt = now + clampedSec * 1_000;
      }
    } else if (!allTimers) {
      expiresAt = now + DEFAULT_MAX_DURATION_SEC * 1_000;
    }

    // Ensure unified expiresAt never precedes any scheduled timer trigger (timer-only or mixed wait).
    const maxTimerAt = Math.max(0, ...triggers.filter((t) => t.kind === "timer").map((t) => t.nextCheckAt ?? 0));
    if (expiresAt !== undefined && maxTimerAt > 0 && expiresAt < maxTimerAt + 60_000) {
      expiresAt = maxTimerAt + 60_000;
    }
    return expiresAt;
  }

  getSummary(id: string): ActiveWakeupWatchSummary | undefined {
    const wait = this.store.getWait(id);
    if (wait) return this.toSummary(wait);
    const trigger = this.store.getTrigger(id);
    if (!trigger) return undefined;
    const parent = this.store.getWait(trigger.waitId);
    return parent ? this.toSummary(parent) : undefined;
  }

  getTriggerSummary(triggerId: string): ActiveWakeupTriggerSummary | undefined {
    const trigger = this.store.getTrigger(triggerId);
    return trigger ? this.toTriggerSummary(trigger) : undefined;
  }

  listSummaries(filter?: {
    onlyActive?: boolean;
    rootTaskId?: string;
    channelId?: string;
    excludeMatters?: boolean;
    agentId?: string;
    groupId?: string;
    limit?: number;
  }): ActiveWakeupWatchSummary[] {
    const waits = this.store.listWaits(filter);
    const triggersByWait = this.store.listTriggersForWaitIds(waits.map((w) => w.id));
    return waits.map((w) => this.toSummary(w, triggersByWait.get(w.id) ?? []));
  }

  listActiveSummaries(filter?: {
    rootTaskId?: string;
    channelId?: string;
    agentId?: string;
  }): ActiveWakeupWatchSummary[] {
    return this.listSummaries({ ...filter, onlyActive: true });
  }

  listActiveForMatter(rootTaskId: string): ActiveWakeupWatchSummary[] {
    return this.listActiveSummaries({ rootTaskId });
  }

  cancel(
    watchId: string,
    reason = "已取消异步唤醒监听",
    opts?: { triggerId?: string },
  ): ActiveWakeupWatchSummary | undefined {
    const now = Date.now();
    // 1. Explicit triggerId cancellation (strictly validate parent wait ownership when watchId is provided)
    if (opts?.triggerId?.trim()) {
      const targetTriggerId = opts.triggerId.trim();
      const targetTrigger = this.store.getTrigger(targetTriggerId);
      if (!targetTrigger) return undefined;
      if (watchId && watchId !== targetTrigger.id && watchId !== targetTrigger.legacyWatchId && targetTrigger.waitId !== watchId) {
        throw new Error("指定的触发通道不属于该异步唤醒等待单。");
      }
      return this.cancelTrigger(targetTrigger.id, reason, now);
    }

    // 2. Direct waitId cancellation (cancels entire wait + all its triggers)
    const wait = this.store.getWait(watchId);
    if (wait) {
      if (wait.status !== "active") return this.toSummary(wait);
      const triggers = this.store.listTriggersForWait(wait.id);
      const updated = this.store.markWaitTerminal(wait.id, "cancelled", {
        at: now,
        lastSummary: reason,
        triggerStatus: "cancelled",
      });
      for (const t of triggers) {
        this.triggerRuntime.unsubscribeFile(WAKEUP_FILE_PREFIX, t.id);
      }
      if (updated) {
        this.deps.onStateChanged?.(updated.channelId, updated.rootTaskId);
        return this.toSummary(updated);
      }
      return this.toSummary(wait);
    }

    // 3. Fallback: watchId matches a triggerId or legacy_watch_id
    return this.cancelTrigger(watchId, reason, now);
  }

  cancelTrigger(
    triggerId: string,
    reason = "已停用该触发通道",
    now = Date.now(),
  ): ActiveWakeupWatchSummary | undefined {
    const trigger = this.store.getTrigger(triggerId);
    if (!trigger) return undefined;
    const wait = this.store.getWait(trigger.waitId);
    if (!wait) return undefined;
    if (trigger.status !== "active") {
      return this.toSummary(wait);
    }

    this.store.markTriggerState(trigger.id, {
      status: "cancelled",
      at: now,
      lastSummary: reason,
      nextCheckAt: null,
    });
    this.triggerRuntime.unsubscribeFile(WAKEUP_FILE_PREFIX, trigger.id);

    // If no active triggers remain on the wait, either settle (all remaining required satisfied) or cancel
    const remaining = this.store.listTriggersForWait(wait.id);
    const hasActive = remaining.some((t) => t.status === "active");
    if (wait.status === "active" && wait.convergenceMode === "all") {
      const remainingRequired = remaining.filter(
        (t) => t.role !== "progress" && t.status !== "cancelled" && t.status !== "failed",
      );
      const satisfiedRequired = remainingRequired.filter((t) => t.status === "satisfied" || t.status === "triggered");
      if (remainingRequired.length > 0 && satisfiedRequired.length === remainingRequired.length) {
        const settledWait = this.store.markWaitWakeup(wait.id, {
          nextStatus: "triggered",
          lastSummary: `剩余 ${remainingRequired.length} 路触发条件均已满足`,
          at: now,
        });
        if (settledWait) {
          this.store.finalizeSatisfiedTriggersOnWait(wait.id, now);
          this.store.cancelSiblingTriggersOnWait(wait.id, "", "剩余前置条件已齐备，自动撤销其余监听", now);
          if (settledWait.cancelGroupOnTrigger && settledWait.groupId) {
            const siblings = this.store.cancelGroupSiblingWaits(
              settledWait.groupId,
              settledWait.id,
              { rootTaskId: settledWait.rootTaskId, channelId: settledWait.channelId },
              `同组等待单「${settledWait.label}」已齐备，自动撤销`,
              now,
            );
            for (const s of siblings) {
              for (const t of this.store.listTriggersForWait(s.id)) {
                this.triggerRuntime.unsubscribeFile(WAKEUP_FILE_PREFIX, t.id);
              }
            }
          }
          for (const t of remaining) this.triggerRuntime.unsubscribeFile(WAKEUP_FILE_PREFIX, t.id);
          const evidence = remainingRequired
            .map((t) => `[${t.label}]: ${t.lastOutputPreview || t.lastSummary || "已满足"}`)
            .join("\n\n");
          const summaryObj = this.toSummary(settledWait);
          this.deps.onStateChanged?.(settledWait.channelId, settledWait.rootTaskId);
          this.deps.onWakeup({
            watch: summaryObj,
            triggerReason: "matched",
            triggerSequence: settledWait.wakeupCount,
            summary: `剩余 ${remainingRequired.length} 路触发条件已齐备`,
            evidence: boundText(evidence, MAX_TRIGGER_PREVIEW_CHARS),
            triggeredAt: now,
          });
          return summaryObj;
        }
      }
    }
    if (!hasActive && wait.status === "active") {
      this.store.markWaitTerminal(wait.id, "cancelled", {
        at: now,
        lastSummary: reason,
        triggerStatus: "cancelled",
      });
    } else {
      this.store.updateWaitMetadata(wait.id, { updatedAt: now });
    }

    const refreshed = this.store.getWait(wait.id) ?? wait;
    this.deps.onStateChanged?.(refreshed.channelId, refreshed.rootTaskId);
    return this.toSummary(refreshed);
  }

  cancelGroup(groupId: string, scope: { rootTaskId?: string; channelId: string }, reason = "已取消同组异步唤醒监听"): number {
    const active = this.store.listWaits({
      onlyActive: true,
      groupId,
      ...(scope.rootTaskId ? { rootTaskId: scope.rootTaskId } : { channelId: scope.channelId }),
    }).filter((w) => (scope.rootTaskId ? true : !w.rootTaskId));
    let count = 0;
    const now = Date.now();
    for (const w of active) {
      const triggers = this.store.listTriggersForWait(w.id);
      if (this.store.markWaitTerminal(w.id, "cancelled", { at: now, lastSummary: reason, triggerStatus: "cancelled" })) {
        for (const t of triggers) this.triggerRuntime.unsubscribeFile(WAKEUP_FILE_PREFIX, t.id);
        count += 1;
      }
    }
    if (count > 0) {
      this.deps.onStateChanged?.(scope.channelId, scope.rootTaskId);
    }
    return count;
  }

  cancelForMatter(rootTaskId: string, reason = "所属任务已关闭或取消"): number {
    const active = this.store.listWaits({ onlyActive: true, rootTaskId });
    if (active.length === 0) return 0;
    const triggersByWait = this.store.listTriggersForWaitIds(active.map((w) => w.id));
    const count = this.store.cancelForMatter(rootTaskId, reason, Date.now());
    for (const list of triggersByWait.values()) {
      for (const t of list) this.triggerRuntime.unsubscribeFile(WAKEUP_FILE_PREFIX, t.id);
    }
    if (count > 0 && active[0]) {
      this.deps.onStateChanged?.(active[0].channelId, rootTaskId);
    }
    return count;
  }

  cancelForChannel(channelId: string, reason = "所属会话监听已取消"): number {
    const active = this.store.listWaits({ onlyActive: true, channelId }).filter((w) => !w.rootTaskId);
    if (active.length === 0) return 0;
    const triggersByWait = this.store.listTriggersForWaitIds(active.map((w) => w.id));
    const count = this.store.cancelForChannel(channelId, reason, Date.now());
    for (const list of triggersByWait.values()) {
      for (const t of list) this.triggerRuntime.unsubscribeFile(WAKEUP_FILE_PREFIX, t.id);
    }
    if (count > 0) {
      this.deps.onStateChanged?.(channelId, undefined);
    }
    return count;
  }

  async tickDue(now = Date.now()): Promise<number> {
    if (this.closed) return 0;
    let processed = 0;

    // Self-heal any file_event OS watcher that closed due to transient filesystem errors
    if (this.store.listActiveTriggersByKind("file_event").length > 0) {
      this.syncFileWatchers();
    }

    // 1. Check due timer triggers that happen to be due at/before expiration first so timers fire cleanly
    const dueTriggers = this.store.listDueTriggers(now);
    const dueTimerWaitIds = new Set(
      dueTriggers.filter((t) => t.kind === "timer").map((t) => t.waitId),
    );

    // 2. Expire waits whose unified TTL has elapsed (single timeout wakeup per wait!)
    const expiredWaits = this.store.listExpiredWaits(now);
    for (const wait of expiredWaits) {
      if (this.closed) break;
      if (dueTimerWaitIds.has(wait.id)) continue;
      this.handleWaitExpiration(wait, now);
      processed += 1;
    }

    // 3. Evaluate due triggers through shared concurrency gate
    for (const trigger of dueTriggers) {
      if (this.closed) break;
      const freshWait = this.store.getWait(trigger.waitId);
      if (!freshWait || freshWait.status !== "active") continue;
      if (!this.triggerRuntime.canStartProbe(trigger.id)) continue;
      processed += 1;
      void this.evaluateTrigger(freshWait, trigger, now).catch(() => {});
    }
    return processed;
  }

  async checkNow(id: string, triggerId?: string): Promise<WakeupCheckNowResult> {
    const now = Date.now();
    // Resolve target trigger or wait
    if (triggerId?.trim()) {
      const trigger = this.store.getTrigger(triggerId.trim());
      if (!trigger) throw new Error(`找不到触发通道：${triggerId}`);
      if (id && id !== trigger.id && id !== trigger.legacyWatchId && trigger.waitId !== id) {
        throw new Error("指定的触发通道不属于该异步唤醒等待单。");
      }
      const wait = this.store.getWait(trigger.waitId);
      if (!wait) throw new Error(`找不到异步唤醒等待单：${trigger.waitId}`);
      return this.checkSingleTrigger(wait, trigger, now);
    }

    const directWait = this.store.getWait(id);
    if (directWait) {
      if (directWait.status !== "active") {
        const summaryObj = this.toSummary(directWait);
        return {
          watch: summaryObj,
          matched: directWait.status === "triggered",
          summary: summaryObj.lastSummary ?? `监听当前状态为 ${directWait.status}`,
          ...(summaryObj.lastOutputPreview ? { outputPreview: summaryObj.lastOutputPreview } : {}),
          ...(summaryObj.lastError ? { error: summaryObj.lastError } : {}),
        };
      }
      const triggers = this.store.listTriggersForWait(directWait.id).filter((t) => t.status === "active");
      const checkable = triggers.filter((t) => t.kind !== "connector_event" && t.kind !== "webhook_signal");
      if (checkable.length === 0) {
        const first = triggers[0];
        return {
          watch: this.toSummary(directWait),
          ...(first ? { trigger: this.toTriggerSummary(first) } : {}),
          matched: false,
          summary: first?.kind === "webhook_signal"
            ? "该监听为回调信号等待，收到本地回调或 CLI 信号时会自动触发。"
            : "该监听为外部消息实时订阅，收到匹配消息时会自动触发。",
        };
      }
      let lastResult: WakeupCheckNowResult | undefined;
      for (const trig of checkable) {
        const currentWait = this.store.getWait(directWait.id);
        if (!currentWait || currentWait.status !== "active") break;
        const freshTrig = this.store.getTrigger(trig.id);
        if (!freshTrig || freshTrig.status !== "active") continue;
        lastResult = await this.checkSingleTrigger(currentWait, freshTrig, Date.now());
        if (lastResult.matched) return lastResult;
      }
      return lastResult ?? {
        watch: this.toSummary(this.store.getWait(directWait.id) ?? directWait),
        matched: false,
        summary: "已完成检测，暂未命中条件",
      };
    }

    const directTrigger = this.store.getTrigger(id);
    if (!directTrigger) throw new Error(`找不到异步唤醒监听：${id}`);
    const parentWait = this.store.getWait(directTrigger.waitId);
    if (!parentWait) throw new Error(`找不到异步唤醒等待单：${directTrigger.waitId}`);
    return this.checkSingleTrigger(parentWait, directTrigger, now);
  }

  private async checkSingleTrigger(
    wait: WakeupWaitRecord,
    trigger: WakeupTriggerRecord,
    now: number,
  ): Promise<WakeupCheckNowResult> {
    if (wait.status !== "active" || trigger.status !== "active") {
      const watchSummary = this.toSummary(wait);
      const triggerSummary = this.toTriggerSummary(trigger);
      return {
        watch: watchSummary,
        trigger: triggerSummary,
        matched: trigger.status === "triggered" || trigger.status === "satisfied",
        summary: trigger.lastSummary ?? `通道当前状态为 ${trigger.status}`,
        ...(trigger.lastOutputPreview ? { outputPreview: trigger.lastOutputPreview } : {}),
        ...(trigger.lastError ? { error: trigger.lastError } : {}),
      };
    }
    if (trigger.kind === "connector_event" || trigger.kind === "webhook_signal") {
      return {
        watch: this.toSummary(wait),
        trigger: this.toTriggerSummary(trigger),
        matched: false,
        summary: trigger.kind === "connector_event"
          ? "该触发通道为外部消息实时订阅，收到匹配消息时会自动触发。"
          : "该触发通道为回调信号等待，收到本地回调或 CLI 信号时会自动触发。",
      };
    }
    return this.evaluateTrigger(wait, trigger, now, { forceTimerCheck: false });
  }

  triggerNow(watchId: string, note?: string): ActiveWakeupWatchSummary {
    const directWait = this.store.getWait(watchId)
      ?? (() => {
        const trig = this.store.getTrigger(watchId);
        return trig ? this.store.getWait(trig.waitId) : undefined;
      })();
    if (!directWait) throw new Error(`找不到异步唤醒监听：${watchId}`);
    if (directWait.status !== "active") {
      throw new Error(`该监听已处于非活跃状态（${directWait.status}），无法再次唤醒。`);
    }
    const now = Date.now();
    const triggers = this.store.listTriggersForWait(directWait.id);
    const primary = triggers.find((t) => t.status === "active" && t.role === "primary")
      ?? triggers.find((t) => t.status === "active")
      ?? triggers[0];
    const summary = note?.trim() ? `手动触发唤醒：${boundText(note.trim(), 160)}` : "用户手动触发立即唤醒";

    const updated = this.store.markWaitWakeup(directWait.id, {
      nextStatus: "triggered",
      lastSummary: summary,
      at: now,
    });
    if (!updated) return this.toSummary(directWait);

    this.store.finalizeSatisfiedTriggersOnWait(directWait.id, now);
    for (const t of triggers) {
      if (t.status === "active") {
        this.store.markTriggerState(t.id, {
          status: t.id === primary?.id ? "triggered" : "cancelled",
          at: now,
          incrementTriggerCount: t.id === primary?.id,
          lastSummary: t.id === primary?.id ? summary : "用户手动提前唤醒整单，自动撤销",
          nextCheckAt: null,
        });
      }
      this.triggerRuntime.unsubscribeFile(WAKEUP_FILE_PREFIX, t.id);
    }

    if (updated.cancelGroupOnTrigger && updated.groupId) {
      const siblings = this.store.cancelGroupSiblingWaits(
        updated.groupId,
        updated.id,
        { rootTaskId: updated.rootTaskId, channelId: updated.channelId },
        `同组等待单「${updated.label}」已手动唤醒，自动撤销`,
        now,
      );
      for (const s of siblings) {
        for (const t of this.store.listTriggersForWait(s.id)) {
          this.triggerRuntime.unsubscribeFile(WAKEUP_FILE_PREFIX, t.id);
        }
      }
    }

    const summaryObj = this.toSummary(updated);
    const matchedTrigger = primary
      ? summaryObj.triggers?.find((t) => t.triggerId === primary.id)
      : undefined;
    this.deps.onStateChanged?.(updated.channelId, updated.rootTaskId);
    this.deps.onWakeup({
      watch: summaryObj,
      ...(matchedTrigger ? { matchedTrigger } : {}),
      triggerReason: "manual_trigger",
      triggerSequence: updated.wakeupCount,
      summary,
      ...(note?.trim() ? { evidence: note.trim() } : {}),
      triggeredAt: now,
    });
    return summaryObj;
  }

  handleConnectorEvent(obs: ConnectorEventObservation): number {
    if (this.closed) return 0;
    if (!this.triggerRuntime.markConnectorEventSeen(obs)) return 0;
    return this.processConnectorEvent(obs);
  }

  private processConnectorEvent(obs: ConnectorEventObservation): number {
    if (this.closed) return 0;
    const activeTriggers = this.store.listActiveTriggersByKind("connector_event");
    if (activeTriggers.length === 0) return 0;

    let matchedCount = 0;
    const now = Date.now();
    for (const trigger of activeTriggers) {
      // Re-verify live state because a prior higher-priority trigger on the same wait may have settled it
      const freshTrigger = this.store.getTrigger(trigger.id);
      if (!freshTrigger || freshTrigger.status !== "active") continue;
      const wait = this.store.getWait(freshTrigger.waitId);
      if (!wait || wait.status !== "active") continue;

      const match = matchConnectorEventTrigger(freshTrigger.config, obs);
      if (!match.matched) continue;

      const fired = this.fireTriggerMatch(wait, freshTrigger, {
        summary: match.summary ?? "收到外部渠道匹配消息",
        evidence: match.evidence,
        payload: match.payload,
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
  ): { ok: boolean; watch?: ActiveWakeupWatchSummary; trigger?: ActiveWakeupTriggerSummary; error?: string } {
    if (this.closed) return { ok: false, error: "Keyline 正在关闭。" };
    const trigger = this.store.findActiveTriggerBySignalToken(token);
    if (!trigger) return { ok: false, error: "无效或已失效的唤醒信号令牌。" };
    const wait = this.store.getWait(trigger.waitId);
    if (!wait || wait.status !== "active") {
      return { ok: false, error: "该等待单已结束或取消。" };
    }
    return this.triggerWithSignalPayload(wait, trigger, payload, meta);
  }

  signalByWatchId(
    id: string,
    payload: unknown,
    meta?: { source?: string },
  ): { ok: boolean; watch?: ActiveWakeupWatchSummary; trigger?: ActiveWakeupTriggerSummary; error?: string } {
    if (this.closed) return { ok: false, error: "Keyline 正在关闭。" };
    let trigger = this.store.getTrigger(id);
    let wait: WakeupWaitRecord | undefined;
    if (trigger) {
      wait = this.store.getWait(trigger.waitId);
    } else {
      wait = this.store.getWait(id);
      if (wait) {
        const list = this.store.listTriggersForWait(wait.id);
        trigger = list.find((t) => t.status === "active" && t.kind === "webhook_signal")
          ?? list.find((t) => t.status === "active")
          ?? list[0];
      }
    }
    if (!wait || !trigger) return { ok: false, error: `找不到异步唤醒监听：${id}` };
    if (wait.status !== "active" || trigger.status !== "active") {
      return { ok: false, error: `监听 ${id} 当前不可触发（状态：${wait.status}）。` };
    }
    return this.triggerWithSignalPayload(wait, trigger, payload, meta);
  }

  private triggerWithSignalPayload(
    wait: WakeupWaitRecord,
    trigger: WakeupTriggerRecord,
    payload: unknown,
    meta?: { source?: string },
  ): { ok: boolean; watch?: ActiveWakeupWatchSummary; trigger?: ActiveWakeupTriggerSummary; error?: string } {
    const now = Date.now();
    const formattedPayload = payload === undefined || payload === null
      ? ""
      : (typeof payload === "string" ? payload : JSON.stringify(payload, null, 2));
    const summary = meta?.source
      ? `收到来自 ${meta.source} 的唤醒信号`
      : "收到外部回调/CLI 唤醒信号";
    const fired = this.fireTriggerMatch(wait, trigger, {
      summary,
      evidence: formattedPayload ? boundText(formattedPayload, MAX_TRIGGER_PREVIEW_CHARS) : "(无附加载荷)",
      payload: payload && typeof payload === "object" && !Array.isArray(payload)
        ? (payload as Record<string, unknown>)
        : (formattedPayload ? { raw: formattedPayload } : undefined),
      at: now,
    });
    if (!fired) {
      return { ok: false, error: "该监听已被其他事件触发或取消。" };
    }
    const updatedWait = this.store.getWait(wait.id) ?? wait;
    const updatedTrigger = this.store.getTrigger(trigger.id) ?? trigger;
    return {
      ok: true,
      watch: this.toSummary(updatedWait),
      trigger: this.toTriggerSummary(updatedTrigger),
    };
  }

  handleMatterCompleted(completedMatterId: string): number {
    if (this.closed) return 0;
    const active = this.store.listActiveTriggersByKind("matter_event");
    let firedCount = 0;
    const now = Date.now();
    for (const trigger of active) {
      const freshTrigger = this.store.getTrigger(trigger.id);
      if (!freshTrigger || freshTrigger.status !== "active") continue;
      const wait = this.store.getWait(freshTrigger.waitId);
      if (!wait || wait.status !== "active") continue;
      const deps = freshTrigger.config.waitForMatterIds ?? [];
      if (!deps.includes(completedMatterId)) continue;
      const outcome = probeMatterTrigger(freshTrigger.config, this.deps);
      if (outcome.outcome === "matched") {
        if (this.fireTriggerMatch(wait, freshTrigger, {
          summary: outcome.summary,
          evidence: outcome.evidence,
          payload: outcome.payload,
          at: now,
          incrementCheckCount: true,
        })) {
          firedCount += 1;
        }
      } else if (outcome.outcome === "pending") {
        this.store.recordTriggerCheck(freshTrigger.id, {
          checkedAt: now,
          nextCheckAt: now + (outcome.nextIntervalSec ?? 30) * 1_000,
          lastSummary: outcome.summary,
          lastError: null,
          consecutiveErrors: 0,
        });
      }
    }
    return firedCount;
  }

  syncFileWatchers(): void {
    if (this.closed) return;
    const activeFiles = this.store.listActiveTriggersByKind("file_event");
    this.triggerRuntime.syncFileSubscriptions(
      WAKEUP_FILE_PREFIX,
      activeFiles
        .filter((t) => Boolean(t.config.targetPath))
        .map((t) => ({
          id: t.id,
          targetPath: t.config.targetPath!,
          onChange: () => {
            const freshTrigger = this.store.getTrigger(t.id);
            if (!freshTrigger || freshTrigger.status !== "active") return;
            const freshWait = this.store.getWait(freshTrigger.waitId);
            if (!freshWait || freshWait.status !== "active") return;
            if (!this.triggerRuntime.canStartProbe(freshTrigger.id)) return;
            void this.evaluateTrigger(freshWait, freshTrigger, Date.now()).catch(() => {});
          },
        })),
    );
  }

  private handleWaitExpiration(wait: WakeupWaitRecord, now: number): void {
    const triggers = this.store.listTriggersForWait(wait.id);
    const totalChecks = triggers.reduce((sum, t) => sum + t.checkCount, 0);
    const latestSummary = triggers.find((t) => t.lastSummary)?.lastSummary ?? wait.lastSummary;
    const latestEvidence = triggers.find((t) => t.lastOutputPreview)?.lastOutputPreview
      ?? triggers.find((t) => t.lastError)?.lastError
      ?? wait.lastError;
    const summary = `等待已达上限（共检测 ${totalChecks} 次${latestSummary ? `，最近：${latestSummary}` : ""}）`;

    const updated = this.store.markWaitTerminal(wait.id, "expired", {
      at: now,
      lastSummary: summary,
      triggerStatus: "expired",
    });
    for (const t of triggers) {
      this.triggerRuntime.unsubscribeFile(WAKEUP_FILE_PREFIX, t.id);
    }
    if (!updated) return;

    const summaryObj = this.toSummary(updated);
    this.deps.onStateChanged?.(updated.channelId, updated.rootTaskId);

    if (updated.onTimeout === "wake") {
      this.deps.onWakeup({
        watch: summaryObj,
        triggerReason: "timeout",
        triggerSequence: updated.wakeupCount + 1,
        summary,
        ...(latestEvidence ? { evidence: latestEvidence } : {}),
        triggeredAt: now,
      });
    } else {
      this.deps.onSilentExpire?.(summaryObj);
    }
  }

  private async evaluateTrigger(
    wait: WakeupWaitRecord,
    trigger: WakeupTriggerRecord,
    now: number,
    opts?: { forceTimerCheck?: boolean },
  ): Promise<WakeupCheckNowResult> {
    const run = await this.triggerRuntime.runProbe(trigger.id, async () => {
      if (trigger.kind === "timer") {
        if (opts?.forceTimerCheck === false && trigger.nextCheckAt && trigger.nextCheckAt > now) {
          return {
            watch: this.toSummary(wait),
            trigger: this.toTriggerSummary(trigger),
            matched: false,
            summary: `距离下次定时唤醒还有 ${formatDurationCompact(trigger.nextCheckAt - now)}`,
          };
        }
        const fired = this.fireTriggerMatch(wait, trigger, {
          summary: `已到约定唤醒时间（第 ${trigger.triggerCount + 1}/${trigger.maxTriggers} 次）`,
          at: now,
          incrementCheckCount: true,
        });
        const latestWait = this.store.getWait(wait.id) ?? wait;
        const latestTrigger = this.store.getTrigger(trigger.id) ?? trigger;
        return {
          watch: this.toSummary(latestWait),
          trigger: this.toTriggerSummary(latestTrigger),
          matched: fired,
          summary: latestTrigger.lastSummary ?? "已到定时唤醒时间",
        };
      }

      const probeState = {
        baselineHash: trigger.baselineHash,
        lastOutputPreview: trigger.lastOutputPreview,
        intervalSec: trigger.intervalSec,
      };
      let outcome: TriggerProbeOutcome;
      switch (trigger.kind) {
        case "command_poll":
          outcome = await probeCommandTrigger(trigger.config, probeState);
          break;
        case "http_poll":
          outcome = await probeHttpTrigger(trigger.config, probeState, this.deps);
          break;
        case "tool_poll":
          outcome = await probeToolTrigger(
            trigger.config,
            probeState,
            { agentId: wait.agentId, channelId: wait.channelId, rootTaskId: wait.rootTaskId },
            this.deps,
          );
          break;
        case "file_event":
          outcome = probeFileTrigger(trigger.config, probeState);
          break;
        case "matter_event":
          outcome = probeMatterTrigger(trigger.config, this.deps);
          break;
        default:
          return {
            watch: this.toSummary(wait),
            trigger: this.toTriggerSummary(trigger),
            matched: false,
            summary: trigger.lastSummary ?? "等待事件触发",
          };
      }

      const defaultInterval = trigger.kind === "file_event"
        ? DEFAULT_FILE_FALLBACK_INTERVAL_SEC
        : DEFAULT_POLL_INTERVAL_SEC;
      const nextCheckAt = now + ((outcome.outcome === "pending" ? outcome.nextIntervalSec : undefined) ?? trigger.intervalSec ?? defaultInterval) * 1_000;

      if (outcome.outcome === "matched") {
        const fired = this.fireTriggerMatch(wait, trigger, {
          summary: outcome.summary,
          evidence: outcome.evidence,
          payload: outcome.payload,
          baselineHash: outcome.baselineHash,
          outputPreview: outcome.outputPreview,
          at: now,
          incrementCheckCount: true,
        });
        const latestWait = this.store.getWait(wait.id) ?? wait;
        const latestTrigger = this.store.getTrigger(trigger.id) ?? trigger;
        return {
          watch: this.toSummary(latestWait),
          trigger: this.toTriggerSummary(latestTrigger),
          matched: fired,
          summary: outcome.summary,
          ...(outcome.outputPreview ? { outputPreview: outcome.outputPreview } : {}),
        };
      }

      if (outcome.outcome === "error") {
        return this.handleTriggerProbeError(wait, trigger, outcome.error, outcome.outputPreview, now, nextCheckAt);
      }

      // Pending (0-token skip)
      const updatedTrigger = this.store.recordTriggerCheck(trigger.id, {
        checkedAt: now,
        nextCheckAt,
        ...(outcome.baselineHash !== undefined ? { baselineHash: outcome.baselineHash } : {}),
        ...(outcome.outputPreview !== undefined ? { lastOutputPreview: outcome.outputPreview } : {}),
        lastSummary: outcome.summary,
        lastError: null,
        consecutiveErrors: 0,
      }) ?? trigger;
      this.store.updateWaitMetadata(wait.id, { updatedAt: now });
      this.deps.onStateChanged?.(wait.channelId, wait.rootTaskId);
      const latestWait = this.store.getWait(wait.id) ?? wait;
      return {
        watch: this.toSummary(latestWait),
        trigger: this.toTriggerSummary(updatedTrigger),
        matched: false,
        summary: outcome.summary,
        ...(outcome.outputPreview ? { outputPreview: outcome.outputPreview } : {}),
      };
    });

    if (!run.started) {
      return {
        watch: this.toSummary(wait),
        trigger: this.toTriggerSummary(trigger),
        matched: false,
        summary: "正在检测中，请稍候…",
      };
    }
    return run.value;
  }

  private handleTriggerProbeError(
    wait: WakeupWaitRecord,
    trigger: WakeupTriggerRecord,
    errText: string,
    outputPreview: string | undefined,
    now: number,
    nextCheckAt: number,
  ): WakeupCheckNowResult {
    // Re-read live state after async probe so concurrently cancelled/settled watches never emit spurious error wakeups
    const liveWait = this.store.getWait(wait.id);
    const liveTrigger = this.store.getTrigger(trigger.id);
    if (!liveWait || liveWait.status !== "active" || !liveTrigger || liveTrigger.status !== "active") {
      return {
        watch: this.toSummary(liveWait ?? wait),
        trigger: this.toTriggerSummary(liveTrigger ?? trigger),
        matched: false,
        summary: liveTrigger?.lastSummary ?? liveWait?.lastSummary ?? "监听已非活跃状态",
      };
    }

    const nextConsecutive = liveTrigger.consecutiveErrors + 1;
    const cleanErr = boundText(errText, 400);

    if (nextConsecutive >= liveTrigger.maxConsecutiveErrors) {
      const summary = `连续 ${nextConsecutive} 次探测失败（${cleanErr}），已暂停并唤醒排查`;
      const updatedTrigger = this.store.markTriggerState(liveTrigger.id, {
        status: "failed",
        at: now,
        lastSummary: summary,
        lastError: cleanErr,
        consecutiveErrors: nextConsecutive,
        ...(outputPreview ? { lastOutputPreview: outputPreview } : {}),
        nextCheckAt: null,
      });
      if (!updatedTrigger) {
        return {
          watch: this.toSummary(this.store.getWait(liveWait.id) ?? liveWait),
          trigger: this.toTriggerSummary(this.store.getTrigger(liveTrigger.id) ?? liveTrigger),
          matched: false,
          summary: "监听已由其他事件更新",
        };
      }
      this.triggerRuntime.unsubscribeFile(WAKEUP_FILE_PREFIX, liveTrigger.id);

      // Under convergenceMode="all", failing a required trigger makes the wait unsatisfiable -> fail wait cleanly
      const siblings = this.store.listTriggersForWait(liveWait.id);
      const hasRemainingActive = siblings.some((t) => t.status === "active");
      const failsAllConvergence = liveWait.convergenceMode === "all" && liveTrigger.role !== "progress";
      let latestWait = liveWait;
      if (!hasRemainingActive || failsAllConvergence) {
        latestWait = this.store.markWaitTerminal(liveWait.id, "failed", {
          at: now,
          lastSummary: summary,
          lastError: cleanErr,
          triggerStatus: "cancelled",
          triggerReason: `同单必选通道「${liveTrigger.label}」连续异常，自动撤销`,
        }) ?? liveWait;
        for (const s of siblings) {
          this.triggerRuntime.unsubscribeFile(WAKEUP_FILE_PREFIX, s.id);
        }
      } else {
        latestWait = this.store.updateWaitMetadata(liveWait.id, {
          lastSummary: `${liveTrigger.label}：${summary}`,
          lastError: cleanErr,
          updatedAt: now,
        }) ?? liveWait;
      }

      const summaryObj = this.toSummary(latestWait);
      const triggerObj = this.toTriggerSummary(updatedTrigger);
      this.deps.onStateChanged?.(latestWait.channelId, latestWait.rootTaskId);
      this.deps.onWakeup({
        watch: summaryObj,
        matchedTrigger: triggerObj,
        triggerReason: "error_threshold",
        triggerSequence: latestWait.wakeupCount + 1,
        summary,
        evidence: outputPreview ? `${cleanErr}\n\n${outputPreview}` : cleanErr,
        triggeredAt: now,
      });
      return {
        watch: summaryObj,
        trigger: triggerObj,
        matched: false,
        summary,
        error: cleanErr,
        ...(outputPreview ? { outputPreview } : {}),
      };
    }

    const summary = `第 ${nextConsecutive}/${liveTrigger.maxConsecutiveErrors} 次探测出错（${cleanErr}），稍后自动重试`;
    const updatedTrigger = this.store.recordTriggerCheck(liveTrigger.id, {
      checkedAt: now,
      nextCheckAt,
      ...(outputPreview ? { lastOutputPreview: outputPreview } : {}),
      lastSummary: summary,
      lastError: cleanErr,
      consecutiveErrors: nextConsecutive,
    }) ?? liveTrigger;
    this.store.updateWaitMetadata(liveWait.id, { updatedAt: now });
    const latestWait = this.store.getWait(liveWait.id) ?? liveWait;
    this.deps.onStateChanged?.(latestWait.channelId, latestWait.rootTaskId);
    return {
      watch: this.toSummary(latestWait),
      trigger: this.toTriggerSummary(updatedTrigger),
      matched: false,
      summary,
      error: cleanErr,
      ...(outputPreview ? { outputPreview } : {}),
    };
  }

  /**
   * Core convergence & wakeup transition when a single trigger matches.
   * Re-reads live wait/trigger state from SQLite to remain safe across concurrent async probes.
   */
  private fireTriggerMatch(
    wait: WakeupWaitRecord,
    trigger: WakeupTriggerRecord,
    opts: {
      summary: string;
      evidence?: string;
      baselineHash?: string;
      outputPreview?: string;
      payload?: Record<string, unknown>;
      at: number;
      incrementCheckCount?: boolean;
    },
  ): boolean {
    const liveWait = this.store.getWait(wait.id);
    const liveTrigger = this.store.getTrigger(trigger.id);
    if (!liveWait || liveWait.status !== "active" || !liveTrigger || liveTrigger.status !== "active") {
      return false;
    }

    const cleanSummary = boundText(opts.summary, 280);
    const preview = opts.outputPreview ?? opts.evidence;
    const boundedPreview = preview ? boundText(preview, MAX_TRIGGER_PREVIEW_CHARS) : undefined;

    // Case A: Progress-only trigger (interim wakeup, keeps wait & sibling triggers alive!)
    if (liveTrigger.role === "progress") {
      const nextTrigCount = liveTrigger.triggerCount + 1;
      const nextProgressCount = liveWait.progressWakeupCount + 1;
      const waitProgressExhausted = nextProgressCount >= liveWait.maxProgressWakeups;
      const triggerExhausted = nextTrigCount >= liveTrigger.maxTriggers || waitProgressExhausted;
      const nextTriggerStatus: WakeupTriggerStatus = triggerExhausted ? "triggered" : "active";
      const nextCheckAt = !triggerExhausted && liveTrigger.intervalSec
        ? opts.at + liveTrigger.intervalSec * 1_000
        : null;

      const updatedTrigger = this.store.markTriggerState(liveTrigger.id, {
        status: nextTriggerStatus,
        at: opts.at,
        incrementTriggerCount: true,
        incrementCheckCount: opts.incrementCheckCount,
        consecutiveErrors: 0,
        lastError: null,
        lastSummary: cleanSummary,
        ...(boundedPreview ? { lastOutputPreview: boundedPreview } : {}),
        ...(opts.baselineHash !== undefined ? { baselineHash: opts.baselineHash } : {}),
        nextCheckAt,
      });
      if (!updatedTrigger) return false;
      if (triggerExhausted) {
        this.triggerRuntime.unsubscribeFile(WAKEUP_FILE_PREFIX, liveTrigger.id);
      }

      // Enforce wait-level maxProgressWakeups across all sibling progress triggers
      if (waitProgressExhausted) {
        const exhaustedSiblings = this.store.exhaustProgressTriggersOnWait(
          liveWait.id,
          `本等待单进展唤醒已达上限（${liveWait.maxProgressWakeups} 次），已暂停进展通道`,
          opts.at,
        );
        for (const s of exhaustedSiblings) {
          this.triggerRuntime.unsubscribeFile(WAKEUP_FILE_PREFIX, s.id);
        }
      }

      const allTriggers = this.store.listTriggersForWait(liveWait.id);
      const anyActiveLeft = allTriggers.some((t) => t.status === "active");
      const updatedWait = this.store.markWaitWakeup(liveWait.id, {
        nextStatus: anyActiveLeft ? "active" : "triggered",
        isProgress: true,
        lastSummary: cleanSummary,
        at: opts.at,
      });
      if (!updatedWait) return false;

      const summaryObj = this.toSummary(updatedWait);
      const triggerObj = this.toTriggerSummary(updatedTrigger);
      this.deps.onStateChanged?.(updatedWait.channelId, updatedWait.rootTaskId);
      this.deps.onWakeup({
        watch: summaryObj,
        matchedTrigger: triggerObj,
        // When no active triggers remain (progress-only wait reached its cap), report "matched" so prompt doesn't say wait is still active
        triggerReason: anyActiveLeft ? "progress" : "matched",
        triggerSequence: updatedWait.progressWakeupCount,
        summary: cleanSummary,
        ...(opts.evidence ? { evidence: opts.evidence } : {}),
        ...(opts.payload ? { payload: opts.payload } : {}),
        triggeredAt: opts.at,
      });
      return true;
    }

    // Check if this wait has active prerequisite triggers that must also finish before settling
    const preTriggers = this.store.listTriggersForWait(liveWait.id);
    const hasPendingPrerequisites = preTriggers.some(
      (t) => t.id !== liveTrigger.id && t.role === "prerequisite" && t.status === "active",
    );

    // Case B: ConvergenceMode "all", role "prerequisite", or primary/fallback waiting on unsatisfied prerequisites
    if (liveWait.convergenceMode === "all" || liveTrigger.role === "prerequisite" || hasPendingPrerequisites) {
      const updatedTrigger = this.store.markTriggerState(liveTrigger.id, {
        status: "satisfied",
        at: opts.at,
        incrementTriggerCount: true,
        incrementCheckCount: opts.incrementCheckCount,
        consecutiveErrors: 0,
        lastError: null,
        lastSummary: cleanSummary,
        ...(boundedPreview ? { lastOutputPreview: boundedPreview } : {}),
        ...(opts.baselineHash !== undefined ? { baselineHash: opts.baselineHash } : {}),
        nextCheckAt: null,
      });
      if (!updatedTrigger) return false;
      this.triggerRuntime.unsubscribeFile(WAKEUP_FILE_PREFIX, liveTrigger.id);

      const allTriggers = this.store.listTriggersForWait(liveWait.id);
      const isAllSatisfied = liveWait.convergenceMode === "all"
        ? (() => {
            const required = allTriggers.filter(
              (t) => t.role !== "progress" && t.status !== "cancelled" && t.status !== "failed",
            );
            return required.length > 0 && required.every((t) => t.status === "satisfied" || t.status === "triggered");
          })()
        : (() => {
            const prereqs = allTriggers.filter((t) => t.role === "prerequisite" && t.status !== "cancelled" && t.status !== "failed");
            const terminals = allTriggers.filter((t) => (t.role === "primary" || t.role === "fallback") && t.status !== "cancelled" && t.status !== "failed");
            const allPrereqsDone = prereqs.every((t) => t.status === "satisfied" || t.status === "triggered");
            const terminalDone = terminals.length === 0 || terminals.some((t) => t.status === "satisfied" || t.status === "triggered");
            return allPrereqsDone && terminalDone;
          })();

      if (!isAllSatisfied) {
        const required = allTriggers.filter(
          (t) => t.role !== "progress" && t.status !== "cancelled" && t.status !== "failed",
        );
        const satisfiedCount = required.filter((t) => t.status === "satisfied" || t.status === "triggered").length;
        this.store.updateWaitMetadata(liveWait.id, {
          lastSummary: `已满足 ${satisfiedCount}/${required.length} 个触发条件（最新：${liveTrigger.label}），继续等待其余条件`,
          updatedAt: opts.at,
        });
        this.deps.onStateChanged?.(liveWait.channelId, liveWait.rootTaskId);
        return true;
      }

      // All required conditions are satisfied -> settle wait & wake once with aggregated evidence!
      const updatedWait = this.store.markWaitWakeup(liveWait.id, {
        nextStatus: "triggered",
        lastSummary: "前置与触发条件已全部齐备",
        at: opts.at,
      });
      if (!updatedWait) return false;

      this.store.finalizeSatisfiedTriggersOnWait(liveWait.id, opts.at);
      this.store.cancelSiblingTriggersOnWait(liveWait.id, "", "触发条件已全部齐备，自动撤销其余监听", opts.at);
      for (const t of allTriggers) {
        this.triggerRuntime.unsubscribeFile(WAKEUP_FILE_PREFIX, t.id);
      }
      if (updatedWait.cancelGroupOnTrigger && updatedWait.groupId) {
        const siblings = this.store.cancelGroupSiblingWaits(
          updatedWait.groupId,
          updatedWait.id,
          { rootTaskId: updatedWait.rootTaskId, channelId: updatedWait.channelId },
          `同组等待单「${updatedWait.label}」已命中，自动撤销`,
          opts.at,
        );
        for (const s of siblings) {
          for (const t of this.store.listTriggersForWait(s.id)) {
            this.triggerRuntime.unsubscribeFile(WAKEUP_FILE_PREFIX, t.id);
          }
        }
      }

      const satisfiedEntries = allTriggers.filter((t) => t.status === "satisfied" || t.status === "triggered");
      const aggregatedEvidence = satisfiedEntries
        .map((t) => `[${t.label}]: ${t.lastOutputPreview || t.lastSummary || "已满足"}`)
        .join("\n\n");

      const summaryObj = this.toSummary(updatedWait);
      const triggerObj = summaryObj.triggers?.find((t) => t.triggerId === liveTrigger.id) ?? this.toTriggerSummary(updatedTrigger);
      this.deps.onStateChanged?.(updatedWait.channelId, updatedWait.rootTaskId);
      this.deps.onWakeup({
        watch: summaryObj,
        matchedTrigger: triggerObj,
        triggerReason: "matched",
        triggerSequence: updatedWait.wakeupCount,
        summary: `全部 ${satisfiedEntries.length} 路触发条件已齐备（最后完成：${liveTrigger.label}）`,
        evidence: boundText(aggregatedEvidence, MAX_TRIGGER_PREVIEW_CHARS),
        ...(opts.payload ? { payload: opts.payload } : {}),
        triggeredAt: opts.at,
      });
      return true;
    }

    // Case C: Standard terminal trigger (primary / fallback) under "any" or "recurring"
    const nextWaitWakeups = liveWait.wakeupCount + 1;
    const nextTriggerCount = liveTrigger.triggerCount + 1;
    const reachedMaxWakeups = nextWaitWakeups >= liveWait.maxWakeups;
    const triggerDone = reachedMaxWakeups || nextTriggerCount >= liveTrigger.maxTriggers;
    const nextTriggerStatus: WakeupTriggerStatus = triggerDone ? "triggered" : "active";
    const nextCheckAt = !triggerDone && liveTrigger.intervalSec
      ? opts.at + liveTrigger.intervalSec * 1_000
      : null;

    const updatedTrigger = this.store.markTriggerState(liveTrigger.id, {
      status: nextTriggerStatus,
      at: opts.at,
      incrementTriggerCount: true,
      incrementCheckCount: opts.incrementCheckCount,
      consecutiveErrors: 0,
      lastError: null,
      lastSummary: cleanSummary,
      ...(boundedPreview ? { lastOutputPreview: boundedPreview } : {}),
      ...(opts.baselineHash !== undefined ? { baselineHash: opts.baselineHash } : {}),
      nextCheckAt,
    });
    if (!updatedTrigger) return false;
    if (triggerDone) {
      this.triggerRuntime.unsubscribeFile(WAKEUP_FILE_PREFIX, liveTrigger.id);
    }

    // Never leave a wait "active" with 0 active triggers remaining (e.g. recurring wait whose triggers all exhausted)
    const afterTriggers = this.store.listTriggersForWait(liveWait.id);
    const hasRemainingActive = afterTriggers.some((t) => t.status === "active");
    const waitDone = reachedMaxWakeups || !hasRemainingActive;

    const updatedWait = this.store.markWaitWakeup(liveWait.id, {
      nextStatus: waitDone ? "triggered" : "active",
      lastSummary: cleanSummary,
      at: opts.at,
    });
    if (!updatedWait) return false;

    if (waitDone) {
      this.store.finalizeSatisfiedTriggersOnWait(liveWait.id, opts.at);
      this.store.cancelSiblingTriggersOnWait(
        liveWait.id,
        liveTrigger.id,
        `同单触发通道「${liveTrigger.label}」已命中，自动撤销`,
        opts.at,
      );
      for (const t of afterTriggers) {
        if (t.id !== liveTrigger.id) this.triggerRuntime.unsubscribeFile(WAKEUP_FILE_PREFIX, t.id);
      }

      if (updatedWait.cancelGroupOnTrigger && updatedWait.groupId) {
        const siblings = this.store.cancelGroupSiblingWaits(
          updatedWait.groupId,
          updatedWait.id,
          { rootTaskId: updatedWait.rootTaskId, channelId: updatedWait.channelId },
          `同组等待单「${updatedWait.label}」已命中，自动撤销`,
          opts.at,
        );
        for (const s of siblings) {
          for (const t of this.store.listTriggersForWait(s.id)) {
            this.triggerRuntime.unsubscribeFile(WAKEUP_FILE_PREFIX, t.id);
          }
        }
      }
    }

    const summaryObj = this.toSummary(updatedWait);
    const triggerObj = this.toTriggerSummary(updatedTrigger);
    this.deps.onStateChanged?.(updatedWait.channelId, updatedWait.rootTaskId);
    this.deps.onWakeup({
      watch: summaryObj,
      matchedTrigger: triggerObj,
      triggerReason: "matched",
      triggerSequence: updatedWait.wakeupCount,
      summary: cleanSummary,
      ...(opts.evidence ? { evidence: opts.evidence } : {}),
      ...(opts.payload ? { payload: opts.payload } : {}),
      triggeredAt: opts.at,
    });
    return true;
  }
}
