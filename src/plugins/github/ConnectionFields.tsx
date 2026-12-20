import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button } from "../../../packages/ui/index.js";
import type { PlatformEndpoint, PlatformEndpointSummary, PlatformEndpointUpsertInput } from "../../../packages/agent/protocol.ts";
import { useI18n, type tr } from "../../shared/i18n";

interface GhCliStatus {
  installed: boolean;
  authenticated: boolean;
  hostname?: string;
  login?: string;
  message?: string;
}

type AccountForm = {
  endpointId?: string;
  label: string;
  enabled: boolean;
  hasExistingSecret: boolean;
  pluginFields: Record<string, string>;
};

type CredentialsProps = {
  form: AccountForm;
  saving: boolean;
  workspaceRpc<T>(method: string, args: Record<string, unknown>): Promise<T>;
  onChange(patch: Record<string, string>): void;
  onImport(saved: PlatformEndpoint): Promise<void>;
  onError(error: unknown): void;
};

function Credentials({ form, saving, workspaceRpc, onChange, onImport, onError }: CredentialsProps) {
  const { tr: t } = useI18n();
  const [ghCliStatus, setGhCliStatus] = useState<GhCliStatus | null>(null);
  const [importingGhCli, setImportingGhCli] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void workspaceRpc<GhCliStatus>("github_gh_cli_inspect", {})
      .then((res) => {
        if (!cancelled) setGhCliStatus(res);
      })
      .catch(() => {
        if (!cancelled) setGhCliStatus(null);
      });
    return () => { cancelled = true; };
  }, [workspaceRpc]);

  const handleImportGhCli = async () => {
    setImportingGhCli(true);
    onError(null);
    try {
      const saved = await workspaceRpc<PlatformEndpoint>("github_gh_cli_import", {
        ...(form.endpointId ? { endpointId: form.endpointId } : {}),
        ...(form.label.trim() ? { label: form.label.trim() } : {}),
      });
      await onImport(saved);
    } catch (err) {
      onError(err);
    } finally {
      setImportingGhCli(false);
    }
  };

  return (
    <>
      {ghCliStatus?.authenticated && (
        <div
          className="pp-set-card"
          style={{ padding: "10px 12px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}
        >
          <div className="pp-set-copy">
            <span className="pp-set-label">{t("检测到本机已登录 GitHub CLI", "Local GitHub CLI login detected")}</span>
            <span className="pp-set-desc">{ghCliStatus.message}</span>
          </div>
          <Button
            variant="filled"
            size="small"
            disabled={importingGhCli || saving}
            onClick={() => { void handleImportGhCli(); }}
          >
            {importingGhCli ? t("导入中…", "Importing…") : t("一键导入", "One-Click Import")}
          </Button>
        </div>
      )}

      <div className="pp-onboard-field">
        <label className="pp-onboard-label">
          Personal Access Token (PAT)
          {form.hasExistingSecret && <span className="pp-onboard-optional">{t("留空保留现有密钥", "Leave blank to keep existing secret")}</span>}
        </label>
        <input
          type="password"
          className="pp-onboard-input"
          value={form.pluginFields.githubToken}
          onChange={(e) => onChange({ githubToken: e.target.value, githubAuthKind: "pat" })}
          placeholder={form.hasExistingSecret
            ? t("已保存（输入新 Token 可覆盖）", "Saved (enter a new token to replace)")
            : t("ghp_... 或 github_pat_...", "ghp_... or github_pat_...")}
        />
        <span className="pp-set-desc" style={{ marginTop: 4 }}>
          {t(
            "建议授予仓库 Issues / Pull Requests 读写权限（Fine-grained PAT 或 classic `repo`）。",
            "Recommended: grant read/write access to repository Issues & Pull Requests (Fine-grained PAT or classic `repo`).",
          )}
          <button
            type="button"
            className="pp-text-link"
            style={{ marginLeft: 6 }}
            onClick={() => { void invoke("agent_open_link", { url: "https://github.com/settings/personal-access-tokens/new" }).catch(() => {}); }}
          >
            {t("去 GitHub 创建 Token →", "Create Token on GitHub →")}
          </button>
        </span>
      </div>

      <div className="pp-onboard-field">
        <label className="pp-onboard-label">
          {t("API 地址", "API Base URL")}
          <span className="pp-onboard-optional">{t("GitHub Enterprise 可改", "Customizable for GitHub Enterprise")}</span>
        </label>
        <input
          type="text"
          className="pp-onboard-input"
          value={form.pluginFields.githubApiBaseUrl}
          onChange={(e) => onChange({ githubApiBaseUrl: e.target.value })}
          placeholder="https://api.github.com"
        />
      </div>
    </>
  );
}

function LiveStats({ item }: { item: PlatformEndpointSummary }) {
  const { tr: t } = useI18n();
  const { githubWatcherCount } = item;
  return (
    <>
      <span className="pp-conn-live-stat">· {t("全部伙伴可用（桥接工具）", "Available to all Partners (Bridge Tool)")}</span>
      {(githubWatcherCount ?? 0) > 0 && (
        <span className="pp-conn-live-stat">
          · {t("{count} 条仓库监听", "{count} repo watchers", { count: githubWatcherCount })}
        </span>
      )}
    </>
  );
}

function read(endpoint?: PlatformEndpoint): Record<string, string> {
  return {
    githubToken: "",
    githubApiBaseUrl: endpoint?.config.githubApiBaseUrl || "https://api.github.com",
    githubWebBaseUrl: endpoint?.config.githubWebBaseUrl || "https://github.com",
    githubAuthKind: endpoint?.config.githubAuthKind || "pat",
  };
}

function endpointInput(form: AccountForm, t: typeof tr): PlatformEndpointUpsertInput {
  const { githubToken, githubApiBaseUrl, githubWebBaseUrl, githubAuthKind } = form.pluginFields;
  return {
    ...(form.endpointId ? { endpointId: form.endpointId } : {}),
    platform: "github",
    identityKind: "user_oauth",
    label: form.label.trim() || t("GitHub 账号", "GitHub Account"),
    enabled: form.enabled,
    config: {
      githubApiBaseUrl: githubApiBaseUrl.trim() || "https://api.github.com",
      githubWebBaseUrl: githubWebBaseUrl.trim() || "https://github.com",
      githubAuthKind: githubAuthKind === "gh_cli" || githubAuthKind === "oauth" ? githubAuthKind : "pat",
    },
    ...(githubToken.trim() ? { secrets: { githubToken: githubToken.trim() } } : {}),
  };
}

function validate(payload: PlatformEndpointUpsertInput, t: typeof tr) {
  if (!payload.endpointId && !payload.secrets?.githubToken) {
    throw new Error(t(
      "请填写 GitHub Personal Access Token，或点击上方「从本机 gh CLI 一键导入」。",
      "Please enter a GitHub Personal Access Token or click \"One-Click Import\" from local gh CLI above.",
    ));
  }
}

function deleteNotice(item: PlatformEndpointSummary, t: typeof tr) {
  return item.githubWatcherCount ? t(
    " · {count} 条 GitHub 仓库监听（将被自动暂停）",
    " · {count} GitHub repo watchers (will be paused automatically)",
    { count: item.githubWatcherCount },
  ) : null;
}

export const githubPlugin = {
  platform: "github" as const,
  shareBridge: true,
  defaultLabel: (t: typeof tr) => t("GitHub 账号", "GitHub Account"),
  description: (t: typeof tr) => t(
    "绑定到软件连接池，支持 Personal Access Token 或从本机 gh CLI 一键导入",
    "Connect to the app connection pool using a Personal Access Token or one-click import from local gh CLI",
  ),
  actorHandle: (endpoint: PlatformEndpoint) => endpoint.config.githubLogin,
  syncLabel: (t: typeof tr) => t("验证", "Verify"),
  deleteNotice, validate, endpointInput, read, Credentials, LiveStats,
};
