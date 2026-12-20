import { useEffect, useState } from "react";
import type {
  CapabilityAccount, CapabilityIdentity, CapabilityPlugin, McpLocalOptions,
} from "../../packages/agent/plugins/capability-types.ts";
import { useI18n } from "../shared/i18n";
import { capabilityRiskLabel } from "./capability-model";
import { capabilities } from "./capability-rpc";

type Operation = "authorize" | "reuse" | "test" | "disconnect";

function McpCatalog({ plugin, account }: { plugin: CapabilityPlugin; account: CapabilityAccount }) {
  const { tr } = useI18n();
  const tools = plugin.actions.filter(action => action.account === account.id);
  if (!tools.length) return null;
  return (
    <details className="kl-mcp-catalog">
      <summary>{tr("可用工具 · {n}", "Available tools · {n}", { n: tools.length })}</summary>
      <ul>
        {tools.map(tool => <li key={tool.id}>{tool.title} <small>{capabilityRiskLabel(tool.risk)}</small></li>)}
      </ul>
    </details>
  );
}

function RefreshGlyph() {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M16.7 10.7a6.75 6.75 0 1 1-1.6-5.1l1.3 1.45M16.4 3.1v3.95h-4" />
    </svg>
  );
}

function ConnectionMark({ state }: { state: "matched" | "checking" | "empty" | "warning" }) {
  return (
    <span className="kl-mcp-mark" data-state={state} aria-hidden="true">
      {state === "checking" ? <RefreshGlyph /> : (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
          {state === "matched" ? (
            <path d="M12 2.5c2.2 1.7 5.2 2.7 8 3v6c0 5-4.2 8.5-8 10-3.8-1.5-8-5-8-10v-6c2.8-.3 5.8-1.3 8-3ZM8.5 11.7l2.3 2.4 4.9-5" />
          ) : state === "warning" ? (
            <><circle cx="12" cy="12" r="9" /><path d="M12 7v6m0 3v.2" /></>
          ) : (
            <path d="M5 4.5h14a1.5 1.5 0 0 1 1.5 1.5v10h-17V6A1.5 1.5 0 0 1 5 4.5ZM2 19.5h20" />
          )}
        </svg>
      )}
    </span>
  );
}

export function McpConnectionChoices({ discovery, options, working, onRetry, onConnect }: {
  discovery: boolean;
  options?: McpLocalOptions;
  working?: Operation;
  onRetry: () => void;
  onConnect: (server?: string) => void;
}) {
  const { tr } = useI18n();
  const [selected, setSelected] = useState("");
  const sources = options?.sources ?? [];
  const server = sources.length === 1 ? sources[0] : sources.find(s => s.name === selected);
  const state = !options ? "checking" : sources.length ? "matched" : options.unavailable ? "warning" : "empty";
  const offerReuse = discovery && (state === "checking" || state === "matched");
  const retry = tr("重新检测", "Check again");
  return (
    <>
      {discovery && (
        <div className="kl-mcp-local">
          <ConnectionMark state={state} />
          <div className="kl-mcp-message" aria-live="polite" aria-atomic="true">
            <strong>
              {!options ? tr("正在检测本机授权…", "Checking local authorizations…")
                : sources.length ? tr("已检测到本机 Codex 授权", "Found an authorization in Codex")
                : options.unavailable ? tr("暂时无法检测本机授权", "Local authorization check unavailable")
                : tr("未找到可复用的本机授权", "No matching local authorization found")}
            </strong>
            <p>{sources.length
              ? tr("连接前会核对账号，授权仍由 Codex 管理。", "Keyline will verify the account. Codex keeps the authorization.")
              : options ? tr("可在浏览器中为 Keyline 单独授权。", "You can authorize Keyline separately in your browser.")
              : tr("正在检查 Codex 中的连接。", "Looking for a matching connection in Codex.")}</p>
          </div>
          <button type="button" className="kl-mcp-refresh" aria-label={retry} title={retry}
            disabled={!options} onClick={onRetry}>
            <RefreshGlyph />
          </button>
          {sources.length > 1 && (
            <div className="kl-mcp-sources">
              <select aria-label={tr("Codex 服务", "Codex server")} value={server?.name ?? ""}
                onChange={e => setSelected(e.currentTarget.value)}>
                <option value="" disabled>{tr("请选择要使用的 Codex 服务", "Choose a Codex server")}</option>
                {sources.map(source => <option key={source.name} value={source.name}>{source.name}</option>)}
              </select>
              <span className="keyline-disclosure-chevron" data-direction="down" aria-hidden="true" />
            </div>
          )}
        </div>
      )}
      <div className="kl-mcp-actions">
        <button type="button" className={offerReuse ? "kl-mcp-secondary" : "kl-cap-primary"}
          onClick={() => onConnect()}>
          {working === "authorize" ? tr("正在打开浏览器…", "Opening browser…")
            : offerReuse ? tr("单独授权 Keyline", "Authorize Keyline separately")
            : tr("在浏览器中授权", "Authorize in browser")}
        </button>
        {offerReuse && (
          <button type="button" className="kl-cap-primary" disabled={!server}
            onClick={() => server && onConnect(server.name)}>
            {working === "reuse" ? tr("正在验证连接…", "Verifying connection…")
              : tr("使用已有授权", "Use existing authorization")}
          </button>
        )}
      </div>
    </>
  );
}

