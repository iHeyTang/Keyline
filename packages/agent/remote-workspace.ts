import { EXECUTION_SAFETY_MODES, validation } from "./engine-helpers.ts";
import { MAX_UPLOAD_BYTES, normalizeReasoningEffort, type ExecutionSafetyMode } from "./protocol.ts";
import { decodeUpload } from "./store.ts";

// This bridge is for the selected computer's workspace. Adding an engine or
// native command must never implicitly expose it to another device.
export const WORKSPACE_METHODS = new Set([
  "channel_workspace_bundle", "snapshot", "history_anchor", "run_trace", "run_logs", "tool_output",
  "send", "stop", "restart", "request_lookup", "topic_create", "channel_rewind_to_run",
  "organizations_list", "organization_set_active", "organization_upsert", "organization_delete",
  "agents_list", "agent_get", "agent_workspace_info", "agent_upsert", "agent_archive", "agents_reorder",
  "partner_identity_summary", "partner_identity_adopt",
  "partner_creation_start", "partner_creation_action", "agent_set_secretary", "agent_set_extensions",
  "channels_list", "channel_get", "channel_create", "channel_update", "channel_mark_viewed", "channel_members_set", "channel_sessions_list",
  "mailbox_list", "mailbox_mark_read", "activity_feed", "inbox_list", "inbox_dismiss",
  "projects_list", "project_upsert", "projects_reorder", "project_set_archived", "project_delete",
  "space_device_bindings_get", "space_device_binding_update",
  "project_bootstrap_task", "global_lobby_ensure", "project_pin_document", "project_wiki_tree", "project_wiki_read", "project_wiki_write",
  "project_wiki_mkdir", "project_wiki_rename", "project_wiki_delete", "project_wiki_promote_doc",
  "project_wiki_history", "project_wiki_diff", "project_wiki_rollback", "project_wiki_rollback_matter", "project_wiki_rollback_revisions",
  "project_wiki_audit", "project_wiki_garden", "project_wiki_resolve_proposal", "project_wiki_set_protection",
  "doc_get", "doc_list", "doc_upsert", "doc_revisions", "doc_set_status", "doc_delete",
  "matter_list", "matters_list", "matter_xray", "matter_usage", "matter_create", "matter_instruct", "matter_mark_viewed", "matter_rename",
  "matter_set_disposition", "matter_set_project", "matter_set_owner", "matter_set_safety_mode", "matter_set_reasoning_effort", "matter_set_runtime",
  "matter_ledger_patch", "matter_ledger_reconcile", "matter_stop_turn", "matter_retry_with_runtime", "matter_start_new_topic",
  "matter_independent_verify", "matter_review_action", "workspace_review_settings_get", "workspace_review_settings_set",
  "workspace_migrate_legacy_chats",
  "matter_prioritize_followup", "matter_cancel_followup", "matter_delete", "matter_distill_draft",
  "matter_workspace_diff", "matter_workspace_delivery_profile", "matter_workspace_undo_list",
  "subtask_add", "subtask_reassign", "subtask_skip", "all_tasks_list", "background_snapshot", "background_detail",
  "background_move", "background_stop", "background_retry", "background_request_lookup",
  "async_command_status", "async_command_cancel", "async_subagent_status", "async_subagent_cancel", "wakeup_watch_list", "wakeup_watch_check_now",
  "wakeup_watch_cancel", "wakeup_watch_trigger_now",
  "approval_get", "approvals_list", "approval_resolve", "cloud_approval_resolve",
  "workspace_fulltext_search", "workspace_files_list", "workspace_files_search", "workspace_file_read",
  "workbench_reference_create",
  "artifact_get", "artifact_read", "run_tool_image_read", "run_tool_image_resolve",
  "skills_list", "skill_set_project", "tools_list", "plugins_list", "runtime_providers_list", "runtime_models", "usage_summary",
  "marketplace_installed_list", "marketplace_check_updates",
  "memory_list", "memory_graph", "memory_graph_versions", "memory_update", "memory_delete", "memory_undo_learning_receipt",
  "quick_actions_list", "quick_action_routing_get", "quick_action_upsert", "quick_action_set_project", "quick_action_delete",
  "schedule_history", "schedule_run_now", "schedule_create", "schedule_update", "schedule_set_enabled", "schedule_delete",
  "staged_actions_list", "automation_tasks_list", "automation_delivery_get", "automation_draft_from_text", "automation_apply_draft",
]);

