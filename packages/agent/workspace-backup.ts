import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentStore } from "./store.ts";
import type {
  AgentProfile,
  FolderWatcher,
  Organization,
  QuickAction,
  TaskProject,
  TaskSchedule,
  ToolRegistryRecord,
} from "./protocol.ts";
import { DEFAULT_AGENT_ID } from "./protocol.ts";
import { publishVibeMicroTool } from "./vibe-tool-builder.ts";
import { ensureToolSourcesRoot } from "./micro-tool-runner.ts";

export interface BackupMicroToolEntry {
  slug: string;
  title: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  permissions: string[];
  showInLauncher: boolean;
  code: string;
}

export interface KeylineWorkspaceBackupV1 {
  schemaVersion: 1;
  app: "keyline";
  exportedAt: number;
  redactedSecrets: true;
  organizations: Pick<Organization, "id" | "name" | "workspaceDir">[];
  projects: Pick<
    TaskProject,
    "id" | "orgId" | "name" | "description" | "icon" | "color" | "contextScopeMode" | "linkedProjectIds" | "linkedChannelIds" | "runtimeProviderId" | "instructions" | "referencePaths"
  >[];
  agents: {
    id: string;
    orgId?: string;
    name: string;
    systemPrompt: string;
    runtimeProviderId?: string;
    fallbackRuntimeProviderIds?: string[];
    runtimeModel?: string;
    defaultCwd?: string;
    workspacePolicy?: AgentProfile["workspacePolicy"];
    executionSafetyMode?: AgentProfile["executionSafetyMode"];
    skillIds?: string[];
  }[];
  playbooks: Pick<
    QuickAction,
    "id" | "title" | "description" | "kind" | "slashSlug" | "defaultMode" | "promptTemplate" | "autoSend" | "showInLauncher" | "showInContext" | "acceptsInput" | "pinned"
  >[];
  schedules: Pick<
    TaskSchedule,
    "id" | "orgId" | "projectId" | "title" | "text" | "startsAt" | "timeZone" | "cadence" | "playbookId" | "toolId" | "toolInputJson" | "toolGateMode" | "onlyNotifyOnChange" | "enabled"
    | "setupRequired" | "useSavedPrompt" | "variableValues"
  >[];
  watchers: Pick<
    FolderWatcher,
    "id" | "orgId" | "projectId" | "title" | "folderPath" | "extensions" | "recursive" | "globPattern" | "promptTemplate" | "playbookId" | "toolId" | "toolGateMode" | "enabled"
  >[];
  microTools: BackupMicroToolEntry[];
}

export interface WorkspaceBackupSummary {
  schemaVersion: number;
  exportedAt: number;
  redactedSecrets: boolean;
  counts: {
    organizations: number;
    projects: number;
    agents: number;
    playbooks: number;
    schedules: number;
    watchers: number;
    microTools: number;
  };
}

export interface WorkspaceBackupRestoreResult {
  restored: {
    organizations: number;
    projects: number;
    agents: number;
    playbooks: number;
    schedules: number;
    watchers: number;
    microTools: number;
  };
  skipped: number;
}

const SECRET_KEY_RE = /(?:key|token|secret|password|passwd|auth|cookie|credential|bearer|private)/i;

function sanitizeObjectForBackup(input: unknown): unknown {
  if (!input || typeof input !== "object") return input;
  if (Array.isArray(input)) return input.map((item) => sanitizeObjectForBackup(item));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (SECRET_KEY_RE.test(k)) continue;
    out[k] = sanitizeObjectForBackup(v);
  }
  return out;
}

function readMicroToolCode(tool: ToolRegistryRecord): string | null {
  if (tool.sourceKind !== "agent_authored" || !tool.packageDir) return null;
  for (const candidate of ["command.mjs", "index.mjs", "index.js", "tool.mjs"]) {
    const full = join(tool.packageDir, candidate);
    if (existsSync(full)) {
      try {
        return readFileSync(full, "utf8");
      } catch {
        // try next
      }
    }
  }
  return null;
}

