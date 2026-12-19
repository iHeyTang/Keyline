import type { ApprovalRequest, DecisionOption } from "../../protocol.ts";
import { APPROVAL_CARD_ACTION, isDestructiveOption, truncateLine, type RemoteApprovalCardParams } from "../remote-approval.ts";

function escapeCodeFence(code: string): string {
  return code.replace(/```/g, "`\u200b``");
}

function escapeInlineCode(code: string): string {
  return code.replace(/`/g, "'").replace(/\s+/g, " ").trim();
}

function shortenPathForCard(rawPath: string, maxChars = 42): string {
  const homeShort = rawPath
    .trim()
    .replace(/^\/Users\/[^/]+/, "~")
    .replace(/^\/home\/[^/]+/, "~")
    .replace(/^[A-Za-z]:\\Users\\[^\\]+/, "~");
  if (homeShort.length <= maxChars) return homeShort;
  const sep = homeShort.includes("\\") && !homeShort.includes("/") ? "\\" : "/";
  const parts = homeShort.split(sep).filter(Boolean);
  if (parts.length <= 2) return truncateLine(homeShort, maxChars);
  const head = homeShort.startsWith("~") ? "~" : parts[0]!;
  const tail = parts.slice(-2).join(sep);
  const compact = `${head}${sep}…${sep}${tail}`;
  return compact.length <= maxChars ? compact : truncateLine(compact, maxChars);
}

/**
 * Strips common shell wrapper prefixes (`/bin/zsh -lc "..."`, `bash -c '...'`)
 * so approval previews lead with the real command instead of shell boilerplate.
 */
function stripShellWrapper(raw: string): string {
  const trimmed = raw.replace(/\r\n/g, "\n").trim();
  const wrapped = trimmed.match(/^(?:(?:\/[\w.-]+)*\/)?(?:zsh|bash|sh|fish)\s+-(?:[a-z]*c[a-z]*)\s+([\s\S]+)$/i);
  if (!wrapped) return trimmed;
  let inner = wrapped[1]!.trim();
  if (
    (inner.startsWith('"') && inner.endsWith('"') && inner.length >= 2)
    || (inner.startsWith("'") && inner.endsWith("'") && inner.length >= 2)
  ) {
    inner = inner.slice(1, -1).trim();
  } else if (inner.startsWith('"') || inner.startsWith("'")) {
    inner = inner.slice(1).trim();
  }
  return inner || trimmed;
}

const STANDARD_SELF_EXPLANATORY_OPTION_IDS = new Set([
  "accept",
  "accept_session",
  "accept_always",
  "allow_once",
  "allow_session",
  "allow_always",
  "approve",
  "approve_send",
  "approve_and_auto_send",
  "grant_capability",
  "reject",
  "decline",
  "cancel",
  "resume",
]);

function isBoilerplateCommandSummary(summary: string): boolean {
  const s = summary.trim();
  if (!s) return true;
  return /请求在沙箱外或以更高权限执行此命令|请求执行以下终端命令|需要你确认后继续执行/.test(s);
}

function deriveCompactCommandTitle(title: string): string {
  const clean = title.trim();
  // e.g. "允许 Codex 执行命令：/bin/zsh -lc ..." -> "Codex 执行命令"
  const allowMatch = clean.match(/^允许\s*(.+?)\s*执行命令\s*[:：]/);
  if (allowMatch?.[1]) {
    return `${allowMatch[1].trim()} 执行命令`;
  }
  const colonIdx = clean.search(/[:：]/);
  if (colonIdx > 0 && colonIdx <= 28) {
    return clean.slice(0, colonIdx).trim();
  }
  return truncateLine(clean, 36);
}

function defaultApprovalOptions(approval: ApprovalRequest): DecisionOption[] {
  if (approval.options?.length) return approval.options;
  if (approval.actionKind === "secret_input") {
    return [
      { id: "cancel", label: "暂不配置（仅限桌面端录入）", tone: "destructive" },
    ];
  }
  if (approval.actionKind === "browser_takeover") {
    return [
      { id: "resume", label: "已完成，交还伙伴继续", tone: "primary" },
      { id: "cancel", label: "停止当前网页操作", tone: "destructive" },
    ];
  }
  if (approval.actionKind === "capability_grant") {
    return [
      { id: "grant_capability", label: "一键开通并继续", tone: "primary", recommended: true },
      { id: "reject", label: "暂不开通", tone: "destructive" },
    ];
  }
  return [
    { id: "approve", label: "批准执行", tone: "primary" },
    { id: "reject", label: "驳回取消", tone: "destructive" },
  ];
}

interface CompactCardContent {
  /** Ultra-compact 1–2 line headline shown directly on the pending card. */
  previewMarkdown: string;
  /** Short 1-line digest appended on resolved cards. */
  resolvedDigest: string;
  /** Optional expandable detail markdown tucked into a collapsed panel. */
  detailMarkdown?: string;
  /** Collapsed panel trigger label (e.g. "查看完整命令（共 4 行）"). */
  detailLabel?: string;
}

const FEISHU_FULL_ROW_BTN_MAX_WIDTH = 34;

function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    width += (code > 0x7f && code !== 0x00b7) ? 2 : 1;
  }
  return width;
}

function truncateByDisplayWidth(text: string, maxWidth: number): string {
  if (displayWidth(text) <= maxWidth) return text;
  let width = 0;
  let out = "";
  const limit = Math.max(2, maxWidth - 2);
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const w = (code > 0x7f && code !== 0x00b7) ? 2 : 1;
    if (width + w > limit) break;
    out += ch;
    width += w;
  }
  return `${out.trimEnd()}…`;
}

function formatFeishuButtonRawLabel(opt: DecisionOption): string {
  return opt.recommended ? `推荐 · ${opt.label}` : opt.label;
}

function hasOverflowingFeishuButton(options: DecisionOption[]): boolean {
  return options.some((opt) => displayWidth(formatFeishuButtonRawLabel(opt)) > FEISHU_FULL_ROW_BTN_MAX_WIDTH);
}

function formatFeishuButtonText(opt: DecisionOption, index: number, numbered: boolean): string {
  const raw = numbered
    ? (opt.recommended ? `推荐 · ${index + 1}. ${opt.label}` : `${index + 1}. ${opt.label}`)
    : formatFeishuButtonRawLabel(opt);
  return truncateByDisplayWidth(raw, FEISHU_FULL_ROW_BTN_MAX_WIDTH);
}

function buildCompactCardContent(
  approval: ApprovalRequest,
  options: DecisionOption[],
  promoteFullOptionsInPreview = false,
  matterTitle?: string,
): CompactCardContent {
  const detail = approval.detail && typeof approval.detail === "object"
    ? approval.detail
    : {};
  const summary = approval.summary?.trim() ?? "";
  const command = typeof detail.command === "string" && detail.command.trim()
    ? detail.command.trim()
    : undefined;
  const cwd = typeof detail.cwd === "string" && detail.cwd.trim() ? detail.cwd.trim() : undefined;
  const targetPath = typeof detail.path === "string" && detail.path.trim()
    ? detail.path.trim()
    : typeof detail.filePath === "string" && detail.filePath.trim()
      ? detail.filePath.trim()
      : undefined;
  const url = typeof detail.url === "string" && detail.url.trim() ? detail.url.trim() : undefined;

  const extraDetailBlocks: string[] = [];

  // 1) Command approval: lead with stripped command + shortened cwd, collapse multi-line/long command
  if (command) {
    const unwrapped = stripShellWrapper(command);
    const cmdLines = unwrapped.split("\n").map((l) => l.trim()).filter(Boolean);
    const firstCmd = cmdLines[0] ?? unwrapped;
    const extraLineCount = Math.max(0, cmdLines.length - 1);
    const shortCwd = cwd ? shortenPathForCard(cwd, 34) : undefined;
    const headTitle = deriveCompactCommandTitle(approval.title);
    const titleRow = shortCwd
      ? `**${headTitle}** · <font color='grey'>${shortCwd}</font>`
      : `**${headTitle}**`;
    const previewCmd = truncateLine(escapeInlineCode(firstCmd), 72);
    const moreHint = extraLineCount > 0 ? ` <font color='grey'>(+${extraLineCount} 行)</font>` : "";
    const previewMarkdown = `${titleRow}\n\`${previewCmd}\`${moreHint}`;
    const resolvedDigest = `\`${truncateLine(escapeInlineCode(firstCmd), 52)}\`${extraLineCount > 0 ? ` (+${extraLineCount}行)` : ""}`;

    const aiExp = detail.aiCommandExplanation && typeof detail.aiCommandExplanation === "object" && !Array.isArray(detail.aiCommandExplanation)
      ? detail.aiCommandExplanation as Record<string, unknown>
      : undefined;
    const aiWhat = aiExp?.status === "ready" && typeof aiExp.whatItDoes === "string" && aiExp.whatItDoes.trim()
      ? aiExp.whatItDoes.trim()
      : undefined;
    const aiImpact = aiExp?.status === "ready" && typeof aiExp.impact === "string" && aiExp.impact.trim()
      ? aiExp.impact.trim()
      : undefined;
    const aiFocus = aiExp?.status === "ready" && typeof aiExp.checkFocus === "string" && aiExp.checkFocus.trim()
      ? aiExp.checkFocus.trim()
      : undefined;
    const interceptionReason = typeof detail.interceptionReason === "string" && detail.interceptionReason.trim()
      ? detail.interceptionReason.trim()
      : undefined;

    const needsCollapse = extraLineCount > 0 || unwrapped.length > 72 || Boolean(cwd && cwd.length > 34) || (!isBoilerplateCommandSummary(summary)) || Boolean(aiWhat || interceptionReason);
    if (needsCollapse) {
      if (aiWhat) {
        const expLines = [`**人话解读**：${truncateLine(aiWhat, 220)}`];
        if (aiImpact) expLines.push(`**影响风险**：${truncateLine(aiImpact, 200)}`);
        if (aiFocus) expLines.push(`**核对重点**：${truncateLine(aiFocus, 200)}`);
        if (interceptionReason) expLines.push(`**拦截原因**：${truncateLine(interceptionReason, 180)}`);
        extraDetailBlocks.push(expLines.join("\n"));
      } else {
        if (summary && !isBoilerplateCommandSummary(summary)) {
          extraDetailBlocks.push(truncateLine(summary, 300));
        }
        if (interceptionReason) {
          extraDetailBlocks.push(`**拦截原因**：${truncateLine(interceptionReason, 180)}`);
        }
      }
      extraDetailBlocks.push(`\`\`\`sh\n${escapeCodeFence(truncateLine(command, 800))}\n\`\`\``);
      if (cwd) {
        extraDetailBlocks.push(`**工作目录**：\`${shortenPathForCard(cwd, 120)}\``);
      }
      if (targetPath) {
        extraDetailBlocks.push(`**路径**：\`${shortenPathForCard(targetPath, 120)}\``);
      }
    }

    return {
      previewMarkdown,
      resolvedDigest,
      ...(extraDetailBlocks.length > 0
        ? {
            detailMarkdown: extraDetailBlocks.join("\n\n"),
            detailLabel: extraLineCount > 0 ? `查看完整命令（共 ${cmdLines.length} 行）` : "查看完整命令与目录",
          }
        : {}),
    };
  }

  // 2) Non-command approvals (external_send, browser_takeover, plan_approval, owner_escalation, etc.)
  const compactTitle = truncateLine(approval.title, 76);
  const previewParts: string[] = [`**${compactTitle}**`];

  const inlineMeta: string[] = [];
  const cleanMatterTitle = matterTitle?.trim();
  if (cleanMatterTitle && !approval.title.includes(cleanMatterTitle)) {
    inlineMeta.push(`任务：${truncateLine(cleanMatterTitle, 44)}`);
  }
  if (approval.actionKind === "browser_takeover") {
    const reasonLabel = typeof detail.reasonLabel === "string" && detail.reasonLabel.trim()
      ? detail.reasonLabel.trim()
      : typeof detail.reason === "string" && detail.reason.trim()
        ? detail.reason.trim()
        : undefined;
    if (reasonLabel) inlineMeta.push(reasonLabel);
    if (url) inlineMeta.push(truncateLine(url, 64));
    if (summary && summary !== approval.title.trim()) {
      extraDetailBlocks.push(truncateLine(summary, 400));
    }
  } else if (approval.actionKind === "external_send") {
    const draftText = typeof detail.text === "string" ? detail.text.trim() : "";
    const excerptSource = draftText || summary;
    if (excerptSource) inlineMeta.push(truncateLine(excerptSource.replace(/\s+/g, " "), 72));
    const rawAttachments = Array.isArray(detail.attachments) ? detail.attachments : [];
    if (rawAttachments.length > 0) {
      const names = rawAttachments
        .map((a) => (a && typeof a === "object" && typeof (a as { name?: unknown }).name === "string"
          ? (a as { name: string }).name
          : "附件"))
        .slice(0, 3);
      inlineMeta.push(`附件：${names.join("、")}`);
    }
    if (draftText.length > 72) {
      extraDetailBlocks.push(`**拟发送全文**\n${truncateLine(draftText, 600)}`);
    }
  } else if (approval.actionKind === "capability_grant") {
    const capLabel = typeof detail.capabilityLabel === "string" && detail.capabilityLabel.trim()
      ? detail.capabilityLabel.trim()
      : undefined;
    const capDesc = typeof detail.capabilityDescription === "string" && detail.capabilityDescription.trim()
      ? detail.capabilityDescription.trim()
      : undefined;
    const nextStep = typeof detail.nextStep === "string" && detail.nextStep.trim()
      ? detail.nextStep.trim()
      : undefined;
    if (capLabel) inlineMeta.push(`权限：${capLabel}`);
    if (summary && summary !== approval.title.trim()) {
      inlineMeta.push(truncateLine(summary.replace(/\s+/g, " "), 88));
    }
    const detailLines: string[] = [];
    if (capDesc) detailLines.push(`**权限范围**：${capDesc}（可随时在伙伴设置中关闭）`);
    if (nextStep) detailLines.push(`**开通后继续**：${nextStep}`);
    if (summary.length > 88 || summary.includes("\n")) detailLines.push(`**申请说明**：${truncateLine(summary, 500)}`);
    if (detailLines.length > 0) extraDetailBlocks.push(detailLines.join("\n"));
  } else {
    const recommendation = typeof detail.recommendation === "string" && detail.recommendation.trim()
      ? detail.recommendation.trim()
      : undefined;
    if (recommendation) {
      inlineMeta.push(`推荐：${truncateLine(recommendation.replace(/\s+/g, " "), 72)}`);
    }
    if (summary && summary !== approval.title.trim()) {
      inlineMeta.push(truncateLine(summary.replace(/\s+/g, " "), 88));
      if (summary.length > 88 || summary.includes("\n")) {
        extraDetailBlocks.push(truncateLine(summary, 500));
      }
    }
    if (targetPath) {
      inlineMeta.push(`\`${shortenPathForCard(targetPath, 42)}\``);
      if (targetPath.length > 42) extraDetailBlocks.push(`**路径**：\`${shortenPathForCard(targetPath, 140)}\``);
    }
    if (url) {
      inlineMeta.push(truncateLine(url, 56));
      if (url.length > 56) extraDetailBlocks.push(`**链接**：${truncateLine(url, 220)}`);
    }
  }

  if (inlineMeta.length > 0) {
    previewParts.push(`<font color='grey'>${inlineMeta.join(" · ")}</font>`);
  }

  if (promoteFullOptionsInPreview) {
    const optionLines = options.map((opt, idx) => {
      const badge = opt.recommended ? "**[推荐]** " : "";
      const desc = opt.description?.trim()
        ? ` — <font color='grey'>${truncateLine(opt.description.trim(), 72)}</font>`
        : "";
      return `${idx + 1}. ${badge}**${opt.label}**${desc}`;
    });
    if (optionLines.length > 0) {
      previewParts.push(optionLines.join("\n"));
    }
  } else {
    // Only include non-standard custom option descriptions inside collapsible detail (skip standard self-explanatory buttons)
    const customOptionHints = options
      .filter((opt) => opt.description?.trim() && !STANDARD_SELF_EXPLANATORY_OPTION_IDS.has(opt.id))
      .map((opt, idx) => `${idx + 1}. ${opt.recommended ? "**[推荐]** " : ""}**${opt.label}**：${truncateLine(opt.description!, 90)}`);
    if (customOptionHints.length > 0) {
      extraDetailBlocks.push(customOptionHints.join("\n"));
    }
  }

  return {
    previewMarkdown: previewParts.join("\n"),
    resolvedDigest: truncateLine(approval.title, 48),
    ...(extraDetailBlocks.length > 0
      ? {
          detailMarkdown: extraDetailBlocks.join("\n\n"),
          detailLabel: approval.actionKind === "external_send" ? "查看完整草稿" : "查看详情",
        }
      : {}),
  };
}

function buildCollapsibleDetailPanel(label: string, markdown: string): Record<string, unknown> {
  return {
    tag: "collapsible_panel",
    expanded: false,
    padding: "6px 8px 6px 8px",
    vertical_spacing: "6px",
    border: {
      color: "grey",
      corner_radius: "6px",
    },
    header: {
      padding: "4px 8px 4px 8px",
      vertical_align: "center",
      title: {
        tag: "markdown",
        content: `<font color='grey'>${label}</font>`,
      },
      icon: {
        tag: "standard_icon",
        token: "down-small-ccm_outlined",
        color: "grey",
        size: "14px 14px",
      },
      icon_position: "right",
      icon_expanded_angle: -180,
    },
    elements: [
      {
        tag: "markdown",
        content: markdown,
      },
    ],
  };
}

/**
 * Builds a compact Feishu Card JSON 2.0 interactive card for a Keyline approval request.
 * - `state: "pending"` keeps default height ultra-compact (1–2 line summary + collapsed detail panel + clickable buttons) to prevent screen flooding.
 * - `state: "resolved"` updates in-place to a single-line compact audit strip (with buttons removed).
 */
export function buildFeishuApprovalCard(params: RemoteApprovalCardParams): Record<string, unknown> {
  const { shortCode, approval, agentName, matterTitle, totalPendingCount, state, source, chosenLabel } = params;
  const cleanAgent = agentName?.trim() || "Keyline 伙伴";
  const options = defaultApprovalOptions(approval);
  const overflowButtons = state === "pending" && hasOverflowingFeishuButton(options);
  const compact = buildCompactCardContent(approval, options, overflowButtons, matterTitle);

  const elements: Array<Record<string, unknown>> = [];
  let headerTemplate: string;
  let headerTitle: string;
  let headerSubtitle: string | undefined;
  let tagColor: string;

  if (state === "pending") {
    const isBrowser = approval.actionKind === "browser_takeover";
    const isPlan = approval.actionKind === "plan_approval";
    headerTemplate = isBrowser ? "wathet" : isPlan ? "blue" : "orange";
    tagColor = isBrowser || isPlan ? "blue" : "orange";
    const kindLabel = isBrowser ? "网页接管" : isPlan ? "待审方案" : "待拍板";
    headerTitle = `${kindLabel} · ${cleanAgent}`;
    if (typeof totalPendingCount === "number" && totalPendingCount > 1) {
      headerSubtitle = `另有 ${totalPendingCount - 1} 条待确认`;
    }

    elements.push({
      tag: "markdown",
      content: compact.previewMarkdown,
    });

    if (compact.detailMarkdown && compact.detailLabel) {
      elements.push(buildCollapsibleDetailPanel(compact.detailLabel, compact.detailMarkdown));
    }

    // Render every action button as its own uniform full-width row so labels never get squeezed or truncated on mobile.
    for (let idx = 0; idx < options.length; idx += 1) {
      const opt = options[idx]!;
      const destructive = isDestructiveOption(opt);
      const btnType = destructive
        ? "danger"
        : opt.tone === "primary"
          ? "primary"
          : "default";
      const targetStatus: "approved" | "rejected" = destructive ? "rejected" : "approved";
      elements.push({
        tag: "button",
        size: "large",
        width: "fill",
        text: {
          tag: "plain_text",
          content: formatFeishuButtonText(opt, idx, overflowButtons),
        },
        type: btnType,
        behaviors: [
          {
            type: "callback",
            value: {
              kl_action: APPROVAL_CARD_ACTION,
              approval_id: approval.id,
              short_code: shortCode,
              option_id: opt.id,
              option_label: truncateLine(opt.label, 48),
              status: targetStatus,
            },
          },
        ],
      });
    }
  } else {
    const approved = approval.status === "approved";
    const rejected = approval.status === "rejected";
    headerTemplate = approved ? "green" : rejected ? "red" : "grey";
    tagColor = approved ? "green" : rejected ? "red" : "neutral";
    const statusVerb = approved ? "已批准" : rejected ? "已驳回" : "已结束";
    const optionLabel = chosenLabel?.trim()
      || approval.options?.find((o) => o.id === approval.chosenOptionId)?.label
      || statusVerb;
    const sourceShort = source === "mobile" ? "手机" : "桌面";
    headerTitle = `${statusVerb} · ${cleanAgent}`;

    const outcomeIcon = approved ? "✅" : rejected ? "❌" : "⚪";
    const noteSuffix = approval.decisionNote?.trim()
      ? ` · 备注：${truncateLine(approval.decisionNote.trim(), 80)}`
      : "";
    elements.push({
      tag: "markdown",
      content: `${outcomeIcon} **${optionLabel}**（${sourceShort}） · ${compact.resolvedDigest}${noteSuffix}`,
    });
  }

  return {
    schema: "2.0",
    config: {
      wide_screen_mode: true,
      update_multi: true,
    },
    header: {
      padding: "8px 12px 8px 12px",
      template: headerTemplate,
      title: {
        tag: "plain_text",
        content: truncateLine(headerTitle, 64),
      },
      ...(headerSubtitle
        ? {
            subtitle: {
              tag: "plain_text",
              content: truncateLine(headerSubtitle, 80),
            },
          }
        : {}),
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
      padding: "8px 12px 10px 12px",
      vertical_spacing: "6px",
      elements,
    },
  };
}
