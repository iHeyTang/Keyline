import type { RunTrace, Snapshot } from "../../packages/agent/protocol.ts";
import { deviceDisplayName, isRemoteAccessBlocked, otherComputers, type CloudDeviceView, type CloudStatusSnapshotView } from "../shared/cloud-presentation.ts";
import { tr } from "../shared/i18n.ts";
import { DIRECT_WORKSPACE_COMMAND_MAP, OFFLINE_WORKSPACE_METHODS, downloadArtifactInBrowser, pickBrowserFiles } from "../shared/remote-commands.ts";
import { nativeComputerMenu } from "../shared/workstation-presentation.ts";

type Params = Record<string, unknown>;
type Invoke = <T>(cmd: string, params?: Params) => Promise<T>;
export type RemoteWorkbenchProps = {
  status: CloudStatusSnapshotView;
  device: CloudDeviceView;
  initialTaskId?: string;
  onSelect: (device: CloudDeviceView) => void;
  onClose: () => void;
  onCloseAll?: () => void;
};
export type RemoteWorkspaceEvent = { watchId: string; targetDeviceId: string; event: string; payload?: unknown };
type Presence = { workspaceOffline?: boolean };
type Listener = (event: { event: string; id: number; payload: unknown }) => void;

export type RemoteFrame = HTMLIFrameElement & { workbench?: RemoteSession };

// These are account-level operations of the signed-in client, never RPCs on the
// selected computer. In particular, a remote view cannot start a local sync.
const ACCOUNT_METHODS = new Set([
  "cloud_devices_refresh", "cloud_entitlements_get", "cloud_device_remark", "cloud_profile_update", "cloud_device_kick", "cloud_auth_logout",
  "team_list", "team_create", "team_join", "space_detail_get", "space_members_list", "space_invites_list",
  "space_invite_preview", "space_invite_create", "space_invite_revoke", "space_member_update_role", "space_member_remove",
  "personal_resources",
  "share_view_list_mine", "share_view_update", "share_view_rotate_token", "share_view_delete",
  "space_share_views_list", "space_share_view_pin", "space_share_view_revoke",
  "marketplace_catalog_list", "marketplace_template_detail", "marketplace_mine_list",
  "marketplace_library_list", "marketplace_library_record", "marketplace_library_sync", "marketplace_library_remove",
  "marketplace_toggle_star", "marketplace_update_published", "marketplace_delete_published", "marketplace_report",
]);

function record(value: unknown): Params {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Params : {};
}

// One instance per embedded document. Bind the account and device once, even
// across async attachment reads, retries, and transitions to a different host.
export class RemoteSession {
  private readonly target: { serverUrl: string; userId: string; targetDeviceId: string };
  private current: RemoteWorkbenchProps;
  private closed = false;
  private presence: Presence = {};
  private revision = 0;
  private listeners = new Set<() => void>();
  private events = new Map<string, Set<Listener>>();
  private eventId = 0;
  private bundleSequence = 0;
  private busy = false;
  private orgId?: string;

  private readonly native: Invoke;
  private readonly watchId = crypto.randomUUID();
  private renewal?: ReturnType<typeof setInterval>;

  constructor(props: RemoteWorkbenchProps, native: Invoke) {
    this.native = native;
    this.current = props;
    this.target = {
      serverUrl: props.status.serverUrl, userId: props.status.user!.id, targetDeviceId: props.device.deviceId,
    };
  }

  get scope() {
    return [JSON.stringify([this.target.serverUrl, this.target.userId]), this.target.targetDeviceId] as const;
  }

  get device() {
    const { device } = this.current;
    return this.presence.workspaceOffline === undefined ? device : { ...device, online: !this.presence.workspaceOffline };
  }

  get initialTaskId() {
    return this.current.initialTaskId;
  }

  get refreshMs() { return this.device.online ? (this.busy ? 1800 : 8000) : 15000; }

  get menu() {
    const { status, onSelect, onClose, onCloseAll } = this.current;
    const menu = nativeComputerMenu(status, onSelect, {
      deviceId: this.target.targetDeviceId,
      returnLocal: onClose,
      ...(onCloseAll ? { returnAll: onCloseAll } : {}),
    });
    menu.openInBrowser = async () => {
      const url = new URL("/app/", this.target.serverUrl);
      url.searchParams.set("device", this.target.targetDeviceId);
      await this.invoke("agent_runtime_open_url", { url: url.href });
    };
    menu.options = menu.options.map(d => d.deviceId === this.target.targetDeviceId ? this.device : d);
    return menu;
  }

