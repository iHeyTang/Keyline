---
name: keyline-ui-cards
description: 按信息形态在 Keyline 对话中选择最合适的原生呈现方式（Markdown 表格、内联 a2ui 组件、keyline-card 领域卡、折叠明细、工具小窗与 keyline:// 跳转），避免硬套单一卡片。
metadata:
  display-name: 交互卡片与内部跳转
---

# Keyline 对话呈现、内联 A2UI 与交互卡片规范

Keyline 原生支持 **GFM Markdown（表格/代码块/`<details>`）**、**图表（`vega-lite`/`mermaid`）**、**内联 ```` ```a2ui ```` 组件**、**`keyline://` 内部链接**与 **```` ```keyline-card ```` 领域卡**。组件存在的目的是让用户更快读懂结论或一键推进，**绝不是为了凑卡片而强套固定模板**。

## 0. 核心原则与「信息形态 → 载体选型」速查

1. **内容决定载体，轻量优先**：纯问答直接用文字；静态多维对比直接用 **原生 Markdown 表格**；只有组件能明显提升扫读效率或提供交互时才使用 `a2ui` / `keyline-card`。
2. **一事一段，主题分离（禁整段加粗、禁开头堆大卡片墙）**：每段 1~2 句只讲一件事，只**加粗最关键短语**；不同话题空行或用小节标题隔开；多个子项拆成列表或表格，禁止用 `① ...；② ...` 挤成一段；省略过程流水账、40 位完整 commit hash 与冗长路径。
3. **只折叠次要明细，不藏核心内容**：核心结论、关键比价表与决策依据直接展示；只有**次要冗长明细**（日志、大段 SQL、完整文件清单、逐步验收脚本）才放进 `Collapsible` 或 `<details>`，标题标明内容与数量；超长完整报告写 `matter_doc_write`。
4. **实质交付附 1 张精简「结尾推进卡」**：纯寒暄或一句话问答直接文字收尾；完成构建/测试/代码改动/排查/调研/方案产出且有明确下一步时，在末尾附 1 张精简 ```` ```a2ui ```` `Card`（最左侧唯一主按钮 `variant: "filled"`，右侧配 1~2 个 `variant: "glass"` 备选）。

| 信息形态 | 首选载体（最轻、最易扫读） | 需要交互/增强时升级 | 避免误用 |
| --- | --- | --- | --- |
| 调研比价、多维横评、参数/清单对照 | **原生 Markdown 表格** | 需筛选/排序/状态徽章/链接 → `a2ui Table`；超 6 行需自动折叠 → `keyline-card table` | **严禁用 `KeyValue(list)` 把多维列硬塞进 `note`** |
| 2~4 条单维状态、验收或核查结论 | `a2ui KeyValue(layout: "list")` | 2~3 个大数字指标 + 趋势 → `KeyValue(layout: "grid", emphasis: "metric")` 或 `keyline-card summary` | 不要装多维对比或超长说明 |
| 数据走势、分类占比或分布对比 | ```` ```vega-lite ````（见 `data-charts`） | 嵌在复合卡片内 → `a2ui Chart(kind: "vega-lite")` | 不要用文字罗列长串数值 |
| 流程、架构依赖或调用时序 | ```` ```mermaid ````（见 `mermaid-diagrams`） | 嵌在复合卡片内 → `a2ui Chart(kind: "mermaid")` | 不要用缩进文字手画箭头 |
| 发布阶段、故障排查经过、多步进度 | `a2ui Timeline` / `Progress` | — | 不要压成无时序的静态列表 |
| 风险警告、阻塞原因、重点提示 | `a2ui Callout`（可附 1 个快捷按钮） | — | — |
| 文本/配置前后差异、结构化 JSON | `keyline_render_tool`（`text-diff`/`json-viewer`）或 `a2ui DiffView` / `JsonTree` | — | 不要甩单行压缩 JSON 或裸 diff |
| 批量多对象分类拍板（关闭/保留/待定） | `keyline-card triage`（勾选改组并同步概览） | — | 不要只给静态表让用户手打编号 |
| 多方案/多视角切换展示 | `a2ui Tabs` + `dataModel` | — | — |
| 次要冗长明细（SQL/代码/清单/验收步骤） | `<details>`（纯文本/列表）或 `a2ui Collapsible`（代码高亮/徽章/子组件） | — | 不要折叠核心结论与关键比价表 |
| 下一步操作、验收回执或偏题分流 | `a2ui Card`（含 `actions`） | — | 不要复述正文段落 |

## 1. 对话内联 A2UI（```` ```a2ui ````）

