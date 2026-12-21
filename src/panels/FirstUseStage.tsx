import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { KEYLINE_RUNTIME_ID, findRuntimeCatalogEntry } from "../../packages/agent/runtime-catalog.ts";
import type { Organization, RuntimeAuthStateInfo, RuntimeLoginJob, RuntimeProviderRecord } from "../../packages/agent/protocol.ts";
import { weeklyResetLabel } from "../shared/ai-allowance";
import { AiUpgrade } from "../shared/PlanGuide";
import type { ServiceResult } from "../../packages/agent/service-entitlements.ts";
import mallow from "../../src-tauri/icons/Keyline.icon/Assets/Mallow.svg?inline";
import { openKeylineAccountAuthModal } from "../shared/AccountAuthModal";
import { deviceDisplayName, otherComputers, summarizeAvailableDeviceEngines, type CloudDeviceView, type CloudStatusSnapshotView } from "../shared/cloud-presentation";
import { formatDateTime, useI18n } from "../shared/i18n";
import { keylineAiDisclosure } from "./KeylineAiAccess";
import { AgentFileGlyph } from "./AgentGlyph";
import { RuntimeEngineIcon } from "./RuntimeEngineIcon";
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
  onJoin: () => void;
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
  onSettings: (page: "general" | "runtimes" | "account" | "services") => void;
  onReady: (result: { orgId?: string; agentId?: string }) => void | Promise<void>;
}

const rpc: FirstUseRpc = (method, args = {}) => invoke("agent_workspace_rpc", { method, args });
type Step = "home" | "cli" | "account" | "ai" | "backup" | "complete";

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

