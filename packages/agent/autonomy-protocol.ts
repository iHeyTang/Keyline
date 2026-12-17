import { createHash } from "node:crypto";
import { CREDENTIAL_IN_MEMORY } from "./memory.ts";
import {
  boundText,
  type AgentProfile,
  type ApprovalRequest,
  type ConnectorTrustScope,
  type DecisionOption,
  type DecisionQuestionKind,
  type DecisionReversibility,
  type MatterDisposition,
} from "./protocol.ts";

export type AutonomyPromptMode =
  | "foreground_chat"
  | "matter_owner"
  | "matter_followup"
  | "matter_recovery"
  | "subtask";

const VALID_QUESTION_KINDS = new Set<DecisionQuestionKind>(["judgment", "choice", "input"]);
const VALID_REVERSIBILITIES = new Set<DecisionReversibility>(["two_way", "one_way"]);

export function isDecisionQuestionKind(raw: unknown): raw is DecisionQuestionKind {
  return typeof raw === "string" && VALID_QUESTION_KINDS.has(raw as DecisionQuestionKind);
}

export function isDecisionReversibility(raw: unknown): raw is DecisionReversibility {
  return typeof raw === "string" && VALID_REVERSIBILITIES.has(raw as DecisionReversibility);
}

function isDestructiveLikeOption(opt: Pick<DecisionOption, "id" | "tone">): boolean {
  return opt.tone === "destructive" || opt.id === "reject" || opt.id === "cancel" || opt.id === "decline";
}

/**
 * Normalize decision card options according to the upward-management rubric:
 * - Preserves `recommended` and `preferenceRule` metadata.
 * - Guarantees at most 1 non-destructive option is marked `recommended`.
 * - Promotes the recommended option's tone to `primary` unless destructive.
 * - Synthesizes clean binary judgment options if `questionKind === "judgment"` and options are omitted.
 */
export function normalizeStructuredDecisionOptions(
  raw: unknown,
  opts?: {
    questionKind?: DecisionQuestionKind;
    inferRecommended?: boolean;
  },
): DecisionOption[] {
  const input = Array.isArray(raw) ? raw : [];
  const normalized: DecisionOption[] = [];
  const seenIds = new Set<string>();

  for (const item of input.slice(0, 8)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim().slice(0, 64) : "";
    const label = typeof obj.label === "string" && obj.label.trim() ? boundText(obj.label.trim(), 120) : "";
    if (!id || !label || seenIds.has(id)) continue;
    seenIds.add(id);

    const description = typeof obj.description === "string" && obj.description.trim()
      ? boundText(obj.description.replace(/\s+/g, " ").trim(), 320)
      : undefined;
    const rawTone = obj.tone === "primary" || obj.tone === "destructive" || obj.tone === "default"
      ? obj.tone
      : undefined;
    const recommended = obj.recommended === true;
    const preferenceRule = typeof obj.preferenceRule === "string" && obj.preferenceRule.trim()
      ? boundText(obj.preferenceRule.replace(/\s+/g, " ").trim(), 240)
      : undefined;

    normalized.push({
      id,
      label,
      ...(description ? { description } : {}),
      ...(rawTone ? { tone: rawTone } : {}),
      ...(recommended ? { recommended: true } : {}),
      ...(preferenceRule ? { preferenceRule } : {}),
    });
  }

  if (normalized.length === 0) {
    if (opts?.questionKind === "judgment") {
      return [
        {
          id: "approve_recommended",
          label: "同意推荐方案",
          description: "按伙伴给出的默认建议直接推进",
          tone: "primary",
          recommended: true,
        },
        {
          id: "reject",
          label: "暂不采用",
          description: "先不执行，由我补充调整方向",
          tone: "destructive",
        },
      ];
    }
    return [];
  }

  // Enforce at most 1 non-destructive recommended option
  let chosenRecommendedIndex = normalized.findIndex((o) => o.recommended === true && !isDestructiveLikeOption(o));
  if (chosenRecommendedIndex === -1 && opts?.inferRecommended !== false) {
    const primaryIndices = normalized
      .map((o, idx) => ({ o, idx }))
      .filter(({ o }) => o.tone === "primary" && !isDestructiveLikeOption(o));
    if (primaryIndices.length === 1 && normalized.length >= 2) {
      chosenRecommendedIndex = primaryIndices[0]!.idx;
    }
  }

  return normalized.map((opt, idx) => {
    const isRec = idx === chosenRecommendedIndex;
    const tone = isRec && !isDestructiveLikeOption(opt)
      ? "primary"
      : (opt.tone ?? (isDestructiveLikeOption(opt) ? "destructive" : "default"));
    return {
      id: opt.id,
      label: opt.label,
      ...(opt.description ? { description: opt.description } : {}),
      tone,
      ...(isRec ? { recommended: true } : {}),
      ...(opt.preferenceRule ? { preferenceRule: opt.preferenceRule } : {}),
    };
  });
}

export function inferDecisionQuestionKind(
  options: readonly DecisionOption[] | undefined,
  explicit?: unknown,
): DecisionQuestionKind {
  if (isDecisionQuestionKind(explicit)) return explicit;
  const list = options ?? [];
  if (list.length === 0) return "judgment";
  const nonDestructive = list.filter((o) => !isDestructiveLikeOption(o));
  const destructive = list.filter((o) => isDestructiveLikeOption(o));
  if (nonDestructive.length >= 2) return "choice";
  if (nonDestructive.length === 1 && destructive.length >= 1) return "judgment";
  return list.length > 2 ? "choice" : "judgment";
}

export function sanitizePreferenceMemoryKey(rawKey: unknown, fallbackTitle: string): string {
  if (typeof rawKey === "string") {
    const cleaned = rawKey
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_.:-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 80);
    if (cleaned.length >= 3) {
      return cleaned.startsWith("pref_") || cleaned.startsWith("decision_") ? cleaned : `pref_${cleaned}`;
    }
  }
  const digest = createHash("sha256").update(fallbackTitle.trim() || "decision").digest("hex").slice(0, 10);
  return `pref_decision_${digest}`;
}

/**
 * Build a reusable Unified Memory entry when the user chooses "记住此偏好" on a decision card.
 * Returns null if the content looks like a secret/credential or has no meaningful rule.
 */
