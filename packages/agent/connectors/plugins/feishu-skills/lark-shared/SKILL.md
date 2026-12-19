---
name: lark-shared
description: 核对飞书机器人和个人身份、授权范围，诊断账号或权限不足。用于当前连接的权限问题。
---

> **在 Keyline 中** 仅使用当前授权的飞书插件工具。下文及附属资料中的 CLI、API、身份选择和确认参数只作概念参考，不执行外部命令、配置账号或绕过审批。缺少操作时说明限制，写入和发送分别等待审批。
>
> 身份按当前连接的机器人或个人授权确定。需要补权时说明缺少的范围，由用户通过 Keyline 的连接设置授权。不要展示或传送凭据。

# lark-cli 共享规则

所有 `lark-*` skill 共享的底座：身份、认证、输出契约与高风险操作。

## 通用准则

1. 调用前核对当前已授权工具的参数。

2. **身份决定你代表谁操作**：`--as user` 代表用户本人（能看到、也能操作其日历、云空间/云盘/云存储等个人资源），`--as bot` 代表应用自己，应用级操作，只能访问bot自己的资源，bot 查用户资源会返回空成功而非报错。动手前先搞清楚身份`identity`。身份模型和权限管理 → [`lark-shared-identity-and-permissions.md`](references/lark-shared-identity-and-permissions.md)。

3. 授权由 Keyline 的连接设置管理，不自行登录、配置应用或生成授权链接。

4. 按工具回执判断结果，等待审批和未知状态都不能视作成功。


## 安全规则

1. **禁止输出密钥**（appSecret、accessToken等）到终端明文。

2. **写入/删除操作前必须确认用户意图**。

3. 通过 Keyline 的审批卡核对实际操作和目标。

4. 无审批结果时不执行写入，拒绝后不通过其他渠道重试。

5. **文件路径只接受相对路径**：`--file`、`--output`、`--output-dir`、`@file` 等路径参数只接受 cwd 下的相对路径，传绝对路径会报 `unsafe file path`。数据输入（`@file`、大 JSON）优先用 stdin 传入，避免路径和转义问题。


## 官方 CLI 参考索引

仅在需要了解相关概念时查阅，不按参考中的命令执行。

| 主题 | Reference |
|---|---|
| 个人与机器人身份、权限范围 | [身份与权限](references/lark-shared-identity-and-permissions.md) |
| 需要依赖 JSON 输出契约判断成功 / 失败、读取 stdout / stderr，或为命令编写脚本与封装 | [`lark-shared-output-contract.md`](references/lark-shared-output-contract.md) |
| 准备执行high-risk-write(高风险操作)、判断命令风险等级、遇到退出码 exit 10、`confirmation_required`、确认后重试 | [`lark-shared-high-risk-approval.md`](references/lark-shared-high-risk-approval.md) |
| 应用配置概念 | [配置参考](references/lark-shared-config-init.md) |
| 用户询问 notice、CLI版本更新、或输出含 `_notice`（升级 / skills 落后 / 废弃命令提示）| [`lark-shared-update-notice.md`](references/lark-shared-update-notice.md) |
