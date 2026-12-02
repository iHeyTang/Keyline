import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { ShortcutKeys } from "../shared/ShortcutKeys";
import { Button } from "../../packages/ui/index.js";
import { SettingsGroup, SettingsHeading, SettingsRow, SettingsSelect } from "./controls";

type Binding = { kind: "doubleCommand" } | { kind: "chord"; accelerator: string };

interface ShortcutSettings {
  binding: Binding;
  presets: { label: string; binding: Binding }[];
  ready: boolean;
  fallback?: string | null;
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
  const { settings, draft } = form ?? {};
  const isMac = navigator.platform.toLowerCase().includes("mac");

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

  return (
    <section className="settings-page shortcut-settings-page" aria-labelledby="shortcut-settings-heading">
      <SettingsHeading id="shortcut-settings-heading" title="快捷键" />
      {settings && draft ? (
        <form onSubmit={(event) => { void save(event); }} onKeyDown={handleEditorKeys}>
          <SettingsGroup>
            <SettingsRow className="shortcut-settings-row" label="闪派指令框快捷键"
              description={settings.fallback ? "当前使用备用快捷键。"
                : !settings.ready ? "快捷键当前不可用，可从菜单栏或系统托盘唤出。"
                  : "在任意应用中随时唤出附带的闪派指令框；指挥台可直接从程序坞打开。"}>
              {editing ? (
                <div className="shortcut-settings-editor">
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
                </div>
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
          </SettingsGroup>
        </form>
      ) : loadError ? (
        <Button variant="text" onClick={() => setLoadAttempt((attempt) => attempt + 1)}>重新读取</Button>
      ) : <p className="settings-note" role="status">正在读取快捷键…</p>}
      {(loadError || error) && <p className="settings-error keyline-error-text" role="alert">{loadError || error}</p>}
    </section>
  );
}
