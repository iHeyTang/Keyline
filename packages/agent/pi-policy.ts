import type { RuntimeLaunchRequest } from "./runtime-adapter.ts";

const COMPLEX_PATTERN = /(架构|重构|安全审计|并发|死锁|迁移|全量|跨模块|多文件|性能优化|源码分析|design doc|architect|refactor|security audit|migration|concurrency|root cause|distributed|benchmark)/i;
const CODING_PATTERN = /(代码|源码|仓库|修复|调试|实现|编写|补丁|单元测试|单测|回归测试|报错|编译|构建|类型错误|排查|bug|fix|debug|implement|patch|apply_patch|edit_file|read_file|typescript|javascript|python|rust|golang|git\s|npm\s|cargo\s|pytest|vitest|issue\b|pr\b)/i;
const SIMPLE_PATTERN = /(翻译|润色|摘要|总结|格式化|提取|分类|改写|拼写|简报|日报|巡检|提醒|summarize|translate|format|extract|classify|proofread|triage|status check|headline)/i;

function isComplexPrompt(prompt: string, attachmentCount: number): boolean {
  const clean = prompt.trim();
  let score = 0;
  if (clean.length <= 160) score -= 2;
  else if (clean.length >= 1_200) score += 3;
  else if (clean.length >= 450) score += 1;
  if (attachmentCount >= 3) score += 2;
  if (clean.includes("```")) score += 1;
  if (COMPLEX_PATTERN.test(clean)) score += 3;
  if (SIMPLE_PATTERN.test(clean)) score -= 2;
  return score >= 3;
}

export function piBudget(req: Pick<RuntimeLaunchRequest, "prompt"|"quickMode"|"attachments">) {
  // Tiers cap runaway loops, never preallocate requests. Keep simple questions
  // on a single pass without a preliminary planner or summarisation request.
  if (req.quickMode) return { model: 1, tools: 0, thinking: false, output: 1024 };
  const complex = isComplexPrompt(req.prompt, req.attachments.length)
    || /交叉验证|逐[个页项]核|多站点|逐一对比|竞品调研|深度调研|跨网页|批量整理/.test(req.prompt)
    || (/(网页|网站|浏览器|https?:)/i.test(req.prompt) && /汇报|报告|幻灯片|ppt|docx|xlsx|pdf/i.test(req.prompt));
  if (complex) return { model: 64, tools: 128, thinking: true, output: 8192 };
  const coding = CODING_PATTERN.test(req.prompt) && !SIMPLE_PATTERN.test(req.prompt);
  if (coding) return { model: 48, tools: 96, thinking: false, output: 8192 };
  const task = /文档|表格|汇总|工作簿|报告|PPT|PDF|Word|Excel|docx|xlsx|网页|浏览器|https?:/i.test(req.prompt) || req.attachments.length > 0;
  return task ? { model: 15, tools: 26, thinking: false, output: 6144 }
    : { model: 10, tools: 16, thinking: false, output: 4096 };
}
