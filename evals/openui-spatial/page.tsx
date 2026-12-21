import "../../packages/web-react/src/appLazyViews";
import { createRoot } from "react-dom/client";
import Markdown from "../../packages/web-react/src/components/MarkdownImpl";

const rope = `root = Col([diagram,stats,clock,reset])
$x = 196
$y = 130
$t = 0
sx = $t <= 0.5 ? 32 + 2 * $t * ($x - 32) : $x + (2 * $t - 1) * (288 - $x)
sy = 32 + (1 - @Abs(2 * $t - 1)) * ($y - 32)
diagram = DragDiagram($x,$y,"双索滑行 · 拖动蓝色转接点",[["dash",32,32,288,32,"muted"],["line",32,32,$x,$y,"accent"],["line",$x,$y,288,32,"green"],["dot",32,32,4,"ink"],["dot",288,32,4,"ink"],["dot",sx,sy,6,"amber"]],"橙色小球沿两段绳索移动，每段用时相同。")
dy = $y - 32
l = @Sqrt(($x - 32) * ($x - 32) + dy * dy)
r = @Sqrt((288 - $x) * (288 - $x) + dy * dy)
stats = AdaptiveLayout([Metric("左索",@Round(l / 10,1),"米"),Metric("右索",@Round(r / 10,1),"米"),Metric("总长",@Round((l + r) / 10,1),"米")])
clock = Timeline($t,"滑行",0,1,4200)
reset = ResetButton("恢复绳索")`;
const house = `root = Col([view,orbit,reset])
$yaw = 32
$p = 24
view = Scene3D($yaw,$p,"山间小屋 · 拖动画面旋转",[["box",0,-4.7,0,9,0.6,8,"green"],["box",-1.4,-2.5,0,3.8,3.8,3.6,"accent"],["pyramid",-1.4,0.6,0,4.4,2.4,4.2,"amber"],["box",-1.4,-3.15,1.9,1.2,2.5,0.2,"ink"],["box",2.4,-3.5,-1,0.5,1.8,0.5,"ink"],["pyramid",2.4,0,-1,3.2,5.2,3.2,"green"],["ball",2.5,-3.45,2.3,0.95,"amber"],["ball",-3,3,-2,0.85,"red"]],"试试正视、侧视和俯仰角，观察物体之间的遮挡。")
orbit = Timeline($yaw,"环绕一周",0,360,8000,"°")
reset = ResetButton("恢复视角")`;
const panel = (src: string) => "\x60\x60\x60openui\n" + src + "\n\x60\x60\x60";
const root = createRoot(document.getElementById("root")!);
root.render(
  <main className="mx-auto max-w-3xl p-3 text-fg">
    <Markdown>{panel(rope) + "\n\n" + panel(house)}</Markdown>
  </main>,
);
