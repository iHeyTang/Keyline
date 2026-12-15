---
name: keyline-ui-cards
description: 在 Keyline 对话回复中使用原生内联 `a2ui` 交互回执、`keyline://` 内部跳转链接与 `keyline-card` 交互卡片语法，打造清晰可操作的最终回复。
metadata:
  display-name: 交互卡片与内部跳转
---

# Keyline 对话内联 A2UI 与交互卡片语法

Keyline 会将回复中的 ```` ```a2ui ```` 声明式交互块、`keyline://` 内部链接与 ```` ```keyline-card ```` 原生渲染为可点击界面。当你的最终回执需要向用户展示交付状态、关键指标、待办/阻塞说明或一键执行的下一步动作时，优先直接在回复末尾附 1 个精简的 ```` ```a2ui ```` 块，而不是只给纯文字步骤。

## 1. 对话内联 A2UI 最终回执（```` ```a2ui ````）

使用 ```` ```a2ui ````（或 ```` ```keyline-a2ui ````）代码块输出组件树 JSON（同时兼容标准 A2UI `{ "messages": [...] }` / `{ "components": [...] }` 格式），直接复用 Keyline 原生 A2UI 组件体系。

### 常用组件（支持直接嵌套 `children`）
- 布局容器：`Card`（`title` / `subtitle` / `padding`: `"sm"|"md"` / `children`）、`Column`（`gap`: `"xs"|"sm"|"md"` / `children`）、`Row`（`gap` / `justify`: `"start"|"between"|"end"` / `wrap` / `children`）、`Divider`
- 信息展示：`Callout`（`tone`: `"info"|"ok"|"warn"|"danger"` / `title` / `message`）、`Text`（`text` / `variant`: `"title"|"subtitle"|"body"|"caption"|"muted"|"mono"`）、`Badge`（`label` / `tone`: `"neutral"|"accent"|"ok"|"warn"|"danger"`）、`KeyValue`（`items: [{label, value, mono?}]` / `layout`: `"inline"|"grid"`）、`Progress`（`value` / `max` / `label` / `detail` / `tone`）、`Timeline`（`items: [{title, detail?, time?, status?}]`）、`Table`（`columns` / `rows` / `searchable` / `sortable`）、`Chart`（`kind`: `"vega-lite"|"mermaid"` / `spec`）
- 交互控件：`Button`（`label` / `variant`: `"filled"|"glass"|"text"` / `tone`: `"default"|"danger"` / `action`）、`TextField`、`Select`、`Switch`、`Tabs`（配合顶层 `dataModel` 与 `{ "path": "/field" }` 绑定表单值）

### 对话流标准动作（`Button.action`）
- 打开外部链接或 Keyline 内部入口：`{"name":"open_link","context":{"href":"https://... 或 keyline://tool/..."}}`（也可简写为按钮字段 `"href":"..."`）
- 一键发送继续指令给当前伙伴：`{"name":"send_prompt","context":{"prompt":"..."}}`（也可简写为 `"prompt":"..."`；支持 `{{field}}` 模板插值引用 `dataModel` 表单值）
- 预填到输入框供用户补充：`{"name":"prefill_prompt","context":{"prompt":"..."}}`（也可简写为 `"prefill":"..."`）
- 复制内容到剪贴板：`{"name":"copy_text","context":{"text":"..."}}`（也可简写为 `"copy":"..."`）
- 标记当前任务完成（仅任务会话生效，可选）：`{"name":"close_matter"}`（也可简写为 `"closeMatter":true`，仅当整件任务确已收尾闭环时按实际情况选用，不要在仍有未完成事项或简单过程回复时盲目放置）