// Additional management RPCs explicitly permitted ONLY when targeting a headless
// workstation that has opted into remote administration (`remoteAdminEnabled`).
// Desktop workstations keep the stricter `WORKSPACE_METHODS` allowlist above.
export const HEADLESS_ADMIN_METHODS = new Set([
  "plugin_inspect", "plugin_import", "plugin_toggle", "plugin_uninstall", "plugin_rpc",
  "tool_run", "tool_inspect_import", "tool_import_package", "tool_import_ktool", "tool_delete", "tool_set_enabled",
  "tool_a2ui_init", "tool_a2ui_action", "tool_a2ui_close", "tool_embed_get", "tool_data_info",
  "skill_set_enabled", "skill_import", "skill_import_dir", "skill_remove", "skills_reload", "skills_discover_local",
  "skills_remote_browse", "skill_install_remote", "skills_check_updates", "skill_sync_upstream", "skills_sync_all_upstream",
  "skill_read_file", "skill_scaffold",
  "marketplace_inspect_template", "marketplace_install_remix",
  "runtime_provider_upsert", "runtime_provider_delete", "runtime_provider_test",
  "mcp_servers_list", "mcp_server_upsert", "mcp_server_delete", "mcp_server_test",
  "connectors_list", "connector_endpoint_upsert", "connector_endpoint_delete", "connector_endpoint_toggle",
  "workspace_fs_places", "workspace_file_write", "workspace_fs_create", "workspace_fs_rename",
  "audit_trail_list", "app_diagnostics_export",
]);

// Strictly isolated allowlist for same-space peer-to-peer collaborative execution.
// Physically separated from WORKSPACE_METHODS and HEADLESS_ADMIN_METHODS; every
// call MUST pass Ed25519 end-to-end verification, bound-space allowRemoteExec gate,
// realpath subtree confinement, local command inspection/approval, and redaction.
export const SPACE_PEER_EXEC_METHODS = new Set([
  "space_peer_list",
  "space_peer_exec",
  "space_peer_read",
  "space_peer_capture",
  "space_peer_job_status",
  "space_peer_job_cancel",
]);

