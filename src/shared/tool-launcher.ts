import { toolReturnRoute } from "./tool-return.ts";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { findBuiltinTool } from "../../packages/agent/builtin-tools.ts";
import type { ToolRegistryRecord } from "../../packages/agent/protocol.ts";
import { readAgentArtifactBytes } from "../panels/agent-image";
import type { AgentArtifactFile } from "../panels/AgentArtifactPreview";
import { tr } from "./i18n.ts";
import { findToolForTrigger } from "./tool-triggers.ts";

export interface ArtifactToolHandoff {
  toolId: string;
  label: string;
  mode: "json" | "diff" | "qr-decode";
}

export async function openPinnedToolWindow(options: {
  toolId: string;
  title?: string;
  initialInput?: Record<string, unknown>;
  workBinding?: import("./work-save.ts").WorkBinding;
  returnScope?: string;
  returnOrgId?: string;
  alwaysOnTop?: boolean;
  width?: number;
  height?: number;
}): Promise<void> {
  if (!isTauri()) return;
  const builtin = findBuiltinTool(options.toolId);
  await invoke("open_pinned_tool", {
    launch: {
      toolId: options.toolId,
      title: options.title ?? builtin?.title ?? options.toolId,
      width: options.width ?? builtin?.defaultWindowSize.width ?? 880,
      height: options.height ?? builtin?.defaultWindowSize.height ?? 620,
      initialInput: options.initialInput ?? {},
      ...(options.workBinding ? { workBinding: options.workBinding } : {}),
      ...(toolReturnRoute(options.returnScope) ? { returnScope: options.returnScope } : {}),
      ...(options.returnOrgId ? { returnOrgId: options.returnOrgId } : {}),
      ...(options.alwaysOnTop !== undefined ? { alwaysOnTop: options.alwaysOnTop } : {}),
    },
  });
}

export function toolSupportsA2UIPanel(
  tool: Pick<ToolRegistryRecord, "id" | "sourceKind" | "hasCustomView" | "uiKind">,
): boolean {
  if (tool.sourceKind === "builtin" && findBuiltinTool(tool.id)) return true;
  if (tool.uiKind === "webview") return true;
  return Boolean(tool.hasCustomView);
}

export function findArtifactToolHandoff(
  artifact: AgentArtifactFile,
  installedTools?: readonly Pick<ToolRegistryRecord, "id" | "slug" | "title" | "enabled" | "triggers">[],
): ArtifactToolHandoff | null {
  const name = artifact.name.toLowerCase();
  const mime = (artifact.mimeType || "").toLowerCase();

  if (mime === "application/json" || name.endsWith(".json")) {
    const matched = findToolForTrigger(installedTools, "json");
    if (installedTools && !matched) return null;
    return {
      toolId: matched?.id ?? "tool:json-viewer",
      get label() {
        return matched?.title || tr("JSON 工具", "JSON Tool");
      },
      mode: "json",
    };
  }
  if (mime.startsWith("image/") || /\.(png|jpe?g|webp|gif|bmp)$/i.test(name)) {
    const matched = findToolForTrigger(installedTools, "qr_decode");
    if (installedTools && !matched) return null;
    return {
      toolId: matched?.id ?? "tool:qr-code",
      get label() {
        return tr("识别二维码", "Scan QR Code");
      },
      mode: "qr-decode",
    };
  }
  if (
    mime.startsWith("text/")
    || /\.(md|txt|ts|tsx|js|jsx|py|rs|go|java|swift|css|html|yaml|yml|toml|sql|diff|patch|csv|xml)$/i.test(name)
  ) {
    const matched = findToolForTrigger(installedTools, "diff");
    if (installedTools && !matched) return null;
    return {
      toolId: matched?.id ?? "tool:text-diff",
      get label() {
        return matched?.title || tr("文本对比", "Text Diff");
      },
      mode: "diff",
    };
  }
  return null;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export async function openArtifactInTool(
  artifact: AgentArtifactFile,
  handoff: ArtifactToolHandoff,
): Promise<void> {
  const bytes = await readAgentArtifactBytes(artifact);
  if (handoff.mode === "qr-decode") {
    const sliced = bytes.slice(0, 12 * 1024 * 1024);
    await openPinnedToolWindow({
      toolId: handoff.toolId,
      title: handoff.label,
      initialInput: {
        mode: "decode",
        imageBase64: bytesToBase64(sliced),
        imageMime: artifact.mimeType || "image/png",
        imageName: artifact.name,
      },
    });
    return;
  }
  const text = new TextDecoder("utf-8", { fatal: false })
    .decode(bytes.slice(0, 512 * 1024))
    .slice(0, 160_000);
  if (handoff.mode === "json") {
    await openPinnedToolWindow({
      toolId: handoff.toolId,
      title: handoff.label,
      initialInput: { text },
    });
    return;
  }
  await openPinnedToolWindow({
    toolId: handoff.toolId,
    title: handoff.label,
    initialInput: { before: text, after: "" },
  });
}
