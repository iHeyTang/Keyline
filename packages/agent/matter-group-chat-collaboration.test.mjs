import assert from "node:assert/strict";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { classifyAcpPermissionRequest } from "./runtime-adapter.ts";
import { classifyRuntimePermissionAction } from "./runtime-permissions.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

test("retired multi-partner group-chat collaboration: v32 enforces single partner per workspace", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-group-collab-retired-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());
  engine.tickBackground = () => {};

  const org = engine.handle("organization_upsert", { name: "Superun" });
  const partner = engine.handle("agent_upsert", { orgId: org.id, name: "唯一总伙伴" });
  assert.throws(
    () => engine.handle("agent_upsert", { orgId: org.id, name: "飞书事务助理" }),
    /唯一一位总伙伴/,
  );

  const matter = engine.handle("matter_create", {
    orgId: org.id,
    title: "清理旧待办台账残留",
    text: "排查并清理待办台账残留记忆",
  });
  assert.equal(matter.task.assigneeAgentId, partner.id);
});

test("Keyline native collaboration and review MCP tools are auto-allowed without spurious permission prompts", () => {
  for (const tool of [
    "mcp__keyline__independent_verify",
    "mcp__keyline__team_plan_subtasks",
    "mcp__keyline__team_handoff",
    "mcp__keyline__team_send_mail",
    "mcp__keyline__team_submit_review",
    "mcp__keyline__matter_doc_read",
    "mcp__keyline__matter_doc_list",
  ]) {
    assert.equal(classifyAcpPermissionRequest(tool, {}, "workspace_write").decision, "allow", `${tool} should auto-allow in ACP`);
    assert.equal(classifyRuntimePermissionAction(tool, "execute", {}, "workspace_write").decision, "allow", `${tool} should auto-allow in runtime`);
  }
  assert.equal(classifyAcpPermissionRequest("mcp__keyline__independent_verify", {}, "readonly").decision, "allow");
  assert.equal(classifyAcpPermissionRequest("mcp__keyline__matter_doc_write", {}, "workspace_write").decision, "allow");
  assert.equal(classifyAcpPermissionRequest("mcp__keyline__matter_doc_write", {}, "readonly").decision, "reject");
});
