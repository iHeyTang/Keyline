import type { TemplateInspectTarget } from "../panels/TemplateRemixModal";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { PluginUpgradeImpact } from "../panels/PluginUpgradeImpact";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type DragEvent,
} from "react";
import { KEYLINE_APP_VERSION } from "../../packages/agent/app-version.ts";
import { osCredentialStoreInline, osCredentialStoreShort } from "../shared/platform-copy";
import { localizePluginManifest } from "../../packages/agent/plugins/plugin-i18n.ts";
import type { PluginRuntimeEvent } from "../../packages/agent/plugins/types.ts";
import {
  extractMinAppVersion,
  formatMinAppVersionLabel,
  satisfiesVersionRequirement,
} from "../../packages/agent/version-compat.ts";
import type {
  ConnectorPlatform,
  ExternalConnectorPlatform,
  KeylinePluginImportPreview,
  KeylinePluginPermission,
  KeylinePluginRecord,
  KeylinePluginSidecarStatus,
} from "../../packages/agent/protocol.ts";
import { Button, Modal, Switch, Tooltip } from "../../packages/ui/index.js";
import { AgentMarkdown } from "../panels/AgentMarkdown";
import { arrayBufferToBase64 } from "../panels/MicroToolModals";
import { resolvePluginVersionState } from "../panels/plugin-version-state";
import { PartnerConnectorsSection } from "../panels/PartnerConnectorsSection";
import { capabilityRiskLabel } from "../panels/capability-model";
import { accountPlugin } from "../plugins/connector-catalog";
import {
  getConnectorStatusMeta,
  isConnectorUnavailable,
  usePluginConnections,
} from "./plugin-connections";
import { useNotice } from "../shared/FloatingNotice";
import { copyTextToClipboard } from "../shared/clipboard-text";
import {
  CalloutAlertIcon,
  formatExtensionBytes,
  KEYLINE_PLUGIN_PERMISSION_LABELS,
  makeExtensionMonogramSvg,
  ModalTitleWithClose,
  normalizeDisplayPermissions,
  sidecarTargetFromPluginRecord,
} from "../shared/connector-extension-ui";
import { tr as translate, useI18n } from "../shared/i18n";
import { SettingsHeading } from "./controls";
import { checkPluginUpdates, type PluginUpdate } from "./plugin-management";
import {
  isSidecarQueued,
  isSidecarRunning,
  runtimeInstallManager,
} from "./runtime-install-manager";
import "../panels/marketplace.css";
import "../panels/plugin-surfaces.css";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

type TrFn = ReturnType<typeof useI18n>["tr"];

function formatShortcutDisplay(shortcut?: string): string {
  if (!shortcut) return "";
  const isMac = typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent || "");
  return shortcut
    .replace(/Mod\+/gi, isMac ? "⌘" : "Ctrl+")
    .replace(/Shift\+/gi, isMac ? "⇧" : "Shift+")
    .replace(/Alt\+/gi, isMac ? "⌥" : "Alt+");
}

function formatOsLabel(os: NonNullable<KeylinePluginRecord["manifest"]["os"]>[number]): string {
  if (os === "macos") return "macOS";
  if (os === "windows") return "Windows";
  return "Linux";
}

function formatPanelSlotLabel(slot: string, tr: TrFn): string {
  if (slot === "conversation.bottom_drawer") return tr("工作区底部抽屉", "Workspace Bottom Drawer");
  if (slot === "conversation.sidebar") return tr("对话侧边栏", "Conversation Sidebar");
  return slot;
}

function formatActionSlotLabel(slot: string, tr: TrFn): string {
  switch (slot) {
    case "async_command.actions":
      return tr("后台命令操作栏", "Background Command Actions");
    case "workspace_diff.actions":
      return tr("代码变更 / Diff 栏", "Workspace Diff Actions");
    case "run_step.actions":
      return tr("执行步骤栏", "Run Step Actions");
    case "desk.header":
      return tr("工作台顶栏", "Desk Header");
    default:
      return slot;
  }
}

function formatPluginDate(ts: number | undefined, isEn: boolean): string {
  if (!ts || !Number.isFinite(ts)) return "—";
  try {
    return new Date(ts).toLocaleString(isEn ? "en-US" : "zh-CN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "—";
  }
}

function countPluginCapabilities(manifest: KeylinePluginRecord["manifest"]): number {
  const c = manifest.contributes;
  return (
    (c.connectors?.length ?? 0)
    + (c.accounts?.length ?? 0)
    + (c.skills?.length ?? 0)
    + (c.actions?.length ?? 0)
    + (c.resources?.length ?? 0)
    + (c.eventSources?.length ?? 0)
    + (c.webApps?.length ?? 0)
    + (c.workspacePanels?.length ?? 0)
    + (c.workspaceHooks?.length ?? 0)
    + (c.workspaceDiff?.length ?? 0)
    + (c.executionBackends?.length ?? 0)
    + (c.contextActions?.length ?? 0)
    + (c.projectSettings?.length ?? 0)
    + (c.statusBadges?.length ?? 0)
    + (c.agentTools?.length ?? 0)
    + (c.microTools?.length ?? 0)
    + (c.islandWidgets?.length ?? 0)
  );
}

type PluginDetailTab = "overview" | "capabilities";

function stripLeadingDuplicateTitle(markdown: string, title: string): string {
  const cleanTitle = title.trim().toLowerCase();
  if (!cleanTitle) return markdown;
  const lines = markdown.split(/\r?\n/);
  let idx = 0;
  while (idx < lines.length && !lines[idx].trim()) idx += 1;
  const first = lines[idx] ?? "";
  const match = first.match(/^#\s+(.+?)\s*#*$/);
  if (match && match[1].trim().toLowerCase() === cleanTitle) {
    let restIdx = idx + 1;
    while (restIdx < lines.length && !lines[restIdx].trim()) restIdx += 1;
    return lines.slice(restIdx).join("\n");
  }
  return markdown;
}

function errorText(err: unknown): string {
  if (typeof err === "string") return err;
  if (err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string") {
    return (err as { message: string }).message;
  }
  return translate("操作失败，请稍后重试。", "Operation failed. Please try again later.");
}

function applicationGroups(tr: TrFn) {
  return [
    { key: "accounts", title: tr("账号类型", "Account types") },
    { key: "skills", title: tr("配套技能", "Included skills") },
    { key: "actions", title: tr("应用操作", "App actions") },
    { key: "resources", title: tr("资源", "Resources") },
    { key: "eventSources", title: tr("事件源", "Event sources") },
    { key: "webApps", title: tr("网页应用", "Web apps") },
  ] as const;
}

function summarizePreviewContributions(
  summary: KeylinePluginImportPreview["contributionSummary"],
  tr: TrFn,
): string[] {
  const tags: string[] = [];
  if (summary.connectors > 0) tags.push(tr("外部连接器 ×{count}", "Connectors ×{count}", { count: summary.connectors }));
  for (const { key, title } of applicationGroups(tr)) {
    const count = summary[key];
    if (count) tags.push(title + " ×" + count);
  }
  if (summary.workspacePanels > 0) tags.push(tr("工作区面板 ×{count}", "Workspace Panels ×{count}", { count: summary.workspacePanels }));
  if (summary.workspaceHooks > 0) tags.push(tr("工作区钩子 ×{count}", "Workspace Hooks ×{count}", { count: summary.workspaceHooks }));
  if ((summary.workspaceDiff ?? 0) > 0) tags.push(tr("变更审查 ×{count}", "Diff Providers ×{count}", { count: summary.workspaceDiff ?? 0 }));
  if (summary.executionBackends > 0) tags.push(tr("执行后端 ×{count}", "Execution Backends ×{count}", { count: summary.executionBackends }));
  if (summary.contextActions > 0) tags.push(tr("上下文接管 ×{count}", "Context Actions ×{count}", { count: summary.contextActions }));
  if (summary.projectSettings > 0) tags.push(tr("项目设置 ×{count}", "Project Settings ×{count}", { count: summary.projectSettings }));
  if (summary.statusBadges > 0) tags.push(tr("顶栏徽章 ×{count}", "Header Badges ×{count}", { count: summary.statusBadges }));
  if (summary.agentTools > 0) tags.push(tr("伙伴工具 ×{count}", "Partner Tools ×{count}", { count: summary.agentTools }));
  if (summary.microTools > 0) tags.push(tr("小工具 ×{count}", "Micro-Tools ×{count}", { count: summary.microTools }));
  if ((summary.islandWidgets ?? 0) > 0) tags.push(tr("灵动岛组件 ×{count}", "Island Widgets ×{count}", { count: summary.islandWidgets ?? 0 }));
  return tags;
}

function getPluginPermissionLabel(perm: KeylinePluginPermission, tr: TrFn): string {
  switch (perm) {
    case "net:localhost":
      return tr("本机回环网络 (127.0.0.1)", "Localhost Network (127.0.0.1)");
    case "net:all":
      return tr("访问本机与外部网络", "Local & External Network Access");
    case "fs:data":
      return tr("读写插件私有数据目录", "Read/Write Plugin Private Data");
    case "fs:project":
      return tr("读写项目工作区文件", "Read/Write Project Workspace Files");
    case "process:sidecar":
      return tr("托管后台服务进程 (Sidecar)", "Managed Background Service (Sidecar)");
    case "process:exec":
      return tr("在工作区执行系统命令", "Execute System Commands in Workspace");
    case "pty:spawn":
      return tr("启动交互式终端 (PTY)", "Spawn Interactive Terminal (PTY)");
    case "workspace:hooks":
      return tr("注册 Worktree 生命周期钩子", "Register Worktree Lifecycle Hooks");
    case "workspace:backend":
      return tr("提供容器 / SSH 执行后端", "Provide Container / SSH Execution Backend");
    case "ui:webview":
      return tr("渲染沙箱 WebView 面板", "Render Sandboxed WebView Panels");
    case "storage":
      return tr("持久化键值存储", "Persistent Key-Value Storage");
    case "secrets":
      return tr("访问安全凭据", "Access Secure Credentials");
    default:
      return String(perm);
  }
}

function formatSidecarStatusLabel(
  sidecar: KeylinePluginSidecarStatus,
  installing: boolean,
  queued: boolean,
  tr: TrFn,
): { label: string; tone: "ok" | "warn" | undefined } {
  const cmd = sidecar.command ?? "CLI";
  if (installing) {
    return { label: tr("正在安装 {cmd}…", "Installing {cmd}…", { cmd }), tone: undefined };
  }
  if (queued) {
    return { label: tr("排队安装 {cmd}…", "Queued to install {cmd}…", { cmd }), tone: undefined };
  }
  if (!sidecar.installed) {
    return { label: tr("未安装 {cmd}", "{cmd} not installed", { cmd }), tone: "warn" };
  }
  if (sidecar.lastError) {
    return { label: tr("后台服务异常", "Background service error"), tone: "warn" };
  }
  if (sidecar.running) {
    return {
      label: sidecar.detached
        ? tr("后台守护运行中", "Background daemon running")
        : sidecar.pid
          ? tr("后台运行中 · PID {pid}", "Running · PID {pid}", { pid: sidecar.pid })
          : tr("后台运行中", "Running in background"),
      tone: "ok",
    };
  }
  if (sidecar.detached) {
    return { label: tr("后台守护就绪（随包）", "Background daemon ready (Bundled)"), tone: "ok" };
  }
  if (sidecar.source === "managed") {
    return { label: tr("依赖已就绪（内置）", "Dependency ready (Managed)"), tone: "ok" };
  }
  if (sidecar.source === "host") {
    return { label: tr("依赖已就绪（本机）", "Dependency ready (Host)"), tone: "ok" };
  }
  if (sidecar.source === "bundled") {
    return { label: tr("依赖已就绪（随包）", "Dependency ready (Bundled)"), tone: "ok" };
  }
  return { label: tr("后台依赖就绪", "Background dependency ready"), tone: "ok" };
}

type CapabilityKind = "terminal" | "worktree" | "connector";

function getCapabilityOverview(tr: TrFn): ReadonlyArray<{
  kind: CapabilityKind;
  title: string;
  badge: string;
  description: string;
}> {
  return [
    {
      kind: "terminal",
      title: tr("原生交互终端", "Native Interactive Terminal"),
      badge: tr("工作区面板", "Workspace Panel"),
      description: tr(
        "在工作区底部嵌入原生 PTY 分屏终端，自动绑定当前 Worktree 与分配端口，一键接管后台任务与冲突现场。",
        "Embed native split PTY terminals at the bottom of your Workspace, automatically bound to the current Worktree and assigned ports for instant handoff on background tasks and merge conflicts.",
      ),
    },
    {
      kind: "worktree",
      title: tr("Worktree 环境与端口", "Worktree Env & Ports"),
      badge: tr("环境钩子", "Env Hooks"),
      description: tr(
        "新建隔离工作树时自动同步 .env、APFS 零拷贝复用依赖，并分配互不冲突的本地服务端口。",
        "Automatically sync .env files, APFS zero-copy reuse dependencies, and assign conflict-free local server ports whenever a new isolated worktree is created.",
      ),
    },
    {
      kind: "connector",
      title: tr("外部连接器扩展", "External Connector Extensions"),
      badge: tr("外部连接器", "Connector"),
      description: tr(
        "扩展更多第三方 IM 与协作通道，支持受控托管后台服务，凭据仅加密写入{store}。",
        "Add third-party IM and collaboration channels with managed background services; credentials are stored encrypted only in your {store}.",
        { store: osCredentialStoreInline() },
      ),
    },
  ];
}

function CapabilityIcon({ kind }: { kind: CapabilityKind }) {
  switch (kind) {
    case "terminal":
      return (
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="2" y="2.8" width="12" height="10.4" rx="2.2" />
          <path d="m4.8 6.4 2 1.7-2 1.7" />
          <path d="M8.4 9.8h2.8" />
        </svg>
      );
    case "worktree":
      return (
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="4.5" cy="4" r="1.5" />
          <circle cx="4.5" cy="12" r="1.5" />
          <circle cx="11.5" cy="6.5" r="1.5" />
          <path d="M4.5 5.5v5" />
          <path d="M4.5 9.8c0-2.1 2.2-3.3 5.5-3.3" />
        </svg>
      );
    case "connector":
      return (
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6.3 9.7 9.7 6.3" />
          <path d="M7.1 4.7 8.5 3.3a2.6 2.6 0 0 1 3.7 3.7l-1.4 1.4" />
          <path d="M8.9 11.3 7.5 12.7a2.6 2.6 0 1 1-3.7-3.7l1.4-1.4" />
        </svg>
      );
  }
}

function PlugGlyph({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M7.5 3.2v3.1M12.5 3.2v3.1" />
      <path d="M4.8 6.3h10.4v3.8a5.2 5.2 0 0 1-10.4 0V6.3Z" />
      <path d="M10 15.3v2.3" />
    </svg>
  );
}

function PlusGlyph() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true">
      <path d="M8 3.2v9.6M3.2 8h9.6" />
    </svg>
  );
}

