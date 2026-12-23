#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const major = Number(process.versions.node.split(".")[0] || "22");
if (major < 24 && !process.execArgv.includes("--experimental-transform-types")) {
  const res = spawnSync(
    process.execPath,
    ["--experimental-transform-types", ...process.argv.slice(1)],
    { stdio: "inherit" },
  );
  process.exit(res.status ?? 1);
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");
const TARGET_PATH = path.join(REPO_ROOT, "packages/agent/skills/keyline-micro-tools/references/a2ui-components.md");

const { renderA2UIComponentsMarkdown } = await import("../packages/agent/a2ui-catalog.ts");
const expected = renderA2UIComponentsMarkdown();
const checkOnly = process.argv.includes("--check");

if (checkOnly) {
  const current = readFileSync(TARGET_PATH, "utf8").replace(/\r\n/g, "\n");
  if (current !== expected) {
    console.error("a2ui-components.md is out of date with packages/agent/a2ui-catalog.ts. Run `npm run gen:a2ui-docs`.");
    process.exit(1);
  }
  console.log("a2ui-components.md is up to date.");
  process.exit(0);
}

writeFileSync(TARGET_PATH, expected, "utf8");
console.log(`Updated ${path.relative(REPO_ROOT, TARGET_PATH)}`);
