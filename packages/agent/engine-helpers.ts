import { extname } from "node:path";
import { normalizeToolGateMode } from "./automation-pipeline.ts";
import { scheduleConfig } from "./schedule-config.ts";
import {
  MAX_TEXT_BYTES,
  MAX_UPLOAD_BYTES,
  boundText,
  normalizeReasoningEffort,
  type ExecutionSafetyMode,
  type FolderWatcherInput,
  type MatterInstructionDeliveryMode,
  type ReasoningEffortLevel,
  type Send,
  type TaskProject,
  type TaskScheduleCadence,
  type TaskScheduleInput,
} from "./protocol.ts";

export const MAX_ANSWER_BYTES = 32 * 1024;

export function validation(value: unknown, field: string, maxBytes: number, optional = false): string {
  if (typeof value !== "string" || Buffer.byteLength(value) > maxBytes || (!optional && !value.trim())) {
    throw new Error(`${field}无效或过长。`);
  }
  return value;
}

export function memoryIdentifier(value: unknown, field: string) {
  const id = validation(value, field, 160).trim();
  if (/[\u0000-\u001F\u007F]/.test(id)) throw new Error(`${field}无效。`);
  return id;
}

export function submissionAttachments(attachments: Send["attachments"], text: string) {
  const uploads = attachments ?? [];
  if (!Array.isArray(uploads) || uploads.length > 6 || (!text.trim() && uploads.length === 0)) {
    throw new Error("请输入消息或添加附件。最多可以一次发送 6 个附件。");
  }
  for (const upload of uploads) {
    if (typeof upload === "string") {
      validation(upload, "附件标识", 64);
    } else if (upload && typeof upload === "object" && "artifactId" in upload) {
      validation(upload.artifactId, "附件标识", 64);
    } else {
      validation(upload?.name, "文件名", 640);
      validation(upload?.mimeType, "文件类型", 128);
      if ("stagedPath" in upload && upload.stagedPath !== undefined) {
        validation(upload.stagedPath, "暂存附件路径", 4096);
      } else if ("base64" in upload && typeof upload.base64 === "string") {
        // Legacy / inline base64 payload validated in store.saveAttachments
      } else {
        throw new Error("附件数据无效。");
      }
    }
  }
  return uploads;
}

export function scheduleInput(args: Record<string, unknown>): TaskScheduleInput {
  const title = validation(args.title, "任务名称", 320).trim();
  const toolId = typeof args.toolId === "string" && args.toolId.trim() ? args.toolId.trim() : undefined;
  const toolInputJson = typeof args.toolInputJson === "string" && args.toolInputJson.trim()
    ? boundText(args.toolInputJson.trim(), 32_000)
    : undefined;
  const text = validation(args.text ?? "", "任务内容", MAX_TEXT_BYTES, Boolean(toolId)).trim();
  const timeZone = validation(args.timeZone, "时区", 100);
  const { startsAt, cadence } = args;
  if (typeof startsAt !== "number" || !Number.isSafeInteger(startsAt) || startsAt < 1 ||
      !Number.isFinite(new Date(startsAt).getTime())) throw new Error("计划时间无效。");
  if (
    cadence !== "once"
    && cadence !== "hourly"
    && cadence !== "daily"
    && cadence !== "weekdays"
    && cadence !== "weekly"
  ) throw new Error("重复频率无效。");
  try {
    new Intl.DateTimeFormat("en", { timeZone });
  } catch {
    throw new Error("计划时区无效。");
  }
  const workflowMode = args.workflowMode === undefined ? undefined
    : args.workflowMode === "single" || args.workflowMode === "team_pipeline" ? args.workflowMode
    : (() => { throw new Error("定时任务执行模式无效。"); })();
  const requireApprovalOnWrite = args.requireApprovalOnWrite === undefined ? undefined
    : typeof args.requireApprovalOnWrite === "boolean" ? args.requireApprovalOnWrite
    : (() => { throw new Error("定时任务审批选项无效。"); })();
  const onlyNotifyOnChange = args.onlyNotifyOnChange === undefined ? undefined
    : typeof args.onlyNotifyOnChange === "boolean" ? args.onlyNotifyOnChange
    : (() => { throw new Error("定时任务变化提醒选项无效。"); })();
  const toolGateMode = args.toolGateMode !== undefined ? normalizeToolGateMode(args.toolGateMode) : undefined;
  return {
    ...scheduleConfig(args),
    // In partial edits, omitted fields retain their value. Explicit empties unlink them.
    ...Object.fromEntries(["playbookId", "toolId", "toolInputJson", "notifyConnectorBindingId", "notifyExternalChatId"]
      .filter(key => args[key] === "" || args[key] === null).map(key => [key, ""])),
    ...(typeof args.orgId === "string" && args.orgId.trim() ? { orgId: args.orgId.trim() } : {}),
    ...(args.projectId === null || args.projectId === ""
      ? { projectId: null }
      : typeof args.projectId === "string" && args.projectId.trim()
        ? { projectId: args.projectId.trim() }
        : {}),
    title, text, startsAt, timeZone, cadence,
    ...(typeof args.channelId === "string" && args.channelId.trim() ? { channelId: args.channelId.trim() } : {}),
    ...(typeof args.targetAgentId === "string" && args.targetAgentId.trim() ? { targetAgentId: args.targetAgentId.trim() } : {}),
    ...(workflowMode ? { workflowMode } : {}),
    ...(requireApprovalOnWrite !== undefined ? { requireApprovalOnWrite } : {}),
    ...(typeof args.playbookId === "string" && args.playbookId.trim() ? { playbookId: args.playbookId.trim() } : {}),
    ...(toolId ? { toolId } : {}),
    ...(toolInputJson ? { toolInputJson } : {}),
    ...(toolGateMode ? { toolGateMode } : {}),
    ...(typeof args.notifyConnectorBindingId === "string" && args.notifyConnectorBindingId.trim()
      ? { notifyConnectorBindingId: args.notifyConnectorBindingId.trim() } : {}),
    ...(typeof args.notifyExternalChatId === "string" && args.notifyExternalChatId.trim()
      ? { notifyExternalChatId: args.notifyExternalChatId.trim() } : {}),
    ...(onlyNotifyOnChange !== undefined ? { onlyNotifyOnChange } : {}),
  };
}

