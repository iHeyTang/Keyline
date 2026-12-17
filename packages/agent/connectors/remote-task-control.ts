import { execFile } from "node:child_process";
import type { MatterDisposition, MatterSummary } from "../protocol.ts";

export const FEISHU_MATTER_HANDOFF_CARD_ACTION = "matter_handoff_action";

export type RemoteMatterHandoffResolutionKind =
  | "close"
  | "wait"
  | "followup"
  | "viewed"
  | "superseded"
  | "handled";

export interface RemoteHandoffOption {
  index: number;
  kind: "approve_staged" | "close" | "wait";
  label: string;
  description?: string;
}

export interface FeishuMatterHandoffCardParams {
  shortCode: string;
  rootTaskId: string;
  taskTitle: string;
  matterPhase?: MatterSummary["matterPhase"];
  bossSummary?: string;
  agentName?: string;
  stagedActionsPreview?: string[];
  options?: RemoteHandoffOption[];
  totalPendingCount?: number;
  state: "pending" | "resolved";
  outcome?: RemoteMatterHandoffResolutionKind;
  source?: "desktop" | "mobile";
  note?: string;
}

export interface PendingRemoteMatterHandoffRef {
  shortCode: string;
  rootTaskId: string;
  taskTitle: string;
  agentName?: string;
  options: RemoteHandoffOption[];
  createdAt: number;
}

export interface ParsedOwnerHandoffReply {
  shortCode: string;
  rootTaskId: string;
  taskTitle: string;
  kind: "approve_staged" | "close" | "wait" | "followup";
  label?: string;
  note?: string;
}

export type ParsedOwnerRemoteCommand =
  | { kind: "status" }
  | { kind: "digest" }
  | { kind: "stop"; query: string }
  | { kind: "create_task"; text: string };

