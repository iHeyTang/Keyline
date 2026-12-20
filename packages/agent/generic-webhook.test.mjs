import { providerExports } from "./connectors/provider-test-fixture.mjs";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CapabilityHost } from "./plugins/capability-host.ts";
import { AgentStore } from "./store.ts";
import { ConnectorManager } from "./connectors/connector-manager.ts";

const { webhookBinding, webhookSlug: slug, webhookSource: sourceId } = providerExports("webhook");

const cloud = ["../../../Keyline-Cloud/", "../../../../dev/Keyline-Cloud/"]
  .map(path => new URL(path + "dist/src/app.js", import.meta.url))
  .find(url => existsSync(new URL("./plugins/generic-webhook.js", url)) &&
    existsSync(new URL("../../node_modules/@electric-sql/pglite", url)));

function setup(t, getCapabilityCloud) {
  const dir = mkdtempSync(join(tmpdir(),"keyline-signed-feed-"));
  const store = new AgentStore(dir);
  const deliveries = [];
  const manager = new ConnectorManager({
    store: store.connectors, getCapabilityCloud,
    hostSecretGet: async () => JSON.stringify({ webhookUrl: "https://push.invalid/never-verify-on-enable" }),
    onInboundEventObserved: event => { deliveries.push(event); },
  });
  const host = new CapabilityHost({
    store, connectors:manager, registry:{capabilityManifests:()=>[]}, mcp:{close(){}},
  });
  t.after(() => { host.close(); manager.close(); store.close(); rmSync(dir, { recursive:true, force:true }); });
  return { manager, store, deliveries, dir, host };
}

test("feed subscriptions require explicit setup, are isolated by account and never send a verification message", async t => {
  const { manager, store } = setup(t, () => undefined);
  const endpoint = store.connectors.upsertEndpoint({platform:"webhook",label:"push"});
  const request = { slug, sourceId, endpointId:endpoint.id, op:"enable" };
  await assert.rejects(manager.capabilitySubscription(request), /Polling URL/);
  await assert.rejects(manager.capabilitySubscription({...request,sourceId:"other"}), /不支持/);
  await assert.rejects(manager.capabilitySubscription({...request,slug:"other"}), /不支持/);
  const feed = store.connectors.upsertEndpoint({platform:"webhook",label:"feed",config:{pollUrl:"https://feed.invalid/items"}});
  await assert.rejects(manager.capabilitySubscription({...request,endpointId:feed.id}), /请登录/);
  const { plugin } = webhookBinding(manager);
  assert.equal(plugin.identities.find(item => item.endpointId === feed.id).connected,true);
  assert.equal(plugin.identities.find(item => item.endpointId === endpoint.id).connected,false);
  assert.equal(plugin.eventSources[0].id,sourceId);
  assert.equal(plugin.actions.length,0);
  const webhook = manager.listPlatformCatalog({ includeSidecarProbe: false }).find(item => item.platform === "webhook");
  assert.equal(webhook.secretFields.some(field => field.required), false);
  assert.equal(plugin.eventSources[0].delivery.includes("webhook"),true);
  assert.equal(JSON.stringify(plugin).includes("feed.invalid"),false);
});

