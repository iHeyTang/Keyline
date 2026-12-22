import { groupMatterInstructions } from "./group-context-summary.ts";
import { compactGroupFollowup, coversGroupFollowupHistory, ownerFollowupLead } from "./group-followup.ts";
import type { ChannelSession, MailboxMessage } from "./protocol.ts";
import type { GroupContextAttempt } from "./group-context.ts";

export interface MatterSessionTurn {
  taskId: string;
  runId: string;
  user: string;
  reply: string;
  root: boolean;
  ordinary: boolean;
  stopped: boolean;
  inputTokens: number;
}

type Followup = Parameters<typeof compactGroupFollowup>[0];

/**
 * The full task already contains the objective, recent replies and document references.
 * A cold start also needs a current ledger and the owner's intervening constraints.
 * Require the anchor in this exact session. After a switch the new session has no anchor,
 * so we cannot keep discarding a warm prefix on short follow-ups.
 */
function rotationNote(
  turns: readonly MatterSessionTurn[], mails: readonly MailboxMessage[], matter: Followup["matter"],
) {
  const last = turns.at(-1);
  if (!last || last.stopped || turns.filter(t => !t.stopped).length < 3
    || !Number.isSafeInteger(last.inputTokens) || last.inputTokens < 96_000
    || !turns[0]?.root || turns[0].user !== matter.text) return;
  const instructions = [];
  for (const turn of turns.slice(1)) {
    if (!turn.ordinary) return;
    const matches = mails.filter(m => m.kind === "boss_instruction" && m.metadata?.followupTaskId === turn.taskId);
    const mail = matches[0];
    if (matches.length !== 1 || !mail || mail.fromAgentId || mail.artifactIds.length
      || !turn.user.startsWith(ownerFollowupLead(matter) + "\n\n" + mail.body + "\n\n---\n\n")) return;
    instructions.push({ text: mail.body, ...(turn.stopped ? { stopped: true } : {}) });
  }
  return groupMatterInstructions(instructions);
}

export function planGroupMatterFollowup(input: Pick<Followup, "task" | "matter" | "requestId" | "agentId" | "prompt"> & {
  candidate: ChannelSession;
  speaker: string;
  mails: readonly MailboxMessage[];
  turns: readonly MatterSessionTurn[];
  hasLedger: boolean;
  canRotate: () => boolean;
  loadEvidence: (turns: readonly MatterSessionTurn[]) => string | undefined;
}): { attempt: GroupContextAttempt; resumedPrompt?: string; note?: string } | undefined {
  const { candidate, matter, task, agentId, turns, prompt } = input;
  if (!turns.some(t => !t.stopped) || candidate.taskId !== matter.id || candidate.channelId !== task.channelId
    || candidate.agentId !== agentId || candidate.status !== "active" || !candidate.externalSessionId) return;
  const mails = input.mails.filter(m => m.rootTaskId === matter.id && m.channelId === task.channelId && m.toAgentId === agentId);
  const trigger = mails.filter(m => m.kind === "boss_instruction" && m.metadata?.followupTaskId === task.id);
  if (trigger.length !== 1) return;
  const root = turns.find(t => t.root);
  const seenReplies = turns.filter(t => !t.root && !t.stopped && t.reply).map(t => ({ speaker: input.speaker, text: t.reply }));
  const resumedPrompt = compactGroupFollowup({
    ...input, mail: trigger[0], seenRootText: root?.user, seenRootReply: root?.reply,
    seenReplies,
  });
  if (resumedPrompt === prompt) return;
  const attempt: GroupContextAttempt = {
    scope: matter.id, matterId: matter.id, anchorRunId: turns[0]!.runId, turns: turns.length + 1,
    providerId: candidate.runtimeProviderId, cwd: candidate.cwd,
    prior: { id: candidate.id, externalSessionId: candidate.externalSessionId, updatedAt: candidate.updatedAt },
    resumeSessionId: candidate.externalSessionId,
  };
  // A full mailbox page may hide a live steer, approval or other non-queued instruction.
  const history = input.hasLedger && input.mails.length < 40
    && input.mails.every(m => m.metadata?.followupTaskId) && rotationNote(turns, mails, matter);
  if (history && coversGroupFollowupHistory(matter, trigger[0]!.body, prompt, seenReplies) && input.canRotate()) {
    // Run the extra lookup only at the switch. If a complete record cannot be built,
    // keep the warm session. No generated text goes into the broker checkpoint.
    const evidence = input.loadEvidence(turns);
    if (evidence) {
      return { attempt: { ...attempt, resumeSessionId: undefined, rotated: "input", turns: 1 },
        note: evidence + "\n\n" + history };
    }
  }
  return { attempt, resumedPrompt };
}