// Preserve structured page cursors and explicit null/false values. Queued
// messages must never contain native handles, connection settings or credentials.
const approvalFields = ["approvalId", "id", "status", "chosenOptionId", "note", "overrideText", "rememberPreference", "preferenceText"];
const fields = new Map<string, string[]>([
  ["channel_workspace_bundle", ["orgId", "channelId", "includeArchived", "includeSnapshot", "conversationPage", "beforeRunId", "mobile", "mobileVersion"]],
  ["channel_mark_viewed", ["channelId", "upTo"]],
  ["workbench_reference_create", ["orgId", "scopeId", "kind", "label", "text"]],
  ["snapshot", ["orgId", "channelId", "conversationPage", "beforeRunId"]],
  ["partner_identity_summary", ["orgId"]],
  ["partner_identity_adopt", ["orgId", "canonicalId", "identityRevision", "name", "description", "systemPrompt",
    "avatar", "onlyIfUnbound", "expectedAgentId", "expectedCanonicalId", "expectedRevision"]],
  ["matter_xray", ["orgId", "taskId", "threadPage"]],
  ["global_lobby_ensure", ["orgId", "threadPage"]],
  ["matter_start_new_topic", ["taskId", "threadPage"]],
  ["matter_usage", ["taskId"]],
  ["run_trace", ["runId", "taskId", "channelId"]],
  ["send", ["requestId", "orgId", "channelId", "taskId", "agentId", "text", "replyTo", "topicAnchorId",
    "mentions", "runtimeProviderId", "runtimeModel", "executionSafetyMode", "reasoningEffort", "attachments"]],
  ["matter_create", ["requestId", "orgId", "channelId", "ownerAgentId", "projectId", "title", "autoTitle", "text",
    "replyFormat", "reviewerAgentId", "collaboratorIds", "bossSummary", "sourceRunId", "runtimeProviderId", "runtimeModel", "executionSafetyMode", "reasoningEffort", "attachments"]],
  ["matter_instruct", ["requestId", "orgId", "taskId", "threadPage", "instruction", "draftRevision", "deliveryMode", "assigneeAgentId",
    "workRelations", "runtimeProviderId", "runtimeModel", "executionSafetyMode", "reasoningEffort", "contextMode", "autoReturn", "attachments"]],
  ["matter_set_runtime", ["taskId", "runtimeProviderId", "runtimeModel", "reasoningEffort"]],
  ["matter_retry_with_runtime", ["taskId", "threadPage", "runtimeProviderId", "runtimeModel", "agentId", "instruction", "reasoningEffort"]],
  ["matter_independent_verify", ["taskId", "reviewerAgentId", "reviewerProviderId", "reasoningEffort", "readOnly", "focusPoints", "documentIds", "threadPage"]],
  ["matter_review_action", ["taskId", "reviewId", "action", "threadPage"]],
  ["workspace_review_settings_get", []],
  ["workspace_review_settings_set", ["reviewerAgentId", "reviewerProviderId", "reasoningEffort"]],
  ["workspace_migrate_legacy_chats", []],
  ["space_device_bindings_get", ["projectId"]],
  ["space_device_binding_update", ["projectId", "localCwd", "localWikiDir", "localReferencePaths"]],
  ["skill_set_project", ["id", "projectId"]],
  ["marketplace_installed_list", []],
  ["marketplace_check_updates", ["spaceId"]],
  ["memory_undo_learning_receipt", ["scope", "key", "receiptId", "previousValue"]],
  ["approval_resolve", approvalFields],
  ["cloud_approval_resolve", approvalFields],
]);

export function remoteWorkspaceArgs(
  method: string,
  raw: unknown,
  options?: { allowHeadlessAdmin?: boolean },
): Record<string, unknown> {
  const allowAdmin = options?.allowHeadlessAdmin === true;
  if (!WORKSPACE_METHODS.has(method) && !(allowAdmin && HEADLESS_ADMIN_METHODS.has(method))) {
    throw new Error("无法远程执行此操作。");
  }
  const args = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  if (
    !allowAdmin
    && (method === "workspace_files_list" || method === "workspace_files_search" || method === "workspace_file_read")
    && typeof args.scope === "string"
    && args.scope.trim() === "local"
  ) {
    throw new Error("浏览本机任意目录仅限在本机桌面端执行。");
  }
  const allowed = fields.get(method);
  if (!allowed) {
    const { targetDeviceId, sourceDeviceId, userId, serverUrl, connection, attachments, ...payload } = args;
    return payload;
  }
  const payload = Object.fromEntries(allowed.filter(key => Object.hasOwn(args, key)).map(key => [key, args[key]]));
  if (payload.executionSafetyMode != null && !EXECUTION_SAFETY_MODES.has(payload.executionSafetyMode as ExecutionSafetyMode)) {
    delete payload.executionSafetyMode;
  }
  if (payload.reasoningEffort != null) {
    const normalized = normalizeReasoningEffort(payload.reasoningEffort);
    if (normalized) payload.reasoningEffort = normalized;
    else delete payload.reasoningEffort;
  }
  return payload;
}

