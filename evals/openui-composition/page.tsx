import "../../packages/web-react/src/appLazyViews";
import { createRoot } from "react-dom/client";
import Markdown from "../../packages/web-react/src/components/MarkdownImpl";
import { MediaSignProvider } from "../../packages/web-react/src/hooks/useSignedMedia";

// Only the response and asset resolver are fixtures. The chat Markdown gate,
// lazy loader, OpenUI compiler, controls, signer cache and media player are real.
const source = [
  "root = Col([title,row,chart,scene,play,reset])",
  "$i = 1",
  'title = Title("城市通勤 · 哪段路省时最多？")',
  'row = AdaptiveLayout([a,b,c])',
  'a = Metric("地铁",$i == 1 ? 22 : $i == 2 ? 24 : 23,"分钟")',
  'b = Metric("驾车",$i == 1 ? 26 : $i == 2 ? 42 : 33,"分钟")',
  'c = Metric("节省",$i == 1 ? 4 : $i == 2 ? 18 : 10,"分钟")',
  'chart = CompareTrend($i,"同一路线 · 三个时段",["早间","高峰","晚间"],"地铁",[22,24,23],"驾车",[26,42,33],"分钟")',
  'scene = Scenario($i,"分段看时间",["早间","高峰","晚间"],[early,rush,late])',
  'early = DataView("驾车耗时",["行驶","拥堵","停车"],[18,3,5],"分钟","compare")',
  'rush = DataView("驾车耗时",["行驶","拥堵","停车"],[18,19,5],"分钟","compare")',
  'late = DataView("驾车耗时",["行驶","拥堵","停车"],[18,10,5],"分钟","compare")',
  'play = Playback($i,"按时段回放",["早间","高峰","晚间"],["早间只差 4 分钟。","高峰拥堵耗时超过行驶时间。","晚间仍可节省 10 分钟。"],900)',
  'reset = ResetButton("回到早间")',
].join("\n");
const media = 'root = Col([MediaCanvas("音频讲解",[["audio","generated/commute.wav","通勤",[[0,"早间"],[1,"高峰"]]]])])';
function panel(code: string) {
  return <Markdown>{"\x60\x60\x60openui\n" + code + "\n\x60\x60\x60"}</Markdown>;
}
const sign = async (paths: string[]) => Object.fromEntries(paths.filter(p =>
  p === "/home/agent/.openclaude/generated/commute.wav").map(p => [p, "/fixture.wav"]));
const root = createRoot(document.getElementById("root")!);
function mount(id: string) {
  root.render(<MediaSignProvider key={id} sign={sign} authKey="fixture">
    <main className="mx-auto max-w-3xl p-3 text-fg">
      <div className="text-meta text-muted">交互示例 · 模拟数据，时间单位为分钟</div>
      {panel(source)}
      {panel(media)}
    </main>
  </MediaSignProvider>);
}
window.addEventListener("hashchange", () => mount(location.hash));
mount(location.hash);
