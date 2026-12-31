import { stripAnsi } from "./execution-trace.ts";

type AgyPseudoSuccessFailure = {
  kind: "credits" | "executor_init";
  error: string;
  evictProcess: boolean;
  retryColdStart: boolean;
};

const QUOTA_PREFIX = "individual quota reached";
const QUOTA_NOTICE = /^individual quota reached[.!]?(?: please upgrade your subscription to increase your limits[.!]?)?(?: resets in (?:\d+[dhms]\s*){1,4}\.?)?$/i;
const AGY_CREDIT_WARNING = "your ai credits balance is too low to continue.";
const AGY_EXECUTOR_PREFIX = "failed to construct executor:";
const AGY_EXECUTOR_MODEL_NOT_FOUND_RE = /^failed to construct executor:\s*(?:unknown model(?: key| id)?\b[^\r\n]{0,120}:?\s*model not found|model not found)\.?$/i;
const AGY_EXECUTOR_ASCII_ERROR_RE = /^failed to construct executor:\s*[\x20-\x7e]{1,220}$/i;

export function classifyAgyPseudoSuccessReply(rawText: string): AgyPseudoSuccessFailure | null {
  const clean = stripAnsi(rawText).trim();
  if (!clean || clean.length > 320) return null;
  const hasWarnPrefix = /^⚠\uFE0F?\s*/.test(clean);
  const withoutWarn = clean.replace(/^⚠\uFE0F?\s*/, "");
  if (!withoutWarn || /[\r\n]/.test(withoutWarn)) return null;
  const normalized = withoutWarn.replace(/\s+/g, " ");
  const lower = normalized.toLowerCase();
  if (QUOTA_NOTICE.test(normalized)) {
    return { kind: "credits", error: "Antigravity 额度已耗尽（Individual quota reached）。请等待额度恢复或切换引擎。", evictProcess: false, retryColdStart: false };
  }
  if (lower === AGY_CREDIT_WARNING || `${lower}.` === AGY_CREDIT_WARNING) {
    return {
      kind: "credits",
      error: "Antigravity 的 AI 积分不足，请切换执行引擎或等待额度恢复。",
      evictProcess: false,
      retryColdStart: false,
    };
  }
  if (
    AGY_EXECUTOR_MODEL_NOT_FOUND_RE.test(normalized)
    || (hasWarnPrefix && AGY_EXECUTOR_ASCII_ERROR_RE.test(normalized))
  ) {
    const detail = normalized.slice(AGY_EXECUTOR_PREFIX.length).trim();
    const isModelMissing = /\b(?:unknown model|model not found)\b/i.test(detail);
    return {
      kind: "executor_init",
      error: isModelMissing
        ? `Antigravity 执行器初始化失败，模型表未就绪（${detail}）。`
        : `Antigravity 执行器初始化失败（${detail}）。`,
      evictProcess: true,
      retryColdStart: true,
    };
  }
  return null;
}

export function isAgyPseudoSuccessPrefix(rawText: string): boolean {
  const clean = stripAnsi(rawText);
  if (!clean.trim()) return true;
  if (clean.length > 320) return false;
  const trimmed = clean.trim();
  const hasWarnPrefix = /^⚠\uFE0F?/.test(trimmed);
  const withoutWarn = trimmed.replace(/^⚠\uFE0F?\s*/, "");
  if (/[\r\n]/.test(withoutWarn)) return false;
  if (!withoutWarn) return hasWarnPrefix;
  const lower = withoutWarn.replace(/\s+/g, " ").toLowerCase();
  if (QUOTA_PREFIX.startsWith(lower) || lower.startsWith(QUOTA_PREFIX)) return true;
  if (AGY_CREDIT_WARNING.startsWith(lower)) return true;
  if (AGY_EXECUTOR_PREFIX.startsWith(lower)) return true;
  if (lower.startsWith(AGY_EXECUTOR_PREFIX)) {
    const rest = withoutWarn.slice(AGY_EXECUTOR_PREFIX.length);
    return /^[\x20-\x7e]*$/.test(rest);
  }
  return false;
}


// Classify complete assistant results, never user input or individual lines of a report.
export function progressText(text?: string): string {
  const value = text?.trim() ?? "";
  return value.length <= 512 && classifyAgyPseudoSuccessReply(value) ? "" : value;
}
