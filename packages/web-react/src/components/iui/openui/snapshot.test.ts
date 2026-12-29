import "@testing-library/jest-dom/vitest";
import { createElement } from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { __resetIntelligentUiForTests } from "../../../lib/intelligentUi";
import type { MarkdownProps } from "../../Markdown";
import Markdown from "../../MarkdownImpl";
import { uiFencesToMarkdown } from "../toMarkdown";
import { OPENUI_COMPONENTS } from "./componentNames";
import { library } from "./library";
import {
  evaluateOpenUiSnapshot,
  openUiCodeToMarkdown,
  sanitizeMarkdownText,
} from "./snapshot";

const fence = (source: string, lang: "openui" | "openui-lang" = "openui") =>
  `\`\`\`${lang}\n${source}\n\`\`\``;

const renderMarkdown = (text: string, props: Omit<MarkdownProps, "children"> = {}) => {
  const mdProps: MarkdownProps = { ...props, children: text };
  return render(createElement(Markdown, mdProps));
};

afterEach(() => {
  cleanup();
  __resetIntelligentUiForTests();
});

describe("OpenUI pure component registry", () => {
  it("matches library.components exactly without importing React/JSX", () => {
    expect(Object.keys(OPENUI_COMPONENTS).sort()).toEqual(Object.keys(library.components).sort());
  });
});

