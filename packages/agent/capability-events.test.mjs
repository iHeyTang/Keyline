import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentStore } from "./store.ts";
import { ConnectorManager } from "./connectors/connector-manager.ts";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-event-tests-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function inbound(ep, id = "event-one") {
  return { externalEventId: id, endpointId: ep.id, platform: ep.platform, sourceKind: "feed", text: "sample",
    externalChatId: "page", mentions: [], mentionsBotSelf: false, mentionsAll: false, timestamp: Date.now() };
}

test("connector batch and both cursors roll back together, retry survives restart and receipts lose their payload", async (t) => {
  const dir = fixture(t);
  const seed = new AgentStore(dir);
  const ep = seed.connectors.upsertEndpoint({ platform: "webhook", label: "feed" });
  seed.connectors.setCursor(ep.id, "poll_cursor", "before");
  const first = inbound(ep);
  const second = inbound(ep, "two");
  assert.throws(() => seed.connectors.inbox.accept(ep, [first], () => {
    seed.connectors.setCursor(ep.id, "poll_cursor", "partial");
    throw Error("interrupted");
  }), /interrupted/);
  assert.equal(seed.connectors.getCursor(ep.id, "poll_cursor"), "before");
  assert.deepEqual(seed.connectors.inbox.pending(ep.id), []);
  let deliveries = 0;
  const manager = new ConnectorManager({
    store: seed.connectors,
    plugins: [{ platform: ep.platform, async poll(ctx) {
      assert.equal(ctx.getCursor("poll_cursor"), "before");
      ctx.setCursor("poll_cursor", "after");
      ctx.setCursor("poll_page", "cursor");
      assert.equal(ctx.getCursor("poll_page"), "cursor");
      return [first, second, first];
    } }],
    onInboundEventObserved: async (obs) => {
      assert.equal(seed.connectors.getCursor(ep.id, "poll_cursor"), "after");
      if (obs.externalEventId === "event-one") throw Error("watch offline");
      deliveries++;
    },
  });
  await assert.rejects(manager.pollEndpointOnce(ep.id), /重试/);
  assert.equal(deliveries, 1);
  assert.deepEqual({ ...seed.connectors.inbox.stats(ep.id) }, { pending: 1, failed: 1 });
  manager.close();
  seed.close();
  const resumed = new AgentStore(dir);
  t.after(() => resumed.close());
  const retry = new ConnectorManager({
    store: resumed.connectors,
    plugins: [{ platform: ep.platform, async poll(ctx) {
      assert.equal(ctx.getCursor("poll_cursor"), "after");
      assert.equal(ctx.getCursor("poll_page"), "cursor");
      ctx.setCursor("poll_page", "");
      return [first, second];
    } }],
    onInboundEventObserved: async () => { deliveries++; },
  });
  t.after(() => retry.close());
  resumed.connectors.inbox.retryNow(ep.id);
  await retry.pollEndpointOnce(ep.id);
  assert.equal(deliveries, 2);
  assert.equal(resumed.connectors.getCursor(ep.id, "poll_page"), "");
  assert.equal(resumed.db.prepare("SELECT COUNT(*) n FROM connector_inbox WHERE payload IS NOT NULL").get().n, 0);
  resumed.connectors.deleteEndpoint(ep.id);
  assert.equal(resumed.db.prepare("SELECT COUNT(*) n FROM connector_inbox").get().n, 0);
});

