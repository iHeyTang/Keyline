import { platformDisplayName } from "./outbound-renderer.ts";
import type {
  ConnectorPlatform,
  ConnectorScopePolicy,
  ConnectorTriagePolicy,
  ExternalEventRecord,
  NormalizedInboundEvent,
  TriageLevel,
} from "./types.ts";

export interface TriageDecision {
  drop: boolean;
  level: TriageLevel;
  reason: string;
  shouldNotify: boolean;
}

const DEFAULT_URGENT_PATTERN = /(?:紧急|告警|故障|线上|宕机|火速|立刻|马上|ddl|deadline|urgent|p0|sev[01]|outage|incident|阻塞|拍板|审批)/i;
const DEFAULT_ACTION_PATTERN = /(?:\?|？|请|麻烦|帮忙|确认|回复|review|评审|看一下|跟进|怎么看|什么时候|todo|待办)/i;

export function triageInboundEvent(params: {
  event: NormalizedInboundEvent;
  scope: ConnectorScopePolicy;
  triage: ConnectorTriagePolicy;
  isOwner: boolean;
  isLocalPeerBot: boolean;
}): TriageDecision {
  const { event, scope, triage, isOwner, isLocalPeerBot } = params;
  const text = event.text.trim();

  // L0: Deterministic 0-token filters
  if (!text && !(event.attachments && event.attachments.length > 0)) {
    return { drop: true, level: "P3", reason: "空内容消息", shouldNotify: false };
  }
  if (scope.muteChatIds?.includes(event.externalChatId)) {
    return { drop: true, level: "P3", reason: "静音会话已过滤", shouldNotify: false };
  }
  if (event.mentionsAll && !event.mentionsBotSelf && event.sourceKind === "group") {
    return { drop: false, level: "P2", reason: "群内 @所有人 广播，归入常规简报", shouldNotify: false };
  }
  if (isLocalPeerBot && !event.mentionsBotSelf) {
    return { drop: true, level: "P3", reason: "本地其他伙伴回声，忽略", shouldNotify: false };
  }

  // L1: Fast rule/urgency classifier (0-cost baseline before optional LLM escalation)
  const customUrgent = triage.urgentKeywords?.some((kw) => kw && text.toLowerCase().includes(kw.toLowerCase())) ?? false;
  const keywordMatch = scope.keywords?.some((kw) => kw && text.toLowerCase().includes(kw.toLowerCase())) ?? false;

  let level: TriageLevel = "P2";
  let reason = "常规信息，进入待汇总队列";

  if (customUrgent || DEFAULT_URGENT_PATTERN.test(text)) {
    level = "P0";
    reason = customUrgent ? "命中自定义紧急关键词" : "命中高优先级/紧急信号";
  } else if (isOwner && event.sourceKind === "owner_dm") {
    level = "P0";
    reason = "老板单聊直发消息";
  } else if (event.mentionsBotSelf) {
    level = "P1";
    reason = "直接 @ 提及当前伙伴";
  } else if (event.sourceKind === "forum_thread" || DEFAULT_ACTION_PATTERN.test(text) || keywordMatch) {
    level = "P1";
    reason = keywordMatch ? "命中关注关键词" : "包含待回复/待确认动作";
  } else if (text.length < 4 && !/[\u4e00-\u9fa5a-z0-9]{2,}/i.test(text)) {
    level = "P3";
    reason = "简短表情或低信息量发言";
  }

  // Never fire inbound "外部消息提醒" popups back to the owner for messages the owner just sent themselves.
  const shouldNotify = !isOwner && event.sourceKind !== "owner_dm" && triage.enabled && (
    level === "P0" || (triage.notifyOnUrgency === "P1" && level === "P1")
  );

  return { drop: false, level, reason, shouldNotify };
}

export function buildCrossPlatformDigest(params: {
  agentName: string;
  events: Array<ExternalEventRecord & { platform?: ConnectorPlatform; channelTitle?: string }>;
}): { title: string; markdown: string; eventIds: string[] } {
  const sorted = [...params.events].sort((a, b) => {
    const rank = { P0: 0, P1: 1, P2: 2, P3: 3 };
    return rank[a.triageLevel] - rank[b.triageLevel] || b.createdAt - a.createdAt;
  });

  if (sorted.length === 0) {
    return {
      title: `${params.agentName} · 跨平台动态汇总`,
      markdown: "当前暂无未汇总的外部平台新动态。",
      eventIds: [],
    };
  }

  const byPlatform = new Map<ConnectorPlatform | undefined, typeof sorted>();
  for (const ev of sorted) {
    const list = byPlatform.get(ev.platform) ?? [];
    list.push(ev);
    byPlatform.set(ev.platform, list);
  }

  const p0Count = sorted.filter((e) => e.triageLevel === "P0").length;
  const p1Count = sorted.filter((e) => e.triageLevel === "P1").length;
  const lines: string[] = [
    `共汇总 **${sorted.length}** 条外部平台动态（紧急 P0: ${p0Count}，待处理 P1: ${p1Count}）。`,
    "",
  ];

  for (const [platform, list] of byPlatform) {
    lines.push(`### ${platform ? platformDisplayName(platform) : "未关联平台"}（${list.length} 条）`);
    for (const item of list.slice(0, 25)) {
      const badge = item.triageLevel === "P0" ? "[紧急 P0]" : item.triageLevel === "P1" ? "[待办 P1]" : "[知情 P2]";
      const where = item.channelTitle ? `「${item.channelTitle}」` : "";
      const who = item.senderName ? `${item.senderName}: ` : "";
      const excerpt = item.text.replace(/\s+/g, " ").trim().slice(0, 180);
      const link = item.sourceUrl ? ` ([查看原文](${item.sourceUrl}))` : "";
      lines.push(`- **${badge}** ${where} ${who}${excerpt}${link}`);
    }
    lines.push("");
  }

  return {
    title: `${params.agentName} · 跨平台动态汇总（${sorted.length} 条）`,
    markdown: lines.join("\n").trim(),
    eventIds: sorted.map((e) => e.id),
  };
}
