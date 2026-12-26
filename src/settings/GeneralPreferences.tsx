import { emit, listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { version as bundledVersion } from "../../package.json";
import type { AppUpdateCheckResult, DiagnosticBundleExportResult } from "../../packages/agent/diagnostics-updater.ts";
import type { OtaCheckResult } from "../../packages/agent/ota-updater.ts";
import type { HostRuntimeInfo } from "../../packages/agent/protocol.ts";
import { Button } from "../../packages/ui/index.js";
import { useNotice } from "../shared/FloatingNotice";
import { usePlatformCapabilities } from "../shared/platform-capabilities";
import { parseRunningSendMode } from "../shared/running-send-mode";
import { useRunningSendMode } from "../shared/use-running-send-mode";
import {
  useI18n,
  type LocalePreference,
  type ResolvedLocale,
} from "../shared/i18n";
import { SettingsGroup, SettingsInput, SettingsRow, SettingsSelect, SettingsSwitch } from "./controls";
import { downloadZip } from "./settings-download";

function formatLocaleName(locale: ResolvedLocale, uiIsEn: boolean): string {
  if (locale === "zh-CN") {
    return uiIsEn ? "Simplified Chinese (简体中文)" : "简体中文";
  }
  return uiIsEn ? "English" : "English（英文）";
}

function LanguageSettings() {
  const { preference, systemLocale, isEn, tr, setPreference } = useI18n();
  const [saving, setSaving] = useState(false);

  const handleChange = async (next: LocalePreference) => {
    if (saving || next === preference) return;
    setSaving(true);
    try {
      await setPreference(next);
    } finally {
      setSaving(false);
    }
  };

  const systemLocaleLabel = formatLocaleName(systemLocale, isEn);
  const selectedLabel = preference === "system"
    ? tr("跟随系统（{lang}）", "Follow System ({lang})", { lang: systemLocaleLabel })
    : preference === "zh-CN"
      ? "简体中文"
      : "English";

  return (
    <SettingsGroup data-settings-target="language" title={tr("语言与地区", "Language & Region")}>
      <SettingsRow
        label={tr("界面语言", "Display Language")}
        htmlFor="keyline-locale-select"
        description={tr(
          "切换后立即生效，无需重启。",
          "Changes apply immediately without restarting.",
        )}
      >
        <SettingsSelect
          id="keyline-locale-select"
          aria-label={tr("选择界面语言", "Choose display language")}
          value={preference}
          selectedLabel={selectedLabel}
          disabled={saving}
          onChange={(e) => {
            void handleChange(e.target.value as LocalePreference);
          }}
        >
          <option value="system">
            {tr("跟随系统（{lang}）", "Follow System ({lang})", { lang: systemLocaleLabel })}
          </option>
          <option value="zh-CN">简体中文</option>
          <option value="en-US">English</option>
        </SettingsSelect>
      </SettingsRow>
    </SettingsGroup>
  );
}

interface AutostartStatus {
  supported: boolean;
  enabled: boolean;
  requiresApproval: boolean;
  reason?: string;
}

type HelpSettings = { orgId: string; scope: string; mode: "off" | "smart" | "prepare"; muted: number };

function ProactiveSettings() {
  const { tr } = useI18n();
  const [settings, setSettings] = useState<HelpSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const showError = useNotice("error");
  useEffect(() => {
    let active = true;
    void invoke<HelpSettings | null>("agent_workspace_rpc", { method: "proactive_settings", args: {} })
      .then(result => { if (active) setSettings(result); }).catch(() => {});
    return () => { active = false; };
  }, []);
  if (!settings) return null;
  const { orgId, scope, mode, muted } = settings;
  const update = async (change: { mode?: string; reset?: boolean }) => {
    if (busy) return;
    setBusy(true);
    try {
      const result = await invoke<HelpSettings | null>("agent_workspace_rpc", {
        method: "proactive_settings", args: { orgId, scope, ...change },
      });
      if (!result) throw Error();
      setSettings(result);
      await emit("proactive-preferences-changed").catch(() => {});
    } catch {
      showError(tr("无法更新，请重新打开设置", "Reopen settings to try again"));
    } finally {
      setBusy(false);
    }
  };
  const labels = { smart: tr("适时建议", "Suggest occasionally"), prepare: tr("展开草稿", "Show drafts"), off: tr("关闭", "Off") };
  return <SettingsGroup data-settings-target="proactive-help" title={tr("主动帮助", "Proactive help")}>
    <SettingsRow label={tr("完成后的建议", "Suggestions after completion")} description={
      mode === "off" ? tr("当前工作区不再主动提示复用。你仍可直接要求伙伴创建。", "Reuse suggestions are off in this workspace. You can still ask a partner directly.")
        : mode === "smart" ? tr("在当前工作区重复做相似的事时，偶尔在结果下提示如何复用。", "Occasionally suggest ways to reuse repeated work in this workspace.")
        : tr("在当前工作区更常展开可编辑的草稿，保存或启用前仍需确认。", "Show editable drafts more often in this workspace. Saving and enabling still require confirmation.")
    }>
      <SettingsSelect aria-label={tr("主动帮助", "Proactive help")} value={mode} disabled={busy} selectedLabel={labels[mode]}
        onChange={event => void update({ mode: event.target.value })}>
        {Object.entries(labels).map(([id, label]) => <option value={id} key={id}>{label}</option>)}
      </SettingsSelect>
    </SettingsRow>
    {muted > 0 && <SettingsRow label={tr("已隐藏的建议（{n}）", "Hidden suggestions ({n})", {n: muted})}
      description={tr("清除当前工作区的忽略记录和提醒间隔，保留上方设置。", "Clear dismissals and quiet periods in this workspace without changing the setting above.")}>
      <Button variant="capsule" size="small" disabled={busy} onClick={() => void update({ reset: true })}>
        {tr("清除记录", "Clear history")}
      </Button>
    </SettingsRow>}
  </SettingsGroup>;
}

function BehaviorSettings() {
  const { tr } = useI18n();
  const caps = usePlatformCapabilities();
  const isMac = caps.platform === "macos" || (typeof navigator !== "undefined" && navigator.platform.toLowerCase().includes("mac"));
  const [autostart, setAutostart] = useState<AutostartStatus | null>(null);
  const [autostartSaving, setAutostartSaving] = useState(false);
  const [autostartError, setAutostartError] = useState("");

  const [defaultRunningSendMode, setDefaultRunningSendMode] = useRunningSendMode();
  const altSendShortcut = isMac ? tr("⌘+回车", "⌘+Enter") : tr("Ctrl+回车", "Ctrl+Enter");

  useEffect(() => {
    let mounted = true;
    void invoke<AutostartStatus>("autostart_status")
      .then((loaded) => {
        if (mounted) setAutostart(loaded);
      })
      .catch(() => {
        if (mounted) setAutostart({ supported: false, enabled: false, requiresApproval: false });
      });
    return () => {
      mounted = false;
    };
  }, []);

  async function toggleAutostart(nextEnabled: boolean) {
    if (!autostart?.supported || autostartSaving) return;
    setAutostartSaving(true);
    setAutostartError("");
    try {
      const saved = await invoke<AutostartStatus>("set_autostart_enabled", { enabled: nextEnabled });
      setAutostart(saved);
    } catch (failure) {
      setAutostartError(typeof failure === "string" ? failure : tr("无法更新开机自启动设置。", "Unable to update Launch at Login setting."));
    } finally {
      setAutostartSaving(false);
    }
  }

  return (
    <SettingsGroup title={tr("启动与发送", "Startup & Sending")}>
      <SettingsRow
        data-settings-target="startup"
        label={tr("开机自动启动 Keyline", "Launch Keyline at Login")}
        description={autostart?.reason ?? (autostart?.supported === false
          ? tr("当前环境无法设置开机启动。", "Launch at login is unavailable in this environment.")
          : tr(
            "登录系统后自动在后台启动，确保全局快捷键、定时自动化和文件夹监听随时就绪。",
            "Start automatically in the background at login so global hotkeys, scheduled Automations, and folder watchers stay ready.",
          ))}
      >
        <SettingsSwitch
          checked={autostart?.enabled ?? false}
          disabled={!autostart?.supported || autostartSaving}
          aria-label={tr("开机自动启动 Keyline", "Launch Keyline at login")}
          onChange={(event) => { void toggleAutostart(event.target.checked); }}
        />
      </SettingsRow>
      {autostartError && <p className="settings-error keyline-error-text" role="alert">{autostartError}</p>}
      <SettingsRow
        data-settings-target="running-send"
        label={tr("运行中默认发送方式", "Default Send Behavior While Running")}
        description={defaultRunningSendMode === "queue"
          ? tr(
              "任务进行中按回车默认排队等待，按 {shortcut} 立即插入。",
              "While a task is running, press Enter to queue your message, or {shortcut} to insert immediately.",
              { shortcut: altSendShortcut },
            )
          : tr(
              "任务进行中按回车默认立即插入（支持实时插话时直接注入，否则中止当前步并无缝续接），按 {shortcut} 排队等待。",
              "While a task is running, press Enter to insert immediately (injects live if supported, otherwise interrupts the current step and continues seamlessly), or {shortcut} to queue.",
              { shortcut: altSendShortcut },
            )}
      >
        <SettingsSelect
          aria-label={tr("运行中默认发送方式", "Default send behavior while running")}
          value={defaultRunningSendMode}
          selectedLabel={defaultRunningSendMode === "queue" ? tr("排队等待", "Queue") : tr("立即插入", "Insert Immediately")}
          onChange={(event) => {
            setDefaultRunningSendMode(parseRunningSendMode(event.target.value));
          }}
        >
          <option value="queue">{tr("排队等待（默认）", "Queue (Default)")}</option>
          <option value="insert">{tr("立即插入", "Insert Immediately")}</option>
        </SettingsSelect>
      </SettingsRow>
    </SettingsGroup>
  );
}

function getDeeplinkExamples(trFn: ReturnType<typeof useI18n>["tr"]) {
  return [
    {
      id: "task",
      label: trFn("通过链接派发新任务", "Dispatch a new task via link"),
      cmd: trFn(
        "keyline://task?text=整理本周接口变更并输出发布清单",
        "keyline://task?text=Summarize this week's API changes and draft a release checklist",
      ),
    },
    {
      id: "run",
      label: trFn("通过链接运行指定快捷指令", "Run a specific Quick Action via link"),
      cmd: trFn(
        "keyline://run?playbook=daily-brief&param_topic=研发进展",
        "keyline://run?playbook=daily-brief&param_topic=Engineering Updates",
      ),
    },
  ];
}

interface BridgeInfo {
  running: boolean;
  version?: string;
  updateFeedUrl?: string;
}

function AboutSettings() {
  const { tr } = useI18n();
  const showNotice = useNotice();
  const setError = useNotice("error");
  const [bridge, setBridge] = useState<BridgeInfo>();
  const [developerOpen, setDeveloperOpen] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);
  const [updateFeedUrl, setUpdateFeedUrl] = useState<string>();
  const [updateCheckResult, setUpdateCheckResult] = useState<AppUpdateCheckResult>();
  const [hostInfo, setHostInfo] = useState<HostRuntimeInfo>();
  const [otaResult, setOtaResult] = useState<OtaCheckResult>();
  const [applyingOta, setApplyingOta] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [exporting, setExporting] = useState(false);
  const appVersion = hostInfo?.activeUiVersion ?? bridge?.version ?? updateCheckResult?.currentVersion ?? bundledVersion;

  useEffect(() => {
    void invoke<BridgeInfo>("agent_workspace_rpc", { method: "cli_bridge_status", args: {} })
      .then(setBridge)
      .catch(() => {});
    void invoke<HostRuntimeInfo>("host_runtime_info")
      .then(setHostInfo)
      .catch(() => {});
    const unlistenPromise = listen<HostRuntimeInfo>("ota-state-changed", (event) => {
      if (event.payload) setHostInfo(event.payload);
    }).catch(() => undefined);
    return () => {
      void unlistenPromise.then((unlisten) => unlisten?.());
    };
  }, []);

  const handleCopy = (cmd: string) => {
    void navigator.clipboard.writeText(cmd).then(() => {
      setCopiedCmd(cmd);
      window.setTimeout(() => setCopiedCmd((c) => (c === cmd ? null : c)), 1600);
    }).catch(() => {});
  };

  const handleCheckAppUpdate = async () => {
    if (checkingUpdate) return;
    setCheckingUpdate(true);
    setError("");
    try {
      if (hostInfo?.otaEnabled) {
        const ota = await invoke<OtaCheckResult>("agent_workspace_rpc", {
          method: "ota_check_and_stage",
          args: {
            autoStage: true,
            ...(updateFeedUrl && /^https?:\/\//i.test(updateFeedUrl.trim())
              ? { origin: new URL(updateFeedUrl.trim()).origin }
              : {}),
          },
        });
        setOtaResult(ota);
        void invoke<HostRuntimeInfo>("host_runtime_info").then(setHostInfo).catch(() => {});
        if (ota.status === "staged" || ota.status === "up_to_date") {
          setUpdateCheckResult(undefined);
          return;
        }
      }
      const result = await invoke<AppUpdateCheckResult>("agent_workspace_rpc", {
        method: "app_update_check",
        // An omitted feed uses the saved URL. Do not clear it while bridge info is loading.
        args: updateFeedUrl === undefined ? {} : { feedUrl: updateFeedUrl.trim() },
      });
      setUpdateCheckResult(result);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("检查版本更新失败。", "Failed to check for updates."));
    } finally {
      setCheckingUpdate(false);
    }
  };

  const handleApplyOta = async () => {
    if (applyingOta) return;
    setApplyingOta(true);
    setError("");
    try {
      const uiOnly = Boolean(hostInfo?.pendingUiVersion && !hostInfo?.pendingRuntimeVersion);
      if (uiOnly) {
        const next = await invoke<HostRuntimeInfo>("ota_apply_ui_reload");
        setHostInfo(next);
      } else {
        await invoke("agent_workspace_rpc", { method: "ota_apply_now", args: {} });
        showNotice(tr("正在平滑重启后台并应用热更新…", "Restarting background runtime and applying update…"));
      }
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("应用热更新失败。", "Failed to apply update."));
    } finally {
      setApplyingOta(false);
    }
  };

  const handleChannelChange = async (nextChannel: "stable" | "canary") => {
    try {
      const next = await invoke<HostRuntimeInfo>("ota_set_channel", { channel: nextChannel });
      setHostInfo(next);
      setOtaResult(undefined);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("切换更新通道失败。", "Failed to switch update channel."));
    }
  };

  const handleRollbackEmbedded = async () => {
    try {
      const next = await invoke<HostRuntimeInfo>("ota_rollback_to_embedded");
      setHostInfo(next);
      setOtaResult(undefined);
      showNotice(tr("已恢复为安装包内置基线版本。", "Restored to bundled baseline version."));
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("恢复内置版本失败。", "Failed to restore bundled baseline."));
    }
  };

  const handleExportDiagnostics = async () => {
    if (exporting) return;
    setExporting(true);
    setError("");
    showNotice("");
    try {
      const result = await invoke<DiagnosticBundleExportResult>("agent_workspace_rpc", {
        method: "app_diagnostics_export",
        args: {},
      });
      downloadZip(result);
      showNotice(tr("已导出 {filename}（{size} KB）", "Exported {filename} ({size} KB)", {
        filename: result.filename,
        size: (result.sizeBytes / 1024).toFixed(1),
      }));
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("导出排错日志失败。", "Failed to export diagnostic logs."));
    } finally {
      setExporting(false);
    }
  };

  return (
    <SettingsGroup title={tr("关于与诊断", "About & Diagnostics")}>
      <SettingsRow
        data-settings-target="updates"
        label={tr("当前版本", "Current Version")}
        description={hostInfo && hostInfo.platform !== "web"
          ? tr(
              "底座 v{host}（API v{api}）· 界面 v{ui}{uiTag} · 后台 v{rt}{rtTag}",
              "Host v{host} (API v{api}) · UI v{ui}{uiTag} · Runtime v{rt}{rtTag}",
              {
                host: hostInfo.hostVersion,
                api: hostInfo.hostApiVersion,
                ui: hostInfo.activeUiVersion,
                uiTag: hostInfo.activeUiSource === "ota" ? tr("（热更）", " (OTA)") : "",
                rt: hostInfo.activeRuntimeVersion,
                rtTag: hostInfo.activeRuntimeSource === "ota" ? tr("（热更）", " (OTA)") : "",
              },
            )
          : bridge?.running
            ? tr("Keyline v{version} · 本地桥接已就绪", "Keyline v{version} · Local bridge ready", { version: appVersion })
            : `Keyline v${appVersion}`}
      >
        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
          {(hostInfo?.pendingUiVersion || hostInfo?.pendingRuntimeVersion) && (
            <Button variant="filled" size="small" disabled={applyingOta} onClick={() => void handleApplyOta()}>
              {applyingOta
                ? tr("应用中…", "Applying…")
                : hostInfo.pendingRuntimeVersion
                  ? tr("立即热更 v{v}", "Update to v{v}", { v: hostInfo.pendingRuntimeVersion })
                  : tr("刷新界面 v{v}", "Reload UI v{v}", { v: hostInfo.pendingUiVersion ?? "" })}
            </Button>
          )}
          <Button variant="capsule" size="small" disabled={checkingUpdate} onClick={() => void handleCheckAppUpdate()}>
            {checkingUpdate ? tr("检查中…", "Checking…") : tr("检查更新", "Check for Updates")}
          </Button>
        </div>
      </SettingsRow>
      {otaResult && !updateCheckResult && (
        <div role="status" style={{ padding: "8px 14px", fontSize: 12, borderTop: "1px solid var(--settings-separator)" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
            <span>{otaResult.message}</span>
            {otaResult.status === "native_upgrade_required" && otaResult.downloadUrl && (
              <Button
                variant="filled"
                size="small"
                onClick={() => {
                  void invoke("agent_open_link", { url: otaResult.downloadUrl }).catch(() => {});
                }}
              >
                {tr("下载安装包", "Download Installer")}
              </Button>
            )}
          </div>
          {otaResult.notes && (
            <pre style={{ margin: "6px 0 0", whiteSpace: "pre-wrap", fontSize: 11, opacity: 0.8 }}>
              {otaResult.notes}
            </pre>
          )}
        </div>
      )}
      {updateCheckResult && (
        <div role="status" style={{ padding: "8px 14px", fontSize: 12, borderTop: "1px solid var(--settings-separator)" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
            <span>{updateCheckResult.message}</span>
            {updateCheckResult.updateAvailable && updateCheckResult.downloadUrl && (
              <Button
                variant="filled"
                size="small"
                onClick={() => {
                  void invoke("agent_open_link", { url: updateCheckResult.downloadUrl }).catch(() => {});
                }}
              >
                {tr("下载 v{version}", "Download v{version}", { version: updateCheckResult.latestVersion ?? "" })}
              </Button>
            )}
          </div>
          {updateCheckResult.releaseNotes && (
            <pre style={{ margin: "6px 0 0", whiteSpace: "pre-wrap", fontSize: 11, opacity: 0.8 }}>
              {updateCheckResult.releaseNotes}
            </pre>
          )}
        </div>
      )}
      <SettingsRow
        data-settings-target="diagnostics"
        label={tr("导出排错日志", "Export Diagnostic Logs")}
        description={tr("遇到异常或卡顿时，导出诊断信息供排查。", "Export diagnostic information to help investigate errors or slowdowns.")}
      >
        <Button variant="capsule" size="small" disabled={exporting} onClick={() => void handleExportDiagnostics()}>
          {exporting ? tr("导出中…", "Exporting…") : tr("导出日志包", "Export Logs")}
        </Button>
      </SettingsRow>
      <button
        type="button"
        className="sync-disclosure-trigger"
        data-settings-target="advanced"
        aria-expanded={developerOpen}
        onClick={() => setDeveloperOpen((v) => !v)}
      >
        <span className="sync-disclosure-copy">
          <span className="settings-row-label">{tr("开发者与高级选项", "Developer & Advanced Options")}</span>
          <span className="settings-row-description">{tr("自定义更新源检查、Apple 快捷指令与外部软件唤起链接（keyline://）", "Custom update feed check, Apple Shortcuts, and external deep links (keyline://)")}</span>
        </span>
        <svg
          className={`sync-chevron${developerOpen ? " is-open" : ""}`}
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="m6 3.8 4.2 4.2L6 12.2" />
        </svg>
      </button>

      {developerOpen && (
        <>
          {hostInfo && hostInfo.platform !== "web" && (
            <>
              <SettingsRow
                label={tr("热更新通道", "OTA Update Channel")}
                htmlFor="settings-ota-channel"
                description={tr("正式通道面向全量用户；内测通道用于提前验证界面与后台热更新。", "Stable channel is for production; Canary channel previews UI and background runtime updates early.")}
              >
                <SettingsSelect
                  id="settings-ota-channel"
                  aria-label={tr("热更新通道", "OTA Update Channel")}
                  value={hostInfo.channel}
                  selectedLabel={
                    hostInfo.channel === "canary"
                      ? tr("内测通道（Canary）", "Canary")
                      : tr("正式通道（Stable）", "Stable")
                  }
                  onChange={(e) => void handleChannelChange(e.target.value === "canary" ? "canary" : "stable")}
                >
                  <option value="stable">{tr("正式通道（Stable）", "Stable")}</option>
                  <option value="canary">{tr("内测通道（Canary）", "Canary")}</option>
                </SettingsSelect>
              </SettingsRow>
              {(hostInfo.activeUiSource === "ota" || hostInfo.activeRuntimeSource === "ota") && (
                <SettingsRow
                  label={tr("重置热更新基线", "Reset OTA Baseline")}
                  description={tr("清除本地热更新覆盖，回退到当前桌面安装包内置的界面与后台版本。", "Clear local OTA overrides and revert to the versions bundled with this installer.")}
                >
                  <Button variant="capsule" size="small" onClick={() => void handleRollbackEmbedded()}>
                    {tr("恢复内置基线", "Restore Bundled")}
                  </Button>
                </SettingsRow>
              )}
            </>
          )}
          <SettingsRow
            label={tr("自定义更新源", "Custom Update Feed")}
            htmlFor="settings-update-feed"
            description={tr("留空使用官方更新源。点击「检查更新」保存并检测版本。", "Leave blank to use the official update feed. Click Check for Updates to save and check the version.")}
          >
            <SettingsInput
              id="settings-update-feed"
              type="url"
              value={updateFeedUrl ?? bridge?.updateFeedUrl ?? ""}
              disabled={checkingUpdate}
              onChange={(e) => {
                setUpdateFeedUrl(e.target.value);
                setUpdateCheckResult(undefined);
              }}
              placeholder="https://…/latest.json"
              className="sync-input-medium"
            />
          </SettingsRow>
          {getDeeplinkExamples(tr).map((item) => (
            <SettingsRow key={item.id} label={item.label} description={item.cmd}>
              <Button variant="capsule" size="small" onClick={() => handleCopy(item.cmd)}>
                {copiedCmd === item.cmd ? tr("已复制", "Copied") : tr("复制", "Copy")}
              </Button>
            </SettingsRow>
          ))}
        </>
      )}
    </SettingsGroup>
  );
}

export interface LocalWorkspaceSettings {
  name: string;
  computerName?: string;
  onManage: () => void;
}

export function GeneralPreferences({ localWorkspace }: { localWorkspace?: LocalWorkspaceSettings }) {
  const { tr } = useI18n();
  return (
    <section className="settings-page">
      <LanguageSettings />
      <BehaviorSettings />
      <ProactiveSettings />
      {localWorkspace && (
        <SettingsGroup data-settings-target="local-workspace" title={localWorkspace.computerName
          ? tr("「{computer}」的工作区", "Workspace on {computer}", { computer: localWorkspace.computerName })
          : tr("本机工作区", "Local workspace")}>
          <SettingsRow label={localWorkspace.name}
            description={tr("任务、项目和伙伴保存在这台电脑上，加入团队不会自动分享这些内容。",
              "Tasks, projects and partners stay on this computer. Joining a team won't share them automatically.")}>
            <Button size="small" variant="glass" onClick={localWorkspace.onManage}>
              {tr("管理工作区", "Manage workspace")}
            </Button>
          </SettingsRow>
        </SettingsGroup>
      )}
      <AboutSettings />
    </section>
  );
}
