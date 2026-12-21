import { writeFileSync } from "node:fs";
import { join } from "node:path";

export function writeMockRuntime(dir, name, source) {
  const filename = name + ".mjs";
  const entry = join(dir, filename);
  writeFileSync(entry, source, { mode: 0o755 });
  if (process.platform !== "win32") return entry;

  // Match a Node CLI installed by npm, including forwarding its arguments.
  const launcher = join(dir, name + ".cmd");
  writeFileSync(launcher, '@echo off\r\nnode "%~dp0' + filename + '" %*\r\n');
  return launcher;
}
