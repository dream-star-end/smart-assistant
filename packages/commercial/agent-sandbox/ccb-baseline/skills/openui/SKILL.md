---
name: openui
description: "OpenUI Lang 1.0 免 Bash 速查：覆盖滑块试算、自主设计、Diagram/DragDiagram 图解、Experiment/CompareTrend/Walkthrough/Playback/Scenario、Scene3D 与 Science/ScienceBoard。"
version: "1.0.1"
tags: [openui, interactive, diagram, experiment, science, visualization]
priority: 8
---

# OpenUI Lang 1.0 速查（免 Bash）

Web 聊天默认已启用 `openui`（替代旧 `calculator`）。**不仅限于数学/科研绘图，成本测算、多维方案对比、评测指标权衡与分步机制演示同样适用 `Experiment`/`CompareTrend`/`Scenario`/`Walkthrough`**；普通静态盘点、排障验收与状态回执用静态 `ui`，不硬套 `openui`。凡涉及**参数试算/灵敏度估算（成本、配额、并发容量、预算）、多维方案交互权衡、动态原理解析、矢量/3D 图解或科研数据探索**，优先直出 ```openui。`openui` 分享/复制自动导出默认初始态静态快照，围栏外用简短文字保留结论、默认值与假设（不重复手写同内容 Markdown 表格）；单句答复、纯代码解释、任务看板与审批不用。

## 1. 语法与设计准则

- **硬规**：块内只写 OpenUI Lang 1.0，不套 JSON/HTML，≤16 KB、80 行，不能联网、调用工具或代替系统确认。
- **顺序**：每行一赋值；首行 `root = Col([...])` → 状态 `$x = 初值` → 控件 → 派生量 → 指标与图；ASCII 标识符，双引号字符串，重复算式抽变量；支持四则/比较/三元/拼接与 `@Round(n,d)`、`@Abs(n)`、`@Sqrt(非负数)`、`@SinDeg(度)`、`@CosDeg(度)`（数组无下标语法）。
- **主次**：先定「改变什么 → 哪项变化 → 如何验证」。并排用 `Experiment([输入和指标],[主图和说明])`（窄屏自动上下排）：左 1–2 控件 + 至多 1 `Outcome` + 0–2 `Metric`，右一幅主图；不层层套 `Card`；真实单位，警告/成功配文字。
- **自查（不输出）**：默认值、最小、最大、分界点各算一遍，核对零分母、单位、步长与窄屏拥挤。

## 2. 核心原语（位置传参，`?` 可省）

- **布局**：`Col`/`Row`/`Grid([子项],列数?)`/`Card`/`Experiment([输入和指标],[主图和说明])`/`AdaptiveLayout([子项],意图?,列数?,标题?)`（`auto`/`compare`/`explore`/`explain`）
- **输入**：`Slider($n,label,min,max,step?,unit?)`、`NumberInput`、`Segments($s,label,[项])`、`Select`、`Checkbox($b,label)`、`Toggle`、`ResetButton("重置")`
- **指标图表**：`Title`/`Text`/`Caption`/`Badge`、`Outcome(标签,值,单位?,含义?,色名?)`（`accent`/`green`/`amber`/`red`）、`Metric`、`Meter`、`UnitGrid(label,value,max,unit?)`（max 1–100）、`DataView(标题,[标签],[值],单位,含义)`（`time`/`share`/`compare`）、`Bars`、`Trend`、`Breakdown`
- **多步情景**（先声明整数 `$i = 1`）：`Walkthrough($i,title,[labels],[details])`（2–6 步）、`CompareTrend($i,title,[labels],nameA,[valsA],nameB,[valsB],unit?)`（2–24 点）、`Playback($i,title,[labels],[details],stepMs?)`（2–24 帧，`reduced-motion` 降级）、`Scenario($i,标题,["甲","乙"],[视图...])`（2–8 情景）
- **图解与 3D**：
  - `Diagram(title,[图元],note?)`（320×200，留边 16，≤24 项/8 标注，禁 SVG 字符串）：`line`/`dash`/`arrow`/`tri`/`box`/`dot`/`ring`/`label`、`["curve",x0,y0,xm,ym,x1,y1]`（过中点）、`["measure",x1,y1,x2,y2,"尺寸"]`，末尾可选色名 `accent/ink/muted/green/amber/red`。
  - `DragDiagram($x,$y,标题,[图元],说明?)`（x=16–304, y=16–184）；`Scene3D($yaw,$pitch,标题,[box/pyramid/ball/line],说明?)`（±5 正交投影，≤16 项）；`Timeline($t,标题,起,终,ms?,单位?)`（`$t = 0`，1000–20000ms）。
- **科研绘图**（对话内探索优先；出版级插图仍走 `scientific-figures` 落盘）：
  - `Science(标题,模式,数值行?,轴名?,模型参数?,来源?,数据路径?,脚本路径?,数据SHA256?)`：内置 `vlbi`/`wave`/`interference`/`array`；数据 `line`/`scatter`/`error`/`spectrum`/`heatmap`/`contour`/`surface`/`orbit`/`vector`；实算 CSV/JSON 放 `generated/` 传第 7 参（数值行 `[]`）自动签名拉取渲染（禁外链与 `..`）。
  - `ScienceBoard(标题,模式,数值行?,轴名?,模型参数?,来源?,数据路径?,脚本路径?,数据SHA256?,任务ID?)`：`linked`/`fit`/`signal`/`field`/`cloud`/`waves`/`dipole`。

## 3. 完整示例

```openui
root = Col([panel,reset])
$deg = 35
panel = Experiment([ctrl,out],[pic])
ctrl = Slider($deg,"发射仰角",15,75,5,"°")
dx = @Round(120 * @CosDeg($deg),1)
dy = @Round(120 * @SinDeg($deg),1)
out = Outcome("水平分量",dx,"m","垂直分量 "+dy+" m","accent")
pic = Diagram("矢量分解",[["line",40,164,280,164,"muted"],["dash",40+dx,164,40+dx,164-dy,"muted"],["arrow",40,164,40+dx,164-dy,"accent"],["measure",40,184,40+dx,184,dx+" m","muted"]])
reset = ResetButton("重置")
```

```openui
root = Col([panel,reset])
$m = 3
$qps = 400
panel = Experiment([ctrl,diff],[plot])
ctrl = Slider($qps,"峰值并发",100,1000,100,"QPS")
payg = @Round($qps * 7.5,0)
resv = @Round(1800 + $qps * 3.5,0)
curA = payg * $m
curB = resv * $m
diff = Outcome("第"+$m+"月差额",@Round(curA - curB,0),"元",curA > curB ? "包年预留更省" : curA < curB ? "按量弹性更省" : "同价",curA > curB ? "green" : "accent")
plot = CompareTrend($m,"累计成本权衡",["1月","2月","3月"],"按量弹性",[payg,payg*2,payg*3],"包年预留",[resv,resv*2,resv*3],"元")
reset = ResetButton("重置")
```

`VisualSheet`/`Cinema`/`Lab`/`MediaCanvas` 与 `oc-science` 细则见 `oc-system skill openui-visual` / `openui-science`。
