import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useEffectEvent, useState, type RefObject } from "react";
import { composerDraftCache } from "./draft-cache";

function busy() {
  const el = document.activeElement;
  return document.hidden || !document.hasFocus() || !!document.querySelector('[aria-modal="true"]') ||
    (el instanceof HTMLElement && (el.isContentEditable && !!el.innerText.trim() ||
      (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) && !!el.value.trim()));
}

// A result is offered once. Clearing a draft or switching back to the window
// must not resurrect a suggestion that arrived while the user was busy.
export function useQuietSuggestion<T>(
  scope: string | undefined, delay: number, fetch: () => Promise<T | null>, draftKey?: string | null,
) {
  const [offer, setOffer] = useState<T | null>(null);
  const request = useEffectEvent(fetch);
  useEffect(() => {
    setOffer(null);
    if (!scope || !isTauri()) return;
    let generation = 0;
    let timer: number | undefined;
    const drafting = () => draftKey && composerDraftCache.hasNonEmpty(draftKey);
    const cancel = () => {
      generation++;
      clearTimeout(timer);
    };
    const load = () => {
      cancel();
      setOffer(null);
      if (busy() || drafting()) return;
      const current = generation;
      timer = window.setTimeout(() => {
        if (busy() || drafting()) return;
        void request().then(next => {
          if (current === generation && !busy() && !drafting()) setOffer(next);
        }).catch(() => { /* Optional help must not interrupt ongoing work. */ });
      }, delay);
    };
    load();
    const stop = draftKey ? composerDraftCache.subscribe(draftKey, () => {
      if (drafting()) cancel();
    }) : undefined;
    const prefs = listen("proactive-preferences-changed", load).catch(() => undefined);
    return () => {
      cancel();
      stop?.();
      void prefs.then(dispose => dispose?.());
    };
  }, [scope, delay, draftKey]);
  return [offer, setOffer] as const;
}

// Only a continuously visible suggestion in the foreground counts towards the budget.
export function useSuggestionImpression(
  slot: RefObject<HTMLElement | null>, ticket: string | undefined,
  touched: RefObject<boolean>, onSeen: () => void,
) {
  const report = useEffectEvent(onSeen);
  useEffect(() => {
    if (!slot.current || !ticket) return;
    let visible = false, timer: number | undefined;
    const update = () => {
      clearTimeout(timer);
      if (!visible || busy() || touched.current) return;
      timer = window.setTimeout(() => {
        if (touched.current || busy()) return;
        touched.current = true;
        report();
      }, 650);
    };
    const observer = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; update(); });
    observer.observe(slot.current);
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, [slot, ticket, touched]);
}
