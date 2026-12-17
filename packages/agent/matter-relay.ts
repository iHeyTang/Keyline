import type { BackgroundTask, MailboxMessage } from "./protocol.ts";

export type MatterRelayIntent = "collaborate" | "review" | "revision" | "report_back";
export type MatterContextMode = "clean" | "continue";

export const DEFAULT_MATTER_RELAY_MAX_HOPS = 10;

export const MATTER_RELAY_INTENT_LABELS: Record<MatterRelayIntent, string> = {
  collaborate: "协同协助",
  review: "独立复核",
  revision: "打回修改",
  report_back: "回传结果",
};

export interface MatterRelayWaveState {
  waveId: string;
  waveStartedAt: number;
  usedHops: number;
  maxHops: number;
  nextHop: number;
  remainingHops: number;
}

export interface MatterRelayMailInfo {
  mailId: string;
  intent: MatterRelayIntent;
  contextMode: MatterContextMode;
  hop: number;
  maxHops: number;
  waveId?: string;
  fromAgentId?: string;
  toAgentId?: string;
  returnToAgentId?: string;
  freshContext: boolean;
  autoReturn: boolean;
  wokenTaskId?: string;
  sourceTaskId?: string;
  subject: string;
  nextAction?: string;
}

function asTrimmed(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asPositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

export function normalizeMatterRelayIntent(value: unknown): MatterRelayIntent {
  if (value === "review" || value === "revision" || value === "report_back" || value === "collaborate") {
    return value;
  }
  return "collaborate";
}

export function normalizeMatterContextMode(value: unknown): MatterContextMode | undefined {
  if (value === "clean" || value === "continue") return value;
  return undefined;
}

/**
 * Harness-level context hygiene policy (domain-agnostic):
 * - Explicit `contextMode` / `freshContext` always wins.
 * - Cross-member handoff to a partner who has not yet built their own session in this task
 *   (or any fresh-eyes request) defaults to `"clean"` (isolated clean context, zero peer noise).
 * - Returning to a partner who already has their own task session defaults to `"continue"`
 *   (resuming only that partner's own session while still receiving only public group updates).
 */
export function resolveMatterRelayContextMode(params: {
  explicitContextMode?: unknown;
  explicitFreshContext?: unknown;
  intent?: MatterRelayIntent;
  targetHasPriorRunInMatter?: boolean;
}): MatterContextMode {
  const explicit = normalizeMatterContextMode(params.explicitContextMode);
  if (explicit) return explicit;
  if (typeof params.explicitFreshContext === "boolean") {
    return params.explicitFreshContext ? "clean" : "continue";
  }
  if (params.intent === "review") return "clean";
  if (params.intent === "revision" || params.intent === "report_back") return "continue";
  return params.targetHasPriorRunInMatter ? "continue" : "clean";
}

export function isRelayTaskRequestId(requestId?: string | null): boolean {
  if (!requestId) return false;
  return requestId.startsWith("relay:") || requestId.startsWith("mail:");
}

export function isDirectMentionFanoutRequestId(requestId?: string | null): boolean {
  if (!requestId) return false;
  return requestId.startsWith("fanout:");
}

export function isFreshContextRequestId(requestId?: string | null): boolean {
  if (!requestId) return false;
  return /^(?:relay|fanout):[^:]+:(?:fresh|clean):/.test(requestId);
}

export function isMatterRelayMail(mail: Pick<MailboxMessage, "kind" | "hopCount" | "metadata">): boolean {
  const meta = mail.metadata;
  if (meta?.matterRelay === true) return true;
  if (mail.kind === "handoff" && (mail.hopCount ?? 0) > 0 && Boolean(asTrimmed(meta?.wokenTaskId))) {
    return true;
  }
  if (mail.kind === "review_request" && meta?.independentReview === true) {
    return true;
  }
  return false;
}

export function computeMatterRelayWaveState(params: {
  matter: Pick<BackgroundTask, "id" | "createdAt">;
  mails: readonly MailboxMessage[];
  maxHops?: number;
}): MatterRelayWaveState {
  let latestBoss: MailboxMessage | undefined;
  for (const mail of params.mails) {
    if (mail.kind !== "boss_instruction") continue;
    if (!latestBoss || mail.createdAt >= latestBoss.createdAt) {
      latestBoss = mail;
    }
  }

  const waveId = latestBoss?.id ?? params.matter.id;
  const waveStartedAt = latestBoss?.createdAt ?? params.matter.createdAt;
  const waveRelayMails = params.mails.filter(
    (mail) => mail.createdAt >= waveStartedAt && isMatterRelayMail(mail),
  );
  const maxRecordedHop = waveRelayMails.reduce((acc, mail) => {
    const hopFromMeta = asPositiveInt(mail.metadata?.relayHop);
    const hop = hopFromMeta ?? (mail.hopCount > 0 ? mail.hopCount : 0);
    return Math.max(acc, hop);
  }, 0);
  const usedHops = Math.max(waveRelayMails.length, maxRecordedHop);
  const rawMaxHops = typeof params.maxHops === "number" && Number.isFinite(params.maxHops)
    ? Math.floor(params.maxHops)
    : DEFAULT_MATTER_RELAY_MAX_HOPS;
  const maxHops = Math.max(1, Math.min(64, rawMaxHops));
  const remainingHops = Math.max(0, maxHops - usedHops);

  return {
    waveId,
    waveStartedAt,
    usedHops,
    maxHops,
    nextHop: usedHops + 1,
    remainingHops,
  };
}

export function extractMatterRelayInfoFromMail(mail: MailboxMessage): MatterRelayMailInfo | undefined {
  if (!isMatterRelayMail(mail)) return undefined;
  const meta = mail.metadata ?? {};
  const intent: MatterRelayIntent = mail.kind === "review_request" && !asTrimmed(meta.relayIntent)
    ? "review"
    : normalizeMatterRelayIntent(meta.relayIntent);
  const hop = asPositiveInt(meta.relayHop) ?? (mail.hopCount > 0 ? mail.hopCount : 1);
  const maxHops = asPositiveInt(meta.relayMaxHops) ?? DEFAULT_MATTER_RELAY_MAX_HOPS;
  const wokenTaskId = asTrimmed(meta.wokenTaskId) ?? asTrimmed(meta.reviewTaskId);
  const freshContext = meta.contextMode === "clean"
    || meta.freshContext === true
    || (meta.contextMode !== "continue" && intent === "review");
  const contextMode: MatterContextMode = freshContext ? "clean" : "continue";
  return {
    mailId: mail.id,
    intent,
    contextMode,
    hop,
    maxHops,
    ...(asTrimmed(meta.relayWaveId) ? { waveId: asTrimmed(meta.relayWaveId) } : {}),
    ...(asTrimmed(meta.relayFromAgentId) ?? mail.fromAgentId
      ? { fromAgentId: asTrimmed(meta.relayFromAgentId) ?? mail.fromAgentId }
      : {}),
    ...(asTrimmed(meta.relayToAgentId) ?? mail.toAgentId
      ? { toAgentId: asTrimmed(meta.relayToAgentId) ?? mail.toAgentId }
      : {}),
    ...(asTrimmed(meta.returnToAgentId) ? { returnToAgentId: asTrimmed(meta.returnToAgentId) } : {}),
    freshContext,
    autoReturn: meta.autoReturn === true,
    ...(wokenTaskId ? { wokenTaskId } : {}),
    ...(asTrimmed(meta.sourceTaskId) ? { sourceTaskId: asTrimmed(meta.sourceTaskId) } : {}),
    subject: mail.subject,
    ...(asTrimmed(meta.nextAction) ? { nextAction: asTrimmed(meta.nextAction) } : {}),
  };
}

export function findRelayInfoForTask(
  mails: readonly MailboxMessage[],
  taskId: string,
): MatterRelayMailInfo | undefined {
  for (let i = mails.length - 1; i >= 0; i -= 1) {
    const mail = mails[i]!;
    const meta = mail.metadata;
    if (!meta) continue;
    const wokenId = asTrimmed(meta.wokenTaskId) ?? asTrimmed(meta.reviewTaskId);
    if (wokenId !== taskId) continue;
    const info = extractMatterRelayInfoFromMail(mail);
    if (info) return info;
  }
  return undefined;
}

export interface MatterRelayChainNode {
  agentId: string;
  name: string;
}

export function buildMatterRelayChain(params: {
  mails: readonly MailboxMessage[];
  waveId?: string;
  currentTaskId?: string;
  currentFromAgentId?: string;
  currentToAgentId?: string;
  sourceTaskId?: string;
  resolveAgentName: (agentId: string) => string;
}): MatterRelayChainNode[] {
  const relayInfos: MatterRelayMailInfo[] = [];
  for (const mail of params.mails) {
    const info = extractMatterRelayInfoFromMail(mail);
    if (!info) continue;
    if (params.waveId && info.waveId && info.waveId !== params.waveId) continue;
    relayInfos.push(info);
  }

  const byWokenTaskId = new Map<string, MatterRelayMailInfo>();
  for (const info of relayInfos) {
    if (info.wokenTaskId) {
      byWokenTaskId.set(info.wokenTaskId, info);
    }
  }

  const traceBackFrom = (startInfo: MatterRelayMailInfo): MatterRelayMailInfo[] => {
    const chain: MatterRelayMailInfo[] = [];
    const visited = new Set<string>();
    let cur: MatterRelayMailInfo | undefined = startInfo;
    while (cur && !visited.has(cur.mailId)) {
      visited.add(cur.mailId);
      chain.push(cur);
      let prev: MatterRelayMailInfo | undefined = cur.sourceTaskId
        ? byWokenTaskId.get(cur.sourceTaskId)
        : undefined;
      if (!prev && cur.fromAgentId) {
        const curIdx = relayInfos.indexOf(cur);
        const searchEnd = curIdx >= 0 ? curIdx : relayInfos.length;
        for (let i = searchEnd - 1; i >= 0; i -= 1) {
          const cand = relayInfos[i]!;
          if (visited.has(cand.mailId)) continue;
          if (cand.toAgentId === cur.fromAgentId) {
            prev = cand;
            break;
          }
        }
      }
      cur = prev;
    }
    return chain.reverse();
  };

  let hops: MatterRelayMailInfo[] = [];
  if (params.currentTaskId && byWokenTaskId.has(params.currentTaskId)) {
    hops = traceBackFrom(byWokenTaskId.get(params.currentTaskId)!);
  } else if (params.sourceTaskId && byWokenTaskId.has(params.sourceTaskId)) {
    hops = traceBackFrom(byWokenTaskId.get(params.sourceTaskId)!);
  } else if (params.currentFromAgentId) {
    for (let i = relayInfos.length - 1; i >= 0; i -= 1) {
      const cand = relayInfos[i]!;
      if (cand.toAgentId === params.currentFromAgentId) {
        hops = traceBackFrom(cand);
        break;
      }
    }
  }

  const agentIds: string[] = [];
  const pushAgentId = (agentId?: string, allowRepeat = false) => {
    const trimmed = agentId?.trim();
    if (!trimmed) return;
    if (!allowRepeat && agentIds[agentIds.length - 1] === trimmed) return;
    agentIds.push(trimmed);
  };

  for (const hop of hops) {
    pushAgentId(hop.fromAgentId);
    pushAgentId(hop.toAgentId, hop.fromAgentId === hop.toAgentId);
  }

  if (!params.currentTaskId || !byWokenTaskId.has(params.currentTaskId)) {
    pushAgentId(params.currentFromAgentId);
    pushAgentId(
      params.currentToAgentId,
      Boolean(params.currentFromAgentId && params.currentFromAgentId === params.currentToAgentId),
    );
  }

  return agentIds.map((agentId) => ({
    agentId,
    name: params.resolveAgentName(agentId),
  }));
}

export function formatMatterRelayChain(
  chain: readonly MatterRelayChainNode[],
  currentAgentId?: string,
): string | undefined {
  if (chain.length === 0) return undefined;
  return chain.map((node, idx) => {
    const isLast = idx === chain.length - 1;
    if (isLast && (!currentAgentId || node.agentId === currentAgentId)) {
      return `「${node.name}」（你）`;
    }
    return `「${node.name}」(agentId: ${node.agentId})`;
  }).join(" → ");
}

export function formatRelayHopGuidance(params: {
  hop: number;
  maxHops: number;
  intent: MatterRelayIntent;
  fromAgentName?: string;
  fromAgentId?: string;
  toAgentId?: string;
  relayChain?: readonly MatterRelayChainNode[];
  returnToAgentName?: string;
  returnToAgentId?: string;
}): string {
  const remaining = Math.max(0, params.maxHops - params.hop);
  const intentLabel = MATTER_RELAY_INTENT_LABELS[params.intent];
  const fromDisplay = params.fromAgentName
    ? (params.fromAgentId ? `「${params.fromAgentName}」(agentId: ${params.fromAgentId})` : `「${params.fromAgentName}」`)
    : (params.fromAgentId ? `伙伴(${params.fromAgentId})` : "同伴");
  const chainDisplay = params.relayChain && params.relayChain.length >= 2
    ? formatMatterRelayChain(params.relayChain, params.toAgentId)
    : undefined;

  const lines: string[] = [
    `【任务群聊协作交接 · 第 ${params.hop}/${params.maxHops} 跳（${intentLabel}，剩余可接力 ${remaining} 跳）】`,
    chainDisplay ? `- 交接链路：${chainDisplay}` : `- 交接来源：${fromDisplay}`,
  ];

  if (params.intent === "review") {
    lines.push(
      "- 复核质量准则：首轮请做全方位系统排查，一次性列全真正影响正确性、完整性、兼容性或安全性的实质问题；现实场景极难触发的纯理论极端边界、风格/偏好类意见只列为非阻塞建议，避免反复揪无意义细枝末节；若是复审，优先验证前序阻塞项是否闭环及本次改动有无新回归。",
    );
  } else if (params.intent === "revision") {
    lines.push(
      "- 整改质量准则：修复反馈问题时请一并通盘检查同类路径、上下游衔接与边界回归，一次性改彻底并做完关键验证，避免只打局部补丁导致反复返工。",
    );
  }

  if (params.returnToAgentId) {
    const returnDisplay = params.returnToAgentName
      ? `「${params.returnToAgentName}」(agentId: ${params.returnToAgentId})`
      : params.returnToAgentId;
    lines.push(
      `- 自动回传约定：你完成本步并在群聊汇报后，若未继续交接给其他伙伴，系统会自动将你的完整结论交回 ${returnDisplay} 收尾（无需再手动交回对方）。`,
      `- 受众提醒：本步结果将交由 ${returnDisplay} 消费，请面向同伴给出精准、无损的事实/工程细节（无需输出面向用户的 \`\`\`a2ui 推进卡）。`,
    );
  } else {
    lines.push(
      "- 自主推进与受众区分：当前执行权在你手中，不绑死回传——① 若你办完后整件事已具备交付条件或需要老板验收/处理，直接由你按面向老板的清晰排版总结回复用户（结论先行、一事一段、技术细节折叠、末尾附精简 ```a2ui 推进卡），无需多此一举再回传给前序伙伴复读；② 若卡在外部审批、对方回复或接口状态等待，优先调用 `wakeup_watch_create` 挂载合适的长周期异步唤醒监听（轮询/外部消息订阅/回调信号/定时复检），命中后自动唤醒续跑，无需直接结束会话；③ 若后续还需其他伙伴的专长/通道，或确需交回交接链路中的前序伙伴继续处理，主动调用 `team_handoff` 交给对应伙伴（完整工程细节写入交接简报/文档，群聊仅简短交代动作、不发用户推进卡）；启动 `async_command_start` / `wakeup_watch_create` 待自动续跑时同样简短同步即可。",
    );
  }

  if (remaining === 0) {
    lines.push(
      `- 【最后一跳收敛硬约束】本轮自动协同已到上限（${params.hop}/${params.maxHops} 跳），不可再继续调用 team_handoff / independent_verify 传球。若已达成一致请直接完整收口交付；若双方仍有核心分歧无法互相说服，请立即调用 \`team_escalate_to_boss\` 并列呈现双方观点与推荐方案，交给老板拍板。`,
    );
  } else if (remaining === 1) {
    lines.push(
      `- 【接力预算提醒】本轮协同仅剩最后 1 跳，请尽量推动收敛并达成可交付结论；若双方存在难以弥合的核心分歧，可直接调用 \`team_escalate_to_boss\` 交由老板拍板。`,
    );
  }

  return lines.join("\n");
}
