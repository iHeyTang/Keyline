import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import {
  listWorkspaceDirectory, readWorkspaceFileSlice, resolveSafeWorkspacePath,
} from "./workspace-files.ts";

function makeTempDir(prefix = "keyline-ws-files-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("workspace-files blocks path traversal, absolute paths, and escaping symlinks", (t) => {
  const outer = makeTempDir("keyline-ws-outer-");
  const root = join(outer, "workspace");
  const secretFile = join(outer, "secret.txt");
  mkdirSync(join(root, "renders"), { recursive: true });
  writeFileSync(secretFile, "top-secret");
  writeFileSync(join(root, "renders", "intro.mp4"), Buffer.from([0x00, 0x00, 0x00, 0x18]));
  symlinkSync(secretFile, join(root, "escape-link.txt"));
  t.after(() => rmSync(outer, { recursive: true, force: true }));

  assert.throws(() => resolveSafeWorkspacePath(root, "../secret.txt"), /目录跳转/);
  assert.throws(() => resolveSafeWorkspacePath(root, "renders/../../secret.txt"), /目录跳转/);
  assert.throws(() => resolveSafeWorkspacePath(root, "/etc/passwd"), /相对路径/);
  assert.throws(() => resolveSafeWorkspacePath(root, "C:\\Windows\\win.ini"), /相对路径/);
  assert.throws(() => resolveSafeWorkspacePath(root, "escape-link.txt"), /外部/);

  const listing = listWorkspaceDirectory({
    scope: "agent",
    root: { rootKey: "agent", label: "工作区", path: root, kind: "agent", exists: true, entryCount: 1 },
    roots: [],
  });
  assert.deepEqual(listing.entries.map((e) => e.name), ["renders"]);

  const resolved = resolveSafeWorkspacePath(root, "renders/intro.mp4");
  assert.equal(resolved.relativePath, "renders/intro.mp4");
});

test("workspace-files filters hidden entries, sorts dirs then newest files, and reads slices", (t) => {
  const root = makeTempDir("keyline-ws-sort-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(root, "beta-dir"));
  mkdirSync(join(root, "alpha-dir"));
  mkdirSync(join(root, ".agents", "skills"), { recursive: true });
  mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(root, ".DS_Store"), "finder");
  writeFileSync(join(root, ".env"), "SECRET=1");
  writeFileSync(join(root, "old.txt"), "old-content");
  writeFileSync(join(root, "new.md"), "# Hello Keyline Workspace");

  const oldDate = new Date(Date.now() - 120_000);
  const newDate = new Date(Date.now() - 1_000);
  utimesSync(join(root, "old.txt"), oldDate, oldDate);
  utimesSync(join(root, "new.md"), newDate, newDate);

  const rootInfo = { rootKey: "agent", label: "工作区", path: root, kind: "agent", exists: true, entryCount: 4 };
  const visible = listWorkspaceDirectory({ scope: "agent", root: rootInfo, roots: [rootInfo] });
  assert.deepEqual(visible.entries.map((e) => e.name), ["alpha-dir", "beta-dir", "new.md", "old.txt"]);
  // .agents, node_modules, .env = 3 hidden entries (.DS_Store excluded from hidden count)
  assert.equal(visible.hiddenCount, 3);

  const withHidden = listWorkspaceDirectory({
    scope: "agent",
    root: rootInfo,
    roots: [rootInfo],
    showHidden: true,
  });
  assert.ok(withHidden.entries.some((e) => e.name === ".agents"));
  assert.ok(withHidden.entries.some((e) => e.name === "node_modules"));
  assert.ok(withHidden.entries.some((e) => e.name === ".env"));
  assert.ok(!withHidden.entries.some((e) => e.name === ".DS_Store"));

  const firstChunk = readWorkspaceFileSlice(root, "new.md", 0, 7);
  assert.equal(Buffer.from(firstChunk.base64, "base64").toString("utf8"), "# Hello");
  assert.equal(firstChunk.nextOffset, 7);
  const secondChunk = readWorkspaceFileSlice(root, "new.md", 7, 100);
  assert.equal(Buffer.from(secondChunk.base64, "base64").toString("utf8"), " Keyline Workspace");
  assert.equal(secondChunk.nextOffset, null);
});