### 设计约束（必须遵守）
1. **按需使用、宁缺毋滥**：简单问答不需要画卡片；当需要展示结构化状态回执、可执行下一步按钮、选项确认，或整件任务收尾需要给用户一个收口卡（可按需附带「确认完成」按钮）时输出 1 张精简卡片。
2. **主次按钮层级清晰**：同一行按钮里**最多只有 1 个主按钮**（`variant: "filled"`）且**放在最左侧**，其余按钮一律用次按钮（`variant: "glass"`）或文字按钮（`variant: "text"`），避免两个主按钮争抢视线。
3. **不要复述正文**：卡片只放精炼状态与真正可点击的下一步，不把正文段落再抄一遍。
4. **历史轮次自动保护**：当该条消息后面产生新对话后，宿主会自动锁定历史卡片里的派发/结案类按钮（`send_prompt` / `prefill_prompt` / `close_matter`），同时保留链接打开与复制按钮继续可用。

### 典型示例：交付状态与下一步回执卡

```a2ui
{
  "type": "Card",
  "padding": "md",
  "children": [
    {
      "type": "Row",
      "justify": "between",
      "children": [
        { "type": "Text", "variant": "subtitle", "text": "插件已升级到 v1.8.1，待保存 GitHub 令牌后验收认证刷新" },
        { "type": "Badge", "label": "待补充凭据", "tone": "warn" }
      ]
    },
    {
      "type": "Row",
      "gap": "sm",
      "children": [
        { "type": "Button", "label": "创建 GitHub 只读令牌", "variant": "filled", "href": "https://github.com/settings/personal-access-tokens/new" },
        { "type": "Button", "label": "保存令牌并验收认证刷新", "variant": "glass", "prompt": "我已创建 GitHub 只读令牌，请弹出机密卡让我保存并验收认证刷新。" },
        { "type": "Button", "label": "打开下载统计卡片", "variant": "glass", "href": "keyline://tool/mofli-downloads" }
      ]
    }
  ]
}
```

### 典型示例：整件任务收尾时的可选结案回执卡

```a2ui
{
  "type": "Card",
  "padding": "md",
  "children": [
    {
      "type": "Row",
      "justify": "between",
      "children": [
        { "type": "Text", "variant": "subtitle", "text": "隔离工作树已清理，本次文档更新与验收全部完成" },
        { "type": "Badge", "label": "已收尾", "tone": "ok" }
      ]
    },
    {
      "type": "Row",
      "gap": "sm",
      "children": [
        { "type": "Button", "label": "确认完成", "variant": "filled", "action": { "name": "close_matter" } },
        { "type": "Button", "label": "打开线上文档", "variant": "glass", "href": "https://docs.example.com" }
      ]
    }
  ]
}
```

## 2. 行内内部跳转链接

- 跳转伙伴对话：`[伙伴名](keyline://agent/<agentId>)`（支持 `?prefill=预填开场内容`）
- 跳转伙伴配置：`[配置](keyline://agent/<agentId>/config)`
- 跳转任务详情：`[任务名](keyline://task/<taskId>)`
- 跳转指定微工具：`[工具名](keyline://tool/<toolId>)`
- 跳转工具工作台：`[工具台](keyline://tools)`
- 引用交付产物：`[文件名](keyline://artifact/<artifactId>)`（仅在正文句子里顺手引用某个文件、或回指历史轮次产物时使用；本轮通过 `artifact_publish` 或 `outputs/` 发布的产物均走磁盘流式存储、无 16/64 MB 上限，且会自动在回复下方渲染为原生卡片，**不要再把它们逐条罗列成一排胶囊链接**；也不要把本地绝对路径或 `file://` 写成 Markdown 链接，会被过滤成纯文本，提及本地目录请用反引号行内代码）
- 跳转收件箱：`[收件箱](keyline://inbox)`

## 3. 原生领域卡片块（`keyline-card`）

使用 ```` ```keyline-card ```` 代码块输出单条 JSON 对象或数组，适合 Keyline 专用入口/系统卡片：
- **入口与系统动作类**：`partner`、`task`、`action`、`connector_qr`、`playbook`、`micro_tool`、`schedule`
- **多对象结构化视图类**：`summary`、`triage`（可直接在卡片里勾选改分组并同步活账本）、`table`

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
