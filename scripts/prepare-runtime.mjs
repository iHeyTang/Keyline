import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
const npmDirectory = path.join(resources, "npm");
const npmReleaseFile = ".keyline-node-release";
mkdirSync(binaries, { recursive: true });
mkdirSync(licenses, { recursive: true });

function hasNpmFiles(directory) {
  return ["bin/npm-cli.js", "lib/cli.js", "node_modules", "package.json", "LICENSE"]
    .every((file) => existsSync(path.join(directory, file)));
}

function prepareNode(triple) {
  if (!Object.hasOwn(releases, triple)) throw new Error(`Unsupported runtime target: ${triple}`);
  const [platform, checksum] = releases[triple];
  const windows = platform.startsWith("win-");
  const stem = `node-v${version}-${platform}`;
  const filename = `${stem}.${windows ? "zip" : "tar.gz"}`;
  const binary = path.join(binaries, `keyline-node-${triple}${windows ? ".exe" : ""}`);
  const cacheName = path.join(binaries, `.${filename}.sha256`);
  const nodeLicense = path.join(licenses, "node.txt");
  const cachedNode = existsSync(binary) && existsSync(nodeLicense) && existsSync(cacheName)
    && readFileSync(cacheName, "utf8") === createHash("sha256").update(readFileSync(binary)).digest("hex");
  // npm is shared by both architectures of the same Node distribution.
  const npmRelease = `${version}-${windows ? "win" : "darwin"}`;
  const npmMarker = path.join(npmDirectory, npmReleaseFile);
  const cachedNpm = hasNpmFiles(npmDirectory) && existsSync(npmMarker)
    && readFileSync(npmMarker, "utf8") === npmRelease;
  if (cachedNode && cachedNpm) return binary;

  const work = mkdtempSync(path.join(binaries, ".node-"));
  try {
    const archive = path.join(work, filename);
    console.log(`Downloading Node.js ${version} for ${platform}`);
    execFileSync("curl", ["-fLsS", "--retry", "2", "--max-time", "180", "-o", archive,
      `https://nodejs.org/dist/v${version}/${filename}`], { stdio: "inherit" });
    const actual = createHash("sha256").update(readFileSync(archive)).digest("hex");
    if (actual !== checksum) throw new Error(`Official Node archive checksum mismatch for ${platform}`);
    const nodeFile = `${stem}/${windows ? "node.exe" : "bin/node"}`;
    const npmPath = `${stem}/${windows ? "node_modules/npm" : "lib/node_modules/npm"}`;
    const members = [];
    if (!cachedNode) members.push(nodeFile, `${stem}/LICENSE`);
    if (!cachedNpm) members.push(npmPath);
    execFileSync("tar", ["-xf", archive, "-C", work, ...members], { stdio: "inherit" });
    if (!cachedNpm) {
      const extractedNpm = path.join(work, npmPath);
      if (!hasNpmFiles(extractedNpm)) throw new Error(`Official Node archive is missing npm files for ${platform}`);
      writeFileSync(path.join(extractedNpm, npmReleaseFile), npmRelease);
      rmSync(npmDirectory, { recursive: true, force: true });
      renameSync(extractedNpm, npmDirectory);
    }
    if (!cachedNode) {
      const extractedNode = path.join(work, nodeFile);
      if (!windows) chmodSync(extractedNode, 0o755);
      renameSync(extractedNode, binary);
      copyFileSync(path.join(work, stem, "LICENSE"), nodeLicense);
      writeFileSync(cacheName, createHash("sha256").update(readFileSync(binary)).digest("hex"));
    }
    return binary;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (!process.argv.includes("--runner-only")) {
  const explicitTarget = process.argv.find((arg) => arg.startsWith("--target="))?.slice(9);
  const target = explicitTarget || process.env.TAURI_ENV_TARGET_TRIPLE
    || execFileSync("rustc", ["--print", "host-tuple"], { encoding: "utf8" }).trim();
  if (process.argv.includes("--macos-both")) {
    prepareNode("aarch64-apple-darwin");
    prepareNode("x86_64-apple-darwin");
  } else if (target === "universal-apple-darwin") {
    const arm = prepareNode("aarch64-apple-darwin");
    const intel = prepareNode("x86_64-apple-darwin");
    execFileSync("lipo", ["-create", arm, intel, "-output", path.join(binaries, "keyline-node-universal-apple-darwin")]);
  } else {
    prepareNode(target);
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
  "keyline-micro-tools",
  "keyline-partner-admin",
  "keyline-connectors",
  "keyline-browser",
  "keyline-ui-cards",
];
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
      KEYLINE_DEV_REHEARSAL: JSON.stringify(process.env.KEYLINE_HOSTS_DEV === "1" && process.platform === "darwin"),
      KEYLINE_BUILTIN_SKILLS: JSON.stringify(builtinSkillIds.map((id) =>
        readFileSync(path.join("packages", "agent", "skills", id, "SKILL.md"), "utf8"))),
    },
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
// Remove obsolete skill directories left by older builds.
for (const obsolete of ["curated-skills", "plugin-skills"]) {
  rmSync(path.join(resources, obsolete), { recursive: true, force: true });
}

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
copyFileSync("runtime/licenses/werift.txt", path.join(licenses, "werift.txt"));
copyFileSync("node_modules/werift/THIRD_PARTY_LICENSES_LIBWEBRTC.txt", path.join(licenses, "werift-libwebrtc.txt"));
copyFileSync("runtime/licenses/pi.txt", path.join(licenses, "pi.txt"));
const piTypeboxLicense = "node_modules/@earendil-works/pi-schema/THIRD_PARTY_NOTICES/typebox-LICENSE";
if (existsSync(piTypeboxLicense)) {
  copyFileSync(piTypeboxLicense, path.join(licenses, "pi-typebox.txt"));
}
console.log("Prepared Agent and MCP runtimes");
