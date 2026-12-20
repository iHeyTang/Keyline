import { providers as connectorProviders } from "./connectors/provider-runtime.ts";
import { getDynamicPlatformMetadata } from "./connectors/types.ts";
import {
  boundText,
  type AgentProfile,
  type ExecutionSafetyMode,
  type McpServerRecord,
  type PartnerConnectorRecord,
  type RuntimeProviderRecord,
  type WorkspacePolicy,
} from "./protocol.ts";
import type { RuntimeQuickHealth } from "./runtime-quota.ts";

export interface PartnerSkillSummary {
  id: string;
  name: string;
  description: string;
}

export interface PartnerConnectorSummary {
  platform: string;
  modes: string[];
  label?: string;
  status?: string;
  knownGroups?: string[];
}

export interface PartnerCapabilityProfile {
  agentId: string;
  roleTitle?: string;
  skills: PartnerSkillSummary[];
  mcpServers: string[];
  connectors: PartnerConnectorSummary[];
  defaultCwd?: string;
  workspacePolicy: WorkspacePolicy;
  executionSafetyMode?: ExecutionSafetyMode;
  runtimeHealth?: RuntimeQuickHealth;
}

export interface BuildPartnerCapabilitiesInput {
  agents: readonly AgentProfile[];
  skills: readonly { id: string; name: string; description: string; enabled?: boolean }[];
  mcpServers: readonly McpServerRecord[];
  connectors: readonly PartnerConnectorRecord[];
  providers: readonly RuntimeProviderRecord[];
  getRuntimeHealth?: (provider?: RuntimeProviderRecord | null) => RuntimeQuickHealth;
}

const MODE_LABELS: Record<string, string> = {
  listen_only: "旁听",
  owner_dm: "私聊",
  group: "群聊",
  notify_only: "仅推送",
  dm_only: "私聊",
  bidirectional: "双向",
  interactive: "双向",
};

export function buildPartnerCapabilityMap(
  input: BuildPartnerCapabilitiesInput,
): Record<string, PartnerCapabilityProfile> {
  const skillById = new Map(
    input.skills
      .filter((s) => s.enabled !== false)
      .map((s) => [s.id, s]),
  );
  const mcpById = new Map(
    input.mcpServers
      .filter((m) => m.enabled)
      .map((m) => [m.id, m]),
  );
  const providerById = new Map(input.providers.map((p) => [p.id, p]));
  const connectorsByAgent = new Map<string, PartnerConnectorSummary[]>();

  for (const rec of input.connectors) {
    if (!rec.binding.enabled) continue;
    const list = connectorsByAgent.get(rec.binding.agentId) ?? [];
    list.push({
      platform: rec.endpoint.platform,
      modes: [...(rec.binding.modes ?? [])],
      ...(rec.endpoint.label?.trim() ? { label: rec.endpoint.label.trim() } : {}),
      ...(rec.endpoint.status ? { status: rec.endpoint.status } : {}),
      ...(rec.knownGroups?.length ? { knownGroups: [...rec.knownGroups] } : {}),
    });
    connectorsByAgent.set(rec.binding.agentId, list);
  }

  const out: Record<string, PartnerCapabilityProfile> = {};
  for (const agent of input.agents) {
    const skills: PartnerSkillSummary[] = [];
    const seenSkills = new Set<string>();
    for (const sid of agent.skillIds ?? []) {
      if (seenSkills.has(sid)) continue;
      const skill = skillById.get(sid);
      if (!skill) continue;
      seenSkills.add(sid);
      skills.push({
        id: skill.id,
        name: skill.name.trim() || skill.id,
        description: boundText(skill.description.trim(), 96),
      });
    }

    const mcpNames: string[] = [];
    const seenMcp = new Set<string>();
    for (const mid of agent.mcpPolicy?.serverIds ?? []) {
      const rec = mcpById.get(mid);
      if (!rec) continue;
      const label = rec.name.trim() || rec.id;
      if (seenMcp.has(label)) continue;
      seenMcp.add(label);
      mcpNames.push(label);
    }
    for (const inline of agent.mcpPolicy?.servers ?? []) {
      if (inline.enabled === false) continue;
      const label = (inline.name || inline.id).trim();
      if (!label || seenMcp.has(label)) continue;
      seenMcp.add(label);
      mcpNames.push(label);
    }

    const provider = agent.runtimeProviderId ? providerById.get(agent.runtimeProviderId) : undefined;
    const runtimeHealth: RuntimeQuickHealth | undefined = input.getRuntimeHealth
      ? input.getRuntimeHealth(provider)
      : (provider
        ? {
          providerId: provider.id,
          providerName: provider.name,
          preset: provider.preset,
          status: provider.available ? "ok" : "unavailable",
        }
        : undefined);

    out[agent.id] = {
      agentId: agent.id,
      ...(agent.roleTitle?.trim() ? { roleTitle: agent.roleTitle.trim() } : {}),
      skills,
      mcpServers: mcpNames,
      connectors: connectorsByAgent.get(agent.id) ?? [],
      ...(agent.defaultCwd?.trim() ? { defaultCwd: agent.defaultCwd.trim() } : {}),
      workspacePolicy: agent.workspacePolicy,
      ...(agent.executionSafetyMode ? { executionSafetyMode: agent.executionSafetyMode } : {}),
      ...(runtimeHealth ? { runtimeHealth } : {}),
    };
  }
  return out;
}

