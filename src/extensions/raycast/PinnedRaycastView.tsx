import { useRef, useState } from "react";
import { executeRaycastCommand } from "../commands";
import { ExtensionView } from "./ExtensionView";
import type { OpenView, ViewAction } from "./types";

export function PinnedRaycastView({ view: initialView, onClose }: {
  view: OpenView;
  onClose(): void;
}) {
  const [view, setView] = useState(initialView);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const running = useRef(false);

  async function run(action: ViewAction) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError("");
    try {
      const next = await executeRaycastCommand(view.command, {
        surface: "pinned", args: view.arguments, action, openView: view,
      });
      if (next.view) setView(next.view);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  return <ExtensionView
    pinned
    view={view}
    busy={busy}
    error={error}
    onBack={onClose}
    onAction={(action) => { void run(action); }}
    onCancelConfirmation={() => setView((current) => ({
      ...current, result: { ...current.result, confirmation: undefined },
    }))}
  />;
}
