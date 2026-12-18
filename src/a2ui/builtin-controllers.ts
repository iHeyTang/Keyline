import type { A2UIResponse, A2UIUserAction } from "../../packages/agent/a2ui.ts";

export interface BuiltinA2UIRunOptions {
  presentation?: "panel" | "inline";
}

export interface BuiltinA2UIController {
  toolId: string;
  init(initialInput?: Record<string, unknown>, options?: BuiltinA2UIRunOptions): Promise<A2UIResponse>;
  onAction(action: A2UIUserAction, options?: BuiltinA2UIRunOptions): Promise<A2UIResponse>;
  /** Optional native Tauri event name that should trigger a live refresh. */
  refreshEvent?: string;
}

export function getBuiltinA2UIController(_toolId: string): BuiltinA2UIController | undefined {
  return undefined;
}
