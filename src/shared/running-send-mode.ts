import type { MatterInstructionDeliveryMode } from "../../packages/agent/protocol.ts";
import { tr } from "./i18n.ts";

export type RunningSendMode = "queue" | "insert";

export const DEFAULT_RUNNING_SEND_MODE: RunningSendMode = "queue";
export const RUNNING_SEND_MODE_STORAGE_KEY = "keyline.matter.runningSendMode";
const RUNNING_SEND_MODE_EVENT = "keyline:running-send-mode-changed";

export interface RunningSendModeMeta {
  id: RunningSendMode;
  label: string;
  shortLabel: string;
  description: string;
}

export const RUNNING_SEND_MODE_META: Record<RunningSendMode, RunningSendModeMeta> = {
  queue: {
    id: "queue",
    get label() {
      return tr("排队等待", "Queue");
    },
    get shortLabel() {
      return tr("排队等待", "Queue");
    },
    get description() {
      return tr(
        "不打断当前步骤，等本轮结束后再依次执行",
        "Wait without interrupting the current step, then run in order after this turn completes",
      );
    },
  },
  insert: {
    id: "insert",
    get label() {
      return tr("立即插入", "Insert Now");
    },
    get shortLabel() {
      return tr("立即插入", "Insert");
    },
    get description() {
      return tr(
        "优先实时插话注入当前轮次；不支持实时插话的引擎会自动中止当前步并无缝续接",
        "Prefer live steering into the active turn; Runtimes without live steering will abort the current step and seamlessly continue",
      );
    },
  },
};

export function parseRunningSendMode(raw: unknown): RunningSendMode {
  if (raw === "insert" || raw === "steer" || raw === "interrupt" || raw === "auto") {
    return "insert";
  }
  return "queue";
}

export function oppositeRunningSendMode(mode: RunningSendMode): RunningSendMode {
  return mode === "queue" ? "insert" : "queue";
}

export function runningSendModeToDeliveryMode(mode: RunningSendMode): MatterInstructionDeliveryMode {
  return mode === "insert" ? "auto" : "queue";
}

export function resolveComposerSubmitDeliveryMode(params: {
  hasActiveLeadTurn: boolean;
  defaultMode: RunningSendMode;
  useAlternateMode?: boolean;
}): MatterInstructionDeliveryMode {
  if (!params.hasActiveLeadTurn) return "queue";
  const effectiveMode = params.useAlternateMode
    ? oppositeRunningSendMode(params.defaultMode)
    : params.defaultMode;
  return runningSendModeToDeliveryMode(effectiveMode);
}

export function isAlternateSubmitKeyEvent(
  event: { metaKey: boolean; ctrlKey: boolean },
  isMac: boolean,
): boolean {
  return isMac ? (event.metaKey && !event.ctrlKey) : (event.ctrlKey && !event.metaKey);
}

export function formatAlternateSendShortcut(isMac: boolean): string {
  return isMac ? tr("⌘+回车", "⌘+Enter") : tr("Ctrl+回车", "Ctrl+Enter");
}

export function formatRunningSendSubmitTooltip(
  defaultMode: RunningSendMode,
  isMac: boolean,
): string {
  const defaultLabel = RUNNING_SEND_MODE_META[defaultMode].shortLabel;
  const altLabel = RUNNING_SEND_MODE_META[oppositeRunningSendMode(defaultMode)].shortLabel;
  const altKey = formatAlternateSendShortcut(isMac);
  return tr(
    "回车{defaultLabel} · {altKey}{altLabel} · Shift+回车换行",
    "Enter: {defaultLabel} · {altKey}: {altLabel} · Shift+Enter: New line",
    { defaultLabel, altKey, altLabel },
  );
}

export function formatRunningSendPlaceholder(
  defaultMode: RunningSendMode,
  isMac: boolean,
): string {
  const defaultLabel = RUNNING_SEND_MODE_META[defaultMode].shortLabel;
  const altLabel = RUNNING_SEND_MODE_META[oppositeRunningSendMode(defaultMode)].shortLabel;
  const altKey = formatAlternateSendShortcut(isMac);
  return tr(
    "任务进行中：回车{defaultLabel}，{altKey}{altLabel}…",
    "Task in progress: Enter to {defaultAction}, {altKey} to {altAction}…",
    {
      defaultLabel,
      altLabel,
      defaultAction: defaultLabel.toLowerCase(),
      altAction: altLabel.toLowerCase(),
      altKey,
    },
  );
}

export function readRunningSendMode(
  storage?: Pick<Storage, "getItem"> | null,
): RunningSendMode {
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    const raw = store?.getItem(RUNNING_SEND_MODE_STORAGE_KEY);
    if (raw == null || raw === "") return DEFAULT_RUNNING_SEND_MODE;
    return parseRunningSendMode(raw);
  } catch {
    return DEFAULT_RUNNING_SEND_MODE;
  }
}

export function writeRunningSendMode(
  mode: RunningSendMode,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  const normalized = parseRunningSendMode(mode);
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    store?.setItem(RUNNING_SEND_MODE_STORAGE_KEY, normalized);
  } catch {
    // Ignore storage quota/access failures
  }
}

const listeners = new Set<() => void>();
let cachedMode: RunningSendMode | null = null;
let windowListenersAttached = false;

function notifyListeners() {
  for (const listener of listeners) {
    listener();
  }
}

function attachWindowListeners() {
  if (windowListenersAttached || typeof window === "undefined") return;
  windowListenersAttached = true;
  window.addEventListener("storage", (event) => {
    if (event.key !== RUNNING_SEND_MODE_STORAGE_KEY) return;
    cachedMode = readRunningSendMode();
    notifyListeners();
  });
  window.addEventListener(RUNNING_SEND_MODE_EVENT, () => {
    cachedMode = readRunningSendMode();
    notifyListeners();
  });
}

export function getRunningSendModeSnapshot(): RunningSendMode {
  if (cachedMode === null) {
    cachedMode = readRunningSendMode();
  }
  return cachedMode;
}

export function setRunningSendMode(nextMode: RunningSendMode): RunningSendMode {
  const normalized = parseRunningSendMode(nextMode);
  cachedMode = normalized;
  writeRunningSendMode(normalized);
  notifyListeners();
  if (typeof window !== "undefined") {
    try {
      window.dispatchEvent(new CustomEvent(RUNNING_SEND_MODE_EVENT, { detail: normalized }));
    } catch {
      // Ignore environments without CustomEvent
    }
  }
  return normalized;
}

export function subscribeRunningSendMode(listener: () => void): () => void {
  attachWindowListeners();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
