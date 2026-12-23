import { tr } from "./i18n.ts";

export type QuickStartStepId =
  | "flash_launcher"
  | "screenshot_ask"
  | "context_menu"
  | "composer_syntax";

export type WorkspaceExploreStepId =
  | "partner_chat"
  | "tools_try"
  | "project_create"
  | "task_create"
  | "desktop_entry";

export type GuideModalTab = "concepts" | "quickstart" | "shortcuts";

export interface KeyComboDisplay {
  prefix?: string;
  keys: string[];
}

export interface QuickStartGuideState {
  completedIds: QuickStartStepId[];
  dismissed: boolean;
  collapsed: boolean;
}

export interface WorkspaceExploreState {
  completedIds: WorkspaceExploreStepId[];
  stripDismissed: boolean;
  tourCompleted: boolean;
}

export interface WorkspaceExploreSignals {
  hasChatTurn: boolean;
  hasToolOrPlaybook: boolean;
  hasProject: boolean;
  hasTask: boolean;
  hasDesktopEntry: boolean;
}

export const QUICK_START_STORAGE_KEY = "keyline.quickstart.guide.v1";
export const WORKSPACE_EXPLORE_STORAGE_KEY = "keyline.workspace.explore.v1";

export const QUICK_START_STEP_ORDER: readonly QuickStartStepId[] = [
  "flash_launcher",
  "screenshot_ask",
  "context_menu",
  "composer_syntax",
];

export const WORKSPACE_EXPLORE_STEP_ORDER: readonly WorkspaceExploreStepId[] = [
  "partner_chat",
  "tools_try",
  "project_create",
  "task_create",
  "desktop_entry",
];

const VALID_STEP_IDS = new Set<string>(QUICK_START_STEP_ORDER);
const VALID_EXPLORE_STEP_IDS = new Set<string>(WORKSPACE_EXPLORE_STEP_ORDER);

export function defaultQuickStartState(): QuickStartGuideState {
  return {
    completedIds: [],
    dismissed: false,
    collapsed: false,
  };
}

export function normalizeQuickStartState(raw: unknown): QuickStartGuideState {
  if (!raw || typeof raw !== "object") return defaultQuickStartState();
  const obj = raw as Record<string, unknown>;
  const seen = new Set<QuickStartStepId>();
  const completedIds: QuickStartStepId[] = [];
  if (Array.isArray(obj.completedIds)) {
    for (const item of obj.completedIds) {
      if (typeof item === "string" && VALID_STEP_IDS.has(item) && !seen.has(item as QuickStartStepId)) {
        seen.add(item as QuickStartStepId);
        completedIds.push(item as QuickStartStepId);
      }
    }
  }
  return {
    completedIds,
    dismissed: obj.dismissed === true,
    collapsed: obj.collapsed === true,
  };
}

export function loadQuickStartState(storage: Pick<Storage, "getItem"> | null | undefined): QuickStartGuideState {
  if (!storage) return defaultQuickStartState();
  try {
    const raw = storage.getItem(QUICK_START_STORAGE_KEY);
    if (!raw) return defaultQuickStartState();
    return normalizeQuickStartState(JSON.parse(raw));
  } catch {
    return defaultQuickStartState();
  }
}

