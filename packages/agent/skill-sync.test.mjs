import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { SkillSyncService, parseGitSkillLocation } from "./skill-sync.ts";
import { SkillStore, resolveDefaultCuratedSkillsDir } from "./skills.ts";

function tempDir(t, prefix = "keyline-skill-sync-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Keyline Test",
      GIT_AUTHOR_EMAIL: "test@keyline.dev",
      GIT_COMMITTER_NAME: "Keyline Test",
      GIT_COMMITTER_EMAIL: "test@keyline.dev",
    },
  }).trim();
}

function skillDoc(id, name, desc, body) {
  return `---\nname: ${id}\ndescription: ${desc}\nmetadata:\n  display-name: ${name}\n---\n${body}\n`;
}

test("parseGitSkillLocation parses GitHub URLs, shorthands, and rejects unsafe schemes/options", () => {
  const tree = parseGitSkillLocation("https://github.com/anthropics/skills/tree/main/skills/frontend-design");
  assert.deepEqual(tree, {
    kind: "github",
    repoUrl: "https://github.com/anthropics/skills",
    repoSlug: "anthropics/skills",
    ref: "main",
    subpath: "skills/frontend-design",
  });

  const blobDoc = parseGitSkillLocation("https://github.com/obra/superpowers/blob/main/skills/systematic-debugging/SKILL.md");
  assert.deepEqual(blobDoc, {
    kind: "github",
    repoUrl: "https://github.com/obra/superpowers",
    repoSlug: "obra/superpowers",
    ref: "main",
    subpath: "skills/systematic-debugging",
  });

  const shortRepo = parseGitSkillLocation("vercel-labs/agent-skills");
  assert.deepEqual(shortRepo, {
    kind: "github",
    repoUrl: "https://github.com/vercel-labs/agent-skills",
    repoSlug: "vercel-labs/agent-skills",
    ref: undefined,
    subpath: undefined,
  });

  const shortWithPath = parseGitSkillLocation("anthropics/skills/skills/pdf@main");
  assert.deepEqual(shortWithPath, {
    kind: "github",
    repoUrl: "https://github.com/anthropics/skills",
    repoSlug: "anthropics/skills",
    ref: "main",
    subpath: "skills/pdf",
  });

  for (const bad of [
    "file:///etc/passwd",
    "--upload-pack=evil",
    "https://github.com/a/b/tree/main/../escape",
    "ext::sh -c evil",
    "http://github.com/anthropics/skills",
    "owner/repo with space",
  ]) {
    assert.throws(() => parseGitSkillLocation(bad), `should reject: ${bad}`);
  }
});

