import type {
  ExternalEventRecord,
  NormalizedInboundEvent,
  TriageLevel,
} from "./types.ts";

export interface GroupReplyJudgeAgentProfile {
  id: string;
  name: string;
  slug?: string;
  roleTitle?: string;
  description?: string;
  systemPrompt?: string;
}

export interface GroupReplyJudgePeerInfo {
  agentId: string;
  agentName: string;
}

export interface GroupReplyJudgeInput {
  agent: GroupReplyJudgeAgentProfile;
  event: NormalizedInboundEvent;
  triageLevel: TriageLevel;
  chatTitle: string;
  isOwner: boolean;
  recentEvents: ExternalEventRecord[];
  sameGroupPeers: GroupReplyJudgePeerInfo[];
}

export interface GroupReplyJudgeDecision {
  reply: boolean;
  reason: string;
  method: "precheck" | "llm" | "fallback";
}

export type GroupReplyTextCompleter = (
  systemPrompt: string,
  userPrompt: string,
  signal?: AbortSignal,
) => Promise<string | null>;

const TRIVIAL_ACK_TOKEN = "(?:好(?:的|呀|哦|嘞|哒)?|收到|明白|了解|知道了|ok|okay|copy|got it|thanks|thank you|thx|谢谢|感谢|辛苦了?|没问题|可以|行|嗯+|哦+|哈+|👍+|👌+|🙏+|\\+1|1|done|resolved)";
const TRIVIAL_ACK_PATTERN = new RegExp(
  `^${TRIVIAL_ACK_TOKEN}(?:[\\s,，!！。.~～、]*${TRIVIAL_ACK_TOKEN}){0,2}[\\s!！。.~～]*$`,
  "iu",
);

function textNamesAgent(text: string, agent: Pick<GroupReplyJudgeAgentProfile, "name" | "slug">): boolean {
  const lower = text.toLowerCase();
  const name = agent.name.trim().toLowerCase();
  if (name.length >= 2 && lower.includes(name)) return true;
  const slug = agent.slug?.trim().toLowerCase();
  if (slug && slug.length >= 2 && new RegExp(`(?:^|[^a-z0-9_])${slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|[^a-z0-9_])`, "i").test(lower)) {
    return true;
  }
  return false;
}

/**
 * Fast, 0-token deterministic pre-check before calling an LLM judge for a non-@ group message.
 * - Direct @botSelf -> always reply immediately.
 * - @all broadcast, trivial ack/emoji, or explicit @otherPerson (without naming this partner) -> skip immediately.
 * - Everything else -> `needs_llm` for contextual smart judgment.
 */
export function precheckGroupSmartReply(params: {
  agent: Pick<GroupReplyJudgeAgentProfile, "name" | "slug">;
  event: Pick<NormalizedInboundEvent, "text" | "mentions" | "mentionsBotSelf" | "mentionsAll">;
  triageLevel: TriageLevel;
}): { decision: "reply" | "skip" | "needs_llm"; reason: string } {
  const { agent, event, triageLevel } = params;
  const trimmed = event.text.trim();
  if (!trimmed) {
    return { decision: "skip", reason: "空消息，保持旁听" };
  }
  if (event.mentionsBotSelf) {
    return { decision: "reply", reason: "群内直接 @ 提及当前伙伴" };
  }
  if (event.mentionsAll) {
    return { decision: "skip", reason: "群内 @所有人 广播，保持旁听" };
  }
  const mentionsOtherSpecificPerson = event.mentions.some((m) => !m.isBotSelf && !m.isAll);
  if (mentionsOtherSpecificPerson && !textNamesAgent(trimmed, agent)) {
    return { decision: "skip", reason: "消息明确 @ 了群内其他成员，不主动打断" };
  }
  if (triageLevel === "P3" || TRIVIAL_ACK_PATTERN.test(trimmed)) {
    return { decision: "skip", reason: "简短确认或寒暄消息，保持旁听" };
  }
  return { decision: "needs_llm", reason: "交由智能判断评估是否需要回复" };
}

