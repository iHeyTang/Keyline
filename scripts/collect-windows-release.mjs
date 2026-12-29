import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { linkSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { unzipSync } from "fflate";

const repo = "iHeyTang/Keyline";
const tag = "v" + JSON.parse(readFileSync(new URL("../package.json", import.meta.url))).version;
const exe = "Keyline-Setup-x86_64-pc-windows-msvc.exe";
const macs = ["aarch64", "x86_64"].map(arch => `Keyline-Setup-${arch}-apple-darwin.zip`);
const maxSize = 128 * 1024 * 1024;
const archiveLimit = maxSize + 1024 * 1024;
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const positiveId = id => Number.isSafeInteger(id) && id > 0;
const passed = item => item?.status === "completed" && item.conclusion === "success";

function get(path, binary = false) {
  const response = spawnSync("gh", ["api", "--hostname", "github.com", "--method", "GET",
    `repos/${repo}/actions/${path}`], {
    timeout: binary ? 600_000 : 30_000, maxBuffer: binary ? archiveLimit : 4 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  // Do not forward stderr from a download redirected to a temporary signed URL.
  if (response.status !== 0) throw new Error(`gh api GET ${path} failed (${response.error?.code ?? response.status})`);
  return binary ? response.stdout : JSON.parse(response.stdout);
}

function checkRun(run, id, commit) {
  assert(run.id === id && positiveId(run.run_attempt) && passed(run), "Expected a completed, successful run");
  assert(run.repository.full_name === repo && run.head_repository.full_name === repo
    && positiveId(run.repository.id) && run.head_repository.id === run.repository.id, "Unexpected repository");
  assert(run.head_branch === "main" && run.head_sha === commit, "Expected the specified main commit");
  assert((run.path === ".github/workflows/ci.yml" && run.event === "push")
    || (run.path === ".github/workflows/release.yml" && run.event === "workflow_dispatch"),
    "Expected Keyline main CI or a manually dispatched release");
}

function verifiedArtifact(run, api) {
  const path = `runs/${run.id}`;
  const smokeName = "Install, launch the Windows desktop, verify Agent sign-in and uninstall";
  const uploadName = "Upload the verified installer as a workflow artifact";
  const recovery = run.path === ".github/workflows/release.yml";
  const isProducer = job => recovery
    ? job.name === "Verify Windows x64 installer"
    : (job.name === "windows (release)"
      || (job.name === "Verify (windows-latest)"
        && job.steps?.some(step => step.name === uploadName && step.conclusion !== "skipped")));

  let uploadJob = null;
  for (let attempt = run.run_attempt; attempt >= 1; attempt -= 1) {
    const { jobs, total_count } = api(`${path}/attempts/${attempt}/jobs?per_page=100`);
    assert(total_count === jobs.length, "Expected complete workflow job list");
    const producers = jobs.filter(isProducer);
    if (producers.length === 0) continue;
    const verified = producers.filter(job => passed(job) && job.run_id === run.id
      && positiveId(job.run_attempt) && job.run_attempt <= attempt && job.head_sha === run.head_sha
      && job.steps?.some(step => step.name === uploadName && passed(step)));
    assert(verified.length === 1, "Expected one successful installer upload job in this attempt");
    uploadJob = verified[0];
    break;
  }
  assert(uploadJob, "Expected one successful installer upload job in this run");
  const { steps } = uploadJob;
  const smoke = steps.find(step => step.name === smokeName);
  const upload = steps.find(step => step.name === uploadName);
  assert(passed(smoke) && passed(upload) && smoke.number < upload.number
    && Date.parse(smoke.completed_at) <= Date.parse(upload.started_at), "Windows installer smoke check missing or failed");

  const { artifacts, total_count } = api(`${path}/artifacts?per_page=100`);
  const matches = artifacts.filter(item => item.name === `Keyline-${tag}-windows-x64`);
  assert(total_count === artifacts.length && matches.length >= 1, `Expected one Windows artifact for ${tag}`);
  for (const item of matches) {
    const origin = item.workflow_run;
    assert(origin.id === run.id && origin.head_branch === "main" && origin.head_sha === run.head_sha
      && origin.repository_id === run.repository.id && origin.head_repository_id === run.repository.id,
      "Artifact belongs to a different workflow run or repository");
  }
  // GitHub associates artifacts with a run, not a run attempt. Match the artifact
  // created during the verified upload step (which may come from an earlier attempt
  // on the same commit when only macOS jobs were rerun).
  const uploadStart = Date.parse(upload.started_at);
  const uploadEnd = Date.parse(upload.completed_at) + 1000;
  const windowMatches = matches.filter(item => {
    const created = Date.parse(item.created_at);
    return created >= uploadStart && created < uploadEnd;
  });
  assert(windowMatches.length !== 0, "Artifact was not created during the verified upload step");
  assert(windowMatches.length === 1, `Expected one Windows artifact for ${tag}`);
  const [artifact] = windowMatches;
  assert(positiveId(artifact.id) && artifact.expired === false && Date.parse(artifact.expires_at) > Date.now(),
    "Invalid or expired Windows artifact");
  assert(positiveId(artifact.size_in_bytes) && artifact.size_in_bytes <= archiveLimit, "Invalid archive size");
  return { artifact, attempt: uploadJob.run_attempt };
}

function extract(archive, artifact) {
  assert(archive.length === artifact.size_in_bytes && `sha256:${sha(archive)}` === artifact.digest,
    "Windows archive size or SHA-256 mismatch");
  let expectedSize;
  const contents = unzipSync(archive, {
    filter(entry) {
      assert(!expectedSize && entry.name === exe && [0, 8].includes(entry.attrs >>> 28),
        "Expected exactly one regular Windows installer");
      assert(entry.originalSize > 1_000_000 && entry.originalSize <= maxSize, "Invalid Windows installer size");
      expectedSize = entry.originalSize;
      return true;
    },
  });
  const bytes = Buffer.from(contents[exe] ?? []);
  assert(bytes.length === expectedSize && bytes.readUInt16LE(0) === 0x5a4d, "Missing Windows executable");
  // The NSIS bootstrapper may be PE32 even though the installed application is x64.
  const pe = bytes.readUInt32LE(60);
  assert(pe + 26 <= bytes.length && bytes.readUInt32LE(pe) === 0x4550
    && [0x10b, 0x20b].includes(bytes.readUInt16LE(pe + 24)), "Invalid Windows executable");
  return bytes;
}

function verifyMacs(assets, commit) {
  const receipt = join(assets, "keyline-macos-verification.json");
  const info = lstatSync(receipt, { throwIfNoEntry: false });
  assert(info?.isFile() && info.size <= 4096, "Missing or invalid keyline-macos-verification.json");
  const files = Object.fromEntries(macs.map(name => {
    const path = join(assets, name);
    const stat = lstatSync(path);
    assert(stat.isFile() && stat.size > 0 && stat.size <= maxSize, `Invalid release file ${name}`);
    return [name, sha(readFileSync(path))];
  }));
  assert.deepEqual(JSON.parse(readFileSync(receipt, "utf8")), { tag, commit, files },
    "macOS verification does not match the release tag, commit or ZIP contents");
  return files;
}

function installOutputs(assets, outputs) {
  const pending = outputs.filter(([name, bytes]) => {
    const dest = join(assets, name);
    const stat = lstatSync(dest, { throwIfNoEntry: false });
    if (!stat) return true;
    assert(stat.isFile() && stat.size === bytes.length && readFileSync(dest).equals(bytes),
      `Refusing to replace a different ${name}`);
    return false;
  });
  if (!pending.length) return;
  const temp = mkdtempSync(join(assets, ".collect-"));
  try {
    for (const [name, bytes] of pending) {
      writeFileSync(join(temp, name), bytes);
      linkSync(join(temp, name), join(assets, name));
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function collectWindowsRelease({ run, commit, assets }, api = get) {
  const id = Number(run);
  assert(positiveId(id) && String(id) === run && /^[a-f0-9]{40}$/.test(commit) && assets,
    "Usage: node scripts/collect-windows-release.mjs --run <id> --commit <40-char SHA> --assets <directory>");
  const checkedMacs = verifyMacs(assets, commit);
  const initial = api(`runs/${run}`);
  checkRun(initial, id, commit);
  const { artifact, attempt } = verifiedArtifact(initial, api);
  const bytes = extract(api(`artifacts/${artifact.id}/zip`, true), artifact);
  const current = api(`runs/${run}`);
  checkRun(current, id, commit);
  assert.equal(current.run_attempt, initial.run_attempt, "Workflow rerun during download");
  assert.deepEqual(verifyMacs(assets, commit), checkedMacs, "Mac packages changed during download");
  const receipt = {
    tag, commit, run: id, attempt, artifact: artifact.id, archive: artifact.digest,
    files: { [exe]: sha(bytes) },
  };
  const sums = Object.entries({ ...checkedMacs, ...receipt.files }).map(([name, digest]) =>
    `${digest}  ${name}\n`).join("");
  installOutputs(assets, [
    [exe, bytes],
    ["SHA256SUMS.txt", Buffer.from(sums)],
    ["keyline-windows-verification.json", Buffer.from(JSON.stringify(receipt, null, 2) + "\n")],
  ]);
  return { ...receipt, sums };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: { run: { type: "string" }, commit: { type: "string" }, assets: { type: "string" } } });
    console.log(JSON.stringify(collectWindowsRelease(values), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
