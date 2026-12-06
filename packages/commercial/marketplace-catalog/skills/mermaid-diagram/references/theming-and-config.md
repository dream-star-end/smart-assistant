# 主题、指令与布局配置速查（Theming & Directives）

## 1. 内置主题（Themes）

通过图表顶部的 YAML frontmatter 或 `%%{init: ...}%%` 指令指定：
- `default`：经典蓝紫配色
- `neutral`：黑白灰极简商务风（最适合打印与正式报告）
- `forest`：绿色清爽风
- `dark`：暗黑主题
- `base`：**唯一支持深度自定义 `themeVariables` 的基础主题**

### 推荐方式：YAML Frontmatter 配置（Mermaid v10.5+）
```mermaid
---
config:
  theme: base
  themeVariables:
    primaryColor: "#dae8fc"
    primaryBorderColor: "#6c8ebf"
    primaryTextColor: "#1a1a1a"
    lineColor: "#4a5568"
    fontSize: "14px"
---
flowchart LR
    A["需求对齐"] --> B["技术设计"] --> C["上线验收"]
```

### 兼容方式：Init 指令
```mermaid
%%{init: {'theme': 'neutral', 'flowchart': {'curve': 'basis'}}}%%
flowchart LR
    A["输入"] --> B["处理"] --> C["输出"]
```

## 2. 布局引擎与连线样式

- **默认布局（dagre）**：适合绝大多数中小规模流程图；
- **ELK 布局（复杂大图）**：当节点多、子图嵌套深、交叉连线多时，在 frontmatter 中设 `layout: elk`；
- **手绘草图风**：设 `look: handDrawn`；
- **连线弧度**：`flowchart.curve` 可选 `basis`（平滑曲线）、`linear`（折线）、`stepAfter`（正交阶梯线）。

## 3. 节点级语义样式（classDef）

优先用 `classDef` 定义语义角色类，再用 `class` 批量绑定，不要逐个写冗长 `style`：

```mermaid
flowchart TD
    a["入口网关"] --> b["业务服务"] --> c[("数据库")]
    b --> d["告警降级"]

    classDef gateway fill:#ffe6cc,stroke:#d79b00,stroke-width:1.5px,color:#1a1a1a
    classDef service fill:#dae8fc,stroke:#6c8ebf,stroke-width:1.5px,color:#1a1a1a
    classDef storage fill:#d5e8d4,stroke:#82b366,stroke-width:1.5px,color:#1a1a1a
    classDef danger fill:#f8cecc,stroke:#b85450,stroke-width:1.5px,color:#1a1a1a

    class a gateway
    class b service
    class c storage
    class d danger
```

## 4. 关键防错原则

- `themeVariables` 仅在 `theme: base` 下完全生效；
- 颜色值统一写 6 位十六进制 `#RRGGBB`（不要用不稳定的 CSS 变量或命名色），并始终显式指定 `color` 保证高对比度；
- 严禁在配置块或图表内容中使用任何不安全内联 HTML 标记。
