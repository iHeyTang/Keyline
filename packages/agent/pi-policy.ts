import type { RuntimeLaunchRequest } from "./runtime-adapter.ts";
import { classifyTaskComplexity } from "./budget-router.ts";

export function piBudget(req: Pick<RuntimeLaunchRequest, "prompt"|"quickMode"|"attachments">) {
  // Tiers cap runaway loops, never preallocate requests. Keep simple questions
  // on a single pass without a preliminary planner or summarisation request.
  if (req.quickMode) return { model: 1, tools: 0, thinking: false, output: 1024 };
  const { tier } = classifyTaskComplexity(req.prompt, { attachmentCount: req.attachments.length });
  const complex = tier === "complex" || /交叉验证|逐[个页项]核|多站点|逐一对比|竞品调研|深度调研|跨网页|批量整理/.test(req.prompt)
    || (/(网页|网站|浏览器|https?:)/i.test(req.prompt) && /汇报|报告|幻灯片|ppt|docx|xlsx|pdf/i.test(req.prompt));
  if (complex) return { model: 32, tools: 52, thinking: true, output: 8192 };
  const task = /文档|表格|汇总|工作簿|报告|PPT|PDF|Word|Excel|docx|xlsx|网页|浏览器|https?:/i.test(req.prompt) || req.attachments.length > 0;
  return task ? { model: 15, tools: 26, thinking: false, output: 6144 }
    : { model: 10, tools: 16, thinking: false, output: 4096 };
}
