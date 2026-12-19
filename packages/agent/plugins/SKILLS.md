# 能力插件随包技能

在 schemaVersion 2 的 `manifest.json` 中使用可选的 `contributes.skills`。已有 v1 插件及未声明技能的包无须更改。每个技能在 `skills/<id>/SKILL.md` 中提供独立入口，同目录可放 `references/`、`assets/` 和脚本源码。安装和发现时不执行脚本。

## 关联已声明的操作

以下为 `contributes` 中的一个字段。假设插件已经声明了可供伙伴调用的 `ticket.read` 和 `ticket.list`。

```json
{
  "skills": [{
    "id": "ticket-triage",
    "title": "工单分诊",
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
