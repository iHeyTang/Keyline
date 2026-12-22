import { useI18n } from "../shared/i18n";

/** Example prompts stay in the composer until the user sends them. */
export function FirstChatStarters({ onPrefill }: { onPrefill: (prompt: string) => void }) {
  const { tr } = useI18n();
  const examples = [
    {
      label: tr("认识我的伙伴", "Meet my partner"),
      prompt: tr("举三个你能帮我做的具体例子，告诉我每件事可以怎么开始。", "Give me three examples of how you can help me and how to get started with each one."),
    },
    {
      label: tr("整理一段会议记录", "Organize meeting notes"),
      prompt: tr(
        "把这段示例会议记录整理成待办清单，列出负责人和截止时间，标出还需要确认的地方。\n\n小林周三前整理客户反馈，小陈周五演示新版。下次评审时间还没定。",
        "Turn these sample notes into a checklist with owners, deadlines and open questions.\n\nSam will summarize customer feedback by Wednesday. Alex will demo the new version on Friday. The next review date is undecided.",
      ),
    },
    {
      label: tr("制定学习计划", "Plan a week of learning"),
      prompt: tr(
        "我每天有 20 分钟，想学会用手机拍好照片。请安排一周的练习，每天给我一个具体任务。",
        "I have 20 minutes a day to improve my phone photography. Give me a week of practice with one concrete activity per day.",
      ),
    },
  ];
  return <>
    <p>{tr("直接告诉我你想做什么，或选个例子，编辑后再发送。", "Tell me what you want to do, or choose an example to edit before sending.")}</p>
    <div className="pp-starter-chips">
      {examples.map(({ label, prompt }) => (
        <button key={label} type="button" className="pp-starter-chip" onClick={() => onPrefill(prompt)}>{label}</button>
      ))}
    </div>
  </>;
}
