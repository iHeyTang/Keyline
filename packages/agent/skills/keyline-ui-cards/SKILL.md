---
name: keyline-ui-cards
description: 在 Keyline 对话回复中使用原生内联 `a2ui` 交互回执、折叠明细组件、`keyline://` 内部跳转链接与 `keyline-card` 交互卡片语法，打造重点突出、低认知负担、可一键推进下一步的回复。
metadata:
  display-name: 交互卡片与内部跳转
---

# Keyline 对话排版、内联 A2UI 与交互卡片规范

Keyline 会将回复中的 ```` ```a2ui ```` 声明式交互块、`<details><summary>` 折叠块、`keyline://` 内部链接与 ```` ```keyline-card ```` 原生渲染为可点击界面。

## 0. 回复信息架构：一事一段不混杂，全宽列表按模块穿插，一键推进下一步

1. **一事一段，主题分离（禁混杂、禁整段加粗）**：每段只讲一件事（1~2 句），只**加粗最关键短语**而非整段长文案；当本轮同时回应两件或以上不同事情（例如：先确认用户的新规范，再汇报生产发布结果），**必须空行分段或用短小节标题隔开**，严禁用“同时向你汇报……”黏成一大段；同一问题下的多个子项拆成独立列表项，禁止在一段里用 `① ...；② ...；③ ...` 挤成文字墙；禁止平铺过程旁白、40 位完整 commit hash 与冗长文件名。
2. **状态用全宽列表，按模块分段分别展示**：展示多条状态、验收或核查项时，优先用 ```` ```a2ui ```` `KeyValue`（**`layout: "list"`**，可带 `title`），让每条占满整行、保证单行装下足够文字而避免窄卡片频繁换行；**组件是用来局部突出当前模块重点的（每组 2~4 条），应在正文各小节之间分别穿插多个小型 `a2ui` 块**，绝不把不同模块（如“生产发布 + 线上验收 + 遗留卡点”）全堆在开头一个大卡片墙里。`layout: "grid"` 仅保留给 2~3 个无长说明的纯短数字 KPI。
3. **细节分层折叠**：超过 4~5 行的验收步骤、单测清单、多仓明细或参数说明，放进默认折叠的 `Collapsible`（或标准 Markdown `<details><summary>展开查看…（N 项）</summary>…</details>`），标题写明里面有什么与数量，让用户想查细节时精准直达；超长评审/报告写入 `matter_doc_write` 供右侧文档栏查阅。
4. **完成实质工作后，主动附 1 张「结尾推进卡」**：纯寒暄或一句话终结的问答直接文字回复即可；凡完成构建/安装/测试/代码改动/排查/分析/方案产出，或存在明确验收与后续方向时，**不要以“有问题随时告诉我”纯文字收尾**，在末尾附 1 张精简 ```` ```a2ui ```` 推进卡，把最推荐的下一步做成最左侧主按钮（`variant: "filled"`），备选方向/微调/链接做次按钮（`variant: "glass"`）。

## 1. 对话内联 A2UI（```` ```a2ui ````）

使用 ```` ```a2ui ````（或 ```` ```keyline-a2ui ````）代码块输出组件树 JSON（同时兼容标准 A2UI `{ "messages": [...] }` / `{ "components": [...] }` 与数组简写），直接复用 Keyline 原生 A2UI 组件体系。

### 常用组件（支持直接嵌套 `children`）
- **布局与折叠容器**：
  - `Card`：`title` / `subtitle` / `badge` / `badgeTone`（`"neutral"|"accent"|"ok"|"warn"|"danger"`）/ `padding`（`"sm"|"md"`）/ `children` / 快捷 `actions`（按钮数组，自动排版为底部操作行）
  - `Collapsible`（兼容别名 `Details` / `Disclosure` / `Accordion`）：`title` / `subtitle?` / `badge?` / `badgeTone?` / `defaultOpen?`（默认 `false` 折叠）/ `content?`（支持完整 GFM Markdown：表格、列表、引用、Mermaid/Vega-Lite 图表与带语言标识的围栏代码块如 ```` ```sql ````、```` ```ts ````）/ `code?` + `language?`（折叠 SQL / 代码 / 配置 / 脚本时推荐直接写 `language` + `code`，或在 `children` 中嵌套 `CodeBlock`，自动语法高亮、SQL/JSON 格式化与一键复制）/ `children?`（嵌套 `CodeBlock`、`Table`、`KeyValue`、`Chart`、`DiffView` 等任意子组件）
  - `Column`（`gap`: `"xs"|"sm"|"md"` / `children`）、`Row`（`gap` / `justify`: `"start"|"between"|"end"` / `wrap` / `children`）、`Divider`
