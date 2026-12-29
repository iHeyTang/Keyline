import { withoutWorkbenchReference } from "../../packages/agent/workbench-reference.ts";
import type {
  Artifact,
  BackgroundTask,
  MatterRunSummary,
  MatterTimelineItem,
} from "../../packages/agent/protocol.ts";
import { tr } from "./i18n.ts";
import {
  classifyMatterTimelineItem,
  isSyntheticBossInstructionItem,
} from "./matter-thread-presentation.ts";

const LEGACY_ATTACHMENT_SUFFIX_RE = /(?:\r?\n){1,2}\[附件[：:][^\]]+\]\s*$/u;
const LEGACY_ATTACHMENT_ONLY_RE = /^\[附件[：:][^\]]+\]\s*$/u;
const SYNTHETIC_ATTACHMENT_PROMPT_RE = /^(?:附上\s+.+?，请结合这些文件继续推进。|请结合附件继续推进。)$/u;
const ALREADY_RESUMED_SUFFIX_RE = /[，,]\s*(?:已自动(?:续跑|唤醒(?:处理|排查)?)|已自动续跑任务)\s*$/u;
const ASYNC_CMD_LABEL_LINE_RE = /^-\s*任务标签[：:]\s*(.+?)(?:\s*[（(]jobId:[^)）]+[)）])?\s*$/mu;
const ASYNC_CMD_DURATION_RE = /(?:总耗时|耗时)\s*([^\n，,）)]+)/u;
const ASYNC_CMD_TIMEOUT_RE = /超过\s*(\d+s)/u;
const ASYNC_CMD_EXIT_CODE_RE = /(?:exitCode=|退出码\s*)(-?\d+)/u;
const ASYNC_WAKEUP_LABEL_LINE_RE = /^-\s*监听名称[：:]\s*(.+?)(?:\s*[（(]watchId:[^)）]+[)）])?\s*$/mu;

/**
 * Strips redundant legacy `[附件：...]` suffix or auto-generated attachment placeholder text
 * when structured attachments are rendered alongside a user message or queued dock row.
 */
export function stripLegacyAttachmentDisplayText(
  text: string,
  hasAttachments: boolean,
  emptyTextFlag?: boolean,
): string {
  text = withoutWorkbenchReference(text);
  if (!hasAttachments) return text;
  if (emptyTextFlag) return "";
  const trimmed = text.trim();
  if (!trimmed) return "";
  if (LEGACY_ATTACHMENT_ONLY_RE.test(trimmed) || SYNTHETIC_ATTACHMENT_PROMPT_RE.test(trimmed)) {
    return "";
  }
  return trimmed.replace(LEGACY_ATTACHMENT_SUFFIX_RE, "").trimEnd();
}

export type MatterQueuedBadgeTone = "accent" | "warn" | "muted";

export interface MatterQueuedFollowupItem {
  taskId: string;
  followupItemId: string;
  mailItemId?: string;
  text: string;
  rawText: string;
  displaySummary: string;
  expandedDetail?: string;
  sourceBadge?: { label: string; tone: MatterQueuedBadgeTone };
  metaHint?: string;
  attachments: Artifact[];
  attachmentNames: string[];
  createdAt: number;
  interveningAgentId?: string;
  isSynthetic: boolean;
  canRestoreToComposer: boolean;
}

export interface MatterQueueDockState {
  queuedItems: MatterQueuedFollowupItem[];
  visibleTimeline: MatterTimelineItem[];
  hiddenTimelineItemIds: Set<string>;
}

export function resolveFollowupTimelineStatus(ev: MatterTimelineItem): BackgroundTask["status"] {
  if (typeof ev.metadata?.status === "string") {
    return ev.metadata.status as BackgroundTask["status"];
  }
  if (ev.subKind === "followup_completed") return "completed";
  if (ev.subKind === "followup_running") return "running";
  if (ev.subKind === "followup_queued") return "queued";
  if (ev.subKind === "followup_failed") return "failed";
  if (ev.subKind === "followup_stopped") return "stopped";
  return "interrupted";
}

