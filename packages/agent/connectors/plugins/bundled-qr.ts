import type { ConnectorPlatform, PartnerConnectorUpsertInput, PlatformEndpointUpsertInput } from "../types.ts";
import type { QrOnboardingBeginInput, QrOnboardingBeginResult, QrOnboardingPollInput, QrOnboardingPollResult } from "../qr-onboarding.ts";
import { feishuQr, type FeishuQrOptions } from "./feishu-qr.ts";
import { dingtalkQr } from "./dingtalk-qr.ts";
import { wechatQr } from "./wechat-qr.ts";

export type BundledQrOptions = FeishuQrOptions;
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
  begin(input: QrOnboardingBeginInput, context: {
    fetchJson(url:string, init:RequestInit): Promise<{status:number; data:Record<string,unknown>}>;
  }): Promise<BundledQrChallenge>;
}

// In-process adapters only. Provider state and credentials never enter the
// display object. Installed plugins keep their existing worker protocol.
export const bundledQrProviders = [feishuQr,dingtalkQr,wechatQr];
