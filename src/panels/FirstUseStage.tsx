import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { KEYLINE_RUNTIME, KEYLINE_RUNTIME_ID, findRuntimeCatalogEntry } from "../../packages/agent/runtime-catalog.ts";
import { defaultFirstPartner, firstPartnerValidationError } from "../../packages/agent/first-partner.ts";
import type { Organization, RuntimeAuthStateInfo, RuntimeLoginJob, RuntimeProviderRecord } from "../../packages/agent/protocol.ts";
import { weeklyResetLabel } from "../shared/ai-allowance";
import type { ServiceResult } from "../../packages/agent/service-entitlements.ts";
import mallow from "../../src-tauri/icons/Keyline.icon/Assets/Mallow.svg?inline";
import { openKeylineAccountAuthModal } from "../shared/AccountAuthModal";
import { deviceDisplayName, otherComputers, summarizeAvailableDeviceEngines, type CloudDeviceView, type CloudStatusSnapshotView } from "../shared/cloud-presentation";
import { formatDateTime, useI18n } from "../shared/i18n";
import { probeRuntimeProvider } from "../shared/runtime-probe";
import { AgentFileGlyph } from "./AgentGlyph";
import { RuntimeEngineIcon } from "./RuntimeEngineIcon";
import { FirstPartnerCard, type FirstPartnerEngine } from "./FirstPartnerCard";
import { providerDisplayLabel } from "./runtime-provider-picker";
import {
  localEngines, needsAccountChoice, readBackupFile,
  type BackupReview, type FirstUseRpc, type ReturningAccount,
} from "./first-use-model";
import "./styles/first-use.css";

interface FirstUseProps {
  orgId?: string;
  providers: RuntimeProviderRecord[];
  cloudStatus: CloudStatusSnapshotView | null;
  onOpenTeams?: () => void;
  queuedTitles?: string[];
  onResumeCreation?: () => void;
  legacy?: {
    workspaces: Organization[];
    active: Organization;
    select: (id: string) => void;
    edit: (workspace: Organization) => void;
  };
  onOpenDevice: (device: CloudDeviceView) => void;
  configuringCli?: boolean;
  onSettings: (page: "general" | "runtimes" | "account" | "services", from?: "cli") => void;
  onReady: (result: { orgId?: string; agentId?: string }) => void | Promise<void>;
}

const rpc: FirstUseRpc = (method, args = {}) => invoke("agent_workspace_rpc", { method, args });
type Step = "home" | "cli" | "account" | "ai" | "partner" | "backup" | "complete";

function StartIcon({ computer = false }: { computer?: boolean }) {
  return <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="2.5" y={computer ? 3 : 4} width="19" height={computer ? 13.5 : 16} rx="2.5" />
    <path d={computer ? "M12 16.5V21m-4 0h8" : "m7 9 3 3-3 3m6 0h4"} />
  </svg>;
}

function Choice({ label, detail, icon, hint, online, selected, onClick }: {
  label: string; detail?: string; icon?: ReactNode; hint?: string; online?: boolean; selected?: boolean; onClick: () => void;
}) {
  return (
    <button type="button" className="kl-start-row" onClick={onClick} aria-pressed={selected}>
      {icon}
      <span className="kl-start-row-text"><strong>{label}</strong>{detail && <small title={detail}>{detail}</small>}</span>
      {hint && <small data-online={online}>{hint}</small>}
      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        {selected === undefined ? <path d="m6 3.5 4.5 4.5L6 12.5" /> : selected && <path d="m3 8 3.5 3.5L13 5" />}
      </svg>
    </button>
  );
}

