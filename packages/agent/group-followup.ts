import { boundText, type BackgroundTask, type MailboxMessage } from "./protocol.ts";

// The durable task, cold starts and retries all use the full prompt.
export const OWNER_FOLLOWUP_GUIDANCE = `请你作为任务负责人响应用户的最新消息：动手前先快速对照「原始任务要求」与「当前任务概览」，若新消息明显偏离当前任务目标且需要多步执行、改代码或独立跟踪（而非同目标延伸、关联根因排查或简短顺口插问），先停手不动当前工作区，简短说明差异并给出含 \`splitMatter\` 主按钮与「就在本任务继续」次按钮的 \`\`\`a2ui 分流建议卡；若属于当前任务目标范围（或用户已明确要求在当前任务继续），直接处理。只检查时给出结论和依据，按授权范围修改。仅在用户要求协作或缺少必要专长、工具或通道时再通过 \`team_handoff\` 或 \`team_plan_subtasks\` 邀请合适的伙伴，避免重复派单。缺宿主权限第一时间调 \`boss_request_capability\`，需机密凭据直接调 \`boss_request_secret\`；失效子任务可用 \`team_skip_subtask\` 关闭；重要计划或报告写入 \`matter_doc_write\`。`;
const GROUP_OWNER_GUIDANCE = "承接原目标、进展与文档。明显偏题且需独立执行时先停手，用文字确认范围，用户已明确继续则按要求推进。只检查时说明结论和依据，不改动。明确要求修正才按授权修改。用户指定或确需协作才用 team_handoff 或 team_plan_subtasks，勿重复派单。缺宿主权限立即用 boss_request_capability，机密只用 boss_request_secret 盲填。失效子任务可用 team_skip_subtask 关闭，重要计划或报告写入 matter_doc_write。";

export function ownerFollowupLead(matter: Pick<BackgroundTask, "title" | "id">) {
  return `用户针对任务「${matter.title}」（rootTaskId: ${matter.id}）发来新的跟进消息或补充要求：`;
}

const REQUIREMENT_BYTES = 2_400;
const DIGEST_BYTES = 3_600;

export function followupRequirement(matter: Pick<BackgroundTask, "text">) {
  return `原始任务要求：\n${boundText(matter.text, REQUIREMENT_BYTES)}`;
}

const DIGEST_HEADER = "上一轮交付结论摘要（含任务群聊近期发言）：\n";
export const FOLLOWUP_DOCS_HEADER = "当前任务关联文档：\n";

export function followupDigest(text: string) {
  return DIGEST_HEADER + boundText(text, DIGEST_BYTES);
}

type RecentReply = { speaker: string; tag?: string; text: string };

function latestReplyBytes(count: number) {
  return count === 1 ? 3_200 : 2_200;
}

export function formatRecentGroupReplies(replies: readonly RecentReply[]) {
  return replies.map((entry, idx) => {
    const limit = idx === replies.length - 1 ? latestReplyBytes(replies.length) : 1_100;
    const header = entry.tag ? `【${entry.speaker}（${entry.tag}）】` : `【${entry.speaker}】`;
    return `${header}\n${boundText(entry.text.trim(), limit)}`;
  }).join("\n\n");
}

/** A rotation needs the full objective and latest reply. Require the exact generated
 * prompt, including the unmodified instruction. Extra sections stay on the original session. */
export function coversGroupFollowupHistory(
  matter: Pick<BackgroundTask, "id" | "title" | "text">, instruction: string, prompt: string,
  recent: readonly RecentReply[],
): boolean {
  const replies = recent.slice(-3);
  const latest = replies.at(-1)?.text.trim();
  if (!instruction.trim() || !matter.text.trim() || Buffer.byteLength(matter.text) > REQUIREMENT_BYTES
    || !latest || Buffer.byteLength(latest) > latestReplyBytes(replies.length)) return false;
  const digest = formatRecentGroupReplies(replies);
  return Buffer.byteLength(digest) <= DIGEST_BYTES && prompt === [
    ownerFollowupLead(matter), instruction, "---", followupRequirement(matter), followupDigest(digest), OWNER_FOLLOWUP_GUIDANCE,
  ].join("\n\n");
}

