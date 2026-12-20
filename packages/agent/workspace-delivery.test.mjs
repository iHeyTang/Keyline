import { providerExports } from "./connectors/provider-test-fixture.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectWorkspaceDeliveryProfile } from "./workspace-delivery.ts";

const { detectGitRemoteProvider, normalizeCiCheckState } = providerExports("github");

test("inspectWorkspaceDeliveryProfile hides git/terminal/PR actions for ordinary non-git folders and enables them for git repos", async () => {
  const root = mkdtempSync(join(tmpdir(), "kl-delivery-test-"));
  const plainDir = join(root, "marketing-docs");
  const repoDir = join(root, "code-repo");
  mkdirSync(plainDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });

  try {
    writeFileSync(join(plainDir, "proposal.md"), "# Q2 Proposal\n");
    const plainProfile = await inspectWorkspaceDeliveryProfile({
      workspaceDir: plainDir,
      targetDir: plainDir,
    });
    assert.equal(plainProfile.profileKind, "document_folder");
    assert.equal(plainProfile.applyButtonLabel, "应用到原文件夹");
    assert.equal(plainProfile.capabilities.canOpenFolder, true);
    assert.equal(plainProfile.capabilities.canOpenTerminal, false);
    assert.equal(plainProfile.capabilities.canCreateBranch, false);
    assert.equal(plainProfile.capabilities.canCreatePr, false);
    assert.equal(plainProfile.capabilities.canCheckCi, false);

    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", "git@github.com:demo/keyline-sample.git"], { cwd: repoDir, stdio: "ignore" });
    const codeProfile = await inspectWorkspaceDeliveryProfile({
      workspaceDir: repoDir,
      targetDir: repoDir,
    });
    assert.equal(codeProfile.profileKind, "code_repo");
    assert.equal(codeProfile.applyButtonLabel, "应用到原目录");
    assert.equal(codeProfile.capabilities.canOpenFolder, true);
    assert.equal(codeProfile.capabilities.canOpenTerminal, true);
    assert.equal(codeProfile.capabilities.canCreateBranch, true);
    assert.equal(codeProfile.git?.remoteProvider, "github");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("detectGitRemoteProvider and normalizeCiCheckState classify providers and check outcomes cleanly", () => {
  assert.equal(detectGitRemoteProvider("https://github.com/org/repo.git"), "github");
  assert.equal(detectGitRemoteProvider("git@gitlab.company.com:team/app.git"), "gitlab");
  assert.equal(detectGitRemoteProvider("https://gitee.com/team/app.git"), "other");
  assert.equal(detectGitRemoteProvider("https://github.com.example.org/team/app.git"), "other");
  assert.equal(detectGitRemoteProvider("https://example.org/github.com/app.git"), "other");
  assert.equal(normalizeCiCheckState("pass"), "pass");
  assert.equal(normalizeCiCheckState("fail"), "fail");
  assert.equal(normalizeCiCheckState("pending"), "pending");
  assert.equal(normalizeCiCheckState("skipping"), "neutral");
});
