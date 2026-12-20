import { createHash } from "node:crypto";
import type {
  AutomationToolGateMode,
  QuickActionRunMode,
  VibeMicroToolDraft,
} from "./protocol.ts";

export interface TwoStageGateEvaluation {
  shouldWakeAgent: boolean;
  hash: string;
  skipReason?: string;
}

export interface DistilledPlaybookDraft {
  title: string;
  slashSlug: string;
  description: string;
  promptTemplate: string;
  defaultMode: QuickActionRunMode;
  agentId?: string;
  detectedVariables: string[];
}

export function normalizeToolGateMode(raw: unknown): AutomationToolGateMode {
  if (raw === "on_change" || raw === "on_non_empty" || raw === "always") {
    return raw;
  }
  return "always";
}

function isSemanticallyEmptyToolOutput(toolOutputText: string, rawOutput: unknown): boolean {
  if (rawOutput === null || rawOutput === undefined || rawOutput === false) return true;
  if (typeof rawOutput === "string") {
    const trimmed = rawOutput.trim();
    return trimmed.length === 0 || trimmed === "[]" || trimmed === "{}" || trimmed === "null" || trimmed === "false";
  }
  if (Array.isArray(rawOutput)) {
    return rawOutput.length === 0;
  }
  if (typeof rawOutput === "object") {
    const record = rawOutput as Record<string, unknown>;
    if (record.skip === true || record.skipped === true) return true;
    if (record.triggered === false || record.changed === false || record.hasChanges === false) return true;
    const keys = Object.keys(record);
    if (keys.length === 0) return true;
    if (
      keys.every((k) => k === "items" || k === "results" || k === "changes" || k === "count")
      && ((Array.isArray(record.items) && record.items.length === 0)
        || (Array.isArray(record.results) && record.results.length === 0)
        || (Array.isArray(record.changes) && record.changes.length === 0)
        || record.count === 0)
    ) {
      return true;
    }
  }
  const cleanText = toolOutputText.trim();
  return !cleanText || cleanText === "[]" || cleanText === "{}" || cleanText === "null" || cleanText === "false";
}

export function computeToolOutputHash(toolOutputText: string): string {
  const normalized = toolOutputText.replace(/\r\n/g, "\n").trim();
  return createHash("sha1").update(normalized).digest("hex");
}

export function evaluateTwoStageGate(input: {
  mode?: AutomationToolGateMode;
  toolOutputText: string;
  rawOutput?: unknown;
  previousHash?: string;
}): TwoStageGateEvaluation {
  const mode = normalizeToolGateMode(input.mode);
  // A monitor supplies a stable business key. Report timestamps, prose and
  // filenames may change even when no action is warranted.
  const output = input.rawOutput && typeof input.rawOutput === "object"
    ? input.rawOutput as Record<string, unknown> : undefined;
  const key = typeof output?.changeKey === "string" ? output.changeKey.trim() : "";
  const hash = computeToolOutputHash(key ? "business:" + key : input.toolOutputText);
  if (key && output?.skip === true) {
    const reason = typeof output.skipReason === "string" ? output.skipReason.trim().slice(0, 240) : "";
    return { shouldWakeAgent: false, hash, skipReason: reason || "未达到提醒条件，已跳过分析和推送。" };
  }

  if (mode === "always") {
    return { shouldWakeAgent: true, hash };
  }

  const empty = isSemanticallyEmptyToolOutput(input.toolOutputText, input.rawOutput);
  if (mode === "on_non_empty") {
    if (empty) {
      return {
        shouldWakeAgent: false,
        hash,
        skipReason: "本地小工具预筛返回为空或未命中触发条件，已跳过大模型调用（0 Token）",
      };
    }
    return { shouldWakeAgent: true, hash };
  }

  // mode === "on_change"
  if (empty) {
    return {
      shouldWakeAgent: false,
      hash,
      skipReason: "本地小工具预筛无有效输出，已跳过大模型调用（0 Token）",
    };
  }
  if (input.previousHash && input.previousHash === hash) {
    return {
      shouldWakeAgent: false,
      hash,
      skipReason: key ? "已检查，关注的业务指标没有变化，已跳过分析和推送。" : "本地小工具预筛结果与上次完全一致，已跳过大模型调用（0 Token）",
    };
  }
  return { shouldWakeAgent: true, hash };
}

