import { formatSignalSourceKindLabel, formatSignalTargetKindLabel } from "./automation-view-model";
import { PackStartActions, type LaunchPack } from "./PackStartActions";
import { invoke } from "@tauri-apps/api/core";
import type { AgentProfile, ToolRegistryRecord, RuntimeProviderRecord, ScheduleSetupField } from "../../packages/agent/protocol.ts";
import { providerDisplayLabel } from "./runtime-provider-picker";
import { PluginUpgradeImpact } from "./PluginUpgradeImpact";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button, Modal } from "../../packages/ui/index.js";
import { KEYLINE_APP_VERSION } from "../../packages/agent/diagnostics-updater.ts";
import {
  MICRO_TOOL_ELEVATED_PERMISSIONS,
  MICRO_TOOL_PERMISSION_LABELS,
} from "../../packages/agent/micro-tool-host-api.ts";
import { KEYLINE_PLUGIN_ELEVATED_PERMISSIONS } from "../../packages/agent/plugins/types.ts";
import {
  extractMinAppVersion,
  formatMinAppVersionLabel,
  satisfiesVersionRequirement,
} from "../../packages/agent/version-compat.ts";
import type {
  InstallKpackResult,
  KpackAutomationDraftEntry,
  KpackConflictMode,
  KpackInstallPreview,
  KpackPartnerOverride,
} from "../../packages/agent/template-pack.ts";
import type { MarketplaceTemplateDetail } from "../../packages/agent/template-marketplace-client.ts";
import { copyTextToClipboard } from "../shared/clipboard-text";
import { useI18n } from "../shared/i18n";
import {
  continuationChoices, defaultContinuationChoice, installedDestination,
  type ContinuationDestination, type InstallContinuation,
} from "../shared/install-continuation";
import { getWeekdayLabels, SCHEDULE_CADENCE_LABELS } from "../shared/schedule-helpers";
import { resolvePluginVersionState } from "./plugin-version-state";
import { createdResources, type ResourceTarget } from "./marketplace-resources";
import "./marketplace.css";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

const ELEVATED_SET = new Set<string>(MICRO_TOOL_ELEVATED_PERMISSIONS);
const PLUGIN_ELEVATED_SET = new Set<string>(KEYLINE_PLUGIN_ELEVATED_PERMISSIONS);

const KIND_SPEC_LABELS: Record<string, { zh: string; en: string }> = {
  plugin: { zh: "能力插件 (.kplugin)", en: "Plugin (.kplugin)" },
  tool: { zh: "小工具 (.ktool)", en: "Micro-Tool (.ktool)" },
  partner: { zh: "AI 伙伴", en: "AI Partner" },
  playbook: { zh: "快捷指令", en: "Quick Action" },
  skill: { zh: "技能 (SKILL)", en: "Skill (SKILL)" },
  bundle: { zh: "场景套件", en: "Scenario Bundle" },
};

const KIND_SHORT_LABELS: Record<string, { zh: string; en: string }> = {
  plugin: { zh: "能力插件", en: "Plugin" },
  tool: { zh: "小工具", en: "Micro-Tool" },
  partner: { zh: "AI 伙伴", en: "AI Partner" },
  playbook: { zh: "快捷指令", en: "Quick Action" },
  skill: { zh: "技能", en: "Skill" },
  bundle: { zh: "场景套件", en: "Bundle" },
};

const KIND_FALLBACK_ICONS: Record<string, string> = {
  plugin: "🔌",
  tool: "🧰",
  partner: "🤖",
  playbook: "⚡",
  skill: "📘",
  bundle: "🧩",
};

const PLUGIN_PERMISSION_LABELS: Record<string, { zh: string; en: string }> = {
  "net:localhost": { zh: "本机网络", en: "Localhost network" },
  "net:all": { zh: "公网访问", en: "Internet access" },
  "fs:data": { zh: "插件独立数据目录", en: "Isolated plugin data directory" },
  "fs:project": { zh: "项目目录读写", en: "Project directory read/write" },
  "process:sidecar": { zh: "托管 Sidecar 进程", en: "Managed Sidecar process" },
  "process:exec": { zh: "执行本地命令", en: "Execute local commands" },
  "pty:spawn": { zh: "创建交互终端 PTY", en: "Spawn interactive PTY terminal" },
  "workspace:hooks": { zh: "Worktree 生命周期钩子", en: "Worktree lifecycle hooks" },
  "workspace:backend": { zh: "远程 / 容器执行后端", en: "Remote / container execution backend" },
  "ui:webview": { zh: "工作台 WebView 面板", en: "Workspace WebView panel" },
  storage: { zh: "持久化存储", en: "Persistent storage" },
  secrets: { zh: "密钥存储", en: "Secret storage" },
};

const MICRO_TOOL_PERMISSION_EN_LABELS: Record<string, string> = {
  storage: "Managed local persistent storage",
  secrets: "Secure keychain (isolated tool secrets)",
  "fs:read": "Read-only local files",
  "fs:write": "Write local files",
  "net:read": "Read-only network requests (GET/HEAD)",
  "net:write": "Write network requests (POST/PUT/DELETE)",
  "clipboard:write": "Write to clipboard",
  "env:read": "Read environment variables (sanitized)",
  "process:exec": "Execute allowlisted scripts / local commands",
  "keyline:tasks:read": "Read Keyline tasks, inbox, and activity",
  "keyline:tasks:write": "Update existing Keyline tasks (instructions, rename, status, project, ledger)",
  "keyline:projects:read": "Read Keyline projects, Wiki, documents, and artifacts",
  "keyline:projects:write": "Write Keyline project Wiki and versioned documents",
  "keyline:workspace:read": "Search and read Partners, tools, Skills, and memory",
  "keyline:memory:write": "Update and delete Keyline unified memory",
  "keyline:automations:read": "Read Keyline schedules and watchers",
  "keyline:automations:write": "Manage or trigger Keyline schedules and watchers",
  "keyline:bitable:read": "List Feishu accounts and read authorized Bitable records",
  "keyline:sources:read": "Read the selected report or the latest report in a chosen folder",
  "keyline:connectors:read": "Read authorized connections",
  "keyline:connectors:write": "Write external content via authorized connections (GitHub / Apple / channel messages)",
  "keyline:tools:call": "Invoke other Keyline Micro-Tools",
};

const OS_LABELS: Record<string, string> = {
  macos: "macOS",
  windows: "Windows",
  linux: "Linux",
};

function isImageDataUrl(value?: string | null): value is string {
  return Boolean(value && value.startsWith("data:image/"));
}

function renderFormattedDescription(raw: string): ReactNode {
  const lines = raw.split(/\r?\n/);
  const nodes: ReactNode[] = [];
  let bulletBuf: string[] = [];
  let keyIdx = 0;

  const flushBullets = () => {
    if (bulletBuf.length === 0) return;
    const items = bulletBuf;
    bulletBuf = [];
    nodes.push(
      <ul key={`ul-${keyIdx++}`} className="kl-pd-desc-list">
        {items.map((text, i) => (
          <li key={i}>{text}</li>
        ))}
      </ul>,
    );
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      flushBullets();
      continue;
    }
    const bulletMatch = line.match(/^(?:[•·*-]|\d+\.)\s+(.+)$/);
    if (bulletMatch) {
      bulletBuf.push(bulletMatch[1]!);
      continue;
    }
    flushBullets();
    if (line.length <= 28 && (line.endsWith("：") || line.endsWith(":"))) {
      nodes.push(
        <div key={`h-${keyIdx++}`} className="kl-pd-desc-subheading">
          {line.replace(/[：:]$/, "")}
        </div>,
      );
    } else {
      nodes.push(<p key={`p-${keyIdx++}`}>{line}</p>);
    }
  }
  flushBullets();
  return nodes;
}

export interface TemplateInspectTarget {
  continuation?: InstallContinuation;
  contextHandoffId?: string;
  slug?: string;
  spaceId?: string;
  spaceName?: string;
  preferOverwrite?: boolean;
  expectedTemplateId?: string;
  expectedPluginSlug?: string;
  archiveBase64?: string;
  filename?: string;
}

export interface TemplateRemixModalProps {
  target: TemplateInspectTarget | null;
  activeOrgId?: string | null;
  providers?: RuntimeProviderRecord[];
  cloudSignedIn: boolean;
  onClose: () => void;
  onReturnToDraft?: () => void;
  onOpenRelatedSlug?: (slug: string) => void;
  onInstalled?: (result: InstallKpackResult) => void;
  onContinue?: (request: InstallContinuation, destination: ContinuationDestination) => Promise<void>;
  installedTools?: ToolRegistryRecord[];
  installedPartners?: AgentProfile[];
  onStart?: LaunchPack;
  onManage?: (target: ResourceTarget) => void;
  onConfigureConnections?: () => void;
}

interface InspectRpcResponse {
  source: "cloud" | "file";
  detail?: MarketplaceTemplateDetail;
  preview: KpackInstallPreview;
  archiveBase64: string;
}