/** The same first screen is used with and without a login, CLI, or team invitation. */
export function FirstUseStage({ orgId, providers, cloudStatus, onJoin, onOpenTeams, queuedTitles, onOpenDevice, onSettings, onReady, legacy, onResumeCreation }: FirstUseProps) {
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
  const exhausted = remaining === 0 && (ai?.packRemainingPercent ?? 0) <= 0;
  const [file, setFile] = useState<BackupReview>();
  const [passphrase, setPassphrase] = useState("");
  const wasSignedIn = useRef(cloudStatus?.signedIn);
  const history = useRef<{ step: Step; error: string }[]>([]);
  const [result, setResult] = useState("");
  const chooser = useRef<HTMLInputElement>(null);
  const mounted = useRef(false);
  const pending = useRef(false);
  const scanInFlight = useRef<Promise<RuntimeProviderRecord[]> | null>(null);
  const openedLogin = useRef("");
  const engines = localEngines(detected ?? providers);
  const selected = engines.find((p) => p.id === selectedId) ?? engines[0];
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
      if (previous < 0) history.current.push({ step, error });
      else history.current.length = previous;
    }
    setError("");
    setStep(next);
  };
  const run = async (message: string, action: () => Promise<void>) => {
    if (pending.current || !mounted.current) return;
    pending.current = true;
    setError("");
    setBusy(message);
    try { await action(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { pending.current = false; setBusy(""); }
  };
  const scan = useCallback(async () => {
    setScanning(true);
    try {
      scanInFlight.current ??= rpc<RuntimeProviderRecord[]>("runtime_discover");
      const next = await scanInFlight.current;
      if (mounted.current) setDetected(next);
    } finally {
      scanInFlight.current = null;
      if (mounted.current) setScanning(false);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    if (!web) void scan().catch(() => {});
    return () => { mounted.current = false; };
  }, [scan, web]);
  useEffect(() => {
    if (!login) return;
    if (login.authUrl && openedLogin.current !== login.authUrl) {
      openedLogin.current = login.authUrl;
      void invoke("agent_runtime_open_url", { url: login.authUrl }).catch(() => {});
    }
    if (login.status !== "running") {
      if (login.status === "succeeded") setNeedsAuth("");
      else if (login.error) setError(login.error);
      setLogin(undefined);
      return;
    }
    const timer = window.setTimeout(() => {
      void rpc<RuntimeLoginJob | null>("runtime_login_status", { jobId: login.jobId })
        .then((next) => setLogin((active) => active === login ? next ?? undefined : active))
        .catch(() => setLogin(undefined));
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [login]);

  const begin = async (runtimeProviderId: string) => {
    if (!mounted.current) return;
    const started = await rpc<{ orgId: string; agentId: string }>(
      "first_use_begin", { orgId, runtimeProviderId, locale },
    );
    await onReady(started);
  };
  const checkAI = async () => {
    setBenefits(undefined);
    go("ai");
    const [auth, result] = await Promise.all([
      rpc<RuntimeAuthStateInfo[]>("runtime_auth_status", { providerId: KEYLINE_RUNTIME_ID, force: true }),
      rpc<ServiceResult>("cloud_entitlements_get").catch(() => null),
    ]);
    const state = auth.find((item) => item.providerId === KEYLINE_RUNTIME_ID);
    if (state?.status !== "authenticated") {
      throw new Error(state?.detail || tr("暂时无法连接 Keyline AI。", "Unable to reach Keyline AI."));
    }
    if (result?.state === "ready") setBenefits(result);
  };
  useEffect(() => {
    const loggedOut = wasSignedIn.current && !cloudStatus?.signedIn;
    wasSignedIn.current = cloudStatus?.signedIn;
    if (account && (loggedOut || (cloudStatus?.signedIn &&
      (cloudStatus.user?.id !== account.userId || cloudStatus.serverUrl !== account.serverUrl)))) {
      setAccount(undefined);
      history.current = [];
      setError("");
      setStep("home");
    }
  }, [cloudStatus?.signedIn, cloudStatus?.user?.id, cloudStatus?.serverUrl, account]);
  const inspectAccount = () => run(tr("正在查找你的电脑…", "Looking for your computers…"), async () => {
    const details = await rpc<ReturningAccount>("first_use_account");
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
  const continueCli = () => run(tr("正在检查本机 CLI…", "Checking your CLI…"), async () => {
    if (!selected) return;
    if (needsAuth === selected.id) {
      const entry = findRuntimeCatalogEntry(selected);
      if (entry?.authSpec?.mode !== "browser_oauth" && entry?.authSpec?.mode !== "device_or_qr") {
        onSettings("runtimes");
        return;
      }
      openedLogin.current = "";
      setLogin(await rpc<RuntimeLoginJob>("runtime_login_start", { providerId: selected.id, preset: entry.preset }));
      return;
    }
    const auth = await rpc<RuntimeAuthStateInfo[]>("runtime_auth_status", { providerId: selected.id, force: true });
    if (auth.find((item) => item.providerId === selected.id)?.status === "unauthenticated") {
      setNeedsAuth(selected.id);
      return;
    }
    await begin(selected.id);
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
  const inviteLabel = tr("我有团队邀请", "I have a team invitation");
  const retry = tr("重新检查", "Check again");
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
        {heading(tr("开通个人云服务", "Activate personal cloud"), tr(
          "从网页访问电脑、查看近期记录和处理审批需要个人云服务。接收团队分享无需开通。",
          "Activate to access computers, see recent activity and review approvals on the web. Receiving team shares is free.",
        ))}
        <div className="kl-start-stack">
          {button(tr("查看套餐", "View plans"), () => onSettings("services"), "primary")}
          {onOpenTeams && button(tr("团队管理", "Manage teams"), onOpenTeams, "secondary")}
        </div>
        <div className="kl-start-links">
          {button(inviteLabel, onJoin)}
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
              : tr("在电脑上打开 Keyline，登录同一个账号即可接着工作。也可以直接加入团队。", "Open Keyline on your computer and sign in with this account. You can also join a team now.")}</p>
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
        </> : <div className="kl-start-stack">
          {button(cloudStatus?.signedIn ? tr("继续使用 Keyline", "Continue with Keyline") : tr("登录并使用 Keyline AI", "Sign in to use Keyline AI"), startLogin, "primary")}
          {button(<>{cliLabel}{engines.length > 0 && <span>{tr("已发现 {n} 个", "{n} found", { n: engines.length })}</span>}</>, () => go("cli"), "secondary")}
        </div>}
        <div className="kl-start-links">
          {button(inviteLabel, onJoin)}
          {web ? button(tr("套餐与用量", "Plans & Usage"), () => onSettings("services")) : button(backupLabel, openBackup)}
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
        {heading(cliLabel, tr("使用本机 CLI 的账号和额度，无需登录 Keyline。", "Use your CLI account and quota without signing in to Keyline."))}
        {engines.length ? <div className="kl-start-list">
          {engines.map((engine) => <Choice key={engine.id} label={providerDisplayLabel(engine)}
            detail={needsAuth === engine.id ? tr("需要登录", "Sign-in required") : engine.detectedVersion || engine.command}
            icon={<RuntimeEngineIcon provider={engine} size={22} />}
            selected={engine.id === selected.id} onClick={() => { if (!login) { setSelectedId(engine.id); setError(""); } }} />)}
        </div> : <p>{scanning ? tr("正在检测…", "Detecting…") : tr("尚未找到本机 CLI。可以在执行引擎设置中安装或指定位置。", "No local CLI found. Install one or set its location in runtime settings.")}</p>}
        <div className="kl-start-stack">
          {selected ? button(login ? tr("等待登录…", "Waiting for sign-in…")
            : needsAuth === selected.id ? tr("登录 {name}", "Sign in to {name}", { name: providerDisplayLabel(selected) })
            : tr("使用 {name} 继续", "Use {name}", { name: providerDisplayLabel(selected) }),
          continueCli, "primary", Boolean(login))
            : button(tr("配置本机 CLI", "Configure a CLI"), () => onSettings("runtimes"), "primary")}
          {login?.deviceCode && <p>{login.deviceCode}</p>}
          {login?.qrDataUrl && <img className="kl-start-qr" src={login.qrDataUrl} alt={tr("扫码登录 CLI", "Scan to sign in to the CLI")} />}
          {login?.authUrl && button(tr("重新打开登录页", "Reopen sign-in page"), () => {
            void invoke("agent_runtime_open_url", { url: login.authUrl })
              .catch(() => setError(tr("无法打开浏览器，请检查默认浏览器设置。", "Unable to open your browser. Check your default browser settings.")));
          })}
        </div>
        <div className="kl-start-links">
          {button(retry, () => { setNeedsAuth(""); void run(tr("正在检测…", "Detecting…"), scan); }, "link", scanning || Boolean(login))}
          {button(selected ? tr("执行引擎设置", "Runtime settings") : aiLabel, selected ? () => onSettings("runtimes") : startLogin, "link", Boolean(login))}
        </div>
      </>;
      case "ai": return <>
        {heading(exhausted ? tr("个人 AI 额度已用完", "Your AI allowance has run out") : aiLabel, keylineAiDisclosure())}
        {remaining !== undefined && <p>{tr("个人 AI 额度剩余 {n}%", "{n}% of your AI allowance remaining", { n: remaining })}</p>}
        {weeklyReset !== undefined && <p>{weeklyResetLabel(weeklyReset)}</p>}
        <div className="kl-start-stack">
          {error || exhausted ? button(retry, () => void run(tr("检查中…", "Checking…"), checkAI), "primary")
            : button(tr("开始使用", "Get started"), () => void run(tr("正在准备你的搭档…", "Preparing your partner…"), () => begin(KEYLINE_RUNTIME_ID)), "primary")}
          {button(cliLabel, () => go("cli"), "secondary")}
        </div>
        {exhausted && benefits && <div className="kl-start-links">
          <AiUpgrade result={benefits} />
          {button(tr("查看权益", "View benefits"), () => onSettings("services"))}
        </div>}
      </>;
      case "account": return account && <>
        {heading(account.name ? tr("欢迎回来，{name}", "Welcome back, {name}", { name: account.name }) : tr("欢迎回来", "Welcome back"))}
        {cloudInactive && otherComputers(account).length > 0 && (
          <p>{tr("可直接在这台电脑上开始。远程访问其他电脑需开通个人云服务。", "You can start here. Accessing another computer requires personal cloud.")}</p>
        )}
        {devices.length > 0 && <p>{tr("你有 {n} 台其他电脑。选择要访问的电脑，或在本机独立开始。",
          "You have {n} other computer(s). Open one or start fresh here.", { n: devices.length })}</p>}
        {(account.devices === null || account.teamCount === null) &&
          <p role="status">{tr("部分信息暂时无法读取，可重新检查。","Some information is unavailable. Try checking again.")}</p>}
        {(devices.length > 0 || Boolean(account.teamCount)) && <div className="kl-start-list">
          {devices.map((device) => <Choice key={device.deviceId} label={deviceDisplayName(device)}
            detail={device.online
              ? summarizeAvailableDeviceEngines(device).join(" · ") || tr("打开远程工作台", "Open remote workbench")
              : device.lastSeenAt ? tr("最后在线 {time}", "Last online {time}", { time: formatDateTime(device.lastSeenAt, {dateStyle:"medium",timeStyle:"short"}) })
              : tr("可查看上次保存的记录", "View previously saved records")}
            online={device.online} hint={device.online ? tr("在线", "Online") : tr("离线", "Offline")}
            onClick={() => onOpenDevice(device)} />)}
          {onOpenTeams && Boolean(account.teamCount) && <Choice label={tr("团队管理", "Manage teams")} hint={String(account.teamCount)} onClick={onOpenTeams} />}
        </div>}
        <div className="kl-start-stack">
          {button(tr("在这台电脑上全新开始", "Start fresh here"), () => void run(tr("检查中…", "Checking…"), checkAI), "primary")}
          {button(cliLabel, () => go("cli"), "secondary")}
        </div>
        <div className="kl-start-links">
          {button(backupLabel, openBackup)}
          {cloudInactive && button(tr("查看套餐", "View plans"), () => onSettings("services"))}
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

  return (
    <section className="kl-first-use" data-step={step}>
      <fieldset disabled={Boolean(busy)} aria-busy={Boolean(busy)}>
        {step !== "home" && step !== "complete" && <button type="button" className="kl-start-back" aria-label={tr("返回", "Back")} onClick={back}>
          <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M10 3.5 5.5 8l4.5 4.5" /></svg>
          {tr("返回", "Back")}
        </button>}
        <div className="kl-start-logo" aria-hidden="true"><img src={mallow} alt="" draggable={false} /></div>
        {content()}
        {busy && <p role="status">{busy}</p>}
        {error && <p role="alert">{error}</p>}
      </fieldset>
    </section>
  );
}
