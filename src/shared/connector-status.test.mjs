import assert from "node:assert/strict";
import test from "node:test";
import { latestConnectorStatus, recordConnectorStatus } from "./connector-status.ts";

test("a delayed list or error cannot undo a successful reconnect or change another account", () => {
  const error = { id: "a", status: "error", lastError: "offline", updatedAt: 10 };
  const other = { ...error, id: "b" };
  const connecting = { id: "a", status: "connecting", updatedAt: 11 };
  const connected = { id: "a", status: "connected", updatedAt: 12 };
  let updates = recordConnectorStatus(new Map(), connecting);
  assert.equal(latestConnectorStatus(updates, error).status, "connecting");
  updates = recordConnectorStatus(updates, connected);
  assert.equal(latestConnectorStatus(updates, error).lastError, undefined);
  assert.equal(latestConnectorStatus(updates, connecting).status, "connected");
  assert.equal(recordConnectorStatus(updates, error), updates);
  assert.equal(latestConnectorStatus(updates, other), other);
  const disabled = { ...connected, status: "disabled", updatedAt: 13 };
  assert.equal(latestConnectorStatus(updates, disabled), disabled);
});

test("the final stream event wins when a fast reconnect shares a millisecond with its snapshot", () => {
  const connecting = { id: "a", status: "connecting", updatedAt: 10 };
  const connected = { ...connecting, status: "connected" };
  const updates = [connecting, connected].reduce(recordConnectorStatus, new Map());
  assert.equal(latestConnectorStatus(updates, connecting).status, "connected");
});
