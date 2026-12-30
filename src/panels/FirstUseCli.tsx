import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import type { RuntimeAuthStateInfo, RuntimeInstallJob, RuntimeLoginJob, RuntimeProviderRecord } from "../../packages/agent/protocol.ts";
import {
  getCodeBuddyApiKeyPortalUrl,
  parseCodeBuddyCredentialInput,
  readCodeBuddySiteFromEnv,
  type CodeBuddySite,
} from "../../packages/agent/codebuddy-auth-config.ts";
import {
  ACTIVE_RUNTIME_CATALOG, canAutoInstallRuntime, findRuntimeCatalogEntry, FIRST_USE_TOOLS, runtimeCatalogMatches,
  type RuntimeCatalogEntry,
} from "../../packages/agent/runtime-catalog.ts";
import { useI18n } from "../shared/i18n";
import { probeRuntimeProvider } from "../shared/runtime-probe";
import type { FirstUseRpc } from "./first-use-model";
import type { FirstPartnerEngine } from "./FirstPartnerCard";
import { RuntimeEngineIcon } from "./RuntimeEngineIcon";
import { providerDisplayLabel } from "./runtime-provider-picker";

function nameOf(entry: RuntimeCatalogEntry) {
  return entry.preset === "codebuddy" ? "WorkBuddy" : providerDisplayLabel(entry);
}

const installGuides: Record<string, string> = {
  dsh: "https://www.deepseek.com/en/download/",
  droid: "https://docs.factory.com/droid-cli/quickstart",
  goose: "https://goose-docs.ai/docs/getting-started/installation/",
  hermes: "https://hermes-agent.nousresearch.com/",
  kiro: "https://kiro.dev/docs/cli/installation/",
  opencode: "https://opencode.ai/docs/",
  grok: "https://docs.grok.com/build/overview",
  agy: "https://antigravity.google/docs/getting-started/?app=antigravity&tab=cli",
  trae: "https://docs.trae.cn/cli_get-started-with-trae-cli",
};

type Target = { entry: RuntimeCatalogEntry; provider?: RuntimeProviderRecord } | { entry?: RuntimeCatalogEntry; provider: RuntimeProviderRecord };
type Phase = "idle" | "checking" | "installing" | "authorizing" | "picking";