export function TemplateRemixModal({
  target,
  activeOrgId,
  providers = [],
  cloudSignedIn,
  onClose,
  onReturnToDraft,
  onOpenRelatedSlug,
  onInstalled,
  onContinue,
  installedTools,
  installedPartners,
  onStart,
  onManage,
  onConfigureConnections,
}: TemplateRemixModalProps) {
  const { tr, isEn } = useI18n();
  const [loading, setLoading] = useState(false);
  const [retry, setRetry] = useState(0);
  const [choiceKey, setChoiceKey] = useState("");
  const [pendingLaunch, setPendingLaunch] = useState<ContinuationDestination>();
  const inflight = useRef(false);
  const launching = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<InspectRpcResponse | null>(null);

  const [selectedPartners, setSelectedPartners] = useState<Set<string>>(() => new Set());
  const [selectedPlaybooks, setSelectedPlaybooks] = useState<Set<string>>(() => new Set());
  const [selectedTools, setSelectedTools] = useState<Set<string>>(() => new Set());
  const [selectedSkills, setSelectedSkills] = useState<Set<string>>(() => new Set());
  const [selectedAutomations, setSelectedAutomations] = useState<Set<string>>(() => new Set());
  const [selectedPlugins, setSelectedPlugins] = useState<Set<string>>(() => new Set());
  const [approvedPluginChanges, setApprovedPluginChanges] = useState(() => new Map<string, string>());
  const [partnerOverrides, setPartnerOverrides] = useState<Record<string, KpackPartnerOverride>>({});
  const [editingPartnerKey, setEditingPartnerKey] = useState<string | null>(null);
  const [conflictMode, setConflictMode] = useState<KpackConflictMode>("rename_copy");

  const [teamProvider, setTeamProvider] = useState("");
  const [installing, setInstalling] = useState(false);
  const previewSequence = useRef(0);
  const [installResult, setInstallResult] = useState<InstallKpackResult | null>(null);
  const [starred, setStarred] = useState(false);
  const [starCount, setStarCount] = useState(0);
  const [copiedShare, setCopiedShare] = useState(false);
  const [reporting, setReporting] = useState(false);
  const [reportDone, setReportDone] = useState(false);

  useEffect(() => {
    ++previewSequence.current;
    inflight.current = false;
    launching.current = false;
    setChoiceKey("");
    setPendingLaunch(undefined);
    setApprovedPluginChanges(new Map());
    setInstalling(false);
    setTeamProvider("");
    if (!target) {
      setData(null);
      setError(null);
      setInstallResult(null);
      return;
    }
    let cancelled = false;
    setData(null);
    setLoading(true);
    setError(null);
    setInstallResult(null);
    setEditingPartnerKey(null);
    setReportDone(false);

    const inspect = async () => {
      const kitId = target.continuation?.localKitId;
      const archive = kitId
        ? (await workspaceRpc<{ archiveBase64: string }>("official_kit_archive", { id: kitId })).archiveBase64
        : target.archiveBase64;
      // This request is deliberately limited to source identity or the package itself.
      return workspaceRpc<InspectRpcResponse>("marketplace_inspect_template", {
        ...(target.slug ? { slug: target.slug } : {}),
        ...(target.spaceId ? { spaceId: target.spaceId } : {}),
        ...(archive ? { archiveBase64: archive } : {}),
      });
    };
    void inspect()
      .then((res) => {
        if (cancelled) return;
        if (target.expectedTemplateId && res.detail?.id !== target.expectedTemplateId) {
          throw new Error(tr("模板来源已变更，请返回广场重新选择。", "The template source changed. Select it again in the marketplace."));
        }
        const contents = res.preview.manifest.contents;
        if (target.continuation) {
          const initial = defaultContinuationChoice(continuationChoices(target.continuation, res.preview), res.preview);
          if (initial) setChoiceKey(initial.kind + ":" + initial.key);
        }
        setSelectedPartners(new Set((contents.partners ?? []).map((p) => p.localKey)));
        setSelectedPlaybooks(new Set((contents.playbooks ?? []).map((pb) => pb.localKey)));
        setSelectedTools(new Set((contents.tools ?? []).filter(t => res.preview.toolPreviews[t.slug]).map(t => t.slug)));
        setSelectedSkills(new Set((contents.skills ?? []).map((s) => s.id)));
        setSelectedAutomations(new Set([...(contents.automations ?? []), ...(contents.events ?? [])].map((a) => a.localKey)));
        const pluginList = contents.plugins ?? [];
        const isStandalone = Boolean(
          (res.preview.isNativeKplugin || (res.detail?.kind || res.preview.manifest.kind) === "plugin")
          && pluginList.length === 1
          && (contents.partners?.length ?? 0) === 0
          && (contents.playbooks?.length ?? 0) === 0
          && (contents.tools?.length ?? 0) === 0
          && (contents.skills?.length ?? 0) === 0
          && !contents.events?.length && (contents.automations?.length ?? 0) === 0,
        );
        if (target.expectedPluginSlug) {
          const candidate = res.preview.pluginPreviews?.[target.expectedPluginSlug];
          if (!isStandalone || res.detail?.kind !== "plugin" || pluginList[0]?.slug !== target.expectedPluginSlug
            || candidate?.slug !== target.expectedPluginSlug
            || resolvePluginVersionState(candidate.version, candidate.existingVersion) !== "upgrade") {
            throw new Error(tr("更新包与当前插件不匹配，请返回插件页重新检查更新。", "This update no longer matches the installed plugin. Check for updates again in Plugins."));
          }
        }
        setData(res);
        setSelectedPlugins(
          new Set(
            pluginList
              .filter((pl) => {
                const pp = res.preview.pluginPreviews?.[pl.slug];
                if (!pp) return false;
                if (isStandalone) return true;
                const state = resolvePluginVersionState(pp?.version || pl.version, pp?.existingVersion);
                return state === "not_installed" || state === "upgrade";
              })
              .map((pl) => pl.slug),
          ),
        );
        setConflictMode(
          target.continuation ? "skip" : target.preferOverwrite || res.preview.isNativeKplugin || res.preview.manifest.kind === "plugin"
            ? "overwrite"
            : "rename_copy",
        );
        setPartnerOverrides({});
        setStarred(Boolean(res.detail?.starredByMe));
        setStarCount(res.detail?.starCount ?? 0);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [target, retry]);

  if (!target) return null;

  const manifest = data?.preview.manifest;
  const contents = manifest?.contents;

  const toggleInSet = (setter: React.Dispatch<React.SetStateAction<Set<string>>>, key: string) => {
    setter((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const totalChecked =
    selectedPartners.size
    + selectedPlaybooks.size
    + selectedTools.size
    + selectedSkills.size
    + selectedAutomations.size
    + selectedPlugins.size;

  const kind = data?.detail?.kind || manifest?.kind || "bundle";
  const pluginEntries = contents?.plugins ?? [];
  const primaryPluginEntry = pluginEntries[0];
  const primaryPluginPreview = primaryPluginEntry
    ? data?.preview.pluginPreviews?.[primaryPluginEntry.slug]
    : undefined;

  const isStandalonePlugin = Boolean(
    (data?.preview.isNativeKplugin || kind === "plugin")
    && pluginEntries.length === 1
    && (contents?.partners.length ?? 0) === 0
    && (contents?.playbooks.length ?? 0) === 0
    && (contents?.tools.length ?? 0) === 0
    && (contents?.skills.length ?? 0) === 0
    && !contents?.events?.length && (contents?.automations?.length ?? 0) === 0,
  );

  const displayTitle = data?.detail?.title || manifest?.title || tr("加载中…", "Loading…");
  const displaySummary = data?.detail?.summary || manifest?.summary || "";
  const displayDescription = data?.detail?.description || manifest?.description || "";
  const displayVersion = data?.detail?.version || manifest?.version || "1.0.0";
  const displayAuthor =
    data?.detail?.authorName
    || manifest?.author?.name
    || (isStandalonePlugin ? tr("本地 .kplugin", "Local .kplugin") : tr("本地 .kpack", "Local .kpack"));
  const displayIcon =
    (isImageDataUrl(data?.detail?.icon) ? data?.detail?.icon : undefined)
    || (isImageDataUrl(manifest?.icon) ? manifest?.icon : undefined)
    || primaryPluginPreview?.iconDataUrl
    || data?.detail?.icon
    || manifest?.icon
    || KIND_FALLBACK_ICONS[kind]
    || "🧩";
  const displayTags = (data?.detail?.tags?.length ? data.detail.tags : manifest?.tags) ?? [];

  const setPluginApproval = (slug: string, key?: string) => {
    setApprovedPluginChanges(previous => {
      const next = new Map(previous);
      if (key) next.set(slug, key);
      else next.delete(slug);
      return next;
    });
  };

  const changeConflictMode = (mode: KpackConflictMode) => {
    setConflictMode(mode);
    setApprovedPluginChanges(new Map());
  };

  const request = target.continuation;
  const cancel = request && onReturnToDraft ? onReturnToDraft : onClose;
  const cancelLabel = request?.origin === "context" ? tr("返回随境", "Back to Context")
    : request?.origin === "launcher" ? tr("返回闪派", "Back to Launcher") : tr("取消", "Cancel");
  const choices = request && data ? continuationChoices(request, data.preview) : [];
  const choice = choices.find(item => item.kind + ":" + item.key === choiceKey);
  const selected = choice && (choice.kind === "tool" ? selectedTools : selectedPartners).has(choice.key);
  const duplicate = choice && conflictMode === "skip" && (choice.kind === "tool"
    ? data?.preview.conflicts.tools : data?.preview.conflicts.partners)?.includes(choice.key);
  const existingTool = duplicate && choice?.kind === "tool"
    ? installedTools?.find(t => t.slug === choice.key && t.enabled && t.hasCustomView && (!t.uiKind || t.uiKind === "a2ui"))
    : undefined;
  const existingPartner = duplicate && choice?.kind === "partner"
    ? installedPartners?.find(p => !p.archived && p.slug === choice.key && (!p.orgId || p.orgId === activeOrgId))
    : undefined;
  const reuse: ContinuationDestination | undefined = existingTool
    ? { kind: "tool", id: existingTool.id, slug: existingTool.slug, version: existingTool.version, permissions: existingTool.permissions }
    : existingPartner ? { kind: "partner", id: existingPartner.id, slug: existingPartner.slug } : undefined;
  const wrongWorkspace = request && request.returnOrgId !== activeOrgId;
  const problem = !request ? "" : wrongWorkspace
    ? tr("请切回原工作区后重试。", "Switch back to the original workspace to retry.")
    : !choices.length ? tr("此安装包没有可接收本次内容的工具或伙伴。", "This package has no compatible tool or Partner.")
    : !choice ? tr("请选择要使用的工具或伙伴。", "Choose a tool or Partner.")
    : !selected ? tr("请在下方重新勾选所选入口，或换一个工具或伙伴。", "Select this item below or choose another tool or Partner.")
    : duplicate && !reuse ? tr("本地同名资源不可用，请检查是否已停用或选择另存副本。", "Review the local item or choose Keep both.")
    : choice.error;
  const launch = async (destination: ContinuationDestination) => {
    if (!request || !onContinue || wrongWorkspace || launching.current) return;
    launching.current = true;
    const sequence = previewSequence.current;
    setInstalling(true);
    setError(null);
    try {
      await onContinue(request, destination);
      if (sequence === previewSequence.current) onClose();
    } catch (err) {
      if (sequence === previewSequence.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (sequence === previewSequence.current) {
        launching.current = false;
        setInstalling(false);
      }
    }
  };

  const handleInstall = async () => {
    if (!data || primaryCtaDisabled || canManagePlugin || inflight.current) return;
    if (request && reuse) {
      await launch(reuse);
      return;
    }
    inflight.current = true;
    const sequence = previewSequence.current;
    setInstalling(true);
    setError(null);
    try {
      const resolvedSpaceId = target.spaceId || data.detail?.spaceId;
      const res = await workspaceRpc<InstallKpackResult>("marketplace_install_remix", {
        archiveBase64: data.archiveBase64,
        source: data.source,
        slug: data.detail?.slug || manifest?.slug,
        ...(resolvedSpaceId ? { spaceId: resolvedSpaceId, teamProvider, locale: isEn ? "en-US" : "zh-CN" } : {}),
        ...(target.spaceName ? { spaceName: target.spaceName } : {}),
        ...(data.detail?.id ? { templateId: data.detail.id } : {}),
        ...(data.detail?.packSha256 ? { packSha256: data.detail.packSha256 } : {}),
        authorName: data.detail?.authorName || manifest?.author?.name,
        ...(activeOrgId ? { orgId: activeOrgId } : {}),
        conflictMode,
        selectedPartnerKeys: [...selectedPartners],
        selectedPlaybookKeys: [...selectedPlaybooks],
        selectedToolSlugs: [...selectedTools],
        selectedSkillIds: [...selectedSkills],
        selectedAutomationKeys: [...selectedAutomations],
        selectedPluginSlugs: [...selectedPlugins],
        ...(approvedPluginChanges.size ? {
          approvedPluginChanges: Object.fromEntries(approvedPluginChanges),
          reviewedArchiveSha256: data.preview.sha256,
        } : {}),
        partnerOverrides,
      });
      // Deep links can replace the preview while the host finishes installing.
      // Refresh the workspace for a completed acquisition, but never replace another preview.
      const acquiredAny = createdResources(res).length > 0;
      if (acquiredAny) onInstalled?.(res);
      if (sequence !== previewSequence.current) return;
      if (!acquiredAny) {
        setError([...res.skipped, ...res.warnings].join(" · ") || tr("未获取任何资源。", "No resources were acquired."));
        return;
      }
      setInstallResult(res);
      if (request && choice) {
        const destination = installedDestination(choice, data.preview, res);
        // A retry after a launch failure must never install another copy.
        setPendingLaunch(destination);
        await launch(destination);
      }
    } catch (err) {
      if (sequence === previewSequence.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (sequence === previewSequence.current) {
        inflight.current = false;
        setInstalling(false);
        setApprovedPluginChanges(new Map());
      }
    }
  };

  const handleStar = async () => {
    if (!data?.detail?.slug || data.source !== "cloud" || !cloudSignedIn) return;
    const resolvedSpaceId = target.spaceId || data.detail.spaceId;
    try {
      const res = await workspaceRpc<{ starred: boolean; starCount: number }>("marketplace_toggle_star", {
        slug: data.detail.slug,
        ...(resolvedSpaceId ? { spaceId: resolvedSpaceId } : {}),
      });
      setStarred(res.starred);
      setStarCount(res.starCount);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleReport = async () => {
    if (!data?.detail?.slug || data.source !== "cloud" || !cloudSignedIn || reporting) return;
    setReporting(true);
    try {
      await workspaceRpc("marketplace_report", {
        slug: data.detail.slug,
        reason: "safety_or_quality",
        detail: tr("用户通过桌面端模板预览页发起举报复核", "Reported for review via desktop template preview"),
      });
      setReportDone(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setReporting(false);
    }
  };

  // Deduplicated permissions across plugins & tools
  const combinedPermissions: Array<{ id: string; label: string; elevated: boolean }> = [];
  const seenPermIds = new Set<string>();
  for (const perm of manifest?.securitySummary.pluginPermissions ?? primaryPluginPreview?.permissions ?? []) {
    if (seenPermIds.has(perm)) continue;
    seenPermIds.add(perm);
    const permEntry = PLUGIN_PERMISSION_LABELS[perm];
    combinedPermissions.push({
      id: perm,
      label: permEntry ? tr(permEntry.zh, permEntry.en) : perm,
      elevated: PLUGIN_ELEVATED_SET.has(perm),
    });
  }
  const declaredToolPermissions = request && data
    ? existingTool?.permissions ?? [...selectedTools].flatMap(slug => data.preview.toolPreviews[slug]?.permissions ?? [])
    : manifest?.securitySummary.elevatedToolPermissions ?? [];
  for (const perm of declaredToolPermissions) {
    if (seenPermIds.has(perm)) continue;
    seenPermIds.add(perm);
    const zhLabel = MICRO_TOOL_PERMISSION_LABELS[perm] || perm;
    const enLabel = MICRO_TOOL_PERMISSION_EN_LABELS[perm] || zhLabel;
    combinedPermissions.push({
      id: perm,
      label: tr(zhLabel, enLabel),
      elevated: ELEVATED_SET.has(perm),
    });
  }

  const listSep = isEn ? ", " : "、";
  const setupLabels: Record<ScheduleSetupField, string> = {
    agent: tr("执行伙伴", "Partner"), project: tr("项目", "Project"), input: tr("工具输入", "Tool input"),
    shortcut: tr("指令或变量", "Quick Action or variables"), tool: tr("小工具", "Micro-Tool"),
    notification: tr("通知对象", "Notification destination"), time: tr("时间", "Time"),
  };
  const conflicts = data?.preview.conflicts;
  const scheduleConflicts = conflicts?.automations.filter(id => selectedAutomations.has(id)) ?? [];
  const pluginConflicts = conflicts?.plugins?.filter(id => selectedPlugins.has(id)) ?? [];
  const duplicateCount = scheduleConflicts.length
    + (conflicts?.tools.filter(id => selectedTools.has(id)).length ?? 0)
    + (conflicts?.partners.filter(id => selectedPartners.has(id)).length ?? 0)
    + (conflicts?.playbooks.filter(id => selectedPlaybooks.has(id)).length ?? 0)
    + (conflicts?.skills.filter(id => selectedSkills.has(id)).length ?? 0)
    + pluginConflicts.length;
  const installingSchedules = (contents?.automations ?? []).filter(a => selectedAutomations.has(a.localKey)
    && !(conflictMode === "skip" && scheduleConflicts.includes(a.localKey)));
  const installingEvents = (contents?.events ?? []).filter(a => selectedAutomations.has(a.localKey)
    && !(conflictMode === "skip" && scheduleConflicts.includes(a.localKey)));
  const neededTools = (contents?.tools ?? []).filter(t => !selectedTools.has(t.slug)
    && (installingSchedules.some(a => a.toolSlug === t.slug)
      || installingEvents.some(a => a.sourceToolSlug === t.slug || a.targetToolSlug === t.slug)) && data?.preview.toolPreviews[t.slug]);
  const neededPartners = (contents?.partners ?? []).filter(p => !selectedPartners.has(p.localKey)
    && [...installingSchedules, ...installingEvents].some(a => a.preferredPartnerKey === p.localKey));
  const neededShortcuts = (contents?.playbooks ?? []).filter(p => !selectedPlaybooks.has(p.localKey)
    && installingSchedules.some(a => a.playbookKey === p.localKey));
  const missingDependencies = [
    ...neededTools.map(t => t.title), ...neededPartners.map(p => p.name), ...neededShortcuts.map(p => p.title),
  ];
  const restoreDependencies = () => {
    setSelectedTools(prev => new Set([...prev, ...neededTools.map(t => t.slug)]));
    setSelectedPartners(prev => new Set([...prev, ...neededPartners.map(p => p.localKey)]));
    setSelectedPlaybooks(prev => new Set([...prev, ...neededShortcuts.map(p => p.localKey)]));
  };
  const describeAutomation = (draft: KpackAutomationDraftEntry) => {
    const pending = new Set(Array.isArray(draft.setupRequired) ? draft.setupRequired : []);
    if (draft.preferredPartnerKey && !selectedPartners.has(draft.preferredPartnerKey)) pending.add("agent");
    if (draft.playbookKey && !selectedPlaybooks.has(draft.playbookKey)) pending.add("shortcut");
    if (draft.toolSlug && contents?.tools?.some(t => t.slug === draft.toolSlug) && !selectedTools.has(draft.toolSlug)) {
      pending.add("tool");
    }
    const localTime = typeof draft.localTime === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(draft.localTime)
      ? draft.localTime : undefined;
    if (!localTime || draft.cadence === "once") pending.add("time");
    const toolOnly = draft.toolSlug && !draft.text?.trim() && (draft.useSavedPrompt || !draft.playbookKey);
    const timing = [
      SCHEDULE_CADENCE_LABELS[draft.cadence],
      draft.cadence === "weekly" && draft.weekday !== undefined && getWeekdayLabels()[draft.weekday],
      localTime && (draft.cadence === "hourly"
        ? tr("第 {minute} 分钟", "at minute {minute}", { minute: localTime.slice(-2) })
        : localTime),
    ].filter(Boolean).join(" ");
    return [
      timing,
      toolOnly && tr("仅运行小工具", "Run the tool only"),
      !toolOnly && draft.toolGateMode === "on_change" && tr("工具结果变化时才请伙伴处理", "Ask the Partner only when tool output changes"),
      !toolOnly && draft.toolGateMode === "on_non_empty" && tr("工具有结果才请伙伴处理", "Ask the Partner only when the tool returns data"),
      draft.onlyNotifyOnChange && tr("结果有变化时提醒", "Notify on result changes"),
      pending.size > 0 && tr("安装后需配置{items}", "Set up {items} after installation", {
        items: [...pending].map(key => setupLabels[key]).join(listSep),
      }),
    ].filter(Boolean).join(" · ");
  };
  const kindShortEntry = KIND_SHORT_LABELS[kind];
  const kindShortLabel = kindShortEntry ? tr(kindShortEntry.zh, kindShortEntry.en) : tr("套件", "Bundle");
  const kindSpecEntry = KIND_SPEC_LABELS[kind];
  const kindSpecLabel = kindSpecEntry ? tr(kindSpecEntry.zh, kindSpecEntry.en) : tr("场景套件", "Scenario Bundle");

  const riskNotice = primaryPluginPreview?.riskNotice || primaryPluginEntry?.riskNotice;
  const sidecarCommand = primaryPluginPreview?.sidecarCommand || primaryPluginEntry?.sidecarCommand;
  const sidecarInstallPkg = primaryPluginPreview?.sidecarInstallPackage || primaryPluginEntry?.sidecarInstallPackage;
  const pluginContribs = primaryPluginEntry?.contributesSummary ?? [];
  const pluginOsList = primaryPluginPreview?.os ?? primaryPluginEntry?.os;
  const requiredMinAppVersion = extractMinAppVersion({
    minAppVersion:
      data?.detail?.minAppVersion
      ?? manifest?.minAppVersion
      ?? primaryPluginPreview?.minAppVersion
      ?? primaryPluginEntry?.minAppVersion,
    enginesKeyline:
      manifest?.engines?.keyline
      ?? primaryPluginPreview?.enginesKeyline,
  }) ?? (kind === "plugin" ? (data?.detail?.compatibility?.connectorProvider ? "0.4.3" : "0.4.0") : undefined);
  const isAppVersionIncompatible = Boolean(
    requiredMinAppVersion && !satisfiesVersionRequirement(KEYLINE_APP_VERSION, requiredMinAppVersion),
  );
  const hasScripts = Boolean(
    manifest?.securitySummary.hasMicroToolScripts || manifest?.securitySummary.hasSkillScripts,
  );
  const acquired = installResult ? createdResources(installResult) : [];
  const manage = (item: ResourceTarget) => {
    onClose();
    onManage?.(item);
  };
  const createdCount = acquired.length;
  const setupSchedules = installResult?.created.automations ?? [];
  const resultWarnings = installResult?.warnings.filter(warning =>
    !setupSchedules.some(s => s.setupRequired?.length && warning.startsWith(`自动化「${s.title}」需在本机配置`))) ?? [];

  const primaryPluginVersionState = isStandalonePlugin
    ? resolvePluginVersionState(
        primaryPluginPreview?.version || displayVersion,
        primaryPluginPreview?.existingVersion,
      )
    : "not_installed";
  const isCloudStandalonePlugin = isStandalonePlugin && data?.source === "cloud";
  const isPrimaryCtaMuted = Boolean(
    !installing
    && isCloudStandalonePlugin
    && (primaryPluginVersionState === "up_to_date" || primaryPluginVersionState === "local_newer"),
  );
  const installCount = conflictMode === "skip" ? Math.max(0, totalChecked - duplicateCount) : totalChecked;
  const canManagePlugin = isPrimaryCtaMuted && onManage && primaryPluginEntry;
  const pluginReviews = isPrimaryCtaMuted ? [] : Object.values(data?.preview.pluginPreviews ?? {}).filter(p =>
    selectedPlugins.has(p.slug) && !(conflictMode === "skip" && p.isUpgrade)
    && (p.upgradeImpact || p.addedPermissions?.length || p.changeKey));
  const needsApproval = pluginReviews.some(p =>
    (p.addedPermissions?.length || p.changeKey) && (!p.changeKey || approvedPluginChanges.get(p.slug) !== p.changeKey));
  const primaryCtaDisabled = installing || isAppVersionIncompatible || Boolean(problem) || Boolean(request && !onContinue)
    || (!reuse && (needsApproval || installCount === 0 || (isPrimaryCtaMuted && !canManagePlugin)));

  const primaryCtaLabel = installing
    ? (reuse ? tr("打开中…", "Opening…") : tr("安装中…", "Installing…"))
    : isAppVersionIncompatible ? tr("需升级 Keyline", "Upgrade Keyline")
    : request && reuse ? tr("使用本机已有版本", "Use installed version")
    : !totalChecked ? tr("请勾选内容", "Select items")
    : !installCount ? tr("无需安装", "Nothing to install")
    : needsApproval ? tr("请先确认新增权限", "Review new permissions")
    : request ? tr("确认安装并继续", "Install and continue")
    : isStandalonePlugin
      ? primaryPluginVersionState === "upgrade"
        ? tr("更新到 v{version}", "Update to v{version}", { version: displayVersion })
        : primaryPluginVersionState === "up_to_date"
          ? (isCloudStandalonePlugin
            ? tr("已是最新", "Up to Date")
            : tr("覆盖重装 v{version}", "Reinstall v{version}", { version: displayVersion }))
          : primaryPluginVersionState === "local_newer"
            ? (isCloudStandalonePlugin
              ? tr("本地版本更新", "Newer Installed")
              : tr("降级安装 v{version}", "Downgrade to v{version}", { version: displayVersion }))
            : tr("安装并启用", "Install & Enable")
      : tr("安装所选 {count} 项", "Install selected ({count})", { count: installCount });

  const primaryCtaTitle = isAppVersionIncompatible && requiredMinAppVersion
    ? tr(
        "需要 Keyline ≥ {required}（当前 {current}）",
        "Requires Keyline ≥ {required} (current {current})",
        { required: requiredMinAppVersion, current: KEYLINE_APP_VERSION },
      )
    : isCloudStandalonePlugin && primaryPluginVersionState === "local_newer"
    ? tr(
        "本地已安装 v{local}，高于市场版本 v{market}",
        "Installed local v{local} is newer than Marketplace v{market}",
        { local: primaryPluginPreview?.existingVersion ?? "", market: displayVersion },
      )
    : isCloudStandalonePlugin && primaryPluginVersionState === "up_to_date"
      ? tr("本地已是最新版本 v{version}", "Already on the latest version v{version}", { version: displayVersion })
      : undefined;

  const showAssetsSection = !isStandalonePlugin && Boolean(
    (contents?.plugins?.length ?? 0) > 0
    || (contents?.partners?.length ?? 0) > 0
    || (contents?.playbooks?.length ?? 0) > 0
    || (contents?.tools?.length ?? 0) > 0
    || (contents?.skills?.length ?? 0) > 0
    || (contents?.events?.length ?? 0) > 0 || (contents?.automations?.length ?? 0) > 0,
  );

  return (
    <Modal
      open={Boolean(target)}
      className="kl-market-detail-modal"
      title={displayTitle}
      onCancel={() => {
        if (!installing) cancel();
      }}
    >
      <div className="kl-pd-shell">
        {loading && (
          <div className="kl-pd-loading">{tr("正在读取并校验内容…", "Reading and verifying package…")}
            {request && <Button variant="text" onClick={cancel}>{cancelLabel}</Button>}
          </div>
        )}

        {!loading && error && !data && (
          <div className="kl-pd-installed-panel">
            <div className="kl-market-banner" data-tone="warn">
              <span>{error}</span>
            </div>
            <div className="kl-pd-installed-actions">
              <Button variant="glass" onClick={cancel}>{request ? cancelLabel : tr("关闭", "Close")}</Button>
              <Button onClick={() => setRetry(value => value + 1)}>{tr("重试", "Retry")}</Button>
            </div>
          </div>
        )}

        {!loading && data && manifest && (
          <>
            {/* Unified App-Store-grade Hero Header */}
            <header className="kl-pd-hero">
              <button
                type="button"
                className="kl-pd-close-btn"
                aria-label={tr("关闭详情", "Close details")}
                disabled={installing}
                onClick={cancel}
              >
                <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
                  <path d="M3 3l8 8M11 3l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                </svg>
              </button>

              <div
                className="kl-pd-icon"
                data-has-image={isImageDataUrl(displayIcon) ? "true" : "false"}
                aria-hidden="true"
              >
                {isImageDataUrl(displayIcon) ? (
                  <img src={displayIcon} alt="" />
                ) : (
                  displayIcon
                )}
              </div>

              <div className="kl-pd-hero-main">
                <div className="kl-pd-title-row">
                  <h2 className="kl-pd-title">{displayTitle}</h2>
                  {(data.detail?.official || request?.localKitId) && (
                    <span className="kl-market-badge" data-tone="official">{tr("官方精选", "Official")}</span>
                  )}
                  {installResult && createdCount > 0 ? (
                    <span className="kl-market-badge" data-tone="official">{tr("已安装", "Installed")}</span>
                  ) : isStandalonePlugin && primaryPluginVersionState === "upgrade" ? (
                    <span className="kl-market-badge" data-tone="warn">
                      {tr("已装 v{version}", "Installed v{version}", { version: primaryPluginPreview?.existingVersion })}
                    </span>
                  ) : isStandalonePlugin && primaryPluginVersionState === "up_to_date" ? (
                    <span className="kl-market-badge" data-tone="official">
                      {tr("已是最新", "Up to Date")}
                    </span>
                  ) : isStandalonePlugin && primaryPluginVersionState === "local_newer" ? (
                    <span className="kl-market-badge">
                      {tr("本地 v{version}", "Local v{version}", { version: primaryPluginPreview?.existingVersion })}
                    </span>
                  ) : null}
                </div>

                <div className="kl-pd-subtitle-meta">
                  <span>{kindShortLabel}</span>
                  <span className="kl-pd-dot">·</span>
                  <span>v{displayVersion}</span>
                  <span className="kl-pd-dot">·</span>
                  <span>{displayAuthor}</span>
                  {data.detail && (
                    <>
                      <span className="kl-pd-dot">·</span>
                      <span>
                        {tr("{count} 安装", data.detail.installCount === 1 ? "1 install" : "{count} installs", {
                          count: data.detail.installCount,
                        })}
                      </span>
                    </>
                  )}
                </div>

                {!installResult && (target.spaceId || data.detail?.spaceId) && selectedPartners.size > 0 && (
                  <label className="kl-pack-field">
                    {tr("选择自己的 AI，运行时使用个人额度", "Choose your AI. Runs use your own allowance.")}
                    <select className="kl-pack-input" value={teamProvider} disabled={installing}
                      onChange={e => setTeamProvider(e.target.value)}>
                      <option value="">{tr("安装后再配置", "Set up after installation")}</option>
                      {providers.filter(p => p.available).map(p =>
                        <option key={p.id} value={p.id}>{providerDisplayLabel(p)}</option>)}
                    </select>
                  </label>
                )}
                {displaySummary && (
                  <p className="kl-pd-tagline">{displaySummary}</p>
                )}
              </div>

              {!installResult && (
                <div className="kl-pd-hero-actions">
                  <button
                    type="button"
                    className="kl-pd-primary-btn"
                    data-tone={isPrimaryCtaMuted && !canManagePlugin ? "muted" : undefined}
                    title={primaryCtaTitle}
                    disabled={primaryCtaDisabled}
                    onClick={() => !request && canManagePlugin
                      ? manage({ kind: "plugin", id: canManagePlugin.slug })
                      : void handleInstall()}
                  >
                    {!request && canManagePlugin ? tr("管理插件", "Manage plugin") : primaryCtaLabel}
                  </button>
                  {request ? (
                    <button type="button" disabled={installing} className="kl-pd-ghost-btn" onClick={cancel}>
                      {cancelLabel}
                    </button>
                  ) : <div className="kl-pd-hero-sub-actions">
                    {data.source === "cloud" && (
                      <button
                        type="button"
                        className="kl-pd-ghost-btn"
                        data-active={starred ? "true" : "false"}
                        disabled={!cloudSignedIn}
                        title={cloudSignedIn ? tr("点赞", "Star") : tr("登录后可点赞", "Sign in to star")}
                        onClick={() => void handleStar()}
                      >
                        {starred ? "★" : "☆"} {starCount}
                      </button>
                    )}
                    {data.source === "cloud" && data.detail?.shareUrl && (
                      <button
                        type="button"
                        className="kl-pd-ghost-btn"
                        onClick={async () => {
                          await copyTextToClipboard(data.detail!.shareUrl!);
                          setCopiedShare(true);
                          window.setTimeout(() => setCopiedShare(false), 1800);
                        }}
                      >
                        {copiedShare ? tr("已复制", "Copied") : tr("分享", "Share")}
                      </button>
                    )}
                    {data.source === "cloud" && cloudSignedIn && !data.detail?.official && !data.detail?.isMine && (
                      <button
                        type="button"
                        className="kl-pd-ghost-btn"
                        disabled={reporting || reportDone}
                        onClick={() => void handleReport()}
                      >
                        {reportDone ? tr("已举报", "Reported") : tr("举报", "Report")}
                      </button>
                    )}
                  </div>}
                </div>
              )}
            </header>

            {request && !installResult && (
              <div className="kl-pack-dependencies kl-pd-missing">
                <div>
                  <strong>{reuse
                    ? tr("使用「{name}」，跳过本次安装", "Use {name} and skip this installation", { name: existingTool?.title || existingPartner?.name })
                    : !request.materials.length ? tr("带入本次问题", "Continue with your question")
                    : !request.question ? tr("带入 {n} 份材料", "Continue with {n} items", { n: request.materials.length })
                    : tr("带入本次问题和 {n} 份材料", "Continue with your question and {n} items", { n: request.materials.length })}</strong>
                  <div>{[request.question, ...request.materials.map(m => m.name)].filter(Boolean).join(" · ")}</div>
                  {problem ? <div role="alert">{problem}</div>
                    : <div>{choice?.kind === "partner"
                      ? tr("只加入伙伴草稿，确认后发送。", "The Partner will receive a draft for your review.")
                      : tr("本次只带入以上内容。持续读取需另选数据来源。", "Only these items will be passed in. Ongoing access needs a separate source.")}</div>}
                  {!reuse && selectedAutomations.size > 0 && (
                    <div>{tr("自动化安装后保持暂停。", "Automations stay paused after installation.")}</div>
                  )}
                </div>
                {choices.length > 0 && <select
                  aria-label={tr("继续使用", "Continue with")} className="kl-market-select"
                  value={choiceKey} disabled={installing}
                  onChange={e => { setChoiceKey(e.target.value); setError(null); }}
                >
                  {!choice && <option value="" disabled>{tr("选择入口", "Choose an item")}</option>}
                  {choices.map(item => <option key={item.kind + ":" + item.key} value={item.kind + ":" + item.key}>
                    {item.kind === "tool" ? tr("工具", "Tool") : tr("伙伴", "Partner")} · {item.kind === "partner"
                      ? partnerOverrides[item.key]?.name || item.name : item.name}
                  </option>)}
                </select>}
              </div>
            )}

            {!installResult && missingDependencies.length > 0 && (
              <div className="kl-pack-dependencies kl-pd-missing" role="status">
                <div>
                  <strong>{tr("自动化需要的{names}未勾选", "Missing automation items: {names}", {
                    names: missingDependencies.map(name => isEn ? name : `「${name}」`).join(listSep),
                  })}</strong>
                  <div>{tr("也可先安装，之后在自动化中重新指定。", "You can also install now and choose replacements later.")}</div>
                </div>
                <Button size="small" variant="glass" disabled={installing} onClick={restoreDependencies}>
                  {tr("重新勾选", "Select missing items")}
                </Button>
              </div>
            )}

            {error && (
              <div style={{ padding: "12px 24px 0" }}>
                <div className="kl-market-banner" data-tone="warn">
                  <span>{error}</span>
                </div>
              </div>
            )}

            {/* Installed Confirmation View */}
            {installResult && request && installing ? (
              <div className="kl-pd-loading" role="status">{tr("安装完成，正在带入本次内容…", "Installed. Opening your request…")}</div>
            ) : installResult ? (
              <div className="kl-pd-installed-panel">
                <div className="kl-pd-installed-card" role="status">
                  <strong>
                    {!createdCount ? tr("没有安装新内容", "No new items installed")
                      : isStandalonePlugin
                      ? tr("能力插件已安装并启用", "Plugin Installed & Enabled")
                      : tr("已安装 {count} 项", createdCount === 1 ? "Installed 1 item" : "Installed {count} items", { count: createdCount })}
                  </strong>
                  <div style={{ fontSize: 12.5, color: "var(--keyline-text-secondary)", lineHeight: 1.55 }}>
                    {!createdCount ? null : isStandalonePlugin
                      ? tr(
                          "可在「设置 → 插件」管理权限、依赖与更新。",
                          "Manage permissions, dependencies, and updates in Settings → Plugins.",
                        )
                      : installResult.created.automations.length
                        ? tr(
                            "自动化已暂停。请检查本机配置，再按需开启。",
                            "Imported automations are paused. Review their settings on this device before enabling them.",
                          )
                        : tr("可以直接前往对应页面管理，来源和版本保存在广场的「获取记录」中。", "Manage each resource in its own view. History shows the source and version.")}
                  </div>
                  <ul className="kl-pack-sanitize-list" style={{ marginTop: 4 }}>
                    {acquired.filter(item => item.kind !== "automation").map(item => (
                      <li key={item.kind + ":" + item.id} className="kl-market-acquired-item">
                        <span>{tr(KIND_SHORT_LABELS[item.kind].zh, KIND_SHORT_LABELS[item.kind].en)} · {item.name}</span>
                        {onManage && (acquired.length > 1 || (installResult.start && item.kind !== "plugin")) && (
                          <Button variant="text" size="small"
                            aria-label={tr("管理「{name}」", "Manage {name}", { name: item.name })}
                            onClick={() => manage(item)}>
                            {tr("管理", "Manage")}
                          </Button>
                        )}
                      </li>
                    ))}
                    {installResult.skipped.map((msg, i) => (
                      <li key={`skip-${i}`}>{msg}</li>
                    ))}
                    {resultWarnings.map((msg, i) => (
                      <li key={`warn-${i}`}>{msg}</li>
                    ))}
                  </ul>
                  {setupSchedules.map(a => (
                    <div className="kl-pd-schedule-setup" key={a.id}>
                      <div>
                        <strong>{a.title}</strong>
                        <div className="kl-pack-check-sub">{a.event
                          ? tr("已暂停，请配置本机事件来源和处理方式。", "Paused. Bind a local source and review the action.")
                          : a.setupRequired?.length
                          ? tr("待确认{items}", "Review {items}", { items: a.setupRequired.map(key => setupLabels[key]).join(listSep) })
                          : tr("配置已齐，可在自动化中手动开启。", "Ready to enable in Automations.")}</div>
                      </div>
                      {onManage && (
                        <button type="button" className="kl-pd-primary-btn"
                          aria-label={tr("配置「{title}」", "Configure {title}", { title: a.title })}
                          onClick={() => manage({ kind: "automation", id: a.id })}
                        >
                          {a.event || a.setupRequired?.length ? tr("去配置", "Set up") : tr("查看设置", "Review settings")}
                        </button>
                      )}
                    </div>
                  ))}
                </div>

                <div className="kl-pd-installed-actions">
                  <Button variant="text" onClick={cancel}>
                    {request ? cancelLabel : tr("完成", "Done")}
                  </Button>
                  {installResult.created.plugins?.some(p => p.hasConnectors) && onConfigureConnections && (
                    <Button variant="glass" onClick={() => { onClose(); onConfigureConnections(); }}>
                      {tr("配置外部连接", "Configure connections")}
                    </Button>
                  )}
                  {request ? pendingLaunch && (
                    <Button disabled={wrongWorkspace || installing} onClick={() => void launch(pendingLaunch)}>
                      {tr("重试打开", "Retry opening")}
                    </Button>
                  ) : <PackStartActions start={installResult.start?.kind === "automation" ? undefined : installResult.start} resources={acquired}
                    onStart={onStart && ((item, example) => { onClose(); onStart(item, example); })} />}
                  {!installResult.start && onManage && acquired.length === 1 && !setupSchedules.length && (
                    <button type="button" className="kl-pd-primary-btn" onClick={() => manage(acquired[0])}>
                      {tr("去管理", "Manage")}
                    </button>
                  )}
                </div>
              </div>
            ) : (
              /* Unified Two-Column Product Body */
              <div className="kl-pd-body" inert={installing || undefined}>
                <div className="kl-pd-main">
                  {pluginReviews.map(p => (
                    <div className="kl-pd-risk" key={p.slug}>
                      {!!p.addedPermissions?.length && (
                        <>
                          <div className="kl-pd-risk-title">
                            {tr("「{name}」升级后将新增以下权限", "New permissions for {name}", { name: p.name })}
                          </div>
                          <ul className="kl-pd-desc-list">
                            {p.addedPermissions.map(permission => {
                              const label = PLUGIN_PERMISSION_LABELS[permission];
                              return <li key={permission}>{label && tr(label.zh, label.en)} <code>{permission}</code></li>;
                            })}
                          </ul>
                        </>
                      )}
                      <PluginUpgradeImpact preview={p} />
                      {p.changeKey && p.addedPermissions?.length ? (
                        <label className="kl-pd-asset-row-main">
                          <input type="checkbox" disabled={installing}
                            checked={approvedPluginChanges.get(p.slug) === p.changeKey}
                            onChange={event => setPluginApproval(p.slug, event.target.checked ? p.changeKey : undefined)}
                          />
                          {tr("允许「{name}」本次升级使用以上新增权限", "Allow these new permissions for this update to {name}", { name: p.name })}
                        </label>
                      ) : (p.changeKey || p.addedPermissions?.length) ? (
                        <div role="alert">{tr("权限清单不完整，请重新打开预览。", "Permission details are incomplete. Reopen the preview.")}</div>
                      ) : null}
                    </div>
                  ))}
                  {/* Editorial Overview */}
                  {request ? null : displayDescription ? (
                    <section>
                      <h3 className="kl-pd-block-heading">{tr("介绍", "Overview")}</h3>
                      <div className="kl-pd-desc">
                        {renderFormattedDescription(displayDescription)}
                      </div>
                    </section>
                  ) : !showAssetsSection ? (
                    <section>
                      <h3 className="kl-pd-block-heading">{tr("介绍", "Overview")}</h3>
                      <div className="kl-pd-desc">
                        <p>{displaySummary || tr("暂无详细说明。", "No detailed description available.")}</p>
                      </div>
                    </section>
                  ) : null}

                  {isAppVersionIncompatible && requiredMinAppVersion && (
                    <div className="kl-pd-risk" role="alert">
                      <div className="kl-pd-risk-title">{tr("当前 Keyline 版本过低", "Keyline Update Required")}</div>
                      <div>
                        {tr(
                          "该内容要求 {required}，当前客户端版本为 {current}。请先升级 Keyline 后再安装。",
                          "Requires {required}, while this client is {current}. Please update Keyline before installing.",
                          {
                            required: formatMinAppVersionLabel(requiredMinAppVersion),
                            current: KEYLINE_APP_VERSION,
                          },
                        )}
                      </div>
                    </div>
                  )}

                  {/* Single Clean Risk Notice Callout (never duplicated) */}
                  {riskNotice && (
                    <div className="kl-pd-risk">
                      <div className="kl-pd-risk-title">{tr("使用与风控提示", "Usage & Risk Notice")}</div>
                      <div>{riskNotice}</div>
                    </div>
                  )}

                  {/* Warnings from package preflight */}
                  {data.preview.warnings.length > 0 && (
                    <div className="kl-pd-risk">
                      <div className="kl-pd-risk-title">{tr("校验提示", "Verification Warnings")}</div>
                      <ul className="kl-pd-desc-list" style={{ marginTop: 4 }}>
                        {data.preview.warnings.map((w, i) => (
                          <li key={`pw-${i}`}>{w}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {/* Included Assets & Inline Remix (for bundles, partners, tools, skills, playbooks) */}
                  {showAssetsSection && (
                    <section className="kl-pd-asset-group">
                      <div className="kl-pd-block-heading">
                        <span>
                          {tr("包含内容与定制（已选 {count} 项）", "Included Items & Customization ({count} selected)", {
                            count: totalChecked,
                          })}
                        </span>
                        {duplicateCount > 0 && <select
                          className="kl-market-select"
                          aria-label={tr("同名内容处理方式", "Duplicate handling")}
                          disabled={installing}
                          value={conflictMode}
                          onChange={(e) => changeConflictMode(e.target.value as KpackConflictMode)}
                        >
                          <option value="rename_copy">{tr("同名另存副本", "Keep both")}</option>
                          <option value="overwrite">{tr("覆盖同名内容", "Overwrite duplicates")}</option>
                          <option value="skip">{tr("跳过同名内容", "Skip duplicates")}</option>
                        </select>}
                      </div>
                      {duplicateCount > 0 && <div className="kl-pd-duplicates" role="status">
                        {conflictMode === "skip"
                          ? tr("将跳过 {count} 项同名内容。", "Skip {count} existing items.", { count: duplicateCount })
                          : conflictMode === "overwrite"
                            ? tr("同名内容会被覆盖。自动化始终另存为暂停的副本。", "Overwrites existing items. Automations are always saved as paused copies.")
                            : pluginConflicts.length
                              ? tr("同名插件无法另存。已勾选的同名插件会覆盖本地版本，其他同名内容另存副本。", "Selected duplicate plugins replace the local version. Other duplicates are saved as copies.")
                              : tr("已选内容中有 {count} 项本地同名。将保留原有内容并创建副本。", "{count} duplicates selected. Originals will be kept alongside new copies.", { count: duplicateCount })}
                      </div>}

                      <div className="kl-pd-asset-list">
                        {(contents?.plugins ?? []).map((pl) => {
                          const pp = data.preview.pluginPreviews?.[pl.slug];
                          const pVersionState = resolvePluginVersionState(pp?.version || pl.version, pp?.existingVersion);
                          return (
                            <div key={`pl-${pl.slug}`} className="kl-pd-asset-row">
                              <label className="kl-pd-asset-row-main">
                                <input
                                  type="checkbox"
                                  disabled={!pp || installing}
                                  checked={selectedPlugins.has(pl.slug)}
                                  onChange={() => {
                                    setPluginApproval(pl.slug);
                                    toggleInSet(setSelectedPlugins, pl.slug);
                                  }}
                                />
                                <div className="kl-pack-check-main">
                                  <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                                    <span className="kl-market-chip">{tr("能力插件", "Plugin")}</span>
                                    <strong>{pp?.name || pl.name}</strong>
                                    <span style={{ opacity: 0.65 }}>v{pp?.version || pl.version}</span>
                                    {!pp && <span className="kl-market-badge" data-tone="warn">
                                      {tr("预检失败，无法安装", "Preflight failed. Cannot install.")}
                                    </span>}
                                    {pVersionState === "upgrade" && (
                                      <span className="kl-market-badge" data-tone="warn">
                                        {tr("将从 v{version} 更新", "Update from v{version}", { version: pp?.existingVersion })}
                                      </span>
                                    )}
                                    {pVersionState === "up_to_date" && (
                                      <span className="kl-market-badge" data-tone="official">
                                        {tr("已是最新 v{version}", "Up to date v{version}", { version: pp?.existingVersion })}
                                      </span>
                                    )}
                                    {pVersionState === "local_newer" && (
                                      <span className="kl-market-badge">
                                        {tr("本地 v{version} 更新", "Local v{version} newer", { version: pp?.existingVersion })}
                                      </span>
                                    )}
                                  </div>
                                  {(pp?.tagline || pl.tagline) && (
                                    <div className="kl-pack-check-sub">{pp?.tagline || pl.tagline}</div>
                                  )}
                                </div>
                              </label>
                            </div>
                          );
                        })}

                        {(contents?.partners ?? []).map((p) => {
                          const ov = partnerOverrides[p.localKey] ?? {};
                          const isConflict = data.preview.conflicts.partners.includes(p.localKey);
                          const isEditing = editingPartnerKey === p.localKey;
                          return (
                            <div key={`ag-${p.localKey}`} className="kl-pd-asset-row">
                              <div style={{ display: "flex", alignItems: "flex-start", gap: 9 }}>
                                <input
                                  type="checkbox"
                                  style={{ marginTop: 3 }}
                                  checked={selectedPartners.has(p.localKey)}
                                  onChange={() => toggleInSet(setSelectedPartners, p.localKey)}
                                />
                                <div className="kl-pack-check-main">
                                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                    <span className="kl-market-chip">{tr("AI 伙伴", "AI Partner")}</span>
                                    <strong>{ov.name || p.name}</strong>
                                    {(ov.roleTitle || p.roleTitle) && (
                                      <span style={{ opacity: 0.65 }}>· {ov.roleTitle || p.roleTitle}</span>
                                    )}
                                    {isConflict && <span className="kl-market-badge" data-tone="warn">{tr("本地同名", "Local duplicate")}</span>}
                                  </div>
                                  {p.description && <div className="kl-pack-check-sub">{p.description}</div>}
                                </div>
                                <Button
                                  size="small"
                                  variant="text"
                                  onClick={() => setEditingPartnerKey(isEditing ? null : p.localKey)}
                                >
                                  {isEditing ? tr("收起", "Collapse") : tr("Remix 定制", "Customize (Remix)")}
                                </Button>
                              </div>
                              {isEditing && (
                                <div style={{ display: "grid", gap: 8, padding: "8px 0 4px 22px" }}>
                                  <div className="kl-pack-field-grid">
                                    <div className="kl-pack-field">
                                      <label>{tr("自定义伙伴名称", "Custom Partner Name")}</label>
                                      <input
                                        className="kl-pack-input"
                                        value={ov.name ?? p.name}
                                        onChange={(e) =>
                                          setPartnerOverrides((prev) => ({
                                            ...prev,
                                            [p.localKey]: { ...prev[p.localKey], name: e.target.value },
                                          }))
                                        }
                                      />
                                    </div>
                                    <div className="kl-pack-field">
                                      <label>{tr("自定义角色定位", "Custom Role Title")}</label>
                                      <input
                                        className="kl-pack-input"
                                        value={ov.roleTitle ?? p.roleTitle ?? ""}
                                        onChange={(e) =>
                                          setPartnerOverrides((prev) => ({
                                            ...prev,
                                            [p.localKey]: { ...prev[p.localKey], roleTitle: e.target.value },
                                          }))
                                        }
                                      />
                                    </div>
                                  </div>
                                  <div className="kl-pack-field">
                                    <label>{tr("系统提示词", "System Prompt")}</label>
                                    <textarea
                                      className="kl-pack-textarea"
                                      value={ov.systemPrompt ?? p.systemPrompt}
                                      onChange={(e) =>
                                        setPartnerOverrides((prev) => ({
                                          ...prev,
                                          [p.localKey]: { ...prev[p.localKey], systemPrompt: e.target.value },
                                        }))
                                      }
                                    />
                                  </div>
                                </div>
                              )}
                            </div>
                          );
                        })}

                        {(contents?.playbooks ?? []).map((pb) => (
                          <div key={`pb-${pb.localKey}`} className="kl-pd-asset-row">
                            <label className="kl-pd-asset-row-main">
                              <input
                                type="checkbox"
                                checked={selectedPlaybooks.has(pb.localKey)}
                                onChange={() => toggleInSet(setSelectedPlaybooks, pb.localKey)}
                              />
                              <div className="kl-pack-check-main">
                                <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                                  <span className="kl-market-chip">{tr("快捷指令", "Quick Action")}</span>
                                  <strong>{pb.title}</strong>
                                  {pb.slashSlug && <span style={{ opacity: 0.65 }}>/{pb.slashSlug}</span>}
                                  {data.preview.conflicts.playbooks.includes(pb.localKey) && (
                                    <span className="kl-market-badge" data-tone="warn">{tr("本地同名", "Local duplicate")}</span>
                                  )}
                                </div>
                                {pb.description && <div className="kl-pack-check-sub">{pb.description}</div>}
                              </div>
                            </label>
                          </div>
                        ))}

                        {(contents?.tools ?? []).map((tool) => (
                          <div key={`tl-${tool.slug}`} className="kl-pd-asset-row">
                            <label className="kl-pd-asset-row-main">
                              <input
                                type="checkbox"
                                disabled={!data.preview.toolPreviews[tool.slug]}
                                checked={selectedTools.has(tool.slug)}
                                onChange={() => toggleInSet(setSelectedTools, tool.slug)}
                              />
                              <div className="kl-pack-check-main">
                                <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                                  <span className="kl-market-chip">{tr("小工具", "Micro-Tool")}</span>
                                  <strong>{tool.title}</strong>
                                  {!data.preview.toolPreviews[tool.slug] && (
                                    <span className="kl-market-badge" data-tone="warn">{tr("预检失败，无法安装", "Preflight failed. Cannot install.")}</span>
                                  )}
                                  <span style={{ opacity: 0.65 }}>v{tool.version}</span>
                                  {data.preview.conflicts.tools.includes(tool.slug) && (
                                    <span className="kl-market-badge" data-tone="warn">{tr("本地同名", "Local duplicate")}</span>
                                  )}
                                </div>
                                {tool.description && <div className="kl-pack-check-sub">{tool.description}</div>}
                              </div>
                            </label>
                          </div>
                        ))}

                        {(contents?.skills ?? []).map((sk) => (
                          <div key={`sk-${sk.id}`} className="kl-pd-asset-row">
                            <label className="kl-pd-asset-row-main">
                              <input
                                type="checkbox"
                                checked={selectedSkills.has(sk.id)}
                                onChange={() => toggleInSet(setSelectedSkills, sk.id)}
                              />
                              <div className="kl-pack-check-main">
                                <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                                  <span className="kl-market-chip">{tr("技能", "Skill")}</span>
                                  <strong>{sk.name}</strong>
                                  <span style={{ opacity: 0.65 }}>
                                    {tr("{count} 文件", sk.fileCount === 1 ? "1 file" : "{count} files", { count: sk.fileCount })}
                                  </span>
                                  {data.preview.conflicts.skills.includes(sk.id) && (
                                    <span className="kl-market-badge" data-tone="warn">{tr("本地同名", "Local duplicate")}</span>
                                  )}
                                </div>
                                {sk.description && <div className="kl-pack-check-sub">{sk.description}</div>}
                              </div>
                            </label>
                          </div>
                        ))}

                        {(contents?.events ?? []).map(event => (
                          <div key={event.localKey} className="kl-pd-asset-row">
                            <label className="kl-pd-asset-row-main">
                              <input type="checkbox" checked={selectedAutomations.has(event.localKey)}
                                onChange={() => toggleInSet(setSelectedAutomations, event.localKey)} />
                              <div className="kl-pack-check-main">
                                <div>
                                  <span className="kl-market-chip">{tr("事件草稿", "Event draft")}</span>{" "}
                                  <strong>{event.title}</strong>{" "}
                                  {scheduleConflicts.includes(event.localKey) && <span className="kl-market-badge" data-tone="warn">{tr("本地同名", "Local duplicate")}</span>}
                                </div>
                                <div className="kl-pack-check-sub">
                                  {formatSignalSourceKindLabel(event.sourceKind)} → {formatSignalTargetKindLabel(event.targetKind)}
                                  {" · "}{tr("导入后暂停，请绑定本机来源", "Paused until you bind a local source and enable it")}
                                </div>
                                {event.promptTemplate && <div className="kl-pack-check-sub">{event.promptTemplate}</div>}
                              </div>
                            </label>
                            {event.examples?.length ? (
                              <details className="kl-pack-check-sub kl-pack-sample">
                                <summary>{tr("看模拟数据和预期结果", "View simulated inputs and outcomes")}</summary>
                                {event.examples.map((example, i) => (
                                  <div key={i} className="kl-pack-sample-row">
                                    <span>{Object.entries(example.fields).map(([k, v]) => k + " = " + (v || tr("空", "empty"))).join(listSep) || example.title}</span>
                                    <strong>{example.matches === undefined ? tr("配置后核对筛选条件", "Check the filter during setup")
                                      : !example.matches ? tr("不命中，跳过", "Filtered out")
                                      : tr("命中，进入后续判断", "Matched for further evaluation")}</strong>
                                  </div>
                                ))}
                                <div>{tr("仅模拟新增数据的筛选，不读取账号、不执行操作。", "Only the filter is simulated. No accounts accessed or actions performed.")}</div>
                                {event.updates?.length ? <div>{tr("回写需先确认草稿。", "Review drafts before writing back.")}</div> : null}
                              </details>
                            ) : null}
                          </div>
                        ))}
                        {(contents?.automations ?? []).map((auto) => (
                          <div key={`au-${auto.localKey}`} className="kl-pd-asset-row">
                            <label className="kl-pd-asset-row-main">
                              <input
                                type="checkbox"
                                checked={selectedAutomations.has(auto.localKey)}
                                onChange={() => toggleInSet(setSelectedAutomations, auto.localKey)}
                              />
                              <div className="kl-pack-check-main">
                                <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                                  <span className="kl-market-chip">{tr("自动化草稿", "Automation Draft")}</span>
                                  <strong>{auto.title}</strong>
                                  {data.preview.conflicts.automations.includes(auto.localKey) && (
                                    <span className="kl-market-badge" data-tone="warn">{tr("本地同名", "Local duplicate")}</span>
                                  )}
                                  <span style={{ opacity: 0.65 }}>{tr("导入后默认暂停", "Paused on import")}</span>
                                </div>
                                <div className="kl-pack-check-sub">{auto.text}</div>
                                <div className="kl-pack-check-sub">{describeAutomation(auto)}</div>
                              </div>
                            </label>
                          </div>
                        ))}
                      </div>
                    </section>
                  )}

                  {/* Remix Lineage */}
                  {((data.detail?.remixedFrom || manifest.remixedFrom)
                    || (data.detail && data.detail.recentRemixes.length > 0)) && (
                    <section>
                      <h3 className="kl-pd-block-heading">{tr("Remix 谱系", "Remix Lineage")}</h3>
                      {(data.detail?.remixedFrom || manifest.remixedFrom) && (
                        <div style={{ fontSize: 12.5, color: "var(--keyline-text-secondary)", marginBottom: 8 }}>
                          {tr("Remix 自", "Remixed from")}{" "}
                          <button
                            type="button"
                            style={{
                              border: 0,
                              background: "transparent",
                              color: "var(--keyline-accent)",
                              cursor: "pointer",
                              padding: 0,
                              fontSize: 12.5,
                              fontWeight: 500,
                            }}
                            disabled={installing}
                            onClick={() => {
                              const parentSlug = (data.detail?.remixedFrom ?? manifest.remixedFrom)?.slug;
                              if (parentSlug) onOpenRelatedSlug?.(parentSlug);
                            }}
                          >
                            {(data.detail?.remixedFrom ?? manifest.remixedFrom)?.title}
                          </button>
                        </div>
                      )}
                      {data.detail && data.detail.recentRemixes.length > 0 && (
                        <div className="kl-market-chips">
                          {data.detail.recentRemixes.map((rm) => (
                            <button
                              key={rm.slug}
                              type="button"
                              className="kl-market-pill"
                              disabled={installing}
                              onClick={() => onOpenRelatedSlug?.(rm.slug)}
                            >
                              {rm.title} · @{rm.authorName}
                            </button>
                          ))}
                        </div>
                      )}
                    </section>
                  )}
                </div>

                {/* Right Specification & Permissions Inspector Sidebar */}
                <aside className="kl-pd-sidebar">
                  <div className="kl-pd-side-group">
                    <h4 className="kl-pd-block-heading">{tr("安全校验", "Security Checks")}</h4>
                    <div className="kl-pd-check-rows">
                      <div className="kl-pd-check-row">
                        <span
                          className="kl-pd-status-dot"
                          data-tone={data.preview.checksumVerified ? "ok" : "warn"}
                        />
                        <span>
                          {data.preview.checksumVerified
                            ? tr("SHA-256 校验通过", "SHA-256 checksum verified")
                            : tr("未附带校验清单", "No checksum manifest included")}
                        </span>
                      </div>
                      <div className="kl-pd-check-row">
                        <span className="kl-pd-status-dot" data-tone="ok" />
                        <span>{tr("已通过本地脱敏 · 不含凭据", "Locally sanitized · No credentials")}</span>
                      </div>
                      {manifest.securitySummary.hasPluginDaemon && (
                        <div className="kl-pd-check-row">
                          <span className="kl-pd-status-dot" data-tone="accent" />
                          <span>{tr("独立隔离进程 · 可随时停用", "Isolated process · Can be disabled anytime")}</span>
                        </div>
                      )}
                      {hasScripts && (
                        <div className="kl-pd-check-row">
                          <span className="kl-pd-status-dot" data-tone="warn" />
                          <span>{tr("含可执行脚本 · 受沙箱约束", "Contains executable scripts · Sandboxed")}</span>
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="kl-pd-side-group">
                    <h4 className="kl-pd-block-heading">{tr("信息", "Details")}</h4>
                    <div className="kl-pd-spec-list">
                      <div className="kl-pd-spec-row">
                        <span className="kl-pd-spec-key">{tr("类型", "Type")}</span>
                        <span className="kl-pd-spec-val">{kindSpecLabel}</span>
                      </div>
                      <div className="kl-pd-spec-row">
                        <span className="kl-pd-spec-key">{tr("大小", "Size")}</span>
                        <span className="kl-pd-spec-val">{(data.preview.sizeBytes / 1024).toFixed(1)} KB</span>
                      </div>
                      {requiredMinAppVersion && (
                        <div className="kl-pd-spec-row">
                          <span className="kl-pd-spec-key">{tr("最低版本", "Min Keyline")}</span>
                          <span
                            className="kl-pd-spec-val"
                            data-tone={isAppVersionIncompatible ? "warn" : undefined}
                          >
                            <code>{formatMinAppVersionLabel(requiredMinAppVersion)}</code>
                            {isAppVersionIncompatible
                              ? ` (${tr("当前 {v}", "current {v}", { v: KEYLINE_APP_VERSION })})`
                              : ""}
                          </span>
                        </div>
                      )}
                      {primaryPluginPreview?.runtimeMode && (
                        <div className="kl-pd-spec-row">
                          <span className="kl-pd-spec-key">{tr("运行模式", "Runtime Mode")}</span>
                          <span className="kl-pd-spec-val">
                            {primaryPluginPreview.runtimeMode === "daemon"
                              ? tr("守护进程 (daemon)", "Daemon process")
                              : tr("沙箱函数", "Sandboxed function")}
                          </span>
                        </div>
                      )}
                      {sidecarCommand && (
                        <>
                          <div className="kl-pd-spec-row">
                            <span className="kl-pd-spec-key">Sidecar</span>
                            <span className="kl-pd-spec-val"><code>{sidecarCommand}</code></span>
                          </div>
                          {sidecarInstallPkg && (
                            <div className="kl-pd-spec-sub">
                              {tr("支持一键安装 {pkg}", "One-click install supported for {pkg}", { pkg: sidecarInstallPkg })}
                            </div>
                          )}
                        </>
                      )}
                      {pluginContribs.length > 0 && (
                        <div className="kl-pd-spec-row">
                          <span className="kl-pd-spec-key">{tr("扩展能力", "Capabilities")}</span>
                          <span className="kl-pd-spec-val">{pluginContribs.join(listSep)}</span>
                        </div>
                      )}
                      {pluginOsList && pluginOsList.length > 0 && (
                        <div className="kl-pd-spec-row">
                          <span className="kl-pd-spec-key">{tr("支持系统", "Platforms")}</span>
                          <span className="kl-pd-spec-val">
                            {pluginOsList.map((o) => OS_LABELS[o] || o).join(" / ")}
                          </span>
                        </div>
                      )}
                      {isStandalonePlugin && (
                        primaryPluginVersionState === "upgrade"
                        || (!isCloudStandalonePlugin && primaryPluginVersionState !== "not_installed")
                      ) && (
                        <div className="kl-pd-spec-row" style={{ alignItems: "center", marginTop: 2 }}>
                          <span className="kl-pd-spec-key">{tr("更新策略", "Update Policy")}</span>
                          <select
                            className="kl-market-select"
                            style={{ fontSize: 11.5, padding: "2px 6px" }}
                            value={conflictMode}
                            disabled={installing}
                            onChange={(e) => changeConflictMode(e.target.value as KpackConflictMode)}
                          >
                            <option value="overwrite">{tr("升级覆盖", "Overwrite & Upgrade")}</option>
                            <option value="skip">{tr("保持当前版本", "Keep Current Version")}</option>
                          </select>
                        </div>
                      )}
                    </div>
                  </div>

                  {combinedPermissions.length > 0 && (
                    <div className="kl-pd-side-group" style={request ? { order: -1 } : undefined}>
                      <h4 className="kl-pd-block-heading">
                        {tr("申请权限 ({count})", "Requested Permissions ({count})", { count: combinedPermissions.length })}
                      </h4>
                      <div className="kl-pd-perm-list">
                        {combinedPermissions.map((perm) => (
                          <div
                            key={perm.id}
                            className="kl-pd-perm-item"
                            data-elevated={perm.elevated ? "true" : "false"}
                          >
                            <span
                              className="kl-pd-status-dot"
                              data-tone={perm.elevated ? "warn" : "accent"}
                            />
                            <span>{perm.label}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {!request && displayTags.length > 0 && (
                    <div className="kl-pd-side-group">
                      <h4 className="kl-pd-block-heading">{tr("标签", "Tags")}</h4>
                      <div className="kl-market-chips">
                        {displayTags.map((tag) => (
                          <span key={tag} className="kl-market-chip">#{tag}</span>
                        ))}
                      </div>
                    </div>
                  )}
                </aside>
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
