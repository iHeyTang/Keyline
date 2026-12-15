import { useCallback, useSyncExternalStore } from "react";
import {
  DEFAULT_RUNNING_SEND_MODE,
  getRunningSendModeSnapshot,
  setRunningSendMode,
  subscribeRunningSendMode,
  type RunningSendMode,
} from "./running-send-mode";

export function useRunningSendMode(): readonly [RunningSendMode, (next: RunningSendMode) => void] {
  const mode = useSyncExternalStore(
    subscribeRunningSendMode,
    getRunningSendModeSnapshot,
    () => DEFAULT_RUNNING_SEND_MODE,
  );
  const update = useCallback((next: RunningSendMode) => {
    setRunningSendMode(next);
  }, []);
  return [mode, update] as const;
}
