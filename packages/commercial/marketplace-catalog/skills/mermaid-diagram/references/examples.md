# Mermaid 常见工程与产品场景完整范例

以下范例均已应用引号转义、语义 ID 与防错规范，可直接作为生产模板复用。

## 1. 审批与异常处理流程图

```mermaid
flowchart TD
    startNode(["员工提交报销单"]) --> amtCheck{"金额是否 > 5000 元?"}
    amtCheck -->|"否 (常规)"| mgr["直属主管审批"]
    amtCheck -->|"是 (大额)"| dir["部门总监审批"]

    mgr --> mgrPass{"是否通过?"}
    dir --> dirPass{"是否通过?"}

    mgrPass -->|"通过"| fin["财务复核与打款"]
    dirPass -->|"通过"| fin
    mgrPass -->|"驳回"| revise["退回修改补充票据"]
    dirPass -->|"驳回"| revise

    revise --> startNode
    fin --> doneNode(["打款完成并归档"])
```

## 2. 微服务异步下单与回调时序图

```mermaid
sequenceDiagram
    autonumber
    participant Web as 前端页面
    participant Order as 订单服务
    participant MQ as 消息队列
    participant Inv as 库存服务
    participant Notify as 通知服务

    Web->>+Order: 提交订单 (含幂等键)
    Order->>Order: 落库并生成待履约订单
    Order-)MQ: 发布 OrderCreated 事件
    Order-->>-Web: 返回下单受理成功

    par 并行消费
        MQ-)Inv: 扣减可用库存
    and
        MQ-)Notify: 发送站内信与微信模板通知
    end
```

## 3. 多阶段发布状态机

```mermaid
stateDiagram-v2
    [*] --> Pending
    state "待发布" as Pending
    state "灰度 5%" as Canary
    state "灰度 30%" as StagingRollout
    state "全量上线" as FullLive
    state "已回滚" as RolledBack

    Pending --> Canary : 启动灰度
    Canary --> StagingRollout : 告警为 0 且指标正常
    Canary --> RolledBack : 触发错误率阈值
    StagingRollout --> FullLive : 观察期通过
    StagingRollout --> RolledBack : 人工中止回滚
    FullLive --> [*]
    RolledBack --> Pending : 修复并重新打包
```

## 4. 典型 SaaS 核心数据模型（ER 图）

```mermaid
erDiagram
    WORKSPACES ||--o{ MEMBERS : "has"
    WORKSPACES ||--o{ PROJECTS : "owns"
    PROJECTS ||--o{ TASKS : "contains"

    WORKSPACES {
        uuid id PK
        varchar name "工作区名称"
        varchar plan "订阅套餐"
    }
    MEMBERS {
        uuid id PK
        uuid workspace_id FK
        varchar role "成员角色"
    }
    PROJECTS {
        uuid id PK
        uuid workspace_id FK
        varchar status "项目状态"
    }
    TASKS {
        uuid id PK
        uuid project_id FK
        varchar priority "优先级"
        timestamp due_at "截止时间"
    }
```