function truncate(text: string, maxChars: number): string {
  const clean = text.replace(/\r\n/g, "\n").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function truncateLine(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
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

function normalizeFullWidth(input: string): string {
  return input
    .replace(/\u3000/g, " ")
    .replace(/＃/g, "#")
    .replace(/／/g, "/")
    .replace(/[Ａ-Ｚａ-ｚ０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
}

export function buildRemoteHandoffOptions(stagedActionCount = 0): RemoteHandoffOption[] {
  const out: RemoteHandoffOption[] = [];
  if (stagedActionCount > 0) {
    out.push({
      index: 1,
      kind: "approve_staged",
      label: `批准并执行 ${stagedActionCount} 项收尾动作`,
    });
  }
  out.push({
    index: out.length + 1,
    kind: "close",
    label: stagedActionCount > 0 ? "仅标记完成（跳过动作）" : "标记完成",
  });
  out.push({
    index: out.length + 1,
    kind: "wait",
    label: "搁置等待",
  });
  return out;
}

export function formatRemoteMatterHandoffPrompt(params: {
  shortCode: string;
  matter: MatterSummary;
  agentName?: string;
  options?: RemoteHandoffOption[];
}): string {
  const { shortCode, matter, agentName } = params;
  const options = params.options ?? buildRemoteHandoffOptions();
  const stateLine = matter.bossSummary?.trim() || "本轮处理已结束，等待你查看。";
  const phaseHint = matter.matterPhase === "needs_boss"
    ? "（需要你的确认）"
    : matter.matterPhase === "interrupted"
      ? "（运行已中断）"
      : matter.matterPhase === "stopped"
        ? "（已停止当前回复）"
        : "";

  const lines: string[] = [
    `[待你处理 ${shortCode}]${agentName?.trim() ? ` ${agentName.trim()}` : ""}${phaseHint}`,
    `任务：${truncate(matter.task.title, 120)}`,
    `现况：${truncate(stateLine, 260)}`,
  ];

  lines.push("");
  for (const opt of options) {
    const icon = opt.kind === "close" ? "✓ " : "⏸ ";
    const desc = opt.description ? ` — ${truncate(opt.description, 60)}` : "";
    lines.push(`${opt.index}. ${icon}${opt.label}${desc}`);
  }
  lines.push("");
  lines.push(`回复序号（如「1」或「${shortCode} 1」）执行对应操作，或回复「${shortCode} 你的补充要求」继续推进。`);
  return lines.join("\n");
}

export function formatRemoteMatterHandoffResolutionNotice(params: {
  shortCode: string;
  taskTitle: string;
  outcome: RemoteMatterHandoffResolutionKind;
  source?: "desktop" | "mobile";
  note?: string;
}): string {
  const { shortCode, taskTitle, outcome, source, note } = params;
  const title = truncateLine(taskTitle || "未命名任务", 60);
  const sourceLabel = source === "mobile" ? "手机" : "桌面";
  const noteSuffix = note?.trim() ? `（${truncateLine(note, 80)}）` : "";
  switch (outcome) {
    case "close":
      return `✅ [${shortCode}] 已标记完成（${sourceLabel}）：${title}${noteSuffix}`;
    case "wait":
      return `⏸ [${shortCode}] 已移入等待中（${sourceLabel}）：${title}${noteSuffix}`;
    case "followup":
      return `▶ [${shortCode}] 已派发继续推进（${sourceLabel}）：${title}${noteSuffix}`;
    case "viewed":
      return `👀 [${shortCode}] 已在桌面端查看：${title}`;
    case "superseded":
      return `🔄 [${shortCode}] 已有新进展推送：${title}`;
    default:
      return `⚪ [${shortCode}] 已处理（${sourceLabel}）：${title}${noteSuffix}`;
  }
}

/**
 * Builds a compact Feishu Card JSON 2.0 interactive card for an away-from-desk task handoff (`#T`).
 * - `state: "pending"` shows the task title, compact status summary (with optional collapsed full detail),
 *   and full-width clickable action buttons (`标记完成` / `搁置等待`).
 * - `state: "resolved"` updates in-place to a single-line compact audit strip with buttons removed.
 */
export function buildFeishuMatterHandoffCard(params: FeishuMatterHandoffCardParams): Record<string, unknown> {
  const {
    shortCode,
    rootTaskId,
    taskTitle,
    matterPhase,
    bossSummary,
    agentName,
    totalPendingCount,
    state,
    outcome,
    source,
    note,
  } = params;
  const cleanAgent = agentName?.trim() || "Keyline 伙伴";
  const cleanTitle = truncateLine(taskTitle || "未命名任务", 100);
  const options = params.options ?? buildRemoteHandoffOptions();

  const elements: Array<Record<string, unknown>> = [];
  let headerTemplate: string;
  let headerTitle: string;
  let headerSubtitle: string | undefined;
  let tagColor: string;

  if (state === "pending") {
    const isInterrupted = matterPhase === "interrupted";
    const needsBoss = matterPhase === "needs_boss";
    headerTemplate = isInterrupted ? "red" : needsBoss ? "orange" : "blue";
    tagColor = isInterrupted ? "red" : needsBoss ? "orange" : "blue";
    const kindLabel = isInterrupted ? "运行中断" : needsBoss ? "待你确认" : "待你处理";
    headerTitle = `${kindLabel} · ${cleanAgent}`;
    if (typeof totalPendingCount === "number" && totalPendingCount > 1) {
      headerSubtitle = `另有 ${totalPendingCount - 1} 项待处理`;
    }

    const rawSummary = bossSummary?.replace(/\r\n/g, "\n").trim() || "本轮处理已结束，等待你查看。";
    const summaryLines = rawSummary.split("\n").map((l) => l.trim()).filter(Boolean);
    const needsCollapse = rawSummary.length > 160 || summaryLines.length > 3;
    const previewSummary = needsCollapse
      ? truncateLine(summaryLines.slice(0, 2).join(" "), 140)
      : rawSummary;

    elements.push({
      tag: "markdown",
      content: `**${cleanTitle}**\n${previewSummary}`,
    });

    if (needsCollapse) {
      elements.push(buildCollapsibleDetailPanel("查看完整现况", truncate(rawSummary, 1_200)));
    }

    if (Array.isArray(params.stagedActionsPreview) && params.stagedActionsPreview.length > 0) {
      const stagedMd = params.stagedActionsPreview
        .slice(0, 6)
        .map((line, i) => `${i + 1}. ${truncateLine(line, 110)}`)
        .join("\n");
      elements.push({
        tag: "markdown",
        content: `**待确认收尾动作（${params.stagedActionsPreview.length} 项）**\n${stagedMd}`,
      });
    }

    for (const opt of options) {
      const icon = opt.kind === "approve_staged" ? "⚡ " : opt.kind === "close" ? "✓ " : "⏸ ";
      const btnType = opt.kind === "approve_staged" || (opt.kind === "close" && !options.some((o) => o.kind === "approve_staged"))
        ? "primary"
        : "default";
      elements.push({
        tag: "button",
        size: "small",
        width: "fill",
        text: {
          tag: "plain_text",
          content: `${icon}${opt.label}`,
        },
        type: btnType,
        behaviors: [
          {
            type: "callback",
            value: {
              kl_action: FEISHU_MATTER_HANDOFF_CARD_ACTION,
              root_task_id: rootTaskId,
              short_code: shortCode,
              action_kind: opt.kind,
              action_label: truncateLine(opt.label, 48),
            },
          },
        ],
      });
    }

    elements.push({
      tag: "markdown",
      content: `<font color='grey'>如需继续推进，回复「${shortCode} 你的补充要求」</font>`,
    });
  } else {
    const resolvedOutcome = outcome ?? "handled";
    const sourceShort = source === "mobile" ? "手机" : "桌面";
    const taskDigest = truncateLine(taskTitle || "未命名任务", 48);
    const noteSuffix = note?.trim() ? ` · 备注：${truncateLine(note, 80)}` : "";

    let lineContent: string;
    switch (resolvedOutcome) {
      case "close":
        headerTemplate = "green";
        tagColor = "green";
        headerTitle = `已完成 · ${cleanAgent}`;
        lineContent = `✅ **已标记完成**（${sourceShort}） · ${taskDigest}${noteSuffix}`;
        break;
      case "wait":
        headerTemplate = "wathet";
        tagColor = "blue";
        headerTitle = `已搁置 · ${cleanAgent}`;
        lineContent = `⏸ **已移入等待中**（${sourceShort}） · ${taskDigest}${noteSuffix}`;
        break;
      case "followup":
        headerTemplate = "blue";
        tagColor = "blue";
        headerTitle = `继续推进 · ${cleanAgent}`;
        lineContent = `▶ **已派发继续推进**（${sourceShort}） · ${taskDigest}${noteSuffix}`;
        break;
      case "viewed":
        headerTemplate = "grey";
        tagColor = "neutral";
        headerTitle = `已查看 · ${cleanAgent}`;
        lineContent = `👀 **已在桌面端查看** · ${taskDigest}`;
        break;
      case "superseded":
        headerTemplate = "grey";
        tagColor = "neutral";
        headerTitle = `已更新 · ${cleanAgent}`;
        lineContent = `🔄 **已有新进展推送** · ${taskDigest}`;
        break;
      default:
        headerTemplate = "grey";
        tagColor = "neutral";
        headerTitle = `已处理 · ${cleanAgent}`;
        lineContent = `⚪ **已处理**（${sourceShort}） · ${taskDigest}${noteSuffix}`;
        break;
    }

    elements.push({
      tag: "markdown",
      content: lineContent,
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

const LEADING_TASK_CODE_RE = /^(?:(#T\d+)(?:\s*[:：,，、\-]\s*|\s+)|(T\d+)(?:\s*[:：,，、\-]\s*|\s+))(.+)$/is;
const BARE_NUM_RE = /^(?:选\s*|选择\s*|第\s*)?(\d+)(?:\s*(?:个|项))?(?:[。！!.~～]*$|(?:\s*[:：,，、。！!；;\-]\s*|\s+)(.*))$/is;
const CLOSE_RE = /^(?:完成|标记完成|结案|关闭|搞定|结束|done|close)(?:吧|了|啦)?(?:[。！!.~～]*$|(?:\s*[:：,，、\-]\s*|\s+)(.*))$/is;
const WAIT_RE = /^(?:搁置|先搁置|等待|稍后|晚点再看|暂缓|wait|snooze)(?:吧|了|啦)?(?:[。！!.~～]*$|(?:\s*[:：,，、\-]\s*|\s+)(.*))$/is;

function normalizeTaskCode(raw: string): string {
  const upper = normalizeFullWidth(raw).trim().toUpperCase();
  const m = upper.match(/^#?T(\d+)$/);
  return m ? `#T${Number(m[1])}` : upper;
}

export function parseOwnerHandoffReply(
  rawText: string,
  pending: ReadonlyArray<PendingRemoteMatterHandoffRef>,
): ParsedOwnerHandoffReply | null {
  if (!pending.length) return null;
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  const normalized = normalizeFullWidth(trimmed);

  let requestedCode: string | undefined;
  let body = normalized;
  const codeMatch = normalized.match(LEADING_TASK_CODE_RE);
  if (codeMatch) {
    requestedCode = codeMatch[1] || codeMatch[2];
    body = (codeMatch[3] || "").trim();
  }

  let target: PendingRemoteMatterHandoffRef | undefined;
  if (requestedCode) {
    const normCode = normalizeTaskCode(requestedCode);
    target = pending.find((p) => normalizeTaskCode(p.shortCode) === normCode);
    if (!target) return null;
  } else {
    // Only allow implicit bare commands when there is an active forwarded handoff; pick the newest one
    target = [...pending].sort((a, b) => b.createdAt - a.createdAt)[0];
  }
  if (!target) return null;

  const numMatch = body.match(BARE_NUM_RE);
  if (numMatch) {
    const idx = Number.parseInt(numMatch[1]!, 10);
    const opt = target.options.find((o) => o.index === idx);
    if (opt) {
      const note = (numMatch[2] || "").trim() || undefined;
      return {
        shortCode: target.shortCode,
        rootTaskId: target.rootTaskId,
        taskTitle: target.taskTitle,
        kind: opt.kind,
        label: opt.label,
        ...(note ? { note } : {}),
      };
    }
  }

  const closeMatch = body.match(CLOSE_RE);
  if (closeMatch) {
    const note = (closeMatch[1] || "").trim() || undefined;
    // Without explicit #T code, do not hijack a long conversational sentence starting with "完成..."
    if (requestedCode || !note || note.length <= 24) {
      return {
        shortCode: target.shortCode,
        rootTaskId: target.rootTaskId,
        taskTitle: target.taskTitle,
        kind: "close",
        label: "标记完成",
        ...(note ? { note } : {}),
      };
    }
  }

  const waitMatch = body.match(WAIT_RE);
  if (waitMatch) {
    const note = (waitMatch[1] || "").trim() || undefined;
    if (requestedCode || !note || note.length <= 40) {
      return {
        shortCode: target.shortCode,
        rootTaskId: target.rootTaskId,
        taskTitle: target.taskTitle,
        kind: "wait",
        label: "搁置等待",
        ...(note ? { note } : {}),
      };
    }
  }

  // Free-text follow-up requires an explicit #T code so normal owner DM chatting is never hijacked
  if (requestedCode && body.length > 0) {
    return {
      shortCode: target.shortCode,
      rootTaskId: target.rootTaskId,
      taskTitle: target.taskTitle,
      kind: "followup",
      label: "补充跟进",
      note: body,
    };
  }

  return null;
}

export function parseOwnerRemoteCommand(rawText: string): ParsedOwnerRemoteCommand | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  const norm = normalizeFullWidth(trimmed);
  if (!norm.startsWith("/")) return null;

  if (/^\/(?:盘面|状态|任务|tasks|status)$/i.test(norm)) {
    return { kind: "status" };
  }
  if (/^\/(?:简报|汇总|日报|digest|brief)$/i.test(norm)) {
    return { kind: "digest" };
  }
  const stopMatch = norm.match(/^\/(?:停|停止|终止|stop)\s+(.+)$/is);
  if (stopMatch && stopMatch[1]?.trim()) {
    return { kind: "stop", query: stopMatch[1].trim() };
  }
  const taskMatch = norm.match(/^\/(?:派|派活|任务|task)\s+(.+)$/is);
  if (taskMatch && taskMatch[1]?.trim()) {
    return { kind: "create_task", text: taskMatch[1].trim() };
  }
  return null;
}

function resolveDisposition(matter: MatterSummary): MatterDisposition {
  if (matter.disposition) return matter.disposition;
  if (matter.matterPhase === "completed" || matter.matterPhase === "stopped" || matter.matterPhase === "needs_boss" || matter.matterPhase === "interrupted") {
    return "needs_action";
  }
  if (matter.matterPhase === "cancelled") return "closed";
  return "in_progress";
}

export function formatRemotePlateSummary(
  matters: readonly MatterSummary[],
  getAgentName: (agentId: string) => string,
  shortCodesByTaskId?: ReadonlyMap<string, string>,
): string {
  const needsAction: MatterSummary[] = [];
  const inProgress: MatterSummary[] = [];
  const waiting: MatterSummary[] = [];

  for (const m of matters) {
    const d = resolveDisposition(m);
    if (d === "needs_action") needsAction.push(m);
    else if (d === "in_progress") inProgress.push(m);
    else if (d === "waiting") waiting.push(m);
  }

  if (needsAction.length === 0 && inProgress.length === 0 && waiting.length === 0) {
    return "当前没有进行中或待处理的任务。发 `/派 任务内容` 可直接新建后台任务。";
  }

  const lines: string[] = [
    `📋 任务概览（待你处理 ${needsAction.length} · 进行中 ${inProgress.length} · 等待中 ${waiting.length}）`,
  ];

  const isAwaitingApproval = (m: MatterSummary) =>
    m.interactionState === "awaiting_approval" || (m.pendingDecisionCount > 0 && m.matterPhase !== "cancelled");

  if (needsAction.length > 0) {
    lines.push("", "【待你处理】");
    for (const m of needsAction.slice(0, 6)) {
      const code = shortCodesByTaskId?.get(m.task.id);
      const prefix = code ? `[${code}] ` : "• ";
      const state = isAwaitingApproval(m)
        ? "执行暂停，等待你的授权或确认"
        : truncate(m.bossSummary || "等待查看", 60);
      lines.push(`${prefix}${truncate(m.task.title, 44)}（${getAgentName(m.ownerAgentId)}）— ${state}`);
    }
    if (needsAction.length > 6) lines.push(`… 其余 ${needsAction.length - 6} 项`);
  }

  if (inProgress.length > 0) {
    lines.push("", "【进行中】");
    for (const m of inProgress.slice(0, 6)) {
      lines.push(`• ${truncate(m.task.title, 48)}（${getAgentName(m.ownerAgentId)}）`);
    }
    if (inProgress.length > 6) lines.push(`… 其余 ${inProgress.length - 6} 项`);
  }

  if (waiting.length > 0) {
    lines.push("", "【等待中】");
    for (const m of waiting.slice(0, 4)) {
      const reason = m.waitingMeta?.reason ? `：${truncate(m.waitingMeta.reason, 40)}` : "";
      lines.push(`• ${truncate(m.task.title, 48)}${reason}`);
    }
  }

  lines.push("", "可用指令：`/简报` 查看近期交付 · `/停 关键词` 停止任务 · `/派 内容` 新建任务");
  return lines.join("\n");
}

export function formatRemoteDigestSummary(
  matters: readonly MatterSummary[],
  getAgentName: (agentId: string) => string,
): string {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const recent = matters.filter((m) => (m.lastDeliveredAt ?? m.task.updatedAt) >= cutoff);
  const needs = recent.filter((m) => resolveDisposition(m) === "needs_action");
  const closed = recent.filter((m) => resolveDisposition(m) === "closed");
  const active = matters.filter((m) => resolveDisposition(m) === "in_progress");

  const lines: string[] = [
    `🗞️ 近 24 小时任务简报（待你处理 ${needs.length} · 进行中 ${active.length} · 已完成 ${closed.length}）`,
  ];

  if (needs.length > 0) {
    lines.push("", "待你确认/推进：");
    for (const m of needs.slice(0, 5)) {
      const summary = truncate(m.bossSummary || "已有新进展", 80);
      lines.push(`- ${truncate(m.task.title, 44)}（${getAgentName(m.ownerAgentId)}）：${summary}`);
    }
  }

  if (closed.length > 0) {
    lines.push("", "近期已完成：");
    for (const m of closed.slice(0, 5)) {
      lines.push(`- ✓ ${truncate(m.task.title, 56)}`);
    }
  }

  if (active.length > 0) {
    lines.push("", `仍在后台推进中（${active.length} 项）：${active.slice(0, 4).map((m) => truncate(m.task.title, 28)).join("、")}`);
  }

  if (needs.length === 0 && closed.length === 0 && active.length === 0) {
    lines.push("", "近 24 小时暂无任务动态。");
  }
  return lines.join("\n");
}

/**
 * Queries macOS HID idle duration in seconds via `ioreg` (lightweight, no special permissions).
 * Returns `null` on non-macOS or if unavailable.
 */
export function getDesktopIdleSeconds(): Promise<number | null> {
  if (process.platform !== "darwin") return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(
      "/usr/sbin/ioreg",
      ["-c", "IOHIDSystem", "-r", "-d", "1"],
      { timeout: 1_500, maxBuffer: 256 * 1024 },
      (err, stdout) => {
        if (err || !stdout) {
          resolve(null);
          return;
        }
        const match = stdout.match(/"HIDIdleTime"\s*=\s*(\d+)/);
        if (!match) {
          resolve(null);
          return;
        }
        const ns = Number(match[1]);
        resolve(Number.isFinite(ns) && ns >= 0 ? Math.floor(ns / 1_000_000_000) : null);
      },
    );
  });
}
