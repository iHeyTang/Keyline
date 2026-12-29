import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { zipSync } from "fflate";
import { collectWindowsRelease } from "./collect-windows-release.mjs";

const macs = ["Keyline-Setup-aarch64-apple-darwin.zip", "Keyline-Setup-x86_64-apple-darwin.zip"];
const exe = "Keyline-Setup-x86_64-pc-windows-msvc.exe";
const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url))).version;
const sha = input => createHash("sha256").update(input).digest("hex");
const success = { status: "completed", conclusion: "success" };
const commit = "e".repeat(40);
const installer = Buffer.alloc(1_000_001);
installer.write("MZ");
installer.writeUInt32LE(128, 60);
installer.write("PE", 128);
installer.writeUInt16LE(0x10b, 152);
const archive = zipSync({ [exe]: installer }, { level: 0 });

function fixture(t) {
  const assets = mkdtempSync(join(tmpdir(), "keyline-win-artifact-"));
  t.after(() => rmSync(assets, { recursive: true, force: true }));
  for (const name of macs) writeFileSync(join(assets, name), name);
  const macReceipt = join(assets, "keyline-macos-verification.json");
  writeFileSync(macReceipt, JSON.stringify({
    tag: "v" + version, commit, files: Object.fromEntries(macs.map(name => [name, sha(name)])),
  }));
  const run = {
    id: 42, run_attempt: 2, head_branch: "main", head_sha: commit, ...success,
    repository: { id: 12, full_name: "iHeyTang/Keyline" },
    head_repository: { id: 12, full_name: "iHeyTang/Keyline" },
    path: ".github/workflows/ci.yml", event: "push",
  };
  const job = {
    name: "windows (release)", run_id: 42, run_attempt: 2, head_sha: commit, ...success,
    steps: [
      { ...success, number: 12, name: "Install, launch the Windows desktop, verify Agent sign-in and uninstall",
        completed_at: "2026-12-22T06:33:34Z" },
      { ...success, number: 13, name: "Upload the verified installer as a workflow artifact",
        started_at: "2026-12-22T06:33:34Z", completed_at: "2026-12-22T06:33:37Z" },
    ],
  };
  const macJobWithSkippedUpload = {
    name: "macos (build)", run_id: 42, run_attempt: 2, head_sha: commit, ...success,
    steps: [
      { status: "completed", conclusion: "skipped", number: 24,
        name: "Install, launch the Windows desktop, verify Agent sign-in and uninstall" },
      { status: "completed", conclusion: "skipped", number: 25,
        name: "Upload the verified installer as a workflow artifact" },
    ],
  };
  const artifact = {
    id: 17, name: `Keyline-v${version}-windows-x64`, expired: false, created_at: "2026-12-22T06:33:37Z",
    expires_at: "2999-01-01T00:00:00Z", digest: "sha256:" + sha(archive), size_in_bytes: archive.length,
    workflow_run: { id: 42, repository_id: 12, head_repository_id: 12, head_sha: commit, head_branch: "main" },
  };
  const state = {
    run, job, macJobWithSkippedUpload, artifact, zip: archive, downloads: 0, total: 1, rerun: false,
    attemptJobs: null, artifacts: null,
  };
  function api(path, binary) {
    switch (path) {
      case "runs/42": return state.rerun && state.downloads ? { ...run, run_attempt: 3 } : run;
      case "runs/42/attempts/2/jobs?per_page=100": {
        const jobs = state.attemptJobs?.[2] ?? [macJobWithSkippedUpload, job];
        return { jobs, total_count: jobs.length };
      }
      case "runs/42/attempts/1/jobs?per_page=100": {
        const jobs = state.attemptJobs?.[1] ?? [];
        return { jobs, total_count: jobs.length };
      }
      case "runs/42/artifacts?per_page=100": {
        const list = state.artifacts ?? Array(state.total).fill(artifact);
        return { artifacts: list, total_count: state.artifacts ? list.length : state.total };
      }
      case "artifacts/17/zip":
        assert.equal(binary, true);
        state.downloads++;
        state.onDownload?.();
        return state.zip;
      default: assert.fail(path);
    }
  }
  return Object.assign(state, {
    collect: () => collectWindowsRelease({ run: "42", commit, assets }, api),
    manifest: join(assets, "SHA256SUMS.txt"), installer: join(assets, exe),
    assets, macReceipt, winReceipt: join(assets, "keyline-windows-verification.json"),
  });
}

