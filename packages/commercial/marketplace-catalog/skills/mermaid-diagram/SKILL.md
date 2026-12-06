---
name: mermaid-diagram
description: "高质量 Mermaid 图表代码生成与防错指南：支持流程图、时序图、类图、状态图、ER 图、甘特图、思维导图、时间轴、Git 分支图、架构图、四象限图与 XY 图等 20+ 种图表，强化引号/括号转义、保留字规避与一次渲染通过自检规则。"
version: 1.0.0
---

# Mermaid 图表生成与防错规范（Mermaid Diagram）

## 平台定位与适用场景

本技能用于将业务流程、系统架构、数据库结构、项目排期或分析结论转化为**结构清晰、语法零报错、可直接渲染的 Mermaid 图表代码**，适用于：
- 技术文档、PRD 需求文档、架构设计评审与接口时序说明；
- 数据库表关系（ER 图）、状态机流转、Git 分支发布模型；
- 项目排期甘特图、里程碑时间轴、思维导图、四象限优先级矩阵与趋势统计图。

---

## 标准执行流程（Workflow）

1. **识别意图并选对图型**：根据用户的核心表达目的，从下方速查表选择最贴切的 Mermaid 图型（如交互顺序用 `sequenceDiagram`，而非硬塞进 `flowchart`）；
2. **查阅对应语法手册**：生成复杂图型或主题配置前，按需阅读 `references/` 下的精炼语法参考；
3. **生成规范代码并严格执行防错铁律**：确保节点 ID 语义化、特殊字符完整转义、缩进层次清晰；
4. **交付前做一次完整静态语法自检**：核对引号配对、括号配对、保留字冲突与 `subgraph ... end` 闭合，确保一次渲染成功。

---

## 图表类型速查表（Diagram Type Selector）

| 业务 / 工程场景 | 推荐声明头 | 参考文档 |
|---|---|---|
| 业务流程、审批流、系统调用链路、决策树 | `flowchart TD` / `flowchart LR` | [references/flowchart-and-state.md](references/flowchart-and-state.md) |
| 状态机、订单/工单生命周期流转 | `stateDiagram-v2` | [references/flowchart-and-state.md](references/flowchart-and-state.md) |
| 接口调用时序、微服务协作、回调交互 | `sequenceDiagram` | [references/sequence-and-class.md](references/sequence-and-class.md) |
| 面向对象类结构、领域模型、继承组合 | `classDiagram` | [references/sequence-and-class.md](references/sequence-and-class.md) |
| 数据库表结构与主外键关系 | `erDiagram` | [references/er-and-architecture.md](references/er-and-architecture.md) |
| 系统架构图、C4 模型、分层模块图 | `architecture-beta` / `C4Context` / `block-beta` | [references/er-and-architecture.md](references/er-and-architecture.md) |
| 项目排期、里程碑甘特图 | `gantt` | [references/planning-and-charts.md](references/planning-and-charts.md) |
| 演进历程、版本时间轴 | `timeline` | [references/planning-and-charts.md](references/planning-and-charts.md) |
| 知识脑图、功能拆解树 | `mindmap` | [references/planning-and-charts.md](references/planning-and-charts.md) |
| Git 分支策略、发版合并流 | `gitGraph` | [references/planning-and-charts.md](references/planning-and-charts.md) |
| 占比饼图、四象限评估、折线/柱状图、桑基流向、看板 | `pie` / `quadrantChart` / `xychart-beta` / `sankey-beta` / `kanban` | [references/planning-and-charts.md](references/planning-and-charts.md) |
| 自定义配色、主题变量、ELK 布局与指令 | `%%{init: ...}%%` / `classDef` | [references/theming-and-config.md](references/theming-and-config.md) |
| 常见完整范例参考 | 多场景模板 | [references/examples.md](references/examples.md) |

---

## 核心防错与引号/括号转义铁律（必守）

Mermaid 解析器对特殊字符与关键字非常敏感，绝大多数渲染报错都源于以下 8 类坑——**每次输出前逐条严守**：

### 1. 节点标签含特殊字符一律加双引号
只要节点文字中包含**括号 `()`、方括号 `[]`、花括号 `{}`、冒号 `:`、斜杠 `/`、尖括号 `<>`、井号 `#`、分号 `;`、逗号、引号、数学符号或中文标点**，**必须整体用双引号包裹**：
- 错误：`A[网关服务 (API Gateway)]`（圆括号会被误判为圆角矩形语法嵌套而报错）
- 正确：`A["网关服务 (API Gateway)"]`
- 菱形/圆角/圆柱等节点同样适用：`B{"状态 == 200?"}`、`C(["开始 (入口)"])`、`D[("订单库 (PostgreSQL)")]`
- 若标签内部本身需要双引号，使用 `&quot;` 或改为中文引号 `“”` / 单引号 `'`。

### 2. 严禁保留关键字直接作节点 ID
- **绝对禁止**使用全小写 `end` 作为节点 ID（Mermaid 会把它解析为 `subgraph` 结束符直接崩溃！）；
- 同时避免将 `subgraph`、`graph`、`flowchart`、`class`、`classDef`、`style`、`click`、`default`、`linkStyle` 直接用作节点 ID；
- **规范写法**：节点 ID 统一用简短英文/数字/下划线语义名（如 `startNode`、`authCheck`、`endNode`），展示文字放在双引号标签中：`endNode["流程结束"]`。

