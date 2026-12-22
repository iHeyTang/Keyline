import test from "node:test";
import assert from "node:assert/strict";
import { cloudArtifactFrame } from "./cloud-artifact.ts";

test("only exact bounded responses can be encoded for Cloud; local metadata stays local", () => {
  const args = { id: "f", length: 4, offset: 2 };
  const result = { artifact: { id: "f", size: 5, name: "private" }, offset: 2, nextOffset: null, base64: "YWJj" };
  const packet = cloudArtifactFrame("req", args, result);
  assert.equal(packet.toString(), 'KLA1\n{"reqId":"req","id":"f","offset":2,"nextOffset":null,"total":5}\nabc');
  for (const diff of [{ offset: 1 }, { nextOffset: 5 }, { base64: "!!!!" }, { artifact: { id: "x", size: 5 } }]) {
    assert.equal(cloudArtifactFrame("req", args, { ...result, ...diff }), undefined);
  }
  assert.equal(cloudArtifactFrame("req", { ...args, length: 1024 ** 2 + 1 }, result), undefined);
});
