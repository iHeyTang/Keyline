import type { DatabaseSync } from "node:sqlite";
import type { NormalizedInboundEvent, PlatformEndpoint } from "./types.ts";

// Poll and push deliveries use the same endpoint-scoped id as external_events.
// Finished rows are short-lived receipts with *no* content. In-flight rows
// keep just the normalized event so restart does not need another API call.
export const CONNECTOR_INBOX_SQL = `
  CREATE TABLE IF NOT EXISTS connector_inbox (
    endpoint_id TEXT NOT NULL REFERENCES platform_endpoints(id) ON DELETE CASCADE,
    event_id TEXT NOT NULL,
    payload TEXT,
    observed INTEGER NOT NULL DEFAULT 0,
    received_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    retry_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(endpoint_id, event_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS connector_inbox_retry_idx
    ON connector_inbox(endpoint_id, retry_at, received_at) WHERE payload IS NOT NULL;
  CREATE TABLE IF NOT EXISTS connector_webhooks (
    endpoint_id TEXT PRIMARY KEY REFERENCES platform_endpoints(id) ON DELETE CASCADE,
    subscription_id TEXT NOT NULL,
    cloud_origin TEXT NOT NULL,
    cloud_user TEXT NOT NULL,
    workspace TEXT NOT NULL,
    actor TEXT NOT NULL,
    source TEXT NOT NULL,
    last_sync_at INTEGER,
    verified INTEGER NOT NULL DEFAULT 0,
    disabling INTEGER NOT NULL DEFAULT 0
  ) STRICT;
`;

export interface WebhookSettings {
  subscription_id: string;
  cloud_origin: string;
  cloud_user: string;
  workspace: string;
  actor: string;
  source: string;
  verified: number;
  disabling: number;
  last_sync_at: number | null;
}

export class ConnectorInbox {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** Never advance an endpoint cursor independently of the corresponding batch. */
  accept(
    endpoint: PlatformEndpoint,
    events: readonly NormalizedInboundEvent[],
    commitCursors: () => void = () => {},
    now = Date.now(),
  ) {
    this.db.exec("SAVEPOINT keyline_connector_receive");
    try {
      const insert = this.db.prepare(`
        INSERT INTO connector_inbox(endpoint_id,event_id,payload,received_at)
        SELECT ?,?,?,? WHERE NOT EXISTS (
          SELECT 1 FROM external_events WHERE endpoint_id=? AND external_event_id=?
        ) ON CONFLICT(endpoint_id,event_id) DO NOTHING
      `);
      for (const event of events) {
        if (event.platform !== endpoint.platform || event.endpointId !== endpoint.id || !event.externalEventId) {
          throw new Error("拒绝接收来自其他连接的事件。");
        }
        insert.run(endpoint.id, event.externalEventId, JSON.stringify({ ...event, rawContent: undefined }),
          now, endpoint.id, event.externalEventId);
      }
      commitCursors();
      this.db.prepare("DELETE FROM connector_inbox WHERE endpoint_id=? AND payload IS NULL AND received_at<?")
        .run(endpoint.id, now - 7 * 86400_000);
      this.db.exec("RELEASE keyline_connector_receive");
    } catch (err) {
      this.db.exec("ROLLBACK TO keyline_connector_receive; RELEASE keyline_connector_receive");
      throw err;
    }
  }

  pending(endpointId: string, now = Date.now()) {
    return this.db.prepare(`SELECT event_id, payload, observed, attempts FROM connector_inbox
      WHERE endpoint_id=? AND payload IS NOT NULL AND retry_at<=? ORDER BY received_at, rowid LIMIT 500`)
      .all(endpointId, now) as { event_id: string; payload: string; observed: number; attempts: number }[];
  }

  observe(endpointId: string, eventId: string) {
    this.db.prepare("UPDATE connector_inbox SET observed=1 WHERE endpoint_id=? AND event_id=?").run(endpointId, eventId);
  }

  complete(endpointId: string, eventId: string) {
    this.db.prepare("UPDATE connector_inbox SET payload=NULL WHERE endpoint_id=? AND event_id=?").run(endpointId, eventId);
  }

  retry(endpointId: string, eventId: string, attempts: number) {
    // Do not persist exception strings, which could include credentials or response bodies.
    const next = Date.now() + Math.min(3600_000, 5000 * 2 ** Math.min(10, attempts));
    this.db.prepare("UPDATE connector_inbox SET attempts=attempts+1, retry_at=? WHERE endpoint_id=? AND event_id=?")
      .run(next, endpointId, eventId);
  }

  retryNow(endpointId: string) {
    this.db.prepare("UPDATE connector_inbox SET retry_at=0 WHERE endpoint_id=? AND payload IS NOT NULL").run(endpointId);
  }

  stats(endpointId: string) {
    return this.db.prepare(`SELECT count(*) pending, count(*) FILTER (WHERE attempts>0) failed
      FROM connector_inbox WHERE endpoint_id=? AND payload IS NOT NULL`).get(endpointId) as {pending:number;failed:number};
  }

  webhook(endpointId: string) {
    return this.db.prepare("SELECT * FROM connector_webhooks WHERE endpoint_id=?").get(endpointId) as WebhookSettings | undefined;
  }

  subscribe(endpointId: string, value: Pick<WebhookSettings,"subscription_id"|"cloud_origin"|"cloud_user"|"workspace"|"actor"|"source">) {
    this.db.prepare(`INSERT INTO connector_webhooks(endpoint_id,subscription_id,cloud_origin,cloud_user,workspace,actor,source)
      VALUES(?,?,?,?,?,?,?)`).run(endpointId, value.subscription_id, value.cloud_origin, value.cloud_user, value.workspace, value.actor, value.source);
  }

  synced(endpointId: string, id: string, verified: boolean) {
    this.db.prepare(`UPDATE connector_webhooks SET last_sync_at=?, verified=?
      WHERE endpoint_id=? AND subscription_id=? AND disabling=0`).run(Date.now(), +verified, endpointId, id);
  }

  unsubscribe(endpointId: string, id: string, confirmed = false) {
    this.db.prepare(confirmed
      ? "DELETE FROM connector_webhooks WHERE endpoint_id=? AND subscription_id=?"
      : "UPDATE connector_webhooks SET disabling=1 WHERE endpoint_id=? AND subscription_id=?").run(endpointId, id);
  }
}