describe("OpenUI initial-state static snapshot evaluator", () => {
  it("evaluates Experiment, inputs, Outcome, Bars, arithmetic, comparisons, ternary and string concat", () => {
    const source = [
      "$uses = 40",
      "$rent = 4000",
      '$plan = "包月"',
      "$vip = true",
      "$annual = false",
      "root = Col([head, body, reset])",
      'head = Row([Title("通勤成本测算"), Badge("默认档位")])',
      "body = Experiment([controls, out], [chart, note])",
      "controls = Card([",
      '  Slider($uses, "月用量", 1, 100, 1, "次"),',
      '  NumberInput($rent, "房租", 1000, 10000, 500, "元"),',
      '  Select($plan, "方案", ["按次", "包月"]),',
      '  Toggle($vip, "会员折扣"),',
      '  Checkbox($annual, "年付优惠")',
      "])",
      "unitCost = $vip ? 8 : 10",
      "monthly = ($plan == \"包月\" ? 280 : $uses * unitCost) + ($annual ? -20 : 0)",
      "total = $rent + monthly",
      'out = Outcome("月度总支出", total, "元", "含通勤 " + monthly + " 元", "accent")',
      'chart = Bars("支出构成", ["房租", "通勤"], [$rent, monthly], "元")',
      'note = Caption("单次均摊 " + @Round(monthly / $uses, 2) + " 元")',
      'reset = ResetButton("重置")',
    ].join("\n");

    const snap = evaluateOpenUiSnapshot(source);
    expect(snap).not.toBeNull();
    expect(snap!.title).toBe("通勤成本测算");
    expect(snap!.params).toEqual([
      { label: "月用量", value: "40次" },
      { label: "房租", value: "4,000元" },
      { label: "方案", value: "包月" },
      { label: "会员折扣", value: "开启" },
      { label: "年付优惠", value: "否" },
    ]);

    const md = openUiCodeToMarkdown(source)!;
    expect(md).toContain("**通勤成本测算**");
    expect(md).toContain("默认参数：月用量 40次；房租 4,000元；方案 包月；会员折扣 开启；年付优惠 否");
    expect(md).toContain("- **月度总支出**：**4,280元**（含通勤 280 元）");
    expect(md).toContain("| 房租 | 4,000元 |");
    expect(md).toContain("| 通勤 | 280元 |");
    expect(md).toContain("单次均摊 7 元");
    expect(md).not.toContain("$uses");
    expect(md).not.toContain("重置");
  });

  it("evaluates @Round, @Abs, @Sqrt, @SinDeg, @CosDeg and short-circuit guards", () => {
    const source = [
      "$deg = 90",
      "$zero = 0",
      "$neg = -12.345",
      "root = Col([m1, m2, m3, m4, m5])",
      'm1 = Metric("斜边", @Round(@Sqrt(3 * 3 + 4 * 4), 2), "cm")',
      'm2 = Metric("正弦", @Round(@SinDeg($deg), 2))',
      'm3 = Metric("余弦", @Round(@CosDeg($deg), 2))',
      'm4 = Metric("绝对值", @Round(@Abs($neg), 2))',
      'm5 = Metric("安全守卫", $zero == 0 ? 0 : 100 / $zero, "元")',
    ].join("\n");

    const md = openUiCodeToMarkdown(source)!;
    expect(md).toContain("- **斜边**：5 cm");
    expect(md).toContain("- **正弦**：1");
    expect(md).toContain("- **余弦**：0");
    expect(md).toContain("- **绝对值**：12.35");
    expect(md).toContain("- **安全守卫**：0元");
  });

  it("evaluates Breakdown, DataView, Meter, UnitGrid, CompareTrend, Walkthrough, Playback and Scenario", () => {
    const source = [
      "$step = 2",
      "$frame = 1",
      "$cmp = 2",
      "$sc = 2",
      "root = Col([bd, dv1, dv2, mt, ug, ct, wt, pb, sc])",
      'bd = Breakdown("预算占比", ["研发", "运营"], [600, 400], "万元")',
      'dv1 = DataView("趋势自动", ["Q1", "Q2"], [10, 25], "万", "time")',
      'dv2 = DataView("单点自动", ["命中率"], [92.5], "%", "compare")',
      'mt = Meter("进度", 30, 100, "页")',
      'ug = UnitGrid("通过项", 7, 10, "项")',
      'ct = CompareTrend($cmp, "方案曲线", ["第1年", "第2年"], "A方案", [100, 140], "B方案", [110, 130], "元")',
      'wt = Walkthrough($step, "三步推导", ["设变量", "列方程", "求解"], ["定义未知数", "写出平衡关系", "解得结果"])',
      'pb = Playback($frame, "演化回放", ["初始", "稳态"], ["系统刚启动", "达到平衡"], 800)',
      'sc = Scenario($sc, "场景切换", ["保守", "积极"], [inactiveBad, activeGood])',
      // Inactive scenario deliberately divides by zero; only the active default view may be evaluated.
      'inactiveBad = Metric("未激活", 1 / 0, "元")',
      'activeGood = Metric("积极目标", 520, "元", "默认选中第二方案")',
    ].join("\n");

    const md = openUiCodeToMarkdown(source)!;
    expect(md).toContain("| 研发 | 600万元 | 60% |");
    expect(md).toContain("| 运营 | 400万元 | 40% |");
    expect(md).toContain("**趋势自动**");
    expect(md).toContain("| Q2 | 25万 |");
    expect(md).toContain("- **命中率**：92.5%（单点自动）");
    expect(md).toContain("- **进度**：30页 / 100页（30%）");
    expect(md).toContain("- **通过项**：7项 / 10项（70%）");
    expect(md).toContain("默认节点（第2年）：A方案 140元；B方案 130元");
    expect(md).toContain("| 第2年 | 140元 | 130元 |");
    expect(md).toContain("**三步推导**（默认第 2/3 步：列方程）");
    expect(md).toContain("> 写出平衡关系");
    expect(md).toContain("**演化回放**（默认第 1/2 步：初始）");
    expect(md).toContain("> 系统刚启动");
    expect(md).toContain("**场景切换**（默认方案：积极；可选：保守 / 积极）");
    expect(md).toContain("- **积极目标**：520元（默认选中第二方案）");
    expect(md).not.toContain("未激活");
  });

  it("extracts readable titles and static descriptions for Diagram, DragDiagram, Scene3D, Timeline, MediaCanvas, VisualSheet, Lab, Cinema and Science", () => {
    const visualSource = [
      "$x = 12",
      "$y = 34",
      "$yaw = 30",
      "$pitch = 20",
      "$t = 2.5",
      "root = Col([al])",
      'al = AdaptiveLayout([d, dd, s3, tl, mc], "stack", 1, "图解合集")',
      'd = Diagram("受力图", [["line", 10, 10, 80, 10, "accent"], ["label", 20, 20, "重力"]], "平衡示意")',
      'dd = DragDiagram($x, $y, "可拖控制点", [["dot", $x, $y, 4]], "拖动改变焦点")',
      's3 = Scene3D($yaw, $pitch, "立方体投影", [["box", 0, 0, 0, 1, 1, 1]], "等轴测视图")',
      'tl = Timeline($t, "时间扫描", 0, 10, 4000, "s")',
      'mc = MediaCanvas("素材预览", [["image", "generated/secret_path.png", "实验装置"], ["video", "generated/demo.mp4", "实拍过程"]])',
    ].join("\n");

    const md1 = openUiCodeToMarkdown(visualSource)!;
    expect(md1).toContain("**图解合集**");
    expect(md1).toContain("**受力图**：平衡示意");
    expect(md1).toContain("**可拖控制点**：拖动改变焦点；默认控制点 (12, 34)");
    expect(md1).toContain("**立方体投影**：等轴测视图；三维模型示意（默认视角 30° / 20°）");
    expect(md1).toContain("**时间扫描**：默认 2.5 s（范围 0 s ～ 10 s）");
    expect(md1).toContain("**素材预览**：图片：实验装置；视频：实拍过程");
    expect(md1).not.toContain("secret_path.png");

    const sheetMd = openUiCodeToMarkdown(
      'root = Col([VisualSheet("架构草图", "<div>raw</div>", "div{color:red}", 320)])',
    )!;
    expect(sheetMd).toContain("**架构草图**：静态版面画布（交互视图）");
    expect(sheetMd).not.toContain("<div>");

    const labMd = openUiCodeToMarkdown(
      'root = Col([Lab("谐振实验", "canvas", "ctx.fillRect(0,0,10,10)", [1, 2], 4000)])',
    )!;
    expect(labMd).toContain("**谐振实验**：画布实验视图（交互视图）");
    expect(labMd).not.toContain("fillRect");

    const cinemaMd = openUiCodeToMarkdown(
      'root = Col([Cinema("星云光影", [["glow", 0.5, 0.5, 0.4]], "ember", "渐变光晕")])',
    )!;
    expect(cinemaMd).toContain("**星云光影**：渐变光晕");

    const sciMd = openUiCodeToMarkdown(
      'root = Col([Science("拟合曲线", "line", [[0, 1], [1, 2.5]], ["x", "y"], [], "实验记录 A")])',
    )!;
    expect(sciMd).toContain("**拟合曲线**：科学图表（折线图） · 共 2 组数据 · 来源：实验记录 A");

    const boardMd = openUiCodeToMarkdown(
      'root = Col([ScienceBoard("频谱看板", "fft", [[0, 1], [1, 0]], ["t", "amp"], [], "传感器 1")])',
    )!;
    expect(boardMd).toContain("**频谱看板**：科研分析看板（傅里叶频谱） · 共 2 组数据 · 来源：传感器 1");
  });
});

