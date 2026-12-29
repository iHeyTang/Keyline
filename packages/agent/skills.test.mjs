import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  BUILTIN_SKILL_IDS,
  SkillStore,
  assertCrossPlatformSkillRelPath,
  detectSkillHardcodedPathWarnings,
  discoverLocalFilesystemSkills,
  parseSkill,
  renderSkillTemplateVars,
  scanSkillPackageDirectory,
  skillFilePage,
  skillGuidance,
  skillPage,
} from "./skills.ts";

function tempDir(t, prefix = "keyline-skills-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function registry(t, skillsDir) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const skills = new SkillStore(db, skillsDir);
  skills.initialize();
  return skills;
}

function document(id, body = "Use approved facts.") {
  return `---\nname: ${id}\ndescription: >\n  Reconcile reports\n  for the user.\nmetadata:\n  display-name: 财务核对\n---\n${body}`;
}

test("reads Agent Skills frontmatter and protects built-ins, existing imports and preferences", (t) => {
  const skills = registry(t);
  assert.deepEqual(skills.list().map(({ id }) => id), [...BUILTIN_SKILL_IDS]);
  const microToolSkill = skills.get("keyline-micro-tools");
  assert.ok(microToolSkill);
  assert.equal(microToolSkill.source, "builtin");
  assert.equal(microToolSkill.enabled, true);
  assert.ok(microToolSkill.files.some((f) => f.relativePath === "references/manifest-and-runtime.md"));
  assert.ok(microToolSkill.files.some((f) => f.relativePath === "references/a2ui-components.md"));
  assert.match(microToolSkill.instructions, /同步函数/);
  assert.match(microToolSkill.instructions, /ctx\.update/);
  assert.match(skills.readPackageFile("keyline-micro-tools", "references/manifest-and-runtime.md").content, /export function init\(input, ctx\)/);
  assert.match(skills.readPackageFile("keyline-micro-tools", "references/manifest-and-runtime.md").content, /ctx\.update\(/);
  assert.match(skills.readPackageFile("keyline-micro-tools", "references/a2ui-components.md").content, /Keyline A2UI/);
  const partnerAdminSkill = skills.get("keyline-partner-admin");
  assert.ok(partnerAdminSkill);
  assert.equal(partnerAdminSkill.source, "builtin");
  assert.ok(partnerAdminSkill.files.some((f) => f.relativePath === "references/mofli-appearance.md"));
  assert.match(skills.readPackageFile("keyline-partner-admin", "references/mofli-appearance.md").content, /appearance\.material/);
  const body = "a".repeat(4095) + "😀结束";
  const added = skills.import("\uFEFF" + document("reconcile", body).replaceAll("\n", "\r\n"));
  assert.equal(added.name, "财务核对");
  assert.equal(added.description, "Reconcile reports for the user.");
  const first = skillPage(skills, "reconcile");
  const second = skillPage(skills, "reconcile", first.nextOffset);
  assert.equal(first.instructions + second.instructions, body);
  assert.equal(second.nextOffset, null);
  skills.setEnabled("reconcile", false);
  assert.throws(() => skillPage(skills, "reconcile"), /关闭/);
  assert.deepEqual(skills.import(document("reconcile", "updated")), { conflict: { id: "reconcile", name: "财务核对" } });
  assert.equal(skills.get("reconcile").instructions, body);
  assert.equal(skills.import(document("reconcile", "updated"), true).enabled, false);
  assert.equal(skills.get("reconcile").instructions, "updated");
  assert.throws(() => skills.import(document("data-charts"), true), /内置/);
  assert.throws(() => skills.remove("data-charts"), /内置/);
  assert.throws(() => skills.setEnabled("data-charts", false), /不可关闭/);
  assert.throws(() => skills.setEnabled("keyline-micro-tools", false), /不可关闭/);
  assert.equal(skills.get("data-charts").enabled, true);
  assert.equal(skills.remove("reconcile").id, "reconcile");
  assert.equal(skills.get("reconcile"), undefined);
});

test("rejects invalid or oversized skills and keeps replacement possible at capacity", (t) => {
  const skills = registry(t);
  for (const content of [document("../outside"), document("bad--name"), document("empty", ""), document("huge", "字".repeat(24_000)),
    "---\nname: test\nname: other\ndescription: test\n---\ntest", "---\nname: test\ndescription: &d desc\nmetadata: *d\n---\ntest"]) {
    assert.throws(() => skills.import(content));
  }
  for (let i = 0; i < 128; i++) skills.import(document("skill-" + i));
  assert.throws(() => skills.import(document("too-many")), /128/);
  assert.equal(skills.import(document("skill-0", "replacement"), true).instructions, "replacement");
});

test("loads only the relevant enabled visual instructions and advertises other skills by description", (t) => {
  const skills = registry(t);
  skills.import(document("reconcile", "private instruction reserved for activation"));
  assert.match(skillGuidance(skills.list(), "画一张季度趋势图表", true), /Active built-in skill data-charts/);
  const diagramPrompt = skillGuidance(skills.list(), "Show a sequence diagram", false);
  assert.match(diagramPrompt, /Active built-in skill mermaid-diagrams/);
  assert.doesNotMatch(diagramPrompt, /Active built-in skill feishu-liaison/);
  const quiet = skillGuidance(skills.list(), "你好", true);
  assert.match(quiet, /reconcile/);
  assert.doesNotMatch(quiet, /private instruction|Active built-in/);
  const withoutCharts = skills.list().map((s) => (s.id === "data-charts" ? { ...s, enabled: false } : s));
  assert.doesNotMatch(skillGuidance(withoutCharts, "画一张走势图", true), /data-charts|vega-lite/);
});

test("imports full directory skill packages, preserves scripts/references/assets, enforces security, and supports reload/remove", (t) => {
  const root = tempDir(t);
  const managedDir = join(root, "managed-skills");
  const sourcePkg = join(root, "source-vibe-reel");
  mkdirSync(join(sourcePkg, "scripts"), { recursive: true });
  mkdirSync(join(sourcePkg, "references"), { recursive: true });
  mkdirSync(join(sourcePkg, "assets"), { recursive: true });
  mkdirSync(join(sourcePkg, ".git"), { recursive: true });
  mkdirSync(join(sourcePkg, "node_modules", "ignored-pkg"), { recursive: true });

  writeFileSync(join(sourcePkg, "SKILL.md"), document("vibe-reel", "Render promo videos cleanly."));
  const scriptPath = join(sourcePkg, "scripts", "render.sh");
  writeFileSync(scriptPath, "#!/usr/bin/env bash\necho ok\n");
  chmodSync(scriptPath, 0o755);
  writeFileSync(join(sourcePkg, "references", "guide.md"), "# Guide\nUse 60fps.");
  writeFileSync(join(sourcePkg, "assets", "thumb.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
  writeFileSync(join(sourcePkg, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(sourcePkg, "node_modules", "ignored-pkg", "index.js"), "module.exports = 1;");

  const skills = registry(t, managedDir);
  const imported = skills.importDirectory(sourcePkg, false);
  assert.equal(imported.id, "vibe-reel");
  assert.equal(imported.fileCount, 4);
  assert.deepEqual(imported.resourceSummary, { scripts: 1, references: 1, assets: 1, other: 0 });
  const sourceExecutable = Boolean(statSync(scriptPath).mode & 0o100);
  const importedScript = imported.files.find((file) => file.relativePath === "scripts/render.sh");
  assert.ok(importedScript);
  assert.equal(Boolean(importedScript.executable), sourceExecutable);
  assert.ok(!imported.files.some((f) => f.relativePath.includes(".git") || f.relativePath.includes("node_modules")));

  // Executable permission preserved in managed folder
  const managedScript = join(managedDir, "vibe-reel", "scripts", "render.sh");
  assert.deepEqual(readFileSync(managedScript), readFileSync(scriptPath));
  assert.equal(Boolean(statSync(managedScript).mode & 0o100), sourceExecutable);

  // Conflict check + replace preserving enabled state
  skills.setEnabled("vibe-reel", false);
  assert.deepEqual(skills.importDirectory(sourcePkg, false), { conflict: { id: "vibe-reel", name: "财务核对" } });
  const replaced = skills.importDirectory(sourcePkg, true);
  assert.equal(replaced.enabled, false);
  skills.setEnabled("vibe-reel", true);

  // Reading package files via readPackageFile & skillFilePage
  const refPage = skillFilePage(skills, "vibe-reel", "references/guide.md");
  assert.match(refPage.content, /60fps/);
  const binPage = skillFilePage(skills, "vibe-reel", "assets/thumb.png");
  assert.equal(binPage.isBinary, true);
  assert.throws(() => skills.readPackageFile("vibe-reel", "../secret.txt"), /不允许|安全校验/);

  // Disabled skill cannot be read via skillFilePage
  skills.setEnabled("vibe-reel", false);
  assert.throws(() => skillFilePage(skills, "vibe-reel", "references/guide.md"), /关闭/);
  skills.setEnabled("vibe-reel", true);

  // Write / delete ancillary file & protect SKILL.md
  const afterWrite = skills.writePackageFile("vibe-reel", "references/extra.md", "# Extra", false);
  assert.equal(afterWrite.fileCount, 5);
  assert.throws(() => skills.deletePackageFile("vibe-reel", "SKILL.md"), /不能单独删除/);
  const afterDel = skills.deletePackageFile("vibe-reel", "references/extra.md");
  assert.equal(afterDel.fileCount, 4);

  // Reject symlink escaping outside skill folder
  const outsideFile = join(root, "outside.txt");
  writeFileSync(outsideFile, "secret");
  const badPkg = join(root, "bad-symlink-pkg");
  mkdirSync(join(badPkg, "references"), { recursive: true });
  writeFileSync(join(badPkg, "SKILL.md"), document("bad-link", "Body"));
  symlinkSync(outsideFile, join(badPkg, "references", "leak.txt"));
  assert.throws(() => skills.importDirectory(badPkg, true), /外部/);

  // Resolve reveal dir
  assert.equal(skills.resolveRevealDir("vibe-reel"), imported.packageDir);
  assert.throws(() => skills.resolveRevealDir("data-charts"), /内置/);

  // External drop + reloadFromDisk
  const dropped = join(managedDir, "dropped-skill");
  mkdirSync(join(dropped, "scripts"), { recursive: true });
  writeFileSync(join(dropped, "SKILL.md"), document("dropped-skill", "Freshly dropped instructions."));
  writeFileSync(join(dropped, "scripts", "check.py"), "print('hi')\n");
  const reloaded = skills.reloadFromDisk();
  assert.deepEqual(reloaded.discoveredIds, ["dropped-skill"]);
  const loadedDropped = skills.get("dropped-skill");
  assert.equal(loadedDropped.fileCount, 2);
  assert.equal(loadedDropped.resourceSummary.scripts, 1);

  // Local discovery includes packageDir + resource summary
  const discovered = discoverLocalFilesystemSkills([managedDir]);
  const foundVibe = discovered.find((d) => d.id === "vibe-reel");
  assert.ok(foundVibe);
  assert.equal(foundVibe.fileCount, 4);
  assert.equal(foundVibe.resourceSummary.scripts, 1);

  // Remove deletes directory on disk too
  skills.remove("vibe-reel");
  assert.equal(existsSync(join(managedDir, "vibe-reel")), false);
});

test("auto-migrates legacy DB-only custom skills to disk directories and scaffolds starter folders", (t) => {
  const root = tempDir(t);
  const managedDir = join(root, "skills");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());

  // Seed a legacy DB-only custom skill without files on disk
  db.exec(`CREATE TABLE agent_skills (
    id TEXT PRIMARY KEY, name TEXT, description TEXT, instructions TEXT, enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)), project_id TEXT
  ) STRICT`);
  db.prepare("INSERT INTO agent_skills (id, name, description, instructions, enabled) VALUES (?, ?, ?, ?, 1)")
    .run("legacy-flow", "旧版技能", "Legacy DB skill", "Step 1: Do work.");

  const store = new SkillStore(db, managedDir);
  store.initialize();
  store.migrateDbOnlySkillsToDisk();
  assert.ok(existsSync(join(managedDir, "legacy-flow", "SKILL.md")));
  const migrated = store.get("legacy-flow");
  assert.equal(migrated.fileCount, 1);
  assert.match(readFileSync(join(managedDir, "legacy-flow", "SKILL.md"), "utf8"), /Step 1: Do work\./);

  // Scaffold a new skill with starter subdirectories
  const scaffolded = store.scaffold({
    id: "code-reviewer",
    name: "代码审查",
    description: "审查 MR 质量与安全风险",
    instructions: "## Checklist\n- Security",
    includeDirs: ["scripts", "references", "assets"],
  });
  assert.equal(scaffolded.id, "code-reviewer");
  assert.ok(existsSync(join(managedDir, "code-reviewer", "SKILL.md")));
  assert.ok(existsSync(join(managedDir, "code-reviewer", "scripts")));
  assert.ok(existsSync(join(managedDir, "code-reviewer", "references")));
  assert.ok(existsSync(join(managedDir, "code-reviewer", "assets")));
});

test("promotes a previously custom skill to built-in cleanly and enforces always-enabled state", (t) => {
  const root = tempDir(t);
  const managedDir = join(root, "skills");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());

  db.exec(`CREATE TABLE agent_skills (
    id TEXT PRIMARY KEY, name TEXT, description TEXT, instructions TEXT, enabled INTEGER NOT NULL CHECK(enabled IN (0, 1))
  ) STRICT`);
  db.prepare("INSERT INTO agent_skills (id, name, description, instructions, enabled) VALUES (?, ?, ?, ?, 0)")
    .run("data-charts", "旧自定义图表技能", "旧简介", "旧内容");

  const store = new SkillStore(db, managedDir);
  store.initialize();

  const list = store.list().filter((s) => s.id === "data-charts");
  assert.equal(list.length, 1);
  assert.equal(list[0].source, "builtin");
  assert.equal(list[0].name, "数据图表");
  assert.equal(list[0].enabled, true);
  const rawRow = db.prepare("SELECT name, description, instructions, enabled FROM agent_skills WHERE id = ?")
    .get("data-charts");
  assert.deepEqual({ ...rawRow }, { name: null, description: null, instructions: null, enabled: 1 });
});

test("WP3 parses optional requires frontmatter, rejects NTFS-invalid filenames on import/write, warns on legacy disk paths and hardcoded paths, and interpolates runtime template vars", (t) => {
  const root = tempDir(t);
  const managedDir = join(root, "managed-skills");
  const skills = registry(t, managedDir);

  // 1. Parse valid requires frontmatter
  const withRequires = `---
name: ops-deploy
description: Run ops deployment workflow
requires:
  os: [win32, darwin]
  bins: [opscli, python3]
  connectors: [Feishu]
  spaceBound: true
---
Use {{space_cwd}}, {{org_shared_dir}}, and {{temp_dir}} instead of hardcoded paths.
`;
  const parsed = parseSkill(withRequires, "custom");
  assert.deepEqual(parsed.requires, {
    os: ["darwin", "win32"],
    bins: ["opscli", "python3"],
    connectors: ["feishu"],
    spaceBound: true,
  });

  // Invalid OS rejected
  assert.throws(() => parseSkill(`---\nname: bad-os\ndescription: Bad OS\nrequires:\n  os: [solaris]\n---\nBody`, "custom"), /不支持的平台/);

  // 2. Hardcoded absolute path emits soft warning (non-blocking)
  const hardcoded = `---\nname: path-warn-demo\ndescription: Demo hardcoded path\n---\nRun /Users/alice/Documents/repo/script.sh now.\n`;
  const importedWarn = skills.import(hardcoded, true);
  assert.equal(importedWarn.id, "path-warn-demo");
  assert.ok(importedWarn.warnings?.some((w) => w.includes("{{space_cwd}}")));

  // 3. Cross-platform NTFS filename guard blocks forbidden characters, reserved names, and trailing dot/space
  for (const bad of [
    '"references/e2e-report-template.md"',
    'references/bad:name.md',
    'scripts/CON.sh',
    'references/NUL',
    'docs/trailing-dot.',
    'docs/trailing-space ',
    'docs/wild*card.md',
  ]) {
    assert.throws(() => assertCrossPlatformSkillRelPath(bad), /Windows NTFS|保留设备名|末尾空格或点号/);
  }
  assert.throws(() => skills.writePackageFile("path-warn-demo", 'references/bad:file.md', "hi"), /Windows NTFS/);

  // 4. Legacy package on disk containing quoted directory name warns on read-only scan, hard-fails on enforceLimits/importDirectory
  // Windows NTFS forbids creating paths with `"` on disk, so this disk fixture only runs on POSIX.
  if (process.platform !== "win32") {
    const badPkg = join(root, "legacy-bad-pkg");
    const quotedDir = join(badPkg, '"references');
    mkdirSync(quotedDir, { recursive: true });
    writeFileSync(join(badPkg, "SKILL.md"), `---\nname: legacy-bad-pkg\ndescription: Has quoted dir\n---\nBody\n`);
    writeFileSync(join(quotedDir, 'e2e-report-template.md"'), "# template");

    const readOnlyScan = scanSkillPackageDirectory(badPkg, { enforceLimits: false });
    assert.ok(readOnlyScan.warnings.length > 0);
    assert.throws(() => skills.importDirectory(badPkg, true), /Windows NTFS/);
  }

  // 5. Template variable interpolation
  const rendered = renderSkillTemplateVars("cwd={{space_cwd}} shared={{org_shared_dir}} tmp={{temp_dir}} keep={{unknown}}", {
    space_cwd: "/work/keyline",
    org_shared_dir: "/org/shared",
    temp_dir: "/tmp",
  });
  assert.equal(rendered, "cwd=/work/keyline shared=/org/shared tmp=/tmp keep={{unknown}}");
  assert.equal(detectSkillHardcodedPathWarnings("Use {{space_cwd}}/scripts/run.mjs").length, 0);
});
