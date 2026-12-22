import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BUILTIN_CLI_PRESETS, buildCliProcessArgs } from "./runtime-adapter.ts";
import { RUNTIME_CATALOG_BY_PRESET, canAutoInstallRuntime, runtimeCatalogMatches } from "./runtime-catalog.ts";
import { RuntimeLifecycleService } from "./runtime-lifecycle.ts";
import { writeMockRuntime } from "./test-runtime-fixture.mjs";

const amp = RUNTIME_CATALOG_BY_PRESET.get("amp");
const pi = RUNTIME_CATALOG_BY_PRESET.get("pi");

test("Amp and Pi use the current npm packages with unchanged executable names", () => {
  for (const [entry, name] of [[amp, "@ampcode/cli"], [pi, "@earendil-works/pi-coding-agent"]]) {
    assert.equal(entry.packageSpec.manager, "npm");
    assert.equal(entry.packageSpec.packageName, name);
    assert.equal(entry.installHint, `npm i -g ${name}`);
    assert.equal(entry.command, entry.preset);
    assert.equal(BUILTIN_CLI_PRESETS[entry.preset].command, entry.command);
    assert.ok(canAutoInstallRuntime(entry, true));
    assert.ok(canAutoInstallRuntime(entry, false));
  }
  assert.ok(runtimeCatalogMatches(amp, "Sourcegraph"));
  assert.equal(amp.packageSpec.scriptUrl, "https://ampcode.com/install.sh");
  // Pi's installer reads /dev/tty to install Node on machines without npm.
  assert.equal(pi.packageSpec.scriptUrl, undefined);
});

test("Amp probes saved accounts without treating an empty list as a successful login", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-amp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const savedKey = process.env.AMP_API_KEY;
  delete process.env.AMP_API_KEY;
  t.after(() => { if (savedKey !== undefined) process.env.AMP_API_KEY = savedKey; });
  const command = writeMockRuntime(dir, "amp", `#!/usr/bin/env node
if (process.argv.slice(2).join(" ") !== "account list --json") process.exit(1);
console.log(process.env.ACCOUNT_RESULT);
`);
  const svc = new RuntimeLifecycleService({ dataDir: dir, onProviderUpsert: input => input });
  t.after(() => svc.shutdown());
  assert.equal(amp.authSpec.mode, "browser_oauth");
  assert.deepEqual(amp.authSpec.loginArgs, ["login"]);
  for (const [result, expected] of [
    ['{"accounts":[]}', "unauthenticated"],
    ['{"accounts":[{"active":false}]}', "unauthenticated"],
    ['{"accounts":[{"email":"user@example.test","active":true}]}', "authenticated"],
    ['{"accounts":null}', "unknown"],
    ["unrecognized command", "unknown"],
  ]) {
    const state = await svc.checkAuthStatus({
      id: amp.id, preset: amp.preset, available: true, command, config: { env: { ACCOUNT_RESULT: result } },
    }, true);
    assert.equal(state.status, expected);
    assert.doesNotMatch(JSON.stringify(state), /user@example\.test/);
  }
});

test("Pi leaves the account provider to the user instead of invoking incomplete auth commands", () => {
  assert.equal(pi.authSpec.mode, "tui_fallback");
  assert.equal(pi.authSpec.terminalCommand, "pi");
  assert.match(pi.authSpec.hint, /\/login/);
  assert.equal(pi.authSpec.statusArgs, undefined);
  assert.equal(pi.authSpec.loginArgs, undefined);
});

test("Amp and Pi honor a model choice while preserving explicit modes and default behavior", () => {
  function args(entry, overrides) {
    return buildCliProcessArgs({
      provider: entry, executable: entry.command, useResume: false, vars: { prompt: "Hello" },
      cfg: { ...BUILTIN_CLI_PRESETS[entry.preset].config, ...overrides },
    });
  }
  for (const entry of [amp, pi]) {
    const defaults = args(entry);
    assert.ok(!defaults.includes("--model"));
    assert.deepEqual(args(entry, { model: "vendor/model" }), [...defaults, "--model", "vendor/model"]);
  }
  for (const flags of [["-m", "high"], ["--mode=low"], ["--mode", "high"], ["--model", "vendor/pinned"]]) {
    const argsTemplate = ["--execute", "--stream-json", ...flags];
    assert.deepEqual(args(amp, { model: "vendor/other", argsTemplate }), argsTemplate);
  }
});