test("main CI and manual releases return the tested installer unchanged and generate the exact OSS checksum format", t => {
  const f = fixture(t);
  f.collect();
  const expected = macs.map(name => sha(name) + "  " + name + "\n").join("") + sha(installer) + "  " + exe + "\n";
  assert.ok(readFileSync(f.installer).equals(installer));
  assert.equal(readFileSync(f.manifest, "utf8"), expected);
  assert.deepEqual(JSON.parse(readFileSync(f.winReceipt, "utf8")), {
    tag: "v" + version, commit, run: 42, attempt: 2, artifact: 17, archive: "sha256:" + sha(archive),
    files: { [exe]: sha(installer) },
  });
  Object.assign(f.run, { path: ".github/workflows/release.yml", event: "workflow_dispatch" });
  f.job.name = "Verify Windows x64 installer";
  assert.equal(f.collect().sums, expected);
});

test("Mac verification must cover both ZIPs, the current version and commit before downloading", t => {
  for (const mutate of [
    receipt => receipt.commit = "a".repeat(40),
    receipt => receipt.tag += "-other",
    receipt => delete receipt.files[macs[0]],
    receipt => receipt.files[macs[1]] = sha("wrong"),
  ]) {
    const f = fixture(t);
    const receipt = JSON.parse(readFileSync(f.macReceipt, "utf8"));
    mutate(receipt);
    writeFileSync(f.macReceipt, JSON.stringify(receipt));
    assert.throws(f.collect, /macOS verification/);
    assert.equal(f.downloads, 0);
  }
  const f = fixture(t);
  rmSync(f.macReceipt);
  assert.throws(f.collect, /keyline-macos-verification/);
  assert.equal(f.downloads, 0);
});

test("a ZIP and matching receipt replaced during download cannot change the accepted Mac pair", t => {
  const f = fixture(t);
  f.onDownload = () => {
    writeFileSync(join(f.assets, macs[0]), "replacement");
    const receipt = JSON.parse(readFileSync(f.macReceipt, "utf8"));
    receipt.files[macs[0]] = sha("replacement");
    writeFileSync(f.macReceipt, JSON.stringify(receipt));
  };
  assert.throws(f.collect, /changed during download/);
  assert.equal(existsSync(f.winReceipt), false);
  assert.equal(existsSync(f.manifest), false);
  assert.equal(existsSync(f.installer), false);
});

test("unrelated runs, skipped checks, expired, ambiguous or stale artifacts never reach download", t => {
  for (const [mutate, reason] of [
    [f => f.run.head_repository.id++, /repository/],
    [f => f.run.head_branch = "dev", /main commit/],
    [f => f.run.head_sha = "a".repeat(40), /main commit/],
    [f => f.run.conclusion = "failure", /successful run/],
    [f => f.run.event = "pull_request", /main CI/],
    [f => f.run.path = ".github/workflows/release.yml", /main CI/],
    [f => f.job.run_attempt++, /upload job/],
    [f => f.job.run_attempt = 0, /upload job/],
    [f => f.job.steps[0].conclusion = "skipped", /smoke/],
    [f => f.job.steps[1].number = 11, /smoke/],
    [f => f.job.steps[1].conclusion = "failure", /upload job/],
    [f => f.artifact.name += "-old", /one Windows artifact/],
    [f => f.total = 2, /one Windows artifact/],
    [f => f.artifact.workflow_run.id++, /different workflow/],
    [f => f.artifact.workflow_run.head_sha = "b".repeat(40), /different workflow/],
    [f => f.artifact.created_at = "2026-12-22T06:12:00Z", /verified upload/],
    [f => f.artifact.expired = true, /expired/],
    [f => f.artifact.expires_at = "2000-01-01T00:00:00Z", /expired/],
  ]) {
    const f = fixture(t);
    mutate(f);
    assert.throws(f.collect, reason);
    assert.equal(f.downloads, 0);
    assert.equal(existsSync(f.installer), false);
  }
});

