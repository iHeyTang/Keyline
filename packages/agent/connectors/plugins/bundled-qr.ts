import type { ConnectorPlatform, PartnerConnectorUpsertInput, PlatformEndpointUpsertInput } from "../types.ts";
import type { QrOnboardingBeginInput, QrOnboardingBeginResult, QrOnboardingPollInput, QrOnboardingPollResult } from "../qr-onboarding.ts";
import {observeProviders,providers} from "../provider-runtime.ts";
export type BundledQrOptions = Record<string, unknown>;
type Registration = {
  status: "authorized";
  credentials: PlatformEndpointUpsertInput;
  binding: Pick<PartnerConnectorUpsertInput,"modes"|"scope"|"outboundPolicy"|"relayPolicy"|"triagePolicy">;
  ownerOpenId?: string;
  domain?: string;
};

export interface BundledQrChallenge {
  display: Omit<QrOnboardingBeginResult,"sessionId"|"platform">;
  poll(input: QrOnboardingPollInput): Promise<Registration | Exclude<QrOnboardingPollResult,{status:"success"}>>;
}

export interface BundledQrProvider {
  platform: ConnectorPlatform;
  // Older clients pass QR options at the top level. Forward only the
  // selected provider's declared keys, independently of the combined schema.
  options?: Record<string, { enum: readonly string[]; default: string }>;
  cardFields?(options: BundledQrOptions, agentName: string): {
    title: string;
    description: string;
    [key: string]: unknown;
  };
  begin(input: QrOnboardingBeginInput, context: {
    fetchJson(url:string, init:RequestInit): Promise<{status:number; data:Record<string,unknown>}>;
  }): Promise<BundledQrChallenge>;
}

export const bundledQrProviders: BundledQrProvider[] = [];
observeProviders(()=>bundledQrProviders.splice(0,Infinity,...providers.flatMap(p=>p.qr?[p.qr]:[])));