export function saveQuickStartState(
  storage: Pick<Storage, "setItem"> | null | undefined,
  state: QuickStartGuideState,
): void {
  if (!storage) return;
  try {
    storage.setItem(QUICK_START_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // ignore storage quota failures
  }
}

export function markQuickStartStepDone(
  state: QuickStartGuideState,
  stepId: QuickStartStepId,
): QuickStartGuideState {
  if (state.completedIds.includes(stepId)) return state;
  return {
    ...state,
    completedIds: [...state.completedIds, stepId],
  };
}

export function toggleQuickStartStep(
  state: QuickStartGuideState,
  stepId: QuickStartStepId,
): QuickStartGuideState {
  const exists = state.completedIds.includes(stepId);
  return {
    ...state,
    completedIds: exists
      ? state.completedIds.filter((id) => id !== stepId)
      : [...state.completedIds, stepId],
  };
}

export function reopenQuickStartGuide(state: QuickStartGuideState): QuickStartGuideState {
  return {
    ...state,
    dismissed: false,
    collapsed: false,
  };
}

export function computeQuickStartProgress(state: QuickStartGuideState): {
  done: number;
  total: number;
  allDone: boolean;
  percent: number;
} {
  const total = QUICK_START_STEP_ORDER.length;
  const done = QUICK_START_STEP_ORDER.filter((id) => state.completedIds.includes(id)).length;
  return {
    done,
    total,
    allDone: done >= total,
    percent: total > 0 ? Math.round((done / total) * 100) : 100,
  };
}

export function defaultWorkspaceExploreState(): WorkspaceExploreState {
  return {
    completedIds: [],
    stripDismissed: false,
    tourCompleted: false,
  };
}

export function normalizeWorkspaceExploreState(raw: unknown): WorkspaceExploreState {
  if (!raw || typeof raw !== "object") return defaultWorkspaceExploreState();
  const obj = raw as Record<string, unknown>;
  const seen = new Set<WorkspaceExploreStepId>();
  const completedIds: WorkspaceExploreStepId[] = [];
  if (Array.isArray(obj.completedIds)) {
    for (const item of obj.completedIds) {
      if (typeof item === "string" && VALID_EXPLORE_STEP_IDS.has(item) && !seen.has(item as WorkspaceExploreStepId)) {
        seen.add(item as WorkspaceExploreStepId);
        completedIds.push(item as WorkspaceExploreStepId);
      }
    }
  }
  return {
    completedIds,
    stripDismissed: obj.stripDismissed === true,
    tourCompleted: obj.tourCompleted === true,
  };
}

export function loadWorkspaceExploreState(
  storage: Pick<Storage, "getItem"> | null | undefined,
): WorkspaceExploreState {
  if (!storage) return defaultWorkspaceExploreState();
  try {
    const raw = storage.getItem(WORKSPACE_EXPLORE_STORAGE_KEY);
    if (!raw) return defaultWorkspaceExploreState();
    return normalizeWorkspaceExploreState(JSON.parse(raw));
  } catch {
    return defaultWorkspaceExploreState();
  }
}

export function saveWorkspaceExploreState(
  storage: Pick<Storage, "setItem"> | null | undefined,
  state: WorkspaceExploreState,
): void {
  if (!storage) return;
  try {
    storage.setItem(WORKSPACE_EXPLORE_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // ignore storage quota failures
  }
}

export function markWorkspaceExploreStepDone(
  state: WorkspaceExploreState,
  stepId: WorkspaceExploreStepId,
): WorkspaceExploreState {
  if (state.completedIds.includes(stepId)) return state;
  return {
    ...state,
    completedIds: [...state.completedIds, stepId],
  };
}

export function dismissWorkspaceExploreStrip(
  state: WorkspaceExploreState,
): WorkspaceExploreState {
  if (state.stripDismissed) return state;
  return { ...state, stripDismissed: true };
}

export function reopenWorkspaceExploreStrip(
  state: WorkspaceExploreState,
): WorkspaceExploreState {
  if (!state.stripDismissed) return state;
  return { ...state, stripDismissed: false };
}

export function markWorkspaceTourCompleted(
  state: WorkspaceExploreState,
): WorkspaceExploreState {
  if (state.tourCompleted) return state;
  return { ...state, tourCompleted: true };
}

export function resolveWorkspaceExploreProgress(
  state: WorkspaceExploreState,
  signals: WorkspaceExploreSignals,
): {
  completedIds: WorkspaceExploreStepId[];
  done: number;
  total: number;
  allDone: boolean;
  percent: number;
} {
  const doneSet = new Set<WorkspaceExploreStepId>(state.completedIds);
  if (signals.hasChatTurn) doneSet.add("partner_chat");
  if (signals.hasToolOrPlaybook) doneSet.add("tools_try");
  if (signals.hasProject) doneSet.add("project_create");
  if (signals.hasTask) doneSet.add("task_create");
  if (signals.hasDesktopEntry) doneSet.add("desktop_entry");
  const completedIds = WORKSPACE_EXPLORE_STEP_ORDER.filter((id) => doneSet.has(id));
  const total = WORKSPACE_EXPLORE_STEP_ORDER.length;
  const done = completedIds.length;
  return {
    completedIds,
    done,
    total,
    allDone: done >= total,
    percent: total > 0 ? Math.round((done / total) * 100) : 100,
  };
}

const KEY_DISPLAY_LABELS: Record<string, string> = {
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  Backquote: "`",
  Backslash: "\\",
  BracketLeft: "[",
  BracketRight: "]",
  Comma: ",",
  Equal: "=",
  Minus: "-",
  Period: ".",
  Quote: "'",
  Semicolon: ";",
  Slash: "/",
};

export function formatAcceleratorTokens(accelerator: string, isMac: boolean): string[] {
  return accelerator
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((piece) => {
      if (piece === "Super") return isMac ? "⌘" : "Win";
      if (piece === "Alt") return isMac ? "⌥" : "Alt";
      if (piece === "Ctrl") return isMac ? "⌃" : "Ctrl";
      if (piece === "Shift") return isMac ? "⇧" : "Shift";
      if (piece === "Space") return tr("空格", "Space");
      return KEY_DISPLAY_LABELS[piece] ?? piece.replace(/^(?:Key([A-Z])|Digit([0-9]))$/, "$1$2");
    });
}

export function formatLauncherBindingTokens(
  binding: { kind: "doubleCommand" } | { kind: "chord"; accelerator: string } | null | undefined,
  isMac: boolean,
): string[] {
  if (!binding) {
    return isMac ? [tr("双击 ⌘", "Double-tap ⌘")] : ["Ctrl", "Shift", tr("空格", "Space")];
  }
  if (binding.kind === "doubleCommand") {
    return [tr("双击 ⌘", "Double-tap ⌘")];
  }
  return formatAcceleratorTokens(binding.accelerator, isMac);
}

export function toLauncherKeyCombo(
  binding: { kind: "doubleCommand" } | { kind: "chord"; accelerator: string } | null | undefined,
  isMac: boolean,
): KeyComboDisplay {
  if (!binding) {
    return isMac
      ? { prefix: tr("双击", "Double-tap"), keys: ["⌘"] }
      : { keys: ["Ctrl", "Shift", tr("空格", "Space")] };
  }
  if (binding.kind === "doubleCommand") {
    return { prefix: tr("双击", "Double-tap"), keys: ["⌘"] };
  }
  return { keys: formatAcceleratorTokens(binding.accelerator, isMac) };
}

export function formatPttKeyLabel(keyId: string | null | undefined): string {
  switch (keyId) {
    case "right_option":
      return tr("右 ⌥ Option", "Right ⌥ Option");
    case "left_option":
      return tr("左 ⌥ Option", "Left ⌥ Option");
    case "right_command":
      return tr("右 ⌘ Command", "Right ⌘ Command");
    case "fn":
      return tr("Fn 地球键", "Fn / Globe");
    default:
      return tr("右 ⌥ Option", "Right ⌥ Option");
  }
}

export function formatPttKeyCap(keyId: string | null | undefined): string {
  switch (keyId) {
    case "right_option":
      return tr("右 ⌥", "Right ⌥");
    case "left_option":
      return tr("左 ⌥", "Left ⌥");
    case "right_command":
      return tr("右 ⌘", "Right ⌘");
    case "fn":
      return "Fn";
    default:
      return tr("右 ⌥", "Right ⌥");
  }
}
