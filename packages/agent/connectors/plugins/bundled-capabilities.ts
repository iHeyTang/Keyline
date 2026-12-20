import type { ConnectorManager } from "../connector-manager.ts";
import type { CapabilityBinding } from "../../plugins/capability-runtime.ts";
import { webhookBinding, webhookSlug } from "./webhook-capabilities.ts";
import { feishuBinding, feishuSlug } from "./feishu-capabilities.ts";

import type { AgentProfile } from "../../protocol.ts";
import type { ConnectorTrustScope } from "../types.ts";
import type { ConnectorStore } from "../connector-store.ts";
import { legacyFeishuGuidance } from "./feishu-guidance.ts";

// Only trusted bundled providers can retire their own previous built-in guides.
export interface LegacyConnectorGuidance {
  skillIds: readonly string[];
  writableDirs?(store: ConnectorStore): string[];
  ownsServer?(server:{id:string;args?:readonly string[]}): boolean;
  prompt(store: ConnectorStore, agent: AgentProfile, trustScope: ConnectorTrustScope): string[];
  turnPrompt(store: ConnectorStore, agent: AgentProfile, text: string): string | undefined;
}

/** First-party providers share existing connector accounts. Keep their identities reserved even before login. */
export const bundledCapabilityProviders: readonly {
  slug: string;
  bind: (manager: ConnectorManager) => CapabilityBinding;
  legacy?: LegacyConnectorGuidance;
}[] = [
  { slug: feishuSlug, bind: feishuBinding, legacy: legacyFeishuGuidance },
  { slug: webhookSlug, bind: webhookBinding },
];
