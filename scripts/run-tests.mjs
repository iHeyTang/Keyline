#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const major = Number(process.versions.node.split(".")[0] || "22");
const tsFlags = major < 24 ? ["--experimental-transform-types"] : [];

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
  files = collectTests("packages/agent");
} else if (suite === "ui") {
  files = [
    ...collectTests("src/panels"),
    ...collectTests("src/plugins"),
    ...collectTests("src/settings"),
    ...collectTests("src/shared"),
    ...collectTests("src/web"),
    ...collectTests("packages/ui"),
    ...collectTests("scripts"),
  ];
} else if (suite === "all") {
  files = [
    ...collectTests("packages/agent"),
    ...collectTests("src/panels"),
    ...collectTests("src/plugins"),
    ...collectTests("src/settings"),
    ...collectTests("src/shared"),
    ...collectTests("src/web"),
    ...collectTests("packages/ui"),
    ...collectTests("scripts"),
  ];
} else {
  files = args;
}

if (files.length === 0) {
  console.error(`No test files found for suite: ${suite}`);
  process.exit(1);
}

const result = spawnSync(process.execPath, [...tsFlags, "--test", ...files], {
  stdio: "inherit",
});
process.exit(result.status ?? 1);
