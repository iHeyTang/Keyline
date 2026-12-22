import test from "node:test";
import assert from "node:assert/strict";
import { METRICS_CAPABILITY, WorkspaceQuality } from "./workspace-quality.ts";
import { WorkspacePeers, PEER_CAPABILITY, RECEIPT_METHOD, TRICKLE_CAPABILITY } from "./workspace-peers.ts";

const supported = { deviceId: "mac", online: true, capabilities: { supportedFeatures: [PEER_CAPABILITY] } };
const welcome = { capabilities: [PEER_CAPABILITY], workspaceIceServers: [] };
const flush = () => new Promise(resolve => setImmediate(resolve));

// Run the real state machines over controlled, ordered transports. Deliberately
// separate request delivery, execution and receipt to exercise each boundary.
function setup(t) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] });
  const state = { signals: [], executions: [], http: [], events: [], refresh: [], allow: true };
  const endpoints = state.endpoints = {};
  state.candidates = [];
  state.metrics = [];
  state.probes = [];
  function options(name, other) {
    return {
      create: callbacks => {
        const link = {
          offer: async () => { callbacks.onCandidate?.("candidate:viewer"); return "offer"; },
          answer: async () => { callbacks.onCandidate?.("candidate:mac"); return "answer"; },
          async addCandidate(value) { state.candidates.push({ name, value }); },
          checkPath() { state.probes.push(name); },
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
        if (signal.type === "workspace:metrics") { state.metrics.push({ name, ...signal }); return true; }
        if (signal.kind === "offer") state.offer = signal;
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

const trickle = { ...welcome, capabilities: [PEER_CAPABILITY, TRICKLE_CAPABILITY, METRICS_CAPABILITY] };
const updated = { ...supported, capabilities: { supportedFeatures: [PEER_CAPABILITY, TRICKLE_CAPABILITY] } };

test("trickle requires both capabilities and binds early candidates to the negotiated peer", async t => {
  const s = setup(t);
  s.viewer.configure(trickle);
  s.mac.configure(trickle);
  await s.open();
  assert.equal(s.offer.trickle, undefined);
  assert.equal(s.endpoints.viewer.callbacks.onCandidate, undefined);
  s.viewer.select(updated);
  s.signals.length = 0;
  t.mock.timers.tick(1);
  await flush();
  assert.equal(s.offer.trickle, true);
  assert.deepEqual(s.signals, ["offer", "candidate", "answer", "candidate"]);
  assert.deepEqual(s.candidates, [{ name: "mac", value: "candidate:viewer" }, { name: "viewer", value: "candidate:mac" }]);
  const base = { type: "workspace:peer", sessionId: s.offer.sessionId, sourceDeviceId: "mac", kind: "candidate", candidate: "candidate:new" };
  for (const invalid of [{ sourceDeviceId: "other" }, { sessionId: crypto.randomUUID() }, { candidate: "candidate:new\r\n" }]) {
    s.viewer.handleSignal({ ...base, ...invalid });
  }
  assert.equal(s.candidates.length, 2);
  s.viewer.handleSignal(base);
  assert.equal(s.candidates.at(-1).value, base.candidate);
  s.viewer.configure(welcome);
  s.viewer.select(updated);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(s.offer.trickle, undefined);
  assert.equal(s.viewer.isDirect("mac"), true);
});

test("network changes interrupt backoff, preserve a healthy route and quickly replace a failed one", async t => {
  const s = setup(t);
  s.viewer.configure(trickle);
  s.ignore = "answer";
  s.viewer.select(supported);
  t.mock.timers.tick(1);
  await flush();
  t.mock.timers.tick(25_000);
  await flush();
  assert.deepEqual(s.metrics[0].failures, { timeout: 1 });
  s.ignore = "";
  s.viewer.networkChanged();
  assert.equal((await s.request("snapshot")).from, "relay");
  t.mock.timers.tick(151);
  await flush();
  assert.equal(s.viewer.isDirect("mac"), true);
  t.mock.timers.tick(1001);
  s.viewer.networkChanged();
  s.viewer.networkChanged();
  s.mac.networkChanged();
  assert.deepEqual(s.probes, ["viewer", "mac"]);
  assert.equal((await s.request("snapshot")).from, "viewer");
  s.drop();
  await flush();
  assert.equal((await s.request("snapshot")).from, "relay");
  t.mock.timers.tick(251);
  await flush();
  assert.equal(s.viewer.isDirect("mac"), true);
  assert.equal(s.metrics.at(-1).recoveries, 1);
  s.drop();
  t.mock.timers.tick(1001);
  await flush();
  assert.equal(s.viewer.isDirect("mac"), false);
  s.viewer.select();
  assert.equal(s.viewer.watchingNetwork, false);
});

test("only the viewer counts application traffic, completed attempts and same-target recovery", async t => {
  const s = setup(t);
  s.viewer.configure(trickle);
  s.mac.configure(trickle);
  await s.open();
  assert.equal(s.metrics.length, 1);
  assert.equal(s.metrics[0].successes, 1);
  assert.equal(s.metrics[0].directBytes, 0);
  await s.request("send", { text: "工作秘密" });
  s.mac.publish(1, "agent-delta", { text: "不要采集" });
  await flush();
  s.drop();
  await flush();
  assert.equal(s.metrics[1].fallbacks, 1);
  assert.ok(s.metrics[1].directBytes > 50);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(s.metrics.at(-1).recoveryMs, 1000);
  s.viewer.select();
  s.viewer.select(updated);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(s.metrics.at(-1).recoveries, 0);
  assert.equal(s.metrics.filter(r => r.fallbacks).length, 1);
  assert.ok(s.metrics.every(r => r.name === "viewer"));
  assert.doesNotMatch(JSON.stringify(s.metrics), /工作秘密|不要采集|deviceId|sessionId|candidate|sdp/i);
});

test("quality batches count UTF-8 payloads, discard stale reports and never retry on a new socket", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reports = [];
  const q = new WorkspaceQuality(frame => { reports.push(frame); throw new Error("closed"); });
  q.failed("signaling");
  q.configure(true);
  const message = "a".repeat(32767) + "🙂你好";
  q.traffic("relayBytes", message);
  q.traffic("relayBytes", 100);
  t.mock.timers.tick(9999);
  assert.equal(reports.length, 0);
  t.mock.timers.tick(1);
  assert.equal(reports[0].relayBytes, Buffer.byteLength(message) + 100);
  q.traffic("directBytes", "late");
  q.configure(false);
  q.configure(true);
  t.mock.timers.tick(20_000);
  q.flush();
  assert.equal(reports.length, 1);
});

test("RPC totals count the request once across batches, never expose unlisted labels or content", async t => {
  const s = setup(t);
  s.viewer.configure({ ...trickle, capabilities: [...trickle.capabilities, "workspace_p2p_methods.v1"] });
  s.mac.configure(trickle);
  s.viewer.setMobileViewer(true);
  await s.open();
  const response = s.request("channel_workspace_bundle", { mobile: true });
  s.viewer.quality.flush();
  await response;
  assert.equal(s.mac.publish(1, "agent-delta", { text: "hidden" }), true);
  s.mac.publish(1, "agent-event", { channelId: "channel" });
  await flush();
  assert.deepEqual(s.events.map(e => e.event), ["conversation-updated"]);
  s.viewer.setMobileViewer(false);
  await flush();
  s.mac.publish(1, "agent-delta", { text: "sensitive" });
  await flush();
  assert.equal(s.events.at(-1).event, "agent-delta");
  s.viewer.quality.traffic("relayBytes", "private", "unlisted-private-name", true);
  s.viewer.quality.flush();
  const reports = s.metrics.filter(m => m.methods);
  assert.equal(reports.length, 2);
  assert.deepEqual(reports.map(m => m.methods[0].directRequests), [1, 0]);
  for (const report of reports) {
    assert.equal(report.methods[0].method, "channel_workspace_bundle");
    assert.ok(report.methods[0].directBytes > 0);
    for (const key of ["directBytes", "relayBytes"]) {
      assert.equal(report.methods.reduce((n, m) => n + m[key], 0), report[key]);
    }
  }
  assert.equal(reports[1].methods[1].directRequests, 2);
  assert.equal(reports[1].methods[2].method, "other");
  assert.doesNotMatch(JSON.stringify(reports), /private|hidden|sensitive/);
});
