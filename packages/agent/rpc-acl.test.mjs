import assert from "node:assert/strict";
import test from "node:test";
import {
  assertCallerRoleAllowedForWorkspaceRpc,
  isCallerRoleAllowedForWorkspaceRpc,
  isValidWorkspaceRpcMethodName,
  normalizeCallerRole,
} from "./rpc-acl.ts";

test("rpc-acl validates method syntax and blocks internal-only daemon methods from webviews", () => {
  assert.equal(isValidWorkspaceRpcMethodName("channel_workspace_bundle"), true);
  assert.equal(isValidWorkspaceRpcMethodName("future_business_rpc_v2"), true);
  assert.equal(isValidWorkspaceRpcMethodName(""), false);
  assert.equal(isValidWorkspaceRpcMethodName("BadCase"), false);
  assert.equal(isValidWorkspaceRpcMethodName("has-dash"), false);
  assert.equal(isValidWorkspaceRpcMethodName("a".repeat(120)), false);

  for (const internal of [
    "daemon_shutdown",
    "daemon_ping",
    "background_tick",
    "browser_native_event",
    "tool_source_from_picker",
    "request_lookup",
    "artifact_path",
  ]) {
    assert.equal(isValidWorkspaceRpcMethodName(internal), false, `${internal} must be blocked from webviews`);
    assert.equal(isCallerRoleAllowedForWorkspaceRpc("workspace", internal), false);
    assert.equal(isCallerRoleAllowedForWorkspaceRpc("host", internal), true);
  }
});

test("rpc-acl preserves exact window-level least privilege for context, pinned-tool, settings, and workspace", () => {
  assert.equal(isCallerRoleAllowedForWorkspaceRpc("context", "quick_action_routing_get"), true);
  assert.equal(isCallerRoleAllowedForWorkspaceRpc("context", "work_history_read"), true);
  assert.equal(isCallerRoleAllowedForWorkspaceRpc("context", "projects_list"), false);
  assert.equal(isCallerRoleAllowedForWorkspaceRpc("context", "work_history_save"), false);
  assert.equal(isCallerRoleAllowedForWorkspaceRpc("context", "artifact_read"), false);

  assert.equal(isCallerRoleAllowedForWorkspaceRpc("pinned-tool", "tool_a2ui_action"), true);
  assert.equal(isCallerRoleAllowedForWorkspaceRpc("pinned-tool", "share_view_publish"), true);
  assert.equal(isCallerRoleAllowedForWorkspaceRpc("pinned-tool", "projects_list"), false);
  assert.equal(isCallerRoleAllowedForWorkspaceRpc("pinned-tool", "runtime_provider_upsert"), false);

  assert.equal(isCallerRoleAllowedForWorkspaceRpc("settings", "proactive_settings"), true);
  assert.equal(isCallerRoleAllowedForWorkspaceRpc("settings", "proactive_draft_save"), false);
  assert.equal(isCallerRoleAllowedForWorkspaceRpc("settings", "ota_status_get"), true);
  assert.equal(isCallerRoleAllowedForWorkspaceRpc("launcher", "ota_apply_now"), false);
  assert.equal(isCallerRoleAllowedForWorkspaceRpc("workspace", "ota_apply_now"), true);

  for (const workspaceOnly of [
    "cloud_remote_workspace",
    "cloud_remote_watch",
    "workbench_reference_create",
    "signal_flow_delivery_save",
    "signal_flow_delivery_confirm_approval",
    "proactive_tool",
    "proactive_revision",
    "schedule_revision",
    "trigger_revision",
  ]) {
    assert.equal(isCallerRoleAllowedForWorkspaceRpc("workspace", workspaceOnly), true);
    for (const surface of ["launcher", "settings", "context", "pinned-tool", "screenshot", "pet", "island"]) {
      assert.equal(isCallerRoleAllowedForWorkspaceRpc(surface, workspaceOnly), false, `${surface} must not call ${workspaceOnly}`);
    }
  }

  for (const method of ["channel_workspace_bundle", "runtime_quota_status", "plugin_island_snapshot", "approval_resolve"]) {
    assert.equal(isCallerRoleAllowedForWorkspaceRpc("island", method), true);
  }
  assert.equal(isCallerRoleAllowedForWorkspaceRpc("unknown", "channel_workspace_bundle"), false);
  assert.equal(normalizeCallerRole("bogus"), "unknown");

  assert.throws(
    () => assertCallerRoleAllowedForWorkspaceRpc({ callerRole: "context" }, "projects_list"),
    /当前窗口无权调用工作台接口/,
  );
  assert.doesNotThrow(
    () => assertCallerRoleAllowedForWorkspaceRpc({ callerRole: "workspace" }, "brand_new_hot_updated_rpc"),
  );
});
