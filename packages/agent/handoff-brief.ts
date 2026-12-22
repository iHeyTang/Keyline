import { boundText } from "./protocol.ts";
import type { WorkspaceStore } from "./workspace-store.ts";

export const INLINE_HANDOFF_BYTES = 4_096;

/** A relay's original mail is committed with the task. Never search a partner's general inbox. */
export function currentHandoffMail(
  workspace: WorkspaceStore,
  { channelId, taskId, rootTaskId, agentId }: {
    channelId?: string; taskId?: string; rootTaskId?: string; agentId: string;
  },
) {
  if (!channelId || !taskId || !rootTaskId || !agentId) return undefined;
  return workspace.listMail({ channelId, taskId, rootTaskId, toAgentId: agentId })
    .find(mail => mail.kind === "handoff" && mail.toAgentId === agentId && mail.rootTaskId === rootTaskId
      && mail.metadata?.matterRelay === true && mail.metadata.wokenTaskId === taskId);
}

/** Preserve exact excerpts in source order. The surrounding task and next action are kept verbatim. */
export function handoffExcerpt(text: string) {
  if (Buffer.byteLength(text) <= INLINE_HANDOFF_BYTES) return text;
  const head = boundText(text, 1_200);
  const bytes = Buffer.from(text);
  let start = bytes.length - 900;
  while ((bytes[start]! & 0xc0) === 0x80) start++;
  const tail = bytes.subarray(start).toString("utf8");
  const middle = text.slice(head.length - 1, -tail.length);
  const lines = new Set<string>();
  let budget = 1_200;
  for (const line of middle.split(/\r?\n/)) {
    const clean = line.trim();
    if (!/禁止|不得|只读|授权|审批|待办|阻塞|失败|未验证|风险|证据|结论|https?:\/\/|docKey|[\/\\][\w.-]+[\/\\.]|\b(?:TODO|failed|blocked|must not)\b/i.test(clean)) continue;
    const point = boundText(clean, 390);
    if (lines.has(point) || head.includes(point) || tail.includes(point)) continue;
    const size = Buffer.byteLength(point) + 1;
    if (size > budget) continue;
    lines.add(point);
    budget -= size;
    if (budget < 20) break;
  }
  return [head, ...lines, "…" + tail].join("\n");
}

/** Don't echo an entire long argument back to the sender as a tool result. */
export function handoffReceipt(result: unknown) {
  if (!result || typeof result !== "object" || !("mail" in result)) return result;
  const { mail } = result;
  if (!mail || typeof mail !== "object" || !("body" in mail) || typeof mail.body !== "string"
    || Buffer.byteLength(mail.body) <= INLINE_HANDOFF_BYTES) return result;
  const meta = "metadata" in mail && mail.metadata;
  const action = meta && typeof meta === "object" && "nextAction" in meta && meta.nextAction;
  return { ...result, mail: {
    ...mail, body: boundText(mail.body, 420), bodyTruncated: true,
    ...(meta && typeof meta === "object" && typeof action === "string"
      ? { metadata: { ...meta, nextAction: boundText(action, 420) } } : {}),
  } };
}