  private scopedStatus(status = this.current.status): CloudStatusSnapshotView {
    const id = this.target.targetDeviceId;
    return {
      ...status, workstationId: id,
      devices: status.devices.map(d => d.deviceId === id ? this.device : d),
      remotePendingApprovals: (status.remotePendingApprovals ?? []).filter(a => a.requestDeviceId === id),
    };
  }

  private assertActive() {
    if (this.closed) throw new Error(tr("电脑已切换。", "The selected computer changed."));
  }

  update(props: RemoteWorkbenchProps) {
    const { status, device } = props;
    const { serverUrl, userId, targetDeviceId } = this.target;
    if (!status.signedIn || isRemoteAccessBlocked(status) || status.serverUrl !== serverUrl
      || status.user?.id !== userId || device.deviceId !== targetDeviceId
      || !otherComputers(status).some(d => d.deviceId === targetDeviceId)) {
      this.dispose();
      return;
    }
    const changed = this.current.status !== status;
    const reconnected = this.current.device.online !== device.online;
    this.current = props;
    if (reconnected) {
      this.bundleSequence++;
      this.presence = {};
    }
    if (changed) this.notify();
    if (reconnected) this.refresh();
  }

  private watch(enabled: boolean) {
    // Progress is optional on older runtimes. Reads and sends still use the
    // verified workstation route, with periodic refresh if live events stop.
    void this.native("agent_workspace_rpc", {
      method: "cloud_remote_watch", args: { ...this.target, watchId: this.watchId, enabled },
    }).catch(() => {});
  }

  receive(message: RemoteWorkspaceEvent) {
    if (this.closed || !message || message.watchId !== this.watchId
      || message.targetDeviceId !== this.target.targetDeviceId) return;
    if (message.event === "cloud-workspace-updated") this.refresh();
    if (message.event === "conversation-updated" || message.event === "agent-delta" || message.event === "learning-receipt") {
      void this.emit(message.event, message.payload);
    }
  }

  dispose() {
    this.closed = true;
    if (this.renewal !== undefined) {
      clearInterval(this.renewal);
      this.renewal = undefined;
      this.watch(false);
    }
    this.listeners.clear();
    this.events.clear();
  }

  getRevision = () => this.revision;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private notify() {
    this.revision++;
    this.listeners.forEach(fn => fn());
    this.emit("cloud-state-update", this.scopedStatus());
  }

  listen = async (event: string, fn: Listener) => {
    const set = this.events.get(event) ?? new Set<Listener>();
    this.events.set(event, set);
    set.add(fn);
    return () => { set.delete(fn); };
  };

  emit = async (event: string, payload?: unknown) => {
    this.events.get(event)?.forEach(fn => fn({ event, id: ++this.eventId, payload }));
  };

  refresh() {
    // One compact bundle already contains the current chat page. The same
    // event also refreshes an open matter without importing native events.
    void this.emit("cloud-workspace-updated", { changedTypes: ["live_state"] });
  }

  readConversationPage(channelId: string, beforeRunId?: string) {
    return this.rpc<Snapshot>("snapshot", { channelId, conversationPage: true, beforeRunId });
  }

  readRunTrace(runId: string, scope: { taskId: string } | { channelId: string }) {
    return this.rpc<RunTrace | null>("run_trace", { runId, ...scope });
  }