test("archive digest, exact ZIP contents and workflow stability are checked before any output", t => {
  const f = fixture(t);
  f.rerun = true;
  assert.throws(f.collect, /rerun/);
  f.rerun = false;
  f.artifact.digest = "sha256:" + "0".repeat(64);
  assert.throws(f.collect, /SHA-256/);
  for (const [files, reason] of [
    [{ [exe]: installer, "extra.txt": new Uint8Array() }, /exactly one/],
    [{ ["nested/" + exe]: installer }, /exactly one/],
    [{ [exe]: Buffer.alloc(1_000_001) }, /executable/],
  ]) {
    f.zip = zipSync(files, { level: 0 });
    f.artifact.size_in_bytes = f.zip.length;
    f.artifact.digest = "sha256:" + sha(f.zip);
    assert.throws(f.collect, reason);
  }
  assert.equal(existsSync(f.installer), false);
  assert.equal(existsSync(f.manifest), false);
  assert.equal(existsSync(f.winReceipt), false);
});

test("reuses a verified Windows artifact from an earlier attempt on the same commit after macOS reruns", t => {
  // Case 1: GitHub carries the attempt-1 Windows job into attempt-2's job list with its original run_attempt=1.
  const carried = fixture(t);
  carried.job.run_attempt = 1;
  const carriedResult = carried.collect();
  assert.equal(carriedResult.attempt, 1);
  assert.equal(JSON.parse(readFileSync(carried.winReceipt, "utf8")).attempt, 1);

  // Case 2: Attempt 2 only lists rerun macOS/Windows shard jobs (with skipped upload steps from shared YAML anchor);
  // fallback ignores them and locates attempt 1's verified Windows upload.
  const fallback = fixture(t);
  const winShardWithSkippedUpload = {
    ...fallback.macJobWithSkippedUpload, name: "windows (1/3)",
  };
  fallback.job.run_attempt = 1;
  fallback.attemptJobs = { 2: [fallback.macJobWithSkippedUpload, winShardWithSkippedUpload], 1: [fallback.job] };
  const fallbackResult = fallback.collect();
  assert.equal(fallbackResult.attempt, 1);
  assert.equal(fallback.downloads, 1);

  // Case 2b: If attempt 2 actually re-ran windows (release) and failed before upload, never fall back to attempt 1.
  const failedLatest = fixture(t);
  const failedWinRelease = {
    name: "windows (release)", run_id: 42, run_attempt: 2, head_sha: commit,
    status: "completed", conclusion: "failure", steps: [],
  };
  failedLatest.job.run_attempt = 1;
  failedLatest.attemptJobs = { 2: [failedLatest.macJobWithSkippedUpload, failedWinRelease], 1: [failedLatest.job] };
  assert.throws(failedLatest.collect, /upload job/);
  assert.equal(failedLatest.downloads, 0);

  // Case 3: Attempt 1 and attempt 2 both uploaded artifacts; only the artifact matching attempt 2's upload window is selected.
  const multi = fixture(t);
  const priorArtifact = {
    ...multi.artifact, id: 16, created_at: "2026-12-22T06:10:00Z", expired: true,
    digest: "sha256:" + "1".repeat(64),
  };
  multi.artifacts = [priorArtifact, multi.artifact];
  const multiResult = multi.collect();
  assert.equal(multiResult.artifact, 17);
  assert.equal(multiResult.attempt, 2);
});

test("conflicting outputs never replace an existing release, even a different verification record", t => {
  const outputs = ["manifest", "installer", "winReceipt"];
  for (const field of outputs) {
    const f = fixture(t);
    writeFileSync(f[field], "previous content");
    assert.throws(f.collect, /Refusing to replace/);
    for (const other of outputs) if (other !== field) assert.equal(existsSync(f[other]), false);
    assert.equal(readFileSync(f[field], "utf8"), "previous content");
  }
});