export function watcherInput(args: Record<string, unknown>): FolderWatcherInput {
  const title = validation(args.title, "监听规则名称", 160).trim();
  const folderPath = validation(args.folderPath, "监听目录", 1024).trim();
  const rawPrompt = typeof args.promptTemplate === "string"
    ? args.promptTemplate
    : typeof args.prompt === "string" ? args.prompt : "";
  const promptTemplate = boundText(rawPrompt.trim(), MAX_TEXT_BYTES);
  const extensions = Array.isArray(args.extensions)
    ? args.extensions
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .map((item) => item.trim().toLowerCase())
        .slice(0, 24)
    : typeof args.extensions === "string"
      ? args.extensions.split(/[,，\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean).slice(0, 24)
      : [];
  const recursive = args.recursive === true;
  const globPattern = typeof args.globPattern === "string" ? args.globPattern.trim() : undefined;
  if (globPattern && globPattern.length > 240) throw new Error("文件名匹配规则不能超过 240 个字符。");
  const toolId = typeof args.toolId === "string" && args.toolId.trim() ? args.toolId.trim() : undefined;
  const toolGateMode = args.toolGateMode !== undefined ? normalizeToolGateMode(args.toolGateMode) : undefined;
  const rawRuntimeOverride = args.runtimeOverride;
  const parsedRuntimeOverride = rawRuntimeOverride === null
    ? null
    : (rawRuntimeOverride && typeof rawRuntimeOverride === "object" && !Array.isArray(rawRuntimeOverride)
      ? rawRuntimeOverride as Record<string, unknown>
      : undefined);
  return {
    // Omitted fields in partial edits keep the existing configuration. Explicit
    // empty selections must actually unlink a previous filter or destination.
    ...Object.fromEntries(["globPattern", "playbookId", "toolId", "targetAgentId", "notifyConnectorBindingId", "notifyExternalChatId"]
      .filter(key => args[key] === null || typeof args[key] === "string" && !args[key].trim()).map(key => [key, ""])),
    ...(typeof args.orgId === "string" && args.orgId.trim() ? { orgId: args.orgId.trim() } : {}),
    ...(args.projectId === null || args.projectId === ""
      ? { projectId: null }
      : typeof args.projectId === "string" && args.projectId.trim()
        ? { projectId: args.projectId.trim() }
        : {}),
    title,
    folderPath,
    ...(args.extensions !== undefined ? { extensions } : {}),
    ...(args.recursive !== undefined ? { recursive } : {}),
    ...(globPattern ? { globPattern } : {}),
    promptTemplate,
    ...(typeof args.playbookId === "string" && args.playbookId.trim() ? { playbookId: args.playbookId.trim() } : {}),
    ...(toolId ? { toolId } : {}),
    ...(toolGateMode ? { toolGateMode } : {}),
    ...(typeof args.channelId === "string" && args.channelId.trim() ? { channelId: args.channelId.trim() } : {}),
    ...(typeof args.targetAgentId === "string" && args.targetAgentId.trim() ? { targetAgentId: args.targetAgentId.trim() } : {}),
    ...(typeof args.notifyConnectorBindingId === "string" && args.notifyConnectorBindingId.trim()
      ? { notifyConnectorBindingId: args.notifyConnectorBindingId.trim() } : {}),
    ...(typeof args.notifyExternalChatId === "string" && args.notifyExternalChatId.trim()
      ? { notifyExternalChatId: args.notifyExternalChatId.trim() } : {}),
    ...(args.runtimeProviderId === null || (typeof args.runtimeProviderId === "string" && !args.runtimeProviderId.trim())
      ? { runtimeProviderId: null }
      : typeof args.runtimeProviderId === "string" && args.runtimeProviderId.trim()
        ? { runtimeProviderId: args.runtimeProviderId.trim() }
        : {}),
    ...(parsedRuntimeOverride !== undefined ? { runtimeOverride: parsedRuntimeOverride } : {}),
  };
}

export { formatDateTokens } from "./schedule-config.ts";

export interface ProjectMatchResolution {
  confidence: "high" | "ambiguous" | "none";
  matched?: TaskProject;
  candidates: TaskProject[];
}

const ZH_WORD_SEGMENTER = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter("zh", { granularity: "word" })
  : null;

function extractProjectHintTokens(text: string | undefined): string[] {
  if (!text?.trim()) return [];
  const raw = text.toLowerCase();
  const stopWords = new Set([
    "http", "https", "true", "false", "null", "project", "default", "workspace",
    "项目", "工作", "任务", "负责", "使用", "管理", "系统", "默认", "开发", "相关", "以及", "用于", "主要",
  ]);
  const tokens = new Set<string>();
  if (ZH_WORD_SEGMENTER) {
    for (const seg of ZH_WORD_SEGMENTER.segment(raw)) {
      if (!seg.isWordLike) continue;
      const t = seg.segment.trim();
      if (/^[\u4e00-\u9fff]+$/.test(t)) {
        if (t.length >= 2 && !stopWords.has(t)) tokens.add(t);
      } else if (t.length >= 4 && !stopWords.has(t)) {
        tokens.add(t);
      }
    }
  } else {
    for (const m of raw.matchAll(/[a-z0-9][a-z0-9._-]{3,}/g)) {
      if (!stopWords.has(m[0])) tokens.add(m[0]);
    }
    for (const m of raw.matchAll(/[\u4e00-\u9fff]{2,4}/g)) {
      if (!stopWords.has(m[0])) tokens.add(m[0]);
    }
  }
  return [...tokens].slice(0, 32);
}

/**
 * 3-tier confidence project matcher used when `projectId === "auto"`:
 * - `high`: clear single winner (exact name / path / slug or dominant semantic overlap) -> silent bind.
 * - `ambiguous`: 2+ plausible projects with close scores -> ask Boss via lightweight Decision Card.
 * - `none`: unrelated personal/general chore -> unassigned independent Matter.
 */
export function resolveTaskProjectCandidates(
  projects: readonly TaskProject[],
  title: string,
  text: string,
  recentProjectId?: string,
): ProjectMatchResolution {
  const active = projects.filter((p) => !p.archived);
  if (active.length === 0) return { confidence: "none", candidates: [] };
  const haystack = `${title}\n${text}`.toLowerCase();
  const scored: Array<{ project: TaskProject; score: number; explicitHit: boolean }> = [];

  for (const project of active) {
    let score = 0;
    let explicitHit = false;
    const cleanName = project.name.trim().toLowerCase();
    if (cleanName.length >= 2 && haystack.includes(cleanName)) {
      score += 12 + Math.min(cleanName.length, 16);
      explicitHit = true;
    }
    const cleanSlug = project.slug?.trim().toLowerCase();
    if (cleanSlug && cleanSlug.length >= 3 && haystack.includes(cleanSlug)) {
      score += 10;
      explicitHit = true;
    }
    if (project.defaultCwd) {
      const normPath = project.defaultCwd.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
      if (normPath.length >= 4 && haystack.includes(normPath)) {
        score += 14;
        explicitHit = true;
      } else {
        const base = normPath.split("/").filter(Boolean).pop();
        if (base && base.length >= 3 && haystack.includes(base)) {
          score += 8;
          explicitHit = true;
        }
      }
    }
    const hintTokens = extractProjectHintTokens(`${project.description ?? ""} ${project.instructions ?? ""}`);
    let tokenHits = 0;
    for (const token of hintTokens) {
      if (haystack.includes(token)) {
        tokenHits += 1;
        if (tokenHits >= 4) break;
      }
    }
    if (tokenHits > 0) {
      score += Math.min(tokenHits * 3, 9);
    }
    if (recentProjectId && project.id === recentProjectId && score > 0) {
      score += 4;
    }
    if (score > 0) {
      scored.push({ project, score, explicitHit });
    }
  }

  if (scored.length === 0) {
    return { confidence: "none", candidates: [] };
  }
  scored.sort((a, b) => b.score - a.score);
  const top = scored[0]!;
  const second = scored[1];
  const topCandidates = scored.slice(0, 3).map((s) => s.project);

  if (second && second.score >= 6 && top.score - second.score <= 5) {
    return {
      confidence: "ambiguous",
      candidates: topCandidates,
    };
  }
  if (top.explicitHit || top.score >= 9) {
    return {
      confidence: "high",
      matched: top.project,
      candidates: topCandidates,
    };
  }
  if (scored.length >= 2 && top.score >= 6) {
    return {
      confidence: "ambiguous",
      candidates: topCandidates,
    };
  }
  return { confidence: "none", candidates: topCandidates };
}

export function matchTaskProjectLocally(
  projects: readonly TaskProject[],
  title: string,
  text: string,
): TaskProject | undefined {
  return resolveTaskProjectCandidates(projects, title, text).matched;
}

export function interpolateAutomationTemplate(template: string, vars: Record<string, string>): { text: string; usedKeys: Set<string> } {
  const usedKeys = new Set<string>();
  const lowerMap = new Map<string, string>();
  for (const [k, v] of Object.entries(vars)) lowerMap.set(k.toLowerCase(), v);
  const text = template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (match, rawKey: string) => {
    const key = rawKey.toLowerCase();
    if (!lowerMap.has(key)) return match;
    usedKeys.add(key);
    return lowerMap.get(key) ?? "";
  });
  return { text, usedKeys };
}

