import { useMemo, useState, type ReactNode } from "react";
import {
  FIRST_PARTNER_APPEARANCES, defaultFirstPartner, firstPartnerAvatar, firstPartnerValidationError, type FirstPartnerDraft,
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
  onEdit: (changes: Partial<FirstPartnerDraft> & { suggestedName?: string }) => void;
  onChangeEngine: () => void;
  onConfirm: () => void;
}) {
  const { tr, locale } = useI18n();
  const appearances = useMemo(() => FIRST_PARTNER_APPEARANCES.map(item => ({
    ...item, avatar: firstPartnerAvatar(item.id),
  })), []);
  const selected = appearances.find(item => item.id === draft.appearanceId);
  const defaults = defaultFirstPartner(locale);
  const presets = [
    { label: tr("通用", "General"), name: defaults.name, text: defaults.description },
    { label: tr("工作", "Work"), name: tr("工作伙伴", "Work Partner"), text: tr(
      "帮我整理会议记录、列出待办事项，跟进空间里的工作进度。",
      "Turn meeting notes into action items and help me track progress across Spaces.",
    ) },
    { label: tr("生活", "Life"), name: defaults.name, text: tr(
      "帮我安排一周的晚餐、列购物清单，计划周末出游。",
      "Plan my dinners for the week, make shopping lists and suggest weekend trips.",
    ) },
    { label: tr("学习", "Study"), name: tr("小先生", "Study Buddy"), text: tr(
      "帮我制定学习计划，用例子讲清难点，出几道题帮我复习。",
      "Make a study plan, explain tricky ideas with examples and quiz me as I go.",
    ) },
    { label: tr("创作", "Create"), name: tr("点子王", "Muse"), text: tr(
      "陪我想选题、搭提纲，帮我润色文字，保留我的表达风格。",
      "Brainstorm ideas, outline drafts and polish my writing while keeping my voice.",
    ) },
  ];
  const nameOptions = [...new Set(presets.map(preset => preset.name))];
  const [customRequest, setCustomRequest] = useState<{ description: string; suggestedName: string }>();
  const usingPreset = presets.some(preset => preset.text === draft.description);
  const choosePreset = (description: string, suggestedName: string) => {
    if (!usingPreset && draft.description.trim()) {
      setCustomRequest({ description: draft.description, suggestedName: draft.name });
    }
    onEdit({ description, suggestedName });
  };
  const issue = firstPartnerValidationError(draft, locale);
  const builtin = engine.provider.id === KEYLINE_RUNTIME.id;
  return <>
    <header className="kl-partner-welcome">
      {selected && <PartnerAvatar mofliConfig={selected.avatar.mofli} size="hero" />}
      <div>
        {workspaceName && <span>{tr("为「{name}」创建你的 AI 伙伴", "Create your AI Partner for {name}", { name: workspaceName })}</span>}
        <h1>{tr("先认识你的 AI 伙伴", "Meet your AI Partner")}</h1>
        <p>{tr(
          "以后有事直接找它；需要分场景整理资料、按空间切换引擎或接入飞书等外部渠道时，随时在空间与渠道中配置。",
          "Start every task here. Organize long-term context in Spaces, override runtimes per Space, or connect external channels anytime.",
        )}</p>
      </div>
    </header>
    <div className="kl-partner-card">
      <div className="kl-partner-looks" role="group" aria-label={tr("选择伙伴形象", "Choose an appearance")}>
        {appearances.map(({ id, zh, en, avatar }) => (
          <button type="button" key={id} data-appearance={id} aria-label={tr(zh, en)}
            aria-pressed={draft.appearanceId === id} onClick={() => onEdit({ appearanceId: id })}>
            <PartnerAvatar mofliConfig={avatar.mofli} size="lg" />
            {draft.appearanceId === id && <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16">
              <circle cx="8" cy="8" r="8" fill="currentColor" />
              <path d="m4.5 8 2.3 2.5 4.7-5" stroke="var(--keyline-surface-canvas)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" fill="none" />
            </svg>}
          </button>
        ))}
      </div>
      <div className="kl-partner-fields">
        <div className="kl-partner-name">
          <label htmlFor="first-partner-name">{tr("伙伴名称", "Name")}</label>
          <div className="kl-partner-presets" role="group" aria-label={tr("备选名称", "Suggested names")}>
            {nameOptions.map(name => (
              <button key={name} type="button" aria-pressed={draft.name.trim() === name}
                onClick={() => onEdit({ name })}>{name}</button>
            ))}
          </div>
          <input id="first-partner-name" className="kl-start-field" required maxLength={120} value={draft.name}
            placeholder={tr("选一个名字，或自己输入", "Pick a name or type your own")}
            onChange={e => onEdit({ name: e.target.value })} />
        </div>
        <div>
          <div className="kl-partner-question">
            <label htmlFor="first-partner-help">{tr("你希望它帮你做什么？", "What would you like help with?")}</label>
            {customRequest && usingPreset && <button type="button" onClick={() => onEdit(customRequest)}>
              {tr("恢复我的内容", "Restore my text")}
            </button>}
          </div>
          <div className="kl-partner-presets" role="group" aria-label={tr("常用场景", "Common uses")}>
            {presets.map(({ label, name, text }) => (
              <button key={label} type="button" aria-pressed={draft.description === text}
                onClick={() => choosePreset(text, name)}>{label}</button>
            ))}
          </div>
          <textarea id="first-partner-help" className="kl-start-field" required rows={2} maxLength={1024} value={draft.description}
            placeholder={tr("选择上面的场景，或写下自己的想法", "Choose a suggestion or write your own")}
            onChange={e => onEdit({ description: e.target.value })} />
        </div>
      </div>
      {issue && <p role="alert">{issue}</p>}
      <div className="kl-partner-engine">
        <RuntimeEngineIcon provider={engine.provider} size={20} />
        <strong>{providerDisplayLabel(engine.provider)}</strong>
        <button type="button" onClick={onChangeEngine}>
          {builtin ? tr("改用其他 AI 工具", "Use another AI tool") : tr("更换引擎", "Change runtime")}
        </button>
      </div>
      {engineInfo && <div className="kl-partner-info">{engineInfo}</div>}
    </div>
    <button type="button" className="kl-start-primary" disabled={Boolean(issue)} onClick={onConfirm}>
      {tr("确认创建", "Confirm creation")}
    </button>
  </>;
}
