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

test("a full-ICE answer keeps UDP checks for when the caller can receive them, even with a silent STUN route", {
  timeout: 12_000, skip: !hasInterface && "WebRTC needs a non-loopback interface",
}, async t => {
  const caller = agentRtc({ iceServers: [], onOpen() {}, onMessage() {}, onClose() {} });
  t.after(() => caller.close());
  const offer = await caller.offer();
  const host = /^a=candidate:\S+ 1 udp \d+ (\d+\.\d+\.\d+\.\d+) \d+ typ host/m.exec(offer)?.[1];
  if (!host) return t.skip("No local IPv4 candidate");

  // Replace the caller's candidates with one local UDP sink. It records
  // the first connectivity check without answering it or running a relay.
  const sink = createSocket("udp4");
  sink.bind(0, host);
  await once(sink, "listening");
  t.after(() => sink.close());
  const firstCheck = once(sink, "message").then(([data]) => {
    assert.equal(data.readUInt16BE(0), 1); // STUN Binding request
    return performance.now();
  });
  const localOffer = offer.replace(/^a=candidate:.*\r?\n/gm, "").replace(
    /^m=application.*\r?\n/m,
    `$&a=candidate:qa 1 udp 2122260223 ${host} ${sink.address().port} typ host\r\n`,
  );
  const receiver = agentRtc({
    iceServers: [await localStun(t, "udp4"), await localStun(t, "udp4", "192.0.2.25")],
    iceTcp: "passive", onOpen() {}, onMessage() {}, onClose() {},
  });
  t.after(() => receiver.close());
  const answer = await receiver.answer(localOffer);
  const answerAt = performance.now();
  assert.match(answer, /^a=candidate:.* 192\.0\.2\.25 \d+ typ srflx/m);
  assert.match(answer, / tcptype passive/);
  const lead = answerAt - await firstCheck;
  assert.ok(Math.abs(lead) < 250, `first check led the answer by ${Math.round(lead)} ms`);
});

test("closing a full-ICE retry cancels the pending answer while STUN is gathering", {
  timeout: 10_000, skip: !hasInterface && "WebRTC needs a non-loopback interface",
}, async t => {
  const stun = createSocket("udp4");
  stun.bind(0, "127.0.0.1");
  await once(stun, "listening");
  t.after(() => stun.close());
  const caller = agentRtc({ iceServers: [], onOpen() {}, onMessage() {}, onClose() {} });
  const receiver = agentRtc({
    iceServers: ["stun:127.0.0.1:" + stun.address().port],
    iceTcp: "passive", onOpen() {}, onMessage() {}, onClose() {},
  });
  t.after(() => { caller.close(); receiver.close(); });
  const gathering = once(stun, "message");
  const cancelled = assert.rejects(receiver.answer(await caller.offer()), /closed/i);
  await gathering;
  receiver.close();
  await cancelled;
});

test("a full-ICE retry can pass DTLS and data over TCP alone, and closes the listener with the session", {
  timeout: 14_000, skip: !hasInterface && "WebRTC needs a non-loopback interface",
}, async t => {
  const { createServer } = await import("node:net");
  const { setTimeout: pause } = await import("node:timers/promises");
  const roundtrip = Promise.withResolvers();
  const caller = agentRtc({
    iceServers: [], iceTcp: "active",
    onOpen: () => caller.send("request"), onMessage: roundtrip.resolve, onClose() {},
  });
  const receiver = agentRtc({
    iceServers: [await localStun(t, "udp4", "192.0.2.25")], iceTcp: "passive",
    onOpen() {}, onMessage: data => receiver.send("echo:" + data), onClose() {},
  });
  const close = () => { caller.close(); receiver.close(); };
  t.after(close);
  // Restrict only the test signaling wire, leaving the host OS network untouched.
  const tcpOnly = sdp => sdp.split("\r\n").filter(line => !/^a=candidate:.* 1 udp /i.test(line)).join("\r\n");
  const offer = tcpOnly(await caller.offer());
  assert.match(offer, / tcptype active/);
  assert.doesNotMatch(offer, / tcptype passive| typ relay| 1 udp /i);
  const answer = tcpOnly(await receiver.answer(offer));
  const listeners = answer.split("\r\n").filter(line => line.includes(" tcptype passive"));
  assert.ok(listeners.length && listeners.length <= 8);
  assert.doesNotMatch(answer, / typ relay| 1 udp /i);
  await caller.accept(answer);
  assert.equal(await roundtrip.promise, "echo:request");
  close();
  for (const line of listeners) {
    const [, , , , host, port] = line.split(" ");
    for (let retry = 0; ; retry++) {
      const server = createServer();
      try {
        server.listen({ host, port: Number(port), exclusive: true });
        await once(server, "listening");
        break;
      } catch (error) {
        if (error.code !== "EADDRINUSE" || retry >= 20) throw error;
        await pause(25);
      } finally {
        if (server.listening) server.close();
      }
    }
  }
});

test("desktop expands only configured STUN names across both families, with bounded fallback and no defaults", async t => {
  const { agentStunRoutes } = await import("./agent-rtc-routes.ts");
  const requests = [];
  const lookup = async host => {
    requests.push(host);
    return [
      { address: "2001:db8::25", family: 6 }, { address: "192.0.2.1", family: 4 },
      { address: "192.0.2.2", family: 4 },
    ];
  };
  const servers = (...urls) => urls.map(urls => ({ urls }));
  assert.deepEqual(await agentStunRoutes([], lookup), []);
  assert.deepEqual(await agentStunRoutes(servers("stun:stun.test:3478", "stun:stun.test:3480", "stun:192.0.2.1:3478"), lookup),
    servers("stun:192.0.2.1:3478", "stun:[2001:db8::25]:3478", "stun:192.0.2.1:3480", "stun:[2001:db8::25]:3480"));
  assert.deepEqual(requests, ["stun.test"]);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stalled = agentStunRoutes(servers("stun:slow.test", "stun:192.0.2.7"), () => new Promise(() => {}));
  t.mock.timers.tick(301);
  assert.deepEqual(await stalled, servers("stun:slow.test", "stun:192.0.2.7"));
});

test("a dual-stack STUN hostname reaches the IPv6 mapping, even when IPv4 does not answer", {
  timeout: 12_000, skip: !hasInterface && "WebRTC needs a non-loopback interface",
}, async t => {
  const { lookup } = await import("node:dns/promises");
  if (!(await lookup("localhost", { all: true })).some(a => a.address === "::1")) return t.skip("No localhost AAAA");
  let server;
  try {
    server = (await localStun(t, "udp6", "2001:db8::34")).replace("[::1]", "localhost");
  } catch (error) {
    if (["EADDRNOTAVAIL", "EAFNOSUPPORT"].includes(error.code)) return t.skip("No IPv6 loopback");
    throw error;
  }
  const received = Promise.withResolvers();
  const link = agentRtc({
    iceServers: [server],
    onCandidate(candidate) {
      if (candidate.includes(" 2001:db8::34 ") && candidate.includes(" typ srflx")) received.resolve(candidate);
    },
    onOpen() {}, onClose() {}, onMessage() {},
  });
  t.after(() => link.close());
  await link.offer();
  const line = await received.promise;
  assert.match(line, / raddr :: rport \d+/);
});