使用 ```` ```a2ui ````（或 ```` ```keyline-a2ui ````）输出组件树 JSON（兼容标准 A2UI `{ "messages": [...] }` / `{ "components": [...] }` 与数组简写），直接复用原生 A2UI 组件。

### 常用组件（按场景选用，支持直接嵌套 `children`）
- **数据对照与图解**：
  - `Table`：`columns: [{ key, label, width?, align?, mono?, sortable? }]` / `rows` / `searchable?` / `sortable?` / `pageSize?` / `maxHeight?`；单元格支持纯文本、状态徽章 `{ "text": "...", "tone": "ok|warn|danger|accent|neutral" }`、链接 `{ "text": "...", "href": "https://..." }` 或行内按钮
  - `Chart`：`kind: "vega-lite" | "mermaid"` / `spec` / `title?` / `height?`
  - `DiffView`：`before` / `after` / `mode?: "auto" | "side-by-side" | "unified"` / `defaultMode?: "side-by-side" | "unified"` / `allowModeSwitch?: boolean` / `showHeaderBar?: boolean` / `beforeLabel?` / `afterLabel?` / `changesOnly?` / `ignoreWhitespace?`（对话内联默认 `mode: "auto"`，按容器宽度自动选左右分屏或单屏并自带切换栏；传固定 `mode: "unified"|"side-by-side"`、路径绑定或 `allowModeSwitch: false` 时固定渲染且不重复展示切换栏；需自定义初始模式仍保留切换时用 `defaultMode`）
  - `JsonTree`：`data` / `rootLabel?`（可折叠 JSON 树，支持一键复制路径）
  - `CodeBlock`：`code` / `language?`（23 种语言高亮、SQL/JSON 格式化切换与复制）/ `title?` / `meta?` / `copyable?` / `maxHeight?`
- **进度、提示与少量状态**：
  - `Timeline`：`items: [{ title, detail?, time?, status?: "pending"|"running"|"ok"|"warn"|"danger" }]`
  - `Progress`：`value` / `max?` / `label?` / `detail?` / `tone?`
  - `Callout`：`tone: "info"|"ok"|"warn"|"danger"` / `title?` / `message` / 可选 `actionLabel` + `action`（或简写 `prompt`/`prefill`/`href`）
  - `KeyValue`：`title?` / `subtitle?` / `items: [{ label, value, mono?, tone?, note?, trend?, trendTone?, icon? }]` / `layout?: "list"|"inline"|"grid"` / `emphasis?: "default"|"metric"`
    - `layout: "list"`：**仅用于 2~4 条单维状态/验收项**（`label` 放简短项名、`value` 放短结论词、`note` 放简短补充），严禁用它承载多列比价或调研矩阵。
    - `layout: "grid"` + `emphasis: "metric"`：适合 2~3 个无长说明的大数字趋势 KPI（每项无 `note`、字段简短；若超 3 项或含 `note`/长文案，对话态会自动切回 `"list"`）。
- **布局、折叠与交互**：
  - `Card`：`title` / `subtitle?` / `badge?` / `badgeTone?`（`"neutral"|"accent"|"ok"|"warn"|"danger"`）/ `padding?: "sm"|"md"` / `children` / 快捷 `actions`
  - `Collapsible`（别名 `Details`/`Disclosure`/`Accordion`）：`title` / `subtitle?` / `badge?` / `badgeTone?` / `defaultOpen?`（默认 `false`）/ `content?`（完整 GFM Markdown）/ `code?` + `language?`（折叠代码/SQL/配置推荐直接用此写法）/ `children?`
  - `Column`（`gap`: `"xs"|"sm"|"md"`）/ `Row`（`gap` / `justify`: `"start"|"between"|"end"` / `wrap`）/ `Divider` / `Text` / `Badge` / `Markdown`
  - 交互控件：`Button`（`label` / `variant`: `"filled"|"glass"|"text"` / `tone`: `"default"|"danger"` / `action`）、`Tabs`、`TextField`、`Select`、`Switch`、`CheckboxGroup`、`RadioGroup`、`Slider`（配合顶层 `dataModel` 与 `{ "path": "/field" }`）

