import { withoutWorkbenchReference } from "../../packages/agent/workbench-reference.ts";
import type {
  Artifact,
  BackgroundTask,
  MatterRunSummary,
  MatterTimelineItem,
} from "../../packages/agent/protocol.ts";
import { tr } from "./i18n.ts";
import { isSyntheticBossInstructionItem } from "./matter-thread-presentation.ts";

const LEGACY_ATTACHMENT_SUFFIX_RE = /(?:\r?\n){1,2}\[附件[：:][^\]]+\]\s*$/u;
const LEGACY_ATTACHMENT_ONLY_RE = /^\[附件[：:][^\]]+\]\s*$/u;
const SYNTHETIC_ATTACHMENT_PROMPT_RE = /^(?:附上\s+.+?，请结合这些文件继续推进。|请结合附件继续推进。)$/u;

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

export interface MatterQueuedFollowupItem {
  taskId: string;
  followupItemId: string;
  mailItemId?: string;
  text: string;
  rawText: string;
  displaySummary: string;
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
    const displaySummary = text || attachmentSummary || followup.title?.trim() || tr("排队补充要求", "Queued follow-up");
    const isSynthetic = linkedMail ? isSyntheticBossInstructionItem(linkedMail) : false;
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
