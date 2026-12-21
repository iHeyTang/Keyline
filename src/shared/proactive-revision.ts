import type { AgentProfile, QuickAction, TaskProject } from "../../packages/agent/protocol.ts";

export type ReuseSource = { orgId: string; agentId?: string; projectId?: string };

/** Resolve a one-time destination without rebinding a shared shortcut to a project. */
export function resolveShortcutReuse(action: QuickAction, source: ReuseSource, workspace: {
  activeOrgId?: string | null;
  agents: Pick<AgentProfile, "id" | "name" | "orgId" | "archived">[];
  projects?: Pick<TaskProject, "id" | "name" | "orgId" | "archived" | "defaultAgentId">[];
}) {
  if (workspace.activeOrgId !== source.orgId || action.kind !== "agent_prompt" ||
      (action.projectId && action.projectId !== source.projectId)) return;
  const project = workspace.projects?.find(p => p.id === source.projectId && p.orgId === source.orgId && !p.archived);
  if (source.projectId && !project) return;
  const agentId = action.agentId ?? source.agentId ?? project?.defaultAgentId;
  const agent = workspace.agents.find(a => a.id === agentId && a.orgId === source.orgId && !a.archived);
  if (!agent) return;
  return {
    playbook: { ...action, agentId: agent.id, projectId: project?.id },
    destination: { orgId: source.orgId, agent: agent.name, project: project?.name },
    trailingBody: "",
  };
}

/** Keep the original template, including its input fields, intact. */
export function addInstructions(original: string, selected: string[]) {
  const clean = (s: string) => s.trim().replace(/^[•*-]\s*/, "").replace(/[。.]$/, "").trim();
  const seen = new Set(original.split("\n").map(clean));
  const lines: string[] = [];
  for (const value of selected) {
    const key = clean(value);
    if (!key || seen.has(key)) continue;
    lines.push(value.trim());
    seen.add(key);
  }
  if (!lines.length) return original;
  const footer = /(^|\n)([ \t]*\{\{[^{}\n]+\}\}[ \t]*)\s*$/.exec(original);
  const split = footer ? footer.index : original.length;
  return [original.slice(0, split).trimEnd(), lines.join("\n"), original.slice(split).trimStart()]
    .filter(Boolean).join("\n");
}

/** Preserve unchanged context without rendering a long role description twice. */
export function changedLines(before: string, after: string) {
  const original = before.split("\n"), proposed = after.split("\n");
  let start = 0, end = 0;
  const length = Math.min(original.length, proposed.length);
  while (start < length && original[start] === proposed[start]) start++;
  while (end + start < length && original[original.length - end - 1] === proposed[proposed.length - end - 1]) end++;
  return {
    removed: original.slice(start, original.length - end).join("\n"),
    added: proposed.slice(start, proposed.length - end).join("\n"),
    unchanged: start + end,
  };
}
