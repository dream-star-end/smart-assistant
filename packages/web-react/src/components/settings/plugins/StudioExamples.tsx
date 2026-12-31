import { ArrowUpRight } from "lucide-react";
import { formatPluginPromptText, type PluginSamplePrompt } from "../../../lib/pluginStoreCatalog";
import { studioPluginLabels } from "../../../lib/studioPluginLabels";

// Hand-drawn local previews; no remote thumbnails, generated files or active SVG content.
function Landscape() {
  return (
    <>
      <rect x="38" y="8" width="68" height="68" rx="16" fill="var(--brand-obsidian-top)" />
      <circle cx="82" cy="32" r="13" fill="var(--brand-cobalt-top)" />
      <path d="m43 49 16-21 18 17 13-9 11 13Z" fill="var(--brand-cobalt-bottom)" />
      <path d="M42 55q14-6 30 0t30 0M50 63q12-5 22 0t22 0" stroke="var(--brand-cobalt-top)" strokeWidth="2.5" fill="none" />
      <path d="M48 22q4-3 8 0 4-3 8 0" fill="none" stroke="var(--brand-ivory)" strokeWidth="1.5" />
    </>
  );
}

function Cabin() {
  return (
    <>
      <path d="m18 54 52-24 56 24-55 25Z" fill="currentColor" opacity=".15" />
      <path d="m42 34 35-16 22 12v23L65 68 42 56Z" fill="var(--brand-cobalt-top)" />
      <path d="m65 41 34-15v27L65 68Z" fill="var(--brand-cobalt-bottom)" />
      <path d="m38 36 15-17 36-14 15 21-37 17-14-20-11 15Z" fill="var(--brand-obsidian-top)" />
      <path d="m54 19 34-14 16 21-36 16Z" fill="var(--accent)" />
      <path d="m49 60 1-16 8 4v16M72 47l20-9v10l-20 9Z" fill="var(--brand-ivory)" />
      <path d="m26 49 7-18 7 18Zm80 3 6-16 6 16Z" fill="var(--success)" />
    </>
  );
}

function Leaves() {
  return (
    <>
      <circle cx="72" cy="42" r="33" fill="currentColor" opacity=".12" />
      <path d="M72 62Q68 25 98 20Q103 52 72 62M68 54Q41 50 45 30Q69 30 68 54Z" fill="currentColor" />
      <path d="M61 69 89 32M73 54 54 40" fill="none" stroke="var(--surface)" strokeWidth="2.5" />
    </>
  );
}

function Screen({ variant }: { variant: number }) {
  return (
    <>
      <rect x="23" y="10" width="98" height="64" rx="7" fill="var(--surface)" stroke="var(--border-strong)" />
      <circle cx="32" cy="18" r="3" fill="currentColor" />
      <path d="M39 18h20m32 0h8m4 0h10" stroke="var(--fg)" opacity=".45" strokeWidth="2" strokeLinecap="round" />
      {variant === 0 && <path d="m30 51 17-22 14 14 9-8 8 16Z" fill="currentColor" />}
      {variant === 1 && [0, 1, 2].map(i => (
        <rect key={i} x={30 + i * 17} y={27 + i * 4} width="14" height={26 - i * 4} rx="3" fill="currentColor" opacity={1 - i * .25} />
      ))}
      {variant === 2 && <path d="M30 28h48v25H30Zm5 7h38v-3H35Zm0 12h15v-3H35Z" fillRule="evenodd" fill="currentColor" />}
      <path d="M31 59h35m-35 6h22m33-35h25m-25 7h19m-19 7h12" stroke="var(--fg)" opacity=".4" strokeWidth="3" strokeLinecap="round" />
      <rect x="85" y="56" width="29" height="10" rx="5" fill="currentColor" />
    </>
  );
}

function Poster({ variant }: { variant: number }) {
  return (
    <g transform={`rotate(${variant * 5 - 5} 72 42)`}>
      <rect x="42" y="5" width="60" height="74" rx="2" fill="var(--surface)" stroke="var(--border)" />
      <path d="M47 12h28m-28 5h17" stroke="var(--fg)" strokeWidth="3" />
      {variant === 0 && <path d="M49 43h32v6a16 16 0 0 1-32 0Zm32 2h4a6 6 0 0 1 0 12h-6M61 38q-4-4 0-9m8 9q-4-4 0-9" stroke="currentColor" strokeWidth="3" fill="currentColor" />}
      {variant === 1 && <path d="M45 68 65 24h17L62 68Zm21 0 21-44h12L80 68Z" fill="currentColor" />}
      {variant === 2 && <><circle cx="72" cy="46" r="21" fill="currentColor" /><path d="M48 65 77 39l19 26Z" fill="var(--brand-obsidian-top)" /></>}
      <path d="M47 73h20m16 0h14" stroke="var(--fg)" strokeWidth="2" />
    </g>
  );
}

