import type { SignalFlowRule, StagedActionRecord } from "../../protocol.ts";
import {
  dispatchPluginWorkflowAction,
  pollPluginWorkflowSource,
  resolveDeclaredPollInterval,
  resolveDeclaredSeedExisting,
} from "../../plugins/plugin-extensions.ts";

export interface BundledSignalDeps { [key: string]: any }
export interface BundledStagedDeps { [key: string]: any }

export function bundledPollInterval(source: SignalFlowRule["source"]): number | null {
  return resolveDeclaredPollInterval(source);
}

export function bundledSeedExisting(source: SignalFlowRule["source"]): boolean {
  return resolveDeclaredSeedExisting(source);
}

export function pollBundledSource(flow: SignalFlowRule, options?: { forceFresh?: boolean }) {
  return pollPluginWorkflowSource(flow, options);
}

export function dispatchBundledAction(action: StagedActionRecord, params: Record<string, unknown>) {
  return dispatchPluginWorkflowAction(action, params);
}
