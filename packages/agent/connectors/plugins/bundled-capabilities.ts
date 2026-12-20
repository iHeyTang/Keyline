import {providers,observeProviders,type ConnectorProvider} from "../provider-runtime.ts";
import type { AgentProfile } from "../../protocol.ts";
import type { ConnectorTrustScope } from "../types.ts";
import type { ConnectorStore } from "../connector-store.ts";
export interface LegacyConnectorGuidance {
  skillIds: readonly string[];
  writableDirs?(store: ConnectorStore): string[];
  ownsServer?(server:{id:string;args?:readonly string[]}): boolean;
  prompt(store: ConnectorStore, agent: AgentProfile, trustScope: ConnectorTrustScope): string[];
  turnPrompt(store: ConnectorStore, agent: AgentProfile, text: string): string | undefined;
}

export const bundledCapabilityProviders: NonNullable<ConnectorProvider["capability"]>[] = [];
observeProviders(()=>bundledCapabilityProviders.splice(0,Infinity,...providers.flatMap(p=>p.capability?[p.capability]:[])));
