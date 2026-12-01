import { invoke } from "@tauri-apps/api/core";
import type { DesktopContext } from "../extensions/api";
import type { OpenView } from "../extensions/raycast/types";
import type { PackageViewTarget } from "../extensions/commands";
import type { JsonValue } from "../../packages/sdk/index.js";

export type ContextSnapshot = Omit<DesktopContext, "selectedImage" | "selectedFiles"> & {
  contextId: string;
  selectedImage?: { id: string; name: string; type: string };
  selectedFiles?: { id: string; name: string; type?: string }[];
};

export type ContextHandoffTarget =
  | { kind: "registered"; command: PackageViewTarget; state?: JsonValue }
  | { kind: "raycast"; view: OpenView }
  | { kind: "agent"; agentId?: string; channelId?: string; promptText?: string; sendImmediately?: boolean };

export interface ContextHandoff {
  target: ContextHandoffTarget;
  snapshot: ContextSnapshot;
}

export async function readContextSelection({ contextId: _, selectedImage, ...context }: ContextSnapshot, includeImage: boolean): Promise<DesktopContext> {
  if (!includeImage || !selectedImage) return context;
  const bytes = await invoke<ArrayBuffer>("context_image", { id: selectedImage.id }).catch(() => null);
  if (!(bytes instanceof ArrayBuffer) || !bytes.byteLength) return context;
  const { name, type } = selectedImage;
  return { ...context, selectedImage: new File([bytes], name, { type }) };
}
