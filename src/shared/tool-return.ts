import type { AgentDraftAttachment } from "../panels/agent-draft.ts";
import type { WorkspaceOpenTarget } from "../panels/workspace-window-helpers.tsx";

/** Only the host knows which composer opened the window. No draft IDs go to the tool. */
export function toolReturnRoute(scope?: string, orgId?: string): WorkspaceOpenTarget | undefined {
  const match = typeof scope === "string" && /^(task|channel):([^\s\x00-\x1f]{1,256})$/.exec(scope);
  if (!match) return;
  const destination = match[1] === "task"
    ? { section: "tasks" as const, taskId: match[2] }
    : { section: "chat" as const, channelId: match[2] };
  return { ...destination, toolReturn: true, ...(orgId ? { returnOrgId: orgId } : {}) };
}

/** Only the main tool workbench uses a channel scope for a selected partner. */
export function toolPartnerDraftRoute(scope?: string, orgId?: string, placement?: "task" | "tool"): WorkspaceOpenTarget {
  const destination = toolReturnRoute(scope, orgId);
  if (destination && (destination.taskId || placement === "tool")) return destination;
  return { toolNewTask: {}, ...(orgId ? { returnOrgId: orgId } : {}) };
}

export function validToolReturn(target: WorkspaceOpenTarget, workspace: {
  activeOrgId?: string | null;
  channels: readonly { id: string }[];
  matters?: readonly { task: { id: string } }[];
}) {
  if (!target.toolReturn || target.sendImmediately || (target.returnOrgId && target.returnOrgId !== workspace.activeOrgId)) return false;
  if (target.taskId && !target.channelId) return Boolean(workspace.matters?.some(m => m.task.id === target.taskId));
  return !target.taskId && workspace.channels.some(c => c.id === target.channelId);
}

export function incomingDraftAttachments(attachments: WorkspaceOpenTarget["attachments"]): AgentDraftAttachment[] {
  return (attachments ?? []).map(({ id, name, type = "application/octet-stream", base64, contextId, artifactId, size, workRelation }) => {
    const extra = workRelation ? {workRelation} : {};
    if (artifactId && size) return {id, name, type, artifactId, size, ...extra};
    if (base64 == null) return { id, name, type, ...(contextId ? { contextId } : {}) };
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return { id, name, type, ...extra, size: bytes.length, file: new File([bytes], name, { type }) };
  });
}

/** A live event and the startup buffer may arrive in either order. */
export function rememberToolHandoff(recent: string[], id: string): boolean {
  if (recent.includes(id)) return false;
  recent.push(id);
  if (recent.length > 32) recent.shift();
  return true;
}
