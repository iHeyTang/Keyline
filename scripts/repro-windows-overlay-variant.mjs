// Windows first-launch diagnostic only. This does not change the source in the
// branch, the published package, or the control matrix runner.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

assert.equal(process.platform, "win32");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
const mode = process.env.OVERLAY_MODE;
assert(mode === "default" || mode === "no-eager-screenshot", "Unexpected diagnostic mode");

const source = "src-tauri/src/launcher.rs";
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
assert.equal(git("status", "--porcelain"), "", "The candidate checkout should be clean");
if (mode === "default") {
  console.log("Control: original Windows startup, including the eager screenshot WebView");
  process.exit(0);
}

const text = readFileSync(source, "utf8");
const firstLine = "            let screenshot_window =";
const lastLine = "            apply_native_theme_to_window(app.handle(), &screenshot_window);";
const start = text.indexOf(firstLine);
const end = text.indexOf(lastLine);
assert(start >= 0 && start === text.lastIndexOf(firstLine), "Screenshot construction block changed");
assert(end > start && end === text.lastIndexOf(lastLine), "Screenshot initialization block changed");
const lastIndex = end + lastLine.length;
const block = text.slice(start, lastIndex);
assert(block.includes("SCREENSHOT_WINDOW_LABEL") && block.includes(".transparent(true)"));
const eol = text.includes("\r\n") ? "\r\n" : "\n";
const gated = [
  '            #[cfg(not(target_os = "windows"))]',
  "            {",
  ...block.split(eol).map(line => "    " + line),
  "            }",
].join(eol);
writeFileSync(source, text.slice(0, start) + gated + text.slice(lastIndex));
assert.equal(git("diff", "--name-only"), source);
console.log(git("diff", "--", source));