  private rpc = async <T>(method: string, args: Params): Promise<T> => {
    this.assertActive();
    if (args.targetDeviceId && args.targetDeviceId !== this.target.targetDeviceId) {
      throw new Error(tr("目标电脑已更改，请重新选择。", "The target computer changed. Select it again."));
    }
    if (!this.device.online && !OFFLINE_WORKSPACE_METHODS.has(method)) {
      throw new Error(tr("请等「{name}」上线后再操作。", "Wait for {name} to come online.", { name: deviceDisplayName(this.device) }));
    }
    const isBundle = method === "channel_workspace_bundle";
    // The user at the original computer can change organizations during a draft.
    // A passive refresh must keep the organization that the viewer selected.
    if (this.orgId && !args.orgId && (isBundle || method === "send" || method === "matter_create" || method === "matter_instruct")) {
      args = { ...args, orgId: this.orgId };
    }
    const sequence = isBundle ? ++this.bundleSequence : 0;
    const result = await this.native<T>("agent_workspace_rpc", {
      method: "cloud_remote_workspace", args: { ...this.target, method, args },
    });
    this.assertActive();
    if (isBundle && sequence === this.bundleSequence && result) {
      if (this.renewal === undefined) {
        this.watch(true);
        this.renewal = setInterval(() => this.watch(true), 45000);
      }
      const bundle = result as Presence & { activeOrgId?: string; activeRunCounts?: { total?: number }; snapshot?: Snapshot };
      if (bundle.activeOrgId) this.orgId = bundle.activeOrgId;
      this.busy = Boolean(bundle.activeRunCounts?.total || bundle.snapshot?.runs?.some(r => r.status === "running"));
      if (this.presence.workspaceOffline !== bundle.workspaceOffline) {
        this.presence = { workspaceOffline: bundle.workspaceOffline };
        this.notify();
      }
    }
    if (method === "send" || method === "matter_instruct" || method === "matter_create") this.busy = true;
    return result;
  };

  invoke = async <T>(cmd: string, payload: Params = {}): Promise<T> => {
    this.assertActive();
    if (cmd === "agent_workspace_rpc") {
      const method = String(payload.method ?? "");
      const args = record(payload.args);
      if (method === "cloud_status_get") return this.scopedStatus() as T;
      // The browser pane, plugin host and installers belong to the physical desktop.
      if (method === "browser_status" || method === "plugin_workspace_contributions") return null as T;
      if (method === "runtime_install_list" || method === "plugin_sidecar_install_list") return [] as T;
      if (method === "host_locale_set") return { ok: true } as T;
      if (ACCOUNT_METHODS.has(method)) {
        const result = await this.native<Params>(cmd, { method, args });
        this.assertActive();
        if (method === "cloud_auth_logout") return result as T;
        return (result?.status && typeof result.status === "object"
          ? { ...result, status: this.scopedStatus(result.status as CloudStatusSnapshotView) }
          : result) as T;
      }
      if (method === "cloud_approval_resolve" || method === "approval_resolve") {
        const approvalId = args.approvalId || args.id;
        const result = await this.rpc<Params>(method, { ...args, approvalId });
        if (method === "approval_resolve") return result as T;
        const status = this.scopedStatus();
        status.remotePendingApprovals = status.remotePendingApprovals.filter(a => a.approvalId !== approvalId);
        return { ...result, sent: true, status } as T;
      }
      return this.rpc<T>(method, args);
    }
    if (cmd === "agent_send") return this.rpc<T>("send", record(payload.request ?? payload));
    if (Object.hasOwn(DIRECT_WORKSPACE_COMMAND_MAP, cmd)) return this.rpc<T>(DIRECT_WORKSPACE_COMMAND_MAP[cmd], payload);
    if (cmd === "agent_pick_files") return await pickBrowserFiles(Number(payload.limit) || 6) as T;
    if (cmd === "agent_file_list_open_apps") {
      return { apps: [], fileManagerIcon: null } as T;
    }
    if (cmd === "agent_artifact_save" || cmd === "agent_artifact_open") {
      await downloadArtifactInBrowser(String(payload.id), this.rpc);
      return undefined as T;
    }
    if (cmd === "platform_capabilities") {
      return { platform: "web", embeddedBrowser: false, screenshotOverlay: false,
        voiceDictation: false, replaceSelection: false, nativeNotifications: false } as T;
    }
    // Only presentation and explicit user interactions may reach the viewer.
    if (["locale_settings", "theme_settings_get", "copy_text", "agent_open_link", "agent_runtime_open_url"].includes(cmd)) {
      return this.native<T>(cmd, payload);
    }
    if (["agent_workspace_take_target", "take_pending_deep_link", "take_pending_screenshot",
      "tray_update_status", "browser_viewport_sync", "desktop_pet_dismiss_bubbles", "desktop_notify",
      "agent_workspace_open", "agent_html_preview_release"].includes(cmd)) return null as T;
    if (cmd === "desktop_pet_is_visible") return false as T;
    if (cmd === "browser_favicons_resolve") return {} as T;
    throw new Error(tr("请在「{name}」上执行此操作。", "Perform this action on {name}.", { name: deviceDisplayName(this.device) }));
  };
}
