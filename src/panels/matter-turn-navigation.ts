import type { Artifact, BackgroundTask, MatterTimelineItem } from "../../packages/agent/protocol.ts";
import { tr } from "../shared/i18n.ts";
import { detectAutonomousTriggerKind, isQuietChainContinuityNotice } from "../shared/matter-autonomous-work.ts";
import { resolveFollowupTimelineStatus, stripLegacyAttachmentDisplayText } from "../shared/matter-queue-dock.ts";
import { isFollowupTriggerInstructionItem, type MatterThreadEntry } from "../shared/matter-thread-order.ts";
import {
  classifyMatterTimelineItem,
  type MatterTimelinePresentation,
  type MatterTimelinePresentationContext,
} from "../shared/matter-thread-presentation.ts";
import type { NavigationTurn } from "./conversation-navigation.ts";

/** Prepare the user bubbles and their navigation entries together so hidden events never get anchors. */
export function prepareMatterTurns(
  task: BackgroundTask,
  entries: readonly MatterThreadEntry[],
  context: MatterTimelinePresentationContext,
  inputArtifacts: ReadonlyMap<string, Artifact>,
  artifacts: ReadonlyMap<string, Artifact>,
  includeRoot = true,
) {
  function preparePrompt(raw: string, ids?: readonly string[], emptyText?: boolean) {
    const attachments = (ids ?? [])
      .map((id) => inputArtifacts.get(id) ?? artifacts.get(id))
      .filter((a): a is Artifact => Boolean(a));
    const text = stripLegacyAttachmentDisplayText(raw, attachments.length > 0, emptyText);
    const prompt = text.trim() || attachments.map((a) => a.name).join(", ");
    return { attachments, text, prompt };
  }

  function followupReply(ev: MatterTimelineItem) {
    return ev.body.trim() || ev.artifactIds?.map((id) => artifacts.get(id)?.name).filter(Boolean).join(", ")
      || (resolveFollowupTimelineStatus(ev) === "running" ? tr("正在回复…", "Replying…") : undefined);
  }

  const initial = preparePrompt(task.text ?? "", task.attachmentIds);
  const rootReply = task.result?.text?.trim() || task.result?.artifacts?.map((a) => a.name).join(", ")
    || (task.status === "running" ? tr("正在回复…", "Replying…") : undefined);
  const turns: NavigationTurn[] = includeRoot ? [{
    id: task.id,
    prompt: initial.prompt || task.title,
    reply: rootReply,
    at: task.createdAt,
  }] : [];
  const presentations = new Map<string,
    | Exclude<MatterTimelinePresentation, { kind: "user_bubble" }>
    | ({ kind: "user_bubble"; at: number } & ReturnType<typeof preparePrompt>)
  >();

  // Explicit links survive interleaved work and live steering. Older instructions
  // without a linked task own the next follow-up until another trigger appears.
  const replies = new Map<string, string | undefined>([[task.id, rootReply]]);
  for (const entry of entries) {
    if (entry.kind === "timeline" && entry.item.kind === "followup" && entry.item.taskId) {
      replies.set(entry.item.taskId, followupReply(entry.item));
    }
  }
  let legacyTurn: NavigationTurn | undefined;
  let activeTurnForAutonomous: NavigationTurn | undefined = turns[0];
  const pendingAutoFollowupIds = new Set<string>();
  let pendingUnlinkedAutoTrigger = false;

  for (const entry of entries) {
    if (entry.kind !== "timeline") continue;
    const ev = entry.item;
    const presentation = classifyMatterTimelineItem(ev, context);
    const isTrigger = isFollowupTriggerInstructionItem(ev);
    if (isTrigger) legacyTurn = undefined;
    if (presentation.kind !== "user_bubble") {
      presentations.set(ev.id, presentation);
      const autoTrigger = detectAutonomousTriggerKind(ev);
      if (autoTrigger) {
        const linkedFollowup = (typeof ev.metadata?.followupTaskId === "string" && ev.metadata.followupTaskId.trim())
          ? ev.metadata.followupTaskId.trim()
          : (typeof ev.metadata?.wokenTaskId === "string" && ev.metadata.wokenTaskId.trim())
            ? ev.metadata.wokenTaskId.trim()
            : (typeof ev.metadata?.reviewTaskId === "string" && ev.metadata.reviewTaskId.trim())
              ? ev.metadata.reviewTaskId.trim()
              : undefined;
        if (linkedFollowup) pendingAutoFollowupIds.add(linkedFollowup);
        else pendingUnlinkedAutoTrigger = true;
        continue;
      }
      if (presentation.kind === "hidden") continue;
      if (isQuietChainContinuityNotice(ev)) {
        continue;
      }
      if (presentation.kind === "followup" || ev.kind === "followup") {
        if (legacyTurn) {
          legacyTurn.reply = followupReply(ev);
          legacyTurn = undefined;
        }
        const matchedAuto = (ev.taskId && pendingAutoFollowupIds.delete(ev.taskId))
          || pendingUnlinkedAutoTrigger;
        if (matchedAuto) {
          pendingUnlinkedAutoTrigger = false;
          const nextReply = followupReply(ev);
          if (activeTurnForAutonomous && nextReply) {
            activeTurnForAutonomous.reply = nextReply;
          }
        }
        continue;
      }
      if (ev.kind === "subtask_event" && ev.taskId && (pendingAutoFollowupIds.delete(ev.taskId) || pendingUnlinkedAutoTrigger)) {
        pendingUnlinkedAutoTrigger = false;
        const nextReply = ev.body.trim()
          || ev.artifactIds?.map((id) => artifacts.get(id)?.name).filter(Boolean).join(", ")
          || ((ev.subKind.endsWith("_running") || ev.subKind === "running") ? tr("正在回复…", "Replying…") : undefined);
        if (activeTurnForAutonomous && nextReply) {
          activeTurnForAutonomous.reply = nextReply;
        }
        continue;
      }
      // Non-autonomous system event or collaborator turn ends autonomous preview propagation.
      pendingAutoFollowupIds.clear();
      pendingUnlinkedAutoTrigger = false;
      continue;
    }
    pendingAutoFollowupIds.clear();
    pendingUnlinkedAutoTrigger = false;
    const meta = ev.metadata;
    const at = typeof meta?.displayAt === "number" ? meta.displayAt : ev.at;
    const bubble = preparePrompt(ev.body || ev.title, ev.artifactIds, meta?.emptyText === true);
    presentations.set(ev.id, { kind: "user_bubble", at, ...bubble });
    const target = meta?.deliveryMode === "steer" ? meta.steeredTaskId ?? ev.taskId : meta?.followupTaskId;
    const turn: NavigationTurn = { id: ev.id, prompt: bubble.prompt || ev.title, at };
    if (typeof target === "string") turn.reply = replies.get(target);
    else if (isTrigger) legacyTurn = turn;
    turns.push(turn);
    activeTurnForAutonomous = turn;
  }
  return { initial, presentations, turns };
}
