import type { AgentProfile } from "../../packages/agent/protocol.ts";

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
    return "说说希望后台怎么处理这个文件夹…";
  }
  if (snapshot.selectedFiles?.length) {
    return "说说希望后台怎么处理这份文件…";
  }
  if (snapshot.selectedImage) {
    return "说说希望后台怎么处理这张图片…";
  }
  return "说说希望后台怎么处理这段内容…";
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
      : `${folders[0]!.name} 等 ${folders.length} 个文件夹`;
    return { kind: "folder", label };
  }
  if (files.length > 0) {
    const total = files.length + folders.length;
    const label = total === 1
      ? files[0]!.name
      : `${files[0]!.name} 等 ${total} 项`;
    return { kind: "file", label };
  }
  if (snapshot.selectedImage) {
    return { kind: "image", label: snapshot.selectedImage.name?.trim() || "选中图片" };
  }
  const text = snapshot.selectedText?.trim() ?? "";
  if (text) {
    const firstLine = text.split(/\r?\n/).find((line) => line.trim())?.trim() ?? text;
    const label = firstLine.length > 34 ? `${firstLine.slice(0, 34)}…` : firstLine;
    return { kind: "text", label };
  }
  return null;
}

export function buildBackgroundTaskPayload(params: {
  instruction: string;
  snapshot: ContextTaskSnapshotInput;
  ownerAgentId?: string | null;
}): BackgroundTaskPayload | null {
  const instruction = params.instruction.trim();
  if (!instruction) return null;

  const { snapshot } = params;
  const selectedText = snapshot.selectedText?.trim() ?? "";
  const files = snapshot.selectedFiles ?? [];
  const folders = snapshot.selectedFolders ?? [];
  const attachments: { contextId: string; id: string }[] = [];

  // Mirror native Finder handoff: avoid attaching Finder's icon thumbnail alongside real files.
  const skipFinderIconImage = snapshot.appId === "com.apple.finder" && files.length > 0;
  if (snapshot.selectedImage && !skipFinderIconImage) {
    attachments.push({ contextId: snapshot.contextId, id: snapshot.selectedImage.id });
  }
  for (const file of files.slice(0, Math.max(0, 6 - attachments.length))) {
    attachments.push({ contextId: snapshot.contextId, id: file.id });
  }

  const firstInstructionLine = instruction.split(/\r?\n/).find((line) => line.trim())?.trim() ?? instruction;
  const title = firstInstructionLine.length > 36
    ? `${firstInstructionLine.slice(0, 36)}…`
    : firstInstructionLine;

  const sections: string[] = [instruction];
  const folderPaths = folders.map((f) => f.path).filter(Boolean);
  if (folderPaths.length > 0) {
    sections.push(`目标文件夹：\n${folderPaths.join("\n")}`);
  }
  if (selectedText) {
    sections.push(`选中内容：\n${selectedText}`);
  }
  if (snapshot.appName?.trim()) {
    sections.push(`来源应用：${snapshot.appName.trim()}`);
  }

  const cleanOwner = params.ownerAgentId?.trim() || undefined;
  return {
    contextId: snapshot.contextId,
    title,
    text: sections.join("\n\n"),
    ...(cleanOwner ? { ownerAgentId: cleanOwner } : {}),
    attachments,
  };
}
