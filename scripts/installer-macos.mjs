import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { installerHtml } from "./installer-ui.mjs";
import { nodeEntitlements, verifyReleaseRuntimes } from "./dev-macos.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const sources = join(root, "installer/macos");
const output = join(sources, "target");
const team = "HXTY9H2826";
const archs = {
  "aarch64-apple-darwin": ["arm64"],
  "x86_64-apple-darwin": ["x86_64"],
  "universal-apple-darwin": ["arm64", "x86_64"],
};
const arg = name => process.argv.slice(2).find(a => a.startsWith(name + "="))?.slice(name.length + 1);
const check = process.argv.includes("--check");
const target = arg("--target") || (process.arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin");
if (process.platform !== "darwin" || !Object.hasOwn(archs, target)) throw new Error("Unsupported macOS installer host or target");
const targetDir = process.env.CARGO_TARGET_DIR || join(root, "src-tauri/target");
const app = resolve(arg("--app") || join(targetDir, target, "release/bundle/macos/Keyline.app"));
const arches = archs[target];
const helperId = "dev.keyline.installer";
const appId = "dev.keyline.launcher";
const nodeId = appId + ".node";
const signAndPackage = process.argv.includes("--sign-and-package");
const signApp = signAndPackage || process.argv.includes("--sign-app");
const { APPLE_SIGNING_IDENTITY: identity, APPLE_TEAM_ID: teamId, APPLE_ID: appleId,
  APPLE_PASSWORD: password, APPLE_NOTARY_PROFILE: profile, KEYLINE_SIGNING_KEYCHAIN: keychain } = process.env;
// Signing inputs are only needed by their respective tools.
delete process.env.APPLE_PASSWORD;
delete process.env.APPLE_ID;
const run = (tool, args, read = false) => {
  const result = spawnSync(tool, args, { cwd: root, encoding: "utf8", stdio: read ? ["ignore", "pipe", "inherit"] : "inherit" });
  // Do not print argv, which may include notarization credentials.
  if (result.status !== 0) throw new Error(tool + " failed (" + (result.status ?? "launch error") + ")");
  return result.stdout?.trim();
};

function checkSignature(path, identifier) {
  const rule = 'anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists' +
    ' and certificate leaf[field.1.2.840.113635.100.6.1.13] exists' +
    ' and certificate leaf[subject.OU] = "' + team + '" and identifier "' + identifier + '"';
  run("codesign", ["--verify", "--deep", "--strict", "-R=" + rule, path]);
}

function sign(path, flags = []) {
  run("codesign", ["--force", "--sign", identity, "--timestamp", "--options", "runtime",
    ...(keychain ? ["--keychain", keychain] : []), ...flags, path]);
}

function notarize(path, work) {
  const submission = join(work, path === app ? "submit-app.zip" : "submit-installer.zip");
  run("ditto", ["-c", "-k", "--keepParent", path, submission]);
  const auth = profile ? ["--keychain-profile", profile] : ["--apple-id", appleId, "--team-id", team, "--password", password];
  const call = (...args) => JSON.parse(run("xcrun", ["notarytool", ...args, "--output-format", "json", ...auth], true));
  const { id } = call("submit", submission, "--no-s3-acceleration", "--no-wait");
  console.log("Apple notarization", path, id);
  const { status } = call("wait", id, "--timeout", "30m");
  if (status !== "Accepted") throw new Error("Apple notarization " + id + " returned " + status);
  console.log("Accepted", id);
  run("xcrun", ["stapler", "staple", path]);
}

function verifyTicket(path) {
  run("xcrun", ["stapler", "validate", path]);
  run("spctl", ["--assess", "--type", "execute", "--verbose=2", path]);
}

function compile(folder, binary) {
  const slices = arches.map(arch => {
    const file = join(folder, "Installer-" + arch);
    run("xcrun", ["swiftc", "-swift-version", "5", "-warnings-as-errors", "-parse-as-library",
      "-target", arch + "-apple-macos13.0", ...(check ? [] : ["-O"]),
      join(sources, "InstallTransaction.swift"), join(sources, "Installer.swift"),
      "-framework", "AppKit", "-framework", "WebKit", "-framework", "Security", "-o", file]);
    return file;
  });
  if (slices.length === 1) copyFileSync(slices[0], binary);
  else run("lipo", ["-create", ...slices, "-output", binary]);
  for (const arch of arches) run("lipo", [binary, "-verify_arch", arch]);
}

function bundle(work) {
  if (!identity || identity === "-" || teamId !== team || (!profile && !(appleId && password))) {
    throw new Error("需要 Never Forget Developer ID、对应的 APPLE_TEAM_ID 和公证凭据");
  }
  const info = join(app, "Contents/Info.plist");
  const get = name => run("plutil", ["-extract", name, "raw", "-o", "-", info], true);
  const version = get("CFBundleShortVersionString");
  const build = get("CFBundleVersion");
  const executable = get("CFBundleExecutable");
  if (get("CFBundleIdentifier") !== appId) throw new Error("只能签发正式版 Keyline");
  const node = join(app, "Contents/MacOS/keyline-node");
  for (const arch of arches) {
    run("lipo", [join(app, "Contents/MacOS", executable), "-verify_arch", arch]);
    run("lipo", [node, "-verify_arch", arch]);
  }
  if (signApp) {
    // V8 needs JIT under the hardened runtime. Keep that entitlement off the host.
    sign(node, ["--identifier", nodeId, "--entitlements", nodeEntitlements(target)]);
    sign(app, ["--entitlements", "src-tauri/entitlements/app.plist"]);
  }
  checkSignature(node, nodeId);
  checkSignature(app, appId);
  verifyReleaseRuntimes(app, work, arches);
  if (signApp) notarize(app, work);
  verifyTicket(app);
  if (signApp && !signAndPackage) return;
  const helper = join(work, "Install Keyline.app");
  const contents = join(helper, "Contents");
  for (const dir of ["Resources", "MacOS", "Helpers"]) mkdirSync(join(contents, dir), { recursive: true });
  compile(work, join(contents, "MacOS/Installer"));
  run("ditto", [app, join(contents, "Helpers/Keyline.app")]);
  copyFileSync(join(root, "src-tauri/icons/icon.icns"), join(contents, "Resources/Keyline.icns"));
  writeFileSync(join(contents, "Resources/installer.html"), installerHtml("mac"));
  const plist = join(contents, "Info.plist");
  writeFileSync(plist, JSON.stringify({
    CFBundleIdentifier: helperId, CFBundleExecutable: "Installer", CFBundleName: "Install Keyline",
    CFBundleDisplayName: "安装 Keyline", CFBundlePackageType: "APPL", CFBundleIconFile: "Keyline.icns",
    CFBundleShortVersionString: version, CFBundleVersion: build, LSMinimumSystemVersion: "13.0",
    CFBundleDevelopmentRegion: "zh-Hans", NSHighResolutionCapable: true,
  }));
  run("plutil", ["-convert", "xml1", plist]);
  sign(helper);
  checkSignature(helper, helperId);
  notarize(helper, work);
  verifyTicket(helper);
  checkSignature(helper, helperId);
  const asset = join(output, "Keyline-Setup-" + target + ".zip");
  run("ditto", ["-c", "-k", "--keepParent", helper, asset]);
  console.log(asset);
}

mkdirSync(output, { recursive: true });
const work = mkdtempSync(join(output, "work-"));
try {
  if (check) {
    compile(work, join(work, "Installer"));
    run("bash", [join(sources, "test.sh")]);
  } else bundle(work);
} finally {
  rmSync(work, { recursive: true, force: true });
}
