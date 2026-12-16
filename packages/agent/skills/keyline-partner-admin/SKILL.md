---
name: keyline-partner-admin
description: 创建、编辑、招募与升级 Keyline 专业伙伴，包含 Mofli 视觉形象设计（颜色、材质、基底与饰品）以及共享技能库、外部 MCP 服务与预置工作区文件装配。
metadata:
  display-name: 伙伴创建与编辑
---

# Keyline 伙伴创建与编辑

当你拥有 `partnerAdmin` 权限，且用户要求**创建、招募、编辑、升级伙伴或修改伙伴形象/配色/材质/配置**时，不要只写一段空泛提示词，应按本流程通过共享能力目录与形象规范完整装配。完整的 Mofli 色板、材质、轮廓与 46 件饰品目录见 `references/mofli-appearance.md`。

> **按需工具包提示**：若当前工具列表未直接挂载 `team_upsert_agent` / `runtime_list_providers` / `mcp_server_*` / `skill_upsert`，先调用 `keyline_toolset_help({ toolset: "partner_admin" })`（技能管理用 `toolset: "skills_admin"`）查看签名，再用 `keyline_toolset_read` / `keyline_toolset_exec` 当轮直接调用，无需重启会话；若提示缺少 `partner_admin` 权限，则先调 `boss_request_capability({ capability: "partner_admin", ... })`。

## 1. 先盘点现有团队与共享能力目录

调用以下只读工具摸清现状，避免重复建设与团队形象撞色：
- `team_list_agents`：查看当前组织已有伙伴的 `id`、职责、当前引擎/模型（`runtimeProviderId` / `model` / `fallbackRuntimeProviderIds`）与 Mofli 配色/材质（`color` / `material`），编辑时定位目标 `id`，新建时规划差异化视觉辨识度。
- `runtime_list_providers`：查看本机已安装/可用的底层执行引擎（如 `rt:codex`、`rt:claude`、`rt:gemini`、`rt:agy` 等）、健康/额度状态、当前默认模型以及各引擎实时可用的模型 ID 列表（`models[].id` 与 `displayName`）。
- `skill_read({ includeLocal: true })`（省略 `id` 即列出共享技能库及本机 `~/.agents/skills` 等可复用技能）。
- `mcp_server_list`：查看已注册的外部 MCP 服务。
- `keyline_list_tools`：查看已注册的 Keyline 微工具与内置工具。

## 2. 按需沉淀缺失的共享技能与外部 MCP

- 若缺少所需领域规范或标准作业流程，先调 `skill_upsert` 沉淀可复用的共享技能包（`description` 写清触发场景、`SKILL.md` 保持精炼、长参考与脚本按渐进披露放入 `references/` / `scripts/` / `assets/`）。
- 若需要通用外部 MCP 服务（stdio / http），先调 `mcp_server_upsert` 注册，必要时调 `mcp_server_test` 验证连通性；清理无效服务用 `mcp_server_delete`。

## 3. 创建或编辑伙伴（`team_upsert_agent`）

### 新建伙伴（省略 `id`）
- 必须提供 `name`、`description`、`systemPrompt`，并按需填写 `roleTitle`、`defaultCwd`、`workspacePolicy`。
- **主动设计视觉形象（`appearance`）**：参照 `references/mofli-appearance.md`，结合角色职责与现有队友配色设计独特外观，**切勿留空成默认墨黑哑光**：
  - `color`：优先选彩色（`bleu` / `turquoise` / `vert` / `violet` / `orange` / `ambre` / `rouge` / `rose` / `brun`），尽量避开 `team_list_agents` 中已占用的主色。
  - `material`：按角色气质挑选触感材质（`ceramic` / `clay` / `vinyl` / `fluffy` / `felt` / `velvet` / `paper`）。
  - `skin`、`eyes`、`temperament` 与 1–3 件贴合职业的 `accessories`（同部位不叠加，详见 `references/mofli-appearance.md`）。
- 精准勾选 `skillIds`（只填所需自定义业务技能；系统内置技能已自动开启，无需写入 `skillIds`）、`extensionIds` 与 `mcpServerIds`，必要时通过 `seedFiles` 预置脚手架或模板。

### 编辑既有伙伴（传入目标 `id`）
- `team_upsert_agent` 传入 `id` 时支持**安全局部更新**：未传的 `name`、`description`、`systemPrompt`、`defaultCwd`、`workspacePolicy`、`memoryMode`、`skillIds`、`avatar` 均自动保留原值，切勿为了改某一项而凭空重写整段提示词。
- **切换底层引擎、模型或备选引擎（单个或批量）**：
  - **严禁使用桌面 GUI / CUA 点击 Keyline 设置界面或直接操作 SQLite**，必须走原生 MCP 工具链：`runtime_list_providers` → `team_upsert_agent` → `team_list_agents` 回读验证。
  - 先调用 `runtime_list_providers` 确认目标 `runtimeProviderId` 与精确 `models[].id`（例如区分 Google 系的 `rt:gemini`（Gemini CLI）与 `rt:agy`（Antigravity CLI），通过 `models` 清单核对用户口述的模型名称与推理档位对应的真实 ID，如 `gemini-4-neon-xhigh`）。
  - 调用 `team_upsert_agent({ id, runtimeProviderId, model, fallbackRuntimeProviderIds })` 局部更新；若仅切换 `runtimeProviderId` 且不指定 `model`，旧引擎的模型覆盖会自动清除；传 `model: ""` 可清空模型覆盖以沿用该 CLI 默认模型。
- 若仅调整职责、技能、引擎或目录：**不传 `appearance`**，保持原有形象不变。
- 若用户要求换造型、换颜色、换材质或增减配饰：查阅 `references/mofli-appearance.md`，传入 `id` 与需更新的 `appearance` 字段（如 `{ id, appearance: { color: "orange", material: "fluffy", accessories: ["beret", "round-glasses"] } }`）。

### 动态组织变量红线
- 编写或更新 `systemPrompt` 时切勿硬编码当前组织名称（组织可随时改名，运行时已自动注入所属组织并支持动态变量 `{{org_name}}` / `{{org_mission}}`）；如需指代所属组织，统一写 `{{org_name}}` 或「本组织」。

## 4. 环境检查与交付

- 检查新伙伴或新增能力依赖的本机 CLI 工具（如 `ffmpeg`、`node`、`python3`、`glab` 等）是否就绪，缺失项明确提示用户。
- 向用户清晰列出本次新建/变更的伙伴形象配色与材质（`appearance.summary`）、已绑定技能、工具、MCP 服务或预置工作区文件，并在回复末尾附上 `team_upsert_agent` 返回的 `keyline-card`（`type: "partner"`）交互卡片，方便用户一键跳转对话。
