import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { PetConfig } from "@mofli/core";
import { Switch } from "../../packages/ui/index.js";
import type { AgentMofliConfig } from "../../packages/agent/protocol.ts";
import { MofliAvatarEditor } from "../panels/MofliAvatarEditor";
import {
  MOFLI_PRESET_OPTIONS,
  getMofliRegistry,
} from "../panels/mofli-partner";

export interface DesktopPetSettingsRecord {
  name: string;
  showOnStartup: boolean;
  mofli?: AgentMofliConfig | null;
}

export function defaultDesktopPetMofli(): PetConfig {
  const sprout = MOFLI_PRESET_OPTIONS.find((p) => p.id === "sprout") ?? MOFLI_PRESET_OPTIONS[0]!;
  return structuredClone(sprout.config);
}

export function resolveDesktopPetMofli(mofli?: AgentMofliConfig | null): PetConfig {
  if (mofli) {
    try {
      return getMofliRegistry().resolve(mofli).config;
    } catch {
      // Fall back safely to default Keyline pet
    }
  }
  return defaultDesktopPetMofli();
}

export function DesktopPetSettings() {
  const [settings, setSettings] = useState<DesktopPetSettingsRecord>({
    name: "Keyline",
    showOnStartup: false,
    mofli: undefined,
  });
  const [nameInput, setNameInput] = useState("Keyline");
  const [visible, setVisible] = useState(false);
  const [busyToggle, setBusyToggle] = useState(false);
  const [statusNotice, setStatusNotice] = useState<string>("");
  const [error, setError] = useState<string>("");

  useEffect(() => {
    let mounted = true;
    void invoke<DesktopPetSettingsRecord>("desktop_pet_settings")
      .then((loaded) => {
        if (!mounted || !loaded) return;
        setSettings(loaded);
        setNameInput(loaded.name || "Keyline");
      })
      .catch(() => {});
    void invoke<boolean>("desktop_pet_is_visible")
      .then((v) => {
        if (mounted) setVisible(Boolean(v));
      })
      .catch(() => {});

    const unlisteners: (() => void)[] = [];
    void Promise.all([
      listen<{ visible: boolean }>("desktop-pet-state", (event) => {
        if (mounted) setVisible(Boolean(event.payload?.visible));
      }),
      listen<DesktopPetSettingsRecord>("desktop-pet-config", (event) => {
        if (!mounted || !event.payload) return;
        setSettings(event.payload);
        setNameInput(event.payload.name || "Keyline");
      }),
    ]).then((list) => {
      if (mounted) unlisteners.push(...list);
      else list.forEach((fn) => fn());
    });

    return () => {
      mounted = false;
      unlisteners.forEach((fn) => fn());
    };
  }, []);

  const persist = useCallback(async (next: DesktopPetSettingsRecord, notice = "已同步到桌面宠物") => {
    setError("");
    setSettings(next);
    try {
      const saved = await invoke<DesktopPetSettingsRecord>("desktop_pet_save_settings", {
        settings: {
          name: next.name.trim() || "Keyline",
          showOnStartup: next.showOnStartup,
          ...(next.mofli ? { mofli: next.mofli } : {}),
        },
      });
      setSettings(saved);
      setNameInput(saved.name || "Keyline");
      setStatusNotice(notice);
      window.setTimeout(() => {
        setStatusNotice((curr) => (curr === notice ? "" : curr));
      }, 1800);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "保存桌宠设置失败。");
    }
  }, []);

  const handleToggleVisible = async (nextVisible: boolean) => {
    if (busyToggle) return;
    setBusyToggle(true);
    setError("");
    try {
      if (nextVisible) {
        await invoke("desktop_pet_show");
      } else {
        await invoke("desktop_pet_hide");
      }
      setVisible(nextVisible);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "切换桌宠状态失败。");
    } finally {
      setBusyToggle(false);
    }
  };

  const commitName = () => {
    const trimmed = nameInput.trim() || "Keyline";
    setNameInput(trimmed);
    if (trimmed !== settings.name) {
      void persist({ ...settings, name: trimmed });
    }
  };

  const resolvedMofli = useMemo(
    () => resolveDesktopPetMofli(settings.mofli),
    [settings.mofli],
  );

  return (
    <div className="pp-mofli-editor">
      <div className="pp-set-section">
        <div className="pp-set-section-head">
          <h3>常驻与交互</h3>
          {statusNotice && <span className="pp-set-hint">{statusNotice}</span>}
        </div>
        <div className="pp-set-card">
          <div className="pp-set-row">
            <div className="pp-set-copy">
              <label className="pp-set-label" htmlFor="desktop-pet-visible">在桌面显示桌宠</label>
              <span className="pp-set-desc">独立悬浮于所有桌面之上，用于全局任务提醒、审批提示与快速交代任务</span>
            </div>
            <div className="pp-set-control">
              <Switch
                id="desktop-pet-visible"
                checked={visible}
                disabled={busyToggle}
                aria-label="在桌面显示桌宠"
                onChange={(e) => { void handleToggleVisible(e.target.checked); }}
              />
            </div>
          </div>

          <div className="pp-set-row">
            <div className="pp-set-copy">
              <label className="pp-set-label" htmlFor="desktop-pet-startup">随 Keyline 启动自动显示</label>
              <span className="pp-set-desc">打开 Keyline 时自动把桌面宠物放到桌面角落</span>
            </div>
            <div className="pp-set-control">
              <Switch
                id="desktop-pet-startup"
                checked={settings.showOnStartup}
                aria-label="随 Keyline 启动自动显示"
                onChange={(e) => {
                  void persist({ ...settings, showOnStartup: e.target.checked });
                }}
              />
            </div>
          </div>

          <div className="pp-set-row">
            <label className="pp-set-label" htmlFor="desktop-pet-name">桌宠称呼</label>
            <input
              id="desktop-pet-name"
              type="text"
              className="pp-set-input"
              maxLength={40}
              value={nameInput}
              placeholder="Keyline"
              onChange={(e) => setNameInput(e.target.value)}
              onBlur={commitName}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  commitName();
                }
              }}
            />
          </div>
        </div>
        {error && <p className="pp-field-error" role="alert">{error}</p>}
      </div>

      <MofliAvatarEditor
        value={resolvedMofli}
        partnerName={settings.name || "Keyline"}
        actionsLabel="全局运行态动作试看（任务推进 / 待拍板 / 完成时自动联动）"
        hasCustomOverride={Boolean(settings.mofli)}
        onChange={(nextConfig) => {
          void persist({ ...settings, mofli: nextConfig as AgentMofliConfig });
        }}
        onResetDefault={() => {
          void persist({ ...settings, mofli: undefined }, "已恢复默认桌宠形象");
        }}
      />
    </div>
  );
}
