import { invoke } from "@tauri-apps/api/core";
import { useEffect } from "react";
import type { AppUpdateCheckResult } from "../../packages/agent/diagnostics-updater.ts";
import { useNotice } from "../shared/FloatingNotice";
import { tr } from "../shared/i18n";

export function StartupUpdateNotice() {
  const showNotice = useNotice("info");
  const showError = useNotice("error");

  useEffect(() => {
    let active = true;
    void invoke<AppUpdateCheckResult>("agent_workspace_rpc", {
      method: "app_update_check",
      args: {},
    }).then(({ updateAvailable, latestVersion, downloadUrl }) => {
      if (!active || !updateAvailable || !latestVersion || !downloadUrl) return;

      showNotice(tr("Keyline v{version} 已可下载", "Keyline v{version} is available", { version: latestVersion }), {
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
    }).catch(() => {
      // A failed background check should not interrupt startup or show an error.
    });

    return () => { active = false; };
  }, [showNotice, showError]);

  return null;
}
