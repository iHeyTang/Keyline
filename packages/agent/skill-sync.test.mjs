import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { deflateRawSync } from "node:zlib";
import { runLegacyTableRebuildsFkOff } from "./migrations/index.ts";
import { SkillSyncService, extractZipSafely, parseGitSkillLocation, parseSkillHubLocation } from "./skill-sync.ts";
import { SkillStore } from "./skills.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

/** Minimal valid ZIP builder (Deflate) for deterministic cross-platform offline tests. */
function makeZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const rawBuf = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, "utf8");
    const compressed = deflateRawSync(rawBuf);
    const externalAttrs = ((entry.mode ?? 0o100644) & 0xffff) << 16;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8); // Deflate
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    localParts.push(local, nameBuf, compressed);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(0x0314, 4); // Unix creator
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(rawBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(externalAttrs >>> 0, 38);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += local.length + nameBuf.length + compressed.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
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
  const { dir: root, onCleanup } = createTemporaryDirectory(t, "keyline-skill-sync-");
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
  git(workRepo, ["update-index", "--chmod=+x", "skills/alpha-skill/scripts/run.sh"]);
  git(workRepo, ["commit", "-m", "feat: add alpha and beta skills"]);
  git(workRepo, ["push", "-u", "origin", "main"]);

  const db = new DatabaseSync(":memory:");
  onCleanup(() => db.close());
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
  const installedScript = join(managedSkillsDir, "alpha-skill", "scripts", "run.sh");
  assert.equal(readFileSync(installedScript, "utf8").replaceAll("\r\n", "\n"), readFileSync(alphaScript, "utf8"));
  assert.equal(Boolean(statSync(installedScript).mode & 0o100), process.platform !== "win32");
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

test("SkillStore ships only Keyline built-in skills by default and preserves pre-existing personal skills", (t) => {
  const { dir: root, onCleanup } = createTemporaryDirectory(t, "keyline-skill-sync-");
  const managedDir = join(root, "skills");

  const db = new DatabaseSync(":memory:");
  onCleanup(() => db.close());

  runLegacyTableRebuildsFkOff(db);
  const store = new SkillStore(db, managedDir);
  store.initialize();

  const list = store.list();
  const expectedBuiltins = [
    "data-charts",
    "mermaid-diagrams",
    "keyline-micro-tools",
    "keyline-partner-admin",
    "keyline-connectors",
    "keyline-browser",
    "keyline-ui-cards",
  ];
  assert.equal(list.length, expectedBuiltins.length, "fresh install should not auto-seed third-party curated skills");
  assert.deepEqual(
    list.map((s) => s.id).sort(),
    [...expectedBuiltins].sort(),
  );
  assert.ok(list.every((s) => s.source === "builtin" && s.enabled === true));

  // Existing user DBs that previously had seeded custom skills (with legacy bundled_preset = 1)
  // continue loading cleanly as editable personal custom skills with upstream tracking intact.
  const personalDir = join(root, "legacy-personal");
  mkdirSync(personalDir, { recursive: true });
  writeFileSync(
    join(personalDir, "SKILL.md"),
    skillDoc("systematic-debugging", "systematic-debugging", "Root cause debugging workflow", "Investigate before fixing."),
  );
  const imported = store.importDirectory(personalDir, false);
  assert.ok(!("conflict" in imported));
  store.setUpstreamSource(imported.id, {
    kind: "github",
    repoUrl: "https://github.com/obra/superpowers",
    repoSlug: "obra/superpowers",
    ref: "main",
    subpath: "skills/systematic-debugging",
    installedTreeSha: "tree-legacy",
    installedCommitSha: "commit-legacy",
    installedContentHash: "hash-legacy",
    installedAt: 1700000000000,
    license: "MIT",
  });
  db.prepare("UPDATE agent_skill_sources SET bundled_preset = 1 WHERE skill_id = ?").run(imported.id);

  const reloaded = new SkillStore(db, managedDir);
  reloaded.initialize();
  const personal = reloaded.get("systematic-debugging");
  assert.equal(personal?.source, "custom");
  assert.equal(personal?.upstream?.repoSlug, "obra/superpowers");
  assert.equal("bundledPreset" in (personal?.upstream ?? {}), false);

  // User can freely disable or remove personal skills.
  const disabled = reloaded.setEnabled("systematic-debugging", false);
  assert.equal(disabled.enabled, false);
  reloaded.remove("systematic-debugging");
  assert.equal(reloaded.get("systematic-debugging"), undefined);
});

test("attachDetectedLocalProvenance automatically recognizes GitHub/Git origin from locally imported folders", async (t) => {
  const { dir: root, onCleanup } = createTemporaryDirectory(t, "keyline-local-git-skill-");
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
  onCleanup(() => db.close());
  runLegacyTableRebuildsFkOff(db);
  const store = new SkillStore(db, managedDir);
  store.initialize();
  const sync = new SkillSyncService(store, cacheDir, { allowFileScheme: true });

  // Import as a plain local directory (NOT via GitHub URL)
  const imported = store.importDirectory(skillDir, false);
  const attached = await sync.attachDetectedLocalProvenance(imported.id, skillDir);
  assert.ok(attached?.upstream, "should auto-detect git provenance from local folder");
  assert.equal(attached.upstream.repoUrl, remoteUrl);
  assert.equal(attached.upstream.subpath, "skills/local-tracked");
  assert.equal(store.getUpstreamSource(imported.id).installedCommitSha, git(localClone, ["rev-parse", "HEAD"]).trim());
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

test("parseSkillHubLocation parses SkillHub URLs, @namespace/slug, and rejects non-skill paths", () => {
  assert.deepEqual(parseSkillHubLocation("https://skillhub.cn/skills/dev-god"), { slug: "dev-god" });
  assert.deepEqual(parseSkillHubLocation("https://skillhub.cn/ake/dev-god"), { slug: "dev-god", canonicalName: "@ake/dev-god" });
  assert.deepEqual(parseSkillHubLocation("https://api.skillhub.cn/ake/dev-god"), { slug: "dev-god", canonicalName: "@ake/dev-god" });
  assert.deepEqual(parseSkillHubLocation("@ake/dev-god"), { slug: "dev-god", canonicalName: "@ake/dev-god" });
  assert.deepEqual(parseSkillHubLocation("skillhub:find-skill-skillhub"), { slug: "find-skill-skillhub" });
  assert.equal(parseSkillHubLocation("https://skillhub.cn/install/skillhub.md"), null);
  assert.equal(parseSkillHubLocation("https://github.com/anthropics/skills"), null);
});

test("extractZipSafely blocks Zip Slip and symlinks while preserving executable bits", (t) => {
  const { dir } = createTemporaryDirectory(t, "keyline-zip-");
  const badSlip = makeZip([{ name: "../../escape.txt", content: "evil" }]);
  assert.throws(() => extractZipSafely(badSlip, join(dir, "slip")), /非法相对路径/);

  const badSymlink = makeZip([
    { name: "SKILL.md", content: skillDoc("ok", "OK", "desc", "body") },
    { name: "scripts/link.sh", content: "/etc/passwd", mode: 0o120777 },
  ]);
  assert.throws(() => extractZipSafely(badSymlink, join(dir, "sym")), /符号链接/);

  const goodZip = makeZip([
    { name: "SKILL.md", content: skillDoc("zip-ok", "Zip Skill", "desc", "body") },
    { name: "scripts/run.sh", content: "#!/bin/sh\necho hi\n", mode: 0o100755 },
  ]);
  const extracted = extractZipSafely(goodZip, join(dir, "ok"));
  const script = join(extracted, "scripts", "run.sh");
  assert.equal(readFileSync(script, "utf8"), "#!/bin/sh\necho hi\n");
  assert.equal(Boolean(statSync(script).mode & 0o100), process.platform !== "win32");
});

test("SkillSyncService integrates SkillHub search, ZIP install, _meta.json auto-detection, batch update checks, and DB migration", async (t) => {
  let remoteVersion = "1.0.0";
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/api/skills") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        code: 0,
        data: {
          total: 1,
          skills: [{
            slug: "demo-hub-skill",
            name: "演示中文技能",
            description_zh: "用于验证 SkillHub 搜索与安装的中文技能。",
            version: remoteVersion,
            downloads: 999,
            namespace: { canonicalName: "@demo/demo-hub-skill", publicSlug: "demo-hub-skill" },
            publisher: { name: "Demo Lab" },
          }],
        },
      }));
      return;
    }
    if (url.pathname === "/api/v1/skills/demo-hub-skill") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        skill: { slug: "demo-hub-skill", displayName: "演示中文技能", description_zh: "中文说明" },
        latestVersion: { version: remoteVersion, changelog: `Release v${remoteVersion}`, createdAt: Date.now() },
        namespace: { canonicalName: "@demo/demo-hub-skill", publicSlug: "demo-hub-skill" },
      }));
      return;
    }
    if (url.pathname === "/api/v1/skills/batch" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        items: [{
          skill: { slug: "demo-hub-skill", displayName: "演示中文技能" },
          latestVersion: { version: remoteVersion, changelog: `Release v${remoteVersion}`, createdAt: Date.now() },
          namespace: { canonicalName: "@demo/demo-hub-skill", publicSlug: "demo-hub-skill" },
        }],
      }));
      return;
    }
    if (url.pathname === "/api/v1/download") {
      const zip = makeZip([
        {
          name: "SKILL.md",
          content: `---\nname: demo-hub-skill\ndescription: SkillHub demo\nmetadata:\n  displayName: 演示中文技能\n---\nVersion ${remoteVersion}\n`,
        },
        { name: "references/guide.md", content: `# Guide ${remoteVersion}\n` },
        { name: "scripts/tool.sh", content: "#!/bin/sh\necho ok\n", mode: 0o100755 },
        { name: "_meta.json", content: JSON.stringify({ slug: "demo-hub-skill", version: remoteVersion, publishedAt: Date.now() }) },
      ]);
      res.writeHead(200, { "content-type": "application/zip" });
      res.end(zip);
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const { dir: root, onCleanup } = createTemporaryDirectory(t, "keyline-sh-");
  const managedDir = join(root, "skills");
  const cacheDir = join(root, "cache");
  const db = new DatabaseSync(":memory:");
  onCleanup(() => db.close());

  // Seed legacy agent_skill_sources schema WITHOUT 'skillhub' to test migration!
  db.exec(`CREATE TABLE agent_skill_sources (
    skill_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('github', 'git')),
    repo_url TEXT NOT NULL, repo_slug TEXT, ref TEXT NOT NULL, subpath TEXT NOT NULL,
    installed_tree_sha TEXT NOT NULL, installed_commit_sha TEXT NOT NULL,
    installed_commit_message TEXT, installed_updated_at TEXT, installed_content_hash TEXT NOT NULL,
    installed_at INTEGER NOT NULL, upstream_tree_sha TEXT, upstream_commit_sha TEXT,
    upstream_commit_message TEXT, upstream_updated_at TEXT, last_checked_at INTEGER,
    last_check_error TEXT, license TEXT,
    bundled_preset INTEGER NOT NULL DEFAULT 0 CHECK(bundled_preset IN (0, 1))
  ) STRICT`);

  runLegacyTableRebuildsFkOff(db);
  const store = new SkillStore(db, managedDir);
  store.initialize();
  const sync = new SkillSyncService(store, cacheDir, { skillHubBaseUrl: baseUrl });

  // Keyword search hits SkillHub
  const searched = await sync.browseOrSearchRemote("中文技能");
  assert.equal(searched.sourceKind, "skillhub");
  assert.equal(searched.items.length, 1);
  assert.equal(searched.items[0].slug, "demo-hub-skill");

  // Install via @namespace/slug
  const installed = await sync.installFromAny({ target: "@demo/demo-hub-skill" });
  assert.equal(installed.id, "demo-hub-skill");
  assert.equal(installed.name, "演示中文技能");
  assert.equal(installed.fileCount, 3); // SKILL.md + guide.md + tool.sh (_meta.json ignored)
  assert.equal(installed.upstream?.kind, "skillhub");
  assert.equal(installed.upstream?.installedVersion, "1.0.0");
  assert.equal(installed.upstream?.updateAvailable, false);
  assert.equal(installed.upstream?.localModified, false);

  // Upstream releases v1.1.0 -> batch check flags update -> sync upgrades cleanly
  remoteVersion = "1.1.0";
  const checked = await sync.checkForUpdates({ force: true });
  assert.deepEqual(checked.outdatedIds, ["demo-hub-skill"]);
  const outdated = store.get("demo-hub-skill");
  assert.equal(outdated.upstream?.updateAvailable, true);
  assert.equal(outdated.upstream?.upstreamVersion, "1.1.0");

  const synced = await sync.syncSkillFromUpstream("demo-hub-skill");
  assert.equal(synced.instructions, "Version 1.1.0");
  assert.equal(synced.upstream?.installedVersion, "1.1.0");
  assert.equal(synced.upstream?.updateAvailable, false);

  // Local folder with _meta.json auto-detected as SkillHub source
  const localUnzipped = join(root, "local-unzipped");
  mkdirSync(localUnzipped, { recursive: true });
  writeFileSync(join(localUnzipped, "SKILL.md"), "---\nname: demo-hub-skill\ndescription: Local\n---\nOld 1.0.0\n");
  writeFileSync(join(localUnzipped, "_meta.json"), JSON.stringify({ slug: "demo-hub-skill", version: "1.0.0" }));
  store.remove("demo-hub-skill");
  const localImported = store.importDirectory(localUnzipped, true);
  const attached = await sync.attachDetectedLocalProvenance(localImported.id, localUnzipped);
  assert.equal(attached?.upstream?.kind, "skillhub");
  assert.equal(attached?.upstream?.installedVersion, "1.0.0");
  const localCheck = await sync.checkForUpdates({ force: true });
  assert.deepEqual(localCheck.outdatedIds, ["demo-hub-skill"]);
});

