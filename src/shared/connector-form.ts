import type {ConnectorPlatformMeta, PlatformEndpoint} from "../../packages/agent/protocol.ts";
import { buildDefaultExternalConfig, serializeExternalConfigPayload, serializeExternalSecretsPayload } from "./connector-extension-ui";

export function readConnectorFields(ep:PlatformEndpoint,meta?:ConnectorPlatformMeta) {
  const values = buildDefaultExternalConfig(meta?.configFields);
  // Secret values and undeclared private worker state must not enter the form.
  for (const field of meta?.configFields ?? []) {
    const value = meta?.identityField === field.key ? ep.externalAppId : ep.config[field.key as keyof typeof ep.config];
    if (value != null) values[field.key] = value;
  }
  return values;
}

export function serializeConnectorFields(form:{
  extConfig:Record<string,unknown>; extSecrets:Record<string,string>;
},meta?:ConnectorPlatformMeta) {
  const config = serializeExternalConfigPayload(form.extConfig,meta?.configFields);
  const secrets = serializeExternalSecretsPayload(form.extSecrets);
  const identity = meta?.identityField;
  const id = identity && typeof config[identity] === "string" ? String(config[identity]).trim() : "";
  if (identity) {
    delete config[identity];
    if (id) secrets[identity] = id;
  }
  return { config,secrets, ...(id ? {externalAppId:id} : {}) };
}
