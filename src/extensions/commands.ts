import { invoke } from "@tauri-apps/api/core";
import type { ReactElement } from "react";
import type { JsonValue, ToolLayout } from "../../packages/sdk/index.js";
import type { Searchable } from "../shared/search";
import type { PinnedRegisteredLaunch } from "./pinned-extension";
import { closeExtensionSession, createExtensionSession } from "./raycast/session";
import type { CommandResult, ExtensionCommand, OpenView, ViewAction } from "./raycast/types";

interface MenuEntry extends Searchable {
  id: string;
  enterLabel: string;
  iconDataUrl?: string;
  swatch?: string;
  detail?: string;
  subtitle?: string;
}

export type Application = Searchable & { id: number; icon?: string };
type SystemCommand = MenuEntry & { kind: "app"; application: Application; run(): Promise<void> };
export type RaycastMenuCommand = MenuEntry & { kind: "extension"; command: ExtensionCommand };

export interface PackageViewTarget {
  extensionId: string;
  id: string;
  title: string;
  layout: ToolLayout;
  state?: JsonValue;
}

export type PackageViewCommand = MenuEntry & {
  kind: "registered";
  open: PackageViewTarget;
  pinnedLaunch(state?: JsonValue): Promise<PinnedRegisteredLaunch>;
  render(controls: {
    onBack(): void;
    onReady?(): void;
    onUse?(): void;
    onSaveViewState?(state: JsonValue): void;
    surface: "context" | "launcher" | "pinned" | "workspace";
    state?: JsonValue;
  }): ReactElement;
};

export type PackageCommand = PackageViewCommand | (MenuEntry & {
  kind: "registered";
  mainView: PackageViewTarget;
  run(): Promise<string | undefined>;
});

export type MenuCommand = SystemCommand | RaycastMenuCommand | PackageCommand;

export function applicationCommand(application: Application): SystemCommand {
  return {
    ...application, id: String(application.id), kind: "app", application, enterLabel: "打开",
    run: () => invoke("launch_app", { id: application.id }),
  };
}

export function requiresArguments(command: ExtensionCommand) {
  return command.arguments.some((argument) => argument.required);
}

export function raycastMenuCommand(command: ExtensionCommand, surface: "context" | "launcher"): RaycastMenuCommand {
  return {
    ...command, kind: "extension", command,
    enterLabel: surface === "launcher" && requiresArguments(command) ? "填写参数" : command.mode === "no-view" ? "运行" : "打开",
  };
}

export function menuCommandId(command: MenuCommand) {
  return `result-${command.kind}-${command.id}`;
}

export async function executeRaycastCommand(command: ExtensionCommand, options: {
  surface: "context" | "launcher" | "pinned";
  args?: Record<string, string>;
  action?: ViewAction;
  openView?: OpenView | null;
}) {
  const args = options.args ?? {};
  const existing = options.action ? options.openView?.session : undefined;
  const session = existing ?? (command.mode === "view" ? createExtensionSession() : undefined);
  try {
    const viewAction = { id: command.id, action: options.action, session };
    const result = options.surface === "context"
      ? await invoke<CommandResult>("run_context_action", viewAction)
      : await invoke<CommandResult>("run_raycast_command", { ...viewAction, arguments: args });
    if (result.view && session) return { message: result.message, view: { command, result, arguments: args, session } };
    if (session && !existing) await closeExtensionSession(session).catch(() => {});
    return { message: result.message };
  } catch (error) {
    if (session && !existing) await closeExtensionSession(session).catch(() => {});
    throw error;
  }
}
