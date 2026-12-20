import type { SignalSourceKind } from "../../packages/agent/protocol.ts";
import { bitable } from "./feishu/automation.ts";

import { repositoryActivity } from "./github/automation.ts";

export const automationSources = [bitable, repositoryActivity];
export const automationSource = (kind: SignalSourceKind) => automationSources.find(source => source.kind === kind);
