import type { AgentContextResource, QuickAction } from "../../packages/agent/protocol.ts";

export type InlineContextActionId =
  | "translate"
  | "polish"
  | "summarize"
  | "explain_error"
  | "improve_code"
  | "draft_reply"
  | "ocr_image"
  | "translate_image"
  | "explain_image"
  | "summarize_file"
  | "to_task"
  | `playbook:${string}`
  | `microtool:${string}`;

export interface InlineContextQuickAction {
  id: InlineContextActionId;
  label: string;
  replaceable: boolean;
  kind: "inline_ai" | "playbook_ai" | "background_task";
  playbook?: QuickAction;
}

export interface InlineContextSelectionOptions {
  hasImage?: boolean;
  hasFiles?: boolean;
  playbooks?: readonly QuickAction[];
}

const ACTION_DEFS: Record<
  Exclude<InlineContextActionId, `playbook:${string}` | `microtool:${string}`>,
  InlineContextQuickAction
> = {
  translate: { id: "translate", label: "译为中文", replaceable: true, kind: "inline_ai" },
  polish: { id: "polish", label: "润色表达", replaceable: true, kind: "inline_ai" },
  summarize: { id: "summarize", label: "提炼要点", replaceable: false, kind: "inline_ai" },
  explain_error: { id: "explain_error", label: "解释报错", replaceable: false, kind: "inline_ai" },
  improve_code: { id: "improve_code", label: "优化代码", replaceable: true, kind: "inline_ai" },
  draft_reply: { id: "draft_reply", label: "拟定回复", replaceable: true, kind: "inline_ai" },
  ocr_image: { id: "ocr_image", label: "提取文字", replaceable: false, kind: "inline_ai" },
  translate_image: { id: "translate_image", label: "翻译图文", replaceable: false, kind: "inline_ai" },
  explain_image: { id: "explain_image", label: "解析图片", replaceable: false, kind: "inline_ai" },
  summarize_file: { id: "summarize_file", label: "总结文件", replaceable: false, kind: "inline_ai" },
  to_task: { id: "to_task", label: "后台任务", replaceable: false, kind: "background_task" },
};

const ERROR_TRACE_RE = /(?:error|exception|traceback|panic|failed|stack|TypeError|SyntaxError|ReferenceError|ERR_|exit code|报错|异常)/i;

export function buildContextPlaybookActions(
  playbooks: readonly QuickAction[] | undefined,
  opts: { hasText: boolean; hasImage: boolean; hasFiles: boolean },
): InlineContextQuickAction[] {
  if (!playbooks?.length) return [];
  const hasAny = opts.hasText || opts.hasImage || opts.hasFiles;
  if (!hasAny) return [];
  const out: InlineContextQuickAction[] = [];
  for (const pb of playbooks) {
    if (pb.isBuiltin || pb.kind !== "agent_prompt" || !pb.showInContext || !pb.promptTemplate?.trim()) continue;
    const accepts = pb.acceptsInput ?? "any";
    if (accepts === "text" && !opts.hasText) continue;
    if (accepts === "image" && !opts.hasImage) continue;
    if (accepts === "none") continue;
    out.push({
      id: `playbook:${pb.id}`,
      label: pb.title.trim() || pb.slashSlug || "流程",
      replaceable: opts.hasText,
      kind: "playbook_ai",
      playbook: pb,
    });
    if (out.length >= 3) break;
  }
  return out;
}

export function selectInlineContextActions(
  resources: readonly AgentContextResource[],
  selectedText?: string | null,
  options?: InlineContextSelectionOptions,
): InlineContextQuickAction[] {
  const clean = selectedText?.trim() ?? "";
  const hasText = Boolean(clean);
  const hasImage = Boolean(options?.hasImage || resources.includes("image"));
  const hasFiles = Boolean(options?.hasFiles || resources.includes("file"));

  const playbookActions = buildContextPlaybookActions(options?.playbooks, {
    hasText,
    hasImage,
    hasFiles,
  });

  if (!hasText) {
    if (hasImage && !hasFiles) {
      return [
        ACTION_DEFS.ocr_image,
        ACTION_DEFS.translate_image,
        ACTION_DEFS.explain_image,
        ...playbookActions,
        ACTION_DEFS.to_task,
      ];
    }
    if (hasFiles) {
      const hasCode = resources.includes("code");
      const base: InlineContextQuickAction[] = hasImage
        ? [ACTION_DEFS.ocr_image, ACTION_DEFS.explain_image, ACTION_DEFS.summarize_file]
        : hasCode
          ? [ACTION_DEFS.summarize_file, ACTION_DEFS.explain_error, ACTION_DEFS.improve_code]
          : [ACTION_DEFS.summarize_file, ACTION_DEFS.translate];
      return [...base, ...playbookActions, ACTION_DEFS.to_task];
    }
    return [];
  }

  const hasCode = resources.includes("code");
  const hasUrl = resources.includes("url");
  const looksLikeError = ERROR_TRACE_RE.test(clean);

  if (hasCode || looksLikeError) {
    return [
      ACTION_DEFS.explain_error,
      ACTION_DEFS.improve_code,
      ACTION_DEFS.summarize,
      ...playbookActions,
      ACTION_DEFS.to_task,
    ];
  }

  if (hasUrl && clean.length < 240) {
    return [
      ACTION_DEFS.summarize,
      ACTION_DEFS.translate,
      ...playbookActions,
      ACTION_DEFS.to_task,
    ];
  }

  return [
    ACTION_DEFS.translate,
    ACTION_DEFS.polish,
    ACTION_DEFS.summarize,
    ACTION_DEFS.draft_reply,
    ...playbookActions,
    ACTION_DEFS.to_task,
  ];
}
