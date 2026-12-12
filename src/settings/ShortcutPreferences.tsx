import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { ShortcutKeys } from "../shared/ShortcutKeys";
import { PermissionPromptBanner } from "../shared/PermissionPromptBanner";
import { usePlatformCapabilities } from "../shared/platform-capabilities";
import { Button, Switch } from "../../packages/ui/index.js";
import { SettingsGroup, SettingsHeading, SettingsRow, SettingsSelect } from "./controls";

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

const keyLabels: Record<string, string> = {
  Space: "空格",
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

function acceleratorKeys(accelerator: string, isMac: boolean) {
  return accelerator.split("+").map((piece) => {
    if (piece === "Super") return isMac ? "Command" : "Windows";
    if (piece === "Alt" && isMac) return "Option";
    if (piece === "Ctrl" && isMac) return "Control";
    return keyLabels[piece] ?? piece.replace(/^(?:Key([A-Z])|Digit([0-9]))$/, "$1$2");
  });
}

function compactBindingLabel(binding: Binding, isMac: boolean) {
  if (binding.kind === "doubleCommand") return "双击 ⌘";
  const keys = acceleratorKeys(binding.accelerator, isMac);
  return isMac
    ? keys.map((key) => macModifierSymbols[key] ?? key).join(" ")
    : keys.map((key) => key === "Windows" ? "Win" : key).join("+");
}

function sameBinding(left: Binding, right: Binding) {
  if (left.kind === "chord") return right.kind === "chord" && left.accelerator === right.accelerator;
  return right.kind === "doubleCommand";
}

function BindingKeys({ binding, isMac }: { binding: Binding; isMac: boolean }) {
  return binding.kind === "doubleCommand" ? (
    <span className="settings-inline-controls shortcut-settings-gesture">
      双击 <ShortcutKeys keys={["Command"]} />
    </span>
  ) : <ShortcutKeys keys={acceleratorKeys(binding.accelerator, isMac)} />;
}

function reason(error: unknown, fallback: string) {
  return typeof error === "string" ? error : fallback;
}

export function ShortcutPreferences() {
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

  const { settings, draft } = form ?? {};
  const caps = usePlatformCapabilities();
  const isMac = caps.platform === "macos" || navigator.platform.toLowerCase().includes("mac");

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
      setPttError(reason(failure, "无法保存按住说话设置。"));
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
      if (mounted && !receivedEvent) setLoadError(reason(failure, "无法读取快捷键。"));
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
      setError("未识别到按键，请重新录入。");
      return;
    }
    if (!modifiers.length && !/^F(?:[1-9]|1[0-9]|2[0-4])$/.test(event.code)) {
      setError("请按住修饰键再按其他按键，或直接按功能键。");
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
      setError(reason(failure, "无法保存快捷键，请重试。"));
    } finally {
      setSaving(false);
    }
  }

  const preset = settings && draft ? settings.presets.findIndex(({ binding }) => sameBinding(binding, draft)) : -1;
  const shotPreset = shotSettings
    ? shotSettings.presets.findIndex(({ accelerator }) => accelerator === shotDraftAccel)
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
      setShotError("未识别到按键，请重新录入。");
      return;
    }
    if (!modifiers.length && !/^F(?:[1-9]|1[0-9]|2[0-4])$/.test(event.code)) {
      setShotError("请按住修饰键再按其他按键，或直接按功能键。");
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
      setShotError(reason(failure, "无法切换截图快捷键。"));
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
      setShotError(reason(failure, "无法保存截图快捷键，请重试。"));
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
      <SettingsHeading id="shortcut-settings-heading" title="快捷键" />
      {settings && draft ? (
        <SettingsGroup>
          <SettingsRow
            className="shortcut-settings-row"
            label="闪派指令框"
            tooltip="在任意应用中随时唤出闪派指令框；指挥台可直接从程序坞打开。"
            description={settings.fallback ? "当前使用备用快捷键。"
              : !settings.ready ? "快捷键当前不可用，可从菜单栏或系统托盘唤出。" : undefined}
          >
            {editing ? (
              <form className="shortcut-settings-editor" onSubmit={(event) => { void save(event); }} onKeyDown={handleEditorKeys}>
                <SettingsSelect autoFocus id="launcher-shortcut-preset" aria-label="快捷键预设" disabled={saving}
                  selectedLabel={compactBindingLabel(draft, isMac)}
                  title={draft.kind === "chord" ? acceleratorKeys(draft.accelerator, isMac).join(" + ") : "双击 Command"}
                  value={preset < 0 ? "custom" : String(preset)} onChange={(event) => {
                    const option = settings.presets[Number(event.target.value)];
                    if (option) {
                      stopRecording();
                      setDraft(option.binding);
                    }
                  }}>
                  {preset < 0 && (
                    <option value="custom" disabled>{compactBindingLabel(draft, isMac)}</option>
                  )}
                  {settings.presets.map((option, index) => (
                    <option value={index} key={index} aria-label={option.label}>{compactBindingLabel(option.binding, isMac)}</option>
                  ))}
                </SettingsSelect>
                <Button variant="capsule" id="launcher-shortcut-recorder" aria-pressed={recording}
                  title={recording ? "按下组合键，Esc 取消录入" : "录入自定义组合键"} disabled={saving}
                  onKeyDown={record} onBlur={() => { if (recording) stopRecording(); }}
                  onClick={(event) => {
                    if (recording) stopRecording();
                    else {
                      event.currentTarget.focus();
                      setError("");
                      setRecording(true);
                    }
                  }}>{recording ? "录入中…" : "录入"}</Button>
                <Button variant="capsule" type="submit" disabled={!canSave || recording || saving}>
                  {saving ? "保存中…" : "保存"}
                </Button>
                <Button variant="text" onClick={cancelEditing} disabled={saving}>取消</Button>
              </form>
            ) : (
              <div className="shortcut-settings-current">
                <output aria-label="当前快捷键">
                  {settings.fallback
                    ? <ShortcutKeys keys={acceleratorKeys(settings.fallback, isMac)} />
                    : <BindingKeys binding={settings.binding} isMac={isMac} />}
                </output>
                <Button variant="capsule" ref={editButton}
                  onClick={() => { setError(""); setEditing(true); }}>编辑</Button>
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
              label="全局框选截屏"
              tooltip="在任意应用中随时框选截屏，可即时悬浮提问、提取文字或一键复制到剪贴板。"
              description={shotSettings.enabled && !shotSettings.ready
                ? "快捷键被其他应用占用，请点击编辑更换组合键。"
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
                    aria-label="截图快捷键预设"
                    disabled={shotSaving}
                    selectedLabel={compactBindingLabel({ kind: "chord", accelerator: shotDraftAccel }, isMac)}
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
                        {compactBindingLabel({ kind: "chord", accelerator: shotDraftAccel }, isMac)}
                      </option>
                    )}
                    {shotSettings.presets.map((option, index) => (
                      <option value={index} key={option.accelerator} aria-label={option.label}>
                        {compactBindingLabel({ kind: "chord", accelerator: option.accelerator }, isMac)}
                      </option>
                    ))}
                  </SettingsSelect>
                  <Button
                    variant="capsule"
                    aria-pressed={shotRecording}
                    title={shotRecording ? "按下组合键，Esc 取消录入" : "录入自定义组合键"}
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
                    {shotRecording ? "录入中…" : "录入"}
                  </Button>
                  <Button
                    variant="capsule"
                    type="submit"
                    disabled={shotRecording || shotSaving || (shotDraftAccel === shotSettings.accelerator && shotSettings.enabled && shotSettings.ready)}
                  >
                    {shotSaving ? "保存中…" : "保存"}
                  </Button>
                  <Button variant="text" disabled={shotSaving} onClick={cancelShotEditing}>
                    取消
                  </Button>
                </form>
              ) : (
                <div className="shortcut-settings-current">
                  {shotSettings.enabled && (
                    <output aria-label="当前截图快捷键">
                      <ShortcutKeys keys={acceleratorKeys(shotSettings.accelerator, isMac)} />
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
                    编辑
                  </Button>
                  <Switch
                    checked={shotSettings.enabled}
                    disabled={shotSaving}
                    aria-label="启用全局截图快捷键"
                    onChange={(event) => { void toggleScreenshotShortcut(event.target.checked); }}
                  />
                </div>
              )}
            </SettingsRow>
          )}
          {pttSettings && pttSettings.supported && (
            <SettingsRow
              label="按住说话直达桌宠"
              description={
                pttSettings.enabled
                  ? pttSettings.ready
                    ? "任意界面按住触发键即可呼出桌宠语音派发任务，无需切换窗口。"
                    : "需要开启「输入监控」或「辅助功能」权限后生效。"
                  : "已关闭。开启后在桌面任意位置按住触发键即可快速语音派发任务。"
              }
            >
              <div className="shortcut-settings-current" style={{ flexWrap: "wrap", gap: 8 }}>
                {pttSettings.enabled && (
                  <>
                    <SettingsSelect
                      aria-label="选择按住说话触发键"
                      value={pttSettings.key}
                      selectedLabel={pttSettings.presets.find((p) => p.id === pttSettings.key)?.label ?? pttSettings.key}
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
                          {presetOpt.label}
                        </option>
                      ))}
                    </SettingsSelect>
                    <Button
                      variant={pttSettings.autoSend ? "filled" : "capsule"}
                      disabled={pttSaving}
                      title="松开按键后自动提交语音识别出的任务"
                      onClick={() => {
                        void updatePttSettings({
                          enabled: pttSettings.enabled,
                          key: pttSettings.key,
                          autoSend: !pttSettings.autoSend,
                        });
                      }}
                    >
                      {pttSettings.autoSend ? "松开自动派发：开" : "松开自动派发：关"}
                    </Button>
                  </>
                )}
                <Switch
                  checked={pttSettings.enabled}
                  disabled={pttSaving}
                  aria-label="启用全局按住说话"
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
        <Button variant="text" onClick={() => setLoadAttempt((attempt) => attempt + 1)}>重新读取</Button>
      ) : <p className="settings-note" role="status">正在读取快捷键…</p>}
      {(loadError || error || shotError || pttError) && (
        <p className="settings-error keyline-error-text" role="alert">{loadError || error || shotError || pttError}</p>
      )}
    </section>
  );
}
