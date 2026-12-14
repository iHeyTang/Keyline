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
- 引用交付产物：`[文件名](keyline://artifact/<artifactId>)`（仅在正文句子里顺手引用某个文件、或回指历史轮次产物时使用；本轮通过 `artifact_publish` 或 `outputs/` 发布的产物均走磁盘流式存储、无 16/64 MB 上限，且会自动在回复下方渲染为原生卡片，**不要再把它们逐条罗列成一排胶囊链接**；也不要把本地绝对路径或 `file://` 写成 Markdown 链接，会被过滤成纯文本，提及本地目录请用反引号行内代码）
- 跳转收件箱：`[收件箱](keyline://inbox)`

## 2. 原生交互卡片块（`keyline-card`）

使用 ```` ```keyline-card ```` 代码块输出单条 JSON 对象或数组，支持两类原生卡片：
- **入口与动作类**：`partner`、`task`、`action`、`connector_qr`、`playbook`、`micro_tool`、`schedule`
- **结构化交付视图类**（面对 ≥4 条对象的排查/复核/清理决策、多维度对比或进度汇报时优先使用，避免纯文本墙）：`summary`、`triage`、`table`

### 结论指标条（`summary`）

用于顶部一行高扫读率呈现分组计数与关键结论：

```keyline-card
{"type":"summary","title":"12 月前 14 个打开 MR 复核结果","subtitle":"本轮仅做只读复核，远端 14 个 MR 仍打开","metrics":[{"label":"建议关闭","value":"3","tone":"danger","note":"已有主线或目标分支失效"},{"label":"建议保留","value":"8","tone":"ready","note":"含 2 个优先项"},{"label":"仍需确认","value":"3","tone":"warn","note":"待确认范围"}]}
```

### 交互式分桶处置清单（`triage`）

用于“建议关闭 / 建议保留 / 仍需确认”或“优先修复 / 次要优化 / 暂缓”这类需要用户拍板微调并一键执行的多对象交付。用户可在卡片内按分组筛选、直接改分组或勾选条目，同步到「任务活账本」并一键按所选方案执行：

```keyline-card
{"type":"triage","title":"14 个 MR 处置建议","subtitle":"可直接切换每项分组或勾选后一键执行","groups":[{"id":"close","label":"建议关闭","tone":"danger","defaultSelected":true,"ledgerStatus":"todo"},{"id":"keep","label":"建议保留","tone":"ready","ledgerStatus":"in_progress"},{"id":"hold","label":"仍需确认","tone":"warn","ledgerStatus":"blocked"}],"items":[{"id":"glow-2374","group":"close","title":"Glow !2374 · 咨询弹窗提前创建空会话","reason":"pre 已有等效修复，打开弹窗只查已有会话","badge":"已有修复","badgeTone":"muted","href":"https://gitlab.example.com/glow/-/merge_requests/2374","linkLabel":"MR !2374"}],"actionLabel":"按已选方案执行","actionPrompt":"请按以下已确认的分类与勾选项执行对应操作："}
```

### 结构化可筛选表格（`table`）

用于多列对照表或清单（超过 6 行自动折叠，支持关键词快速筛选、状态徽章与链接）：

```keyline-card
{"type":"table","title":"保留项优先级清单","columns":[{"key":"mr","label":"MR"},{"key":"priority","label":"优先级","kind":"badge"},{"key":"reason","label":"保留理由"}],"rows":[{"mr":{"text":"Center !65649","href":"https://gitlab.example.com/center/-/merge_requests/65649"},"priority":{"text":"优先","tone":"warn"},"reason":"欠费恢复后仍缺最近成功构建快照重建 Debug 逻辑"}]}
```

### 推荐或刚创建的伙伴卡片

```keyline-card
{"type":"partner","agentId":"<agentId>","summary":"一句话说明适合交给 Ta 做什么","actionLabel":"开始对话","prefill":"可选：点击后预填的开场指令"}
```

### 工具 / 扫码接入卡片

- 调用 `team_upsert_agent`、`keyline_save_micro_tool`、`keyline_import_tool_package`、`connector_qr_begin`、`feishu_oauth_begin` 或飞书文档权限诊断返回 `cardSnippet` 后，工具返回值里已包含现成的卡片代码块。
- **直接将返回的 `cardSnippet` 原样输出在回复中**即可渲染原生工具卡片、伙伴卡片、飞书权限直达按钮卡（`type: "action"`）或对话流高清二维码扫码卡（`type: "connector_qr"`，支持渠道接入与飞书个人身份授权），无需手工改写 JSON。
