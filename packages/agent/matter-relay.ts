import {
  normalizeReasoningEffort,
  type BackgroundTask,
  type ExecutionSafetyMode,
  type MailboxMessage,
  type ReasoningEffortLevel,
} from "./protocol.ts";

export type MatterRelayIntent = "collaborate" | "review" | "revision" | "report_back";
export type MatterContextMode = "clean" | "continue";

export const DEFAULT_MATTER_RELAY_MAX_HOPS = 10;

export const MATTER_RELAY_INTENT_LABELS: Record<MatterRelayIntent, string> = {
  collaborate: "协同协助",
  review: "复核",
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
  fromProviderId?: string;
  toProviderId?: string;
  toModel?: string;
  returnToProviderId?: string;
  returnToModel?: string;
  returnToReasoningEffort?: ReasoningEffortLevel;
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
 * - A new partner starts their own session. A returning partner can resume it,
 *   including when asked to check a revision.
 * - Self-review still needs a separate turn to avoid re-entering the caller.
 */
export function resolveMatterRelayContextMode(params: {
  explicitContextMode?: unknown;
  explicitFreshContext?: unknown;
  intent?: MatterRelayIntent;
  targetHasPriorRunInMatter?: boolean;
  selfHandoff?: boolean;
}): MatterContextMode {
  const explicit = normalizeMatterContextMode(params.explicitContextMode);
  if (explicit) return explicit;
  if (typeof params.explicitFreshContext === "boolean") {
    return params.explicitFreshContext ? "clean" : "continue";
  }
  if (params.selfHandoff) return params.intent === "review" ? "clean" : "continue";
  if (params.intent === "revision" || params.intent === "report_back") return "continue";
  return params.targetHasPriorRunInMatter ? "continue" : "clean";
}

export function isRelayTaskRequestId(requestId?: string | null): boolean {
  if (!requestId) return false;
  return requestId.startsWith("relay:") || requestId.startsWith("mail:");
}

export function isAsyncFollowupRequestId(requestId?: string | null): boolean {
  return Boolean(requestId?.startsWith("async-cmd:") || requestId?.startsWith("async-wakeup:"));
}

function isAsyncWakeup(mail: MailboxMessage): boolean {
  const kind = mail.metadata?.triggerKind;
  return mail.kind === "boss_instruction" && !mail.fromAgentId
    && (kind === "async_command_completed" || kind === "async_wakeup_triggered");
}

function linkAsyncTurn(mail: MailboxMessage, byTask: Map<string, MatterRelayMailInfo>): void {
  const sourceId = asTrimmed(mail.metadata?.asyncSourceTaskId);
  const followupId = asTrimmed(mail.metadata?.followupTaskId);
  const source = sourceId && byTask.get(sourceId);
  if (source && followupId && source.toAgentId === mail.toAgentId) byTask.set(followupId, source);
}

export function isDirectMentionFanoutRequestId(requestId?: string | null): boolean {
  if (!requestId) return false;
  return requestId.startsWith("fanout:");
}

export function isFreshContextRequestId(requestId?: string | null): boolean {
  if (!requestId) return false;
  return /^(?:relay|fanout):[^:]+:(?:fresh|clean):/.test(requestId)
    || /^boss-instruct:[^:]+:(?:user:)?(?:fresh|clean):/.test(requestId);
}

/**
 * Starting with no prior conversation and discarding a session are separate decisions.
 * Fanout's "clean" marks a first participant, whose session must remain resumable.
 * A review relay without an explicit fresh marker uses the partner's normal session.
 * Slash reviews, independent verification and formal review rounds stay isolated.
 */
export function usesTemporaryMatterSession(
  kind: BackgroundTask["taskKind"] | undefined,
  requestId?: string | null,
  executionSafetyMode?: ExecutionSafetyMode | null,
): boolean {
  // Parallel read-only subtasks MUST use isolated ephemeral/task-scoped sessions so concurrent
  // exploration subtasks for the same (Matter, Agent) never share or clobber `resumeSessionId`.
  if (kind === "subtask" && executionSafetyMode === "readonly") return true;
  if (requestId && isDirectMentionFanoutRequestId(requestId)) return /^fanout:[^:]+:fresh:/.test(requestId);
  if (isFreshContextRequestId(requestId)) return true;
  return kind === "review" && !requestId?.startsWith("relay:review:");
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
    if (mail.kind !== "boss_instruction" || isAsyncWakeup(mail)) continue;
    if (!latestBoss || mail.createdAt >= latestBoss.createdAt) {
      latestBoss = mail;
    }
  }

  const waveId = latestBoss?.id ?? params.matter.id;
  const waveStartedAt = latestBoss?.createdAt ?? params.matter.createdAt;
  const waveRelayMails = params.mails.filter(
    (mail) => mail.createdAt >= waveStartedAt && isMatterRelayMail(mail)
      && (!mail.metadata?.relayWaveId || mail.metadata.relayWaveId === waveId),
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
  // Older review requests did not carry a context mode.
  const legacyFresh = typeof meta.freshContext === "boolean" ? meta.freshContext : intent === "review";
  const contextMode = normalizeMatterContextMode(meta.contextMode) ?? (legacyFresh ? "clean" : "continue");
  const freshContext = contextMode === "clean";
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
    ...(asTrimmed(meta.relayFromProviderId) ? { fromProviderId: asTrimmed(meta.relayFromProviderId) } : {}),
    ...(asTrimmed(meta.relayToProviderId) ? { toProviderId: asTrimmed(meta.relayToProviderId) } : {}),
    ...(asTrimmed(meta.relayToModel) ? { toModel: asTrimmed(meta.relayToModel) } : {}),
    ...(asTrimmed(meta.returnToProviderId) ? { returnToProviderId: asTrimmed(meta.returnToProviderId) } : {}),
    ...(asTrimmed(meta.returnToModel) ? { returnToModel: asTrimmed(meta.returnToModel) } : {}),
    ...(normalizeReasoningEffort(meta.returnToReasoningEffort)
      ? { returnToReasoningEffort: normalizeReasoningEffort(meta.returnToReasoningEffort) }
      : {}),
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

/** A host wake continues the same partner/engine's turn. Only an explicit dispatch
 * can promise a return, and sending the work onward consumes that promise. */
export function findPendingRelayReturn(
  mails: readonly MailboxMessage[],
  taskId: string,
  agentId: string | undefined,
  runtimeProviderId?: string | undefined,
) {
  if (!agentId) return undefined;
  const cleanProviderId = runtimeProviderId?.trim() || undefined;
  const pending = new Map<string, MatterRelayMailInfo>();
  const forwarded = new Set<string>();
  for (const mail of mails) {
    const meta = mail.metadata;
    if (isAsyncWakeup(mail)) {
      linkAsyncTurn(mail, pending);
    } else if (mail.kind === "boss_instruction") {
      // A new user turn supersedes earlier pending returns. Steering and approvals
      // within the current turn leave its caller intact.
      if (meta?.followupTaskId || meta?.reviewTaskId || meta?.fanoutTaskIds) pending.clear();
      const followupTaskId = asTrimmed(meta?.followupTaskId);
      const returnToProviderId = asTrimmed(meta?.returnToProviderId);
      if (followupTaskId && returnToProviderId && mail.toAgentId === agentId) {
        const toProviderId = asTrimmed(meta?.relayToProviderId) ?? asTrimmed(meta?.oneShotProviderId);
        if (!cleanProviderId || !toProviderId || toProviderId === cleanProviderId) {
          const contextMode = normalizeMatterContextMode(meta?.contextMode) ?? "continue";
          pending.set(followupTaskId, {
            mailId: mail.id,
            intent: "collaborate",
            contextMode,
            hop: 1,
            maxHops: DEFAULT_MATTER_RELAY_MAX_HOPS,
            fromAgentId: mail.toAgentId,
            toAgentId: mail.toAgentId,
            returnToAgentId: mail.toAgentId,
            ...(toProviderId ? { toProviderId } : {}),
            ...(asTrimmed(meta?.relayToModel) ? { toModel: asTrimmed(meta?.relayToModel) } : {}),
            returnToProviderId,
            ...(asTrimmed(meta?.returnToModel) ? { returnToModel: asTrimmed(meta?.returnToModel) } : {}),
            ...(normalizeReasoningEffort(meta?.returnToReasoningEffort)
              ? { returnToReasoningEffort: normalizeReasoningEffort(meta?.returnToReasoningEffort) }
              : {}),
            freshContext: contextMode === "clean",
            autoReturn: false,
            wokenTaskId: followupTaskId,
            subject: mail.subject,
          });
        }
      }
    } else {
      const info = extractMatterRelayInfoFromMail(mail);
      if (!info?.wokenTaskId) continue;
      const previous = info.sourceTaskId && pending.get(info.sourceTaskId);
      if (previous) forwarded.add(previous.mailId);
      const matchesAgentReturn = Boolean(info.toAgentId === agentId && info.returnToAgentId && !info.autoReturn);
      const matchesEngineReturn = Boolean(
        info.toAgentId === agentId
        && info.returnToProviderId
        && !info.autoReturn
        && (!cleanProviderId || !info.toProviderId || info.toProviderId === cleanProviderId),
      );
      if (matchesAgentReturn || matchesEngineReturn) {
        pending.set(info.wokenTaskId, info);
      }
    }
  }
  const relay = pending.get(taskId);
  if (!relay || forwarded.has(relay.mailId)) return undefined;
  return { ...relay, includesTask: (id: string) => pending.get(id) === relay };
}

/** Follow the actual dispatch chain. A newer instruction may already be queued. */
export function findRelayUserInstruction(mails: readonly MailboxMessage[], sourceTaskId?: string): string | undefined {
  const visited = new Set<string>();
  let taskId = sourceTaskId;
  while (taskId && !visited.has(taskId)) {
    visited.add(taskId);
    const instruction = mails.find(({ kind, fromAgentId, metadata }) =>
      kind === "boss_instruction" && !fromAgentId && (
        metadata?.followupTaskId === taskId || metadata?.reviewTaskId === taskId
        || (Array.isArray(metadata?.fanoutTaskIds) && metadata.fanoutTaskIds.includes(taskId))
      ),
    );
    if (instruction && isAsyncWakeup(instruction)) {
      taskId = asTrimmed(instruction.metadata?.asyncSourceTaskId);
      continue;
    }
    if (instruction) return instruction.body.trim();
    taskId = findRelayInfoForTask(mails, taskId)?.sourceTaskId;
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
  const byWokenTaskId = new Map<string, MatterRelayMailInfo>();
  for (const mail of params.mails) {
    if (isAsyncWakeup(mail)) {
      linkAsyncTurn(mail, byWokenTaskId);
      continue;
    }
    const info = extractMatterRelayInfoFromMail(mail);
    if (!info) continue;
    if (params.waveId && info.waveId && info.waveId !== params.waveId) continue;
    relayInfos.push(info);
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
  fromEngineLabel?: string;
  toEngineLabel?: string;
  relayChain?: readonly MatterRelayChainNode[];
  returnToAgentName?: string;
  returnToAgentId?: string;
  returnToEngineLabel?: string;
  returnToProviderId?: string;
}): string {
  const remaining = Math.max(0, params.maxHops - params.hop);
  const intentLabel = MATTER_RELAY_INTENT_LABELS[params.intent];
  const isCrossEngineSameAgent = Boolean(
    params.fromEngineLabel
    && params.toEngineLabel
    && (!params.toAgentId || !params.fromAgentId || params.fromAgentId === params.toAgentId),
  );
  const fromDisplay = isCrossEngineSameAgent
    ? `引擎「${params.fromEngineLabel}」 → 当前引擎「${params.toEngineLabel}」`
    : params.fromAgentName
      ? (params.fromAgentId ? `「${params.fromAgentName}」(agentId: ${params.fromAgentId})` : `「${params.fromAgentName}」`)
      : (params.fromAgentId ? `伙伴(${params.fromAgentId})` : "同伴");
  const chainDisplay = !isCrossEngineSameAgent && params.relayChain && params.relayChain.length >= 2
    ? formatMatterRelayChain(params.relayChain, params.toAgentId)
    : undefined;

  const lines: string[] = [
    isCrossEngineSameAgent
      ? `【跨引擎接力 · 第 ${params.hop}/${params.maxHops} 跳（${intentLabel}，剩余可接力 ${remaining} 跳）】`
      : `【任务群聊协作交接 · 第 ${params.hop}/${params.maxHops} 跳（${intentLabel}，剩余可接力 ${remaining} 跳）】`,
    chainDisplay ? `- 交接链路：${chainDisplay}` : `- 交接来源：${fromDisplay}`,
  ];

  if (params.intent === "review") {
    lines.push(
      "- 按用户要求对照原件核查。首轮列全实质问题，复验聚焦上次问题与新增风险。给出位置、证据、影响和建议，区分已核实与未核实项。只要求检查时不改成果、不转派返工。",
    );
  } else if (params.intent === "revision") {
    lines.push(
      "- 仅修正用户明确授权的问题，通盘检查同类路径和上下游影响，验证后说明结果。只要求检查时给出意见即可。",
    );
  }

  if (params.returnToProviderId && isCrossEngineSameAgent) {
    const returnEngineDisplay = params.returnToEngineLabel
      ? `引擎「${params.returnToEngineLabel}」(${params.returnToProviderId})`
      : params.returnToProviderId;
    lines.push(
      `- 自动回传约定：你完成本步并输出清晰结论后，若未继续交接给其他引擎，系统会自动将你的完整结论交回 ${returnEngineDisplay} 续跑原会话收尾（无需再手动交回）。`,
      `- 受众提醒：向${returnEngineDisplay} 说明结论、依据、未核实项和待办，无需面向用户发推进卡。`,
    );
  } else if (params.returnToAgentId) {
    const returnDisplay = params.returnToAgentName
      ? `「${params.returnToAgentName}」(agentId: ${params.returnToAgentId})`
      : params.returnToAgentId;
    lines.push(
      `- 自动回传约定：你完成本步并在群聊汇报后，若未继续交接给其他伙伴，系统会自动将你的完整结论交回 ${returnDisplay} 收尾（无需再手动交回对方）。`,
      `- 受众提醒：向${returnDisplay} 说明结论、依据、未核实项和待办，无需面向用户发推进卡。`,
    );
  } else {
    lines.push(
      "- 自主推进与受众区分：完成后直接回复用户，无需再交给前序引擎/伙伴转述。需要借用另一款本地执行引擎协助时，调用 `run_engine_subagent({ engine, prompt, readOnly: true })` 直接在当前轮次获取结果。通过 `wakeup_watch_create`、`async_command_start` 等待自动续跑时，只用一句话交代当前进展与正在执行的后台任务即可（无需展开长篇阶段汇报或发推进卡）。",
    );
  }

  if (remaining === 0) {
    lines.push(
      `- 【最后一跳收敛硬约束】本轮自动协同已到上限（${params.hop}/${params.maxHops} 跳），不可再继续对外传球。若已达成一致请直接完整收口交付；若双方仍有核心分歧无法互相说服，请立即调用 \`team_escalate_to_boss\` 并列呈现双方观点与推荐方案，交给老板拍板。`,
    );
  } else if (remaining === 1) {
    lines.push(
      `- 【接力预算提醒】本轮协同仅剩最后 1 跳，请尽量推动收敛并达成可交付结论；若双方存在难以弥合的核心分歧，可直接调用 \`team_escalate_to_boss\` 交由老板拍板。`,
    );
  }

  return lines.join("\n");
}
