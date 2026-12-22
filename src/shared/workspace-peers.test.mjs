import test from "node:test";
import assert from "node:assert/strict";
import { WorkspacePeers, PEER_CAPABILITY, RECEIPT_METHOD } from "./workspace-peers.ts";

const supported = { deviceId: "mac", online: true, capabilities: { supportedFeatures: [PEER_CAPABILITY] } };
const welcome = { capabilities: [PEER_CAPABILITY], workspaceIceServers: [] };
const flush = () => new Promise(resolve => setImmediate(resolve));

// Run the real state machines over controlled, ordered transports. Deliberately
// separate request delivery, execution and receipt to exercise each boundary.
function setup(t) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] });
  const state = { signals: [], executions: [], http: [], events: [], refresh: [], allow: true };
  const endpoints = {};
  function options(name, other) {
    return {
      create: callbacks => {
        const link = {
          offer: async () => "offer", answer: async () => "answer",
          async accept() { callbacks.onOpen(); },
          close() { callbacks.onClose(); },
          setAwaitingReply(waiting) { state.waiting = waiting; },
          send(text) {
            if (state.block === JSON.parse(text).type) return true;
            const target = endpoints[other].callbacks;
            queueMicrotask(() => target.onMessage(text));
            return true;
          },
        };
        endpoints[name] = { callbacks, link };
        return link;
      },
      signal: signal => {
        state.signals.push(signal.kind);
        if (state.ignore !== signal.kind) queueMicrotask(() => state[other].handleSignal({ ...signal, sourceDeviceId: name }));
        return true;
      },
      allowed: () => state.allow,
      refresh: device => state.refresh.push(device),
      event: frame => state.events.push(frame),
    };
  }
  state.viewer = new WorkspacePeers(options("viewer", "mac"));
  state.mac = new WorkspacePeers({
    ...options("mac", "viewer"),
    execute: async (from, id, method, args) => {
      state.executions.push({ from, method, args });
      if (args.reject) throw new Error("rejected once");
      return state.gate?.promise ?? { method, from };
    },
  });
  state.relay = async (name, args) => {
    state.http.push(name);
    if (name === RECEIPT_METHOD) return state.mac.receipt(args);
    return { method: name, from: "relay" };
  };
  state.request = (name, args = {}) => state.viewer.request("mac", name, args, state.relay) ?? state.relay(name, args);
  state.drop = () => endpoints.viewer.link.close();
  state.open = async () => {
    state.viewer.select(supported);
    t.mock.timers.tick(1);
    await flush();
    assert.ok(state.viewer.isDirect("mac"));
  };
  state.viewer.configure(welcome);
  state.mac.configure(welcome);
  t.after(() => { state.viewer.reset(); state.mac.reset(); });
  return state;
}

test("old servers, offline or old hosts, missing entitlement and stalled negotiation keep relay working", async t => {
  const s = setup(t);
  s.viewer.configure({});
  s.viewer.select(supported);
  t.mock.timers.tick(10);
  s.viewer.configure(welcome);
  for (const device of [{ ...supported, online: false }, { ...supported, capabilities: {} }]) {
    s.viewer.select(device);
    t.mock.timers.tick(10);
  }
  s.allow = false;
  s.viewer.select(supported);
  t.mock.timers.tick(10);
  assert.deepEqual(s.signals, []);
  s.allow = true;
  s.ignore = "answer";
  s.viewer.select(supported);
  assert.equal((await s.request("snapshot")).from, "relay");
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(s.signals, ["offer", "answer"]);
  assert.equal((await s.request("snapshot")).from, "relay");
  t.mock.timers.tick(25_000);
  await flush();
  assert.ok(s.signals.includes("close"));
  assert.equal(s.refresh.length, 0);
});

