import { execFileSync } from "node:child_process";
import { copyFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { installerHtml } from "./installer-ui.mjs";

const dir = fileURLToPath(new URL("../installer/windows/", import.meta.url));
const target = process.env.TAURI_ENV_TARGET_TRIPLE || "x86_64-pc-windows-msvc";
const check = process.argv.includes("--check");
if (!/^(x86_64|aarch64)-pc-windows-msvc$/.test(target)) {
  throw new Error("Unsupported Windows installer target: " + target);
}
const buildDir = join(dir, "target");
writeFileSync(join(dir, "installer.html"), installerHtml("windows"));
execFileSync("cargo", [
  check ? "check" : "build", "--locked", "--target", target, "--target-dir", buildDir,
  ...(check ? ["--all-targets"] : ["--release"]),
], { cwd: dir, stdio: "inherit" });
if (!check) {
  copyFileSync(join(buildDir, target, "release", "keyline-setup.exe"), join(dir, "keyline-setup.exe"));
}
