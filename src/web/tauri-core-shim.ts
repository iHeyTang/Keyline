import { DIRECT_WORKSPACE_COMMAND_MAP, downloadArtifactInBrowser, pickBrowserFiles } from "../shared/remote-commands.ts";
import { webRandomUuid } from "./random-uuid.ts";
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

async function prepareWebAttachments(rawAttachments: unknown, targetDeviceId?: string): Promise<unknown> {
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
        out.push(await cloudBridge.prepareWorkspaceAttachment(blob, name, mimeType, targetDeviceId));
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

  if (cmd === "host_runtime_info") {
    return {
      hostVersion: "web",
      hostApiVersion: 0,
      hostCapabilities: [],
      embeddedVersion: "web",
      activeUiVersion: "web",
      activeUiSource: "embedded",
      activeUiTrial: false,
      pendingUiVersion: null,
      activeRuntimeVersion: "web",
      activeRuntimeSource: "embedded",
      activeRuntimeTrial: false,
      pendingRuntimeVersion: null,
      channel: "stable",
      otaEnabled: false,
      platform: "web",
      arch: "web",
      bundleId: "web",
      lastAppliedSequence: 0,
    } as T;
  }

  if (cmd === "ota_mark_ui_healthy" || cmd === "ota_report_ui_boot_failure") {
    return false as T;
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
    if (method === "cloud_transcribe_audio") {
      return await cloudBridge.transcribeAudio({
        audioBase64: typeof rpcArgs.audioBase64 === "string" ? rpcArgs.audioBase64 : "",
        contentType: typeof rpcArgs.contentType === "string" ? rpcArgs.contentType : "audio/webm",
        ...(typeof rpcArgs.durationSec === "number" ? { durationSec: rpcArgs.durationSec } : {}),
        ...(typeof rpcArgs.language === "string" ? { language: rpcArgs.language } : {}),
      }) as T;
    }
    if (method === "cloud_entitlements_get") {
      return await cloudBridge.getEntitlements() as T;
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
    if (method === "cloud_profile_update") {
      const payload: { displayName?: string; avatar?: { dataBase64: string } | null } = {};
      if (typeof rpcArgs.displayName === "string") payload.displayName = rpcArgs.displayName;
      if (rpcArgs.avatar === null) {
        payload.avatar = null;
      } else if (
        rpcArgs.avatar
        && typeof rpcArgs.avatar === "object"
        && typeof (rpcArgs.avatar as { dataBase64?: unknown }).dataBase64 === "string"
      ) {
        payload.avatar = { dataBase64: (rpcArgs.avatar as { dataBase64: string }).dataBase64 };
      }
      await cloudBridge.updateUserProfile(payload);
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
    if (method.startsWith("personal_resource")) {
      const { session, meta } = cloudBridge.getSnapshot();
      if (!meta?.capabilities?.includes("personal_sharing.v1")) {
        if (method === "personal_resources") return { unsupported: true, items: [] } as T;
        throw new Error(tr("请先升级云端服务后再分享。", "Update the cloud service before sharing."));
      }
      return await teamFilesRpc(method, rpcArgs, (path, init) => {
        if (!session || session.user.id !== cloudBridge.getSnapshot().session?.user.id) {
          throw new Error(tr("请重新登录。", "Sign in again."));
        }
        return cloudBridge.authedJson(path, { method: init?.method, body: JSON.stringify(init?.body) });
      }) as T;
    }
    if (method === "share_view_list_mine") {
      const qs = new URLSearchParams();
      if (typeof rpcArgs.kind === "string" && rpcArgs.kind) qs.set("kind", rpcArgs.kind);
      if (typeof rpcArgs.sourceKey === "string" && rpcArgs.sourceKey) qs.set("sourceKey", rpcArgs.sourceKey);
      if (rpcArgs.includeExpired === true) qs.set("includeExpired", "1");
      if (typeof rpcArgs.limit === "number") qs.set("limit", String(rpcArgs.limit));
      const res = await cloudBridge.authedJson<{ ok?: boolean; items?: unknown[]; total?: number; quota?: unknown }>(
        `/v1/shares/mine${qs.toString() ? `?${qs.toString()}` : ""}`,
      );
      return { signedIn: true, items: res.items ?? [], total: res.total ?? 0, quota: res.quota } as T;
    }
    if (method === "share_view_update" && typeof rpcArgs.shareId === "string") {
      const { shareId, ...body } = rpcArgs;
      return cloudBridge.authedJson<T>(`/v1/shares/${encodeURIComponent(shareId)}`, {
        method: "PATCH",
        body: JSON.stringify(body),
      });
    }
    if (method === "share_view_rotate_token" && typeof rpcArgs.shareId === "string") {
      const { shareId, ...body } = rpcArgs;
      return cloudBridge.authedJson<T>(`/v1/shares/${encodeURIComponent(shareId)}/rotate-token`, {
        method: "POST",
        body: JSON.stringify(body),
      });
    }
    if (method === "share_view_delete" && typeof rpcArgs.shareId === "string") {
      return cloudBridge.authedJson<T>(`/v1/shares/${encodeURIComponent(rpcArgs.shareId)}`, {
        method: "DELETE",
      });
    }
    if (method === "space_share_views_list" && typeof rpcArgs.spaceId === "string") {
      const qs = new URLSearchParams();
      if (typeof rpcArgs.kind === "string" && rpcArgs.kind) qs.set("kind", rpcArgs.kind);
      if (typeof rpcArgs.q === "string" && rpcArgs.q.trim()) qs.set("q", rpcArgs.q.trim());
      if (rpcArgs.pinnedOnly === true) qs.set("pinned", "1");
      if (typeof rpcArgs.limit === "number") qs.set("limit", String(rpcArgs.limit));
      return cloudBridge.authedJson<T>(
        `/v1/spaces/${encodeURIComponent(rpcArgs.spaceId)}/shares${qs.toString() ? `?${qs.toString()}` : ""}`,
      );
    }
    if (method === "space_share_view_pin" && typeof rpcArgs.spaceId === "string" && typeof rpcArgs.shareId === "string") {
      return cloudBridge.authedJson<T>(
        `/v1/spaces/${encodeURIComponent(rpcArgs.spaceId)}/shares/${encodeURIComponent(rpcArgs.shareId)}`,
        { method: "PATCH", body: JSON.stringify({ spacePinned: rpcArgs.spacePinned === true }) },
      );
    }
    if (method === "space_share_view_revoke" && typeof rpcArgs.spaceId === "string" && typeof rpcArgs.shareId === "string") {
      return cloudBridge.authedJson<T>(
        `/v1/spaces/${encodeURIComponent(rpcArgs.spaceId)}/shares/${encodeURIComponent(rpcArgs.shareId)}`,
        { method: "DELETE" },
      );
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
      const targetId = typeof rpcArgs.targetDeviceId === "string" ? rpcArgs.targetDeviceId : undefined;
      rpcArgs.attachments = await prepareWebAttachments(rpcArgs.attachments, targetId);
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
      const targetId = typeof req.targetDeviceId === "string" ? req.targetDeviceId : undefined;
      req.attachments = await prepareWebAttachments(req.attachments, targetId);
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
      requestId: message.requestId || webRandomUuid(),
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

  if (cmd === "agent_file_list_open_apps") {
    return { apps: [], fileManagerIcon: null } as T;
  }

  if (cmd === "agent_artifact_save" || cmd === "agent_artifact_open") {
    const id = typeof payload.id === "string" ? payload.id : "";
    if (!id) throw new Error(tr("产物标识无效。", "Invalid artifact ID."));
    const ensureCurrent = cloudBridge.captureWorkstation();
    await downloadArtifactInBrowser(id, (method, params) => {
      ensureCurrent();
      return cloudBridge.invokeCloudWorkspaceRpc(method, params);
    });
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
    || cmd === "agent_artifact_reveal"
    || cmd === "agent_workspace_trash"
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
    || cmd === "screenshot_shortcut_settings"
    || cmd === "ptt_shortcut_settings"
  ) {
    return {} as T;
  }

  return null as T;
}
