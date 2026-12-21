import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DAEMON_MANIFEST_FILENAME } from "./daemon-server.ts";
import { AgentStore } from "./store.ts";

// Record attempts to read the two retired package locations or fetch from the
// marketplace, without allowing any network access from the fixture.
const startupProbe = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, sep } from "node:path";

const dataDir = process.argv[process.argv.indexOf("--data-dir") + 1];
const legacyDirs = [join(dataDir, "provider-upgrades"), process.env.KEYLINE_PROVIDER_PACKS].filter(Boolean);
for (const method of ["existsSync", "readFileSync"]) {
  const original = fs[method];
  fs[method] = (path, ...args) => {
    if (typeof path === "string" && legacyDirs.some(dir => path === dir || path.startsWith(dir + sep))) {
      process.stderr.write("unexpected startup provider probe\\n");
    }
    return original(path, ...args);
  };
}
syncBuiltinESMExports();
globalThis.fetch = async (url) => {
  if (String(url).includes("/v1/marketplace/templates/")) {
    process.stderr.write("unexpected startup marketplace fetch\\n");
  }
  throw new Error("Network disabled in provider startup test.");
};
`;

for (const mode of ["stdio", "daemon"]) {
  test(`Agent ${mode} startup preserves legacy accounts without discovering or downloading packages`, { timeout: 35_000 }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "kl-provider-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const store = new AgentStore(dir);
    let originalEndpoints;
    try {
      for (const platform of ["github", "feishu"]) {
        store.connectors.upsertEndpoint({ endpointId: "legacy-" + platform, platform, label: platform, enabled: false });
      }
      originalEndpoints = store.connectors.listEndpoints();
    } finally {
      store.close();
    }

    const env = { ...process.env, HOME: dir, USERPROFILE: dir, KEYLINE_DISABLE_CLI_BRIDGE: "1" };
    delete env.KEYLINE_PROVIDER_PACKS;
    const packageDir = join(dir, mode === "daemon" ? "provider-upgrades" : "test-packs");
    if (mode === "stdio") env.KEYLINE_PROVIDER_PACKS = packageDir;
    mkdirSync(packageDir);
    writeFileSync(join(packageDir, "keyline-provider-github.kplugin"), "fixture placeholder");
    const probePath = join(dir, "startup-probe.mjs");
    writeFileSync(probePath, startupProbe);
    const runner = fileURLToPath(new URL("./index.ts", import.meta.url));
    const flags = Number(process.versions.node.split(".")[0]) < 24 ? ["--experimental-transform-types"] : [];
    const options = [...flags, "--import", pathToFileURL(probePath).href, runner, "--data-dir", dir];

    let stderr;
    if (mode === "stdio") {
      const methods = ["plugins_list", "connector_platforms_list", "connector_provider_ui_list"];
      const input = methods.map((method, id) => JSON.stringify({ id: id + 1, method, args: {} })).join("\n") + "\n";
      const child = spawnSync(process.execPath, options, { env, input, encoding: "utf8", timeout: 30_000 });
      assert.ifError(child.error);
      assert.equal(child.status, 0, child.stderr);
      const replies = child.stdout.trim().split("\n").map(line => JSON.parse(line));
      for (const [index, method] of methods.entries()) {
        const id = index + 1;
        assert.deepEqual(replies.find(reply => reply.id === id), { id, ok: true, result: [] }, method);
      }
      stderr = child.stderr;
    } else {
      const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\${basename(dir)}` : join(dir, "d.sock");
      const child = spawn(process.execPath, [...options, "--daemon", "--socket", socketPath], {
        env, stdio: ["ignore", "ignore", "pipe"],
      });
      const childClosed = once(child, "close");
      void childClosed.catch(() => {});
      stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", text => { stderr += text; });
      try {
        const manifestPath = join(dir, DAEMON_MANIFEST_FILENAME);
        const deadline = Date.now() + 30_000;
        while (!existsSync(manifestPath) && child.exitCode === null && Date.now() < deadline) {
          await delay(25);
        }
        assert.ok(existsSync(manifestPath), stderr || "Agent daemon did not start");
      } finally {
        child.kill();
        await childClosed;
      }
    }
    assert.doesNotMatch(stderr, /unexpected startup (?:provider probe|marketplace fetch)/);

    const reopened = new AgentStore(dir);
    try {
      assert.deepEqual(reopened.connectors.listEndpoints(), originalEndpoints);
    } finally {
      reopened.close();
    }
  });
}
