import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Switch } from "../../packages/ui/index.js";
import { useI18n } from "../shared/i18n";
import type { SignalFlowRuleInput, TaskProject } from "../../packages/agent/protocol.ts";
import { issueDraft, jobPrUrl, labelNames, type IssueDraft, type IssueInspection, type IssueJob, type IssueMaintenanceScope, type IssuePolicy } from "./issue-delivery.ts";
import "./issue-delivery.css";

export interface DeliveryReview {
  flow: SignalFlowRuleInput;
  policy: IssuePolicy | null;
  maintenanceScope?: IssueMaintenanceScope;
  account: string;
  partner: string;
  project: string;
  directory?: string;
  revokeOnly?: boolean;
  maintenanceRevoked?: boolean;
}

export function useIssueDelivery(open: boolean, flowId: string | undefined, orgId: string | null) {
  const [inspection, setInspection] = useState<IssueInspection>();
  const [draft, setDraft] = useState<IssueDraft>(() => issueDraft());
  const [enabled, setEnabled] = useState(false);
  const [legacy, setLegacy] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const revision = useRef(0);

  const refresh = async (jobId?: string, hydrate = !inspection) => {
    if (!open || !flowId) return;
    const request = ++revision.current;
    setBusy(true);
    setError("");
    const args = {flowId, orgId};
    try {
      if (jobId) {
        await invoke("agent_workspace_rpc", {method: "signal_flow_delivery_retry", args: {...args, id: jobId}});
        if (request !== revision.current) return;
      }
      const state = await invoke<IssueInspection>("agent_workspace_rpc", {method: "signal_flow_delivery_inspect", args});
      if (request !== revision.current) return;
      if (!state || !Array.isArray(state.jobs)) throw new Error("Invalid delivery status");
      setInspection(state);
      if (hydrate) {
        setDraft(issueDraft(state.policy));
        setEnabled(Boolean(state.policy));
      }
    } catch (err) {
      if (request !== revision.current) return;
      const message = err instanceof Error ? err.message : String(err);
      if (hydrate && /不支持的工作台方法|未知的 Agent 请求|Unsupported Workspace method|Unknown Agent request/i.test(message)) {
        setLegacy(true);
      } else setError(message);
    } finally {
      if (request === revision.current) setBusy(false);
    }
  };

  useEffect(() => {
    setInspection(undefined);
    setEnabled(false);
    setDraft(issueDraft());
    setLegacy(false);
    setError("");
    setBusy(false);
    void refresh(undefined, true);
    return () => { revision.current++; };
    // Refresh job status separately so retries never overwrite unsaved edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, flowId, orgId]);

  return {inspection, draft, setDraft, enabled, setEnabled, legacy, error, busy, refresh,
    blocked: !!(flowId && !inspection && !legacy)};
}

type Controller = ReturnType<typeof useIssueDelivery>;

export function useIssueMaintenanceScope(enabled: boolean, orgId: string | null, endpointId?: string, repo?: string) {
  const request = useMemo(() => enabled && orgId && endpointId && repo ? {orgId, endpointId, repo} : null,
    [enabled, orgId, endpointId, repo]);
  const [result, setResult] = useState<{request: NonNullable<typeof request>; scope: IssueMaintenanceScope | null}>();

  useEffect(() => {
    if (!request) return;
    let current = true;
    const resolve = (scope: IssueMaintenanceScope | null) => {
      if (current) setResult({request, scope});
    };
    void invoke<IssueMaintenanceScope | null>("agent_workspace_rpc", {
      method: "signal_flow_delivery_maintenance_policy", args: request,
    }).then(resolve, () => resolve(null));
    return () => { current = false; };
  }, [request]);

  return {
    scope: result?.request === request ? result.scope : undefined,
    pending: !!request && result?.request !== request,
  };
}

function Toggle({title, detail, checked, disabled, onChange}: {
  title: string; detail: string; checked: boolean; disabled?: boolean; onChange(value:boolean):void;
}) {
  return <label className="pp-auto-flat-switch">
    <span className="pp-auto-flat-switch-copy">
      <span className="pp-auto-flat-switch-title">{title}</span>
      <span className="pp-auto-flat-switch-sub">{detail}</span>
    </span>
    <Switch checked={checked} disabled={disabled} aria-label={title} onChange={e => onChange(e.target.checked)} />
  </label>;
}

export function IssueDeliveryFields({control, project, maintenanceScope, maintenancePending, children}: {
  control: Controller; project?: TaskProject; maintenanceScope?: IssueMaintenanceScope | null; maintenancePending?: boolean; children: ReactNode;
}) {
  const {tr, pick} = useI18n();
  const {enabled, setEnabled, draft, setDraft} = control;
  const {maintenance} = draft;
  const labels = labelNames(draft.allowedLabels);
  const update = (patch: Partial<IssueDraft>) => setDraft(prev => ({...prev,...patch}));
  return <section className="pp-issue-delivery">
    <Toggle title={tr("自动处理新 Issue", "Process new issues automatically")}
      detail={tr("仅在本机运行。跳过已有 Issue，每个新 Issue 处理一次，包括本人新建的 Issue。", "Runs on this computer. Skips existing issues and processes each new issue once, including your own.")}
      checked={enabled} onChange={setEnabled} />
    {enabled && <>
      {children}
      <div className="pp-auto-ai-hint">
        {project?.defaultCwd && <code>{project.defaultCwd}</code>}
        {project && !project.defaultCwd && <span className="pp-auto-inline-error">{tr("请先在空间设置中指定默认目录。", "Set a default folder in Space settings first.")}</span>}
        {maintenance
          ? tr("维护使用下方指定的 Git 子仓。本机 gh 登录身份须与所选账号一致。",
            "Maintenance uses the Git repository specified below. Sign in to gh locally with the selected account.")
          : tr("空间默认目录须绑定该仓库。本机 gh 登录身份须与所选账号一致。",
            "The Space's default folder must point to this Git repository. Sign in to gh locally with the selected account.")}
      </div>
      <label className="pp-onboard-field">
        <span className="pp-onboard-label">{tr("允许自动追加的已有标签", "Existing labels that can be added automatically")}</span>
        <input className="pp-onboard-input" value={draft.allowedLabels}
          placeholder={tr("例如 bug, docs, needs triage", "e.g. bug, docs, needs triage")}
          onChange={e => {
            const allowedLabels = e.target.value;
            const next = labelNames(allowedLabels);
            update({allowedLabels, repairLabels: draft.repairLabels.filter(label => next.includes(label))});
          }} />
        <span className="pp-auto-ai-hint">{tr("用逗号分隔，最多 32 个。伙伴分类后可直接为 Issue 追加这些标签。",
          "Separate up to 32 labels with commas. The partner can add these labels to issues without further approval.")}</span>
      </label>
      <Toggle title={tr("允许自动修复并提交 PR", "Allow automatic fixes and pull requests")}
        detail={maintenance
          ? tr("按仓库维护策略验证修复并提交 PR。", "Verify fixes and open pull requests under the repository maintenance policy.")
          : tr("测试通过后直接推送专用分支并创建 PR，不自动合并。", "After tests pass, push a dedicated branch and open a PR. No automatic merge.")}
        checked={draft.autoPr} onChange={autoPr => update({autoPr, followUp: false, maintenance: undefined})} />
      {draft.autoPr && <>
        <div className="pp-onboard-field" role="group" aria-label={tr("自动修复范围", "Automatic repair scope")}>
          <span className="pp-onboard-label">{tr("仅自动修复这些分类", "Automatically fix only these categories")}</span>
          {!labels.length && <span className="pp-auto-ai-hint">{tr("请先填写上方标签。", "Enter allowed labels above first.")}</span>}
          <div className="pp-auto-field-chips">
            {labels.map(label => <label key={label} className="pp-issue-check">
              <input type="checkbox" checked={draft.repairLabels.includes(label)}
                onChange={e => update({repairLabels: e.target.checked
                  ? [...draft.repairLabels,label] : draft.repairLabels.filter(value => value !== label)})} />
              {label}
            </label>)}
          </div>
        </div>
        <div className="pp-auto-modal-grid">
          <label className="pp-onboard-field">
            <span className="pp-onboard-label">{tr("基线分支", "Base branch")}</span>
            <input className="pp-onboard-input" autoCapitalize="none" spellCheck={false} readOnly={!!maintenance}
              value={(maintenance ? maintenanceScope?.baseBranch : undefined) ?? draft.baseBranch}
              onChange={e => update({baseBranch:e.target.value})} />
          </label>
          <label className="pp-onboard-field">
            <span className="pp-onboard-label">{tr("固定本地测试命令", "Fixed local test command")}</span>
            <input className="pp-onboard-input" value={draft.testCommand} placeholder="npm test" maxLength={500}
              autoCapitalize="none" spellCheck={false} onChange={e => update({testCommand:e.target.value})} />
          </label>
        </div>
        {(maintenanceScope || maintenance) && <Toggle title={tr("授权仓库维护", "Authorize repository maintenance")}
          detail={maintenanceScope
            ? pick(maintenanceScope.approvalSummary, maintenanceScope.approvalSummaryEn ?? maintenanceScope.approvalSummary)
            : maintenancePending
            ? tr("正在读取当前仓库的维护策略。", "Loading the maintenance policy for this repository.")
            : tr("当前仓库的维护策略不可用。可关闭仓库维护后保存。",
              "The maintenance policy for this repository is unavailable. You can turn off repository maintenance to save.")}
          checked={!!maintenance}
          onChange={enabled => update({maintenance: enabled ? {repositoryPath: "", minimumIssueNumber: ""} : undefined})} />}
        {maintenance && maintenanceScope && <>
          <div className="pp-auto-ai-hint">
            {tr("定向回归命令须在修复前单独输出一行 KEYLINE_REGRESSION_FAILED 并以 1 退出，修复后以 0 退出且无此标记。",
              "The regression command must print KEYLINE_REGRESSION_FAILED on its own line and exit 1 before the fix, then exit 0 without the marker after the fix.")}
          </div>
          <label className="pp-onboard-field">
            <span className="pp-onboard-label">{tr("Git 子仓绝对路径", "Absolute path to the Git repository")}</span>
            <input className="pp-onboard-input" value={maintenance.repositoryPath}
              placeholder={typeof navigator !== "undefined" && /^win/i.test(navigator.platform) ? "C:\\Projects\\repo" : "/Users/you/Projects/repo"}
              maxLength={1000} autoCapitalize="none" spellCheck={false}
              onChange={e => update({maintenance: {...maintenance, repositoryPath: e.target.value}})} />
            <span className="pp-auto-ai-hint">{tr("填写与所选 GitHub 仓库对应的本机 Git 工作树根目录。",
              "Enter the root of the local Git worktree for the selected GitHub repository.")}</span>
          </label>
          <label className="pp-onboard-field">
            <span className="pp-onboard-label">{tr("启用前的最大 Issue 编号", "Highest issue number before enabling")}</span>
            <input className="pp-onboard-input" inputMode="numeric" value={maintenance.minimumIssueNumber} placeholder="0"
              onChange={e => update({maintenance: {...maintenance, minimumIssueNumber: e.target.value}})} />
            <span className="pp-auto-ai-hint">{tr("仅处理启用后创建、编号大于此值的 Issue。仓库从未有 Issue 时填 0。",
              "Only issues created after enabling with a higher number are eligible. Enter 0 if the repository has never had an issue.")}</span>
          </label>
        </>}
        {!maintenance && <>
          <Toggle title={tr("自动跟进审核意见和 CI", "Follow up on reviews and CI")}
            detail={tr("允许根据反馈修改、测试并更新同一分支。自己审核时，在最新提交的行内评论开头写 /keyline fix 可触发修订。", "Revise, test and update the same branch. To request a revision yourself, start an inline comment on the latest commit with /keyline fix.")}
            checked={draft.followUp} onChange={followUp => update({followUp})} />
          {draft.followUp && <label className="pp-onboard-field">
            <span className="pp-onboard-label">{tr("最多修订次数（1–5）", "Maximum revisions (1–5)")}</span>
            <input className="pp-onboard-input" type="number" min={1} max={5} step={1}
              value={draft.maxRevisions || ""} onChange={e => update({maxRevisions:Number(e.target.value)})} />
          </label>}
        </>}
      </>}
    </>}
  </section>;
}

export function IssueDeliveryReview({review, checked, onChange, onResume}: {
  review: DeliveryReview; checked: boolean; onChange(value: boolean): void; onResume?(enabled: boolean): void;
}) {
  const {tr, pick} = useI18n();
  const {policy, flow, maintenanceScope} = review;
  const maintenance = policy?.maintenance;
  const source = flow.source;
  const repo = source.kind === "github_repo" ? source.repo : "";
  const actionLabels = new Map([
    ["preflight", tr("检查仓库权限", "Check repository access")],
    ["label", tr("追加标签", "Add labels")],
    ["deliver", tr("推送修复分支并提交 PR", "Push repair branches and open pull requests")],
    ["maintenance_check", tr("检查合并条件", "Check merge requirements")],
    ["maintenance_merge", tr("合并 PR", "Merge pull requests")],
    ["maintenance_rebaseline", tr("确认后更新基线", "Update the base after approval")],
    ["maintenance_comment", tr("回复 Issue", "Reply to issues")],
    ["maintenance_close", tr("关闭 Issue", "Close issues")],
  ]);
  return <div className="pp-org-modal-form pp-issue-review">
    <div className="pp-auto-readonly-note">{policy
      ? tr("保存后，本机会处理新 Issue，包括本人新建的 Issue。每条只处理一次，首次检查跳过已有 Issue。",
        "This computer will process each new issue once, including those you open yourself. The first check skips existing issues.")
      : tr("保存将撤销这条规则的自动处理授权。已追加的标签、已推送的分支和已创建的 PR 会保留。",
        "Saving revokes this rule’s automatic issue permissions. Existing labels, pushed branches and PRs will remain.")}</div>
    {review.revokeOnly && <div className="pp-auto-readonly-note">{tr("当前连接不可用，将仅撤销授权，其他编辑不会保存。",
      "The connection is unavailable. Only permission will be revoked. Other edits will be discarded.")}</div>}
    {review.maintenanceRevoked && <div className="pp-auto-readonly-note">{tr("保存后将撤销此仓库的维护授权。",
      "Saving revokes maintenance permission for this repository.")}</div>}
    <dl>
      <dt>{tr("自动化", "Rule")}</dt><dd>{flow.title}</dd>
      {repo && <><dt>{tr("仓库", "Repository")}</dt><dd>{repo}</dd></>}
      {policy && <>
        <dt>{tr("账号", "Account")}</dt><dd>{review.account}</dd>
        <dt>{tr("关联空间", "Linked Space")}</dt><dd>{review.project}<code>{review.directory}</code></dd>
        <dt>{tr("负责伙伴", "Partner")}</dt><dd>{review.partner}</dd>
        {"promptTemplate" in flow.target && flow.target.promptTemplate &&
          <><dt>{tr("任务说明", "Task instructions")}</dt><dd>{flow.target.promptTemplate}</dd></>}
        <dt>{tr("自动追加标签", "Add labels")}</dt><dd>{policy.allowedLabels.join(", ")}</dd>
        <dt>{tr("自动提交 PR", "Automatic PRs")}</dt><dd>{policy.autoPr
          ? tr("仅限 {labels}", "Only for {labels}", {labels:policy.repairLabels.join(", ")})
          : tr("关闭", "Off")}</dd>
        {policy.autoPr && <>
          <dt>{tr("基线分支", "Base branch")}</dt><dd>{policy.baseBranch}</dd>
          <dt>{tr("本地测试", "Local test")}</dt><dd><code>{policy.testCommand}</code></dd>
          <dt>{tr("审核和 CI", "Reviews and CI")}</dt><dd>{maintenance
            ? tr("审核意见由人工处理。交付须通过维护策略要求的检查。", "Review feedback is handled by a person. Delivery requires the checks specified by the maintenance policy.")
            : policy.followUp
            ? tr("最多自动修订 {n} 次", "Up to {n} automatic revisions", {n:policy.maxRevisions}) : tr("不跟进", "Off")}</dd>
        </>}
        {maintenance && <>
          <dt>{tr("Git 子仓", "Git repository path")}</dt><dd><code>{maintenance.repositoryPath}</code></dd>
          <dt>{tr("Issue 范围", "Eligible issues")}</dt><dd>{tr("仅处理启用后创建且编号大于 #{n} 的 Issue。",
            "Issues created after enabling with a number above #{n}.", {n:maintenance.minimumIssueNumber})}</dd>
          {maintenanceScope && <>
            <dt>{tr("修复分支前缀", "Repair branch prefix")}</dt><dd><code>{maintenanceScope.branchPrefix}</code></dd>
            <dt>{tr("维护范围", "Maintenance scope")}</dt><dd>{pick(maintenanceScope.approvalSummary,
              maintenanceScope.approvalSummaryEn ?? maintenanceScope.approvalSummary)}</dd>
            <dt>{tr("交付动作", "Delivery actions")}</dt><dd>{maintenanceScope.actions.map(action => actionLabels.get(action) ?? action).join(pick("、", ", "))}</dd>
          </>}
        </>}
      </>}
    </dl>
    {policy && <>
      <p className="pp-auto-ai-hint">{maintenance
        ? tr("在本机 macOS 沙箱运行固定测试。修复前须失败并输出 KEYLINE_REGRESSION_FAILED，修复后须通过且无此标记。",
          "The fixed test runs in a local macOS sandbox. It must fail before the fix with KEYLINE_REGRESSION_FAILED, then pass without the marker.")
        : policy.autoPr
        ? tr("Issue 和审核内容来自外部。伙伴将修改代码并在本机运行测试，测试可能执行仓库脚本。允许的标签、专用分支推送和 PR 创建无需逐次确认。不会自动合并。",
          "Issues and reviews contain external input. The partner edits code and runs tests that can execute repository scripts locally. Labels, dedicated branch pushes and PR creation proceed without individual approval. No automatic merge.")
        : tr("伙伴会读取外部 Issue，分类后直接追加允许的标签。不会自动推送代码或创建 PR。",
          "The partner reads external issues, classifies them and adds allowed labels directly. Automatic pushes and PRs are off.")}</p>
      {onResume && <label className="pp-issue-check">
        <input type="checkbox" checked={flow.enabled === true} onChange={e => onResume(e.target.checked)} />
        {tr("保存后重新启用这条已暂停的规则", "Resume this paused rule after saving")}
      </label>}
      {flow.enabled === false && <p className="pp-auto-ai-hint">{tr("规则将保持暂停。要重新启用，请在此勾选并确认授权。",
        "The rule stays paused. To resume, select the option above and confirm authorization.")}</p>}
      <label className="pp-issue-check">
        <input type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)} />
        {tr("我已核对账号和范围，允许本机自动执行以上操作", "I have reviewed the account and authorize these actions on this computer")}
      </label>
    </>}
  </div>;
}

