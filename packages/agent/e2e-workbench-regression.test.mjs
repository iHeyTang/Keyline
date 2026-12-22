import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";

import { AgentStore } from "./store.ts";
import { AgentEngine } from "./engine.ts";
import { extractZipArchive } from "./ktool-zip.ts";
import {
  KEYLINE_APP_VERSION,
  checkForAppUpdate,
  compareSemver,
  exportDiagnosticBundle,
  scrubDiagnosticText,
} from "./diagnostics-updater.ts";
import {
  buildKeylineDeepLink,
  callCliBridge,
  discoverCliBridge,
  runKeylineCli,
} from "../../scripts/keyline-cli.mjs";

function startJsonServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

test("App update checks use the official release and the appropriate installer by default", async (t) => {
  const previousFeed = process.env.KEYLINE_UPDATE_FEED_URL;
  t.after(() => {
    if (previousFeed === undefined) delete process.env.KEYLINE_UPDATE_FEED_URL;
    else process.env.KEYLINE_UPDATE_FEED_URL = previousFeed;
  });
  delete process.env.KEYLINE_UPDATE_FEED_URL;

  const origin = "https://keyline.iheytang.com";
  let officialVersion = "0.5.2";
  let mirrorAvailable = true;
  const fetchOfficial = async (url) => {
    assert.equal(url, `${origin}/v1/meta/region`);
    return Response.json({ ok: true, publicSite: {
      releaseVersion: officialVersion,
      ...(mirrorAvailable ? { downloadMirror: "oss" } : {}),
    } });
  };
  const officialOptions = { currentVersion: "0.4.2", feedUrl: " ", fetchImpl: fetchOfficial };
  const installs = [
    ["darwin", "arm64", "/downloads/latest/Keyline-Setup-aarch64-apple-darwin.zip"],
    ["darwin", "x64", "/downloads/latest/Keyline-Setup-x86_64-apple-darwin.zip"],
    ["win32", "x64", "/downloads/latest/Keyline-Setup-x86_64-pc-windows-msvc.exe"],
    ["win32", "arm64", "/#download"],
  ];
  for (const [platform, arch, downloadPath] of installs) {
    const result = await checkForAppUpdate({ ...officialOptions, platform, arch });
    assert.equal(result.status, "update_available");
    assert.equal(result.latestVersion, "0.5.2");
    assert.equal(result.downloadUrl, `${origin}${downloadPath}`);
  }
  const latest = await checkForAppUpdate({ ...officialOptions, currentVersion: officialVersion });
  assert.equal(latest.status, "up_to_date");
  assert.equal(latest.updateAvailable, false);

  mirrorAvailable = false;
  const fallback = await checkForAppUpdate({ ...officialOptions, platform: "darwin", arch: "arm64" });
  assert.equal(fallback.status, "update_available");
  assert.equal(fallback.downloadUrl, `${origin}/#download`);

  officialVersion = "invalid";
  assert.equal((await checkForAppUpdate(officialOptions)).status, "error");

  const customOverride = "https://example.com/updates.json";
  const envOverride = "https://example.org/updates.json";
  process.env.KEYLINE_UPDATE_FEED_URL = envOverride;
  for (const [feedUrl, expectedUrl] of [["", envOverride], [customOverride, customOverride]]) {
    const result = await checkForAppUpdate({
      feedUrl,
      currentVersion: "0.4.2",
      fetchImpl: async (url) => {
        assert.equal(url, expectedUrl);
        return Response.json({ version: "0.4.3", url });
      },
    });
    assert.equal(result.status, "update_available");
    assert.equal(result.downloadUrl, expectedUrl);
  }
});