- **信息减负展示**：
  - `KeyValue`：`title?` / `subtitle?` / `items: [{ label, value, mono?, tone?, note? }]` / `layout`: `"list"|"inline"|"grid"`（对话回复**优先用 `"list"`**：全宽列表，`label` 放简短项名、`value` 放精炼结论/状态词（尽量简短）、`note` 放展开说明；三项均简短时紧凑单行排布，任一字段较长时自动切换为「上行标题+值、下行全宽说明」双层自适应排版避免横向挤压；`"grid"` 仅适合 2~3 个无说明的极短纯数字 KPI，且对话内含 `note`/长文案或 ≥4 项时宿主会自动切为 `"list"`）
  - `Callout`（`tone`: `"info"|"ok"|"warn"|"danger"` / `title` / `message`）、`Text`（`text` / `variant`: `"title"|"subtitle"|"body"|"caption"|"muted"|"mono"`）、`Badge`（`label` / `tone`: `"neutral"|"accent"|"ok"|"warn"|"danger"`）
  - `Progress`（`value` / `max` / `label` / `detail` / `tone`）、`Timeline`（`items: [{ title, detail?, time?, status? }]`）
  - `Table`（`columns` / `rows` / `searchable` / `sortable`；单元格支持纯文本或 `{ "text": "...", "tone": "ok|warn|danger|accent", "href": "https://..." }` 渲染状态徽章与可点击链接）
  - `CodeBlock`：`code` / `language?`（支持 `"sql"|"json"|"typescript"|"javascript"|"python"|"go"|"rust"|"java"|"swift"|"bash"|"yaml"|"toml"|"xml"|"css"|"diff"|"plain"` 等，自动语法高亮、SQL/JSON 格式化切换与复制）/ `title?` / `meta?` / `copyable?` / `maxHeight?`
  - `Chart`（`kind`: `"vega-lite"|"mermaid"` / `spec`）、`Markdown`（`content` / `compact`，支持完整 GFM 表格、语法高亮代码块与图表）
- **交互控件**：`Button`（`label` / `variant`: `"filled"|"glass"|"text"` / `tone`: `"default"|"danger"` / `action`）、`TextField`、`Select`、`Switch`、`Tabs`（配合顶层 `dataModel` 与 `{ "path": "/field" }` 绑定表单值）

### 对话流标准动作（`Button.action`）
- 打开外部链接或 Keyline 内部入口：`{"name":"open_link","context":{"href":"https://... 或 keyline://tool/..."}}`（简写 `"href":"..."`；宿主自动配 `↗` 图标与目标地址悬停预览；普通网页与本地预览如 `http://localhost:...` / `https://...` **一律直接填真实网页地址**，不要用 `keyline://browser/tab/...` 或 `keyline://browser/open?...` 内部协议，点击会自动在内置浏览器复用或重新打开，右键可选系统浏览器）
- 一键发送继续指令给当前伙伴：`{"name":"send_prompt","context":{"prompt":"..."}}`（简写 `"prompt":"..."`；支持 `{{field}}` 模板插值引用 `dataModel` 表单值；宿主自动配发送图标与「点击后将直接发送」原文预览，仅用于点击后即可直接执行的指令）
- 预填到输入框供用户补充：`{"name":"prefill_prompt","context":{"prompt":"..."}}`（简写 `"prefill":"..."`；宿主自动配编辑草稿图标与「填入输入框（不会立即发送）」模板预览，不会直接发出；**按钮文案务必使用「填写 / 补充 / 回复 / 起草」等明确表达填草稿的措辞**，如「填写苹果复审结果」「回复提审拍板项」，严禁写成「同步…」「提交…」「发布…」「清理…」等易被误解为点击即执行的强动作动词；输入框原生支持多行与自动撑高，涉及 ≥2 项待用户逐条填写/拍板时，务必在 JSON 字符串中用 `\n` 让每项独占一行，禁止用分号 `；` 挤成一行）
- 复制内容到剪贴板：`{"name":"copy_text","context":{"text":"..."}}`（简写 `"copy":"..."`；宿主自动配复制图标与内容预览）
- 标记当前任务完成（仅任务会话生效，可选）：`{"name":"close_matter"}`（简写 `"closeMatter":true`，仅当整件任务确已收尾闭环时按需放入，尚待验收或还有后续步骤时不要盲目放置）
- 搁置当前任务（仅任务会话生效，可选）：`{"name":"wait_matter","context":{"reason":"等苹果审核结果"}}`（简写 `"waitMatter":true` 或 `"waitMatter":"简短等待原因"`；当需要等外部审核、对方回复、定时发布窗口或用户稍后自行验收时，按情况作为次按钮 `variant:"glass"` 放入，点击后直接移入「已搁置」并记录备注，用户如需定时或前置任务提醒可在输入框顶部状态条按需补充）
- 拆出新任务 / 另开任务弹窗（仅当用户新诉求明显偏离当前任务目标，或有值得独立跟踪的旁支工作时按需使用）：`{"name":"split_matter","context":{"title":"简洁标题","text":"整理后的完整自包含新任务描述","projectId":"可选项目ID","agentId":"可选伙伴ID","closeCurrent":false,"waitCurrent":false}}`（简写 `"splitMatter":{"title":"...","text":"...","projectId":"...","agentId":"..."}` 或直接 `"splitMatter":"新任务描述"`；点击后会打开 Keyline 原生「新建任务」弹窗并自动预填整理后的内容、项目、伙伴，以及用户本轮附带的附件，由用户确认派发；若当前任务已收尾可按需另附 `"closeCurrent":true` 的「结案并开新任务」或 `"waitCurrent":true` 的「搁置并开新任务」次按钮）

