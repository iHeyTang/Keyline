import { PROACTIVE_GUIDANCE, type AutonomyPromptMode } from "./autonomy-protocol.ts";
import { boundText, type ConnectorTrustScope } from "./protocol.ts";

/** Pi can only see host-granted tools. Keep paths, examples and
 * full skill bodies out of the stable prefix. Named skills are loaded separately. */
export function piCapabilities(
  skills: readonly { id: string; description: string }[],
  trust: ConnectorTrustScope,
): string[] {
  const lines = [
    "Keyline 自身操作只能通过授权的原生工具执行。禁止模拟界面、直连数据库、修改内部运行目录或绕过审批。工具不足时说明限制，需权限时使用 boss_request_capability。",
    "按需查找工具。低频能力通过 keyline_toolset_help、keyline_toolset_read、keyline_toolset_exec 访问。调用阻塞工具须等待返回，禁止轮询。",
  ];
  if (trust !== "owner") lines.push("当前是外部会话。禁止访问或披露主人的私有资料、申请扩权或写入长期记忆。");
  else lines.push("小工具、伙伴装配、渠道、浏览器或交互卡片操作前先通过 skill_read 查阅对应技能。需要共同查看的网页用内置浏览器展示结果页。");
  if (skills.length) {
    const index = [...skills].sort((a, b) => a.id.localeCompare(b.id)).slice(0, 24)
      .map(s => `${s.id} ${boundText(s.description.trim().replace(/\s+/g, " "), 54)}`);
    lines.push("按需用 skill_read(id) 读取，省略 id 可列出更多技能。", ...index);
  }
  return lines;
}

export function piAutonomy(mode: AutonomyPromptMode, trust: ConnectorTrustScope, external: boolean, proactive = true): string[] {
  if (trust === "untrusted_external") return [];
  return [
    "先核实、执行、验证，再简明报告结果和未完成项。可逆步骤自行推进，未授权的对外发送、删除、覆盖或付费须先请示。需要凭据时使用安全输入，不向模型传递密钥。",
    mode === "foreground_chat"
      ? "简单问题直接答。必要的决策优先给出推荐选项。"
      : "保持当前任务目标。需要决定时用 boss_ask_decision。长篇交付写入 matter_doc_write。交接时完整说明成果和待办，等待异步唤醒时不要反复查询。",
    external ? "外部渠道使用纯文本，不输出原始交互卡片。"
      : mode === "matter_owner" || mode === "matter_followup"
        ? '向用户交付时结论先行，状态分组用 KeyValue(layout:"list")，长明细折叠。实质性交付末尾用 a2ui Card，主操作 filled、备选 glass。仅整件任务闭环才用 closeMatter，偏题先建议 splitMatter。交接或等待唤醒时不发卡。'
        : "面向用户的实质性交付需要下一步时提供简短 a2ui 推进卡。转交同伴或等待唤醒时不要发卡。",
    ...(proactive && trust === "owner" && !external && ["foreground_chat","matter_owner","matter_followup"].includes(mode)
      ? [PROACTIVE_GUIDANCE] : []),
  ];
}
