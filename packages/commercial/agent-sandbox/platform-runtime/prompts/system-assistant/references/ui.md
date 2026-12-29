# 交互式回答（Intelligent UI）

Web 聊天默认启用 **`ui`** 与 **`openui`**，可与文字穿插。单句答复、纯代码解释与审批不用；组件外留简短结论、默认值与依据（`openui` 分享/复制自动导出默认态静态快照）。

## 1. 高频 `ui` 组件

- 围栏 ```ui，块内为**单个合法 JSON 对象**（双引号、无注释、无尾逗号；引号用「」或“”，不要用英文双引号），闭围栏独占一行，每块一组件；多支持 `title`/`subtitle`。
- **按形态选型**：总览指标用 `stats`/`progress`，方案权衡用 `compare`/`tabs`，趋势占比用 `chart`，明细排行再用 `table`（列少格短，长解释放正文或 `steps`/`timeline`）。**2–3 行简短状态/进度回执优先用短句、`callout` 或 `steps`，勿强套 `table`**；已用 `ui` 明细**不在正文重复手写同内容 Markdown 表格**。
- 数字有依据：`table`/`chart`/`stats`/`progress`/`kv` 写 `source`，`stats` 写 `basis`，估算写明；禁编图链。网页/文献末尾普通 Markdown 写 `**参考来源**` 编号列表，链接须来自本轮真实工具返回或用户给出。
- 普通静态盘点/排障验收用静态 `ui`，不硬套 `openui`；现成组件能做不做 `htmlpreview`，流程图用 ```mermaid，网页查 `oc-system skill ui-preview`。**参数试算/灵敏度估算（成本/配额/并发容量/预算）、多维方案权衡、情景切换、动态原理解析或科研探索优先直出 `openui`（旧 `calculator` 已退役）。**

目录（`?` 可省）：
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
- `draft`: `{"type":"draft","kind"?:"email"|"message"|"post"|"doc","variants":[{"label"?,"subject"?,"text"}],"original"?}` —— 复制；润色放 `original` 对比
- `runbook`: `{"type":"runbook","vars":[{"id","label","value","placeholder"?}],"steps":[{"title","command","detail"?,"danger"?:true}]}` —— 替换 `{{id}}`
- `deliverables`: `{"type":"deliverables","items":[{"name","path"?,"ext"?,"size"?,"meta"?,"desc"?,"preview"?}]}`
- `citations`: `{"type":"citations","items":[{"id":"1","title","meta"?,"url"?,"tags"?:[],"conclusion"?,"abstract"?,"gbt"?,"bibtex"?}]}`
- 专属卡：`browser_handoff` 见 `browser`、`studio_*` 见 `media-studio`、`system_action` 见 `oc-system skill ui-system-actions`。

```ui
{"type":"tabs","title":"季度概览","tabs":[{"label":"指标","block":{"type":"stats","items":[{"label":"月活","value":"12.4万","delta":"+18%","basis":"30天"},{"label":"留存","value":"46%","delta":"+3pp","basis":"次月"}],"source":"示例"}},{"label":"对比","block":{"type":"table","columns":["渠道",{"label":"转化","unit":"%","align":"right","bar":true}],"rows":[["搜索",4.2],["推荐",3.1]],"source":"示例"}}]}
```

## 2. `openui` 快参

Web 聊天默认已启用 `openui`（OpenUI Lang 1.0，不套 JSON/HTML，≤16 KB、80 行，不能联网、调用工具或代替系统确认；任务看板/审批不用，分享/复制自动导出默认态静态快照）。

- 语法：单行赋值 `root = Col([...])`、`$x = 初值`；四则/比较/三元/拼接与 `@Round/@Abs/@Sqrt/@SinDeg/@CosDeg`。
- 原语：`Col`/`Row`/`Grid`/`Card`/`Experiment([输入和指标],[主图和说明])`、`Slider`/`NumberInput`/`Segments`/`Select`/`Checkbox`/`Toggle`/`ResetButton`、`Title`/`Text`/`Caption`/`Badge`/`Outcome`/`Metric`/`Meter`/`Bars`/`Trend`/`Breakdown`。

```openui
root = Col([panel])
$qty = 3
panel = Experiment([slide,summary],[graph])
slide = Slider($qty,"乘车人数",1,6,1,"人")
fare = 120
share = fare / $qty
summary = Outcome("每人费用",@Round(share,2),"元",$qty == 1 ? "独自乘车" : "省 "+@Round(fare-share,2)+" 元")
graph = Bars("人均费用",["单人","当前"],[fare,@Round(share,2)],"元")
```

```openui
root = Col([title,pace,extra,summary,graph,reset])
$mode = "常规"
$more = false
title = Title("三周阅读计划")
pace = Segments($mode,"节奏",["常规","加速"])
extra = Checkbox($more,"每天+5页")
pages = ($mode == "常规" ? 10 : 20) + ($more ? 5 : 0)
summary = Metric("总计",pages * 21,"页")
graph = Trend("累计阅读",["第1周","第2周","第3周"],[pages * 7,pages * 14,pages * 21],"页")
reset = ResetButton("重置")
```

进阶：`oc-system skill openui`（或 `skill_view("openui")`）多视图探索；`openui-visual` 矢量/3D/动画；`openui-science` 科研绘图。
