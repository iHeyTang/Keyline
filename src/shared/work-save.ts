import type { SaveWorkEffect } from "../../packages/agent/a2ui.ts";
import { MAX_TOOL_FILES, MAX_TOOL_INPUT_BYTES } from "../../packages/agent/material-input.ts";
import type { WorkSaveInput, WorkSnapshot } from "../../packages/agent/work-history-types.ts";
import { tr } from "./i18n.ts";

/** Kept on the host side of the A2UI boundary. Never put this in initialInput. */
export interface WorkBinding {
  taskId?: string;
  updatedAt?: number;
  projectId?: string;
  materials?: {artifactId?: string; previousId?: string; batch?: string}[];
}

type Source = {name: string; mime: string; text?: string; base64?: string};
export type ResolvedWorkFile = Source & {file?: File; keys?: string[]; batch?: string; originalIndex?: number};

function invalid(): never {
  throw new Error(tr("无法核对本次材料，请重新选择。", "Could not verify these materials. Select them again."));
}

export function checkedSaveFiles(effect: SaveWorkEffect, originals: readonly Source[], drops: ReadonlyMap<string,File>) {
  if (!effect || typeof effect.title !== "string" || typeof effect.summary !== "string" || !effect.summary.trim()
    || !Array.isArray(effect.materials) || effect.materials.length > MAX_TOOL_FILES
    || (effect.data != null && (typeof effect.data !== "object" || Array.isArray(effect.data)))) invalid();
  const seen = new Set<number | string>();
  let bytes = 0;
  return effect.materials.map((m): ResolvedWorkFile => {
    if (!m || typeof m.name !== "string" || !m.name.trim()
      || (m.keys != null && (!Array.isArray(m.keys) || m.keys.some(key => typeof key !== "string")))
      || (m.batch != null && typeof m.batch !== "string")
      || (m.mime != null && typeof m.mime !== "string")
      || (m.base64 != null && typeof m.base64 !== "string")
      || (m.text != null && typeof m.text !== "string")) invalid();
    const ref = m.index ?? m.dropId;
    if (ref != null) {
      if (seen.has(ref) || m.text != null || m.base64 != null || (m.index != null && m.dropId != null)) invalid();
      seen.add(ref);
    }
    let entry: ResolvedWorkFile;
    if (m.index != null) {
      if (!Number.isSafeInteger(m.index) || !originals[m.index]) invalid();
      const { name, mime, text, base64 } = originals[m.index];
      entry = {name, mime, text, base64, originalIndex:m.index};
    } else if (m.dropId != null) {
      const file = drops.get(m.dropId);
      if (!file) invalid();
      entry = {name:file.name, mime:file.type || "application/octet-stream", file};
    } else {
      entry = {name:m.name, mime:m.mime || "text/plain", text:m.text, base64:m.base64};
    }
    if (!entry.file && (typeof entry.text === "string") === (typeof entry.base64 === "string")) invalid();
    bytes += entry.file?.size ?? (entry.base64 != null
      ? Math.floor(entry.base64.replace(/=+$/, "").length * 3 / 4)
      : new TextEncoder().encode(entry.text).length);
    if (bytes > MAX_TOOL_INPUT_BYTES) throw new Error(tr("材料合计超过 12 MiB，请分批保存。", "Save fewer than 12 MiB at once."));
    return { ...entry, keys:m.keys, batch:m.batch };
  });
}

export async function workFilePayload(files: readonly ResolvedWorkFile[], binding: WorkBinding | undefined,
  encode: (bytes: Uint8Array) => string): Promise<WorkSaveInput["materials"]> {
  return Promise.all(files.map(async entry => {
    const original = entry.originalIndex == null ? undefined : binding?.materials?.[entry.originalIndex];
    const content = original?.artifactId
      ? { artifactId: original.artifactId }
      : { base64: entry.base64 ?? encode(entry.file ? new Uint8Array(await entry.file.arrayBuffer()) : new TextEncoder().encode(entry.text)) };
    return {name:entry.name, mimeType:entry.mime || "application/octet-stream", keys: entry.keys,
      batch:entry.batch ?? original?.batch, previousId:original?.previousId, ...content};
  }));
}

/** Only a checked snapshot from the exact same tool can be re-used. */
export function previousToolInput(previous: WorkSnapshot | undefined, toolId: string) {
  if (!previous || previous.toolId !== toolId || !previous.data) return {};
  return {keylinePrevious:{summary:previous.summary, data:previous.data,
    savedAt:previous.savedAt, toolVersion:previous.toolVersion}};
}
