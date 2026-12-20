import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { closeReportPreview, grantReportSource, accessReportSource, revokeToolReportSources } from "./report-sources.ts";
import { createMicroToolHostApiBridge } from "./micro-tool-host-api.ts";
import { evaluateTwoStageGate } from "./automation-pipeline.ts";

function setup(t) {
  const folder = mkdtempSync(join(tmpdir(), "keyline-report-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const settings = new Map();
  const tool = { createdAt: 20, enabled: true, permissions: ["keyline:sources:read"] };
  const store = {
    getTool: () => tool,
    getWorkspaceSettingJson: k => settings.get(k),
    setWorkspaceSettingJson: (k, v) => settings.set(k, v),
    deleteWorkspaceSetting: k => settings.delete(k),
  };
  const file = (name, body = "库存\n3", time = 10) => {
    const path = join(folder, name);
    writeFileSync(path, body);
    utimesSync(path, time, time);
    return path;
  };
  const grant = path => grantReportSource(store, "tool", "org", path ? "file" : "folder", path || folder, "session");
  const read = (id, org = "org", slug = "tool", revoke = false) => accessReportSource(store, slug, org, id, revoke ? "revoke" : "read");
  return { folder, tool, store, file, grant, read };
}

test("report picker grants are opaque, scoped and explicitly revocable", async t => {
  const { tool, store, file, grant, read } = setup(t);
  const path = file("库存.csv");
  const preview = grant(path);
  closeReportPreview(store, "session");
  await assert.rejects(read(preview.id), /未授权/);
  const handle = grant(path);
  await accessReportSource(store, "tool", "org", handle.id, "keep");
  closeReportPreview(store, "session");
  assert.deepEqual(Object.keys(handle).sort(), ["id", "kind", "label"]);
  assert.equal(handle.label, "库存.csv");
  assert.equal((await read(handle.id)).text, "库存\n3");
  await assert.rejects(read(handle.id, "other"), /未授权/);
  await assert.rejects(read(handle.id, "org", "another"), /未授权/);
  await assert.rejects(read(path), /未授权/);
  tool.enabled = false;
  await assert.rejects(read(handle.id), /未授权/);
  tool.enabled = true;
  await read(handle.id, "org", "tool", true);
  await assert.rejects(read(handle.id), /未授权/);
  const second = grant(path);
  tool.createdAt++;
  await assert.rejects(read(second.id), /未授权/);
  const third = grant(path);
  revokeToolReportSources(store, "tool");
  await assert.rejects(read(third.id), /未授权/);
});

test("latest report ignores temp and symlink files and never silently falls back from broken data", async t => {
  const { folder, file, grant, read } = setup(t);
  const { id } = grant();
  await assert.rejects(read(id), /没有可读取/);
  const path = file("a.CSV");
  file("~$export.xlsx", "pending", 31);
  file(".hidden.csv", "pending", 32);
  file("b.tsv", "数量\n8", 20);
  file("c.tsv", "数量\n9", 20);
  file("other.json", "{}", 40);
  const link = join(folder, "latest.csv");
  symlinkSync(path, link);
  assert.throws(() => grant(link), /快捷方式/);
  assert.deepEqual(await read(id), { name: "c.tsv", updatedAt: 20000, text: "数量\n9" });
  file("bad.csv", "", 45);
  await assert.rejects(read(id), /为空/);
  file("bad.csv", Buffer.from([255]), 46);
  await assert.rejects(read(id), /编码/);
  file("bad.csv", Buffer.alloc(1024 * 1024 + 1), 47);
  await assert.rejects(read(id), /过大/);
  const fixed = grant(path);
  renameSync(path, join(folder, "moved.csv"));
  symlinkSync(join(folder, "moved.csv"), path);
  await assert.rejects(read(fixed.id), /失效/);
});

test("Bitable-only grant neither lists other connectors nor grants chat access", async () => {
  const bridge = createMicroToolHostApiBridge({
    getActiveOrgId: () => "org",
    listAgents: () => [{ id: "hidden", orgId: "org" }, { id: "other", orgId: "wrong" }],
    callEngine(method) {
      assert.equal(method, "connectors_list");
      return ["feishu", "github", "feishu"].map((platform, i) => ({
        binding: { enabled: true, agentId: i === 2 ? "other" : "hidden" },
        endpoint: { id: platform, label: "Test", platform, externalAppId: "private" },
      }));
    },
  });
  const invoke = (method, sourceOrgId = "org") => bridge({
    method, tool: { slug: "test" }, sourceOrgId, params: {}, declaredPermissions: new Set(["keyline:bitable:read"]),
  });
  const result = await invoke("keyline.connectors.list");
  assert.deepEqual(result.connectors, [{ endpointId: "feishu", label: "Test", platform: "feishu", enabled: true }]);
  await assert.rejects(invoke("keyline.connectors.listChats"), /未声明/);
  await assert.rejects(invoke("keyline.connectors.list", "another"), /已切换/);
});

test("business prefilter ignores timestamps but admits a recovery and respects an explicit hold", () => {
  const check = (rawOutput, previousHash, mode = "on_change") =>
    evaluateTwoStageGate({ mode, toolOutputText: JSON.stringify(rawOutput), rawOutput, previousHash });
  const first = check({ changeKey: "out:2", checkedAt: 101 });
  assert.equal(first.shouldWakeAgent, true);
  assert.equal(check({ changeKey: "out:2", checkedAt: 202 }, first.hash).shouldWakeAgent, false);
  assert.equal(check({ changeKey: "recovered", checkedAt: 203 }, first.hash).shouldWakeAgent, true);
  const hold = check({ changeKey: "wait", skip: true, skipReason: "等待第二天" }, first.hash, "always");
  assert.equal(hold.shouldWakeAgent, false);
  assert.equal(hold.skipReason, "等待第二天");
  assert.equal(check({ skip: true }, first.hash, "always").shouldWakeAgent, true);
});
