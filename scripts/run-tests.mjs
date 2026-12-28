#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const major = Number(process.versions.node.split(".")[0] || "22");
const tsFlags = major < 24 ? ["--experimental-transform-types"] : [];
const fileTimeoutMs = process.env.KEYLINE_TEST_FILE_TIMEOUT_MS;
const testFlags = fileTimeoutMs ? [`--test-timeout=${fileTimeoutMs}`] : [];
const agentTests = ["packages/agent", "packages/agent/triggers"];
const uiTests = [
  "src/panels", "src/plugins", "src/settings", "src/shared", "src/web", "packages/ui", "scripts",
];
function collectTests(dir) {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".test.mjs"))
    .sort()
    .map((name) => join(dir, name));
}

const args = process.argv.slice(2);
const suite = args[0] || "agent";
let files = [];

if (suite === "agent") {
  files = agentTests.flatMap(collectTests);
} else if (suite === "ui") {
  files = uiTests.flatMap(collectTests);
} else if (suite === "all" || suite === "core") {
  // Give every shard the same sorted manifest. Node distributes files round-robin.
  if (args.length > 1) {
    if (args.length !== 2 || !/^--test-shard=[1-9]\d*\/[1-9]\d*$/.test(args[1])) {
      throw new Error("Expected all [--test-shard=index/total]");
    }
    testFlags.push(args[1]);
  }
  files = [...agentTests, ...uiTests].flatMap(collectTests);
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