### 设计约束（必须遵守）
1. **一事一段，按模块穿插展示**：回复涉及多个话题或模块时，先空行分段或分小节写清每个模块的结论，再在对应小节下穿插只属于该模块的小型 `KeyValue(layout: "list")`（2~4 项），严禁把所有模块全塞进开头一个巨型卡片墙。
2. **重点与详情分离**：正文只放简洁结论与高价值状态行；详细清单、验收步骤、技术参数全部收进 `Collapsible` 或 `<details>`。
3. **主次按钮层级清晰**：同一行按钮里**最多只有 1 个主按钮**（`variant: "filled"`）且**放在最左侧**，清晰传达“最建议接下来做这件事”，其余 1~2 个按钮用次按钮（`variant: "glass"`）或文字按钮（`variant: "text"`）。
4. **不要复述正文**：结尾推进卡只放凝练收口状态与可点击下一步，不把正文段落再抄一遍。
5. **历史轮次自动保护**：当该条消息后面产生新对话后，宿主会自动锁定历史卡片里的派发/结案/搁置类按钮（`send_prompt` / `prefill_prompt` / `close_matter` / `wait_matter`），同时保留链接打开、复制与「移到新任务处理」（`split_matter` 打开新建任务弹窗）继续可用。
6. **`prefill` 按钮文案自解释 + 多项模板逐项换行**：`prefill` 按钮只把草稿填入输入框、不会直接发出，**按钮文案必须用「填写 / 补充 / 回复 / 起草」等表达填写语义的动词**（如「填写苹果复审结果」「补充微调需求」），禁止写成「同步…」「提交…」「执行…」以免用户误以为点击后会直接发出外部操作；当 `prefill` 需要用户逐条填写或拍板 ≥2 个问题时，在 JSON 字符串中使用 `\n` 分行（如 `"提审前这几项我拍板一下：\n1. 版本号（维持 0.2.1 / 升到 1.0.0）：\n2. 审核账号团队名与登录方式："`），不要把多项用分号 `；` 拼在同一行。

### 典型示例 1：多事项 / 多模块分段汇报（一事一段 + 分模块全宽列表 + 折叠明细 + 推进卡）

先各自独立成段回应不同话题，再在每个模块小节下穿插对应的全宽 `KeyValue(layout: "list")`，末尾统一折叠明细并给推进卡：

````markdown
明白，已记下发布规范：**以后仅在待审批时去发布群 @加菲**，发布成功后不再发完结回执（14:56 那条如需撤回可点下方按钮）。

### Glow v3.2.7 双站生产发布
主站与国际站全量 6 个 Pod 已一致运行新版本。

```a2ui
{
  "type": "KeyValue",
  "layout": "list",
  "title": "生产发布状态",
  "items": [
    { "label": "主站 BU1 (2830690)", "value": "发布完结", "tone": "ok", "note": "14:37:28 · 4/4 Pod 一致运行 daeafb63" },
    { "label": "国际站 BU5 (2830691)", "value": "发布完结", "tone": "ok", "note": "14:49:01 · 2/2 Pod 一致运行 daeafb63" }
  ]
}
```

### 线上页面与隐私文案验收
主站线上入口与两份隐私声明均已生效；国际站公网因本机无海外代理未直连，但 BU5 Pod 已核验就绪。

