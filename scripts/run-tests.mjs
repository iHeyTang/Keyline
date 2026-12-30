#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sanitizeHostEnv } from "./release-preflight.mjs";

const ALLOWED_TEST_KEYLINE_ENV = [
  "KEYLINE_DISABLE_CLI_BRIDGE",
  "KEYLINE_TEST_FILE_TIMEOUT_MS",
  "KEYLINE_TEST_CASE_TIMEOUT_MS",
];

const testCaseTimeoutPreloadUrl = pathToFileURL(
  fileURLToPath(new URL("./test-case-timeout.mjs", import.meta.url)),
).href;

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

function parsePositiveTimeoutMs(raw, name) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return null;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${name}: expected a positive integer in milliseconds, got "${raw}"`);
  }
  return parsed;
}

export function buildTestRunnerEnv(env = process.env) {
  return sanitizeHostEnv(env, { allowKeyline: ALLOWED_TEST_KEYLINE_ENV });
}

export function buildTestRunnerArgs({
  nodeVersion = process.versions.node,
  env = process.env,
  files = [],
  shard = "",
} = {}) {
  const major = Number(String(nodeVersion).split(".")[0] || "22");
  const nodeFlags = major < 24 ? ["--experimental-transform-types"] : [];
  const fileTimeoutMs = parsePositiveTimeoutMs(env.KEYLINE_TEST_FILE_TIMEOUT_MS, "KEYLINE_TEST_FILE_TIMEOUT_MS");
  const caseTimeoutMs = parsePositiveTimeoutMs(env.KEYLINE_TEST_CASE_TIMEOUT_MS, "KEYLINE_TEST_CASE_TIMEOUT_MS");

  if (caseTimeoutMs !== null) {
    nodeFlags.push("--import", testCaseTimeoutPreloadUrl);
  }

  const testFlags = [];
  if (fileTimeoutMs !== null) {
    testFlags.push(`--test-timeout=${fileTimeoutMs}`);
  }
  if (fileTimeoutMs !== null || caseTimeoutMs !== null) {
    testFlags.push("--test-force-exit");
  }
  if (shard) {
    testFlags.push(shard);
  }

  return [...nodeFlags, "--test", ...testFlags, ...files];
}

function main(args = process.argv.slice(2)) {
  const suite = args[0] || "agent";
  let files = [];
  let shard = "";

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
      shard = args[1];
    }
    files = [...agentTests, ...uiTests].flatMap(collectTests);
  } else {
    files = args;
  }

  if (files.length === 0) {
    console.error(`No test files found for suite: ${suite}`);
    process.exit(1);
  }

  const cleanEnv = buildTestRunnerEnv(process.env);
  const runnerArgs = buildTestRunnerArgs({
    nodeVersion: process.versions.node,
    env: cleanEnv,
    files,
    shard,
  });

  const result = spawnSync(process.execPath, runnerArgs, {
    env: cleanEnv,
    stdio: "inherit",
  });
  process.exit(result.status ?? 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
