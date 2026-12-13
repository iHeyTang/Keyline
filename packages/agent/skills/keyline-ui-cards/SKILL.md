---
name: keyline-ui-cards
description: 在 Keyline 对话回复中使用原生 `keyline://` 内部跳转链接与 `keyline-card` 交互卡片语法，引导用户一键直达伙伴、工具、任务或扫码接入。
metadata:
  display-name: 交互卡片与内部跳转
---

# Keyline 交互卡片与内部跳转语法

Keyline 会将以下标准 Markdown 语法渲染为可点击的原生交互卡片与行内跳转胶囊。当你创建/更新/推荐伙伴、安装/升级微工具、引导查看任务或产物、或需要用户扫码接入渠道时，优先附上对应卡片或链接，不要只写纯文字指引（如「自己去伙伴页找」或「去工具页导入」）。

## 1. 行内内部跳转链接

- 跳转伙伴对话：`[伙伴名](keyline://agent/<agentId>)`（支持 `?prefill=预填开场内容`）
- 跳转伙伴配置：`[配置](keyline://agent/<agentId>/config)`
- 跳转任务详情：`[任务名](keyline://task/<taskId>)`
- 跳转指定微工具：`[工具名](keyline://tool/<toolId>)`
- 跳转工具工作台：`[工具台](keyline://tools)`
- 跳转交付产物：`[文件名](keyline://artifact/<artifactId>)`
- 跳转收件箱：`[收件箱](keyline://inbox)`

## 2. 原生交互卡片块（`keyline-card`）

使用 ```` ```keyline-card ```` 代码块输出单条 JSON 对象或数组，支持四种类型：`partner`、`task`、`action`、`connector_qr`。

### 推荐或刚创建的伙伴卡片

```keyline-card
{"type":"partner","agentId":"<agentId>","summary":"一句话说明适合交给 Ta 做什么","actionLabel":"开始对话","prefill":"可选：点击后预填的开场指令"}
```

### 工具 / 扫码接入卡片

- 调用 `team_upsert_agent`、`keyline_save_micro_tool`、`keyline_import_tool_package`、`connector_qr_begin`、`feishu_oauth_begin` 或飞书文档权限诊断返回 `cardSnippet` 后，工具返回值里已包含现成的卡片代码块。
- **直接将返回的 `cardSnippet` 原样输出在回复中**即可渲染原生工具卡片、伙伴卡片、飞书权限直达按钮卡（`type: "action"`）或对话流高清二维码扫码卡（`type: "connector_qr"`，支持渠道接入与飞书个人身份授权），无需手工改写 JSON。