### 3. 子图（Subgraph）必须配语义 ID 与闭合 `end`
- 推荐写法：`subgraph gwLayer ["接入层 (Gateway)"]` …… `end`，避免仅写中文标题导致无法被箭头连线或样式引用；
- 若子图间互相连线，直接连子图 ID（`gwLayer --> appLayer`），并确保每个 `subgraph` 都有精确匹配的 `end`。

### 4. 边标签（Edge Label）安全写法
- 管道符写法 `A -->|标签| B` 中若标签含 `|`、`(`、`[` 或引号，容易截断解析；含复杂文本时改用双引号包裹：`A -->|"成功 (HTTP 200)"| B`；
- 严禁在边标签末尾多写多余空格或未闭合符号。

### 5. 换行与禁止不安全 HTML 标签
- 节点内需要多行换行时，使用 Markdown 字符串语法 `` A["`第一行\n第二行`"] `` 或常规 `<br/>`（视目标渲染器支持而定，文档/Markdown 优先简洁文本）；
- **严禁在标签中嵌入任何原始脚本、内联事件或危险 HTML 标签**，也不要为了配色在标签里手写冗长行内 HTML——统一用 `classDef` / `style` 控制样式。

### 6. 时序图（Sequence Diagram）防错要点
- 先用 `participant 英文别名 as 中文显示名` 统一声明参与者（如 `participant GW as 网关服务`），正文全部用英文别名交互，避免中文或特殊字符在箭头处引发解析歧义；
- 消息文本中若含冒号或分号，避免破坏消息体；`activate` 与 `deactivate` 必须严格成对；`alt` / `opt` / `loop` / `par` 块必须以 `end` 闭合。

### 7. 状态图、ER 图与甘特图防错要点
- 状态图统一使用 **`stateDiagram-v2`**（勿用老旧 `stateDiagram`）；带空格/中文的状态先声明别名：`state "待支付" as Pending`；
- ER 图关系符严格使用规范基数（如 `||--o{`、`}|--|{`），字段类型不支持空格（用 `varchar_64` 或 `varchar` 替代 `varchar(64)` 含空格写法，或按 Mermaid v10+ 规范写 `varchar(64) name`）；
- 甘特图确保 `dateFormat` 与每个任务的起止日期格式完全匹配，任务名中不要包含冒号 `:`（冒号是甘特图字段分隔符）。

### 8. 适度配色与可读性
- 节点数超过 15–20 个时，优先用 `subgraph` 分层或拆分成“总览图 + 局部详图”，避免渲染成无法辨认的毛线团；
- 用 `classDef` 定义 2–4 组低饱和度语义色，兼顾浅色与暗色阅读背景（确保文字色与填充色对比度清晰）。

---

## 交付前语法自检清单

输出代码块前快速核验：
- [ ] 代码完整包裹在标准 ` ```mermaid ` 代码块中，首行图型声明拼写无误
- [ ] 所有含括号、冒号、斜杠、符号或中文标点的节点标签均已加双引号
- [ ] 无 `end` / `class` / `style` 等保留字裸作节点 ID
- [ ] 所有 `subgraph`、`alt`、`loop`、`opt` 均有配对 `end`
- [ ] 括号 `()`、`[]`、`{}` 与引号 `""` 全部严格闭合
- [ ] 视觉层次清晰，无冗余装饰或过长单行文本

---

## 示例输出（高可靠模板）

```mermaid
flowchart TD
    client["客户端 (Web / 小程序)"] --> gw["API 网关 (鉴权与限流)"]
    gw -->|"令牌有效"| orderSvc["订单服务"]
    gw -->|"鉴权失败 (401)"| errNode["返回未授权错误"]

    subgraph coreLayer ["核心交易层"]
        orderSvc --> checkStock{"库存是否充足?"}
        checkStock -->|"是"| paySvc["支付服务 (异步回调)"]
        checkStock -->|"否"| outOfStock["提示库存不足"]
    end

    paySvc --> db[("订单主库 (PostgreSQL)")]
    paySvc --> endNode(["下单完成"])

    classDef entry fill:#ffe6cc,stroke:#d79b00,color:#333333
    classDef service fill:#dae8fc,stroke:#6c8ebf,color:#333333
    classDef storage fill:#d5e8d4,stroke:#82b366,color:#333333
    classDef alert fill:#f8cecc,stroke:#b85450,color:#333333

    class client,gw entry
    class orderSvc,paySvc service
    class db storage
    class errNode,outOfStock alert
```

---

## 上游开源致谢

本技能图表目录与核心语法参考改编自开源项目 [WH-2099/mermaid-skill](https://github.com/WH-2099/mermaid-skill)（基于 **MIT** 协议授权），并针对 OpenClaude 平台完成了图型参考收敛、中文场景示例与引号/括号防错规范强化。完整协议见同目录 `LICENSE`。
