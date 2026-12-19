import type { SignalSourceKind } from "../../packages/agent/protocol.ts";
import { bitable } from "./feishu/automation.ts";

export const automationSources = [bitable];
export const automationSource = (kind: SignalSourceKind) => automationSources.find(source => source.kind === kind);