export function formatMicroToolOutputText(output: unknown): string {
  if (output === null || output === undefined) return "";
  if (typeof output === "string") return output.trim();
  if (typeof output === "object" && !Array.isArray(output)) {
    const rec = output as Record<string, unknown>;
    if (typeof rec.summary === "string" && rec.summary.trim()) return rec.summary.trim();
    if (typeof rec.text === "string" && rec.text.trim()) return rec.text.trim();
    if (typeof rec.result === "string" && rec.result.trim()) return rec.result.trim();
  }
  try {
    return JSON.stringify(output, null, 2);
  } catch {
    return String(output);
  }
}

export function escapeHtmlText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function inferWatchFileMime(fileName: string): string {
  const ext = extname(fileName).toLowerCase();
  const map: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".pdf": "application/pdf",
    ".md": "text/markdown",
    ".txt": "text/plain",
    ".csv": "text/csv",
    ".json": "application/json",
    ".xml": "application/xml",
    ".html": "text/html",
    ".log": "text/plain",
    ".doc": "application/msword",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xls": "application/vnd.ms-excel",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  };
  return map[ext] ?? "application/octet-stream";
}

export const EXECUTION_SAFETY_MODES = new Set<ExecutionSafetyMode>([
  "readonly",
  "workspace_write",
  "approve_high_risk",
  "auto_approve",
  "full_auto",
]);

export function parseOptionalSafetyMode(raw: unknown): ExecutionSafetyMode | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw === "string" && EXECUTION_SAFETY_MODES.has(raw as ExecutionSafetyMode)) {
    return raw as ExecutionSafetyMode;
  }
  throw new Error("审批方式参数无效。");
}

export function parseOptionalReasoningEffort(raw: unknown): ReasoningEffortLevel | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw === "string") {
    const clean = raw.trim().toLowerCase();
    if (!clean || clean === "auto" || clean === "default") return undefined;
  }
  const normalized = normalizeReasoningEffort(raw);
  if (normalized) return normalized;
  throw new Error("推理强度参数无效。");
}

export const MATTER_DELIVERY_MODES = new Set<MatterInstructionDeliveryMode>([
  "auto",
  "steer",
  "interrupt",
  "queue",
]);

export function parseOptionalDeliveryMode(raw: unknown): MatterInstructionDeliveryMode | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw === "string" && MATTER_DELIVERY_MODES.has(raw as MatterInstructionDeliveryMode)) {
    return raw as MatterInstructionDeliveryMode;
  }
  throw new Error("消息投递方式参数无效。");
}

