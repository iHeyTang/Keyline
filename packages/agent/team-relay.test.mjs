import assert from "node:assert/strict";
import test from "node:test";
import { normalizeTeamCode, teamFilesRpc } from "./team-relay.ts";

const spaceId = "spc_3f8826aa2d8618cf";
const unexpected = () => assert.fail("Unexpected file access or network call");

test("team invite codes work as text, deep links and browser addresses", () => {
  for (const raw of [
    " AbC-21 ", "#abc-21", "keyline://join-space/AbC-21", "/join/abc-21",
    "https://work.example.invalid/join/abc-21/?lang=en",
    "https://work.example.invalid/app/?lang=en&invite=ABC-21#open", "/app?invite=Abc-21",
  ]) assert.equal(normalizeTeamCode(raw), "abc-21", raw);
  for (const raw of [
    "", "foo bar", "../", "https://example.invalid/nope/?invite=abc",
    "/join/abc/extra", "keyline://join-space/", "file:///join/abc",
    "/app/?invite=a%2Fb", "/join/" + "a".repeat(129),
  ]) assert.equal(normalizeTeamCode(raw), "", raw);
});

test("personal resource sharing routes validate path segments and reject removed team file relay methods", async () => {
  const calls = [];
  const invoke = (method, args) => teamFilesRpc(method, args, async (url, init) => {
    calls.push([init?.method ?? "GET", url]);
    return { ok: true };
  });
  const id = "res-abc";
  await invoke("personal_resources", {});
  await invoke("personal_resource_share", { spaceId, id });
  await invoke("personal_resource_unshare", { spaceId, slug: "designer" });
  await invoke("personal_resource_remove", { id });
  await assert.rejects(invoke("personal_resource_unshare", { spaceId, slug: ".." }), /标识/);
  await assert.rejects(invoke("personal_resource_share", { spaceId: "a/b", id }), /标识/);
  for (const removed of ["team_files", "team_file_upload", "team_file_download", "team_file_remove", "personal_files", "personal_file_share", "personal_file_remove"]) {
    await assert.rejects(teamFilesRpc(removed, { spaceId }, unexpected), /已下线/);
  }
  assert.deepEqual(calls, [
    ["GET", "/v1/marketplace/personal"],
    ["POST", "/v1/marketplace/personal/res-abc/share"],
    ["DELETE", "/v1/spaces/" + spaceId + "/templates/designer"],
    ["DELETE", "/v1/marketplace/personal/res-abc"],
  ]);
});
