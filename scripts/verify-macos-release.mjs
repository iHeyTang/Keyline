import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { verifyReleaseRuntimes } from "./dev-macos.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const installer = "Install Keyline.app";
const appId = "dev.keyline.launcher";
const slices = { aarch64: "arm64", x86_64: "x86_64" };
const usage = "node scripts/verify-macos-release.mjs --assets <目录> [--compare-runtime]";

function run(tool, ...args) {
  return execFileSync(tool, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trimEnd();
}

// Only the installer produced by scripts/installer-macos.mjs belongs in a release ZIP.
export function checkArchivePaths(names, listing) {
  const entries = names.split("\n");
  for (const name of entries) {
    assert(name.startsWith(installer + "/") && !name.includes("\\") && !name.split("/").includes(".."),
      "Unexpected path in macOS installer archive");
  }
  assert(!/^l/m.test(listing), "Unexpected symlink in macOS installer archive");
  for (const bundle of [installer, installer + "/Contents/Helpers/Keyline.app"]) {
    assert(entries.includes(bundle + "/Contents/Info.plist"), "Missing " + bundle);
  }
}

function checkSignature(path, id) {
  const rule = 'anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists' +
    ' and certificate leaf[field.1.2.840.113635.100.6.1.13] exists' +
    ' and certificate leaf[subject.OU] = "HXTY9H2826" and identifier "' + id + '"';
  run("/usr/bin/codesign", "--verify", "--deep", "--strict", "-R=" + rule, path);
}

function checkBundle(path, id, slice) {
  const get = key => run("/usr/bin/plutil", "-extract", key, "raw", "-o", "-", join(path, "Contents/Info.plist"));
  assert.equal(get("CFBundleIdentifier"), id);
  assert.equal(get("CFBundleShortVersionString"), version);
  const executable = get("CFBundleExecutable");
  assert.match(executable, /^[^/]+$/);
  assert.equal(run("/usr/bin/lipo", "-archs", join(path, "Contents/MacOS", executable)), slice);
  checkSignature(path, id);
  run("/usr/bin/xcrun", "stapler", "validate", path);
  run("/usr/sbin/spctl", "--assess", "--type", "execute", path);
}

export function compareRuntimes(source, destination) {
  for (const file of ["agent-runner.mjs", "mcp-stdio-bridge.mjs", "runtime-broker.mjs"]) {
    assert(readFileSync(join(source, file)).equals(readFileSync(join(destination, file))),
      "Runtime mismatch for " + file);
  }
}

function verify(assets, compareRuntime) {
  if (process.platform !== "darwin") throw new Error("在 macOS 上执行安装包验收。");
  const work = mkdtempSync(join(realpathSync(tmpdir()), "keyline-release-check-"));
  try {
    const helper = join(work, "verify-install");
    run("/usr/bin/xcrun", "swiftc", "-swift-version", "5", "-warnings-as-errors", "-parse-as-library",
      join(root, "installer/macos/InstallTransaction.swift"), join(root, "installer/macos/tests/VerifyRelease.swift"),
      "-framework", "Security", "-o", helper);
    for (const [arch, slice] of Object.entries(slices)) {
      const zip = join(assets, "Keyline-Setup-" + arch + "-apple-darwin.zip");
      assert(lstatSync(zip).isFile(), "Expected a regular file: " + zip);
      checkArchivePaths(run("/usr/bin/zipinfo", "-1", zip), run("/usr/bin/zipinfo", "-l", zip));
      run("/usr/bin/ditto", "-x", "-k", zip, join(work, arch));
      const setup = join(work, arch, installer);
      const app = join(setup, "Contents/Helpers/Keyline.app");
      const node = join(app, "Contents/MacOS/keyline-node");
      checkBundle(setup, "dev.keyline.installer", slice);
      checkBundle(app, appId, slice);
      assert.equal(run("/usr/bin/lipo", "-archs", node), slice);
      checkSignature(node, appId + ".node");
      const runtime = "Contents/Resources/raycast-runtime";
      if (compareRuntime) compareRuntimes(join(root, "src-tauri/runtime-dist"), join(app, runtime));
      run(helper, arch);
      const installed = join(work, "installed-" + arch, "Keyline.app");
      compareRuntimes(join(app, runtime), join(installed, runtime));
      verifyReleaseRuntimes(installed, work, [slice]);
      console.log("Keyline", version, slice, "通过签名、公证、首次安装、取消替换、确认替换及 Agent 启动验收。");
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main ?? (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  const { values } = parseArgs({ options: {
    assets: { type: "string" }, "compare-runtime": { type: "boolean" }, help: { type: "boolean" },
  } });
  if (values.help) console.log(usage);
  else if (!values.assets) throw new Error(usage);
  else verify(resolve(values.assets), values["compare-runtime"]);
}
