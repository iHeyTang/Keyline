import type { ApprovalRequest, DecisionOption } from "../protocol.ts";

export interface PendingRemoteApprovalRef {
  shortCode: string;
  approval: ApprovalRequest;
}

export interface ParsedOwnerApprovalReply {
  shortCode: string;
  approvalId: string;
  status: "approved" | "rejected";
  chosenOptionId?: string;
  chosenLabel?: string;
  note?: string;
  matchedBy: "option_index" | "approve_and_auto_send" | "approve_keyword" | "reject_keyword";
}

function truncateLine(text: string, maxChars: number): string {
  const clean = text.replace(/\r\n/g, "\n").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function normalizeFullWidthPrefix(input: string): string {
  return input
    .replace(/\u3000/g, " ")
    .replace(/＃/g, "#")
    .replace(/[Ａ-Ｚａ-ｚ０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
}

function isDestructiveOption(opt: DecisionOption): boolean {
  return opt.tone === "destructive" || opt.id === "reject" || opt.id === "cancel";
}

function pickDefaultApproveOption(options?: DecisionOption[]): DecisionOption | undefined {
  if (!options?.length) return undefined;
  return (
    options.find((o) => o.id === "approve_send" || o.id === "approve")
    ?? options.find((o) => o.tone === "primary" && !isDestructiveOption(o))
    ?? options.find((o) => !isDestructiveOption(o))
  );
}

function pickDefaultRejectOption(options?: DecisionOption[]): DecisionOption | undefined {
  if (!options?.length) return undefined;
  return (
    options.find((o) => o.id === "reject")
    ?? options.find((o) => o.id === "cancel")
    ?? options.find((o) => isDestructiveOption(o))
  );
}

function formatDetailHighlights(approval: ApprovalRequest): string[] {
  const lines: string[] = [];
  const detail = approval.detail && typeof approval.detail === "object"
    ? approval.detail
    : {};
  const summary = approval.summary?.trim() ?? "";
  if (summary) {
    lines.push(truncateLine(summary, 360));
  }

  const command = typeof detail.command === "string" && detail.command.trim()
    ? detail.command.trim()
    : undefined;
  if (command && !summary.includes(command)) {
    lines.push(`命令：\`${truncateLine(command, 200)}\``);
  }

  const url = typeof detail.url === "string" && detail.url.trim()
    ? detail.url.trim()
    : undefined;
  if (url && !summary.includes(url)) {
    lines.push(`链接：${truncateLine(url, 200)}`);
  }

  const targetPath = typeof detail.path === "string" && detail.path.trim()
    ? detail.path.trim()
    : typeof detail.filePath === "string" && detail.filePath.trim()
      ? detail.filePath.trim()
      : undefined;
  if (targetPath && !summary.includes(targetPath)) {
    lines.push(`路径：${truncateLine(targetPath, 180)}`);
  }

  if (approval.actionKind === "browser_takeover") {
    const reasonLabel = typeof detail.reasonLabel === "string" && detail.reasonLabel.trim()
      ? detail.reasonLabel.trim()
      : typeof detail.reason === "string" && detail.reason.trim()
        ? detail.reason.trim()
        : undefined;
    if (reasonLabel && !summary.includes(reasonLabel)) {
      lines.push(`接管原因：${truncateLine(reasonLabel, 80)}`);
    }
    const pageTitle = typeof detail.title === "string" && detail.title.trim()
      ? detail.title.trim()
      : undefined;
    if (pageTitle && !summary.includes(pageTitle)) {
      lines.push(`当前网页：${truncateLine(pageTitle, 140)}`);
    }
    const backendLabel = typeof detail.backendLabel === "string" && detail.backendLabel.trim()
      ? detail.backendLabel.trim()
      : undefined;
    if (backendLabel) {
      lines.push(`浏览器：${backendLabel}`);
    }
  }

  if (approval.actionKind === "external_send") {
    const draftText = typeof detail.text === "string" ? detail.text.trim() : "";
    if (draftText && draftText !== summary && !summary.startsWith(draftText.slice(0, 60))) {
      lines.push(`拟发送内容：${truncateLine(draftText, 240)}`);
    }
    const rawAttachments = Array.isArray(detail.attachments) ? detail.attachments : [];
    if (rawAttachments.length > 0) {
      const names = rawAttachments
        .map((a) => (a && typeof a === "object" && typeof (a as { name?: unknown }).name === "string"
          ? (a as { name: string }).name
          : "附件"))
        .slice(0, 4);
      lines.push(`附带文件（${rawAttachments.length}）：${names.join("、")}`);
    }
  }

  return lines;
}

export function formatRemoteApprovalPrompt(params: {
  shortCode: string;
  approval: ApprovalRequest;
  agentName?: string;
  totalPendingCount?: number;
}): string {
  const { shortCode, approval, agentName, totalPendingCount } = params;
  const headerParts = [`[待拍板 ${shortCode}]`];
  if (agentName?.trim()) headerParts.push(agentName.trim());
  if (typeof totalPendingCount === "number" && totalPendingCount > 1) {
    headerParts.push(`（当前共 ${totalPendingCount} 条待拍板）`);
  }

  const lines: string[] = [
    headerParts.join(" "),
    `事项：${truncateLine(approval.title, 160)}`,
  ];

  const details = formatDetailHighlights(approval);
  if (details.length > 0) {
    lines.push(...details);
  }

  const options = approval.options?.length
    ? approval.options
    : [
        { id: "approve", label: "批准执行", tone: "primary" as const },
        { id: "reject", label: "驳回取消", tone: "destructive" as const },
      ];
  lines.push("");
  options.forEach((opt, idx) => {
    const desc = opt.description?.trim() ? ` — ${truncateLine(opt.description, 80)}` : "";
    lines.push(`${idx + 1}. ${opt.label}${desc}`);
  });

  lines.push("");
  if (approval.actionKind === "browser_takeover") {
    lines.push(`在电脑受控浏览器完成操作后，直接回复「已完成」「继续」「批准」或序号「1」，也可回复「停止」终止（多条可加编号如「${shortCode} 已完成」）`);
  } else {
    lines.push(`直接回复「批准」「驳回」或序号「1」，多条可加编号如「${shortCode} 批准 备注」`);
  }
  return lines.join("\n");
}

export function formatRemoteApprovalResolutionNotice(params: {
  shortCode: string;
  approval: ApprovalRequest;
  source: "desktop" | "mobile";
  chosenLabel?: string;
}): string {
  const { shortCode, approval, source, chosenLabel } = params;
  const optionLabel = chosenLabel?.trim()
    || approval.options?.find((o) => o.id === approval.chosenOptionId)?.label
    || (approval.status === "approved"
      ? "已批准"
      : approval.status === "rejected"
        ? "已驳回"
        : "已取消/过期");
  const prefix = source === "mobile" ? "✅ 已通过手机拍板" : "✅ 已在桌面端处理";
  const note = approval.decisionNote?.trim();
  const base = `${prefix} [${shortCode}]「${truncateLine(approval.title, 90)}」→ ${optionLabel}`;
  return note ? `${base}\n备注：${truncateLine(note, 180)}` : base;
}

function normalizeCodeToken(code: string): string {
  const upper = normalizeFullWidthPrefix(code).trim().toUpperCase();
  const m = upper.match(/^#?A?(\d+)$/);
  if (!m) return upper;
  return `#A${Number(m[1])}`;
}

function selectTargetApproval(
  pending: ReadonlyArray<PendingRemoteApprovalRef>,
  requestedCode?: string,
): PendingRemoteApprovalRef | null {
  if (pending.length === 0) return null;
  if (requestedCode) {
    const targetNorm = normalizeCodeToken(requestedCode);
    const matched = pending.find((item) => normalizeCodeToken(item.shortCode) === targetNorm);
    return matched ?? null;
  }
  // Pick the most recent pending approval (highest createdAt, tie-break by latest array entry)
  let newest = pending[0]!;
  for (let i = 1; i < pending.length; i += 1) {
    const candidate = pending[i]!;
    const candTime = candidate.approval.createdAt ?? 0;
    const newestTime = newest.approval.createdAt ?? 0;
    if (candTime >= newestTime) {
      newest = candidate;
    }
  }
  return newest;
}

function cleanOptionalNote(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().replace(/^[:：,，、；;\-—\s]+/, "").trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function looksLikeNormalChatAfterSoftWord(note: string): boolean {
  if (note.length > 40) return true;
  if (/[?？]/.test(note)) return true;
  if (/\n/.test(note)) return true;
  if (/^(?:帮我|请帮|请给我|麻烦帮|查一下|查询|看看|请问|问一下|顺便|另外|还有|我想|我要|能不能|可以帮|写一个|帮写|分析|总结)/i.test(note)) {
    return true;
  }
  return false;
}

const LEADING_CODE_RE = /^(?:(#A\d+|#\d+)(?:\s*[:：,，、\-]\s*|\s+)|(A\d+)(?:\s*[:：,，、\-]\s*|\s+))(.+)$/is;
const EXPLICIT_OPTION_RE = /^(?:选\s*|选择\s*|第\s*)(\d+)(?:\s*(?:个|项))?(?:[。！!.~～]*$|(?:(?:\s*[:：,，、。！!；;\-]\s*|\.\s+|\s+)(.*)))$/is;
const BARE_OPTION_RE = /^(\d+)(?:[。！!.~～]*$|(?:(?:\s*[:：,，、；;\-]\s*|\.\s+|\s+)(.+)))$/is;

const APPROVE_AND_AUTO_SEND_RE = /^(?:批准并自动发送|批准并以后自动发送|同意并自动发送|同意并以后自动发送|approve_and_auto_send)(?:[。！!.~～]*$|(?:\s*[:：,，、。！!；;\-]\s*|\s+)(.*))$/is;

const STRONG_ZH_APPROVE_RE = /^(?:批准|同意|通过|允许|放行|确认|核准)(?:吧|了|啦|发送|执行|继续)?(?:[。！!~～]*$|(?:\s*[:：,，、。！!；;\-]\s*|\s+)(.*))$/is;
const BROWSER_TAKEOVER_RESUME_RE = /^(?:已完成|完成了|好了|弄好了|登好了|登录好了|继续|交还|恢复)(?:吧|了|啦|继续)?(?:[。！!~～]*$|(?:\s*[:：,，、。！!；;\-]\s*|\s+)(.*))$/is;
const BROWSER_TAKEOVER_STOP_RE = /^(?:停止|停下|算了|别做了)(?:吧|了|啦|操作)?(?:[。！!~～]*$|(?:\s*[:：,，、。！!；;\-]\s*|\s+)(.*))$/is;
const STRONG_EN_APPROVE_RE = /^(?:approved?|yes|y)(?:[.!~]*$|(?:\s*[:：,，、！!；;\-]\s*|\s+)(.*))$/is;
const SOFT_APPROVE_RE = /^(?:okay|ok|好的)(?:[。！!.~～]*$|(?:\s*[:：,，、。！!；;\-]\s*|\s+)(.*))$/is;

const STRONG_ZH_REJECT_RE = /^(?:驳回|拒绝|不同意|不通过|不批准|不允许|取消|终止|打回)(?:吧|了|啦|发送|执行|任务|事项)?(?:[。！!~～]*$|(?:\s*[:：,，、。！!；;\-]\s*|\s+)(.*))$/is;
const STRONG_EN_REJECT_RE = /^(?:reject(?:ed)?|den(?:y|ied)|cancel(?:led|ed)?|no|n)(?:[.!~]*$|(?:\s*[:：,，、！!；;\-]\s*|\s+)(.*))$/is;

export function parseOwnerApprovalReply(
  text: string,
  pending: ReadonlyArray<PendingRemoteApprovalRef>,
): ParsedOwnerApprovalReply | null {
  if (!pending.length) return null;
  const rawTrimmed = text.trim();
  if (!rawTrimmed) return null;

  const normalized = normalizeFullWidthPrefix(rawTrimmed);

  // 1. Optional leading code (#A1 / A1 / #1)
  let explicitCode: string | undefined;
  let rest = normalized;
  const codeMatch = normalized.match(LEADING_CODE_RE);
  if (codeMatch) {
    explicitCode = (codeMatch[1] || codeMatch[2] || "").trim();
    rest = (codeMatch[3] || "").trim();
  }
  if (!rest) return null;

  const target = selectTargetApproval(pending, explicitCode);
  if (!target) return null;

  const { shortCode, approval } = target;
  const options = approval.options ?? [];

  // 2. Option index selection ("1", "选1", "选 2", "第1个", "#A1 2 备注")
  const explicitOptMatch = rest.match(EXPLICIT_OPTION_RE);
  if (explicitOptMatch) {
    const idx = Number(explicitOptMatch[1]);
    const note = cleanOptionalNote(explicitOptMatch[2]);
    return resolveOptionIndexMatch(shortCode, approval, idx, note);
  }

  const bareOptMatch = rest.match(BARE_OPTION_RE);
  if (bareOptMatch) {
    // Reject multi-line numbered lists (e.g. "1. first\n2. second") when no explicit #code was given
    if (!explicitCode && /\n\s*\d+[.、)）]/.test(rest)) {
      return null;
    }
    const idx = Number(bareOptMatch[1]);
    const note = cleanOptionalNote(bareOptMatch[2]);
    // Without an explicit #code, guard against normal chat starting with a number + question
    if (!explicitCode && note && looksLikeNormalChatAfterSoftWord(note) && note.length > 60) {
      return null;
    }
    return resolveOptionIndexMatch(shortCode, approval, idx, note);
  }

  // 3. Special phrase: 批准并自动发送
  const autoSendMatch = rest.match(APPROVE_AND_AUTO_SEND_RE);
  if (autoSendMatch) {
    const note = cleanOptionalNote(autoSendMatch[1]);
    const autoOpt = options.find((o) => o.id === "approve_and_auto_send");
    const chosenOptionId = autoOpt?.id
      ?? (approval.actionKind === "external_send" ? "approve_and_auto_send" : pickDefaultApproveOption(options)?.id);
    const chosenLabel = autoOpt?.label
      ?? (chosenOptionId === "approve_and_auto_send" ? "批准并以后自动发送" : pickDefaultApproveOption(options)?.label);
    return {
      shortCode,
      approvalId: approval.id,
      status: "approved",
      ...(chosenOptionId ? { chosenOptionId } : {}),
      ...(chosenLabel ? { chosenLabel } : {}),
      ...(note ? { note } : {}),
      matchedBy: "approve_and_auto_send",
    };
  }

  // 4. Reject words (check before approve so "不同意" / "不批准" never get misclassified)
  if (approval.actionKind === "browser_takeover") {
    const stopMatch = rest.match(BROWSER_TAKEOVER_STOP_RE);
    if (stopMatch) {
      const note = cleanOptionalNote(stopMatch[1]);
      const opt = pickDefaultRejectOption(options);
      return {
        shortCode,
        approvalId: approval.id,
        status: "rejected",
        ...(opt ? { chosenOptionId: opt.id, chosenLabel: opt.label } : {}),
        ...(note ? { note } : {}),
        matchedBy: "reject_keyword",
      };
    }
    const resumeMatch = rest.match(BROWSER_TAKEOVER_RESUME_RE);
    if (resumeMatch) {
      const note = cleanOptionalNote(resumeMatch[1]);
      const opt = pickDefaultApproveOption(options);
      return {
        shortCode,
        approvalId: approval.id,
        status: "approved",
        ...(opt ? { chosenOptionId: opt.id, chosenLabel: opt.label } : {}),
        ...(note ? { note } : {}),
        matchedBy: "approve_keyword",
      };
    }
  }

  const zhRejectMatch = rest.match(STRONG_ZH_REJECT_RE);
  if (zhRejectMatch) {
    const note = cleanOptionalNote(zhRejectMatch[1]);
    const opt = pickDefaultRejectOption(options);
    return {
      shortCode,
      approvalId: approval.id,
      status: "rejected",
      ...(opt ? { chosenOptionId: opt.id, chosenLabel: opt.label } : {}),
      ...(note ? { note } : {}),
      matchedBy: "reject_keyword",
    };
  }

  const enRejectMatch = rest.match(STRONG_EN_REJECT_RE);
  if (enRejectMatch) {
    const note = cleanOptionalNote(enRejectMatch[1]);
    // Guard common polite English phrases ("no problem", "no worries") when no #code is given
    if (!explicitCode && /^no\b/i.test(rest) && note && /^(?:problem|worries|need to rush)/i.test(note)) {
      return null;
    }
    const opt = pickDefaultRejectOption(options);
    return {
      shortCode,
      approvalId: approval.id,
      status: "rejected",
      ...(opt ? { chosenOptionId: opt.id, chosenLabel: opt.label } : {}),
      ...(note ? { note } : {}),
      matchedBy: "reject_keyword",
    };
  }

  // 5. Strong approve words
  const zhApproveMatch = rest.match(STRONG_ZH_APPROVE_RE);
  if (zhApproveMatch) {
    const note = cleanOptionalNote(zhApproveMatch[1]);
    const opt = pickDefaultApproveOption(options);
    return {
      shortCode,
      approvalId: approval.id,
      status: "approved",
      ...(opt ? { chosenOptionId: opt.id, chosenLabel: opt.label } : {}),
      ...(note ? { note } : {}),
      matchedBy: "approve_keyword",
    };
  }

  const enApproveMatch = rest.match(STRONG_EN_APPROVE_RE);
  if (enApproveMatch) {
    const note = cleanOptionalNote(enApproveMatch[1]);
    const opt = pickDefaultApproveOption(options);
    return {
      shortCode,
      approvalId: approval.id,
      status: "approved",
      ...(opt ? { chosenOptionId: opt.id, chosenLabel: opt.label } : {}),
      ...(note ? { note } : {}),
      matchedBy: "approve_keyword",
    };
  }

  // 6. Soft approve words ("ok", "好的") — strict boundary & anti-hijack guard
  const softApproveMatch = rest.match(SOFT_APPROVE_RE);
  if (softApproveMatch) {
    const note = cleanOptionalNote(softApproveMatch[1]);
    if (!explicitCode && note && looksLikeNormalChatAfterSoftWord(note)) {
      return null;
    }
    const opt = pickDefaultApproveOption(options);
    return {
      shortCode,
      approvalId: approval.id,
      status: "approved",
      ...(opt ? { chosenOptionId: opt.id, chosenLabel: opt.label } : {}),
      ...(note ? { note } : {}),
      matchedBy: "approve_keyword",
    };
  }

  return null;
}

function resolveOptionIndexMatch(
  shortCode: string,
  approval: ApprovalRequest,
  idx: number,
  note?: string,
): ParsedOwnerApprovalReply | null {
  if (!Number.isInteger(idx) || idx < 1) return null;
  const options = approval.options ?? [];
  if (options.length > 0) {
    if (idx > options.length) return null;
    const opt = options[idx - 1]!;
    const status = isDestructiveOption(opt) ? "rejected" : "approved";
    return {
      shortCode,
      approvalId: approval.id,
      status,
      chosenOptionId: opt.id,
      chosenLabel: opt.label,
      ...(note ? { note } : {}),
      matchedBy: "option_index",
    };
  }
  // Default 2-option mapping when no explicit options were defined
  if (idx === 1) {
    return {
      shortCode,
      approvalId: approval.id,
      status: "approved",
      chosenLabel: "批准",
      ...(note ? { note } : {}),
      matchedBy: "option_index",
    };
  }
  if (idx === 2) {
    return {
      shortCode,
      approvalId: approval.id,
      status: "rejected",
      chosenLabel: "驳回",
      ...(note ? { note } : {}),
      matchedBy: "option_index",
    };
  }
  return null;
}

export const FEISHU_APPROVAL_CARD_ACTION = "approval_resolve";

function escapeCodeFence(code: string): string {
  return code.replace(/```/g, "`\u200b``");
}

function defaultApprovalOptions(approval: ApprovalRequest): DecisionOption[] {
  if (approval.options?.length) return approval.options;
  if (approval.actionKind === "browser_takeover") {
    return [
      { id: "resume", label: "已完成，交还伙伴继续", tone: "primary" },
      { id: "cancel", label: "停止当前网页操作", tone: "destructive" },
    ];
  }
  return [
    { id: "approve", label: "批准执行", tone: "primary" },
    { id: "reject", label: "驳回取消", tone: "destructive" },
  ];
}

function buildApprovalCardMarkdownSections(approval: ApprovalRequest): string[] {
  const sections: string[] = [];
  const detail = approval.detail && typeof approval.detail === "object"
    ? approval.detail
    : {};

  sections.push(`**事项**：${truncateLine(approval.title, 180)}`);

  const summary = approval.summary?.trim() ?? "";
  if (summary) {
    sections.push(truncateLine(summary, 420));
  }

  const command = typeof detail.command === "string" && detail.command.trim()
    ? detail.command.trim()
    : undefined;
  if (command) {
    const boundedCmd = truncateLine(command, 600);
    sections.push(`**执行命令**\n\`\`\`sh\n${escapeCodeFence(boundedCmd)}\n\`\`\``);
  }

  const metaLines: string[] = [];
  const cwd = typeof detail.cwd === "string" && detail.cwd.trim() ? detail.cwd.trim() : undefined;
  if (cwd && !summary.includes(cwd)) {
    metaLines.push(`**工作目录**：\`${truncateLine(cwd, 140)}\``);
  }
  const targetPath = typeof detail.path === "string" && detail.path.trim()
    ? detail.path.trim()
    : typeof detail.filePath === "string" && detail.filePath.trim()
      ? detail.filePath.trim()
      : undefined;
  if (targetPath && !summary.includes(targetPath)) {
    metaLines.push(`**路径**：\`${truncateLine(targetPath, 160)}\``);
  }
  const url = typeof detail.url === "string" && detail.url.trim() ? detail.url.trim() : undefined;
  if (url && !summary.includes(url)) {
    metaLines.push(`**链接**：${truncateLine(url, 220)}`);
  }

  if (approval.actionKind === "browser_takeover") {
    const reasonLabel = typeof detail.reasonLabel === "string" && detail.reasonLabel.trim()
      ? detail.reasonLabel.trim()
      : typeof detail.reason === "string" && detail.reason.trim()
        ? detail.reason.trim()
        : undefined;
    if (reasonLabel && !summary.includes(reasonLabel)) {
      metaLines.push(`**接管原因**：${truncateLine(reasonLabel, 80)}`);
    }
    const pageTitle = typeof detail.title === "string" && detail.title.trim() ? detail.title.trim() : undefined;
    if (pageTitle && !summary.includes(pageTitle)) {
      metaLines.push(`**当前网页**：${truncateLine(pageTitle, 140)}`);
    }
    const backendLabel = typeof detail.backendLabel === "string" && detail.backendLabel.trim()
      ? detail.backendLabel.trim()
      : undefined;
    if (backendLabel) {
      metaLines.push(`**浏览器**：${backendLabel}`);
    }
  }

  if (approval.actionKind === "external_send") {
    const draftText = typeof detail.text === "string" ? detail.text.trim() : "";
    if (draftText && draftText !== summary && !summary.startsWith(draftText.slice(0, 60))) {
      metaLines.push(`**拟发送内容**：${truncateLine(draftText, 280)}`);
    }
    const rawAttachments = Array.isArray(detail.attachments) ? detail.attachments : [];
    if (rawAttachments.length > 0) {
      const names = rawAttachments
        .map((a) => (a && typeof a === "object" && typeof (a as { name?: unknown }).name === "string"
          ? (a as { name: string }).name
          : "附件"))
        .slice(0, 4);
      metaLines.push(`**附带文件（${rawAttachments.length}）**：${names.join("、")}`);
    }
  }

  if (metaLines.length > 0) {
    sections.push(metaLines.join("\n"));
  }

  return sections;
}

export interface FeishuApprovalCardParams {
  shortCode: string;
  approval: ApprovalRequest;
  agentName?: string;
  totalPendingCount?: number;
  state: "pending" | "resolved";
  source?: "desktop" | "mobile";
  chosenLabel?: string;
}

/**
 * Builds a Feishu Card JSON 2.0 interactive card for a Keyline approval request.
 * - `state: "pending"` renders colored header, structured markdown/code block, and clickable callback buttons.
 * - `state: "resolved"` renders an updated audit-trail card with status header and buttons removed (for in-place PATCH).
 */
export function buildFeishuApprovalCard(params: FeishuApprovalCardParams): Record<string, unknown> {
  const { shortCode, approval, agentName, totalPendingCount, state, source, chosenLabel } = params;
  const cleanAgent = agentName?.trim() || "Keyline 伙伴";
  const options = defaultApprovalOptions(approval);
  const bodySections = buildApprovalCardMarkdownSections(approval);

  const elements: Array<Record<string, unknown>> = [
    {
      tag: "markdown",
      content: bodySections.join("\n\n"),
    },
  ];

  let headerTemplate: string;
  let headerTitle: string;
  let headerSubtitle: string;
  let tagColor: string;

  if (state === "pending") {
    const isBrowser = approval.actionKind === "browser_takeover";
    const isPlan = approval.actionKind === "plan_approval";
    headerTemplate = isBrowser ? "wathet" : isPlan ? "blue" : "orange";
    tagColor = isBrowser || isPlan ? "blue" : "orange";
    const kindLabel = isBrowser ? "网页接管" : isPlan ? "待审方案" : "待拍板";
    headerTitle = `${kindLabel} · ${cleanAgent}`;
    headerSubtitle = typeof totalPendingCount === "number" && totalPendingCount > 1
      ? `等待你确认 · 当前共 ${totalPendingCount} 条待处理`
      : "等待你确认";

    const optionHints = options
      .map((opt, idx) => (opt.description?.trim() ? `${idx + 1}. **${opt.label}**：${truncateLine(opt.description, 90)}` : ""))
      .filter(Boolean);
    if (optionHints.length > 0) {
      elements.push({
        tag: "markdown",
        content: `<font color='grey'>${optionHints.join("\n")}</font>`,
      });
    }

    elements.push({ tag: "hr" });

    // Chunk interactive buttons into clean horizontal rows of up to 3 buttons each
    const buttonRows: DecisionOption[][] = [];
    for (let i = 0; i < options.length; i += 3) {
      buttonRows.push(options.slice(i, i + 3));
    }
    for (const row of buttonRows) {
      elements.push({
        tag: "column_set",
        flex_mode: "none",
        horizontal_spacing: "8px",
        columns: row.map((opt) => {
          const destructive = isDestructiveOption(opt);
          const btnType = destructive
            ? "danger"
            : opt.tone === "primary"
              ? "primary"
              : "default";
          const targetStatus: "approved" | "rejected" = destructive ? "rejected" : "approved";
          return {
            tag: "column",
            width: "auto",
            elements: [
              {
                tag: "button",
                text: {
                  tag: "plain_text",
                  content: truncateLine(opt.label, 24),
                },
                type: btnType,
                behaviors: [
                  {
                    type: "callback",
                    value: {
                      kl_action: FEISHU_APPROVAL_CARD_ACTION,
                      approval_id: approval.id,
                      short_code: shortCode,
                      option_id: opt.id,
                      option_label: truncateLine(opt.label, 48),
                      status: targetStatus,
                    },
                  },
                ],
              },
            ],
          };
        }),
      });
    }

    const fallbackHint = approval.actionKind === "browser_takeover"
      ? `在电脑完成网页操作后点击上方按钮继续；也可回复「已完成」「停止」或「${shortCode} 已完成」`
      : `点击上方按钮即可拍板；也可直接回复「批准」「驳回」「1」或「${shortCode} 驳回 原因」`;
    elements.push({
      tag: "markdown",
      content: `<font color='grey'>${fallbackHint}</font>`,
    });
  } else {
    const approved = approval.status === "approved";
    const rejected = approval.status === "rejected";
    headerTemplate = approved ? "green" : rejected ? "red" : "grey";
    tagColor = approved ? "green" : rejected ? "red" : "neutral";
    const statusVerb = approved ? "已批准" : rejected ? "已驳回" : "已结束";
    const optionLabel = chosenLabel?.trim()
      || approval.options?.find((o) => o.id === approval.chosenOptionId)?.label
      || statusVerb;
    const sourceLabel = source === "mobile" ? "已通过手机拍板" : "已在桌面端处理";
    headerTitle = `${statusVerb} · ${cleanAgent}`;
    headerSubtitle = `${sourceLabel} · ${optionLabel}`;

    elements.push({ tag: "hr" });
    const resultLines = [
      `**处理结果**：${approved ? "✅" : rejected ? "❌" : "⚪"} ${optionLabel}（${sourceLabel}）`,
    ];
    if (approval.decisionNote?.trim()) {
      resultLines.push(`**备注**：${truncateLine(approval.decisionNote.trim(), 240)}`);
    }
    elements.push({
      tag: "markdown",
      content: resultLines.join("\n"),
    });
  }

  return {
    schema: "2.0",
    config: {
      wide_screen_mode: true,
      update_multi: true,
    },
    header: {
      template: headerTemplate,
      title: {
        tag: "plain_text",
        content: truncateLine(headerTitle, 64),
      },
      subtitle: {
        tag: "plain_text",
        content: truncateLine(headerSubtitle, 80),
      },
      text_tag_list: [
        {
          tag: "text_tag",
          text: {
            tag: "plain_text",
            content: shortCode,
          },
          color: tagColor,
        },
      ],
    },
    body: {
      elements,
    },
  };
}
