import assert from "node:assert/strict";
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
