import { invoke, isTauri } from "@tauri-apps/api/core";
import { findBuiltinTool } from "../../packages/agent/builtin-tools.ts";
import type { ToolRegistryRecord } from "../../packages/agent/protocol.ts";
import { readAgentArtifactBytes } from "../panels/agent-image";
import type { AgentArtifactFile } from "../panels/AgentArtifactPreview";
import { tr } from "./i18n.ts";

export interface ArtifactToolHandoff {
  toolId: string;
  label: string;
  mode: "json" | "diff" | "qr-decode";
}

export async function openPinnedToolWindow(options: {
  toolId: string;
  title?: string;
  initialInput?: Record<string, unknown>;
  projectId?: string;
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
      ...(options.projectId ? { projectId: options.projectId } : {}),
      ...(options.alwaysOnTop !== undefined ? { alwaysOnTop: options.alwaysOnTop } : {}),
    },
  });
}

export function toolSupportsA2UIPanel(tool: Pick<ToolRegistryRecord, "id" | "sourceKind" | "hasCustomView">): boolean {
  if (tool.sourceKind === "builtin" && findBuiltinTool(tool.id)) return true;
  return Boolean(tool.hasCustomView);
}

export function findArtifactToolHandoff(
  artifact: AgentArtifactFile,
): ArtifactToolHandoff | null {
  const name = artifact.name.toLowerCase();
  const mime = (artifact.mimeType || "").toLowerCase();

  if (mime === "application/json" || name.endsWith(".json")) {
    return {
      toolId: "keyline.json-viewer",
      get label() {
        return tr("JSON 工具", "JSON Tool");
      },
      mode: "json",
    };
  }
  if (mime.startsWith("image/") || /\.(png|jpe?g|webp|gif|bmp)$/i.test(name)) {
    return {
      toolId: "keyline.qr-code",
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
    return {
      toolId: "keyline.diff",
      get label() {
        return tr("文本对比", "Text Diff");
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
      toolId: "keyline.qr-code",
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
      toolId: "keyline.json-viewer",
      initialInput: { text },
    });
    return;
  }
  await openPinnedToolWindow({
    toolId: "keyline.diff",
    initialInput: { before: text, after: "" },
  });
}
