import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Button } from "../../packages/ui/index.js";
import type { LightBrainConfig, RuntimeKind, RuntimeProviderRecord } from "../../packages/agent/protocol.ts";
import { RuntimeEngineIcon } from "../panels/RuntimeEngineIcon";
import { SettingsGroup, SettingsInput, SettingsRow, SettingsSelect, SettingsSwitch } from "./controls";
import { errorMessage } from "./Preferences";

const RUNTIME_KIND_LABELS: Record<Exclude<RuntimeKind, "builtin_api">, string> = {
  cli_process: "通用 CLI 进程",
  acp_local: "ACP 协议代理",
};

type ExternalRuntimeKind = Exclude<RuntimeKind, "builtin_api">;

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
  const [customKind, setCustomKind] = useState<ExternalRuntimeKind>("cli_process");
  const [customCommand, setCustomCommand] = useState("");
  const [customArgs, setCustomArgs] = useState("");

  const load = useCallback(async () => {
    try {
      const [list, lb] = await Promise.all([
        workspaceRpc<RuntimeProviderRecord[]>("runtime_providers_list"),
        workspaceRpc<LightBrainConfig>("workspace_light_brain_get"),
      ]);
      setProviders(list.filter((p) => p.kind !== "builtin_api"));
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
      const list = (await workspaceRpc<RuntimeProviderRecord[]>("runtime_discover"))
        .filter((p) => p.kind !== "builtin_api");
      setProviders(list);
      setStatus(`已扫描完成，当前可用执行引擎 ${list.filter((p) => p.available).length} 个。`);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  async function toggleAutomation(
    key: "enableAutoRouting" | "enableMemoryReview" | "enableContextSummary",
    enabled: boolean,
  ) {
    if (!lightBrain) return;
    const isActive = lightBrain.mode !== "disabled";
    const next = {
      enableAutoRouting: isActive && lightBrain.enableAutoRouting,
      enableMemoryReview: isActive && lightBrain.enableMemoryReview,
      enableContextSummary: isActive && lightBrain.enableContextSummary,
      [key]: enabled,
    };
    const anyEnabled = next.enableAutoRouting || next.enableMemoryReview || next.enableContextSummary;
    setBusy(true);
    setError("");
    try {
      const updated = await workspaceRpc<LightBrainConfig>("workspace_light_brain_set", {
        ...next,
        mode: anyEnabled ? "auto" : "disabled",
      });
      setLightBrain(updated);
      setStatus("后台辅助设置已保存。");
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
        config: customKind === "acp_local"
          ? { args: argsList }
          : { argsTemplate: argsList, promptMode: "stdin", outputMode: "plain_text" },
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
      <SettingsGroup title="本地 CLI 执行器">
        <SettingsRow label="自动探测执行器" description="探测本机已登录的 Codex、Claude Code、Gemini、Antigravity (agy)、DeepSeek Harness (dsh) 与 ACP 工具，免额外 API Key。">
          <div className="settings-inline-controls">
            <Button variant="capsule" disabled={busy} onClick={() => { void discover(); }}>
              {busy ? "扫描中…" : "扫描本机 CLI"}
            </Button>
            <Button variant="text" onClick={() => { void invoke("agent_workspace_open").catch(() => {}); }}>
              在独立窗口打开
            </Button>
          </div>
        </SettingsRow>
        {providers.length === 0 ? (
          <SettingsRow
            label="尚未检测到本地 CLI 执行引擎"
            description="点击上方「扫描本机 CLI」探测已安装工具，或在下方添加自定义 CLI / ACP 命令。"
          >
            <span style={{ color: "var(--settings-muted)" }}>空</span>
          </SettingsRow>
        ) : providers.map((provider) => (
          <SettingsRow
            key={provider.id}
            label={(
              <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                <span
                  style={{
                    display: "inline-flex",
                    color: provider.available ? undefined : "var(--settings-muted)",
                  }}
                >
                  <RuntimeEngineIcon provider={provider} size={15} monochrome={!provider.available} />
                </span>
                <span>
                  {provider.name}
                  {provider.kind !== "builtin_api" ? ` · ${RUNTIME_KIND_LABELS[provider.kind]}` : ""}
                </span>
              </span>
            )}
            description={provider.command ? `${provider.command}${provider.detectedVersion ? ` · ${provider.detectedVersion}` : ""}` : "本地 CLI 执行引擎"}
          >
            <div className="settings-inline-controls">
              <span style={{ color: provider.available ? "var(--settings-positive)" : "var(--settings-muted)" }}>
                {provider.available ? "可用" : "未检测到"}
              </span>
              <Button variant="text" disabled={busy} onClick={() => { void removeProvider(provider.id); }}>删除</Button>
            </div>
          </SettingsRow>
        ))}
      </SettingsGroup>

      <form onSubmit={(event) => { void addCustomProvider(event); }}>
        <SettingsGroup title="添加自定义 CLI">
          <SettingsRow label="名称" htmlFor="custom-cli-name" description="在新建专职智能体时显示的执行器名称。">
            <SettingsInput id="custom-cli-name" value={customName} placeholder="例如：dsh / agy"
              onChange={(e) => setCustomName(e.target.value)} />
          </SettingsRow>
          <SettingsRow label="协议类型" htmlFor="custom-cli-kind">
            <SettingsSelect id="custom-cli-kind"
              selectedLabel={RUNTIME_KIND_LABELS[customKind]}
              value={customKind}
              onChange={(e) => setCustomKind(e.target.value as ExternalRuntimeKind)}>
              <option value="cli_process">{RUNTIME_KIND_LABELS.cli_process}</option>
              <option value="acp_local">{RUNTIME_KIND_LABELS.acp_local}</option>
            </SettingsSelect>
          </SettingsRow>
          <SettingsRow label="命令或路径" htmlFor="custom-cli-cmd" description="可执行文件名（需在 PATH 中）或绝对路径。">
            <SettingsInput id="custom-cli-cmd" value={customCommand} placeholder="例如：dsh 或 /usr/local/bin/agy"
              onChange={(e) => setCustomCommand(e.target.value)} />
          </SettingsRow>
          <SettingsRow label="参数模板（可选）" htmlFor="custom-cli-args" description="空格分隔，支持 {{prompt}} / {{cwd}} / {{sessionId}} 占位符。">
            <div className="settings-inline-controls">
              <SettingsInput id="custom-cli-args" value={customArgs} placeholder="例如：exec --json"
                onChange={(e) => setCustomArgs(e.target.value)} />
              <Button variant="capsule" type="submit" disabled={busy || !customName.trim() || !customCommand.trim()}>
                添加
              </Button>
            </div>
          </SettingsRow>
        </SettingsGroup>
      </form>

      {lightBrain && (
        <SettingsGroup title="后台智能辅助">
          <SettingsRow
            label="自动分派与后台转任务"
            htmlFor="lb-auto-routing"
            description="未指定伙伴时自动匹配负责人，并将复杂耗时请求拆为后台任务。"
          >
            <SettingsSwitch
              id="lb-auto-routing"
              checked={lightBrain.mode !== "disabled" && lightBrain.enableAutoRouting}
              disabled={busy}
              onChange={(e) => { void toggleAutomation("enableAutoRouting", e.target.checked); }}
            />
          </SettingsRow>
          <SettingsRow
            label="自动整理长期记忆"
            htmlFor="lb-memory-review"
            description="每轮回复后自动提炼你的偏好与约束（纯本地 CLI 场景可关闭以减少额外调用）。"
          >
            <SettingsSwitch
              id="lb-memory-review"
              checked={lightBrain.mode !== "disabled" && lightBrain.enableMemoryReview}
              disabled={busy}
              onChange={(e) => { void toggleAutomation("enableMemoryReview", e.target.checked); }}
            />
          </SettingsRow>
          <SettingsRow
            label="长对话自动摘要"
            htmlFor="lb-context-summary"
            description="对话接近上下文上限时自动压缩早期轮次。"
          >
            <SettingsSwitch
              id="lb-context-summary"
              checked={lightBrain.mode !== "disabled" && lightBrain.enableContextSummary}
              disabled={busy}
              onChange={(e) => { void toggleAutomation("enableContextSummary", e.target.checked); }}
            />
          </SettingsRow>
        </SettingsGroup>
      )}

      {status && <p className="settings-saved" role="status">{status}</p>}
      {error && <p className="settings-error keyline-error-text" role="alert">{error}</p>}
    </div>
  );
}
