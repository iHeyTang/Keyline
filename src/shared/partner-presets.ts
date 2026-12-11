import type {
  AgentMemoryMode,
  ExecutionSafetyMode,
  QuickAction,
  WorkspacePolicy,
} from "../../packages/agent/protocol.ts";

export type PartnerCapabilityTierId = "readonly_advisor" | "daily_partner" | "full_engineering";

export interface PartnerCapabilityTierPatch {
  executionSafetyMode: ExecutionSafetyMode;
  workspacePolicy: WorkspacePolicy;
  memoryMode: AgentMemoryMode;
  mcpTeam: boolean;
  mcpPartnerAdmin: boolean;
}

export interface PartnerCapabilityTier {
  id: PartnerCapabilityTierId;
  title: string;
  badge: string;
  summary: string;
  highlights: readonly string[];
  patch: PartnerCapabilityTierPatch;
}

export const PARTNER_CAPABILITY_TIERS: readonly PartnerCapabilityTier[] = [
  {
    id: "readonly_advisor",
    title: "只读顾问",
    badge: "只读",
    summary: "适合咨询、审阅与外部群客服，不改本地文件",
    highlights: ["只读审查", "隔离目录", "独立响应"],
    patch: {
      executionSafetyMode: "readonly",
      workspacePolicy: "isolated_dir",
      memoryMode: "read_global_write_private",
      mcpTeam: false,
      mcpPartnerAdmin: false,
    },
  },
  {
    id: "daily_partner",
    title: "日常主力",
    badge: "推荐",
    summary: "适合大多数办公与创作，安全隔离写入并可团队协作",
    highlights: ["工作区写入", "安全隔离", "团队协作"],
    patch: {
      executionSafetyMode: "workspace_write",
      workspacePolicy: "isolated_dir",
      memoryMode: "read_global_write_private",
      mcpTeam: true,
      mcpPartnerAdmin: false,
    },
  },
  {
    id: "full_engineering",
    title: "全权工程",
    badge: "深度协作",
    summary: "适合研发、统筹与深度协作，共享全局记忆并可管理伙伴",
    highlights: ["工作区写入", "共享全局记忆", "伙伴管理"],
    patch: {
      executionSafetyMode: "workspace_write",
      workspacePolicy: "git_worktree",
      memoryMode: "shared_global",
      mcpTeam: true,
      mcpPartnerAdmin: true,
    },
  },
] as const;

const PARTNER_CAPABILITY_TIERS_BY_ID: Record<PartnerCapabilityTierId, PartnerCapabilityTier> = {
  readonly_advisor: PARTNER_CAPABILITY_TIERS[0]!,
  daily_partner: PARTNER_CAPABILITY_TIERS[1]!,
  full_engineering: PARTNER_CAPABILITY_TIERS[2]!,
};

/**
 * Applies a capability tier's safety, workspace, memory, and collaboration preset
 * without touching unrelated partner fields (name, engine, prompt, skills, tools, connectors).
 */
export function applyPartnerCapabilityTier<T extends Partial<PartnerCapabilityTierPatch>>(
  draft: T,
  tierId: PartnerCapabilityTierId,
): T & PartnerCapabilityTierPatch {
  const tier = PARTNER_CAPABILITY_TIERS_BY_ID[tierId];
  return {
    ...draft,
    ...tier.patch,
  };
}

function normalizeWorkspacePolicyForTier(policy?: WorkspacePolicy): "isolated" | "shared" | undefined {
  if (policy === "isolated_dir" || policy === "git_worktree") return "isolated";
  if (policy === "shared") return "shared";
  return undefined;
}

/**
 * Detects which built-in capability tier matches the current partner draft.
 * Treats `isolated_dir` and `git_worktree` equivalently as safe automatic isolation,
 * while returning `"custom"` for any fine-tuned or manually overridden combination.
 */
export function detectPartnerCapabilityTier(
  draft: Partial<PartnerCapabilityTierPatch>,
): PartnerCapabilityTierId | "custom" {
  const draftWorkspaceGroup = normalizeWorkspacePolicyForTier(draft.workspacePolicy);
  if (!draftWorkspaceGroup) return "custom";

  for (const tier of PARTNER_CAPABILITY_TIERS) {
    const patch = tier.patch;
    if (
      draft.executionSafetyMode === patch.executionSafetyMode
      && draftWorkspaceGroup === normalizeWorkspacePolicyForTier(patch.workspacePolicy)
      && draft.memoryMode === patch.memoryMode
      && draft.mcpTeam === patch.mcpTeam
      && draft.mcpPartnerAdmin === patch.mcpPartnerAdmin
    ) {
      return tier.id;
    }
  }
  return "custom";
}

export type PlaybookFilterable = Pick<
  QuickAction,
  "title" | "slashSlug" | "description" | "promptTemplate" | "agentId"
>;

export interface FilterPlaybooksOptions {
  query?: string;
  agentId?: string;
}

/**
 * Pure filter for the Playbook Hub, matching by search query (title, slashSlug,
 * description, promptTemplate) and optional selected partner ID.
 */
export function filterPlaybooks<T extends PlaybookFilterable>(
  playbooks: readonly T[],
  options: FilterPlaybooksOptions = {},
): T[] {
  const normalizedAgentId = options.agentId?.trim();
  const filterByAgent = Boolean(normalizedAgentId && normalizedAgentId !== "all");
  const rawQuery = options.query?.trim().toLowerCase() ?? "";
  const slashStripped = rawQuery.replace(/^\/+/, "");

  return playbooks.filter((pb) => {
    if (filterByAgent && pb.agentId !== normalizedAgentId) {
      return false;
    }
    if (!rawQuery) return true;

    const title = (pb.title ?? "").toLowerCase();
    const slug = (pb.slashSlug ?? "").trim().toLowerCase().replace(/^\/+/, "");
    const description = (pb.description ?? "").toLowerCase();
    const template = (pb.promptTemplate ?? "").toLowerCase();

    return (
      title.includes(rawQuery)
      || (Boolean(slug) && (
        (Boolean(slashStripped) && slug.includes(slashStripped))
        || `/${slug}`.includes(rawQuery)
      ))
      || description.includes(rawQuery)
      || template.includes(rawQuery)
    );
  });
}
