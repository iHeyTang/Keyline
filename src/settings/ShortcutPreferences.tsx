import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { ShortcutKeys } from "../shared/ShortcutKeys";
import { PermissionPromptBanner } from "../shared/PermissionPromptBanner";
import { usePlatformCapabilities } from "../shared/platform-capabilities";
import { Button, Switch } from "../../packages/ui/index.js";
import { tr as translate, useI18n } from "../shared/i18n";
import { SettingsGroup, SettingsHeading, SettingsRow, SettingsSelect } from "./controls";
import { parseRunningSendMode } from "../shared/running-send-mode";
import { useRunningSendMode } from "../shared/use-running-send-mode";

type Binding = { kind: "doubleCommand" } | { kind: "chord"; accelerator: string };

interface ShortcutSettings {
  binding: Binding;
  presets: { label: string; binding: Binding }[];
  ready: boolean;
  fallback?: string | null;
}

interface ScreenshotShortcutSettings {
  enabled: boolean;
  accelerator: string;
  presets: { label: string; accelerator: string }[];
  ready: boolean;
}

interface PttShortcutSettings {
  enabled: boolean;
  key: string;
  autoSend: boolean;
  ready: boolean;
  supported: boolean;
  presets: { id: string; label: string }[];
}

interface AutostartStatus {
  supported: boolean;
  enabled: boolean;
  requiresApproval: boolean;
  reason?: string;
}

type TrFn = ReturnType<typeof useI18n>["tr"];

const keyLabels: Record<string, string> = {
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  Backquote: "`",
  Backslash: "\\",
  BracketLeft: "[",
  BracketRight: "]",
  Comma: ",",
  Equal: "=",
  Minus: "-",
  Period: ".",
  Quote: "'",
  Semicolon: ";",
  Slash: "/",
};

const macModifierSymbols: Record<string, string> = {
  Command: "⌘",
  Control: "⌃",
  Option: "⌥",
  Shift: "⇧",
};

function acceleratorKeys(accelerator: string, isMac: boolean, tr: TrFn) {
  return accelerator.split("+").map((piece) => {
    if (piece === "Super") return isMac ? "Command" : "Windows";
    if (piece === "Alt" && isMac) return "Option";
    if (piece === "Ctrl" && isMac) return "Control";
    if (piece === "Space") return tr("空格", "Space");
    return keyLabels[piece] ?? piece.replace(/^(?:Key([A-Z])|Digit([0-9]))$/, "$1$2");
  });
}

function compactBindingLabel(binding: Binding, isMac: boolean, tr: TrFn) {
  if (binding.kind === "doubleCommand") return tr("双击 ⌘", "Double ⌘");
  const keys = acceleratorKeys(binding.accelerator, isMac, tr);
  return isMac
    ? keys.map((key) => macModifierSymbols[key] ?? key).join(" ")
    : keys.map((key) => key === "Windows" ? "Win" : key).join("+");
}

function formatPttPresetLabel(preset: { id: string; label: string }, tr: TrFn): string {
  switch (preset.id) {
    case "right_option":
      return tr(preset.label, "Right Option (⌥)");
    case "left_option":
      return tr(preset.label, "Left Option (⌥)");
    case "right_command":
      return tr(preset.label, "Right Command (⌘)");
    case "right_control":
      return tr(preset.label, "Right Control (⌃)");
    case "fn_key":
      return tr(preset.label, "Fn Key");
    default:
      return preset.label;
  }
}

function sameBinding(left: Binding, right: Binding) {
  if (left.kind === "chord") return right.kind === "chord" && left.accelerator === right.accelerator;
  return right.kind === "doubleCommand";
}

function BindingKeys({ binding, isMac }: { binding: Binding; isMac: boolean }) {
  const { tr } = useI18n();
  return binding.kind === "doubleCommand" ? (
    <span className="settings-inline-controls shortcut-settings-gesture">
      {tr("双击", "Double-tap")} <ShortcutKeys keys={["Command"]} />
    </span>
  ) : <ShortcutKeys keys={acceleratorKeys(binding.accelerator, isMac, tr)} />;
}

function reason(error: unknown, fallback: string) {
  return typeof error === "string" ? error : fallback;
}