test("Updater semver check & sanitized diagnostic bundle export (zero secrets)", async () => {
  assert.ok(compareSemver("0.5.0", "0.4.0") > 0);
  assert.ok(compareSemver("0.4.0", "0.4.0-rc.1") > 0);
  assert.equal(compareSemver("v0.4.0", "0.4.0"), 0);

  const scrubbed = scrubDiagnosticText(
    "Failed with Bearer eyJhbGciOiJIUzI1NiJ9.abcdef and key sk-proj-1234567890abcdef and password=supersecretvalue",
  );
  assert.ok(!scrubbed.includes("eyJhbGciOiJIUzI1NiJ9"));
  assert.ok(!scrubbed.includes("sk-proj-1234567890abcdef"));
  assert.ok(!scrubbed.includes("supersecretvalue"));
  assert.ok(scrubbed.includes("[REDACTED]"));

  const updateSrv = await startJsonServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url === "/latest.json") {
      res.end(JSON.stringify({
        version: "0.5.2",
        notes: "Added Windows parity and bidirectional local CLI.",
        pub_date: "2026-12-13T12:00:00Z",
        platforms: {
          "darwin-aarch64": { url: "https://releases.example.com/Keyline_0.5.2_aarch64.dmg" },
          "windows-x86_64": { url: "https://releases.example.com/Keyline_0.5.2_x64-setup.exe" },
        },
      }));
    } else {
      res.end(JSON.stringify({
        version: null,
        tag_name: `v${KEYLINE_APP_VERSION}`,
        body: "Current release",
        html_url: "https://github.com/example/keyline/releases/tag/v0.4.0",
      }));
    }
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "keyline-diag-"));
  const store = new AgentStore(tmpDir);
  try {
    const available = await checkForAppUpdate({
      currentVersion: "0.4.0",
      feedUrl: `${updateSrv.baseUrl}/latest.json`,
      platform: "win32",
      arch: "x64",
    });
    assert.equal(available.status, "update_available");
    assert.equal(available.updateAvailable, true);
    assert.equal(available.latestVersion, "0.5.2");
    assert.equal(available.downloadUrl, "https://releases.example.com/Keyline_0.5.2_x64-setup.exe");

    const upToDate = await checkForAppUpdate({
      currentVersion: KEYLINE_APP_VERSION,
      feedUrl: `${updateSrv.baseUrl}/github-latest`,
    });
    assert.equal(upToDate.status, "up_to_date");
    assert.equal(upToDate.updateAvailable, false);

    // Record an audit event containing a simulated secret to prove double-scrubbing inside diagnostics ZIP
    store.audit.record({
      category: "secret_access",
      action: "cli_env_check",
      actorType: "system",
      riskLevel: "high",
      outcome: "blocked",
      target: "Blocked accidental token ghp_secret1234567890abcdef1234",
      detail: { header: "Authorization: Bearer my-super-secret-bearer-token-999" },
    });

    const bundle = exportDiagnosticBundle(store);
    assert.ok(fs.existsSync(bundle.path));
    assert.ok(bundle.sizeBytes > 100);
    const entries = extractZipArchive(Buffer.from(bundle.base64, "base64"));
    const names = entries.map((e) => e.name).sort();
    assert.deepEqual(names, ["README.txt", "audit-recent.json", "diagnostics.json", "recent-runs.json"]);

    const auditJson = entries.find((e) => e.name === "audit-recent.json").data.toString("utf8");
    assert.ok(!auditJson.includes("ghp_secret1234567890abcdef1234"));
    assert.ok(!auditJson.includes("my-super-secret-bearer-token-999"));
    assert.ok(auditJson.includes("[REDACTED]"));
  } finally {
    store.close();
    await updateSrv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("End-to-End Desktop Workbench Regression: Org/Project/Memory/BuiltinTools/WebWatcher/Sandbox/BackupV2/CLI Bridge", async () => {
  const prevDisable = process.env.KEYLINE_DISABLE_CLI_BRIDGE;
  delete process.env.KEYLINE_DISABLE_CLI_BRIDGE;

  let webPageText = "Release v1.0.0";
  const webSrv = await startJsonServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<html><body><div id="status">${webPageText}</div></body></html>`);
  });

  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "keyline-e2e-a-"));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "keyline-e2e-b-"));
  const storeA = new AgentStore(dirA);
  const storeB = new AgentStore(dirB);
  const hostCalls = [];
  const engineA = new AgentEngine(
    storeA,
    async (method, args) => {
      hostCalls.push({ method, args });
      if (method === "browser.create_tab") return { url: args.url, title: "Demo" };
      return {};
    },
    () => {},
  );
  const engineB = new AgentEngine(storeB, async () => ({}), () => {});

  try {
    // 1. Start authenticated LocalCliServer & verify auth enforcement + CLI commands
    const manifest = await engineA.localCliServer.start();
    assert.ok(manifest.port > 0);
    assert.ok(fs.existsSync(path.join(dirA, "cli-bridge.json")));

    // Unauthorized call MUST fail with 401
    const unauth = await fetch(`http://127.0.0.1:${manifest.port}/health`, {
      headers: { Authorization: "Bearer wrong-token" },
    });
    assert.equal(unauth.status, 401);

    // Discover & invoke via scripts/keyline-cli.mjs
    const bridgePath = path.join(dirA, "cli-bridge.json");
    const discovered = discoverCliBridge(bridgePath);
    assert.equal(discovered.port, manifest.port);
    const health = await callCliBridge(discovered, "/health");
    assert.equal(health.ok, true);

    const statusCli = await runKeylineCli(["status", "--json", "--bridge", bridgePath]);
    assert.equal(statusCli.data.ok, true);
    assert.equal(statusCli.data.version, KEYLINE_APP_VERSION);

    // Backwards-compatible keyline:// deep link builder still intact
    const deep = buildKeylineDeepLink(["task", "整理周报", "--print-url"]);
    assert.equal(deep.printOnly, true);
    assert.ok(deep.url.startsWith("keyline://task?"));

    // 2. Organization + Project + Memory Governance (conflict audit + consolidation)
    const org = storeA.workspace.upsertOrganization({
      id: "org-e2e",
      name: "E2E Engineering",
      workspaceDir: path.join(dirA, "workspace"),
    });
    const proj = storeA.workspace.upsertProject({
      id: "proj-e2e",
      orgId: org.id,
      name: "Core Platform",
      code: "CORE",
      workspaceDir: path.join(dirA, "workspace", "core"),
    });
    assert.equal(proj.orgId, org.id);

    storeA.memoryUpdate("global", "build_tool", "默认构建工具使用 pnpm 而不是 npm", "user");
    storeA.memoryUpdate("agent:coder", "build-tool", "默认构建工具使用 npm 而不是 pnpm", "agent:coder");
    const auditReport = await engineA.handle("memory_audit_conflicts", {});
    assert.ok(Array.isArray(auditReport.conflicts));
    assert.ok(auditReport.conflicts.length >= 1);
    assert.ok(auditReport.totalChecked >= 2);

    // 3. Core built-in tools list stays stable and supports 0-Token local tool chain piping
    const listedTools = await engineA.handle("tools_list", {});
    assert.ok(listedTools.every((t) => t.id !== "keyline.clipboard-history"));
    const demoPkgDir = path.join(dirA, "e2e-json-tool");
    fs.mkdirSync(demoPkgDir, { recursive: true });
    fs.writeFileSync(path.join(demoPkgDir, "manifest.json"), JSON.stringify({
      slug: "e2e-json-tool",
      title: "E2E JSON",
      description: "E2E chain test tool",
      version: "1.0.0",
      entry: "tool.mjs",
      ui: "schema",
      permissions: [],
    }), "utf8");
    fs.writeFileSync(path.join(demoPkgDir, "tool.mjs"), `
export default async function run(input) {
  return { output: { parsed: JSON.parse(String(input.text || "{}")) } };
}
`, "utf8");
    const demoTool = storeA.workspace.upsertTool({
      slug: "e2e-json-tool",
      title: "E2E JSON",
      sourceKind: "community_package",
      packageDir: demoPkgDir,
    });
    const chainRes = await engineA.handle("tool_chain_run", {
      initialInput: { text: '{"ok":true,"items":[1,2,3]}' },
      steps: [
        { toolId: demoTool.id, input: {} },
      ],
    });
    assert.equal(chainRes.steps.length, 1);
    assert.equal(chainRes.finalOutput.parsed.ok, true);

    // 4. WebWatcher 0-Token gate: baseline -> unchanged skip -> changed diff trigger
    const watcher = await engineA.handle("web_watcher_create", {
      orgId: org.id,
      projectId: proj.id,
      title: "状态监控",
      url: `${webSrv.baseUrl}/status`,
      selector: "#status",
      extractMode: "text",
      intervalMinutes: 15,
    });
    const p1 = await engineA.handle("web_watcher_poll_now", { id: watcher.id });
    assert.equal(p1.seeded, true);
    assert.equal(p1.changed, false);

    const p2 = await engineA.handle("web_watcher_poll_now", { id: watcher.id });
    assert.equal(p2.skippedUnchanged, true);
    assert.equal(p2.changed, false);

    webPageText = "Release v1.1.0 - Critical Patch";
    const p3 = await engineA.handle("web_watcher_poll_now", { id: watcher.id });
    assert.equal(p3.changed, true);
    assert.ok(p3.diffSummary.includes("v1.1.0"));

    // 5. Budget Guardrails + OS Sandbox + Audit Trail RPC via Local CLI Bridge!
    await engineA.handle("budget_routing_update", {
      policy: { dailyBudgetUsd: 12.5, tieredRoutingEnabled: true },
    });
    const budgetCfg = await engineA.handle("budget_routing_get", {});
    assert.equal(budgetCfg.policy.dailyBudgetUsd, 12.5);
    assert.equal(budgetCfg.policy.tieredRoutingEnabled, true);

    storeA.audit.record({
      category: "sandbox_exec",
      action: "e2e_verify",
      actorType: "system",
      riskLevel: "low",
      outcome: "allowed",
      target: "sandbox-e2e",
      detail: { note: "E2E sandbox smoke event" },
    });
    const cliAudit = await runKeylineCli(["audit", "--limit", "5", "--bridge", bridgePath]);
    assert.ok(Array.isArray(cliAudit.data.events));
    assert.ok(cliAudit.data.events.some((e) => e.action === "e2e_verify"));

    // 6. Export Diagnostics Bundle via CLI Bridge
    const diagOut = path.join(dirA, "cli-diag.zip");
    const cliDiag = await runKeylineCli(["diagnostics", "--out", diagOut, "--json", "--bridge", bridgePath]);
    assert.ok(fs.existsSync(diagOut));
    assert.ok(cliDiag.data.counts.projects >= 1);
    assert.ok(cliDiag.data.counts.webWatchers >= 1);

    // 7. Full Workspace Backup v2 Export from Engine A -> Restore into fresh Engine B!
    const backupOut = path.join(dirA, "e2e.keyline-backup");
    await runKeylineCli(["backup", "--out", backupOut, "--bridge", bridgePath]);
    assert.ok(fs.existsSync(backupOut));

    const backupBase64 = fs.readFileSync(backupOut).toString("base64");
    const inspected = await engineB.handle("workspace_backup_inspect_v2", { base64: backupBase64 });
    assert.equal(inspected.format, "zip_v2");
    assert.ok(inspected.counts.projects >= 1);
    assert.ok(inspected.counts.memories >= 2);

    const restored = await engineB.handle("workspace_backup_restore_v2", {
      base64: backupBase64,
      conflictMode: "merge_new",
    });
    assert.ok(restored.restored.projects >= 1);
    assert.ok(storeB.workspace.listProjects().some((p) => p.name === "Core Platform"));
    assert.ok(storeB.memory.list().length >= 2);
  } finally {
    await engineA.localCliServer.stop();
    await engineB.localCliServer.stop();
    engineA.close();
    engineB.close();
    storeA.close();
    storeB.close();
    await webSrv.close();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
    if (prevDisable !== undefined) process.env.KEYLINE_DISABLE_CLI_BRIDGE = prevDisable;
  }
});
