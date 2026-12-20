import { useEffect, useState } from "react";
import type {
  CapabilityAccount, CapabilityIdentity, CapabilityPlugin, McpLocalOptions,
} from "../../packages/agent/plugins/capability-types.ts";
import { makeExtensionMonogramSvg } from "../shared/connector-extension-ui";
import { useI18n } from "../shared/i18n";
import { PluginIcon } from "../shared/PluginIcon";
import { capabilityRiskLabel, safeCapabilityUrl } from "./capability-model";
import { capabilities } from "./capability-rpc";

type Operation = "authorize" | "reuse" | "test" | "disconnect";

function McpCatalog({ plugin, account }: { plugin: CapabilityPlugin; account: CapabilityAccount }) {
  const { tr } = useI18n();
  const skills = plugin.skillChoices ?? [];
  const tools = plugin.actions.filter(action => action.account === account.id);
  if (!skills.length && !tools.length) return null;
  return (
    <div className="kl-mcp-catalog">
      {skills.length > 0 && (
        <details>
          <summary>
            {tr("配套技能 · {n}", "Included skills · {n}", { n: skills.length })}
            <small>{skills.map(skill => skill.title).join(" · ")}</small>
          </summary>
          <ul>
            {skills.map(skill => (
              <li key={skill.id}>
                {skill.title}
                {skill.summary && <p>{skill.summary}</p>}
              </li>
            ))}
          </ul>
        </details>
      )}
      {tools.length > 0 && (
        <details>
          <summary>{tr("可用工具 · {n}", "Available tools · {n}", { n: tools.length })}</summary>
          <ul>
            {tools.map(tool => <li key={tool.id}>{tool.title} <small>· {capabilityRiskLabel(tool.risk)}</small></li>)}
          </ul>
        </details>
      )}
    </div>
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
  return (
    <>
      {discovery && (
        <div className="kl-mcp-local">
          <div className="kl-cap-row">
            <strong className="kl-cap-grow" aria-live="polite">
              {!options ? tr("正在检测本机授权…", "Checking local authorizations…")
                : sources.length ? tr("已检测到本机 Codex 授权", "Found an authorization in Codex")
                : options.unavailable ? tr("暂时无法检测本机授权", "Local authorization check unavailable")
                : tr("未找到可复用的本机授权", "No matching local authorization found")}
            </strong>
            {options && <button type="button" className="kl-mcp-link" onClick={onRetry}>
              {tr("重新检测", "Check again")}
            </button>}
          </div>
          {sources.length > 1 && (
            <select aria-label={tr("Codex 服务", "Codex server")} value={server?.name ?? ""}
              onChange={e => setSelected(e.currentTarget.value)}>
              <option value="" disabled>{tr("请选择要使用的 Codex 服务", "Choose a Codex server")}</option>
              {sources.map(source => <option key={source.name} value={source.name}>{source.name}</option>)}
            </select>
          )}
          {sources.length > 0 && <p>{tr(
            "授权由 Codex 保管。Keyline 会只读核对当前账号，无法核对时请单独授权。",
            "Codex keeps the authorization. Keyline checks the account in read-only mode. If verification fails, authorize Keyline separately.",
          )}</p>}
        </div>
      )}
      <p>{discovery && !sources.length && tr("连接时会尝试只读查询当前账号。", "Keyline will try to read the current account name. ")}
        {tr("连接后，请在伙伴的「应用账号与操作授权」中选择允许使用的工具。",
        "After connecting, choose tools under Application accounts and action grants in partner settings.")}</p>
      <div className="kl-mcp-actions">
        <button type="button" className={sources.length ? "" : "kl-cap-primary"} onClick={() => onConnect()}>
          {working === "authorize" ? tr("正在打开浏览器…", "Opening browser…")
            : sources.length ? tr("单独授权 Keyline", "Authorize Keyline separately")
            : tr("在浏览器中授权", "Authorize in browser")}
        </button>
        {sources.length > 0 && (
          <button type="button" className="kl-cap-primary" disabled={!server}
            onClick={() => server && onConnect(server.name)}>
            {working === "reuse" ? tr("正在验证连接…", "Verifying connection…")
              : tr("使用 Codex 已有授权", "Use Codex authorization")}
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
  const url = safeCapabilityUrl(account.mcpUrl);
  const label = test?.accountLabel ?? identity?.accountLabel;
  const state = identity?.reauthorize || identity?.error ? "warn"
    : identity?.connected ? "ready" : identity?.pending ? "busy" : "offline";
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
      <div className="pp-conn-live-lead">
        <span className="pp-conn-brand-icon">
          <PluginIcon className="pp-conn-brand-img" iconDataUrl={plugin.iconDataUrl}
            fallback={makeExtensionMonogramSvg(plugin.name)} />
          <span className="pp-conn-status-dot" data-state={state} aria-hidden="true" />
        </span>
        <div className="pp-conn-live-identity">
          <strong>{identity?.reauthorize ? tr("连接待验证", "Connection unverified")
            : identity?.connected ? [tr("已连接", "Connected"), label].filter(Boolean).join(" · ")
            : identity?.pending ? tr("等待浏览器授权", "Waiting for browser authorization")
            : tr("Keyline 尚未连接", "Not connected in Keyline")}</strong>
          <small>
            {url ? new URL(url).host : account.title}
            {linked && (codex ? " · Codex" + (identity?.sourceName ? " / " + identity.sourceName : "")
              : tr(" · Keyline 独立授权", " · Keyline authorization"))}
          </small>
        </div>
      </div>
      <McpCatalog plugin={plugin} account={account} />
      {identity?.error && <p role="alert">{identity.error}</p>}
      {identity?.pending ? (
        <p role="status">{tr("请在浏览器中完成授权，连接状态会自动更新。", "Finish in your browser. The connection will update automatically.")}</p>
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
