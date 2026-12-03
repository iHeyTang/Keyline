import { useEffect, useEffectEvent } from "react";

export function useExtensionEscape(onEscape?: () => void) {
  const handleEscape = useEffectEvent((event: KeyboardEvent) => {
    if (!onEscape || event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (!event.repeat) onEscape();
  });

  useEffect(() => {
    // A click can leave focus on document.body, outside the extension's React tree.
    const keyDown = (event: KeyboardEvent) => handleEscape(event);
    window.addEventListener("keydown", keyDown);
    return () => window.removeEventListener("keydown", keyDown);
  }, []);
}