export function buildGroupReplyJudgePrompts(input: GroupReplyJudgeInput): {
  systemPrompt: string;
  userPrompt: string;
} {
  const { agent, event, chatTitle, isOwner, recentEvents, sameGroupPeers } = input;
  const systemPrompt = [
    "你是群聊回复分流判定器，负责判断一条未 @ 当前 AI 伙伴的群消息是否需要该伙伴主动回复。",
    "严格只输出一个合法 JSON 对象，格式为 {\"reply\": true|false, \"reason\": \"一句话原因\"}，不要输出 Markdown 代码块或其他多余文本。",
    "判定原则（宁可克制，切忌群内刷屏）：",
    "- 仅当满足以下任一条件时输出 reply=true：",
    "  1. 消息点名呼叫了当前伙伴（哪怕没用 @ 标签），或在紧接着追问当前伙伴刚给出的回答；",
    "  2. 群成员提出了明确的问题、求助或待办请求，且该事项明显属于当前伙伴的职责范围，且没有指定其他人处理。",
    "- 以下情况一律输出 reply=false：",
    "  1. 闲聊、寒暄、确认/收到/感谢/表情、状态同步或公告；",
    "  2. 明显是人与人之间的对话，或应由其他同群伙伴/同事处理；",
    "  3. 把握不大、可回可不回时，优先输出 reply=false 保持安静旁听。",
  ].join("\n");

  const peerList = sameGroupPeers.length > 0
    ? sameGroupPeers.map((p) => p.agentName).join("、")
    : "无";
  const historyLines = recentEvents.slice(-6).map((ev) => {
    const who = ev.senderName || "群成员";
    const snippet = ev.text.replace(/\s+/g, " ").trim().slice(0, 180);
    const handledTag = ev.handledAt ? " [已回复]" : "";
    return `- ${who}${handledTag}: ${snippet}`;
  });
  const senderLabel = event.senderName || event.senderOpenId || "群成员";
  const roleDesc = [agent.roleTitle, agent.description].filter(Boolean).join(" — ") || "通用群聊助手";
  const promptHint = agent.systemPrompt?.trim()
    ? agent.systemPrompt.trim().replace(/\s+/g, " ").slice(0, 260)
    : "";

  const userPrompt = [
    `当前伙伴：${agent.name}`,
    `伙伴定位：${roleDesc}`,
    ...(promptHint ? [`伙伴职责说明：${promptHint}`] : []),
    `同群其他 AI 伙伴：${peerList}`,
    `所在群聊：${chatTitle}`,
    historyLines.length > 0 ? `近期群聊上下文：\n${historyLines.join("\n")}` : "近期群聊上下文：暂无",
    `最新待判断消息（发送者：${senderLabel}${isOwner ? " [本人/老板]" : ""}）：`,
    event.text.trim().slice(0, 800),
    "",
    "请判断当前伙伴是否应该主动回复这条最新消息，严格输出 JSON：",
  ].join("\n");

  return { systemPrompt, userPrompt };
}

export function parseGroupReplyJudgeOutput(raw: string | null | undefined): { reply: boolean; reason: string } {
  if (!raw || !raw.trim()) {
    return { reply: false, reason: "智能判断无返回，默认保持旁听" };
  }
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const tryParse = (candidate: string): { reply: boolean; reason: string } | null => {
    try {
      const parsed = JSON.parse(candidate) as { reply?: unknown; reason?: unknown };
      if (parsed && typeof parsed === "object" && typeof parsed.reply === "boolean") {
        const reason = typeof parsed.reason === "string" && parsed.reason.trim()
          ? parsed.reason.trim().slice(0, 160)
          : (parsed.reply ? "模型判断需要回复" : "模型判断保持旁听");
        return { reply: parsed.reply, reason };
      }
    } catch {
      // fall through
    }
    return null;
  };
  const direct = tryParse(cleaned);
  if (direct) return direct;
  const braceMatch = cleaned.match(/\{[\s\S]*\}/);
  if (braceMatch) {
    const extracted = tryParse(braceMatch[0]);
    if (extracted) return extracted;
  }
  return { reply: false, reason: "智能判断输出无法解析，默认保持旁听" };
}

export async function judgeGroupReplyWithCompleter(
  completer: GroupReplyTextCompleter,
  input: GroupReplyJudgeInput,
  signal?: AbortSignal,
): Promise<GroupReplyJudgeDecision> {
  const pre = precheckGroupSmartReply({
    agent: input.agent,
    event: input.event,
    triageLevel: input.triageLevel,
  });
  if (pre.decision === "reply") {
    return { reply: true, reason: pre.reason, method: "precheck" };
  }
  if (pre.decision === "skip") {
    return { reply: false, reason: pre.reason, method: "precheck" };
  }

  const { systemPrompt, userPrompt } = buildGroupReplyJudgePrompts(input);
  try {
    const raw = await completer(systemPrompt, userPrompt, signal);
    const parsed = parseGroupReplyJudgeOutput(raw);
    return { ...parsed, method: "llm" };
  } catch {
    return { reply: false, reason: "智能判断超时或失败，默认保持旁听", method: "fallback" };
  }
}