```a2ui
{
  "type": "KeyValue",
  "layout": "list",
  "title": "线上验收结果",
  "items": [
    { "label": "主站入口与资源", "value": "HTTP 200", "tone": "ok", "note": "www.superun.com · 资源 20261215134843" },
    { "label": "线上隐私声明", "value": "已验收生效", "tone": "ok", "note": "含第三方 AI/语音转写与清单链接" },
    { "label": "国际站公网页面", "value": "本机未直连", "tone": "warn", "note": "无海外代理 TLS 失败；BU5 Pod 已就绪" }
  ]
}
```

```a2ui
{
  "type": "Column",
  "gap": "sm",
  "children": [
    {
      "type": "Collapsible",
      "title": "展开查看双站发布与线上验收明细",
      "badge": "6 项核验",
      "content": "- **主站 BU1**：`daeafb63`，4/4 Pod 就绪。\n- **国际站 BU5**：`daeafb63`，2/2 Pod 就绪。"
    },
    {
      "type": "Card",
      "title": "Glow 双站生产已全部上线，可进入提审收口",
      "badge": "生产已就绪",
      "badgeTone": "ok",
      "actions": [
        { "label": "填写提审拍板项", "variant": "filled", "prefill": "提审前这几项我拍板一下：\n1. 版本号（维持 0.2.1 / 升到 1.0.0）：\n2. 非语音 AI 授权：" },
        { "label": "撤回 14:56 发布群完结回复", "variant": "glass", "prompt": "帮我撤回 14:56 发到发布群的那条完结回复" }
      ]
    }
  ]
}
```
````

### 典型示例 2：真机构建交付 + 折叠验收指南 + 推进卡

```a2ui
{
  "type": "Column",
  "gap": "sm",
  "children": [
    {
      "type": "Collapsible",
      "title": "手机上验收速查",
      "subtitle": "切正式/预发版与英文视角",
      "badge": "2 步",
      "content": "1. **切非开发版**：侧边栏 → 设置 → 连续点「设置」标题 5 次 → 切换为 **正式版** 或 **预发版**，杀后台重开。\n2. **测英文视角**：iPhone 系统设置 → App → superun → 语言切为 **English**，进入算力值页确认可唤起 Apple 支付面板。"
    },
    {
      "type": "Card",
      "title": "已安装到张德辉的iPhone（Debug · 91e099a）",
      "badge": "待手机验收",
      "badgeTone": "accent",
      "actions": [
        { "label": "验收通过，准备提审打包", "variant": "filled", "prompt": "手机验收通过了，帮我准备下一步提审与打包清单" },
        { "label": "补充微调需求", "variant": "glass", "prefill": "手机上试了一下，需要调整：\n1. 界面/交互：\n2. 其他补充：" },
        { "label": "稍后验收，先搁置", "variant": "glass", "waitMatter": "稍后在手机上验收" }
      ]
    }
  ]
}
```

### 典型示例 2.5：折叠卡片收纳 SQL / 代码 / 表格明细

折叠展示建表 SQL、查询语句、脚本或配置时，优先使用 `Collapsible` 的 `language` + `code`（或嵌套 `CodeBlock` / 在 `content` 中使用带语言的围栏代码块 ```` ```sql ````），切勿把裸代码直接当普通文本段落塞进 `content`：

```a2ui
{
  "type": "Collapsible",
  "title": "展开查看完整建表 SQL",
  "badge": "23 列 · 4 索引",
  "language": "sql",
  "code": "CREATE TABLE support_user_traffic_attribution (\n  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '内部主键',\n  user_id BIGINT NOT NULL DEFAULT 0 COMMENT '用户ID',\n  PRIMARY KEY (id)\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;"
}
```

### 典型示例 3：整件任务收尾时的可选结案回执卡

```a2ui
{
  "type": "Card",
  "title": "隔离工作树已清理，本次文档更新与验收全部完成",
  "badge": "已收尾",
  "badgeTone": "ok",
  "actions": [
    { "label": "确认完成", "variant": "filled", "closeMatter": true },
    { "label": "打开线上文档", "variant": "glass", "href": "https://docs.example.com" }
  ]
}
```

## 1.5 对话内联 A2UI 工具小窗（`keyline_render_tool`）

Keyline 内置工具与自定义小工具均基于同一套 A2UI 协议，可以直接以**可交互工具小窗**形式嵌入对话流对应位置（0 Token 渲染，支持在消息内直接切美化/树形/压缩/编辑、并排对比、复制或在右侧边栏打开）。

- **何时使用**：回复中需要向用户展示**结构化 JSON 配置/接口载荷**（如已安装的 `json-viewer`）、**两段文本/配置差异**（`text-diff`）、**可扫二维码**（`qr-code`）、**色值与对比度**（`color-picker`）、**单位换算/计算结果**（`calc-converter`），或任何已安装的 **A2UI 小工具**时（先通过 `keyline_list_tools` 确认已安装），**不要直接把整段单行 JSON 或原始 diff 甩在普通代码块里**。
- **调用方式**：调用 `keyline_render_tool({ toolId, input, title?, inputFilePath?, height? })`，然后把返回的 1 行 `embedSnippet`（标准 ```` ```a2ui ```` 块）**原样贴在正文对应位置**即可（无需手工转义或重复输出原始 JSON，也支持通过 `inputFilePath` 直接读取本地文件零冗余 Token）。
- **外部渠道兼容**：同一段 `embedSnippet` 在 Keyline 桌面端渲染为实时可交互的 A2UI 工具小窗；发送到外部渠道时，宿主会自动降级为美观的格式化 JSON/diff/摘要文本，不会泄露原始协议 JSON。

