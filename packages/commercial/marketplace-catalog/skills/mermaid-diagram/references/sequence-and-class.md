# Sequence Diagram & Class Diagram 语法速查

## 一、时序图（Sequence Diagram）

### 参与者声明与别名（强推荐）
始终先声明英文别名再映射中文显示名，彻底规避中文/括号在消息行引起解析歧义：
- `actor User as 终端用户`
- `participant GW as API 网关`
- `participant Svc as 业务服务`
- `participant DB as 数据库`

### 箭头类型
| 语法 | 含义 |
|---|---|
| `A->>B: 文本` | 实线实心箭头（同步调用） |
| `B-->>A: 文本` | 虚线实心箭头（响应返回） |
| `A-)B: 文本` | 实线异步箭头（消息队列/事件） |
| `A--)B: 文本` | 虚线异步箭头 |
| `A-xB: 文本` | 实线叉号（失败/丢弃） |

### 激活条、条件、循环、并行与注释
- 简写激活/去激活：`A->>+B: 请求` 与 `B-->>-A: 返回`（成对出现）
- 控制块：`alt ... else ... end`、`opt ... end`、`loop ... end`、`par ... and ... end`、`critical ... option ... end`、`rect rgb(235, 245, 255) ... end`
- 注释：`Note right of GW: 校验签名`、`Note over GW,Svc: 内部专线调用`
- 自动编号：顶部加 `autonumber`

```mermaid
sequenceDiagram
    autonumber
    actor User as 用户
    participant GW as API 网关
    participant Auth as 鉴权服务
    participant Order as 订单服务

    User->>+GW: 创建订单请求
    GW->>+Auth: 校验会话令牌
    alt 令牌有效
        Auth-->>-GW: 返回用户身份
        GW->>+Order: 转发下单请求
        Order-->>-GW: 返回订单号
        GW-->>-User: 200 OK
    else 令牌失效
        Auth-->>GW: 401 未授权
        GW-->>User: 提示重新登录
    end
```

---

## 二、类图（Class Diagram）

### 可见性与成员语法
- `+` public、`-` private、`#` protected、`~` package
- 泛型使用波浪号 `~T~`（避免直接写 `<T>` 冲突）：`List~OrderItem~`
- 构造/注解：`<<interface>>`、`<<abstract>>`、`<<enumeration>>`

### 类间关系
| 关系 | 语法 | 含义 |
|---|---|---|
| 继承 | `Child --\|> Parent` | 泛化 |
| 实现 | `Impl ..\|> Interface` | 接口实现 |
| 组合 | `Order *-- OrderItem` | 强生命周期绑定 |
| 聚合 | `Team o-- Member` | 弱拥有关系 |
| 关联 | `User --> Profile` | 单向引用 |
| 依赖 | `Service ..> Repository` | 虚线依赖 |

```mermaid
classDiagram
    class PaymentGateway {
        <<interface>>
        +charge(orderId: String, amount: Decimal) Receipt
        +refund(txId: String) Boolean
    }
    class Order {
        +String id
        -Decimal totalAmount
        +pay(gateway: PaymentGateway) void
    }
    class OrderItem {
        +String sku
        +int quantity
    }
    Order "1" *-- "1..*" OrderItem : 包含
    Order ..> PaymentGateway : 依赖
```
