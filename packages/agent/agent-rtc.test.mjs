import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { networkInterfaces } from "node:os";
import test from "node:test";
import { agentRtc } from "./agent-rtc.ts";

// werift excludes loopback candidates by default. No public STUN server or
// external signaling service is involved in this local integration test.
const hasInterface = Object.values(networkInterfaces()).some(addresses => addresses?.some(a => !a.internal));

test("two agent peers exchange ordered multi-frame messages over actual DTLS/SCTP", {
  timeout: 20_000,
  skip: !hasInterface && "WebRTC needs a non-loopback interface",
}, async t => {
  function endpoint() {
    const opened = Promise.withResolvers();
    const closed = Promise.withResolvers();
    const received = Promise.withResolvers();
    const messages = [];
    const link = agentRtc({
      iceServers: [],
      onOpen: opened.resolve,
      onClose: closed.resolve,
      onMessage(data) {
        messages.push(data);
        if (messages.length === 2) received.resolve(messages);
      },
    });
    t.after(() => link.close());
    return { link, opened: opened.promise, closed: closed.promise, received: received.promise };
  }
  const a = endpoint();
  const b = endpoint();
  assert.equal(a.link.send("too early"), false);
  const offer = await a.link.offer();
  const answer = await b.link.answer(offer);
  for (const sdp of [offer, answer]) {
    assert.match(sdp, /^a=candidate:.* typ host/m);
    assert.doesNotMatch(sdp, / typ (srflx|relay)/);
  }
  await a.link.accept(answer);
  await Promise.all([a.opened, b.opened]);

  // Put a surrogate pair directly across the first frame boundary. Both
  // directions exceed the transport's high-water mark.
  const request = JSON.stringify("a".repeat(4094) + "🧭中文".repeat(64 * 1024));
  const response = JSON.stringify({ data: "b".repeat(512 * 1024) });
  for (const [endpoint, content] of [[a, request], [b, response]]) {
    assert.equal(endpoint.link.send(content), true);
    assert.equal(endpoint.link.send('"end"'), true);
  }
  assert.deepEqual(await a.received, [response, '"end"']);
  assert.deepEqual(await b.received, [request, '"end"']);
  a.link.close();
  await Promise.all([a.closed, b.closed]);
  assert.equal(b.link.send("too late"), false);
});

async function localStun(t, family, mapping) {
  const { classes, methods, Message, parseMessage } = await import("werift");
  const server = createSocket(family);
  server.bind(0, family === "udp4" ? "127.0.0.1" : "::1");
  await once(server, "listening");
  t.after(() => server.close());
  server.on("message", (bytes, from) => {
    if (!mapping) return;
    const binding = parseMessage(bytes);
    if (binding?.messageMethod !== methods.BINDING) return;
    const reply = new Message(methods.BINDING, classes.RESPONSE, binding.transactionId);
    reply.setAttribute("XOR-MAPPED-ADDRESS", [mapping, from.port]);
    server.send(reply.bytes, from.port, from.address);
  });
  return "stun:" + (family === "udp4" ? "127.0.0.1:" : "[::1]:") + server.address().port;
}

test("configured STUN contributes a mapped address without a public service", {
  timeout: 15_000, skip: !hasInterface && "WebRTC needs a non-loopback interface",
}, async t => {
  const link = agentRtc({
    iceServers: [await localStun(t, "udp4", "192.0.2.25")],
    onOpen() {}, onClose() {}, onMessage() {},
  });
  t.after(() => link.close());
  const offer = await link.offer();
  assert.match(offer, /^a=candidate:.* 192\.0\.2\.25 \d+ typ srflx/m);
});

test("trickle connects real peers while the configured STUN server is silent", {
  timeout: 15_000, skip: !hasInterface && "WebRTC needs a non-loopback interface",
}, async t => {
  const iceServers = [await localStun(t, "udp4")];
  const delivered = Promise.withResolvers();
  const seen = [[], []];
  const peers = seen.map((candidates, index) => agentRtc({
    iceServers,
    onCandidate(candidate) {
      candidates.push(candidate);
      void peers[1 - index].addCandidate(candidate);
    },
    onOpen() { if (index === 0) peers[index].send("trickle"); },
    onMessage: delivered.resolve,
    onClose() {},
  }));
  t.after(() => peers.forEach(peer => peer.close()));
  const offer = await peers[0].offer();
  const answer = await peers[1].answer(offer);
  for (const description of [offer, answer]) {
    assert.match(description, /^a=ice-options:.*trickle.*renomination/m);
    assert.doesNotMatch(description, /^a=(candidate:|end-of-candidates)/m);
  }
  await peers[0].accept(answer);
  assert.equal(await delivered.promise, "trickle");
  for (const candidates of seen) assert.ok(candidates.some(c => c.includes(" typ host")));
});

test("multiple local STUN routes yield IPv4 and IPv6 candidates despite a silent first server", {
  timeout: 15_000, skip: !hasInterface && "WebRTC needs a non-loopback interface",
}, async t => {
  const iceServers = [await localStun(t, "udp4"), await localStun(t, "udp4", "192.0.2.25")];
  try {
    iceServers.push(await localStun(t, "udp6", "2001:db8::5"));
  } catch (error) {
    if (["EADDRNOTAVAIL", "EAFNOSUPPORT"].includes(error.code)) return t.skip("No IPv6 loopback");
    throw error;
  }
  const both = Promise.withResolvers();
  const addresses = new Set();
  const link = agentRtc({
    iceServers,
    onCandidate(candidate) {
      if (!candidate.includes(" typ srflx")) return;
      addresses.add(candidate.split(" ")[4]);
      if (addresses.has("192.0.2.25") && addresses.has("2001:db8::5")) both.resolve();
    },
    onOpen() {}, onClose() {}, onMessage() {},
  });
  t.after(() => link.close());
  await link.offer();
  await both.promise;
});
