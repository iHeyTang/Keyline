import type { AgentContextResource, QuickAction } from "../../packages/agent/protocol.ts";
import { matchesAppAndUrlRules } from "./capability-scope.ts";
import { tr } from "./i18n.ts";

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
  | "summarize_folder"
  | "to_task"
  | `playbook:${string}`
  | `transform:${string}`
  | `microtool:${string}`;

export interface InlineContextQuickAction {
  id: InlineContextActionId;
  label: string;
  replaceable: boolean;
  kind: "inline_ai" | "playbook_ai" | "local_transform" | "background_task";
  playbook?: QuickAction;
}

export interface InlineContextSelectionOptions {
  hasImage?: boolean;
  hasFiles?: boolean;
  hasFolders?: boolean;
  fileExtensions?: readonly string[];
  playbooks?: readonly QuickAction[];
  /** When true, treat `playbooks` as the authoritative full store list. */
  strictBuiltins?: boolean;
  /** Optional desktop-matched active project ID; its shortcuts get priority slots. */
  activeProjectId?: string | null;
  appName?: string | null;
  appId?: string | null;
  pageUrl?: string | null;
}

type BaseInlineContextActionId = Exclude<
  InlineContextActionId,
  `playbook:${string}` | `transform:${string}` | `microtool:${string}`
>;

function getActionDef(id: BaseInlineContextActionId): InlineContextQuickAction {
  switch (id) {
    case "translate":
      return { id: "translate", label: tr("译为中文", "Translate"), replaceable: true, kind: "inline_ai" };
    case "polish":
      return { id: "polish", label: tr("润色表达", "Polish Writing"), replaceable: true, kind: "inline_ai" };
    case "summarize":
      return { id: "summarize", label: tr("提炼要点", "Summarize"), replaceable: false, kind: "inline_ai" };
    case "explain_error":
      return { id: "explain_error", label: tr("解释报错", "Explain Error"), replaceable: false, kind: "inline_ai" };
    case "improve_code":
      return { id: "improve_code", label: tr("优化代码", "Improve Code"), replaceable: true, kind: "inline_ai" };
    case "draft_reply":
      return { id: "draft_reply", label: tr("拟定回复", "Draft Reply"), replaceable: true, kind: "inline_ai" };
    case "ocr_image":
      return { id: "ocr_image", label: tr("提取文字", "Extract Text"), replaceable: false, kind: "inline_ai" };
    case "translate_image":
      return { id: "translate_image", label: tr("翻译图文", "Translate Image"), replaceable: false, kind: "inline_ai" };
    case "explain_image":
      return { id: "explain_image", label: tr("解释界面", "Explain Screen"), replaceable: false, kind: "inline_ai" };
    case "summarize_file":
      return { id: "summarize_file", label: tr("总结文件", "Summarize File"), replaceable: false, kind: "inline_ai" };
    case "summarize_folder":
      return { id: "summarize_folder", label: tr("梳理目录概览", "Summarize Folder"), replaceable: false, kind: "inline_ai" };
    case "to_task":
      return { id: "to_task", label: tr("后台任务", "Background Task"), replaceable: false, kind: "background_task" };
  }
}

const ERROR_TRACE_RE = /(?:error|exception|traceback|panic|failed|stack|TypeError|SyntaxError|ReferenceError|ERR_|exit code|报错|异常)/i;

const UNIFIED_BUILTIN_KEYS = new Set<Exclude<BaseInlineContextActionId, "to_task">>([
  "translate",
  "polish",
  "summarize",
  "explain_error",
  "improve_code",
  "draft_reply",
  "ocr_image",
  "translate_image",
  "explain_image",
  "summarize_file",
  "summarize_folder",
]);

function matchesAcceptedExtensions(
  acceptExtensions: readonly string[] | undefined,
  selectedExtensions: readonly string[] | undefined,
): boolean {
  if (!acceptExtensions || acceptExtensions.length === 0) return true;
  if (!selectedExtensions || selectedExtensions.length === 0) return false;
  const allowed = new Set(
    acceptExtensions.map((ext) => {
      const clean = ext.trim().toLowerCase().replace(/^\*\./, ".");
      return clean.startsWith(".") ? clean : `.${clean}`;
    }),
  );
  return selectedExtensions.some((ext) => {
    const clean = ext.trim().toLowerCase();
    return allowed.has(clean.startsWith(".") ? clean : `.${clean}`);
  });
}

