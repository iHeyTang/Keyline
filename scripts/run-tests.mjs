#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";

const major = Number(process.versions.node.split(".")[0] || "22");
const tsFlags = major < 24 ? ["--experimental-transform-types"] : [];
const agentTests = "packages/agent";
const uiTests = [
  "src/panels", "src/plugins", "src/settings", "src/shared", "src/web", "packages/ui", "scripts",
];
const officialProviderFixtures = new Set([
  "packages/agent/connectors/provider-test-packs.mjs",
  "packages/agent/connectors/provider-test-fixture.mjs",
  "src/plugins/provider-ui-fixture.mjs",
].map((file) => resolve(file)));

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

// A direct import of one of these fixtures declares a dependency on real
// official packages. Tests of the host alone can use in-repo fixtures.
function usesOfficialProviders(file) {
  const { importedFiles } = ts.preProcessFile(readFileSync(file, "utf8"));
  return importedFiles.some(({ fileName }) => officialProviderFixtures.has(resolve(dirname(file), fileName)));
}

const args = process.argv.slice(2);
const suite = args[0] || "agent";
const env = { ...process.env };
let files = [];

if (suite === "agent") {
  files = collectTests(agentTests);
} else if (suite === "ui") {
  files = uiTests.flatMap(collectTests);
} else if (suite === "all" || suite === "core" || suite === "providers") {
  files = [agentTests, ...uiTests].flatMap(collectTests);
  if (suite === "core") {
    files = files.filter((file) => !usesOfficialProviders(file));
    delete env.KEYLINE_PROVIDER_PACKS;
  } else if (suite === "providers") {
    if (!env.KEYLINE_PROVIDER_PACKS?.trim()) {
      console.error("Set KEYLINE_PROVIDER_PACKS to the dist/providers directory built by Keyline-Official-Plugins.");
      process.exit(1);
    }
    await import("../packages/agent/connectors/provider-test-packs.mjs");
    files = files.filter(usesOfficialProviders);
  }
} else {
  files = args;
}

if (files.length === 0) {
  console.error(`No test files found for suite: ${suite}`);
  process.exit(1);
}

const result = spawnSync(process.execPath, [...tsFlags, "--test", ...files], {
  env,
  stdio: "inherit",
});
process.exit(result.status ?? 1);
