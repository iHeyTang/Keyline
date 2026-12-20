import { feishuLegacyRpc } from "./feishu-legacy-bridge.ts";
import { bundledCapabilityProviders } from "./bundled-capabilities.ts";
export {
  feishuLegacyCallbacks as bundledConnectorCallbacks,
  feishuStagedCallbacks as bundledStagedCallbacks,
  feishuSignalCallbacks as bundledSignalCallbacks,
} from "./feishu-legacy-bridge.ts";
import type { McpRunGrant, McpToolContext, McpToolDescriptor, McpToolsetId } from "../../mcp/types.ts";
import { githubLegacyTools } from "./github-legacy-mcp.ts";
import { feishuLegacyTools } from "./feishu-legacy-mcp.ts";

export type LegacyToolRegistration = (tool: McpToolDescriptor, opts: {expose:boolean; toolset?:McpToolsetId}) => void;

// Only trusted first-party connectors can supply old tool names. Third-party
// manifests cannot change the built-in catalog or reserve an existing name.
export const bundledLegacyProviders = [feishuLegacyTools,githubLegacyTools];

export function legacyActionDisabled(ctx: McpToolContext, grant: McpRunGrant, provider:{slug:string}) {
  return (grant.externalTrustScope ?? "owner") === "owner" &&
    ctx.callbacks.managesProvider?.(provider.slug, grant.agentId) === true;
}

export function activeLegacyProviders(ctx: McpToolContext, grant: McpRunGrant) {
  return bundledLegacyProviders.filter(p => !legacyActionDisabled(ctx, grant, p));
}

export function bundledConnectorRpc(method:string) {
  return [feishuLegacyRpc].find(extension => extension.methods.includes(method));
}

export function allowPartnerServer(server:{id:string;args?:readonly string[]}, managed:(slug:string)=>boolean) {
  return !bundledCapabilityProviders.some(p=>p.legacy?.ownsServer?.(server) && managed(p.slug));
}

export function legacyReplyDisabled(platform:string|undefined, managed:(slug:string)=>boolean) {
  return bundledLegacyProviders.some(p=>p.platform === platform && managed(p.slug));
}