export function ShortcutPreferences() {
  const { tr } = useI18n();
  const [form, setForm] = useState<{ settings: ShortcutSettings; draft: Binding }>();
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadError, setLoadError] = useState("");
  const [editing, setEditing] = useState(false);
  const [recording, setRecording] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const editButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);

  const [shotSettings, setShotSettings] = useState<ScreenshotShortcutSettings | null>(null);
  const [shotDraftAccel, setShotDraftAccel] = useState("");
  const [shotEditing, setShotEditing] = useState(false);
  const [shotRecording, setShotRecording] = useState(false);
  const [shotSaving, setShotSaving] = useState(false);
  const [shotError, setShotError] = useState("");
  const shotEditingRef = useRef(false);
  shotEditingRef.current = shotEditing;

  const [pttSettings, setPttSettings] = useState<PttShortcutSettings | null>(null);
  const [pttSaving, setPttSaving] = useState(false);
  const [pttError, setPttError] = useState("");

  const [clipSettings, setClipSettings] = useState<ScreenshotShortcutSettings | null>(null);
  const [clipDraftAccel, setClipDraftAccel] = useState("");
  const [clipEditing, setClipEditing] = useState(false);
  const [clipRecording, setClipRecording] = useState(false);
  const [clipSaving, setClipSaving] = useState(false);
  const [clipError, setClipError] = useState("");
  const clipEditingRef = useRef(false);
  clipEditingRef.current = clipEditing;

  const [autostart, setAutostart] = useState<AutostartStatus | null>(null);
  const [autostartSaving, setAutostartSaving] = useState(false);
  const [autostartError, setAutostartError] = useState("");

  const [ignoredApps, setIgnoredApps] = useState<string[]>([]);
  const [ignoredAppInput, setIgnoredAppInput] = useState("");
  const [ignoredAppsSaving, setIgnoredAppsSaving] = useState(false);
  const [ignoredAppsError, setIgnoredAppsError] = useState("");

  const { settings, draft } = form ?? {};
  const caps = usePlatformCapabilities();
  const isMac = caps.platform === "macos" || navigator.platform.toLowerCase().includes("mac");
  const [defaultRunningSendMode, setDefaultRunningSendMode] = useRunningSendMode();
  const altSendShortcut = isMac ? tr("⌘+回车", "⌘+Enter") : tr("Ctrl+回车", "Ctrl+Enter");

  useEffect(() => {
    let mounted = true;
    const sub = listen<ScreenshotShortcutSettings>("screenshot-shortcut-changed", ({ payload }) => {
      if (!mounted) return;
      setShotSettings(payload);
      if (!shotEditingRef.current) setShotDraftAccel(payload.accelerator);
    });
    void sub.catch(() => {});
    void invoke<ScreenshotShortcutSettings>("screenshot_shortcut_settings")
      .then((loaded) => {
        if (!mounted) return;
        setShotSettings(loaded);
        setShotDraftAccel(loaded.accelerator);
      })
      .catch(() => {});
    return () => {
      mounted = false;
      void sub.then((cleanup) => cleanup()).catch(() => {});
    };
  }, []);

  useEffect(() => {
    let mounted = true;
    const sub = listen<ScreenshotShortcutSettings>("clipboard-shortcut-changed", ({ payload }) => {
      if (!mounted) return;
      setClipSettings(payload);
      if (!clipEditingRef.current) setClipDraftAccel(payload.accelerator);
    });
    void sub.catch(() => {});
    void invoke<ScreenshotShortcutSettings>("clipboard_shortcut_settings")
      .then((loaded) => {
        if (!mounted) return;
        setClipSettings(loaded);
        setClipDraftAccel(loaded.accelerator);
      })
      .catch(() => {});
    void invoke<AutostartStatus>("autostart_status")
      .then((loaded) => {
        if (mounted) setAutostart(loaded);
      })
      .catch(() => {});
    void invoke<string[]>("clipboard_ignored_apps_get")
      .then((loaded) => {
        if (mounted && Array.isArray(loaded)) setIgnoredApps(loaded);
      })
      .catch(() => {});
    return () => {
      mounted = false;
      void sub.then((cleanup) => cleanup()).catch(() => {});
    };
  }, []);

  async function toggleAutostart(nextEnabled: boolean) {
    if (autostartSaving) return;
    setAutostartSaving(true);
    setAutostartError("");
    try {
      const saved = await invoke<AutostartStatus>("set_autostart_enabled", { enabled: nextEnabled });
      setAutostart(saved);
    } catch (failure) {
      setAutostartError(reason(failure, tr("无法更新开机自启动设置。", "Unable to update Launch at Login setting.")));
    } finally {
      setAutostartSaving(false);
    }
  }

  async function saveIgnoredApps(nextList: string[]) {
    if (ignoredAppsSaving) return;
    setIgnoredAppsSaving(true);
    setIgnoredAppsError("");
    try {
      const saved = await invoke<string[]>("clipboard_ignored_apps_set", { apps: nextList });
      setIgnoredApps(Array.isArray(saved) ? saved : nextList);
    } catch (failure) {
      setIgnoredAppsError(reason(failure, tr("无法保存剪贴板忽略列表。", "Unable to save clipboard ignore list.")));
    } finally {
      setIgnoredAppsSaving(false);
    }
  }

  function recordClip(event: KeyboardEvent<HTMLButtonElement>) {
    if (!clipRecording) return;
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      event.stopPropagation();
      return;
    }
    if (event.code === "Tab" && !event.ctrlKey && !event.altKey && !event.metaKey) return;
    event.preventDefault();
    event.stopPropagation();

    const modifiers = [];
    if (event.ctrlKey) modifiers.push("Ctrl");
    if (event.shiftKey) modifiers.push("Shift");
    if (event.altKey) modifiers.push("Alt");
    if (event.metaKey) modifiers.push("Super");
    if (event.code === "Escape" && !modifiers.length) {
      setClipRecording(false);
      setClipError("");
      return;
    }
    if (event.repeat || /^(Alt|Control|Meta|Shift)(Left|Right)$/.test(event.code)) return;
    if (!event.code || event.code === "Unidentified") {
      setClipError(tr("未识别到按键，请重新录入。", "Key not recognized. Please record again."));
      return;
    }
    if (!modifiers.length && !/^F(?:[1-9]|1[0-9]|2[0-4])$/.test(event.code)) {
      setClipError(tr("请按住修饰键再按其他按键，或直接按功能键。", "Hold a modifier key with another key, or press a function key."));
      return;
    }
    setClipDraftAccel([...modifiers, event.code].join("+"));
    setClipRecording(false);
    setClipError("");
  }

  async function toggleClipboardShortcut(nextEnabled: boolean) {
    if (!clipSettings || clipSaving) return;
    setClipSaving(true);
    setClipError("");
    try {
      const saved = await invoke<ScreenshotShortcutSettings>("set_clipboard_shortcut", {
        enabled: nextEnabled,
        accelerator: clipSettings.accelerator,
      });
      setClipSettings(saved);
      setClipDraftAccel(saved.accelerator);
    } catch (failure) {
      setClipError(reason(failure, tr("无法切换剪贴板快捷键。", "Unable to toggle clipboard hotkey.")));
    } finally {
      setClipSaving(false);
    }
  }

  async function saveClip(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!clipSettings || !clipEditing || !clipDraftAccel || clipRecording || clipSaving) return;
    setClipSaving(true);
    setClipError("");
    try {
      const saved = await invoke<ScreenshotShortcutSettings>("set_clipboard_shortcut", {
        enabled: true,
        accelerator: clipDraftAccel,
      });
      setClipSettings(saved);
      setClipDraftAccel(saved.accelerator);
      setClipEditing(false);
    } catch (failure) {
      setClipError(reason(failure, tr("无法保存剪贴板快捷键，请重试。", "Unable to save clipboard hotkey. Please try again.")));
    } finally {
      setClipSaving(false);
    }
  }

  function cancelClipEditing() {
    if (clipSettings) setClipDraftAccel(clipSettings.accelerator);
    setClipRecording(false);
    setClipError("");
    setClipEditing(false);
  }

  function handleClipEditorKeys(event: KeyboardEvent<HTMLFormElement>) {
    if (!clipEditing || event.key !== "Escape" || event.defaultPrevented
      || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (!event.repeat && !clipSaving) cancelClipEditing();
  }

  useEffect(() => {
    let mounted = true;
    const sub = listen<PttShortcutSettings>("ptt-shortcut-changed", ({ payload }) => {
      if (mounted) setPttSettings(payload);
    });
    void sub.catch(() => {});
    void invoke<PttShortcutSettings>("ptt_shortcut_settings")
      .then((loaded) => {
        if (mounted) setPttSettings(loaded);
      })
      .catch(() => {});
    return () => {
      mounted = false;
      void sub.then((cleanup) => cleanup()).catch(() => {});
    };
  }, []);

  async function updatePttSettings(next: { enabled: boolean; key: string; autoSend: boolean }) {
    if (pttSaving) return;
    setPttSaving(true);
    setPttError("");
    try {
      const saved = await invoke<PttShortcutSettings>("set_ptt_shortcut", {
        enabled: next.enabled,
        key: next.key,
        autoSend: next.autoSend,
      });
      setPttSettings(saved);
    } catch (failure) {
      setPttError(reason(failure, tr("无法保存按住说话设置。", "Unable to save Push-to-Talk settings.")));
    } finally {
      setPttSaving(false);
    }
  }

  useEffect(() => {
    let mounted = true;
    let receivedEvent = false;
    setLoadError("");
    const subscription = listen<ShortcutSettings>("launcher-shortcut-changed", ({ payload }) => {
      if (!mounted) return;
      receivedEvent = true;
      setLoadError("");
      setForm((current) => ({
        settings: payload,
        draft: current && sameBinding(current.settings.binding, payload.binding) ? current.draft : payload.binding,
      }));
    });
    void subscription.catch(() => {});
    void invoke<ShortcutSettings>("launcher_shortcut_settings").then((loaded) => {
      if (mounted && !receivedEvent) setForm({ settings: loaded, draft: loaded.binding });
    }).catch((failure: unknown) => {
      if (mounted && !receivedEvent) setLoadError(reason(failure, translate("无法读取快捷键。", "Unable to load hotkeys.")));
    });
    return () => {
      mounted = false;
      void subscription.then((cleanup) => cleanup()).catch(() => {});
    };
  }, [loadAttempt]);

  useEffect(() => {
    if (editing || !restoreFocus.current) return;
    restoreFocus.current = false;
    editButton.current?.focus({ preventScroll: true });
  }, [editing]);

  function setDraft(binding: Binding) {
    setForm((current) => current && { ...current, draft: binding });
  }

  function stopRecording() {
    setRecording(false);
    setError("");
  }

  function closeEditor() {
    restoreFocus.current = true;
    setEditing(false);
  }

  function cancelEditing() {
    if (settings) setDraft(settings.binding);
    stopRecording();
    closeEditor();
  }

  function handleEditorKeys(event: KeyboardEvent<HTMLFormElement>) {
    if (!editing || event.key !== "Escape" || event.defaultPrevented
      || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (!event.repeat && !saving) cancelEditing();
  }

  function record(event: KeyboardEvent<HTMLButtonElement>) {
    if (!recording) return;
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      event.stopPropagation();
      return;
    }
    if (event.code === "Tab" && !event.ctrlKey && !event.altKey && !event.metaKey) return;
    event.preventDefault();
    event.stopPropagation();

    const modifiers = [];
    if (event.ctrlKey) modifiers.push("Ctrl");
    if (event.shiftKey) modifiers.push("Shift");
    if (event.altKey) modifiers.push("Alt");
    if (event.metaKey) modifiers.push("Super");
    if (event.code === "Escape" && !modifiers.length) {
      stopRecording();
      return;
    }
    if (event.repeat || /^(Alt|Control|Meta|Shift)(Left|Right)$/.test(event.code)) return;
    if (!event.code || event.code === "Unidentified") {
      setError(tr("未识别到按键，请重新录入。", "Key not recognized. Please record again."));
      return;
    }
    if (!modifiers.length && !/^F(?:[1-9]|1[0-9]|2[0-4])$/.test(event.code)) {
      setError(tr("请按住修饰键再按其他按键，或直接按功能键。", "Hold a modifier key with another key, or press a function key."));
      return;
    }
    setDraft({ kind: "chord", accelerator: [...modifiers, event.code].join("+") });
    stopRecording();
  }

  const changed = settings && draft ? !sameBinding(settings.binding, draft) : false;
  const canSave = changed || Boolean(settings && (!settings.ready || settings.fallback));

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editing || !draft || !canSave || recording || saving) return;
    setSaving(true);
    setError("");
    try {
      const saved = await invoke<ShortcutSettings>("set_launcher_shortcut", { binding: draft });
      setForm({ settings: saved, draft: saved.binding });
      closeEditor();
    } catch (failure) {
      setError(reason(failure, tr("无法保存快捷键，请重试。", "Unable to save hotkey. Please try again.")));
    } finally {
      setSaving(false);
    }
  }

  const preset = settings && draft ? settings.presets.findIndex(({ binding }) => sameBinding(binding, draft)) : -1;
  const shotPreset = shotSettings
    ? shotSettings.presets.findIndex(({ accelerator }) => accelerator === shotDraftAccel)
    : -1;
  const clipPreset = clipSettings
    ? clipSettings.presets.findIndex(({ accelerator }) => accelerator === clipDraftAccel)
    : -1;

  function recordShot(event: KeyboardEvent<HTMLButtonElement>) {
    if (!shotRecording) return;
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      event.stopPropagation();
      return;
    }
    if (event.code === "Tab" && !event.ctrlKey && !event.altKey && !event.metaKey) return;
    event.preventDefault();
    event.stopPropagation();

    const modifiers = [];
    if (event.ctrlKey) modifiers.push("Ctrl");
    if (event.shiftKey) modifiers.push("Shift");
    if (event.altKey) modifiers.push("Alt");
    if (event.metaKey) modifiers.push("Super");
    if (event.code === "Escape" && !modifiers.length) {
      setShotRecording(false);
      setShotError("");
      return;
    }
    if (event.repeat || /^(Alt|Control|Meta|Shift)(Left|Right)$/.test(event.code)) return;
    if (!event.code || event.code === "Unidentified") {
      setShotError(tr("未识别到按键，请重新录入。", "Key not recognized. Please record again."));
      return;
    }
    if (!modifiers.length && !/^F(?:[1-9]|1[0-9]|2[0-4])$/.test(event.code)) {
      setShotError(tr("请按住修饰键再按其他按键，或直接按功能键。", "Hold a modifier key with another key, or press a function key."));
      return;
    }
    setShotDraftAccel([...modifiers, event.code].join("+"));
    setShotRecording(false);
    setShotError("");
  }

  async function toggleScreenshotShortcut(nextEnabled: boolean) {
    if (!shotSettings || shotSaving) return;
    setShotSaving(true);
    setShotError("");
    try {
      const saved = await invoke<ScreenshotShortcutSettings>("set_screenshot_shortcut", {
        enabled: nextEnabled,
        accelerator: shotSettings.accelerator,
      });
      setShotSettings(saved);
      setShotDraftAccel(saved.accelerator);
    } catch (failure) {
      setShotError(reason(failure, tr("无法切换截图快捷键。", "Unable to toggle screenshot hotkey.")));
    } finally {
      setShotSaving(false);
    }
  }

  async function saveShot(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!shotSettings || !shotEditing || !shotDraftAccel || shotRecording || shotSaving) return;
    setShotSaving(true);
    setShotError("");
    try {
      const saved = await invoke<ScreenshotShortcutSettings>("set_screenshot_shortcut", {
        enabled: true,
        accelerator: shotDraftAccel,
      });
      setShotSettings(saved);
      setShotDraftAccel(saved.accelerator);
      setShotEditing(false);
    } catch (failure) {
      setShotError(reason(failure, tr("无法保存截图快捷键，请重试。", "Unable to save screenshot hotkey. Please try again.")));
    } finally {
      setShotSaving(false);
    }
  }

  function cancelShotEditing() {
    if (shotSettings) setShotDraftAccel(shotSettings.accelerator);
    setShotRecording(false);
    setShotError("");
    setShotEditing(false);
  }

  function handleShotEditorKeys(event: KeyboardEvent<HTMLFormElement>) {
    if (!shotEditing || event.key !== "Escape" || event.defaultPrevented
      || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (!event.repeat && !shotSaving) cancelShotEditing();
  }

  return (
    <section className="settings-page shortcut-settings-page" aria-labelledby="shortcut-settings-heading">
      {autostart && (
        <>
          <SettingsHeading title={tr("启动与常驻", "Startup & Background")} />
          <SettingsGroup>
            <SettingsRow
              label={tr("开机自动启动 Keyline", "Launch Keyline at Login")}
              description={
                autostart.reason
                  ?? tr(
                    "登录系统后自动在后台启动，确保全局快捷键、定时自动化、文件夹监听与剪贴板历史随时就绪。",
                    "Start automatically in the background at login so global hotkeys, scheduled Automations, folder watchers, and clipboard history stay ready.",
                  )
              }
            >
              <Switch
                checked={autostart.enabled}
                disabled={!autostart.supported || autostartSaving}
                aria-label={tr("开机自动启动 Keyline", "Launch Keyline at login")}
                onChange={(event) => { void toggleAutostart(event.target.checked); }}
              />
            </SettingsRow>
          </SettingsGroup>
        </>
      )}

      <SettingsHeading id="shortcut-settings-heading" title={tr("快捷键", "Hotkeys")} />
      {settings && draft ? (
        <SettingsGroup>
          <SettingsRow
            className="shortcut-settings-row"
            label={tr("浮窗闪派", "Quick Dispatch Launcher")}
            tooltip={tr(
              "在任意应用中随时唤出浮窗闪派；主窗口可直接从程序坞打开。",
              "Summon the Quick Dispatch Launcher from any app; open the main window from the Dock.",
            )}
            description={settings.fallback
              ? tr("当前使用备用快捷键。", "Currently using the fallback hotkey.")
              : !settings.ready
                ? tr("快捷键当前不可用，可从菜单栏或系统托盘唤出。", "Hotkey is currently unavailable; open from the menu bar or system tray.")
                : undefined}
          >
            {editing ? (
              <form className="shortcut-settings-editor" onSubmit={(event) => { void save(event); }} onKeyDown={handleEditorKeys}>
                <SettingsSelect autoFocus id="launcher-shortcut-preset" aria-label={tr("快捷键预设", "Hotkey presets")} disabled={saving}
                  selectedLabel={compactBindingLabel(draft, isMac, tr)}
                  title={draft.kind === "chord" ? acceleratorKeys(draft.accelerator, isMac, tr).join(" + ") : tr("双击 Command", "Double-tap Command")}
                  value={preset < 0 ? "custom" : String(preset)} onChange={(event) => {
                    const option = settings.presets[Number(event.target.value)];
                    if (option) {
                      stopRecording();
                      setDraft(option.binding);
                    }
                  }}>
                  {preset < 0 && (
                    <option value="custom" disabled>{compactBindingLabel(draft, isMac, tr)}</option>
                  )}
                  {settings.presets.map((option, index) => (
                    <option
                      value={index}
                      key={index}
                      aria-label={option.binding.kind === "doubleCommand"
                        ? tr(option.label, "Double-tap Command")
                        : tr(option.label, acceleratorKeys(option.binding.accelerator, isMac, tr).join(" + "))}
                    >
                      {compactBindingLabel(option.binding, isMac, tr)}
                    </option>
                  ))}
                </SettingsSelect>
                <Button variant="capsule" id="launcher-shortcut-recorder" aria-pressed={recording}
                  title={recording ? tr("按下组合键，Esc 取消录入", "Press a key combination, or Esc to cancel") : tr("录入自定义组合键", "Record custom key combination")} disabled={saving}
                  onKeyDown={record} onBlur={() => { if (recording) stopRecording(); }}
                  onClick={(event) => {
                    if (recording) stopRecording();
                    else {
                      event.currentTarget.focus();
                      setError("");
                      setRecording(true);
                    }
                  }}>{recording ? tr("录入中…", "Recording…") : tr("录入", "Record")}</Button>
                <Button variant="capsule" type="submit" disabled={!canSave || recording || saving}>
                  {saving ? tr("保存中…", "Saving…") : tr("保存", "Save")}
                </Button>
                <Button variant="text" onClick={cancelEditing} disabled={saving}>{tr("取消", "Cancel")}</Button>
              </form>
            ) : (
              <div className="shortcut-settings-current">
                <output aria-label={tr("当前快捷键", "Current hotkey")}>
                  {settings.fallback
                    ? <ShortcutKeys keys={acceleratorKeys(settings.fallback, isMac, tr)} />
                    : <BindingKeys binding={settings.binding} isMac={isMac} />}
                </output>
                <Button variant="capsule" ref={editButton}
                  onClick={() => { setError(""); setEditing(true); }}>{tr("编辑", "Edit")}</Button>
              </div>
            )}
          </SettingsRow>

          {isMac && settings.fallback && settings.binding.kind === "doubleCommand" && (
            <div style={{ padding: "8px 14px 4px" }}>
              <PermissionPromptBanner kind="input_monitoring" />
            </div>
          )}

          {shotSettings && caps.screenshotOverlay && (
            <SettingsRow
              className="shortcut-settings-row"
              label={tr("截屏闪派", "Screenshot Quick Dispatch")}
              tooltip={tr(
                "在任意应用中随时框选截屏，可就地识字、翻译、解释界面或追问。",
                "Capture a screen region from any app to run OCR, translate, explain the UI, or ask follow-up questions.",
              )}
              description={shotSettings.enabled && !shotSettings.ready
                ? tr("快捷键被其他应用占用，请点击编辑更换组合键。", "Hotkey is in use by another app. Click Edit to choose a different combination.")
                : undefined}
            >
              {shotEditing ? (
                <form
                  className="shortcut-settings-editor"
                  onSubmit={(event) => { void saveShot(event); }}
                  onKeyDown={handleShotEditorKeys}
                >
                  <SettingsSelect
                    autoFocus
                    id="screenshot-shortcut-preset"
                    aria-label={tr("截图快捷键预设", "Screenshot hotkey presets")}
                    disabled={shotSaving}
                    selectedLabel={compactBindingLabel({ kind: "chord", accelerator: shotDraftAccel }, isMac, tr)}
                    value={shotPreset < 0 ? "custom" : String(shotPreset)}
                    onChange={(event) => {
                      const opt = shotSettings.presets[Number(event.target.value)];
                      if (opt) {
                        setShotRecording(false);
                        setShotError("");
                        setShotDraftAccel(opt.accelerator);
                      }
                    }}
                  >
                    {shotPreset < 0 && (
                      <option value="custom" disabled>
                        {compactBindingLabel({ kind: "chord", accelerator: shotDraftAccel }, isMac, tr)}
                      </option>
                    )}
                    {shotSettings.presets.map((option, index) => (
                      <option
                        value={index}
                        key={option.accelerator}
                        aria-label={tr(option.label, acceleratorKeys(option.accelerator, isMac, tr).join(" + "))}
                      >
                        {compactBindingLabel({ kind: "chord", accelerator: option.accelerator }, isMac, tr)}
                      </option>
                    ))}
                  </SettingsSelect>
                  <Button
                    variant="capsule"
                    aria-pressed={shotRecording}
                    title={shotRecording ? tr("按下组合键，Esc 取消录入", "Press a key combination, or Esc to cancel") : tr("录入自定义组合键", "Record custom key combination")}
                    disabled={shotSaving}
                    onKeyDown={recordShot}
                    onBlur={() => { if (shotRecording) setShotRecording(false); }}
                    onClick={(event) => {
                      if (shotRecording) setShotRecording(false);
                      else {
                        event.currentTarget.focus();
                        setShotError("");
                        setShotRecording(true);
                      }
                    }}
                  >
                    {shotRecording ? tr("录入中…", "Recording…") : tr("录入", "Record")}
                  </Button>
                  <Button
                    variant="capsule"
                    type="submit"
                    disabled={shotRecording || shotSaving || (shotDraftAccel === shotSettings.accelerator && shotSettings.enabled && shotSettings.ready)}
                  >
                    {shotSaving ? tr("保存中…", "Saving…") : tr("保存", "Save")}
                  </Button>
                  <Button variant="text" disabled={shotSaving} onClick={cancelShotEditing}>
                    {tr("取消", "Cancel")}
                  </Button>
                </form>
              ) : (
                <div className="shortcut-settings-current">
                  {shotSettings.enabled && (
                    <output aria-label={tr("当前截图快捷键", "Current screenshot hotkey")}>
                      <ShortcutKeys keys={acceleratorKeys(shotSettings.accelerator, isMac, tr)} />
                    </output>
                  )}
                  <Button
                    variant="capsule"
                    disabled={shotSaving}
                    onClick={() => {
                      setShotDraftAccel(shotSettings.accelerator);
                      setShotError("");
                      setShotEditing(true);
                    }}
                  >
                    {tr("编辑", "Edit")}
                  </Button>
                  <Switch
                    checked={shotSettings.enabled}
                    disabled={shotSaving}
                    aria-label={tr("启用全局截图快捷键", "Enable global screenshot hotkey")}
                    onChange={(event) => { void toggleScreenshotShortcut(event.target.checked); }}
                  />
                </div>
              )}
            </SettingsRow>
          )}
          {clipSettings && (
            <SettingsRow
              className="shortcut-settings-row"
              label={tr("剪贴板历史", "Clipboard History")}
              tooltip={tr(
                "在任意应用中直达剪贴板历史浮窗，搜索、置顶并回车直接粘贴回原窗口。",
                "Open the Clipboard History popup from any app to search, pin, and press Enter to paste directly into the active window.",
              )}
              description={clipSettings.enabled && !clipSettings.ready
                ? tr("快捷键被其他应用占用，请点击编辑更换组合键。", "Hotkey is in use by another app. Click Edit to choose a different combination.")
                : undefined}
            >
              {clipEditing ? (
                <form
                  className="shortcut-settings-editor"
                  onSubmit={(event) => { void saveClip(event); }}
                  onKeyDown={handleClipEditorKeys}
                >
                  <SettingsSelect
                    autoFocus
                    id="clipboard-shortcut-preset"
                    aria-label={tr("剪贴板快捷键预设", "Clipboard hotkey presets")}
                    disabled={clipSaving}
                    selectedLabel={compactBindingLabel({ kind: "chord", accelerator: clipDraftAccel }, isMac, tr)}
                    value={clipPreset < 0 ? "custom" : String(clipPreset)}
                    onChange={(event) => {
                      const opt = clipSettings.presets[Number(event.target.value)];
                      if (opt) {
                        setClipRecording(false);
                        setClipError("");
                        setClipDraftAccel(opt.accelerator);
                      }
                    }}
                  >
                    {clipPreset < 0 && (
                      <option value="custom" disabled>
                        {compactBindingLabel({ kind: "chord", accelerator: clipDraftAccel }, isMac, tr)}
                      </option>
                    )}
                    {clipSettings.presets.map((option, index) => (
                      <option
                        value={index}
                        key={option.accelerator}
                        aria-label={tr(option.label, acceleratorKeys(option.accelerator, isMac, tr).join(" + "))}
                      >
                        {compactBindingLabel({ kind: "chord", accelerator: option.accelerator }, isMac, tr)}
                      </option>
                    ))}
                  </SettingsSelect>
                  <Button
                    variant="capsule"
                    aria-pressed={clipRecording}
                    title={clipRecording ? tr("按下组合键，Esc 取消录入", "Press a key combination, or Esc to cancel") : tr("录入自定义组合键", "Record custom key combination")}
                    disabled={clipSaving}
                    onKeyDown={recordClip}
                    onBlur={() => { if (clipRecording) setClipRecording(false); }}
                    onClick={(event) => {
                      if (clipRecording) setClipRecording(false);
                      else {
                        event.currentTarget.focus();
                        setClipError("");
                        setClipRecording(true);
                      }
                    }}
                  >
                    {clipRecording ? tr("录入中…", "Recording…") : tr("录入", "Record")}
                  </Button>
                  <Button
                    variant="capsule"
                    type="submit"
                    disabled={clipRecording || clipSaving || (clipDraftAccel === clipSettings.accelerator && clipSettings.enabled && clipSettings.ready)}
                  >
                    {clipSaving ? tr("保存中…", "Saving…") : tr("保存", "Save")}
                  </Button>
                  <Button variant="text" disabled={clipSaving} onClick={cancelClipEditing}>
                    {tr("取消", "Cancel")}
                  </Button>
                </form>
              ) : (
                <div className="shortcut-settings-current">
                  {clipSettings.enabled && (
                    <output aria-label={tr("当前剪贴板快捷键", "Current clipboard hotkey")}>
                      <ShortcutKeys keys={acceleratorKeys(clipSettings.accelerator, isMac, tr)} />
                    </output>
                  )}
                  <Button
                    variant="capsule"
                    disabled={clipSaving}
                    onClick={() => {
                      setClipDraftAccel(clipSettings.accelerator);
                      setClipError("");
                      setClipEditing(true);
                    }}
                  >
                    {tr("编辑", "Edit")}
                  </Button>
                  <Switch
                    checked={clipSettings.enabled}
                    disabled={clipSaving}
                    aria-label={tr("启用全局剪贴板快捷键", "Enable global clipboard hotkey")}
                    onChange={(event) => { void toggleClipboardShortcut(event.target.checked); }}
                  />
                </div>
              )}
            </SettingsRow>
          )}
          {pttSettings && pttSettings.supported && (
            <SettingsRow
              label={tr("按住说话直达桌宠", "Push-to-Talk to Desktop Pet")}
              description={
                pttSettings.enabled
                  ? pttSettings.ready
                    ? tr("任意界面按住触发键即可呼出桌宠语音派发任务，无需切换窗口。", "Hold the trigger key anywhere to wake the Desktop Pet and dispatch tasks by voice without switching windows.")
                    : tr("需要开启「输入监控」或「辅助功能」权限后生效。", "Requires Input Monitoring or Accessibility permission to take effect.")
                  : tr("已关闭。开启后在桌面任意位置按住触发键即可快速语音派发任务。", "Off. Enable to hold the trigger key anywhere on your desktop for quick voice task dispatch.")
              }
            >
              <div className="shortcut-settings-current" style={{ flexWrap: "wrap", gap: 8 }}>
                {pttSettings.enabled && (
                  <>
                    <SettingsSelect
                      aria-label={tr("选择按住说话触发键", "Choose Push-to-Talk trigger key")}
                      value={pttSettings.key}
                      selectedLabel={(() => {
                        const matched = pttSettings.presets.find((p) => p.id === pttSettings.key);
                        return matched ? formatPttPresetLabel(matched, tr) : pttSettings.key;
                      })()}
                      disabled={pttSaving}
                      onChange={(event) => {
                        void updatePttSettings({
                          enabled: pttSettings.enabled,
                          key: event.target.value,
                          autoSend: pttSettings.autoSend,
                        });
                      }}
                    >
                      {pttSettings.presets.map((presetOpt) => (
                        <option key={presetOpt.id} value={presetOpt.id}>
                          {formatPttPresetLabel(presetOpt, tr)}
                        </option>
                      ))}
                    </SettingsSelect>
                    <Button
                      variant={pttSettings.autoSend ? "filled" : "capsule"}
                      disabled={pttSaving}
                      title={tr("松开按键后自动提交语音识别出的任务", "Automatically submit the transcribed voice task when releasing the key")}
                      onClick={() => {
                        void updatePttSettings({
                          enabled: pttSettings.enabled,
                          key: pttSettings.key,
                          autoSend: !pttSettings.autoSend,
                        });
                      }}
                    >
                      {pttSettings.autoSend ? tr("松开自动派发：开", "Auto-Send on Release: On") : tr("松开自动派发：关", "Auto-Send on Release: Off")}
                    </Button>
                  </>
                )}
                <Switch
                  checked={pttSettings.enabled}
                  disabled={pttSaving}
                  aria-label={tr("启用全局按住说话", "Enable global Push-to-Talk")}
                  onChange={(event) => {
                    void updatePttSettings({
                      enabled: event.target.checked,
                      key: pttSettings.key,
                      autoSend: pttSettings.autoSend,
                    });
                  }}
                />
              </div>
            </SettingsRow>
          )}
        </SettingsGroup>
      ) : loadError ? (
        <Button variant="text" onClick={() => setLoadAttempt((attempt) => attempt + 1)}>{tr("重新读取", "Retry")}</Button>
      ) : <p className="settings-note" role="status">{tr("正在读取快捷键…", "Loading hotkeys…")}</p>}

      <SettingsHeading title={tr("任务对话", "Task Chat")} />
      <SettingsGroup>
        <SettingsRow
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

      {isMac && (
        <>
          <SettingsHeading title={tr("剪贴板隐私保护", "Clipboard Privacy")} />
          <SettingsGroup>
            <SettingsRow
              label={tr("自动跳过密码管理器", "Auto-Skip Password Managers")}
              description={tr(
                "已内置保护 1Password、Bitwarden、钥匙串访问、KeePassXC 与系统隐私标记内容，绝不写入历史。",
                "Built-in protection automatically excludes 1Password, Bitwarden, Keychain Access, KeePassXC, and system-marked concealed items from history.",
              )}
            >
              <span className="settings-note">{tr("始终生效", "Always On")}</span>
            </SettingsRow>
            <SettingsRow
              label={tr("自定义忽略应用", "Custom Ignored Apps")}
              description={tr(
                "输入应用名称或 Bundle ID（如 微信、com.tencent.xinWeChat），在这些应用中复制的内容不会被记录。",
                "Enter an app name or Bundle ID (e.g., WeChat, com.tencent.xinWeChat). Content copied in these apps will not be recorded.",
              )}
            >
              <form
                style={{ display: "flex", alignItems: "center", gap: 6 }}
                onSubmit={(e) => {
                  e.preventDefault();
                  const next = ignoredAppInput.trim();
                  if (!next) return;
                  setIgnoredAppInput("");
                  void saveIgnoredApps([...ignoredApps, next]);
                }}
              >
                <input
                  type="text"
                  className="keyline-input"
                  style={{ width: 176, height: 28, fontSize: 12 }}
                  value={ignoredAppInput}
                  disabled={ignoredAppsSaving}
                  placeholder={tr("应用名或 Bundle ID…", "App name or Bundle ID…")}
                  onChange={(e) => setIgnoredAppInput(e.target.value)}
                />
                <Button variant="capsule" type="submit" disabled={ignoredAppsSaving || !ignoredAppInput.trim()}>
                  {tr("添加", "Add")}
                </Button>
              </form>
            </SettingsRow>
            {ignoredApps.length > 0 && (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, padding: "8px 14px 12px" }}>
                {ignoredApps.map((appRule) => (
                  <span
                    key={appRule}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      padding: "3px 9px",
                      borderRadius: 999,
                      fontSize: 12,
                      background: "var(--surface-subtle, rgba(15, 23, 42, 0.06))",
                    }}
                  >
                    <span>{appRule}</span>
                    <button
                      type="button"
                      disabled={ignoredAppsSaving}
                      aria-label={tr("移除忽略规则 {app}", "Remove ignore rule {app}", { app: appRule })}
                      style={{
                        border: "none",
                        background: "transparent",
                        cursor: "pointer",
                        padding: 0,
                        fontSize: 13,
                        lineHeight: 1,
                        opacity: 0.65,
                        color: "inherit",
                      }}
                      onClick={() => { void saveIgnoredApps(ignoredApps.filter((item) => item !== appRule)); }}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            )}
          </SettingsGroup>
        </>
      )}

      {(loadError || error || shotError || clipError || pttError || autostartError || ignoredAppsError) && (
        <p className="settings-error keyline-error-text" role="alert">
          {loadError || error || shotError || clipError || pttError || autostartError || ignoredAppsError}
        </p>
      )}
    </section>
  );
}
