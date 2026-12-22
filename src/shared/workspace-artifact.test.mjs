import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { packArtifactReply, unpackArtifactReply, MAX_ARTIFACT_PACKET } from "./workspace-artifact.ts";
import { WorkspacePeers, PEER_CAPABILITY } from "./workspace-peers.ts";
import { METRICS_CAPABILITY, METHOD_METRICS_CAPABILITY } from "./workspace-quality.ts";
import { createRtcFactory } from "./workspace-rtc.ts";

const artifact = { id: "file", name: "报告 🧭.bin", size: 1048576 };
const args = { id: artifact.id, offset: 32, length: 512 * 1024, binary: true };
const bytes = randomBytes(args.length);
const result = { artifact, offset: args.offset, nextOffset: args.offset + args.length, base64: bytes.toString("base64") };

test("binary metadata is bounded, byte-offset aware and rejects invalid ranges and truncated data", () => {
  const packet = packArtifactReply(15, result);
  assert.ok(packet.byteLength < result.base64.length);
  const embedded = Buffer.concat([Buffer.alloc(15), packet]);
  const read = unpackArtifactReply(embedded.subarray(15));
  assert.equal(read.id, 15);
  assert.deepEqual(read.result.artifact, artifact);
  assert.deepEqual(Buffer.from(read.result.bytes), bytes);
  assert.equal(read.result.nextOffset, result.nextOffset);
  assert.equal(unpackArtifactReply(packet.subarray(0, -1)), undefined);
  assert.equal(unpackArtifactReply(new Uint8Array([255, 255, 255, 255])), undefined);
  assert.equal(unpackArtifactReply(new Uint8Array(MAX_ARTIFACT_PACKET + 1)), undefined);
  assert.equal(packArtifactReply(15, { ...result, nextOffset: -1 }), undefined);
  assert.equal(packArtifactReply(15, { ...result, nextOffset: null }), undefined);
  assert.equal(packArtifactReply(15, { ...result, base64: "??" }), undefined);
  const eof = packArtifactReply(16, { artifact, offset: artifact.size, nextOffset: null, base64: "" });
  assert.equal(unpackArtifactReply(eof).result.bytes.length, 0);
});

const flush = () => new Promise(resolve => setImmediate(resolve));

// Real negotiation and framing over a pair of ordered test channels. Keep
// delivery asynchronous so transport shutdown exercises the pending read.
async function pair(t, legacy) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] });
  const state = { frames: [], metrics: [], channels: {}, calls: [], relayed: [] };
  const config = { capabilities: [PEER_CAPABILITY, METRICS_CAPABILITY, METHOD_METRICS_CAPABILITY], workspaceIceServers: [] };
  for (const [source, target] of [["viewer", "host"], ["host", "viewer"]]) {
    const channel = state.channels[source] = Object.assign(new EventTarget(), {
      readyState: "open", bufferedAmount: 0,
      send(frame) {
        state.frames.push(frame);
        const remote = state.channels[target];
        if (frame instanceof Uint8Array && state.interrupt) {
          state.interrupt = false;
          queueMicrotask(() => remote.dispatchEvent(new Event("close")));
          return;
        }
        queueMicrotask(() => remote.dispatchEvent(new MessageEvent("message", {
          data: frame instanceof Uint8Array ? frame.buffer : frame,
        })));
      },
    });
    const factory = createRtcFactory(async () => Object.assign(new EventTarget(), {
      localDescription: { sdp: "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=candidate:host\r\n" },
      iceGatheringState: "complete", createDataChannel: () => channel,
      setLocalDescription() {}, close() {},
      setRemoteDescription({ type }) {
        if (type === "answer") channel.dispatchEvent(new Event("open"));
      },
    }));
    const peers = state[source] = new WorkspacePeers({
      create(options) {
        const link = factory(options);
        if (legacy === source) delete link.sendBinary;
        return link;
      },
      allowed: () => true, refresh() {}, event() {},
      signal(message) {
        if (message.type === "workspace:metrics") state.metrics.push(...(message.methods ?? []));
        else queueMicrotask(() => state[target].handleSignal({ ...message, sourceDeviceId: source }));
        return true;
      },
      async execute(device, id, method, params) {
        state.calls.push([method, params]);
        return method === "artifact_read" ? result : { ok: true };
      },
    });
    peers.configure(config);
  }
  t.after(() => { state.viewer.reset(); state.host.reset(); });
  state.viewer.select({ deviceId: "host", online: true, capabilities: { supportedFeatures: [PEER_CAPABILITY] } });
  t.mock.timers.tick(1);
  await flush();
  assert.ok(state.viewer.isDirect("host"));
  state.read = (params = args) => state.viewer.request("host", "artifact_read", params, async (method, params) => {
    state.relayed.push([method, params]);
    return result;
  });
  return state;
}

test("negotiated binary shares backpressure and heartbeat, charges raw bytes once and leaves JSON reads intact", async t => {
  const state = await pair(t);
  const { host, viewer } = state.channels;
  host.bufferedAmount = 1024 * 1024;
  const read = state.read();
  await flush();
  assert.equal(state.frames.some(frame => frame instanceof Uint8Array), false);
  host.bufferedAmount = 0;
  const send = host.send;
  host.send = frame => {
    send(frame);
    if (frame instanceof Uint8Array) queueMicrotask(() => viewer.dispatchEvent(new MessageEvent("message", { data: "!" })));
  };
  host.dispatchEvent(new Event("bufferedamountlow"));
  const data = await read;
  assert.deepEqual(Buffer.from(data.bytes), bytes);
  assert.equal(data.nextOffset, result.nextOffset);
  assert.equal(data.base64, undefined);
  assert.equal(state.relayed.length, 0);
  const packets = state.frames.filter(frame => frame instanceof Uint8Array);
  assert.ok(packets.length > 1 && packets.every(frame => frame.length <= 16384));
  state.viewer.quality.flush();
  const call = state.frames.find(frame => typeof frame === "string" && frame.includes('"type":"call"'));
  assert.equal(state.metrics.length, 1);
  assert.equal(state.metrics[0].method, "artifact_read");
  assert.equal(state.metrics[0].directRequests, 1);
  assert.equal(state.metrics[0].directBytes,
    Buffer.byteLength(call.slice(1)) + packets.reduce((n, frame) => n + frame.length - 1, 0));
  assert.deepEqual(await state.read({ ...args, binary: false }), result);
  assert.equal(state.frames.filter(frame => frame instanceof Uint8Array).length, packets.length);
});

for (const legacy of ["host", "viewer"]) test("legacy " + legacy + " keeps JSON without exposing the binary option", async t => {
  const state = await pair(t, legacy);
  assert.deepEqual(await state.read(), result);
  assert.equal(state.frames.some(frame => frame instanceof Uint8Array), false);
  assert.equal("binary" in state.calls[0][1], false);
  assert.ok(state.viewer.isDirect("host"));
});

test("a disconnect during binary delivery retries one range on the relay and never returns partial data", async t => {
  const state = await pair(t);
  state.interrupt = true;
  const read = await state.read();
  const { binary, ...expected } = args;
  assert.deepEqual(read, result);
  assert.deepEqual(state.relayed, [["artifact_read", expected]]);
  assert.deepEqual(state.calls, state.relayed);
  assert.ok(!state.viewer.isDirect("host"));
});
