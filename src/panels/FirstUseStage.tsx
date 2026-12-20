import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { KEYLINE_RUNTIME_ID, findRuntimeCatalogEntry } from "../../packages/agent/runtime-catalog.ts";
import type { Organization, RuntimeAuthStateInfo, RuntimeLoginJob, RuntimeProviderRecord } from "../../packages/agent/protocol.ts";
import type { ServiceResult } from "../../packages/agent/service-entitlements.ts";
import mallow from "../../src-tauri/icons/Keyline.icon/Assets/Mallow.svg?inline";
import { openKeylineAccountAuthModal } from "../shared/AccountAuthModal";
import { summarizeAvailableDeviceEngines, type CloudDeviceView, type CloudStatusSnapshotView } from "../shared/cloud-presentation";
import { useI18n } from "../shared/i18n";
import { keylineAiDisclosure } from "./KeylineAiAccess";
import { RuntimeEngineIcon } from "./RuntimeEngineIcon";
import { providerDisplayLabel } from "./runtime-provider-picker";
import {
  activateSync, localEngines, needsAccountChoice, otherComputers, readBackupFile,
  type BackupReview, type FirstUseRpc, type ReturningAccount,
} from "./first-use-model";
import "./styles/first-use.css";

interface FirstUseProps {
  orgId?: string;
  providers: RuntimeProviderRecord[];
  cloudStatus: CloudStatusSnapshotView | null;
  onJoin: () => void;
  onOpenTeams?: () => void;
  onResumeCreation?: () => void;
  legacy?: {
    workspaces: Organization[];
    active: Organization;
    select: (id: string) => void;
    edit: (workspace: Organization) => void;
  };
  onSettings: (page: "runtimes" | "sync" | "account" | "services") => void;
  onReady: (result: { orgId?: string; agentId?: string; deviceId?: string }) => void | Promise<void>;
}

const rpc: FirstUseRpc = (method, args = {}) => invoke("agent_workspace_rpc", { method, args });
type Step = "home" | "cli" | "account" | "remote" | "ai" | "backup" | "sync" | "complete";

function Choice({ label, detail, icon, hint, selected, onClick }: {
  label: string; detail?: string; icon?: ReactNode; hint?: string; selected?: boolean; onClick: () => void;
}) {
  return (
    <button type="button" className="kl-start-row" onClick={onClick} aria-pressed={selected}>
      {icon}
      <span><strong>{label}</strong>{detail && <small>{detail}</small>}</span>
      {hint && <small>{hint}</small>}
      <span aria-hidden="true">{selected === undefined ? "›" : selected ? "✓" : ""}</span>
    </button>
  );
}