test("local Cloud + generic feed: signed readback, retries, history, replay, multi-account fencing and offline removal",
  {skip:!cloud && "Requires a built sibling Cloud with signed feed support"}, async t => {
    let client;
    const { host, store, deliveries, dir } = setup(t, () => client);
    const { createCloudApp } = await import(cloud.href);
    const { app, close, dbHandle } = await createCloudApp({config:{
      NODE_ENV:"test", DB_DRIVER:"pglite", PGLITE_DATA_DIR:"memory://", STORAGE_DRIVER:"local",
      LOCAL_STORAGE_DIR:dir, EXPOSE_DEV_EMAIL_CODE:true,
    }});
    t.after(close);
    const email = "feed@example.org";
    const otp = await app.inject({method:"POST",url:"/v1/auth/email/code",payload:{ email }});
    const login = await app.inject({method:"POST",url:"/v1/auth/email/verify",payload:{
      email, code:otp.json().devCode, device:{deviceId:"feed-local",deviceName:"Test",platform:"darwin",arch:"arm64"},
    }});
    const {tokens,user} = login.json();
    // Newer sibling builds gate webhook subscriptions on personal Cloud.
    // Only seed this disposable, in-memory Cloud fixture.
    const personalCloud = new URL("../test/personal-cloud-helper.js", cloud);
    if (existsSync(personalCloud)) {
      const { grantPersonalCloud } = await import(personalCloud.href);
      await grantPersonalCloud(dbHandle.db, user.id);
    }
    let account = user;
    let writes = 0;
    const items = [];
    const pollUrl = "https://feed.invalid/private-feed";
    t.mock.method(globalThis, "fetch", async (url, options) => {
      if (options.method !== "GET") writes++;
      assert.ok(url === pollUrl || url === pollUrl + "/other");
      assert.equal(options.redirect, "error");
      return Response.json({items});
    });
    const endpoint = store.connectors.upsertEndpoint({platform:"webhook",label:"Feed",config:{pollUrl}});
    const desktop = await host.handle("plugin_capability_list",{});
    const declared = desktop.plugins.find(plugin => plugin.slug === slug);
    assert.equal(declared.identities[0].endpointId,endpoint.id);
    assert.equal(declared.eventSources[0].id,sourceId);
    await assert.rejects(host.handle("plugin_capability_subscription",{
      slug,sourceId,endpointId:"unrelated",op:"enable",
    }),/事件源与账号不匹配/);
    const request = (op,receipt) => host.handle("plugin_capability_subscription",{
      slug,sourceId,endpointId:endpoint.id,op,receipt,
    });
    assert.equal((await request("status")).enabled,false);
    await request("sync");
    client = {
      getStatusSnapshot: () => ({ user:account, serverUrl:"https://cloud.example.org" }),
      assertCapability: name => assert.equal(name,"plugin_webhooks.v1"),
      async authenticatedJson(url,{method,body}) {
        assert.doesNotMatch(JSON.stringify(body ?? {}), /private-feed|127\.0\.0\.1|push.invalid/);
        const response = await app.inject({method,url,headers:{authorization:"Bearer " + tokens.accessToken},
          ...(body === undefined ? {} : {payload:body})});
        assert.equal(response.statusCode,200);
        return response.json();
      },
    };
    const active = await request("enable");
    assert.equal(active.supportsHistory,true);
    assert.equal(active.usesSigningKey,true);
    assert.equal(writes,0);
    const url = new URL(active.url).pathname;
    const token = (await request("verify")).verificationToken;
    const raw = JSON.stringify({id:"event-573",resourceId:"resource-42",timestamp:new Date().toISOString(),text:"never accepted"});
    const send = () => app.inject({method:"POST",url,payload:raw,headers:{
      "content-type":"application/json", "x-keyline-signature":"sha256=" + createHmac("sha256",token).update(raw).digest("hex"),
    }});
    assert.equal((await send()).statusCode,200);
    assert.equal((await send()).statusCode,200);
    await assert.rejects(request("sync"), /未能回读/);
    assert.equal(deliveries.length,0);
    items.push({id:"resource-42",text:"read from local feed"});
    const sync = await request("sync");
    assert.equal(sync.verified,true);
    assert.equal(deliveries.length,1);
    assert.equal(deliveries[0].text,"read from local feed");
    const {history} = await request("history");
    assert.equal(history.length,1);
    assert.deepEqual({...history[0],receipt:"opaque",receivedAt:0},
      {receipt:"opaque",receivedAt:0,acknowledged:true,attempts:2,replays:0});
    assert.doesNotMatch(JSON.stringify(history), /event-573|resource-42|never accepted|private-feed/);
    const {receipt} = history[0];
    await assert.rejects(request("replay","invalid"),/无效回执/);
    account = { id:"other" };
    await assert.rejects(request("replay",receipt),/切换回/);
    account = user;
    const replay = await request("replay",receipt);
    assert.equal(replay.history[0].acknowledged,false);
    await request("sync");
    assert.equal((await request("history")).history[0].replays,1);
    assert.equal(deliveries.length,1);
    store.connectors.upsertEndpoint({platform:"webhook",endpointId:endpoint.id,label:"Feed",config:{pollUrl:pollUrl + "/other"}});
    await assert.rejects(request("replay",receipt),/订阅源已变更/);
    const connected = client;
    client = undefined;
    await assert.rejects(request("disable"),/请登录/);
    const disabled = await request("status");
    assert.equal(disabled.pendingRemoval,true);
    assert.equal(disabled.enabled,false);
    client = connected;
    assert.equal((await request("disable")).pendingRemoval,undefined);
    assert.equal((await send()).statusCode,404);
    client = undefined;
    items.push({id:"resource-43",text:"offline"});
    await request("sync");
    assert.equal(deliveries.at(-1).text,"offline");
    assert.equal(writes,0);
  });
