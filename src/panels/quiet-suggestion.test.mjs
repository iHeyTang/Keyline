import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";

const source = readFileSync(new URL("./useQuietSuggestion.ts", import.meta.url), "utf8");
const { code } = transformSync(source, { loader:"ts", format:"cjs" });

// Drive the timer, foreground state and RPC independently so ordering is deterministic.
function mount() {
  const state = { offer:null, modal:false, draft:false, focused:true, requests:[] };
  const document = { hasFocus:() => state.focused, querySelector:() => state.modal };
  const stubs = {
    react: {
      useState:() => [null, value => { state.offer = value; }],
      useEffectEvent:fn => fn,
      useEffect:fn => { state.dispose = fn(); },
    },
    "@tauri-apps/api/core": { isTauri:() => true },
    "@tauri-apps/api/event": { listen:async (_,fn) => { state.refresh = fn; } },
    "./draft-cache": { composerDraftCache:{
      hasNonEmpty:() => state.draft,
      subscribe:(_,fn) => { state.changed = fn; },
    } },
  };
  const module = {};
  runInNewContext(code, {
    module, document, HTMLElement:class {}, require:name => stubs[name],
    window:{ setTimeout:fn => { state.fire = fn; return 1; } },
    clearTimeout:() => { state.fire = undefined; },
  });
  module.exports.useQuietSuggestion("one", 350, () => new Promise(resolve => state.requests.push(resolve)), "draft");
  return state;
}

test("drafts cancel a pending suggestion even if the user clears the composer before it returns", async () => {
  const s = mount();
  s.fire();
  s.draft = true;
  s.changed();
  s.draft = false;
  s.changed();
  s.requests[0]("late");
  await Promise.resolve();
  assert.equal(s.offer, null);
  assert.equal(s.fire, undefined);
});

test("focus, modals, preference changes and leaving a task invalidate optional suggestions", async () => {
  const s = mount();
  s.focused = false;
  s.fire();
  assert.equal(s.requests.length, 0);
  s.focused = true;
  s.refresh();
  s.fire();
  s.modal = true;
  s.requests[0]("behind modal");
  await Promise.resolve();
  assert.equal(s.offer, null);
  s.modal = false;
  s.refresh();
  s.fire();
  s.refresh();
  s.fire();
  s.requests[2]("current");
  s.requests[1]("stale");
  await Promise.resolve();
  assert.equal(s.offer, "current");
  s.refresh();
  s.fire();
  s.dispose();
  s.requests[3]("old task");
  await Promise.resolve();
  assert.equal(s.offer, null);
});