export function IssueDeliveryStatus({control, site, onOpenMatter}: {
  control: Controller; site?: string; onOpenMatter?: (id:string) => void;
}) {
  const {tr, formatDateTime} = useI18n();
  const [linkError, setLinkError] = useState("");
  const {inspection, error, busy, refresh} = control;
  const openLink = (url:string) => {
    setLinkError("");
    void invoke("agent_open_link",{url}).catch(e => setLinkError(String(e)));
  };
  const labels: Record<IssueJob["status"],string> = {
    queued: tr("排队中", "Queued"), running: tr("处理中", "Running"), testing: tr("测试中", "Testing"),
    delivering: tr("提交中", "Delivering"), review: tr("待审核", "In review"), blocked: tr("受阻", "Blocked"), done: tr("已完成", "Done"),
  };
  if (!busy && !error && !inspection?.warning && !inspection?.policy && !inspection?.jobs.length) return null;
  return <section className="pp-issue-delivery" aria-busy={busy}>
    <div className="pp-auto-label-row">
      <strong className="pp-auto-flat-switch-title">{tr("本机最近执行", "Recent activity on this computer")}</strong>
      <button type="button" className="pp-auto-inline-link" disabled={busy} onClick={() => void refresh()}>
        {busy ? tr("读取中…", "Loading…") : tr("刷新", "Refresh")}
      </button>
    </div>
    {(error || linkError || inspection?.warning) && <div role="alert" className="pp-auto-inline-error">{error || linkError || inspection?.warning}</div>}
    {inspection && !inspection.jobs.length && <div className="pp-auto-ai-hint">{tr("尚无执行记录。", "No runs yet.")}</div>}
    {inspection && !!inspection.jobs.length && <div className="pp-issue-jobs">
      {inspection.jobs.map(job => {
        const url = jobPrUrl(job, site);
        const repo = site && /^[\w-]+\/[\w.-]+$/.test(job.repo) ? site + "/" + job.repo : undefined;
        const issue = repo && Number.isSafeInteger(job.number) ? repo + "/issues/" + job.number : undefined;
        const sha = job.mergeSha && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(job.mergeSha) ? job.mergeSha : undefined;
        const commit = repo && sha ? repo + "/commit/" + sha : undefined;
        return <div key={job.id} className="pp-issue-job">
          <div className="pp-auto-label-row"><strong>{job.repo} #{job.number}</strong><span>{labels[job.status] ?? job.status}</span></div>
          <span>{job.message}</span>
          {job.localSyncPending && <span>{tr("已登记本地回流，待联测。", "Local sync is recorded and awaits integration testing.")}</span>}
          <div className="pp-auto-field-chips">
            <span className="pp-auto-ai-hint">{formatDateTime(job.updatedAt)}</span>
            {job.branch && <span>{job.branch}</span>}
            {job.taskId && onOpenMatter && <button type="button" className="pp-auto-inline-link" onClick={() => onOpenMatter(job.taskId!)}>{tr("查看任务", "Open task")}</button>}
            {issue && <button type="button" className="pp-auto-inline-link" onClick={() => openLink(issue)}>{tr("打开 Issue ↗", "Open issue ↗")}</button>}
            {url && <button type="button" className="pp-auto-inline-link" onClick={() => openLink(url)}>{tr("打开 PR ↗", "Open PR ↗")}</button>}
            {commit && sha && <button type="button" className="pp-auto-inline-link" onClick={() => openLink(commit)}>
              {tr("合并提交 {sha} ↗", "Merge commit {sha} ↗", {sha:sha.slice(0, 7)})}
            </button>}
            {(job.status === "blocked" || job.status === "review") && (
              <button type="button" className="pp-auto-inline-link" disabled={busy || !inspection.policy || !!inspection.warning}
                onClick={() => void refresh(job.id)}>
                {job.status === "blocked" ? tr("重试", "Retry") : tr("立即检查", "Check now")}
              </button>
            )}
          </div>
        </div>;
      })}
    </div>}
  </section>;
}