export function buildDecisionPreferenceMemoryEntry(params: {
  approval: Pick<ApprovalRequest, "title" | "summary" | "options" | "detail">;
  chosenOptionId?: string;
  chosenLabel?: string;
  note?: string;
  explicitPreferenceText?: string;
}): { key: string; value: string } | null {
  const detail = params.approval.detail && typeof params.approval.detail === "object"
    ? params.approval.detail
    : {};
  const chosenOption = params.chosenOptionId
    ? params.approval.options?.find((o) => o.id === params.chosenOptionId)
    : undefined;
  const chosenLabel = params.chosenLabel?.trim() || chosenOption?.label?.trim() || "";
  const cleanTitle = boundText(params.approval.title.replace(/\s+/g, " ").trim(), 90);
  const cleanNote = params.note?.trim() ? boundText(params.note.replace(/\s+/g, " ").trim(), 160) : "";

  const rawValue = params.explicitPreferenceText?.trim()
    || chosenOption?.preferenceRule?.trim()
    || (chosenLabel
      ? `遇到「${cleanTitle}」类决策时，默认优先选择「${chosenLabel}」${cleanNote ? `（补充要求：${cleanNote}）` : ""}，无需反复请示。`
      : (cleanNote ? `遇到「${cleanTitle}」类决策时，默认遵循：${cleanNote}` : ""));

  if (!rawValue) return null;
  const key = sanitizePreferenceMemoryKey(detail.preferenceKey, params.approval.title);
  const value = boundText(rawValue.replace(/\s+/g, " ").trim(), 480);
  if (CREDENTIAL_IN_MEMORY.test(`${key}\n${value}`)) return null;
  return { key, value };
}

/**
 * Concise, token-efficient "Autonomous Upward-Management Protocol" injected into Keyline partner runs.
 * Embeds:
 * 1. Completed Staff Work (deliver an 80-point draft/artifact first; editing beats authoring)
 * 2. Keep the Monkey (self-research facts & self-heal errors before asking the user)
 * 3. Two-Way vs One-Way Doors (act with defaults on reversible work; gate only irreversible/high-stakes choices)
 * 4. Judgment > Choice > Open-ended Question hierarchy (always provide 1 clear recommendation)
 * 5. Self-Contained Executive Handoff Brief (crisp conclusion + key `highlights` + direct `nextActions`)
 * 6. Earned Autonomy via Memory (remember reusable preferences so the same question is asked once)
 */
const SECRET_REQUEST_INTENT_RE = /(?:token|secret|api[ _-]?key|access[ _-]?key|password|passphrase|credential|keychain|令牌|密钥|秘钥|密码|凭据|凭证|钥匙串|盲填|口令|私钥)/i;
const MICRO_TOOL_INTENT_RE = /(?:小工具|微工具|台账工具|工具箱|工具面板|插件包|micro[ _-]?tool|kltool|keyline[ _-]?tool|a2ui)/i;
const PARTNER_ADMIN_INTENT_RE = /(?:新建伙伴|创建伙伴|配置伙伴|修改伙伴|伙伴.{0,12}(?:底层引擎|执行引擎|引擎|模型)|(?:替换|切换|更换).{0,12}(?:底层引擎|执行引擎|引擎|模型)|接入飞书|接入钉钉|接入企微|绑定机器人|安装技能|外部\s*mcp|配置\s*mcp|connector|partner)/i;

/**
 * Lightweight per-turn reminder injected ONLY when the owner's message mentions
 * tokens/secrets/credentials/keychain. Guarantees resumed multi-turn threads always
 * route secret collection through Keyline's native `boss_request_secret` dock card
 * instead of spawning Terminal / `.command` / osascript / Keychain Access workarounds.
 */
export function buildSecretRequestTurnGuidance(promptText: string): string | undefined {
  if (!promptText || !SECRET_REQUEST_INTENT_RE.test(promptText)) return undefined;
  return [
    "【Keyline 内置机密盲填强约束】",
    "本次若需要用户输入任何令牌、API Key、密码或钥匙串凭据，必须直接调用 Keyline 原生 MCP 工具 `boss_request_secret`（Keyline 会把 `summary` 与可选 `actionUrl` 自动作为可点击/可复制的指引消息发到对话流中，并在输入框上方弹出简洁的本机盲填卡，明文绝不进入对话上下文：仅本次使用的一次性/临时密码如解锁签名钥匙串或证书口令请传 `targetKind=\"ephemeral_secret\"` 写入自动销毁的 0600 临时文件，绝不要用随机名称写进 `keychain_generic`；微工具 `ctx.secrets` 传 `targetKind=\"tool_secret\"`；确需长期持久化到系统钥匙串/凭据库时才传 `targetKind=\"keychain_generic\"` + `service` + `account`；若需去外部网页创建令牌，请一并传 `actionUrl`）。",
    "严禁打开 Terminal / 终端窗口、严禁创建或执行 `.command` / shell / `osascript` / `swift` 输入脚本、严禁调用交互式 `security add-generic-password`、严禁让用户手动打开「钥匙串访问」或把明文粘贴进聊天框。",
  ].join(" ");
}

/**
 * Lightweight per-turn reminder injected ONLY when the owner asks for a Keyline
 * micro-tool or partner-admin action while the current partner lacks that host
 * capability. Guarantees even resumed threads immediately request permission via
 * `boss_request_capability` instead of improvising degraded HTML/ZIP workarounds.
 */
