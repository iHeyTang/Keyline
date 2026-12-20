---
name: keyline-connectors
description: 按已安装插件声明为 Keyline 伙伴接入或管理外部账号、扫码、私聊、话题和回复策略。
metadata:
  display-name: 外部渠道接入
---

# Keyline 外部渠道接入

只用宿主授权的连接器工具。工具尚未列出时，用 `keyline_toolset_help({ toolset: "connectors" })` 查看签名，通过 `keyline_toolset_read` 或 `keyline_toolset_exec` 调用。缺少管理权限时按界面提示申请。不要查看数据库、读取密钥文件或代点设置。

## 定位账号

先调用 `connector_list({ includePlatforms: true })`。从返回值读取完整的 `platform`、身份、支持的接入方式和字段，保留 `ext:` 前缀。找不到目标插件时告知用户安装或启用。区分多个账号，核对伙伴、端点和绑定。用 `connector_list_chats` 限定伙伴与平台，核实群和具体话题。

## 接入与授权

- 只有用户明确需要建立新连接且平台声明支持扫码时才调用 `connector_qr({ action: "begin", platform, agentId })`。将 `cardSnippet` 原样放进回复，由桌面端显示并轮询。核对伙伴与会话，不要复制二维码到其他会话。
- 已接入账号的个人授权、文档访问、续期和工具授权，按对应插件指引复用原连接。重复扫码接入可能创建另一个机器人。
- 需要凭据时，引导用户在连接设置的安全输入框填写。不要让用户在聊天中发送口令、Token 或带密钥的 URL。不要在普通配置、日志或回复里回显凭据。
- 仅传递所选平台声明的配置字段。用 `connector_upsert` 更新策略时传原 `bindingId` 与变更字段，保留其他范围和审批策略。删除绑定前核对目标并确认。

## 测试与回执

只读会话只查现有状态。需要主动检查时选择已核实的绑定或端点。若 `verifySendsMessage` 为真，说明试发对象并按宿主审批流程调用 `connector_test`。区分已连接、业务写入成功、部分同步及结果未确认，超时后先回读，避免重复发送。
