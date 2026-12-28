import type {
  AgentMemoryMode,
  ExecutionSafetyMode,
  QuickAction,
  WorkspacePolicy,
} from "../../packages/agent/protocol.ts";
import { tr } from "./i18n.ts";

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
    get title() {
      return tr("只读顾问", "Read-Only Advisor");
    },
    get badge() {
      return tr("只读", "Read-Only");
    },
    get summary() {
      return tr(
        "适合咨询、审阅与外部群客服，对话与任务中均严格只读，不改本地文件",
        "Ideal for consultation, review, and external group support — strictly read-only in both chats and tasks",
      );
    },
    get highlights(): readonly string[] {
      return [
        tr("全程只读", "Always read-only"),
        tr("隔离目录", "Isolated directory"),
        tr("独立响应", "Standalone replies"),
      ];
    },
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
    get title() {
      return tr("日常主力", "Daily Partner");
    },
    get badge() {
      return tr("推荐", "Recommended");
    },
    get summary() {
      return tr(
        "适合日常办公与创作；私聊走只读顾问，开任务推进（默认帮我批准）并支持伙伴协作",
        "Ideal for everyday office and creative work: read-only advisor in chat, executes via tasks (default Auto Review) with partner collaboration",
      );
    },
    get highlights(): readonly string[] {
      return [
        tr("任务默认帮我批准", "Auto Review in tasks"),
        tr("安全隔离", "Safe isolation"),
        tr("伙伴协作", "Partner collaboration"),
      ];
    },
    patch: {
      executionSafetyMode: "auto_approve",
      workspacePolicy: "isolated_dir",
      memoryMode: "read_global_write_private",
      mcpTeam: true,
      mcpPartnerAdmin: false,
    },
  },
  {
    id: "full_engineering",
    get title() {
      return tr("全权工程", "Full Engineering");
    },
    get badge() {
      return tr("深度协作", "Deep Collaboration");
    },
    get summary() {
      return tr(
        "适合研发、统筹与深度协作；私聊走只读顾问，任务共享全局记忆并可管理伙伴",
        "Ideal for engineering and coordination: read-only advisor in chat, executes via tasks with shared global memory and Partner management",
      );
    },
    get highlights(): readonly string[] {
      return [
        tr("任务默认帮我批准", "Auto Review in tasks"),
        tr("共享全局记忆", "Shared global memory"),
        tr("伙伴管理", "Partner management"),
      ];
    },
    patch: {
      executionSafetyMode: "auto_approve",
      workspacePolicy: "git_worktree",
      memoryMode: "shared_global",
      mcpTeam: true,
      mcpPartnerAdmin: true,
    },
  },
];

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
  "title" | "slashSlug" | "description" | "promptTemplate"
> & {
  /** @deprecated Legacy filter field kept optional for backwards compatibility. */
  agentId?: string;
};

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
    if (filterByAgent && pb.agentId && pb.agentId !== normalizedAgentId) {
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
