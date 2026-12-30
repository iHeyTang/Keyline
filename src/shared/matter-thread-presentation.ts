import type {
  ApprovalActionKind,
  ApprovalRequest,
  BackgroundTask,
  DecisionOption,
  MatterDocument,
  MatterRunSummary,
  MatterSummary,
  MatterTimelineItem,
} from "../../packages/agent/protocol.ts";
import { formatApprovalDecisionOutcome } from "../../packages/agent/execution-trace.ts";
import { findRuntimeCatalogEntry } from "../../packages/agent/runtime-catalog.ts";
import { formatApprovalDisplayTitle } from "./approval-presentation.ts";
import { tr } from "./i18n.ts";
import { formatCompactModelLabel } from "./runtime-inheritance.ts";

export type SystemNoticeTone = "muted" | "accent" | "ready" | "warn" | "error" | "purple";

export type SystemNoticeIcon =
  | "resume"
  | "action"
  | "clock"
  | "switch"
  | "shield"
  | "doc"
  | "branch"
  | "review"
  | "retry"
  | "alert"
  | "spark"
  | "info";

export type MatterTimelinePresentation =
  | { kind: "hidden" }
  | { kind: "user_bubble" }
  | { kind: "followup" }
  | {
    kind: "agent_message";
    badge?: { label: string; tone: SystemNoticeTone };
    turnKind?: "subtask" | "review";
    taskStatus?: BackgroundTask["status"];
    isIndependentReview?: boolean;
    plannedSubtask?: { instructions?: string };
  }
  | {
    kind: "system_notice";
    icon: SystemNoticeIcon;
    tone: SystemNoticeTone;
    label: string;
    badge?: { label: string; tone: SystemNoticeTone };
    note?: string;
    detail?: string;
    actorText?: string;
    displayAt: number;
  };

export interface MatterTimelinePresentationContext {
  rootTaskId: string;
  matterTitle?: string;
  decisions?: readonly ApprovalRequest[];
  timeline?: readonly MatterTimelineItem[];
  foldedDecisionIds?: ReadonlySet<string>;
  agentsById?: ReadonlyMap<string, { name: string }>;
  providersById?: ReadonlyMap<string, { id: string; name?: string; preset?: string; kind?: string }>;
}

const RESUME_INTERRUPTED_LEGACY_RE = /^请承接上次中断前的上下文与工作区现状/;
const AUTO_QA_REVIEW_LEGACY_RE = /^请邀请(?:「.+?」|审校伙伴)对照原始任务要求对当前交付成果做一次独立复核/;
const CONTINUE_AFTER_DEP_LEGACY_RE = /^前置等待的任务「.+?」已完成（[\s\S]+），请直接承接并继续推进本任务。$/;
const AUTO_RESUME_DEP_LEGACY_RE = /^前置等待的任务「/;
const AUTO_RESUME_SCHEDULE_LEGACY_RE = /^已到约定时间(?:（备注：(.+?)）)?[，,]/;
const PLAN_REVIEW_LEGACY_RE = /^老板(已批准|退回修改)文档「(.+?)」\(v(\d+)\)(?:[，,]?\s*(?:补充说明|修改意见)：([\s\S]+))?/;
const RETRY_RUNTIME_LEGACY_RE = /^换用「(.+?)」(?:基于同一上下文重新推进|重做：([\s\S]+))/;
const DECISION_ECHO_LEGACY_RE = /^针对决策卡「(.+?)」，老板选择了「(.+?)」(?:\(([^)]+)\))?/;
const ASYNC_COMMAND_LEGACY_RE = /^【Keyline 异步后台命令完成通知】/;
const ASYNC_SUBAGENT_LEGACY_RE = /^【Keyline 跨引擎异步子代理完成通知】/;
const ASYNC_WAKEUP_LEGACY_RE = /^【Keyline 长周期异步唤醒通知】/;
const SYSTEM_REVIEW_PROMPT_LEGACY_RE = /^(?:请审校任务「|你正在以独立审校身份执行「)/;

function asTrimmedString(val: unknown): string | undefined {
  return typeof val === "string" && val.trim() ? val.trim() : undefined;
}