type Task = Pick<BackgroundTask, "id" | "taskKind" | "channelId" | "title" | "text" | "assigneeAgentId"
  | "executionSafetyMode" | "scheduleId" | "automationSource" | "partnerCreation" | "attachmentIds">;
type Instruction = Pick<MailboxMessage, "kind" | "channelId" | "taskId" | "rootTaskId" | "toAgentId"
  | "fromAgentId" | "subject" | "body" | "metadata" | "artifactIds" | "createdAt">;

interface GroupFollowup {
  task: Task & Pick<BackgroundTask, "rootTaskId" | "parentTaskId" | "createdAt">;
  matter: Task & Pick<BackgroundTask, "ownerAgentId">;
  mail?: Instruction;
  requestId?: string;
  agentId: string;
  prompt: string;
  // Only include evidence from the exact provider session being resumed.
  seenRootText?: string;
  seenRootReply?: string;
  seenReplies?: readonly RecentReply[];
}

/** Called only for a verified group resume. Never search for boundaries inside user input. */
export function compactGroupFollowup({
  task, matter, mail, requestId, agentId, prompt, seenRootText, seenRootReply, seenReplies,
}: GroupFollowup): string {
  const requestPrefix = `boss-instruct:${matter.id}:`;
  if (!requestId?.startsWith(requestPrefix) || !/^[0-9a-f]{8}$/.test(requestId.slice(requestPrefix.length))
    || task.taskKind !== "followup" || matter.taskKind !== "matter" || prompt !== task.text
    || task.rootTaskId !== matter.id || task.parentTaskId !== matter.id
    || !task.channelId || task.channelId !== matter.channelId
    || task.assigneeAgentId !== agentId || matter.assigneeAgentId !== agentId || (matter.ownerAgentId && matter.ownerAgentId !== agentId)
    || task.title !== `跟进响应：${matter.title}`
    || [task, matter].some(t => t.executionSafetyMode === "readonly" || t.scheduleId || t.automationSource || t.partnerCreation || t.attachmentIds?.length)
    || !mail || mail.kind !== "boss_instruction" || mail.createdAt !== task.createdAt
    || mail.channelId !== task.channelId || mail.taskId !== matter.id || mail.rootTaskId !== matter.id
    || mail.toAgentId !== agentId || mail.fromAgentId || mail.subject !== `补充指示：${matter.title}`
    || !mail.body.trim() || mail.artifactIds.length || mail.metadata?.followupTaskId !== task.id
    || (mail.metadata.deliveryMode && mail.metadata.deliveryMode !== "queue")
    || Object.keys(mail.metadata).some(key => !["followupTaskId", "followMatterOwner", "deliveryMode", "priorDisposition"].includes(key))) {
    return prompt;
  }

  const instruction = [ownerFollowupLead(matter), mail.body, "---"].join("\n\n");
  const requirement = followupRequirement(matter);
  const prefix = instruction + "\n\n" + requirement;
  const suffix = "\n\n" + OWNER_FOLLOWUP_GUIDANCE;
  if (!prompt.startsWith(prefix) || !prompt.endsWith(suffix) || prompt.length < prefix.length + suffix.length) return prompt;

  const history = prompt.slice(prefix.length, -suffix.length);
  if (history && !history.startsWith("\n\n" + DIGEST_HEADER) && !history.startsWith("\n\n" + FOLLOWUP_DOCS_HEADER)) return prompt;

  // A partial match, unknown contributor or a document list keeps the whole block.
  const seenHistory = history && !history.includes("\n\n" + FOLLOWUP_DOCS_HEADER) && (
    (seenRootReply?.trim() && history === "\n\n" + followupDigest(boundText(seenRootReply.trim(), 3_200)))
    || (seenReplies?.length && history === "\n\n" + followupDigest(formatRecentGroupReplies(seenReplies.slice(-3))))
  );
  return instruction
    + (seenRootText === matter.text ? "" : "\n\n" + requirement)
    + (seenHistory ? "" : history)
    + "\n\n" + GROUP_OWNER_GUIDANCE;
}