test("AgentEngine RPC lists partner and matter workspaces including isolated run fallback", async (t) => {
  const dataDir = makeTempDir("keyline-ws-engine-");
  const store = new AgentStore(dataDir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.dispose?.();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const org = await engine.handle("organization_upsert", { name: "动效工作室" });
  const partner = await engine.handle("agent_upsert", {
    orgId: org.id,
    name: "动效导演",
    roleTitle: "视频动效与剪辑",
    systemPrompt: "制作片头视频",
  });
  const info = await engine.handle("agent_workspace_info", { id: partner.id });
  writeFileSync(join(info.workspaceDir, "storyboard.md"), "# 分镜稿\n5秒片头");

  const agentListing = await engine.handle("workspace_files_list", {
    scope: "agent",
    agentId: partner.id,
  });
  assert.equal(agentListing.rootKey, "agent");
  assert.ok(agentListing.entries.some((e) => e.name === "storyboard.md"));

  const readRes = await engine.handle("workspace_file_read", {
    scope: "agent",
    agentId: partner.id,
    relativePath: "storyboard.md",
  });
  assert.equal(Buffer.from(readRes.base64, "base64").toString("utf8"), "# 分镜稿\n5秒片头");

  const resolved = await engine.handle("workspace_file_resolve", {
    scope: "agent",
    agentId: partner.id,
    relativePath: "storyboard.md",
  });
  assert.equal(resolved.isDir, false);
  assert.equal(resolved.name, "storyboard.md");

  // Create a matter whose shared dir is empty, but whose isolated run workspace has an output file
  const channel = store.workspace.ensureAgentDirectChannel(partner);
  const task = store.createBackgroundTask({
    orgId: org.id,
    requestId: "req-ws-matter-1",
    title: "生成 5 秒竖屏片头",
    text: "输出 mp4 和工程文件",
    channelId: channel.id,
    assigneeAgentId: partner.id,
    ownerAgentId: partner.id,
    taskKind: "matter",
    matterPhase: "completed",
  });
  const runScratchDir = join(store.orgWorkspaceRoot(org.id), "scratch", "run-test-1");
  mkdirSync(runScratchDir, { recursive: true });
  writeFileSync(join(runScratchDir, "片头成片.mp4"), Buffer.from("fake-mp4-bytes"));
  const now = Date.now();
  store.db.prepare(`INSERT INTO runs
    (id, request_id, user_id, assistant_id, status, created_at, updated_at, background_task_id, channel_id, agent_id, workspace_path)
    VALUES (?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?)`).run(
    "run-test-1",
    "req-run-1",
    "u-1",
    "a-1",
    now,
    now,
    task.id,
    channel.id,
    partner.id,
    runScratchDir,
  );

  const matterListing = await engine.handle("workspace_files_list", {
    scope: "matter",
    taskId: task.id,
  });
  // Because matter_shared is empty while run:run-test-1 has files, auto-selects run:run-test-1
  assert.equal(matterListing.rootKey, "run:run-test-1");
  assert.ok(matterListing.entries.some((e) => e.name === "片头成片.mp4"));
  assert.ok(matterListing.roots.some((r) => r.rootKey === "matter_shared"));
  assert.ok(matterListing.roots.some((r) => r.rootKey === "owner_agent"));

  // Explicit invalid rootKey must be rejected
  assert.throws(() => engine.handle("workspace_files_list", {
    scope: "matter",
    taskId: task.id,
    rootKey: "nonexistent",
  }), /未找到指定的工作区根目录/);
});
