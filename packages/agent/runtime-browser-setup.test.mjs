import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import test from "node:test";
import { extraPathsForCommand } from "./runtime-adapter.ts";
import { canAutoInstallRuntime, findRuntimeCatalogEntry, RUNTIME_CATALOG_BY_PRESET } from "./runtime-catalog.ts";
import { RuntimeLifecycleService } from "./runtime-lifecycle.ts";

test("recognizes the official Trae CLI binary and custom installation directory", (t) => {
  const old = process.env.TRAECLI_INSTALL_DIR;
  t.after(() => {
    if (old === undefined) delete process.env.TRAECLI_INSTALL_DIR;
    else process.env.TRAECLI_INSTALL_DIR = old;
  });
  const dir = join(tmpdir(), "Trae CLI");
  process.env.TRAECLI_INSTALL_DIR = dir;
  assert.equal(findRuntimeCatalogEntry({ command: join(dir, "traex.exe") })?.preset, "trae");
  assert.ok(extraPathsForCommand("traecli").includes(join(dir, "traex")));
  assert.equal(findRuntimeCatalogEntry({ command: "trae" }), undefined);
});

for (const [preset, command, script, status, missing, loginCommand] of [
  ["agy", "agy", "https://antigravity.google/cli/install.sh", "login --status", "Error: not signed in; run 'agy login' to sign in", "login"],
  ["kiro", "kiro-cli", "https://cli.kiro.dev/install", "whoami", "Not authenticated", "login"],
  ["trae", "traecli", "https://trae.cn/trae-cli/install.sh", "login status", "没有本地 TRAE 登录。", "login --personal"],
]) {
  test(`${preset} installs through its HTTPS script, signs in via browser and rechecks CLI status`, async (t) => {
    const entry = RUNTIME_CATALOG_BY_PRESET.get(preset);
    assert.equal(canAutoInstallRuntime(entry, false), true);
    assert.equal(canAutoInstallRuntime(entry, true), false);
    assert.equal(entry.authSpec.mode, "browser_oauth");
    assert.deepEqual(entry.authSpec.statusArgs, status.split(" "));
    assert.deepEqual(entry.authSpec.loginArgs, loginCommand.split(" "));
    if (process.platform === "win32") return;

    const dir = mkdtempSync(join(tmpdir(), "keyline-cli-browser-"));
    const oldPath = process.env.PATH;
    process.env.PATH = dir + ":" + oldPath;
    t.after(() => {
      process.env.PATH = oldPath;
      rmSync(dir, { recursive: true, force: true });
    });
    const bin = join(dir, command);
    let provider;
    const service = new RuntimeLifecycleService({
      dataDir: dir,
      onProviderUpsert(input) {
        provider = { ...input, createdAt: 1, updatedAt: 1 };
        return provider;
      },
      fetchImpl: async (url) => {
        assert.equal(String(url), script);
        return new Response(`#!/bin/sh
set -eu
[ "$*" = "${preset === "trae" ? "--keep-existing-commands" : ""}" ]
cat > "${bin}" <<'CLI'
#!/bin/sh
case "$*" in
  --version) echo "1.2.3" ;;
  "${status}")
    if [ -f "$0.ok" ]; then echo "Signed in"; else echo "${missing}" >&2; exit 1; fi ;;
  "${loginCommand}") echo "https://example.com/authorize"; touch "$0.ok" ;;
  *) exit 2 ;;
esac
CLI
chmod +x "${bin}"
`);
      },
    });
    t.after(() => service.shutdown());
    let install = await service.startInstallOrUpgrade(preset);
    for (let i = 0; i < 100 && install.status === "running"; i++) {
      await wait(30);
      install = service.getInstallJob(install.jobId);
    }
    assert.equal(install.status, "succeeded", install.error);
    assert.equal(provider.command, bin);
    assert.equal((await service.checkAuthStatus(provider, true)).status, "unauthenticated");

    let login = service.startLogin(preset, provider);
    assert.equal(login.opensBrowser, true);
    for (let i = 0; i < 100 && login.status === "running"; i++) {
      await wait(30);
      login = service.getLoginJob(login.jobId);
    }
    assert.equal(login.status, "succeeded", login.error);
    assert.equal((await service.checkAuthStatus(provider, true)).status, "authenticated");
  });
}
