import { day, opaque } from "./proactive-policy.ts";
import type { AgentStore } from "./store.ts";
import { sourceKey, triggerConfigKey, type triggerDecisions, type TriggerRule } from "./trigger-evidence.ts";
import { canSuggestGrouping, successfulGroupingRoots } from "./trigger-repeats.ts";

type Decisions = ReturnType<typeof triggerDecisions>;

const groupable = /汇总|归类|整理|分类|统计|聚类|归纳|汇编|概览|汇集|摘要|趋势|高频|\b(?:summari[sz]e|summaries|aggregate|categorize|classify|group|cluster|trends?|statistics|digest)\b/i;
const individual = /\{\{|延迟|合并处理.{0,5}(?:禁止|不行)|(?:拒绝|不可|请勿|不能|禁止|无需|不允许).{0,5}(?:合并|汇总)|到达即|实时|立即|立刻|尽快|第一时间|限时|时限|加急|答复|回复|客服|通知|派发|外发|发送|发给|回调地址|私信|建单|写入|修改|提交|执行操作|签署|转发|私密|保密|\b(?:immediately|instant|real.time|urgent|respond|reply|send|notify|notifications?|write|create|submit|escalate|sla|confidential|private|never|do not|don't)\b/i;

// A long stream is one observation. Require a second independent burst after
// at least half an hour of quiet, and never infer a pattern from one import.
function twoBursts(rows: Decisions, minutes: number) {
  const waves: Decisions[] = [];
  let group: Decisions = [];
  for (const row of rows) {
    const last = group.at(-1);
    if (last && last.at - row.at >= 30 * 60_000) {
      if (group.length >= 5) waves.push(group);
      if (waves.length === 2) break;
      group = [];
    }
    group.push(row);
  }
  if (waves.length < 2 && group.length >= 5) waves.push(group);
  if (waves.length !== 2 || waves[0][0] !== rows[0]) return;
  // This is time of dispatch, not source publication time. A single fetch
  // (or many nearly simultaneous rows) must not look like independent arrivals.
  const samples = waves.map(wave => wave.filter(row => wave[0].at - row.at < minutes * 60_000));
  if (samples.some(wave => wave.length < 5 || wave[0].at - wave.at(-1)!.at < 10_000 ||
      new Set(wave.map(d => Math.floor(d.at / 1000))).size < 3)) return;
  return samples;
}

export function batchCandidate(store: AgentStore, rule: TriggerRule, decisions: Decisions, now: number, en: boolean) {
  if (!("source" in rule) || !canSuggestGrouping(store, rule)) return;
  const { target } = rule;
  if ((target.kind !== "create_matter" && target.kind !== "wake_or_create_matter")
    || !(target.autonomyLevel === "L1_readonly" || target.safetyMode === "readonly")
    || target.skillIds?.length || !target.ownerAgentId || (target.projectId && target.projectId !== rule.projectId)
    || rule.effectPolicy.autoNotifyOnStage || rule.governor.cooldownSec) return;
  const prompt = target.promptTemplate ?? "";
  if (!groupable.test(prompt) || individual.test([rule.title, rule.description, prompt, target.titleTemplate,
    target.kind === "wake_or_create_matter" ? target.wakeInstructionTemplate : undefined].join("\n"))) return;

  const config = triggerConfigKey(rule), source = sourceKey(rule);
  const rows = decisions.filter(d => d.config === config && d.source === source && d.taskId &&
    d.at >= Math.max(rule.createdAt, now - 30 * day) && d.at <= now);
  if (rows.length < 10) return;
  const quick = twoBursts(rows, 5);
  const waves = quick ?? twoBursts(rows, 10);
  if (!waves) return;
  const samples = waves.flat();
  if (samples.some(d => !d.stableEntity || !d.object || d.count || d.outcome !== "dispatched" ||
    !d.inputs?.[0] || d.priorTaskId)) return;
  const taskIds = samples.map(d => d.taskId!);
  if (new Set(samples.map(d => d.object)).size !== samples.length || new Set(taskIds).size !== samples.length ||
      !successfulGroupingRoots(store, rule, taskIds)) return;

  // Check every link again: an ignore, newer delivery, caller override or
  // re-routing can invalidate a suggestion while its preview is open.
  for (const d of samples) {
    const entity = store.signalFlows.findEntityByLinkedTarget("matter", d.taskId!);
    if (!entity || entity.flowId !== rule.id || entity.sourceId !== rule.id ||
        (entity.status !== "active" && entity.status !== "completed") ||
        opaque(entity.entityKey) !== d.object || opaque(entity.lastFingerprint) !== d.inputs![0] ||
        individual.test(entity.title ?? "")) return;
  }

  const minutes = quick ? 5 : 10;
  const [latest, earlier] = waves.map(w => w.length);
  const basis = en
    ? `Two recent ${minutes}-minute periods created ${earlier} and ${latest} separate tasks.`
    : (latest === earlier
        ? `最近有两次在 ${minutes} 分钟内各新建了 ${latest} 个任务。`
        : `最近两次在 ${minutes} 分钟内分别新建了 ${earlier} 个和 ${latest} 个任务。`);
  const reason = basis + (en ? ` Group future records for ${minutes} minutes?` : `以后按 ${minutes} 分钟合并整理？`);
  return {type:"batch" as const, key:"batch", reason, basis, at:samples[0].at, taskIds, patch:{batchWindowSec:minutes * 60}};
}
