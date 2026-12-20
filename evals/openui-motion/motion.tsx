import { createRoot } from "react-dom/client";
import OpenUiBlock from "../../packages/web-react/src/components/iui/openui/OpenUiBlock";

const code = [
  "root = Col([scene,reset])",
  "$i = 1",
  "scene = Experiment([play,frame],[pic])",
  'play = Playback($i,"小球运动",["起点","中段","终点"],["小球尚未出发","小球经过中点","小球到达目标"],240)',
  'frame = Metric("当前帧",$i)',
  'x = $i == 1 ? 48 : $i == 2 ? 160 : 272',
  'pic = Diagram("离散轨迹",[["line",32,150,288,150,"muted"],["dash",x,48,x,150,"muted"],["dot",x,150,6,"accent"],["label",x,176,$i == 1 ? "起点" : $i == 2 ? "中点" : "终点"]])',
  'reset = ResetButton("恢复默认")',
].join("\n");
createRoot(document.getElementById("root")!).render(
  <main className="min-w-0 p-4"><OpenUiBlock code={code} /></main>,
);
