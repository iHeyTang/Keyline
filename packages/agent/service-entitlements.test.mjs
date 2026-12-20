import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AgentStore } from "./store.ts";
import { KeylineCloudService } from "./keyline-cloud.ts";

test("service entitlements use the signed-in account, recheck cloud upgrades and stop after logout", async t => {
  const old = process.env.KEYLINE_DISABLE_AUTO_SYNC;
  process.env.KEYLINE_DISABLE_AUTO_SYNC = "1";
  const dir = mkdtempSync(join(tmpdir(), "keyline-entitlements-test-"));
  const store = new AgentStore(dir);
  const serverUrl = "https://cloud.test";
  const user = { id: "test-user", email: "user@example.invalid" };
  store.workspace.setWorkspaceSettingJson("keyline_cloud_state_v1", { user, serverUrl });
  const session = JSON.stringify({
    userId: user.id, deviceId: "dev", serverUrl, expiresAt: Date.now() + 600000,
    accessToken: "test-access", refreshToken: "test-refresh",
  });
  let capabilities = [];
  const queries = [];
  const cloud = new KeylineCloudService({
    store,
    secrets: { get: async () => session, set: async () => {}, delete: async () => {} },
    fetchImpl: async (url, init) => {
      if (url === serverUrl + "/v1/meta/region") return Response.json({ok: true, capabilities});
      if (url === serverUrl + "/v1/auth/oauth/providers") return Response.json({ok: true, providers: []});
      if (url === serverUrl + "/v1/auth/logout") return Response.json({ok: true});
      queries.push([url, init]);
      return Response.json({
        ok: true, account: user, plans: [], grants: [], teams: [], isAdmin: true, adminUrl: "/admin/services",
        ai: { enabled: false, remainingPercent: 0, resetsAt: Date.now(), packRemainingPercent: null },
        cloud: { storageMB: null, usedBytes: 0, retentionDays: 1 },
      });
    },
  });
  t.after(() => {
    cloud.close();
    store.close();
    rmSync(dir, {recursive:true, force:true});
    if (old == null) delete process.env.KEYLINE_DISABLE_AUTO_SYNC;
    else process.env.KEYLINE_DISABLE_AUTO_SYNC = old;
  });
  assert.deepEqual(await cloud.getEntitlements(), {state:"unsupported"});
  assert.equal(queries.length, 0);
  capabilities = ["entitlements.v1"];
  const result = await cloud.getEntitlements();
  assert.equal(result.state, "ready");
  assert.equal(result.summary.isAdmin, false);
  assert.equal("adminUrl" in result.summary, false);
  assert.equal(result.serverUrl, serverUrl);
  assert.equal(result.summary.account.id, user.id);
  assert.equal(queries.length, 1);
  const [[url, init]] = queries;
  assert.equal(url, serverUrl + "/v1/entitlements?bundles=1");
  assert.equal(init.method, "GET");
  assert.equal(init.headers.authorization, "Bearer test-access");
  assert.equal(init.headers["x-keyline-client-kind"], "desktop");
  assert.ok(init.headers["x-keyline-client-version"]);
  await cloud.logout();
  assert.deepEqual(await cloud.getEntitlements(), {state:"signedOut"});
  assert.equal(queries.length, 1);
});
