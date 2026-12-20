import { useReducer, useState } from "react";
import type { MobileDraft, MobileSession } from "./mobile-session.ts";

export interface DraftSlot {
  cache: MobileSession["drafts"];
  key: string;
}

const empty: MobileDraft = { text: "", attachments: [] };

// The composer can unmount while an upload or a send is pending. Each callback
// keeps its original slot, and a delayed acknowledgement cannot erase newer edits.
export function useMobileDraft(slot: DraftSlot) {
  // A mounted editor keeps its original destination even when going offline
  // temporarily replaces the workspace bundle with an empty one.
  const [{ cache, key }] = useState(slot);
  const [, redraw] = useReducer((revision: number) => revision + 1, 0);
  const draft = cache.get(key) ?? empty;
  const edit = (changes: Partial<MobileDraft>) => {
    const next = { ...(cache.get(key) ?? empty), ...changes };
    cache.delete(key);
    if (next.text || next.attachments.length || next.projectId !== undefined || next.ownerAgentId) {
      cache.set(key, next);
    }
    redraw();
  };
  const clearSubmitted = () => {
    if (cache.get(key) !== draft) return;
    cache.delete(key);
    redraw();
  };
  const setAttachments = (update: (items: MobileDraft["attachments"]) => MobileDraft["attachments"]) => {
    edit({ attachments: update((cache.get(key) ?? empty).attachments) });
  };
  return { draft, edit, setAttachments, clearSubmitted };
}