export function exportWorkspaceBackup(store: AgentStore): {
  filename: string;
  backup: KeylineWorkspaceBackupV1;
  json: string;
  summary: WorkspaceBackupSummary;
} {
  const exportedAt = Date.now();
  const organizations = store.workspace.listOrganizations().map((o) => ({
    id: o.id,
    name: o.name,
    ...(o.workspaceDir ? { workspaceDir: o.workspaceDir } : {}),
  }));

  const seenProjectIds = new Set<string>();
  const allProjects: TaskProject[] = [];
  for (const org of organizations) {
    for (const p of store.workspace.listProjects(false, org.id)) {
      if (!seenProjectIds.has(p.id)) {
        seenProjectIds.add(p.id);
        allProjects.push(p);
      }
    }
  }
  for (const p of store.workspace.listProjects(false)) {
    if (!seenProjectIds.has(p.id)) {
      seenProjectIds.add(p.id);
      allProjects.push(p);
    }
  }
  const projects = allProjects.map((p) => ({
    id: p.id,
    orgId: p.orgId,
    ...(p.spaceKey ? { spaceKey: p.spaceKey } : {}),
    name: p.name,
    description: p.description,
    icon: p.icon,
    color: p.color,
    contextScopeMode: p.contextScopeMode,
    ...(p.linkedProjectIds?.length ? { linkedProjectIds: [...p.linkedProjectIds] } : {}),
    ...(p.linkedChannelIds?.length ? { linkedChannelIds: [...p.linkedChannelIds] } : {}),
    ...(p.runtimeProviderId ? { runtimeProviderId: p.runtimeProviderId } : {}),
    ...(p.instructions ? { instructions: p.instructions } : {}),
    ...(p.skillIds?.length ? { skillIds: [...p.skillIds] } : {}),
    ...(p.referencePaths?.length ? { referencePaths: [...p.referencePaths] } : {}),
  }));

  // Strip any secret/env keys from runtimeOverride — only carry safe non-secret model override
  const seenAgentIds = new Set<string>();
  const allAgents: AgentProfile[] = [];
  for (const org of organizations) {
    for (const a of store.workspace.listAgents(false, org.id)) {
      if (!seenAgentIds.has(a.id)) {
        seenAgentIds.add(a.id);
        allAgents.push(a);
      }
    }
  }
  for (const a of store.workspace.listAgents(false)) {
    if (!seenAgentIds.has(a.id)) {
      seenAgentIds.add(a.id);
      allAgents.push(a);
    }
  }
  const agents = allAgents.filter((a) => !a.archived).map((a) => {
    const cleanOverride = sanitizeObjectForBackup(a.runtimeOverride) as { model?: string } | undefined;
    return {
      id: a.id,
      ...(a.orgId ? { orgId: a.orgId } : {}),
      name: a.name,
      systemPrompt: a.systemPrompt,
      ...(a.runtimeProviderId ? { runtimeProviderId: a.runtimeProviderId } : {}),
      ...(typeof cleanOverride?.model === "string" && cleanOverride.model.trim() ? { runtimeModel: cleanOverride.model.trim() } : {}),
      ...(a.defaultCwd ? { defaultCwd: a.defaultCwd } : {}),
      ...(a.workspacePolicy ? { workspacePolicy: a.workspacePolicy } : {}),
      ...(a.executionSafetyMode ? { executionSafetyMode: a.executionSafetyMode } : {}),
      ...(a.skillIds?.length ? { skillIds: [...a.skillIds] } : {}),
    };
  });

  const playbooks = store.workspace.listQuickActions()
    .filter((q) => !q.isBuiltin)
    .map((q) => ({
      id: q.id,
      title: q.title,
      description: q.description,
      kind: q.kind,
      ...(q.slashSlug ? { slashSlug: q.slashSlug } : {}),
      ...(q.defaultMode ? { defaultMode: q.defaultMode } : {}),
      ...(q.promptTemplate ? { promptTemplate: q.promptTemplate } : {}),
      autoSend: q.autoSend,
      showInLauncher: q.showInLauncher,
      showInContext: q.showInContext,
      acceptsInput: q.acceptsInput,
      pinned: q.pinned,
    }));

  const schedules = store.background.schedules().map((s) => ({
    id: s.id,
    ...(s.orgId ? { orgId: s.orgId } : {}),
    ...(s.projectId ? { projectId: s.projectId } : {}),
    title: s.title,
    text: s.text,
    startsAt: s.startsAt,
    timeZone: s.timeZone,
    cadence: s.cadence,
    ...(s.playbookId ? { playbookId: s.playbookId } : {}),
    ...(s.toolId ? { toolId: s.toolId } : {}),
    ...(s.toolInputJson ? { toolInputJson: s.toolInputJson } : {}),
    ...(s.toolGateMode ? { toolGateMode: s.toolGateMode } : {}),
    ...(s.onlyNotifyOnChange ? { onlyNotifyOnChange: true } : {}),
    ...(s.setupRequired?.length ? { setupRequired: s.setupRequired } : {}),
    ...(s.useSavedPrompt ? { useSavedPrompt: true } : {}),
    ...(s.variableValues ? { variableValues: s.variableValues } : {}),
    enabled: s.enabled,
  }));

  const watchers = store.background.listWatchers().map((w) => ({
    id: w.id,
    ...(w.orgId ? { orgId: w.orgId } : {}),
    ...(w.projectId ? { projectId: w.projectId } : {}),
    title: w.title,
    folderPath: w.folderPath,
    extensions: [...w.extensions],
    ...(w.recursive ? { recursive: true } : {}),
    ...(w.globPattern ? { globPattern: w.globPattern } : {}),
    promptTemplate: w.promptTemplate,
    ...(w.playbookId ? { playbookId: w.playbookId } : {}),
    ...(w.toolId ? { toolId: w.toolId } : {}),
    ...(w.toolGateMode ? { toolGateMode: w.toolGateMode } : {}),
    enabled: w.enabled,
  }));

  const microTools: BackupMicroToolEntry[] = [];
  for (const tool of store.workspace.listTools()) {
    const code = readMicroToolCode(tool);
    if (!code) continue;
    microTools.push({
      slug: tool.slug,
      title: tool.title,
      description: tool.description,
      ...(tool.inputSchema ? { inputSchema: tool.inputSchema } : {}),
      permissions: [...tool.permissions],
      showInLauncher: tool.showInLauncher,
      code,
    });
  }

  const backup: KeylineWorkspaceBackupV1 = {
    schemaVersion: 1,
    app: "keyline",
    exportedAt,
    redactedSecrets: true,
    organizations,
    projects,
    agents,
    playbooks,
    schedules,
    watchers,
    microTools,
  };

  const d = new Date(exportedAt);
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  const filename = `keyline-backup-${stamp}.json`;
  const json = JSON.stringify(backup, null, 2);

  return {
    filename,
    backup,
    json,
    summary: summarizeBackup(backup),
  };
}

