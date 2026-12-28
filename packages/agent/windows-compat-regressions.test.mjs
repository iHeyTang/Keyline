import assert from "node:assert/strict";
import test from "node:test";
import { validateMicroToolManifest } from "./micro-tool-runner.ts";
import { isBundledKeylineNodeExecutable } from "./runtime-broker-client.ts";

test("validateMicroToolManifest blocks Windows shell executables with .exe/.cmd/.bat suffixes in exec.commands", () => {
  const base = {
    slug: "win-exec-test",
    title: "Windows Exec Test",
    description: "Test forbidden commands",
    version: "1.0.0",
    entry: "command.mjs",
    inputSchema: { type: "object", properties: {} },
    outputSchema: {},
    permissions: ["process:exec"],
  };

  for (const forbidden of [
    "cmd",
    "cmd.exe",
    "CMD.EXE",
    "powershell",
    "powershell.exe",
    "pwsh.exe",
    "bash.exe",
    "wscript.exe",
    "cscript.exe",
    "mshta.exe",
  ]) {
    assert.throws(
      () => validateMicroToolManifest({ ...base, exec: { commands: [forbidden] } }),
      /安全策略禁止/,
      `Expected exec.commands to reject: ${forbidden}`,
    );
  }

  const allowed = validateMicroToolManifest({ ...base, exec: { commands: ["git", "gh"] } });
  assert.deepEqual(allowed.exec?.commands, ["git", "gh"]);
});

test("isBundledKeylineNodeExecutable recognizes both macOS/Linux and Windows keyline-node binaries", () => {
  assert.equal(isBundledKeylineNodeExecutable("/Applications/Keyline.app/Contents/MacOS/keyline-node"), true);
  assert.equal(isBundledKeylineNodeExecutable("C:\\Program Files\\Keyline\\keyline-node.exe"), true);
  assert.equal(isBundledKeylineNodeExecutable("C:\\Users\\Alice\\AppData\\Local\\Keyline\\KEYLINE-NODE.EXE"), true);
  assert.equal(isBundledKeylineNodeExecutable("/usr/local/bin/node"), false);
  assert.equal(isBundledKeylineNodeExecutable("C:\\Program Files\\nodejs\\node.exe"), false);
});
