export type HostCallerRole =
  | "host"
  | "workspace"
  | "launcher"
  | "settings"
  | "screenshot"
  | "pet"
  | "island"
  | "context"
  | "pinned-tool"
  | "unknown";

export interface RpcCallerMeta {
  callerRole?: HostCallerRole;
  callerWindow?: string;
}

export interface DaemonEventRoute {
  targets: readonly string[];
  visibleOnly?: boolean;
}

const VALID_METHOD_PATTERN = /^[a-z][a-z0-9_]{1,95}$/;

// Internal Rust-to-Daemon control/hook RPCs that WebView windows may never invoke directly.
export const INTERNAL_ONLY_RPC_METHODS = new Set<string>([
  "daemon_ping",
  "daemon_shutdown",
  "background_tick",
  "browser_native_event",
  "request_lookup",
  "background_request_lookup",
  "tool_source_from_picker",
  "artifact_path",
]);

// High-privilege workspace-only RPCs restricted to the main workspace surface
// (plus settings for proactive_settings and OTA management).
const WORKSPACE_ONLY_METHODS = new Set<string>([
  "cloud_remote_workspace",
  "cloud_remote_watch",
  "workbench_reference_create",
  "schedule_revision",
  "trigger_revision",
  "staged_update_register",
  "prepare_planned_restart",
]);

// Context panel least-privilege allowlist.
export const CONTEXT_WINDOW_ALLOWED_METHODS = new Set<string>([
  "channels_list",
  "agents_list",
  "organizations_list",
  "quick_actions_list",
  "quick_action_routing_get",
  "context_quick_run",
  "context_quick_record",
  "context_quick_abort",
  "matter_create",
  "work_history_search",
  "work_history_get",
  "work_history_document",
  "work_history_read",
  "tool_extract_table",
  "recommendation_catalog",
  "tools_list",
  "tool_run",
]);

// Pinned micro-tool window least-privilege allowlist.
export const PINNED_TOOL_WINDOW_ALLOWED_METHODS = new Set<string>([
  "tools_list",
  "tool_run",
  "work_history_scope",
  "work_history_search",
  "work_history_get",
  "work_history_read",
  "work_history_save",
  "tool_embed_get",
  "tool_extract_table",
  "tool_a2ui_init",
  "tool_a2ui_action",
  "tool_a2ui_close",
  "tool_record_human_run",
  "tool_set_launcher",
  "tool_export_package",
  "tool_data_info",
  "plugin_micro_tool_html",
  "plugin_rpc",
  "cloud_status_get",
  "cloud_transcribe_audio",
  "team_list",
  "share_view_preflight_tool",
  "share_view_publish",
  "share_view_list_mine",
  "share_view_update",
  "share_view_rotate_token",
  "share_view_delete",
]);

const FULL_SURFACE_ROLES = new Set<HostCallerRole>([
  "workspace",
  "launcher",
  "settings",
  "screenshot",
  "pet",
  "island",
]);

export function normalizeCallerRole(raw: unknown): HostCallerRole {
  if (typeof raw !== "string") return "unknown";
  switch (raw) {
    case "host":
    case "workspace":
    case "launcher":
    case "settings":
    case "screenshot":
    case "pet":
    case "island":
    case "context":
    case "pinned-tool":
      return raw;
    default:
      return "unknown";
  }
}

export function isValidWorkspaceRpcMethodName(method: string): boolean {
  return VALID_METHOD_PATTERN.test(method) && !INTERNAL_ONLY_RPC_METHODS.has(method);
}

export function isCallerRoleAllowedForWorkspaceRpc(role: HostCallerRole, method: string): boolean {
  if (role === "host") {
    return VALID_METHOD_PATTERN.test(method);
  }
  if (!isValidWorkspaceRpcMethodName(method)) {
    return false;
  }
  if (role === "unknown") {
    return false;
  }
  if (method.startsWith("signal_flow_delivery_") || WORKSPACE_ONLY_METHODS.has(method)) {
    return role === "workspace";
  }
  if (method.startsWith("proactive_")) {
    return role === "workspace" || (role === "settings" && method === "proactive_settings");
  }
  if (method.startsWith("ota_")) {
    return role === "workspace" || role === "settings";
  }
  if (role === "context") {
    return CONTEXT_WINDOW_ALLOWED_METHODS.has(method);
  }
  if (role === "pinned-tool") {
    return PINNED_TOOL_WINDOW_ALLOWED_METHODS.has(method);
  }
  return FULL_SURFACE_ROLES.has(role);
}

export function assertCallerRoleAllowedForWorkspaceRpc(
  meta: RpcCallerMeta | undefined,
  method: string,
): void {
  if (!meta?.callerRole) return;
  const role = normalizeCallerRole(meta.callerRole);
  if (!isCallerRoleAllowedForWorkspaceRpc(role, method)) {
    throw new Error("当前窗口无权调用工作台接口。");
  }
}