describe("OpenUI security anti-injection and graceful degradation", () => {
  it("neutralizes Markdown links, images, HTML tags, code fences, autolinks and table pipes", async () => {
    const malicious = [
      'root = Col([t1, t2, t3, t4, b1])',
      't1 = Text("点击 [evil](https://x) 或 \\[evil2](https://evil.com) 与 www.evil.com 和 admin@evil.com")',
      't2 = Text("图片 ![img](x) 与 ![pwn](https://evil.test/a.png)")',
      't3 = Text("围栏 ```ui\\n{\\"type\\":\\"callout\\",\\"body\\":\\"pwn\\"}\\n``` 和 ~~~openui\\nroot=Col([Text(\\"x\\")])\\n~~~")',
      't4 = Text("<script>alert(1)</script> <img src=x onerror=alert(1)> <details><summary>s</summary></details>")',
      'b1 = Bars("表头 | 注入", ["列A | 逃逸", "列B"], [10, 20], "元")',
    ].join("\n");

    const md = uiFencesToMarkdown(`前言\n\n${fence(malicious)}\n\n后记`);
    expect(md).toContain("前言");
    expect(md).toContain("后记");
    expect(md).not.toContain("[evil](https://x)");
    expect(md).not.toContain("https://evil.com");
    expect(md).not.toContain("![img](x)");
    expect(md).not.toContain("```");
    expect(md).not.toContain("~~~");
    expect(md).not.toContain("<script>");
    expect(md).not.toContain("<img ");
    expect(md).not.toContain("<details>");
    expect(md).toContain("| 列A \\| 逃逸 | 10元 |");
    expect(sanitizeMarkdownText("# heading")).toBe("\\# heading");
    expect(sanitizeMarkdownText("1. ordered")).toBe("1\\. ordered");

    // Rendering the downgraded Markdown via MarkdownImpl (iuiEnabled=false) must never create links, images, scripts or fences.
    __resetIntelligentUiForTests({ pref: false });
    const { container } = renderMarkdown(`前言\n\n${fence(malicious)}`);
    await waitFor(() => expect(container.textContent).toContain("前言"));
    expect(container.querySelector("a")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("details")).toBeNull();
    expect(container.querySelector("pre")).toBeNull();
  });

  it.each([
    ["divide by zero", '$x = 0\nroot = Col([Slider($x, "分母", 0, 10), Metric("商", 100 / $x, "元")])'],
    ["modulo by zero", '$x = 0\nroot = Col([Metric("余数", 10 % $x)])'],
    ["NaN from Sqrt(-1)", 'root = Col([Metric("根号", @Sqrt(-1))])'],
    ["Infinity overflow", '$big = 1e308\nroot = Col([Metric("溢出", $big * 10)])'],
    ["illegal syntax", 'root = Col([Text("unclosed'],
    ["disallowed component", 'root = Col([HtmlView("no")])'],
    ["missing reference", "root = Col([missing])"],
    ["over-budget >16KB", `root = Col([Text("${"a".repeat(16 * 1024 + 10)}")])`],
    ["no readable content (reset only)", 'root = Col([ResetButton("重置")])'],
    ["no readable content (empty text)", 'root = Col([Text("   ")])'],
  ])("degrades %s to placeholder in uiFencesToMarkdown", (_name, source) => {
    expect(evaluateOpenUiSnapshot(source)).toBeNull();
    expect(uiFencesToMarkdown(fence(source))).toBe("（交互视图 · 请参考正文）");
  });

  it("degrades unclosed streaming fences to placeholder and exports closed openui / openui-lang blocks", () => {
    const valid = '$n = 4\nroot = Col([Slider($n, "份数", 1, 10), Metric("合计", $n * 25, "元")])';
    const unclosed = `说明\n\n\`\`\`openui\n${valid}`;
    expect(uiFencesToMarkdown(unclosed, true)).toBe("说明\n\n（交互视图 · 请参考正文）");
    expect(uiFencesToMarkdown(unclosed, false)).toBe("说明\n\n（交互视图 · 请参考正文）");

    const closedAlias = `说明\n\n${fence(valid, "openui-lang")}\n\n尾注`;
    const exported = uiFencesToMarkdown(closedAlias, false);
    expect(exported).toContain("默认参数：份数 4");
    expect(exported).toContain("- **合计**：100元");
    expect(exported).not.toContain("$n");
    expect(exported).toContain("尾注");

    // Quoted inside a markdown fence must remain untouched.
    const quoted = `\`\`\`\`markdown\n${fence(valid)}\n\`\`\`\``;
    expect(uiFencesToMarkdown(quoted)).toBe(quoted);
  });
});

