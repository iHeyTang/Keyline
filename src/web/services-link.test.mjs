import assert from "node:assert/strict";
import test from "node:test";
import { consumeDeviceLink, consumeTeamInvite, consumeServicesLink, isServicesLink } from "./services-link.ts";

test("only the add-on landing URL selects Services, without claiming other deep links", () => {
  const parse = path => isServicesLink(new URL(path, "https://cloud.example.invalid"));
  for (const path of ["/app/?settings=services", "/app?settings=services"]) assert.equal(parse(path),true);
  for (const path of ["/app/", "/app/task?settings=services", "/app/?settings=account",
    "/app/?settings=services&task=42", "/app/?settings=services&settings=other", "/app/?settings=services#other",
    "/?settings=services", "/app/?settings=https://example.invalid/"]) assert.equal(parse(path),false);
});

test("consume service intent once, preserving browser state and the current origin", () => {
  const location = new URL("https://cloud.example.invalid/app/?settings=services");
  const state = { anExistingFlag:true };
  const history = { state, replaceState(previous, title, path) {
    assert.equal(previous,state);
    assert.equal(path,"/app/");
    location.href = new URL(path,location).href;
  } };
  const saved = globalThis.window;
  globalThis.window = {location,history};
  try {
    assert.equal(consumeServicesLink(),true);
    assert.equal(consumeServicesLink(),false);
    assert.equal(location.href,"https://cloud.example.invalid/app/");
  } finally {
    if (saved === undefined) delete globalThis.window;
    else globalThis.window = saved;
  }
});

test("consume a team invitation once and leave other query parameters and history untouched", () => {
  const location = new URL("https://cloud.example.invalid/app/?task=A1&invite=test_42#top");
  const state = { id: 2 };
  const history = { state, replaceState(original, title, path) {
    assert.equal(original, state);
    location.href = new URL(path, location).href;
  }};
  const saved = globalThis.window;
  globalThis.window = { location, history };
  try {
    assert.equal(consumeTeamInvite(), "test_42");
    assert.equal(consumeTeamInvite(), "");
    assert.equal(location.href, "https://cloud.example.invalid/app/?task=A1#top");
    location.search = "?invite=https%3A%2F%2Fexample.invalid";
    assert.equal(consumeTeamInvite(), "");
  } finally {
    if (saved === undefined) delete globalThis.window;
    else globalThis.window = saved;
  }
});

test("device routes consume one target without losing team links or falling back on malformed links", () => {
  const saved = globalThis.window;
  const location = new URL("https://cloud.example.invalid/app/?device=mac%3A1&invite=team42#details");
  const state = { flag: true };
  globalThis.window = { location, history: { state, replaceState(previous, _title, path) {
    assert.equal(previous, state);
    location.href = new URL(path, location).href;
  } } };
  try {
    assert.equal(consumeDeviceLink(), "mac:1");
    assert.equal(location.href, "https://cloud.example.invalid/app/?invite=team42#details");
    assert.equal(consumeDeviceLink(), null);
    for (const query of ["?device=", "?device=mac&device=pc", "?device=" + "a".repeat(257)]) {
      location.search = query;
      assert.equal(consumeDeviceLink(), "");
    }
  } finally {
    if (saved === undefined) delete globalThis.window;
    else globalThis.window = saved;
  }
});
