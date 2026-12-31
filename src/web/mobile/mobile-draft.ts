import { useEffect, useRef, useState } from "react";
import type { MobileDraft, MobileSession } from "./mobile-session.ts";

export interface DraftSlot {
  cache: MobileSession["drafts"];
  key: string;
}

const empty: MobileDraft = { text: "", attachments: [] };

function hasDraftContent(draft: MobileDraft): boolean {
  return Boolean(draft.text.trim() || draft.attachments.length > 0
    || Object.values(draft.attachmentsByDevice ?? {}).some((items) => items.length > 0));
}

// The composer can unmount while an upload or a send is pending. Each callback
// keeps its original slot, and a delayed acknowledgement cannot erase newer edits.
// Empty metadata-only selections (partner/project without text or files) stay local
// to the mounted screen and are never persisted across navigation.
export function useMobileDraft(slot: DraftSlot) {
  // A mounted editor keeps its original destination even when going offline
  // temporarily replaces the workspace bundle with an empty one.
  const [{ cache, key }] = useState(slot);
  const [localDraft, setLocalDraft] = useState<MobileDraft>(() => cache.get(key) ?? empty);
  const draft = cache.get(key) ?? localDraft;
  const draftRef = useRef<MobileDraft>(draft);
  draftRef.current = draft;

  useEffect(() => () => {
    const saved = cache.get(key);
    if (saved && !hasDraftContent(saved)) {
      cache.delete(key);
    }
  }, [cache, key]);

  const edit = (update: Partial<MobileDraft> | ((current: MobileDraft) => Partial<MobileDraft>)) => {
    const base = cache.get(key) ?? draftRef.current;
    const changes = typeof update === "function" ? update(base) : update;
    const next: MobileDraft = {
      ...base,
      ...changes,
      ...(changes.text !== undefined && !("lastPrefilledText" in changes) ? { lastPrefilledText: undefined } : {}),
    };
    draftRef.current = next;
    setLocalDraft(next);
    cache.delete(key);
    if (hasDraftContent(next)) {
      cache.set(key, next);
    }
  };
  const clearSubmitted = (remaining: MobileDraft = empty) => {
    if (cache.get(key) !== draft) return;
    cache.delete(key);
    if (hasDraftContent(remaining)) cache.set(key, remaining);
    draftRef.current = remaining;
    setLocalDraft(remaining);
  };
  const setAttachments = (update: (items: MobileDraft["attachments"]) => MobileDraft["attachments"]) => {
    edit({ attachments: update((cache.get(key) ?? draftRef.current).attachments) });
  };
  return { draft, edit, setAttachments, clearSubmitted };
}
