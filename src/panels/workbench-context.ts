import { createContext, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { BrowserTabSnapshot } from "../../packages/agent/protocol.ts";
import { formatWorkbenchReference, workbenchLabel } from "../../packages/agent/workbench-reference.ts";
import { createBrowserReference } from "../shared/browser-reference";
import { parseToolTaskReference } from "../shared/tool-task-reference";
import { captureToolViewContext, cleanToolViewContext, type ToolContextCapture } from "../shared/tool-view-context";

/** Describes exactly one visible panel. No contents are read when it opens. */
export interface WorkbenchSource {
  key: string;
  kind: string;
  label: string;
  locator?: string;
  toolId?: string;
  browserTab?: Pick<BrowserTabSnapshot, "tabId" | "url">;
  capture?: ToolContextCapture;
}

export const MainWorkbenchSource = createContext<WorkbenchSource | null>(null);

export function toolSource(toolId: string, label: string, key: string,
  capture: RefObject<ToolContextCapture | null>): WorkbenchSource {
  return {
    kind: "tools", label, key, toolId, locator: "toolId: " + toolId,
    capture: async () => await capture.current?.() ?? {},
  };
}

// Publish a stable descriptor to the composer even when a sidebar extension
// rebuilds its render functions. Sample only its currently mounted preview.
export function usePublishSidebarSource(
  root: RefObject<HTMLElement | null>,
  source: WorkbenchSource | null,
  publish?: (source: WorkbenchSource | null) => void,
) {
  const current = useRef(source);
  current.current = source;
  const key = source && JSON.stringify([source.kind, source.key, source.label, source.locator]);
  useLayoutEffect(() => {
    const active = current.current;
    if (!publish || !active) return;
    publish({
      ...active,
      capture: async () => {
        const latest = current.current;
        if (!latest || latest.key !== active.key || latest.kind !== active.kind) return {};
        if (latest.capture) return latest.capture();
        const pane = root.current;
        const preview = pane?.querySelector(".pp-ws-split-preview, .pp-ws-inline-preview") ?? pane;
        return captureToolViewContext(preview);
      },
    });
    return () => publish(null);
  }, [key, publish, root]);
}

export async function referenceForSend(source: WorkbenchSource, orgId: string, scopeId: string, text: string) {
  const label = workbenchLabel(source.label);
  if (!label || !scopeId || !orgId) return text;
  // An explicit quote contains the selected data already. Never widen a
  // deliberately limited browser selection into access to its whole page.
  if (source.toolId && parseToolTaskReference(text) === source.toolId) return text;
  let id: string;
  if (source.browserTab) {
    if (text.includes("bref_")) return text;
    id = (await createBrowserReference(source.browserTab, scopeId, { ambient: true })).id;
  } else {
    const { selection, visibleText } = cleanToolViewContext(await source.capture?.());
    const view = [source.locator, selection && "Selection: " + selection, visibleText].filter(Boolean).join("\n");
    const result = await invoke<{ id: string }>("agent_workspace_rpc", {
      method: "workbench_reference_create",
      args: { orgId, scopeId, kind: source.kind, label, text: (view || label).slice(0, 6000) },
    });
    id = result.id;
  }
  return [text, formatWorkbenchReference(id, label)].filter(Boolean).join("\n\n");
}

// This is an ambient, one-send preference. It must not make an empty draft
// sendable or follow a saved draft to another workspace or a standalone page.
export function useWorkbenchContext(source: WorkbenchSource | null, orgId?: string | null, scopeId?: string) {
  // "Omit for this message" follows the unsent message even if the user
  // switches tabs or closes the pane before submitting.
  const [removed, setRemoved] = useState<ReadonlySet<string>>(() => new Set());
  const key = orgId && scopeId ? JSON.stringify([orgId, scopeId]) : null;
  const disabled = !!key && removed.has(key);
  const reset = () => setRemoved(prev => {
    if (!key || !prev.has(key)) return prev;
    const next = new Set(prev);
    next.delete(key);
    return next;
  });
  return {
    menu: source && key ? {
      label: workbenchLabel(source.label), kind: source.kind, disabled,
      onRemove: disabled ? reset : () => setRemoved(prev => new Set(prev).add(key)),
    } : undefined,
    async prepare(text: string) {
      if (!source || !scopeId || !orgId || disabled) return text;
      try {
        return await referenceForSend(source, orgId, scopeId, text);
      } catch {
        // An older/offline host or a page that navigated mid-send should not
        // prevent a normal message, or fall back to pasting the view inline.
        return text;
      }
    },
    reset,
  };
}
