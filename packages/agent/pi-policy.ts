import { classifyTaskComplexity } from "./auto-router.ts";
import type { RuntimeLaunchRequest } from "./runtime-adapter.ts";

export function piBudget(req: Pick<RuntimeLaunchRequest, "prompt"|"quickMode"|"attachments">) {
  // Tiers cap runaway loops, never preallocate requests. Keep simple questions
  // on a single pass without a preliminary planner or summarisation request.
  if (req.quickMode) return { model: 1, tools: 0, thinking: false, output: 1024 };
  const classified = classifyTaskComplexity({
    prompt: req.prompt,
    attachmentCount: req.attachments.length,
    quickMode: req.quickMode,
  });
  if (classified.isComplex) return { model: 64, tools: 128, thinking: true, output: 8192 };
  if (classified.isCoding) return { model: 48, tools: 96, thinking: false, output: 8192 };
  return classified.isOfficeOrWeb
    ? { model: 15, tools: 26, thinking: false, output: 6144 }
    : { model: 10, tools: 16, thinking: false, output: 4096 };
}
