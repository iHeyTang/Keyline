---
name: keyline-skills-ops
description: 搜索、安装、绑定、创建与同步更新 SkillHub 及 GitHub 上的 Keyline Agent Skills。
metadata:
  display-name: 技能接入与更新
---

# Keyline 技能接入与更新

当用户要求搜索、安装、绑定、创建或更新 Agent Skill（包括直接转发 SkillHub 安装提示词如 `@namespace/slug`、`skillhub.cn` 链接，或贴出 GitHub 技能仓库链接、本地技能目录）时，**直接调用 Keyline 原生技能 MCP 工具完成**，无需执行外部 `curl | bash` 或安装第三方 CLI。

## 1. 检索与安装外部技能

- `skill_list`：查看当前 Keyline 技能库中已安装的共享技能及上游状态（传 `includeLocal: true` 可同时发现本机 `~/.agents/skills` 等本地技能）。
- `skill_search_remote`：按关键词搜索 SkillHub（`skillhub.cn`）技能，或浏览指定 GitHub / Git 仓库中的技能目录。
- `skill_install`：直接从 SkillHub（`slug`、`@namespace/slug` 或 `skillhub.cn` URL）、GitHub/Git 链接或本地目录安装完整技能包（含 `SKILL.md` 及附属 `scripts/`、`references/`、`assets/`）。会自动记录上游来源、默认绑定给当前伙伴并立即同步至 `.agents/skills/`。

## 2. 读取、绑定与更新

- `skill_read`：按技能 `id`（及可选 `filePath`）读取已启用技能的 `SKILL.md` 或附属参考文档内容。
- `skill_bind`：为当前伙伴（或有 `partnerAdmin` 权限时为其他伙伴）开启或关闭某项已安装技能，并立即同步工作区 `.agents/skills/`。
- `skill_check_updates`：检查所有已追踪上游的 GitHub / SkillHub 技能是否有新版本。
- `skill_sync`：按 `id` 更新单个技能或传 `syncAll: true` 批量同步到最新上游版本，并自动刷新已绑定伙伴的工作区。

## 3. 自建与管理共享技能

具备 `partnerAdmin` 权限时：
- `skill_upsert`：直接创建/更新共享技能包（传 `sourceDir` 导入完整目录，或传 `id` + `description` + `instructions` + 可选 `files`）。
- `skill_manage`：全局启用、停用或删除自定义共享技能（删除需主人审批；系统内置技能默认开启且只读，不可停用、修改或删除）。

### 编写高质量 Skill 的规范

创建或优化自定义技能时，遵循以下结构与约定：
- **目录结构**：根目录必需 `SKILL.md`，附属资源按需放入 `scripts/`（可执行脚本）、`references/`（参考规范/Schema，按需读取）、`assets/`（模板或静态资源）。
- **Frontmatter**：`SKILL.md` 顶部使用 YAML frontmatter 声明小写连字符 `name`（即技能 ID）与清晰的 `description`（写清「做什么」以及「什么触发场景下使用」，可选 `metadata.display-name` 提供中文展示名）。
- **渐进披露**：`SKILL.md` 正文保持简洁（只保留核心流程、红线与触发判断），长参考资料与示例拆入 `references/`，避免把大量模板直接塞进主文档。
