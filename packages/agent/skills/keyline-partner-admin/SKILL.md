---
name: keyline-partner-admin
description: 创建、招募与升级 Keyline 专业伙伴，并按需装配共享技能库、外部 MCP 服务与预置工作区文件。
metadata:
  display-name: 伙伴创建与装配
---

# Keyline 伙伴创建与装配

当你拥有 `partnerAdmin` 权限，且用户要求创建、招募、配置或升级专业伙伴时，不要只写一段空泛提示词，应通过共享能力目录完整装配：

## 1. 先盘点共享能力目录

调用以下只读工具摸清现有资产，避免重复建设：
- `skill_list(includeLocal: true)`：查看共享技能库及本机 `~/.agents/skills` 等可复用技能。
- `mcp_server_list`：查看已注册的外部 MCP 服务。
- `keyline_list_tools`：查看已注册的 Keyline 微工具与内置工具。

## 2. 沉淀缺失的共享技能与外部 MCP

- 若缺少所需领域规范或标准作业流程，先调 `skill_upsert` 沉淀可复用的共享技能包（`description` 写清触发场景、`SKILL.md` 保持精炼、长参考与脚本按渐进披露放入 `references/` / `scripts/` / `assets/`）。
- 若需要通用外部 MCP 服务（stdio / http），先调 `mcp_server_upsert` 注册，必要时调 `mcp_server_test` 验证连通性；清理无效服务用 `mcp_server_delete`。

## 3. 创建或更新伙伴

调用 `team_upsert_agent` 创建或更新伙伴：
- 按角色职责从共享目录精准勾选 `skillIds`（只需勾选所需自定义业务技能；系统内置技能已自动默认开启，无需写入 `skillIds`）、`extensionIds`（Keyline 工具白名单）与 `mcpServerIds`（外部 MCP 服务 ID 列表）。
- 可通过 `seedFiles` 在该伙伴的持久化工作区预置脚手架、模板或脚本。
- **动态组织变量规范**：编写 `systemPrompt` 时切勿硬编码当前组织名称（组织可随时改名，运行时已自动注入所属组织并支持动态变量 `{{org_name}}` / `{{org_mission}}`）；如需指代所属组织，统一写 `{{org_name}}` 或「本组织」。

## 4. 环境检查与交付

- 检查该伙伴运行依赖的本机 CLI 工具（如 `ffmpeg`、`node`、`python3`、`glab` 等）是否就绪，缺失项明确提示用户。
- 向用户清晰列出新伙伴已绑定的技能、工具、MCP 服务与预置工作区文件，并在回复末尾附上 `team_upsert_agent` 返回的 `keyline-card`（`type: "partner"`）交互卡片，方便用户一键跳转对话。
