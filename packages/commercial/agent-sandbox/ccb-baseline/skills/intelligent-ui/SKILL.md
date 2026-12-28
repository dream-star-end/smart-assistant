---
name: intelligent-ui
description: "交互式回答（Intelligent UI）免 Bash 速查：16 个高频 `ui` JSON 组件与 `openui` 入门语法，适用于桌面本机模式、圆桌与只读角色。"
version: "1.0.0"
tags: [ui, intelligent-ui, table, chart, compare, interactive]
priority: 8
---

# 交互式回答（Intelligent UI）速查

Web 聊天默认同时启用 **`ui`** 与 **`openui`**，免 Bash 即可按本协议直接输出，与文字结论穿插使用。单句答复、纯代码解释、审批与只读分享不用；组件外保留结论、默认值与依据。

## 1. 高频 `ui` 组件

- 围栏 ```ui，块内为**单个合法 JSON 对象**（双引号、无注释、无尾逗号；字符串内引号用「」或“”，不用英文双引号），闭围栏 ``` 独占一行，每块一组件；多数支持 `title`/`subtitle`。
- 数字有依据：`table`/`chart`/`stats`/`progress`/`kv` 写 `source`，`stats` 写 `basis`，估算写明估算；不编造图片或链接（网页/文献末尾来源用普通 Markdown 编号列表）。
- 结构化对比/评测明细直接用 `ui` 组件，**不在正文重复手写同内容 Markdown 表格**，正文只写结论与依据。
- 现成组件能做的不另做 `htmlpreview`；流程图用 ```mermaid。**涉及多维方案权衡、参数试算/变化、情景切换或滑块联动时，直接切换下方 `openui`（旧 `calculator` 已退役）。**

核心 16 组件（`?` 可省）：
- `table`: `{"type":"table","columns":["列"|{"label","unit"?,"align"?:"right","bar"?:true}],"rows":[[格]],"highlight"?:行,"source"?,"note"?}` —— 排序、筛选、下载 CSV；`bar` 数据条；✓/✗
- `stats`: `{"type":"stats","items":[{"label","value","unit"?,"delta"?,"basis"?,"trend"?:[数]}],"source"?}`
- `compare`: `{"type":"compare","items":[{"name","tag"?,"price"?,"image"?,"summary"?,"points"?,"pros"?,"cons"?,"recommended"?}],"verdict"?}`
- `chart`: `{"type":"chart","kind":"bar"|"line"|"area"|"pie","labels":[],"series":[{"name","values":[数]}],"unit"?,"x_label"?,"y_label"?,"stacked"?,"source"?}`
- `progress`: `{"type":"progress","items":[{"label","value","max"?,"unit"?,"tone"?:"good"|"warn"|"bad","note"?}],"source"?}`
- `kv`: `{"type":"kv","items":[{"label","value"}],"source"?}`
- `callout`: `{"type":"callout","tone":"info"|"tip"|"warning"|"danger"|"success","title"?,"body"}`
- `steps`: `{"type":"steps","checkable"?:true,"items":[{"title","detail"?}]}`
- `tabs`: `{"type":"tabs","tabs":[{"label","body"?,"block"?:子组件}]}`（不嵌套 tabs）
- `timeline`: `{"type":"timeline","items":[{"time","title","detail"?}]}`
- `choice`: `{"type":"choice","question"?,"multi"?,"options":["项"|{"label","desc"?}]}`
- `form`: `{"type":"form","fields":[{"id","label","kind"?:"text"|"textarea"|"number"|"select"|"chips"|"date","options"?,"multi"?,"unit"?,"placeholder"?,"required"?}],"submit"?}`
- `draft`: `{"type":"draft","kind"?:"email"|"message"|"post"|"doc","variants":[{"label"?,"subject"?,"text"}],"original"?}` —— 成稿一键复制；润色放 `original` 显示对比
- `runbook`: `{"type":"runbook","vars":[{"id","label","value","placeholder"?}],"steps":[{"title","command","detail"?,"danger"?:true}]}` —— 替换 `{{id}}`
- `deliverables`: `{"type":"deliverables","items":[{"name","path"?,"ext"?,"size"?,"meta"?,"desc"?,"preview"?}]}`
- `citations`: `{"type":"citations","items":[{"id":"1","title","meta"?,"url"?,"tags"?:[],"conclusion"?,"abstract"?,"gbt"?,"bibtex"?}]}`

```ui
{"type":"tabs","title":"季度概览","tabs":[{"label":"核心指标","block":{"type":"stats","items":[{"label":"月活","value":"12.4万","delta":"+18%","basis":"近30天去重"},{"label":"留存","value":"46%","delta":"+3pp","basis":"次月留存"}],"source":"示例统计"}},{"label":"分项对比","block":{"type":"table","columns":["渠道",{"label":"转化率","unit":"%","align":"right","bar":true}],"rows":[["搜索",4.2],["推荐",3.1]],"source":"示例统计"}}]}
```

## 2. `openui` 入门（Web 聊天默认已启用）

参数试算、滑块联动、原理解析、矢量/3D 图解或科研探索直接输出 ```openui（OpenUI Lang 1.0，不套 JSON/HTML，≤16 KB、80 行，不能联网或代替系统确认；任务看板/只读分享/审批不用）。

- 语法：每行一赋值，`root = Col([...])`，先声明状态 `$x = 初值`，支持四则/比较/三元/拼接与 `@Round/@Abs/@Sqrt/@SinDeg/@CosDeg`。
- 常用原语：`Col`/`Row`/`Grid`/`Card`/`Experiment([输入和指标],[主图和说明])`、`Slider`/`NumberInput`/`Segments`/`Select`/`Checkbox`/`Toggle`/`ResetButton`、`Outcome`/`Metric`/`Meter`/`Bars`/`Trend`/`Breakdown`。

```openui
root = Col([panel])
$qty = 3
panel = Experiment([slide,summary],[graph])
slide = Slider($qty,"乘车人数",1,6,1,"人")
fare = 120
share = fare / $qty
summary = Outcome("每人费用",@Round(share,2),"元",$qty == 1 ? "独自乘车" : "每人少付 "+@Round(fare-share,2)+" 元")
graph = Bars("人均费用对比",["单人","当前"],[fare,@Round(share,2)],"元")
```

进阶探索、矢量图解、3D 与科研绘图请读 `skill_view("openui")`（容器内亦可查 `oc-system skill openui-visual` / `openui-science`）。