test("SkillSyncService tracks per-subpath Tree SHAs without monorepo false positives and guards local edits", async (t) => {
  const root = tempDir(t);
  const remoteBare = join(root, "remote.git");
  const workRepo = join(root, "work");
  const managedSkillsDir = join(root, "managed-skills");
  const cacheDir = join(root, "skill-sources");

  mkdirSync(remoteBare, { recursive: true });
  git(remoteBare, ["init", "--bare", "--initial-branch=main"]);
  git(root, ["clone", remoteBare, workRepo]);
  git(workRepo, ["checkout", "-B", "main"]);

  // Commit v1 with two skills in the same monorepo
  mkdirSync(join(workRepo, "skills", "alpha-skill", "scripts"), { recursive: true });
  mkdirSync(join(workRepo, "skills", "beta-skill", "references"), { recursive: true });
  writeFileSync(
    join(workRepo, "skills", "alpha-skill", "SKILL.md"),
    skillDoc("alpha-skill", "Alpha 技能", "First skill in monorepo", "Alpha v1"),
  );
  const alphaScript = join(workRepo, "skills", "alpha-skill", "scripts", "run.sh");
  writeFileSync(alphaScript, "#!/usr/bin/env bash\necho alpha\n");
  chmodSync(alphaScript, 0o755);

  writeFileSync(
    join(workRepo, "skills", "beta-skill", "SKILL.md"),
    skillDoc("beta-skill", "Beta 技能", "Second skill in monorepo", "Beta v1"),
  );
  writeFileSync(join(workRepo, "skills", "beta-skill", "references", "spec.md"), "# Spec v1\n");

  git(workRepo, ["add", "-A"]);
  git(workRepo, ["commit", "-m", "feat: add alpha and beta skills"]);
  git(workRepo, ["push", "-u", "origin", "main"]);

  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const store = new SkillStore(db, managedSkillsDir);
  store.initialize();
  const sync = new SkillSyncService(store, cacheDir, { allowFileScheme: true });
  const remoteUrl = pathToFileURL(remoteBare).href;

  // Browse remote monorepo
  const browsed = await sync.browseRemoteSkills(remoteUrl, { ref: "main", subpath: "skills" });
  assert.deepEqual(browsed.items.map((i) => i.id).sort(), ["alpha-skill", "beta-skill"]);
  assert.equal(browsed.items.every((i) => !i.installed), true);

  // Install both skills from the remote monorepo
  const alphaInstalled = await sync.installFromRemote({
    repoUrl: remoteUrl,
    ref: "main",
    subpath: "skills/alpha-skill",
    replace: true,
    license: "MIT",
  });
  const betaInstalled = await sync.installFromRemote({
    repoUrl: remoteUrl,
    ref: "main",
    subpath: "skills/beta-skill",
    replace: true,
    license: "Apache-2.0",
  });
  assert.equal(alphaInstalled.id, "alpha-skill");
  assert.equal(alphaInstalled.fileCount, 2); // SKILL.md + scripts/run.sh (.keyline-source.json excluded)
  assert.ok((statSync(join(managedSkillsDir, "alpha-skill", "scripts", "run.sh")).mode & 0o100) !== 0);
  assert.equal(alphaInstalled.upstream?.updateAvailable, false);
  assert.equal(alphaInstalled.upstream?.localModified, false);
  assert.equal(betaInstalled.id, "beta-skill");
  assert.equal(betaInstalled.upstream?.license, "Apache-2.0");

  // Push upstream v2 modifying ONLY beta-skill (alpha-skill untouched!)
  writeFileSync(
    join(workRepo, "skills", "beta-skill", "SKILL.md"),
    skillDoc("beta-skill", "Beta 技能", "Second skill in monorepo", "Beta v2 improved"),
  );
  writeFileSync(join(workRepo, "skills", "beta-skill", "references", "spec.md"), "# Spec v2\n");
  git(workRepo, ["add", "-A"]);
  git(workRepo, ["commit", "-m", "fix(beta): upgrade beta workflow to v2"]);
  git(workRepo, ["push", "origin", "main"]);

  // Force check: ONLY beta-skill reports updateAvailable (zero false positives on alpha-skill!)
  const check = await sync.checkForUpdates({ force: true });
  assert.equal(check.checkedCount, 2);
  assert.deepEqual(check.outdatedIds, ["beta-skill"]);
  assert.equal(store.get("alpha-skill").upstream?.updateAvailable, false);
  const betaAfterCheck = store.get("beta-skill");
  assert.equal(betaAfterCheck.upstream?.updateAvailable, true);
  assert.equal(betaAfterCheck.upstream?.upstreamCommitMessage, "fix(beta): upgrade beta workflow to v2");

  // Cooldown check: non-forced re-check skips both skills immediately
  const quietCheck = await sync.checkForUpdates({ force: false });
  assert.equal(quietCheck.checkedCount, 0);
  assert.equal(quietCheck.skippedCount, 2);

  // Local modification protection: edit beta-skill locally and disable it
  store.setEnabled("beta-skill", false);
  writeFileSync(join(managedSkillsDir, "beta-skill", "references", "spec.md"), "# Local custom tweak\n");
  assert.equal(store.get("beta-skill").upstream?.localModified, true);

  // Sync without forceOverwriteLocal returns localConflict instead of clobbering
  const guarded = await sync.syncSkillFromUpstream("beta-skill", { forceOverwriteLocal: false });
  assert.ok("localConflict" in guarded);
  assert.equal(guarded.localConflict.id, "beta-skill");
  assert.match(readFileSync(join(managedSkillsDir, "beta-skill", "references", "spec.md"), "utf8"), /Local custom tweak/);

  // Batch sync also skips locally modified skills safely
  const batch = await sync.syncAllOutdatedSkills();
  assert.deepEqual(batch.updatedIds, []);
  assert.deepEqual(batch.skippedLocalModified.map((s) => s.id), ["beta-skill"]);

  // Explicit forceOverwriteLocal updates to v2, preserves enabled=false, clears flags
  const synced = await sync.syncSkillFromUpstream("beta-skill", { forceOverwriteLocal: true });
  assert.equal(synced.id, "beta-skill");
  assert.equal(synced.enabled, false);
  assert.equal(synced.instructions, "Beta v2 improved");
  assert.equal(synced.upstream?.updateAvailable, false);
  assert.equal(synced.upstream?.localModified, false);
  assert.match(readFileSync(join(managedSkillsDir, "beta-skill", "references", "spec.md"), "utf8"), /Spec v2/);
});