function Chart({ variant }: { variant: number }) {
  return (
    <>
      <rect x="22" y="10" width="100" height="64" rx="7" fill="var(--surface)" stroke="var(--border-strong)" />
      <path d="M31 19h24m50 0h8" stroke="var(--fg)" strokeWidth="3" strokeLinecap="round" opacity=".55" />
      {variant === 0 && <><path d="M31 58 48 44 64 50 79 36 94 43 113 29v36H31Z" fill="currentColor" opacity=".14" /><path d="M31 58 48 44 64 50 79 36 94 43 113 29" stroke="currentColor" strokeWidth="3" fill="none" /></>}
      {variant === 1 && <><circle cx="54" cy="45" r="15" stroke="currentColor" opacity=".25" strokeWidth="9" fill="none" /><circle cx="54" cy="45" r="15" stroke="currentColor" strokeDasharray="56 95" strokeWidth="9" fill="none" /><path d="M83 38h27m-27 13h18" stroke="currentColor" strokeLinecap="round" strokeWidth="5" /></>}
      {variant === 2 && [20, 28, 12, 35, 31, 23].map((h, i) => (
        <rect key={i} x={31 + i * 14} y={65 - h} width="10" height={h} rx="2" fill="currentColor" opacity={i === 2 ? 1 : .45} />
      ))}
    </>
  );
}

type Sample = readonly [label: string, prompt: string];
type Examples = { Preview: (props: { variant: number }) => React.JSX.Element; samples: readonly Sample[] };

const gallery = new Map<string, Examples>([
  ["product-design", { Preview: Screen, samples: [
    ["旅行预订", "设计一个旅行预订页面的可点击原型，能选目的地、日期并查看房价。"],
    ["任务看板", "设计一个任务看板原型，支持拖动任务切换状态。"],
    ["结账流程", "为独立书店设计一个可以切换配送方式的结账页原型。"],
  ] }],
  ["creative-production", { Preview: Poster, samples: [
    ["咖啡海报", "为周末咖啡市集制作一张竖版海报，用大留白和手绘咖啡杯做主视觉。"],
    ["展览海报", "为城市设计展制作一张几何风海报，用倾斜色块表现节奏。"],
    ["旅行宣传", "为雪山日落徒步活动制作一张复古旅行海报。"],
  ] }],
  ["data-analytics", { Preview: Chart, samples: [
    ["销售趋势", "将一至六月销售额（万元）12、24、19、33、26、40 画成折线图，标出回落月份。"],
    ["渠道占比", "为线上 60 单、门店 40 单制作渠道占比环形图，标出数量和百分比。"],
    ["异常分析", "分析六周销量 20、28、12、35、31、23，做成柱状图，标出环比跌幅最大的一周。"],
  ] }],
  ["clarvy-svg-3d", { Preview: ({ variant }) => variant === 0 ? <Landscape /> : variant === 1 ? <Cabin /> : <Leaves />, samples: [
    ["山海图标", "设计一个山海主题的应用图标，把山峰、落日和海浪分层，交付可编辑 SVG。"],
    ["三维小屋", "制作一个能旋转查看的三维小屋模型，用蓝色屋顶和浅色墙面。"],
    ["自然标志", "用两片绿叶设计一个简约的品牌标志，交付可编辑 SVG。"],
  ] }],
]);

export function studioExamples(name: string) {
  const spec = gallery.get(name);
  const copy = studioPluginLabels.get(name);
  if (!spec || !copy) return;
  return spec.samples.map(([label, prompt], variant) => ({
    label, variant, prompt, mention: copy.title, Preview: spec.Preview,
  }));
}

export type StudioExample = PluginSamplePrompt & {
  label: string; variant: number; Preview: Examples["Preview"];
};

const tones = ["bg-accent-soft text-accent", "bg-warning-soft text-warning", "bg-success-soft text-success"];

export function StudioExampleCards({
  examples, onAskInChat,
}: { examples: readonly StudioExample[]; onAskInChat: (text: string) => void }) {
  return (
    <div className="grid grid-cols-3 gap-2 sm:gap-3">
      {examples.map(({ Preview, ...example }) => (
        <button
          key={example.label}
          type="button"
          onClick={() => onAskInChat(formatPluginPromptText(example))}
          title={example.prompt}
          className="oc-plugin-prompt-pill flex min-w-0 flex-col overflow-hidden rounded-xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <svg aria-hidden="true" className={`block w-full ${tones[example.variant]}`} viewBox="0 0 144 84">
            <Preview variant={example.variant} />
          </svg>
          <span className="flex flex-col gap-1 px-2 py-2 sm:px-3 sm:py-3">
            <span className="text-body font-medium text-fg">{example.label}</span>
            <span className="flex items-center gap-1 text-caption text-accent">
              使用示例 <ArrowUpRight size={12} aria-hidden="true" />
            </span>
          </span>
        </button>
      ))}
    </div>
  );
}
