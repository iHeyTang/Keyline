import {
  CONTENT_FILTER_REASON, LOCKED_RUNTIME_PAUSE_PREFIX, buildDirectChatInterruptedResumePrompt, isLockedRuntimePauseError,
} from "../../packages/agent/protocol.ts";
import { AI_ACCOUNT_EMPTY, AI_ACCOUNT_LIMIT, AI_REQUEST_TOO_LARGE } from "../../packages/agent/service-entitlements.ts";
import { tr } from "./i18n.ts";

export type RuntimeAnomalyStatus = "interrupted" | "failed";

export type RuntimeAnomalyKind =
  | "interrupted"
  | "network"
  | "timeout"
  | "rate_limit"
  | "runtime_error";

export interface RuntimeAnomalyPresentation {
  kind: RuntimeAnomalyKind;
  severity: "warn" | "error";
  pillTone: "neutral" | "warn";
  pillDotState: "warn" | "error";
  pillLabel: string;
  title: string;
  description: string;
  primaryLabel: string;
  technicalDetail?: string;
}

const GENERIC_INTERRUPTED_ERROR_RE = /^(?:应用关闭或重启|上次运行因进程退出|本次运行因应用退出|任务已中断|跟进运行已中断|内部排查运行已中断|运行已中断)/;
const NETWORK_ERROR_RE = /(?:network_error|econnreset|econnrefused|enotfound|etimedout|eai_again|ehostunreach|enetunreach|socket hang up|fetch failed|connection reset|connection closed|stream disconnected|unexpected eof|broken pipe|tls|ssl|network\s+error|网络(?:连接)?(?:中断|异常|波动|错误|断开))/i;
const TIMEOUT_ERROR_RE = /(?:timed?\s*out|deadline\s+exceeded|abort(?:ed)?\s+due\s+to\s+timeout|timeout|超时)/i;
const RATE_LIMIT_ERROR_RE = /(?:\b429\b|\b529\b|rate[\s_-]*limit|too many requests|insufficient_quota|insufficient[\s_]+(?:ai[\s_]+)?balance|quota\s+exceeded|overloaded|限流|额度(?:不足|用尽|受限)|(?:算力)?余额(?:不足|用尽|已用完))/i;
const SHORT_CHINESE_SUMMARY_RE = /^\p{Script=Han}[^\r\n]{0,119}$/u;

