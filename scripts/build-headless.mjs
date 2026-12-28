#!/usr/bin/env node
/**
 * Build a completely standalone, Tauri-free headless Keyline runtime bundle in `dist-headless/`.
 *
 * Output layout:
 *   dist-headless/
 *     agent-runner.mjs       — Standalone Node 22 ESM bundle (start with `--headless`)
 *     runtime-broker.mjs     — Persistent external CLI/MCP broker
 *     mcp-stdio-bridge.mjs   — Stdio-to-HTTP MCP bridge
 *     keyline-cli.mjs        — Local CLI to inspect/pair/manage the headless node
 *     builtin-skills/        — Bundled built-in skills
 *     package.json           — Self-contained ESM manifest (`keyline-headless` + `keyline-cli` bins)
 */
import { build } from "esbuild";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDirArg = process.argv.find((arg) => arg.startsWith("--out="))?.slice("--out=".length);
const outDir = path.resolve(REPO_ROOT, outDirArg || "dist-headless");

const rootPkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
const builtinSkillIds = [
  "data-charts",
  "mermaid-diagrams",
  "keyline-micro-tools",
  "keyline-partner-admin",
  "keyline-connectors",
  "keyline-browser",
  "keyline-ui-cards",
];

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

const compiled = await build({
  absWorkingDir: REPO_ROOT,
  platform: "node",
  target: "node22",
  bundle: true,
  minify: true,
  format: "esm",
  outExtension: { ".js": ".mjs" },
  legalComments: "inline",
  outdir: outDir,
  write: true,
  entryPoints: {
    "agent-runner": "packages/agent/index.ts",
    "runtime-broker": "packages/agent/runtime-broker-entry.ts",
    "mcp-stdio-bridge": "runtime/mcp-stdio-bridge.mjs",
  },
  define: {
    "process.env.NODE_ENV": '"production"',
    KEYLINE_DEV_REHEARSAL: "false",
    KEYLINE_BUILTIN_SKILLS: JSON.stringify(
      builtinSkillIds.map((id) =>
        readFileSync(path.join(REPO_ROOT, "packages", "agent", "skills", id, "SKILL.md"), "utf8"),
      ),
    ),
  },
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  },
});

if (compiled.errors.length > 0) {
  throw new Error(`esbuild reported ${compiled.errors.length} error(s)`);
}

const builtinSkillsSrc = path.join(REPO_ROOT, "packages", "agent", "skills");
if (existsSync(builtinSkillsSrc)) {
  cpSync(builtinSkillsSrc, path.join(outDir, "builtin-skills"), { recursive: true, force: true });
}

const cliDest = path.join(outDir, "keyline-cli.mjs");
copyFileSync(path.join(REPO_ROOT, "scripts", "keyline-cli.mjs"), cliDest);
try { chmodSync(cliDest, 0o755); } catch { /* ignore */ }

const runnerBytes = readFileSync(path.join(outDir, "agent-runner.mjs"));
const runtimeHash = createHash("sha256").update(runnerBytes).digest("hex").slice(0, 16);

const entrypointSh = `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const userArgs = process.argv.slice(2);
const hasHeadless = userArgs.includes("--headless");
const args = [join(here, "agent-runner.mjs"), ...(hasHeadless ? [] : ["--headless"]), ...userArgs];
const child = spawn(process.execPath, args, { stdio: "inherit", env: process.env });
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 0);
});
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    try { child.kill(sig); } catch { /* ignore */ }
  });
}
`;
const headlessBin = path.join(outDir, "keyline-headless.mjs");
writeFileSync(headlessBin, entrypointSh, { encoding: "utf8", mode: 0o755 });
try { chmodSync(headlessBin, 0o755); } catch { /* ignore */ }

const manifestPkg = {
  name: "keyline-headless",
  version: rootPkg.version,
  private: true,
  type: "module",
  description: "Standalone Tauri-free headless Keyline agent runtime",
  engines: { node: ">=22.0.0" },
  bin: {
    "keyline-headless": "./keyline-headless.mjs",
    "keyline-cli": "./keyline-cli.mjs",
  },
  scripts: {
    start: "node ./agent-runner.mjs --headless",
    cli: "node ./keyline-cli.mjs",
  },
  keylineHeadless: {
    runtimeHash,
    builtAt: new Date().toISOString(),
  },
};
writeFileSync(path.join(outDir, "package.json"), `${JSON.stringify(manifestPkg, null, 2)}\n`, "utf8");

console.log(`Built standalone headless runtime in ${outDir} (v${rootPkg.version}, hash=${runtimeHash})`);
