import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const version = "22.23.5";
const releases = {
  "aarch64-apple-darwin": ["darwin-arm64", "e7131995759b61a0170b646010d2ad35a5d37b4cb0d471f3e8317eac6f742f3d"],
  "x86_64-apple-darwin": ["darwin-x64", "c53383238206b9ae4db23c5d8a63645e2e753bec8ab51a49cc81939aa64e9422"],
  "x86_64-pc-windows-msvc": ["win-x64", "4a191082e9706866830379d577d2cc8a50c776fcd9436a8d061b063ed0d9a0e3"],
  "aarch64-pc-windows-msvc": ["win-arm64", "c1856817f611738c77534efbff8a5a17990593eab24046bc8d2c23a77a160d13"],
};
const binaries = path.resolve("src-tauri/binaries");
const resources = path.resolve("src-tauri/runtime-dist");
const licenses = path.join(resources, "licenses");
mkdirSync(binaries, { recursive: true });
mkdirSync(licenses, { recursive: true });

const explicitTarget = process.argv.find((arg) => arg.startsWith("--target="))?.slice(9);
const target = explicitTarget || process.env.TAURI_ENV_TARGET_TRIPLE
  || execFileSync("rustc", ["--print", "host-tuple"], { encoding: "utf8" }).trim();

function downloadNode(triple) {
  if (!Object.hasOwn(releases, triple)) throw new Error(`Unsupported runtime target: ${triple}`);
  const [platform, checksum] = releases[triple];
  const windows = platform.startsWith("win-");
  const stem = `node-v${version}-${platform}`;
  const filename = `${stem}.${windows ? "zip" : "tar.gz"}`;
  const binary = path.join(binaries, `keyline-node-${triple}${windows ? ".exe" : ""}`);
  const cacheName = path.join(binaries, `.${filename}.sha256`);
  const nodeLicense = path.join(licenses, "node.txt");
  if (existsSync(binary) && existsSync(nodeLicense) && existsSync(cacheName)
    && readFileSync(cacheName, "utf8") === createHash("sha256").update(readFileSync(binary)).digest("hex")) return binary;

  const work = mkdtempSync(path.join(tmpdir(), "keyline-node-"));
  try {
    const archive = path.join(work, filename);
    console.log(`Downloading Node.js ${version} for ${platform}`);
    execFileSync("curl", ["-fLsS", "--retry", "2", "--max-time", "180", "-o", archive,
      `https://nodejs.org/dist/v${version}/${filename}`], { stdio: "inherit" });
    const actual = createHash("sha256").update(readFileSync(archive)).digest("hex");
    if (actual !== checksum) throw new Error(`Official Node archive checksum mismatch for ${platform}`);
    const nodeFile = `${stem}/${windows ? "node.exe" : "bin/node"}`;
    execFileSync("tar", ["-xf", archive, "-C", work, nodeFile, `${stem}/LICENSE`], { stdio: "inherit" });
    const temporaryBinary = `${binary}.${process.pid}.tmp`;
    copyFileSync(path.join(work, nodeFile), temporaryBinary);
    if (!windows) chmodSync(temporaryBinary, 0o755);
    renameSync(temporaryBinary, binary);
    copyFileSync(path.join(work, stem, "LICENSE"), nodeLicense);
    writeFileSync(cacheName, createHash("sha256").update(readFileSync(binary)).digest("hex"));
    return binary;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (!process.argv.includes("--runner-only")) {
  if (target === "universal-apple-darwin") {
    const arm = downloadNode("aarch64-apple-darwin");
    const intel = downloadNode("x86_64-apple-darwin");
    execFileSync("lipo", ["-create", arm, intel, "-output", path.join(binaries, "keyline-node-universal-apple-darwin")]);
  } else {
    downloadNode(target);
  }
}

const runtimeBuildOptions = {
  platform: "node",
  target: "node22",
  bundle: true,
  minify: true,
  define: { "process.env.NODE_ENV": '"production"' },
  legalComments: "inline",
  outdir: resources,
  metafile: true,
  write: false,
};
const builtinSkillIds = [
  "data-charts",
  "mermaid-diagrams",
  "feishu-liaison",
  "keyline-micro-tools",
  "keyline-partner-admin",
  "keyline-connectors",
  "keyline-browser",
  "keyline-ui-cards",
];
// Provider guides belong to their plugin, never to the global built-in catalog.
const providers = path.join("packages", "agent", "connectors", "plugins");
const pluginSkills = path.join(resources, "plugin-skills");
rmSync(pluginSkills, { recursive: true, force: true });
for (const entry of readdirSync(providers, { withFileTypes: true })) {
  if (!entry.isDirectory() || !entry.name.endsWith("-skills")) continue;
  cpSync(path.join(providers, entry.name), path.join(pluginSkills, entry.name), { recursive: true });
}
// The updater keys its runtime cache by the runner and MCP bridge bytes.
// Changing only a guide or reference must also invalidate that cache.
const pluginSkillHash = createHash("sha256");
function hashSkillTree(directory, prefix = "") {
  for (const name of readdirSync(directory).sort()) {
    const file = path.join(directory, name);
    const entry = lstatSync(file);
    if (entry.isDirectory()) hashSkillTree(file, prefix + name + "/");
    else if (entry.isFile()) pluginSkillHash.update(prefix + name + "\0" + entry.size + "\0").update(readFileSync(file));
    else throw new Error(`Unexpected plugin skill resource: ${file}`);
  }
}
if (existsSync(pluginSkills)) hashSkillTree(pluginSkills);
const compiled = await Promise.all([
  build({
    ...runtimeBuildOptions,
    entryPoints: {
      "agent-runner": "packages/agent/index.ts",
      "mcp-stdio-bridge": "runtime/mcp-stdio-bridge.mjs",
      "runtime-broker": "packages/agent/runtime-broker-entry.ts",
    },
    define: {
      ...runtimeBuildOptions.define,
      KEYLINE_BUILTIN_SKILLS: JSON.stringify(builtinSkillIds.map((id) =>
        readFileSync(path.join("packages", "agent", "skills", id, "SKILL.md"), "utf8"))),
    },
    footer: { js: `// plugin-skills: ${pluginSkillHash.digest("hex")}` },
    format: "esm",
    outExtension: { ".js": ".mjs" },
    banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
  }),
]);
for (const output of compiled.flatMap((result) => result.outputFiles)) {
  const temporary = path.join(binaries, `${path.basename(output.path)}-${process.pid}.tmp`);
  writeFileSync(temporary, output.contents);
  renameSync(temporary, output.path);
}
for (const obsolete of ["agent-tool-runner.mjs", "extension-command-runner.mjs", "runner.cjs", "ai-runner.cjs"]) {
  rmSync(path.join(resources, obsolete), { force: true });
}
const builtinSkillsSrc = path.join("packages", "agent", "skills");
const builtinSkillsDest = path.join(resources, "builtin-skills");
rmSync(builtinSkillsDest, { recursive: true, force: true });
if (existsSync(builtinSkillsSrc)) {
  cpSync(builtinSkillsSrc, builtinSkillsDest, { recursive: true, force: true });
}
// Clean up any stale curated-skills folder left over from older builds.
rmSync(path.join(resources, "curated-skills"), { recursive: true, force: true });

const packages = new Set(["node_modules/tinyld"]);
for (const input of compiled.flatMap((result) => Object.keys(result.metafile.inputs))) {
  const modulePath = input.match(/^(.+\/node_modules\/|node_modules\/)((?:@[^/]+\/)?[^/]+)\//);
  if (modulePath) packages.add(modulePath[1] + modulePath[2]);
}
for (const base of packages) {
  const license = ["LICENSE", "LICENSE.md", "LICENSE.txt", "license"].find((candidate) => existsSync(path.join(base, candidate)));
  const name = base.replace(/^node_modules\//, "").replace(/[^a-z0-9-]/g, "_");
  if (license) copyFileSync(path.join(base, license), path.join(licenses, name + ".txt"));
}
cpSync("node_modules/unpdf/dist/licenses", path.join(licenses, "unpdf"), { recursive: true });
copyFileSync("runtime/licenses/pi.txt", path.join(licenses, "pi.txt"));
const piTypeboxLicense = "node_modules/@earendil-works/pi-schema/THIRD_PARTY_NOTICES/typebox-LICENSE";
if (existsSync(piTypeboxLicense)) {
  copyFileSync(piTypeboxLicense, path.join(licenses, "pi-typebox.txt"));
}
console.log("Prepared Agent and MCP runtimes");
