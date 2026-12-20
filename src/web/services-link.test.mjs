import assert from "node:assert/strict";
import test from "node:test";
import { consumeTeamInvite, consumeServicesLink, isServicesLink } from "./services-link.ts";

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
