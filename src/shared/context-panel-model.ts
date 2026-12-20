import type { AgentProfile } from "../../packages/agent/protocol.ts";
import { tr } from "./i18n.ts";

export interface ContextPartnerPartition {
  defaultAgent: AgentProfile | null;
  otherAgents: AgentProfile[];
}

export interface ContextTaskSnapshotInput {
  contextId: string;
  appId?: string;
  appName?: string;
  selectedText?: string | null;
  selectedImage?: { id: string; name?: string } | null;
  selectedFiles?: readonly { id: string; name: string }[] | null;
  selectedFolders?: readonly { id: string; name: string; path: string }[] | null;
}

export interface BackgroundTaskPayload {
  contextId: string;
  projectId?: string;
  title: string;
  text: string;
  ownerAgentId?: string;
  attachments: { contextId: string; id: string }[];
}

/**
 * Splits active workspace partners into the single default context handler
 * (from Settings → 闪派 → 默认承接伙伴) and the remaining
 * partners kept collapsed behind the inline disclosure toggle.
 */
export function partitionContextPartners(
  agents: readonly AgentProfile[],
  resolvedDefaultAgentId?: string | null,
): ContextPartnerPartition {
  const active = agents.filter((a) => !a.archived);
  if (active.length === 0) {
    return { defaultAgent: null, otherAgents: [] };
  }
  const cleanDefaultId = resolvedDefaultAgentId?.trim() || "";
  const defaultAgent = (cleanDefaultId ? active.find((a) => a.id === cleanDefaultId) : undefined)
    ?? active.find((a) => a.isSecretary)
    ?? active[0]!;
  return {
    defaultAgent,
    otherAgents: active.filter((a) => a.id !== defaultAgent.id),
  };
}

/**
 * Clicking a partner row ("交给 幕僚长") without an explicit partner prompt
 * template should open chat with the selected context staged in the composer
 * instead of immediately firing an empty attachment message.
 */
export function shouldAutoSendPartnerHandoff(
  agent: Pick<AgentProfile, "contextRules">,
  draftOnly = false,
): boolean {
  if (draftOnly) return false;
  return Boolean(agent.contextRules?.promptTemplate?.trim());
}

export function getBackgroundTaskPlaceholder(snapshot: Pick<
  ContextTaskSnapshotInput,
  "selectedFolders" | "selectedFiles" | "selectedImage"
>): string {
  if (snapshot.selectedFolders?.length) {
    return tr("说说希望后台怎么处理这个文件夹…", "Describe how to handle this folder in the background…");
  }
  if (snapshot.selectedFiles?.length) {
    return tr("说说希望后台怎么处理这份文件…", "Describe how to handle this file in the background…");
  }
  if (snapshot.selectedImage) {
    return tr("说说希望后台怎么处理这张图片…", "Describe how to handle this image in the background…");
  }
  return tr("说说希望后台怎么处理这段内容…", "Describe how to handle this content in the background…");
}

export function formatBackgroundTaskContextBadge(snapshot: Pick<
  ContextTaskSnapshotInput,
  "selectedFolders" | "selectedFiles" | "selectedImage" | "selectedText"
>): { kind: "folder" | "file" | "image" | "text"; label: string } | null {
  const folders = snapshot.selectedFolders ?? [];
  const files = snapshot.selectedFiles ?? [];
  if (folders.length > 0 && files.length === 0) {
    const label = folders.length === 1
      ? folders[0]!.name
      : tr("{name} 等 {count} 个文件夹", "{name} ({count} folders)", {
        name: folders[0]!.name,
        count: folders.length,
      });
    return { kind: "folder", label };
  }
  if (files.length > 0) {
    const total = files.length + folders.length;
    const label = total === 1
      ? files[0]!.name
      : tr("{name} 等 {count} 项", "{name} ({count} items)", {
        name: files[0]!.name,
        count: total,
      });
    return { kind: "file", label };
  }
  if (snapshot.selectedImage) {
    return { kind: "image", label: snapshot.selectedImage.name?.trim() || tr("选中图片", "Selected image") };
  }
  const text = snapshot.selectedText?.trim() ?? "";
  if (text) {
    const firstLine = text.split(/\r?\n/).find((line) => line.trim())?.trim() ?? text;
    const label = firstLine.length > 34 ? `${firstLine.slice(0, 34)}…` : firstLine;
    return { kind: "text", label };
  }
  return null;
}