/** The same first screen is used with and without a login, CLI, or team invitation. */
export function FirstUseStage({ orgId, providers, cloudStatus, onJoin, onOpenTeams, onSettings, onReady, legacy, onResumeCreation }: FirstUseProps) {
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
  const [remote, setRemote] = useState<CloudDeviceView>();
  const [remaining, setRemaining] = useState<number>();
  const [exhausted, setExhausted] = useState(false);
  const [file, setFile] = useState<BackupReview>();
  const [passphrase, setPassphrase] = useState("");
  const [folder, setFolder] = useState("");
  const [result, setResult] = useState("");
  const chooser = useRef<HTMLInputElement>(null);
  const mounted = useRef(false);
  const pending = useRef(false);
  const scanInFlight = useRef<Promise<RuntimeProviderRecord[]> | null>(null);
  const openedLogin = useRef("");
  const engines = localEngines(detected ?? providers);
  const selected = engines.find((p) => p.id === selectedId) ?? engines[0];
  const devices = account ? otherComputers(account) : [];
  const peers = cloudStatus ? otherComputers(cloudStatus) : [];
  const go = (next: Step) => { setError(""); setStep(next); };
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

  const begin = async (runtimeProviderId: string, deviceId?: string) => {
    if (!mounted.current) return;
    const started = await rpc<{ orgId: string; agentId: string; deviceId?: string }>(
      "first_use_begin", { orgId, runtimeProviderId, deviceId, locale },
    );
    await onReady(started);
  };
  const checkAI = async () => {
    setExhausted(false);
    setRemaining(undefined);
    go("ai");
    const [auth, result] = await Promise.all([
      rpc<RuntimeAuthStateInfo[]>("runtime_auth_status", { providerId: KEYLINE_RUNTIME_ID, force: true }),
      rpc<ServiceResult>("cloud_entitlements_get").catch(() => null),
    ]);
    const state = auth.find((item) => item.providerId === KEYLINE_RUNTIME_ID);
    if (state?.status !== "authenticated") {
      throw new Error(state?.detail || tr("暂时无法连接 Keyline AI。", "Unable to reach Keyline AI."));
    }
    if (result?.state === "ready") {
      const ai = result.summary.ai;
      setRemaining(ai.remainingPercent);
      setExhausted(ai.remainingPercent <= 0 && !(ai.packRemainingPercent && ai.packRemainingPercent > 0));
    }
  };
  const inspectAccount = () => run(tr("正在检查同步记录和设备…", "Checking your sync history and devices…"), async () => {
    const details = await rpc<ReturningAccount>("first_use_account");
    setAccount(details);
    if (needsAccountChoice(details)) go("account");
    else await checkAI();
  });
  const startLogin = () => {
    if (cloudStatus?.signedIn) void inspectAccount();
    else openKeylineAccountAuthModal({
      contextHint: tr("使用内置 AI，或接着之前的工作。", "Use Keyline AI or pick up where you left off."),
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
  const openFolder = () => run(tr("正在选择同步位置…", "Selecting sync location…"), async () => {
    const path = await invoke<string | null>("agent_sync_pick_folder", {
      title: tr("选择原来的同步文件夹", "Choose your sync folder"),
    });
    if (path) { setFolder(path); go("sync"); }
  });
  const sync = () => run(tr("正在同步…", "Syncing…"), async () => {
    const syncResult = await activateSync(rpc, folder);
    if (syncResult.noBackup) throw new Error(tr("这个文件夹没有同步记录，请选择原来的同步文件夹。", "No sync history here. Select your original sync folder."));
    setResult(syncResult.message);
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
    go((step === "remote" || (step === "sync" && !folder)) ? "account" : "home");
  };
  const content = () => {
    switch (step) {
      case "home": return <>
        {heading(tr("欢迎使用 Keyline", "Welcome to Keyline"))}
        {web ? <>
          <p>{peers.some((p) => p.online)
            ? tr("在已连接的电脑上完成首次设置，即可在这里继续。", "Finish setup on your connected computer to continue here.")
            : tr("在电脑上打开 Keyline，登录同一个账号即可接着工作。也可以直接加入团队。", "Open Keyline on your computer and sign in with this account. You can also join a team now.")}</p>
          <div className="kl-start-stack">
            {button(tr("查看我的设备", "My devices"), () => onSettings("account"), "primary")}
            {button(tr("刷新", "Refresh"), () => void run(tr("正在刷新…", "Refreshing…"), async () => {
              await rpc("cloud_devices_refresh"); await onReady({});
            }), "secondary")}
          </div>
        </> : <div className="kl-start-stack">
          {button(cloudStatus?.signedIn ? tr("继续使用 Keyline", "Continue with Keyline") : tr("登录 Keyline", "Sign in to Keyline"), startLogin, "primary")}
          {button(<>{cliLabel}{engines.length > 0 && <span>{tr(" · 已发现 {n} 个", " · {n} found", { n: engines.length })}</span>}</>, () => go("cli"), "secondary")}
        </div>}
        <div className="kl-start-links">
          {button(inviteLabel, onJoin)}
          {web ? onOpenTeams && button(tr("我的团队", "My teams"), onOpenTeams) : button(backupLabel, openBackup)}
        </div>
        {onResumeCreation && button(tr("继续创建伙伴", "Resume partner creation"), onResumeCreation)}
        {legacy && <div className="kl-start-legacy">
          {legacy.workspaces.length > 1 &&
            <select aria-label={tr("切换已有工作区", "Switch existing workspace")} value={legacy.active.id}
              onChange={(e) => legacy.select(e.target.value)}>
              {legacy.workspaces.map((org) => <option key={org.id} value={org.id}>{org.name}</option>)}
            </select>}
          {button(tr("管理「{name}」", "Manage {name}", { name: legacy.active.name }), () => legacy.edit(legacy.active))}
        </div>}
      </>;
      case "cli": return <>
        {heading(cliLabel, tr("沿用 CLI 的账号和额度，无需登录 Keyline。", "Use your CLI account and quota without signing in to Keyline."))}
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
        {heading(exhausted ? tr("今天的个人额度已用完", "Your daily quota has run out") : aiLabel, keylineAiDisclosure())}
        {remaining !== undefined && <p>{tr("今日个人额度剩余 {n}%", "{n}% of your daily allowance remaining", { n: remaining })}</p>}
        <div className="kl-start-stack">
          {error || exhausted ? button(retry, () => void run(tr("检查中…", "Checking…"), checkAI), "primary")
            : button(tr("开始使用", "Get started"), () => void run(tr("正在准备你的搭档…", "Preparing your partner…"), () => begin(KEYLINE_RUNTIME_ID)), "primary")}
          {button(cliLabel, () => go("cli"), "secondary")}
        </div>
        {exhausted && button(tr("查看权益", "View benefits"), () => onSettings("services"))}
      </>;
      case "account": return account && <>
        {heading(account.name ? tr("欢迎回来，{name}", "Welcome back, {name}", { name: account.name }) : tr("欢迎回来", "Welcome back"))}
        {(account.devices === null || account.syncCount === null || account.teamCount === null)
          && <p>{tr("部分信息暂时无法读取，可稍后重新检查。", "Some information could not be loaded. Try checking again.")}</p>}
        <div className="kl-start-list">
          {Boolean(account.syncCount) && <Choice label={tr("在这台电脑上同步工作", "Sync to this computer")}
            detail={account.syncedAt ? new Date(account.syncedAt).toLocaleString(locale) : "Keyline Cloud"}
            onClick={() => { setFolder(""); go("sync"); }} />}
          {devices.map((device) => <Choice key={device.deviceId} label={device.name}
            detail={summarizeAvailableDeviceEngines(device).join(" · ") || tr("在这台电脑上运行", "Run on this computer")}
            hint={device.online ? tr("在线", "Online") : tr("离线", "Offline")}
            onClick={() => { setRemote(device); go("remote"); }} />)}
          {onOpenTeams && Boolean(account.teamCount) && <Choice label={tr("我的团队", "My teams")} hint={String(account.teamCount)} onClick={onOpenTeams} />}
          <Choice label={tr("仅在这台电脑上开始", "Start on this computer")} detail={tr("使用 Keyline AI，暂不更改同步设置", "Use Keyline AI without changing sync settings")}
            onClick={() => void run(tr("检查中…", "Checking…"), checkAI)} />
          <Choice label={cliLabel} onClick={() => go("cli")} />
        </div>
        <div className="kl-start-links">
          {button(backupLabel, openBackup)}
          {button(tr("其他同步位置", "Other sync locations"), () => onSettings("sync"))}
          {button(retry, inspectAccount)}
        </div>
      </>;
      case "remote": return remote && <>
        {heading(remote.name, remote.online
          ? tr("发出的消息和附件会传给这台电脑运行。不会自动开启双向同步。", "Messages and attachments go to this computer for execution. This does not enable two-way sync.")
          : tr("这台电脑已离线。请打开电脑上的 Keyline，或选择其他执行方式。", "This computer is offline. Open Keyline there or choose another option."))}
        <div className="kl-start-stack">
          {remote.online && button(tr("使用这台电脑继续", "Continue on this computer"), () => void run(tr("正在连接…", "Connecting…"), async () => {
            await rpc("cloud_devices_refresh");
            await begin("", remote.deviceId);
          }), "primary")}
          {button(retry, inspectAccount, remote.online ? "secondary" : "primary")}
        </div>
      </>;
      case "backup": return <>
        {heading(backupLabel, tr("选择原电脑从「手动备份与恢复」导出的文件。一次性导入不会开启同步。", "Select a file exported under Backup & Restore. Importing does not enable sync."))}
        <input hidden ref={chooser} type="file" accept=".keyline-backup,.zip,.json,application/zip,application/json"
          onChange={(event) => {
            const picked = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (picked) void reviewBackup(picked);
          }} />
        {file && <>
          <p><strong>{file.fileName}</strong><br />{tr("{projects} 个项目 · {agents} 位伙伴 · {memories} 条记忆 · {microTools} 个工具", "{projects} projects · {agents} partners · {memories} memories · {microTools} tools", file.summary.counts)}</p>
          <p>{tr("只合并新增内容，不含完整会话。导入的定时任务、监听器和连接器默认暂停。", "Only new items are merged. Full chat history is excluded. Imported schedules, watchers and connectors start paused.")}</p>
          {file.summary.requiresPassphrase && <input className="kl-start-field" type="password" autoComplete="off"
            aria-label={tr("备份密码", "Backup password")} placeholder={tr("备份密码，留空跳过凭据", "Passphrase, blank to skip credentials")}
            value={passphrase} onChange={(e) => setPassphrase(e.target.value)} />}
        </>}
        <div className="kl-start-stack">
          {file && button(tr("确认导入备份", "Import this backup"), importBackup, "primary")}
          {button(file ? tr("重新选择", "Choose another file") : tr("选择备份文件", "Choose backup file"), () => chooser.current?.click(), file ? "secondary" : "primary")}
        </div>
        <div className="kl-start-links">{button(tr("连接原来的同步文件夹", "Connect a sync folder"), openFolder)}</div>
      </>;
      case "sync": return <>
        {heading(tr("开启双向同步", "Turn on two-way sync"), folder || "Keyline Cloud")}
        <p>{tr("将从这里取回伙伴、项目和已同步的文字记录。之后本机和同步位置会互相更新，大附件可能需要重新获取。", "Retrieve partners, projects and synced text history. Future changes sync in both directions. Large attachments may need downloading again.")}</p>
        <p>{tr("保留本机路径，暂停新导入的自动化，不同步凭据。", "Keep local paths, pause imported automations and exclude credentials.")}</p>
        <div className="kl-start-stack">
          {button(tr("确认开启双向同步", "Confirm two-way sync"), sync, "primary")}
          {button(folder ? tr("更换文件夹", "Choose another folder") : tr("其他同步位置", "Other sync locations"),
            folder ? openFolder : () => onSettings("sync"), "secondary")}
        </div>
      </>;
      case "complete": return <>
        {heading(tr("已完成", "All done"), result)}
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
        {step !== "home" && step !== "complete" && <button type="button" className="kl-start-back" aria-label={tr("返回", "Back")} onClick={back}><span aria-hidden="true">‹ </span>{tr("返回", "Back")}</button>}
        <div className="kl-start-logo" aria-hidden="true"><img src={mallow} alt="" draggable={false} /></div>
        {content()}
        {busy && <p role="status">{busy}</p>}
        {error && <p role="alert">{error}</p>}
      </fieldset>
    </section>
  );
}