示例（先调用 `keyline_render_tool({ toolId: "keyline.json-viewer", title: "android_manifest_official", input: { text: "..." } })`，再在正文对应位置粘贴返回的 `embedSnippet`）：

````markdown
配置核对无误后，按下方清单更新正式发布配置即可：

```a2ui
{"type":"Tool","toolId":"keyline.json-viewer","embedId":"te_a1b2c3d4e5f6","title":"android_manifest_official","subtitle":"JSON · 7 字段 · 312 B"}
```
````

## 2. 安全 Markdown 折叠块（`<details>`）

除 `a2ui` `Collapsible` 外，正文 Markdown 中也原生支持标准的 `<details><summary>标题</summary>...</details>`，Keyline 会安全渲染为与 A2UI 一致的原生折叠面板（默认收起，支持嵌套列表/表格/代码/链接）：

```markdown
<details>
<summary>展开查看完整变更文件清单（6 个文件）</summary>

- `src/a.ts`：...
- `src/b.ts`：...

</details>
```

## 3. 行内内部跳转链接

- 提及/唤起伙伴：`[伙伴名](keyline://agent/<agentId>?prefill=具体要该伙伴完成的事项)`（请使用伙伴列表中的完整 `id`，如 `agent:xxxx`；若当前语境明确建议由该伙伴完成某件具体事项，请务必在 `?prefill=` 中附上清晰完整的行动指令，用户在任务中点击即可直接带入 `@伙伴 行动指令` 并在当前任务唤起其介入；仅在单纯提及伙伴且无明确待办动作时省略 `?prefill=`）
- 跳转伙伴配置：`[配置](keyline://agent/<agentId>/config)`
- 跳转任务详情：`[任务名](keyline://task/<taskId>)`
- 跳转指定小工具：`[工具名](keyline://tool/<toolId>)`
- 跳转工具工作台：`[工具台](keyline://tools)`
- 引用交付产物：`[文件名](keyline://artifact/<artifactId>)`（仅在正文句子里顺手引用某个文件、或回指历史轮次产物时使用；本轮通过 `artifact_publish` 或 `outputs/` 发布的产物均走磁盘流式存储、无 16/64 MB 上限，且会自动在回复下方渲染为原生卡片，**不要再把它们逐条罗列成一排胶囊链接**；也不要把本地绝对路径或 `file://` 写成 Markdown 链接，会被过滤成纯文本，提及本地目录请用反引号行内代码）
- 跳转收件箱：`[收件箱](keyline://inbox)`

## 4. 原生领域卡片块（`keyline-card`）

使用 ```` ```keyline-card ```` 代码块输出单条 JSON 对象或数组，适合 Keyline 专用入口/系统卡片：
- **入口与系统动作类**：`partner`、`task`、`action`、`connector_qr`、`playbook`、`micro_tool`、`schedule`
- **多对象结构化视图类**：`summary`、`triage`（可直接在卡片里勾选改分组并同步活账本）、`table`

### 结论指标条（`summary`）

仅用于 2~3 个纯短数字分组计数（如 `3 / 8 / 3`）；多条带说明的状态核查项请优先用 `a2ui` `KeyValue(layout: "list")` 按模块分段展示：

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

- 调用 `team_upsert_agent`、`keyline_save_micro_tool`、`keyline_import_tool_package`、`connector_qr_begin` 或已启用的连接器授权工具返回 `cardSnippet` 后，工具返回值里已包含现成的卡片代码块。
- **直接将返回的 `cardSnippet` 原样输出在回复中**即可渲染原生工具卡片、伙伴卡片、权限直达按钮卡（`type: "action"`）或对话流高清二维码扫码卡（`type: "connector_qr"`，支持渠道接入与个人身份授权），无需手工改写 JSON。
