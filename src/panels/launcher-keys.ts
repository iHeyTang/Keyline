import type { KeyboardEvent } from "react";
import type { ImeCompositionGuard } from "../shared/ime-guard";

type LauncherKey = Pick<KeyboardEvent,
  "key" | "keyCode" | "defaultPrevented" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey"
  | "repeat" | "getModifierState" | "nativeEvent" | "preventDefault">;

export function shouldHandleLauncherKey(
  event: LauncherKey,
  ime: ImeCompositionGuard,
  windows: boolean,
  fromInput: boolean,
): boolean {
  if (ime.shouldIgnoreKeyDown(event)) return false;
  if (!windows) return true;

  // The handler lives on <main>. Let child controls, AltGr text input, and
  // Shift+Tab keep their native behavior even when results are highlighted.
  if (event.defaultPrevented || event.altKey || event.metaKey || event.shiftKey
    || event.getModifierState("AltGraph")) return false;
  if (event.key === "Enter") return fromInput && !event.repeat;
  if (event.ctrlKey) {
    return !event.repeat && ["1", "2", "3", "4", ",", "c"].includes(event.key.toLowerCase());
  }
  if (event.key === "Escape") return !event.repeat;
  return fromInput;
}
