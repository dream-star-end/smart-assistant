# 排期、规划与数据图表语法速查

涵盖：`gantt`（甘特图）、`timeline`（时间轴）、`mindmap`（思维导图）、`gitGraph`（Git 分支图）、`quadrantChart`（四象限）、`pie`（饼图）、`xychart-beta`（折线/柱状图）、`sankey-beta`（桑基图）与 `kanban`（看板）。

---

## 1. 甘特图（Gantt）
任务名中**禁止出现冒号 `:`**；状态标记：`done`、`active`、`crit`、`milestone`。

```mermaid
gantt
    title Q3 版本迭代排期
    dateFormat YYYY-MM-DD
    axisFormat %m-%d

    section 需求与设计
    需求评审冻结       :done, des1, 2026-07-01, 4d
    技术方案与原型     :active, des2, after des1, 5d

    section 研发与上线
    核心接口开发       :crit, dev1, after des2, 10d
    联调与全链路压测   :qa1, after dev1, 5d
    正式灰度发布       :milestone, rel1, after qa1, 0d
```

## 2. 时间轴（Timeline）
```mermaid
timeline
    title 产品演进里程碑
    2025 Q4 : 完成核心引擎原型 : 启动首批种子内测
    2026 Q1 : 发布 1.0 正式版 : 上线企业权限管理
    2026 Q2 : 开放插件市场 : 接入多区域容灾
```

## 3. 思维导图（Mindmap）
严格依赖**缩进层级**，单一根节点：
```mermaid
mindmap
  root(("产品增长体系"))
    获客拉新
      内容 SEO
      社区首发
    激活留存
      首日引导
      模板库复用
    商业变现
      团队订阅
      私有化定制
```

## 4. 四象限分析图（Quadrant Chart）
坐标取值范围 `[0, 1]`，适合优先级评估与竞品定位：
```mermaid
quadrantChart
    title 需求价值与研发成本评估
    x-axis "实施成本低" --> "实施成本高"
    y-axis "业务价值低" --> "业务价值高"
    quadrant-1 "重点攻坚 (P1)"
    quadrant-2 "立刻速赢 (P0)"
    quadrant-3 "暂缓观察 (P3)"
    quadrant-4 "谨慎评估 (P2)"
    "一键导出PDF": [0.22, 0.85]
    "多租户私有化": [0.82, 0.78]
    "界面换肤": [0.30, 0.25]
    "遗留数据重构": [0.75, 0.30]
```

## 5. 柱状 / 折线统计图（XY Chart）
```mermaid
xychart-beta
    title "月度活跃团队数与留存趋势"
    x-axis ["1月", "2月", "3月", "4月", "5月", "6月"]
    y-axis "活跃团队数" 0 --> 600
    bar [120, 180, 260, 340, 430, 520]
    line [120, 180, 260, 340, 430, 520]
```

## 6. 饼图（Pie）与 Git 分支图（gitGraph）
```mermaid
pie showData
    title 流量渠道占比
    "自然搜索 (SEO)" : 42
    "社区与口碑" : 28
    "内容投放" : 18
    "直接访问" : 12
```

```mermaid
gitGraph
    commit id: "init"
    branch feat/auth
    checkout feat/auth
    commit id: "add-oauth"
    commit id: "add-tests"
    checkout main
    merge feat/auth tag: "v1.1.0"
    commit id: "hotfix-log"
```

## 7. 桑基图（Sankey）与看板（Kanban）
- 桑基图采用三列 CSV（`源,目标,数值`）：
```mermaid
sankey-beta
访问落地页,注册试用,320
注册试用,完成首单配置,190
完成首单配置,付费转化,68
```
- 看板以缩进组织列与卡片：
```mermaid
kanban
  todo["待开始"]
    t1["补充接口限流单测"]
  doing["进行中"]
    t2["优化首页首屏加载"]
  done["已完成"]
    t3["完成支付回调幂等"]
```
