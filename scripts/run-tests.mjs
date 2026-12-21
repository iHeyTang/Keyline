#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const major = Number(process.versions.node.split(".")[0] || "22");
const tsFlags = major < 24 ? ["--experimental-transform-types"] : [];
const fileTimeoutMs = process.env.KEYLINE_TEST_FILE_TIMEOUT_MS;
const testFlags = fileTimeoutMs ? [`--test-timeout=${fileTimeoutMs}`] : [];
const agentTests = "packages/agent";
const uiTests = [
  "src/panels", "src/plugins", "src/settings", "src/shared", "src/web", "packages/ui", "scripts",
];
function collectTests(dir) {
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith(".test.mjs"))
      .sort()
      .map((name) => join(dir, name));
  } catch {
    return [];
  }
}

const args = process.argv.slice(2);
const suite = args[0] || "agent";
let files = [];

if (suite === "agent") {
  files = collectTests(agentTests);
} else if (suite === "ui") {
  files = uiTests.flatMap(collectTests);
} else if (suite === "all" || suite === "core") {
  files = [agentTests, ...uiTests].flatMap(collectTests);
} else {
  files = args;
}

if (files.length === 0) {
  console.error(`No test files found for suite: ${suite}`);
  process.exit(1);
}

const result = spawnSync(process.execPath, [...tsFlags, "--test", ...testFlags, ...files], {
  stdio: "inherit",
});
process.exit(result.status ?? 1);