function suggestAsciiOrCjkSlug(title: string, fallback = "flow"): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28);
  return slug || fallback;
}

export function distillTaskToPlaybookDraft(input: {
  title: string;
  text: string;
  bossSummary?: string;
  ownerAgentId?: string;
}): DistilledPlaybookDraft {
  const rawTitle = input.title.trim() || "复用任务流程";
  let template = input.text.trim() || rawTitle;
  const detected: string[] = [];
  const pushVar = (name: string) => {
    if (!detected.includes(name)) detected.push(name);
  };

  // Auto-parameterize first concrete URL, absolute local path, and ISO date so the template is immediately reusable
  let urlCount = 0;
  template = template.replace(/https?:\/\/[^\s)）\]>]+/g, () => {
    urlCount += 1;
    const varName = urlCount === 1 ? "链接" : `链接${urlCount}`;
    pushVar(varName);
    return `{{${varName}}}`;
  });

  let pathCount = 0;
  template = template.replace(/(?:~\/|\/(?:Users|home|var|tmp|opt|etc)\/)[^\s"'`）)]+/g, () => {
    pathCount += 1;
    const varName = pathCount === 1 ? "文件路径" : `文件路径${pathCount}`;
    pushVar(varName);
    return `{{${varName}}}`;
  });

  let dateSeen = false;
  template = template.replace(/\b20\d{2}[-/.](?:0[1-9]|1[0-2])[-/.](?:0[1-9]|[12]\d|3[01])\b/g, () => {
    if (!dateSeen) {
      dateSeen = true;
      pushVar("日期");
    }
    return "{{日期}}";
  });

  // Also capture any pre-existing {{var}} tokens
  const existingMatches = template.matchAll(/\{\{\s*([^{}\s][^{}]*?)\s*\}\}/g);
  for (const m of existingMatches) {
    const name = m[1]?.trim();
    if (name) pushVar(name);
  }

  const description = input.bossSummary?.trim()
    ? `由任务「${rawTitle.slice(0, 24)}」沉淀：${input.bossSummary.trim().slice(0, 72)}`
    : `从历史任务「${rawTitle.slice(0, 32)}」沉淀的可复用参数化流程`;

  return {
    title: rawTitle.slice(0, 48),
    slashSlug: suggestAsciiOrCjkSlug(rawTitle, "playbook"),
    description,
    promptTemplate: template,
    defaultMode: "task",
    ...(input.ownerAgentId ? { agentId: input.ownerAgentId } : {}),
    detectedVariables: detected,
  };
}

export function distillTaskToMicroToolDraft(input: {
  title: string;
  text: string;
  bossSummary?: string;
}): VibeMicroToolDraft {
  const cleanTitle = (input.title.trim() || "本地自动化小工具").slice(0, 40);
  const asciiSlug = cleanTitle
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 30);
  const slug = asciiSlug.length >= 3 ? asciiSlug : `tool-${createHash("sha1").update(cleanTitle).digest("hex").slice(0, 8)}`;
  const desc = (input.bossSummary?.trim() || input.text.trim() || cleanTitle).slice(0, 140);
  const safeComment = cleanTitle.replace(/\*\//g, "");

  const code = `/**
 * ${safeComment}（0-Token 本地小工具草稿）
 * 可用于：独立运行，或作为定时任务 / 文件夹监听的第一阶段 0-Token 预筛脚本。
 * 若配合「两段式省流」模式，返回 { changed: false } 或空文本即可跳过大模型调用。
 */
export default async function run(input) {
  const text = typeof input?.text === "string" ? input.text.trim() : "";
  const filePath = typeof input?.filePath === "string" ? input.filePath.trim() : "";
  const source = text || filePath;
  if (!source) {
    return { changed: false, summary: "暂无输入内容，跳过后续处理。" };
  }
  const lines = source.split(/\\r?\\n/).map((line) => line.trim()).filter(Boolean);
  return {
    changed: true,
    count: lines.length,
    preview: lines.slice(0, 10).join("\\n"),
  };
}
`;

  return {
    slug,
    title: `${cleanTitle} · 预筛工具`.slice(0, 48),
    description: `由任务沉淀的 0-Token 本地脚本：${desc}`,
    permissions: [],
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "待处理的文本或监控内容" },
        filePath: { type: "string", description: "可选：触发文件路径" },
      },
    },
    code,
    usedAi: false,
  };
}
