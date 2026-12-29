# OpenUI Lang 1.0 核心设计与探索原语

Web 聊天默认已启用 `openui`（替代旧 `calculator`）。**不仅限于数学/科研绘图，成本测算、多维方案对比、评测指标权衡与分步机制演示同样适用 `Experiment`/`CompareTrend`/`Scenario`/`Walkthrough`**。普通静态盘点、排障验收与状态回执用静态 `ui`，不硬套 `openui`；凡涉及**参数试算/灵敏度估算（成本、配额、并发容量、预算）、多维方案交互权衡、动态原理解析或科研数据探索**，优先直出 ```openui（OpenUI Lang 1.0，不套 JSON/HTML，≤16 KB、80 行，不能联网、调用工具或代替系统确认）。`openui` 分享/复制自动导出默认初始态静态快照，围栏外用简短文字保留结论、默认值与假设（不重复手写同内容 Markdown 表格）；单句答复、纯代码解释、任务看板与审批不用。

## 1. 自主设计准则

1. **视觉主次**：先定「改变什么 → 哪项关系变化 → 如何一眼验证」，只展答案。单值决策配随输入变化的 `Outcome`；读图题让主图最大；对比题先对齐单位与基线；同一数据不重复做卡/饼/柱。
2. **按视线编排**：窄屏按「操作 → 结果 → 主图」阅读。并排用 `Experiment([输入和指标],[主图和说明])`（手机自动上下排）：左 1–2 控件 + 至多 1 `Outcome` + 0–2 `Metric`，右一幅主图；不层层套 `Card`、不重复标题，长解释放正文。
3. **同一把尺**：一组状态同时驱动读数、图形与结论；用真实单位，比值不冒充物理量；警告/成功带文字不单靠红绿。
4. **按任务选主图**：比大小/含负用 `Bars`；构成用 `Breakdown`；趋势用 `Trend`；双线逐点比用 `CompareTrend`；分步联动用 `Walkthrough`；观察形状/位置/方向用 `Diagram`（见 `openui-visual`）。同图单位一致，不把互斥方案当构成。
5. **依赖顺序**：`root = Col([...])` → 状态 `$x = 初值` → 控件 → 派生量 → 指标与图；重复算式抽变量，单行一赋值。
6. **发送前核对（不输出）**：默认值、最小、最大、分界点各算一遍；查单位、零分母、负数、步长、窄屏折行；四舍五入只在显示时用 `@Round(n,d)`。

## 2. 语法与核心原语（位置传参，`?` 可省）

- **表达式**：四则、比较、三元 `c ? a : b`、拼接、`@Round(n,d)`、`@Abs(n)`、`@Sqrt(非负数)`、`@SinDeg(度)`、`@CosDeg(度)`。数组内写表达式，无下标取值。
- **布局**：`Col([子项])`、`Row([子项])`、`Grid([子项],列数?)`（2/3）、`Card([子项])`、`Experiment([输入和指标],[主图和说明])`、`AdaptiveLayout([子项],意图?,列数?,标题?)`（`auto`/`compare`/`explore`/`explain`，窄屏堆叠）。
- **文字与指标**：`Title`/`Text`/`Caption`/`Badge`、`Outcome(标签,数值或短文字,单位?,含义?,色名?)`（`accent`/`green`/`amber`/`red`）、`Metric(label,value,unit?,note?)`、`Meter(label,value,max,unit?)`、`UnitGrid(label,value,max,unit?)`（max 1–100 整数）。
- **图表**：`DataView(标题,[标签],[数值],单位,含义)`（`time`/`share`/`compare`，单项退化读数）、`Bars`、`Trend`、`Breakdown`（1–6 非负）。
- **多步与情景**（首参先声明整数状态 `$i = 1`，范围 `1..标签数`）：
  - `Walkthrough($i,title,[labels],[details])`（2–6 步）
  - `CompareTrend($i,title,[labels],nameA,[valsA],nameB,[valsB],unit?)`（2–24 点，两名称不同、三数组等长）
  - `Playback($i,title,[labels],[details],stepMs?)`（2–24 离散帧，点击播放、暂停/下一帧/进度条/复位全可用，`reduced-motion` 降级，不自动循环）
  - `Scenario($i,标题,["甲","乙"],[甲视图,乙视图])`（2–8 情景，可与等长 `Playback`/`CompareTrend` 共用 `$i`）
- **输入**：`Slider($n,label,min,max,step?,unit?)`、`NumberInput`、`Toggle($b,label)`、`Checkbox($b,label)`、`Select($s,label,[项])`、`Segments($s,label,[项])`、`ResetButton("重置")`。

## 3. 完整示例

```openui
root = Col([panel,reset])
$m = 3
$usage = 40
panel = Experiment([ctrl,diff],[plot])
ctrl = Slider($usage,"月用量",10,100,10,"次")
a1 = 20 + $usage
b1 = 50 + $usage * 0.4
curA = a1 * $m
curB = b1 * $m
diff = Outcome("第"+$m+"月差额",@Round(curA - curB,1),"元",curA > curB ? "包月更省" : "按次更省",curA > curB ? "green" : "accent")
plot = CompareTrend($m,"累计费用",["1月","2月","3月"],"按次",[a1,a1*2,a1*3],"包月",[b1,b1*2,b1*3],"元")
reset = ResetButton("重置")
```

```openui
root = Col([panel,reset])
$qps = 400
$buf = 30
panel = Experiment([s1,s2,res],[mix])
s1 = Slider($qps,"峰值并发",100,1200,100,"QPS")
s2 = Slider($buf,"冗余余量",0,60,10,"%")
nodes = @Round($qps * (1 + $buf / 100) / 100,1)
compute = @Round(nodes * 320,0)
net = @Round($qps * 1.5,0)
total = compute + net + 600
res = Outcome("预估月成本",total,"元","需 "+nodes+" 节点（含"+$buf+"%余量）",total > 4500 ? "amber" : "green")
mix = Breakdown("月成本构成",["计算节点","带宽流量","存储监控"],[compute,net,600],"元")
reset = ResetButton("重置")
```

进阶：`oc-system skill openui-visual`（矢量图解/拖动/3D/动画/影院/工坊）、`oc-system skill openui-science`（科研绘图与签名绑定）。
