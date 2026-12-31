import type { MatterWorkingLedger, WorkingRoutine } from "./protocol.ts";
import { withoutWorkbenchReference } from "./workbench-reference.ts";

export interface TurnRequest {
  source: "direct" | "instruction" | "continuation" | "event";
  instruction: string;
  query: string;
  suppressExecution: boolean;
  activeRoutineId?: string;
}

// Retrieval input only. Neither a reconstructed goal nor a routine can grant authority.
export function resolveTurnRequest(input: {
  text: string; instruction?: string; followup: boolean; objective?: string;
  ledger?: MatterWorkingLedger; event?: boolean;
}): TurnRequest {
  const raw = input.instruction?.trim() || (input.followup
    ? input.text.match(/^用户针对任务「[^\n]+发来新的跟进消息或补充要求：\s*([\s\S]*?)\n+---\s*\n原始任务要求：/)?.[1]
    : input.text);
  const instruction = input.event ? "" : withoutWorkbenchReference(raw ?? "").trim();
  const ledger = input.ledger;
  const focus = ledger?.items.find(i => i.id === ledger.activeFocusItemId && !["done","deferred"].includes(i.status));
  const track = ledger?.executionTrack;
  const activeRoutineId = track?.steps.some(step => step.status === "active") ? track.routineId : undefined;
  const continuing = /^(?:继续(?:推进|处理|执行)?|接着做|再试一次|好的?|continue|resume)[。.!！\s]*$/i.test(instruction);
  const source = !instruction ? "event" : continuing ? "continuation" : input.followup ? "instruction" : "direct";
  const query = source === "event" || continuing
    ? focus?.title || ledger?.goalSummary || withoutWorkbenchReference(input.objective ?? "")
    : instruction;
  return {
    source, instruction, query: query.trim(),
    activeRoutineId: continuing || input.event ? activeRoutineId : undefined,
    suppressExecution: !query.trim() || /先不改|不要改|只读|仅分析|只[查看问]|先不实施|先出方案|仅做设计|只要方案|不动代码|结束吧|暂缓|别动|停止|撤回|read[- ]only|do not (?:edit|modify)/i.test(instruction + " " + query),
  };
}

const words = new Intl.Segmenter("zh", { granularity: "word" });
const generic = new Set("这个 那个 当前 任务 项目 进行 相关 需要 分析 处理 确认 用户 操作 查看 检查 怎么 如何 帮我 一下 继续 使用 要求 可以 结果 完成 时候 以及 问题 现在 the and for this with".split(" "));
export function retrievalTerms(text: string) {
  const terms = new Set<string>();
  for (const {segment, isWordLike} of words.segment(text.normalize("NFKC").toLowerCase())) {
    if (isWordLike && segment.length > 1 && !generic.has(segment)) terms.add(segment);
    if (terms.size >= 96) break;
  }
  return terms;
}

export function matchesRoutine(r: WorkingRoutine, request: TurnRequest): boolean {
  if (request.suppressExecution) return false;
  if (request.activeRoutineId) return request.activeRoutineId === r.id;
  if (request.source === "event") return false;
  const hay = (r.title + " " + r.triggerSummary).normalize("NFKC").toLowerCase();
  const query = request.query.normalize("NFKC").toLowerCase();
  if (r.title.length >= 3 && query.includes(r.title.toLowerCase())) return true;
  const terms = retrievalTerms(query);
  const shared = [...terms].filter(t => hay.includes(t));
  // Historical intentKinds may have been defaulted even for non-development work.
  // Require an object-specific match as well as a contextual/action match.
  return shared.length >= 2 && shared.some(t => !/^(?:开发|修复|测试|安装|执行|验证|发布|更新|统计|整理|审查|代码|功能|方案|当前|预览|改动|需求|生成|部署)$/.test(t));
}

const automaticTriggers = new Set([
  "silent_continuity_advance", "async_wakeup_triggered", "async_command_completed",
  "async_subagent_completed", "auto_resume_dependency", "auto_resume_schedule", "retry_with_runtime",
]);
export function isAutomaticTurn(trigger: unknown): boolean {
  return typeof trigger === "string" && automaticTriggers.has(trigger);
}

type Section = string | undefined | false;
export interface TaskView {
  ledger?: string;
  plan?: string;
  history?: string;
  routine?: string;
  memory?: string;
  pulse?: string;
  required: Section[];
}

// Never truncate required instructions or split structured records. Drop optional
// sections in reverse priority. The transport reserves the actual user prompt separately.
export function composeTaskView(view: TaskView, budget = 32_768) {
  const blocks = new Set<string>();
  let bytes = 0;
  const omitted: string[] = [];
  function add(value: Section, optional?: string) {
    if (!value || !value.trim() || blocks.has(value.trim())) return;
    const cost = Buffer.byteLength(value.trim()) + (blocks.size ? 2 : 0);
    if (optional && bytes + cost > budget) { omitted.push(optional); return; }
    blocks.add(value.trim());
    bytes += cost;
  }
  for (const value of view.required) add(value);
  add(view.ledger);
  add(view.plan);
  add(view.history);
  for (const name of ["routine","memory","pulse"] as const) add(view[name], name);
  return { text: [...blocks].join("\n\n"), metrics: { bytes, omitted, sections: blocks.size, requiredOverflow: bytes > budget } };
}

export interface TurnProgress {
  id: string;
  providerLabel: string;
  model?: string;
  title: string;
  answer: string;
  finishedAt: number;
}

export function progressWindow(turns: readonly TurnProgress[], existing: string, budget = 8192) {
  const selected: string[] = [];
  const seen = new Set<string>();
  for (const entry of [...turns].reverse()) {
    if (seen.has(entry.id) || existing.includes(entry.answer)) continue;
    seen.add(entry.id);
    const header = "[" + entry.providerLabel + (entry.model ? " · " + entry.model : "") + "] " + entry.title;
    const ref = "（来源任务 " + entry.id + "，全文需回查）";
    const full = header + "\n" + entry.answer;
    let block = full;
    const available = Math.min(budget - 2, 4096);
    if (Buffer.byteLength(full) > available) {
      // Keep whole paragraphs, including the final status. Avoid cutting code blocks.
      const parts = entry.answer.split(/\n\s*\n/);
      block = header + " " + ref;
      if (parts.length > 1 && !entry.answer.includes("```")) {
        const summary = parts[0] + "\n…\n" + parts.at(-1);
        if (Buffer.byteLength(block + "\n" + summary) <= available) block += "\n" + summary;
      }
    }
    if (Buffer.byteLength(block) > available) continue;
    selected.unshift(block);
    budget -= Buffer.byteLength(block) + 2;
    if (selected.length >= 8) break;
  }
  return selected;
}
