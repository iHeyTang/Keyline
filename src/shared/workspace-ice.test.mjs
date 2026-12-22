import assert from "node:assert/strict";
import test from "node:test";
import { PEER_CAPABILITY, TRICKLE_CAPABILITY, WorkspacePeers } from "./workspace-peers.ts";
import { createRtcFactory } from "./workspace-rtc.ts";

const settle = () => new Promise(resolve => setImmediate(resolve));
const features = [PEER_CAPABILITY, TRICKLE_CAPABILITY];
const welcome = { workspaceIceServers: [], capabilities: features };
const device = { deviceId: "mac", online: true, capabilities: { supportedFeatures: features } };

test("an answered but stalled trickle attempt gets fresh full ICE before backing off, without blocking the relay", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const attempts = [];
  const signals = [];
  const peers = {};
  for (const [id, other] of [["viewer", "mac"], ["mac", "viewer"]]) {
    peers[id] = new WorkspacePeers({
      create(options) {
        attempts.push([id, !!options.onCandidate, options.iceTcp]);
        return {
          async offer() { return "offer"; }, async answer() { return "answer"; },
          async accept() {}, send() { return true; }, close() {},
        };
      },
      signal(msg) {
        signals.push(msg);
        queueMicrotask(() => peers[other].handleSignal({ ...msg, sourceDeviceId: id }));
        return true;
      },
      allowed: () => true, execute: async () => ({}), event() {}, refresh() {},
    });
    peers[id].configure(welcome);
    t.after(() => peers[id].reset());
  }
  peers.viewer.select(device);
  t.mock.timers.tick(1);
  await settle();
  const first = [["viewer", true, undefined], ["mac", true, undefined]];
  assert.deepEqual(attempts, first);
  assert.equal(peers.viewer.request("mac", "snapshot", {}, () => Promise.resolve("relay")), undefined);
  t.mock.timers.tick(12_001);
  await settle();
  assert.equal(signals.at(-1).kind, "close");
  t.mock.timers.tick(1_001);
  await settle();
  assert.deepEqual(attempts.slice(2), [["viewer", false, "active"], ["mac", false, "passive"]]);
  const offers = signals.filter(msg => msg.kind === "offer");
  assert.equal(offers.length, 2);
  assert.notEqual(offers[0].sessionId, offers[1].sessionId);
  assert.equal(offers[1].trickle, undefined);
  peers.viewer.networkChanged();
  t.mock.timers.tick(151);
  await settle();
  assert.deepEqual(attempts.slice(4), first);
  peers.viewer.reset();
  peers.mac.reset();
  peers.mac.configure(welcome);
  peers.mac.handleSignal({ ...offers[1], sessionId: crypto.randomUUID(), sourceDeviceId: "viewer" });
  assert.deepEqual(attempts.at(-1), ["mac", false, undefined]);
});

test("full ICE limits extra TCP candidates, keeps usable UDP and excludes relay-only routes", async t => {
  const header = "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n";
  const relay = "a=candidate:a 1 udp 2 192.0.2.1 5000 typ relay\r\n";
  const tcp = Array.from({ length: 20 }, (_, n) =>
    "a=candidate:" + n + " 1 tcp 2 192.0.2.1 " + (5000 + n) + " typ host tcptype passive\r\n").join("");
  const udp = "a=candidate:host 1 UDP 2 192.0.2.2 6000 typ srflx\r\n";
  const factory = createRtcFactory(async () => Object.assign(new EventTarget(), {
    iceGatheringState: "complete",
    localDescription: { sdp: header + tcp + udp + relay },
    createDataChannel: () => new EventTarget(), close() {}, async setLocalDescription() {},
    async setRemoteDescription() {},
  }));
  const link = factory({ iceServers: [], onOpen() {}, onClose() {}, onMessage() {} });
  t.after(() => link.close());
  const description = await link.offer();
  assert.equal(description.match(/ tcptype passive/g).length, 8);
  assert.ok(description.includes(udp));
  assert.ok(!description.includes(relay));
  await assert.rejects(link.accept(header + relay), /Invalid/);
});