export function classifyRuntimeAnomaly(
  status: RuntimeAnomalyStatus,
  rawError?: string | null,
): RuntimeAnomalyPresentation {
  const detail = (rawError ?? "").trim();

  if (isLockedRuntimePauseError(detail)) {
    return {
      kind: "runtime_error",
      severity: "warn",
      pillTone: "warn",
      pillDotState: "warn",
      pillLabel: tr("主模型已锁定", "Primary Model Locked"),
      title: tr("主模型不可用，本轮已暂停", "Primary Model Unavailable — Run Paused"),
      description: tr("恢复主模型后重试，或手动选择其他执行引擎继续。", "Retry when the primary model is available, or manually select another runtime."),
      primaryLabel: tr("重试当前模型", "Retry Current Model"),
      technicalDetail: detail.slice(LOCKED_RUNTIME_PAUSE_PREFIX.length).trim() || undefined,
    };
  }

  if (status === "interrupted") {
    const hasCustomDetail = Boolean(detail) && !GENERIC_INTERRUPTED_ERROR_RE.test(detail);
    return {
      kind: "interrupted",
      severity: "warn",
      pillTone: "neutral",
      pillDotState: "warn",
      pillLabel: tr("进展已保留", "Progress Saved"),
      title: tr("本次运行已中断", "Run Interrupted"),
      description: tr(
        "应用关闭、重启或进程异常退出导致运行中断，上下文与工作区进展已保留，可直接继续。",
        "The run was interrupted by an app close, restart, or process exit. Context and workspace progress are preserved—you can resume directly.",
      ),
      primaryLabel: tr("继续运行", "Resume"),
      ...(hasCustomDetail ? { technicalDetail: detail } : {}),
    };
  }

  if (detail.toLowerCase() === CONTENT_FILTER_REASON) {
    return {
      kind: "runtime_error",
      severity: "error",
      pillTone: "warn",
      pillDotState: "error",
      pillLabel: tr("运行异常", "Run Error"),
      title: tr("模型服务因内容过滤中断了回答", "Response Interrupted by Content Filter"),
      description: tr("可直接重试，或调整表述后继续推进。", "Retry directly, or rephrase your request to continue."),
      primaryLabel: tr("继续重试", "Retry"),
    };
  }

  if (detail && NETWORK_ERROR_RE.test(detail)) {
    return {
      kind: "network",
      severity: "warn",
      pillTone: "warn",
      pillDotState: "warn",
      pillLabel: tr("网络波动", "Network Issue"),
      title: tr("网络连接异常，运行已暂停", "Network Error — Run Paused"),
      description: tr(
        "与模型或执行引擎的连接意外断开，已有上下文已保留，可直接继续重试。",
        "Connection to the model or runtime dropped unexpectedly. Context is preserved—you can retry directly.",
      ),
      primaryLabel: tr("继续重试", "Retry"),
      technicalDetail: detail,
    };
  }

  if (detail && TIMEOUT_ERROR_RE.test(detail)) {
    const isTotalCeiling = /最长执行上限/.test(detail);
    return {
      kind: "timeout",
      severity: "warn",
      pillTone: "warn",
      pillDotState: "warn",
      pillLabel: tr("执行超时", "Timed Out"),
      title: tr("本轮执行超时", "Execution Timed Out"),
      description: isTotalCeiling
        ? tr(
            "本轮累计执行已达最长时限，已有上下文与工作区进展已保留，可直接继续推进。",
            "This round reached the maximum execution duration. Context and workspace progress are preserved—you can continue directly.",
          )
        : tr(
            "等待响应超过时限，已有上下文已保留，可直接继续重试或切换引擎。",
            "Timed out waiting for a response. Context is preserved—retry or switch to another runtime.",
          ),
      primaryLabel: tr("继续重试", "Retry"),
      technicalDetail: detail,
    };
  }

  const personal = detail === AI_ACCOUNT_LIMIT || detail === AI_REQUEST_TOO_LARGE || detail === AI_ACCOUNT_EMPTY;
  if (detail && (personal || RATE_LIMIT_ERROR_RE.test(detail))) {
    return {
      kind: "rate_limit",
      severity: "warn",
      pillTone: "warn",
      pillDotState: "warn",
      pillLabel: personal ? tr("个人额度", "Personal allowance") : tr("引擎受限", "Rate Limited"),
      title: personal ? tr("Keyline AI 剩余额度不足", "Insufficient Keyline AI allowance")
        : tr("当前引擎触发限流或额度限制", "Runtime Rate Limit or Quota Reached"),
      description: personal ? tr("本次请求需要更多余额。可充值、缩短上下文或切换引擎。",
        "This request needs more balance. Top up, shorten the context, or switch runtimes.") : tr(
        "可稍后继续重试，或直接切换其他可用引擎接着完成。",
        "Retry later, or switch to another available runtime to continue.",
      ),
      primaryLabel: tr("继续重试", "Retry"),
      technicalDetail: personal ? undefined : detail,
    };
  }

  const inlineChineseDesc = detail && SHORT_CHINESE_SUMMARY_RE.test(detail) ? detail : undefined;
  return {
    kind: "runtime_error",
    severity: "error",
    pillTone: "warn",
    pillDotState: "error",
    pillLabel: tr("运行异常", "Run Error"),
    title: tr("本次运行未能完成", "Run Did Not Complete"),
    description: inlineChineseDesc || tr(
      "执行过程遇到意外异常，已有上下文已保留，可直接继续重试。",
      "An unexpected error occurred during execution. Context is preserved—you can retry directly.",
    ),
    primaryLabel: tr("继续重试", "Retry"),
    ...(detail && detail !== inlineChineseDesc ? { technicalDetail: detail } : {}),
  };
}

/**
 * Builds the prompt sent when the user clicks "继续运行 / 继续重试" on an
 * interrupted or failed turn in direct partner chat (which resumes the same
 * external CLI/ACP session in place).
 */
export function buildDirectChatResumePrompt(
  status: RuntimeAnomalyStatus,
  originalUserText?: string | null,
): string {
  const cleanOriginal = (originalUserText ?? "").trim();
  if (status === "interrupted") {
    return buildDirectChatInterruptedResumePrompt(cleanOriginal);
  }
  return cleanOriginal || tr(
    "上次执行遇到异常，请继续完成刚才的回复。",
    "The previous run encountered an error. Please continue and finish your reply.",
  );
}