async function waitForJob<T extends RuntimeInstallJob | RuntimeLoginJob>(
  rpc: FirstUseRpc, type: "install" | "login", initial: T, signal: AbortSignal, update: (job: T) => void,
): Promise<T> {
  let job = initial;
  const cancel = () => { void rpc(`runtime_${type}_cancel`, { jobId: initial.jobId }).catch(() => {}); };
  if (signal.aborted && job.status === "running") cancel();
  signal.throwIfAborted();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    while (job.status === "running") {
      update(job);
      await new Promise(resolve => setTimeout(resolve, 750));
      signal.throwIfAborted();
      const next = await rpc<T | null>(`runtime_${type}_status`, { jobId: initial.jobId });
      signal.throwIfAborted();
      if (!next || next.jobId !== initial.jobId) throw new Error("未能获取进度，请重新检查。");
      job = next;
    }
    return job;
  } catch (error) {
    if (!signal.aborted && job.status === "running") cancel();
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

export function useFirstUseCli(
  rpc: FirstUseRpc,
  onDetected: (provider: RuntimeProviderRecord) => void,
  onReady: (engine: FirstPartnerEngine) => void,
) {
  const { tr, locale } = useI18n();
  const [target, setTarget] = useState<Target>();
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState("");
  const [login, setLogin] = useState<RuntimeLoginJob>();
  const [site, setSite] = useState<CodeBuddySite>(locale === "en-US" ? "external" : "internal");
  const [apiKeyInput, setApiKeyInput] = useState("");
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => { active.current?.abort(); }, []);

  const clear = () => {
    active.current?.abort();
    active.current = null;
    setError("");
    setLogin(undefined);
    setApiKeyInput("");
    setPhase("idle");
    setTarget(undefined);
  };
  const connect = async (
    choice: Target, action: "check" | "connect" | "pick" | "configure" | "continue" | "save_api_key",
  ) => {
    if (active.current) return;
    const operation = new AbortController();
    active.current = operation;
    const { signal } = operation;
    const { entry } = choice;
    let { provider } = choice;
    setError("");
    try {
      if (action === "pick" && entry) {
        setPhase("picking");
        const command = await invoke<string | null>("agent_runtime_pick_executable", {
          title: tr("选择 {name} 可执行文件", "Select {name} executable", { name: nameOf(entry) }),
        });
        signal.throwIfAborted();
        if (!command) return;
        provider = await rpc<RuntimeProviderRecord>("runtime_setup_path", { preset: entry.preset, command });
      } else if (!provider && entry && action === "connect") {
        setPhase("installing");
        const started = await rpc<RuntimeInstallJob>("runtime_install_start", {
          preset: entry.preset, installOnly: true,
        });
        const installed = await waitForJob(rpc, "install", started, signal, () => {});
        if (installed.status !== "succeeded") {
          throw new Error(installed.error || tr("操作未完成，请重试。", "The operation did not complete. Try again."));
        }
        provider = await probeRuntimeProvider(rpc, installed.providerId);
      }
      signal.throwIfAborted();
      if (!provider?.available) throw new Error(tr("未找到这个工具，请重新检测或选择安装位置。", "Tool not found. Scan again or locate it manually."));
      if (provider !== choice.provider) {
        setTarget({ entry, provider });
        onDetected(provider);
      }
      const detected = provider;
      const providerId = provider.id;
      const isCodeBuddy = (entry?.preset ?? provider.preset) === "codebuddy";
      if (action === "save_api_key" && isCodeBuddy) {
        const parsed = parseCodeBuddyCredentialInput(apiKeyInput, site);
        if (!parsed.ok) throw new Error(parsed.error);
        setPhase("checking");
        const updated = await rpc<RuntimeProviderRecord>("runtime_slot_update", {
          providerId,
          envPatch: parsed.envPatch,
        });
        signal.throwIfAborted();
        provider = updated;
        setTarget({ entry, provider: updated });
        onDetected(updated);
      }
      if (action === "configure" && entry?.authSpec?.mode === "tui_fallback") {
        setPhase("checking");
        const command = await rpc<{ executable: string; args: string[]; env?: Record<string, string> }>(
          "runtime_terminal_login_command", { providerId, preset: entry.preset });
        signal.throwIfAborted();
        await invoke("agent_runtime_open_terminal_login", {
          executable: command.executable, args: command.args, ...(command.env ? { env: command.env } : {}),
        });
        return;
      }
      const check = async () => {
        setPhase("checking");
        const states = await rpc<RuntimeAuthStateInfo[]>("runtime_auth_status", { providerId, force: true });
        signal.throwIfAborted();
        return states.find(state => state.providerId === providerId)?.status;
      };
      let status = await check();
      const canSignIn = entry?.authSpec?.mode === "browser_oauth" || entry?.authSpec?.mode === "device_or_qr";
      const needsSetup = entry?.authSpec?.mode === "tui_fallback";
      if (isCodeBuddy && status !== "authenticated") {
        if (action === "save_api_key") {
          throw new Error(tr("凭据保存后未能通过检查，请确认 API Key 或 Auth Token 有效。", "Saved credential could not be verified. Check your API Key or Auth Token."));
        }
        return;
      }
      if (needsSetup && status !== "authenticated" && action !== "continue") return;
      // A user can explicitly retry login if the initial status check was inconclusive.
      if ((status === "unauthenticated" || (status === "unknown" && action === "connect")) && canSignIn && entry) {
        if (action !== "connect") return;
        setPhase("authorizing");
        const started = await rpc<RuntimeLoginJob>("runtime_login_start", {
          providerId, preset: entry.preset, ...(entry.preset === "codebuddy" ? { codeBuddySite: site } : {}),
          ...(entry.preset === "kimi" ? { kimiRegion: site === "external" ? "global" : "mainland-cn" } : {}),
        });
        let opened = "";
        const signedIn = await waitForJob(rpc, "login", started, signal, job => {
          setLogin(job);
          if (job.authUrl && !job.opensBrowser && job.authUrl !== opened) {
            opened = job.authUrl;
            void invoke("agent_runtime_open_url", { url: job.authUrl }).catch(() => {});
          }
        });
        if (signedIn.status !== "succeeded") {
          throw new Error(signedIn.error || tr("操作未完成，请重试。", "The operation did not complete. Try again."));
        }
        signal.throwIfAborted();
        setLogin(undefined);
        status = await check();
      }
      if (status === "unauthenticated") throw new Error(tr("还没有登录成功，请重试。", "You’re not signed in yet. Try again."));
      if (status === "unknown" && isCodeBuddy) {
        throw new Error(tr("未能确认 WorkBuddy 凭据状态，请检查 API Key 或 Auth Token 后重试。", "Couldn’t verify WorkBuddy credentials. Check your API Key or Auth Token and try again."));
      }
      if (status === "unknown") {
        provider = await probeRuntimeProvider(rpc, providerId);
        signal.throwIfAborted();
        if (provider?.available && entry?.authSpec?.statusArgs?.length) {
          throw new Error(tr("暂时无法确认登录状态，请检查网络和本机访问权限后重试。", "Couldn’t confirm sign-in. Check your connection and permissions, then try again."));
        }
      }
      if (!status || !provider?.available) {
        onDetected({ ...detected, available: false });
        setTarget(entry ? { entry } : choice);
        throw new Error(tr("这个工具已不可用，请重新检测或安装。", "This tool is unavailable. Scan again or reinstall."));
      }
      setTarget(undefined);
      onReady({ provider, unverified: status === "unknown" });
    } catch (failure) {
      if (!signal.aborted) setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (active.current === operation) {
        active.current = null;
        setLogin(undefined);
        setPhase("idle");
      }
    }
  };
  const choose = (choice: Target) => {
    setTarget(choice);
    setError("");
    setApiKeyInput("");
    const existingEnv = choice.provider?.config && typeof choice.provider.config === "object"
      ? (choice.provider.config as Record<string, unknown>).env as Record<string, string> | undefined
      : undefined;
    if ((choice.entry?.preset ?? choice.provider?.preset) === "codebuddy") {
      setSite(readCodeBuddySiteFromEnv(existingEnv, locale === "en-US" ? "external" : "internal"));
    }
    if (choice.provider) void connect(choice, "check");
  };
  const { entry, provider } = target ?? {};
  const isCodeBuddyTarget = (entry?.preset ?? provider?.preset) === "codebuddy";
  const parsedCodeBuddyPreview = isCodeBuddyTarget && apiKeyInput.trim()
    ? parseCodeBuddyCredentialInput(apiKeyInput, site)
    : undefined;
  const name = entry ? nameOf(entry) : provider ? providerDisplayLabel(provider) : "";
  const windows = typeof navigator !== "undefined" && /^win/i.test(navigator.platform);
  const autoInstall = entry && canAutoInstallRuntime(entry, windows);
  const guide = entry && !autoInstall && !provider && installGuides[entry.preset];
  const canLogin = entry?.authSpec?.mode === "browser_oauth" || entry?.authSpec?.mode === "device_or_qr";
  const manualSetup = provider && entry?.authSpec?.mode === "tui_fallback";
  const optionalSetup = manualSetup && entry.preset === "opencode";
  const description = isCodeBuddyTarget
    ? provider
      ? tr("使用 WorkBuddy API Key 或 Auth Token 鉴权，长期稳定不掉线。", "Authenticate with a WorkBuddy API Key or Auth Token for stable, long-lived sessions.")
      : tr("Keyline 会先安装腾讯官方的 CodeBuddy CLI，随后粘贴你的 WorkBuddy API Key 即可直接启用。", "Keyline will install Tencent’s CodeBuddy CLI first. Then paste your WorkBuddy API Key to connect.")
    : provider
      ? tr("使用你在 {name} 的账号和额度，登录后即可继续。", "Sign in to use your own {name} account and allowance.", { name })
      : autoInstall
        ? tr("Keyline 会在这台电脑上安装 {name}，使用你自己的账号和额度。", "Keyline will install {name} on this computer and use your own plan.", { name })
        : tr("请先安装 {name}，然后在这里选择它的位置。", "Install {name}, then locate it here.", { name });
  const setup = target && <div className="kl-cli-setup">
    <RuntimeEngineIcon provider={(entry ?? provider)!} size={42} />
    <h1>{tr("连接 {name}", "Connect {name}", { name })}</h1>
    {phase === "idle" ? <>
      <p>{optionalSetup
        ? tr("可以直接使用 OpenCode 提供的模型，也可以先连接自己的模型服务。", "Use the included OpenCode models or connect your own provider.")
        : manualSetup
        ? tr("请先在 {name} 里完成配置。已配置过的用户可以直接继续。", "Complete setup in {name}. If it’s already configured, continue below.", { name })
        : description}</p>
      {manualSetup && !optionalSetup && <p>{locale === "en-US" ? entry.authSpec?.terminalCommand : entry.authSpec?.hint}</p>}
      {entry?.preset === "kimi" && <p>{tr("使用过旧版 Kimi CLI？首次使用 Kimi Code 需要重新登录。", "Previously used Kimi CLI? Sign in again for Kimi Code.")}</p>}
      {entry?.preset === "kimi" && windows && <p>{tr("Windows 需要安装 Git for Windows 和 Node.js 24.15 或更高版本。", "On Windows, install Git for Windows and Node.js 24.15 or newer.")}</p>}
      {entry?.preset === "dsh" && <p>{tr("请先在 DeepSeek Harness 桌面应用登录。", "Sign in to the DeepSeek Harness desktop app first.")}</p>}
      {entry?.preset === "aider" && <p>{tr("Aider 使用你的模型服务密钥。请在连接前完成设置。", "Configure a model provider key before connecting Aider.")}{" "}
        <button className="kl-start-link" type="button" onClick={() => void invoke("agent_runtime_open_url", { url: "https://aider.chat/docs/config/api-keys.html" }).catch(() => setError(tr("无法打开浏览器。", "Couldn’t open your browser.")))}>
          {tr("查看设置方法", "Setup instructions")}
        </button></p>}
      {(isCodeBuddyTarget || entry?.preset === "kimi") && <div className="kl-cli-site">
        {site === "internal" ? tr("国内站", "China") : tr("国际站", "International")}
        <button type="button" className="kl-start-link" onClick={() => { setSite(site === "internal" ? "external" : "internal"); setError(""); }}>
          {site === "internal" ? tr("切换到国际站", "Use international site") : tr("切换到国内站", "Use China site")}
        </button>
      </div>}
      {isCodeBuddyTarget && provider && <div className="kl-cli-key-box">
        <button
          type="button"
          className="kl-start-link kl-cli-key-portal"
          onClick={() => void invoke("agent_runtime_open_url", { url: getCodeBuddyApiKeyPortalUrl(site) }).catch(() => setError(tr("无法打开浏览器。", "Couldn’t open your browser.")))}
        >
          {site === "internal"
            ? tr("1. 前往 WorkBuddy 国内站控制台获取 API Key ↗", "1. Get API Key on WorkBuddy China ↗")
            : tr("1. 前往 WorkBuddy 国际站控制台获取 API Key ↗", "1. Get API Key on WorkBuddy Global ↗")}
        </button>
        <input
          type="password"
          autoComplete="off"
          className="kl-cli-key-input"
          aria-label={tr("WorkBuddy API Key 或 Auth Token", "WorkBuddy API Key or Auth Token")}
          placeholder={tr("2. 粘贴 API Key（ck_…）或 Auth Token", "2. Paste API Key (ck_…) or Auth Token")}
          value={apiKeyInput}
          onChange={e => { setApiKeyInput(e.target.value); if (error) setError(""); }}
          onKeyDown={e => {
            if (e.key === "Enter" && apiKeyInput.trim()) {
              e.preventDefault();
              void connect(target, "save_api_key");
            }
          }}
        />
        <p className="kl-cli-key-hint">
          {parsedCodeBuddyPreview?.ok
            ? tr("✓ 已识别密钥（{region}），点击下方按钮即可启用", "✓ Key recognized ({region}). Click below to enable.", {
              region: site === "internal" ? tr("国内站", "China") : tr("国际站", "International"),
            })
            : tr("复制后直接粘贴即可，无需区分密钥类型或配置环境变量。", "Just paste directly — credential type and site are auto-detected.")}
        </p>
      </div>}
      <div className="kl-start-stack">
        {guide && <button type="button" className="kl-start-primary" onClick={() => {
          void invoke("agent_runtime_open_url", { url: guide }).catch(() => setError(tr("无法打开浏览器。", "Couldn’t open your browser.")));
        }}>{tr("查看官方安装说明", "Open installation guide")}</button>}
        {optionalSetup && <button type="button" className="kl-start-primary" onClick={() => void connect(target, "continue")}>
          {tr("直接使用", "Continue without signing in")}
        </button>}
        {isCodeBuddyTarget && provider ? <button
          className="kl-start-primary"
          type="button"
          disabled={!apiKeyInput.trim()}
          onClick={() => void connect(target, "save_api_key")}
        >
          {tr("保存并启用 WorkBuddy", "Save & Enable WorkBuddy")}
        </button> : manualSetup ? <button type="button" className={optionalSetup ? "kl-start-link" : "kl-start-primary"} onClick={() => void connect(target, "configure")}>
          {tr("在终端打开 {name} 配置", "Open {name} setup in Terminal", { name })}
        </button> : (provider || autoInstall) && <button className="kl-start-primary" type="button" onClick={() => void connect(target, "connect")}>
          {provider ? canLogin ? tr("登录 {name}", "Sign in to {name}", { name }) : tr("重新检查", "Check again")
            : canLogin ? tr("安装并登录", "Install and sign in") : entry?.authSpec?.mode === "tui_fallback"
              ? tr("安装并配置", "Install and configure") : tr("安装并继续", "Install and continue")}
        </button>}
        {manualSetup && !optionalSetup && <button type="button" className="kl-start-link" onClick={() => void connect(target, "continue")}>
          {tr("已配置，继续", "Already set up, continue")}
        </button>}
        {entry && !provider && <button type="button" className={autoInstall || guide ? "kl-start-link" : "kl-start-primary"} onClick={() => void connect(target, "pick")}>
          {tr("已安装，选择文件位置", "Already installed? Locate the file")}
        </button>}
      </div>
      {error && <p role="alert">{error}</p>}
    </> : <>
      <p role="status"><span className="kl-cli-spinner" />{phase === "installing" ? tr("正在下载安装，可能需要几分钟，完成后会自动继续。", "Downloading and installing. This may take a few minutes. Setup will continue automatically.")
        : phase === "checking" ? tr("正在检查登录状态…", "Checking sign-in…")
        : phase === "picking" ? tr("正在选择文件…", "Selecting file…")
        : login?.qrDataUrl ? tr("用手机扫码登录，完成后会自动继续。", "Scan to sign in. Setup will continue automatically.")
        : entry?.authSpec?.mode === "device_or_qr" && !login?.authUrl
          ? tr("正在获取登录二维码…", "Getting the sign-in QR code…")
          : tr("请在浏览器中完成授权，登录后会自动继续。", "Authorize in your browser. Setup will continue automatically.")}</p>
      {login?.deviceCode && <p>{login.deviceCode}</p>}
      {login?.qrDataUrl && <img className="kl-start-qr" src={login.qrDataUrl} alt={tr("扫码登录", "Scan to sign in")} />}
      {login?.authUrl && <button type="button" className="kl-start-link" onClick={() => {
        void invoke("agent_runtime_open_url", { url: login.authUrl }).catch(() => setError(tr("无法打开浏览器。", "Couldn’t open your browser.")));
      }}>{tr("重新打开登录页", "Reopen sign-in page")}</button>}
      {error && <p role="alert">{error}</p>}
      <div className="kl-start-links"><button type="button" className="kl-start-link" onClick={clear}>{tr("取消", "Cancel")}</button></div>
    </>}
  </div>;
  return { setup, choose, clear };
}

