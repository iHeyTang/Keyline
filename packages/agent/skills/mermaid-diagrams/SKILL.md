---
name: mermaid-diagrams
description: 用流程图呈现步骤、决策和依赖关系，用时序图解释参与者之间的消息顺序。
metadata:
  display-name: 流程与关系图
---
当用户想看某个流程、系统关系或交互顺序时，直接在答复中写完整的 `mermaid` 围栏代码块，Keyline 会显示图解。选择一种视角，每张图回答一个问题。

- 步骤、分支或模块依赖使用 `flowchart TD` 或 `flowchart LR`。为节点使用稳定的 ASCII 标识符，把面向用户的标签写进双引号。判断条件写在分支线上。
- 按时间顺序解释多人或多系统之间的交互时使用 `sequenceDiagram`。为参与者声明别名，让箭头清晰指向收件方。
- 优先使用用户提供的实体和表述，说明必要的假设。标签采用用户的语言。拆开过密的结构，图下用一句话说明关键路径或转折。
- 使用标准节点、文字与连线。让 Keyline 处理布局和颜色。只使用 flowchart、graph 或 sequenceDiagram；省略 HTML、图片、外链、点击动作、脚本、CSS、前置配置和初始化指令。

流程格式示例：

```mermaid
flowchart TD
  Draft["准备材料"] --> Review{"材料齐全？"}
  Review -->|是| Submit["提交"]
  Review -->|否| Draft
```

时序格式示例：

```mermaid
sequenceDiagram
  participant U as 用户
  participant A as 助手
  U->>A: 提交问题
  A-->>U: 交付结果
```
