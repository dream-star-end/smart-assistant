# ER Diagram、Architecture 与 C4 架构图语法速查

## 一、实体关系图（ER Diagram）

### 关系基数符号（左端 `--` 右端）
- `||`：恰好一个（one and only one）
- `|o` / `o|`：零或一个（zero or one）
- `}|` / `|{`：一个或多个（one or more）
- `}o` / `o{`：零或多个（zero or more）
- `--`：实线（强标识关系）；`..`：虚线（非标识关系）

### 字段与键标注
支持 `PK`、`FK`、`UK` 与末尾双引号注释；字段类型尽量简洁无空格。

```mermaid
erDiagram
    USERS ||--o{ ORDERS : "places"
    ORDERS ||--|{ ORDER_ITEMS : "contains"
    PRODUCTS ||--o{ ORDER_ITEMS : "referenced_in"

    USERS {
        bigint id PK "用户主键"
        varchar email UK "登录邮箱"
        timestamp created_at "创建时间"
    }
    ORDERS {
        bigint id PK "订单主键"
        bigint user_id FK "下单用户"
        varchar status "订单状态"
        decimal total_amount "订单总额"
    }
    ORDER_ITEMS {
        bigint id PK
        bigint order_id FK
        bigint product_id FK
        int quantity "购买数量"
    }
    PRODUCTS {
        bigint id PK
        varchar sku UK "商品编码"
        decimal price "单价"
    }
```

---

## 二、系统架构图（Architecture Diagram）

声明头：`architecture-beta`（内置图标：`cloud`、`database`、`disk`、`internet`、`server`）。
连线使用端口方向 `L`（左）、`R`（右）、`T`（上）、`B`（下），如 `gw:R --> L:app`。

```mermaid
architecture-beta
    group edge(cloud)["边缘接入层"]
    service cdn(internet)["CDN 与 WAF"] in edge
    service gw(server)["API 网关"] in edge

    group core(cloud)["核心服务层"]
    service app(server)["业务应用集群"] in core
    service db(database)["主数据库"] in core
    service cache(disk)["Redis 缓存"] in core

    cdn:R --> L:gw
    gw:R --> L:app
    app:R --> L:db
    app:B --> T:cache
```

---

## 三、C4 架构图（C4Context / C4Container / C4Component）

适合分层展示系统上下文与容器边界（元素标识一律用无空格英文 ID，中文放描述参数）：

```mermaid
C4Context
    title 订单平台系统上下文图
    Person(buyer, "终端买家", "通过网页或小程序下单")
    System(orderSys, "订单核心系统", "处理下单、履约与退款")
    System_Ext(payExt, "第三方支付网关", "完成清结算与异步回调")

    Rel(buyer, orderSys, "提交订单与查询物流", "HTTPS")
    Rel(orderSys, payExt, "发起支付与接收回调", "HTTPS / JSON")
```

---

## 四、区块架构图（Block Diagram）

声明头：`block-beta`，通过 `columns N` 精确控制网格列宽，适合展示分层能力全景图：

```mermaid
block-beta
    columns 3
    ui["Web / 小程序前端"]:3
    space:3
    gw["统一网关"]:3
    space:3
    svcA["用户服务"] svcB["订单服务"] svcC["计费服务"]
    ui --> gw
    gw --> svcA
    gw --> svcB
    gw --> svcC
```
