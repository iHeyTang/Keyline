import { SkillsManagerPanel, type SkillsManagerPanelProps } from "../shared/SkillsManagerPanel";

export default function AgentSkills(props: Pick<SkillsManagerPanelProps, "onDiscover" | "focusSkillId" | "onConsumeFocusSkill">) {
  return <SkillsManagerPanel mode="global" {...props} />;
}
