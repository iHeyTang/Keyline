import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { Button } from "../../packages/ui/index.js";
import { KEYLINE_RUNTIME_ID } from "../../packages/agent/runtime-catalog.ts";
import type { RuntimeAuthStateInfo, RuntimeProviderRecord } from "../../packages/agent/protocol.ts";
import { openKeylineAccountAuthModal } from "../shared/AccountAuthModal";
import { tr, useI18n } from "../shared/i18n";
import "./styles/keyline-ai-access.css";

export function keylineAiDisclosure() {
  return tr(
    "对话、附件和工具结果经 Keyline Cloud 发给所选模型，工具在本机执行。",
    "Keyline Cloud sends messages, attachments and tool results to the selected model. Tools run locally.",
  );
}

export function KeylineAiAccess({
  provider,
  auth,
  compact,
  refreshing,
  onRefresh,
}: {
  provider: RuntimeProviderRecord;
  auth?: RuntimeAuthStateInfo;
  compact?: boolean;
  refreshing?: boolean;
  onRefresh: () => Promise<void> | void;
}) {
  const { tr } = useI18n();
  const [probe, setProbe] = useState<RuntimeAuthStateInfo>();
  const [refreshCount, setRefreshCount] = useState(0);
  const [pending, setPending] = useState(false);
  useEffect(() => {
    if (provider.available || auth) return;
    let current = true;
    setProbe(undefined);
    void invoke<RuntimeAuthStateInfo[]>("agent_workspace_rpc", {
      method: "runtime_auth_status",
      args: { providerId: KEYLINE_RUNTIME_ID },
    }).catch(() => []).then((list) => {
      if (current) setProbe(list.find((item) => item.providerId === KEYLINE_RUNTIME_ID)
        ?? { providerId: KEYLINE_RUNTIME_ID, status: "unknown", checkedAt: Date.now() });
    });
    return () => { current = false; };
  }, [provider.available, provider.lastCheckedAt, auth, refreshCount]);

  const status = auth ?? probe;
  const needsLogin = !provider.available && status?.status === "unauthenticated";
  const busy = refreshing || pending;
  const refresh = async () => {
    setPending(true);
    try {
      await onRefresh();
    } finally {
      setRefreshCount((n) => n + 1);
      setPending(false);
    }
  };
  const signIn = (anchor: HTMLButtonElement) => openKeylineAccountAuthModal({
    nativeDialog: Boolean(anchor.closest("dialog[open]")),
    contextHint: tr("登录后查看模型和额度。", "Sign in to view models and quota."),
    onSuccess: () => { void refresh(); },
  });

  const detail = status?.detail;
  const versionMismatch = detail === "云端版本暂不支持 AI" || detail?.includes("云端服务版本暂不支持「Keyline AI」");
  const message = provider.available ? null
    : busy || !status ? tr("正在检查服务…", "Checking access…")
    : needsLogin ? tr("登录后查看模型和额度", "Sign in to view models and quota")
    : versionMismatch ? null
    : detail === "云端未开通 AI" ? tr("云端未开通 AI", "AI is not enabled")
    : detail === "暂时无法连接云端" ? tr("暂时无法连接云端", "Cloud unavailable")
    : detail === "无法读取模型和额度" ? tr("无法读取模型和额度", "Models and quota unavailable")
    : detail || tr("服务暂不可用", "Service unavailable");
  return (
    <div className="kl-ai-access" data-compact={compact || undefined}>
      {(!compact || message) && (
        <div className="kl-ai-access-copy">
          {!compact && <span>{keylineAiDisclosure()}</span>}
          {message && <span role="status">{message}</span>}
        </div>
      )}
      {!provider.available && status && (
        <Button
          type="button"
          variant={needsLogin ? "filled" : "glass"}
          size="small"
          disabled={busy}
          onClick={(event) => {
            if (needsLogin) signIn(event.currentTarget);
            else void refresh();
          }}
        >
          {needsLogin ? tr("登录 Keyline", "Sign in to Keyline") : tr("重新检查", "Check again")}
        </Button>
      )}
    </div>
  );
}
