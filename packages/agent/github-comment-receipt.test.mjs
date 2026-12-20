import { providerExports } from "./connectors/provider-test-fixture.mjs";
import assert from "node:assert/strict";
import test from "node:test";

const { commentGitHubIssue } = providerExports("github");

const base = "https://example.invalid/api/v3";
const issue = base + "/repos/team/repo/issues/7";
const comment = base + "/repos/team/repo/issues/comments/88";
const row = { id: 88, node_id: "opaque", issue_url: issue, body: "hello", user: { id: 101, login: "me" } };

function fixture({ receipt, location, read }) {
  const calls = [], recorded = [];
  const ctx = {
    endpoint: { externalActorId: "101", config: { githubApiBaseUrl: base } },
    secrets: { githubToken: "fixture" },
    recordPostedItem: id => recorded.push(id),
    fetchImpl: async (url, init) => {
      calls.push([init.method, url, init.redirect]);
      if (init.method === "POST") return new Response(receipt ? JSON.stringify(receipt) : null,
        { status: 201, headers: location ? { location } : {} });
      if (read instanceof Error) throw read;
      return Response.json(read);
    },
  };
  return { calls, recorded, send: () => commentGitHubIssue(ctx, { repo: "team/repo", issueNumber: 7, body: "hello" }) };
}

for (const [name, options, expected] of [
  ["same API location", { location: comment, read: row }, comment],
  ["relative location", { location: new URL(comment).pathname, read: row }, comment],
  ["matching node ID", { receipt: { node_id: row.node_id }, read: [row] }, issue + "/comments?per_page=100"],
]) {
  test("GitHub recovers a uniquely verified comment from " + name, async () => {
    const f = fixture(options);
    assert.equal((await f.send()).id, row.id);
    assert.deepEqual(f.calls, [["POST", issue + "/comments", undefined], ["GET", expected, "error"]]);
    assert.deepEqual(f.recorded, ["comment:88"]);
  });
}

for (const [name, options] of [
  ["empty 201 with identical text", { read: [row] }],
  ["invalid receipt ID", { receipt: { id: true }, read: [row] }],
  ["duplicate node", { receipt: { node_id: row.node_id }, read: [row, row] }],
  ["foreign location", { location: "https://other.invalid/comments/88", read: [row] }],
  ["another author", { location: comment, read: { ...row, user: { id: 202 } } }],
  ["another issue", { location: comment, read: { ...row, issue_url: issue + "0" } }],
  ["another ID", { location: comment, read: { ...row, id: 99 } }],
  ["changed body", { location: comment, read: { ...row, body: "other" } }],
  ["readback failure", { read: new Error("simulated") }],
]) {
  test("GitHub leaves the delivery unknown without resubmission on " + name, async () => {
    const f = fixture(options);
    await assert.rejects(f.send(), /评论 ID.*结果未知/);
    assert.deepEqual(f.calls.map(c => c[0]), ["POST", "GET"]);
    assert.ok(f.calls[1][1].startsWith(base + "/repos/team/repo/issues/"));
    assert.equal(f.calls[1][2], "error");
    assert.deepEqual(f.recorded, []);
  });
}