export function formatRuntimeHealthTag(health?: RuntimeQuickHealth): string {
  if (!health) return "";
  const name = health.providerName?.trim() || health.preset || "";
  if (health.status === "rate_limited") {
    return name ? `${name} [已限流]` : "[已限流]";
  }
  if (health.status === "unavailable") {
    return name ? `${name} [不可用]` : "[引擎不可用]";
  }
  if (health.status === "warning") {
    const pct = typeof health.maxUsedPercent === "number" ? ` ${Math.round(health.maxUsedPercent)}%` : "";
    return name ? `${name} [额度紧张${pct}]` : `[额度紧张${pct}]`;
  }
  return name ? `${name} [可用]` : "";
}

export function formatPartnerRosterLine(
  agent: AgentProfile,
  capability: PartnerCapabilityProfile | undefined,
  activeRuns: number,
  selfAgentId?: string,
  options?: {
    /**
     * When true, omits volatile per-second active load and live quota percentage tags so
     * session-level system/developer instructions stay cache-stable across turns.
     * Live load & runtime health remain queryable via `team_list_agents`.
     */
    stableForSystemPrompt?: boolean;
  },
): string {
  const selfTag = agent.id === selfAgentId ? " [你]" : "";
  const metaParts: string[] = [
    `id: ${agent.id}`,
    `@${agent.slug}${selfTag}`,
  ];
  const roleTitle = capability?.roleTitle || agent.roleTitle?.trim();
  if (roleTitle) metaParts.push(`职衔: ${roleTitle}`);
  if (!options?.stableForSystemPrompt) {
    const rtTag = formatRuntimeHealthTag(capability?.runtimeHealth);
    if (rtTag) metaParts.push(`引擎: ${rtTag}`);
    metaParts.push(`负载: ${activeRuns}/${agent.maxConcurrency}`);
  } else {
    const providerName = capability?.runtimeHealth?.providerName?.trim() || capability?.runtimeHealth?.preset || "";
    if (providerName) metaParts.push(`引擎: ${providerName}`);
  }

  const summary = agent.description.trim() || roleTitle || "通用伙伴";
  const extras: string[] = [];

  if (capability?.skills.length) {
    const skillText = capability.skills
      .slice(0, 6)
      .map((s) => (s.description ? `${s.name}(${boundText(s.description, 36)})` : s.name))
      .join("、");
    extras.push(`技能: ${skillText}${capability.skills.length > 6 ? ` 等${capability.skills.length}项` : ""}`);
  }
  if (capability?.mcpServers.length) {
    extras.push(`外部MCP: ${capability.mcpServers.slice(0, 5).join("、")}`);
  }
  if (capability?.connectors.length) {
    const connText = capability.connectors
      .slice(0, 4)
      .map((c) => {
        const p = connectorProviders.find(p => p.meta.platform === c.platform)?.meta.shortName ?? getDynamicPlatformMetadata(c.platform)?.shortName ?? c.platform;
        const m = c.modes.map((mode) => MODE_LABELS[mode] ?? mode).join("/");
        const base = m ? `${p}(${m})` : p;
        const details: string[] = [];
        if (c.label && c.label !== p) {
          details.push(boundText(c.label, 24));
        }
        if (c.knownGroups?.length) {
          const orderedGroups = options?.stableForSystemPrompt
            ? [...c.knownGroups].sort((a, b) => a.localeCompare(b))
            : c.knownGroups;
          const groupPreview = orderedGroups.slice(0, 4).map((g) => boundText(g, 20)).join("、");
          details.push(`已知群:${groupPreview}${orderedGroups.length > 4 ? `等${orderedGroups.length}个` : ""}`);
        }
        return details.length > 0 ? `${base}[${details.join(" · ")}]` : base;
      })
      .join("、");
    extras.push(`通道: ${connText}`);
  }
  if (capability?.defaultCwd) {
    extras.push(`默认目录: ${boundText(capability.defaultCwd, 48)}`);
  }

  const suffix = extras.length > 0 ? ` | ${extras.join(" | ")}` : "";
  return `- ${agent.name} (${metaParts.join(", ")}): ${summary}${suffix}`;
}