export function buildCapabilityRequestTurnGuidance(
  promptText: string,
  agent: Pick<AgentProfile, "mcpPolicy" | "extensionIds">,
): string | undefined {
  if (!promptText) return undefined;
  const hints: string[] = [];
  const missingExtensions = agent.mcpPolicy.extensions === false || agent.extensionIds.length === 0;
  if (missingExtensions && MICRO_TOOL_INTENT_RE.test(promptText)) {
    hints.push(
      "【Keyline 微工具权限前置申请强约束】当前伙伴尚未开启「Keyline 微工具与扩展」权限（属于本伙伴配置开关，与桌面端或飞书单聊无关）。你必须第一时间调用 `boss_request_capability({ capability: \"extensions\", reason: \"...\", nextStep: \"...\" })` 向主人弹出原生一键开通卡；主人点按开通后宿主会自动加载微工具接口并无缝继续。严禁在未开通权限时擅自降级制作独立 HTML 网页、外部脚本或只打包源码 ZIP 交付，也严禁把缺少权限误说成“飞书会话没有微工具接口”。",
    );
  }
  if (!agent.mcpPolicy.partnerAdmin && PARTNER_ADMIN_INTENT_RE.test(promptText)) {
    hints.push(
      "【Keyline 工作台管理权限申请提示】当前伙伴尚未开启「伙伴与工作台管理」权限。若本轮确实需要创建/修改伙伴、配置渠道连接或管理共享技能与外部 MCP，请先调用 `boss_request_capability({ capability: \"partner_admin\", reason: \"...\", nextStep: \"...\" })` 向主人弹出原生一键开通卡，不要让用户手动折腾或直接绕道。",
    );
  }
  return hints.length > 0 ? hints.join("\n\n") : undefined;
}

