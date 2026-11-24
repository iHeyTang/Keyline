import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const target = process.env.TAURI_ENV_TARGET_TRIPLE
  || execFileSync("rustc", ["--print", "host-tuple"], { encoding: "utf8" }).trim();
if (!target.endsWith("-apple-darwin")) process.exit(0);

const binaries = join(root, "src-tauri/binaries");
const native = join(root, "src-tauri/hosts-helper");
mkdirSync(binaries, { recursive: true });
const work = mkdtempSync(join(binaries, ".prepare-hosts-"));
const dev = process.env.KEYLINE_HOSTS_DEV === "1";
const hostId = dev ? "dev.keyline.launcher.dev" : "dev.keyline.launcher";
const arches = {
  "aarch64-apple-darwin": ["arm64"],
  "x86_64-apple-darwin": ["x86_64"],
  "universal-apple-darwin": ["arm64", "x86_64"],
}[target];
if (!arches) throw new Error(`不支持的 Hosts 助手架构：${target}`);

try {
  const compiled = arches.map((arch) => {
    const result = join(work, `writer-${arch}`);
    execFileSync("xcrun", [
      "clang", "-arch", arch, "-mmacosx-version-min=13.0", "-fobjc-arc", "-O2",
      `-DKEYLINE_HOSTS_HOST_BUNDLE_ID=@"${hostId}"`,
      ...["main.m", "ipc.m", "hosts_store.m"].map((name) => join(native, name)),
      "-framework", "Foundation", "-framework", "Security", "-o", result,
    ], { stdio: "inherit" });
    const triple = arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin";
    const staged = join(binaries, `keyline-hosts-writer-${triple}`);
    renameSync(result, staged);
    return staged;
  });
  if (compiled.length > 1) {
    const output = join(work, "universal-writer");
    execFileSync("xcrun", ["lipo", "-create", ...compiled, "-output", output], { stdio: "inherit" });
    renameSync(output, join(binaries, `keyline-hosts-writer-${target}`));
  }
  const launchDaemon = join(binaries, dev ? "hosts-dev" : "hosts-release");
  mkdirSync(launchDaemon, { recursive: true });
  writeFileSync(join(launchDaemon, "keyline-hosts-writer.plist"),
    readFileSync(join(native, "writer.plist.in"), "utf8").replaceAll("@HOST_BUNDLE_ID@", hostId));
} finally {
  rmSync(work, { recursive: true, force: true });
}
