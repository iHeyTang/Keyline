# 能力插件的资源面板

桌面会话与事项侧栏复用已有的 `resources[].view`。同一 `view.id` 的每个资源都可声明相同的 `panelEntry`。面板和技能相互独立。面板需由用户在外部连接中选择显示。

```json
{
  "id": "queue",
  "title": "收件箱",
  "section": "工单",
  "actions": ["ticket.list", "ticket.reply"],
  "panelEntry": "inbox.html"
}
```

入口是包根目录下的单个自包含 UTF-8 HTML 文件，文件名用英文字母、数字、下划线和连字符，首字符为字母或数字，最大 512 KiB。内联脚本及样式，图标可用内联 SVG。宿主在导入时保存文件摘要，在加载和调用时验证。未声明入口、文件失效或面板加载失败时使用原有的基础操作。旧宿主按原有 schemaVersion 兼容策略处理，因此应保留完整的动作、资源、分组和输入定义。

## 面板可以做什么

宿主在沙箱中注入 `window.keyline`。可用字段为 `locale`（zh 或 en）、`account`（账号类型）、`actions`（当前视图中该身份的动作标识）及 `canReference`。通过 `html[data-theme=dark]` 适配深色模式。面板负责布局、选择、检索、翻页、空态、错误与编辑体验。外部内容用 textContent 渲染。

每次用户点击或键盘操作可以发起一次请求。处理 Promise 失败并保留用户输入。切换账号、会话或插件版本时原面板销毁。

- `await keyline.run(actionId, input)` 返回包含 `id`、`actionId`、`input`、`risk`、`status`、`result`、`error` 的本次回执。失败抛出异常。写入、删除、外发和付费仍需用户在宿主核对批准。收到 pending 后监听 window 上的 `keyline-receipt` 事件，使用 `event.detail.id` 匹配后续状态。不要自动重发。
- `await keyline.reference(receipt.id, partId?)` 在本地聊天草稿引用只读结果或其中一个可引用的片段，正文和来源由宿主从原回执取得。不会发出消息。
- `await keyline.open(receipt.id)` 请求宿主打开结果中校验过的链接。

只接受当前面板发起的操作返回的回执。宿主限定绑定的插件、身份、操作和会话，执行时复核。面板没有审批、授权、设置、任意 URL、任意写草稿或通用 RPC 接口。请勿向 HTML 传入凭据。连接器和数据转换留在插件自己的实现内。
