import type { ComponentType } from "react";
import type { PlatformEndpoint, SignalSourceConfig, SignalSourceKind } from "../../packages/agent/protocol.ts";
import { RepositoryFields } from "./github/RepositoryFields";
import { repositoryActivity } from "./github/automation.ts";
import { BitableFields } from "./feishu/BitableFields";
import { bitable } from "./feishu/automation.ts";

export interface AutomationFieldsProps {
  advanced?: boolean;
  source?: SignalSourceConfig;
  setSource: (next: SignalSourceConfig) => void;
  endpoints: readonly PlatformEndpoint[];
  setManualError: (message: string | null) => void;
  suggestTitle: (title: string) => void;
  addFilter: (field: string) => void;
}

export const automationFields: Partial<Record<SignalSourceKind, ComponentType<AutomationFieldsProps>>> = {
  [bitable.kind]: BitableFields,
  [repositoryActivity.kind]: RepositoryFields,
};
