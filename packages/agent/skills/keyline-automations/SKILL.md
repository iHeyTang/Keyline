---
name: keyline-automations
description: 创建与管理 Keyline 定时任务、文件夹监听、闪派快捷指令/Playbook 与工作区项目。
metadata:
  display-name: 自动化与项目管理
---

# Keyline 自动化、快捷指令与项目管理

当用户需要设置定时自动执行、监控本机文件夹变化、沉淀闪派快捷指令/Playbook 或管理项目分组时，直接使用以下 Keyline 原生 MCP 工具：

## 1. 定时任务（Schedules）

- 查询：`schedule_list`（可按绑定微工具 `toolId` 过滤）。
- 创建或更新：`schedule_upsert`
  - 定时规则：提供 `startsAt`（时间戳）或 `timeOfDay`（`HH:mm`）+ `cadence`（周期）。
  - 执行形态：支持 AI 伙伴提示词、Playbook，或直接绑定 `toolId` + `toolInput` 实现 **0-Token 确定性定时执行**（无需消耗模型 Token）。
  - 支持配置执行完成后的外部聊天推送通知。
- 启停、立即执行或删除：`schedule_manage`（删除需主人审批确认）。

## 2. 文件夹监听（Folder Watchers）

- 查询：`watcher_list`
- 创建或更新：`watcher_upsert`（指定监听本机目录、文件匹配规则，以及触发的 0-Token 微工具 `toolId` 或伙伴提示词）。
- 启停、手动扫描或删除：`watcher_manage`

## 3. 闪派快捷指令与 Playbook（Quick Actions）

- 查询：`quick_action_list`
- 创建或更新：`quick_action_upsert`（可创建 `/` 快捷提示词模板、Playbook，或一键启动指定已安装微工具的快捷入口）。
- 删除：`quick_action_delete`

## 4. 项目与场景管理（Projects）

- 查询：`project_list`
- 创建或更新：`project_upsert`（维护项目名称、背景约束描述与默认工作目录 `defaultCwd`，便于后续任务自动匹配上下文与工作区）。
