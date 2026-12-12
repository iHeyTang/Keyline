import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AgentEngine } from "./engine.ts";
import { buildCjkBigrams, buildFtsMatchQuery } from "./fts-search.ts";
import { AgentStore } from "./store.ts";

describe("project context container & SQLite FTS5 hybrid search", () => {
  it("persists project instructions, referencePaths, and pinnedDocIds and exposes pin RPC", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keyline-proj-ctx-"));
    const store = new AgentStore(dir);
    const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
    try {
      const org = store.workspace.upsertOrganization({ name: "研发中心", activate: true });
      const proj = store.workspace.upsertProject({
        orgId: org.id,
        name: "Keyline 核心",
        description: "桌面异步工作台",
        instructions: "所有改动必须从 dev 创建独立 worktree 并执行构建测试。",
        referencePaths: ["/tmp/docs/architecture.md", "/tmp/specs"],
      });

      assert.equal(proj.instructions, "所有改动必须从 dev 创建独立 worktree 并执行构建测试。");
      assert.deepEqual(proj.referencePaths, ["/tmp/docs/architecture.md", "/tmp/specs"]);

      const doc = store.workspace.upsertDocument({
        orgId: org.id,
        docKey: "arch-spec",
        title: "架构设计规范",
        kind: "spec",
        content: "# 架构规范\n禁止在主线程同步阻塞 SQLite 查询。",
        authorType: "user",
      });

      const pinned = await engine.handle("project_pin_document", {
        projectId: proj.id,
        documentId: doc.id,
        pin: true,
      });
      assert.deepEqual(pinned.pinnedDocIds, [doc.id]);

      const unpinned = await engine.handle("project_pin_document", {
        projectId: proj.id,
        documentId: doc.id,
        pin: false,
      });
      assert.equal(unpinned.pinnedDocIds, undefined);
    } finally {
      await engine.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("indexes and retrieves Chinese and English messages, documents, tasks, and memories via FTS5 hybrid search", () => {
    assert.match(buildCjkBigrams("鉴权模块重构方案"), /鉴权/);
    assert.match(buildFtsMatchQuery("OAuth 鉴权"), /"oauth"\*/);

    const dir = mkdtempSync(join(tmpdir(), "keyline-fts5-"));
    const store = new AgentStore(dir);
    try {
      assert.equal(store.fts.isAvailable(), true, "SQLite FTS5 should be available in Node runtime");
      const org = store.workspace.upsertOrganization({ name: "测试空间", activate: true });
      const agent = store.workspace.upsertAgent({ orgId: org.id, name: "老码" });
      const ch = store.workspace.createChannel({ orgId: org.id, kind: "direct", title: "老码直聊", primaryAgentId: agent.id });

      const task = store.createBackgroundTask({
        orgId: org.id,
        requestId: "req-fts-1",
        title: "排查飞书长连接断线重连问题",
        text: "升级 PBBP2 心跳检测并验证自动重连稳定性",
        channelId: ch.id,
        assigneeAgentId: agent.id,
        ownerAgentId: agent.id,
        taskKind: "matter",
      });
      store.fts.upsert({
        kind: "task",
        entityId: task.id,
        orgId: org.id,
        title: task.title,
        body: task.text,
        updatedAt: Date.now(),
      });

      const doc = store.workspace.upsertDocument({
        orgId: org.id,
        rootTaskId: task.id,
        docKey: "pbbp2-note",
        title: "飞书长连接排障记录",
        kind: "doc",
        content: "发现 WebSocket 心跳超时 45 秒后触发重连退避算法。",
        authorType: "agent",
      });
      store.fts.upsert({
        kind: "document",
        entityId: doc.id,
        orgId: org.id,
        title: `${doc.title} ${doc.docKey}`,
        body: doc.content,
        updatedAt: doc.updatedAt,
      });

      const zhRes = store.workspaceFulltextSearch("长连接重连", org.id, 8);
      assert.ok(zhRes.tasks.some((t) => t.taskId === task.id), "Expected Chinese task hit via FTS5");
      assert.ok(zhRes.documents.some((d) => d.documentId === doc.id), "Expected Chinese document hit via FTS5");

      const enRes = store.workspaceFulltextSearch("PBBP2", org.id, 8);
      assert.ok(enRes.tasks.some((t) => t.taskId === task.id), "Expected English prefix hit via FTS5");
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
