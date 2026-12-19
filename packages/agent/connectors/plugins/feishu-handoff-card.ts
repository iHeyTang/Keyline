import {
  MATTER_HANDOFF_CARD_ACTION, buildRemoteHandoffOptions, truncate, truncateLine,
  type RemoteMatterHandoffCardParams,
} from "../remote-task-control.ts";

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
 * Builds a compact Feishu Card JSON 2.0 interactive card for an away-from-desk task handoff (`#T`).
 * - `state: "pending"` shows the task title, compact status summary (with optional collapsed full detail),
 *   and full-width clickable action buttons (`标记完成` / `搁置等待`).
 * - `state: "resolved"` updates in-place to a single-line compact audit strip with buttons removed.
 */
export function buildFeishuMatterHandoffCard(params: RemoteMatterHandoffCardParams): Record<string, unknown> {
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
        size: "large",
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
              kl_action: MATTER_HANDOFF_CARD_ACTION,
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
