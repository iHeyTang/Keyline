import type { AgentProfile } from "../../protocol.ts";
import type { ConnectorTrustScope } from "../types.ts";
import type { ConnectorStore } from "../connector-store.ts";
import {
  callPluginGuidancePrompt,
  callPluginGuidanceTurnPrompt,
  callPluginGuidanceWritableDirs,
  listPluginExtensions,
  type RegisteredPluginExtension,
} from "../../plugins/plugin-extensions.ts";

export interface LegacyConnectorGuidance {
  slug: string;
  skillIds: readonly string[];
  writableDirs?(store: ConnectorStore): Promise<string[]> | string[];
  ownsServer?(server: { id: string; args?: readonly string[] }): boolean;
  prompt(store: ConnectorStore, agent: AgentProfile, trustScope: ConnectorTrustScope): Promise<string[]> | string[];
  turnPrompt(store: ConnectorStore, agent: AgentProfile, text: string): Promise<string | undefined> | string | undefined;
}

function buildGuidanceForExtension(ext: RegisteredPluginExtension): LegacyConnectorGuidance | undefined {
  const decl = ext.manifest.contributes.legacyGuidance;
  if (!decl) return undefined;
  const ownsServer = (server: { id: string; args?: readonly string[] }) =>
    (decl.ownedMcpServers ?? []).some((rule) =>
      (rule.id && server.id === rule.id)
      || (rule.argContains && Boolean(server.args?.some((arg) => arg.includes(rule.argContains!)))),
    );
  return {
    slug: ext.capabilitySlug,
    skillIds: decl.skillIds,
    ownsServer,
    writableDirs: decl.hasWritableDirs
      ? async (store) => {
          const hasEnabled = ext.platforms.some((p) => store.listEndpoints(p).some((ep) => ep.enabled));
          if (!hasEnabled) return [];
          try {
            return await callPluginGuidanceWritableDirs(ext);
          } catch {
            return [];
          }
        }
      : undefined,
    prompt: async (store, agent, trustScope) => {
      if (!decl.hasDynamicPrompt) return [];
      const hasAnyBinding = store.listPartnerConnectors(trustScope === "owner" ? undefined : agent.id)
        .some((row) => ext.platforms.includes(row.endpoint.platform));
      if (!hasAnyBinding) return [];
      try {
        return await callPluginGuidancePrompt(ext, {
          agent: { id: agent.id, skillIds: agent.skillIds },
          trustScope,
        });
      } catch {
        return [];
      }
    },
    turnPrompt: async (store, agent, text) => {
      if (!decl.hasDynamicPrompt) return undefined;
      const hasAnyBinding = store.listPartnerConnectors()
        .some((row) => ext.platforms.includes(row.endpoint.platform));
      if (!hasAnyBinding) return undefined;
      try {
        return await callPluginGuidanceTurnPrompt(ext, {
          agent: { id: agent.id, skillIds: agent.skillIds },
          text,
        });
      } catch {
        return undefined;
      }
    },
  };
}

export function listLegacyConnectorGuidances(): LegacyConnectorGuidance[] {
  return listPluginExtensions().flatMap((ext) => {
    const g = buildGuidanceForExtension(ext);
    return g ? [g] : [];
  });
}
