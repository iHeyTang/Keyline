import assert from "node:assert/strict";
import test from "node:test";
import { normalizeTeamCode, TEAM_FILE_MAX, teamFilesRpc } from "./team-relay.ts";

const spaceId = "spc_3f8826aa2d8618cf";
const attachmentId = "team_e6b5bd66-5a0f-43c5-a141-9b5783ae5078";
const base = "/v1/spaces/" + spaceId + "/attachments";
const item = base + "/" + attachmentId;
const file = new Blob([Uint8Array.from([1, 2, 3])], { type: "application/pdf" });
const uploadUrl = "https://storage.example.invalid/team-relay/item?signature=dummy";
const args = { spaceId, filename: "工作计划.pdf" };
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

test("list, download and delete only address the selected team, validating each path segment", async () => {
  const calls = [];
  const api = async (url, init) => {
    calls.push([url, init]);
    return { downloadUrl: uploadUrl };
  };
  const request = (method, input) => teamFilesRpc(method, input, api, unexpected, unexpected);
  await request("team_files", { spaceId, page: 2 });
  await request("team_files", { spaceId, page: -1 });
  assert.equal((await request("team_file_download", { spaceId, attachmentId })).downloadUrl, uploadUrl);
  await request("team_file_remove", { spaceId, attachmentId });
  for (const value of [undefined, null, 12, "", "a/b", "..", "a%2fb", "?x", "abc ", "a".repeat(161)]) {
    await assert.rejects(request("team_files", { spaceId: value }), /标识/);
    await assert.rejects(request("team_file_remove", { spaceId, attachmentId: value }), /标识/);
  }
  assert.deepEqual(calls, [
    [base + "?page=2&pageSize=30", undefined],
    [base + "?page=1&pageSize=30", undefined],
    [item + "/presign-download", { method: "POST", body: {} }],
    [item, { method: "DELETE" }],
  ]);
});

test("team upload honors the exact signed headers, isolates object storage and confirms after PUT", async () => {
  for (const signed of [
    { "content-type": "application/pdf", "if-none-match": "*" },
    { "Content-Type": "application/octet-stream", "If-None-Match": "*" },
    { "if-none-match": "*" },
  ]) {
    const calls = [];
    const api = async (url, init) => {
      calls.push([url, init]);
      if (url === base + "/presign-upload") return { uploadUrl, attachmentId, headers: signed };
      return { item: { attachmentId } };
    };
    const put = async (url, init) => {
      calls.push([url, init.method]);
      assert.equal(init.credentials, "omit");
      assert.equal(init.redirect, "error");
      assert.equal(init.referrerPolicy, "no-referrer");
      assert.equal(init.body, file);
      const headers = new Headers(init.headers);
      assert.equal(headers.get("content-type"), new Headers(signed).get("content-type") || file.type);
      assert.equal(headers.get("if-none-match"), "*");
      assert.equal(headers.has("authorization"), false);
      return new Response(null, { status: 200 });
    };
    const sent = await teamFilesRpc("team_file_upload", args, api, () => file, put);
    assert.deepEqual(sent, { item: { attachmentId } });
    assert.deepEqual(calls, [
      [base + "/presign-upload", { method: "POST", body: { ownership: "personal", filename: args.filename, mimeType: file.type, sizeBytes: 3 } }],
      [uploadUrl, "PUT"],
      [item + "/complete", { method: "POST", body: {} }],
    ]);
  }
});

test("team upload rejects invalid files, failed reservations and malformed tickets before transferring bytes", async () => {
  for (const blob of [new Blob(), { size: TEAM_FILE_MAX + 1 }]) {
    await assert.rejects(teamFilesRpc("team_file_upload", args, unexpected, () => blob, unexpected), /32 MiB/);
  }
  const refused = async (path) => {
    assert.equal(path, base + "/presign-upload");
    throw new Error("TEAM_STORAGE_LIMIT");
  };
  await assert.rejects(teamFilesRpc("team_file_upload", args, refused, () => file, unexpected), /TEAM_STORAGE_LIMIT/);
  await assert.rejects(teamFilesRpc("team_file_upload", args, async () => ({
    uploadUrl, attachmentId: "../other",
  }), () => file, unexpected), /标识/);
  await assert.rejects(teamFilesRpc("team_file_download", { spaceId, attachmentId }, async () => ({
    downloadUrl: "file:///tmp/file",
  }), unexpected, unexpected), /中转地址/);
});

test("failed PUT cancels the reservation, while lost confirmation never deletes a committed file", async () => {
  for (const status of ["transport", "http", "confirmation"]) {
    const steps = [];
    const api = (url, init) => {
      steps.push(init.method + " " + url);
      if (url === base + "/presign-upload") return Promise.resolve({ uploadUrl, attachmentId });
      if (init.method === "DELETE") throw new Error("login changed");
      throw new Error("lost confirmation");
    };
    const put = async () => {
      if (status === "transport") throw new Error("lost connection");
      return new Response(null, { status: status === "http" ? 413 : 200 });
    };
    await assert.rejects(teamFilesRpc("team_file_upload", args, api, () => file, put),
      status === "transport" ? /lost connection/ : status === "http" ? /413/ : /lost confirmation/);
    assert.deepEqual(steps, [
      "POST " + base + "/presign-upload",
      status === "confirmation" ? "POST " + item + "/complete" : "DELETE " + item,
    ]);
  }
});

test("personal originals, group grants and deletion use distinct routes", async () => {
  const calls = [];
  const invoke = (method, args) => teamFilesRpc(method, args, async (url, init) => {
    calls.push([init?.method ?? "GET", url]);
    return { ok: true };
  }, unexpected, unexpected);
  await invoke("personal_files", {});
  await invoke("personal_file_share", { spaceId, attachmentId });
  await invoke("team_file_remove", { spaceId, attachmentId });
  await invoke("personal_file_remove", { attachmentId });
  const id = "res-abc";
  await invoke("personal_resources", {});
  await invoke("personal_resource_share", { spaceId, id });
  await invoke("personal_resource_unshare", { spaceId, slug: "designer" });
  await invoke("personal_resource_remove", { id });
  await assert.rejects(invoke("personal_resource_unshare", { spaceId, slug: ".." }), /标识/);
  await assert.rejects(invoke("personal_file_share", { spaceId: "a/b", attachmentId }), /标识/);
  assert.deepEqual(calls, [
    ["GET", "/v1/me/shared-files?page=1&pageSize=30"],
    ["POST", "/v1/me/shared-files/" + attachmentId + "/shares/" + spaceId],
    ["DELETE", item],
    ["DELETE", "/v1/me/shared-files/" + attachmentId],
    ["GET", "/v1/marketplace/personal"],
    ["POST", "/v1/marketplace/personal/res-abc/share"],
    ["DELETE", "/v1/spaces/" + spaceId + "/templates/designer"],
    ["DELETE", "/v1/marketplace/personal/res-abc"],
  ]);
});
