import type { ConnectorManager } from "../connector-manager.ts";
import type { CapabilityBinding } from "../../plugins/capability-runtime.ts";
import { feishuBinding, feishuSlug } from "./feishu-capabilities.ts";

/** First-party providers share existing connector accounts. Keep their identities reserved even before login. */
export const bundledCapabilityProviders: readonly {
  slug: string;
  bind: (manager: ConnectorManager) => CapabilityBinding;
}[] = [
  { slug: feishuSlug, bind: feishuBinding },
];