function summarizeBackup(parsed: KeylineWorkspaceBackupV1): WorkspaceBackupSummary {
  return {
    schemaVersion: parsed.schemaVersion,
    exportedAt: parsed.exportedAt,
    redactedSecrets: Boolean(parsed.redactedSecrets),
    counts: {
      organizations: parsed.organizations?.length ?? 0,
      projects: parsed.projects?.length ?? 0,
      agents: parsed.agents?.length ?? 0,
      playbooks: parsed.playbooks?.length ?? 0,
      schedules: parsed.schedules?.length ?? 0,
      watchers: parsed.watchers?.length ?? 0,
      microTools: parsed.microTools?.length ?? 0,
    },
  };
}

function parseBackupPayload(rawJson: string): KeylineWorkspaceBackupV1 {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error("备份文件不是有效的 JSON 格式。");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("备份文件结构无效。");
  }
  const obj = parsed as Partial<KeylineWorkspaceBackupV1>;
  if (obj.app !== "keyline" || obj.schemaVersion !== 1) {
    throw new Error("不支持的 Keyline 备份格式或版本。");
  }
  return obj as KeylineWorkspaceBackupV1;
}

export function inspectWorkspaceBackup(rawJson: string): WorkspaceBackupSummary {
  return summarizeBackup(parseBackupPayload(rawJson));
}

