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
    "对话、所选内容、相关上下文和工具结果会经 Keyline Cloud 发给 DeepSeek。工具按伙伴权限在本机执行。",
    "Messages, selected content, relevant context and tool results go to DeepSeek via Keyline Cloud. Tools run locally with this partner’s permissions.",
  );
}

export function KeylineAiAccess({
  provider,
  auth,
  refreshing,
  onRefresh,
}: {
  provider: RuntimeProviderRecord;
  auth?: RuntimeAuthStateInfo;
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
    contextHint: tr("登录后即可查看 Keyline AI 是否可用，无需配置 API Key。", "Sign in to check Keyline AI access. No API key needed."),
    onSuccess: () => { void refresh(); },
  });

  return (
    <div className="kl-ai-access">
      <div className="kl-ai-access-copy">
        <strong>DeepSeek Flash</strong>
        <span>{keylineAiDisclosure()}</span>
        {!provider.available && (
          <span role="status">
            {busy || !status ? tr("正在检查服务…", "Checking access…")
              : needsLogin ? tr("登录 Keyline 即可检查可用额度。", "Sign in to Keyline to check your allowance.")
              : status.detail || tr("服务暂不可用，请检查网络和账号权限后重试。", "Service unavailable. Check your connection and account access, then retry.")}
          </span>
        )}
      </div>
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
