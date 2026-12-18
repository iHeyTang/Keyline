import type { MatterDocument } from "../../packages/agent/protocol.ts";

export type SharedFileOrigin = "user" | "agent";
export type FileFilterTab = "all" | "agent" | "user" | "local";

export function resolveDocumentOrigin(doc: Pick<MatterDocument, "authorType">): SharedFileOrigin {
  return doc.authorType === "user" ? "user" : "agent";
}

export function filterSharedEntriesByOrigin<T extends { origin: SharedFileOrigin }>(
  entries: readonly T[],
  filter: FileFilterTab,
): T[] {
  if (filter === "all" || filter === "local") return [...entries];
  return entries.filter((entry) => entry.origin === filter);
}

/**
 * When opening a specific document or artifact from the chat stream, preserve the current
 * filter if it already includes the item's origin; otherwise fall back to "all" so the
 * revealed item is visible in the list.
 */
export function resolveFilterForRevealedOrigin(
  current: FileFilterTab,
  revealedOrigin: SharedFileOrigin,
): FileFilterTab {
  return current === "all" || current === revealedOrigin ? current : "all";
}

/**
 * When creating a new user-authored document, keep "user" if active, otherwise switch to "all".
 */
export function resolveFilterForDocCreate(current: FileFilterTab): FileFilterTab {
  return current === "user" ? "user" : "all";
}