export function isQuickActionVisibleInFlash(
  qa: { showInContext?: boolean; showInLauncher?: boolean },
): boolean {
  return qa.showInContext !== false && qa.showInLauncher !== false;
}

function resolveUnifiedBaseActions(
  ids: readonly Exclude<BaseInlineContextActionId, "to_task">[],
  playbooks?: readonly QuickAction[],
  strictBuiltins?: boolean,
  fileExtensions?: readonly string[],
): InlineContextQuickAction[] {
  const hasUnifiedBuiltins = Boolean(
    strictBuiltins
    || playbooks?.some((pb) => (
      pb.isBuiltin
      && pb.kind === "agent_prompt"
      && pb.id.startsWith("qa:")
      && UNIFIED_BUILTIN_KEYS.has(pb.id.slice(3) as Exclude<BaseInlineContextActionId, "to_task">)
    )),
  );
  if (!hasUnifiedBuiltins || !playbooks) {
    return ids.map((id) => getActionDef(id));
  }
  const byActionKey = new Map<string, QuickAction>();
  for (const pb of playbooks) {
    if (pb.kind === "agent_prompt" && pb.id.startsWith("qa:")) {
      byActionKey.set(pb.id.slice(3), pb);
    }
  }
  const resolved: InlineContextQuickAction[] = [];
  for (const id of ids) {
    const stored = byActionKey.get(id);
    if (!stored) continue; // User deleted this built-in shortcut
    if (!isQuickActionVisibleInFlash(stored)) continue; // User hid this shortcut from Flash Dispatch
    if (stored.acceptsInput === "file" && !matchesAcceptedExtensions(stored.acceptExtensions, fileExtensions)) {
      continue;
    }
    const baseDef = getActionDef(id);
    resolved.push({
      ...baseDef,
      label: stored.title.trim() || baseDef.label,
      playbook: stored,
    });
  }
  return resolved;
}

function matchesLocalTransformInput(
  pb: QuickAction,
  selectedText: string,
): boolean {
  if (!pb.transform || !selectedText) return false;
  switch (pb.transform) {
    case "json_format":
    case "json_minify": {
      const trimmed = selectedText.trim();
      if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return false;
      try {
        const parsed = JSON.parse(trimmed);
        return Boolean(parsed && typeof parsed === "object");
      } catch {
        return false;
      }
    }
    case "url_decode":
      return /%[0-9a-f]{2}/i.test(selectedText);
    case "url_encode":
      return !pb.isBuiltin || /^https?:\/\/\S+$/i.test(selectedText.trim());
    case "strip_formatting":
      return !pb.isBuiltin || /\r|[\u200B-\u200D\uFEFF]|[ \t]+\n|\n{3,}/.test(selectedText);
    default:
      return false;
  }
}