test("scheduled refresh shares an in-flight poll, and cancellation or provider failure does not save a cursor", async (t) => {
  const store = new AgentStore(fixture(t));
  const ep = store.connectors.upsertEndpoint({ platform: "webhook", label: "feed" });
  const stop = new AbortController();
  let calls = 0;
  let observed = 0;
  const manager = new ConnectorManager({
    onInboundEventObserved: () => { observed++; },
    store: store.connectors, plugins: [{ platform: ep.platform, async poll(ctx) {
      ctx.setCursor("poll_cursor", "unconfirmed");
      if (++calls === 1) throw Error("request failed");
      stop.abort();
      return [inbound(ep)];
    } }],
  });
  t.after(() => { manager.close(); store.close(); });
  const result = await Promise.allSettled([manager.pollEndpointOnce(ep.id), manager.pollEndpointOnce(ep.id)]);
  assert.equal(calls, 1);
  assert.deepEqual(result.map(r => r.status), ["rejected", "rejected"]);
  assert.equal(await manager.pollEndpointOnce(ep.id, stop.signal), 0);
  assert.equal(store.connectors.getCursor(ep.id, "poll_cursor"), null);
  assert.deepEqual(store.connectors.inbox.pending(ep.id), []);
  await assert.rejects(manager.invokeCapability(ep.id, "ext:other", {}), /平台/);
  await manager.handleInboundEvent({ ...inbound(ep), sourceKind: "group" });
  assert.equal(observed, 0, "unbound groups must not bypass observation scope");
});

test("version watermarks and completed rules survive restarts, equal IDs in other sources remain independent", t => {
  const dir = fixture(t);
  const store = new AgentStore(dir);
  const ep = store.connectors.upsertEndpoint({platform:"ext:test",label:"test"});
  const first = {...inbound(ep),sourceId:"alpha",resourceId:"ref",resourceVersion:2};
  const second = {...first,sourceId:"beta"};
  const inbox = store.connectors.inbox;
  inbox.accept(ep,[first,second,{...first,externalEventId:"older",resourceVersion:1}]);
  const jobs = inbox.pending(ep.id);
  assert.equal(jobs.length,2);
  assert.notEqual(jobs[0].event_id,jobs[1].event_id);
  inbox.flowDelivery(ep.id,jobs[0].event_id).complete("rule-a");
  store.close();
  const next = new AgentStore(dir);
  t.after(() => next.close());
  const resumed = next.connectors.inbox;
  assert.equal(resumed.flowDelivery(ep.id,jobs[0].event_id).completed("rule-a"),true);
  assert.equal(resumed.flowDelivery(ep.id,jobs[1].event_id).completed("rule-a"),false);
  resumed.accept(ep,[{...first,externalEventId:"older",resourceVersion:1}]);
  assert.equal(resumed.pending(ep.id).length,2);
  resumed.accept(ep,[{...first,externalEventId:"newer",resourceVersion:3}]);
  assert.equal(resumed.isCurrent(first),false);
  assert.equal(resumed.isCurrent(second),true);
});

test("plugin removal revokes all cloud subscriptions after offline restart without relying on a poll worker", async t => {
  const { CapabilityWebhooks } = await import("./plugins/capability-events.ts");
  const dir = fixture(t);
  const store = new AgentStore(dir);
  const ep = store.connectors.upsertEndpoint({platform:"ext:generic",label:"test"});
  const sub = {workspace:"space",actor:"account",cloud_origin:"https://example.org", cloud_user:"owner"};
  for(const source of ["issue.changed","file.created"]) store.connectors.inbox.subscribe(ep.id,{...sub,source,subscription_id:source});
  const manager = new ConnectorManager({store:store.connectors,plugins:[]});
  await manager.unregisterPlugin(ep.platform);
  assert.equal(store.connectors.inbox.pendingRemovals().length,2);
  manager.close();
  store.close();
  const restored = new AgentStore(dir);
  t.after(() => restored.close());
  const deleted = [];
  let owner = "other";
  const hooks = new CapabilityWebhooks(restored.connectors.inbox,()=>({
    assertCapability:()=>{},getStatusSnapshot:()=>({serverUrl:sub.cloud_origin,user:{id:owner}}),
    authenticatedJson:async (url,{method})=>{assert.equal(method,"DELETE");deleted.push(url);}
  }));
  await hooks.retryRemovals();
  assert.deepEqual(deleted,[]);
  owner = "owner";
  await hooks.retryRemovals();
  assert.equal(deleted.length,2);
  assert.equal(restored.connectors.inbox.pendingRemovals().length,0);
});
