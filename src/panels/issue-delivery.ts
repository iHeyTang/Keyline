import type { PlatformEndpoint, SignalFlowRuleInput, SignalSourceKind, SignalTargetConfig } from "../../packages/agent/protocol.ts";
import { tr } from "../shared/i18n.ts";

export interface IssuePolicy {
  allowedLabels: string[];
  repairLabels: string[];
  autoPr: boolean;
  followUp: boolean;
  baseBranch: string;
  testCommand: string;
  maxRevisions: number;
  maintenance?: { repositoryPath: string; minimumIssueNumber: number };
}

export type IssueDraft = Omit<IssuePolicy, "allowedLabels" | "maintenance"> & {
  allowedLabels: string;
  maintenance?: { repositoryPath: string; minimumIssueNumber: string };
};
export interface IssueJob {
  id: string;
  taskId?: string;
  number: number;
  repo: string;
  branch: string;
  status: "queued" | "running" | "testing" | "delivering" | "review" | "blocked" | "done";
  message: string;
  prUrl?: string;
  mergeSha?: string;
  localSyncPending?: boolean;
  updatedAt: number;
}
export interface IssueInspection { policy?: IssuePolicy; jobs: IssueJob[]; warning?: string }

export const isIssueSource = (kind?: SignalSourceKind) => kind === "github_repo";
export const isTaskTarget = (kind: SignalTargetConfig["kind"]) =>
  kind === "create_matter" || kind === "wake_or_create_matter";
const ISSUE_MAINTENANCE_REPO = "iHeyTang/Keyline";

export function issueDraft(policy?: IssuePolicy): IssueDraft {
  if (policy) {
    const { maintenance, ...settings } = policy;
    return {
      ...settings, allowedLabels: settings.allowedLabels.join(", "),
      ...(maintenance ? { maintenance: {
        repositoryPath: maintenance.repositoryPath, minimumIssueNumber: String(maintenance.minimumIssueNumber),
      } } : {}),
    };
  }
  return {
    allowedLabels: "", repairLabels: [], autoPr: false, followUp: false,
    baseBranch: "main", testCommand: "", maxRevisions: 2,
  };
}

export function labelNames(value: string) {
  return [...new Set(value.split(/[,，]/).map(label => label.trim()).filter(Boolean))];
}

export function issuePolicy(draft: IssueDraft): IssuePolicy {
  const allowedLabels = labelNames(draft.allowedLabels);
  if (!allowedLabels.length || allowedLabels.length > 32 ||
      new Set(allowedLabels.map(label => label.toLowerCase())).size !== allowedLabels.length ||
      allowedLabels.some(label => label.length > 50 || /^-|[\x00-\x1f\x7f]/.test(label))) {
    throw new Error(tr("请填写 1 至 32 个不重复的已有标签，每个最多 50 个字符，不能以减号开头或含控制字符。",
      "Enter 1–32 distinct existing labels, each up to 50 characters, without leading hyphens or control characters."));
  }
  const repairLabels = draft.autoPr ? draft.repairLabels : [];
  if (draft.autoPr && (!repairLabels.length || repairLabels.some(label => !allowedLabels.includes(label)))) {
    throw new Error(tr("请从允许追加的标签中勾选可自动修复的分类。", "Select at least one allowed label for automatic repairs."));
  }
  const baseBranch = draft.baseBranch.trim();
  const testCommand = draft.testCommand.trim();
  if (draft.autoPr && (!/^[\w][\w./-]{0,240}$/.test(baseBranch) || /\.\.|\.lock$|\/$/.test(baseBranch) ||
      !testCommand || draft.testCommand.length > 500 || /[\r\n\0]/.test(draft.testCommand))) {
    throw new Error(tr("请填写基线分支和固定的单行测试命令，命令最多 500 个字符。", "Enter the base branch and a fixed single-line test command of up to 500 characters."));
  }
  const maxRevisions = draft.autoPr && draft.followUp ? draft.maxRevisions : 2;
  if (!Number.isInteger(maxRevisions) || maxRevisions < 1 || maxRevisions > 5) {
    throw new Error(tr("最多修订次数须为 1 至 5 的整数。", "Choose a revision limit from 1 to 5."));
  }
  let maintenance: IssuePolicy["maintenance"];
  if (draft.autoPr && draft.maintenance) {
    if (baseBranch !== "main") {
      throw new Error(tr("仓库维护授权要求基线分支为 main。", "Repository maintenance requires main as the base branch."));
    }
    const repositoryPath = draft.maintenance.repositoryPath.trim();
    if (!repositoryPath.startsWith("/") || repositoryPath.length > 1000 || /[\x00-\x1f\x7f]/.test(draft.maintenance.repositoryPath)) {
      throw new Error(tr("请填写本机 Git 子仓的绝对路径。", "Enter the absolute path to the local Git repository."));
    }
    const minimum = draft.maintenance.minimumIssueNumber.trim();
    const minimumIssueNumber = Number(minimum);
    if (!/^\d+$/.test(minimum) || !Number.isSafeInteger(minimumIssueNumber)) {
      throw new Error(tr("请填写大于或等于 0 的有效 Issue 编号。", "Enter a valid issue number of 0 or greater."));
    }
    maintenance = { repositoryPath, minimumIssueNumber };
  }
  return { allowedLabels, repairLabels, autoPr: draft.autoPr, followUp: draft.autoPr && draft.followUp,
    baseBranch: draft.autoPr ? baseBranch : "main", testCommand: draft.autoPr ? testCommand : "", maxRevisions,
    ...(maintenance ? { maintenance } : {}) };
}