export function FirstUseTools({ engines, scanning, choose, compact = false }: {
  engines: RuntimeProviderRecord[]; scanning: boolean; choose: (target: Target) => void; compact?: boolean;
}) {
  const { tr } = useI18n();
  const [more, setMore] = useState(false);
  const [query, setQuery] = useState("");
  const installed = (entry: RuntimeCatalogEntry) => engines.find(provider => findRuntimeCatalogEntry(provider)?.preset === entry.preset);
  const search = more ? query.trim().toLowerCase() : "";
  const matches = more ? ACTIVE_RUNTIME_CATALOG.filter(entry =>
    runtimeCatalogMatches(entry, search) || nameOf(entry).toLowerCase().includes(search)) : [];
  const accountLabels: Record<string, string> = {
    codebuddy: tr("WorkBuddy API Key", "WorkBuddy API Key"),
    doubao: tr("豆包扫码", "Scan with Doubao"),
    codex: tr("ChatGPT 账号", "ChatGPT"),
    claude: tr("Claude 订阅", "Claude plan"),
    agy: more && search.includes("gemini") ? tr("接替 Gemini CLI", "Replaces Gemini CLI") : tr("Google 账号", "Google"),
    grok: tr("原 Cursor CLI", "Formerly Cursor CLI"),
    kimi: tr("Kimi 账号", "Kimi account"),
    trae: tr("TRAE 个人账号", "Personal account"),
  };
  const tile = (entry: RuntimeCatalogEntry, provider?: RuntimeProviderRecord) => (
    <button key={entry.id} type="button" disabled={scanning} aria-label={nameOf(entry)} onClick={() => choose({ entry, provider })}>
      <RuntimeEngineIcon provider={entry} size={compact ? 18 : 22} />
      <span>{nameOf(entry)}</span>
      {!compact && (!more || search) && accountLabels[entry.preset] && <small>{accountLabels[entry.preset]}</small>}
    </button>
  );
  if (compact) return <div className="kl-cli-popular">
    <span>{scanning ? tr("正在检测本机工具…", "Checking this computer…") : tr("常用 AI 工具", "Popular AI tools")}</span>
    <div className="kl-cli-grid">{FIRST_USE_TOOLS.map(entry => tile(entry, installed(entry)))}</div>
  </div>;
  const recommended = FIRST_USE_TOOLS.filter(entry => !installed(entry));
  return <>
    <h1>{tr("选择 AI 工具", "Choose an AI tool")}</h1>
    <p>{tr("使用你自己的账号和额度，无需登录 Keyline。", "Use your own account and plan without signing in to Keyline.")}</p>
    {scanning && <p role="status">{tr("正在查找已安装的工具…", "Checking this computer…")}</p>}
    {!more && engines.length > 0 && <div className="kl-cli-group">
      <h2>{tr("这台电脑上已安装", "On this computer")}</h2>
      <div className="kl-cli-grid">{engines.map(provider =>
        <button type="button" key={provider.id} disabled={scanning} aria-label={providerDisplayLabel(provider)} onClick={() => choose({ entry: findRuntimeCatalogEntry(provider), provider })}>
          <RuntimeEngineIcon provider={provider} size={22} /><span>{providerDisplayLabel(provider)}</span>
        </button>)}</div>
    </div>}
    {!more && recommended.length > 0 && <div className="kl-cli-group">
      <h2>{tr("常用工具", "Popular tools")}</h2>
      <div className="kl-cli-grid">{recommended.map(entry => tile(entry))}</div>
    </div>}
    <div className="kl-cli-group">
      <button className="kl-start-link" type="button" aria-expanded={more} onClick={() => setMore(!more)}>
        {more ? tr("收起", "Show less") : tr("更多工具", "More tools")}
      </button>
      {more && <>
        <input className="kl-start-field" type="search" value={query} onChange={e => setQuery(e.target.value)}
          placeholder={tr("搜索工具名称", "Search tools")} aria-label={tr("搜索工具名称", "Search tools")} />
        <div className="kl-cli-grid kl-cli-directory">{matches.map(entry => tile(entry, installed(entry)))}</div>
        {!matches.length && <p>{tr("没有找到匹配的工具。", "No matching tools.")}</p>}
      </>}
    </div>
  </>;
}