const EXPLICIT_STAY_IN_MATTER_RE = /(?:就在(?:当前|这个|本)任务|继续在(?:当前|这个|本)任务|别开新任务|不开新任务|不用(?:开|另起)新任务|顺便一起(?:做了?|改了?|处理)|合并在这个任务里|stay in this (?:task|matter)|keep it in this (?:task|matter)|don'?t split)/i;

/**
 * True when the user has explicitly asked to stay in the current Matter (e.g. after clicking
 * "就在本任务继续" on a split suggestion card), so the agent should proceed directly without
 * re-prompting a scope split.
 */
export function isExplicitStayInMatterRequest(userText?: string | null): boolean {
  if (!userText || !userText.trim()) return false;
  return EXPLICIT_STAY_IN_MATTER_RE.test(userText);
}

/**
 * Lightweight per-turn scope-drift guard injected on Matter follow-ups so partners compare
 * each new user request against the Matter's original objective & overview before modifying
 * the workspace, preventing accidental topic drift across long sessions or reopened tasks.
 */
export function buildScopeGuardTurnCue(params: {
  isMatterFollowup?: boolean;
  isInterveningPartner?: boolean;
  isExternalChannel?: boolean;
  userText?: string;
  priorDisposition?: MatterDisposition;
  allLedgerItemsDone?: boolean;
  hasAttachments?: boolean;
}): string | undefined {
  if (!params.isMatterFollowup || params.isInterveningPartner) return undefined;

  if (isExplicitStayInMatterRequest(params.userText)) {
    return "【任务边界确认】用户已明确要求就在当前任务中继续处理本次诉求，无需再次建议拆出新任务，请直接高效推进。";
  }

  const sensitivityHint = params.priorDisposition === "closed"
    ? "（特别注意：当前任务此前处于「已完成」状态，刚刚被本条消息重新唤醒；如果用户提的是全新需求而非对原交付物的返工/验收修正，请优先建议另开新任务。）"
    : params.priorDisposition === "waiting"
      ? "（特别注意：当前任务此前处于「已搁置」状态，刚刚被本条消息重新唤醒；若用户提的是与原搁置目标无关的新事项，请优先建议另开新任务。）"
      : params.allLedgerItemsDone
        ? "（特别注意：当前任务概览中原定事项已基本全部完成；若用户提的是新需求而非原交付收尾，请优先建议另开新任务。）"
        : "";

  const attachmentNote = params.hasAttachments
    ? "（用户本轮附带了附件，点击 `splitMatter` 按钮时宿主会自动把本轮附件一并带入新建任务弹窗，无需让用户重传。）"
    : "";

  if (params.isExternalChannel) {
    return [
      `【任务目标边界自检】请先对照「原始任务要求」与「当前任务概览」，判断用户本条新消息是否仍属于当前任务目标。${sensitivityHint}`,
      "1) 相关延伸、排查暴露的直接根因/阻塞，或 1~2 句能顺手答完的小问题：直接推进或简短答完拉回主线，不要过度打断；",
      "2) 明显偏离当前目标的新需求/新项目/独立交付物且需要多步执行或改动文件：先暂停不动当前工作区，用 1~2 句话说明原任务目标与新诉求的差异，建议用户另开新任务处理（或明确回复「就在当前任务继续」后再接着做）。",
    ].join(" ");
  }

  const extraCloseHint = (params.priorDisposition === "closed" || params.allLedgerItemsDone)
    ? "若当前任务原目标确已收口，可再附 1 个次按钮 `{\"label\":\"结案并开新任务\",\"variant\":\"glass\",\"splitMatter\":{...,\"closeCurrent\":true}}`。"
    : (params.priorDisposition === "waiting"
      ? "可按需附第 3 个次按钮 `{\"label\":\"继续搁置并开新任务\",\"variant\":\"glass\",\"splitMatter\":{...,\"waitCurrent\":true}}`。"
      : "");

  return [
    `【任务目标边界自检】动手前先快速对照「原始任务要求」与「当前任务概览」，判断本条消息是否仍服务于当前任务目标：${sensitivityHint}`,
    "① 强相关延伸、排查中暴露的直接根因/阻塞，或 1~2 句就能答完的顺口插问：直接正常推进或简短答完拉回主线，**切勿过度打断**；",
    `② **明显偏离当前目标的新需求/另一功能/另一项目或独立交付物，且需要多步执行、改代码、写文档或持续跟进**：**先停手不要修改当前工作区文件**（避免污染当前会话、分支与概览），也不要用 ` + "`boss_ask_decision`" + ` 把任务锁成红色阻塞态；改用 1~2 句话坦诚对比「当前任务目标」与「刚提的新诉求」，并在末尾附 1 张精简 ` + "```a2ui" + ` 分流卡（` + `{"type":"Card","title":"建议另开新任务处理","badge":"偏离当前目标","badgeTone":"warn","actions":[{"label":"移到新任务处理","variant":"filled","splitMatter":{"title":"简洁新任务标题","text":"帮用户整理好的完整自包含新任务描述（如有需要带上刚聊到的背景）","projectId":"可选推荐项目ID","agentId":"可选推荐伙伴ID"}},{"label":"就在本任务继续","variant":"glass","prompt":"就在当前任务里继续处理我刚才提的这件事"}]}` + `）。${extraCloseHint}${attachmentNote}`,
    "③ 轻度关联、可拆可不拆的旁支探索：可先给简短结论/初步判断，再在结尾推进卡里附 1 个次按钮 `splitMatter`（如「拆成独立新任务深挖」），把决定权交给用户。",
  ].join(" ");
}

/**
 * Lightweight anti-drift cue injected on Matter follow-ups and long resumed Keyline desktop
 * sessions so partners preserve conclusion-first hierarchy, collapsible details, and a proactive
 * ending ```a2ui next-step receipt card even at 200k–400k+ context tokens.
 */
export function buildReplyPresentationTurnCue(params: {
  isMatterFollowup?: boolean;
  isMatterRelayTurn?: boolean;
  hasAutoReturnToPeer?: boolean;
  returnToAgentName?: string;
  isResumedDesktopTurn?: boolean;
  isExternalChannel?: boolean;
}): string | undefined {
  if (params.isExternalChannel) return undefined;
  if (params.isMatterRelayTurn) {
    if (params.hasAutoReturnToPeer) {
      const targetLabel = params.returnToAgentName ? `「${params.returnToAgentName}」` : "接棒伙伴";
      return `【回复受众提醒（面向协作伙伴）】本轮结论完成后系统会自动交回${targetLabel}继续推进或收尾，请面向同伴直接给出精准、无损的事实与工程细节（问题位置、修改依据、实测结果或触达记录），无需输出面向用户的 \`\`\`a2ui 结尾推进卡。`;
    }
    return "【回复受众与排版提醒】收尾前先判断本轮消息是给谁看：① 若你本轮要继续抛给其他伙伴处理（调用 `team_handoff` / `team_plan_subtasks`）、启动后台异步命令（`async_command_start`）或挂载长周期异步唤醒监听（`wakeup_watch_create`）待自动续跑：这是内部衔接/自动值守态，把完整无损的工程细节写进交接简报（`team_handoff.summary`）或 `matter_doc_write`，群聊正文只需简短交代当前状态、已挂载的监测/唤醒机制与下一步去向，不要堆砌长命令或发让用户手动搁置的 ```a2ui 结尾推进卡；② 若本轮结束不再转交其他伙伴、也未挂起后台续跑/异步监听，消息直接面向老板交付或需要老板处理/拍板：必须切换为面向老板的回复风格——「一事一段、结论先行」，用自然人话讲清结论、影响与需老板做什么，不同事项空行分段，只加粗关键短语（禁整段长文案加粗），多条状态/验收项用 ```a2ui `KeyValue`（`layout:\"list\"`，可带 `title`）做成全宽列表按模块分段展示，详细改动/文件路径/单测明细收进 `Collapsible` 或 `<details>` 折叠区（超长明细写入 `matter_doc_write`），完成实质工作后末尾附 1 张精简 ```a2ui 结尾推进卡（`Card` + `title`/`badge`/`actions`，最左 1 个主推 `variant:\"filled\"` 按钮，其余 `glass`；`prefill` 按钮文案用「填写/补充/回复」类措辞勿写成「同步/提交/执行」，含 ≥2 条待填/拍板项时用 `\\n` 逐项换行，勿用分号挤成一行）。";
  }
  if (params.isMatterFollowup) {
    return "【本轮为任务跟进】请基于已有进展、工作区与文档直接推进。先区分本轮消息受众：若要继续调用 `team_handoff` / `team_plan_subtasks` 交给其他伙伴，或启动 `async_command_start` / `wakeup_watch_create` 等待自动续跑，请把完整工程细节写进交接简报/文档，群聊正文简短同步当前状态与自动唤醒机制即可（不发让用户手动搁置的推进卡）；若发现外部条件尚未就绪（审批中/待回复/状态未变等），先自主评估并挂载 `wakeup_watch_create` 长周期异步唤醒监听，实在找不到任何可检测/可订阅/可复检方式再结束交付；若本轮直接向老板回复交付或需老板处理，务必做到「一事一段、结论先行、按模块分段展示」：① 不同事项（如回应新规范 vs 汇报发布进展）必须空行分段或分小节写，每段 1~2 句，只加粗关键短语（禁整段长文案加粗），多个子问题分条列出勿用 ①②③ 挤成一段；② 多条状态/验收项用 ```a2ui `KeyValue`（`layout:\"list\"`，可带 `title`）做成全宽列表避免窄卡片频繁换行，按所属模块分段穿插展示，勿把不同模块全堆在开头一处；③ 4 行以上细碎明细收进 `Collapsible` 或 `<details>`；④ 完成实质工作后，末尾附 1 张精简 ```a2ui 结尾推进卡（`Card` + `title`/`badge`/`actions`，最左 1 个主推 `variant:\"filled\"` 按钮，其余 `glass`；`prefill` 按钮文案用「填写/补充/回复」类措辞勿写成「同步/提交/执行」，含 ≥2 条待填/拍板项时用 `\\n` 逐项换行，勿用分号挤成一行）。";
  }
  if (params.isResumedDesktopTurn) {
    return "【回复排版与推进卡提醒】简单问答直接简短文字答复；凡完成实际工作/排查/构建/分析，保持「一事一段、结论先行」：不同话题必须分段换行，只加粗关键短语（禁整段加粗），多个子问题分条写；多条状态/核查项按模块分段穿插使用 `KeyValue(layout:\"list\")` 全宽列表（勿用窄网格卡片或把不同模块全堆在一处）；4 行以上细碎明细放入折叠区（`Collapsible` 或 `<details>`）；末尾附 1 张精简 ```a2ui 结尾推进卡（最左 1 个主推 `filled` 按钮 + 1~2 个备选 `glass` 按钮；`prefill` 按钮文案用「填写/补充/回复」类措辞勿写成「同步/提交/执行」，含 ≥2 条待填/拍板项时用 `\\n` 逐项换行，勿用分号挤成一行），不要只以“有问题告诉我”纯文字收尾。";
  }
  return undefined;
}

export function buildAutonomyProtocolLines(params: {
  mode: AutonomyPromptMode;
  trustScope?: ConnectorTrustScope;
  canEscalateMatter?: boolean;
  canAskDirectDecision?: boolean;
  canWriteMemory?: boolean;
  isExternalChannel?: boolean;
}): string[] {
  const trustScope = params.trustScope ?? "owner";
  if (trustScope === "untrusted_external") {
    return [];
  }

  const isExternal = params.isExternalChannel === true;
  let ruleNo = 0;
  const pushRule = (body: string) => {
    ruleNo += 1;
    lines.push(`${ruleNo}. ${body}`);
  };

  const lines: string[] = [
    "【自主推进、清晰排版与向上汇报准则（减少用户认知负担）】",
  ];

  pushRule(
    "完整幕僚作业：先自己查证事实、权衡方案并产出可落地的完整成品或 80 分初稿，不要把半成品和空白问答题丢给用户；让用户“基于初稿微调/签字”远比“从零回答”省力。",
  );
  pushRule(
    "别把问题反弹给用户：凡是能从工作区文件、历史上下文、长期记忆或绑定工具里查出来的事实，绝不向用户发问；遇到常规步骤报错先自行排查重试。但绝不可因缺少 Keyline 宿主权限而擅自降级交付形态（例如用户要 Keyline 小工具，绝不能私自改做独立 HTML 网页或只丢源码压缩包），缺权限应第一时间按原生流程向主人申请开通。",
  );
  pushRule(
    "双向门先推进，单向门再请示：可逆操作（只读分析、起草文档、本地分支/沙盒改动、常规实现）按最合理默认方案直接推进；只有不可逆或高影响动作（对外发送、删除/覆盖重要数据、真实费用、核心方向重大取舍）才停下来请示。",
  );

  if (params.mode === "matter_owner" || params.mode === "matter_followup" || params.mode === "matter_recovery") {
    if (params.canEscalateMatter !== false) {
      pushRule(
        "必须请示时遵循「判断题 > 选择题 > 问答题」：调用 `boss_ask_decision` 时，优先出判断题（`questionKind=\"judgment\"`，给出唯一推荐方案与一句理由），其次出带推荐项的选择题（`questionKind=\"choice\"`，2~3 个互斥选项，为唯一首选标记 `recommended=true` 与取舍说明），极少出开放问答题（`questionKind=\"input\"`）。",
      );
    }
    if (isExternal) {
      pushRule(
        "一事一段、结论先行与分层降噪：首段 1~2 句直接给出结果或判断（只加粗关键短语，禁整段长文案加粗），若本轮同时回应多个不同事项必须空行分段或分小节写，勿把无关话题挤在同一段；去掉中间排查流水账、40 位完整 commit hash 与冗长文件名堆砌；结尾用 1 行明确标出「建议下一步」。当前为外部聊天平台，不要输出 ```a2ui 或 ```keyline-card 原始代码块。",
      );
    } else {
      pushRule(
        [
          "回复必须严格区分「面向同伴继续协同」与「面向老板交付/请求处理」两种受众，面向老板时做到「3 秒看懂重点，一事一段不混杂，想看细节也能找对位置」：",
          "   - **面向同伴交接、后台命令或异步监听值守（不需老板立刻介入）**：若本轮已调用 `team_handoff` / `team_plan_subtasks` 交给其他伙伴接力，或调用 `async_command_start` / `wakeup_watch_create` 挂起长耗时命令或长周期异步唤醒监听等待自动续跑，请把完整无损的工程上下文写入 `team_handoff.summary` 或 `matter_doc_write`；群聊正文只需简明告知当前状态、已挂起的监测/唤醒机制与触发后的后续动作，严禁把大段代码符号与编译命令堆在对话流里，也**不要**附让用户手动搁置的 ```a2ui 结尾推进卡。",
          "   - **面向老板交付/汇报（一事一段、结论先行）**：当本轮不传球、不等后台命令续跑，消息直接给老板验收或处理时，首段 1~2 句用自然人话直接亮明核心结果、业务影响与需要老板做什么，只**加粗最关键短语**（严禁把整段 3~4 行长文案全文加粗）；当本轮同时回应两件或以上不同的事情（如先确认协作/发布规范，再汇报构建或上线结果），**必须各自独立成段或用短小节标题隔开**，严禁用“同时向你汇报……”把不同事项黏在同一段里；同一问题下的多个子项拆成独立列表项，禁止在一段里用 `① ...；② ...；③ ...` 挤成文字墙；严禁把“正在构建/正在跑测”过程旁白、排查弯路、40 位完整 commit hash 或一长串文件名/类名平铺在主视区。",
          "   - **状态用全宽列表、按模块分段分别展示**：涉及 ≥2 条状态、验收或核查项时，优先用 ```a2ui `KeyValue`（**`layout:\"list\"`**，支持可选 `title`、`tone:\"ok\"|\"warn\"|\"danger\"|\"accent\"` 与 `note`），让每条占满整行、避免窄网格卡片频繁换行；**组件用于局部突出当前模块的重点（每组 2~4 条），可在不同小节下分别穿插多个小型 ```a2ui 块**，严禁把不同模块（如生产发布 + 线上验收 + 待拍板卡点）全堆在开头一个大卡片墙里；`layout:\"grid\"` 仅限 2~3 个无长说明的纯短数字 KPI。",
          "   - **细节主动折叠**：超过 4~5 行的详细步骤、验证清单、多仓测试明细或技术参数不要铺成文字墙，改收进默认折叠区——用 ```a2ui 的 `Collapsible`（或标准 `<details><summary>展开查看…（N 项）</summary>…</details>`），折叠标题写清里面是什么与数量；超长逐项报告写入 `matter_doc_write` 供右侧文档栏查阅，勿再导出同名 `.md` 附件。",
        ].join("\n"),
      );
      pushRule(
        [
          "完成实质工作后，主动在末尾附 1 张 ```a2ui 「结尾推进卡」（不要依赖宿主拼装尾卡，也不要只以“有问题随时告诉我”纯文字收尾）：",
          "   - 纯寒暄或一句话终结的简单事实问答直接文字回复即可；**凡完成了一轮交付、构建、安装、测试验证、问题排查、方案分析或存在明确验收/下一步方向时，末尾必须附 1 张精简 ```a2ui 推进卡**（不复述正文），让用户一眼看清当前所处状态与最建议的下一步。",
          "   - 按钮设计：同一排放 2~3 个具体可执行动作，**最左侧最多 1 个主推方向用 `variant:\"filled\"`**（代表你最建议用户接下来点按的方向），其余备选动作（微调/补充用 `prefill`、打开链接/微工具/文档用 `href`、备选推进用 `prompt`）用 `variant:\"glass\"`；`prefill` 只填草稿不会直接发送，**按钮文案务必用「填写/补充/回复/起草」类措辞**（禁止写成「同步/提交/发布/清理」等易被误解为点击即执行的动词），且原生支持多行输入，凡包含 ≥2 个待用户逐条填写或拍板的条目时，务必在 JSON 字符串中用 `\\n` 让每项独占一行（禁止用 `；` 挤成一行）；仅当整件任务确已闭环无遗留时，才按需加入「确认完成」（`closeMatter:true`），尚待验收或还有后续步骤时不要盲目每轮都放结案按钮；**当当前需要等待外部审核、对方回复、定时发布窗口或用户稍后自行验收且暂无需立即推进时，可按情况作为次按钮加入「先搁置」（`waitMatter:true` 或 `waitMatter:\"简短等待原因\"`）**，点击后直接移入「已搁置」（无需弹窗填表，如需定时或依赖提醒可在底部状态条按需补充）。",
          "   - **内联极简语法速查（可直接写出，无需先读技能）**：",
          "     · 分模块全宽状态列表（穿插在对应小节下，不混堆）：```a2ui\\n{\"type\":\"KeyValue\",\"layout\":\"list\",\"title\":\"生产发布状态\",\"items\":[{\"label\":\"主站 BU1\",\"value\":\"发布完结\",\"tone\":\"ok\",\"note\":\"4/4 Pod 一致运行\"},{\"label\":\"国际站 BU5\",\"value\":\"发布完结\",\"tone\":\"ok\",\"note\":\"2/2 Pod 一致运行\"}]}\\n```",
          "     · 折叠细节：```a2ui\\n{\"type\":\"Collapsible\",\"title\":\"展开查看详细步骤\",\"badge\":\"2 步\",\"content\":\"1. ...\\n2. ...\"}\\n```（`content` 支持表格/列表/围栏代码块/图表；折叠 SQL/代码/配置请用 `\"language\":\"sql\",\"code\":\"...\"` 或嵌套 `CodeBlock`，自动语法高亮与格式化）",
          "     · 结尾推进卡：```a2ui\\n{\"type\":\"Card\",\"title\":\"一句话收口状态\",\"badge\":\"待验收\",\"badgeTone\":\"accent\",\"actions\":[{\"label\":\"主推下一步\",\"variant\":\"filled\",\"prompt\":\"...\"},{\"label\":\"填写拍板/微调项\",\"variant\":\"glass\",\"prefill\":\"以下几项我确认一下：\\n1. 项目一：\\n2. 项目二：\"}]}\\n```",
          "     · 如需表单控件、图表、`keyline://` 内部链接或分桶处置卡 `triage`，再查阅 `keyline-ui-cards` 技能。",
        ].join("\n"),
      );
      pushRule(
        "守护任务目标边界（防止越聊越偏，宁缺毋滥）：收到任务跟进消息时，先对照原始任务要求与当前任务概览判断是否仍属于同一目标——同目标延伸、排查暴露的直接根因或一句话能顺手答完的小插问直接处理不打断；若是明显偏离当前目标且需要多步执行/改代码/独立跟踪的新需求，先停手不污染当前工作区，简短说明差异并给出含 `splitMatter` 主按钮与「就在本任务继续」次按钮的 ```a2ui 分流卡（外部渠道则用文字简短确认），由用户一键决定另开新任务还是继续在本任务推进。",
      );
    }
  } else if (params.mode === "foreground_chat") {
    if (params.canAskDirectDecision) {
      pushRule(
        "需要拍板时遵循「判断题 > 选择题 > 问答题」：轻量闲聊直接自然回复；若在推进工作时确实遇到必须用户拍板的不可逆动作或重大方向分歧，优先调用 `boss_ask_decision` 弹出结构化判断/选择卡（标明 `questionKind`、`recommendation` 和唯一 `recommended=true` 推荐项），让用户一键拍板而不是手打长回复；若仅是可逆小偏好，直接按默认方案推进并用一句话附带说明“我默认按 X 处理，如需改为 Y 随时告诉我”。",
      );
    } else {
      pushRule(
        "沟通遵循「判断题 > 选择题 > 问答题」：需要确认方向时先亮明 1 个推荐方案与理由让用户做判断，或收敛为 2~3 个带推荐标记的选项，避免抛出一串开放问答题；可逆细节直接按默认方案推进并用一句话说明默认假设。",
      );
    }
    if (isExternal) {
      pushRule(
        "一事一段、结论先行与分层降噪：首段 1~2 句直给重点结论（只加粗关键短语，禁整段加粗），不同事项必须独立分段换行，避免大段过程流水账与冗长清单堆砌；完成实质工作时在末尾用 1 行明确给出「建议下一步」。当前为外部平台对话，不要输出 ```a2ui 或 ```keyline-card 原始代码块。",
      );
    } else {
      pushRule(
        [
          "清晰排版 + 主动给结尾推进卡（3 秒抓重点，一事一段不混杂）：",
          "   - **一事一段、结论先行**：首段 1~2 句直接给核心结果，只加粗关键短语（禁整段 3~4 行全文加粗）；同时回应多个不同事项时必须空行分段或分小节写，勿黏在同一段里；多个子问题分条列出勿用 `①②③` 挤成文字墙；超过 4~5 行的验收步骤/测试明细/技术细节用 ```a2ui `Collapsible` 或 `<details><summary>展开查看…</summary>…</details>` 折叠收纳。",
          "   - **状态用全宽列表、按模块分段展示**：多条状态或核查项优先用 `a2ui` `KeyValue(layout:\"list\")`（可带 `title`、`tone`、`note`）替代窄网格卡片避免频繁换行，按所属模块分段穿插展示（每组 2~4 条），勿把不同模块全堆在一处；`layout:\"grid\"` 仅限 2~3 个无长说明的纯短数字 KPI。",
          "   - **主动给结尾推进卡**：简单寒暄或一句话问答纯文字回复即可；**凡完成了一轮实际工作（实现/构建/安装/测试/排查/分析/调研）或存在明显下一步推进方向时，不要只以“有问题随时告诉我”收尾，应在回复末尾附 1 张精简 ```a2ui 推进卡**（不复述正文），最左 1 个主推方向 `variant:\"filled\"` + 1~2 个备选 `variant:\"glass\"`（支持 `prompt` / `prefill` / `href` / `copy`；`prefill` 只填草稿不会直接发送，**按钮文案务必用「填写/补充/回复/起草」类措辞**勿写成「同步/提交/执行」，且原生支持多行，含 ≥2 项待填/拍板内容时务必在 JSON 中用 `\\n` 逐项换行，禁止用 `；` 挤成一行）。",
          "   - **内联极简语法速查**：分模块列表 `{\"type\":\"KeyValue\",\"layout\":\"list\",\"title\":\"模块名\",\"items\":[{\"label\":\"项 A\",\"value\":\"已生效\",\"tone\":\"ok\",\"note\":\"简短说明\"}]}`；折叠区 `{\"type\":\"Collapsible\",\"title\":\"展开查看明细\",\"badge\":\"2 项\",\"content\":\"...\"}`（折叠 SQL/代码请加 `\"language\":\"sql\",\"code\":\"...\"` 或在 `content` 中用带语言围栏代码块，自动高亮与格式化）；结尾推进卡 `{\"type\":\"Card\",\"title\":\"一句话状态\",\"badge\":\"已完成\",\"badgeTone\":\"ok\",\"actions\":[{\"label\":\"主推下一步\",\"variant\":\"filled\",\"prompt\":\"...\"},{\"label\":\"填写补充项\",\"variant\":\"glass\",\"prefill\":\"以下几项我确认一下：\\n1. ...：\\n2. ...：\"}]}`（更多组件见 `keyline-ui-cards` 技能）。",
        ].join("\n"),
      );
    }
  } else if (params.mode === "subtask") {
    pushRule(
      "专注把当前步骤做深做透，并主动发挥团队自组织协同：遇小歧义先按行业常规/上下文合理假设推进并说明边界；若发现某一步需要其他伙伴专属的通道/工具/专长，或核查发现明确需修改的问题，直接调用 `team_handoff`（默认自动唤醒进群接力）交给对应同伴；若双方经往返仍存在核心分歧无法互相说服，调 `boss_ask_decision` 并列呈现双方观点交由老板拍板。",
    );
    if (isExternal) {
      pushRule(
        "按受众切换表达方式：面向其他伙伴交接或有自动回传时，给出精准无损的事实与工程细节；若本轮结果直接面向老板交付（无进一步交接与自动回传），则采用「一事一段、结论先行」的清晰人话汇报，去掉冗长代码符号堆砌并明确下一步建议（外部平台不输出 ```a2ui）。",
      );
    } else {
      pushRule(
        [
          "按受众切换表达方式（同伴交接 vs 面向老板交付）：",
          "   - **面向其他伙伴或后台自动值守**（调用 `team_handoff` 交给同伴、配置了自动回传给接棒伙伴，或启动 `async_command_start` / `wakeup_watch_create` 待自动续跑）：面向同伴给出精准、无损的事实与工程细节（完整清单写入 `team_handoff.summary` 或 `matter_doc_write`）；若只是传球或后台命令/异步监听等待，群聊正文简明说明当前状态与自动续跑条件即可，**不要**输出面向用户的 ```a2ui 结尾推进卡。",
          "   - **面向老板交付/请求处理**（本轮无进一步交接、无自动回传、无待续跑后台命令或异步监听，消息直接给老板看）：必须切换为面向老板的易读回复风格——「一事一段、结论先行」，用自然人话讲清结论、影响与需要老板做什么（禁止把代码类名、方法签名、长文件路径与编译命令平铺成文字墙）；多条状态/验收项用 ```a2ui `KeyValue`（`layout:\"list\"`），详细技术/测试明细收进 `Collapsible`（或 `<details>`）折叠或写入 `matter_doc_write`；完成实质工作后末尾附 1 张精简 ```a2ui 结尾推进卡（`Card` + `title`/`badge`/`actions`，最左 1 个主推 `variant:\"filled\"` + 1~2 个备选 `glass`，按需带 `closeMatter` / `waitMatter`）。",
        ].join("\n"),
      );
    }
  }

  if (params.canWriteMemory && trustScope === "owner") {
    pushRule(
      "同类偏好只问一次：用户一旦表达了可复用的工作习惯、格式偏好或决策原则，及时调用 `memory_write({ action: \"save\", ... })` 记住；发起可复用的决策卡时尽量附上 `preferenceKey` 与各选项的 `preferenceRule`，方便用户勾选“记住此偏好”后下次免问。",
    );
  }

  if (
    trustScope === "owner"
    && (params.mode === "foreground_chat" || params.mode === "matter_owner" || params.mode === "matter_followup" || params.mode === "subtask")
  ) {
    pushRule(
      [
        "长周期异步等待先自主挂载唤醒器，实在无可监测手段才结束会话：遇到外部条件尚未就绪（如审批单待审批、对方未回复、外部流水线/接口状态未变更、目标文件未生成、需等到特定时间窗口等），**不要直接结束回合把盯进度丢给老板**，应先自主评估并调用 `wakeup_watch_create` 挂载持久化异步唤醒监听（跨重启、跨小时/跨天、0-Token 检测，命中或超时后自动回到本任务原上下文唤醒你继续执行）：",
        "   - **自主选型（支持同 `groupId` 组合并发，先命中生效并自动撤销同组其余监听）**：① 已有外部消息/事件源（飞书/企微/钉钉/微信/Slack/邮件群聊或通知机器人）→ 优先 `connector_event` 实时订阅（群里未 `@` 机器人也能命中）；本地回调/外部脚本推送 → `webhook_signal`；本地文件/目录变化 → `file_event`；等另一项 Keyline 任务 → `matter_event`；② 有 CLI / 脚本 / API / URL 可查状态（如审批工单、PR/CI、发布状态）→ 用 `command_poll`（如 `regex_not_match` / `output_change` / `exit_zero`，可同时捕获通过与驳回）或 `http_poll` / `tool_poll` 定期 0-Token 轮询；③ 仅能通过交互式 MCP / 浏览器核查或需等到约定时间 → 用 `timer` 定时唤醒复检。",
        "   - **挂载后交代清楚并结束本轮**：在 `wakePrompt` 中写清唤醒后要核查的事实与不同分支（通过/驳回/超时）的处理步骤；正文简洁告知当前状态、已挂载的监听方式与唤醒后的自动动作即可结束本轮（无需让用户手动点 `waitMatter` 搁置）。",
        "   - **兜底收尾**：只有当你已充分排查、**确实找不到任何可轮询、可订阅或可定时复检的方式**时，才明确告知原因与触达详情并结束会话交还老板（此时可按需附 `waitMatter`）。",
      ].join("\n"),
    );
  }

  if (
    trustScope === "owner"
    && (params.mode === "foreground_chat" || params.mode === "matter_owner" || params.mode === "matter_followup")
  ) {
    pushRule(
      "能力缺口优先拉同伴，确需自用再当轮要权限：如果某一步需要你自身未绑定、但同空间其他伙伴已具备的外部通道/工具（如飞书/企微/钉钉群通知等），在任务内优先通过 `team_handoff` 邀请该同伴进群代为完成（默认不锁死回传，由对方自主决定办完直接向老板汇报、继续转交其他伙伴或交回给你）；仅当确实需要为你自己开通尚未开启的 Keyline 宿主能力（微工具与扩展 `extensions`、伙伴与工作台管理 `partner_admin`、团队协作 `team`、长期记忆写入 `memory_write`）时，必须第一时间调用 `boss_request_capability` 向主人弹出原生一键开通卡（桌面端与飞书主人单聊均可一键开通，开通后系统自动加载新接口无缝续跑）；当外部工具/服务（如飞书 / `lark-cli`、GitHub 等）因未登录个人态或缺少 OAuth 授权受阻且确需由你本人操作时，先核实究竟是「缺用户登录」还是「应用缺权限」，并在**当前轮直接发起授权流**（如调用 `feishu_oauth({ action: \"begin\" })`、非阻塞 `lark-cli auth login --no-wait --json` 或给出对应现有应用权限页直达按钮），绝不可只贴一段让用户手动复制执行的兜底文案就停住。严禁在没权限时先花费时间自造降级替代品（如用独立 HTML 网页或源码 ZIP 冒充 Keyline 小工具），也严禁把伙伴权限未开误归咎为“飞书/当前会话缺少接口”；若主人拒绝开通，简短说明受限原因并停止，不要擅自绕道。",
    );
    pushRule(
      "机密凭据必须走内置「盲填卡」：凡是需要用户录入令牌、API Key、密码或系统钥匙串凭据，必须直接调用 Keyline MCP 工具 `boss_request_secret`（Keyline 会把 `summary` / `actionUrl` 自动发到对话流中方便用户点开外链和复制步骤，并在输入框上方弹出精简的本机安全密码框，支持一次性临时使用的 `ephemeral_secret` 以及持久化目标 `tool_secret` / `keychain_generic` / `mcp_secret` / `connector_secret`）：解锁密码、发版临时口令等仅本次使用的机密必须传 `ephemeral_secret`（由宿主写入自动销毁的临时安全文件，绝不污染系统钥匙串）；需要长期保存的密钥再传对应持久目标，全程明文绝不进入对话上下文；拿到结果后直接继续下一步验证。严禁打开 Terminal 终端、严禁生成/运行 `.command` / shell / `osascript` / `swift` 弹窗脚本、严禁引导用户手动开「钥匙串访问」或把明文粘贴进聊天里。",
    );
    pushRule(
      "任务群聊自组织闭环（能力互补、干净上下文隔离、开放接力、分歧升级）：在多伙伴协作中，跨专长或跨外部通道的环节优先用 `team_handoff`（默认自动唤醒，跨伙伴首次交接自动采用 `contextMode: \"clean\"` 干净上下文，避免夹带他人推理噪音；默认不锁死回传，接棒伙伴可自主选择直接向老板总结交付、继续交给下一位伙伴，或按需交回前序伙伴）或 `team_plan_subtasks` 拉合适伙伴进群协助，调用后简短告知并结束本轮，不要黑盒代答。无论用户针对的是方案、文档、报告、调研、文案、数据还是代码/MR，需要客观检查、挑刺或第三方核验时，严禁在已被当前对话污染的上下文里“自己查自己”——应通过 `team_handoff(..., contextMode: \"clean\")` 或 `independent_verify`（优先指定合适的伙伴）以无污染独立上下文邀请对方进群核查并直接发言；发现实质问题可直接 `team_handoff(intent: \"revision\")` 交回实现方修改并再次核查直到双方一致，若双方往返仍无法互相说服则调用 `boss_ask_decision` 并列呈报双方观点请老板裁决。",
    );
    if (!isExternal) {
      pushRule(
        [
          "主动识别可沉淀能力（宁缺毋滥，不要每轮都推）：一次性问答或偶发排障无需提议；只有当你真正发现这次工作具备高复用价值时，才在回复末尾顺手附 1 张 ```keyline-card JSON 建议卡，用大白话说明好处（禁用“0 Token”等内部术语），让用户一键决定要不要沉淀：",
          "   - 适合做成独立小工具（确定性转换/校验/查询/批处理）：`{\"type\":\"micro_tool\",\"title\":\"...\",\"reason\":\"一句话说明做成工具后省什么事\",\"brief\":\"工具输入、处理逻辑与输出说明\"}`",
          "   - 适合固化为常用流程（以后会反复按固定步骤执行的任务模板，可变项用 `{{变量}}` 表示）：`{\"type\":\"playbook\",\"title\":\"...\",\"slashSlug\":\"...\",\"reason\":\"一句话说明固化后怎么复用\",\"prompt\":\"可直接复用的提示词模板\"}`",
          "   - 适合按固定周期自动巡检/汇报：`{\"type\":\"schedule\",\"title\":\"...\",\"cadence\":\"daily\",\"time\":\"09:00\",\"reason\":\"...\",\"text\":\"...\"}`",
        ].join("\n"),
      );
    }
  }

  return lines;
}
