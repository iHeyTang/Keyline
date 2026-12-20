import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { AgentStore } from "./store.ts";
import { ConnectorManager } from "./connectors/connector-manager.ts";
import { ExternalConnectorPluginAdapter } from "./connectors/external-connector-adapter.ts";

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

const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const official = join(process.env.KEYLINE_OFFICIAL_PLUGINS_DIR || join(root, "Keyline-Official-Plugins"), "capabilities/notion");
const cloudRoot = [root, resolve(root, "../dev")]
  .map(dir => join(dir, "Keyline-Cloud"))
  .find(dir => existsSync(join(dir, "dist/src/app.js")) &&
    existsSync(join(dir, "dist/src/routes/plugin-webhooks.js")) &&
    existsSync(join(dir, "node_modules/@electric-sql/pglite")));
const available = existsSync(join(official, "bridge.mjs")) && Boolean(cloudRoot);

test("local Cloud + real Notion bridge: opt-in, signed notification, durable readback, overlapping poll, revocation",
  { skip: !available && "Requires built sibling Cloud with dependencies and the Notion bridge" }, async (t) => {
    const dir = fixture(t);
    const { createCloudApp } = await import(pathToFileURL(join(cloudRoot, "dist/src/app.js")).href);
    const { app, close, dbHandle } = await createCloudApp({ config: {
      NODE_ENV: "test", DB_DRIVER: "pglite", PGLITE_DATA_DIR: "memory://", STORAGE_DRIVER: "local",
      LOCAL_STORAGE_DIR: dir, EXPOSE_DEV_EMAIL_CODE: true,
    } });
    t.after(close);
    const email = "test@example.org";
    const otp = await app.inject({ method: "POST", url: "/v1/auth/email/code", payload: { email } });
    const login = await app.inject({ method: "POST", url: "/v1/auth/email/verify", payload: {
      email, code: otp.json().devCode, device: { deviceId: "notion-local", deviceName: "Mac", platform: "darwin", arch: "arm64" },
    } });
    const { tokens, user } = login.json();
    // Newer sibling builds gate webhook subscriptions on personal Cloud.
    // Only seed this disposable, in-memory Cloud fixture.
    const personalCloud = pathToFileURL(join(cloudRoot, "dist/test/personal-cloud-helper.js"));
    if (existsSync(personalCloud)) {
      const { grantPersonalCloud } = await import(personalCloud.href);
      await grantPersonalCloud(dbHandle.db, user.id);
    }
    const workspace = randomUUID();
    const actor = randomUUID();
    const page = { object: "page", id: randomUUID(), last_edited_time: new Date().toISOString(), url: "https://notion.so/x" };
    let reads = 0;
    let polls = 0;
    let leaseBlocked = false;
    const server = createServer((req, res) => {
      if (req.headers.authorization !== "Bearer local-only") return res.writeHead(401).end();
      res.setHeader("content-type", "application/json");
      if (req.url === "/users/me") return res.end(JSON.stringify({ id: actor, bot: { workspace_id: workspace } }));
      if (req.url === "/search") {
        polls++;
        return res.end(JSON.stringify({ results: [page] }));
      }
      if (req.url === "/pages/" + page.id.replaceAll("-", "")) {
        reads++;
        return res.end(JSON.stringify(page));
      }
      res.writeHead(404).end();
    });
    await new Promise((done, reject) => { server.on("error", reject); server.listen(0, "127.0.0.1", done); });
    t.after(() => server.close());
    const client = {
      getStatusSnapshot: () => ({ user, serverUrl: "https://cloud.example.org" }),
      assertCapability: (name) => assert.equal(name, "plugin_webhooks.v1"),
      async authenticatedJson(url, {method, body}) {
        if (leaseBlocked && url.endsWith("/pull")) throw Error("lease conflict");
        const response = await app.inject({ method, url, headers: { authorization: "Bearer " + tokens.accessToken },
          ...(body === undefined ? {} : { payload: body }) });
        assert.equal(response.statusCode, 200, response.body);
        return response.json();
      },
    };
    const store = new AgentStore(dir);
    const manifest = JSON.parse(readFileSync(join(official, "manifest.json"), "utf8"));
    const platform = "ext:" + manifest.slug;
    const plugin = new ExternalConnectorPluginAdapter({
      platform, manifest, packageDir: official, dataDir: dir, connector: manifest.contributes.connectors[0], disableSandbox: true,
    });
    const deliveries = [];
    const manager = new ConnectorManager({
      store: store.connectors, plugins: [plugin], getCapabilityCloud: () => client,
      hostSecretGet: async () => JSON.stringify({ notionToken: "local-only" }),
      onInboundEventObserved: (event) => { deliveries.push(event); },
    });
    t.after(() => { manager.close(); store.close(); });
    const ep = store.connectors.upsertEndpoint({ platform, label: "test", config: {
      notionApiBase: "http://127.0.0.1:" + server.address().port,
    } });
    const subscription = (op) => manager.capabilitySubscription({ slug: manifest.slug, endpointId: ep.id, sourceId: "page.changed", op });
    assert.equal((await subscription("status")).enabled, false);
    const subscriptionInfo = await subscription("enable");
    const url = new URL(subscriptionInfo.url).pathname;
    const token = "secret_" + randomUUID().replaceAll("-", "");
    const verify = await app.inject({ method: "POST", url, payload: { verification_token: token } });
    assert.equal(verify.statusCode, 200);
    assert.equal((await subscription("verify")).verificationToken, token);
    const raw = JSON.stringify({ id: randomUUID(), workspace_id: workspace, type: "page.content_updated",
      entity: { type: "page", id: page.id }, timestamp: page.last_edited_time });
    const deliver = () => app.inject({ method: "POST", url, payload: raw, headers: {
      "content-type": "application/json", "x-notion-signature": "sha256=" + createHmac("sha256", token).update(raw).digest("hex"),
    } });
    assert.equal((await deliver()).statusCode, 200);
    const synced = await subscription("sync");
    assert.equal(synced.verified, true);
    assert.equal(synced.pending, 0);
    assert.equal((await deliver()).statusCode, 200);
    await subscription("sync");
    assert.equal(reads, 1);
    leaseBlocked = true;
    await assert.rejects(subscription("sync"), /lease conflict/);
    assert.equal(polls, 2);
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].externalMessageId, page.id);
    assert.equal(deliveries[0].externalChatId, page.id);
    const priorEventId = "notion:" + page.id + ":" + page.last_edited_time;
    assert.equal(deliveries[0].externalEventId, "feed:" + createHash("sha256")
      .update(JSON.stringify(["page.changed",priorEventId])).digest("hex"));
    assert.equal(deliveries[0].resourceId, page.id.replaceAll("-", ""));
    assert.equal(store.connectors.getCursor(ep.id, "poll_cursor"), page.last_edited_time);
    assert.equal((await subscription("disable")).enabled, false);
    assert.equal((await deliver()).statusCode, 404);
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
