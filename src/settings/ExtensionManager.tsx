import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import { ExtensionIcon } from "../extensions/ExtensionIcon";
import { Button, Modal } from "../../packages/ui/index.js";
import { SettingsGroup, SettingsHeading, SettingsSwitch } from "./controls";
import { ManagementWindow } from "./ManagementWindow";
import "../../packages/ui/modal.css";
import "./extension-manager.css";

type ExtensionInfo = {
  id: string;
  title: string;
  iconDataUrl?: string;
  kind: "imported" | "data";
  enabled: boolean;
  commandCount: number;
  dataKeyCount: number | null;
};

type ExtensionData = { entries: Record<string, unknown>; revision: string };

type Confirmation =
  | { type: "uninstall"; id: string; title: string }
  | { type: "delete"; id: string; title: string; revision: string; key?: string };

type Imported = { title: string; count: number };

function message(error: unknown) {
  return typeof error === "string" ? error : "操作失败，请重试。";
}

function extensionStatus(extension: ExtensionInfo) {
  if (extension.kind === "data") return "已卸载";
  return extension.enabled ? "已启用" : "已停用";
}

function valueText(value: unknown) {
  if (typeof value !== "string") return JSON.stringify(value, null, 2);
  try {
    const parsed = JSON.parse(value);
    if (parsed !== null && typeof parsed === "object") return JSON.stringify(parsed, null, 2);
  } catch {
    // Some extensions store plain text instead of serialized JSON.
  }
  return value;
}

function StoredDataGlyph() {
  return (
    <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor"
      strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.4 7v8.2h13.2V7M2.8 4.4h14.4V7H2.8zM8 10h4" />
    </svg>
  );
}

function ExtensionArtwork({ extension }: { extension: ExtensionInfo }) {
  return (
    <span className={`extension-manager-glyph${extension.iconDataUrl ? " has-artwork" : ""}`} aria-hidden="true">
      {extension.kind === "data" ? <StoredDataGlyph /> : <ExtensionIcon dataUrl={extension.iconDataUrl} />}
    </span>
  );
}

