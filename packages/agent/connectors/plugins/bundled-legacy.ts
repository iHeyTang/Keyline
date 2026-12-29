import { isGrantReadonly, type McpRunGrant, type McpToolContext, type McpToolDescriptor, type McpToolsetId } from "../../mcp/types.ts";
import {
  callPluginLegacyTool,
  callPluginWorkspaceRpc,
  findWorkspaceRpcExtension,
  listLegacyToolsExtensions,
  observePluginExtensions,
  type RegisteredPluginExtension,
} from "../../plugins/plugin-extensions.ts";
import { listLegacyConnectorGuidances } from "./bundled-capabilities.ts";

export interface OutOfProcessLegacyProvider {
  slug: string;
  platform: string;
  stagedActions: readonly string[];
  acceptsTool(name: string): boolean;
  handle(ctx: McpToolContext, grant: McpRunGrant, name: string, args: Record<string, unknown>): Promise<unknown>;
  register(
    ctx: McpToolContext,
    grant: McpRunGrant,
    unlocked: Set<McpToolsetId>,
    register: (tool: McpToolDescriptor, opts: { expose: boolean; toolset?: McpToolsetId }) => void,
  ): void;
}

function buildLegacyProvider(ext: RegisteredPluginExtension): OutOfProcessLegacyProvider | undefined {
  const lt = ext.manifest.contributes.legacyTools;
  if (!lt) return undefined;
  const slug = lt.slug ?? ext.capabilitySlug;
  const toolNames = new Set([
    ...lt.tools.map((t) => t.name),
    ...Object.keys(lt.aliases ?? {}),
    ...(lt.normalizeRules?.flatMap((r) => [r.tool, ...(Object.values(r.dispatchMap ?? {})), ...(r.targetTool ? [r.targetTool] : [])]) ?? []),
  ]);
  const toolsetId = lt.toolset?.id as McpToolsetId | undefined;
  return {
    slug,
    platform: lt.platform,
    stagedActions: lt.stagedActions ?? [],
    acceptsTool: (name: string) => toolNames.has(name),
    async handle(ctx, grant, name, args) {
      const sanitizedGrant = {
        ...grant,
        // Keep only JSON-serializable grant fields across stdio RPC
        agent: {
          id: grant.agent.id,
          orgId: grant.agent.orgId,
          name: grant.agent.name,
          executionSafetyMode: isGrantReadonly(grant)
            ? "readonly"
            : (grant.executionSafetyMode ?? grant.agent.executionSafetyMode),
          skillIds: grant.agent.skillIds,
          mcpPolicy: grant.agent.mcpPolicy,
        },
      } as McpRunGrant;
      // Register active approval bridge for this run if available on ctx.callbacks
      const unregisterApproval = ctx.callbacks.registerActiveToolGrant?.(grant, ctx);
      try {
        return await callPluginLegacyTool(ext, name, args, sanitizedGrant);
      } finally {
        unregisterApproval?.();
      }
    },
    register(ctx, grant, unlocked, register) {
      const isOwner = (grant.externalTrustScope ?? "owner") === "owner";
      const isReadOnly = isGrantReadonly(grant);
      const hiddenInReadOnly = new Set(lt.hiddenInReadOnly ?? []);
      const endpoints = ctx.store.connectors.listEndpoints(lt.platform as Parameters<typeof ctx.store.connectors.listEndpoints>[0]);
      const hasAnyConnector = endpoints.length > 0;
      const hasEnabled = endpoints.some((ep) => ep.enabled);
      const hasOwnConnector = ctx.store.connectors.listPartnerConnectors(grant.agentId)
        .some((row) => row.endpoint.platform === lt.platform && row.binding.enabled);
      if (isOwner ? !(hasEnabled || (lt.platform === "feishu" && hasAnyConnector)) : !hasOwnConnector) return;
      const hot = (grant.hotContext ?? {}) as Record<string, unknown>;
      const isHot = Boolean(hot[lt.platform]);
      const exposeToolset = toolsetId ? unlocked.has(toolsetId) : true;
      for (const tool of lt.tools) {
        if (isReadOnly && hiddenInReadOnly.has(tool.name)) continue;
        if (!isOwner && !tool.externalTrustAllowed) continue;
        if (tool.requiresOwner && !isOwner) continue;
        if (tool.requiresPolicyFlag) {
          const policy = grant.agent.mcpPolicy as unknown as Record<string, unknown> | undefined;
          if (!policy?.[tool.requiresPolicyFlag]) continue;
        }
        const expose = !isOwner
          ? true
          : exposeToolset || (isHot && tool.riskLevel === "read");
        register(
          {
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          },
          { expose, ...(isOwner && toolsetId ? { toolset: toolsetId } : {}) },
        );
      }
    },
  };
}

export const bundledLegacyProviders: OutOfProcessLegacyProvider[] = [];
observePluginExtensions(() => {
  bundledLegacyProviders.splice(
    0,
    Infinity,
    ...listLegacyToolsExtensions().flatMap(({ ext }) => {
      const provider = buildLegacyProvider(ext);
      return provider ? [provider] : [];
    }),
  );
});

export function legacyActionDisabled(ctx: McpToolContext, grant: McpRunGrant, provider: { slug: string }): boolean {
  return (grant.externalTrustScope ?? "owner") === "owner"
    && ctx.callbacks.managesProvider?.(provider.slug, grant.agentId) === true;
}

export function activeLegacyProviders(ctx: McpToolContext, grant: McpRunGrant): OutOfProcessLegacyProvider[] {
  return bundledLegacyProviders.filter((p) => !legacyActionDisabled(ctx, grant, p));
}

export function bundledConnectorRpc(method: string): {
  slug: string;
  setupMethods: readonly string[];
  methods: readonly string[];
  call: (args: Record<string, unknown>) => Promise<unknown>;
} | undefined {
  const hit = findWorkspaceRpcExtension(method);
  if (!hit) return undefined;
  const rpc = hit.ext.manifest.contributes.workspaceRpc!;
  return {
    slug: hit.ext.capabilitySlug,
    methods: rpc.methods,
    setupMethods: rpc.setupMethods ?? [],
    call: (args: Record<string, unknown>) => callPluginWorkspaceRpc(hit.ext, method, args),
  };
}

export function allowPartnerServer(server: { id: string; args?: readonly string[] }, managed: (slug: string) => boolean): boolean {
  return !listLegacyConnectorGuidances().some((g) => g.ownsServer?.(server) && managed(g.slug));
}

export function legacyReplyDisabled(platform: string | undefined, managed: (slug: string) => boolean): boolean {
  return bundledLegacyProviders.some((p) => p.platform === platform && managed(p.slug));
}