export function backgroundTaskMaterials(snapshot: ContextTaskSnapshotInput) {
  const items: Array<{ key: string; kind: "folder" | "file" | "text" | "image"; label: string; detail: string }> = [];
  const image = snapshot.selectedImage;
  if (image && !(snapshot.appId === "com.apple.finder" && snapshot.selectedFiles?.length)) {
    const label = image.name?.trim() || tr("选中图片", "Selected image");
    items.push({ key: "image", kind: "image", label, detail: label });
  }
  for (const file of snapshot.selectedFiles ?? []) {
    items.push({ key: "file:" + file.id, kind: "file", label: file.name, detail: file.name });
  }
  for (const folder of snapshot.selectedFolders ?? []) {
    items.push({ key: "folder:" + folder.id, kind: "folder", label: folder.name, detail: folder.path });
  }
  if (snapshot.selectedText?.trim()) {
    const label = formatBackgroundTaskContextBadge({ selectedText: snapshot.selectedText })!.label;
    items.push({ key: "text", kind: "text", label, detail: snapshot.selectedText.trim() });
  }
  return items;
}

export function selectTaskMaterials(snapshot: ContextTaskSnapshotInput, excluded: readonly string[]): ContextTaskSnapshotInput {
  return {
    ...snapshot,
    selectedImage: excluded.includes("image") || (snapshot.appId === "com.apple.finder" && snapshot.selectedFiles?.length)
      ? null : snapshot.selectedImage,
    selectedFiles: snapshot.selectedFiles?.filter((f) => !excluded.includes("file:" + f.id)),
    selectedFolders: snapshot.selectedFolders?.filter((f) => !excluded.includes("folder:" + f.id)),
    selectedText: excluded.includes("text") ? null : snapshot.selectedText,
  };
}

export function backgroundTaskSelection(materials: ReturnType<typeof backgroundTaskMaterials>, excluded: readonly string[]) {
  const selected = materials.filter(m => !excluded.includes(m.key));
  const attachments = selected.filter(m => m.kind === "file" || m.kind === "image").length;
  const folders = selected.filter(m => m.kind === "folder").length;
  // Folders and selected text may be below the fold. Call them out separately from attachments.
  const summary = [
    attachments && tr("{n} 个附件", "{n} attachment(s)", { n: attachments }),
    folders && tr("{n} 个文件夹", "{n} folder(s)", { n: folders }),
    selected.some(m => m.kind === "text") && tr("文字", "Text"),
  ].filter(Boolean).join(" · ");
  return { summary, count: selected.length, overflow: Math.max(0, attachments - 6) };
}

export function buildBackgroundTaskPayload(params: {
  instruction: string;
  snapshot: ContextTaskSnapshotInput;
  ownerAgentId?: string | null;
  projectId?: string | null;
  excluded?: readonly string[];
}): BackgroundTaskPayload | null {
  const instruction = params.instruction.trim();
  if (!instruction) return null;

  const snapshot = selectTaskMaterials(params.snapshot, params.excluded ?? []);
  const selectedText = snapshot.selectedText?.trim() ?? "";
  const files = snapshot.selectedFiles ?? [];
  const folders = snapshot.selectedFolders ?? [];
  const attachments: { contextId: string; id: string }[] = [];

  if (snapshot.selectedImage) {
    attachments.push({ contextId: snapshot.contextId, id: snapshot.selectedImage.id });
  }
  if (files.length + attachments.length > 6) return null;
  for (const file of files) {
    attachments.push({ contextId: snapshot.contextId, id: file.id });
  }

  const firstInstructionLine = instruction.split(/\r?\n/).find((line) => line.trim())?.trim() ?? instruction;
  const title = firstInstructionLine.length > 36
    ? `${firstInstructionLine.slice(0, 36)}…`
    : firstInstructionLine;

  const sections: string[] = [instruction];
  const folderPaths = folders.map((f) => f.path).filter(Boolean);
  if (folderPaths.length > 0) {
    sections.push(
      folderPaths.length === 1
        ? tr("目标文件夹：\n{paths}", "Target folder:\n{paths}", { paths: folderPaths.join("\n") })
        : tr("目标文件夹：\n{paths}", "Target folders:\n{paths}", { paths: folderPaths.join("\n") }),
    );
  }
  if (selectedText) {
    sections.push(tr("选中内容：\n{text}", "Selected content:\n{text}", { text: selectedText }));
  }
  if (snapshot.appName?.trim()) {
    sections.push(tr("来源应用：{app}", "Source app: {app}", { app: snapshot.appName.trim() }));
  }

  const cleanOwner = params.ownerAgentId?.trim() || undefined;
  return {
    contextId: snapshot.contextId,
    ...(params.projectId ? { projectId: params.projectId } : {}),
    title,
    text: sections.join("\n\n"),
    ...(cleanOwner ? { ownerAgentId: cleanOwner } : {}),
    attachments,
  };
}