test("switches only after handshake, keeps approvals on relay and events in one path, then reconnects", async t => {
  const s = setup(t);
  await s.open();
  assert.deepEqual(await s.request("channel_workspace_bundle"), {
    method: "channel_workspace_bundle", from: "viewer", workspaceOffline: false,
  });
  assert.equal((await s.request("approval_resolve")).from, "relay");
  assert.equal(s.viewer.request("other", "snapshot", {}, s.relay), undefined);
  assert.equal(s.mac.publish(2, "agent-delta", {}), false);
  assert.equal(s.mac.publish(1, "agent-event", { channelId: "work", messages: ["private"] }), true);
  await flush();
  assert.deepEqual(s.events, [{ type: "rpc:event", event: "conversation-updated", sourceDeviceId: "mac", payload: { channelId: "work" } }]);
  s.block = "reply";
  const first = s.request("artifact_read");
  await flush();
  s.drop();
  assert.equal((await first).from, "relay");
  assert.deepEqual(s.refresh, ["mac"]);
  assert.equal((await s.request("snapshot")).from, "relay");
  s.block = "";
  t.mock.timers.tick(4001);
  await flush();
  assert.equal((await s.request("snapshot")).from, "viewer");
  assert.deepEqual(s.http, ["approval_resolve", "artifact_read", "snapshot"]);
  s.viewer.select();
  t.mock.timers.tick(120_000);
  assert.equal(s.signals.filter(k => k === "offer").length, 2);
});

test("a mutation whose reply is lost is recovered only by receipt, even when still executing", async t => {
  const s = setup(t);
  await s.open();
  s.gate = Promise.withResolvers();
  const pending = s.request("send", { text: "execute once" });
  await flush();
  assert.equal(s.executions.length, 1);
  s.drop();
  await flush();
  assert.deepEqual(s.http, [RECEIPT_METHOD]);
  s.gate.resolve({ runId: "one" });
  assert.deepEqual(await pending, { runId: "one" });
  assert.equal(s.executions.length, 1);
});

test("retry a write only with confirmed absence and never on a rejected operation", async t => {
  const s = setup(t);
  await s.open();
  await assert.rejects(s.request("matter_instruct", { reject: true }), /rejected once/);
  assert.deepEqual(s.http, []);
  s.block = "call";
  const pending = s.request("matter_create");
  s.drop();
  assert.equal((await pending).from, "relay");
  assert.deepEqual(s.http, [RECEIPT_METHOD, "matter_create"]);
  assert.equal(s.executions.length, 1);
});

test("unknown receipt after host restart cannot dispatch or queue a second write", async t => {
  const s = setup(t);
  await s.open();
  s.block = "reply";
  const pending = s.request("send");
  await flush();
  s.mac.reset();
  s.drop();
  await assert.rejects(pending, /执行确认/);
  assert.deepEqual(s.http, [RECEIPT_METHOD]);
  assert.equal(s.executions.length, 1);
});

test("unconfirmed renewals expire even with an open data channel", async t => {
  const s = setup(t);
  await s.open();
  s.ignore = "renew";
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(20_000);
    await flush();
  }
  assert.equal(s.signals.filter(k => k === "renew").length, 3);
  t.mock.timers.tick(5_000);
  await flush();
  assert.equal((await s.request("snapshot")).from, "relay");
});

test("a slow read falls back independently, large upload leaves refreshes on the relay", async t => {
  const s = setup(t);
  await s.open();
  s.block = "reply";
  const slow = s.request("snapshot");
  await flush();
  assert.equal(s.waiting, true);
  t.mock.timers.tick(8000);
  assert.equal((await slow).from, "relay");
  assert.equal(s.waiting, false);
  assert.ok(s.viewer.isDirect("mac"));
  s.block = "";
  s.gate = Promise.withResolvers();
  const upload = s.request("send", { attachments: [{ base64: "x".repeat(90_000) }] });
  await flush();
  assert.equal(s.waiting, false);
  assert.equal((await s.request("snapshot")).from, "relay");
  assert.ok(s.viewer.isDirect("mac"));
  s.gate.resolve({ sent: true });
  assert.deepEqual(await upload, { sent: true });
  s.gate = null;
  assert.equal((await s.request("snapshot")).from, "viewer");
});

test("probing follows the final outstanding business reply", async t => {
  const s = setup(t);
  await s.open();
  assert.equal(s.waiting, undefined);
  s.gate = Promise.withResolvers();
  const write = s.request("send");
  await flush();
  const gate = s.gate;
  s.gate = null;
  assert.equal((await s.request("snapshot")).from, "viewer");
  assert.equal(s.waiting, true);
  gate.resolve({ sent: true });
  await write;
  assert.equal(s.waiting, false);
});

test("eligibility restoration on the same socket can establish a fresh peer", async t => {
  const s = setup(t);
  await s.open();
  s.allow = false;
  s.viewer.suspend();
  s.mac.suspend();
  assert.equal(s.viewer.isDirect("mac"), false);
  await flush();
  s.allow = true;
  await s.open();
  assert.equal((await s.request("snapshot")).from, "viewer");
});
