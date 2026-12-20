import type { AgentProfile, MatterSummary, QuickAction, TaskProject } from "../../packages/agent/protocol.ts";
import { tr } from "./i18n.ts";

export interface TaskDestination {
  // undefined follows the current context. An empty string explicitly clears it.
  projectId?: string;
  taskId?: string;
}

/** An explicit tab choice wins over a saved shortcut's default. */
export function launcherShortcutMode(mode: "task" | "chat" | "peek", shortcut: Pick<QuickAction, "defaultMode">, destination: TaskDestination, explicit: boolean) {
  if (explicit || mode === "peek") return mode;
  return shortcut.defaultMode === "task" || (destination.taskId && mode === "task") ? "task" : "chat";
}

export function unfilledShortcutFields(fields: readonly string[], values: Record<string, string>) {
  return fields.filter(field => !Object.hasOwn(values, field) || !values[field].trim());
}

/** An empty completion must never become a transferable answer. */
export function completedQuickPeek(result: string | undefined, previous: { status: string; output: string }) {
  const output = result?.trim() || (previous.status === "error" ? "" : previous.output.trim());
  return output
    ? { status: "done" as const, output }
    : { status: "error" as const, output: tr("未生成可用内容，请重试。", "No usable content was generated. Try again.") };
}

/** Single routing policy for selection handoffs, launcher text and shortcuts. */
export function resolveTaskDestination(params: {
  orgId?: string | null;
  projects: readonly TaskProject[];
  agents: readonly AgentProfile[];
  matters?: readonly MatterSummary[];
  selection: TaskDestination;
  matchedProjectId?: string | null;
  shortcut?: Pick<QuickAction, "projectId" | "agentId" | "isBuiltin">;
  selectedAgentId?: string;
  defaultAgentId?: string;
}) {
  const { orgId, selection, shortcut } = params;
  const projects = params.projects.filter((p) => !p.archived && p.orgId === orgId);
  const boundId = shortcut?.isBuiltin ? undefined : shortcut?.projectId;
  const projectId = selection.projectId ?? boundId ?? params.matchedProjectId ?? "";
  const project = projects.find((p) => p.id === projectId);
  const matters = (params.matters ?? []).filter(({ task, disposition, matterPhase }) =>
    Boolean(orgId) && task.orgId === orgId && (task.projectId ?? "") === projectId
    && disposition !== "closed" && matterPhase !== "cancelled" && !task.partnerCreation,
  );
  const matter = matters.find((m) => m.task.id === selection.taskId);
  const activeAgent = (id?: string) => id
    ? params.agents.find((a) => a.id === id && !a.archived && (!orgId || a.orgId === orgId))
    : undefined;
  const requestedAgentId = params.selectedAgentId ?? shortcut?.agentId ?? matter?.ownerAgentId;
  const agent = requestedAgentId
    ? activeAgent(requestedAgentId)
    : activeAgent(project?.defaultAgentId) ?? activeAgent(params.defaultAgentId);
  let error = "";
  if (boundId && boundId !== projectId) {
    const bound = projects.find((p) => p.id === boundId);
    error = bound
      ? tr("请切换到指令所属的「{name}」再派发。", "Switch to {name} to run this shortcut.", { name: bound.name })
      : tr("该指令所属的项目已不可用。", "This shortcut's project is unavailable.");
  } else if (projectId && !project) {
    error = tr("项目已不可用，请重新选择。", "Project unavailable. Choose a project again.");
  } else if (selection.taskId && !matter) {
    error = tr("原任务已不可用，请重新选择。", "Task unavailable. Choose a task again.");
  } else if (requestedAgentId && !agent) {
    error = tr("伙伴已不可用，请重新选择。", "Partner unavailable. Choose a partner again.");
  }
  return { projects, project, projectId, matters, matter, agent, error };
}

export function taskDispatchRequest(
  route: ReturnType<typeof resolveTaskDestination>,
  input: {
    orgId?: string | null;
    channelId?: string;
    title: string;
    text: string;
    attachments: readonly unknown[];
  },
) {
  if (route.error) throw new Error(route.error);
  const attachments = input.attachments.length ? { attachments: input.attachments } : {};
  if (route.matter) {
    return {
      method: "matter_instruct",
      args: {
        taskId: route.matter.task.id,
        instruction: input.text,
        deliveryMode: "queue",
        ...(route.agent && route.agent.id !== route.matter.ownerAgentId
          ? { assigneeAgentId: route.agent.id } : {}),
        ...attachments,
      },
    };
  }
  return {
    method: "matter_create",
    args: {
      requestId: crypto.randomUUID(),
      title: input.title,
      autoTitle: true,
      text: input.text,
      ...(input.orgId ? { orgId: input.orgId } : {}),
      ...(input.channelId ? { channelId: input.channelId } : {}),
      ...(route.project ? { projectId: route.project.id } : {}),
      ...(route.agent ? { ownerAgentId: route.agent.id } : {}),
      ...attachments,
    },
  };
}