export function McpAccountControls({ plugin, account, identity, run, auth }: {
  plugin: CapabilityPlugin;
  account: CapabilityAccount;
  identity?: CapabilityIdentity;
  run: (callback: () => Promise<void>) => void;
  auth: (account: CapabilityAccount, remove?: boolean) => Promise<void>;
}) {
  const { tr } = useI18n();
  const [options, setOptions] = useState<McpLocalOptions>();
  const [retry, setRetry] = useState(0);
  const [confirm, setConfirm] = useState<"switch" | "disconnect">();
  const [working, setWorking] = useState<Operation>();
  const [test, setTest] = useState<Awaited<ReturnType<typeof capabilities.testMcp>>>();
  const linked = identity?.connected || identity?.reauthorize;
  const codex = identity?.source === "codex";
  const detect = !!account.mcpDiscovery && !linked && !identity?.pending;
  const label = test?.accountLabel ?? identity?.accountLabel;
  useEffect(() => {
    setOptions(undefined);
    if (!detect) return;
    let current = true;
    void capabilities.detectMcp(plugin.slug, account.id)
      .catch(() => ({ sources: [], unavailable: true }))
      .then(result => { if (current) setOptions(result); });
    return () => { current = false; };
  }, [detect, plugin.slug, account.id, retry]);

  const perform = (operation: Operation, action: () => Promise<unknown>) => run(async () => {
    setWorking(operation);
    setTest(undefined);
    try {
      await action();
    } finally {
      setWorking(undefined);
    }
  });

  return (
    <div className="kl-mcp-account" aria-busy={!!working}>
      {linked && (
        <div className="kl-mcp-linked">
          <span className="kl-mcp-dot" data-state={identity?.reauthorize || identity?.error ? "warn" : "ready"} aria-hidden="true" />
          <strong>{identity?.reauthorize ? tr("连接待验证", "Connection unverified")
            : [tr("已连接", "Connected"), label].filter(Boolean).join(" · ")}</strong>
          <small>{codex ? "Codex" + (identity?.sourceName ? " / " + identity.sourceName : "")
            : tr("Keyline 独立授权", "Keyline authorization")}</small>
        </div>
      )}
      {identity?.connected && <McpCatalog plugin={plugin} account={account} />}
      {identity?.error && <p role="alert">{identity.error}</p>}
      {identity?.pending ? (
        <div className="kl-mcp-local" role="status">
          <ConnectionMark state="checking" />
          <div className="kl-mcp-message">
            <strong>{tr("等待浏览器授权", "Waiting for browser authorization")}</strong>
            <p>{tr("完成授权后会自动更新连接状态。", "The connection will update automatically when you finish.")}</p>
          </div>
        </div>
      ) : !linked ? (
        <McpConnectionChoices discovery={detect} options={options} working={working} onRetry={() => setRetry(value => value + 1)}
          onConnect={server => server
            ? perform("reuse", () => capabilities.reuseMcp(plugin.slug, account.id, server))
            : perform("authorize", () => auth(account))} />
      ) : confirm ? (
        <>
          <p>{confirm === "switch" && tr("请先断开当前连接，再选择新的授权。", "Disconnect first, then choose a new authorization. ")}
            {codex ? tr("解除关联后，伙伴将失去此账号的工具权限。Codex 的授权会保留。",
              "Unlinking removes partner access to these tools and keeps your Codex authorization.")
              : tr("断开后，伙伴将失去此账号的工具权限。", "Disconnecting removes partner access to these tools.")}</p>
          <div className="kl-mcp-actions">
            <button type="button" onClick={() => setConfirm(undefined)}>{tr("取消", "Cancel")}</button>
            <button type="button" className="kl-cap-primary" onClick={() => perform("disconnect", () => auth(account, true))}>
              {working === "disconnect" ? tr("正在断开…", "Disconnecting…")
                : confirm === "switch" ? tr("断开并继续", "Disconnect and continue")
                : codex ? tr("确认解除关联", "Confirm unlink") : tr("确认断开", "Confirm disconnect")}
            </button>
          </div>
        </>
      ) : (
        <>
          {!identity?.reauthorize && <>
            {test && !identity?.error && <p role="status">{tr("连接正常，已读取 {n} 个工具。", "Connected. Found {n} tools.", { n: test.toolCount })}</p>}
            {!label && account.mcpDiscovery && <p>{test || codex ? tr("服务未提供账号名称。", "The service did not return an account name.")
              : tr("测试连接时会尝试只读查询当前账号。", "Testing will try to read the current account name.")}</p>}
            <p>{tr("在伙伴的「应用账号与操作授权」中选择允许使用的工具。", "Choose tools under Application accounts and action grants in partner settings.")}</p>
          </>}
          <div className="kl-mcp-actions">
            <button type="button" className="kl-mcp-link" onClick={() => setConfirm("disconnect")}>
              {codex ? tr("解除关联", "Unlink") : tr("断开连接", "Disconnect")}
            </button>
            <button type="button" onClick={() => setConfirm("switch")}>{tr("切换账号", "Switch account")}</button>
            <button type="button" className="kl-cap-primary" onClick={() => perform("test", async () => {
              setTest(await capabilities.testMcp(plugin.slug, account.id));
            })}>
              {working === "test" ? tr("正在测试…", "Testing…") : tr("测试连接", "Test connection")}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
