import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useState } from "react";
import { Button, Modal, Switch } from "../../packages/ui/index.js";
import type { McpServerRecord, McpServerTransport } from "../../packages/agent/protocol.ts";
import { useNotice } from "../shared/FloatingNotice";
import { tr as translate, useI18n } from "../shared/i18n";
import { osCredentialStoreInline } from "../shared/platform-copy";
import { SettingsHeading } from "./controls";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

function errorMessageText(err: unknown): string {
  if (typeof err === "string" && err.trim()) return err;
  if (err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string") {
    return (err as { message: string }).message;
  }
  return translate("操作失败，请检查配置后重试。", "Operation failed. Please check the configuration and try again.");
}

function parseKeyValueLines(raw: string, separator: "=" | ":"): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf(separator);
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const val = trimmed.slice(idx + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

function formatKeyValueLines(record: Record<string, string> | undefined, separator: "=" | ":"): string {
  if (!record) return "";
  const glue = separator === ":" ? ": " : "=";
  return Object.entries(record).map(([k, v]) => `${k}${glue}${v}`).join("\n");
}

function parseCliArgsText(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.includes("\n")) {
    return trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  }
  const tokens: string[] = [];
  let current = "";
  let quote: "\"" | "'" | null = null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === "\"" || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

export default function McpServersSettings() {
  const { tr } = useI18n();
  const showNotice = useNotice();
  const showError = useNotice("error");

  const [servers, setServers] = useState<McpServerRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);

  // Add / Edit Modal state
  const [modalOpen, setModalOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [idInput, setIdInput] = useState("");
  const [nameInput, setNameInput] = useState("");
  const [transportInput, setTransportInput] = useState<McpServerTransport>("stdio");
  const [commandInput, setCommandInput] = useState("");
  const [argsInput, setArgsInput] = useState("");
  const [urlInput, setUrlInput] = useState("");
  const [envInput, setEnvInput] = useState("");
  const [headersInput, setHeadersInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    latencyMs: number;
    tools: { name: string; description?: string }[];
    message: string;
  } | null>(null);

  const loadServers = useCallback(async () => {
    setLoading(true);
    try {
      const list = await workspaceRpc<McpServerRecord[]>("mcp_servers_list");
      setServers(Array.isArray(list) ? list : []);
    } catch (err) {
      showError(errorMessageText(err));
    } finally {
      setLoading(false);
    }
  }, [showError]);

  useEffect(() => {
    void loadServers();
  }, [loadServers]);

  const openAddModal = () => {
    setEditingId(null);
    setIdInput("");
    setNameInput("");
    setTransportInput("stdio");
    setCommandInput("");
    setArgsInput("");
    setUrlInput("");
    setEnvInput("");
    setHeadersInput("");
    setModalError(null);
    setTestResult(null);
    setModalOpen(true);
  };

  const openEditModal = (srv: McpServerRecord) => {
    setEditingId(srv.id);
    setIdInput(srv.id);
    setNameInput(srv.name);
    setTransportInput(srv.transport);
    setCommandInput(srv.command ?? "");
    setArgsInput((srv.args ?? []).join(" "));
    setUrlInput(srv.url ?? "");
    setEnvInput(formatKeyValueLines(srv.env, "="));
    setHeadersInput(formatKeyValueLines(srv.headers, ":"));
    setModalError(null);
    setTestResult(null);
    setModalOpen(true);
  };

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    setModalError(null);
    try {
      const res = await workspaceRpc<{
        ok: boolean;
        latencyMs: number;
        tools: { name: string; description?: string }[];
        message: string;
      }>("mcp_server_test", {
        ...(editingId ? { id: editingId } : {}),
        transport: transportInput,
        ...(transportInput === "stdio"
          ? {
              command: commandInput.trim(),
              args: parseCliArgsText(argsInput),
              env: parseKeyValueLines(envInput, "="),
            }
          : {
              url: urlInput.trim(),
              headers: parseKeyValueLines(headersInput, ":"),
            }),
      });
      setTestResult(res);
    } catch (err) {
      setTestResult({
        ok: false,
        latencyMs: 0,
        tools: [],
        message: errorMessageText(err),
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    const name = nameInput.trim();
    if (!name) {
      setModalError(tr("请填写 MCP 服务名称。", "Please enter a server name."));
      return;
    }
    if (transportInput === "stdio" && !commandInput.trim()) {
      setModalError(tr("stdio 传输协议需要填写启动命令（如 npx、uvx、node）。", "stdio transport requires a command (e.g., npx, uvx, node)."));
      return;
    }
    if (transportInput !== "stdio" && !urlInput.trim()) {
      setModalError(tr("远程 MCP 服务需要填写有效的 URL 地址。", "Remote MCP server requires a valid URL."));
      return;
    }
    const existing = editingId ? servers.find((s) => s.id === editingId) : undefined;
    setSaving(true);
    setModalError(null);
    try {
      await workspaceRpc<McpServerRecord>("mcp_server_upsert", {
        ...(editingId ? { id: editingId } : (idInput.trim() ? { id: idInput.trim() } : {})),
        name,
        transport: transportInput,
        ...(transportInput === "stdio"
          ? {
              command: commandInput.trim(),
              args: parseCliArgsText(argsInput),
              env: parseKeyValueLines(envInput, "="),
            }
          : {
              url: urlInput.trim(),
              headers: parseKeyValueLines(headersInput, ":"),
            }),
        enabled: existing ? existing.enabled : true,
      });
      setModalOpen(false);
      await loadServers();
      showNotice(editingId ? tr("已更新 MCP 服务", "MCP server updated") : tr("已添加并启用 MCP 服务", "MCP server added and enabled"));
    } catch (err) {
      setModalError(errorMessageText(err));
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = async (srv: McpServerRecord, nextEnabled: boolean) => {
    setBusyId(srv.id);
    try {
      const updated = await workspaceRpc<McpServerRecord>("mcp_server_upsert", {
        id: srv.id,
        name: srv.name,
        transport: srv.transport,
        ...(srv.transport === "stdio"
          ? { command: srv.command ?? "", args: srv.args ?? [] }
          : { url: srv.url ?? "" }),
        enabled: nextEnabled,
      });
      setServers((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
    } catch (err) {
      showError(errorMessageText(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (serverId: string) => {
    setBusyId(serverId);
    try {
      await workspaceRpc("mcp_server_delete", { id: serverId });
      setServers((prev) => prev.filter((item) => item.id !== serverId));
      showNotice(tr("已删除 MCP 服务", "MCP server deleted"));
    } catch (err) {
      showError(errorMessageText(err));
    } finally {
      setBusyId(null);
    }
  };

  const enabledCount = servers.filter((s) => s.enabled).length;

  return (
    <section className="settings-page" aria-labelledby="mcp-servers-settings-heading">
      <SettingsHeading
        id="mcp-servers-settings-heading"
        title={tr("MCP 服务", "MCP Servers")}
        description={tr(
          "接入外部 MCP 服务（stdio、SSE 或 HTTP），启用后自动注入支持 MCP 的执行引擎。",
          "Connect external MCP servers (stdio, SSE, or HTTP). Enabled servers are injected automatically into supported runtimes.",
        )}
      />

      <div className="pp-set-section" data-settings-target="mcp-servers">
        <div className="pp-set-section-head pp-set-section-head-bar">
          <div className="pp-set-section-title-group">
            <h3>{tr("外部 MCP 服务", "External MCP Servers")}</h3>
            {enabledCount > 0 && (
              <span className="pp-set-count-tag">
                {tr("已启用 {count}", "{count} enabled", { count: enabledCount })}
              </span>
            )}
          </div>
          <Button type="button" variant="glass" size="small" onClick={openAddModal}>
            {tr("+ 添加 MCP", "+ Add MCP")}
          </Button>
        </div>

        <div className="pp-set-card">
          {loading && servers.length === 0 ? (
            <div className="pp-set-row">
              <span className="pp-set-desc">{tr("正在读取 MCP 服务…", "Loading MCP servers…")}</span>
            </div>
          ) : servers.length > 0 ? (
            servers.map((srv) => {
              const endpoint = srv.transport === "stdio"
                ? [srv.command, ...srv.args].filter(Boolean).join(" ")
                : (srv.url ?? "");
              const isBusy = busyId === srv.id;
              return (
                <div key={srv.id} className="pp-set-row pp-mcp-row">
                  <div className="pp-mcp-meta">
                    <div className="pp-mcp-title-row">
                      <label className="pp-set-label pp-mcp-name" htmlFor={`global-mcp-${srv.id}`}>
                        {srv.name}
                      </label>
                      <span className="pp-mcp-transport">
                        {srv.transport === "stdio" ? "stdio" : srv.transport === "sse" ? "SSE" : "HTTP"}
                      </span>
                    </div>
                    {endpoint && (
                      <span className="pp-mcp-endpoint" title={endpoint}>{endpoint}</span>
                    )}
                  </div>
                  <div className="pp-mcp-row-trail">
                    <div className="pp-mcp-actions">
                      <button
                        type="button"
                        className="pp-set-inline-btn"
                        disabled={isBusy}
                        onClick={() => openEditModal(srv)}
                      >
                        {tr("编辑", "Edit")}
                      </button>
                      <button
                        type="button"
                        className="pp-set-inline-btn pp-set-inline-btn-danger"
                        disabled={isBusy}
                        onClick={() => { void handleDelete(srv.id); }}
                      >
                        {tr("删除", "Delete")}
                      </button>
                    </div>
                    <Switch
                      id={`global-mcp-${srv.id}`}
                      checked={srv.enabled}
                      disabled={isBusy}
                      onChange={(e) => { void handleToggle(srv, e.target.checked); }}
                    />
                  </div>
                </div>
              );
            })
          ) : (
            <div className="pp-set-empty">
              <span className="pp-set-empty-icon" aria-hidden="true">
                <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="2.3" y="2.3" width="4.6" height="4.6" rx="1.1" />
                  <rect x="9.1" y="2.3" width="4.6" height="4.6" rx="1.1" />
                  <rect x="2.3" y="9.1" width="4.6" height="4.6" rx="1.1" />
                  <rect x="9.1" y="9.1" width="4.6" height="4.6" rx="1.1" />
                </svg>
              </span>
              <div className="pp-set-empty-copy">
                <span className="pp-set-label">{tr("暂未添加外部 MCP 服务", "No External MCP Servers Yet")}</span>
                <span className="pp-set-desc">
                  {tr(
                    "支持 stdio、SSE 与 HTTP 传输协议，开启后自动注入支持 MCP 的 CLI / ACP 引擎；Keyline 小工具默认全局可用。",
                    "Supports stdio, SSE, and HTTP transports. Enabled servers auto-inject into supported CLI / ACP runtimes; Keyline Micro-Tools are available globally by default.",
                  )}
                </span>
              </div>
            </div>
          )}
        </div>
      </div>

      <Modal
        open={modalOpen}
        title={editingId ? tr("编辑外部 MCP 服务", "Edit External MCP Server") : tr("添加外部 MCP 服务", "Add External MCP Server")}
        description={tr("启用后会自动注入所有支持 MCP 的执行引擎。", "Enabled servers are automatically injected into all MCP-capable runtimes.")}
        onCancel={() => !saving && setModalOpen(false)}
        actions={(
          <>
            <Button variant="text" disabled={saving} onClick={() => setModalOpen(false)}>
              {tr("取消", "Cancel")}
            </Button>
            <Button variant="glass" disabled={saving || testing} onClick={() => { void handleTest(); }}>
              {testing ? tr("测试中…", "Testing…") : tr("测试连接", "Test Connection")}
            </Button>
            <Button
              variant="filled"
              className="agent-modal-primary"
              disabled={saving || !nameInput.trim()}
              onClick={() => { void handleSave(); }}
            >
              {saving
                ? tr("保存中…", "Saving…")
                : editingId
                  ? tr("保存修改", "Save Changes")
                  : tr("添加并启用", "Add & Enable")}
            </Button>
          </>
        )}
      >
        <div className="pp-cap-modal-form">
          <div className="pp-cap-field-grid">
            <label className="pp-cap-field">
              <span>{tr("服务名称", "Server Name")}</span>
              <input
                type="text"
                className="pp-set-input pp-cap-input-full"
                value={nameInput}
                placeholder={tr("例如：Playwright 浏览器 / Context7", "e.g., Playwright Browser / Context7")}
                onChange={(e) => setNameInput(e.target.value)}
              />
            </label>
            <label className="pp-cap-field">
              <span>{tr("服务标识（可选）", "Server ID (Optional)")}</span>
              <input
                type="text"
                className="pp-set-input pp-set-input-mono pp-cap-input-full"
                disabled={Boolean(editingId)}
                value={idInput}
                placeholder={tr("留空自动生成，如 playwright", "Leave blank to auto-generate, e.g., playwright")}
                onChange={(e) => setIdInput(e.target.value)}
              />
            </label>
          </div>
          <div className="pp-cap-field">
            <span>{tr("传输协议", "Transport")}</span>
            <div className="pp-set-pills pp-set-pills-start" role="group" aria-label={tr("MCP 传输协议", "MCP transport")}>
              {(["stdio", "streamable_http", "sse"] as McpServerTransport[]).map((t) => (
                <button
                  key={t}
                  type="button"
                  className="pp-set-pill"
                  aria-pressed={transportInput === t}
                  onClick={() => setTransportInput(t)}
                >
                  {t === "stdio"
                    ? tr("本地命令（stdio）", "Local Command (stdio)")
                    : t === "streamable_http"
                      ? tr("远程 HTTP", "Remote HTTP")
                      : tr("远程 SSE", "Remote SSE")}
                </button>
              ))}
            </div>
          </div>

          {transportInput === "stdio" ? (
            <>
              <label className="pp-cap-field">
                <span>{tr("启动命令", "Command")}</span>
                <input
                  type="text"
                  className="pp-set-input pp-set-input-mono pp-cap-input-full"
                  value={commandInput}
                  placeholder={tr("例如：npx 或 uvx 或 node", "e.g., npx, uvx, or node")}
                  onChange={(e) => setCommandInput(e.target.value)}
                />
              </label>
              <label className="pp-cap-field">
                <span>{tr("命令参数（空格分隔或每行一个）", "Arguments (space-separated or one per line)")}</span>
                <input
                  type="text"
                  className="pp-set-input pp-set-input-mono pp-cap-input-full"
                  value={argsInput}
                  placeholder={tr("例如：-y @playwright/mcp@latest", "e.g., -y @playwright/mcp@latest")}
                  onChange={(e) => setArgsInput(e.target.value)}
                />
              </label>
              <label className="pp-cap-field">
                <span>{tr("环境变量（可选，每行 KEY=VALUE）", "Environment Variables (optional, KEY=VALUE per line)")}</span>
                <textarea
                  className="pp-set-textarea pp-cap-textarea-mono"
                  rows={3}
                  value={envInput}
                  placeholder={"API_KEY=xxx\nLOG_LEVEL=info"}
                  onChange={(e) => setEnvInput(e.target.value)}
                />
              </label>
            </>
          ) : (
            <>
              <label className="pp-cap-field">
                <span>{tr("服务地址（URL）", "Server URL")}</span>
                <input
                  type="text"
                  className="pp-set-input pp-set-input-mono pp-cap-input-full"
                  value={urlInput}
                  placeholder="https://example.com/mcp"
                  onChange={(e) => setUrlInput(e.target.value)}
                />
              </label>
              <label className="pp-cap-field">
                <span>{tr("请求头（可选，每行 Key: Value）", "Headers (optional, Key: Value per line)")}</span>
                <textarea
                  className="pp-set-textarea pp-cap-textarea-mono"
                  rows={3}
                  value={headersInput}
                  placeholder={"Authorization: Bearer your-token"}
                  onChange={(e) => setHeadersInput(e.target.value)}
                />
              </label>
            </>
          )}
          <p className="pp-set-hint" style={{ margin: "2px 0 0" }}>
            {tr("环境变量与请求头密钥会自动存入{store}，不在本地数据库明文落盘。", "Environment variables and header secrets are stored securely in the {store} rather than in plaintext in the local database.", { store: osCredentialStoreInline() })}
          </p>
          {testResult && (
            <div
              style={{
                padding: "8px 10px",
                borderRadius: 8,
                fontSize: 12,
                background: testResult.ok ? "rgba(16, 185, 129, 0.1)" : "rgba(239, 68, 68, 0.1)",
              }}
            >
              <div>
                <strong>{testResult.ok ? tr("✓ 连接成功", "✓ Connected") : tr("✗ 连接失败", "✗ Connection Failed")}</strong>
                {testResult.latencyMs > 0 ? ` (${testResult.latencyMs}ms)` : ""}{tr("：", ": ")}{testResult.message}
              </div>
              {testResult.tools.length > 0 && (
                <div style={{ marginTop: 4, color: "var(--muted)" }}>
                  {tr("工具预览：", "Tools preview: ")}
                  {testResult.tools.slice(0, 8).map((t) => t.name).join(tr("、", ", "))}
                  {testResult.tools.length > 8
                    ? tr(" 等 {count} 个", " ({count} total)", { count: testResult.tools.length })
                    : ""}
                </div>
              )}
            </div>
          )}
          {modalError && <p className="pp-modal-error" role="alert">{modalError}</p>}
        </div>
      </Modal>
    </section>
  );
}
