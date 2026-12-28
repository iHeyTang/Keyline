import type { KeylineCloudService } from "../keyline-cloud.ts";
import type { ConnectorInbox, WebhookSettings } from "../connectors/connector-inbox.ts";
import type { NormalizedInboundEvent, PlatformEndpoint } from "../connectors/types.ts";

export type CapabilityCloud = Pick<KeylineCloudService, "assertCapability" | "authenticatedJson" | "getStatusSnapshot">;
const api = "/v1/plugin-webhooks";
const protocol = "plugin_webhooks.v2";
const MAX_SEEN_EVENTS = 512;

export interface LiveWebhookEventInput {
  subscriptionId: string;
  provider?: string;
  eventId: string;
  resourceId: string;
  receivedAt?: number;
}

/**
 * Zero-retention plugin webhook manager (plugin_webhooks.v2).
 * Cloud verifies signatures and immediately pushes minimal invalidations over the
 * live WebSocket to online desktop workstations without persisting any event queue.
 * Offline periods are caught up by existing local polling.
 */
export class CapabilityWebhooks {
  private readonly inbox: ConnectorInbox;
  private readonly cloud: () => CapabilityCloud | undefined;
  private readonly seenEvents = new Set<string>();

  constructor(inbox: ConnectorInbox, getCloud: () => CapabilityCloud | undefined) {
    this.inbox = inbox;
    this.cloud = getCloud;
  }

  private current(existing?: WebhookSettings) {
    const client = this.cloud();
    const status = client?.getStatusSnapshot();
    if (!client || !status?.user) throw new Error("请登录 Keyline 云端，或使用本地轮询。");
    const origin = status.serverUrl.replace(/\/+$/, "");
    if (existing && (existing.cloud_origin !== origin || existing.cloud_user !== status.user.id)) {
      throw new Error("请切换回创建订阅时的云端账号与服务。");
    }
    if (!/^https:\/\//.test(origin) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
      throw new Error("云端回调需要 HTTPS。");
    }
    client.assertCapability(protocol, "插件云端回调");
    return { client, origin, user: status.user.id };
  }

  status(endpointId: string, source?: string) {
    const sub = this.inbox.webhook(endpointId, source);
    return {
      ...this.inbox.stats(endpointId), enabled: Boolean(sub && !sub.disabling),
      ...(sub ? {
        verified: Boolean(sub.verified), lastSyncAt: sub.last_sync_at ?? undefined,
        ...(sub.disabling ? { pendingRemoval: true } : { url: `${sub.cloud_origin}/hooks/${sub.subscription_id}` }),
      } : {}),
    };
  }

  async subscribe(endpoint: PlatformEndpoint, slug: string, source: string) {
    const prior = this.inbox.webhook(endpoint.id, source);
    const { client, origin, user } = this.current(prior);
    const workspace = endpoint.externalAppId;
    const actor = endpoint.externalActorId;
    if (!workspace || !actor) throw new Error("请先校验当前账号的工作区身份。");
    if (prior) {
      if (prior.source !== source || prior.workspace !== workspace || prior.actor !== actor || prior.disabling) {
        throw new Error("请先完成原订阅的解除。");
      }
      return;
    }
    const { id } = await client.authenticatedJson<{ id: string }>(api, {
      method: "POST", body: { slug, source, workspace, actor },
    });
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("无效订阅地址。");
    this.inbox.subscribe(endpoint.id, { subscription_id: id, cloud_user: user, cloud_origin: origin, source, workspace, actor });
  }

  async verify(endpointId: string, source?: string) {
    const sub = this.inbox.webhook(endpointId, source);
    if (!sub || sub.disabling) throw new Error("请先启用云端订阅。");
    const { client } = this.current(sub);
    const { verificationToken } = await client.authenticatedJson<{ verificationToken: string }>(
      `${api}/${sub.subscription_id}/verification`, { method: "POST" });
    this.assertCurrentSubscription(endpointId, sub, client);
    return { ...this.status(endpointId, source), verificationToken };
  }

  private assertCurrentSubscription(endpointId: string, sub: WebhookSettings, client: CapabilityCloud) {
    const latest = this.inbox.webhook(endpointId, sub.source);
    if (this.current(sub).client !== client || latest?.subscription_id !== sub.subscription_id || latest.disabling) {
      throw new Error("订阅已切换。");
    }
  }

  async revoke(endpointId: string, source?: string): Promise<void> {
    if (!source) {
      await Promise.all(this.inbox.subscriptions(endpointId).map(sub => this.revoke(endpointId, sub.source)));
      return;
    }
    const sub = this.inbox.webhook(endpointId, source);
    if (!sub) return;
    // Stop local consumption even if the server is offline. Next poll retries deletion.
    this.inbox.unsubscribe(endpointId, sub.subscription_id);
    const { client } = this.current(sub);
    await client.authenticatedJson(`${api}/${sub.subscription_id}`, { method: "DELETE" });
    this.inbox.unsubscribe(endpointId, sub.subscription_id, true);
  }

  async retryRemovals() {
    for (const row of this.inbox.pendingRemovals()) {
      try { await this.revoke(row.endpoint_id, row.source); } catch { /* Keep local tombstone until confirmed. */ }
    }
  }

  /**
   * Handles a live `plugin_webhook:event` WebSocket invalidation pushed by Cloud.
   * Re-reads the changed resource directly from the external source under live local credentials.
   */
  async deliverLiveEvent(
    event: LiveWebhookEventInput,
    resolve: (sub: WebhookSettings) => Promise<{
      endpoint: PlatformEndpoint;
      principal: Pick<PlatformEndpoint, "externalAppId" | "externalActorId">;
      active: () => boolean;
      read: (source: string, resourceId: string) => Promise<NormalizedInboundEvent | null>;
    } | null>,
  ): Promise<{ endpointId: string; accepted: boolean } | null> {
    const sub = this.inbox.webhookBySubscriptionId(event.subscriptionId);
    if (!sub || sub.disabling) return null;

    const status = this.cloud()?.getStatusSnapshot();
    if (!status?.user) return null;
    const origin = status.serverUrl.replace(/\/+$/, "");
    if (sub.cloud_origin !== origin || sub.cloud_user !== status.user.id) return null;

    const dedupeKey = `${sub.subscription_id}:${event.eventId}`;
    if (this.seenEvents.has(dedupeKey)) {
      return { endpointId: sub.endpoint_id, accepted: false };
    }

    const target = await resolve(sub);
    if (!target || !target.active()) return null;
    if (sub.workspace !== target.principal.externalAppId || sub.actor !== target.principal.externalActorId) {
      return null;
    }

    const inbound = await target.read(sub.source, event.resourceId);
    if (!target.active()) return null;
    const latest = this.inbox.webhook(sub.endpoint_id, sub.source);
    if (!latest || latest.disabling || latest.subscription_id !== sub.subscription_id) return null;

    if (this.seenEvents.size >= MAX_SEEN_EVENTS) {
      const oldest = this.seenEvents.values().next().value;
      if (oldest) this.seenEvents.delete(oldest);
    }
    this.seenEvents.add(dedupeKey);

    if (inbound) {
      this.inbox.accept(target.endpoint, [inbound]);
    }
    this.inbox.synced(sub.endpoint_id, sub.subscription_id, true);
    return { endpointId: sub.endpoint_id, accepted: Boolean(inbound) };
  }
}
