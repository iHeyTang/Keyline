type ShortcutEvent = Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "repeat" | "isComposing" | "defaultPrevented">;

export function matchesPanelShortcut(shortcut: string | undefined, event: ShortcutEvent, isMac: boolean) {
  if (!shortcut || event.defaultPrevented || event.repeat || event.isComposing) return false;
  const parts = shortcut.toLowerCase().split("+").map(s => s.trim());
  const key = parts.pop();
  if (!key || key !== event.key.toLowerCase()) return false;
  // An extension cannot capture unmodified typing in the task composer.
  const mods = new Set(parts.map(part => part === "mod" ? (isMac ? "cmd" : "ctrl") : part));
  if (!mods.has("cmd") && !mods.has("ctrl")) return false;
  if ([...mods].some(part => !["cmd", "ctrl", "alt", "shift"].includes(part))) return false;
  return event.metaKey === mods.has("cmd") && event.ctrlKey === mods.has("ctrl")
    && event.altKey === mods.has("alt") && event.shiftKey === mods.has("shift");
}
