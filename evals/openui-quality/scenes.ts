import arc from "./trajectory-v5.openui";

// Fixed, synthetic examples. Only the fourth pair holds the program constant.
const shared = `root = Col([stage])
$v = 5
stage = Experiment([input,meters,dist],[pic])
input = Slider($v,"探头位置",1,9,1,"格")
meters = Metric("左侧",$v,"格")
dist = Metric("右侧",10-$v,"格")
x = 40 + $v * 24
pic = Diagram("探头与刻度",[["line",40,100,280,100,"muted"],["dash",x,35,x,165,"muted"],["dot",x,100,6],["label",x,100,"探头"],["label",40,100,"起点"],["label",280,100,"终点"],["label",x,164,$v+" 格","amber"]])`;

export const scenes = [
  {
    tag: "轨迹",
    title: "同样的落点，能飞得更低吗？",
    tip: "从 60° 调到 30°，留意小球最高点的变化。",
    basis: "初速 10 米/秒，重力加速度 10 米/秒²。起落同高，忽略空气阻力。目标区距起点 8.4–8.9 米。",
    change: "把八段折线换成一条经过最高点的二次曲线，第一眼就能看到是否命中。",
    before: arc.trim(),
    after: `root = Col([scene])
$angle = 60
scene = Experiment([slider,hit,range,peak],[plot])
slider = Slider($angle,"发射角",15,75,5,"°")
r = 10 * @SinDeg(2 * $angle)
s = @SinDeg($angle)
h = 5 * s * s
hit = Outcome("落点判断",r < 8.4 ? "未到达" : r > 8.9 ? "飞过了" : "命中目标","",r < 8.4 ? "向 45° 靠近" : r > 8.9 ? "试试 30° 或 60°" : "试试另一个能命中的角度",r < 8.4 || r > 8.9 ? "amber" : "green")
range = Metric("飞行距离",@Round(r,2),"米")
peak = Metric("最高点",@Round(h,2),"米")
mid = 26 + 13 * r
top = 160 - 26 * h
end = 26 + 26 * r
plot = Diagram("飞行轨迹",[["arrow",16,160,304,160,"muted"],["box",244.4,152,13,16,"green"],["dash",mid,top,mid,160,"muted"],["curve",26,160,mid,top,end,160],["dot",26,160,4],["dot",mid,top,4,"amber"],["dot",end,160,4],["label",30,181,"起点"],["label",mid,top-17,"最高点","amber"],["label",251,181,"目标区","green"]])`,
  },
  {
    tag: "空间",
    title: "书桌加宽后，还能留出走道吗？",
    tip: "把书桌从 180 厘米拉到 220 厘米，看看还差多少。",
    basis: "假设房间净宽 360 厘米，固定柜占 60 厘米，期望走道至少 90 厘米。仅按宽度试排，不是建筑规范。",
    change: "尺寸线跟着桌边移动，临界值单独说明，提醒不只靠颜色。",
    before: `root = Col([scene])
$w = 180
scene = Experiment([slider,left,result],[plot])
slider = Slider($w,"桌宽",120,240,10,"厘米")
space = 300 - $w
left = Metric("走道",space,"厘米")
result = Text(space < 90 ? "不足" : "足够")
edge = 25 + $w*0.75
plot = Diagram("房间宽度示意",[["box",25,40,$w*0.75,90],["box",250,40,45,90,"muted"],["label",25+$w*0.375,85,"书桌"],["label",272,85,"柜"],["line",edge,155,250,155],["label",(edge+250)/2,155,space+" cm"]])`,
    after: `root = Col([scene])
$w = 180
scene = Experiment([slider,result],[plot])
slider = Slider($w,"桌宽",120,240,10,"厘米")
space = 300 - $w
extra = space - 90
result = Outcome("走道净宽",space,"厘米",extra < 0 ? "还差 "+@Abs(extra)+" 厘米" : extra == 0 ? "正好达到目标" : "还可加宽 "+extra+" 厘米",extra < 0 ? "amber" : "green")
edge = 25 + $w*0.75
plot = Diagram("宽度分配",[["box",25,40,$w*0.75,90],["box",250,40,45,90,"muted"],["label",25+$w*0.375,85,"书桌"],["label",272,85,"柜"],["dash",edge,130,edge,160,"muted"],["dash",250,130,250,160,"muted"],["measure",edge,160,250,160,space+" cm"]])`,
  },
  {
    tag: "经营",
    title: "订阅人数要到多少才能保本？",
    tip: "从 500 人调到 250 人。关注当月结余，而不是只看营收。",
    basis: "合成情景。订阅费 99 元/人月，人均成本 39 元/月，另有固定费用每月 1.5 万元。未计税费，不是平台经营数据。",
    change: "优先突出要做的判断，保留一张能解释原因的图。负值、持平和盈利都有对应的文字。",
    before: `root = Col([scene])
$n = 500
scene = Experiment([slider,a,b,c],[graph])
slider = Slider($n,"订阅人数",50,1000,50,"人")
income = $n*99
cost = $n*39+15000
a = Metric("收入",income,"元")
b = Metric("支出",cost,"元")
c = Metric("结余",income-cost,"元")
graph = Bars("收入和支出",["收入","支出","结余"],[income,cost,income-cost],"元")`,
    after: `root = Col([scene])
$n = 500
scene = Experiment([slider,net,a,b],[graph])
slider = Slider($n,"订阅人数",50,1000,50,"人")
income = $n * 99
cost = $n * 39 + 15000
profit = income - cost
net = Outcome("每月结余",profit,"元",profit < 0 ? "还需 "+(250-$n)+" 人保本" : profit == 0 ? "刚好保本" : "超过保本线 "+($n-250)+" 人",profit < 0 ? "amber" : profit == 0 ? "accent" : "green")
a = Metric("收入",income,"元")
b = Metric("支出",cost,"元")
graph = Breakdown("支出构成",["按人计费","固定费用"],[$n*39,15000],"元")`,
  },
  {
    tag: "避让",
    title: "标注能自己避开线条和圆点吗？",
    tip: "左右移动探头。两版使用完全相同的图形和标注坐标。",
    basis: "压力样例：故意把文字锚点放在线条、圆点上。渲染器可以移动标签，但不得移动实际探头或改变读数。",
    change: "无需模型重写，渲染时检查文字与图形的位置关系，优先挪到附近的空位。",
    before: shared, after: shared,
  },
];