### 对话流标准动作（`Button.action`）
- 打开网页或内部入口：`{"name":"open_link","context":{"href":"https://... 或 keyline://tool/..."}}`（简写 `"href":"..."`；普通网页与本地预览如 `http://localhost:...` / `https://...` **一律填真实网页地址**，不要用 `keyline://browser/tab/...` 或 `keyline://browser/open?...` 内部协议，点击会自动在内置浏览器复用或重开，右键可选系统浏览器）
- 一键发送继续指令：`{"name":"send_prompt","context":{"prompt":"..."}}`（简写 `"prompt":"..."`，支持 `{{field}}` 引用 `dataModel`；仅用于点击即执行的指令）
- 预填草稿到输入框：`{"name":"prefill_prompt","context":{"prompt":"..."}}`（简写 `"prefill":"..."`，不会立即发送；**按钮文案必须用「填写 / 补充 / 回复 / 起草」等填草稿动词**，严禁写成「同步…」「提交…」「发布…」「清理…」；涉及 ≥2 项待填问题时，务必用 `\n` 逐项分行，禁止用 `；` 挤成一行）
- 复制文本：`{"name":"copy_text","context":{"text":"..."}}`（简写 `"copy":"..."`）
- 标记任务完成（仅任务会话生效）：`{"name":"close_matter"}`（简写 `"closeMatter":true`，仅整件任务闭环时放入）
- 搁置任务（仅任务会话生效）：`{"name":"wait_matter","context":{"reason":"等苹果审核结果"}}`（简写 `"waitMatter":true` 或 `"waitMatter":"简短原因"`，通常作次按钮 `variant:"glass"`）
- 拆出新任务 / 另开任务弹窗（新诉求明显偏离当前目标或需独立跟踪时）：`{"name":"split_matter","context":{"title":"简洁标题","text":"完整自包含新任务描述","projectId":"可选项目ID","agentId":"可选伙伴ID","closeCurrent":false,"waitCurrent":false}}`（简写 `"splitMatter":{...}` 或 `"splitMatter":"描述"`；点击弹出原生「新建任务」并自动带入本轮附件；收尾/搁置原任务时可另附 `closeCurrent:true` 或 `waitCurrent:true` 次按钮）

### 设计约束（必须遵守）
1. **按场景选最贴切的组件，拒绝“万物皆 KeyValue”**：每个小节只放最匹配信息形态的载体（对比用表、过程用 `Timeline`、风险用 `Callout`、单维状态才用 `KeyValue(list)`），绝不把不同模块全堆在开头一个大卡片墙里。
2. **主次按钮层级清晰**：同一行按钮**最多 1 个主按钮**（`variant: "filled"`）放最左侧，其余 1~2 个用次按钮（`variant: "glass"`）或文字按钮（`variant: "text"`）。
3. **不要复述正文**：结尾推进卡只放凝练收口与下一步动作。
4. **历史轮次自动保护**：后续出现新对话后，宿主会自动锁定历史卡片的派发/结案/搁置按钮，保留打开链接、复制与 `split_matter` 继续可用。
5. **`prefill` 文案自解释 + 多项换行**：动词用「填写/补充/回复/起草」，多项待填用 `\n` 分行。

### 典型示例 1：调研对比与多列清单（优先 Markdown 表格，需筛选排序升级 `a2ui Table`）

常规调研对比直接输出标准 Markdown 表格即可；当条目较多、需要关键词筛选/排序、状态徽章或直达链接时，使用 `a2ui Table`：

```a2ui
{
  "type": "Table",
  "searchable": true,
  "sortable": true,
  "columns": [
    { "key": "provider", "label": "渠道" },
    { "key": "tier", "label": "梯队" },
    { "key": "rate", "label": "综合成本", "align": "right", "mono": true },
    { "key": "fit", "label": "适用场景" }
  ],
  "rows": [
    { "provider": { "text": "OpenRouter", "href": "https://openrouter.ai" }, "tier": { "text": "T1 聚合", "tone": "ok" }, "rate": "¥7.10/USD", "fit": "海外多模态主力，模型 0 加价" },
    { "provider": "火山方舟", "tier": { "text": "T2 国内直连", "tone": "accent" }, "rate": "刊例×1.15", "fit": "字节系多模态保底，合规专票" }
  ]
}
```

### 典型示例 2：阶段排查 / 发布进度（`Timeline` + `Callout`）

```a2ui
{
  "type": "Column",
  "gap": "sm",
  "children": [
    {
      "type": "Timeline",
      "items": [
        { "title": "主站 BU1 发布完成", "detail": "4/4 Pod 一致运行新镜像", "time": "14:37", "status": "ok" },
        { "title": "国际站 BU5 发布完成", "detail": "2/2 Pod 就绪，公网待海外节点复核", "time": "14:49", "status": "warn" }
      ]
    },
    {
      "type": "Callout",
      "tone": "warn",
      "title": "本机未直连海外公网",
      "message": "BU5 Pod 内部健康检查已通过，公网入口需切海外代理后再复验一次。"
    }
  ]
}
```

