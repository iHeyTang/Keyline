import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentStore } from "./store.ts";

test("AgentStore persists and hydrates structured externalOrigin on user messages", () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-ext-origin-"));
  try {
    const store = new AgentStore(dir);
    const org = store.workspace.upsertOrganization({ name: "测试组织", mission: "测试" });
    const agent = store.workspace.upsertAgent({ orgId: org.id, name: "飞书助理", description: "测试" });
    const ch = store.workspace.createChannel({
      id: "ext:feishu:group-1",
      orgId: org.id,
      kind: "direct",
      title: "[飞书] 产品研发群",
      primaryAgentId: agent.id,
    });

    const submission = store.begin({
      requestId: "ext:test:1",
      text: "帮我整理今天群里的待办",
      channelId: ch.id,
      agentId: agent.id,
      externalOrigin: {
        platform: "feishu",
        platformLabel: "飞书",
        sourceKind: "group",
        chatTitle: "产品研发群",
        senderName: "张明",
        senderId: "ou_12345",
        isOwner: false,
      },
      connection: {
        provider: "openai",
        model: "external-runtime",
        baseUrl: "",
        apiKey: null,
      },
    }, "帮我整理今天群里的待办");

    const snap = store.snapshot(undefined, ch.id);
    const saved = snap.messages.find((m) => m.id === submission.userId);
    assert.ok(saved);
    assert.equal(saved.text, "帮我整理今天群里的待办");
    assert.deepEqual(saved.externalOrigin, {
      platform: "feishu",
      platformLabel: "飞书",
      sourceKind: "group",
      chatTitle: "产品研发群",
      senderName: "张明",
      senderId: "ou_12345",
      isOwner: false,
    });
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