export function isSwitchingFollowupTimelineItem(ev: MatterTimelineItem): boolean {
  return ev.metadata?.deliveryMode === "interrupt" || ev.metadata?.switching === true;
}

/**
 * Resolves whether the Matter's lead partner currently has an active turn blocking
 * new default follow-ups (root turn, follow-up, or a running subtask/review assigned
 * to the owner partner itself — while keeping peer-only subtasks non-blocking).
 */
export function resolveHasActiveMatterLeadTurn(params: {
  xrayHasActiveLeadTurn?: boolean;
  rootTaskStatus?: BackgroundTask["status"];
  ownerAgentId?: string | null;
  timeline?: readonly MatterTimelineItem[];
  runsByTask?: Record<string, MatterRunSummary>;
}): boolean {
  if (params.xrayHasActiveLeadTurn || params.rootTaskStatus === "running") {
    return true;
  }
  const timeline = params.timeline ?? [];
  const ownerAgentId = params.ownerAgentId?.trim() || undefined;
  for (const ev of timeline) {
    if (ev.kind === "followup" && (ev.subKind === "followup_running" || ev.metadata?.status === "running")) {
      return true;
    }
    if (ev.kind === "subtask_event" && ownerAgentId) {
      const status = typeof ev.metadata?.status === "string" ? ev.metadata.status : undefined;
      const isRunning = status === "running" || ev.subKind === "running" || ev.subKind === "review_running";
      if (!isRunning) continue;
      const runAgentId = ev.taskId ? params.runsByTask?.[ev.taskId]?.agentId : undefined;
      if ((ev.fromAgentId ?? runAgentId) === ownerAgentId) {
        return true;
      }
    }
  }
  return false;
}

function isFollowupTriggerMail(ev: MatterTimelineItem): boolean {
  return ev.kind === "mail"
    && ev.subKind === "boss_instruction"
    && !ev.metadata?.approvalId
    && !ev.metadata?.reviewTaskId
    && ev.metadata?.deliveryMode !== "steer";
}

function isDockedQueuedFollowup(
  ev: MatterTimelineItem,
  runsByTask?: Record<string, MatterRunSummary>,
): boolean {
  if (ev.kind !== "followup" || !ev.taskId) return false;
  if (resolveFollowupTimelineStatus(ev) !== "queued") return false;
  if (isSwitchingFollowupTimelineItem(ev)) return false;
  if (runsByTask?.[ev.taskId]) return false;
  return true;
}

function isCancelledWhileQueuedFollowup(
  ev: MatterTimelineItem,
  runsByTask?: Record<string, MatterRunSummary>,
): boolean {
  if (ev.kind !== "followup" || !ev.taskId) return false;
  if (resolveFollowupTimelineStatus(ev) !== "stopped") return false;
  if (ev.body.trim().length > 0) return false;
  if (runsByTask?.[ev.taskId]) return false;
  return ev.metadata?.error === "已取消排队";
}

function readTimelineCreatedAt(ev: MatterTimelineItem): number {
  if (typeof ev.metadata?.createdAt === "number" && Number.isFinite(ev.metadata.createdAt)) {
    return ev.metadata.createdAt;
  }
  if (typeof ev.metadata?.displayAt === "number" && Number.isFinite(ev.metadata.displayAt)) {
    return ev.metadata.displayAt;
  }
  return ev.at;
}

function readAttachmentNames(mail: MatterTimelineItem | undefined): string[] {
  const raw = mail?.metadata?.attachmentNames;
  if (!Array.isArray(raw)) return [];
  return raw.filter((name): name is string => typeof name === "string" && name.trim().length > 0);
}