### 典型示例 3：大数字 KPI 与少量单维状态（`KeyValue` 两种形态分工）

2~3 个无长说明的纯短指标用 `layout: "grid"` + `emphasis: "metric"`；2~4 条单维状态核查才用 `layout: "list"`：

```a2ui
{
  "type": "Column",
  "gap": "sm",
  "children": [
    {
      "type": "KeyValue",
      "layout": "grid",
      "emphasis": "metric",
      "title": "本周核心指标",
      "items": [
        { "label": "日活", "value": "12,480", "trend": "+18%" },
        { "label": "转化率", "value": "4.6%", "trend": "+0.4pt" },
        { "label": "P95 延迟", "value": "142ms", "trend": "-22ms", "trendTone": "ok" }
      ]
    },
    {
      "type": "KeyValue",
      "layout": "list",
      "title": "发布核验状态",
      "items": [
        { "label": "主站入口", "value": "HTTP 200", "tone": "ok", "note": "www.example.com" },
        { "label": "隐私声明", "value": "已生效", "tone": "ok", "note": "中英文页面均已更新" }
      ]
    }
  ]
}
```

### 典型示例 4：配置差异（`DiffView`）与折叠代码/次要明细（`Collapsible`）

省略 `mode`（或设 `"mode": "auto"`）时，对话内联 `DiffView` 默认自带「分屏 / 单屏」切换栏并在窄屏自动回退单屏；如需固定为某种视图，显式传 `"mode": "unified"` / `"side-by-side"` 或 `"allowModeSwitch": false`：

```a2ui
{
  "type": "Column",
  "gap": "sm",
  "children": [
    {
      "type": "DiffView",
      "beforeLabel": "旧配置",
      "afterLabel": "新配置",
      "before": "timeoutMs: 30000\nretry: 1",
      "after": "timeoutMs: 60000\nretry: 3"
    },
    {
      "type": "Collapsible",
      "title": "展开查看完整建表 SQL",
      "badge": "23 列 · 4 索引",
      "language": "sql",
      "code": "CREATE TABLE support_user_traffic_attribution (\n  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,\n  user_id BIGINT NOT NULL DEFAULT 0,\n  PRIMARY KEY (id)\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;"
    }
  ]
}
```

### 典型示例 5：结尾推进卡与收尾结案卡

```a2ui
{
  "type": "Card",
  "title": "已安装到测试机（Debug · 91e099a）",
  "badge": "待真机验收",
  "badgeTone": "accent",
  "actions": [
    { "label": "验收通过，准备提审", "variant": "filled", "prompt": "真机验收通过，请准备提审与打包清单" },
    { "label": "补充微调需求", "variant": "glass", "prefill": "实测后需要调整：\n1. 界面/交互：\n2. 其他补充：" },
    { "label": "稍后验收，先搁置", "variant": "glass", "waitMatter": "稍后真机验收" }
  ]
}
```

整件任务闭环时可提供 `closeMatter: true`：

```a2ui
{
  "type": "Card",
  "title": "隔离工作树已清理，本次更新与验收全部完成",
  "badge": "已收尾",
  "badgeTone": "ok",
  "actions": [
    { "label": "确认完成", "variant": "filled", "closeMatter": true },
    { "label": "打开线上文档", "variant": "glass", "href": "https://docs.example.com" }
  ]
}
```

## 1.5 对话内联 A2UI 工具小窗（`keyline_render_tool`）

需要展示**结构化 JSON 载荷**（`json-viewer`）、**大段文本/配置差异**（`text-diff`）、**可扫二维码**（`qr-code`）、**色值对比度**（`color-picker`）或任何已安装的 A2UI 小工具时（先用 `keyline_list_tools` 确认已安装），调 `keyline_render_tool({ toolId, input, title?, inputFilePath?, height? })`，再把返回的 1 行 `embedSnippet` 原样贴在正文对应位置（支持 `inputFilePath` 零冗余 Token，外部渠道自动降级为可读文本）：

````markdown
```a2ui
{"type":"Tool","toolId":"keyline.json-viewer","embedId":"te_a1b2c3d4e5f6","title":"android_manifest_official","subtitle":"JSON · 7 字段 · 312 B"}
```
````

## 2. 安全 Markdown 折叠块（`<details>`）

正文 Markdown 原生支持 `<details><summary>标题</summary>...</details>`，适合折叠纯文本清单或次要步骤（支持嵌套列表/表格/代码/链接）：

```markdown
<details>
<summary>展开查看变更文件清单（6 个文件）</summary>

- `src/a.ts`：...
- `src/b.ts`：...

</details>
```

