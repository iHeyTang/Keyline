import test from "node:test";
import assert from "node:assert/strict";
import { WorkspacePeers, PEER_CAPABILITY, TRICKLE_CAPABILITY } from "./workspace-peers.ts";
import { WorkspaceQuality, IceObservation, ICE_DIAGNOSTICS_CAPABILITY, METRICS_CAPABILITY } from "./workspace-quality.ts";
import { createRtcFactory } from "./workspace-rtc.ts";

const settle = () => new Promise(resolve => setImmediate(resolve));
const candidate = (host, type = "host") => "candidate:42 1 UDP 2113937151 " + host + " 45678 typ " + type;
const privateHost = candidate("192.168.1.99");
const srflx = candidate("198.51.100.1", "srflx");
const prflx = candidate("198.51.100.2", "prflx");
const v6 = candidate("240e:1:2::36");
const sdp = (route, complete = true) => "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n" +
  (route ? "a=" + route + "\r\n" : "") + (complete ? "a=end-of-candidates\r\n" : "");

test("ICE observations require completion to infer absence, recognize both reflexive types and global IPv6 only", () => {
  const seen = (route, complete) => {
    const side = new IceObservation();
    side.description(sdp(route, complete));
    return side;
  };
  assert.equal(seen(srflx).compare(seen(prflx)), "both");
  assert.equal(seen(v6).compare(seen(srflx)), "both");
  assert.equal(seen(privateHost).compare(seen(prflx)), "local_missing");
  assert.equal(seen(srflx).compare(seen(privateHost)), "remote_missing");
  assert.equal(seen(privateHost).compare(seen(privateHost)), "neither");
  assert.equal(seen(privateHost, false).compare(seen(srflx)), "unknown");
  assert.equal(seen(v6).compare(seen(privateHost, false)), "unknown");
  assert.equal(seen(v6, false).compare(seen(srflx, false)), "both");
  for (const host of ["name.local", "fc00::1", "fe80::1", "2001:db8::1", "3fff::1", "2abc:nope::1", "192.168.0.1"]) {
    assert.equal(seen(candidate(host)).compare(seen(prflx)), "local_missing");
  }
  assert.equal(seen(candidate("240e:1::2", "relay")).compare(seen(prflx)), "local_missing");
});

test("one classification per failure, unknown for signaling and no diagnostics on a legacy server", () => {
  const frames = [];
  const quality = new WorkspaceQuality(msg => frames.push(msg));
  quality.configure(true, true, true);
  quality.traffic("directBytes", 512, "artifact_read", true);
  quality.failed("timeout", "local_missing");
  quality.failed("signaling", "both");
  quality.failed("negotiation", "neither");
  quality.failed("channel_closed");
  quality.fallback();
  quality.configure(true, true);
  quality.failed("ice_failed", "both");
  assert.deepEqual(frames.slice(0,4).map(m=>m.iceCandidates),
    [{ local_missing: 1 }, { unknown: 1 }, { unknown: 1 }, { unknown: 1 }]);
  assert.equal(frames[0].methods[0].directBytes, 512);
  assert.equal("iceCandidates" in frames[4], false);
  assert.equal("iceCandidates" in frames[5], false);
  for (const frame of frames.slice(0,4)) {
    const sum = obj => Object.values(obj).reduce((n, v) => n + v, 0);
    assert.equal(sum(frame.iceCandidates), sum(frame.failures));
  }
});

test("viewer retains only a category after closing a failed RTC link and accounts for trickled candidates", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const caps = [PEER_CAPABILITY, METRICS_CAPABILITY, TRICKLE_CAPABILITY, ICE_DIAGNOSTICS_CAPABILITY];
  async function attempt({ local, remote, complete = true, lost = false, legacy = false, answer = true }) {
    const metrics = [];
    let offer;
    const pc = Object.assign(new EventTarget(), {
      iceGatheringState: complete ? "complete" : "gathering",
      localDescription: { sdp: sdp(privateHost, false) },
      createDataChannel: () => new EventTarget(),
      async setLocalDescription() {}, async setRemoteDescription() {}, async addIceCandidate() {}, close() {},
    });
    const viewer = new WorkspacePeers({
      create: createRtcFactory(async () => pc),
      signal(msg) {
        if (msg.type === "workspace:metrics") metrics.push(msg);
        if (msg.kind === "offer") offer = msg;
        return !(lost && msg.kind === "candidate");
      },
      allowed: () => true, event() {}, refresh() {},
    });
    viewer.configure({ capabilities: legacy ? caps.slice(0,-1) : caps, workspaceIceServers: [] });
    viewer.select({ deviceId: "desktop", online: true, capabilities: { supportedFeatures: caps } });
    t.mock.timers.tick(1);
    await settle();
    t.mock.timers.tick(1);
    const signal = { type: "workspace:peer", sessionId: offer.sessionId, sourceDeviceId: "desktop" };
    if (local) pc.dispatchEvent(Object.assign(new Event("icecandidate"), { candidate: { candidate: local } }));
    if (remote) viewer.handleSignal({ ...signal, kind: "candidate", candidate: remote });
    if (answer) viewer.handleSignal({ ...signal, kind: "answer", sdp: sdp(privateHost, complete) });
    await settle();
    pc.iceConnectionState = "failed";
    pc.dispatchEvent(new Event("iceconnectionstatechange"));
    viewer.reset();
    assert.equal(metrics.length, 1);
    assert.deepEqual(metrics[0].failures, { ice_failed: 1 });
    assert.doesNotMatch(JSON.stringify(metrics), /192\.168|198\.51|240e|45678|candidate:|desktop/);
    return metrics[0].iceCandidates;
  }
  assert.deepEqual(await attempt({ local: srflx, remote: v6 }), { both: 1 });
  assert.deepEqual(await attempt({ local: v6 }), { remote_missing: 1 });
  assert.deepEqual(await attempt({ remote: prflx }), { local_missing: 1 });
  assert.deepEqual(await attempt({}), { neither: 1 });
  assert.deepEqual(await attempt({ complete: false }), { unknown: 1 });
  assert.deepEqual(await attempt({ local: srflx, remote: v6, answer: false }), { unknown: 1 });
  assert.deepEqual(await attempt({ local: srflx, remote: v6, lost: true }), { unknown: 1 });
  assert.equal(await attempt({ local: srflx, remote: v6, legacy: true }), undefined);
});