function buildAttachmentFallbackSummary(attachments: readonly Artifact[], attachmentNames: readonly string[]): string {
  if (attachments.length > 0) {
    const allImages = attachments.every((att) => /^image\//i.test(att.mimeType));
    if (allImages) {
      return attachments.length === 1
        ? tr("附上 1 张图片", "1 image attached")
        : tr("附上 {count} 张图片", "{count} images attached", { count: attachments.length });
    }
    return attachments.length === 1
      ? tr("附上 {name}", "Attached {name}", { name: attachments[0]!.name })
      : tr("附上 {count} 个附件", "{count} attachments", { count: attachments.length });
  }
  if (attachmentNames.length > 0) {
    return attachmentNames.length === 1
      ? tr("附上 {name}", "Attached {name}", { name: attachmentNames[0]! })
      : tr("附上 {count} 个附件", "{count} attachments", { count: attachmentNames.length });
  }
  return "";
}

function asTrimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function stripAlreadyResumedSuffix(text: string): string {
  return text.replace(ALREADY_RESUMED_SUFFIX_RE, "").trim();
}

function firstNonEmptyLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

function buildSyntheticQueuedPresentation(
  linkedMail: MatterTimelineItem,
  rawText: string,
  followupTitle?: string,
): {
  displaySummary: string;
  sourceBadge: { label: string; tone: MatterQueuedBadgeTone };
  metaHint?: string;
  expandedDetail?: string;
} {
  const meta = linkedMail.metadata;
  const triggerKind = asTrimmedString(meta?.triggerKind);
  const triggerLabel = asTrimmedString(meta?.triggerLabel);
  const withDetail = (
    displaySummary: string,
    sourceBadge: { label: string; tone: MatterQueuedBadgeTone },
    metaHint?: string,
  ) => ({
    displaySummary,
    sourceBadge,
    ...(metaHint ? { metaHint } : {}),
    ...(rawText && rawText !== displaySummary ? { expandedDetail: rawText } : {}),
  });

  if (triggerKind === "async_subagent_completed" || rawText.startsWith("【Keyline 跨引擎异步子代理完成通知】")) {
    const rawStatus = asTrimmedString(meta?.asyncSubagentStatus);
    const subStatus = rawStatus
      || (/超时终止/.test(rawText) ? "timed_out" : /执行失败/.test(rawText) ? "failed" : "completed");
    const sourceBadge: { label: string; tone: MatterQueuedBadgeTone } = subStatus === "failed"
      ? { label: tr("子代理失败", "Sub-agent failed"), tone: "warn" }
      : subStatus === "timed_out"
        ? { label: tr("子代理超时", "Sub-agent timed out"), tone: "warn" }
        : { label: tr("子代理完成", "Sub-agent done"), tone: "accent" };
    const providerName = asTrimmedString(meta?.asyncSubagentProviderName);
    const subTitle = asTrimmedString(meta?.asyncSubagentTitle);
    const cleanedTrigger = triggerLabel ? stripAlreadyResumedSuffix(triggerLabel) : undefined;
    const displaySummary = subTitle
      ? (providerName ? `${providerName} · ${subTitle}` : subTitle)
      : (cleanedTrigger || tr("跨引擎异步子代理已结束", "Async sub-agent finished"));
    const metaParts: string[] = [];
    if (meta?.asyncSubagentDetached === true) metaParts.push(tr("自动转后台", "Auto-detached"));
    if (typeof meta?.asyncSubagentStepCount === "number" && meta.asyncSubagentStepCount > 0) {
      metaParts.push(tr("{n} 步", "{n} steps", { n: meta.asyncSubagentStepCount }));
    }
    return withDetail(displaySummary, sourceBadge, metaParts.length > 0 ? metaParts.join(" · ") : undefined);
  }

  if (triggerKind === "async_command_completed" || rawText.startsWith("【Keyline 异步后台命令完成通知】")) {
    const rawStatus = asTrimmedString(meta?.asyncCommandStatus);
    const cmdStatus = rawStatus
      || (/超时终止/.test(rawText) ? "timed_out" : /执行失败/.test(rawText) ? "failed" : "completed");
    const sourceBadge: { label: string; tone: MatterQueuedBadgeTone } = cmdStatus === "failed"
      ? { label: tr("命令失败", "Cmd failed"), tone: "warn" }
      : cmdStatus === "timed_out"
        ? { label: tr("命令超时", "Cmd timed out"), tone: "warn" }
        : { label: tr("命令完成", "Cmd done"), tone: "accent" };

    const cmdLabel = asTrimmedString(meta?.asyncCommandLabel)
      || rawText.match(ASYNC_CMD_LABEL_LINE_RE)?.[1]?.trim();
    const cleanedTrigger = triggerLabel ? stripAlreadyResumedSuffix(triggerLabel) : undefined;
    const displaySummary = cmdLabel
      || cleanedTrigger
      || (cmdStatus === "failed"
        ? tr("后台命令执行失败", "Background command failed")
        : cmdStatus === "timed_out"
          ? tr("后台命令超时终止", "Background command timed out")
          : tr("后台命令已完成", "Background command completed"));

    let metaHint: string | undefined;
    if (cmdLabel) {
      const metaParts: string[] = [];
      const exitCode = typeof meta?.asyncCommandExitCode === "number" && Number.isFinite(meta.asyncCommandExitCode)
        ? meta.asyncCommandExitCode
        : (() => {
            const m = (triggerLabel ?? rawText).match(ASYNC_CMD_EXIT_CODE_RE);
            return m ? Number(m[1]) : undefined;
          })();
      if (cmdStatus === "failed" && exitCode !== undefined && Number.isFinite(exitCode)) {
        metaParts.push(tr("退出码 {code}", "exit {code}", { code: exitCode }));
      }
      if (cmdStatus === "timed_out") {
        const timeoutLimit = (triggerLabel ?? rawText).match(ASYNC_CMD_TIMEOUT_RE)?.[1]?.trim();
        if (timeoutLimit) {
          metaParts.push(tr("超过 {limit}", "> {limit}", { limit: timeoutLimit }));
        }
      }
      const duration = (triggerLabel ?? rawText).match(ASYNC_CMD_DURATION_RE)?.[1]?.trim();
      if (duration) {
        metaParts.push(tr("耗时 {duration}", "{duration}", { duration }));
      }
      if (metaParts.length > 0) {
        metaHint = metaParts.join(" · ");
      }
    }

    return withDetail(displaySummary, sourceBadge, metaHint);
  }

  if (triggerKind === "async_wakeup_triggered" || rawText.startsWith("【Keyline 长周期异步唤醒通知】")) {
    const reason = asTrimmedString(meta?.wakeupTriggerReason)
      || (/超时唤醒/.test(rawText) ? "timeout" : /探测异常/.test(rawText) ? "error_threshold" : undefined);
    const sourceBadge: { label: string; tone: MatterQueuedBadgeTone } = reason === "timeout"
      ? { label: tr("监听超时", "Watch timed out"), tone: "warn" }
      : reason === "error_threshold"
        ? { label: tr("监听异常", "Watch failed"), tone: "warn" }
        : { label: tr("异步唤醒", "Auto wake"), tone: "accent" };

    const watchLabel = asTrimmedString(meta?.wakeupWatchLabel)
      || rawText.match(ASYNC_WAKEUP_LABEL_LINE_RE)?.[1]?.trim();
    const cleanedTrigger = triggerLabel ? stripAlreadyResumedSuffix(triggerLabel) : undefined;
    const displaySummary = watchLabel
      || cleanedTrigger
      || (reason === "timeout" || reason === "error_threshold"
        ? tr("异步监听异常或超时", "Async watch failed or timed out")
        : tr("异步监听已命中", "Async watch triggered"));

    return withDetail(displaySummary, sourceBadge);
  }

  if (triggerKind === "silent_continuity_advance" || meta?.silentContinuity === true) {
    const nextStepLabel = asTrimmedString(meta?.nextStepLabel);
    const displaySummary = (triggerLabel ? stripAlreadyResumedSuffix(triggerLabel) : "")
      || (nextStepLabel ? tr("自动继续：{step}", "Continue: {step}", { step: nextStepLabel }) : "")
      || tr("自动衔接下一步", "Auto-continuing next step");
    return withDetail(displaySummary, { label: tr("自动衔接", "Auto next"), tone: "muted" });
  }

  if (triggerKind === "auto_resume_dependency" || triggerKind === "auto_resume_schedule") {
    const pres = classifyMatterTimelineItem(linkedMail, { rootTaskId: linkedMail.taskId ?? "" });
    const rawLabel = (pres.kind === "system_notice" ? pres.label : undefined)
      || triggerLabel
      || firstNonEmptyLine(rawText)
      || tr("自动续跑任务", "Auto-resume task");
    return withDetail(
      stripAlreadyResumedSuffix(rawLabel) || rawLabel,
      { label: tr("自动续跑", "Auto resume"), tone: "accent" },
    );
  }

  if (triggerKind === "signal_flow_wake") {
    const displaySummary = (triggerLabel ? stripAlreadyResumedSuffix(triggerLabel) : "")
      || firstNonEmptyLine(rawText)
      || followupTitle?.trim()
      || tr("订阅信号已触发", "Signal flow triggered");
    return withDetail(displaySummary, { label: tr("信号唤醒", "Signal wake"), tone: "accent" });
  }

  if (triggerKind === "trigger_handoff") {
    const displaySummary = triggerLabel
      || firstNonEmptyLine(rawText)
      || followupTitle?.trim()
      || tr("伙伴接手处理", "Partner handoff");
    return withDetail(displaySummary, { label: tr("交接处理", "Handoff"), tone: "accent" });
  }

  const classified = classifyMatterTimelineItem(linkedMail, { rootTaskId: linkedMail.taskId ?? "" });
  if (classified.kind === "system_notice") {
    const tone: MatterQueuedBadgeTone = classified.tone === "warn" || classified.tone === "error"
      ? "warn"
      : classified.tone === "accent" || classified.tone === "ready"
        ? "accent"
        : "muted";
    const summary = stripAlreadyResumedSuffix(classified.label) || classified.label;
    return withDetail(
      summary,
      { label: tr("自动续跑", "Auto"), tone },
      classified.note,
    );
  }

  const fallbackSummary = (triggerLabel ? stripAlreadyResumedSuffix(triggerLabel) : "")
    || firstNonEmptyLine(rawText)
    || followupTitle?.trim()
    || tr("系统自动唤醒", "Queued system wakeup");
  return withDetail(fallbackSummary, { label: tr("自动唤醒", "Auto"), tone: "muted" });
}

/**
 * Separates waiting queued follow-ups (and follow-ups cancelled before ever starting)
 * from the main Matter conversation timeline so queued instructions dock into the
 * composer toaster tray instead of polluting the chat stream with premature bubbles.
 */
export function extractMatterQueueDockState(params: {
  timeline: readonly MatterTimelineItem[];
  runsByTask?: Record<string, MatterRunSummary>;
  inputArtifactsById?: ReadonlyMap<string, Artifact>;
  artifactsById?: ReadonlyMap<string, Artifact>;
}): MatterQueueDockState {
  const { timeline, runsByTask, inputArtifactsById, artifactsById } = params;
  const followups = timeline.filter((ev) => ev.kind === "followup" && Boolean(ev.taskId));
  if (followups.length === 0) {
    return {
      queuedItems: [],
      visibleTimeline: [...timeline],
      hiddenTimelineItemIds: new Set<string>(),
    };
  }

  const triggerMails = timeline.filter(isFollowupTriggerMail);
  const mailByFollowupId = new Map<string, MatterTimelineItem>();
  const claimedMailIds = new Set<string>();

  for (const mail of triggerMails) {
    const linkedId = typeof mail.metadata?.followupTaskId === "string"
      ? mail.metadata.followupTaskId
      : undefined;
    if (linkedId && !mailByFollowupId.has(linkedId)) {
      mailByFollowupId.set(linkedId, mail);
      claimedMailIds.add(mail.id);
    }
  }

  // Legacy fallback when a historical boss_instruction mail lacks metadata.followupTaskId.
  for (const followup of followups) {
    const taskId = followup.taskId!;
    if (mailByFollowupId.has(taskId)) continue;
    const fAt = readTimelineCreatedAt(followup);
    let bestMail: MatterTimelineItem | undefined;
    let bestDelta = Number.POSITIVE_INFINITY;
    for (const mail of triggerMails) {
      if (claimedMailIds.has(mail.id)) continue;
      const mAt = readTimelineCreatedAt(mail);
      if (mAt <= fAt + 2_000) {
        const delta = Math.abs(fAt - mAt);
        if (!bestMail || delta <= bestDelta) {
          bestMail = mail;
          bestDelta = delta;
        }
      }
    }
    if (bestMail) {
      mailByFollowupId.set(taskId, bestMail);
      claimedMailIds.add(bestMail.id);
    }
  }

  const hiddenTimelineItemIds = new Set<string>();
  const queuedWithOrder: Array<{ seq: number; item: MatterQueuedFollowupItem }> = [];

  for (let i = 0; i < followups.length; i += 1) {
    const followup = followups[i]!;
    const taskId = followup.taskId!;
    const linkedMail = mailByFollowupId.get(taskId);

    if (isCancelledWhileQueuedFollowup(followup, runsByTask)) {
      hiddenTimelineItemIds.add(followup.id);
      if (linkedMail) hiddenTimelineItemIds.add(linkedMail.id);
      continue;
    }

    if (!isDockedQueuedFollowup(followup, runsByTask)) {
      continue;
    }

    hiddenTimelineItemIds.add(followup.id);
    if (linkedMail) hiddenTimelineItemIds.add(linkedMail.id);

    const seenAttachmentIds = new Set<string>();
    const attachments: Artifact[] = [];
    for (const artId of linkedMail?.artifactIds ?? []) {
      if (seenAttachmentIds.has(artId)) continue;
      const art = inputArtifactsById?.get(artId) ?? artifactsById?.get(artId);
      if (art) {
        seenAttachmentIds.add(artId);
        attachments.push(art);
      }
    }
    const attachmentNames = readAttachmentNames(linkedMail);
    const hasAttachments = attachments.length > 0 || attachmentNames.length > 0;
    const rawText = withoutWorkbenchReference(linkedMail?.body || linkedMail?.title || followup.title || "").trim();
    const text = stripLegacyAttachmentDisplayText(
      rawText,
      hasAttachments,
      linkedMail?.metadata?.emptyText === true,
    ).trim();
    const attachmentSummary = buildAttachmentFallbackSummary(attachments, attachmentNames);
    const isSynthetic = linkedMail ? isSyntheticBossInstructionItem(linkedMail) : false;
    const syntheticPresentation = isSynthetic && linkedMail
      ? buildSyntheticQueuedPresentation(linkedMail, rawText, followup.title)
      : undefined;
    const displaySummary = syntheticPresentation?.displaySummary
      || text
      || attachmentSummary
      || followup.title?.trim()
      || tr("排队补充要求", "Queued follow-up");
    const interveningAgentId = typeof linkedMail?.metadata?.interveningAgentId === "string"
      ? linkedMail.metadata.interveningAgentId
      : undefined;
    const createdAt = linkedMail ? readTimelineCreatedAt(linkedMail) : readTimelineCreatedAt(followup);

    queuedWithOrder.push({
      seq: i,
      item: {
        taskId,
        followupItemId: followup.id,
        ...(linkedMail ? { mailItemId: linkedMail.id } : {}),
        text,
        rawText,
        displaySummary,
        ...(syntheticPresentation?.expandedDetail ? { expandedDetail: syntheticPresentation.expandedDetail } : {}),
        ...(syntheticPresentation?.sourceBadge ? { sourceBadge: syntheticPresentation.sourceBadge } : {}),
        ...(syntheticPresentation?.metaHint ? { metaHint: syntheticPresentation.metaHint } : {}),
        attachments,
        attachmentNames,
        createdAt,
        ...(interveningAgentId ? { interveningAgentId } : {}),
        isSynthetic,
        canRestoreToComposer: Boolean(text) && !hasAttachments && !isSynthetic,
      },
    });
  }

  queuedWithOrder.sort((a, b) => (a.item.createdAt - b.item.createdAt) || (a.seq - b.seq));
  const visibleTimeline = hiddenTimelineItemIds.size > 0
    ? timeline.filter((ev) => !hiddenTimelineItemIds.has(ev.id))
    : [...timeline];

  return {
    queuedItems: queuedWithOrder.map((entry) => entry.item),
    visibleTimeline,
    hiddenTimelineItemIds,
  };
}
