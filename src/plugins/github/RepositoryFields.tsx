import { CapsuleSelect } from "../../../packages/ui/index.js";
import { useI18n } from "../../shared/i18n";
import type { AutomationFieldsProps } from "../automation-fields";
import { watcherAccounts } from "./watcher.ts";
import { repositoryAccount } from "./automation.ts";

export function RepositoryFields({ advanced, source, setSource, endpoints }: AutomationFieldsProps) {
  const { tr } = useI18n();
  if (advanced) return null;
  const accounts = watcherAccounts(endpoints);
  const selected = repositoryAccount(source, endpoints);
  const value = source?.kind === "github_repo" ? source : { kind: "github_repo" as const, endpointId: "", repo: "" };
  return (
    <div className="pp-auto-modal-grid">
      <input className="pp-onboard-input" value={value.repo}
        placeholder={tr("仓库地址，例如 owner/repo", "Repository, e.g. owner/repo")}
        onChange={e => setSource({ ...value, repo: e.target.value, endpointId: value.endpointId || selected?.id || "" })} />
      <CapsuleSelect aria-label={tr("GitHub 账号", "GitHub account")} className="pp-onboard-select" variant="compact"
        selectedLabel={selected?.label || tr("选择 GitHub 连接", "Select GitHub connection")}
        value={selected?.id ?? ""} onChange={e => setSource({ ...value, endpointId: e.target.value })}>
        <option value="" disabled>{tr("选择 GitHub 连接", "Select GitHub connection")}</option>
        {accounts.map(ep => <option key={ep.id} value={ep.id}>{ep.label}</option>)}
      </CapsuleSelect>
    </div>
  );
}