export async function remoteWorkspaceAttachments(
  raw: unknown,
  upload?: (file: { filename: string; mimeType: string; data: Buffer }) => Promise<{ stagedAttachmentId?: string }>,
) {
  if (!Array.isArray(raw) || raw.length > 6) throw new Error("请选择最多 6 个附件。");
  let remaining = MAX_UPLOAD_BYTES;
  const files = raw.map(item => {
    if (!item || typeof item !== "object") throw new Error("无效的远程附件。");
    if (item.artifactId) return { artifactId: validation(item.artifactId, "附件标识", 64) };
    // Neither a staged path nor a context ID from the controlling desktop
    // identifies a file on the selected computer.
    if (!item.base64) throw new Error("请重新选择要发送到远程电脑的文件。");
    const data = decodeUpload(item.base64, remaining);
    remaining -= data.length;
    return {
      filename: validation(item.name, "文件名", 640),
      mimeType: validation(item.mimeType || item.mime || "application/octet-stream", "文件类型", 128),
      data,
    };
  });
  const result = [];
  for (const file of files) {
    if (!file.data) {
      result.push({ artifactId: file.artifactId });
    } else if (!upload || file.data.length <= 64 * 1024) {
      result.push({ name: file.filename, mimeType: file.mimeType, base64: file.data.toString("base64") });
    } else {
      const { stagedAttachmentId } = await upload(file);
      if (!stagedAttachmentId) throw new Error("远程附件传输失败，请重试。");
      result.push({ name: file.filename, mimeType: file.mimeType, stagedAttachmentId });
    }
  }
  return result;
}

// Never forward native events or hydrate snapshots from a remote frame. A
// single invalidation lets the viewer request its own scoped conversation page.
export function remoteWorkspaceUpdate(frame: Record<string, unknown>) {
  if (frame.type === "workspace:updated") {
    return { event: "cloud-workspace-updated", payload: { changedTypes: ["live_state"] } };
  }
  if (frame.type === "rpc:chunk") {
    if (frame.kind !== "rpc:event" || frame.chunkIndex !== 0 ||
        (frame.event !== "agent-event" && frame.event !== "agent-delta")) return;
    return { event: "conversation-updated", payload: {} };
  }
  if (frame.type !== "rpc:event") return;
  const data = frame.payload && typeof frame.payload === "object" ? frame.payload as Record<string, unknown> : {};
  const { channelId, runId, assistantId, text } = data;
  if (frame.event === "agent-event" || frame.event === "conversation-updated") {
    return { event: "conversation-updated", payload: typeof channelId === "string" ? { channelId } : {} };
  }
  if (frame.event === "agent-delta" && typeof channelId === "string" && typeof runId === "string"
      && typeof assistantId === "string" && typeof text === "string" && Buffer.byteLength(text) <= 96_000) {
    return { event: "agent-delta", payload: { channelId, runId, assistantId, text } };
  }
  if (frame.event === "learning-receipt" && typeof data.scope === "string" && typeof data.key === "string") {
    const receipt: Record<string, unknown> = {
      ...(typeof data.id === "string" ? { id: data.id } : {}),
      scope: data.scope,
      ...(typeof data.scopeLabel === "string" ? { scopeLabel: data.scopeLabel } : {}),
      key: data.key,
      ...(typeof data.summary === "string" ? { summary: data.summary } : {}),
      ...(typeof data.agentId === "string" || data.agentId === null ? { agentId: data.agentId } : {}),
      ...(typeof data.projectId === "string" || data.projectId === null ? { projectId: data.projectId } : {}),
      ...(typeof data.rootTaskId === "string" || data.rootTaskId === null ? { rootTaskId: data.rootTaskId } : {}),
      ...(typeof data.createdAt === "number" ? { createdAt: data.createdAt } : {}),
      ...(typeof data.previousValue === "string" || data.previousValue === null ? { previousValue: data.previousValue } : {}),
      ...(typeof data.undone === "boolean" ? { undone: data.undone } : {}),
    };
    return { event: "learning-receipt", payload: receipt };
  }
}
