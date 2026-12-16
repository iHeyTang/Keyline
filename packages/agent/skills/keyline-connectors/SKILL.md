---
name: keyline-connectors
description: 为 Keyline 伙伴原生接入微信、企业微信、飞书/Lark、钉钉、Reddit 或 Webhook，并管理私聊、群聊绑定与自动回复策略。
metadata:
  display-name: 外部渠道接入
---

# Keyline 外部渠道接入

当需要为伙伴接入微信（个人微信 iLink）、企业微信（智能机器人长连接）、飞书 / Lark、钉钉、Reddit 或 Webhook，或查询/调整私聊与群聊范围及自动回复策略时，**必须且只能通过原生连接器 MCP 工具完成**，严禁翻找 Keyline 源码、直接读写 `agent.sqlite` 或使用桌面操控去点设置界面。

> **按需工具包提示**：若当前工具列表未直接挂载 `connector_*`，先调用 `keyline_toolset_help({ toolset: "connectors" })` 查看签名，再用 `keyline_toolset_read` / `keyline_toolset_exec` 当轮直接调用；若缺少 `partner_admin` 权限，先调 `boss_request_capability({ capability: "partner_admin", ... })`。

## 1. 可用原生工具

- 查看现有连接与会话：`connector_list`、`connector_list_chats`
- 扫码接入：`connector_qr`（`action: "begin" | "poll"`）
- 凭证配置、绑定与测试：`connector_upsert`（支持新建与仅传 `bindingId` 局部更新策略）、`connector_test`、`connector_delete`

## 2. 扫码接入渠道（个人微信 / 飞书 / 钉钉）

适用于 `wechat`、`feishu`、`dingtalk`（首次新建接入）：
1. 在当前对话直接调用 `connector_qr({ action: "begin", platform, agentId })`（无需后台立项）。
2. 将工具返回的 `cardSnippet`（`type: "connector_qr"`）**原样输出**在回复里。Keyline 会在对话气泡中直接渲染高清二维码并自动轮询授权结果，完成后自动绑定并启动连接。
3. 切勿只贴原始链接或让用户手动去菜单里配置。
4. **飞书防重复建机器人红线**：`connector_qr({ action: "begin", platform: "feishu" })` 会注册一个全新的飞书机器人应用。若目标伙伴或组织已经接入飞书机器人，只是需要**开通文档/知识库权限、做个人身份扫码授权（User OAuth）或联动 `lark-cli` / 官方飞书 MCP**，**严禁再次调用 `connector_qr`**，应改用 `feishu` 工具包中的 `feishu_workspace_status`、`feishu_oauth({ action: "begin" })` 或 `feishu_bridge_sync` 复用现有机器人。

## 3. 凭证配置渠道（企业微信 / 手动 Token / Webhook）

适用于 `wecom`（企业微信智能机器人长连接）、`reddit`、`webhook` 或需手动提供 App/Bot 凭证的场景：
1. 在当前对话简洁引导用户提供必要凭证（例如企业微信管理后台 → 智能机器人 → API 模式 → 长连接获取 Bot ID 与 Secret）。
2. 拿到凭证后直接调用 `connector_upsert` 保存配置，再调用 `connector_test` 验证连通性并向用户反馈结果。

## 4. 调整群聊/私聊与回复策略

- 使用 `connector_list` / `connector_list_chats` 确认目标连接与会话标识；
- 使用 `connector_upsert`（传入 `bindingId` 与策略字段）更新绑定伙伴、允许会话范围或自动回复策略；
- 停用或移除连接使用 `connector_delete`（高风险动作会自动触发原生审批确认）。
