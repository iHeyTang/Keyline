import type {
  ActiveAsyncCommandSummary,
  ActiveAsyncSubagentSummary,
  ActiveWakeupWatchSummary,
  BackgroundTask,
  MatterExecutionPlan,
  MatterRunSummary,
  MatterSummary,
  MatterTimelineItem,
} from "../../packages/agent/protocol.ts";
import {
  formatCompactTokens,
  formatElapsedDuration,
  resolveUsageBreakdown,
} from "../../packages/agent/execution-trace.ts";
import {
  parseSubagentProgressPayload,
  type SubagentProgressPayload,
} from "../../packages/agent/subagent-protocol.ts";
import { getIntlLocale, tr } from "./i18n.ts";
import { resolveFollowupTimelineStatus } from "./matter-queue-dock.ts";
import {
  resolveMatterRootTurnAgentId,
  type MatterThreadEntry,
} from "./matter-thread-order.ts";
import {
  hasSubsequentConversationAfter,
  type MatterTimelinePresentation,
  type SystemNoticeTone,
} from "./matter-thread-presentation.ts";

export type AutonomousTriggerKind =
  | "async_command_completed"
  | "async_subagent_completed"
  | "async_wakeup_triggered"
  | "auto_resume_dependency"
  | "auto_resume_schedule"
  | "signal_flow_wake"
  | "silent_continuity_advance"
  | "engine_handoff"
  | "engine_return";

export interface AutonomousSubagentNodeMeta {
  jobId?: string;
  providerId: string;
  providerName: string;
  providerPreset?: string;
  model?: string;
  title: string;
  status: "completed" | "failed" | "timed_out";
  startedAt?: number;
  finishedAt?: number;
  durationMs: number;
  stepCount: number;
  detached?: boolean;
  readOnly?: boolean;
  outputPath?: string;
  payload?: SubagentProgressPayload;
}

export function isEngineRelayTriggerKind(kind: AutonomousTriggerKind): boolean {
  return kind === "engine_handoff" || kind === "engine_return";
}

export interface AutonomousRoundRelayMeta {
  intent?: "collaborate" | "review" | "revision" | "report_back";
  contextMode?: "clean" | "continue";
  fromProviderId?: string;
  toProviderId?: string;
  toModel?: string;
  returnToProviderId?: string;
  autoReturn?: boolean;
  isReview?: boolean;
  isIndependentReview?: boolean;
}

export type AutonomousWorkPhase =
  | "running"
  | "waiting"
  | "incomplete"
  | "delivered";

export type SystemNoticeItem = Extract<MatterTimelinePresentation, { kind: "system_notice" }>;

export interface AutonomousRoundTrigger {
  entryId: string;
  item: MatterTimelineItem;
  kind: AutonomousTriggerKind;
  shortLabel: string;
  fullLabel: string;
  tone: SystemNoticeTone;
  detail?: string;
  /** Concise single-line command preview or watch config summary when available. */
  commandPreview?: string;
  /** Human-readable command/watch label when available. */
  label?: string;
  /** Structured metadata when this trigger represents an independent async/detached subagent node. */
  subagent?: AutonomousSubagentNodeMeta;
  at: number;
  followupTaskId?: string;
  asyncSourceTaskId?: string;
}

export type AutonomousRoundEntry = Exclude<MatterThreadEntry, { kind: "run_segment" }>;

export interface AutonomousWorkRound {
  roundNumber: number;
  entry: AutonomousRoundEntry;
  entryIndex: number;
  taskId: string;
  agentId: string;
  status: BackgroundTask["status"];
  body: string;
  previewText: string;
  startedAt: number;
  at: number;
  artifactIds: string[];
  runSummary?: MatterRunSummary;
  durationMs: number;
  tokens: number;
  costUsd: number;
  error?: string;
  /** The autonomous wake trigger that started this round (present on rounds >= 2). */
  wokenBy?: AutonomousRoundTrigger;
  /** The autonomous wake trigger produced by waiting after this round (e.g. background command result). */
  outcomeTrigger?: AutonomousRoundTrigger;
  /** Quiet runtime continuity notices (e.g. restart/failover) absorbed right before this round. */
  continuityNotices: SystemNoticeItem[];
  /** Resolved runtime provider ID for this round when recorded on run summary or relay metadata. */
  runtimeProviderId?: string;
  /** Resolved runtime model ID for this round when recorded on run summary or relay metadata. */
  runtimeModel?: string;
  /** Cross-engine or clean-context relay metadata when this round is a handed-off / review step. */
  relay?: AutonomousRoundRelayMeta;
}

export interface MatterAutonomousWorkGroup {
  /** Stable key anchored to the tail round's taskId so upward history prepends never remount the group. */
  id: string;
  /** Tail round taskId (stable across upward pagination). */
  tailTaskId: string;
  /** Visible entry ID in `threadModel.entries` that anchors this group's tail round. */
  anchorEntryId: string;
  anchorEntryIndex: number;
  agentId: string;
  phase: AutonomousWorkPhase;
  rounds: AutonomousWorkRound[];
  /** True when the chain spans an engine/model handoff, clean-context relay, or multiple runtimes. */
  hasEngineSwitch: boolean;
  /** Entry IDs of absorbed wake triggers and continuity notices (always omitted as standalone rows). */
  foldedTriggerEntryIds: Set<string>;
  /** All entry IDs absorbed when the group is collapsed (prior rounds + wake triggers + continuity notices). */
  foldedEntryIds: Set<string>;
  /** All taskIds belonging to rounds in this chain (head through tail). */
  taskIds: string[];
  activeCommands: ActiveAsyncCommandSummary[];
  activeSubagents: ActiveAsyncSubagentSummary[];
  activeWatches: ActiveWakeupWatchSummary[];
  /** Unified execution plan (persisted across rounds or recovered from latest round trace digest). */
  executionPlan?: MatterExecutionPlan;
  totalDurationMs: number;
  totalTokens: number;
  totalCostUsd: number;
  resumeCount: number;
  startedAt: number;
  updatedAt: number;
  /** True when the tail round is actively streaming non-async final reply prose. */
  tailStreamingFinal: boolean;
}

export interface AutonomousRoundPlacement {
  group: MatterAutonomousWorkGroup;
  round: AutonomousWorkRound;
  index: number;
  role: "head" | "middle" | "tail" | "single";
}

export interface MatterAutonomousWorkModel {
  groups: MatterAutonomousWorkGroup[];
  groupByAnchorEntryId: Map<string, MatterAutonomousWorkGroup>;
  /** Map every round entry ID (head, middle, and tail) to its placement within its group. */
  roundByEntryId: Map<string, AutonomousRoundPlacement>;
  /** Entry IDs of absorbed wake triggers and continuity notices (always hidden from standalone rows). */
  foldedTriggerEntryIds: Set<string>;
  /** Entry IDs hidden when chains are collapsed (prior rounds + absorbed triggers/notices). */
  foldedEntryIds: Set<string>;
  groupByTaskId: Map<string, MatterAutonomousWorkGroup>;
}