export function isIssueMaintenanceRepository(source?: SignalFlowRuleInput["source"], endpoint?: PlatformEndpoint) {
  return source?.kind === "github_repo" && source.repo.trim().toLowerCase() === ISSUE_MAINTENANCE_REPO.toLowerCase() &&
    !!endpoint && issueSite(endpoint) === "https://github.com" && issueApi(endpoint).href === "https://api.github.com/";
}

export function prepareIssueMaintenanceSource(source: SignalFlowRuleInput["source"], endpoint?: PlatformEndpoint) {
  if (source.kind !== "github_repo" || !isIssueMaintenanceRepository(source, endpoint)) {
    throw new Error(tr("仓库维护仅支持 GitHub.com 上的 iHeyTang/Keyline。", "Repository maintenance is available only for iHeyTang/Keyline on GitHub.com."));
  }
  return { ...source, repo: ISSUE_MAINTENANCE_REPO };
}

// Use the same constrained rule for preview and save. This local permission
// never becomes a general write grant or an event-supplied routing decision.
export function prepareIssueFlow(input: SignalFlowRuleInput): SignalFlowRuleInput {
  const {source, target, filter} = input;
  if (source.kind !== "github_repo" || !source.endpointId || !source.repo.trim() ||
      (target.kind !== "create_matter" && target.kind !== "wake_or_create_matter")) {
    throw new Error(tr("请选择仓库、账号和任务执行方式。", "Select a repository, account and task mode."));
  }
  if (!input.projectId || !target.ownerAgentId || input.projectId !== target.projectId) {
    throw new Error(tr("请选择本机项目和负责伙伴。", "Select a local project and an assigned partner."));
  }
  if (filter?.packBinding) throw new Error(tr("请单独新建本机规则。", "Create a separate local rule."));
  const {filterToolId: _tool, ...fixedFilter} = filter ?? {};
  return {
    ...input,
    source: { ...source, events: ["issues_opened"], seedExisting: true, ignoreSelf: false },
    filter: fixedFilter,
    target: {
      kind: target.kind, ownerAgentId: target.ownerAgentId, projectId: target.projectId,
      promptTemplate: target.promptTemplate, titleTemplate: target.titleTemplate,
      ...(target.kind === "wake_or_create_matter" ? {wakeInstructionTemplate:target.wakeInstructionTemplate} : {}),
      ...(target.autonomyLevel === "L1_readonly" ? {autonomyLevel:target.autonomyLevel} : {}),
      ...(target.safetyMode === "readonly" ? {safetyMode:target.safetyMode} : {}),
    },
    governor: { ...input.governor, batchWindowSec: 0, dedupMode: "once_per_entity" },
    effectPolicy: { defaultWriteMode: "stage_for_review" },
  };
}

export function issueAccount(endpoint: PlatformEndpoint) {
  const login = endpoint.config?.githubLogin || endpoint.externalActorName;
  return login && login !== endpoint.label ? endpoint.label + " (@" + login + ")" : endpoint.label;
}

function issueApi(endpoint: PlatformEndpoint) {
  return new URL(String(endpoint.config?.githubApiBaseUrl || endpoint.config?.domain || "https://api.github.com"));
}

export function issueSite(endpoint?: PlatformEndpoint) {
  if (!endpoint) return;
  try {
    const api = issueApi(endpoint);
    const site = new URL(String(endpoint.config?.githubWebBaseUrl || (api.hostname === "api.github.com" ? "https://github.com" : api.origin)));
    if (site.protocol === "https:" && !site.username && !site.password && !site.port &&
        (api.hostname === "api.github.com" ? site.hostname === "github.com" : site.origin === api.origin)) return site.origin;
  } catch { /* Endpoint configuration is incomplete. */ }
}

export function jobPrUrl(job: IssueJob, site?: string) {
  if (!job.prUrl) return;
  try {
    const url = new URL(job.prUrl);
    if (url.origin === site && url.protocol === "https:" && !url.username && !url.password &&
        url.pathname.toLowerCase().startsWith("/" + job.repo.toLowerCase() + "/pull/") &&
        /^\/[^/]+\/[^/]+\/pull\/[1-9]\d*\/?$/.test(url.pathname)) return url.href;
  } catch { /* Display the job even when its URL is invalid. */ }
}
