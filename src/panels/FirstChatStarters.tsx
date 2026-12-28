import { useI18n } from "../shared/i18n";
import { useLiveLauncherCombo } from "./QuickStartGuideCard";

function CardIcon({ kind }: { kind: "partner" | "tool" | "project" | "task" }) {
  if (kind === "partner") {
    return (
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="6.2" cy="5.5" r="2.2" />
        <path d="M2.2 13a4 4 0 0 1 8 0" />
        <circle cx="11.5" cy="6.2" r="1.6" />
      </svg>
    );
  }
  if (kind === "tool") {
    return (
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2.2" y="2.2" width="5" height="5" rx="1.2" />
        <rect x="8.8" y="2.2" width="5" height="5" rx="1.2" />
        <rect x="2.2" y="8.8" width="5" height="5" rx="1.2" />
        <path d="M11.3 9.2v4.2M9.2 11.3h4.2" />
      </svg>
    );
  }
  if (kind === "project") {
    return (
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M2 4.3A1.3 1.3 0 0 1 3.3 3h3l1.3 1.5h5.1A1.3 1.3 0 0 1 14 5.8v6.2a1.3 1.3 0 0 1-1.3 1.3H3.3A1.3 1.3 0 0 1 2 12V4.3Z" />
      </svg>
    );
  }
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2.2" y="2.4" width="11.6" height="11.2" rx="2.2" />
      <path d="m5.2 8 1.9 1.9 3.7-3.8" />
    </svg>
  );
}

/**
 * First-landing empty chat stage: zero-blocking 4-core starter cards that show
 * Keyline's distinct capabilities directly as ready-to-try actions.
 * Nothing auto-sends; every action prefills or opens a cancellable dialog.
 */
export function FirstChatStarters({
  onPrefill,
  onCreateMicroTool,
  onCreateProject,
  onCreateTask,
  onStartTour,
  onOpenDesktopGuide,
}: {
  onPrefill: (prompt: string) => void;
  onCreateMicroTool?: (brief: string) => void;
  onCreateProject?: () => void;
  onCreateTask?: (initialText: string) => void;
  onStartTour?: () => void;
  onOpenDesktopGuide?: () => void;
}) {
  const { tr } = useI18n();
  const launcherCombo = useLiveLauncherCombo(true);
  const comboLabel = [launcherCombo.prefix, launcherCombo.keys.join(" + ")].filter(Boolean).join(" ");

  const meetingPrompt = tr(
    "把这段示例会议记录整理成待办清单，列出负责人和截止时间，标出还需要确认的地方。\n\n小林周三前整理客户反馈，小陈周五演示新版。下次评审时间还没定。",
    "Turn these sample notes into a checklist with owners, deadlines, and open questions.\n\nSam will summarize customer feedback by Wednesday. Alex will demo the new version on Friday. The next review date is undecided.",
  );

  const toolBrief = tr(
    "帮我做一个「周会行动项清单」本地小工具：支持勾选完成状态、按负责人筛选、添加新事项并自动保存进度，方便我下周打开直接接着用。",
    "Build a local \"Weekly Action Checklist\" Micro-Tool with checkable items, owner filtering, quick add, and saved progress so I can reopen it anytime.",
  );

  const taskPrompt = tr(
    "帮我调研并整理一份「下周上线前核对清单」，分模块列出检查项与风险点，输出成清晰的 Markdown 交付文档。",
    "Prepare a pre-release checklist for next week grouped by area with key risks, and deliver it as a clear Markdown document.",
  );

  const cards = [
    {
      kind: "partner" as const,
      tag: tr("伙伴 · 直接对话", "Partner · Chat"),
      title: tr("先整理一段会议记录", "Organize sample meeting notes"),
      desc: tr("你的专属伙伴立刻帮你梳理，记住偏好并持续沉淀上下文", "Your dedicated Partner organizes this right away and remembers your context"),
      onClick: () => onPrefill(meetingPrompt),
    },
    {
      kind: "tool" as const,
      featured: true,
      tag: tr("工具 · Keyline 特色", "Tool · Keyline Signature"),
      title: tr("做成 0-Token 本地小工具", "Turn a checklist into a 0-Token Tool"),
      desc: tr("收进工具台或独立小窗，下次打开直接接着用不重聊", "Save to Tools and reopen anytime without re-prompting"),
      onClick: () => (onCreateMicroTool ? onCreateMicroTool(toolBrief) : onPrefill(toolBrief)),
    },
    {
      kind: "project" as const,
      tag: tr("项目 · 长期上下文", "Project · Shared Context"),
      title: tr("建一个项目沉淀资料库", "Create a Project with a Wiki"),
      desc: tr("独立目录与 AGENTS.md，背景规则以后不用重复交代", "Dedicated folder & Wiki rules shared across tasks"),
      onClick: () => (onCreateProject
        ? onCreateProject()
        : onPrefill(tr("我想为你新建一个长期工作项目，请帮我规划项目目录结构和初始 AGENTS.md 规则。", "Help me plan a Project folder structure and starter AGENTS.md rules."))),
    },
    {
      kind: "task" as const,
      tag: tr("任务 · 后台交付", "Task · Background Delivery"),
      title: tr("派一项后台追踪任务", "Dispatch a background Task"),
      desc: tr("复杂事转后台多步推进，过程可查、关键步等你审批", "Multi-step execution with traceable deliverables & approvals"),
      onClick: () => (onCreateTask ? onCreateTask(taskPrompt) : onPrefill(taskPrompt)),
    },
  ];

  return (
    <div className="kl-fc-wrap">
      <p className="kl-fc-sub">
        {tr(
          "直接打字就能开聊，或挑一个场景感受 Keyline 的四个核心：",
          "Start typing right away, or try one of Keyline’s four core workflows:",
        )}
      </p>
      <div className="kl-fc-grid" role="group" aria-label={tr("四个核心场景示例", "Four core starter scenarios")}>
        {cards.map((card) => (
          <button
            key={card.kind}
            type="button"
            className="kl-fc-card"
            data-featured={card.featured || undefined}
            onClick={card.onClick}
          >
            <div className="kl-fc-card-head">
              <span className="kl-fc-tag">
                <CardIcon kind={card.kind} />
                <span>{card.tag}</span>
              </span>
              <span className="kl-fc-arrow" aria-hidden="true">→</span>
            </div>
            <span className="kl-fc-title">{card.title}</span>
            <span className="kl-fc-desc">{card.desc}</span>
          </button>
        ))}
      </div>
      {(onStartTour || onOpenDesktopGuide) && (
        <div className="kl-fc-foot">
          {onStartTour && (
            <button type="button" className="kl-fc-link" onClick={onStartTour}>
              {tr("30 秒指认工作台入口", "30s Sidebar Tour")}
            </button>
          )}
          {onStartTour && onOpenDesktopGuide && <span className="kl-fc-sep" aria-hidden="true">·</span>}
          {onOpenDesktopGuide && (
            <button type="button" className="kl-fc-link" onClick={onOpenDesktopGuide}>
              <span>{tr("桌面随时呼出", "Summon anywhere")}</span>
              <kbd className="qs-key" data-wide={comboLabel.length > 1 || undefined}>{comboLabel}</kbd>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
