import { invoke, isTauri } from "@tauri-apps/api/core";
import { loadRegisteredExtensions, openExtensionWithInput, type RegisteredExtension } from "../extensions/registry";
import { readAgentArtifactBytes } from "../panels/agent-image";
import type { AgentArtifactFile } from "../panels/AgentArtifactPreview";

export interface ArtifactExtensionHandoff {
  extensionId: string;
  label: string;
  mode: "image" | "text";
}

let cachedExtensions: RegisteredExtension[] | null = null;
let inflightLoad: Promise<RegisteredExtension[]> | null = null;
let cachedAt = 0;
const CACHE_TTL_MS = 20_000;

export function invalidateInstalledExtensionsCache() {
  cachedExtensions = null;
  cachedAt = 0;
}

export async function getInstalledExtensionsCached(force = false): Promise<RegisteredExtension[]> {
  if (!isTauri()) return [];
  const now = Date.now();
  if (!force && cachedExtensions && now - cachedAt < CACHE_TTL_MS) {
    return cachedExtensions;
  }
  if (!inflightLoad) {
    inflightLoad = loadRegisteredExtensions()
      .then((list) => {
        cachedExtensions = list;
        cachedAt = Date.now();
        return list;
      })
      .catch(() => cachedExtensions ?? [])
      .finally(() => {
        inflightLoad = null;
      });
  }
  return inflightLoad;
}

export function findArtifactExtensionHandoff(
  artifact: AgentArtifactFile,
  extensions: readonly RegisteredExtension[],
): ArtifactExtensionHandoff | null {
  if (!extensions.length) return null;
  const byId = new Set(extensions.map((e) => e.manifest.id));
  const name = artifact.name.toLowerCase();
  const mime = (artifact.mimeType || "").toLowerCase();

  if (
    (mime.startsWith("image/") || /\.(png|jpe?g|webp|gif|bmp)$/i.test(name))
    && byId.has("keyline.image-studio")
  ) {
    return { extensionId: "keyline.image-studio", label: "图片工作台", mode: "image" };
  }
  if (
    (mime === "application/json" || name.endsWith(".json"))
    && byId.has("keyline.json-viewer")
  ) {
    return { extensionId: "keyline.json-viewer", label: "JSON 查看器", mode: "text" };
  }
  if (
    (mime.startsWith("text/") || /\.(md|txt|ts|tsx|js|jsx|py|rs|go|java|swift|css|html|yaml|yml|toml|sql|diff|patch|csv|xml)$/i.test(name))
    && byId.has("keyline.diff")
  ) {
    return { extensionId: "keyline.diff", label: "文件对比", mode: "text" };
  }
  return null;
}

export async function openArtifactInExtension(
  artifact: AgentArtifactFile,
  handoff: ArtifactExtensionHandoff,
): Promise<void> {
  const extensions = await getInstalledExtensionsCached();
  const ext = extensions.find((item) => item.manifest.id === handoff.extensionId);
  if (!ext) {
    throw new Error(`扩展「${handoff.label}」未启用。`);
  }
  const bytes = await readAgentArtifactBytes(artifact);
  const sliced = handoff.mode === "image"
    ? bytes.slice(0, 12 * 1024 * 1024)
    : bytes.slice(0, 512 * 1024);
  const input = handoff.mode === "image"
    ? {
        query: "",
        image: new File([sliced], artifact.name, { type: artifact.mimeType || "image/png" }),
      }
    : {
        query: new TextDecoder("utf-8", { fatal: false }).decode(sliced).slice(0, 120_000),
      };
  const launch = await openExtensionWithInput(ext, input).pinnedLaunch();
  await invoke("open_pinned_extension", { launch });
}

export async function openRegisteredExtensionById(
  extensionId: string,
  query = "",
): Promise<void> {
  const extensions = await getInstalledExtensionsCached();
  const ext = extensions.find((item) => item.manifest.id === extensionId);
  if (!ext) {
    throw new Error("未找到对应的已启用扩展。");
  }
  const launch = await openExtensionWithInput(ext, { query }).pinnedLaunch();
  await invoke("open_pinned_extension", { launch });
}