export function ExtensionManager({ embedded = false }: { embedded?: boolean } = {}) {
  const [inventory, setInventory] = useState<ExtensionInfo[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [detail, setDetail] = useState<{ id: string; data: ExtensionData }>();
  const [expandedKey, setExpandedKey] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);
  const [dataError, setDataError] = useState("");
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const refreshVersion = useRef(0);
  const dataVersion = useRef(0);

  const refresh = useCallback(async () => {
    const request = ++refreshVersion.current;
    try {
      const extensions = await invoke<ExtensionInfo[]>("extension_inventory");
      if (request !== refreshVersion.current) return;
      setInventory(extensions);
      setSelectedId((current) => extensions.some(({ id }) => id === current) ? current : extensions[0]?.id ?? "");
    } catch (failure) {
      if (request === refreshVersion.current) setError(message(failure));
    } finally {
      if (request === refreshVersion.current) setLoading(false);
    }
  }, []);

  const refreshData = useCallback(async (id: string) => {
    const request = ++dataVersion.current;
    setDataError("");
    try {
      const data = await invoke<ExtensionData>("extension_data", { id });
      if (request === dataVersion.current) setDetail({ id, data });
    } catch (failure) {
      if (request === dataVersion.current) {
        setDetail(undefined);
        setDataError(message(failure));
      }
    }
  }, []);

  useEffect(() => {
    void refresh();
    return () => { ++refreshVersion.current; };
  }, [refresh]);

  useEffect(() => {
    setDetail(undefined);
    setExpandedKey(undefined);
  }, [selectedId]);

  useEffect(() => {
    if (selectedId) void refreshData(selectedId);
    return () => { ++dataVersion.current; };
  }, [refreshData, reload, selectedId]);

  useEffect(() => {
    const update = () => {
      void refresh();
      setReload((current) => current + 1);
    };
    const subscription = listen("keyline-extensions-changed", update);
    void subscription.catch(() => {});
    window.addEventListener("focus", update);
    return () => {
      void subscription.then((cleanup) => cleanup()).catch(() => {});
      window.removeEventListener("focus", update);
    };
  }, [refresh]);

  const selected = inventory.find(({ id }) => id === selectedId);
  const data = detail?.id === selectedId ? detail.data : undefined;
  const entries = data ? Object.entries(data.entries) : [];
  const dataKeyCount = data ? entries.length : selected?.dataKeyCount ?? 0;

  async function change(operation: () => Promise<string>) {
    setBusy(true);
    setStatus("");
    setError("");
    try {
      setStatus(await operation());
    } catch (failure) {
      setError(message(failure));
    } finally {
      await refresh();
      setReload((current) => current + 1);
      setBusy(false);
    }
  }

  function importExtension() {
    void change(async () => {
      const result = await invoke<Imported | null>("import_extension");
      return result ? `已导入 ${result.title}，可运行 ${result.count} 项命令。` : "";
    });
  }

  function toggle(extension: ExtensionInfo) {
    void change(async () => {
      await invoke("set_extension_enabled", { id: extension.id, enabled: !extension.enabled });
      return extension.enabled ? "扩展已停用。" : "扩展已启用。";
    });
  }

  function confirmOperation() {
    const confirmed = confirmation;
    if (!confirmed) return;
    setConfirmation(undefined);
    void change(async () => {
      if (confirmed.type === "uninstall") {
        await invoke("uninstall_extension", { id: confirmed.id });
        return "扩展已卸载。已有的数据可继续在这里管理。";
      }
      await invoke("delete_extension_data", {
        id: confirmed.id,
        keys: confirmed.key === undefined ? null : [confirmed.key],
        revision: confirmed.revision,
      });
      return confirmed.key === undefined ? "扩展数据已清空。" : "数据已删除。";
    });
  }

  const sidebar = (
    <div className="settings-navigation extension-manager-sidebar">
      <nav className="extension-manager-list" aria-label="扩展列表" aria-busy={loading}>
        {inventory.map((extension) => (
          <button key={extension.id} type="button" title={extension.title}
            aria-current={selectedId === extension.id ? "page" : undefined}
            onClick={() => { setSelectedId(extension.id); setStatus(""); setError(""); }}>
            <ExtensionArtwork extension={extension} />
            <span className="extension-manager-label">
              <strong>{extension.title}</strong>
              <small>{extensionStatus(extension)}{extension.kind !== "data" && ` · ${extension.commandCount} 项命令`}</small>
            </span>
          </button>
        ))}
      </nav>
      <footer className="extension-manager-sidebar-footer">
        <Button variant="glass" disabled={busy} onClick={importExtension}>导入扩展</Button>
      </footer>
    </div>
  );

  const pageBody = (
    <section className="settings-page extension-manager" aria-labelledby="extension-settings-heading">
        <SettingsHeading id="extension-settings-heading" title={selected?.title ?? "扩展管理"}
          description={selected?.kind === "data" ? `已卸载 · ${selected.id}` : selected?.id}
          actions={selected && selected.kind !== "data" && (
            <SettingsSwitch id="extension-enabled" checked={selected.enabled} disabled={busy}
              aria-label={`启用 ${selected.title}`} onChange={() => toggle(selected)} />
          )} />
        {!inventory.length && !error && (
          <SettingsGroup className="extension-manager-empty-state">
            <p className="extension-manager-empty" role="status">{loading ? "正在读取扩展…" : "还没有扩展。"}</p>
          </SettingsGroup>
        )}
        {selected && (
          <article className="extension-manager-detail" aria-busy={busy}>
            <SettingsGroup className="extension-manager-data">
              <div className="extension-manager-data-header">
                <div>
                  <h2>扩展数据</h2>
                  {dataKeyCount > 0 && <small>{dataKeyCount} 项</small>}
                </div>
                {data && entries.length > 0 && (
                  <Button variant="capsule" disabled={busy}
                    onClick={() => setConfirmation({ type: "delete", id: selected.id, title: selected.title, revision: data.revision })}>
                    清空数据
                  </Button>
                )}
              </div>
              {dataError ? <p className="extension-manager-error keyline-error-text" role="alert">{dataError}</p>
                : !data ? <p className="extension-manager-empty">正在读取数据…</p>
                : !entries.length && (
                  <p className="extension-manager-empty">这个扩展还没有保存数据。</p>
                )}
              {data && entries.map(([key, value]) => (
                <div className="extension-manager-data-item" key={key}>
                  <div className="extension-manager-data-row">
                    <button className="extension-manager-key" aria-expanded={expandedKey === key}
                      onClick={() => setExpandedKey(expandedKey === key ? undefined : key)}>
                      <span className="extension-manager-disclosure" aria-hidden="true">{expandedKey === key ? "▾" : "▸"}</span>
                      <span title={key}>{key || "空键名"}</span>
                    </button>
                    <Button variant="capsule" iconOnly disabled={busy} title="删除" aria-label={`删除 ${key || "空键名"}`}
                      onClick={() => setConfirmation({ type: "delete", id: selected.id, title: selected.title, revision: data.revision, key })}>
                      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 20 20" fill="none"
                        stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M3.5 5.5h13M7.5 5.5V3.7h5v1.8M5 5.5l.8 11h8.4l.8-11M8 8.5v5m4-5v5" />
                      </svg>
                    </Button>
                  </div>
                  {expandedKey === key && <pre tabIndex={0}>{valueText(value)}</pre>}
                </div>
              ))}
            </SettingsGroup>
            {selected.kind === "imported" && (
              <footer className="extension-manager-operations">
                <Button variant="capsule" disabled={busy}
                  onClick={() => setConfirmation({ type: "uninstall", id: selected.id, title: selected.title })}>
                  卸载扩展
                </Button>
              </footer>
            )}
          </article>
        )}
        {error && <p className="extension-manager-error keyline-error-text" role="alert">{error}</p>}
        {status && <p className="extension-manager-status" role="status">{status}</p>}
        {confirmation && (
          <Modal open size="compact"
            title={confirmation.type === "uninstall" ? "卸载扩展？" : confirmation.key === undefined ? "清空扩展数据？" : "删除此项数据？"}
            description={confirmation.type === "uninstall"
              ? `「${confirmation.title}」的源码将从 Keyline 移除，已有数据会保留。`
              : confirmation.key === undefined
                ? `「${confirmation.title}」保存的所有数据将永久删除。`
                : `「${confirmation.key || "空键名"}」及其内容将永久删除。`}
            onCancel={() => setConfirmation(undefined)}
            onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}
            actions={<>
              <Button variant="text" autoFocus onClick={() => setConfirmation(undefined)}>取消</Button>
              <Button variant="filled" data-destructive onClick={confirmOperation}>
                {confirmation.type === "uninstall" ? "卸载" : "删除"}
              </Button>
            </>}
          />
        )}
      </section>
  );

  if (embedded) {
    return (
      <div style={{ display: "grid", gridTemplateColumns: "220px minmax(0, 1fr)", gap: 18, alignItems: "start" }}>
        {sidebar}
        {pageBody}
      </div>
    );
  }

  return (
    <ManagementWindow sidebar={sidebar}>
      {pageBody}
    </ManagementWindow>
  );
}
