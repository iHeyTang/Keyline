import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Button } from "../../packages/ui/index.js";
import type { LightBrainConfig, LightBrainMode, RuntimeKind, RuntimeProviderRecord } from "../../packages/agent/protocol.ts";
import { SettingsGroup, SettingsInput, SettingsRow, SettingsSwitch } from "./controls";
import { errorMessage } from "./Preferences";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

export default function AgentRuntimeSettings() {
  const [providers, setProviders] = useState<RuntimeProviderRecord[]>([]);
  const [lightBrain, setLightBrain] = useState<LightBrainConfig | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  // Custom CLI form
  const [customName, setCustomName] = useState("");
  const [customKind, setCustomKind] = useState<RuntimeKind>("cli_process");
  const [customCommand, setCustomCommand] = useState("");
  const [customArgs, setCustomArgs] = useState("");

  const load = useCallback(async () => {
    try {
      const [list, lb] = await Promise.all([
        workspaceRpc<RuntimeProviderRecord[]>("runtime_providers_list"),
        workspaceRpc<LightBrainConfig>("workspace_light_brain_get"),
      ]);
      setProviders(list);
      setLightBrain(lb);
      setError("");
    } catch (failure) {
      setError(errorMessage(failure));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function discover() {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const list = await workspaceRpc<RuntimeProviderRecord[]>("runtime_discover");
      setProviders(list);
      setStatus(`已扫描完成，当前可用执行器 ${list.filter((p) => p.available).length} 个。`);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  async function updateLightBrain(patch: Partial<LightBrainConfig>) {
    setBusy(true);
    setError("");
    try {
      const updated = await workspaceRpc<LightBrainConfig>("workspace_light_brain_set", patch);
      setLightBrain(updated);
      setStatus("轻脑设置已保存。");
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  async function addCustomProvider(event: FormEvent) {
    event.preventDefault();
    if (!customName.trim() || !customCommand.trim()) return;
    setBusy(true);
    setError("");
    try {
      const argsList = customArgs.trim() ? customArgs.trim().split(/\s+/) : [];
      await workspaceRpc("runtime_provider_upsert", {
        name: customName.trim(),
        kind: customKind,
        preset: customKind === "acp_local" ? "acp" : "custom",
        command: customCommand.trim(),
        config: customKind === "acp_local" ? { args: argsList } : { argsTemplate: argsList, promptMode: "stdin", outputMode: "plain_text" },
      });
      await workspaceRpc("runtime_probe");
      setCustomName("");
      setCustomCommand("");
      setCustomArgs("");
      await load();
      setStatus("已添加自定义本地 CLI 执行器。");
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  async function removeProvider(id: string) {
    setBusy(true);
    setError("");
    try {
      await workspaceRpc("runtime_provider_delete", { id });
      await load();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="settings-form">
      <SettingsGroup>
        <SettingsRow label="本地 CLI 执行器" description="自动探测本机已登录的 Codex、Claude Code、Gemini、Antigravity (agy)、dsh 与 ACP 工具，免额外 API Key。">
          <div className="settings-inline-controls">
            <Button variant="capsule" disabled={busy} onClick={() => { void discover(); }}>
              {busy ? "扫描中…" : "扫描本机 CLI"}
            </Button>
            <Button variant="text" onClick={() => { void invoke("agent_workspace_open").catch(() => {}); }}>
              打开多智能体工作台
            </Button>
          </div>
        </SettingsRow>
        {providers.map((provider) => (
          <SettingsRow
            key={provider.id}
            label={`${provider.name} (${provider.kind})`}
            description={provider.command ? `${provider.command}${provider.detectedVersion ? ` · ${provider.detectedVersion}` : ""}` : "使用 Keyline AI 服务凭据"}
          >
            <div className="settings-inline-controls">
              <span>{provider.available ? "可用" : "未检测到"}</span>
              {provider.id !== "builtin-api" && (
                <Button variant="text" disabled={busy} onClick={() => { void removeProvider(provider.id); }}>删除</Button>
              )}
            </div>
          </SettingsRow>
        ))}
      </SettingsGroup>

      <form onSubmit={(event) => { void addCustomProvider(event); }}>
        <SettingsGroup>
          <SettingsRow label="添加自定义 CLI" description="接入 agy、dsh 或任意本地自动化命令行脚本。">
            <div className="settings-inline-controls" style={{ flexWrap: "wrap" }}>
              <SettingsInput value={customName} placeholder="名称（如 dsh）" onChange={(e) => setCustomName(e.target.value)} />
              <select value={customKind} onChange={(e) => setCustomKind(e.target.value as RuntimeKind)}>
                <option value="cli_process">通用 CLI 进程</option>
                <option value="acp_local">ACP 协议代理</option>
              </select>
              <SettingsInput value={customCommand} placeholder="命令或绝对路径" onChange={(e) => setCustomCommand(e.target.value)} />
              <SettingsInput value={customArgs} placeholder="参数模板（空格分隔）" onChange={(e) => setCustomArgs(e.target.value)} />
              <Button variant="capsule" type="submit" disabled={busy || !customName.trim() || !customCommand.trim()}>添加</Button>
            </div>
          </SettingsRow>
        </SettingsGroup>
      </form>

      {lightBrain && (
        <SettingsGroup>
          <SettingsRow label="双轨轻脑模式" description="无 API Key 时可设为本地 CLI 或禁用，由专职智能体直接接管。">
            <select value={lightBrain.mode} disabled={busy}
              onChange={(e) => { void updateLightBrain({ mode: e.target.value as LightBrainMode }); }}>
              <option value="auto">自动（优先 API，无 Key 自动降级）</option>
              <option value="api">仅用 HTTP API</option>
              <option value="local_cli">使用本地 CLI 执行器</option>
              <option value="disabled">禁用轻脑（纯显式路由）</option>
            </select>
          </SettingsRow>
          <SettingsRow label="自动任务路由" htmlFor="lb-auto-routing" description="自动将耗时请求拆分或转移到后台任务。">
            <SettingsSwitch id="lb-auto-routing" checked={lightBrain.enableAutoRouting} disabled={busy}
              onChange={(e) => { void updateLightBrain({ enableAutoRouting: e.target.checked }); }} />
          </SettingsRow>
          <SettingsRow label="自动长期记忆整理" htmlFor="lb-memory-review" description="每轮回复后自动提炼偏好与约束（纯本地 CLI 模式可关闭以省耗时）。">
            <SettingsSwitch id="lb-memory-review" checked={lightBrain.enableMemoryReview} disabled={busy}
              onChange={(e) => { void updateLightBrain({ enableMemoryReview: e.target.checked }); }} />
          </SettingsRow>
          <SettingsRow label="自动上下文滚动摘要" htmlFor="lb-context-summary" description="上下文接近预算时自动压缩早期轮次。">
            <SettingsSwitch id="lb-context-summary" checked={lightBrain.enableContextSummary} disabled={busy}
              onChange={(e) => { void updateLightBrain({ enableContextSummary: e.target.checked }); }} />
          </SettingsRow>
        </SettingsGroup>
      )}

      {status && <p className="settings-saved" role="status">{status}</p>}
      {error && <p className="settings-error keyline-error-text" role="alert">{error}</p>}
    </div>
  );
}
