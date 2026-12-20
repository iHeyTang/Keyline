import type { CapabilityBinding } from "../../plugins/capability-runtime.ts";
import type { ConnectorManager } from "../connector-manager.ts";

export const webhookSlug = "builtin-webhook";
export const webhookSource = "feed.changed";

/** Reuse the connector account and delivery rules. This provider exposes no extra agent tools. */
export function webhookBinding(manager: ConnectorManager): CapabilityBinding {
  const endpoints = manager.store.listEndpoints("webhook");
  return {
    plugin: {
      slug: webhookSlug, name: "通用 Webhook", version: "1.0.0",
      accounts: [{ id: "feed", title: "订阅源", connectorId: "webhook" }],
      identities: endpoints.map(endpoint => ({
        account: "feed", endpointId: endpoint.id, parentEndpointId: endpoint.id,
        title: endpoint.label, connected: Boolean(endpoint.enabled && endpoint.config.pollUrl?.trim()),
      })),
      resources: [{ account: "feed", id: "feed.item", title: "订阅记录" }],
      eventSources: [{
        id: webhookSource, resource: "feed.item", delivery: ["poll", "webhook"],
        title: "签名回调 · 请先配置订阅源（Polling URL）",
      }],
      actions: [], webApps: [],
    },
    principal: endpointId => JSON.stringify([webhookSlug, endpointId]),
    run: async () => { throw new Error("此连接只提供订阅能力。"); },
  };
}
