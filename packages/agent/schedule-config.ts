import { normalizeReasoningEffort, SCHEDULE_SETUP_FIELDS, type TaskScheduleInput } from "./protocol.ts";
import { extractPlaybookVariables } from "./composer-commands.ts";

type ScheduleConfig = Pick<
  TaskScheduleInput,
  "setupRequired" | "variableValues" | "useSavedPrompt" | "runtimeProviderId" | "runtimeModel" | "reasoningEffort"
>;

export function scheduleConfig(raw: Record<string, unknown>): ScheduleConfig {
  const result: ScheduleConfig = {};
  if (raw.setupRequired !== undefined) {
    if (!Array.isArray(raw.setupRequired) || raw.setupRequired.some(key => !SCHEDULE_SETUP_FIELDS.includes(key))) {
      throw new Error("定时任务待配置项无效。");
    }
    result.setupRequired = [...new Set(raw.setupRequired)];
  }
  if (raw.useSavedPrompt !== undefined) {
    if (typeof raw.useSavedPrompt !== "boolean") throw new Error("定时任务指令设置无效。");
    result.useSavedPrompt = raw.useSavedPrompt;
  }
  if (raw.variableValues !== undefined) {
    const values = raw.variableValues;
    if (!values || typeof values !== "object" || Array.isArray(values)
      || Object.entries(values).some(([k, v]) => !k.trim() || k.length > 40 || typeof v !== "string")
      || JSON.stringify(values).length > 32_000) throw new Error("定时任务变量无效或过长。");
    result.variableValues = values as Record<string, string>;
  }
  if (raw.runtimeProviderId !== undefined && raw.runtimeProviderId !== null) {
    if (typeof raw.runtimeProviderId !== "string" || raw.runtimeProviderId.trim().length > 64) {
      throw new Error("定时任务执行引擎标识无效。");
    }
    const clean = raw.runtimeProviderId.trim();
    if (clean) result.runtimeProviderId = clean;
  }
  if (raw.runtimeModel !== undefined && raw.runtimeModel !== null) {
    if (typeof raw.runtimeModel !== "string" || raw.runtimeModel.trim().length > 160) {
      throw new Error("定时任务模型标识无效。");
    }
    const clean = raw.runtimeModel.trim();
    if (clean) result.runtimeModel = clean;
  }
  if (raw.reasoningEffort !== undefined && raw.reasoningEffort !== null && raw.reasoningEffort !== "") {
    const effort = normalizeReasoningEffort(raw.reasoningEffort);
    if (!effort) throw new Error("定时任务思考深度设置无效。");
    result.reasoningEffort = effort;
  }
  return result;
}

const builtin = /^(date|time|datetime|tooloutput)$/i;
export function formatDateTokens(now = new Date()): { date: string; time: string; datetime: string } {
  const pad = (n: number) => String(n).padStart(2, "0");
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  return { date, time, datetime: `${date} ${time}` };
}

/** Keep raw tool data out of task lists, and retain the instruction as it was when queued. */
export function scheduleBrief(schedule: Pick<TaskScheduleInput, "text" | "useSavedPrompt" | "variableValues">, at: number, toolLabel: string) {
  if (!schedule.useSavedPrompt) return schedule.text;
  return renderSchedulePrompt(schedule.text, schedule.variableValues ?? {}, {
    ...formatDateTokens(new Date(at)), toolOutput: toolLabel,
  }).text;
}

export function scheduleVariables(text: string): string[] {
  return extractPlaybookVariables(text).filter(key => !builtin.test(key));
}

export function scheduleVariableIssues(text: string, values: Record<string, string>, withTool: boolean) {
  const keys = scheduleVariables(text);
  const missing = keys.filter(key => !Object.hasOwn(values, key) || !values[key]?.trim());
  const needsTool = !withTool && (
    /\{\{\s*tooloutput\s*\}\}/i.test(text) ||
    keys.some(key => Object.hasOwn(values, key) && values[key].trim().toLowerCase() === "{{tooloutput}}")
  );
  return { missing, needsTool };
}

/** Only the template is expanded. A value containing template syntax remains data. */
export function renderSchedulePrompt(
  text: string, values: Record<string, string>, tokens: { date: string; time: string; datetime: string; toolOutput: string },
) {
  const runtime: Record<string, string> = { date: tokens.date, time: tokens.time, datetime: tokens.datetime, tooloutput: tokens.toolOutput };
  const usedKeys = new Set<string>();
  const rendered = text.replace(/\{\{\s*([^{}\r\n]{1,40}?)\s*\}\}/g, (match, raw: string) => {
    const key = raw.trim();
    const value = Object.hasOwn(values, key) ? values[key].trim() : "";
    const ref = builtin.test(key) ? key : value.match(/^\{\{(date|time|datetime|tooloutput)\}\}$/i)?.[1];
    if (!ref) return value || match;
    usedKeys.add(ref.toLowerCase());
    return runtime[ref.toLowerCase()]!;
  });
  return { text: rendered, usedKeys };
}

export function assertScheduleReady(s: Pick<TaskScheduleInput, "setupRequired" | "useSavedPrompt" | "text" | "variableValues" | "toolId">) {
  if (s.setupRequired?.length) throw new Error("请先打开定时任务，补齐配置并保存。");
  if (s.useSavedPrompt) {
    const { missing, needsTool } = scheduleVariableIssues(s.text, s.variableValues ?? {}, Boolean(s.toolId));
    if (missing.length) throw new Error(`请先填写定时任务变量「${missing.join("、")}」。`);
    if (needsTool) throw new Error("请先选择提供结果的小工具。");
    if (!s.toolId && !s.text.trim()) throw new Error("请填写执行要求或选择小工具。");
  }
}