/** Sign-in and local CLI setup share the same welcome screen. */
export function FirstUseStage({ orgId, providers, cloudStatus, onOpenTeams, queuedTitles, onOpenDevice, onSettings, configuringCli = false, onReady, legacy, onResumeCreation }: FirstUseProps) {
  const { tr, locale } = useI18n();
  const web = typeof document !== "undefined" && document.documentElement.dataset.webShell === "true";
  const [step, setStep] = useState<Step>("home");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [detected, setDetected] = useState<RuntimeProviderRecord[]>();
  const [scanning, setScanning] = useState(false);
  const [selectedId, setSelectedId] = useState("");
  const [needsAuth, setNeedsAuth] = useState("");
  const [login, setLogin] = useState<RuntimeLoginJob>();
  const [account, setAccount] = useState<ReturningAccount>();
  const [benefits, setBenefits] = useState<Extract<ServiceResult, { state: "ready" }>>();
  const ai = benefits?.summary.ai;
  const remaining = ai?.remainingPercent;
  const weeklyReset = ai?.resetPeriodDays === 7 ? ai.resetsAt : undefined;
  const [draft, setDraft] = useState(() => defaultFirstPartner(locale));
  const [nameEdited, setNameEdited] = useState(false);
  const [engine, setEngine] = useState<FirstPartnerEngine>();
  const [file, setFile] = useState<BackupReview>();
  const [passphrase, setPassphrase] = useState("");
  const previousStatus = useRef(cloudStatus);
  const session = useRef(0);
  const history = useRef<{ step: Step; error: string }[]>([]);
  const [result, setResult] = useState("");
  const page = useRef<HTMLElement>(null);
  const chooser = useRef<HTMLInputElement>(null);
  const mounted = useRef(false);
  const pending = useRef(false);
  const scanInFlight = useRef<Promise<RuntimeProviderRecord[]> | null>(null);
  const openedLogin = useRef("");
  const engines = localEngines(detected ?? providers);
  const selected = selectedId ? engines.find((p) => p.id === selectedId) : engines[0];
  const cloudInactive = cloudStatus?.personalCloudEnabled === false;
  const devices = account && !cloudInactive ? otherComputers(account) : [];
  const peers = cloudStatus ? otherComputers(cloudStatus) : [];
  const webHost = peers.find(p => p.deviceId === cloudStatus?.workstationId);
  const [queueDraft, setQueueDraft] = useState("");
  const queueRequest = useRef<string | undefined>(undefined);
  const go = (next: Step) => {
    // A detour to a CLI or backup should return to the choice the user just left.
    if (next === "home" || next === "complete") history.current = [];
    else if (step !== next) {
      const previous = history.current.findIndex(item => item.step === next);
      if (previous >= 0) history.current.length = previous;
      else if (step !== "ai") history.current.push({ step, error });
    }
    setError("");
    setStep(next);
  };
  const run = async (message: string, action: () => Promise<void>) => {
    if (pending.current || !mounted.current) return;
    const scope = session.current;
    pending.current = true;
    setError("");
    setBusy(message);
    try { await action(); }
    catch (e) { if (session.current === scope) setError(e instanceof Error ? e.message : String(e)); }
    finally { pending.current = false; setBusy(""); }
  };
  const scan = useCallback(async () => {
    setScanning(true);
    const request = scanInFlight.current ?? rpc<RuntimeProviderRecord[]>("runtime_discover");
    scanInFlight.current = request;
    try {
      const next = await request;
      if (scanInFlight.current === request) setDetected(next);
    } finally {
      if (scanInFlight.current === request) {
        scanInFlight.current = null;
        setScanning(false);
      }
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; scanInFlight.current = null; };
  }, []);
  useEffect(() => {
    if (web) return;
    if (configuringCli) {
      // A scan started before installation must not replace the fresh result on return.
      scanInFlight.current = null;
      setDetected([]);
      setScanning(true);
      return;
    }
    void scan().catch(() => {});
  }, [scan, web, configuringCli]);
  useEffect(() => {
    if (page.current) page.current.scrollTop = 0;
  }, [step]);
  useEffect(() => {
    if (error) page.current?.querySelector('[role="alert"]')?.scrollIntoView({ block: "nearest" });
  }, [error]);
  useEffect(() => {
    if (!login) return;
    if (login.authUrl && openedLogin.current !== login.authUrl) {
      openedLogin.current = login.authUrl;
      void invoke("agent_runtime_open_url", { url: login.authUrl }).catch(() => {});
    }
    if (login.status !== "running") {
      // Recheck before launching another login, even if polling lost the result.
      setNeedsAuth("");
      if (login.status !== "succeeded" && login.error) setError(login.error);
      setLogin(undefined);
      return;
    }
    const timer = window.setTimeout(() => {
      const update = (next: RuntimeLoginJob | null) => {
        setLogin((active) => active !== login ? active : next ?? {
          ...login, status: "failed",
          error: tr("没能确认登录结果，请重新检查。", "Couldn’t verify sign-in. Check again."),
        });
      };
      void rpc<RuntimeLoginJob | null>("runtime_login_status", { jobId: login.jobId })
        .then(update, () => update(null));
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [login, tr]);

  const confirmPartner = () => run(tr("正在创建伙伴…", "Creating partner…"), async () => {
    if (step !== "partner" || !engine || firstPartnerValidationError(draft, locale)) return;
    const scope = session.current;
    const started = await rpc<{ orgId: string; agentId: string }>(
      "first_use_begin", { orgId, runtimeProviderId: engine.provider.id, locale, partner: draft },
    );
    if (scope === session.current) await onReady(started);
  });
  const checkAI = async () => {
    const scope = session.current;
    setBenefits(undefined);
    try {
      const [auth, result] = await Promise.all([
        rpc<RuntimeAuthStateInfo[]>("runtime_auth_status", { providerId: KEYLINE_RUNTIME_ID, force: true }),
        rpc<ServiceResult>("cloud_entitlements_get").catch(() => null),
      ]);
      if (scope !== session.current || !mounted.current) return;
      const state = auth.find((item) => item.providerId === KEYLINE_RUNTIME_ID);
      if (state?.status !== "authenticated") {
        throw new Error(state?.detail || tr("暂时无法连接 Keyline AI。", "Unable to reach Keyline AI."));
      }
      if (result?.state === "ready") {
        setBenefits(result);
        const quota = result.summary.ai;
        if (quota?.remainingPercent === 0 && (quota.packRemainingPercent ?? 0) <= 0) {
          go("ai");
          return;
        }
      }
      setEngine({ provider: KEYLINE_RUNTIME });
      go("partner");
    } catch (failure) {
      if (scope === session.current) go("ai");
      throw failure;
    }
  };
  useEffect(() => {
    const previous = previousStatus.current;
    previousStatus.current = cloudStatus;
    const signedOutOrSwitched = previous?.signedIn && (!cloudStatus?.signedIn ||
      previous.user?.id !== cloudStatus.user?.id || previous.serverUrl !== cloudStatus.serverUrl);
    const staleAccount = account && cloudStatus?.signedIn &&
      (cloudStatus.user?.id !== account.userId || cloudStatus.serverUrl !== account.serverUrl);
    if (signedOutOrSwitched || staleAccount) {
      session.current++;
      setAccount(undefined);
      setDraft(defaultFirstPartner(locale));
      setNameEdited(false);
      setEngine(undefined);
      setBenefits(undefined);
      setSelectedId("");
      setNeedsAuth("");
      setLogin(undefined);
      history.current = [];
      setError("");
      setStep("home");
    }
  }, [cloudStatus, account, locale]);
  const inspectAccount = () => run(tr("正在查找你的电脑…", "Looking for your computers…"), async () => {
    const scope = session.current;
    const details = await rpc<ReturningAccount>("first_use_account");
    if (scope !== session.current || !mounted.current) return;
    setAccount(details);
    if (needsAccountChoice(details)) go("account");
    else await checkAI();
  });
  const startLogin = () => {
    if (cloudStatus?.signedIn) void inspectAccount();
    else openKeylineAccountAuthModal({
      contextHint: tr("登录后可使用免费 AI 额度。远程访问其他电脑需开通个人云服务。", "Sign in for a free AI allowance. Remote access requires personal cloud."),
      onSuccess: () => { void inspectAccount(); },
    });
  };
  const openCliSettings = () => {
    setNeedsAuth("");
    setError("");
    onSettings("runtimes", "cli");
  };
  const continueCli = () => run(tr("正在检查本机 CLI…", "Checking your CLI…"), async () => {
    if (!selected) return;
    const scope = session.current;
    if (needsAuth === selected.id) {
      const entry = findRuntimeCatalogEntry(selected);
      if (entry?.authSpec?.mode !== "browser_oauth" && entry?.authSpec?.mode !== "device_or_qr") {
        openCliSettings();
        return;
      }
      openedLogin.current = "";
      const job = await rpc<RuntimeLoginJob>("runtime_login_start", { providerId: selected.id, preset: entry.preset });
      if (scope === session.current) setLogin(job);
      return;
    }
    setSelectedId(selected.id);
    const auth = await rpc<RuntimeAuthStateInfo[]>("runtime_auth_status", { providerId: selected.id, force: true });
    if (scope !== session.current || !mounted.current) return;
    const state = auth.find((item) => item.providerId === selected.id);
    // Some tools cannot report sign-in status. Verify the executable itself before
    // offering a card, since a missing command also reports "unknown".
    const provider = state?.status === "unknown" ? await probeRuntimeProvider(rpc, selected.id) : selected;
    if (scope !== session.current || !mounted.current) return;
    if (!state || !provider?.available) {
      setDetected(engines.filter(engine => engine.id !== selected.id));
      throw new Error(tr("找不到所选 CLI，请重新检查。", "Selected CLI no longer available. Check again."));
    }
    if (state.status === "unauthenticated") {
      setNeedsAuth(selected.id);
      return;
    }
    setEngine({ provider, unverified: state.status === "unknown" });
    go("partner");
  });
  const reviewBackup = (picked: File) => run(tr("正在检查备份…", "Inspecting backup…"), async () => {
    setPassphrase("");
    setFile(undefined);
    if (picked.size > 48_000_000) throw new Error(tr("备份文件超过大小限制。", "Backup file is too large."));
    const payload = await readBackupFile(picked);
    const summary = await rpc<BackupReview["summary"]>("workspace_backup_inspect_v2", payload);
    setFile({ fileName: picked.name, payload, summary });
  });
  const importBackup = () => run(tr("正在导入备份…", "Importing backup…"), async () => {
    if (!file) return;
    const restored = await rpc<{
      restored: { projects: number; agents: number }; skipped: number; warnings: string[];
      browserLibrary?: Record<string, unknown>;
    }>("workspace_backup_restore_v2", {
      ...file.payload, firstUse: true, conflictMode: "merge_new", passphrase: passphrase.trim() || undefined,
    });
    if (restored.browserLibrary) {
      try { window.localStorage.setItem("keyline.embeddedBrowser.library.v1", JSON.stringify(restored.browserLibrary)); }
      catch { restored.warnings.push(tr("浏览器资料未导入。", "Browser data was not imported.")); }
    }
    setResult([tr("已导入 {projects} 个项目、{agents} 位伙伴，跳过 {skipped} 项。", "Imported {projects} projects and {agents} partners. Skipped {skipped} items.", {
      ...restored.restored, skipped: restored.skipped,
    }), ...restored.warnings].join(" "));
    setFile(undefined);
    setPassphrase("");
    go("complete");
  });
  const openBackup = () => { setFile(undefined); setPassphrase(""); go("backup"); };
  const cliLabel = tr("选择本机 CLI", "Choose a local CLI");
  const aiLabel = tr("使用 Keyline AI", "Use Keyline AI");
  const backupLabel = tr("导入备份", "Import backup");
  const retry = tr("重新检查", "Check again");
  const useAI = () => void run(tr("正在检查 Keyline AI…", "Checking Keyline AI…"), checkAI);
  const aiInfo = remaining !== undefined && <p>
    {tr("个人 AI 额度剩余 {n}%", "{n}% of your AI allowance remaining", { n: remaining })}
    {weeklyReset !== undefined && <> · {weeklyResetLabel(weeklyReset)}</>}
  </p>;
  const button = (label: ReactNode, onClick: () => void, variant: "primary" | "secondary" | "link" = "link", disabled = false) =>
    <button type="button" className={"kl-start-" + variant} onClick={onClick} disabled={disabled}>{label}</button>;
  const heading = (label: string, detail?: string) => <><h1>{label}</h1>{detail && <p>{detail}</p>}</>;
  const back = () => {
    if (login) void rpc("runtime_login_cancel", { jobId: login.jobId }).catch(() => {});
    setLogin(undefined);
    setPassphrase("");
    setFile(undefined);
    const previous = history.current.pop();
    setError(previous?.error ?? "");
    setStep(previous?.step ?? "home");
  };
  const content = () => {
    switch (step) {
      case "home": return web && cloudInactive ? <>
        {heading(tr("个人云服务未开通", "Personal cloud is inactive"), tr(
          "从网页访问电脑、查看近期记录和处理审批需要个人云服务。接收团队分享无需开通。",
          "Remote computer access, recent activity and approvals on the web require personal cloud. You can still receive team shares.",
        ))}
        <div className="kl-start-stack">
          {button(tr("查看权益", "View benefits"), () => onSettings("services"), "primary")}
          {onOpenTeams && button(tr("团队管理", "Manage teams"), onOpenTeams, "secondary")}
        </div>
        <div className="kl-start-links">
          {button(tr("查看我的设备", "My devices"), () => onSettings("account"))}
        </div>
      </> : <>
        {heading(tr("欢迎使用 Keyline", "Welcome to Keyline"))}
        {web ? <>
          <p>{webHost
            ? webHost.online
              ? tr("在「{name}」上完成首次设置，即可在这里继续。", "Finish setup on {name} to continue here.", { name: webHost.name })
              : tr("「{name}」已离线。可以把任务保存在云端，等这台电脑上线后执行。", "{name} is offline. Queue a task in the cloud for this computer.", { name: webHost.name })
            : peers.length
              ? tr("请从上方选择要访问的电脑，也可以直接管理团队。", "Choose a computer above or open your teams.")
              : tr("在电脑上打开 Keyline，登录同一个账号即可接着工作。", "Open Keyline on your computer and sign in with this account.")}</p>
          {webHost && !webHost.online && <>
            {queuedTitles?.map((title, index) => <p key={index}>{tr("等待上线 · {title}", "Queued · {title}", { title })}</p>)}
            <input className="kl-start-field" value={queueDraft} placeholder={tr("给这台电脑安排任务", "Create a task for this computer")}
              aria-label={tr("新任务", "New task")} onChange={e => { queueRequest.current = undefined; setQueueDraft(e.target.value); setResult(""); }} />
            {result && <p role="status">{result}</p>}
          </>}
          <div className="kl-start-stack">
            {webHost && !webHost.online && button(tr("排队发送", "Queue"), () => void run(tr("正在提交…", "Sending…"), async () => {
              const receipt = await rpc<{ queued?: boolean }>("matter_create", {
                targetDeviceId: webHost.deviceId, text: queueDraft.trim(), requestId: queueRequest.current ??= crypto.randomUUID(),
              });
              setQueueDraft("");
              queueRequest.current = undefined;
              setResult(receipt.queued ? tr("已排队，等待这台电脑上线。", "Queued until this computer reconnects.") : tr("已提交任务。", "Task submitted."));
              await onReady({});
            }), "primary", !queueDraft.trim())}
            {button(tr("查看我的设备", "My devices"), () => onSettings("account"), webHost && !webHost.online ? "secondary" : "primary")}
            {button(tr("刷新", "Refresh"), () => void run(tr("正在刷新…", "Refreshing…"), async () => {
              await rpc("cloud_devices_refresh"); await onReady({});
            }), "secondary")}
          </div>
        </> : <>
          <p>{tr("和 AI 伙伴一起整理资料、制定计划、完成任务。", "Work with an AI partner to organize ideas, plan and get things done.")}</p>
          <div className="kl-start-paths">
            <Choice label={cloudStatus?.signedIn ? tr("继续使用 Keyline", "Continue with Keyline") : tr("登录 Keyline", "Sign in to Keyline")}
              detail={tr("使用内置 AI，或打开其他电脑的工作台", "Use built-in AI or access another computer")}
              icon={<RuntimeEngineIcon provider={KEYLINE_RUNTIME} size={23} monochrome />} onClick={startLogin} />
            <Choice label={cliLabel} detail={tr("用自己的额度，无需登录 Keyline", "Use your own plan, no Keyline sign-in")}
              hint={engines.length ? tr("已发现 {n} 个", "{n} found", { n: engines.length }) : undefined}
              icon={<StartIcon />} onClick={() => go("cli")} />
          </div>
        </>}
        <div className="kl-start-links">
          {web ? button(tr("权益与用量", "Benefits & Usage"), () => onSettings("services")) : button(backupLabel, openBackup)}
          {web && onOpenTeams && button(tr("团队管理", "Manage teams"), onOpenTeams)}
        </div>
        {onResumeCreation && button(tr("继续创建伙伴", "Resume partner creation"), onResumeCreation)}
        {legacy && <div className="kl-start-legacy">
          {legacy.workspaces.length > 1 &&
            <select aria-label={tr("切换已有工作区", "Switch existing workspace")} value={legacy.active.id}
              onChange={(e) => legacy.select(e.target.value)}>
              {legacy.workspaces.map((org) => <option key={org.id} value={org.id}>{org.name}</option>)}
            </select>}
          {legacy.workspaces.length > 1
            ? button(tr("管理「{name}」", "Manage {name}", { name: legacy.active.name }), () => legacy.edit(legacy.active))
            : button(tr("工作区设置", "Workspace settings"), () => onSettings("general"))}
        </div>}
      </>;
      case "cli": return <>
        {heading(cliLabel, tr("选择伙伴要使用的 CLI，检查登录状态后预览名片。", "Choose a CLI for your partner. We’ll check sign-in before showing the partner card."))}
        {engines.length ? <div className="kl-start-list">
          {engines.map((engine) => <Choice key={engine.id} label={providerDisplayLabel(engine)}
            detail={needsAuth === engine.id ? tr("需要登录", "Sign-in required") : engine.detectedVersion || engine.command}
            icon={<RuntimeEngineIcon provider={engine} size={22} />}
            selected={engine.id === selected?.id} onClick={() => { if (!login) { setSelectedId(engine.id); setError(""); } }} />)}
        </div> : <p>{scanning ? tr("正在检测…", "Detecting…") : tr("尚未找到本机 CLI。可以在执行引擎设置中安装或指定位置。", "No local CLI found. Install one or set its location in runtime settings.")}</p>}
        {engines.length > 0 && !selected && <p role="status">{tr("上次选择的 CLI 已不可用，请重新选择。", "Your previous CLI is no longer available. Choose another one.")}</p>}
        <div className="kl-start-stack">
          {selected ? button(login ? tr("等待登录…", "Waiting for sign-in…")
            : needsAuth === selected.id ? tr("登录 {name}", "Sign in to {name}", { name: providerDisplayLabel(selected) })
            : tr("用 {name} 继续", "Continue with {name}", { name: providerDisplayLabel(selected) }),
          continueCli, "primary", Boolean(login) || scanning)
            : button(tr("配置本机 CLI", "Configure a CLI"), openCliSettings, "primary", scanning)}
          {login?.deviceCode && <p>{login.deviceCode}</p>}
          {login?.qrDataUrl && <img className="kl-start-qr" src={login.qrDataUrl} alt={tr("扫码登录 CLI", "Scan to sign in to the CLI")} />}
          {login?.authUrl && button(tr("重新打开登录页", "Reopen sign-in page"), () => {
            void invoke("agent_runtime_open_url", { url: login.authUrl })
              .catch(() => setError(tr("无法打开浏览器，请检查默认浏览器设置。", "Unable to open your browser. Check your default browser settings.")));
          })}
        </div>
        <div className="kl-start-links">
          {button(retry, () => { setNeedsAuth(""); void run(tr("正在检测…", "Detecting…"), scan); }, "link", scanning || Boolean(login))}
          {selected && button(tr("执行引擎设置", "Runtime settings"), openCliSettings, "link", Boolean(login))}
          {button(aiLabel, account ? useAI : startLogin, "link", Boolean(login))}
        </div>
      </>;
      case "ai": return <>
        {heading(benefits ? tr("个人 AI 额度已用完", "Your AI allowance has run out") : aiLabel)}
        {aiInfo}
        <div className="kl-start-stack">
          {button(retry, useAI, "primary")}
          {button(cliLabel, () => go("cli"), "secondary")}
        </div>
        {benefits && <div className="kl-start-links">
          {button(tr("查看权益", "View benefits"), () => onSettings("services"))}
        </div>}
      </>;
      case "partner": return engine && <FirstPartnerCard
        draft={draft} engine={engine} workspaceName={legacy?.active.name}
        engineInfo={engine.provider.id === KEYLINE_RUNTIME_ID ? aiInfo :
          <p>{engine.unverified
            ? tr("无法确认登录状态，请确保已在本机登录此 CLI。", "Sign-in could not be verified. Make sure you’re signed in to this CLI.")
            : tr("使用这台电脑上该 CLI 的账号和额度。", "Uses this CLI’s account and allowance on this computer.")}</p>}
        onEdit={({ suggestedName, ...changes }) => {
          if (changes.name !== undefined) setNameEdited(true);
          else if (!nameEdited && suggestedName) changes.name = suggestedName;
          setDraft(current => ({ ...current, ...changes }));
          setError("");
        }}
        onChangeEngine={() => go("cli")} onConfirm={confirmPartner}
      />;
      case "account": return account && <>
        {heading(account.name ? tr("欢迎回来，{name}", "Welcome back, {name}", { name: account.name }) : tr("欢迎回来", "Welcome back"))}
        {cloudInactive && otherComputers(account).length > 0 && (
          <p>{tr("可直接在这台电脑上开始。远程访问其他电脑需开通个人云服务。", "You can start here. Accessing another computer requires personal cloud.")}</p>
        )}
        {devices.length > 0 && <p>{tr("打开原电脑的工作台，继续使用那里的伙伴和对话。", "Open another computer to continue with its partners and conversations.")}</p>}
        {(account.devices === null || account.teamCount === null) &&
          <p role="status">{tr("部分信息暂时无法读取，可重新检查。","Some information is unavailable. Try checking again.")}</p>}
        {(devices.length > 0 || Boolean(account.teamCount)) && <div className="kl-start-list">
          {devices.map((device) => <Choice key={device.deviceId} label={deviceDisplayName(device)} icon={<StartIcon computer />}
            detail={device.online
              ? summarizeAvailableDeviceEngines(device).join(" · ") || tr("打开远程工作台", "Open remote workbench")
              : device.lastSeenAt ? tr("最后在线 {time}", "Last online {time}", { time: formatDateTime(device.lastSeenAt, {dateStyle:"medium",timeStyle:"short"}) })
              : tr("可查看上次保存的记录", "View previously saved records")}
            online={device.online} hint={device.online ? tr("在线", "Online") : tr("离线", "Offline")}
            onClick={() => onOpenDevice(device)} />)}
          {onOpenTeams && Boolean(account.teamCount) && <Choice label={tr("团队管理", "Manage teams")} hint={String(account.teamCount)} onClick={onOpenTeams} />}
        </div>}
        <div className="kl-start-local">
          <h2>{tr("在这台电脑上新建伙伴", "Create a partner on this computer")}</h2>
          <p>{otherComputers(account).length
            ? tr("选择 AI 后预览名片，原电脑上的伙伴和对话不受影响。", "Choose an AI to preview the partner card. Your other computers won’t be changed.")
            : tr("选择 AI 后可以编辑名片，确认后再创建。", "Choose an AI, then review the partner card before creating it.")}</p>
        </div>
        <div className="kl-start-stack">
          {button(aiLabel, useAI, "primary")}
          {button(cliLabel, () => go("cli"), "secondary")}
        </div>
        <div className="kl-start-links">
          {button(backupLabel, openBackup)}
          {cloudInactive && button(tr("查看权益", "View benefits"), () => onSettings("services"))}
          {button(retry, inspectAccount)}
        </div>
      </>;
      case "backup": return <>
        {heading(backupLabel, file ? undefined : tr("请选择原电脑从「备份与恢复」导出的文件。", "Choose the file exported from Backup & Restore on your old computer."))}
        <input hidden ref={chooser} type="file" accept=".keyline-backup,.zip,.json,application/zip,application/json"
          onChange={(event) => {
            const picked = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (picked) void reviewBackup(picked);
          }} />
        {file && <>
          <div className="kl-start-file" role="status">
            <AgentFileGlyph size={26} />
            <div>
              <strong>{file.fileName}</strong>
              <p>{tr("{projects} 个项目 · {agents} 位伙伴 · {memories} 条记忆 · {microTools} 个工具", "{projects} projects · {agents} partners · {memories} memories · {microTools} tools", file.summary.counts)}</p>
            </div>
          </div>
          <p className="kl-start-scope">
            <span>{tr("仅合并新增内容，不含完整会话。", "Only new items are merged. Full chat history is excluded.")}</span>
            <span>{tr("导入的定时任务、监听器和连接器默认暂停。", "Imported schedules, watchers and connectors start paused.")}</span>
          </p>
          {file.summary.requiresPassphrase && <input className="kl-start-field" type="password" autoComplete="off"
            aria-label={tr("备份密码", "Backup password")} placeholder={tr("备份密码，留空跳过凭据", "Passphrase, blank to skip credentials")}
            value={passphrase} onChange={(e) => setPassphrase(e.target.value)} />}
        </>}
        <div className="kl-start-stack">
          {file && button(tr("确认导入备份", "Import this backup"), importBackup, "primary")}
          {button(file ? tr("重新选择", "Choose another file") : tr("选择备份文件", "Choose backup file"), () => chooser.current?.click(), file ? "secondary" : "primary")}
        </div>
      </>;
      case "complete": return <>
        {heading(tr("备份已导入", "Backup imported"), result)}
        <p>{tr("继续前请检查本机引擎、项目目录和授权。", "Check runtimes, project folders and permissions on this computer.")}</p>
        <div className="kl-start-stack">
          {button(tr("继续工作", "Continue"), () => { go("home"); void onReady({}); }, "primary")}
          {button(tr("执行引擎设置", "Runtime settings"), () => onSettings("runtimes"), "secondary")}
        </div>
      </>;
    }
  };

  // Keep the selection, back stack and edited card in memory during runtime setup.
  if (configuringCli) return null;
  return (
    <section ref={page} className="kl-first-use" data-step={step}>
      <fieldset disabled={Boolean(busy)} aria-busy={Boolean(busy)}>
        {step !== "home" && step !== "complete" && <button type="button" className="kl-start-back" aria-label={tr("返回", "Back")} onClick={back}>
          <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M10 3.5 5.5 8l4.5 4.5" /></svg>
          {tr("返回", "Back")}
        </button>}
        {step !== "partner" && <div className="kl-start-logo" aria-hidden="true"><img src={mallow} alt="" draggable={false} /></div>}
        {content()}
        {busy && <p role="status">{busy}</p>}
        {error && <p role="alert">{error}</p>}
      </fieldset>
    </section>
  );
}
