import "../plugins/provider-ui-fixture.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { initialWatcherTarget } from "./watcher.ts";

test("repository watcher resolves an enabled matching origin without guessing between accounts", () => {
  const root = "https://git.example.org";
  const enterprise = { id:"one", enabled:true, platform:"github", config:{githubWebBaseUrl:root} };
  const publicAccount = { ...enterprise, id:"public", config:{} };
  const url = root + "/org/repo.git";
  const none = {endpointId:"",repo:""};
  assert.deepEqual(initialWatcherTarget([publicAccount,enterprise],[url]),{endpointId:"one",repo:"org/repo"});
  assert.deepEqual(initialWatcherTarget([enterprise,{...enterprise,id:"two"}],[url]),none);
  assert.deepEqual(initialWatcherTarget([publicAccount,enterprise],[root+".invalid/org/repo"]),none);
  assert.deepEqual(initialWatcherTarget([{...enterprise,enabled:false}],[url]),none);
});
