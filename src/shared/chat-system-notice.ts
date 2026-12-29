import type { ConversationMessage } from "../../packages/agent/protocol.ts";
import { tr } from "./i18n.ts";

export interface ChatSystemNotice {
  kind: "async_command_completed" | "async_subagent_completed" | "async_wakeup_triggered" | "system";
  icon: "clock" | "alert" | "info";
  tone: "accent" | "warn" | "neutral";
  label: string;
  detail: string;
}

const ASYNC_CMD_PREFIX_RE = /^【Keyline 异步后台命令完成通知】/;
const ASYNC_SUBAGENT_PREFIX_RE = /^【Keyline 跨引擎异步子代理完成通知】/;
const ASYNC_WAKEUP_PREFIX_RE = /^【Keyline 长周期异步唤醒通知】/;

function clipNoticeText(text: string, maxChars = 72): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 1).trimEnd()}…` : clean;
}

function extractBulletField(text: string, prefix: string): string | undefined {
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = text.match(new RegExp(`^-\\s*${escaped}[：:]\\s*(.+)$`, "m"));
  return match?.[1]?.trim() || undefined;
}

/**
 * Recognizes internal engine-triggered wakeup prompts (such as async background
 * command completion or wakeup watch notifications) in direct & Side Chat turns
 * so the UI folds them into compact system event strips instead of rendering
 * raw internal instructions as human user bubbles.
 */
export function parseChatSystemNotice(
  msg: Pick<ConversationMessage, "text" | "senderType">,
): ChatSystemNotice | null {
  const raw = (msg.text ?? "").trim();
  if (!raw) return null;

  if (ASYNC_SUBAGENT_PREFIX_RE.test(raw)) {
    const rawEngine = extractBulletField(raw, "执行引擎");
    const rawTitle = extractBulletField(raw, "任务标题")
      ?.replace(/[（(]jobId:[^）)]+[）)]/gi, "")
      .trim();
    const rawResult = extractBulletField(raw, "执行结果");
    const isAbnormal = Boolean(rawResult && /执行失败|超时终止/.test(rawResult))
      || (!rawResult && /执行失败|超时终止/.test(raw));
    const isTimedOut = Boolean(rawResult && /超时终止/.test(rawResult));
    const enginePart = rawEngine ? clipNoticeText(rawEngine.replace(/[（(].*$/, "").trim(), 24) : tr("子代理", "Sub-agent");
    const titlePart = rawTitle ? clipNoticeText(rawTitle, 44) : "";
    const statusText = isTimedOut
      ? tr("{engine} 子代理超时", "{engine} sub-agent timed out", { engine: enginePart })
      : isAbnormal
        ? tr("{engine} 子代理失败", "{engine} sub-agent failed", { engine: enginePart })
        : tr("{engine} 子代理已完成", "{engine} sub-agent completed", { engine: enginePart });
    const label = titlePart
      ? tr("{status}（{title}），已自动续跑", "{status} ({title}); auto-resumed", { status: statusText, title: titlePart })
      : tr("{status}，已自动续跑", "{status}; auto-resumed", { status: statusText });
    return {
      kind: "async_subagent_completed",
      icon: isAbnormal ? "alert" : "clock",
      tone: isAbnormal ? "warn" : "accent",
      label,
      detail: raw,
    };
  }

  if (ASYNC_CMD_PREFIX_RE.test(raw)) {
    const rawLabel = extractBulletField(raw, "任务标签")
      ?.replace(/[（(]jobId:[^）)]+[）)]/gi, "")
      .trim();
    const rawResult = extractBulletField(raw, "执行结果");
    const isAbnormal = Boolean(rawResult && /执行失败|超时终止/.test(rawResult))
      || (!rawResult && /执行失败|超时终止/.test(raw));
    const isTimedOut = Boolean(rawResult && /超时终止/.test(rawResult));
    const taskPart = rawLabel ? clipNoticeText(rawLabel, 48) : "";
    const statusText = isTimedOut
      ? tr("后台命令超时终止", "Background command timed out")
      : isAbnormal
        ? tr("后台命令执行失败", "Background command failed")
        : tr("后台命令已完成", "Background command completed");
    const durationMatch = rawResult?.match(/总耗时\s*([^\n，,）)]+)/);
    const suffix = durationMatch?.[1]?.trim();
    const label = taskPart
      ? (suffix
          ? tr("{status}（{task}，耗时 {dur}），已自动续跑", "{status} ({task}, {dur}); auto-resumed", {
              status: statusText,
              task: taskPart,
              dur: suffix,
            })
          : tr("{status}（{task}），已自动续跑", "{status} ({task}); auto-resumed", {
              status: statusText,
              task: taskPart,
            }))
      : tr("{status}，已自动续跑", "{status}; auto-resumed", { status: statusText });
    return {
      kind: "async_command_completed",
      icon: isAbnormal ? "alert" : "clock",
      tone: isAbnormal ? "warn" : "accent",
      label,
      detail: raw,
    };
  }

  if (ASYNC_WAKEUP_PREFIX_RE.test(raw)) {
    const rawName = extractBulletField(raw, "监听名称")
      ?.replace(/[（(]watchId:[^）)]+[）)]/gi, "")
      .trim();
    const rawReason = extractBulletField(raw, "唤醒原因");
    const isWarn = Boolean(rawReason && /超时|异常/.test(rawReason))
      || (!rawReason && /超时唤醒|探测异常/.test(raw));
    const namePart = rawName ? clipNoticeText(rawName, 48) : "";
    const label = isWarn
      ? (namePart
          ? tr("异步监听异常或超时（{name}），已自动唤醒处理", "Async watch failed or timed out ({name}); auto-resumed", { name: namePart })
          : tr("异步监听异常或超时，已自动唤醒处理", "Async watch failed or timed out; auto-resumed"))
      : (namePart
          ? tr("异步监听命中（{name}），已自动唤醒续跑", "Async watch triggered ({name}); auto-resumed", { name: namePart })
          : tr("异步监听命中，已自动唤醒续跑", "Async watch triggered; auto-resumed"));
    return {
      kind: "async_wakeup_triggered",
      icon: isWarn ? "alert" : "clock",
      tone: isWarn ? "warn" : "accent",
      label,
      detail: raw,
    };
  }

  if (msg.senderType === "system") {
    const firstLine = raw.split(/\r?\n/).find((line) => line.trim()) ?? raw;
    return {
      kind: "system",
      icon: "info",
      tone: "neutral",
      label: clipNoticeText(firstLine, 84) || tr("系统自动续跑", "System auto-resume"),
      detail: raw,
    };
  }

  return null;
}

export function isChatSystemNoticeMessage(
  msg: Pick<ConversationMessage, "text" | "senderType">,
): boolean {
  return parseChatSystemNotice(msg) !== null;
}
