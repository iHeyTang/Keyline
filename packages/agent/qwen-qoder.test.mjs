import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { BUILTIN_CLI_PRESETS, discoverRuntimeModels, resolveAcpLaunchArgs } from "./runtime-adapter.ts";
import { RUNTIME_CATALOG_BY_PRESET } from "./runtime-catalog.ts";
import { RuntimeLifecycleService } from "./runtime-lifecycle.ts";
import { RuntimeQuotaService } from "./runtime-quota.ts";
import { writeMockRuntime } from "./test-runtime-fixture.mjs";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

const qwen = RUNTIME_CATALOG_BY_PRESET.get("qwen");
const qoder = RUNTIME_CATALOG_BY_PRESET.get("qoder");

test("Qwen opens the CLI for /auth and ignores the removed qwen auth status command", async t => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-qwen-login-");
  const command = writeMockRuntime(dir, "qwen", '#!/usr/bin/env node\nconsole.log("qwen auth has been removed");\n');
  const provider = { ...qwen, available: true, command, config: {} };
  const svc = new RuntimeLifecycleService({ dataDir: dir, onProviderUpsert: input => input });
  onCleanup(() => svc.shutdown());
  assert.equal(qwen.packageSpec.packageName, "@qwen-code/qwen-code");
  assert.equal(qwen.authSpec.mode, "tui_fallback");
  assert.match(qwen.authSpec.hint, /\/auth/);
  assert.match(qwen.authSpec.hint, /Plus.*Pro/);
  assert.doesNotMatch(JSON.stringify(qwen), /免费|coder-model/);
  assert.equal(qwen.authSpec.terminalCommand, "qwen");
  assert.equal(qwen.authSpec.statusArgs, undefined);
  assert.equal((await svc.checkAuthStatus(provider, true)).status, "unknown");
  assert.doesNotMatch(svc.resolveTerminalLoginCommand("qwen", provider).display, /\bauth\b/);
});

test("Qwen reads models for the selected protocol and does not infer free quota from legacy files", async t => {
  const { dir } = createTemporaryDirectory(t, "keyline-qwen-models-");
  const provider = { ...qwen, available: true, command: "", config: { env: { HOME: dir } } };
  const quota = new RuntimeQuotaService({ homeDir: dir, env: {}, getLocalUsageByProvider: () => ({}) });
  const billing = async () => (await quota.getQuotaStatus(provider, { force: true })).billingMode;
  const settings = value => writeFileSync(join(dir, ".qwen", "settings.json"), JSON.stringify(value));
  mkdirSync(join(dir, ".qwen"));
  writeFileSync(join(dir, ".qwen", "oauth_creds.json"), "{}");
  settings({ authType: "qwen-oauth", model: "coder-model" });
  assert.equal(await billing(), "unknown");
  assert.deepEqual((await discoverRuntimeModels(provider)).models, []);
  settings({ security: { auth: { selectedType: "qwen-subscription" } } });
  assert.equal(await billing(), "subscription");
  settings({
    model: { name: "custom-a" }, security: { auth: { selectedType: "openai" } },
    modelProviders: {
      openai: [{ id: "custom-a", name: "A", baseUrl: "https://private.invalid" }, { id: "custom-b" }],
      anthropic: [{ id: "inactive" }],
    },
  });
  assert.equal(await billing(), "api_key");
  const models = await discoverRuntimeModels(provider);
  assert.equal(models.configuredDefault, "custom-a");
  assert.deepEqual(models.models, [
    { id: "custom-a", displayName: "A", isDefault: true, availableForAutoSelection: true },
    { id: "custom-b", displayName: "custom-b", availableForAutoSelection: true },
  ]);
});

test("Qoder uses standalone browser login, checks logged_in and discards the authorization URL", async t => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-qoder-login-");
  const command = writeMockRuntime(dir, "qodercli", `#!/usr/bin/env node
import { existsSync, writeFileSync } from "node:fs";
const marker = ${JSON.stringify(join(dir, "signed-in"))};
const args = process.argv.slice(2).join(" ");
if (args === "status --output json") {
  console.log(JSON.stringify({
    logged_in: process.env.MALFORMED ? "false" : existsSync(marker),
    version: "1.2.2", allow_byok: 0, account: "private@example.test"
  }, null, 2));
} else if (args === "login") {
  console.log("Starting browser login...");
  console.log("  https://example.test/authorize");
  writeFileSync(marker, "ok");
} else process.exit(3);
`);
  const svc = new RuntimeLifecycleService({ dataDir: dir, onProviderUpsert: input => input });
  onCleanup(() => svc.shutdown());
  assert.equal(qoder.packageSpec.packageName, "@qoder-ai/qodercli");
  assert.equal(qoder.authSpec.terminalCommand, "qodercli login");
  const provider = { ...qoder, command, available: true, config: {} };
  const before = await svc.checkAuthStatus(provider, true);
  assert.equal(before.status, "unauthenticated");
  let job = svc.startLogin("qoder", provider);
  assert.equal(job.mode, "browser_oauth");
  assert.equal(job.opensBrowser, true);
  for (let i = 0; i < 80 && job.status === "running"; i++) {
    await new Promise(resolve => setTimeout(resolve, 50));
    job = svc.getLoginJob(job.jobId);
  }
  assert.equal(job.status, "succeeded", job.error);
  const after = await svc.checkAuthStatus(provider, true);
  assert.equal(after.status, "authenticated");
  const unknown = await svc.checkAuthStatus({ ...provider, config: { env: { MALFORMED: "1" } } }, true);
  assert.equal(unknown.status, "unknown");
  assert.doesNotMatch(JSON.stringify([before, job, after, unknown]), /example\.test/);
});

test("Qoder lists model names and custom IDs and passes the selection via ACP launch args", async t => {
  const { dir } = createTemporaryDirectory(t, "keyline-qoder-models-");
  const command = writeMockRuntime(dir, "qodercli", `#!/usr/bin/env node
if (process.argv.slice(2).join(" ") !== "--list-models") process.exit(1);
console.log(process.env.MODEL_OUTPUT);
`);
  const inspect = output => discoverRuntimeModels({ ...qoder, command, config: { env: { MODEL_OUTPUT: output } } });
  const catalog = await inspect("MODEL\nfast\nCustom (my/model)\nfast\nLong (truncated…)\n");
  assert.equal(catalog.source, "live_cli");
  assert.deepEqual(catalog.models, [{ id: "fast", displayName: "fast" }, { id: "my/model", displayName: "Custom" }]);
  assert.deepEqual((await inspect("Not logged in.")).models, []);
  assert.equal(qoder.kind, "acp_local");
  assert.equal(qoder.supportsMcp, true);
  assert.equal(qoder.supportsResume, true);
  assert.equal(BUILTIN_CLI_PRESETS.qoder.kind, "acp_local");
  assert.deepEqual(
    resolveAcpLaunchArgs(qoder, { ...BUILTIN_CLI_PRESETS.qoder.config, model: "my/model" }),
    ["--model", "my/model", "--acp"],
  );
});
