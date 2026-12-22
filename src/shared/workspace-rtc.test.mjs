import assert from "node:assert/strict";
import test from "node:test";
import { createRtcFactory } from "./workspace-rtc.ts";

const sdp = "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=candidate:host\r\n";

function setup(t, gathering = false) {
  const sent = [];
  const messages = [];
  const channel = Object.assign(new EventTarget(), {
    readyState: "open", bufferedAmount: 0, send: frame => sent.push(frame),
  });
  const pc = Object.assign(new EventTarget(), {
    createDataChannel: () => channel,
    setLocalDescription() {},
    setRemoteDescription() {},
    iceGatheringState: gathering ? "gathering" : "complete",
    localDescription: { sdp },
    close: t.mock.fn(),
  });
  const factory = createRtcFactory(async servers => {
    assert.deepEqual(servers, [{ urls: "stun:private.example:3478" }]);
    return pc;
  });
  const closed = t.mock.fn();
  const link = factory({
    iceServers: ["stun:private.example:3478", "turn:example", "https://example.com"],
    onClose: closed,
    onOpen() {},
    onMessage: data => messages.push(data),
  });
  t.after(() => link.close());
  const receive = data => channel.dispatchEvent(new MessageEvent("message", { data }));
  return { link, closed, pc, channel, sent, receive, messages };
}

test("gather candidates before signaling and cancel an in-flight gather on close", async t => {
  const { link, pc } = setup(t, true);
  const offer = link.offer();
  await new Promise(resolve => setImmediate(resolve));
  pc.localDescription.sdp += "a=end-of-candidates\r\n";
  pc.iceGatheringState = "complete";
  pc.dispatchEvent(new Event("icegatheringstatechange"));
  assert.equal(await offer, pc.localDescription.sdp);

  const pending = setup(t, true);
  const answer = pending.link.answer(sdp);
  await new Promise(resolve => setImmediate(resolve));
  pending.link.close();
  await assert.rejects(answer, /closed/);
  assert.equal(pending.pc.close.mock.callCount(), 1);
});

test("send respects backpressure, bounds the queue and preserves ordering across heartbeats", async t => {
  const { link, channel, sent, messages, receive } = setup(t);
  await link.offer();
  channel.bufferedAmount = 1024 * 1024;
  const text = "a".repeat(4095) + "🧭" + "b".repeat(4500);
  assert.equal(link.send(text), true);
  for (let n = 1; n < 1024; n++) assert.equal(link.send(""), true);
  assert.equal(link.send("full"), false);
  assert.equal(sent.length, 0);
  channel.bufferedAmount = 0;
  channel.dispatchEvent(new Event("bufferedamountlow"));
  assert.equal(link.send("last"), true);
  receive(sent[0]);
  receive("!");
  assert.deepEqual(messages, []);
  sent.slice(1).forEach(receive);
  assert.deepEqual(messages, [text, ...Array(1023).fill(""), "last"]);
  assert.equal(link.send("x".repeat(32 * 1024 * 1024 + 1)), false);
});

test("heartbeat detects a silent peer and disarms timers after close", async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"] });
  const { link, closed, channel, sent, receive } = setup(t);
  await link.offer();
  channel.dispatchEvent(new Event("open"));
  t.mock.timers.tick(2000);
  assert.deepEqual(sent, ["?"]);
  receive("?");
  assert.equal(sent.at(-1), "!");
  t.mock.timers.tick(7999);
  assert.equal(closed.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(closed.mock.callCount(), 1);
  link.close();
  const count = sent.length;
  t.mock.timers.tick(20_000);
  assert.equal(sent.length, count);
  assert.equal(closed.mock.callCount(), 1);
});

test("pending RPCs detect a silent return path in 1.6s without postponing it for concurrent calls", async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"] });
  const { link, closed, channel, sent, receive } = setup(t);
  await link.offer();
  channel.dispatchEvent(new Event("open"));
  link.setAwaitingReply(true);
  t.mock.timers.tick(400);
  assert.deepEqual(sent, ["?"]);
  link.setAwaitingReply(true);
  receive("?"); // Only the peer-to-viewer direction is still working.
  t.mock.timers.tick(1199);
  assert.equal(closed.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(closed.mock.callCount(), 1);
  const count = sent.length;
  t.mock.timers.tick(2000);
  assert.equal(sent.length, count);
});

test("slow operations, partial downloads and backpressure keep the link open", async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"] });
  const { link, closed, channel, sent, receive } = setup(t);
  await link.offer();
  channel.dispatchEvent(new Event("open"));
  link.setAwaitingReply(true);
  for (let i = 0; i < 10; i++) {
    t.mock.timers.tick(1000);
    receive("!");
  }
  receive("+" + "x".repeat(4096));
  t.mock.timers.tick(2400);
  receive("=last");
  channel.bufferedAmount = 256 * 1024;
  t.mock.timers.tick(2400);
  channel.bufferedAmount = 0;
  assert.equal(closed.mock.callCount(), 0);
  link.setAwaitingReply(false);
  const count = sent.length;
  t.mock.timers.tick(1000);
  assert.equal(sent.length, count);
});

test("reject extra media, malformed fragments and oversized frames", async t => {
  const invalid = setup(t);
  await assert.rejects(invalid.link.answer(sdp + "m=audio 9 RTP/AVP 0\r\n"), /Invalid/);
  for (const frame of ["+tiny", "=x".repeat(3000), new ArrayBuffer(2)]) {
    const { link, closed, messages, receive } = setup(t);
    await link.offer();
    receive(frame);
    assert.equal(closed.mock.callCount(), 1);
    assert.deepEqual(messages, []);
  }
});