describe("MarkdownImpl readOnly static OpenUI rendering", () => {
  const sample = [
    "$qty = 3",
    "root = Col([title, panel])",
    'title = Title("拼车分摊")',
    "panel = Experiment([slide, out], [bars])",
    'slide = Slider($qty, "乘车人数", 1, 6, 1, "人")',
    'out = Outcome("每人费用", @Round(120 / $qty, 2), "元", "总价 120 元", "green")',
    'bars = Bars("费用对比", ["单人", "当前"], [120, @Round(120 / $qty, 2)], "元")',
  ].join("\n");

  it("renders a pure static initial-state card when iuiEnabled && readOnly", async () => {
    __resetIntelligentUiForTests({ pref: true, available: true });
    const { container } = renderMarkdown(`摘要\n\n${fence(sample, "openui-lang")}`, {
      readOnly: true,
    });
    expect(screen.getByText("摘要")).toBeVisible();
    expect(await screen.findByText("默认参数静态视图")).toBeVisible();
    expect(screen.getByText("拼车分摊")).toBeVisible();
    expect(screen.getByText("乘车人数")).toBeVisible();
    expect(screen.getByText("3人")).toBeVisible();
    expect(screen.getByText("每人费用")).toBeVisible();
    expect(screen.getAllByText("40元").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("120元")).toBeVisible();
    expect(container.querySelector('[data-iui="openui-readonly"]')).not.toBeNull();
    // Strictly static: no form inputs, buttons, scripts, links, images or SVGs.
    expect(container.querySelector("input, button, select, textarea, script, a, img, svg")).toBeNull();
  });

  it("keeps readOnly card safe against HTML/Markdown injection strings", async () => {
    __resetIntelligentUiForTests({ pref: true, available: true });
    const attack = 'root = Col([Title("<script>x</script>"), Text("[evil](https://x) ![img](x)")])';
    const { container } = renderMarkdown(fence(attack), { readOnly: true });
    expect(await screen.findByText("默认参数静态视图")).toBeVisible();
    expect(screen.getByText("<script>x</script>")).toBeVisible();
    expect(container.querySelector("script, a, img, svg")).toBeNull();
  });

  it("falls back to placeholder in readOnly when block is invalid or divides by zero", async () => {
    __resetIntelligentUiForTests({ pref: true, available: true });
    renderMarkdown(fence('$x = 0\nroot = Col([Metric("异常", 10 / $x)])'), { readOnly: true });
    expect(await screen.findByText("交互视图 · 请参考正文")).toBeVisible();
  });

  it("falls back to safe Markdown when iuiEnabled is false in readOnly mode", async () => {
    __resetIntelligentUiForTests({ pref: false });
    const { container } = renderMarkdown(`正文\n\n${fence(sample)}`, { readOnly: true });
    await waitFor(() => expect(screen.getByText("正文")).toBeVisible());
    expect(container.textContent).toContain("拼车分摊");
    expect(container.textContent).toContain("40元");
    expect(
      container.querySelector('input, select, textarea, script, a, img, [data-iui="openui"], [data-iui="openui-readonly"]'),
    ).toBeNull();
  });
});
