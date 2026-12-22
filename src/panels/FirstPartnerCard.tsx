import { useMemo, type ReactNode } from "react";
import {
  FIRST_PARTNER_APPEARANCES, firstPartnerAvatar, firstPartnerValidationError, type FirstPartnerDraft,
} from "../../packages/agent/first-partner.ts";
import { KEYLINE_RUNTIME } from "../../packages/agent/runtime-catalog.ts";
import type { RuntimeProviderRecord } from "../../packages/agent/protocol.ts";
import { useI18n } from "../shared/i18n";
import { PartnerAvatar } from "./PartnerAvatar";
import { RuntimeEngineIcon } from "./RuntimeEngineIcon";
import { providerDisplayLabel } from "./runtime-provider-picker";

export interface FirstPartnerEngine {
  provider: RuntimeProviderRecord | typeof KEYLINE_RUNTIME;
  unverified?: boolean;
}

export function FirstPartnerCard({ draft, engine, engineInfo, workspaceName, onEdit, onChangeEngine, onConfirm }: {
  draft: FirstPartnerDraft;
  engine: FirstPartnerEngine;
  engineInfo: ReactNode;
  workspaceName?: string;
  onEdit: (draft: FirstPartnerDraft) => void;
  onChangeEngine: () => void;
  onConfirm: () => void;
}) {
  const { tr, locale } = useI18n();
  const appearances = useMemo(() => FIRST_PARTNER_APPEARANCES.map(item => ({
    ...item, avatar: firstPartnerAvatar(item.id),
  })), []);
  const issue = firstPartnerValidationError(draft, locale);
  const builtin = engine.provider.id === KEYLINE_RUNTIME.id;
  return <>
    <h1>{tr("创建你的第一位伙伴", "Create your first partner")}</h1>
    <p>{workspaceName
      ? tr("伙伴将加入「{name}」，创建后仍可调整。", "Your partner will join {name}. You can edit it later.", { name: workspaceName })
      : tr("确认后在这台电脑上创建，随时可以修改。", "Confirm to create a partner on this computer. You can make changes anytime.")}</p>
    <div className="kl-partner-card">
      <div className="kl-partner-looks" role="group" aria-label={tr("选择伙伴形象", "Choose an appearance")}>
        {appearances.map(({ id, zh, en, avatar }) => (
          <button type="button" key={id} aria-label={tr(zh, en)} title={tr(zh, en)}
            aria-pressed={draft.appearanceId === id} onClick={() => onEdit({ ...draft, appearanceId: id })}>
            <PartnerAvatar mofliConfig={avatar.mofli} size="lg" />
            {draft.appearanceId === id && <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16">
              <circle cx="8" cy="8" r="8" fill="currentColor" />
              <path d="m4.5 8 2.3 2.5 4.7-5" stroke="var(--keyline-surface-canvas)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" fill="none" />
            </svg>}
          </button>
        ))}
      </div>
      <div className="kl-partner-fields">
        <label>{tr("伙伴名称", "Name")}
          <input className="kl-start-field" required maxLength={120} value={draft.name}
            onChange={e => onEdit({ ...draft, name: e.target.value })} />
        </label>
        <label>{tr("角色", "Role")}
          <input className="kl-start-field" required maxLength={80} value={draft.roleTitle}
            onChange={e => onEdit({ ...draft, roleTitle: e.target.value })} />
        </label>
        <label>{tr("职责", "Responsibilities")}
          <textarea className="kl-start-field" required rows={2} maxLength={1024} value={draft.description}
            onChange={e => onEdit({ ...draft, description: e.target.value })} />
        </label>
      </div>
      {issue && <p role="alert">{issue}</p>}
      <div className="kl-partner-engine">
        <RuntimeEngineIcon provider={engine.provider} size={20} />
        <strong>{providerDisplayLabel(engine.provider)}</strong>
        <button type="button" onClick={onChangeEngine}>
          {builtin ? tr("改用本机 CLI", "Use a local CLI") : tr("更换引擎", "Change runtime")}
        </button>
      </div>
      <div className="kl-partner-info">{engineInfo}</div>
    </div>
    <button type="button" className="kl-start-primary" disabled={Boolean(issue)} onClick={onConfirm}>
      {tr("确认创建", "Confirm creation")}
    </button>
  </>;
}