## 3. 行内内部跳转链接

- 提及/唤起伙伴：`[伙伴名](keyline://agent/<agentId>?prefill=具体要该伙伴完成的事项)`（使用伙伴列表完整 `id` 如 `agent:xxxx`；有明确行动时附 `?prefill=`，单纯提及可省略）
- 跳转伙伴配置：`[配置](keyline://agent/<agentId>/config)`
- 跳转任务详情：`[任务名](keyline://task/<taskId>)`
- 跳转指定小工具 / 工具工作台：`[工具名](keyline://tool/<toolId>)`、`[工具台](keyline://tools)`
- 引用交付产物：`[文件名](keyline://artifact/<artifactId>)`（仅顺手引用或回指历史产物时用；本轮 `artifact_publish` / `outputs/` 产物会自动渲染卡片，勿逐条罗列；禁止把本地路径或 `file://` 写成 Markdown 链接，目录用反引号行内代码）
- 跳转收件箱：`[收件箱](keyline://inbox)`

## 4. 原生领域卡片块（`keyline-card`）

使用 ```` ```keyline-card ```` 输出单条 JSON 对象或数组，用于 Keyline 专用入口/系统卡片与特定多对象交互视图：
- **入口与系统动作类**：`partner`、`task`、`action`、`connector_qr`、`playbook`、`micro_tool`、`schedule`
- **多对象结构化视图类**：`summary`（短数字计数条）、`triage`（可勾选改分组并同步活账本）、`table`（超 6 行自动折叠的可筛选表）

### 结论指标条（`summary`）

仅用于 2~3 个纯短数字分组计数（如 `3 / 8 / 3`）；多维对照请用 Markdown 表格或 `Table`，少量单维状态用 `a2ui KeyValue(list)`：

```keyline-card
{"type":"summary","title":"14 个打开 MR 复核结果","subtitle":"本轮仅做只读复核","metrics":[{"label":"建议关闭","value":"3","tone":"danger","note":"主线已有等效修复"},{"label":"建议保留","value":"8","tone":"ready","note":"含 2 个优先项"},{"label":"仍需确认","value":"3","tone":"warn","note":"待确认范围"}]}
```

### 交互式分桶处置清单（`triage`）

用于“建议关闭 / 建议保留 / 仍需确认”这类需用户筛选、改分组、勾选并同步「任务活账本」一键执行的多对象拍板：

```keyline-card
{"type":"triage","title":"14 个 MR 处置建议","subtitle":"可直接切换分组或勾选后一键执行","groups":[{"id":"close","label":"建议关闭","tone":"danger","defaultSelected":true,"ledgerStatus":"todo"},{"id":"keep","label":"建议保留","tone":"ready","ledgerStatus":"in_progress"},{"id":"hold","label":"仍需确认","tone":"warn","ledgerStatus":"blocked"}],"items":[{"id":"glow-2374","group":"close","title":"Glow !2374 · 咨询弹窗提前创建空会话","reason":"主线已有等效修复","badge":"已有修复","badgeTone":"muted","href":"https://gitlab.example.com/glow/-/merge_requests/2374","linkLabel":"MR !2374"}],"actionLabel":"按已选方案执行","actionPrompt":"请按以下已确认的分类与勾选项执行对应操作："}
```

### 结构化可筛选表格（`table`）

适合对话流中超过 6 行、希望默认折叠多余行并支持关键词筛选/状态徽章/链接的轻量对照表（需列排序/分页/行内按钮时优先用 `a2ui Table`，常规静态对比优先用 Markdown 表格）：

```keyline-card
{"type":"table","title":"保留项优先级清单","columns":[{"key":"mr","label":"MR"},{"key":"priority","label":"优先级","kind":"badge"},{"key":"reason","label":"保留理由"}],"rows":[{"mr":{"text":"Center !65649","href":"https://gitlab.example.com/center/-/merge_requests/65649"},"priority":{"text":"优先","tone":"warn"},"reason":"欠费恢复后仍缺最近成功构建快照重建逻辑"}]}
```

### 伙伴卡片与工具返回 `cardSnippet`

- 推荐或刚创建的伙伴：`{"type":"partner","agentId":"<agentId>","summary":"一句话说明职责","actionLabel":"开始对话","prefill":"可选开场指令"}`
- 调用 `team_upsert_agent`、`keyline_save_micro_tool`、`keyline_import_tool_package`、`connector_qr_begin` 或连接器授权工具返回 `cardSnippet` 时，**直接原样输出**，无需手工改写 JSON。
