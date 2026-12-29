import { SkillsManagerPanel, type SkillsManagerPanelProps } from "../shared/SkillsManagerPanel";

export default function AgentSkills(
  props: Pick<
    SkillsManagerPanelProps,
    "onDiscover" | "focusSkillId" | "onConsumeFocusSkill" | "projects" | "onOpenProjectSkills"
  >,
) {
  return <SkillsManagerPanel mode="global" {...props} />;
}