const ASYNC_COMMAND_LEGACY_RE = /^【Keyline 异步后台命令完成通知】/;
const ASYNC_SUBAGENT_LEGACY_RE = /^【Keyline 跨引擎异步子代理完成通知】/;
const ASYNC_WAKEUP_LEGACY_RE = /^【Keyline 长周期异步唤醒通知】/;
const AUTO_RESUME_DEP_LEGACY_RE = /^前置等待的任务「/;
const AUTO_RESUME_SCHEDULE_LEGACY_RE = /^已到约定时间(?:（备注：(.+?)）)?[，,]/;
const ASYNC_WAIT_TOOL_RE = /(?:^|__|_)async_command_start$|(?:^|__|_)wakeup_watch_create$/i;
const ASYNC_DURATION_RE = /耗时\s*([0-9]+(?:\.[0-9]+)?\s*(?:ms|s|m|h|秒|分钟?|小时)(?:\s*[0-9]+(?:\.[0-9]+)?\s*(?:s|秒))?)/i;
const ASYNC_EXIT_CODE_RE = /退出码\s*(-?\d+)/;
const ASYNC_BODY_LABEL_RE = /(?:^|\n)-\s*任务标签[：:]\s*([^\n（(]+)/;
const ASYNC_TRIGGER_LABEL_RE = /^后台命令(?:已完成|执行失败|超时终止|结果待核实)[（(]([^，,）)]+)/;
const ASYNC_BODY_COMMAND_RE = /(?:^|\n)-\s*执行命令[：:]\s*`([^`\n]+)`/;
const WAKEUP_BODY_LABEL_RE = /(?:^|\n)-\s*监听名称[：:]\s*([^\n（(]+)/;
const WAKEUP_TRIGGER_LABEL_RE = /^异步监听[^（(]*[（(]([^，,）)]+)/;

const GENERIC_ASYNC_LABELS = new Set([
  "后台命令",
  "background command",
  "shell",
  "bash",
  "异步监听",
]);

function extractTriggerEntityLabel(
  ev: MatterTimelineItem,
  kind: AutonomousTriggerKind,
  fullLabel: string,
): string | undefined {
  const meta = ev.metadata;
  const body = ev.body ?? "";
  let candidate: string | undefined;
  if (kind === "async_command_completed") {
    candidate = asTrimmedString(meta?.asyncCommandLabel)
      ?? body.match(ASYNC_BODY_LABEL_RE)?.[1]?.trim()
      ?? fullLabel.match(ASYNC_TRIGGER_LABEL_RE)?.[1]?.trim();
  } else if (kind === "async_subagent_completed") {
    candidate = asTrimmedString(meta?.asyncSubagentTitle)
      ?? asTrimmedString(meta?.asyncSubagentProviderName);
  } else if (kind === "async_wakeup_triggered") {
    candidate = asTrimmedString(meta?.wakeupWatchLabel)
      ?? body.match(WAKEUP_BODY_LABEL_RE)?.[1]?.trim()
      ?? fullLabel.match(WAKEUP_TRIGGER_LABEL_RE)?.[1]?.trim();
  }
  if (!candidate) return undefined;
  const clean = candidate.replace(/\s+/g, " ").trim();
  if (!clean || GENERIC_ASYNC_LABELS.has(clean.toLowerCase())) return undefined;
  return clean;
}

function extractTriggerCommandPreview(
  ev: MatterTimelineItem,
  kind: AutonomousTriggerKind,
): string | undefined {
  const meta = ev.metadata;
  const body = ev.body ?? "";
  if (kind === "async_command_completed") {
    const raw = asTrimmedString(meta?.asyncCommandCommand)
      ?? body.match(ASYNC_BODY_COMMAND_RE)?.[1]?.trim();
    return raw ? truncateText(raw.replace(/\s+/g, " ").trim(), 180) : undefined;
  }
  if (kind === "async_wakeup_triggered") {
    const cfg = asTrimmedString(meta?.wakeupWatchConfigSummary);
    return cfg ? truncateText(cfg.replace(/\s+/g, " ").trim(), 160) : undefined;
  }
  return undefined;
}

function asTrimmedString(val: unknown): string | undefined {
  return typeof val === "string" && val.trim() ? val.trim() : undefined;
}

function asNumber(val: unknown): number | undefined {
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function truncateText(text: string, maxLen: number): string {
  const clean = text.trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

/**
 * Returns the autonomous resume trigger kind if a timeline item is a system-generated
 * self-continuation trigger (background command completion, async wakeup watch hit,
 * dependency/schedule auto-resume, signal flow wake, silent continuity advance, or a
 * same-partner cross-engine / fresh-context handoff or auto-return relay).
 */
export function detectAutonomousTriggerKind(ev: MatterTimelineItem): AutonomousTriggerKind | null {
  if (
    ev.kind === "mail"
    && (ev.subKind === "handoff" || ev.subKind === "review_request")
    && ev.metadata?.matterRelay === true
    && (!ev.fromAgentId || !ev.toAgentId || ev.fromAgentId === ev.toAgentId)
  ) {
    const relayIntent = asTrimmedString(ev.metadata?.relayIntent);
    const isReturn = ev.metadata?.autoReturn === true || relayIntent === "report_back";
    return isReturn ? "engine_return" : "engine_handoff";
  }
  if (ev.kind !== "mail" || ev.subKind !== "boss_instruction") return null;
  if (ev.metadata?.approvalId) return null;
  const triggerKind = asTrimmedString(ev.metadata?.triggerKind);
  if (triggerKind === "silent_continuity_advance" || ev.metadata?.silentContinuity === true) {
    return "silent_continuity_advance";
  }
  if (
    triggerKind === "async_command_completed"
    || triggerKind === "async_subagent_completed"
    || triggerKind === "async_wakeup_triggered"
    || triggerKind === "auto_resume_dependency"
    || triggerKind === "auto_resume_schedule"
    || triggerKind === "signal_flow_wake"
  ) {
    return triggerKind;
  }
  if (triggerKind) return null;
  const body = (ev.body || ev.title || "").trim();
  if (!body) return null;
  if (ASYNC_COMMAND_LEGACY_RE.test(body)) return "async_command_completed";
  if (ASYNC_SUBAGENT_LEGACY_RE.test(body)) return "async_subagent_completed";
  if (ASYNC_WAKEUP_LEGACY_RE.test(body)) return "async_wakeup_triggered";
  if (AUTO_RESUME_DEP_LEGACY_RE.test(body)) return "auto_resume_dependency";
  if (AUTO_RESUME_SCHEDULE_LEGACY_RE.test(body)) return "auto_resume_schedule";
  return null;
}

/**
 * Quiet runtime continuity status events (app restart resume, runtime failover) that can
 * happen mid-chain without breaking an autonomous continuation chain.
 */
export function isQuietChainContinuityNotice(ev: MatterTimelineItem): boolean {
  if (ev.kind !== "mail" || ev.subKind !== "status") return false;
  if (
    ev.metadata?.systemNotice === "planned_restart_resumed"
    || ev.metadata?.systemNotice === "abnormal_exit_resumed"
    || Boolean(ev.metadata?.failoverStage)
  ) {
    return true;
  }
  return ev.title.startsWith("引擎自动接力：");
}

export function hasAsyncWaitToolCall(run?: MatterRunSummary): boolean {
  if (!run?.tools?.length) return false;
  return run.tools.some((tool) => tool.status !== "failed" && ASYNC_WAIT_TOOL_RE.test(tool.name));
}

export function hasRunningToolCall(run?: MatterRunSummary): boolean {
  if (!run?.tools?.length) return false;
  return run.tools.some((tool) => tool.status === "running");
}

/**
 * Strips heavy markdown, code fences, and A2UI blocks into a clean single-paragraph
 * progress excerpt suitable for 1-2 line clamped display in compact recent-round rails.
 */
export function formatAutonomousRoundPreview(raw: string, maxChars = 220): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";

  // Drop fenced A2UI cards completely; replace other fenced blocks with a brief hint.
  const withoutFences = trimmed
    .replace(/```a2ui[\s\S]*?(?:```|$)/gi, " ")
    .replace(/```[^\n]*\n[\s\S]*?(?:```|$)/g, " ");

  const lines: string[] = [];
  for (const rawLine of withoutFences.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    if (/^[-*_]{3,}$/.test(line)) continue;
    line = line
      .replace(/^#{1,6}\s+/, "")
      .replace(/^>\s?/, "")
      .replace(/^(?:[-*+•]|\d+[.)])\s+/, "")
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/__([^_]+)__/g, "$1")
      .replace(/(^|[^*])\*([^*]+)\*(?!\*)/g, "$1$2")
      .replace(/\s+/g, " ")
      .trim();
    if (line) lines.push(line);
    if (lines.length >= 3) break;
  }

  const joined = lines.join(" · ").replace(/\s+/g, " ").trim();
  return truncateText(joined, maxChars);
}

export function formatAutonomousTriggerShortLabel(
  ev: MatterTimelineItem,
  kind: AutonomousTriggerKind,
  fullLabel: string,
): string {
  const meta = ev.metadata;
  const rawText = `${fullLabel} ${ev.body ?? ""}`;
  const entityLabel = extractTriggerEntityLabel(ev, kind, fullLabel);
  const shortEntity = entityLabel ? truncateText(entityLabel, 24) : undefined;

  if (kind === "async_subagent_completed") {
    const providerName = asTrimmedString(meta?.asyncSubagentProviderName) || tr("子代理", "Sub-agent");
    const subStatus = asTrimmedString(meta?.asyncSubagentStatus)
      || (/超时终止|执行超时/.test(rawText) ? "timed_out" : /执行失败/.test(rawText) ? "failed" : "completed");
    const durMs = asNumber(meta?.asyncSubagentDurationMs);
    const dur = durMs !== undefined && durMs >= 1_000
      ? formatElapsedDuration(Math.round(durMs / 1_000), tr)
      : (rawText.match(ASYNC_DURATION_RE)?.[1]?.replace(/\s+/g, "") ?? "");
    const titlePart = shortEntity && shortEntity !== providerName ? shortEntity : undefined;
    if (subStatus === "timed_out") {
      return titlePart
        ? tr("{engine} · {title} · 超时", "{engine} · {title} · timed out", { engine: providerName, title: titlePart })
        : tr("{engine} 子代理超时", "{engine} timed out", { engine: providerName });
    }
    if (subStatus === "failed") {
      return titlePart
        ? tr("{engine} · {title} · 失败", "{engine} · {title} · failed", { engine: providerName, title: titlePart })
        : tr("{engine} 子代理失败", "{engine} failed", { engine: providerName });
    }
    if (titlePart) {
      return dur ? `${providerName} · ${titlePart} · ${dur}` : `${providerName} · ${titlePart}`;
    }
    return dur
      ? tr("{engine} 子代理 · {dur}", "{engine} · {dur}", { engine: providerName, dur })
      : tr("{engine} 子代理完成", "{engine} done", { engine: providerName });
  }

  if (kind === "async_command_completed") {
    const cmdStatus = asTrimmedString(meta?.asyncCommandStatus)
      || (/超时终止/.test(rawText) ? "timed_out" : /执行失败/.test(rawText) ? "failed" : "completed");
    const durMatch = rawText.match(ASYNC_DURATION_RE);
    const dur = durMatch?.[1]?.replace(/\s+/g, "") ?? "";

    if (cmdStatus === "timed_out") {
      return shortEntity
        ? tr("{label} · 超时", "{label} · timed out", { label: shortEntity })
        : tr("后台命令超时", "Cmd timed out");
    }
    if (cmdStatus === "failed") {
      const code = typeof meta?.asyncCommandExitCode === "number" && Number.isFinite(meta.asyncCommandExitCode)
        ? meta.asyncCommandExitCode
        : (() => {
            const m = rawText.match(ASYNC_EXIT_CODE_RE);
            return m ? Number(m[1]) : undefined;
          })();
      if (shortEntity) {
        return code !== undefined
          ? tr("{label} · 退出码 {code}", "{label} · exit {code}", { label: shortEntity, code })
          : tr("{label} · 失败", "{label} · failed", { label: shortEntity });
      }
      return code !== undefined
        ? tr("命令失败 · 退出码 {code}", "Cmd failed · exit {code}", { code })
        : tr("后台命令失败", "Cmd failed");
    }
    if (shortEntity) {
      return dur
        ? `${shortEntity} · ${dur}`
        : shortEntity;
    }
    return dur
      ? tr("后台命令 · {dur}", "Bg cmd · {dur}", { dur })
      : tr("后台命令完成", "Bg cmd done");
  }

  if (kind === "async_wakeup_triggered") {
    const reason = asTrimmedString(meta?.wakeupTriggerReason)
      || (/超时唤醒/.test(rawText) ? "timeout" : /探测异常/.test(rawText) ? "error_threshold" : undefined);
    if (reason === "timeout") {
      return shortEntity
        ? tr("监听超时 · {label}", "Watch timed out · {label}", { label: shortEntity })
        : tr("监听超时", "Watch timed out");
    }
    if (reason === "error_threshold") {
      return shortEntity
        ? tr("监听异常 · {label}", "Watch failed · {label}", { label: shortEntity })
        : tr("监听异常", "Watch failed");
    }
    return shortEntity
      ? tr("监听命中 · {label}", "Watch · {label}", { label: shortEntity })
      : tr("异步监听命中", "Watch triggered");
  }

  if (kind === "auto_resume_dependency") {
    return tr("前置任务完成", "Prerequisite ready");
  }

  if (kind === "auto_resume_schedule") {
    return tr("定时到期续跑", "Schedule due");
  }

  if (kind === "silent_continuity_advance") {
    const nextStepLabel = asTrimmedString(meta?.nextStepLabel);
    return nextStepLabel
      ? tr("自动衔接 · {step}", "Auto-continue · {step}", { step: truncateText(nextStepLabel, 18) })
      : tr("自动衔接", "Auto-continued");
  }

  if (kind === "engine_return") {
    return tr("继续推进", "Continuing");
  }

  if (kind === "engine_handoff") {
    const relayIntent = asTrimmedString(meta?.relayIntent);
    const isReview = ev.subKind === "review_request"
      || relayIntent === "review"
      || meta?.independentReview === true;
    if (isReview) {
      return tr("检查成果", "Checking work");
    }
    if (relayIntent === "revision") {
      return tr("修订调整", "Revising");
    }
    return tr("继续处理", "Continuing");
  }

  return tr("订阅信号触发", "Signal wake");
}

function resolveRoundDurationMs(run: MatterRunSummary | undefined, nowMs: number): number {
  if (!run) return 0;
  if (run.status === "running") {
    return Math.max(0, nowMs - run.startedAt);
  }
  if (typeof run.durationMs === "number" && Number.isFinite(run.durationMs) && run.durationMs > 0) {
    return run.durationMs;
  }
  const end = run.finishedAt ?? run.updatedAt;
  return Math.max(0, end - run.startedAt);
}

function resolveRoundTokens(run: MatterRunSummary | undefined): number {
  if (!run?.usage) return 0;
  return resolveUsageBreakdown(
    run.usage,
    run.runtimeProviderId ?? ((run.runtimeKind as string | undefined) === "builtin_api" ? "keyline" : undefined),
  ).effectiveTotalTokens;
}

function resolveRoundCostUsd(run: MatterRunSummary | undefined): number {
  const cost = run?.usage?.costUsd;
  return typeof cost === "number" && Number.isFinite(cost) && cost > 0 ? cost : 0;
}

interface LeadTurnDescriptor {
  entry: AutonomousRoundEntry;
  entryIndex: number;
  taskId: string;
  agentId: string;
  status: BackgroundTask["status"];
  body: string;
  startedAt: number;
  at: number;
  artifactIds: string[];
  runSummary?: MatterRunSummary;
  error?: string;
  runtimeProviderId?: string;
  runtimeModel?: string;
  relay?: AutonomousRoundRelayMeta;
  /** True for `subtask_event` rounds (only join an existing chain via a matching relay trigger). */
  isSubtaskRelayCandidate?: boolean;
}

function extractRelayMetaFromRecord(
  meta: Record<string, unknown> | undefined,
  opts?: { isReview?: boolean; sessionMode?: MatterRunSummary["sessionMode"] },
): AutonomousRoundRelayMeta | undefined {
  if (!meta && !opts?.isReview && opts?.sessionMode !== "clean") return undefined;
  const rawIntent = asTrimmedString(meta?.relayIntent);
  const intent = (
    rawIntent === "collaborate"
    || rawIntent === "review"
    || rawIntent === "revision"
    || rawIntent === "report_back"
  ) ? rawIntent : undefined;
  const rawContext = meta?.contextMode === "clean" || meta?.contextMode === "continue"
    ? meta.contextMode
    : (meta?.freshContext === true || opts?.sessionMode === "clean" ? "clean" : undefined);
  const fromProviderId = asTrimmedString(meta?.relayFromProviderId);
  const toProviderId = asTrimmedString(meta?.relayToProviderId) ?? asTrimmedString(meta?.reviewerProviderId);
  const toModel = asTrimmedString(meta?.relayToModel);
  const returnToProviderId = asTrimmedString(meta?.returnToProviderId);
  const autoReturn = meta?.autoReturn === true ? true : undefined;
  const isIndependentReview = meta?.independentReview === true ? true : undefined;
  const isReview = (opts?.isReview || intent === "review" || isIndependentReview) ? true : undefined;
  if (
    !intent
    && !rawContext
    && !fromProviderId
    && !toProviderId
    && !toModel
    && !returnToProviderId
    && !autoReturn
    && !isReview
  ) {
    return undefined;
  }
  return {
    ...(intent ? { intent } : {}),
    ...(rawContext ? { contextMode: rawContext } : {}),
    ...(fromProviderId ? { fromProviderId } : {}),
    ...(toProviderId ? { toProviderId } : {}),
    ...(toModel ? { toModel } : {}),
    ...(returnToProviderId ? { returnToProviderId } : {}),
    ...(autoReturn ? { autoReturn: true } : {}),
    ...(isReview ? { isReview: true } : {}),
    ...(isIndependentReview ? { isIndependentReview: true } : {}),
  };
}

function mergeRelayMeta(
  base: AutonomousRoundRelayMeta | undefined,
  fromTrigger: AutonomousRoundRelayMeta | undefined,
): AutonomousRoundRelayMeta | undefined {
  if (!base && !fromTrigger) return undefined;
  return {
    ...(fromTrigger ?? {}),
    ...(base ?? {}),
    ...(base?.contextMode || fromTrigger?.contextMode
      ? { contextMode: base?.contextMode ?? fromTrigger?.contextMode }
      : {}),
    ...(base?.isReview || fromTrigger?.isReview ? { isReview: true } : {}),
    ...(base?.isIndependentReview || fromTrigger?.isIndependentReview ? { isIndependentReview: true } : {}),
    ...(base?.autoReturn || fromTrigger?.autoReturn ? { autoReturn: true } : {}),
  };
}

function extractLeadTurnDescriptor(params: {
  entry: MatterThreadEntry;
  entryIndex: number;
  matter: MatterSummary;
  runsByTask: Record<string, MatterRunSummary>;
  rootRunSummary?: MatterRunSummary;
  presentations: ReadonlyMap<string, MatterTimelinePresentation>;
  supersededFollowupTaskIds?: ReadonlySet<string>;
}): LeadTurnDescriptor | null {
  const { entry, entryIndex, matter, runsByTask, rootRunSummary, presentations, supersededFollowupTaskIds } = params;
  if (entry.kind === "root_report" || entry.kind === "root_terminal" || entry.kind === "root_interim") {
    const runSummary = runsByTask[matter.task.id] ?? rootRunSummary;
    const body = entry.kind === "root_report" ? (matter.task.result?.text?.trim() ?? "") : "";
    const artifactIds = entry.kind === "root_report"
      ? (matter.task.result?.artifacts ?? []).map((a) => a.id)
      : [];
    const runtimeProviderId = runSummary?.runtimeProviderId ?? matter.task.runtimeProviderId ?? undefined;
    const runtimeModel = runSummary?.runtimeModel ?? matter.task.runtimeModel ?? undefined;
    return {
      entry,
      entryIndex,
      taskId: matter.task.id,
      agentId: resolveMatterRootTurnAgentId(matter, runSummary),
      status: matter.task.status,
      body,
      startedAt: runSummary?.startedAt ?? matter.task.createdAt,
      at: entry.at,
      artifactIds,
      runSummary,
      error: matter.task.error ?? runSummary?.error,
      ...(runtimeProviderId ? { runtimeProviderId } : {}),
      ...(runtimeModel ? { runtimeModel } : {}),
    };
  }
  if (entry.kind === "timeline" && entry.item.kind === "followup" && entry.item.taskId) {
    const pres = presentations.get(entry.item.id);
    if (pres && pres.kind !== "followup" && !supersededFollowupTaskIds?.has(entry.item.taskId)) return null;
    const ev = entry.item;
    const taskId = ev.taskId!;
    const runSummary = runsByTask[taskId];
    const displayAt = asNumber(ev.metadata?.displayAt) ?? ev.at;
    const startedAt = runSummary?.startedAt ?? asNumber(ev.metadata?.createdAt) ?? displayAt;
    const runtimeProviderId = runSummary?.runtimeProviderId ?? asTrimmedString(ev.metadata?.relayToProviderId);
    const runtimeModel = runSummary?.runtimeModel ?? asTrimmedString(ev.metadata?.relayToModel);
    const relay = extractRelayMetaFromRecord(ev.metadata, { sessionMode: runSummary?.sessionMode });
    return {
      entry,
      entryIndex,
      taskId,
      agentId: ev.fromAgentId ?? runSummary?.agentId ?? matter.ownerAgentId,
      status: resolveFollowupTimelineStatus(ev),
      body: (ev.body ?? "").trim(),
      startedAt,
      at: displayAt,
      artifactIds: ev.artifactIds ? [...ev.artifactIds] : [],
      runSummary,
      error: asTrimmedString(ev.metadata?.error) ?? runSummary?.error,
      ...(runtimeProviderId ? { runtimeProviderId } : {}),
      ...(runtimeModel ? { runtimeModel } : {}),
      ...(relay ? { relay } : {}),
    };
  }
  if (entry.kind === "timeline" && entry.item.kind === "subtask_event" && entry.item.taskId) {
    const pres = presentations.get(entry.item.id);
    if (pres && pres.kind !== "agent_message") return null;
    const ev = entry.item;
    const taskId = ev.taskId!;
    const runSummary = runsByTask[taskId];
    const displayAt = asNumber(ev.metadata?.displayAt) ?? ev.at;
    const startedAt = runSummary?.startedAt ?? asNumber(ev.metadata?.createdAt) ?? displayAt;
    const rawStatus = asTrimmedString(ev.metadata?.status)
      ?? (ev.subKind.startsWith("review_") ? ev.subKind.slice("review_".length) : ev.subKind);
    const status: BackgroundTask["status"] = (
      rawStatus === "queued"
      || rawStatus === "running"
      || rawStatus === "completed"
      || rawStatus === "failed"
      || rawStatus === "stopped"
      || rawStatus === "interrupted"
    ) ? rawStatus : "completed";
    const isReview = ev.metadata?.taskKind === "review" || ev.subKind.startsWith("review_");
    const runtimeProviderId = runSummary?.runtimeProviderId ?? asTrimmedString(ev.metadata?.relayToProviderId);
    const runtimeModel = runSummary?.runtimeModel ?? asTrimmedString(ev.metadata?.relayToModel);
    const relay = extractRelayMetaFromRecord(ev.metadata, { isReview, sessionMode: runSummary?.sessionMode });
    return {
      entry,
      entryIndex,
      taskId,
      agentId: ev.fromAgentId ?? runSummary?.agentId ?? matter.ownerAgentId,
      status,
      body: (ev.body ?? "").trim(),
      startedAt,
      at: displayAt,
      artifactIds: ev.artifactIds ? [...ev.artifactIds] : [],
      runSummary,
      error: asTrimmedString(ev.metadata?.error) ?? runSummary?.error,
      ...(runtimeProviderId ? { runtimeProviderId } : {}),
      ...(runtimeModel ? { runtimeModel } : {}),
      ...(relay ? { relay } : {}),
      isSubtaskRelayCandidate: true,
    };
  }
  return null;
}

interface PendingTriggerRecord {
  trigger: AutonomousRoundTrigger;
}

interface PendingContinuityRecord {
  entryId: string;
  notice: SystemNoticeItem;
}

interface CandidateChain {
  agentId: string;
  rounds: AutonomousWorkRound[];
  absorbedEntryIds: Set<string>;
}

/**
 * Groups consecutive autonomous self-continuation rounds by the same partner (root/trigger turn
 * plus subsequent auto-resumed followups from background commands, wakeup watches, dependency/
 * schedule auto-resumes, or signal-flow wakes) into a single lightweight work unit.
 *
 * - Normal single-turn conversations (without active background commands) are untouched.
 * - Any human turn (user bubble, plan review, decision card, manual resume, runtime switch)
 *   or collaborator/review turn cleanly breaks the chain.
 */
/**
 * Resolve the persisted ExecutionPlan strictly belonging to a specific turn chain (or single task).
 * Prefers `executionPlansByChain` keyed by `chainStartTaskId`, falling back to legacy single-slot
 * `fallbackMatterPlan` only when it explicitly matches one of `taskIds`. Never bleeds plans across
 * distinct user-initiated chains.
 */
export function resolveExecutionPlanForTaskIds(params: {
  taskIds: Iterable<string>;
  executionPlansByChain?: Readonly<Record<string, MatterExecutionPlan>>;
  fallbackMatterPlan?: MatterExecutionPlan;
}): MatterExecutionPlan | undefined {
  const idSet = new Set<string>();
  for (const id of params.taskIds) {
    if (id) idSet.add(id);
  }
  if (idSet.size === 0) return undefined;

  const matchesSet = (plan?: MatterExecutionPlan): boolean => Boolean(
    plan?.steps?.length
    && (
      (plan.chainStartTaskId && idSet.has(plan.chainStartTaskId))
      || (plan.updatedByTaskId && idSet.has(plan.updatedByTaskId))
      || Boolean(plan.taskIds?.some((tid) => idSet.has(tid)))
    ),
  );

  let best: MatterExecutionPlan | undefined;
  const consider = (plan?: MatterExecutionPlan) => {
    if (!plan || !matchesSet(plan)) return;
    if (
      !best
      || plan.updatedAt > best.updatedAt
      || (plan.updatedAt === best.updatedAt && plan.revision > best.revision)
    ) {
      best = plan;
    }
  };

  if (params.executionPlansByChain) {
    for (const id of idSet) {
      const direct = params.executionPlansByChain[id];
      if (direct?.steps?.length) consider(direct);
    }
    if (!best) {
      for (const plan of Object.values(params.executionPlansByChain)) {
        consider(plan);
      }
    }
  }
  if (!best) {
    consider(params.fallbackMatterPlan);
  }
  return best;
}

export function buildMatterAutonomousWorkModel(params: {
  matter: MatterSummary;
  entries: readonly MatterThreadEntry[];
  presentations: ReadonlyMap<string, MatterTimelinePresentation>;
  runsByTask: Record<string, MatterRunSummary>;
  rootRunSummary?: MatterRunSummary;
  executionPlansByChain?: Readonly<Record<string, MatterExecutionPlan>>;
  activeAsyncCommands?: readonly ActiveAsyncCommandSummary[];
  activeAsyncSubagents?: readonly ActiveAsyncSubagentSummary[];
  activeWakeupWatches?: readonly ActiveWakeupWatchSummary[];
  nowMs?: number;
}): MatterAutonomousWorkModel {
  const {
    matter,
    entries,
    presentations,
    runsByTask,
    rootRunSummary,
    executionPlansByChain,
    activeAsyncCommands = [],
    activeAsyncSubagents = [],
    activeWakeupWatches = [],
    nowMs = Date.now(),
  } = params;

  const groups: MatterAutonomousWorkGroup[] = [];
  const groupByAnchorEntryId = new Map<string, MatterAutonomousWorkGroup>();
  const roundByEntryId = new Map<string, AutonomousRoundPlacement>();
  const foldedTriggerEntryIds = new Set<string>();
  const foldedEntryIds = new Set<string>();
  const groupByTaskId = new Map<string, MatterAutonomousWorkGroup>();

  // Intermediate followups superseded by `silent_continuity_advance` are folded into a
  // `system_notice` by `classifyMatterTimelineItem` (with the paired mail marked `hidden`).
  // Track them here so they stay inside the same continuous autonomous work timeline instead
  // of breaking the chain and leaking standalone divider strips.
  const supersededFollowupTaskIds = new Set<string>();
  for (const entry of entries) {
    if (entry.kind !== "timeline") continue;
    if (detectAutonomousTriggerKind(entry.item) !== "silent_continuity_advance") continue;
    const supersededTaskId = asTrimmedString(entry.item.metadata?.supersededTaskId);
    if (supersededTaskId) supersededFollowupTaskIds.add(supersededTaskId);
  }

  let current: CandidateChain | null = null;
  let pendingTriggers: PendingTriggerRecord[] = [];
  let pendingContinuity: PendingContinuityRecord[] = [];
  let leadingTrigger: AutonomousRoundTrigger | null = null;

  const makeRound = (
    desc: LeadTurnDescriptor,
    roundNumber: number,
    wokenBy?: AutonomousRoundTrigger,
    continuityNotices: SystemNoticeItem[] = [],
  ): AutonomousWorkRound => {
    const triggerRelayMeta = wokenBy && isEngineRelayTriggerKind(wokenBy.kind)
      ? extractRelayMetaFromRecord(wokenBy.item.metadata, {
          isReview: wokenBy.item.subKind === "review_request",
        })
      : undefined;
    const relay = mergeRelayMeta(desc.relay, triggerRelayMeta);
    const runtimeProviderId = desc.runtimeProviderId ?? relay?.toProviderId;
    const runtimeModel = desc.runtimeModel ?? relay?.toModel;
    return {
      roundNumber,
      entry: desc.entry,
      entryIndex: desc.entryIndex,
      taskId: desc.taskId,
      agentId: desc.agentId,
      status: desc.status,
      body: desc.body,
      previewText: formatAutonomousRoundPreview(desc.body),
      startedAt: desc.startedAt,
      at: desc.at,
      artifactIds: desc.artifactIds,
      runSummary: desc.runSummary,
      durationMs: resolveRoundDurationMs(desc.runSummary, nowMs),
      tokens: resolveRoundTokens(desc.runSummary),
      costUsd: resolveRoundCostUsd(desc.runSummary),
      ...(desc.error ? { error: desc.error } : {}),
      ...(wokenBy ? { wokenBy } : {}),
      continuityNotices,
      ...(runtimeProviderId ? { runtimeProviderId } : {}),
      ...(runtimeModel ? { runtimeModel } : {}),
      ...(relay ? { relay } : {}),
    };
  };

  const flushChain = () => {
    if (!current) {
      pendingTriggers = [];
      pendingContinuity = [];
      return;
    }

    const chain = current;
    current = null;
    // Unconsumed trailing triggers/continuity notices are NOT absorbed — they remain visible!
    pendingTriggers = [];
    pendingContinuity = [];

    const rounds = chain.rounds;
    if (rounds.length === 0) return;

    const tail = rounds[rounds.length - 1]!;
    const hasSubsequent = hasSubsequentConversationAfter(entries, tail.entryIndex);
    const chainTaskIds = new Set(rounds.map((r) => r.taskId));

    const matchedCommands = !hasSubsequent
      ? activeAsyncCommands.filter((cmd) => (
          cmd.wakeOnComplete !== false
          && (
            (cmd.taskId && chainTaskIds.has(cmd.taskId))
            || (!cmd.taskId && cmd.agentId === chain.agentId)
            || (rounds.length >= 2 && cmd.agentId === chain.agentId)
          )
        ))
      : [];

    const matchedSubagents = !hasSubsequent
      ? activeAsyncSubagents.filter((sub) => (
          sub.wakeOnComplete !== false
          && (
            (sub.taskId && chainTaskIds.has(sub.taskId))
            || (!sub.taskId && sub.agentId === chain.agentId)
            || (rounds.length >= 2 && sub.agentId === chain.agentId)
          )
        ))
      : [];

    const matchedWatches = !hasSubsequent
      ? activeWakeupWatches.filter((watch) => (
          watch.status === "active"
          && (
            (watch.taskId && chainTaskIds.has(watch.taskId))
            || (rounds.length >= 2 && (watch.agentId === chain.agentId || watch.targetAgentId === chain.agentId))
          )
        ))
      : [];

    const tailIsActive = tail.status === "running" || tail.status === "queued";
    const tailIsIncomplete = tail.status === "failed" || tail.status === "interrupted" || tail.status === "stopped";
    const tailWaitingOnAsyncCmd = !tailIsActive && !tailIsIncomplete && matchedCommands.length > 0;
    const tailWaitingOnAsyncSubagent = !tailIsActive && !tailIsIncomplete && matchedSubagents.length > 0;
    const tailWaitingOnWatch = !tailIsActive && !tailIsIncomplete && matchedWatches.length > 0;

    // Single-round turns stay in standard single-turn presentation unless they are actively
    // waiting on a live independent async/detached subagent timeline node.
    if (rounds.length < 2 && !tailWaitingOnAsyncSubagent) {
      return;
    }

    const phase: AutonomousWorkPhase = tailIsActive
      ? "running"
      : (tailWaitingOnAsyncCmd || tailWaitingOnAsyncSubagent || tailWaitingOnWatch)
        ? "waiting"
        : tailIsIncomplete
          ? "incomplete"
          : "delivered";

    const groupFoldedTriggers = new Set<string>(chain.absorbedEntryIds);
    const groupFolded = new Set<string>(chain.absorbedEntryIds);
    for (let i = 0; i < rounds.length - 1; i += 1) {
      groupFolded.add(rounds[i]!.entry.id);
    }

    let totalDurationMs = 0;
    let totalTokens = 0;
    let totalCostUsd = 0;
    let resumeCount = 0;
    for (const r of rounds) {
      totalDurationMs += r.durationMs;
      totalTokens += r.tokens;
      totalCostUsd += r.costUsd;
      if (r.wokenBy) resumeCount += 1;
    }

    const first = rounds[0]!;
    const tailStreamingFinal = phase === "running"
      && Boolean(tail.body)
      && !hasAsyncWaitToolCall(tail.runSummary)
      && !hasRunningToolCall(tail.runSummary);

    // Resolve the unified ExecutionPlan strictly scoped to this turn chain:
    // 1) Prefer per-chain persisted `executionPlansByChain` (falling back to legacy `matter.executionPlan`
    //    only when it explicitly matches a taskId in this chain — never bleeding plans across chains);
    // 2) Fall back to the latest `traceDigest.latestPlan` captured in any round of this chain
    //    (covers older historical chains before per-chain persistence).
    let executionPlan: MatterExecutionPlan | undefined = resolveExecutionPlanForTaskIds({
      taskIds: chainTaskIds,
      executionPlansByChain,
      fallbackMatterPlan: matter.executionPlan,
    });
    if (!executionPlan) {
      for (let i = rounds.length - 1; i >= 0; i -= 1) {
        const round = rounds[i]!;
        const digestPlan = round.runSummary?.traceDigest?.latestPlan;
        if (digestPlan && digestPlan.length > 0) {
          executionPlan = {
            revision: 1,
            steps: digestPlan.map((it, idx) => ({
              id: `digest_${round.taskId}_${idx}`,
              title: it.text,
              status: it.status,
              taskId: round.taskId,
            })),
            updatedByTaskId: round.taskId,
            chainStartTaskId: first.taskId,
            taskIds: rounds.map((r) => r.taskId),
            updatedAt: round.at,
          };
          break;
        }
      }
    }

    // Backfill earlier round's provider from a following cross-engine relay's `fromProviderId`
    // when the earlier run summary did not explicitly hydrate `runtimeProviderId`.
    for (let i = 0; i < rounds.length - 1; i += 1) {
      const cur = rounds[i]!;
      const next = rounds[i + 1]!;
      if (!cur.runtimeProviderId && next.relay?.fromProviderId) {
        cur.runtimeProviderId = next.relay.fromProviderId;
      }
    }

    const distinctProviders = new Set<string>();
    const distinctModels = new Set<string>();
    let hasRelayStep = false;
    for (const r of rounds) {
      if (r.runtimeProviderId) distinctProviders.add(r.runtimeProviderId);
      if (r.runtimeModel) distinctModels.add(r.runtimeModel);
      if (
        (r.wokenBy && isEngineRelayTriggerKind(r.wokenBy.kind))
        || r.relay?.contextMode === "clean"
        || Boolean(r.relay?.returnToProviderId)
      ) {
        hasRelayStep = true;
      }
    }
    const hasEngineSwitch = hasRelayStep || distinctProviders.size > 1 || distinctModels.size > 1;

    const group: MatterAutonomousWorkGroup = {
      id: `autowork:${tail.taskId}`,
      tailTaskId: tail.taskId,
      anchorEntryId: tail.entry.id,
      anchorEntryIndex: tail.entryIndex,
      agentId: chain.agentId,
      phase,
      rounds,
      hasEngineSwitch,
      foldedTriggerEntryIds: groupFoldedTriggers,
      foldedEntryIds: groupFolded,
      taskIds: rounds.map((r) => r.taskId),
      activeCommands: matchedCommands,
      activeSubagents: matchedSubagents,
      activeWatches: matchedWatches,
      ...(executionPlan ? { executionPlan } : {}),
      totalDurationMs,
      totalTokens,
      totalCostUsd,
      resumeCount,
      startedAt: first.runSummary?.startedAt ?? first.at,
      updatedAt: tail.at,
      tailStreamingFinal,
    };

    groups.push(group);
    groupByAnchorEntryId.set(group.anchorEntryId, group);
    for (let i = 0; i < rounds.length; i += 1) {
      const round = rounds[i]!;
      const role: AutonomousRoundPlacement["role"] = rounds.length === 1
        ? "single"
        : i === 0
          ? "head"
          : i === rounds.length - 1
            ? "tail"
            : "middle";
      roundByEntryId.set(round.entry.id, { group, round, index: i, role });
    }
    for (const id of groupFoldedTriggers) foldedTriggerEntryIds.add(id);
    for (const id of groupFolded) foldedEntryIds.add(id);
    for (const taskId of group.taskIds) groupByTaskId.set(taskId, group);
  };

  for (let idx = 0; idx < entries.length; idx += 1) {
    const entry = entries[idx]!;

    if (entry.kind === "timeline") {
      const pres = presentations.get(entry.item.id);
      const triggerKind = detectAutonomousTriggerKind(entry.item);
      if (triggerKind) {
        // Note: paired `silent_continuity_advance` and delegated cross-engine relay mails may be
        // classified as `hidden` by `classifyMatterTimelineItem`, so detect autonomous triggers
        // before skipping hidden items.
        const noticePres = pres?.kind === "system_notice" ? pres : undefined;
        const isRelay = isEngineRelayTriggerKind(triggerKind);
        const metaTriggerLabel = asTrimmedString(entry.item.metadata?.triggerLabel);
        const fullLabel = noticePres?.label
          || metaTriggerLabel
          || (isRelay ? formatAutonomousTriggerShortLabel(entry.item, triggerKind, entry.item.title || "") : entry.item.title)
          || tr("已自动续跑", "Auto-resumed");
        const relayDetail = isRelay
          ? (() => {
              const titleText = entry.item.title?.trim() ?? "";
              const bodyText = entry.item.body?.trim() ?? "";
              const nextActionText = asTrimmedString(entry.item.metadata?.nextAction) ?? "";
              const parts: string[] = [];
              if (titleText && !titleText.startsWith("邀请「")) parts.push(titleText);
              if (bodyText && bodyText !== titleText) parts.push(bodyText);
              if (nextActionText && !bodyText.includes(nextActionText)) parts.push(nextActionText);
              return parts.length > 0 ? parts.join("\n\n") : undefined;
            })()
          : undefined;
        const detail = noticePres?.detail
          || relayDetail
          || asTrimmedString(entry.item.metadata?.continuityReason)
          || asTrimmedString(entry.item.body);
        const entityLabel = extractTriggerEntityLabel(entry.item, triggerKind, fullLabel);
        const commandPreview = extractTriggerCommandPreview(entry.item, triggerKind);
        const defaultTone: SystemNoticeTone = triggerKind === "silent_continuity_advance"
          ? "muted"
          : triggerKind === "engine_return"
            ? "ready"
            : "accent";
        const subagentMeta: AutonomousSubagentNodeMeta | undefined = triggerKind === "async_subagent_completed"
          ? (() => {
              const meta = entry.item.metadata;
              const rawPayload = asTrimmedString(meta?.asyncSubagentPayload);
              const parsedPayload = rawPayload ? parseSubagentProgressPayload(rawPayload) ?? undefined : undefined;
              const providerId = asTrimmedString(meta?.asyncSubagentProviderId) ?? parsedPayload?.providerId ?? "external";
              const providerName = asTrimmedString(meta?.asyncSubagentProviderName) ?? parsedPayload?.providerName ?? tr("跨引擎子代理", "Sub-agent");
              const providerPreset = asTrimmedString(meta?.asyncSubagentProviderPreset) ?? parsedPayload?.providerPreset;
              const model = asTrimmedString(meta?.asyncSubagentModel) ?? parsedPayload?.model;
              const title = asTrimmedString(meta?.asyncSubagentTitle) ?? parsedPayload?.title ?? entityLabel ?? providerName;
              const rawStatus = asTrimmedString(meta?.asyncSubagentStatus);
              const status: AutonomousSubagentNodeMeta["status"] = rawStatus === "timed_out"
                ? "timed_out"
                : (rawStatus === "failed" || parsedPayload?.status === "failed")
                  ? "failed"
                  : "completed";
              const startedAt = asNumber(meta?.asyncSubagentStartedAt) ?? parsedPayload?.startedAt;
              const finishedAt = asNumber(meta?.asyncSubagentFinishedAt) ?? parsedPayload?.finishedAt;
              const durationMs = asNumber(meta?.asyncSubagentDurationMs) ?? parsedPayload?.durationMs ?? 0;
              const stepCount = asNumber(meta?.asyncSubagentStepCount) ?? parsedPayload?.steps.length ?? 0;
              const jobId = asTrimmedString(meta?.asyncSubagentJobId) ?? parsedPayload?.jobId;
              const outputPath = asTrimmedString(meta?.asyncSubagentOutputPath);
              return {
                ...(jobId ? { jobId } : {}),
                providerId,
                providerName,
                ...(providerPreset ? { providerPreset } : {}),
                ...(model ? { model } : {}),
                title,
                status,
                ...(startedAt !== undefined ? { startedAt } : {}),
                ...(finishedAt !== undefined ? { finishedAt } : {}),
                durationMs,
                stepCount,
                ...(meta?.asyncSubagentDetached === true ? { detached: true } : {}),
                ...(meta?.asyncSubagentReadOnly !== undefined ? { readOnly: meta.asyncSubagentReadOnly !== false } : {}),
                ...(outputPath ? { outputPath } : {}),
                ...(parsedPayload ? { payload: parsedPayload } : {}),
              };
            })()
          : undefined;
        const trigger: AutonomousRoundTrigger = {
          entryId: entry.id,
          item: entry.item,
          kind: triggerKind,
          shortLabel: formatAutonomousTriggerShortLabel(entry.item, triggerKind, fullLabel),
          fullLabel,
          tone: isRelay ? defaultTone : (noticePres?.tone ?? defaultTone),
          ...(detail ? { detail } : {}),
          ...(commandPreview ? { commandPreview } : {}),
          ...(entityLabel ? { label: entityLabel } : {}),
          ...(subagentMeta ? { subagent: subagentMeta } : {}),
          at: noticePres?.displayAt ?? asNumber(entry.item.metadata?.displayAt) ?? entry.at,
          followupTaskId: asTrimmedString(entry.item.metadata?.followupTaskId)
            ?? asTrimmedString(entry.item.metadata?.wokenTaskId)
            ?? asTrimmedString(entry.item.metadata?.reviewTaskId),
          asyncSourceTaskId: asTrimmedString(entry.item.metadata?.asyncSourceTaskId)
            ?? asTrimmedString(entry.item.metadata?.supersededTaskId)
            ?? asTrimmedString(entry.item.metadata?.sourceTaskId),
        };
        if (current) {
          pendingTriggers.push({ trigger });
        } else if (trigger.followupTaskId) {
          // On a partial tail page, the oldest visible followup can be preceded by its
          // own autonomous wake trigger before the previous page loads. Remember it so
          // a multi-round chain absorbs it cleanly instead of flashing it away on prepend.
          leadingTrigger = trigger;
        }
        continue;
      }

      if (pres?.kind === "hidden") continue;

      if (isQuietChainContinuityNotice(entry.item) && current && pres?.kind === "system_notice") {
        pendingContinuity.push({ entryId: entry.id, notice: pres });
        continue;
      }
    }

    const lead = extractLeadTurnDescriptor({
      entry,
      entryIndex: idx,
      matter,
      runsByTask,
      rootRunSummary,
      presentations,
      supersededFollowupTaskIds,
    });

    if (lead) {
      if (current && lead.agentId === current.agentId && pendingTriggers.length > 0 && entry.kind === "timeline") {
        // Subtask/review turns only match relay triggers (`engine_handoff` / `engine_return`);
        // followup turns match non-relay triggers or an explicitly linked relay trigger.
        const isCompatibleTrigger = (pt: PendingTriggerRecord) => (
          lead.isSubtaskRelayCandidate
            ? isEngineRelayTriggerKind(pt.trigger.kind)
            : (!isEngineRelayTriggerKind(pt.trigger.kind) || pt.trigger.followupTaskId === lead.taskId)
        );
        // Match explicit `followupTaskId` / `wokenTaskId` first; fall back to the earliest unlinked compatible trigger.
        let matchIdx = pendingTriggers.findIndex((pt) => isCompatibleTrigger(pt) && pt.trigger.followupTaskId === lead.taskId);
        if (matchIdx < 0) {
          matchIdx = pendingTriggers.findIndex((pt) => isCompatibleTrigger(pt) && !pt.trigger.followupTaskId);
        }
        if (matchIdx >= 0) {
          const matched = pendingTriggers.splice(matchIdx, 1)[0]!;
          const continuity = pendingContinuity;
          pendingContinuity = [];

          current.absorbedEntryIds.add(matched.trigger.entryId);
          for (const c of continuity) current.absorbedEntryIds.add(c.entryId);

          // Async / continuity triggers annotate the prior round that waited on them (`outcomeTrigger`);
          // engine relay triggers belong on the newly woken round (`wokenBy` + engine badge) to avoid duplication.
          if (!isEngineRelayTriggerKind(matched.trigger.kind)) {
            const prevRound = current.rounds[current.rounds.length - 1]!;
            const sourceRound = matched.trigger.asyncSourceTaskId
              ? current.rounds.find((r) => r.taskId === matched.trigger.asyncSourceTaskId)
              : undefined;
            const targetOutcomeRound = sourceRound && !sourceRound.outcomeTrigger ? sourceRound : prevRound;
            if (!targetOutcomeRound.outcomeTrigger) {
              targetOutcomeRound.outcomeTrigger = matched.trigger;
            }
          }

          current.rounds.push(
            makeRound(
              lead,
              current.rounds.length + 1,
              matched.trigger,
              continuity.map((c) => c.notice),
            ),
          );
          continue;
        }
      }

      // Not an autonomous continuation of the current chain -> flush and begin a new candidate chain.
      flushChain();
      const matchedLeading = leadingTrigger && entry.kind === "timeline" && leadingTrigger.followupTaskId === lead.taskId
        ? leadingTrigger
        : undefined;
      leadingTrigger = null;
      const absorbed = new Set<string>();
      if (matchedLeading) absorbed.add(matchedLeading.entryId);
      current = {
        agentId: lead.agentId,
        rounds: [makeRound(lead, 1, matchedLeading)],
        absorbedEntryIds: absorbed,
      };
      continue;
    }

    // Any other visible entry (user bubble, decision, collaborator turn, review, run_segment, etc.) breaks the chain.
    leadingTrigger = null;
    flushChain();
  }

  flushChain();

  return {
    groups,
    groupByAnchorEntryId,
    roundByEntryId,
    foldedTriggerEntryIds,
    foldedEntryIds,
    groupByTaskId,
  };
}

export function getAutonomousRecentRounds(
  group: MatterAutonomousWorkGroup,
  maxVisible = 2,
): {
  visibleRounds: AutonomousWorkRound[];
  hiddenEarlierCount: number;
} {
  const limit = Math.max(1, maxVisible);
  if (group.rounds.length <= limit) {
    return {
      visibleRounds: [...group.rounds],
      hiddenEarlierCount: 0,
    };
  }
  return {
    visibleRounds: group.rounds.slice(-limit),
    hiddenEarlierCount: group.rounds.length - limit,
  };
}

export function formatAutonomousDurationLabel(durationMs: number): string | undefined {
  if (!Number.isFinite(durationMs) || durationMs < 1000) return undefined;
  const totalSec = Math.round(durationMs / 1000);
  if (totalSec >= 3600) {
    const hours = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    return mins === 0
      ? tr("{h} 小时", "{h}h", { h: hours })
      : tr("{h} 小时 {m} 分", "{h}h {m}m", { h: hours, m: mins });
  }
  return formatElapsedDuration(totalSec, tr);
}

export function formatAutonomousUsageLabel(totalTokens: number, totalCostUsd: number): string | undefined {
  const parts: string[] = [];
  if (totalTokens > 0) parts.push(`${formatCompactTokens(totalTokens)} tok`);
  if (totalCostUsd > 0) {
    parts.push(totalCostUsd < 0.01 ? `$${totalCostUsd.toFixed(4)}` : `$${totalCostUsd.toFixed(2)}`);
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

export interface AutonomousWorkHeadline {
  primary: string;
  secondary?: string;
  tone: AutonomousWorkPhase;
}

function formatClockStamp(ts: number, nowDate: Date): string {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  const locale = getIntlLocale();
  const hhmm = d.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", hour12: false });
  const sameDay = d.getFullYear() === nowDate.getFullYear()
    && d.getMonth() === nowDate.getMonth()
    && d.getDate() === nowDate.getDate();
  if (sameDay) return hhmm;
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${mm}/${dd} ${hhmm}`;
}

/**
 * Formats a concise timeline timestamp for an autonomous work step using start/end clock times
 * (e.g. "15:12 – 15:17" for a multi-minute completed step, or "15:18" for an active/single-minute step).
 */
export function formatAutonomousRoundTime(
  round: Pick<AutonomousWorkRound, "startedAt" | "at" | "status">,
  opts?: { nowMs?: number },
): string {
  const nowDate = new Date(opts?.nowMs ?? Date.now());
  const startTs = round.startedAt > 0 ? round.startedAt : round.at;
  const endTs = round.at > 0 ? round.at : round.startedAt;
  const startLabel = formatClockStamp(startTs, nowDate);
  if (round.status === "running" || round.status === "queued") {
    return startLabel || formatClockStamp(endTs, nowDate);
  }
  const endLabel = formatClockStamp(endTs, nowDate);
  if (startLabel && endLabel && startLabel !== endLabel) {
    // If both are on the same non-today date, avoid repeating MM/DD twice.
    const startParts = startLabel.split(" ");
    const endParts = endLabel.split(" ");
    if (startParts.length === 2 && endParts.length === 2 && startParts[0] === endParts[0]) {
      return `${startLabel} – ${endParts[1]}`;
    }
    return `${startLabel} – ${endLabel}`;
  }
  return endLabel || startLabel;
}

function summarizeGroupPlanBadge(plan?: MatterExecutionPlan): {
  stepFraction?: string;
  activeTitle?: string;
  completedCount: number;
  totalCount: number;
  blockedCount: number;
} {
  const steps = plan?.steps ?? [];
  if (steps.length === 0) {
    return { completedCount: 0, totalCount: 0, blockedCount: 0 };
  }
  let completedCount = 0;
  let blockedCount = 0;
  let activeIndex = -1;
  let activeTitle: string | undefined;
  for (let i = 0; i < steps.length; i += 1) {
    const s = steps[i]!;
    if (s.status === "completed") completedCount += 1;
    else if (s.status === "blocked") {
      blockedCount += 1;
      if (activeIndex < 0) {
        activeIndex = i;
        activeTitle = s.title;
      }
    } else if (s.status === "in_progress" && activeIndex < 0) {
      activeIndex = i;
      activeTitle = s.title;
    }
  }
  const currentOrd = activeIndex >= 0
    ? activeIndex + 1
    : Math.min(steps.length, completedCount + 1);
  return {
    stepFraction: `${currentOrd}/${steps.length}`,
    ...(activeTitle ? { activeTitle } : {}),
    completedCount,
    totalCount: steps.length,
    blockedCount,
  };
}

export function buildAutonomousWorkHeadline(
  group: MatterAutonomousWorkGroup,
  opts?: {
    liveStepText?: string;
    totalDurationMsOverride?: number;
  },
): AutonomousWorkHeadline {
  const n = group.rounds.length;
  const durationLabel = formatAutonomousDurationLabel(opts?.totalDurationMsOverride ?? group.totalDurationMs);
  const usageLabel = formatAutonomousUsageLabel(group.totalTokens, group.totalCostUsd);
  const rawLiveStep = opts?.liveStepText?.trim();
  const liveStep = rawLiveStep && durationLabel ? rawLiveStep.replace(/[…]+$/, "") : rawLiveStep;
  const planInfo = summarizeGroupPlanBadge(group.executionPlan);

  if (group.phase === "running") {
    if (group.tailStreamingFinal) {
      const secondaryParts = [
        planInfo.totalCount > 0 ? tr("{done}/{total} 步", "{done}/{total} steps", { done: planInfo.completedCount, total: planInfo.totalCount }) : undefined,
        durationLabel,
      ].filter(Boolean);
      return {
        primary: tr("正在生成交付", "Generating response"),
        ...(secondaryParts.length > 0 ? { secondary: secondaryParts.join(" · ") } : {}),
        tone: "running",
      };
    }
    const tail = group.rounds[n - 1]!;
    const relayFocus = tail.wokenBy && isEngineRelayTriggerKind(tail.wokenBy.kind)
      ? tail.wokenBy.shortLabel
      : undefined;
    const stepLead = planInfo.totalCount > 0 && planInfo.stepFraction
      ? tr("第 {frac} 步", "Step {frac}", { frac: planInfo.stepFraction })
      : undefined;
    const focusLabel = liveStep
      ? truncateText(liveStep, 40)
      : (planInfo.activeTitle
        ? truncateText(planInfo.activeTitle, 36)
        : relayFocus);
    const secondaryParts = [
      stepLead,
      focusLabel,
      durationLabel,
    ].filter(Boolean);
    return {
      primary: tr("自主推进中", "Working autonomously"),
      ...(secondaryParts.length > 0 ? { secondary: secondaryParts.join(" · ") } : {}),
      tone: "running",
    };
  }

  if (group.phase === "waiting") {
    let waitTarget: string | undefined;
    if (group.activeSubagents.length === 1) {
      const sub = group.activeSubagents[0]!;
      waitTarget = tr("等待 {engine} 子代理：{label}", "Waiting on {engine}: {label}", {
        engine: sub.providerName,
        label: truncateText(sub.title, 30),
      });
    } else if (group.activeSubagents.length > 1) {
      waitTarget = tr("等待 {count} 个跨引擎子代理", "Waiting on {count} sub-agents", {
        count: group.activeSubagents.length,
      });
    } else if (group.activeCommands.length === 1) {
      waitTarget = tr("等待后台命令：{label}", "Waiting on command: {label}", {
        label: truncateText(group.activeCommands[0]!.label, 34),
      });
    } else if (group.activeCommands.length > 1) {
      waitTarget = tr("等待 {count} 个后台命令", "Waiting on {count} background commands", {
        count: group.activeCommands.length,
      });
    } else if (group.activeWatches.length === 1) {
      waitTarget = tr("等待异步监听：{label}", "Waiting on watch: {label}", {
        label: truncateText(group.activeWatches[0]!.label, 34),
      });
    } else if (group.activeWatches.length > 1) {
      waitTarget = tr("等待 {count} 项异步监听", "Waiting on {count} watches", {
        count: group.activeWatches.length,
      });
    }
    const stepLead = planInfo.totalCount > 0 && planInfo.stepFraction
      ? tr("第 {frac} 步", "Step {frac}", { frac: planInfo.stepFraction })
      : undefined;
    const secondaryParts = [stepLead, waitTarget, durationLabel].filter(Boolean);
    return {
      primary: tr("自主推进中", "Working autonomously"),
      ...(secondaryParts.length > 0 ? { secondary: secondaryParts.join(" · ") } : {}),
      tone: "waiting",
    };
  }

  if (group.phase === "incomplete") {
    const tail = group.rounds[n - 1]!;
    const stateLabel = tail.status === "failed"
      ? tr("执行受阻", "failed")
      : tail.status === "stopped"
        ? tr("已停止", "stopped")
        : tr("已中断", "interrupted");
    const secondaryParts = [
      planInfo.totalCount > 0
        ? tr("完成 {done}/{total} 步", "{done}/{total} steps", { done: planInfo.completedCount, total: planInfo.totalCount })
        : undefined,
      durationLabel ? tr("耗时 {duration}", "{duration}", { duration: durationLabel }) : undefined,
      usageLabel,
    ].filter(Boolean);
    return {
      primary: tr("推进过程（{state}）", "Progress ({state})", { state: stateLabel }),
      ...(secondaryParts.length > 0 ? { secondary: secondaryParts.join(" · ") } : {}),
      tone: "incomplete",
    };
  }

  // Delivered
  const secondaryParts = [
    planInfo.totalCount > 0
      ? tr("完成 {done}/{total} 步", "{done}/{total} steps", { done: planInfo.completedCount, total: planInfo.totalCount })
      : (group.hasEngineSwitch ? tr("{n} 步", "{n} steps", { n }) : undefined),
    durationLabel ? tr("耗时 {duration}", "{duration}", { duration: durationLabel }) : undefined,
    usageLabel,
  ].filter(Boolean);
  return {
    primary: tr("推进过程", "Progress"),
    ...(secondaryParts.length > 0 ? { secondary: secondaryParts.join(" · ") } : {}),
    tone: "delivered",
  };
}
