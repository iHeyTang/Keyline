import { normalizeTeamCode, teamFilesRpc } from "../../packages/agent/team-relay.ts";
import { cloudBridge } from "./cloud-bridge.ts";
import {
  applyLocaleSnapshot,
  detectBrowserSystemLocale,
  getLocaleSnapshot,
  normalizeLocalePreference,
  tr,
} from "../shared/i18n.ts";

export function isTauri(): boolean {
  return false;
}

function base64ToBlob(base64: string, mimeType: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType || "application/octet-stream" });
}

async function prepareWebAttachments(rawAttachments: unknown): Promise<unknown> {
  if (!Array.isArray(rawAttachments) || rawAttachments.length === 0) return rawAttachments;
  const out: Array<Record<string, unknown>> = [];
  for (const item of rawAttachments.slice(0, 6)) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.artifactId === "string") {
      out.push({ artifactId: rec.artifactId });
      continue;
    }
    if (typeof rec.base64 === "string" && rec.base64.length > 0) {
      const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : "attachment";
      const mimeType = typeof rec.mime === "string" && rec.mime.trim()
        ? rec.mime.trim()
        : typeof rec.mimeType === "string" && rec.mimeType.trim()
          ? rec.mimeType.trim()
          : "application/octet-stream";
      if (rec.base64.length > 88_000) {
        const blob = base64ToBlob(rec.base64, mimeType);
        const uploaded = await cloudBridge.uploadRelayAttachment(blob, name, mimeType);
        out.push({
          cloudAttachmentId: uploaded.attachmentId,
          name: uploaded.filename,
          mimeType: uploaded.mimeType,
        });
      } else {
        out.push({ name, mimeType, base64: rec.base64 });
      }
      continue;
    }
    out.push(rec);
  }
  return out;
}

async function copyTextInBrowser(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // fallback below
    }
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.left = "-9999px";
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand("copy");
  } finally {
    document.body.removeChild(ta);
  }
}

function openWebLink(url: string): void {
  const trimmed = (url || "").trim();
  if (!trimmed) return;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(tr("链接地址无效。", "Invalid link URL."));
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:" && parsed.protocol !== "mailto:") {
    throw new Error(tr("网页端仅支持打开 http/https/mailto 链接。", "The web app only supports opening http, https, or mailto links."));
  }
  window.open(parsed.toString(), "_blank", "noopener,noreferrer");
}

