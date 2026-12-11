---
name: keyline-browser
description: 使用 Keyline 内置多页签受控浏览器执行网页访问、信息查询与表单操作，并在登录、验证码或支付时规范交由人工接管。
metadata:
  display-name: 内置浏览器与接管
---

# Keyline 内置浏览器与人工接管

当需要代办网页操作（如打开网页、查询后台数据、填写表单、截图核验或点击交互）时，使用 Keyline 原生内置浏览器 MCP 工具，严禁通过系统桌面操控模拟鼠标点击外部浏览器窗口。

## 1. 独立多页签与常用操作

每个任务与伙伴会自动分配独立的内置浏览器页签，互不干扰：
- 打开与页签切换：`browser_open`、`browser_list_tabs`、`browser_switch_tab`、`browser_navigate`、`browser_close`
- 页面读取与交互：`browser_snapshot`（获取结构化元素树与引用）、`browser_click`、`browser_type`、`browser_scroll`、`browser_screenshot`

常规节奏：先 `browser_open` / `browser_navigate` → `browser_snapshot` 查看当前页面结构 → 按元素引用执行 `browser_click` / `browser_type` / `browser_scroll` → 需要视觉确认时用 `browser_screenshot`。

## 2. 人工接管红线（必须遵守）

凡遇到以下任一场景，**必须立即调用 `browser_request_takeover`**，将当前页签交由用户在 Keyline 内置浏览器界面手动操作，切勿尝试自行绕过或猜测凭据：
- 扫码登录、账号密码登录、二次验证（2FA / 短信验证码）
- 人机验证码（CAPTCHA / 滑块 / 点选）
- 支付、下单付款、资金划转
- 不可逆的最终高风险提交确认

调用 `browser_request_takeover` 时清楚说明需要用户完成什么动作；待用户点击「已完成，交还伙伴继续」后，再先 `browser_snapshot` 确认最新页面状态并继续推进。