function FolderGlyph() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.2 4.3a1.3 1.3 0 0 1 1.3-1.3h2.8l1.3 1.5h4.9a1.3 1.3 0 0 1 1.3 1.3v5.9a1.3 1.3 0 0 1-1.3 1.3h-9a1.3 1.3 0 0 1-1.3-1.3V4.3Z" />
    </svg>
  );
}

function RefreshGlyph({ spinning }: { spinning?: boolean }) {
  return (
    <svg
      className={spinning ? "kplugin-spin" : undefined}
      width="13.5"
      height="13.5"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.55"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M13.2 8a5.2 5.2 0 1 1-1.3-3.4" />
      <path d="M13.2 3.1v2.6h-2.6" />
    </svg>
  );
}

export function PluginsSettings({
  destination,
  primaryPartner,
  partnerConnections,
  onOpenChannel,
  onOpenNotifications,
  pendingConnectRequest,
  onConsumePendingConnect,
  onClearChannelsTarget,
  onConnectPlatform,
  onOpenMarketplace,
  focusPluginSlug,
  onConsumeFocusPlugin,
  onUpdatePlugin,
  onSharePlugin,
}: {
  destination?: { target?: string };
  primaryPartner?: { id: string; name: string } | null;
  partnerConnections?: (agentId: string) => (() => void) | undefined;
  onOpenChannel?: (channelId: string) => void;
  onOpenNotifications?: () => void;
  pendingConnectRequest?: { platform: ConnectorPlatform; nonce: number } | null;
  onConsumePendingConnect?: () => void;
  onClearChannelsTarget?: () => void;
  onConnectPlatform?: (platform: ConnectorPlatform) => void;
  onOpenMarketplace?: () => void;
  focusPluginSlug?: string;
  onConsumeFocusPlugin?: () => void;
  onUpdatePlugin?: (target: TemplateInspectTarget) => void;
  onSharePlugin?: (slug: string) => void;
}) {
  const { tr, isEn, locale } = useI18n();
  const [rawPlugins, setRawPlugins] = useState<KeylinePluginRecord[] | null>(null);
  const [channelsViewOpen, setChannelsViewOpen] = useState(() => (
    destination?.target === "channels" && Boolean(primaryPartner)
  ));
  const [pluginFilter, setPluginFilter] = useState<"all" | "connected" | "issues">("all");
  const connRefreshRef = useRef<(() => Promise<void>) | null>(null);
  useEffect(() => {
    const target = destination?.target;
    if (target === "channels" && primaryPartner) {
      setChannelsViewOpen(true);
    } else {
      setChannelsViewOpen(false);
      if (target !== "accounts") {
        setPluginFilter("all");
      }
    }
  }, [destination, primaryPartner]);
  const catalogRequest = useRef(0);
  const plugins = useMemo(
    () => (rawPlugins ?? []).map((p) => ({ ...p, manifest: localizePluginManifest(p.manifest, locale) })),
    [rawPlugins, locale],
  );
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [updateCheck, setUpdateCheck] = useState<{
    catalog: KeylinePluginRecord[];
    updates: Map<string, PluginUpdate>;
    failed: boolean;
  }>();
  const availableUpdates = updateCheck?.catalog === rawPlugins ? updateCheck.updates : undefined;
  const setError = useNotice("error");
  const showNotice = useNotice();
  const [busySlug, setBusySlug] = useState<string | null>(null);
  const [draggingArchive, setDraggingArchive] = useState(false);
  const [pendingSource, setPendingSource] = useState<{ archiveBase64?: string; directoryPath?: string } | null>(null);
  const [importPreview, setImportPreview] = useState<KeylinePluginImportPreview | null>(null);
  const [installing, setInstalling] = useState(false);
  const [confirmUninstallPlugin, setConfirmUninstallPlugin] = useState<KeylinePluginRecord | null>(null);
  const [uninstallPurgeData, setUninstallPurgeData] = useState(false);
  const [detailSlug, setDetailSlug] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<PluginDetailTab>("overview");
  const [detailReadme, setDetailReadme] = useState<{ loading: boolean; markdown: string | null; filename?: string; error?: string }>({
    loading: false,
    markdown: null,
  });
  const [copiedPathKey, setCopiedPathKey] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const modalBackdropDownRef = useRef(false);
  const uninstallBackdropDownRef = useRef(false);
  const detailBackdropDownRef = useRef(false);

  const installSnapshot = useSyncExternalStore(
    runtimeInstallManager.subscribe,
    runtimeInstallManager.getSnapshot,
    runtimeInstallManager.getSnapshot,
  );
  const installCompletionSeqRef = useRef(installSnapshot.completionSeq);

  const loadPlugins = useCallback(async (opts?: { silent?: boolean; onlyIfChanged?: boolean }) => {
    const request = ++catalogRequest.current;
    if (opts?.silent) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    setError(null);
    try {
      const list = await workspaceRpc<KeylinePluginRecord[]>("plugins_list");
      if (request !== catalogRequest.current) return;
      if (!Array.isArray(list)) throw new Error(translate("无法读取插件列表", "Could not load plugins"));
      setRawPlugins(previous => opts?.onlyIfChanged && previous?.length === list.length &&
        previous.every((p, i) => p.slug === list[i].slug && p.updatedAt === list[i].updatedAt && p.enabled === list[i].enabled)
        ? previous : list);
    } catch (err) {
      if (request === catalogRequest.current) setError(errorText(err));
    } finally {
      if (request === catalogRequest.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadPlugins();
    const unlisten = listen("plugin-capabilities-changed", () => {
      void loadPlugins({ silent: true, onlyIfChanged: true });
    });
    return () => {
      catalogRequest.current++;
      void unlisten.then(off => off()).catch(() => {});
    };
  }, [loadPlugins]);

  const canUpdate = Boolean(onUpdatePlugin);
  useEffect(() => {
    if (!canUpdate || !rawPlugins?.length) return;
    let active = true;
    void checkPluginUpdates(rawPlugins, workspaceRpc).then(result => {
      if (active) setUpdateCheck({ catalog: rawPlugins, ...result });
    }).catch(() => {
      if (active) setUpdateCheck({ catalog: rawPlugins, updates: new Map(), failed: true });
    });
    return () => { active = false; };
  }, [canUpdate, rawPlugins]);

  useEffect(() => {
    let active = true;
    let unlisten: UnlistenFn | undefined;
    void listen<PluginRuntimeEvent>("plugin-event", ({ payload }) => {
      if (!active || !payload || payload.pluginSlug !== "__host__" || payload.event !== "workspace.contextChanged") {
        return;
      }
      const meta = payload.payload && typeof payload.payload === "object"
        ? (payload.payload as Record<string, unknown>)
        : null;
      if (meta && typeof meta.locale === "string") {
        void loadPlugins({ silent: true });
      }
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    }).catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, [loadPlugins]);

  useEffect(() => {
    if (installSnapshot.completionSeq === installCompletionSeqRef.current) return;
    installCompletionSeqRef.current = installSnapshot.completionSeq;
    if (installSnapshot.lastCompletedJob?.providerId?.startsWith("plugin-sidecar:")) {
      void loadPlugins({ silent: true });
    }
  }, [installSnapshot.completionSeq, installSnapshot.lastCompletedJob?.providerId, loadPlugins]);

  const inspectSource = useCallback(async (source: { archiveBase64?: string; directoryPath?: string }) => {
    setError(null);
    try {
      const preview = await workspaceRpc<KeylinePluginImportPreview>("plugin_inspect", source);
      setPendingSource(source);
      setImportPreview(preview);
    } catch (err) {
      setError(errorText(err));
    }
  }, []);

  const inspectArchiveFile = useCallback(async (file: File) => {
    const lower = file.name.toLowerCase();
    if (!lower.endsWith(".kplugin") && !lower.endsWith(".zip")) {
      setError(translate(
        "不支持的文件格式「{name}」，请选择 .kplugin 或 .zip 插件包。",
        "Unsupported file format \"{name}\". Please select a .kplugin or .zip plugin package.",
        { name: file.name },
      ));
      return;
    }
    try {
      const buf = await file.arrayBuffer();
      const archiveBase64 = arrayBufferToBase64(buf);
      await inspectSource({ archiveBase64 });
    } catch (err) {
      setError(errorText(err));
    }
  }, [inspectSource]);

  const handleFileChange = useCallback(async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    await inspectArchiveFile(file);
  }, [inspectArchiveFile]);

  const handleDragEnter = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setDraggingArchive(true);
  }, []);

  const handleDragOver = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  }, []);

  const handleDragLeave = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setDraggingArchive(false);
    }
  }, []);

  const handleDrop = useCallback((e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragDepthRef.current = 0;
    setDraggingArchive(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      void inspectArchiveFile(file);
    }
  }, [inspectArchiveFile]);

  const handlePickPluginFolder = useCallback(async () => {
    setError(null);
    try {
      const dirPath = await invoke<string | null>("agent_sync_pick_folder", {
        title: translate("选择插件目录（含 manifest.json）", "Select Plugin Directory (containing manifest.json)"),
      });
      if (!dirPath) return;
      await inspectSource({ directoryPath: dirPath });
    } catch (err) {
      setError(errorText(err));
    }
  }, [inspectSource]);

  const handleConfirmImport = useCallback(async () => {
    if (!pendingSource || installing) return;
    setInstalling(true);
    setError(null);
    try {
      const installed = await workspaceRpc<KeylinePluginRecord>("plugin_import", { ...pendingSource, enable: true, approvedChange:importPreview?.changeKey });
      setImportPreview(null);
      setPendingSource(null);
      await loadPlugins({ silent: true });
      await connRefreshRef.current?.();
      showNotice(translate(
        "已安装插件「{name}」v{version}",
        "Installed plugin \"{name}\" v{version}",
        { name: installed.manifest.name, version: installed.manifest.version },
      ));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setInstalling(false);
    }
  }, [installing, loadPlugins, pendingSource, importPreview, showNotice]);

  const handleToggle = useCallback(async (slug: string, enabled: boolean) => {
    setBusySlug(slug);
    setError(null);
    try {
      await workspaceRpc("plugin_toggle", { slug, enabled });
      await loadPlugins({ silent: true });
      await connRefreshRef.current?.();
      showNotice(enabled ? translate("已启用插件", "Plugin enabled") : translate("已停用插件", "Plugin disabled"));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusySlug(null);
    }
  }, [loadPlugins, showNotice]);

  const handleConfirmUninstall = useCallback(async () => {
    if (!confirmUninstallPlugin) return;
    const target = confirmUninstallPlugin;
    const purgeData = uninstallPurgeData;
    setConfirmUninstallPlugin(null);
    setUninstallPurgeData(false);
    setBusySlug(target.slug);
    setError(null);
    try {
      await workspaceRpc("plugin_uninstall", { slug: target.slug, purgeData });
      await loadPlugins({ silent: true });
      await connRefreshRef.current?.();
      showNotice(translate("已卸载插件「{name}」", "Uninstalled plugin \"{name}\"", { name: target.manifest.name }));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusySlug(null);
    }
  }, [confirmUninstallPlugin, loadPlugins, showNotice, uninstallPurgeData]);

  const handleCloseImportModal = useCallback(() => {
    if (installing) return;
    setImportPreview(null);
    setPendingSource(null);
  }, [installing]);

  const triggerPickArchive = useCallback(() => {
    fileRef.current?.click();
  }, []);

  const detailPlugin = detailSlug ? plugins.find((p) => p.slug === detailSlug) ?? null : null;

  useEffect(() => {
    if (!detailSlug) {
      setDetailReadme({ loading: false, markdown: null });
      return;
    }
    let cancelled = false;
    setDetailReadme({ loading: true, markdown: null });
    void workspaceRpc<{ slug: string; markdown: string | null; filename?: string }>("plugin_readme", { slug: detailSlug, locale })
      .then((res) => {
        if (!cancelled) {
          setDetailReadme({
            loading: false,
            markdown: typeof res?.markdown === "string" && res.markdown.trim() ? res.markdown : null,
            filename: res?.filename,
          });
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setDetailReadme({ loading: false, markdown: null, error: errorText(err) });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [detailSlug, detailPlugin?.updatedAt, locale]);

  const openPluginDetails = useCallback((slug: string, initialTab: PluginDetailTab = "overview") => {
    setDetailTab(initialTab);
    setDetailSlug(slug);
  }, []);

  useEffect(() => {
    if (!focusPluginSlug || !rawPlugins || loading || refreshing) return;
    if (rawPlugins.some(plugin => plugin.slug === focusPluginSlug)) {
      openPluginDetails(focusPluginSlug);
    } else {
      setError(translate("未找到已安装的插件「{slug}」", "Installed plugin “{slug}” was not found", { slug: focusPluginSlug }));
    }
    onConsumeFocusPlugin?.();
  }, [focusPluginSlug, rawPlugins, loading, refreshing, openPluginDetails, onConsumeFocusPlugin, setError]);

  const renderUpdate = (plugin: KeylinePluginRecord, inDetail = false) => {
    const update = availableUpdates?.get(plugin.slug);
    if (!update || !onUpdatePlugin) return null;
    return (
      <button
        type="button"
        className={inDetail ? "kl-pd-ghost-btn" : "kplugin-act-btn is-primary"}
        disabled={busySlug === plugin.slug}
        onClick={() => {
          if (inDetail) setDetailSlug(null);
          onUpdatePlugin({
            slug: update.slug, spaceId: update.spaceId, expectedTemplateId: update.templateId,
            expectedPluginSlug: plugin.slug, preferOverwrite: true,
          });
        }}
      >
        {tr("更新到 v{version}", "Update to v{version}", { version: update.version })}
      </button>
    );
  };

  const handleOpenExternalLink = useCallback((href: string) => {
    if (!href) return;
    if (isTauri()) {
      void invoke("agent_runtime_open_url", { url: href }).catch(() => {});
    } else {
      window.open(href, "_blank", "noopener,noreferrer");
    }
  }, []);

  const handleCopyPath = useCallback((key: string, value: string) => {
    void copyTextToClipboard(value).then(() => {
      setCopiedPathKey(key);
      window.setTimeout(() => {
        setCopiedPathKey((curr) => (curr === key ? null : curr));
      }, 1500);
    });
  }, []);

  const handleRefreshAll = useCallback(() => {
    void loadPlugins({ silent: true, onlyIfChanged: false });
  }, [loadPlugins]);

  const conn = usePluginConnections({
    pendingConnectRequest,
    onConsumePendingConnect,
    onConnectionsChanged: handleRefreshAll,
  });
  connRefreshRef.current = () => conn.loadSummaries();

  const handleConnectPlatformInline = useCallback((platform: ConnectorPlatform) => {
    if (conn.catalogByPlatform.has(platform)) {
      conn.openCreateModal(platform);
      return;
    }
    if (onConnectPlatform) {
      onConnectPlatform(platform);
      return;
    }
    conn.openCreateModal(platform);
  }, [conn, onConnectPlatform]);

  const endpointsByPluginSlug = useMemo(() => {
    const platformToSlug = new Map<string, string>();
    for (const p of plugins) {
      for (const plat of p.connectorPlatforms ?? []) {
        platformToSlug.set(plat, p.slug);
      }
    }
    const grouped = new Map<string, typeof conn.summaries>();
    const orphans: typeof conn.summaries = [];
    for (const summary of conn.summaries) {
      const slug = platformToSlug.get(summary.endpoint.platform);
      if (slug) {
        const list = grouped.get(slug) ?? [];
        list.push(summary);
        grouped.set(slug, list);
      } else {
        orphans.push(summary);
      }
    }
    return { grouped, orphans };
  }, [plugins, conn.summaries]);

  const standaloneByPluginSlug = useMemo(() => {
    const grouped = new Map<string, typeof conn.standalone>();
    for (const entry of conn.standalone) {
      const list = grouped.get(entry.plugin.slug) ?? [];
      list.push(entry);
      grouped.set(entry.plugin.slug, list);
    }
    return grouped;
  }, [conn.standalone]);

  const pluginDiagnostics = useMemo(() => {
    let connectedPlugins = 0;
    let issuePlugins = 0;
    let hasConnectablePlugin = false;
    const bySlug = new Map<string, { hasConnected: boolean; hasIssue: boolean; connectable: boolean }>();
    for (const plugin of plugins) {
      const eps = endpointsByPluginSlug.grouped.get(plugin.slug) ?? [];
      const mcpAccounts = standaloneByPluginSlug.get(plugin.slug) ?? [];
      const connectable = Boolean(plugin.connectorPlatforms?.length || mcpAccounts.length);
      if (connectable) hasConnectablePlugin = true;
      const hasConnected = eps.length > 0 || mcpAccounts.some((a) => Boolean(a.identity?.connected));
      const hasEndpointIssue = eps.some((item) => {
        const { status, lastError } = conn.getConnectorStatus(item.endpoint);
        return Boolean(
          (item.endpoint.enabled && (status === "error" || status === "reconnecting" || lastError))
          || (!plugin.enabled && item.endpoint.enabled),
        );
      });
      const hasMcpIssue = mcpAccounts.some((a) => Boolean(a.identity?.error || a.identity?.reauthorize));
      const hasIssue = Boolean(
        plugin.lastError
        || plugin.sidecar?.lastError
        || (plugin.enabled && plugin.sidecar?.configured && !plugin.sidecar.installed)
        || hasEndpointIssue
        || hasMcpIssue,
      );
      if (hasConnected) connectedPlugins += 1;
      if (hasIssue) issuePlugins += 1;
      bySlug.set(plugin.slug, { hasConnected, hasIssue, connectable });
    }
    return {
      connectedPlugins,
      issuePlugins,
      hasConnectablePlugin,
      bySlug,
    };
  }, [plugins, endpointsByPluginSlug, standaloneByPluginSlug, conn]);

  useEffect(() => {
    if (destination?.target === "accounts" && pluginDiagnostics.connectedPlugins > 0) {
      setPluginFilter("connected");
    }
  }, [destination?.target, pluginDiagnostics.connectedPlugins]);

  useEffect(() => {
    if (pluginFilter === "connected" && !pluginDiagnostics.hasConnectablePlugin) {
      setPluginFilter("all");
    }
  }, [pluginFilter, pluginDiagnostics.hasConnectablePlugin]);

  const visiblePlugins = useMemo(() => {
    if (pluginFilter === "all") return plugins;
    if (pluginFilter === "connected") {
      return plugins.filter((p) => pluginDiagnostics.bySlug.get(p.slug)?.hasConnected);
    }
    return plugins.filter((p) => pluginDiagnostics.bySlug.get(p.slug)?.hasIssue);
  }, [plugins, pluginFilter, pluginDiagnostics]);

  useEffect(() => {
    if (pluginFilter === "issues" && pluginDiagnostics.issuePlugins === 0) {
      setPluginFilter("all");
    }
  }, [pluginFilter, pluginDiagnostics.issuePlugins]);

  const enabledCount = plugins.filter((p) => p.enabled).length;
  const capabilityOverview = getCapabilityOverview(tr);
  const showChannelsAction = Boolean(primaryPartner && (conn.connectedCount > 0 || pluginDiagnostics.hasConnectablePlugin));

  if (channelsViewOpen && primaryPartner) {
    return (
      <section className="settings-page kplugin-settings-page" aria-labelledby="plugins-channels-heading" data-settings-target="channels">
        <div className="kplugin-channels-backbar">
          <button
            type="button"
            className="kplugin-tool-btn"
            onClick={() => {
              setChannelsViewOpen(false);
              onClearChannelsTarget?.();
            }}
          >
            ← {tr("返回插件列表", "Back to Plugins")}
          </button>
          <div className="kplugin-channels-backbar-copy">
            <h3 id="plugins-channels-heading">{tr("消息频道与授权", "Channels & Access")}</h3>
            <span>{tr("管理伙伴在各已连接插件中的私聊、群聊、外发策略与平台操作授权。", "Manage DM/group policies, outbound approvals, and platform permissions for connected plugins.")}</span>
          </div>
          {onOpenNotifications && (
            <button
              type="button"
              className="pp-set-inline-btn"
              onClick={onOpenNotifications}
            >
              {tr("手机审批通知 →", "Mobile Approval Notifications →")}
            </button>
          )}
        </div>
        <PartnerConnectorsSection
          key={primaryPartner.id}
          agentId={primaryPartner.id}
          agentName={primaryPartner.name}
          onOpenChannel={onOpenChannel}
          onOpenRemoteApprovalSettings={onOpenNotifications}
        />
        {conn.modals}
      </section>
    );
  }

  return (
    <section className="settings-page kplugin-settings-page" aria-labelledby="plugins-settings-heading">
      <SettingsHeading
        id="plugins-settings-heading"
        title={tr("插件", "Plugins")}
      />

      <input
        ref={fileRef}
        type="file"
        accept=".kplugin,.zip"
        style={{ display: "none" }}
        onChange={(e) => { void handleFileChange(e); }}
      />

      {/* Orphan connections whose plugin was uninstalled */}
      {endpointsByPluginSlug.orphans.length > 0 && (
        <div className="pp-set-section" data-settings-target="accounts">
          <div className="pp-set-section-head pp-set-section-head-bar kplugin-section-bar">
            <div className="pp-set-section-title-group">
              <h3>{tr("待恢复的历史连接", "Saved Connections Missing Plugin")}</h3>
              <span className="pp-set-count-tag">{endpointsByPluginSlug.orphans.length}</span>
            </div>
            {onOpenMarketplace && (
              <div className="pp-set-inline-actions">
                <button type="button" className="pp-set-inline-btn" onClick={onOpenMarketplace}>
                  {tr("去广场重装插件 →", "Reinstall from Marketplace →")}
                </button>
              </div>
            )}
          </div>
          <div className="pp-set-card kplugin-orphan-card">
            {endpointsByPluginSlug.orphans.map((item) => {
              const { endpoint } = item;
              const busy = conn.busyId === endpoint.id;
              return (
                <div key={endpoint.id} className="kplugin-conn-row kplugin-orphan-row" data-settings-target={"platform:" + endpoint.platform}>
                  <div className="kplugin-conn-row-lead">
                    <span className="kplugin-conn-dot" data-state="offline" aria-hidden="true" />
                    <div className="kplugin-conn-row-copy">
                      <div className="kplugin-conn-row-head">
                        <span className="kplugin-conn-row-name">{endpoint.label}</span>
                        <span className="kplugin-chip">{conn.getShort(endpoint.platform)}</span>
                      </div>
                      <span className="kplugin-conn-row-sub">
                        {tr("对应插件未安装，原账号与凭据已保留", "Plugin not installed. Your saved account and credentials are preserved.")}
                      </span>
                    </div>
                  </div>
                  <div className="kplugin-item-trail kplugin-conn-trail">
                    <div className="kplugin-item-actions">
                      {onOpenMarketplace && (
                        <button type="button" className="kplugin-act-btn is-primary" onClick={onOpenMarketplace}>
                          {tr("去广场安装", "Install Plugin")}
                        </button>
                      )}
                      <button
                        type="button"
                        className="kplugin-act-btn is-danger"
                        disabled={busy}
                        onClick={() => conn.requestDelete(item)}
                      >
                        {tr("删除", "Delete")}
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Installed Plugins Section */}
      <div className="pp-set-section" data-settings-target="installed-plugins">
        <div className="pp-set-section-head pp-set-section-head-bar kplugin-section-bar" data-settings-target={endpointsByPluginSlug.orphans.length === 0 ? "accounts" : undefined}>
          <div className="pp-set-section-title-group">
            <h3>{tr("已安装插件", "Installed Plugins")}</h3>
            <span className="pp-set-count-tag">{plugins.length}</span>
            {plugins.length > 0 && (
              <span className="kplugin-section-sub">
                {conn.connectedCount > 0
                  ? tr("已启用 {enabled} · 已接入 {connected} 个账号", "{enabled} enabled · {connected} connected", {
                    enabled: enabledCount,
                    connected: conn.connectedCount,
                  })
                  : tr("已启用 {count}", "{count} enabled", { count: enabledCount })}
              </span>
            )}
          </div>
          <div className="kplugin-toolbar-actions">
            <Tooltip content={tr("刷新列表并检查更新", "Refresh list and check for updates")} placement="down" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className="kplugin-tool-icon-btn"
                aria-label={tr("刷新插件列表并检查更新", "Refresh plugin list and check for updates")}
                disabled={loading || refreshing}
                onClick={() => {
                  void loadPlugins({ silent: plugins.length > 0 });
                  void conn.loadSummaries();
                }}
              >
                <RefreshGlyph spinning={refreshing || (canUpdate && plugins.length > 0 && !availableUpdates)} />
              </button>
            )} />
            {showChannelsAction && (
              <button
                type="button"
                className="kplugin-tool-btn"
                onClick={() => setChannelsViewOpen(true)}
              >
                <span>{tr("频道与授权", "Channels & Access")}</span>
              </button>
            )}
            {plugins.length > 0 && (
              <>
                <button
                  type="button"
                  className="kplugin-tool-btn"
                  onClick={() => { void handlePickPluginFolder(); }}
                >
                  <FolderGlyph />
                  <span>{tr("从目录导入", "Import Folder")}</span>
                </button>
                <button
                  type="button"
                  className="kplugin-tool-btn is-primary"
                  onClick={triggerPickArchive}
                >
                  <PlusGlyph />
                  <span>{tr("导入插件", "Import Plugin")}</span>
                </button>
              </>
            )}
          </div>
        </div>

        {plugins.length > 0 && (pluginDiagnostics.hasConnectablePlugin || pluginDiagnostics.issuePlugins > 0 || onOpenNotifications) && (
          <div className="kplugin-filter-bar" data-settings-target="add-connection">
            <div className="kplugin-filter-chips" role="tablist" aria-label={tr("插件筛选", "Filter plugins")}>
              <button
                type="button"
                role="tab"
                aria-selected={pluginFilter === "all"}
                className="kplugin-filter-chip"
                data-active={pluginFilter === "all" ? "true" : undefined}
                onClick={() => setPluginFilter("all")}
              >
                {tr("全部", "All")}
                <span className="kplugin-filter-count">{plugins.length}</span>
              </button>
              {pluginDiagnostics.hasConnectablePlugin && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={pluginFilter === "connected"}
                  className="kplugin-filter-chip"
                  data-active={pluginFilter === "connected" ? "true" : undefined}
                  onClick={() => setPluginFilter("connected")}
                >
                  {tr("已连接", "Connected")}
                  <span className="kplugin-filter-count">{pluginDiagnostics.connectedPlugins}</span>
                </button>
              )}
              {pluginDiagnostics.issuePlugins > 0 && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={pluginFilter === "issues"}
                  className="kplugin-filter-chip"
                  data-tone="warn"
                  data-active={pluginFilter === "issues" ? "true" : undefined}
                  onClick={() => setPluginFilter("issues")}
                >
                  {tr("需处理", "Needs Attention")}
                  <span className="kplugin-filter-count">{pluginDiagnostics.issuePlugins}</span>
                </button>
              )}
            </div>
            {onOpenNotifications && (conn.connectedCount > 0 || pluginDiagnostics.hasConnectablePlugin) && (
              <button
                type="button"
                className="pp-set-inline-btn"
                onClick={onOpenNotifications}
              >
                {tr("手机审批通知 →", "Mobile Approval Notifications →")}
              </button>
            )}
          </div>
        )}

        {updateCheck?.catalog === rawPlugins && updateCheck.failed && (
          <p className="pp-set-desc" role="status">{tr("暂时无法检查插件更新，请稍后刷新。", "Could not check plugin updates. Refresh to retry.")}</p>
        )}
        <div
          className="kplugin-drop-surface"
          data-dragging={draggingArchive ? "true" : undefined}
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          {loading ? (
            <div className="pp-set-card">
              <div className="pp-set-row">
                <span className="pp-set-desc" role="status">{tr("正在读取已安装的插件…", "Loading installed plugins…")}</span>
              </div>
            </div>
          ) : plugins.length === 0 ? (
            <div className="pp-set-card kplugin-empty-card" data-settings-target="add-connection">
              <div className="kplugin-empty-icon" aria-hidden="true">
                <PlugGlyph size={20} />
              </div>
              <div className="kplugin-empty-copy">
                <div className="kplugin-empty-title">{tr("暂未安装插件", "No Plugins Installed")}</div>
                <p className="kplugin-empty-desc">
                  {isEn ? (
                    <>Import a local <code>.kplugin</code> package or development folder to enable on demand, or drag and drop it here.</>
                  ) : (
                    <>导入本机 <code>.kplugin</code> 插件包或本地开发目录即可按需启用，也可直接拖放到此处。</>
                  )}
                </p>
              </div>
              <div className="kplugin-empty-actions">
                <button
                  type="button"
                  className="kplugin-empty-btn is-primary"
                  onClick={triggerPickArchive}
                >
                  <PlusGlyph />
                  <span>{tr("导入 .kplugin 包", "Import .kplugin")}</span>
                </button>
                <button
                  type="button"
                  className="kplugin-empty-btn"
                  onClick={() => { void handlePickPluginFolder(); }}
                >
                  <FolderGlyph />
                  <span>{tr("从目录导入", "Import Folder")}</span>
                </button>
              </div>
            </div>
          ) : visiblePlugins.length === 0 ? (
            <div className="pp-set-card">
              <div className="pp-set-row">
                <div className="pp-set-copy">
                  <span className="pp-set-label">
                    {pluginFilter === "connected"
                      ? tr("暂无已连接账号的插件", "No Connected Plugins Yet")
                      : tr("当前没有需处理的插件", "All Plugins Look Healthy")}
                  </span>
                  <span className="pp-set-desc">
                    {pluginFilter === "connected"
                      ? tr("切换到「全部」后，点击支持外部连接的插件即可直接扫码或填写凭证接入。", "Switch to All to connect an installed plugin via QR code or credentials.")
                      : tr("已安装的插件与连接均处于正常状态。", "All installed plugins and connections are running normally.")}
                  </span>
                </div>
                <button type="button" className="kplugin-act-btn" onClick={() => setPluginFilter("all")}>
                  {tr("查看全部", "Show All")}
                </button>
              </div>
            </div>
          ) : (
            <div className="pp-set-card kplugin-list-card">
              {visiblePlugins.map((plugin) => {
                const busy = busySlug === plugin.slug;
                const sidecarTarget = sidecarTargetFromPluginRecord(plugin);
                const sidecarInstalling = isSidecarRunning(installSnapshot, plugin.slug);
                const sidecarQueued = isSidecarQueued(installSnapshot, plugin.slug);
                const sidecarBadge = plugin.sidecar?.configured
                  ? formatSidecarStatusLabel(plugin.sidecar, sidecarInstalling, sidecarQueued, tr)
                  : null;
                const primaryConnectorPlatform = plugin.connectorPlatforms?.[0];
                const pluginEndpoints = endpointsByPluginSlug.grouped.get(plugin.slug) ?? [];
                const pluginStandaloneAccounts = standaloneByPluginSlug.get(plugin.slug) ?? [];
                const firstUnconnectedStandalone = pluginStandaloneAccounts.find((entry) => !entry.identity?.connected);
                const hasConnectedAccounts = pluginEndpoints.length > 0 || pluginStandaloneAccounts.some((entry) => entry.identity?.connected);
                const iconSrc = plugin.iconDataUrl || makeExtensionMonogramSvg(plugin.manifest.shortName || plugin.manifest.name);
                const pluginMinAppVersion = extractMinAppVersion({
                  minAppVersion: plugin.manifest.minAppVersion,
                  enginesKeyline: plugin.manifest.engines?.keyline,
                });
                const isMinAppVersionIncompatible = Boolean(
                  pluginMinAppVersion && !satisfiesVersionRequirement(KEYLINE_APP_VERSION, pluginMinAppVersion),
                );
                const hasStatusMeta = Boolean(isMinAppVersionIncompatible || sidecarBadge);
                const hasError = Boolean(plugin.lastError || plugin.sidecar?.lastError);
                const liveState = !plugin.enabled
                  ? "offline"
                  : (hasError || (plugin.sidecar?.configured && !plugin.sidecar.installed))
                    ? "warn"
                    : "ready";

                const extraTargets = [
                  ...(plugin.connectorPlatforms ?? []).map((p) => "platform:" + p),
                  ...(pluginStandaloneAccounts.length > 0 ? ["plugin-account:" + plugin.slug] : []),
                ].join(" ");

                return (
                  <div
                    key={plugin.slug}
                    className="kplugin-item"
                    data-settings-target={"plugin:" + plugin.slug}
                    data-settings-targets={extraTargets || undefined}
                    data-disabled={!plugin.enabled ? "true" : undefined}
                  >
                    <div className="kplugin-item-top">
                      <button
                        type="button"
                        className="kplugin-item-lead kplugin-item-lead-btn"
                        onClick={() => openPluginDetails(plugin.slug)}
                        aria-label={tr("查看 {name} 详情", "View details for {name}", { name: plugin.manifest.name })}
                      >
                        <span className="kplugin-item-icon-wrap">
                          <img src={iconSrc} alt="" className="kplugin-item-icon" draggable={false} />
                          <span className="kplugin-status-dot" data-state={liveState} aria-hidden="true" />
                        </span>
                        <div className="kplugin-item-ident">
                          <div className="kplugin-item-head">
                            <span className="kplugin-item-name">{plugin.manifest.name}</span>
                            <span className="kplugin-item-ver">v{plugin.manifest.version}</span>
                            {plugin.checksumVerified ? (
                              <span className="kplugin-pill" data-tone="ok">{tr("已校验", "Verified")}</span>
                            ) : (
                              <span className="kplugin-pill">{tr("本地开发", "Local Dev")}</span>
                            )}
                            {plugin.manifest.riskLevel === "elevated" && (
                              <span className="kplugin-pill" data-tone="warn">{tr("高权限", "Elevated")}</span>
                            )}
                          </div>
                          {plugin.manifest.tagline && (
                            <p className="kplugin-item-tagline" title={plugin.manifest.tagline}>
                              {plugin.manifest.tagline}
                            </p>
                          )}
                        </div>
                      </button>

                      <div className="kplugin-item-trail">
                        <div className="kplugin-item-actions">
                          {sidecarInstalling || sidecarQueued ? (
                            <button
                              type="button"
                              className="kplugin-act-btn is-primary"
                              disabled={busy}
                              onClick={() => runtimeInstallManager.openModal()}
                            >
                              {sidecarInstalling ? tr("安装进度", "Progress") : tr("排队中", "Queued")}
                            </button>
                          ) : sidecarTarget && !plugin.sidecar?.installed ? (
                            <button
                              type="button"
                              className="kplugin-act-btn is-primary"
                              disabled={busy}
                              onClick={() => {
                                void runtimeInstallManager.startSidecarInstall(sidecarTarget, { openModal: true });
                              }}
                            >
                              {tr("安装 {command}", "Install {command}", { command: sidecarTarget.command })}
                            </button>
                          ) : null}
                          {plugin.enabled && primaryConnectorPlatform && (
                            <button
                              type="button"
                              className={hasConnectedAccounts ? "kplugin-act-btn" : "kplugin-act-btn is-primary"}
                              disabled={busy}
                              onClick={() => handleConnectPlatformInline(primaryConnectorPlatform)}
                            >
                              {hasConnectedAccounts ? tr("+ 添加账号", "+ Add Account") : tr("接入账号", "Connect")}
                            </button>
                          )}
                          {plugin.enabled && !primaryConnectorPlatform && firstUnconnectedStandalone && (
                            <button
                              type="button"
                              className="kplugin-act-btn is-primary"
                              disabled={busy}
                              onClick={() => conn.openStandaloneModal(firstUnconnectedStandalone.plugin.slug, firstUnconnectedStandalone.account.id)}
                            >
                              {firstUnconnectedStandalone.identity?.reauthorize ? tr("修复连接", "Fix") : tr("接入账号", "Connect")}
                            </button>
                          )}
                          {renderUpdate(plugin) ?? (
                            <button
                              type="button"
                              className="kplugin-act-btn"
                              disabled={busy}
                              onClick={() => openPluginDetails(plugin.slug)}
                            >
                              {tr("详情", "Details")}
                            </button>
                          )}
                          <button
                            type="button"
                            className="kplugin-act-btn is-danger"
                            disabled={busy}
                            onClick={() => {
                              setUninstallPurgeData(false);
                              setConfirmUninstallPlugin(plugin);
                            }}
                          >
                            {tr("卸载", "Uninstall")}
                          </button>
                        </div>
                        <span className="kplugin-trail-sep" aria-hidden="true" />
                        <Switch
                          checked={plugin.enabled}
                          disabled={busy}
                          onChange={(e) => { void handleToggle(plugin.slug, e.target.checked); }}
                          aria-label={tr("切换插件 {name}", "Toggle plugin {name}", { name: plugin.manifest.name })}
                        />
                      </div>
                    </div>

                    {hasStatusMeta && (
                      <div className="kplugin-item-meta">
                        {isMinAppVersionIncompatible && pluginMinAppVersion && (
                          <span className="kplugin-chip is-mono" data-tone="warn">
                            {formatMinAppVersionLabel(pluginMinAppVersion)}
                          </span>
                        )}
                        {sidecarBadge && (
                          <span className="kplugin-chip" data-tone={sidecarBadge.tone}>
                            {sidecarBadge.label}
                          </span>
                        )}
                      </div>
                    )}

                    {(pluginEndpoints.length > 0 || pluginStandaloneAccounts.some((a) => a.identity?.connected || a.identity?.error || a.identity?.reauthorize || a.identity?.pending)) && (
                      <div className="kplugin-conn-list">
                        {pluginEndpoints.map((item) => {
                          const { endpoint, bindings, isRemoteApprovalTarget, hasOwnerDm } = item;
                          const accountView = accountPlugin(endpoint.platform);
                          const { status, lastError } = conn.getConnectorStatus(endpoint);
                          const st = getConnectorStatusMeta(status, tr);
                          const unavailable = !plugin.enabled || isConnectorUnavailable(endpoint.platform, conn.catalogByPlatform.has(endpoint.platform));
                          const endpointLiveState = !unavailable && endpoint.enabled ? st.state : "offline";
                          const epBusy = conn.busyId === endpoint.id;
                          const actorHandle = accountView?.actorHandle(endpoint) || endpoint.externalActorName;
                          const activeBindings = bindings.filter((b) => b.enabled);
                          return (
                            <div key={endpoint.id} className="kplugin-conn-row-wrap">
                              <div className="kplugin-conn-row">
                                <div className="kplugin-conn-row-lead">
                                  <span className="kplugin-conn-dot" data-state={endpointLiveState} aria-hidden="true" />
                                  <div className="kplugin-conn-row-copy">
                                    <div className="kplugin-conn-row-head">
                                      <span className="kplugin-conn-row-name">{endpoint.label}</span>
                                      {actorHandle && <span className="pp-conn-handle">@{actorHandle}</span>}
                                    </div>
                                    <div className="kplugin-conn-row-sub">
                                      <span className="pp-conn-status-text" data-state={endpointLiveState}>
                                        {!plugin.enabled
                                          ? tr("插件已停用，原账号已保留", "Plugin disabled. Account saved.")
                                          : unavailable
                                            ? tr("连接暂不可用", "Connection unavailable")
                                            : endpoint.enabled ? st.label : tr("已停用", "Disabled")}
                                      </span>
                                      {accountView ? <accountView.LiveStats item={item} /> : (
                                        <>
                                          {activeBindings.length > 0 ? (
                                            <span className="pp-conn-live-stat">
                                              ·{" "}
                                              {primaryPartner ? (
                                                <button
                                                  type="button"
                                                  className="pp-conn-live-stat-btn"
                                                  onClick={() => setChannelsViewOpen(true)}
                                                  title={tr("管理消息频道与外发策略", "Manage channel and reply policies")}
                                                >
                                                  {tr("已接入对话 · 配置策略", "Chat active · Policies")}
                                                </button>
                                              ) : (
                                                activeBindings.map((binding, index) => {
                                                  const open = partnerConnections?.(binding.agentId);
                                                  return (
                                                    <Fragment key={binding.bindingId}>
                                                      {index > 0 && tr("、", ", ")}
                                                      {open ? (
                                                        <button
                                                          type="button"
                                                          className="pp-conn-live-stat-btn"
                                                          onClick={open}
                                                          title={tr("管理外部消息策略", "Manage channel policies")}
                                                        >
                                                          {binding.agentName}
                                                        </button>
                                                      ) : binding.agentName}
                                                    </Fragment>
                                                  );
                                                })
                                              )}
                                            </span>
                                          ) : (
                                            <span className="pp-conn-live-stat">
                                              ·{" "}
                                              {primaryPartner ? (
                                                <button
                                                  type="button"
                                                  className="pp-conn-live-stat-btn"
                                                  onClick={() => setChannelsViewOpen(true)}
                                                  title={tr("前往配置消息频道与授权", "Configure channel policies and access")}
                                                >
                                                  {tr("仅账号桥接 · 配置频道", "Account bridge only · Configure")}
                                                </button>
                                              ) : tr("仅账号桥接", "Account bridge only")}
                                            </span>
                                          )}
                                          {isRemoteApprovalTarget && (
                                            <span className="pp-conn-live-stat">· {tr("手机审批通知", "Mobile Approval Notifications")}</span>
                                          )}
                                          {!isRemoteApprovalTarget && hasOwnerDm && (
                                            <span className="pp-conn-live-stat">· {tr("本人私聊已就绪", "Owner DM ready")}</span>
                                          )}
                                        </>
                                      )}
                                    </div>
                                  </div>
                                </div>

                                <div className="kplugin-item-trail kplugin-conn-trail">
                                  <div className="kplugin-item-actions">
                                    {!unavailable && (
                                      <>
                                        <button
                                          type="button"
                                          className="kplugin-act-btn"
                                          disabled={epBusy}
                                          onClick={() => { void conn.handleSync(endpoint.id); }}
                                        >
                                          {accountView?.syncLabel(tr) ?? (conn.catalogByPlatform.get(endpoint.platform)?.role === "feed"
                                            ? tr("同步", "Sync")
                                            : tr("重连", "Reconnect"))}
                                        </button>
                                        <button
                                          type="button"
                                          className="kplugin-act-btn is-primary"
                                          disabled={epBusy}
                                          onClick={() => conn.openEditModal(endpoint)}
                                        >
                                          {tr("配置", "Configure")}
                                        </button>
                                      </>
                                    )}
                                    <button
                                      type="button"
                                      className="kplugin-act-btn is-danger"
                                      disabled={epBusy}
                                      onClick={() => conn.requestDelete(item)}
                                    >
                                      {tr("删除", "Delete")}
                                    </button>
                                  </div>
                                  <span className="kplugin-trail-sep" aria-hidden="true" />
                                  <Switch
                                    checked={!unavailable && endpoint.enabled}
                                    disabled={unavailable || epBusy}
                                    onChange={(e) => { void conn.handleToggle(endpoint.id, e.target.checked); }}
                                    aria-label={tr("切换账号 {name}", "Toggle account {name}", { name: endpoint.label })}
                                  />
                                </div>
                              </div>
                              {lastError && endpoint.enabled && !unavailable && (
                                <div className="pp-conn-warn-banner">
                                  {tr("最近异常：{error}", "Last error: {error}", { error: lastError })}
                                </div>
                              )}
                            </div>
                          );
                        })}
                        {pluginStandaloneAccounts
                          .filter((entry) => entry.identity?.connected || entry.identity?.error || entry.identity?.reauthorize || entry.identity?.pending)
                          .map((entry) => {
                            const { identity, account: mcpAcc } = entry;
                            const mcpState = !plugin.enabled
                              ? "offline"
                              : (identity?.error || identity?.reauthorize ? "warn" : identity?.connected ? "ready" : "busy");
                            const source = identity?.source === "codex" ? "Codex" : "Keyline";
                            return (
                              <div key={entry.plugin.slug + ":" + mcpAcc.id} className="kplugin-conn-row-wrap">
                                <div className="kplugin-conn-row">
                                  <div className="kplugin-conn-row-lead">
                                    <span className="kplugin-conn-dot" data-state={mcpState} aria-hidden="true" />
                                    <div className="kplugin-conn-row-copy">
                                      <div className="kplugin-conn-row-head">
                                        <span className="kplugin-conn-row-name">{mcpAcc.title || plugin.manifest.name}</span>
                                        <span className="pp-skill-source">MCP</span>
                                      </div>
                                      <div className="kplugin-conn-row-sub">
                                        <span className="pp-conn-status-text" data-state={mcpState}>
                                          {!plugin.enabled
                                            ? tr("插件已停用", "Plugin disabled")
                                            : identity?.pending
                                              ? tr("请在浏览器完成授权", "Finish authorization in browser")
                                              : identity?.error || identity?.reauthorize
                                                ? tr("连接异常", "Connection issue")
                                                : tr("已连接", "Connected")}
                                        </span>
                                        {identity?.accountLabel && <span className="pp-conn-live-stat">· {identity.accountLabel}</span>}
                                        <span className="pp-conn-live-stat">· {source}</span>
                                      </div>
                                    </div>
                                  </div>
                                  <div className="kplugin-item-trail kplugin-conn-trail">
                                    <div className="kplugin-item-actions">
                                      <button
                                        type="button"
                                        className="kplugin-act-btn is-primary"
                                        disabled={!plugin.enabled}
                                        onClick={() => conn.openStandaloneModal(entry.plugin.slug, mcpAcc.id)}
                                      >
                                        {identity?.connected ? tr("配置", "Configure") : tr("修复", "Fix")}
                                      </button>
                                    </div>
                                  </div>
                                </div>
                                {identity?.error && (
                                  <div className="pp-conn-warn-banner">{identity.error}</div>
                                )}
                              </div>
                            );
                          })}
                      </div>
                    )}

                    {hasError && (
                      <div className="kplugin-item-error">
                        {tr("最近异常：{error}", "Last error: {error}", { error: plugin.lastError || plugin.sidecar?.lastError })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {draggingArchive && (
            <div className="kplugin-drop-overlay" aria-hidden="true">
              <span>{tr("松开以审查并导入 .kplugin 插件包", "Drop to review and import .kplugin package")}</span>
            </div>
          )}
        </div>
      </div>

      {/* Capability overview when no plugins installed yet */}
      {!loading && plugins.length === 0 && (
        <div className="pp-set-section">
          <div className="pp-set-section-head pp-set-section-head-bar kplugin-section-bar">
            <div className="pp-set-section-title-group">
              <h3>{tr("可扩展能力", "Extensible Capabilities")}</h3>
            </div>
            {onOpenMarketplace && (
              <div className="pp-set-inline-actions">
                <button
                  type="button"
                  className="pp-set-inline-btn"
                  onClick={onOpenMarketplace}
                >
                  {tr("去广场发现 →", "Explore Marketplace →")}
                </button>
              </div>
            )}
          </div>
          <div className="kplugin-cap-grid">
            {capabilityOverview.map((item) => (
              <div key={item.kind} className="kplugin-cap-tile">
                <div className="kplugin-cap-tile-head">
                  <span className="kplugin-cap-icon" aria-hidden="true">
                    <CapabilityIcon kind={item.kind} />
                  </span>
                  <div className="kplugin-cap-titles">
                    <span className="kplugin-cap-title">{item.title}</span>
                    <span className="kplugin-cap-badge">{item.badge}</span>
                  </div>
                </div>
                <p className="kplugin-cap-desc">{item.description}</p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Subtle marketplace link footer when plugins are already installed */}
      {!loading && plugins.length > 0 && onOpenMarketplace && (
        <div className="kplugin-footer-row">
          <span>
            {isEn ? (
              <>Drag and drop a <code>.kplugin</code> file above to upgrade, or visit the Marketplace for more official and community plugins.</>
            ) : (
              <>支持将 <code>.kplugin</code> 拖拽到上方卡片升级，或前往广场发现更多官方与社区插件。</>
            )}
          </span>
          <button
            type="button"
            className="pp-set-inline-btn"
            onClick={onOpenMarketplace}
          >
            {tr("去广场发现 →", "Explore Marketplace →")}
          </button>
        </div>
      )}

      {/* Import / Upgrade .kplugin Review Modal */}
      <Modal
        open={Boolean(importPreview)}
        className="agent-form-modal kplugin-install-modal"
        onPointerDown={(event) => {
          modalBackdropDownRef.current = event.target === event.currentTarget;
        }}
        onClick={(event) => {
          if (modalBackdropDownRef.current && event.target === event.currentTarget) {
            handleCloseImportModal();
          }
          modalBackdropDownRef.current = false;
        }}
        onCancel={handleCloseImportModal}
        title={importPreview ? (() => {
          const importVerState = resolvePluginVersionState(importPreview.version, importPreview.existingVersion);
          const modalTitle = importVerState === "upgrade"
            ? tr("升级插件：{name}", "Upgrade Plugin: {name}", { name: importPreview.name })
            : importVerState === "up_to_date"
              ? tr("重装插件：{name}", "Reinstall Plugin: {name}", { name: importPreview.name })
              : importVerState === "local_newer"
                ? tr("降级插件：{name}", "Downgrade Plugin: {name}", { name: importPreview.name })
                : tr("安装插件：{name}", "Install Plugin: {name}", { name: importPreview.name });
          return (
            <ModalTitleWithClose
              title={modalTitle}
              closeLabel={tr("关闭", "Close")}
              onClose={handleCloseImportModal}
            />
          );
        })() : ""}
        actions={importPreview ? (() => {
          const importVerState = resolvePluginVersionState(importPreview.version, importPreview.existingVersion);
          const confirmLabel = importVerState === "upgrade"
            ? tr("确认升级并启用", "Upgrade & Enable")
            : importVerState === "up_to_date"
              ? tr("确认覆盖重装", "Reinstall & Enable")
              : importVerState === "local_newer"
                ? tr("确认降级安装", "Downgrade & Enable")
                : tr("授权并安装", "Authorize & Install");
          return (
            <>
              <Button
                variant="text"
                disabled={installing}
                onClick={handleCloseImportModal}
              >
                {tr("取消", "Cancel")}
              </Button>
              <Button
                variant="filled"
                disabled={installing}
                onClick={() => { void handleConfirmImport(); }}
              >
                {installing ? tr("正在安装…", "Installing…") : confirmLabel}
              </Button>
            </>
          );
        })() : undefined}
      >
        {importPreview && (() => {
          const displayPerms = normalizeDisplayPermissions(importPreview.permissions);
          const formatLabel = importPreview.format === "kplugin-zip-v1"
            ? tr("插件包 (.kplugin)", "Package (.kplugin)")
            : tr("本地开发目录", "Local Dev Folder");
          const contribTags = summarizePreviewContributions(importPreview.contributionSummary, tr);
          const importMinAppVersion = extractMinAppVersion({
            minAppVersion: importPreview.minAppVersion,
            enginesKeyline: importPreview.enginesKeyline,
          });
          const iconSrc = importPreview.iconDataUrl || makeExtensionMonogramSvg(importPreview.shortName || importPreview.name);
          return (
            <div className="kplugin-review-body">
              <div className="kplugin-review-hero">
                <img
                  className="kplugin-review-icon"
                  src={iconSrc}
                  alt=""
                  draggable={false}
                />
                <div className="kplugin-review-head">
                  <div className="kplugin-review-title-row">
                    <span className="kplugin-review-title">{importPreview.name}</span>
                    <span className="kplugin-review-ver">
                      {importPreview.isUpgrade
                        ? `v${importPreview.existingVersion} → v${importPreview.version}`
                        : `v${importPreview.version}`}
                    </span>
                  </div>
                  <div className="kplugin-review-meta">
                    <span>{importPreview.slug}</span>
                    {importPreview.author && <span>· {importPreview.author}</span>}
                    <span>
                      · {tr(
                        "{count} 个文件（{size}）",
                        importPreview.fileCount === 1 ? "{count} file ({size})" : "{count} files ({size})",
                        { count: importPreview.fileCount, size: formatExtensionBytes(importPreview.totalBytes) },
                      )}
                    </span>
                  </div>
                  <div className="kplugin-review-tags">
                    <span className="kplugin-review-tag">{formatLabel}</span>
                    <span className="kplugin-review-tag">{importPreview.category}</span>
                    {importMinAppVersion && (
                      <span
                        className="kplugin-review-tag"
                        data-tone={!satisfiesVersionRequirement(KEYLINE_APP_VERSION, importMinAppVersion) ? "warn" : undefined}
                      >
                        {formatMinAppVersionLabel(importMinAppVersion)}
                      </span>
                    )}
                    {importPreview.checksumVerified && (
                      <span className="kplugin-review-tag" data-tone="ok">{tr("SHA-256 校验通过", "SHA-256 Verified")}</span>
                    )}
                    {importPreview.riskLevel === "elevated" && (
                      <span className="kplugin-review-tag" data-tone="warn">{tr("高权限能力", "Elevated Permissions")}</span>
                    )}
                    {contribTags.map((tag) => (
                      <span key={tag} className="kplugin-review-tag">{tag}</span>
                    ))}
                  </div>
                </div>
              </div>

              <p className="kplugin-review-desc">{importPreview.tagline}</p>
              {importPreview.publisherFingerprint && (
                <p className="kplugin-review-desc" style={{overflowWrap:"anywhere"}}>
                  {tr("签名已验证。首次安装请向发布者核对公钥指纹。", "Valid signature. On first install, check the key fingerprint with the publisher.")}
                  {" "}<code>{importPreview.publisherFingerprint}</code>
                </p>
              )}
              {!!importPreview.addedPermissions?.length && (
                <p role="alert" className="kplugin-callout" data-tone="warning">
                  {tr("确认升级将新增以下权限", "Approving this upgrade adds the following permissions")}
                  {" · "}{importPreview.addedPermissions.map(p => getPluginPermissionLabel(p,tr)).join(" · ")}
                </p>
              )}

              {importPreview.isUpgrade && (() => {
                const importVerState = resolvePluginVersionState(importPreview.version, importPreview.existingVersion);
                const calloutTone = importVerState === "local_newer" || importPreview.upgradeImpact ? "warn" : "info";
                const calloutTitle = importVerState === "upgrade"
                  ? tr("原地升级", "In-Place Upgrade")
                  : importVerState === "up_to_date"
                    ? tr("同版本覆盖重装", "Reinstall Same Version")
                    : tr("版本回退提醒", "Version Downgrade Notice");
                const calloutCopy = importVerState === "upgrade"
                  ? tr(
                      "将从 v{from} 升级到 v{to}。既有配置、{store}凭据与隔离数据目录将保留。",
                      "Upgrading from v{from} to v{to}. Existing settings, {store} credentials, and isolated data remain intact.",
                      { from: importPreview.existingVersion, to: importPreview.version, store: osCredentialStoreShort() },
                    )
                  : importVerState === "up_to_date"
                    ? tr(
                        "本地已安装相同版本 v{to}。继续将覆盖更新插件代码包，既有配置与隔离数据目录完整保留。",
                        "Version v{to} is already installed locally. Continuing will overwrite the plugin package while keeping settings and isolated data intact.",
                        { to: importPreview.version },
                      )
                    : tr(
                        "本地已安装更高版本 v{from}，当前导入包为旧版本 v{to}。确认后将回退插件代码包，配置与数据目录将保留。",
                        "Local v{from} is newer than this package (v{to}). Confirming will downgrade the plugin code while preserving settings and data.",
                        { from: importPreview.existingVersion, to: importPreview.version },
                      );
                return (
                  <div className="kplugin-callout" data-tone={calloutTone}>
                    <div className="kplugin-callout-head">
                      <CalloutAlertIcon tone={calloutTone} />
                      <span>{calloutTitle}</span>
                    </div>
                    <div className="kplugin-callout-copy">{calloutCopy}</div>
                    <PluginUpgradeImpact preview={importPreview} />
                  </div>
                );
              })()}

              {importPreview.riskNotice && (
                <div className="kplugin-callout" data-tone="warn">
                  <div className="kplugin-callout-head">
                    <CalloutAlertIcon tone="warn" />
                    <span>{tr("安全与风控提示", "Security & Risk Notice")}</span>
                  </div>
                  <div className="kplugin-callout-copy">{importPreview.riskNotice}</div>
                </div>
              )}

              <div className="kplugin-review-section">
                <div className="kplugin-review-section-title">{tr("申请权限", "Requested Permissions")}</div>
                <div className="kplugin-review-perms">
                  {displayPerms.map((perm) => {
                    const meta = KEYLINE_PLUGIN_PERMISSION_LABELS[perm];
                    return (
                      <span
                        key={perm}
                        className="kplugin-review-perm"
                        data-elevated={meta?.elevated || importPreview.elevatedPermissions.includes(perm) || undefined}
                      >
                        {getPluginPermissionLabel(perm, tr)}
                      </span>
                    );
                  })}
                </div>
              </div>

              {importPreview.supportsSidecar && importPreview.sidecarCommand && (
                <div className="kplugin-callout" data-tone="info">
                  <div className="kplugin-callout-head">
                    <CalloutAlertIcon tone="info" />
                    <span>{tr("托管后台服务（Sidecar）", "Managed Background Service (Sidecar)")}</span>
                  </div>
                  <div className="kplugin-callout-copy">
                    {importPreview.sidecarDetached
                      ? tr(
                          "该插件声明了受控 Sidecar 后台服务（支持独立保活），按能力生命周期自动托管，不会开放任意 Shell。",
                          "This plugin declares a managed Sidecar background service (supports independent keep-alive), automatically managed by lifecycle without opening arbitrary shell access.",
                        )
                      : tr(
                          "该插件声明了受控 Sidecar 后台服务，按能力生命周期自动托管，不会开放任意 Shell。",
                          "This plugin declares a managed Sidecar background service, automatically managed by lifecycle without opening arbitrary shell access.",
                        )}
                  </div>
                  <div className="kplugin-callout-code-row">
                    <span className="kplugin-review-section-title">{tr("声明命令：", "Command:")}</span>
                    <code className="kplugin-code">{importPreview.sidecarCommand}</code>
                    {importPreview.sidecarInstallPackage && importPreview.sidecarInstallManager && (
                      <>
                        <span className="kplugin-review-section-title">{tr("· 支持一键安装：", "· One-Click Install:")}</span>
                        <code className="kplugin-code">
                          {importPreview.sidecarInstallManager} · {importPreview.sidecarInstallPackage}
                        </code>
                      </>
                    )}
                  </div>
                </div>
              )}

              <div className="kplugin-review-footnote">
                {isEn ? (
                  <>Plugins run in an isolated subprocess host. Persistent data is stored in <code>plugins-data/{importPreview.slug}</code>, and connector credentials are encrypted in the {osCredentialStoreInline()}.</>
                ) : (
                  <>插件运行于独立子进程宿主，持久化数据隔离托管在 <code>plugins-data/{importPreview.slug}</code>，外部连接凭据仅加密写入{osCredentialStoreInline()}。</>
                )}
              </div>
            </div>
          );
        })()}
      </Modal>

      {/* Plugin Detail Modal — Unified App-Store / Marketplace Two-Column Sheet */}
      <Modal
        open={Boolean(detailPlugin)}
        className="kl-market-detail-modal kplugin-detail-modal"
        onPointerDown={(event) => {
          detailBackdropDownRef.current = event.target === event.currentTarget;
        }}
        onClick={(event) => {
          if (detailBackdropDownRef.current && event.target === event.currentTarget) {
            setDetailSlug(null);
          }
          detailBackdropDownRef.current = false;
        }}
        onCancel={() => setDetailSlug(null)}
        title={detailPlugin ? detailPlugin.manifest.name : tr("插件详情", "Plugin Details")}
      >
        {detailPlugin && (() => {
          const m = detailPlugin.manifest;
          const c = m.contributes;
          const hasIconImage = Boolean(detailPlugin.iconDataUrl);
          const iconSrc = detailPlugin.iconDataUrl || makeExtensionMonogramSvg(m.shortName || m.name);
          const displayPerms = normalizeDisplayPermissions(m.runtime.permissions);
          const capCount = countPluginCapabilities(m);
          const primaryPlatform = detailPlugin.connectorPlatforms?.[0];
          const sidecarTarget = sidecarTargetFromPluginRecord(detailPlugin);
          const sidecarInstalling = isSidecarRunning(installSnapshot, detailPlugin.slug);
          const sidecarQueued = isSidecarQueued(installSnapshot, detailPlugin.slug);
          const sidecarBadge = detailPlugin.sidecar?.configured
            ? formatSidecarStatusLabel(detailPlugin.sidecar, sidecarInstalling, sidecarQueued, tr)
            : null;
          const hasError = Boolean(detailPlugin.lastError || detailPlugin.sidecar?.lastError);
          const isBusy = busySlug === detailPlugin.slug;
          const cleanedMarkdown = detailReadme.markdown
            ? stripLeadingDuplicateTitle(detailReadme.markdown, m.name)
            : null;
          const detailMinAppVersion = extractMinAppVersion({
            minAppVersion: m.minAppVersion,
            enginesKeyline: m.engines?.keyline,
          });

          return (
            <div className="kl-pd-shell">
              {/* Unified Hero Header */}
              <header className="kl-pd-hero">
                <button
                  type="button"
                  className="kl-pd-close-btn"
                  aria-label={tr("关闭详情", "Close details")}
                  onClick={() => setDetailSlug(null)}
                >
                  <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
                    <path d="M3 3l8 8M11 3l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                  </svg>
                </button>

                <div
                  className="kl-pd-icon"
                  data-has-image={hasIconImage ? "true" : "false"}
                  aria-hidden="true"
                >
                  <img src={iconSrc} alt="" draggable={false} />
                </div>

                <div className="kl-pd-hero-main">
                  <div className="kl-pd-title-row">
                    <h2 className="kl-pd-title">{m.name}</h2>
                    <span
                      className="kl-market-badge"
                      data-tone={detailPlugin.enabled ? "official" : undefined}
                    >
                      {detailPlugin.enabled ? tr("已启用", "Enabled") : tr("已停用", "Disabled")}
                    </span>
                    {sidecarBadge && (
                      <span
                        className="kl-market-badge"
                        data-tone={sidecarBadge.tone === "ok" ? "official" : sidecarBadge.tone}
                      >
                        {sidecarBadge.label}
                      </span>
                    )}
                  </div>

                  <div className="kl-pd-subtitle-meta">
                    <span>{m.category}</span>
                    <span className="kl-pd-dot">·</span>
                    <span>v{m.version}</span>
                    {renderUpdate(detailPlugin, true)}
                    {m.author && (
                      <>
                        <span className="kl-pd-dot">·</span>
                        <span>{m.author}</span>
                      </>
                    )}
                    <span className="kl-pd-dot">·</span>
                    <span>
                      {tr(
                        "{count} 个文件 ({size})",
                        detailPlugin.fileCount === 1 ? "{count} file ({size})" : "{count} files ({size})",
                        { count: detailPlugin.fileCount, size: formatExtensionBytes(detailPlugin.totalBytes) },
                      )}
                    </span>
                  </div>

                  {m.tagline && (
                    <p className="kl-pd-tagline">{m.tagline}</p>
                  )}
                </div>

                <div className="kl-pd-hero-actions">
                  {!detailPlugin.enabled ? (
                    <button
                      type="button"
                      className="kl-pd-primary-btn"
                      disabled={isBusy}
                      onClick={() => void handleToggle(detailPlugin.slug, true)}
                    >
                      {tr("启用插件", "Enable")}
                    </button>
                  ) : sidecarInstalling || sidecarQueued ? (
                    <button
                      type="button"
                      className="kl-pd-primary-btn"
                      onClick={() => runtimeInstallManager.openModal()}
                    >
                      {sidecarInstalling ? tr("查看安装进度", "View Progress") : tr("排队安装中", "Queued")}
                    </button>
                  ) : sidecarTarget && !detailPlugin.sidecar?.installed ? (
                    <button
                      type="button"
                      className="kl-pd-primary-btn"
                      onClick={() => {
                        void runtimeInstallManager.startSidecarInstall(sidecarTarget, { openModal: true });
                      }}
                    >
                      {tr("安装 {command}", "Install {command}", { command: sidecarTarget.command })}
                    </button>
                  ) : primaryPlatform ? (
                    <button
                      type="button"
                      className="kl-pd-primary-btn"
                      onClick={() => {
                        setDetailSlug(null);
                        handleConnectPlatformInline(primaryPlatform);
                      }}
                    >
                      {tr("接入账号", "Connect")}
                    </button>
                  ) : null}

                  <div className="kl-pd-hero-sub-actions">
                    {onSharePlugin && (
                      <button
                        type="button"
                        className="kl-pd-ghost-btn"
                        disabled={isBusy}
                        onClick={() => {
                          setDetailSlug(null);
                          onSharePlugin(detailPlugin.slug);
                        }}
                      >
                        {tr("打包分享", "Share")}
                      </button>
                    )}
                    {detailPlugin.enabled && (
                      <button
                        type="button"
                        className="kl-pd-ghost-btn"
                        disabled={isBusy}
                        onClick={() => void handleToggle(detailPlugin.slug, false)}
                      >
                        {tr("停用", "Disable")}
                      </button>
                    )}
                    <button
                      type="button"
                      className="kl-pd-ghost-btn kplugin-pd-danger-btn"
                      disabled={isBusy}
                      onClick={() => {
                        const target = detailPlugin;
                        setDetailSlug(null);
                        setUninstallPurgeData(false);
                        setConfirmUninstallPlugin(target);
                      }}
                    >
                      {tr("卸载", "Uninstall")}
                    </button>
                  </div>
                </div>
              </header>

              {/* Unified Two-Column Product Body */}
              <div className="kl-pd-body">
                <div className="kl-pd-main">
                  {capCount > 0 && (
                    <div className="kplugin-detail-tabs" role="tablist" aria-label={tr("插件详情标签页", "Plugin detail tabs")}>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={detailTab === "overview"}
                        className="kplugin-detail-tab"
                        data-active={detailTab === "overview" ? "true" : undefined}
                        onClick={() => setDetailTab("overview")}
                      >
                        {tr("介绍与使用说明", "Overview & Guide")}
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={detailTab === "capabilities"}
                        className="kplugin-detail-tab"
                        data-active={detailTab === "capabilities" ? "true" : undefined}
                        onClick={() => setDetailTab("capabilities")}
                      >
                        <span>{tr("能力清单", "Capabilities")}</span>
                        <span className="kplugin-detail-tab-count">{capCount}</span>
                      </button>
                    </div>
                  )}

                  {detailTab === "overview" && (
                    <div className="kplugin-detail-overview">
                      {hasError && (
                        <div className="kl-pd-risk" data-tone="error">
                          <div className="kl-pd-risk-title">{tr("最近异常", "Recent Error")}</div>
                          <div>{detailPlugin.lastError || detailPlugin.sidecar?.lastError}</div>
                        </div>
                      )}

                      {m.riskNotice && (
                        <div className="kl-pd-risk">
                          <div className="kl-pd-risk-title">{tr("使用与风控提示", "Usage & Risk Notice")}</div>
                          <div>{m.riskNotice}</div>
                        </div>
                      )}

                      {detailReadme.loading ? (
                        <div className="kplugin-detail-loading" role="status">
                          {tr("正在加载插件说明文档…", "Loading plugin documentation…")}
                        </div>
                      ) : cleanedMarkdown ? (
                        <div className="kplugin-detail-markdown is-editorial">
                          <AgentMarkdown
                            text={cleanedMarkdown}
                            incomplete={false}
                            onOpenLink={handleOpenExternalLink}
                          />
                        </div>
                      ) : (
                        <div className="kl-pd-desc">
                          <p>{m.tagline || tr("暂无详细说明。", "No detailed description available.")}</p>
                        </div>
                      )}
                    </div>
                  )}

                  {detailTab === "capabilities" && (
                    <div className="kplugin-detail-caps">
                      {!!c.accounts?.length && (
                        <p>{tr("可直接在插件卡片中连接账号并管理操作授权，配套技能可在「扩展能力 → 技能」中查看。", "Connect accounts and manage operation access directly from the plugin card, and view included skills in Extensions → Skills.")}</p>
                      )}
                      {applicationGroups(tr).map(({ key, title }) => c[key]?.length ? (
                        <div key={key} className="kplugin-cap-group">
                          <h4 className="kl-pd-block-heading">{title}</h4>
                          {c[key].map((entry) => (
                            <div key={entry.id} className="kplugin-cap-row">
                              <div className="kplugin-cap-row-head">
                                <span className="kplugin-cap-row-title">{entry.title ?? entry.id}</span>
                                {"risk" in entry && <span className="kplugin-chip">{capabilityRiskLabel(entry.risk)}</span>}
                              </div>
                              {"path" in entry && <div className="kplugin-cap-row-sub">{entry.id}</div>}
                              {"mcpDiscovery" in entry && entry.mcpDiscovery && <div className="kplugin-cap-row-sub">{tr("授权后从 MCP 服务读取可用工具","Available tools are discovered after MCP sign-in")}</div>}
                              {"origins" in entry && <div className="kplugin-cap-row-sub">{entry.origins.join(" · ")}</div>}
                              {"mcpUrl" in entry && entry.mcpUrl && <div className="kplugin-cap-row-sub">{entry.mcpUrl}</div>}
                              {"delivery" in entry && <div className="kplugin-cap-row-sub">{entry.delivery.join(" · ")}</div>}
                            </div>
                          ))}
                        </div>
                      ) : null)}
                      {c.workspacePanels?.length ? (
                        <div className="kplugin-cap-group">
                          <h4 className="kl-pd-block-heading">{tr("工作区面板", "Workspace Panels")}</h4>
                          {c.workspacePanels.map((panel) => (
                            <div key={panel.id} className="kplugin-cap-row">
                              <div className="kplugin-cap-row-head">
                                <span className="kplugin-cap-row-title">{panel.title}</span>
                                <span className="kplugin-chip">{formatPanelSlotLabel(panel.slot, tr)}</span>
                                {panel.shortcut && (
                                  <span className="kplugin-chip is-mono">{formatShortcutDisplay(panel.shortcut)}</span>
                                )}
                              </div>
                              {panel.when && (
                                <div className="kplugin-cap-row-sub">
                                  {tr("触发条件：", "Shown when: ")}<code>{panel.when}</code>
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      ) : null}

                      {c.contextActions?.length ? (
                        <div className="kplugin-cap-group">
                          <h4 className="kl-pd-block-heading">{tr("上下文接管入口", "Context Actions")}</h4>
                          {c.contextActions.map((act) => (
                            <div key={act.id} className="kplugin-cap-row">
                              <div className="kplugin-cap-row-head">
                                <span className="kplugin-cap-row-title">{act.label}</span>
                                <span className="kplugin-chip">{formatActionSlotLabel(act.slot, tr)}</span>
                              </div>
                              {act.when && (
                                <div className="kplugin-cap-row-sub">
                                  {tr("触发条件：", "Shown when: ")}<code>{act.when}</code>
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      ) : null}

                      {c.workspaceHooks?.length ? (
                        <div className="kplugin-cap-group">
                          <h4 className="kl-pd-block-heading">{tr("工作区生命周期钩子", "Workspace Lifecycle Hooks")}</h4>
                          {c.workspaceHooks.map((hook, idx) => (
                            <div key={`${hook.label ?? "hook"}-${idx}`} className="kplugin-cap-row">
                              <div className="kplugin-cap-row-head">
                                <span className="kplugin-cap-row-title">{hook.label || tr("工作区钩子", "Workspace Hook")}</span>
                                {hook.events.map((ev) => (
                                  <span key={ev} className="kplugin-chip is-mono">{ev}</span>
                                ))}
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : null}

                      {c.workspaceDiff?.length ? (
                        <div className="kplugin-cap-group">
                          <h4 className="kl-pd-block-heading">{tr("工作区变更审查", "Workspace Diff Providers")}</h4>
                          {c.workspaceDiff.map((diff) => (
                            <div key={diff.id} className="kplugin-cap-row">
                              <div className="kplugin-cap-row-head">
                                <span className="kplugin-cap-row-title">{diff.label}</span>
                                <span className="kplugin-chip is-mono">{diff.id}</span>
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : null}

                      {c.islandWidgets?.length ? (
                        <div className="kplugin-cap-group">
                          <h4 className="kl-pd-block-heading">{tr("灵动岛扩展组件", "Dynamic Island Widgets")}</h4>
                          {c.islandWidgets.map((widget) => (
                            <div key={widget.id} className="kplugin-cap-row">
                              <div className="kplugin-cap-row-head">
                                <span className="kplugin-cap-row-title">{widget.title}</span>
                                <span className="kplugin-chip is-mono">
                                  {widget.expanded?.ui ?? widget.compact?.kind ?? "alert"}
                                </span>
                                {widget.supportsAlerts && (
                                  <span className="kplugin-chip" data-tone="ok">{tr("支持提醒", "Alerts")}</span>
                                )}
                              </div>
                              {widget.description && (
                                <div className="kplugin-cap-row-sub">{widget.description}</div>
                              )}
                            </div>
                          ))}
                        </div>
                      ) : null}

                      {c.statusBadges?.length ? (
                        <div className="kplugin-cap-group">
                          <h4 className="kl-pd-block-heading">{tr("工作区顶栏徽章", "Header Status Badges")}</h4>
                          {c.statusBadges.map((badge) => (
                            <div key={badge.id} className="kplugin-cap-row">
                              <div className="kplugin-cap-row-head">
                                <span className="kplugin-cap-row-title">{badge.label || badge.id}</span>
                                <span className="kplugin-chip is-mono">{badge.slot}</span>
                              </div>
                              {badge.when && (
                                <div className="kplugin-cap-row-sub">
                                  {tr("显示条件：", "Shown when: ")}<code>{badge.when}</code>
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      ) : null}

                      {c.agentTools?.length ? (
                        <div className="kplugin-cap-group">
                          <h4 className="kl-pd-block-heading">{tr("AI 伙伴工具（MCP）", "AI Partner Tools (MCP)")}</h4>
                          {c.agentTools.map((tool) => (
                            <div key={tool.name} className="kplugin-cap-row">
                              <div className="kplugin-cap-row-head">
                                <code className="kplugin-cap-tool-name">{tool.name}</code>
                                <span className="kplugin-chip" data-tone={tool.riskLevel === "write" ? "warn" : "ok"}>
                                  {tool.riskLevel === "write" ? tr("写入", "Write") : tr("只读", "Read-only")}
                                </span>
                              </div>
                              <div className="kplugin-cap-row-sub">{tool.description}</div>
                            </div>
                          ))}
                        </div>
                      ) : null}

                      {c.projectSettings?.length ? (
                        <div className="kplugin-cap-group">
                          <h4 className="kl-pd-block-heading">{tr("项目设置项", "Project Settings")}</h4>
                          {c.projectSettings.map((section) => (
                            <div key={section.id} className="kplugin-cap-row">
                              <div className="kplugin-cap-row-head">
                                <span className="kplugin-cap-row-title">{section.title}</span>
                                <span className="kplugin-chip">
                                  {tr("{count} 项配置", "{count} fields", { count: section.fields.length })}
                                </span>
                              </div>
                              {section.description && (
                                <div className="kplugin-cap-row-sub">{section.description}</div>
                              )}
                              <ul className="kplugin-cap-field-list">
                                {section.fields.map((field) => (
                                  <li key={field.key}>
                                    <strong>{field.label}</strong>
                                    {field.help ? <span> — {field.help}</span> : null}
                                  </li>
                                ))}
                              </ul>
                            </div>
                          ))}
                        </div>
                      ) : null}

                      {c.connectors?.length ? (
                        <div className="kplugin-cap-group">
                          <h4 className="kl-pd-block-heading">{tr("外部连接器", "External Connectors")}</h4>
                          {c.connectors.map((conn, idx) => (
                            <div key={`${conn.role}-${idx}`} className="kplugin-cap-row">
                              <div className="kplugin-cap-row-head">
                                <span className="kplugin-cap-row-title">{m.name}</span>
                                <span className="kplugin-chip is-mono">{conn.role}</span>
                                {conn.capabilities.supportsGroups && <span className="kplugin-chip">{tr("群聊", "Groups")}</span>}
                                {conn.capabilities.supportsQrOnboarding && <span className="kplugin-chip">{tr("扫码接入", "QR Login")}</span>}
                                {conn.capabilities.supportsRemoteApproval && <span className="kplugin-chip">{tr("远程审批", "Remote Approval")}</span>}
                                {conn.capabilities.supportsMediaDownload && <span className="kplugin-chip">{tr("媒体收发", "Media")}</span>}
                              </div>
                              {conn.configFields?.length ? (
                                <ul className="kplugin-cap-field-list">
                                  {conn.configFields.map((field) => (
                                    <li key={field.key}>
                                      <strong>{field.label}</strong>
                                      {field.help ? <span> — {field.help}</span> : null}
                                    </li>
                                  ))}
                                </ul>
                              ) : null}
                            </div>
                          ))}
                        </div>
                      ) : null}

                      {c.microTools?.length ? (
                        <div className="kplugin-cap-group">
                          <h4 className="kl-pd-block-heading">{tr("小工具", "Micro Tools")}</h4>
                          {c.microTools.map((tool) => (
                            <div key={tool.slug} className="kplugin-cap-row">
                              <div className="kplugin-cap-row-head">
                                <span className="kplugin-cap-row-title">{tool.title}</span>
                                <span className="kplugin-chip is-mono">{tool.slug}</span>
                              </div>
                              <div className="kplugin-cap-row-sub">{tool.description}</div>
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  )}
                </div>

                {/* Right Specification, Runtime & Permissions Inspector Sidebar */}
                <aside className="kl-pd-sidebar">
                  <div className="kl-pd-side-group">
                    <h4 className="kl-pd-block-heading">{tr("安全校验", "Security Checks")}</h4>
                    <div className="kl-pd-check-rows">
                      <div className="kl-pd-check-row">
                        <span
                          className="kl-pd-status-dot"
                          data-tone={detailPlugin.checksumVerified ? "ok" : "warn"}
                        />
                        <span>
                          {detailPlugin.checksumVerified
                            ? tr("SHA-256 校验通过", "SHA-256 checksum verified")
                            : tr("本地开发目录加载", "Loaded from local dev folder")}
                        </span>
                      </div>
                      <div className="kl-pd-check-row">
                        <span className="kl-pd-status-dot" data-tone="accent" />
                        <span>{tr("独立隔离进程 · 可随时停用", "Isolated process · Can be disabled anytime")}</span>
                      </div>
                    </div>
                  </div>

                  <div className="kl-pd-side-group">
                    <h4 className="kl-pd-block-heading">{tr("信息与运行", "Details & Runtime")}</h4>
                    <div className="kl-pd-spec-list">
                      <div className="kl-pd-spec-row">
                        <span className="kl-pd-spec-key">{tr("标识", "Slug")}</span>
                        <span className="kl-pd-spec-val"><code>{detailPlugin.slug}</code></span>
                      </div>
                      {detailMinAppVersion && (
                        <div className="kl-pd-spec-row">
                          <span className="kl-pd-spec-key">{tr("最低版本", "Min Keyline")}</span>
                          <span
                            className="kl-pd-spec-val"
                            data-tone={!satisfiesVersionRequirement(KEYLINE_APP_VERSION, detailMinAppVersion) ? "warn" : undefined}
                          >
                            <code>{formatMinAppVersionLabel(detailMinAppVersion)}</code>
                          </span>
                        </div>
                      )}
                      <div className="kl-pd-spec-row">
                        <span className="kl-pd-spec-key">{tr("运行模式", "Runtime")}</span>
                        <span className="kl-pd-spec-val">
                          {m.runtime.mode === "daemon"
                            ? tr("守护进程 (daemon)", "Daemon process")
                            : m.runtime.mode}
                        </span>
                      </div>
                      <div className="kl-pd-spec-row">
                        <span className="kl-pd-spec-key">{tr("入口脚本", "Entry")}</span>
                        <span className="kl-pd-spec-val"><code>{m.runtime.entry}</code></span>
                      </div>
                      {m.os?.length ? (
                        <div className="kl-pd-spec-row">
                          <span className="kl-pd-spec-key">{tr("支持系统", "Platforms")}</span>
                          <span className="kl-pd-spec-val">{m.os.map(formatOsLabel).join(" / ")}</span>
                        </div>
                      ) : null}
                      <div className="kl-pd-spec-row">
                        <span className="kl-pd-spec-key">{tr("更新时间", "Updated")}</span>
                        <span className="kl-pd-spec-val">{formatPluginDate(detailPlugin.updatedAt, isEn)}</span>
                      </div>
                      {detailPlugin.sidecar?.configured && (
                        <>
                          <div className="kl-pd-spec-row">
                            <span className="kl-pd-spec-key">Sidecar</span>
                            <span className="kl-pd-spec-val">
                              <code>{detailPlugin.sidecar.command}</code>
                            </span>
                          </div>
                          {detailPlugin.sidecar.resolvedPath && (
                            <div className="kl-pd-spec-sub" title={detailPlugin.sidecar.resolvedPath}>
                              {detailPlugin.sidecar.resolvedPath}
                            </div>
                          )}
                        </>
                      )}
                      <div className="kl-pd-spec-row" style={{ alignItems: "center" }}>
                        <span className="kl-pd-spec-key">{tr("本地目录", "Paths")}</span>
                        <div className="kplugin-pd-path-btns">
                          <button
                            type="button"
                            className="kplugin-copy-mini"
                            title={detailPlugin.packageDir}
                            onClick={() => handleCopyPath("pkg", detailPlugin.packageDir)}
                          >
                            {copiedPathKey === "pkg" ? tr("已复制代码", "Copied pkg") : tr("复制代码", "Code")}
                          </button>
                          <button
                            type="button"
                            className="kplugin-copy-mini"
                            title={detailPlugin.dataDir}
                            onClick={() => handleCopyPath("data", detailPlugin.dataDir)}
                          >
                            {copiedPathKey === "data" ? tr("已复制数据", "Copied data") : tr("复制数据", "Data")}
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>

                  {displayPerms.length > 0 && (
                    <div className="kl-pd-side-group">
                      <h4 className="kl-pd-block-heading">
                        {tr("已授权权限 ({count})", "Granted Permissions ({count})", { count: displayPerms.length })}
                      </h4>
                      <div className="kl-pd-perm-list">
                        {displayPerms.map((perm) => {
                          const meta = KEYLINE_PLUGIN_PERMISSION_LABELS[perm];
                          const elevated = Boolean(meta?.elevated);
                          return (
                            <div
                              key={perm}
                              className="kl-pd-perm-item"
                              data-elevated={elevated ? "true" : "false"}
                            >
                              <span
                                className="kl-pd-status-dot"
                                data-tone={elevated ? "warn" : "accent"}
                              />
                              <span>{getPluginPermissionLabel(perm, tr)}</span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </aside>
              </div>
            </div>
          );
        })()}
      </Modal>

      {/* Uninstall Confirmation Modal */}
      <Modal
        open={Boolean(confirmUninstallPlugin)}
        className="agent-form-modal kplugin-uninstall-modal"
        title={confirmUninstallPlugin ? (
          <ModalTitleWithClose
            title={tr("卸载「{name}」", "Uninstall \"{name}\"", { name: confirmUninstallPlugin.manifest.name })}
            closeLabel={tr("关闭", "Close")}
            onClose={() => setConfirmUninstallPlugin(null)}
          />
        ) : tr("卸载插件", "Uninstall Plugin")}
        onPointerDown={(event) => {
          uninstallBackdropDownRef.current = event.target === event.currentTarget;
        }}
        onClick={(event) => {
          if (uninstallBackdropDownRef.current && event.target === event.currentTarget) {
            setConfirmUninstallPlugin(null);
          }
          uninstallBackdropDownRef.current = false;
        }}
        onCancel={() => setConfirmUninstallPlugin(null)}
        actions={confirmUninstallPlugin ? (
          <>
            <Button variant="text" onClick={() => setConfirmUninstallPlugin(null)}>
              {tr("取消", "Cancel")}
            </Button>
            <Button
              variant="filled"
              data-destructive="true"
              onClick={() => { void handleConfirmUninstall(); }}
            >
              {tr("确认卸载", "Uninstall")}
            </Button>
          </>
        ) : undefined}
      >
        {confirmUninstallPlugin && (
          <div className="kplugin-review-body">
            <p className="kplugin-review-desc">
              {isEn ? (
                <>Uninstalling immediately stops the running plugin process and managed Sidecar for &ldquo;{confirmUninstallPlugin.manifest.name}&rdquo; (<code>{confirmUninstallPlugin.slug}</code>).</>
              ) : (
                <>卸载后会立即停止「{confirmUninstallPlugin.manifest.name}」（<code>{confirmUninstallPlugin.slug}</code>）正在运行的插件进程与托管 Sidecar。</>
              )}
            </p>
            <label className="kplugin-delete-checkbox">
              <input
                type="checkbox"
                checked={uninstallPurgeData}
                onChange={(e) => setUninstallPurgeData(e.target.checked)}
              />
              <span>
                {isEn ? (
                  <>Also delete local cache and managed dependencies in the plugin private data folder (<code>plugins-data/{confirmUninstallPlugin.slug}</code>)</>
                ) : (
                  <>同时删除插件私有数据目录（<code>plugins-data/{confirmUninstallPlugin.slug}</code>）中的本地缓存与内置依赖</>
                )}
              </span>
            </label>
          </div>
        )}
      </Modal>
      {conn.modals}
    </section>
  );
}