function pickBrowserFiles(limit: number): Promise<Array<{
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

async function downloadArtifactInBrowser(artifactId: string): Promise<void> {
  const meta = await cloudBridge.invokeCloudWorkspaceRpc<{
    id: string;
    name: string;
    mimeType?: string;
  }>("artifact_get", { id: artifactId });
  const chunks: Uint8Array[] = [];
  let offset = 0;
  for (let i = 0; i < 64; i += 1) {
    const slice = await cloudBridge.invokeCloudWorkspaceRpc<{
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

const DIRECT_WORKSPACE_COMMAND_MAP: Record<string, string> = {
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

function getDesktopOnlyError(): string {
  return tr(
    "该操作依赖本机桌面环境，请在电脑上的 Keyline 桌面客户端执行。",
    "This action requires the local desktop environment. Please perform it in the Keyline desktop app.",
  );
}

export async function invoke<T = unknown>(
  cmd: string,
  args?: Record<string, unknown>,
): Promise<T> {
  const payload = args && typeof args === "object" ? args : {};

  if (cmd === "locale_settings") {
    return getLocaleSnapshot() as T;
  }

  if (cmd === "set_locale_preference") {
    const preference = normalizeLocalePreference(payload.preference);
    const systemLocale = detectBrowserSystemLocale();
    const next = applyLocaleSnapshot({
      preference,
      systemLocale,
      resolved: preference === "system" ? systemLocale : preference,
    });
    cloudBridge.emitEvent("locale-changed", next);
    return next as T;
  }

  if (cmd === "platform_capabilities") {
    return {
      platform: "web",
      embeddedBrowser: false,
      screenshotOverlay: false,
      voiceDictation: false,
      replaceSelection: false,
      nativeNotifications: typeof Notification !== "undefined" && Notification.permission === "granted",
      isDev: false,
      yieldingToRelease: false,
    } as T;
  }

  if (cmd === "agent_workspace_rpc") {
    const method = typeof payload.method === "string" ? payload.method : "";
    const rpcArgs = payload.args && typeof payload.args === "object"
      ? { ...(payload.args as Record<string, unknown>) }
      : {};

    if (method === "host_locale_set") {
      return { ok: true, locale: typeof rpcArgs.locale === "string" ? rpcArgs.locale : "zh-CN" } as T;
    }

    // Handle web account/device controls natively inside the browser session
    if (method === "cloud_status_get") {
      return cloudBridge.buildCloudStatusSnapshot() as T;
    }
    if (method === "cloud_entitlements_get") {
      return await cloudBridge.getEntitlements() as T;
    }
    if (method === "cloud_trial_claim") {
      return await cloudBridge.claimCloudTrial({
        userId: String(rpcArgs.userId ?? ""),
        serverUrl: String(rpcArgs.serverUrl ?? ""),
      }) as T;
    }
    if (method === "cloud_devices_refresh") {
      const status = await cloudBridge.refreshDevices();
      return { ok: true, status } as T;
    }
    if (method === "cloud_auth_logout") {
      await cloudBridge.logout();
      return cloudBridge.buildCloudStatusSnapshot() as T;
    }
    if (method === "cloud_device_remark") {
      if (typeof rpcArgs.deviceId !== "string" || typeof rpcArgs.remark !== "string") {
        throw new Error(tr("设备备注参数无效。", "Invalid device label."));
      }
      await cloudBridge.setDeviceRemark(rpcArgs.deviceId, rpcArgs.remark);
      return { ok: true, status: cloudBridge.buildCloudStatusSnapshot() } as T;
    }
    if (method === "cloud_device_kick") {
      const deviceId = typeof rpcArgs.deviceId === "string" ? rpcArgs.deviceId : "";
      if (deviceId) await cloudBridge.kickDevice(deviceId);
      return { ok: true, status: cloudBridge.buildCloudStatusSnapshot() } as T;
    }
    // Direct browser-to-cloud Space & Space Hub calls (work even when desktops are offline)
    if (method === "team_list") return cloudBridge.authedJson<T>("/v1/spaces");
    if (method === "team_create") return cloudBridge.authedJson<T>("/v1/spaces", {
      method: "POST", body: JSON.stringify({name: rpcArgs.name}),
    });
    if (method === "team_join" || method === "space_invite_preview") {
      const code = normalizeTeamCode(String(rpcArgs.code ?? ""));
      if (!code) throw new Error(tr("请检查团队邀请链接或邀请码。", "Check the team invitation link or code."));
      if (method === "team_join") {
        return cloudBridge.authedJson<T>(`/v1/spaces/invites/${code}/accept`, { method: "POST", body: "{}" });
      }
      const res = await fetch(`/v1/spaces/invites/${code}/preview`);
      return (await res.json()) as T;
    }
    if (method === "team_files" || method.startsWith("team_file_") ||
        method.startsWith("personal_file") || method.startsWith("personal_resource")) {
      const { session, meta } = cloudBridge.getSnapshot();
      const capability = method === "team_files" || method === "team_file_download" ? "team_relay.v1" : "personal_sharing.v1";
      if (!meta?.capabilities?.includes(capability)) {
        if (method === "personal_resources") return { unsupported: true, items: [] } as T;
        throw new Error(tr("请先升级云端服务后再分享。", "Update the cloud service before sharing."));
      }
      return await teamFilesRpc(method, rpcArgs, (path, init) => {
        if (!session || session.user.id !== cloudBridge.getSnapshot().session?.user.id) {
          throw new Error(tr("请重新登录。", "Sign in again."));
        }
        return cloudBridge.authedJson(path, {method: init?.method, body: JSON.stringify(init?.body)});
      }, () => {
        if (!(rpcArgs.file instanceof Blob)) throw new Error(tr("请选择文件。", "Choose a file."));
        return rpcArgs.file;
      }) as T;
    }
    if (typeof rpcArgs.spaceId === "string") {
      const teamUrl = "/v1/spaces/" + encodeURIComponent(rpcArgs.spaceId);
      if (method === "space_leave") return cloudBridge.authedJson<T>(teamUrl + "/leave", {method:"POST",body:"{}"});
      if (method === "space_invite_create") {
        const data = await cloudBridge.authedJson<{invite: unknown}>(teamUrl + "/invites", {
          method:"POST", body: JSON.stringify({role:rpcArgs.role ?? "member"}),
        });
        return {...data, spaceId:rpcArgs.spaceId} as T;
      }
    }
    if (method === "space_detail_get" && typeof rpcArgs.spaceId === "string") {
      return cloudBridge.authedJson<T>(`/v1/spaces/${encodeURIComponent(rpcArgs.spaceId)}`);
    }
    if (method === "space_members_list" && typeof rpcArgs.spaceId === "string") {
      return cloudBridge.authedJson<T>(`/v1/spaces/${encodeURIComponent(rpcArgs.spaceId)}/members`);
    }
    if (method === "space_invites_list" && typeof rpcArgs.spaceId === "string") {
      return cloudBridge.authedJson<T>(`/v1/spaces/${encodeURIComponent(rpcArgs.spaceId)}/invites`);
    }
    if (method === "space_invite_revoke" && typeof rpcArgs.spaceId === "string" && typeof rpcArgs.inviteId === "string") {
      return cloudBridge.authedJson<T>(
        `/v1/spaces/${encodeURIComponent(rpcArgs.spaceId)}/invites/${encodeURIComponent(rpcArgs.inviteId)}`,
        { method: "DELETE" },
      );
    }
    if (method === "space_member_update_role" && typeof rpcArgs.spaceId === "string" && typeof rpcArgs.userId === "string") {
      return cloudBridge.authedJson<T>(
        `/v1/spaces/${encodeURIComponent(rpcArgs.spaceId)}/members/${encodeURIComponent(rpcArgs.userId)}`,
        { method: "PATCH", body: JSON.stringify({ role: rpcArgs.role }) },
      );
    }
    if (method === "space_member_remove" && typeof rpcArgs.spaceId === "string" && typeof rpcArgs.userId === "string") {
      return cloudBridge.authedJson<T>(
        `/v1/spaces/${encodeURIComponent(rpcArgs.spaceId)}/members/${encodeURIComponent(rpcArgs.userId)}`,
        { method: "DELETE" },
      );
    }
    if (method === "marketplace_catalog_list" && typeof rpcArgs.spaceId === "string" && rpcArgs.spaceId.trim()) {
      const qs = new URLSearchParams();
      if (typeof rpcArgs.q === "string" && rpcArgs.q.trim()) qs.set("q", rpcArgs.q.trim());
      if (typeof rpcArgs.kind === "string" && rpcArgs.kind !== "all") qs.set("kind", rpcArgs.kind);
      if (typeof rpcArgs.category === "string" && rpcArgs.category !== "all") qs.set("category", rpcArgs.category);
      if (typeof rpcArgs.sort === "string") qs.set("sort", rpcArgs.sort);
      if (typeof rpcArgs.limit === "number") qs.set("limit", String(rpcArgs.limit));
      const res = await cloudBridge.authedJson<{ ok: boolean; items: Array<Record<string, unknown>>; total: number }>(
        `/v1/spaces/${encodeURIComponent(rpcArgs.spaceId.trim())}/templates?${qs.toString()}`,
      );
      return {
        items: (res.items ?? []).map((item) => ({ ...item, source: "cloud" })),
        total: res.total ?? 0,
        cloudReachable: true,
        serverUrl: window.location.origin,
      } as T;
    }
    if (method === "cloud_approval_resolve" || method === "approval_resolve") {
      const approvalId = typeof rpcArgs.approvalId === "string" && rpcArgs.approvalId.trim()
        ? rpcArgs.approvalId.trim()
        : (typeof rpcArgs.id === "string" ? rpcArgs.id.trim() : "");
      const nextArgs = approvalId ? { ...rpcArgs, approvalId } : rpcArgs;
      const result = await cloudBridge.invokeCloudWorkspaceRpc<Record<string, unknown>>(method, nextArgs);
      if (approvalId) {
        cloudBridge.markApprovalResolved(approvalId);
      }
      if (method === "cloud_approval_resolve") {
        return {
          ...(result && typeof result === "object" ? result : {}),
          sent: true,
          status: cloudBridge.buildCloudStatusSnapshot(),
        } as T;
      }
      return result as T;
    }

    if ((method === "matter_create" || method === "matter_instruct") && rpcArgs.attachments) {
      const assertCurrent = cloudBridge.captureWorkstation();
      rpcArgs.attachments = await prepareWebAttachments(rpcArgs.attachments);
      assertCurrent();
    }
    return cloudBridge.invokeCloudWorkspaceRpc<T>(method, rpcArgs);
  }

  if (cmd === "agent_send") {
    const req = payload.request && typeof payload.request === "object"
      ? { ...(payload.request as Record<string, unknown>) }
      : { ...payload };
    if (req.attachments) {
      const assertCurrent = cloudBridge.captureWorkstation();
      req.attachments = await prepareWebAttachments(req.attachments);
      assertCurrent();
    }
    return cloudBridge.invokeCloudWorkspaceRpc<T>("send", req);
  }

  if (cmd === "agent_task_submit") {
    const req = payload.request && typeof payload.request === "object"
      ? { ...(payload.request as Record<string, unknown>) }
      : { ...payload };
    const message = req.message && typeof req.message === "object"
      ? (req.message as Record<string, unknown>)
      : req;
    const assertCurrent = cloudBridge.captureWorkstation();
    const attachments = message.attachments ? await prepareWebAttachments(message.attachments) : [];
    assertCurrent();
    return cloudBridge.invokeCloudWorkspaceRpc<T>("matter_create", {
      requestId: message.requestId || crypto.randomUUID(),
      text: message.text || "",
      attachments,
      ...(req.title ? { title: req.title } : {}),
      ...(message.channelId ? { channelId: message.channelId } : {}),
      ...(req.assigneeAgentId || message.agentId ? { ownerAgentId: req.assigneeAgentId || message.agentId } : {}),
    });
  }

  const mappedMethod = DIRECT_WORKSPACE_COMMAND_MAP[cmd];
  if (mappedMethod) {
    return cloudBridge.invokeCloudWorkspaceRpc<T>(mappedMethod, payload);
  }

  if (cmd === "copy_text") {
    await copyTextInBrowser(typeof payload.text === "string" ? payload.text : "");
    return undefined as T;
  }

  if (cmd === "agent_open_link" || cmd === "agent_runtime_open_url") {
    openWebLink(typeof payload.url === "string" ? payload.url : "");
    return undefined as T;
  }

  if (cmd === "agent_pick_files") {
    const limit = typeof payload.limit === "number" ? payload.limit : 6;
    return (await pickBrowserFiles(limit)) as T;
  }

  if (cmd === "agent_artifact_save" || cmd === "agent_artifact_open") {
    const id = typeof payload.id === "string" ? payload.id : "";
    if (!id) throw new Error(tr("产物标识无效。", "Invalid artifact ID."));
    await downloadArtifactInBrowser(id);
    return undefined as T;
  }

  if (cmd === "desktop_notify") {
    if (
      typeof Notification !== "undefined"
      && Notification.permission === "granted"
      && document.hidden
    ) {
      const title = typeof payload.title === "string" ? payload.title : "Keyline";
      const body = typeof payload.body === "string" ? payload.body : "";
      try {
        new Notification(title, { body, icon: "/icon-192.png" });
      } catch {
        // ignore
      }
    }
    return undefined as T;
  }

  if (cmd === "agent_secret_approval_submit") {
    throw new Error(tr(
      "机密信息仅允许在发起审批的本机桌面端安全录入，禁止跨设备提交。",
      "Secrets can only be entered securely on the local desktop device that initiated the approval.",
    ));
  }

  if (
    cmd === "agent_open_terminal_dir"
    || cmd === "agent_open_org_dir"
    || cmd === "agent_workspace_reveal"
    || cmd === "agent_workspace_open_file"
    || cmd === "agent_pick_directory"
    || cmd === "agent_sync_pick_folder"
    || cmd === "agent_skill_pick"
    || cmd === "agent_skill_pick_folder"
    || cmd === "agent_skill_reveal"
    || cmd === "agent_tool_data_reveal"
    || cmd === "agent_tool_source_reveal"
    || cmd === "agent_runtime_pick_executable"
    || cmd === "agent_runtime_open_terminal_login"
    || cmd === "agent_project_wiki_import_files"
  ) {
    throw new Error(getDesktopOnlyError());
  }

  if (
    cmd === "agent_workspace_take_target"
    || cmd === "take_pending_deep_link"
    || cmd === "take_pending_screenshot"
    || cmd === "take_pinned_tool"
    || cmd === "system_colors"
  ) {
    return null as T;
  }

  if (cmd === "desktop_material") {
    return "opaque" as T;
  }

  if (cmd === "theme_settings_get") {
    try {
      const raw = window.localStorage.getItem("keyline:theme:v1");
      if (raw) return JSON.parse(raw) as T;
    } catch {
      // ignore malformed storage
    }
    return {
      version: 1,
      appearanceMode: "system",
      activeThemeId: "classic",
      customThemes: [],
    } as T;
  }

  if (cmd === "theme_settings_save") {
    const next = payload.settings && typeof payload.settings === "object"
      ? payload.settings
      : { version: 1, appearanceMode: "system", activeThemeId: "classic", customThemes: [] };
    try {
      window.localStorage.setItem("keyline:theme:v1", JSON.stringify(next));
      window.dispatchEvent(new CustomEvent("keyline:theme-changed", { detail: next }));
    } catch {
      // ignore storage errors
    }
    return next as T;
  }

  if (
    cmd === "desktop_pet_dismiss_bubbles"
    || cmd === "desktop_pet_hide"
    || cmd === "desktop_pet_show"
    || cmd === "desktop_pet_toggle"
    || cmd === "desktop_pet_resize"
    || cmd === "tray_update_status"
    || cmd === "agent_workspace_open"
    || cmd === "browser_viewport_sync"
    || cmd === "agent_html_preview_release"
  ) {
    return undefined as T;
  }

  if (cmd === "desktop_pet_is_visible") {
    return false as T;
  }

  if (cmd === "browser_favicons_resolve") {
    return {} as T;
  }

  if (cmd === "desktop_notification_settings") {
    return { enabled: typeof Notification !== "undefined" && Notification.permission === "granted" } as T;
  }

  if (cmd === "autostart_status") {
    return { enabled: false, supported: false } as T;
  }

  if (cmd === "system_permissions_status") {
    return { items: [], platform: "web" } as T;
  }

  if (
    cmd === "desktop_pet_settings"
    || cmd === "launcher_shortcut_settings"
    || cmd === "clipboard_shortcut_settings"
    || cmd === "screenshot_shortcut_settings"
    || cmd === "ptt_shortcut_settings"
  ) {
    return {} as T;
  }

  return null as T;
}
