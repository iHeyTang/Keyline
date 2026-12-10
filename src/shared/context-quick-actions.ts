import type { AgentContextResource } from "../../packages/agent/protocol.ts";

export type InlineContextActionId =
  | "translate"
  | "polish"
  | "summarize"
  | "explain_error"
  | "improve_code"
  | "draft_reply"
  | "to_task";

export interface InlineContextQuickAction {
  id: InlineContextActionId;
  label: string;
  replaceable: boolean;
  kind: "inline_ai" | "background_task";
}

const ACTION_DEFS: Record<InlineContextActionId, InlineContextQuickAction> = {
  translate: { id: "translate", label: "中英互译", replaceable: true, kind: "inline_ai" },
  polish: { id: "polish", label: "润色表达", replaceable: true, kind: "inline_ai" },
  summarize: { id: "summarize", label: "提炼要点", replaceable: false, kind: "inline_ai" },
  explain_error: { id: "explain_error", label: "解释报错", replaceable: false, kind: "inline_ai" },
  improve_code: { id: "improve_code", label: "优化代码", replaceable: true, kind: "inline_ai" },
  draft_reply: { id: "draft_reply", label: "拟定回复", replaceable: true, kind: "inline_ai" },
  to_task: { id: "to_task", label: "转后台任务", replaceable: false, kind: "background_task" },
};

const ERROR_TRACE_RE = /(?:error|exception|traceback|panic|failed|stack|TypeError|SyntaxError|ReferenceError|ERR_|exit code|报错|异常)/i;

export function selectInlineContextActions(
  resources: readonly AgentContextResource[],
  selectedText?: string | null,
): InlineContextQuickAction[] {
  const clean = selectedText?.trim() ?? "";
  if (!clean) return [];

  const hasCode = resources.includes("code");
  const hasUrl = resources.includes("url");
  const looksLikeError = ERROR_TRACE_RE.test(clean);

  if (hasCode || looksLikeError) {
    return [
      ACTION_DEFS.explain_error,
      ACTION_DEFS.improve_code,
      ACTION_DEFS.summarize,
      ACTION_DEFS.to_task,
    ];
  }

  if (hasUrl && clean.length < 240) {
    return [
      ACTION_DEFS.summarize,
      ACTION_DEFS.translate,
      ACTION_DEFS.to_task,
    ];
  }

  return [
    ACTION_DEFS.translate,
    ACTION_DEFS.polish,
    ACTION_DEFS.summarize,
    ACTION_DEFS.draft_reply,
    ACTION_DEFS.to_task,
  ];
}