test("SkillStore seeds the 8 bundled curated GitHub skills with provenance and respects user deletions", (t) => {
  const root = tempDir(t);
  const managedDir = join(root, "skills");
  const curatedDir = resolveDefaultCuratedSkillsDir();
  assert.ok(curatedDir && existsSync(join(curatedDir, "manifest.json")), "bundled curated-skills should exist");

  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());

  const store = new SkillStore(db, managedDir, { curatedSkillsDir: curatedDir });
  store.initialize();

  const list = store.list();
  const ids = new Set(list.map((s) => s.id));
  for (const expected of [
    "data-charts",
    "mermaid-diagrams",
    "systematic-debugging",
    "requesting-code-review",
    "verification-before-completion",
    "security-best-practices",
    "frontend-design",
    "doc-coauthoring",
    "skill-creator",
    "writing-guidelines",
  ]) {
    assert.ok(ids.has(expected), `expected skill ${expected} to be seeded`);
  }

  const skillCreator = store.get("skill-creator");
  assert.equal(skillCreator.name, "技能创建器");
  assert.ok(skillCreator.fileCount >= 10);
  assert.ok(skillCreator.resourceSummary.scripts >= 5);
  assert.equal(skillCreator.upstream?.repoSlug, "anthropics/skills");
  assert.equal(skillCreator.upstream?.bundledPreset, true);
  assert.equal(skillCreator.upstream?.localModified, false);
  assert.equal(skillCreator.upstream?.updateAvailable, false);

  const security = store.get("security-best-practices");
  assert.equal(security.name, "安全最佳实践");
  assert.ok(security.resourceSummary.references >= 5);
  assert.equal(security.upstream?.repoSlug, "openai/skills");

  // User deletes one curated preset -> re-initializing does NOT re-add it
  store.remove("writing-guidelines");
  assert.equal(store.get("writing-guidelines"), undefined);

  const storeReloaded = new SkillStore(db, managedDir, { curatedSkillsDir: curatedDir });
  storeReloaded.initialize();
  assert.equal(storeReloaded.get("writing-guidelines"), undefined);
});

test("attachDetectedLocalProvenance automatically recognizes GitHub/Git origin from locally imported folders", async (t) => {
  const root = tempDir(t, "keyline-local-git-skill-");
  const remoteBare = join(root, "remote.git");
  const localClone = join(root, "local-clone");
  const managedDir = join(root, "managed");
  const cacheDir = join(root, "cache");

  mkdirSync(remoteBare, { recursive: true });
  git(remoteBare, ["init", "--bare", "--initial-branch=main"]);
  git(root, ["clone", remoteBare, localClone]);
  git(localClone, ["checkout", "-B", "main"]);

  const skillDir = join(localClone, "skills", "local-tracked");
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, "SKILL.md"), skillDoc("local-tracked", "本地追踪技能", "Cloned locally", "Version 1"));
  git(localClone, ["add", "-A"]);
  git(localClone, ["commit", "-m", "init local tracked skill"]);
  git(localClone, ["push", "-u", "origin", "main"]);

  // Point clone's origin to file:// URL so offline checkForUpdates works cleanly
  const remoteUrl = pathToFileURL(remoteBare).href;
  git(localClone, ["remote", "set-url", "origin", remoteUrl]);

  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const store = new SkillStore(db, managedDir);
  store.initialize();
  const sync = new SkillSyncService(store, cacheDir, { allowFileScheme: true });

  // Import as a plain local directory (NOT via GitHub URL)
  const imported = store.importDirectory(skillDir, false);
  const attached = await sync.attachDetectedLocalProvenance(imported.id, skillDir);
  assert.ok(attached?.upstream, "should auto-detect git provenance from local folder");
  assert.equal(attached.upstream.repoUrl, remoteUrl);
  assert.equal(attached.upstream.subpath, "skills/local-tracked");
  assert.equal(attached.upstream.updateAvailable, false);
  assert.equal(attached.upstream.localModified, false);

  // Push v2 upstream -> checkForUpdates automatically detects it
  writeFileSync(join(skillDir, "SKILL.md"), skillDoc("local-tracked", "本地追踪技能", "Cloned locally", "Version 2"));
  git(localClone, ["add", "-A"]);
  git(localClone, ["commit", "-m", "feat: update local tracked skill to v2"]);
  git(localClone, ["push", "origin", "main"]);

  const check = await sync.checkForUpdates({ force: true });
  assert.deepEqual(check.outdatedIds, ["local-tracked"]);
  assert.equal(store.get("local-tracked").upstream?.updateAvailable, true);
});
