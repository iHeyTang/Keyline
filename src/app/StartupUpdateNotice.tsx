import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useState } from "react";
import type { AppUpdateCheckResult } from "../../packages/agent/diagnostics-updater.ts";
import type { OtaCheckResult } from "../../packages/agent/ota-updater.ts";
import type { HostRuntimeInfo } from "../../packages/agent/protocol.ts";
import type { SidebarAppUpdateNotice } from "../panels/staged-update-presentation";
import { useNotice } from "../shared/FloatingNotice";
import { tr } from "../shared/i18n";

/**
 * Checks for staged OTA updates and native installer releases in the background,
 * exposing them for the quiet sidebar-footer update strip instead of floating a
 * persistent banner at the top-center of the workspace window.
 */
export function useStartupAppUpdate() {
  const showError = useNotice("error");
  const [appUpdate, setAppUpdate] = useState<SidebarAppUpdateNotice | null>(null);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;

    const setStagedOta = (uiVersion?: string | null, runtimeVersion?: string | null) => {
      if (!active) return;
      const uiOnly = Boolean(uiVersion && !runtimeVersion);
      const targetVersion = (runtimeVersion || uiVersion || "").trim();
      if (!targetVersion) return;
      setAppUpdate(
        uiOnly
          ? { kind: "ota_ui", version: targetVersion }
          : { kind: "ota_runtime", version: targetVersion },
      );
    };

    const setNativeDownload = (version: string, downloadUrl: string) => {
      if (!active) return;
      const cleanVersion = version.trim();
      const cleanUrl = downloadUrl.trim();
      if (!cleanVersion || !cleanUrl) return;
      setAppUpdate({
        kind: "native_download",
        version: cleanVersion,
        downloadUrl: cleanUrl,
      });
    };

    const unlistenPromise = listen<HostRuntimeInfo>("ota-state-changed", (event) => {
      const info = event.payload;
      if (info?.pendingUiVersion || info?.pendingRuntimeVersion) {
        setStagedOta(info.pendingUiVersion, info.pendingRuntimeVersion);
      }
    }).catch(() => undefined);

    void (async () => {
      try {
        const hostInfo = await invoke<HostRuntimeInfo>("host_runtime_info");
        if (!active) return;
        if (hostInfo?.pendingUiVersion || hostInfo?.pendingRuntimeVersion) {
          setStagedOta(hostInfo.pendingUiVersion, hostInfo.pendingRuntimeVersion);
          return;
        }
        if (hostInfo?.otaEnabled) {
          const ota = await invoke<OtaCheckResult>("agent_workspace_rpc", {
            method: "ota_check_and_stage",
            args: { autoStage: true },
          });
          if (!active) return;
          if (ota.status === "staged") {
            setStagedOta(ota.stagedUiVersion, ota.stagedRuntimeVersion);
            return;
          }
          if (ota.status === "native_upgrade_required" && ota.latestNativeVersion && ota.downloadUrl) {
            setNativeDownload(ota.latestNativeVersion, ota.downloadUrl);
            return;
          }
          if (ota.status === "up_to_date") {
            return;
          }
        }
      } catch {
        // Fall back to standard native release check below.
      }

      try {
        const { updateAvailable, latestVersion, downloadUrl } = await invoke<AppUpdateCheckResult>(
          "agent_workspace_rpc",
          { method: "app_update_check", args: {} },
        );
        if (!active || !updateAvailable || !latestVersion || !downloadUrl) return;
        setNativeDownload(latestVersion, downloadUrl);
      } catch {
        // A failed background check should not interrupt startup or show an error.
      }
    })();

    return () => {
      active = false;
      void unlistenPromise.then((unlisten) => unlisten?.());
    };
  }, []);

  const noticeKey = appUpdate ? `${appUpdate.kind}:${appUpdate.version}` : null;
  const visibleUpdate = noticeKey && noticeKey !== dismissedKey ? appUpdate : null;

  const dismissAppUpdate = useCallback(() => {
    if (noticeKey) setDismissedKey(noticeKey);
  }, [noticeKey]);

  const applyAppUpdate = useCallback(async () => {
    if (!visibleUpdate || busy) return;
    setBusy(true);
    try {
      if (visibleUpdate.kind === "ota_ui") {
        await invoke("ota_apply_ui_reload");
      } else if (visibleUpdate.kind === "ota_runtime") {
        await invoke("agent_workspace_rpc", { method: "ota_apply_now", args: {} });
      } else {
        await invoke("agent_open_link", { url: visibleUpdate.downloadUrl });
      }
    } catch {
      if (visibleUpdate.kind === "ota_ui") {
        showError(tr("刷新界面版本失败。", "Failed to reload UI version."));
      } else if (visibleUpdate.kind === "ota_runtime") {
        showError(tr("应用热更新失败。", "Failed to apply update."));
      } else {
        showError(tr("无法打开下载链接。", "Could not open the download link."));
      }
    } finally {
      setBusy(false);
    }
  }, [busy, showError, visibleUpdate]);

  return {
    appUpdate: visibleUpdate,
    appUpdateBusy: busy,
    applyAppUpdate,
    dismissAppUpdate,
  };
}

export function StartupUpdateNotice() {
  return null;
}
