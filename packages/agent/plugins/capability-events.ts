import type { KeylineCloudService } from "../keyline-cloud.ts";
import type { ConnectorInbox, WebhookSettings } from "../connectors/connector-inbox.ts";
import type { NormalizedInboundEvent, PlatformEndpoint } from "../connectors/types.ts";

export type CapabilityCloud = Pick<KeylineCloudService, "assertCapability" | "authenticatedJson" | "getStatusSnapshot">;
const api = "/v1/plugin-webhooks";
const protocol = "plugin_webhooks.v1";

interface Batch {
  lease: string;
  expiresAt: number;
  verified: boolean;
  events: { id: string; resourceId: string }[];
}

/** Cloud carries signed invalidations, never connector credentials, OAuth grants or document bodies. */
export class CapabilityWebhooks {
  private readonly inbox: ConnectorInbox;
  private readonly cloud: () => CapabilityCloud | undefined;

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
    const { id } = await client.authenticatedJson<{id:string}>(api, {
      method: "POST", body: { slug, source, workspace, actor },
    });
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("无效订阅地址。");
    this.inbox.subscribe(endpoint.id, { subscription_id: id, cloud_user: user, cloud_origin: origin, source, workspace, actor });
  }

  async verify(endpointId: string, source?: string) {
    const sub = this.inbox.webhook(endpointId, source);
    if (!sub || sub.disabling) throw new Error("请先启用云端订阅。");
    const { client } = this.current(sub);
    const { verificationToken } = await client.authenticatedJson<{verificationToken:string}>(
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

  async history(endpointId: string, source: string, replayReceipt?: string) {
    const sub = this.inbox.webhook(endpointId, source);
    if (!sub || sub.disabling) throw new Error("订阅已停用。");
    const { client } = this.current(sub);
    const path = api + "/" + sub.subscription_id;
    if (replayReceipt !== undefined) {
      if (!/^[0-9a-f]{64}$/.test(replayReceipt)) throw new Error("无效回执。");
      await client.authenticatedJson(path + "/replay", { method: "POST", body: { receipt: replayReceipt } });
    }
    const result = await client.authenticatedJson<{ events: {
      receipt:string; receivedAt:number|string; acknowledgedAt:number|string|null; attempts:number; replays:number;
    }[] }>(path + "/history", { method: "POST" });
    this.assertCurrentSubscription(endpointId, sub, client);
    return result.events.filter(event => /^[a-f0-9]{64}$/.test(event.receipt)).map(event => ({
      receipt:event.receipt, receivedAt:Number(event.receivedAt), acknowledged: Boolean(event.acknowledgedAt),
      attempts:Number(event.attempts), replays:Number(event.replays),
    }));
  }

  async retryRemovals() {
    for (const row of this.inbox.pendingRemovals()) {
      try { await this.revoke(row.endpoint_id, row.source); } catch { /* Keep local tombstone until confirmed. */ }
    }
  }

  async receive(
    endpoint: PlatformEndpoint,
    current: () => boolean,
    read: (source: string, resourceId: string) => Promise<NormalizedInboundEvent | null>,
    principal: Pick<PlatformEndpoint, "externalAppId" | "externalActorId"> = endpoint,
  ) {
    const leases: {valid:()=>boolean; failed:boolean}[] = [];
    for (const sub of this.inbox.subscriptions(endpoint.id)) {
      const lease = await this.receiveSource(endpoint, current, read, sub.source, principal);
      if (lease) leases.push(lease);
    }
    return { valid: () => leases.every(lease => lease.valid()), failed: leases.some(lease => lease.failed) };
  }

  private async receiveSource(
    endpoint: PlatformEndpoint,
    current: () => boolean,
    read: (source: string, resourceId: string) => Promise<NormalizedInboundEvent | null>,
    source: string,
    principal: Pick<PlatformEndpoint, "externalAppId" | "externalActorId">,
  ) {
    const sub = this.inbox.webhook(endpoint.id, source);
    if (!sub) return;
    if (sub.disabling) {
      await this.revoke(endpoint.id, source);
      return;
    }
    if (sub.workspace !== principal.externalAppId || sub.actor !== principal.externalActorId) throw new Error("工作区变更，已暂停原订阅。");
    const { client } = this.current(sub);
    const path = `${api}/${sub.subscription_id}`;
    const batch = await client.authenticatedJson<Batch>(path + "/pull", { method: "POST" });
    const valid = () => {
      const active = this.inbox.webhook(endpoint.id, source);
      return current() && active?.subscription_id === sub.subscription_id && !active.disabling &&
        this.current(sub).client === client && Date.now() < batch.expiresAt - 1000;
    };
    const ack: string[] = [];
    const visited = new Set<string>();
    let failed = false;
    for (const item of batch.events) {
      if (!valid()) throw new Error("订阅已停用或接收租约失效。");
      if (!visited.has(item.resourceId)) {
        try {
          // A changed/deleted resource is always re-read under the live account scope.
          const event = await read(sub.source, item.resourceId);
          if (!valid()) throw new Error("订阅已停用或接收租约失效。");
          if (event) this.inbox.accept(endpoint, [event]);
          visited.add(item.resourceId);
        } catch {
          failed = true;
          continue;
        }
      }
      ack.push(item.id);
    }
    if (!valid()) throw new Error("订阅已停用或接收租约失效。");
    if (ack.length) {
      await client.authenticatedJson(path + "/ack", { method: "POST", body: { ids: ack, lease: batch.lease } });
    }
    if (!failed) this.inbox.synced(endpoint.id, sub.subscription_id, batch.verified);
    return { valid, failed };
  }
}