export function buildContextPlaybookActions(
  playbooks: readonly QuickAction[] | undefined,
  opts: {
    hasText: boolean;
    selectedText?: string;
    hasImage: boolean;
    hasFiles: boolean;
    hasFolders?: boolean;
    fileExtensions?: readonly string[];
    activeProjectId?: string | null;
    appName?: string | null;
    appId?: string | null;
    pageUrl?: string | null;
  },
): InlineContextQuickAction[] {
  if (!playbooks?.length) return [];
  const hasAny = opts.hasText || opts.hasImage || opts.hasFiles || Boolean(opts.hasFolders);
  if (!hasAny) return [];
  const activePid = opts.activeProjectId?.trim() || "";
  const hasAppCtx = Boolean(opts.appName || opts.appId || opts.pageUrl);
  const projectMatched: InlineContextQuickAction[] = [];
  const globalMatched: InlineContextQuickAction[] = [];
  const transformMatched: InlineContextQuickAction[] = [];

  for (const pb of playbooks) {
    if (!isQuickActionVisibleInFlash(pb)) continue;
    if (hasAppCtx && !matchesAppAndUrlRules({ apps: pb.matchApps, urlPatterns: pb.matchUrlPatterns }, opts)) {
      continue;
    }

    if (pb.kind === "transform_copy" && pb.transform) {
      if (!opts.hasText || !opts.selectedText) continue;
      if (!matchesLocalTransformInput(pb, opts.selectedText)) continue;
      if (transformMatched.length < 2) {
        transformMatched.push({
          id: `transform:${pb.id}`,
          label: pb.title.trim() || tr("本地转换", "Local Transform"),
          replaceable: true,
          kind: "local_transform",
          playbook: pb,
        });
      }
      continue;
    }

    if (pb.isBuiltin || pb.kind !== "agent_prompt" || !pb.promptTemplate?.trim()) continue;
    const accepts = pb.acceptsInput ?? "any";
    if (accepts === "text" && !opts.hasText) continue;
    if (accepts === "image" && !opts.hasImage) continue;
    if (accepts === "file") {
      if (!opts.hasFiles) continue;
      if (!matchesAcceptedExtensions(pb.acceptExtensions, opts.fileExtensions)) continue;
    }
    if (accepts === "folder" && !opts.hasFolders) continue;
    if (accepts === "none") continue;
    const action: InlineContextQuickAction = {
      id: `playbook:${pb.id}`,
      label: pb.title.trim() || pb.slashSlug || tr("快捷指令", "Quick Action"),
      replaceable: opts.hasText && pb.defaultMode !== "task",
      kind: "playbook_ai",
      playbook: pb,
    };
    if (activePid && pb.projectId === activePid) {
      if (projectMatched.length < 2) projectMatched.push(action);
    } else if (!pb.projectId) {
      if (globalMatched.length < 3) globalMatched.push(action);
    }
  }
  const promptActions = projectMatched.length > 0
    ? [...projectMatched, ...globalMatched.slice(0, Math.max(1, 4 - projectMatched.length))]
    : globalMatched.slice(0, 3);
  return [...transformMatched, ...promptActions];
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
  const hasFolders = Boolean(options?.hasFolders || resources.includes("folder"));
  const fileExtensions = options?.fileExtensions;

  const playbookActions = buildContextPlaybookActions(options?.playbooks, {
    hasText,
    selectedText: selectedText ?? undefined,
    hasImage,
    hasFiles,
    hasFolders,
    fileExtensions,
    activeProjectId: options?.activeProjectId,
    appName: options?.appName,
    appId: options?.appId,
    pageUrl: options?.pageUrl,
  });

  const toTaskAction = getActionDef("to_task");

  if (!hasText) {
    if (hasImage && !hasFiles && !hasFolders) {
      return [
        ...resolveUnifiedBaseActions(["ocr_image", "translate_image", "explain_image"], options?.playbooks, options?.strictBuiltins, fileExtensions),
        ...playbookActions,
        toTaskAction,
      ];
    }
    if (hasFolders && !hasFiles && !hasImage) {
      return [
        ...resolveUnifiedBaseActions(["summarize_folder"], options?.playbooks, options?.strictBuiltins, fileExtensions),
        ...playbookActions,
        toTaskAction,
      ];
    }
    if (hasFiles || hasFolders) {
      const hasCode = resources.includes("code");
      const baseIds: Exclude<BaseInlineContextActionId, "to_task">[] = hasImage
        ? ["ocr_image", "translate_image", "explain_image", "summarize_file", ...(hasFolders ? ["summarize_folder" as const] : [])]
        : hasFolders
          ? ["summarize_folder", "summarize_file"]
          : hasCode
            ? ["summarize_file", "explain_error", "improve_code"]
            : ["summarize_file", "translate"];
      return [...resolveUnifiedBaseActions(baseIds, options?.playbooks, options?.strictBuiltins, fileExtensions), ...playbookActions, toTaskAction];
    }
    return [];
  }

  const hasCode = resources.includes("code");
  const hasUrl = resources.includes("url");
  const looksLikeError = ERROR_TRACE_RE.test(clean);

  if (hasCode || looksLikeError) {
    return [
      ...resolveUnifiedBaseActions(["explain_error", "improve_code", "summarize"], options?.playbooks, options?.strictBuiltins, fileExtensions),
      ...playbookActions,
      toTaskAction,
    ];
  }

  if (hasUrl && clean.length < 240) {
    return [
      ...resolveUnifiedBaseActions(["summarize", "translate"], options?.playbooks, options?.strictBuiltins, fileExtensions),
      ...playbookActions,
      toTaskAction,
    ];
  }

  return [
    ...resolveUnifiedBaseActions(["translate", "polish", "summarize", "draft_reply"], options?.playbooks, options?.strictBuiltins, fileExtensions),
    ...playbookActions,
    toTaskAction,
  ];
}
