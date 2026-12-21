// Match the device-scoped offline reads and queued actions supported by Cloud.
export const OFFLINE_WORKSPACE_METHODS = new Set([
  "channel_workspace_bundle", "snapshot", "matter_xray", "run_trace", "doc_get", "doc_list", "approvals_list",
  "organizations_list", "agents_list", "channels_list", "matters_list", "projects_list", "background_snapshot",
  "matter_create", "send", "matter_instruct",
]);

export function pickBrowserFiles(limit: number): Promise<Array<{
  id: string;
  name: string;
  type: string;
  size: number;
  file: File;
}>> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = limit > 1;
    input.style.display = "none";
    let settled = false;
    const finish = (files: FileList | null) => {
      if (settled) return;
      settled = true;
      input.remove();
      if (!files || files.length === 0) {
        resolve([]);
        return;
      }
      const selected = Array.from(files).slice(0, Math.max(1, limit));
      resolve(
        selected.map((file) => ({
          id: `web_file_${crypto.randomUUID()}`,
          name: file.name || "attachment",
          type: file.type || "application/octet-stream",
          size: file.size,
          file,
        })),
      );
    };
    input.addEventListener("change", () => finish(input.files), { once: true });
    input.addEventListener("cancel", () => finish(null), { once: true });
    document.body.appendChild(input);
    input.click();
  });
}

export async function downloadArtifactInBrowser(
  artifactId: string,
  rpc: <T>(method: string, args: Record<string, unknown>) => Promise<T>,
): Promise<void> {
  const meta = await rpc<{
    id: string;
    name: string;
    mimeType?: string;
  }>("artifact_get", { id: artifactId });
  const chunks: Uint8Array[] = [];
  let offset = 0;
  for (let i = 0; i < 64; i += 1) {
    const slice = await rpc<{
      base64: string;
      nextOffset: number | null;
    }>("artifact_read", { id: artifactId, offset, length: 512 * 1024 });
    if (slice?.base64) {
      const bin = atob(slice.base64);
      const bytes = new Uint8Array(bin.length);
      for (let j = 0; j < bin.length; j += 1) bytes[j] = bin.charCodeAt(j);
      chunks.push(bytes);
    }
    if (!slice || slice.nextOffset === null || slice.nextOffset <= offset) break;
    offset = slice.nextOffset;
  }
  const blob = new Blob(chunks as BlobPart[], { type: meta?.mimeType || "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = meta?.name || `artifact-${artifactId}`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 5_000);
}

export const DIRECT_WORKSPACE_COMMAND_MAP: Record<string, string> = {
  agent_snapshot: "snapshot",
  agent_history_anchor: "history_anchor",
  agent_restart: "restart",
  agent_tool_output: "tool_output",
  agent_stop: "stop",
  agent_task_list: "background_snapshot",
  agent_task_detail: "background_detail",
  agent_task_create_topic: "topic_create",
  agent_task_move: "background_move",
  agent_task_stop: "background_stop",
  agent_task_retry: "background_retry",
  agent_schedule_create: "schedule_create",
  agent_schedule_update: "schedule_update",
  agent_schedule_set_enabled: "schedule_set_enabled",
  agent_schedule_delete: "schedule_delete",
  agent_skills_list: "skills_list",
  agent_skill_set_enabled: "skill_set_enabled",
  agent_skill_import: "skill_import",
  agent_skill_remove: "skill_remove",
  agent_skill_import_dir: "skill_import_dir",
  agent_skills_discover_local: "skills_discover_local",
  agent_skills_reload: "skills_reload",
  agent_skills_remote_browse: "skills_remote_browse",
  agent_skill_install_remote: "skill_install_remote",
  agent_skills_check_updates: "skills_check_updates",
  agent_skill_sync_upstream: "skill_sync_upstream",
  agent_skills_sync_all_upstream: "skills_sync_all_upstream",
  agent_skill_read_file: "skill_read_file",
  agent_skill_scaffold: "skill_scaffold",
  agent_memory_list: "memory_list",
  agent_memory_graph: "memory_graph",
  agent_memory_graph_versions: "memory_graph_versions",
  agent_memory_update: "memory_update",
  agent_memory_delete: "memory_delete",
  agent_artifact_get: "artifact_get",
  agent_artifact_read: "artifact_read",
};