function asNumber(val: unknown): number | undefined {
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function asOptions(val: unknown): DecisionOption[] | undefined {
  return Array.isArray(val) ? (val as DecisionOption[]) : undefined;
}

function extractApprovalIdFromDecisionItem(ev: MatterTimelineItem): string {
  const fromMeta = asTrimmedString(ev.metadata?.approvalId);
  if (fromMeta) return fromMeta;
  return ev.id.startsWith("decision:") ? ev.id.slice("decision:".length) : ev.id;
}

export function isDelegatedCrossEngineTurn(item: {
  kind: string;
  metadata?: Record<string, unknown>;
}): boolean {
  if (item.kind !== "followup" && item.kind !== "subtask_event") return false;
  const meta = item.metadata;
  if (!meta) return false;
  const returnToProviderId = typeof meta.returnToProviderId === "string" && meta.returnToProviderId.trim()
    ? meta.returnToProviderId.trim()
    : undefined;
  return Boolean(returnToProviderId) && meta.autoReturn !== true;
}

export function isPlannedSubtaskDispatch(ev: MatterTimelineItem): boolean {
  return ev.kind === "mail" && ev.subKind === "delegate" && Boolean(asTrimmedString(ev.metadata?.stepKey));
}

/**
 * True when a timeline event is an in-turn runtime mechanic or deduplicated/hidden record
 * that should NEVER slice an active run's `RunExecutionTrace` into separate `run_segment` blocks.
 */
export function isQuietInTurnSystemTimelineItem(ev: MatterTimelineItem, rootTaskId?: string): boolean {
  if (ev.kind === "decision") {
    const actionKind = asTrimmedString(ev.metadata?.actionKind);
    return ev.subKind === "pending" || actionKind !== "owner_escalation";
  }
  if (ev.kind === "review" && ev.subKind === "pending") {
    return true;
  }
  if (ev.kind === "mail") {
    if (ev.subKind === "escalation" && ev.metadata?.approvalId) return true;
    if (ev.subKind === "boss_instruction" && ev.metadata?.approvalId) return true;
    if (ev.metadata?.matterRelay === true || isPlannedSubtaskDispatch(ev)) return true;
    if (ev.subKind === "delegate" && (!ev.taskId || (rootTaskId && ev.taskId === rootTaskId))) return true;
    if (ev.subKind === "status") {
      if (
        ev.metadata?.learningReceipt
        || ev.metadata?.failoverStage
        || ev.metadata?.capabilityGrantRefresh
        || ev.metadata?.systemNotice === "planned_restart_resumed"
        || ev.metadata?.systemNotice === "abnormal_exit_resumed"
      ) return true;
      if (ev.title.startsWith("引擎自动接力：") || ev.title.startsWith("权限已开通：")) return true;
    }
  }
  return false;
}

/**
 * True when a `boss_instruction` mail was generated by a system trigger or UI action button
 * (resume interrupted, waiting auto-resume, decision echo, plan approval, runtime switch,
 * or non-custom suggested next action) rather than typed directly by the user.
 */
export function isSyntheticBossInstructionItem(ev: MatterTimelineItem): boolean {
  if (ev.kind !== "mail" || ev.subKind !== "boss_instruction") return false;
  const meta = ev.metadata;
  if (meta?.approvalId) return true;
  if (asTrimmedString(meta?.triggerKind)) return true;
  if (asTrimmedString(meta?.retryRuntimeProviderId) || asTrimmedString(meta?.retryRuntimeName)) return true;
  const body = (ev.body || ev.title || "").trim();
  if (!body) return false;
  return (
    RESUME_INTERRUPTED_LEGACY_RE.test(body)
    || PLAN_REVIEW_LEGACY_RE.test(body)
    || AUTO_RESUME_DEP_LEGACY_RE.test(body)
    || AUTO_RESUME_SCHEDULE_LEGACY_RE.test(body)
    || AUTO_QA_REVIEW_LEGACY_RE.test(body)
    || CONTINUE_AFTER_DEP_LEGACY_RE.test(body)
    || RETRY_RUNTIME_LEGACY_RE.test(body)
    || DECISION_ECHO_LEGACY_RE.test(body)
    || ASYNC_COMMAND_LEGACY_RE.test(body)
    || ASYNC_SUBAGENT_LEGACY_RE.test(body)
    || ASYNC_WAKEUP_LEGACY_RE.test(body)
  );
}

/**
 * Maps resolved in-run runtime approvals (everything except pending approvals and cross-turn
 * `owner_escalation` decision cards) to the `runId` of the rendered `RunExecutionTrace` that
 * owns them so they fold cleanly into the collapsible execution trace instead of cluttering
 * the thread as standalone message bubbles.
 */
export function collectFoldedRunApprovals(params: {
  matter: MatterSummary;
  decisions?: readonly ApprovalRequest[];
  runsByTask?: Record<string, MatterRunSummary>;
  timeline?: readonly MatterTimelineItem[];
  subtasks?: readonly BackgroundTask[];
  hasRenderedRootTurn?: boolean;
}): {
  approvalsByRunId: Map<string, ApprovalRequest[]>;
  foldedDecisionIds: Set<string>;
  sidebarApprovalsByRunId: Map<string, ApprovalRequest[]>;
} {
  const {
    matter,
    decisions = [],
    runsByTask = {},
    timeline = [],
    subtasks = [],
    hasRenderedRootTurn = true,
  } = params;
  const approvalsByRunId = new Map<string, ApprovalRequest[]>();
  const foldedDecisionIds = new Set<string>();
  const sidebarApprovalsByRunId = new Map<string, ApprovalRequest[]>();

  if (decisions.length === 0) {
    return { approvalsByRunId, foldedDecisionIds, sidebarApprovalsByRunId };
  }

  // Only tasks that actually render a `RunExecutionTrace` inside the thread can fold approvals.
  const renderedTaskIds = new Set<string>();
  if (hasRenderedRootTurn) {
    renderedTaskIds.add(matter.task.id);
  }
  for (const ev of timeline) {
    if ((ev.kind === "followup" || ev.kind === "subtask_event") && ev.taskId) {
      renderedTaskIds.add(ev.taskId);
    }
  }

  const renderedRunByRunId = new Map<string, MatterRunSummary>();
  const renderedRunByTaskId = new Map<string, MatterRunSummary>();
  for (const taskId of renderedTaskIds) {
    const summary = runsByTask[taskId];
    if (!summary) continue;
    renderedRunByTaskId.set(taskId, summary);
    renderedRunByRunId.set(summary.runId, summary);
  }

  const allRunByRunId = new Map<string, MatterRunSummary>();
  const allRunByTaskId = new Map<string, MatterRunSummary>();
  for (const [taskId, summary] of Object.entries(runsByTask)) {
    allRunByTaskId.set(taskId, summary);
    allRunByRunId.set(summary.runId, summary);
  }
  const subtaskIds = new Set(subtasks.map((s) => s.id));

  const appendTo = (map: Map<string, ApprovalRequest[]>, runId: string, approval: ApprovalRequest) => {
    const list = map.get(runId) ?? [];
    list.push(approval);
    map.set(runId, list);
  };

  for (const d of decisions) {
    if (d.status === "pending") continue;
    if (d.actionKind === "owner_escalation") continue;

    // Also populate sidebar subtask accordion traces for subtasks that may not be completed yet.
    if (d.taskId && subtaskIds.has(d.taskId)) {
      const subRun = (d.runId ? allRunByRunId.get(d.runId) : undefined) ?? allRunByTaskId.get(d.taskId);
      if (subRun) appendTo(sidebarApprovalsByRunId, subRun.runId, d);
    }

    let targetRun: MatterRunSummary | undefined;
    if (d.runId && renderedRunByRunId.has(d.runId)) {
      targetRun = renderedRunByRunId.get(d.runId);
    } else if (d.taskId && renderedRunByTaskId.has(d.taskId)) {
      targetRun = renderedRunByTaskId.get(d.taskId);
    } else if (!d.taskId && d.rootTaskId === matter.task.id && renderedRunByTaskId.has(matter.task.id)) {
      const rootRun = renderedRunByTaskId.get(matter.task.id)!;
      const runEnd = rootRun.finishedAt ?? rootRun.updatedAt;
      if (d.createdAt >= rootRun.startedAt - 2_000 && d.createdAt <= runEnd + 5_000) {
        targetRun = rootRun;
      }
    }

    if (targetRun) {
      const targetRunEnd = targetRun.finishedAt ?? targetRun.updatedAt;
      const isCrossTurnTakeover = d.actionKind === "browser_takeover"
        && targetRun.finishedAt !== undefined
        && d.resolvedAt !== undefined
        && d.resolvedAt > targetRunEnd + 2_000;
      if (!isCrossTurnTakeover) {
        appendTo(approvalsByRunId, targetRun.runId, d);
        foldedDecisionIds.add(d.id);
      }
    }
  }

  for (const list of approvalsByRunId.values()) {
    list.sort((a, b) => a.createdAt - b.createdAt);
  }
  for (const list of sidebarApprovalsByRunId.values()) {
    list.sort((a, b) => a.createdAt - b.createdAt);
  }

  return { approvalsByRunId, foldedDecisionIds, sidebarApprovalsByRunId };
}

/**
 * Filter a run's folded approvals into the slice corresponding to a segmented trace window.
 */
export function selectSegmentApprovals(
  approvals: readonly ApprovalRequest[] | undefined,
  opts: {
    segmentStart?: number;
    segmentEnd?: number;
    isTailSegment?: boolean;
    priorSegmentEnd?: number;
  },
): ApprovalRequest[] {
  if (!approvals || approvals.length === 0) return [];
  if (opts.segmentStart === undefined && opts.segmentEnd === undefined && opts.priorSegmentEnd === undefined) {
    return [...approvals];
  }
  return approvals.filter((ap) => {
    const ts = ap.createdAt ?? ap.resolvedAt ?? 0;
    if (opts.priorSegmentEnd !== undefined && ts <= opts.priorSegmentEnd) return false;
    if (!opts.isTailSegment && opts.segmentEnd !== undefined && ts > opts.segmentEnd) return false;
    return true;
  });
}

/**
 * Returns true when there is already a subsequent conversational turn (user follow-up,
 * resume/action trigger, or later assistant turn) after `entryIndex` in the thread,
 * meaning an earlier interrupted/stopped/failed turn has been superseded and no longer
 * needs an inline "重试" action button.
 */
export function hasSubsequentConversationAfter(
  entries: readonly ({
    kind: string;
    item?: MatterTimelineItem;
  })[],
  entryIndex: number,
): boolean {
  for (let i = entryIndex + 1; i < entries.length; i += 1) {
    const next = entries[i];
    if (!next) continue;
    if (next.kind === "root_report" || next.kind === "root_interim" || next.kind === "root_terminal") {
      return true;
    }
    if (next.kind === "timeline" && next.item) {
      if (next.item.kind === "followup") return true;
      if (
        next.item.kind === "mail"
        && next.item.subKind === "boss_instruction"
        && !next.item.metadata?.approvalId
      ) {
        return true;
      }
    }
  }
  return false;
}

function classifyBossInstruction(
  ev: MatterTimelineItem,
  decisionById: ReadonlyMap<string, ApprovalRequest>,
  decisions: readonly ApprovalRequest[],
): MatterTimelinePresentation {
  const meta = ev.metadata;
  const body = (ev.body || ev.title || "").trim();
  const displayAt = asNumber(meta?.displayAt) ?? ev.at;
  const triggerKind = asTrimmedString(meta?.triggerKind);

  // 1. Decision card resolution echo (always paired with `decision:<approvalId>`).
  const metaApprovalId = asTrimmedString(meta?.approvalId);
  if (metaApprovalId) {
    if (decisionById.has(metaApprovalId)) {
      return { kind: "hidden" };
    }
    const chosenLabel = asTrimmedString(meta?.chosenLabel);
    const status = asTrimmedString(meta?.status);
    const decisionNote = asTrimmedString(meta?.decisionNote);
    return {
      kind: "system_notice",
      icon: "shield",
      tone: status === "rejected" ? "error" : "ready",
      label: chosenLabel
        ? tr("已拍板：{choice}", "Decided: {choice}", { choice: chosenLabel })
        : (ev.title || tr("已确认决策", "Decision confirmed")),
      ...(decisionNote ? { note: decisionNote } : {}),
      ...(body ? { detail: body } : {}),
      displayAt,
    };
  }
  const legacyDecisionEcho = body.match(DECISION_ECHO_LEGACY_RE);
  if (legacyDecisionEcho) {
    const title = legacyDecisionEcho[1]!.trim();
    const chosenLabel = legacyDecisionEcho[2]!.trim();
    const hasMatchingDecision = decisions.some(
      (d) => d.status !== "pending" && d.title.trim() === title,
    );
    if (hasMatchingDecision) return { kind: "hidden" };
    return {
      kind: "system_notice",
      icon: "shield",
      tone: "ready",
      label: tr("已拍板：{choice} · {title}", "Decided: {choice} · {title}", { choice: chosenLabel, title }),
      detail: body,
      displayAt,
    };
  }

  // 2. Resume interrupted matter action ("继续运行").
  const actionId = asTrimmedString(meta?.actionId);
  if (
    triggerKind === "resume_interrupted"
    || actionId === "resume-interrupted"
    || RESUME_INTERRUPTED_LEGACY_RE.test(body)
  ) {
    return {
      kind: "system_notice",
      icon: "resume",
      tone: "accent",
      label: tr("已从中断处继续运行", "Resumed from interruption"),
      ...(body ? { detail: body } : {}),
      displayAt,
    };
  }

  // 3. Suggested next-action quick button (non-custom prompt).
  if (
    triggerKind === "suggested_action"
    || AUTO_QA_REVIEW_LEGACY_RE.test(body)
    || CONTINUE_AFTER_DEP_LEGACY_RE.test(body)
  ) {
    const actionLabel = asTrimmedString(meta?.actionLabel);
    const fallbackLabel = AUTO_QA_REVIEW_LEGACY_RE.test(body)
      ? tr("已发起成果核查", "Requested review")
      : CONTINUE_AFTER_DEP_LEGACY_RE.test(body)
        ? tr("前置任务完成后已继续推进", "Resumed after prerequisite task completed")
        : tr("已触发下一步推进", "Triggered next step");
    return {
      kind: "system_notice",
      icon: "action",
      tone: "accent",
      label: actionLabel ? tr("已触发「{action}」", "Triggered \"{action}\"", { action: actionLabel }) : fallbackLabel,
      ...(body ? { detail: body } : {}),
      displayAt,
    };
  }

  // 4. Waiting auto-resume (dependency completed, scheduled reminder arrived, async wakeup watch, host async command finished, or silent routine continuity).
  if (triggerKind === "silent_continuity_advance" || meta?.silentContinuity === true) {
    const triggerLabel = asTrimmedString(meta?.triggerLabel);
    const nextStepLabel = asTrimmedString(meta?.nextStepLabel);
    return {
      kind: "system_notice",
      icon: "spark",
      tone: "muted",
      label: triggerLabel || (
        nextStepLabel
          ? tr("已自动衔接：{step}", "Auto-continued: {step}", { step: nextStepLabel })
          : tr("已自动衔接下一步", "Auto-continued to next step")
      ),
      ...(body ? { detail: body } : {}),
      displayAt,
    };
  }

  if (triggerKind === "async_wakeup_triggered" || ASYNC_WAKEUP_LEGACY_RE.test(body)) {
    const triggerLabel = asTrimmedString(meta?.triggerLabel);
    const reason = asTrimmedString(meta?.wakeupTriggerReason);
    const isWarn = reason === "timeout" || reason === "error_threshold"
      || (!reason && /超时唤醒|探测异常/.test(body));
    return {
      kind: "system_notice",
      icon: isWarn ? "alert" : "clock",
      tone: isWarn ? "warn" : "accent",
      label: triggerLabel || (
        isWarn
          ? tr("异步监听异常或超时，已自动唤醒处理", "Async watch failed or timed out; auto-resumed to handle")
          : tr("异步监听命中，已自动唤醒续跑", "Async watch triggered; auto-resumed")
      ),
      ...(body ? { detail: body } : {}),
      displayAt,
    };
  }

  if (triggerKind === "async_subagent_completed" || ASYNC_SUBAGENT_LEGACY_RE.test(body)) {
    const triggerLabel = asTrimmedString(meta?.triggerLabel);
    const subStatus = asTrimmedString(meta?.asyncSubagentStatus);
    const providerName = asTrimmedString(meta?.asyncSubagentProviderName) || tr("跨引擎子代理", "Sub-agent");
    const isAbnormal = subStatus === "failed" || subStatus === "timed_out"
      || (!subStatus && /执行失败|执行超时|超时终止/.test(body));
    return {
      kind: "system_notice",
      icon: isAbnormal ? "alert" : "clock",
      tone: isAbnormal ? "warn" : "accent",
      label: triggerLabel || (
        isAbnormal
          ? tr("{engine} 子代理执行异常，已自动唤醒处理", "{engine} sub-agent failed; auto-resumed", { engine: providerName })
          : tr("{engine} 子代理已完成，已自动续跑", "{engine} sub-agent completed; auto-resumed", { engine: providerName })
      ),
      ...(body ? { detail: body } : {}),
      displayAt,
    };
  }

  if (triggerKind === "async_command_completed" || ASYNC_COMMAND_LEGACY_RE.test(body)) {
    const triggerLabel = asTrimmedString(meta?.triggerLabel);
    const cmdStatus = asTrimmedString(meta?.asyncCommandStatus);
    const isAbnormal = cmdStatus === "failed" || cmdStatus === "timed_out"
      || (!cmdStatus && /执行失败|超时终止/.test(body));
    return {
      kind: "system_notice",
      icon: isAbnormal ? "alert" : "clock",
      tone: isAbnormal ? "warn" : "accent",
      label: triggerLabel || (
        isAbnormal
          ? tr("后台命令执行异常，已自动唤醒处理", "Background command failed; auto-resumed to handle")
          : tr("后台命令已完成，已自动续跑", "Background command completed; auto-resumed")
      ),
      ...(body ? { detail: body } : {}),
      displayAt,
    };
  }

  if (
    triggerKind === "auto_resume_dependency"
    || triggerKind === "auto_resume_schedule"
    || AUTO_RESUME_DEP_LEGACY_RE.test(body)
    || AUTO_RESUME_SCHEDULE_LEGACY_RE.test(body)
  ) {
    const triggerLabel = asTrimmedString(meta?.triggerLabel);
    let fallbackLabel = tr("已自动续跑任务", "Auto-resumed task");
    if (triggerKind === "auto_resume_dependency" || AUTO_RESUME_DEP_LEGACY_RE.test(body)) {
      const m = body.match(/^前置等待的任务(「[^」]+」(?:、「[^」]+」)*)已完成/);
      fallbackLabel = m
        ? tr("前置任务{tasks}已完成，已自动续跑", "Prerequisite task {tasks} completed; auto-resumed", { tasks: m[1] })
        : tr("前置任务已完成，已自动续跑", "Prerequisite task completed; auto-resumed");
    } else {
      const m = body.match(AUTO_RESUME_SCHEDULE_LEGACY_RE);
      fallbackLabel = m?.[1]?.trim()
        ? tr("提醒到期（{note}），已自动续跑", "Reminder due ({note}); auto-resumed", { note: m[1].trim() })
        : tr("提醒到期，已自动续跑", "Reminder due; auto-resumed");
    }
    return {
      kind: "system_notice",
      icon: "clock",
      tone: "accent",
      label: triggerLabel || fallbackLabel,
      ...(body ? { detail: body } : {}),
      displayAt,
    };
  }

  if (triggerKind === "signal_flow_wake") {
    const triggerLabel = asTrimmedString(meta?.triggerLabel);
    return {
      kind: "system_notice",
      icon: "spark",
      tone: "accent",
      label: triggerLabel || tr("订阅信号已触发，已自动续跑", "Signal flow triggered; auto-resumed"),
      ...(body ? { detail: body } : {}),
      displayAt,
    };
  }

  // 5. Plan document approved / changes requested.
  if (triggerKind === "plan_approved" || triggerKind === "plan_changes_requested") {
    const approved = triggerKind === "plan_approved";
    const docTitle = asTrimmedString(meta?.documentTitle);
    const rev = asNumber(meta?.documentRevision);
    const note = asTrimmedString(meta?.note);
    const suffix = docTitle ? `「${docTitle}」${rev ? `(v${rev})` : ""}` : "";
    const enSuffix = docTitle ? ` "${docTitle}"${rev ? ` (v${rev})` : ""}` : "";
    return {
      kind: "system_notice",
      icon: "doc",
      tone: approved ? "ready" : "warn",
      label: approved
        ? tr("已批准计划{suffix}", "Approved plan{enSuffix}", { suffix, enSuffix })
        : tr("已退回修改计划{suffix}", "Requested changes to plan{enSuffix}", { suffix, enSuffix }),
      ...(note ? { note } : {}),
      ...(body ? { detail: body } : {}),
      displayAt,
    };
  }
  const legacyPlan = body.match(PLAN_REVIEW_LEGACY_RE);
  if (legacyPlan) {
    const approved = legacyPlan[1] === "已批准";
    const docTitle = legacyPlan[2]!;
    const rev = legacyPlan[3]!;
    const note = legacyPlan[4]?.trim();
    return {
      kind: "system_notice",
      icon: "doc",
      tone: approved ? "ready" : "warn",
      label: approved
        ? tr("已批准计划「{title}」(v{rev})", "Approved plan \"{title}\" (v{rev})", { title: docTitle, rev })
        : tr("已退回修改计划「{title}」(v{rev})", "Requested changes to plan \"{title}\" (v{rev})", { title: docTitle, rev }),
      ...(note ? { note } : {}),
      detail: body,
      displayAt,
    };
  }

  // 6. Retry matter with another runtime provider ("换引擎重做").
  if (
    triggerKind === "retry_with_runtime"
    || asTrimmedString(meta?.retryRuntimeProviderId)
    || asTrimmedString(meta?.retryRuntimeName)
    || RETRY_RUNTIME_LEGACY_RE.test(body)
  ) {
    const legacyRetry = body.match(RETRY_RUNTIME_LEGACY_RE);
    const providerName = asTrimmedString(meta?.retryRuntimeName) || legacyRetry?.[1] || tr("备选引擎", "fallback runtime");
    const customInstruction = asTrimmedString(meta?.customInstruction) || legacyRetry?.[2]?.trim();
    return {
      kind: "system_notice",
      icon: "switch",
      tone: "accent",
      label: tr("已切换至「{provider}」重新推进", "Switched to \"{provider}\" and resumed", { provider: providerName }),
      ...(customInstruction ? { note: customInstruction } : {}),
      ...(body && customInstruction ? { detail: body } : {}),
      displayAt,
    };
  }

  return { kind: "user_bubble" };
}

/**
 * Classifies every `MatterTimelineItem` into its exact visual presentation tier:
 * - `hidden`: pending/folded/duplicate entries that should not appear as separate thread rows
 * - `user_bubble`: genuine user-authored follow-up / live-steer messages
 * - `followup`: lead partner follow-up turns
 * - `system_notice`: compact borderless hairline strip (resumes, approvals, failovers, dispatches, recoveries)
 * - `agent_message`: substantive agent deliverables, peer Q&A/handoffs, and quality review verdicts
 */
export function classifyMatterTimelineItem(
  ev: MatterTimelineItem,
  ctx: MatterTimelinePresentationContext,
): MatterTimelinePresentation {
  const decisions = ctx.decisions ?? [];
  const decisionById = new Map<string, ApprovalRequest>(decisions.map((d) => [d.id, d]));
  const timeline = ctx.timeline ?? [];
  const foldedDecisionIds = ctx.foldedDecisionIds ?? new Set<string>();
  const agentsById = ctx.agentsById;

  const agentName = (id?: string): string | undefined => {
    if (!id) return undefined;
    return agentsById?.get(id)?.name ?? id;
  };
  const actorPair = (fromId?: string, toId?: string): string | undefined => {
    const from = agentName(fromId);
    const to = agentName(toId);
    if (from && to && fromId !== toId) return `${from} → ${to}`;
    return from || to;
  };

  if (ev.kind === "followup") {
    // When a completed intermediate follow-up turn was intercepted by silent routine continuity,
    // fold it into a quiet, click-to-expand milestone hairline so the user sees one clean final delivery.
    const isCompletedFollowup = ev.subKind === "followup_completed" || ev.metadata?.status === "completed";
    if (isCompletedFollowup && ev.taskId) {
      const supersedingMail = timeline.find((other) => (
        other.kind === "mail"
        && other.subKind === "boss_instruction"
        && other.metadata?.triggerKind === "silent_continuity_advance"
        && asTrimmedString(other.metadata?.supersededTaskId) === ev.taskId
      ));
      if (supersedingMail) {
        const triggerLabel = asTrimmedString(supersedingMail.metadata?.triggerLabel);
        const nextStepLabel = asTrimmedString(supersedingMail.metadata?.nextStepLabel);
        const label = triggerLabel || (
          nextStepLabel
            ? tr("阶段已完成 · 自动继续：{step}", "Step done · continuing: {step}", { step: nextStepLabel })
            : tr("阶段已完成 · 已自动衔接下一步", "Step done · auto-continued")
        );
        return {
          kind: "system_notice",
          icon: "spark",
          tone: "muted",
          label,
          ...(ev.body?.trim() ? { detail: ev.body.trim() } : {}),
          displayAt: ev.at,
        };
      }
    }
    return { kind: "followup" };
  }

  if (ev.kind === "decision") {
    if (ev.subKind === "pending") {
      const approvalId = extractApprovalIdFromDecisionItem(ev);
      const record = decisionById.get(approvalId);
      const actionKind = (record?.actionKind ?? asTrimmedString(ev.metadata?.actionKind)) as ApprovalActionKind | undefined;
      const hasGuidanceMail = timeline.some(
        (other) => other.kind === "mail" && asTrimmedString(other.metadata?.guidanceForApprovalId) === approvalId,
      );
      const bodyText = (ev.body || record?.summary || "").trim();
      if (actionKind === "secret_input" && !hasGuidanceMail && bodyText) {
        return { kind: "agent_message", badge: { label: tr("配置指引", "Setup Guide"), tone: "warn" } };
      }
      return { kind: "hidden" };
    }
    const approvalId = extractApprovalIdFromDecisionItem(ev);
    if (foldedDecisionIds.has(approvalId)) {
      return { kind: "hidden" };
    }
    const record = decisionById.get(approvalId);
    const actionKind = (record?.actionKind ?? asTrimmedString(ev.metadata?.actionKind)) as ApprovalActionKind | undefined;
    const chosenOptionId = record?.chosenOptionId ?? asTrimmedString(ev.metadata?.chosenOptionId);
    const options = record?.options ?? asOptions(ev.metadata?.options);
    const outcome = formatApprovalDecisionOutcome({
      actionKind,
      status: ev.subKind,
      chosenOptionId,
      options,
    });
    const summary = record?.summary?.trim() || asTrimmedString(ev.metadata?.summary);
    const decisionNote = record?.decisionNote?.trim() || asTrimmedString(ev.metadata?.decisionNote);
    const attempted = Array.isArray(record?.attempted)
      ? record.attempted
      : (Array.isArray(ev.metadata?.attempted) ? ev.metadata.attempted.filter((x): x is string => typeof x === "string") : []);
    const detailParts = [
      summary || (ev.body && ev.body !== ev.title ? ev.body : ""),
      attempted.length > 0 ? tr("已尝试：\n{items}", "Attempted:\n{items}", { items: attempted.map((a) => `- ${a}`).join("\n") }) : "",
      decisionNote && !ev.body.includes(decisionNote) ? tr("批注：{note}", "Note: {note}", { note: decisionNote }) : "",
    ].filter(Boolean);

    const displayTitle = formatApprovalDisplayTitle(
      {
        title: ev.title,
        actionKind: actionKind ?? "owner_escalation",
      },
      { contextTitle: ctx.matterTitle },
    );

    return {
      kind: "system_notice",
      icon: actionKind === "browser_takeover" ? "action" : "shield",
      tone: outcome.tone,
      badge: { label: outcome.label, tone: outcome.tone },
      label: displayTitle || ev.title,
      ...(decisionNote ? { note: decisionNote } : {}),
      ...(detailParts.length > 0 ? { detail: detailParts.join("\n\n") } : {}),
      displayAt: ev.at,
    };
  }

  if (ev.kind === "review") {
    const body = ev.body?.trim() ?? "";
    if (ev.subKind === "pending" && (!body || body === "等待审校结果")) {
      return { kind: "hidden" };
    }
    const reviewId = ev.id.startsWith("review:") ? ev.id.slice("review:".length) : undefined;
    const evRound = asNumber(ev.metadata?.round);
    const hasMatchingReviewTurn = timeline.some((other) => {
      if (other.kind !== "subtask_event") return false;
      const isOtherReview = other.metadata?.taskKind === "review" || other.subKind.startsWith("review_");
      if (!isOtherReview) return false;
      const otherReviewId = asTrimmedString(other.metadata?.reviewId);
      if (reviewId && otherReviewId && otherReviewId === reviewId) return true;
      return Boolean(
        ev.taskId
        && asTrimmedString(other.metadata?.parentTaskId) === ev.taskId
        && ev.fromAgentId
        && other.fromAgentId === ev.fromAgentId
        && (evRound === undefined || asNumber(other.metadata?.reviewRound) === evRound),
      );
    });
    if (hasMatchingReviewTurn) {
      return { kind: "hidden" };
    }
    if (ev.subKind === "approved") {
      return { kind: "agent_message", badge: { label: tr("审校通过", "Review Approved"), tone: "ready" }, turnKind: "review" };
    }
    if (ev.subKind === "changes_requested") {
      return { kind: "agent_message", badge: { label: tr("打回修改", "Changes Requested"), tone: "warn" }, turnKind: "review" };
    }
    if (ev.subKind === "escalated") {
      return { kind: "agent_message", badge: { label: tr("审校升级", "Review Escalated"), tone: "warn" }, turnKind: "review" };
    }
    return { kind: "agent_message", badge: { label: tr("审校中", "In Review"), tone: "purple" }, turnKind: "review" };
  }

  if (ev.kind === "subtask_event") {
    const isReviewTurn = ev.metadata?.taskKind === "review" || ev.subKind.startsWith("review_");
    const rawStatus = asTrimmedString(ev.metadata?.status)
      ?? (ev.subKind.startsWith("review_") ? ev.subKind.slice("review_".length) : ev.subKind);
    const taskStatus = (
      rawStatus === "queued"
      || rawStatus === "running"
      || rawStatus === "completed"
      || rawStatus === "failed"
      || rawStatus === "stopped"
      || rawStatus === "interrupted"
    )
      ? rawStatus
      : "completed";
    const isIndependentReview = isReviewTurn && ev.metadata?.independentReview === true;

    let badge: { label: string; tone: SystemNoticeTone } | undefined;
    if (taskStatus === "queued") {
      badge = { label: tr("排队中", "Queued"), tone: "muted" };
    } else if (taskStatus === "failed") {
      badge = { label: tr("执行受阻", "Blocked"), tone: "error" };
    } else if (taskStatus === "interrupted") {
      badge = { label: tr("已中断", "Interrupted"), tone: "warn" };
    } else if (taskStatus === "stopped") {
      badge = { label: tr("已停止", "Stopped"), tone: "muted" };
    }

    const legacyDispatch = !isReviewTurn && ev.taskId && ev.metadata?.plannedSubtask !== true
      ? timeline.find((item) => item.taskId === ev.taskId && isPlannedSubtaskDispatch(item))
      : undefined;
    const plannedSubtask = !isReviewTurn && (ev.metadata?.plannedSubtask === true || legacyDispatch)
      ? { instructions: asTrimmedString(ev.metadata?.subtaskInstructions) ?? asTrimmedString(legacyDispatch?.body) }
      : undefined;

    return {
      kind: "agent_message",
      ...(badge ? { badge } : {}),
      turnKind: isReviewTurn ? "review" : "subtask",
      taskStatus,
      ...(isIndependentReview ? { isIndependentReview: true } : {}),
      ...(plannedSubtask ? { plannedSubtask } : {}),
    };
  }

  // `ev.kind === "mail"`
  if (ev.subKind === "boss_instruction") {
    if (ev.metadata?.triggerKind === "silent_continuity_advance") {
      const supersededTaskId = asTrimmedString(ev.metadata?.supersededTaskId);
      if (supersededTaskId && supersededTaskId !== ctx.rootTaskId) {
        const alreadyFoldedIntoFollowup = timeline.some((other) => (
          other.kind === "followup"
          && other.taskId === supersededTaskId
          && (other.subKind === "followup_completed" || other.metadata?.status === "completed")
        ));
        if (alreadyFoldedIntoFollowup) {
          return { kind: "hidden" };
        }
      }
    }
    return classifyBossInstruction(ev, decisionById, decisions);
  }

  if (ev.subKind === "escalation") {
    const approvalId = asTrimmedString(ev.metadata?.approvalId);
    if (approvalId && decisionById.has(approvalId)) {
      return { kind: "hidden" };
    }
    return {
      kind: "system_notice",
      icon: "alert",
      tone: "warn",
      label: ev.title || tr("已呈报待确认", "Escalated for confirmation"),
      ...(ev.body && ev.body !== ev.title ? { detail: ev.body } : {}),
      displayAt: ev.at,
    };
  }

  if (ev.subKind === "status") {
    if (ev.metadata?.learningReceipt) {
      return { kind: "hidden" };
    }
    if (ev.metadata?.noticeKind === "session_segment") {
      return {
        kind: "system_notice",
        icon: "spark",
        tone: "muted",
        label: ev.title || tr("新话题", "New topic"),
        displayAt: ev.at,
      };
    }
    const guidanceApprovalId = asTrimmedString(ev.metadata?.guidanceForApprovalId);
    if (guidanceApprovalId) {
      const paired = decisionById.get(guidanceApprovalId);
      if (paired?.status === "approved") {
        return { kind: "agent_message", badge: { label: tr("配置指引 · 已配置", "Setup Guide · Configured"), tone: "ready" } };
      }
      if (paired?.status === "rejected" || paired?.status === "expired") {
        return { kind: "agent_message", badge: { label: tr("配置指引 · 暂未配置", "Setup Guide · Not Configured"), tone: "muted" } };
      }
      return { kind: "agent_message", badge: { label: tr("配置指引", "Setup Guide"), tone: "warn" } };
    }

    const isCapRefresh = ev.metadata?.capabilityGrantRefresh === true || ev.title.startsWith("权限已开通：");
    if (isCapRefresh) {
      if (decisions.some((d) => d.actionKind === "capability_grant" && d.status === "approved")) {
        return { kind: "hidden" };
      }
      return {
        kind: "system_notice",
        icon: "shield",
        tone: "ready",
        label: ev.title,
        ...(ev.body && ev.body !== ev.title ? { detail: ev.body } : {}),
        displayAt: ev.at,
      };
    }

    if (ev.metadata?.failoverStage || ev.title.startsWith("引擎自动接力：")) {
      const fromId = asTrimmedString(ev.metadata?.fromProviderId);
      const toId = asTrimmedString(ev.metadata?.toProviderId);
      const toName = asTrimmedString(ev.metadata?.toProviderName);
      const toModel = asTrimmedString(ev.metadata?.toModel);
      const toLabel = toName && toModel ? `${toName} (${toModel})` : toName;
      const sameProvider = Boolean(fromId && toId && fromId === toId);
      return {
        kind: "system_notice",
        icon: "switch",
        tone: "warn",
        label: toLabel
          ? (sameProvider
            ? tr("模型已自动切换至「{provider}」", "Model auto-switched to \"{provider}\"", { provider: toLabel })
            : tr("引擎已自动切换至「{provider}」", "Runtime auto-switched to \"{provider}\"", { provider: toLabel }))
          : ev.title,
        ...(ev.body ? { detail: ev.body } : {}),
        displayAt: ev.at,
      };
    }

    if (
      ev.metadata?.systemNotice === "planned_restart_resumed"
      || ev.metadata?.systemNotice === "abnormal_exit_resumed"
    ) {
      const fallbackLabel = ev.metadata?.systemNotice === "planned_restart_resumed"
        ? tr("已更新至新版本，已自动续跑", "Updated to new version; auto-resumed")
        : tr("已从异常中断恢复，已继续运行", "Recovered from unexpected interruption; resumed");
      const label = ev.title?.trim() || fallbackLabel;
      const detail = ev.body?.trim();
      return {
        kind: "system_notice",
        icon: "resume",
        tone: "accent",
        label,
        ...(detail && detail !== label ? { detail } : {}),
        displayAt: asNumber(ev.metadata?.displayAt) ?? ev.at,
      };
    }

    if (ev.metadata?.systemNotice === "async_command_unknown") {
      const label = asTrimmedString(ev.metadata.asyncCommandLabel) || tr("后台命令", "Background command");
      const id = asTrimmedString(ev.metadata.asyncCommandJobId) ?? "";
      return {
        kind: "system_notice",
        icon: "alert",
        tone: "warn",
        label: tr("后台命令结果待核实（{label}）", "Check background command result ({label})", { label }),
        detail: tr(
          "重启后无法确认命令是否已结束。请先核对日志、进程和实际产物，避免重复执行。{id}",
          "The command may still be running after restart. Check logs, processes and output before running it again. {id}",
          { id },
        ),
        displayAt: ev.at,
      };
    }

    if (ev.metadata?.systemNotice === "finalizing" || (!ev.fromAgentId && ev.title.startsWith("进入最终汇总："))) {
      return {
        kind: "system_notice",
        icon: "spark",
        tone: "accent",
        label: tr("全部子步骤已完成，进入最终汇总", "All substeps completed; starting final summary"),
        ...(ev.body ? { detail: ev.body } : {}),
        displayAt: ev.at,
      };
    }

    if (ev.metadata?.systemNotice === "review_escalated" || ev.title.startsWith("已升级人工处理：")) {
      const reviewId = asTrimmedString(ev.metadata?.reviewId);
      const hasEscalatedReview = timeline.some(
        (other) => other.kind === "review"
          && other.subKind === "escalated"
          && ((reviewId && other.id === `review:${reviewId}`) || (ev.taskId && other.taskId === ev.taskId)),
      );
      if (hasEscalatedReview) return { kind: "hidden" };
      return {
        kind: "system_notice",
        icon: "alert",
        tone: "warn",
        label: ev.title,
        ...(ev.body && ev.body !== ev.title ? { detail: ev.body } : {}),
        displayAt: ev.at,
      };
    }

    const actor = agentName(ev.fromAgentId);
    const label = ev.title?.trim() || ev.body?.trim() || tr("进度同步", "Progress update");
    return {
      kind: "system_notice",
      icon: "info",
      tone: "muted",
      ...(actor ? { actorText: actor } : {}),
      label,
      ...(ev.body?.trim() && ev.body.trim() !== label ? { detail: ev.body.trim() } : {}),
      displayAt: ev.at,
    };
  }

  if (ev.subKind === "delegate") {
    if (isPlannedSubtaskDispatch(ev)) return { kind: "hidden" };
    const isRootDispatch = !ev.taskId || ev.taskId === ctx.rootTaskId;
    if (isRootDispatch) {
      if (!ev.fromAgentId || ev.fromAgentId === ev.toAgentId) {
        return { kind: "hidden" };
      }
      const from = agentName(ev.fromAgentId) ?? tr("伙伴", "Partner");
      const to = agentName(ev.toAgentId) ?? tr("负责人", "Owner");
      return {
        kind: "system_notice",
        icon: "branch",
        tone: "accent",
        label: tr("{from} 已将此任务指派给 {to}", "{from} assigned this task to {to}", { from, to }),
        displayAt: ev.at,
      };
    }
    const stepName = ev.title.replace(/^分工子任务：/, "").trim() || ev.title;
    const to = agentName(ev.toAgentId);
    return {
      kind: "system_notice",
      icon: "branch",
      tone: "accent",
      label: to
        ? tr("指派子步骤「{step}」→ {to}", "Assigned substep \"{step}\" → {to}", { step: stepName, to })
        : tr("指派子步骤「{step}」", "Assigned substep \"{step}\"", { step: stepName }),
      ...(ev.body?.trim() ? { detail: ev.body.trim() } : {}),
      displayAt: ev.at,
    };
  }

  if (ev.subKind === "handoff") {
    if (ev.metadata?.systemNotice === "matter_owner_changed") {
      const to = agentName(ev.toAgentId);
      return {
        kind: "system_notice",
        icon: "switch",
        tone: "accent",
        label: to ? tr("{to} 已接任任务负责人", "{to} is now the task owner", { to }) : ev.title,
        ...(ev.metadata?.ownerChangeSource !== "user" && ev.body?.trim() ? { detail: ev.body.trim() } : {}),
        displayAt: asNumber(ev.metadata?.displayAt) ?? ev.at,
      };
    }
    if (ev.metadata?.systemNotice === "subtask_reassigned" || (!ev.fromAgentId && ev.title.startsWith("步骤已改派给"))) {
      return {
        kind: "system_notice",
        icon: "switch",
        tone: "accent",
        label: ev.title,
        ...(ev.body && ev.body !== ev.title ? { detail: ev.body } : {}),
        displayAt: asNumber(ev.metadata?.displayAt) ?? ev.at,
      };
    }
    const wokenTaskId = asTrimmedString(ev.metadata?.wokenTaskId);
    const hasWokenTurn = Boolean(
      ev.metadata?.matterRelay === true
      || (wokenTaskId && timeline.some((other) => other.kind === "subtask_event" && other.taskId === wokenTaskId)),
    );
    if (hasWokenTurn) {
      const from = agentName(ev.fromAgentId);
      const to = agentName(ev.toAgentId);
      const relayIntent = asTrimmedString(ev.metadata?.relayIntent);
      const isReturn = ev.metadata?.autoReturn === true
        || relayIntent === "report_back"
        || relayIntent === "revision";
      const fromProvId = asTrimmedString(ev.metadata?.relayFromProviderId);
      const toProvId = asTrimmedString(ev.metadata?.relayToProviderId);
      const toModel = asTrimmedString(ev.metadata?.relayToModel);
      const returnToProvId = asTrimmedString(ev.metadata?.returnToProviderId);
      const resolveEngineLabel = (provId?: string, model?: string): string | undefined => {
        if (!provId) return undefined;
        const prov = ctx.providersById?.get(provId);
        const base = prov
          ? (findRuntimeCatalogEntry(prov as Parameters<typeof findRuntimeCatalogEntry>[0])?.shortName ?? prov.name ?? prov.id)
          : provId;
        const compactModel = model ? formatCompactModelLabel(model) : "";
        if (compactModel && !compactModel.toLowerCase().includes(base.toLowerCase())) {
          return `${base} · ${compactModel}`;
        }
        return base;
      };
      const fromEngine = resolveEngineLabel(fromProvId);
      const toEngine = resolveEngineLabel(toProvId, toModel);
      const isCrossEngine = Boolean(fromEngine || toEngine || returnToProvId || (ev.fromAgentId && ev.fromAgentId === ev.toAgentId));
      const hasWokenSubtaskInThread = Boolean(
        wokenTaskId && timeline.some((other) => other.kind === "subtask_event" && other.taskId === wokenTaskId),
      );
      if (isCrossEngine && hasWokenSubtaskInThread) {
        // Outbound delegated sub-agent turns render as an inline collapsible sub-agent card,
        // and auto-return report_back turns resume the main brain seamlessly — hide both split notices.
        if ((returnToProvId && !isReturn) || (isReturn && ev.metadata?.autoReturn === true)) {
          return { kind: "hidden" };
        }
      }

      let label: string;
      let icon: SystemNoticeIcon = "info";
      let tone: SystemNoticeTone = "muted";
      if (isCrossEngine) {
        icon = "switch";
        tone = "muted";
        const sameEngineBase = Boolean(fromProvId && toProvId && fromProvId === toProvId);
        if (isReturn) {
          label = fromEngine && toEngine && !sameEngineBase
            ? tr("已切回 {to}", "Returned to {to}", { to: toEngine })
            : toEngine
              ? tr("已切回 {to}", "Returned to {to}", { to: toEngine })
              : tr("已切回原引擎", "Returned to original engine");
        } else {
          label = fromEngine && toEngine && !sameEngineBase
            ? `${fromEngine} → ${toEngine}`
            : toEngine
              ? tr("已交由 {to} 处理", "Handed off to {to}", { to: toEngine })
              : tr("已转交处理", "Handed off");
        }
      } else {
        label = from && to && ev.fromAgentId !== ev.toAgentId
          ? (isReturn
            ? tr("{from} 将结果交回 {to} 处理", "{from} returned results to {to}", { from, to })
            : tr("{from} 邀请 {to} 处理", "{from} invited {to} to handle", { from, to }))
          : (ev.title || tr("已转交处理", "Handed off"));
      }
      const detailParts = [
        ev.title && !ev.title.startsWith("邀请「") ? ev.title : "",
        ev.body?.trim() && ev.body.trim() !== ev.title ? ev.body.trim() : "",
      ].filter(Boolean);
      return {
        kind: "system_notice",
        icon,
        tone,
        label,
        ...(detailParts.length > 0 ? { detail: detailParts.join("\n\n") } : {}),
        displayAt: asNumber(ev.metadata?.displayAt) ?? ev.at,
      };
    }
    return { kind: "agent_message", badge: { label: tr("任务交接", "Handoff"), tone: "accent" } };
  }

  if (ev.subKind === "failure_report") {
    const rawLabel = ev.title?.trim() || tr("子步骤执行受阻", "Substep blocked");
    const label = rawLabel.replace(
      /^子步骤受阻（第\s*(\d+\/\d+)\s*次自救）：/,
      tr("子步骤执行受阻，正在排查恢复（第 $1 次）：", "Substep blocked; investigating recovery (attempt $1): "),
    );
    return {
      kind: "system_notice",
      icon: "alert",
      tone: "warn",
      label,
      ...(ev.body?.trim() ? { detail: ev.body.trim() } : {}),
      displayAt: ev.at,
    };
  }

  if (ev.subKind === "recovery_action") {
    const rawLabel = ev.title?.trim() || tr("已自动调整后续步骤", "Automatically adjusted next steps");
    const label = rawLabel
      .replace(/^负责人自救（更换执行人）：/, tr("已改派执行人并重试：", "Reassigned and retried: "))
      .replace(/^负责人自救（补充思路重试）：/, tr("已补充思路并重试：", "Retried with updated approach: "));
    return {
      kind: "system_notice",
      icon: "retry",
      tone: "accent",
      label,
      ...(ev.body?.trim() ? { detail: ev.body.trim() } : {}),
      displayAt: ev.at,
    };
  }

  if (ev.subKind === "review_request") {
    const isSystemDispatch = ev.metadata?.systemReviewDispatch === true
      || ev.metadata?.matterRelay === true
      || ev.metadata?.crossEngine !== undefined
      || SYSTEM_REVIEW_PROMPT_LEGACY_RE.test((ev.body || "").trim());
    if (isSystemDispatch) {
      const from = agentName(ev.fromAgentId);
      const to = agentName(ev.toAgentId);
      const fromProvId = asTrimmedString(ev.metadata?.relayFromProviderId);
      const toProvId = asTrimmedString(ev.metadata?.relayToProviderId) ?? asTrimmedString(ev.metadata?.reviewerProviderId);
      const toModel = asTrimmedString(ev.metadata?.relayToModel);
      const returnToProvId = asTrimmedString(ev.metadata?.returnToProviderId);
      const resolveEngineLabel = (provId?: string, model?: string): string | undefined => {
        if (!provId) return undefined;
        const prov = ctx.providersById?.get(provId);
        const base = prov
          ? (findRuntimeCatalogEntry(prov as Parameters<typeof findRuntimeCatalogEntry>[0])?.shortName ?? prov.name ?? prov.id)
          : provId;
        const compactModel = model ? formatCompactModelLabel(model) : "";
        if (compactModel && !compactModel.toLowerCase().includes(base.toLowerCase())) {
          return `${base} · ${compactModel}`;
        }
        return base;
      };
      const fromEngine = resolveEngineLabel(fromProvId);
      const toEngine = resolveEngineLabel(toProvId, toModel);
      const isCrossEngine = Boolean(fromEngine || toEngine || returnToProvId || !from || !to || ev.fromAgentId === ev.toAgentId);
      const wokenReviewId = asTrimmedString(ev.metadata?.wokenTaskId) ?? asTrimmedString(ev.metadata?.reviewTaskId);
      const hasWokenReviewInThread = Boolean(
        wokenReviewId && timeline.some((other) => other.kind === "subtask_event" && other.taskId === wokenReviewId),
      );
      if (isCrossEngine && returnToProvId && hasWokenReviewInThread) {
        return { kind: "hidden" };
      }

      let label: string;
      let icon: SystemNoticeIcon = "info";
      let tone: SystemNoticeTone = "muted";
      if (isCrossEngine) {
        icon = "switch";
        tone = "muted";
        const sameEngineBase = Boolean(fromProvId && toProvId && fromProvId === toProvId);
        label = fromEngine && toEngine && !sameEngineBase
          ? `${fromEngine} → ${toEngine}`
          : toEngine
            ? tr("已交由 {to} 处理", "Handed off to {to}", { to: toEngine })
            : tr("已转交处理", "Handed off");
      } else {
        label = tr("{from} 邀请 {to} 处理", "{from} invited {to} to handle", { from, to });
      }
      const detailParts = [
        ev.title && !ev.title.startsWith("邀请「") ? ev.title : "",
        ev.body?.trim() && ev.body.trim() !== ev.title ? ev.body.trim() : "",
      ].filter(Boolean);
      return {
        kind: "system_notice",
        icon,
        tone,
        label,
        ...(detailParts.length > 0 ? { detail: detailParts.join("\n\n") } : {}),
        displayAt: asNumber(ev.metadata?.displayAt) ?? ev.at,
      };
    }
    return { kind: "agent_message" };
  }

  if (ev.subKind === "review_verdict") {
    const reviewId = asTrimmedString(ev.metadata?.reviewId);
    const hasMatchingReview = timeline.some(
      (other) => other.kind === "review"
        && other.subKind !== "pending"
        && ((reviewId && other.id === `review:${reviewId}`) || (ev.taskId && other.taskId === ev.taskId)),
    );
    if (hasMatchingReview) {
      return { kind: "hidden" };
    }
    return { kind: "agent_message", badge: { label: tr("审校结论", "Review Verdict"), tone: "purple" } };
  }

  if (ev.subKind === "question") {
    return { kind: "agent_message", badge: { label: tr("内部求助", "Internal Question"), tone: "purple" } };
  }

  if (ev.subKind === "answer") {
    return { kind: "agent_message", badge: { label: tr("内部答复", "Internal Reply"), tone: "purple" } };
  }

  return {
    kind: "agent_message",
    badge: { label: ev.subKind, tone: "muted" },
  };
}

/**
 * Group matter documents onto the specific visible thread turn entry whose run
 * produced or last updated each document (`doc.sourceRunId`).
 *
 * Documents without a `sourceRunId` (e.g. manually created in the sidebar) or
 * whose run is no longer represented by a visible turn are intentionally
 * omitted from the inline thread stream — they remain accessible via the
 * header `文档 (N)` action and right-hand Document Sidebar, never hoisted
 * above the initial user prompt.
 */
export function groupMatterDocsByThreadEntry(params: {
  documents: readonly MatterDocument[];
  entries: readonly ({
    id: string;
    kind: string;
    item?: MatterTimelineItem;
  })[];
  rootTaskId: string;
  rootRunId?: string;
  runsByTask: Record<string, MatterRunSummary>;
  presentationCtx?: MatterTimelinePresentationContext;
}): Map<string, MatterDocument[]> {
  const result = new Map<string, MatterDocument[]>();
  const {
    documents,
    entries,
    rootTaskId,
    rootRunId,
    runsByTask,
    presentationCtx,
  } = params;
  if (documents.length === 0 || entries.length === 0) return result;

  const ownerEntryByRunId = new Map<string, string>();
  const resolvedRootRunId = runsByTask[rootTaskId]?.runId ?? rootRunId;

  // Pass 1: primary turn ownership (lead root turn, follow-up turns, subtask completion turns).
  for (const entry of entries) {
    if (entry.kind === "root_report" || entry.kind === "root_terminal" || entry.kind === "root_interim") {
      if (resolvedRootRunId) ownerEntryByRunId.set(resolvedRootRunId, entry.id);
      if (rootRunId && rootRunId !== resolvedRootRunId) ownerEntryByRunId.set(rootRunId, entry.id);
      continue;
    }
    if (entry.kind !== "timeline" || !entry.item) continue;
    const item = entry.item;
    const taskId = item.taskId;
    if (!taskId) continue;
    if (item.kind === "followup") {
      const runId = runsByTask[taskId]?.runId;
      if (runId) ownerEntryByRunId.set(runId, entry.id);
      continue;
    }
    if (item.kind === "subtask_event" && taskId !== rootTaskId) {
      const runId = runsByTask[taskId]?.runId;
      if (runId && !ownerEntryByRunId.has(runId)) {
        ownerEntryByRunId.set(runId, entry.id);
      }
    }
  }

  // Pass 2: secondary ownership for visible subtask agent_message entries (handoff/report/review)
  // when a subtask has not emitted a `subtask_event` entry. Later entries win so the document
  // sits beneath the subtask's latest deliverable.
  const secondaryOwnerByRunId = new Map<string, string>();
  const ctx: MatterTimelinePresentationContext = presentationCtx ?? { rootTaskId };
  for (const entry of entries) {
    if (entry.kind !== "timeline" || !entry.item) continue;
    const item = entry.item;
    const taskId = item.taskId;
    if (!taskId || taskId === rootTaskId || item.kind === "followup" || item.kind === "subtask_event") continue;
    const runId = runsByTask[taskId]?.runId;
    if (!runId || ownerEntryByRunId.has(runId)) continue;
    const presentation = classifyMatterTimelineItem(item, ctx);
    if (presentation.kind === "agent_message") {
      secondaryOwnerByRunId.set(runId, entry.id);
    }
  }

  for (const [runId, entryId] of secondaryOwnerByRunId) {
    ownerEntryByRunId.set(runId, entryId);
  }

  for (const doc of documents) {
    const sourceRunId = doc.sourceRunId?.trim();
    if (!sourceRunId) continue;
    const entryId = ownerEntryByRunId.get(sourceRunId);
    if (!entryId) continue;
    const list = result.get(entryId) ?? [];
    list.push(doc);
    result.set(entryId, list);
  }

  return result;
}

export type RootInterimBody =
  | { kind: "status_note"; text: string }
  | { kind: "summary"; text: string }
  | null;

/**
 * Resolve what body (if any) should appear beneath the owner header in a `root_interim` turn:
 * - While the root run is actively executing with a live trace (`思考中 · X 秒`), omit
 *   `matter.bossSummary` so system status strings (e.g. "已更新至新版本，已自动续跑") never
 *   masquerade as an assistant reply paragraph — matching `followup` and `subtask_event` turns.
 * - While the root task is queued/running without a trace yet, show a muted status note.
 * - When the root task is not actively running (e.g. waiting on async work with no report text),
 *   fall back to `matter.bossSummary`.
 */
export function resolveRootInterimBody(params: {
  isRootActive: boolean;
  hasRootRun: boolean;
  taskStatus: BackgroundTask["status"];
  bossSummary?: string | null;
}): RootInterimBody {
  if (params.isRootActive) {
    if (params.hasRootRun) return null;
    return {
      kind: "status_note",
      text: params.taskStatus === "queued"
        ? tr("排队等待开始处理…", "Queued and waiting to start…")
        : tr("正在处理中…", "Processing…"),
    };
  }
  const summary = params.bossSummary?.trim();
  return summary ? { kind: "summary", text: summary } : null;
}
