import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect } from "react";
import type { AppUpdateCheckResult } from "../../packages/agent/diagnostics-updater.ts";
import type { OtaCheckResult } from "../../packages/agent/ota-updater.ts";
import type { HostRuntimeInfo } from "../../packages/agent/protocol.ts";
import { useNotice } from "../shared/FloatingNotice";
import { tr } from "../shared/i18n";

export function StartupUpdateNotice() {
  const showNotice = useNotice("info");
  const showError = useNotice("error");

  useEffect(() => {
    let active = true;

    const presentStagedOta = (uiVersion?: string | null, runtimeVersion?: string | null) => {
      if (!active) return;
      const uiOnly = Boolean(uiVersion && !runtimeVersion);
      const targetVersion = runtimeVersion || uiVersion || "";
      if (!targetVersion) return;

      if (uiOnly) {
        showNotice(
          tr(
            "界面新版本 v{version} 已校验就绪（后台任务不中断）",
            "UI update v{version} is ready (background tasks stay uninterrupted)",
            { version: targetVersion },
          ),
          {
            persistent: true,
            action: {
              label: tr("刷新界面", "Reload UI"),
              onClick: () => {
                void invoke("ota_apply_ui_reload").catch(() => {
                  showError(tr("刷新界面版本失败。", "Failed to reload UI version."));
                });
              },
            },
          },
        );
      } else {
        showNotice(
          tr(
            "Keyline 热更新 v{version} 已就绪（无需重装安装包）",
            "Keyline update v{version} is ready (no installer required)",
            { version: targetVersion },
          ),
          {
            persistent: true,
            action: {
              label: tr("立即更新", "Apply Now"),
              onClick: () => {
                void invoke("agent_workspace_rpc", { method: "ota_apply_now", args: {} }).catch(() => {
                  showError(tr("应用热更新失败。", "Failed to apply update."));
                });
              },
            },
          },
        );
      }
    };

    const presentNativeDownload = (version: string, downloadUrl: string) => {
      if (!active) return;
      showNotice(tr("Keyline v{version} 已可下载", "Keyline v{version} is available", { version }), {
        persistent: true,
        action: {
          label: tr("下载", "Download"),
          onClick: () => {
            void invoke("agent_open_link", { url: downloadUrl }).catch(() => {
              showError(tr("无法打开下载链接。", "Could not open the download link."));
            });
          },
        },
      });
    };

    const unlistenPromise = listen<HostRuntimeInfo>("ota-state-changed", (event) => {
      const info = event.payload;
      if (info?.pendingUiVersion || info?.pendingRuntimeVersion) {
        presentStagedOta(info.pendingUiVersion, info.pendingRuntimeVersion);
      }
    }).catch(() => undefined);

    void (async () => {
      try {
        const hostInfo = await invoke<HostRuntimeInfo>("host_runtime_info");
        if (!active) return;
        if (hostInfo?.pendingUiVersion || hostInfo?.pendingRuntimeVersion) {
          presentStagedOta(hostInfo.pendingUiVersion, hostInfo.pendingRuntimeVersion);
          return;
        }
        if (hostInfo?.otaEnabled) {
          const ota = await invoke<OtaCheckResult>("agent_workspace_rpc", {
            method: "ota_check_and_stage",
            args: { autoStage: true },
          });
          if (!active) return;
          if (ota.status === "staged") {
            presentStagedOta(ota.stagedUiVersion, ota.stagedRuntimeVersion);
            return;
          }
          if (ota.status === "native_upgrade_required" && ota.latestNativeVersion && ota.downloadUrl) {
            presentNativeDownload(ota.latestNativeVersion, ota.downloadUrl);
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
        presentNativeDownload(latestVersion, downloadUrl);
      } catch {
        // A failed background check should not interrupt startup or show an error.
      }
    })();

    return () => {
      active = false;
      void unlistenPromise.then((unlisten) => unlisten?.());
    };
  }, [showNotice, showError]);

  return null;
}