export function restoreWorkspaceBackup(
  store: AgentStore,
  rawJson: string,
  syncOptions?: { disableIncomingAutomations?: boolean },
): WorkspaceBackupRestoreResult {
  const backup = parseBackupPayload(rawJson);
  const restored = {
    organizations: 0,
    projects: 0,
    agents: 0,
    playbooks: 0,
    schedules: 0,
    watchers: 0,
    microTools: 0,
  };
  let skipped = 0;

  const existingOrgs = store.workspace.listOrganizations();
  const orgIdMap = new Map<string, string>();
  let activeOrgId = store.workspace.getActiveOrganizationId() ?? existingOrgs[0]?.id;

  // 1. Organizations (match by id or name; create missing)
  for (const org of backup.organizations ?? []) {
    const match = existingOrgs.find((o) => o.id === org.id || o.name === org.name);
    if (match) {
      orgIdMap.set(org.id, match.id);
      if (!activeOrgId) activeOrgId = match.id;
      skipped += 1;
      continue;
    }
    try {
      const created = store.workspace.upsertOrganization({
        name: org.name,
      });
      orgIdMap.set(org.id, created.id);
      if (!activeOrgId) activeOrgId = created.id;
      restored.organizations += 1;
    } catch {
      skipped += 1;
    }
  }

  const mapOrgId = (oldOrgId?: string) => (oldOrgId ? (orgIdMap.get(oldOrgId) ?? activeOrgId) : activeOrgId);

  // 2. Agents (single-partner per org: fold legacy multi-partner backups onto the org's single primary partner)
  const allTargetOrgs = store.workspace.listOrganizations();
  const existingAgents: AgentProfile[] = [];
  for (const o of allTargetOrgs) existingAgents.push(...store.workspace.listAgents(true, o.id));
  const existingProviders = store.workspace.listProviders();
  const agentIdMap = new Map<string, string>();
  const primaryByOrg = new Map<string, AgentProfile>();
  for (const a of existingAgents) {
    if (a.orgId && !primaryByOrg.has(a.orgId)) primaryByOrg.set(a.orgId, a);
  }
  for (const agent of backup.agents ?? []) {
    if (syncOptions && !agent.orgId && agent.id === DEFAULT_AGENT_ID) {
      agentIdMap.set(agent.id, DEFAULT_AGENT_ID);
      skipped += 1;
      continue;
    }
    const targetOrg = mapOrgId(agent.orgId);
    const existingPrimary = targetOrg ? primaryByOrg.get(targetOrg) : existingAgents.find((a) => a.id === agent.id);
    if (existingPrimary) {
      agentIdMap.set(agent.id, existingPrimary.id);
      // Merge any extra skills from retired specialists onto the single primary partner
      if (agent.skillIds?.length) {
        const mergedSkills = [...new Set([...(existingPrimary.skillIds ?? []), ...agent.skillIds])];
        if (mergedSkills.length > (existingPrimary.skillIds?.length ?? 0)) {
          const updatedPartner = store.workspace.upsertAgent({
            id: existingPrimary.id,
            orgId: existingPrimary.orgId,
            name: existingPrimary.name,
            systemPrompt: existingPrimary.systemPrompt,
            skillIds: mergedSkills,
          });
          if (targetOrg) primaryByOrg.set(targetOrg, updatedPartner);
        }
      }
      skipped += 1;
      continue;
    }
    try {
      const validProviderId = agent.runtimeProviderId && existingProviders.some((p) => p.id === agent.runtimeProviderId)
        ? agent.runtimeProviderId
        : undefined;
      const created = store.workspace.upsertAgent({
        ...(targetOrg ? { orgId: targetOrg } : {}),
        name: agent.name,
        systemPrompt: agent.systemPrompt,
        ...(validProviderId ? { runtimeProviderId: validProviderId } : {}),
        ...(agent.runtimeModel ? { runtimeOverride: { model: agent.runtimeModel } } : {}),
        ...(agent.defaultCwd ? { defaultCwd: agent.defaultCwd } : {}),
        ...(agent.workspacePolicy ? { workspacePolicy: agent.workspacePolicy } : {}),
        ...(agent.executionSafetyMode ? { executionSafetyMode: agent.executionSafetyMode } : {}),
        ...(agent.skillIds?.length ? { skillIds: agent.skillIds } : {}),
      });
      agentIdMap.set(agent.id, created.id);
      if (targetOrg) primaryByOrg.set(targetOrg, created);
      restored.agents += 1;
    } catch {
      skipped += 1;
    }
  }

  const mapAgentId = (oldAgentId?: string) => (oldAgentId ? agentIdMap.get(oldAgentId) : undefined);

  // 3. Projects (match by name within org; update/create)
  const existingProjects: TaskProject[] = [];
  for (const o of allTargetOrgs) existingProjects.push(...store.workspace.listProjects(true, o.id));
  const projectIdMap = new Map<string, string>();
  for (const proj of backup.projects ?? []) {
    const targetOrg = mapOrgId(proj.orgId);
    const projSpaceKey = (proj as { spaceKey?: string }).spaceKey?.trim().toLowerCase();
    const projSkillIds = (proj as { skillIds?: string[] }).skillIds;
    const match = existingProjects.find((p) =>
      (projSpaceKey && p.spaceKey?.trim().toLowerCase() === projSpaceKey)
      || p.id === proj.id
      || (p.name === proj.name && (!targetOrg || p.orgId === targetOrg)),
    );
    if (match) {
      projectIdMap.set(proj.id, match.id);
      skipped += 1;
      continue;
    }
    try {
      const created = store.workspace.upsertProject({
        ...(targetOrg ? { orgId: targetOrg } : {}),
        ...(projSpaceKey ? { spaceKey: projSpaceKey } : {}),
        name: proj.name,
        description: proj.description,
        icon: proj.icon,
        color: proj.color,
        contextScopeMode: proj.contextScopeMode,
        ...(proj.linkedProjectIds?.length ? { linkedProjectIds: proj.linkedProjectIds } : {}),
        ...(proj.linkedChannelIds?.length ? { linkedChannelIds: proj.linkedChannelIds } : {}),
        ...(proj.instructions ? { instructions: proj.instructions } : {}),
        ...(projSkillIds?.length ? { skillIds: projSkillIds } : {}),
        ...(proj.referencePaths?.length ? { referencePaths: proj.referencePaths } : {}),
      });
      projectIdMap.set(proj.id, created.id);
      restored.projects += 1;
    } catch {
      skipped += 1;
    }
  }

  // 4. Playbooks
  const existingPlaybooks = store.workspace.listQuickActions();
  const playbookIdMap = new Map<string, string>();
  for (const pb of backup.playbooks ?? []) {
    const match = existingPlaybooks.find(
      (q) => q.id === pb.id || (pb.slashSlug && q.slashSlug && q.slashSlug === pb.slashSlug),
    );
    if (match) {
      playbookIdMap.set(pb.id, match.id);
      skipped += 1;
      continue;
    }
    try {
      const created = store.workspace.upsertQuickAction({
        title: pb.title,
        description: pb.description,
        kind: pb.kind,
        slashSlug: pb.slashSlug,
        defaultMode: pb.defaultMode,
        promptTemplate: pb.promptTemplate,
        autoSend: pb.autoSend,
        showInLauncher: pb.showInLauncher,
        showInContext: pb.showInContext,
        acceptsInput: pb.acceptsInput,
        pinned: pb.pinned,
      });
      playbookIdMap.set(pb.id, created.id);
      restored.playbooks += 1;
    } catch {
      skipped += 1;
    }
  }

  // 5. Micro-tools (publish authored JS tools by slug)
  const existingTools = store.workspace.listTools();
  const rootToolsDir = join(store.dataDir, "micro-tools");
  const rootSourcesDir = ensureToolSourcesRoot(store.dataDir);
  for (const tool of backup.microTools ?? []) {
    if (existingTools.some((t) => t.slug === tool.slug)) {
      skipped += 1;
      continue;
    }
    try {
      const input = publishVibeMicroTool({
        rootToolsDir,
        rootSourcesDir,
        slug: tool.slug,
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
        permissions: tool.permissions ?? [],
        code: tool.code,
        showInLauncher: tool.showInLauncher,
      });
      store.workspace.upsertTool(input);
      restored.microTools += 1;
    } catch {
      skipped += 1;
    }
  }

  // 6. Schedules (restore paused by default if originally disabled; skip duplicate titles)
  const existingSchedules = store.background.schedules();
  for (const sched of backup.schedules ?? []) {
    if (existingSchedules.some((s) => s.title === sched.title && s.cadence === sched.cadence)) {
      skipped += 1;
      continue;
    }
    try {
      const created = store.createSchedule({
        requestId: `backup-restore:${sched.id}:${Date.now()}`,
        ...(mapOrgId(sched.orgId) ? { orgId: mapOrgId(sched.orgId) } : {}),
        ...(sched.projectId && projectIdMap.get(sched.projectId) ? { projectId: projectIdMap.get(sched.projectId) } : {}),
        title: sched.title,
        text: sched.text,
        startsAt: Math.max(sched.startsAt, Date.now() + 3600_000),
        timeZone: sched.timeZone,
        cadence: sched.cadence,
        ...(sched.playbookId && playbookIdMap.get(sched.playbookId) ? { playbookId: playbookIdMap.get(sched.playbookId) } : {}),
        ...(sched.toolInputJson ? { toolInputJson: sched.toolInputJson } : {}),
        ...(sched.toolGateMode ? { toolGateMode: sched.toolGateMode } : {}),
        ...(sched.onlyNotifyOnChange ? { onlyNotifyOnChange: true } : {}),
        ...(sched.setupRequired?.length ? { setupRequired: sched.setupRequired } : {}),
        ...(sched.useSavedPrompt ? { useSavedPrompt: true } : {}),
        ...(sched.variableValues ? { variableValues: sched.variableValues } : {}),
      });
      if (syncOptions?.disableIncomingAutomations || !sched.enabled) {
        store.background.setScheduleEnabled(created.id, false, Date.now());
      }
      restored.schedules += 1;
    } catch {
      skipped += 1;
    }
  }

  // 7. Folder watchers
  const existingWatchers = store.background.listWatchers();
  for (const watcher of backup.watchers ?? []) {
    if (existingWatchers.some((w) => w.title === watcher.title && w.folderPath === watcher.folderPath)) {
      skipped += 1;
      continue;
    }
    try {
      const created = store.background.createWatcher({
        ...(mapOrgId(watcher.orgId) ? { orgId: mapOrgId(watcher.orgId) } : {}),
        ...(watcher.projectId && projectIdMap.get(watcher.projectId) ? { projectId: projectIdMap.get(watcher.projectId) } : {}),
        title: watcher.title,
        folderPath: watcher.folderPath,
        extensions: watcher.extensions,
        recursive: watcher.recursive,
        globPattern: watcher.globPattern,
        promptTemplate: watcher.promptTemplate,
        ...(watcher.playbookId && playbookIdMap.get(watcher.playbookId) ? { playbookId: playbookIdMap.get(watcher.playbookId) } : {}),
        ...(watcher.toolGateMode ? { toolGateMode: watcher.toolGateMode } : {}),
      }, Date.now());
      if (syncOptions?.disableIncomingAutomations || !watcher.enabled) {
        store.background.setWatcherEnabled(created.id, false, Date.now());
      }
      restored.watchers += 1;
    } catch {
      skipped += 1;
    }
  }

  return { restored, skipped };
}
