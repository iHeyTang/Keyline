# 能力插件随包技能

在 `manifest.json` 中使用可选的 `contributes.skills`。依赖随包技能的插件请声明 `schemaVersion: 3`，这样只支持格式 2 的旧宿主会在覆盖前拒绝升级。当前宿主继续识别格式 2 中已有的技能。已有 v1 插件及未声明技能的包无须更改。每个技能在 `skills/<id>/SKILL.md` 中提供独立入口，同目录可放 `references/`、`assets/` 和脚本源码。安装和发现时不执行脚本。

## 关联已声明的操作

以下为 `contributes` 中的一个字段。假设插件已经声明了可供伙伴调用的 `ticket.read` 和 `ticket.list`。

```json
{
  "skills": [{
    "id": "ticket-triage",
    "title": "工单分诊",
    "summary": "按问题类型归类工单，列出优先处理的事项",
    "path": "skills/ticket-triage/SKILL.md",
    "actionIds": ["ticket.read", "ticket.list"]
  }]
}
```

入口的 YAML `name` 必须和目录、声明 ID 一致。用 `description` 说明适用场景，正文说明操作、缺失权限和失败时如何处理。保留相对路径及第三方许可。

```markdown
---
name: ticket-triage
description: 在需要查阅或归类已有工单时使用。
---

按工单编号核对原始记录，结果中附上来源。没有修改权限时提供分诊建议。
```

- `title` 和 `summary` 都是可选的。输入框显示技能名称、插件名和简短用途，支持按插件名、技能名、拼音和用途搜索。`summary` 使用不超过 160 字符的单行文本，省略时菜单沿用上游 `description`。展示摘要不会覆盖原版技能文件或更改授权。
- `actionIds` 任一操作在当前项目和账号获得有效授权后，伙伴才会看到该技能。省略时匹配该插件的任一有效伙伴工具授权。只读伙伴不依赖写权限挂载技能。
- 在伙伴的连接设置中逐个开关配套技能。禁用技能不会撤销工具权限，启用也不会增加权限。插件停用或卸载、撤销相关授权后，技能随之退出可用目录。
- 伙伴通过只读运行目录或 `skill_read` 访问文件。使用 `plugin:<slug>:<id>` 区分同名技能。不会将技能导入个人技能库或通过非主人会话分发。
- 每包校验入口、资源边界及文件摘要。升级请保留语义稳定的技能 ID，更新版本后检查授权。开发时可用 `node --test packages/agent/plugin-skills.test.mjs packages/agent/capability-skills.test.mjs` 测试。

## 直接使用远程 MCP

以下示例同样位于 `contributes` 内。使用支持资源元数据、动态客户端注册和授权码 PKCE 的 HTTPS 服务。服务器需给出工具描述和输入 Schema。

```json
{
  "accounts": [{
    "id": "studio",
    "title": "Studio",
    "mcpUrl": "https://studio.example.org/mcp",
    "mcpDiscovery": true,
    "mcpTimeoutSeconds": 1200
  }],
  "skills": [{"id": "studio-use", "path": "skills/studio-use/SKILL.md"}]
}
```

同一动态账号不再声明静态动作、连接器或 `mcpPlan`。操作名称、参数和参考说明来自远端的 `initialize` 与 `tools/list`。未授权的新工具不会对伙伴开放。声明为只读且没有破坏性提示的工具走读取路径，其余工具需在原任务确认。无法确认价格或目标时应拒绝提交。动态工具的费用、任务状态和成果取决于服务本身。

宿主按账号、伙伴和会话隔离远程请求。原生工具名与本轮可调用名的对应关系在运行时提供。伙伴拿到 pending 后用该账号的回执工具读取用户批准后的结果，避免重复提交。原有静态 MCP 计划继续支持已发布协议。

## 会话、恢复和升级

- 输入框只请求当前伙伴、项目与会话中可用的技能摘要。短名唯一时可输入 `$ticket-triage`，重名时选择完整的 `$plugin:example:ticket-triage`。个人技能保留同名短名。
- 每轮、切换引擎与重连时，用本轮实际权限重新准备目录。对不支持 MCP 的引擎只提供本地参考，不发送工具令牌。已进入模型上下文的历史内容无法撤回，后续调用会重新鉴权。
- 工作区备份保存关闭的技能、旧授权迁移状态及待核对的操作。恢复时需要重新选择账号并授权。清除提醒不会开通权限。
- 可用 `packKeylinePluginDir(dir, {signingKey})` 传入 Node.js 的 Ed25519 私钥对象。导入时验证签名，首次安装后按插件标识固定公钥指纹。首次安装需从可信渠道核对指纹。签名覆盖清单和全部载荷路径与内容。升级时拒绝更换公钥或去掉签名，未签名的历史插件仍可安装。
