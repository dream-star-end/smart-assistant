# Flowchart & State Diagram 语法速查

## 一、流程图（Flowchart）

### 方向声明
- `flowchart TD` / `TB`：自上而下
- `flowchart LR`：从左到右（适合水平流程/泳道）
- `flowchart BT` / `RL`：自下而上 / 从右到左

### 常用节点形状（标签含括号/符号时必加双引号）
| 形状 | 语法 | 适用场景 |
|---|---|---|
| 矩形 | `id["文本"]` | 处理步骤、模块 |
| 圆角矩形 | `id("文本")` | 通用节点 |
| 胶囊（起止） | `id(["开始 / 结束"])` | 流程起止点 |
| 菱形（判断） | `id{"条件判断?"}` | 分支条件 |
| 圆柱（存储） | `id[("PostgreSQL")]` | 数据库/缓存 |
| 子程序 | `id[["子流程"]]` | 可复用流程 |
| 平行四边形 | `id[/"输入数据"/]` | 输入输出 |
| 六边形 | `id{{"预处理 / 配置"}}` | 准备步骤 |
| 双圆形 | `id((("核心节点")))` | 焦点/终态 |

### 连线类型
- `A --> B`：实线箭头；`A --- B`：实线无箭头
- `A -.-> B`：虚线箭头（异步/可选）
- `A ==> B`：加粗主路径箭头
- `A -->|"成功 (200)"| B`：带引号的边标签（防 `()`、`:`、`|` 破坏解析）
- `A <--> B`：双向箭头

### 子图（Subgraph）与样式
```mermaid
flowchart LR
    subgraph apiLayer ["接入层"]
        direction TB
        gw["API 网关"] --> auth["鉴权服务"]
    end
    subgraph dataLayer ["数据层"]
        db[("主数据库")]
    end
    auth -->|"放行"| db

    classDef accent fill:#dae8fc,stroke:#6c8ebf,color:#1a1a1a
    class gw,auth accent
```

### 防错提醒
- 禁止用全小写 `end` 作节点 ID（改为 `endNode["结束"]`）；
- 节点内括号如 `(V2)` 必须整体放进双引号：`step1["版本发布 (V2)"]`。

---

## 二、状态图（State Diagram v2）

始终使用 **`stateDiagram-v2`**。

### 基本语法
- 起止状态：`[*]`
- 声明中文/带空格状态别名：`state "待支付" as Pending`
- 状态转换：`Pending --> Paid : 支付回调成功`
- 复合状态（嵌套子状态）与并发分隔 `--`：
```mermaid
stateDiagram-v2
    [*] --> Draft
    state "草稿" as Draft
    state "审核中" as Reviewing
    state "已发布" as Published
    state "已驳回" as Rejected

    Draft --> Reviewing : 提交审核
    state checkChoice <<choice>>
    Reviewing --> checkChoice : 审核结果
    checkChoice --> Published : 通过
    checkChoice --> Rejected : 驳回
    Rejected --> Draft : 修改重提
    Published --> [*]

    note right of Reviewing
        SLA: 24 小时内完成审批
    end note
```
