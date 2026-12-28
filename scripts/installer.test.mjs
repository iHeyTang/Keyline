import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Script } from "node:vm";
import { parse } from "yaml";
import { installerHtml } from "./installer-ui.mjs";

const file = path => new URL("../" + path, import.meta.url);
const read = path => readFileSync(file(path), "utf8");

for (const platform of ["mac", "windows"]) {
  test(platform + " guide is self-contained and its CSP covers the exact inline script", () => {
    const html = installerHtml(platform);
    assert.match(html, new RegExp('data-platform="' + platform + '"'));
    assert.doesNotMatch(html, /\{\{\w+\}\}|<script[^>]+src=|<link |<iframe |https?:\/\/(?!www.w3.org\/2000\/svg)/);
    assert.equal(html.includes("KEYLINE_APPLICATIONS_ICON"), platform === "mac");
    const script = html.match(/<script>([\s\S]+)<\/script>/)[1];
    new Script(script);
    assert.ok(html.includes("script-src 'sha256-" + createHash("sha256").update(script).digest("base64") + "'"));
    const ids = Array.from(html.matchAll(/\sid="([^"]+)"/g), match => match[1]);
    assert.equal(new Set(ids).size, ids.length);
    for (const [, id] of html.matchAll(/url\(#([^)]+)\)/g)) assert.ok(ids.includes(id));
    for (const [, id] of script.matchAll(/byId\("([^"]+)"\)/g)) assert.ok(ids.includes(id), id);
    assert.doesNotMatch(html, /正在复制|正在安装|<button[^>]*id="open"[^>]*>\s*<svg/);
    assert.match(html, /id="open">打开 Keyline<\/button>/);
    assert.match(html, /开工吧，搭档/);
  });
}

test("Windows loads the guide in the NSIS build only, keeping deep links and maintenance", () => {
  const config = JSON.parse(read("src-tauri/tauri.windows.conf.json"));
  assert.ok(config.plugins["deep-link"].desktop.schemes.includes("keyline"));
  assert.match(config.build.beforeBuildCommand, /npm run installer:windows/);
  assert.doesNotMatch(JSON.parse(read("src-tauri/tauri.conf.json")).build.beforeBuildCommand, /installer:/);
  const { nsis } = config.bundle.windows;
  assert.equal(nsis.installMode, "currentUser");
  const hook = readFileSync(new URL(nsis.installerHooks, file("src-tauri/tauri.windows.conf.json")), "utf8");
  assert.match(hook, /IfSilent native[\s\S]+ExecWait/);
  // Native makensis fails on a mixed "C:\.../keyline-setup.exe" even if POSIX makensis accepts it.
  assert.ok(hook.includes('!define KEYLINE_GUIDE_EXE "${__FILEDIR__}\\keyline-setup.exe"'));
  assert.match(hook, /Call FindWixInstall/);
  assert.match(hook, /StrCmp \$0 42 native/);
  assert.match(hook, /Call CreateOrUpdateStartMenuShortcut/);
});

test("the guide can be included by Modern UI with a Unicode path", t => {
  const flags = process.platform === "win32" ? "/" : "-";
  const compiler = spawnSync("makensis", [flags + "VERSION"]);
  if (compiler.error?.code === "ENOENT") return t.skip("makensis unavailable");
  const dir = mkdtempSync(join(tmpdir(), "Keyline 安装 "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  copyFileSync(file("installer/windows/guide.nsh"), join(dir, "guide.nsh"));
  // Inert payload and empty section. Never create or execute a Keyline installer in this test.
  writeFileSync(join(dir, "keyline-setup.exe"), "not executable");
  writeFileSync(join(dir, "fixture.nsi"), `Unicode true
!include MUI2.nsh
!include FileFunc.nsh
!include "${join(dir, "guide.nsh")}"
Name "Test"
OutFile "fixture.exe"
RequestExecutionLevel user
Var NoShortcutMode
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_LANGUAGE "English"
Function FindWixInstall
  StrCpy $R6 ""
FunctionEnd
Function CreateOrUpdateStartMenuShortcut
  DetailPrint "Shortcut"
FunctionEnd
Section Test
  !insertmacro NSIS_HOOK_POSTINSTALL
SectionEnd
`, "utf8");
  const nsis = args => {
    const result = spawnSync("makensis", [...args, "fixture.nsi"], { cwd: dir, encoding: "utf8" });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  assert.match(nsis([flags + "PPO"]), /Call "?KeylineGuide"?/);
  nsis([flags + "WX", flags + "V2"]);
});

test("macOS keeps standalone setup artifacts separate from app update artifacts", () => {
  const release = parse(read(".github/workflows/release.yml")).jobs["build-release"];
  const mac = release.strategy.matrix.include.filter(job => job.os === "macos-latest");
  assert.deepEqual(mac.map(job => job.target).sort(), ["aarch64-apple-darwin", "x86_64-apple-darwin"]);
  const build = release.steps.find(step => step.run?.startsWith("npm run installer:mac"));
  assert.equal(build.if, "runner.os == 'macOS'");
  assert.ok(release.steps.find(step => step.uses?.startsWith("tauri-apps/tauri-action")).with.releaseDraft);
  const upload = release.steps.find(step => step.run?.includes("gh release upload"));
  assert.match(upload.run, /isDraft/);
  assert.match(upload.run, /Keyline-Setup-.*\.zip/);
});

test("Windows-only dispatch uploads the tested installer without release permissions", () => {
  const workflow = parse(read(".github/workflows/release.yml"));
  const input = workflow.on.workflow_dispatch.inputs.windows_only;
  assert.equal(input.type, "boolean");
  assert.equal(input.default, false);
  const job = workflow.jobs["windows-only"];
  assert.equal(job["runs-on"], "windows-latest");
  assert.equal(job.if, "github.event_name == 'workflow_dispatch' && inputs.windows_only");
  assert.deepEqual(job.permissions ?? workflow.permissions, { contents: "read" });
  assert.doesNotMatch(JSON.stringify(job), /secrets\.|gh release|tauri-action/);
  const smoke = job.steps.findIndex(step => step.run === "./scripts/verify-windows-installer.ps1");
  const verification = read("scripts/verify-windows-installer.ps1");
  const upload = job.steps.findIndex(step => step.uses?.startsWith("actions/upload-artifact@"));
  assert.ok(smoke > 0 && upload > smoke);
  assert.match(verification, /RUNNER_TEMP[\s\S]+\/S \/NS \/D=\$dir[\s\S]+snapshot[\s\S]+finally[\s\S]+Start-Process \$uninstaller/);
  assert.equal(job.steps[upload].with["if-no-files-found"], "error");
  const filename = "Keyline-Setup-x86_64-pc-windows-msvc.exe";
  assert.equal(job.steps[upload].with.path, filename);
  assert.ok(verification.includes("-Destination " + filename));
  const attach = workflow.jobs["build-release"].steps.find(step => step.run?.includes('gh release upload "$env:TAG"'));
  assert.match(verification, /snapshot[\s\S]+node scripts\/check-windows-installed-agent\.mjs \$dir[\s\S]+finally/);
  const releaseSteps = workflow.jobs["build-release"].steps;
  const desktopSmoke = releaseSteps.find(step => step.run === job.steps[smoke].run);
  assert.equal(desktopSmoke?.if, "runner.os == 'Windows'");
  assert.ok(releaseSteps.indexOf(desktopSmoke) < releaseSteps.indexOf(attach));
  assert.equal(attach.if, "runner.os == 'Windows'");
  assert.match(attach.run, /isDraft/);
  assert.ok(attach.run.includes('gh release upload "$env:TAG" ' + filename));
});

test("normal packaging skips published releases and stops on unexpected lookup errors", async () => {
  const jobs = parse(read(".github/workflows/release.yml")).jobs;
  const check = jobs["check-release"];
  const build = jobs["build-release"];
  assert.match(check.if, /!inputs\.windows_only/);
  assert.equal(build.needs, "check-release");
  assert.equal(build.if, "needs.check-release.outputs.published == 'false'");
  const lookup = check.steps.find(step => step.id === "lookup");
  const script = new Script("(async () => {" + lookup.with.script + "})()");
  const run = getReleaseByTag => script.runInNewContext({
    context: { repo: {} }, process: { env: { TAG: "v0.4.0" } },
    core: { notice() {} }, github: { rest: { repos: { getReleaseByTag } } },
  });
  assert.equal(await run(async () => ({ data: { draft: false } })), true);
  assert.equal(await run(async () => ({ data: { draft: true } })), false);
  const failure = status => async () => { throw Object.assign(new Error("lookup failed"), { status }); };
  assert.equal(await run(failure(404)), false);
  await assert.rejects(run(failure(403)), /lookup failed/);
});
