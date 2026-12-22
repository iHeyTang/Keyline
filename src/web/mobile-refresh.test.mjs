import assert from "node:assert/strict";
import test from "node:test";
import { CloudWebBridge } from "./cloud-bridge.ts";
import { affectsMobileView, mobileRefreshQueue } from "./mobile/mobile-refresh.ts";
import { mobileBundleReader } from "./mobile/mobile-bundle-reader.ts";
import { MobileWorkspaceBundleCache } from "../shared/mobile-workspace-bundle.ts";

const tick = () => new Promise(resolve => setImmediate(resolve));

test("direct mobile updates are scoped once, desktop compatibility events stop on a change of viewer or socket", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const original = globalThis.window;
  const b = new CloudWebBridge();
  globalThis.window = { setTimeout, clearTimeout, location: new URL("https://cloud.test/app/") };
  t.after(() => { globalThis.window = original; });
  b.getWorkstation = () => ({ workstation: { deviceId: "mac" } });
  const changes = [];
  b.addEventListener("cloud-workspace-updated", () => changes.push("workspace"));
  b.addEventListener("conversation-updated", payload => changes.push(payload.channelId));
  const notify = () => b.peers.options.event({
    type: "rpc:event", event: "conversation-updated", sourceDeviceId: "mac", payload: { channelId: "other" },
  });
  b.setMobileViewer(true);
  notify();
  t.mock.timers.tick(500);
  assert.deepEqual(changes, ["other"]);
  b.setMobileViewer(false);
  notify();
  t.mock.timers.tick(500);
  assert.deepEqual(changes, ["other", "other", "workspace"]);
  notify();
  b.setMobileViewer(true);
  t.mock.timers.tick(500);
  b.setMobileViewer(false);
  notify();
  b.disconnectRealtime();
  t.mock.timers.tick(500);
  assert.deepEqual(changes, ["other", "other", "workspace", "other", "other"]);
});

test("list refreshes on any channel while chat and task details ignore other channels and retain reconnect", () => {
  const list = { kind: "workspace" };
  const chat = { kind: "chat", channelId: "qa" };
  const task = { kind: "matter", taskId: "selected", channelId: "qa" };
  for (const event of [{ channelId: "else" }, { channelIds: ["else"] }, { matterIds: ["other"] }]) {
    assert.ok(affectsMobileView(list, event));
    assert.equal(affectsMobileView(chat, event), false);
    assert.equal(affectsMobileView(task, event), false);
  }
  for (const view of [chat, task, list]) {
    for (const event of [{ channelId: "qa" }, { channelIds: ["qa"] }, { changedTypes: ["reconnect"] }, {}]) {
      assert.ok(affectsMobileView(view, event));
    }
  }
  assert.ok(affectsMobileView(task, { matterIds: ["selected"], channelIds: ["other"] }));
  assert.equal(affectsMobileView(task, { matterIds: ["other"], channelIds: ["qa"] }), false);
});

test("a burst during a slow read yields one serial trailing read including the final update", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls = [];
  const gate = Promise.withResolvers();
  let version = 0;
  const queue = mobileRefreshQueue(async silent => {
    calls.push([silent, version]);
    if (calls.length === 1) await gate.promise;
  }, 300);
  const done = queue.now();
  for (let i = 1; i <= 20; i++) {
    version = i;
    queue.schedule();
    t.mock.timers.tick(120);
  }
  assert.deepEqual(calls, [[true, 0]]);
  const waiting = queue.now(false);
  gate.resolve();
  await Promise.all([done, waiting]);
  t.mock.timers.tick(2000);
  assert.deepEqual(calls, [[true, 0], [false, 20]]);
  queue.schedule();
  queue.cancel();
  t.mock.timers.tick(2000);
  assert.equal(calls.length, 2);
  await queue.now();
  assert.equal(calls.length, 3);
});

test("a manual read folds a scheduled refresh, and a later change is delivered after the read", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let count = 0;
  const queue = mobileRefreshQueue(async () => { count++; }, 800);
  queue.schedule();
  t.mock.timers.tick(500);
  await queue.now();
  t.mock.timers.tick(801);
  assert.equal(count, 1);
  queue.schedule();
  t.mock.timers.tick(400);
  queue.schedule();
  t.mock.timers.tick(400);
  await tick();
  assert.equal(count, 2);
});

test("the list reader applies real deltas, reuses the last valid version and clears state on device or organization change", async () => {
  const cache = new MobileWorkspaceBundleCache(value => value);
  const calls = [];
  let names = ["A", "B"];
  const reader = mobileBundleReader(async args => {
    calls.push(args);
    return cache.respond({ activeOrgId: args.orgId ?? "one", agents: names.map(id => ({ id })) }, args.mobileVersion, "host");
  });
  const initial = await reader.load(null);
  assert.deepEqual(calls[0], { mobile: true, includeSnapshot: false, conversationPage: true });
  assert.equal(await reader.load("one"), undefined);
  assert.equal(calls[1].mobileVersion, initial.mobileVersion);
  names = ["B", "C"];
  const changed = await reader.load("one");
  assert.deepEqual(changed.agents, [{ id: "B" }, { id: "C" }]);
  assert.equal(calls[2].mobileVersion, initial.mobileVersion);
  assert.equal((await reader.load("two")).activeOrgId, "two");
  assert.equal(calls[3].mobileVersion, undefined);
  reader.clear();
  await reader.load("two");
  assert.equal(calls[4].mobileVersion, undefined);
});

test("a stale reply cannot overwrite a new organization and malformed patches request a full summary once", async () => {
  const gate = Promise.withResolvers();
  const calls = [];
  const reader = mobileBundleReader(async args => {
    calls.push(args);
    if (args.orgId === "old") return gate.promise;
    if (args.mobileVersion) return { mobileBase: "wrong", mobileVersion: "v3", mobileRows: {} };
    return { activeOrgId: "new", mobileVersion: "v2", agents: [] };
  });
  const stale = reader.load("old");
  reader.clear();
  await reader.load("new");
  gate.resolve({ activeOrgId: "old", mobileVersion: "v1" });
  assert.equal(await stale, undefined);
  assert.equal((await reader.load("new")).activeOrgId, "new");
  assert.deepEqual(calls.map(c => c.mobileVersion), [undefined, undefined, "v2", undefined]);
});

test("legacy summary fallback strips unused desktop content without retrying unrelated network failures", async () => {
  const calls = [];
  const reader = mobileBundleReader(async args => {
    calls.push(args);
    if (args.mobile) throw Object.assign(new Error("unsupported field"), { status: 400 });
    return { activeOrgId: "one", agents: [{ id: "a" }], documents: [{ content: "not for UI" }] };
  });
  const first = await reader.load("one");
  assert.deepEqual(first.agents, [{ id: "a" }]);
  assert.equal(first.documents, undefined);
  assert.deepEqual(calls[1], { conversationPage: true, includeSnapshot: false, orgId: "one" });
  let n = 0;
  const unavailable = mobileBundleReader(async () => { n++; throw new Error("unavailable"); });
  await assert.rejects(unavailable.load("one"), /unavailable/);
  assert.equal(n, 1);
});