test("AgentStore migrates legacy agent_skill_sources schema inside its startup transaction without nesting error", (t) => {
  const { dir: dataDir, onCleanup } = createTemporaryDirectory(t, "keyline-agent-store-mig-");
  const dbPath = join(dataDir, "agent.sqlite");

  // Simulate an existing pre-skillhub agent.sqlite containing a legacy agent_skill_sources table + row.
  const seedDb = new DatabaseSync(dbPath);
  const unregisterSeedDb = onCleanup(() => seedDb.close());
  seedDb.exec(`CREATE TABLE agent_skill_sources (
    skill_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('github', 'git')),
    repo_url TEXT NOT NULL, repo_slug TEXT, ref TEXT NOT NULL, subpath TEXT NOT NULL,
    installed_tree_sha TEXT NOT NULL, installed_commit_sha TEXT NOT NULL,
    installed_commit_message TEXT, installed_updated_at TEXT, installed_content_hash TEXT NOT NULL,
    installed_at INTEGER NOT NULL, upstream_tree_sha TEXT, upstream_commit_sha TEXT,
    upstream_commit_message TEXT, upstream_updated_at TEXT, last_checked_at INTEGER,
    last_check_error TEXT, license TEXT,
    bundled_preset INTEGER NOT NULL DEFAULT 0 CHECK(bundled_preset IN (0, 1))
  ) STRICT`);
  seedDb.prepare(`INSERT INTO agent_skill_sources (
    skill_id, kind, repo_url, repo_slug, ref, subpath,
    installed_tree_sha, installed_commit_sha, installed_content_hash, installed_at, bundled_preset
  ) VALUES (?, 'github', ?, ?, 'main', 'skills/legacy', 'tree1', 'commit1', 'hash1', 1700000000000, 1)`)
    .run("legacy-github-skill", "https://github.com/example/repo.git", "example/repo");
  seedDb.exec("PRAGMA user_version = 31;");
  seedDb.close();
  unregisterSeedDb();

  // Opening AgentStore runs SkillStore.initialize() inside AgentStore's BEGIN IMMEDIATE transaction.
  const agentStore = new AgentStore(dataDir);
  onCleanup(() => agentStore.close());

  const migratedRow = agentStore.skills.getUpstreamSource("legacy-github-skill");
  assert.equal(migratedRow?.kind, "github");
  assert.equal(migratedRow?.repoSlug, "example/repo");
  assert.equal(migratedRow?.installedTreeSha, "tree1");

  // Confirm 'skillhub' kind is now accepted by the migrated CHECK constraint.
  agentStore.skills.setUpstreamSource("new-hub-skill", {
    kind: "skillhub",
    repoUrl: "https://skillhub.cn/skills/new-hub-skill",
    repoSlug: "new-hub-skill",
    ref: "1.0.0",
    subpath: ".",
    installedTreeSha: "1.0.0",
    installedCommitSha: "1.0.0",
    installedContentHash: "hash2",
    installedAt: 1700000001000,
  });
  const hubRow = agentStore.skills.getUpstreamSource("new-hub-skill");
  assert.equal(hubRow?.kind, "skillhub");
  assert.equal(hubRow?.repoSlug, "new-hub-skill");
});

test("WP3 extractZipSafely hard-blocks Windows NTFS illegal filenames including quoted reference paths", (t) => {
  const { dir: root } = createTemporaryDirectory(t, "keyline-zip-ntfs-");
  const badZip = makeZip([
    { name: "bad-skill/SKILL.md", content: skillDoc("bad-skill", "Bad Skill", "Contains NTFS illegal entry", "Steps") },
    { name: 'bad-skill/"references/e2e-report-template.md"', content: "# Broken" },
  ]);
  assert.throws(
    () => extractZipSafely(badZip, join(root, "out-quoted")),
    /Windows NTFS/,
  );

  const reservedZip = makeZip([
    { name: "reserved-skill/SKILL.md", content: skillDoc("reserved-skill", "Reserved", "Contains COM1", "Steps") },
    { name: "reserved-skill/references/COM1.txt", content: "bad" },
  ]);
  assert.throws(
    () => extractZipSafely(reservedZip, join(root, "out-reserved")),
    /保留设备名/,
  );
});
