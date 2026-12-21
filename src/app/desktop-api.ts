import { core, event, window as nativeWindow } from "@tauri-apps/api";
import { getCurrentWindow as browserWindow } from "../web/tauri-window-shim";
import type { RemoteFrame } from "../panels/remote-session";

// Resolve this once for the lifetime of a document. A detached remote frame
// must never fall through to native IPC, even while an old request finishes.
const embedded = window.parent !== window || document.documentElement.hasAttribute("data-remote-workspace");
const session = (window.frameElement as RemoteFrame | null)?.workbench;
if (embedded && !session) throw new Error("Remote workspace is not connected");

// Errors created by the parent are not instanceof Error inside the child.
export const invoke = session ? async <T>(cmd: string, args?: Record<string, unknown>) => {
  try {
    return await session.invoke<T>(cmd, args);
  } catch (error) {
    throw new Error(typeof error === "object" && error && "message" in error ? String(error.message) : String(error));
  }
} : core.invoke;
export const isTauri = session ? () => false : core.isTauri;
export const listen = session ? session.listen : event.listen;
export const emit = session ? session.emit : event.emit;
export const getCurrentWindow = session ? browserWindow : nativeWindow.getCurrentWindow;
