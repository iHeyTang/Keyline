import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSkill } from "../../skills.ts";
import type { PluginSkillSource } from "../../plugins/plugin-skills.ts";

const skills = [
  { id: "lark-shared", title: "飞书身份与权限" },
  { id: "lark-im", title: "消息与原话题回复",
    actionIds: ["bot.topics", "bot.lookup", "bot.attachment", "bot.thread", "bot.reply", "user.messages", "user.lookup"] },
  { id: "lark-base", title: "多维表格与视图",
    actionIds: ["bot.schema", "bot.rows", "bot.update", "user.schema", "user.rows", "user.update"] },
  { id: "lark-doc", title: "云文档检索与阅读",
    actionIds: ["user.search", "bot.read", "user.read"] },
  { id: "lark-wiki", title: "知识库与节点", actionIds: ["bot.wiki", "user.wiki"] },
  { id: "lark-drive", title: "云盘与文件夹", actionIds: ["bot.drive", "user.drive"] },
];

// Source imports sit beside the skill directories. In a packaged app import.meta.url
// points at agent-runner.mjs, beside the plugin-skills resource directory.
function loadSkills(): PluginSkillSource[] {
  const root = ["./plugin-skills/feishu-skills/", "./feishu-skills/"]
    .map(path => fileURLToPath(new URL(path, import.meta.url)))
    .find(path => {
      // Node's permission model can reject even a directory existence check.
      try { return existsSync(path); } catch { return false; }
    });
  if (!root) return [];
  return skills.flatMap(({ id, title, actionIds }) => {
    const directory = join(root, id);
    try {
      const doc = parseSkill(readFileSync(join(directory, "SKILL.md"), "utf8"), "builtin");
      if (doc.id !== id) throw new Error("Skill ID mismatch");
      return [{ id, title, description: doc.description, instructions: doc.instructions, directory,
        ...(actionIds ? { actionIds } : {}) }];
    } catch {
      // A damaged optional guide must not prevent existing connector accounts loading.
      console.warn(`Unable to load bundled Feishu skill: ${id}`);
      return [];
    }
  });
}

export const feishuSkills = loadSkills();
