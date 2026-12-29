/**
 * Intelligent UI(OCV5-361,个人版)master 侧:总开关、偏好默认值、slot 解析、协议文案与前端一致。
 *
 * 跑法:npx tsx --test src/__tests__/intelligentUi.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildIntelligentUiPrompt,
  INPUT_PREDICTION_PROMPT,
  INTELLIGENT_UI_PROMPT,
  INTELLIGENT_UI_SLOT_NAME,
  TASKBOARD_UI_PROMPT,
  inputPredictionFeatureView,
  inputPredictionPrefEnabled,
  intelligentUiFeatureView,
  intelligentUiPrefEnabled,
  isInputPredictionServerEnabled,
  isIntelligentUiServerEnabled,
  resolveIntelligentUiSlot,
} from "../intelligentUi/index.js";
import { scanSkillArtifact } from "../marketplace/skillScanner.js";
import { pluginUiTypes } from "@openclaude/protocol";

describe("总开关 OC_INTELLIGENT_UI", () => {
  test("缺省与常见真值 → 启用", () => {
    for (const v of [undefined, "", "1", "on", "true", "yes"]) {
      assert.equal(isIntelligentUiServerEnabled({ OC_INTELLIGENT_UI: v }), true, String(v));
    }
  });
  test("0 / off / false → 禁用(大小写、空白不敏感)", () => {
    for (const v of ["0", "off", "OFF", " false ", "no", "disabled"]) {
      assert.equal(isIntelligentUiServerEnabled({ OC_INTELLIGENT_UI: v }), false, v);
    }
  });
});

describe("用户偏好", () => {
  test("缺省视为开,只有显式 false 才关", () => {
    assert.equal(intelligentUiPrefEnabled(undefined), true);
    assert.equal(intelligentUiPrefEnabled({}), true);
    assert.equal(intelligentUiPrefEnabled({ intelligent_ui: true }), true);
    assert.equal(intelligentUiPrefEnabled({ intelligent_ui: false }), false);
  });
  test("features 视图:总开关关时 enabled 也为 false", () => {
    assert.deepEqual(intelligentUiFeatureView({}, {}), { available: true, enabled: true });
    assert.deepEqual(intelligentUiFeatureView({ intelligent_ui: false }, {}), { available: true, enabled: false });
    assert.deepEqual(intelligentUiFeatureView({}, { OC_INTELLIGENT_UI: "0" }), { available: false, enabled: false });
  });
});

describe("输入预测开关(OCV5-375)", () => {
  test("总开关 OC_INPUT_PREDICTION:缺省开,0 / off 关", () => {
    assert.equal(isInputPredictionServerEnabled({}), true);
    assert.equal(isInputPredictionServerEnabled({ OC_INPUT_PREDICTION: " OFF " }), false);
  });
  test("偏好缺省开;features 视图跟总开关", () => {
    assert.equal(inputPredictionPrefEnabled(undefined), true);
    assert.equal(inputPredictionPrefEnabled({ input_prediction: false }), false);
    assert.deepEqual(inputPredictionFeatureView({}, {}), { available: true, enabled: true });
    assert.deepEqual(inputPredictionFeatureView({}, { OC_INPUT_PREDICTION: "0" }), { available: false, enabled: false });
  });
});

describe("resolveIntelligentUiSlot", () => {
  const prefs = (p: { intelligent_ui?: boolean; input_prediction?: boolean }) => async () => ({ prefs: p });
  const both = `${INTELLIGENT_UI_PROMPT}\n\n${INPUT_PREDICTION_PROMPT}`;

  test("总开关开 + 偏好未设 → 组件协议 + 输入预测", async () => {
    const slot = await resolveIntelligentUiSlot(3, { env: {}, readPrefs: prefs({}) });
    assert.deepEqual(slot, { name: INTELLIGENT_UI_SLOT_NAME, content: both });
  });
  test("仅 Web 聊天的组件开关控制 openui，不能随输入预测单独打开", async () => {
    for (const input_prediction of [true, false]) {
      const active = await resolveIntelligentUiSlot(3, { surface: "webchat", env: {}, readPrefs: prefs({ input_prediction }) });
      assert.match(active!.content, /`openui`/);
      assert.equal(active!.content.includes(INPUT_PREDICTION_PROMPT), input_prediction);
      for (const disabled of [
        { env: {}, readPrefs: prefs({ intelligent_ui: false, input_prediction }) },
        { env: { OC_INTELLIGENT_UI: "off" }, readPrefs: prefs({ input_prediction }) },
      ]) {
        const slot = await resolveIntelligentUiSlot(3, { surface: "webchat", ...disabled });
        assert.equal(slot?.content ?? null, input_prediction ? INPUT_PREDICTION_PROMPT : null);
      }
    }
  });
  test("各自的偏好或总开关只去掉自己那段", async () => {
    const onlyPredict = { name: INTELLIGENT_UI_SLOT_NAME, content: INPUT_PREDICTION_PROMPT };
    const onlyIui = { name: INTELLIGENT_UI_SLOT_NAME, content: INTELLIGENT_UI_PROMPT };
    assert.deepEqual(await resolveIntelligentUiSlot(3, { env: {}, readPrefs: prefs({ intelligent_ui: false }) }), onlyPredict);
    assert.deepEqual(await resolveIntelligentUiSlot(3, { env: { OC_INTELLIGENT_UI: "0" }, readPrefs: prefs({}) }), onlyPredict);
    assert.deepEqual(await resolveIntelligentUiSlot(3, { env: {}, readPrefs: prefs({ input_prediction: false }) }), onlyIui);
    assert.deepEqual(await resolveIntelligentUiSlot(3, { env: { OC_INPUT_PREDICTION: "off" }, readPrefs: prefs({}) }), onlyIui);
  });
  test("两个偏好都关 → null", async () => {
    assert.equal(
      await resolveIntelligentUiSlot(3, { env: {}, readPrefs: prefs({ intelligent_ui: false, input_prediction: false }) }),
      null,
    );
  });
  test("两个总开关都关 → null,且不读偏好", async () => {
    let read = false;
    const slot = await resolveIntelligentUiSlot(3, {
      env: { OC_INTELLIGENT_UI: "off", OC_INPUT_PREDICTION: "off" },
      readPrefs: async () => {
        read = true;
        return { prefs: {} };
      },
    });
    assert.equal(slot, null);
    assert.equal(read, false);
  });
  test("uid 以字符串传给偏好读取", async () => {
    let got: string | undefined;
    await resolveIntelligentUiSlot(42, {
      env: {},
      readPrefs: async (uid) => {
        got = uid;
        return { prefs: {} };
      },
    });
    assert.equal(got, "42");
  });
});

const hereDir = dirname(fileURLToPath(import.meta.url));
const guideRoot = resolve(hereDir, "../../agent-sandbox/platform-runtime/prompts/system-assistant/references");
const ocSystemPy = resolve(hereDir, "../../agent-sandbox/platform-runtime/bin/oc-system.py");
const baselineSkillsRoot = resolve(hereDir, "../../agent-sandbox/ccb-baseline/skills");
const CORE_UI_PROTOCOL = readFileSync(resolve(guideRoot, "ui.md"), "utf8");
const OPENUI_PROTOCOL = readFileSync(resolve(guideRoot, "openui.md"), "utf8");
const OPENUI_VISUAL_PROTOCOL = readFileSync(resolve(guideRoot, "openui-visual.md"), "utf8");
const OPENUI_SCIENCE_PROTOCOL = readFileSync(resolve(guideRoot, "openui-science.md"), "utf8");
const PREDICTION_PROTOCOL = readFileSync(resolve(guideRoot, "input-prediction.md"), "utf8");
const SKILL_INTELLIGENT_UI = readFileSync(resolve(baselineSkillsRoot, "intelligent-ui/SKILL.md"), "utf8");
const SKILL_OPENUI = readFileSync(resolve(baselineSkillsRoot, "openui/SKILL.md"), "utf8");

const CORE_RETAINED_UI_TYPES = [
  "table", "chart", "stats", "progress", "kv",
  "compare", "steps", "timeline", "tabs",
  "choice", "form", "draft", "callout", "runbook", "deliverables", "citations",
] as const;

const RETIRED_OR_SCOPED_UI_TYPES = [
  "sources", "governance_approval",
  "calculator", "recipe", "swatches", "tiles", "route", "gallery",
  "flashcards", "prompt_template", "quiz", "storyboard",
  "cards", "outline", "suggestions",
  "browser_handoff", "studio_project_card",
] as const;

describe("协议文案", () => {
  test("三层分层：ui.md 只宣传保留的 16 个高频组件，退役 calculator 与零使用组件且只写前端认识的类型", () => {
    const schema = readFileSync(resolve(hereDir, "../../../web-react/src/components/iui/schema.ts"), "utf8");
    const block = /export const IUI_TYPES[^=]*=\s*\[([\s\S]*?)\]/.exec(schema)?.[1] ?? "";
    const all = [...block.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]!);
    const cliOnly = new Set(pluginUiTypes());
    assert.ok(cliOnly.size >= 10, `registered plugin types: ${[...cliOnly].join(",")}`);
    for (const t of ["quote", "kline", "intraday", "stocklist"]) assert.ok(cliOnly.has(t), t);
    const types = all.filter((t) => !cliOnly.has(t));
    assert.ok(types.length >= 16, `parsed types: ${types.join(",")}`);

    const retained = new Set<string>(CORE_RETAINED_UI_TYPES);
    const retiredOrScoped = new Set<string>(RETIRED_OR_SCOPED_UI_TYPES);
    for (const t of types) {
      assert.ok(retained.has(t) !== retiredOrScoped.has(t), `unclassified IUI type ${t}`);
    }
    for (const t of CORE_RETAINED_UI_TYPES) {
      assert.match(CORE_UI_PROTOCOL, new RegExp(`"type":"${t}"`), `missing core type ${t} in ui.md`);
    }
    for (const t of [...cliOnly, ...RETIRED_OR_SCOPED_UI_TYPES]) {
      assert.doesNotMatch(CORE_UI_PROTOCOL, new RegExp(`"type":"${t}"`), `unexpected type ${t} in ui.md`);
    }
    const advertised = [...CORE_UI_PROTOCOL.matchAll(/"type":"([a-z_]+)"/g)].map((m) => m[1]!);
    for (const t of advertised) assert.ok(types.includes(t), `prompt advertises unknown type ${t}`);
  });

  test("示例块本身是合法 JSON:分段里放核心指标与分项对比表（不再使用已退役 calculator）", () => {
    const m = /```ui\n(.+)\n```/.exec(CORE_UI_PROTOCOL);
    assert.ok(m);
    const v = JSON.parse(m![1]!) as { type: string; tabs: { block: { type: string } }[] };
    assert.equal(v.type, "tabs");
    assert.equal(v.tabs[0]!.block.type, "stats");
    assert.equal(v.tabs[1]!.block.type, "table");
  });

  test("防截断硬门：分拆后 4 份参考文档与 2 份 SkillStore 技能均 <= 6000 字节且无扫描风险", () => {
    const docs: Array<[string, string, number]> = [
      ["references/ui.md", CORE_UI_PROTOCOL, 6000],
      ["references/openui.md", OPENUI_PROTOCOL, 6000],
      ["references/openui-visual.md", OPENUI_VISUAL_PROTOCOL, 6000],
      ["references/openui-science.md", OPENUI_SCIENCE_PROTOCOL, 4800],
      ["skills/intelligent-ui/SKILL.md", SKILL_INTELLIGENT_UI, 6000],
      ["skills/openui/SKILL.md", SKILL_OPENUI, 6000],
    ];
    for (const [label, body, maxBytes] of docs) {
      const bytes = Buffer.byteLength(body, "utf8");
      assert.ok(bytes > 800 && bytes <= maxBytes, `${label} size=${bytes}B (limit ${maxBytes}B)`);
      assert.doesNotMatch(
        body,
        /仅 Web 聊天明确启用 `openui` 时|普通文字能说清就用文字|只有现成组件不足以表达|尽量少用|非必要不用|只读分享不用|任务看板\/只读分享\/审批不用|只读分享与审批不用/,
      );
    }
    const first70 = CORE_UI_PROTOCOL.split("\n").slice(0, 70).join("\n");
    for (const token of ['"type":"table"', '"type":"compare"', '"type":"draft"', "```openui", "Slider("]) {
      assert.ok(first70.includes(token), `ui.md first 70 lines missing ${token}`);
    }
    for (const [name, body, tags] of [
      ["intelligent-ui", SKILL_INTELLIGENT_UI, ["ui", "intelligent-ui", "table", "chart", "compare", "interactive"]],
      ["openui", SKILL_OPENUI, ["openui", "interactive", "diagram", "experiment", "science", "visualization"]],
    ] as const) {
      const scan = scanSkillArtifact({ name, description: `${name} quick reference`, tags: [...tags], body });
      assert.equal(scan.blocked, false, `scanner blocked ${name}: ${JSON.stringify(scan.flags)}`);
      assert.deepEqual(scan.flags, [], `${name} must have zero scanner flags`);
    }
  });

  test("oc-system.py skill ui / ui openui / openui / openui-visual / openui-science 全路命中且返回精确内容", () => {
    const cases: Array<[string[], string]> = [
      [["skill", "ui"], CORE_UI_PROTOCOL],
      [["skill", "ui", "openui"], OPENUI_PROTOCOL],
      [["skill", "ui", "visual"], OPENUI_VISUAL_PROTOCOL],
      [["skill", "ui", "openui-visual"], OPENUI_VISUAL_PROTOCOL],
      [["skill", "ui", "science"], OPENUI_SCIENCE_PROTOCOL],
      [["skill", "ui", "openui-science"], OPENUI_SCIENCE_PROTOCOL],
      [["skill", "openui"], OPENUI_PROTOCOL],
      [["skill", "openui-visual"], OPENUI_VISUAL_PROTOCOL],
      [["skill", "openui-science"], OPENUI_SCIENCE_PROTOCOL],
    ];
    for (const [args, expected] of cases) {
      const r = spawnSync("python3", [ocSystemPy, ...args], { encoding: "utf8", timeout: 5000 });
      assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
      assert.equal(r.stdout, expected, `content mismatch for ${args.join(" ")}`);
    }
    const bad = spawnSync("python3", [ocSystemPy, "skill", "ui", "nope"], { encoding: "utf8", timeout: 5000 });
    assert.notEqual(bad.status, 0);
    assert.equal(bad.stdout, "");
  });

  test("文字规范：来源只用真实链接、成稿对比与表格筛选下载、引号避免英文双引号", () => {
    assert.match(CORE_UI_PROTOCOL, /普通 Markdown 写 `\*\*参考来源\*\*`[^\n]*本轮真实工具返回或用户给出/);
    assert.match(CORE_UI_PROTOCOL, /`draft`:[^\n]*original[^\n]*对比/);
    assert.match(CORE_UI_PROTOCOL, /`table`:[^\n]*排序、筛选、下载 CSV/);
    assert.match(CORE_UI_PROTOCOL, /合法 JSON 对象(?:\*\*)?[（(][^）)\n]*引号用「」或“”，不要用英文双引号[）)]/);
    assert.match(CORE_UI_PROTOCOL, /旧 `calculator` 已退役/);
  });

  test("智能 UI 常驻为去抑制轻量触发目录（内联 ui 16 组件与 openui 代表原语，体积受控）", () => {
    assert.match(INTELLIGENT_UI_PROMPT, /oc-system skill ui/);
    assert.match(INTELLIGENT_UI_PROMPT, /oc-system skill openui/);
    assert.match(INTELLIGENT_UI_PROMPT, /skill_view\("intelligent-ui"\)/);
    assert.match(INTELLIGENT_UI_PROMPT, /skill_view\("openui"\)/);
    assert.doesNotMatch(
      INTELLIGENT_UI_PROMPT,
      /"type"\s*:|```ui|"columns"|"formula"|普通文字优先|技术问答、审批、只读分享不用|尽量少用|非必要不用|只读分享不用/,
    );
    assert.match(INTELLIGENT_UI_PROMPT, /单句答复、纯代码与审批不用/);
    assert.ok(Buffer.byteLength(INTELLIGENT_UI_PROMPT) <= 3 * 1024, `INTELLIGENT_UI_PROMPT too large: ${Buffer.byteLength(INTELLIGENT_UI_PROMPT)}`);
    const fullSlotBytes = Buffer.byteLength(`${INTELLIGENT_UI_PROMPT}\n\n${INPUT_PREDICTION_PROMPT}`);
    assert.ok(fullSlotBytes <= 4 * 1024, `INTELLIGENT_UI slot too large: ${fullSlotBytes}`);
    const uiCatalogTypes = [...TASKBOARD_UI_PROMPT.matchAll(/`([a-z_]+(?:\/[a-z_]+)+)`/g)]
      .flatMap((m) => m[1]!.split("/"));
    assert.deepEqual([...uiCatalogTypes].sort(), [...CORE_RETAINED_UI_TYPES].sort());
    const cliOnly = new Set(pluginUiTypes());
    for (const t of uiCatalogTypes) {
      assert.ok(!cliOnly.has(t), `INTELLIGENT_UI_PROMPT must not list plugin type ${t}`);
      assert.match(CORE_UI_PROTOCOL, new RegExp(`"type":"${t}"`), `catalog type ${t} missing in ui.md`);
    }
    for (const sym of ["Experiment", "Diagram", "Slider", "Bars", "Trend", "CompareTrend", "Scene3D", "Science", "root = Col([...])"]) {
      assert.ok(INTELLIGENT_UI_PROMPT.includes(sym), `INTELLIGENT_UI_PROMPT missing openui trigger ${sym}`);
    }
    assert.match(TASKBOARD_UI_PROMPT, /2-3行进度回执[^\n]*`callout`[^\n]*`steps`[^\n]*勿套`table`/);
    assert.match(TASKBOARD_UI_PROMPT, /不重复手写同内容 Markdown 表格/);
    assert.match(INTELLIGENT_UI_PROMPT, /参数试算\/灵敏度估算\(成本\/配额\/并发容量\/预算\)、多维方案交互权衡[^\n]*优先直出 `openui`/);
    assert.match(INTELLIGENT_UI_PROMPT, /静态盘点不硬套/);
    assert.match(INTELLIGENT_UI_PROMPT, /分享\/复制导默认态快照/);
    for (const [label, doc] of [
      ["references/ui.md", CORE_UI_PROTOCOL],
      ["skills/intelligent-ui/SKILL.md", SKILL_INTELLIGENT_UI],
    ] as const) {
      assert.match(doc, /按形态选型[^\n]*`stats`\/`progress`[^\n]*`compare`\/`tabs`[^\n]*`chart`[^\n]*`table`/, `${label} missing shape-based ui component selection`);
      assert.match(doc, /2–3 行简短状态\/进度回执优先用短句、`callout` 或 `steps`[^\n]*`table`/, `${label} missing anti-table-abuse rule for short status receipts`);
      assert.match(doc, /不在正文重复手写同内容 Markdown 表格/, `${label} missing anti-duplicate Markdown table rule`);
      assert.match(doc, /普通静态盘点\/排障验收用静态 `ui`，不硬套 `openui`/, `${label} missing dual-track static ui vs openui boundary`);
      assert.match(doc, /灵敏度估算[^\n]*并发容量[^\n]*多维方案权衡[^\n]*情景切换[^\n]*openui/, `${label} missing precision openui escalation`);
      assert.match(doc, /分享\/复制自动导出默认态静态快照/, `${label} missing openui static snapshot export alignment`);
    }
    for (const [label, doc] of [
      ["references/openui.md", OPENUI_PROTOCOL],
      ["skills/openui/SKILL.md", SKILL_OPENUI],
    ] as const) {
      assert.match(doc, /不仅限于数学\/科研绘图[^\n]*成本测算、多维方案对比、评测指标权衡与分步机制演示/, `${label} missing broadened openui scenarios`);
      assert.match(doc, /普通静态盘点、排障验收与状态回执用静态 `ui`，不硬套 `openui`/, `${label} missing dual-track static ui boundary`);
      assert.match(doc, /参数试算\/灵敏度估算（成本、配额、并发容量、预算）、多维方案交互权衡/, `${label} missing precision openui trigger hooks`);
      assert.match(doc, /分享\/复制自动导出默认初始态静态快照/, `${label} missing openui static snapshot export alignment`);
      assert.match(doc, /峰值并发[^\n]*QPS/, `${label} missing realistic engineering capacity/cost openui example`);
    }
  });

  test("科研结果在对话中直接呈现，取数和重算由 Agent 负责（openui-science.md）", () => {
    assert.match(OPENUI_SCIENCE_PROTOCOL, /Agent 主动取数.*先说关键结论.*必要时配一张主图/);
    assert.match(OPENUI_SCIENCE_PROTOCOL, /大表先聚合或降采样.*重算.*对话里处理/);
    assert.match(OPENUI_SCIENCE_PROTOCOL, /本人私聊.*已完成的真实 job\.id.*ScienceBoard\("科研计算","linked".*<uuid>.*分享页禁用/);
    assert.match(OPENUI_SCIENCE_PROTOCOL, /Science\(标题,模式,数值行\?,轴名\?,模型参数\?,来源\?,数据路径\?,脚本路径\?,数据SHA256\?\)/);
    assert.match(OPENUI_SCIENCE_PROTOCOL, /generated\/\.\.\.[^\n]*自动签名拉取渲染/);
    assert.doesNotMatch(OPENUI_SCIENCE_PROTOCOL, /大表仅由用户主动|点击「载入结果」|large 本机大表|请用户从「导入数据」选择/);
  });

  test("OpenUI 核心快参、自主设计、矢量/3D/影院/工坊分拆契约完整且示例合法", () => {
    assert.match(CORE_UI_PROTOCOL, /Web 聊天默认已启用 `openui`/);
    assert.match(CORE_UI_PROTOCOL, /OpenUI Lang 1\.0[^\n]*不能联网、调用工具或代替系统确认/);
    assert.match(OPENUI_PROTOCOL, /默认值、最小、最大、分界点/);
    assert.match(OPENUI_PROTOCOL, /Outcome\(标签.*数值/);
    assert.match(OPENUI_PROTOCOL, /Experiment\(\[输入和指标\],\[主图和说明\]\)/);
    assert.match(OPENUI_PROTOCOL, /Playback\(\$i,title/);
    assert.match(OPENUI_PROTOCOL, /reduced-motion/);
    for (const name of ["AdaptiveLayout", "DataView", "Walkthrough", "CompareTrend", "Playback", "Scenario"]) {
      assert.ok(OPENUI_PROTOCOL.includes(`${name}(`), `openui.md missing ${name}(`);
    }
    for (const name of ["Diagram", "DragDiagram", "Scene3D", "Timeline", "MediaCanvas", "VisualSheet", "Lab", "Cinema"]) {
      assert.ok(OPENUI_VISUAL_PROTOCOL.includes(`${name}(`), `openui-visual.md missing ${name}(`);
    }
    assert.match(OPENUI_VISUAL_PROTOCOL, /Diagram\(title,\[图元\],note\?\)/);
    assert.match(OPENUI_VISUAL_PROTOCOL, /"curve"[^\n]*参数中点/);
    assert.match(OPENUI_VISUAL_PROTOCOL, /"measure"[^\n]*计 1 项和 1 个标注/);
    assert.match(OPENUI_VISUAL_PROTOCOL, /@Sqrt.*@SinDeg.*@CosDeg/);
    assert.match(OPENUI_VISUAL_PROTOCOL, /reduced-motion/);
    assert.match(OPENUI_VISUAL_PROTOCOL, /启动后隔离执行/);
    assert.match(OPENUI_VISUAL_PROTOCOL, /编辑与复用/);

    for (const [label, doc] of [
      ["ui.md", CORE_UI_PROTOCOL],
      ["openui.md", OPENUI_PROTOCOL],
      ["skills/openui/SKILL.md", SKILL_OPENUI],
    ] as const) {
      const examples = [...doc.matchAll(/^```openui\n([\s\S]*?)\n```$/gm)].map((m) => m[1]!);
      assert.equal(examples.length, 2, `${label} should contain 2 openui examples`);
      for (const panel of examples) {
        assert.match(panel, /^root = Col\(\[/);
        assert.match(panel, /\n\$\w+ = [^\n]+\n[\s\S]*?(?:Slider|Segments)\(\$/);
        assert.ok(Buffer.byteLength(panel) <= 16 * 1024 && panel.split("\n").length <= 80);
      }
    }
  });

  test("输入预测 V2 同轮给出末尾隐藏块，保留边界并允许省略", () => {
    assert.ok(PREDICTION_PROTOCOL.includes(INPUT_PREDICTION_PROMPT), "按需文档应包含同一份常驻预测规则");
    assert.doesNotMatch(INPUT_PREDICTION_PROMPT, /"columns"|"formula"/);
    assert.ok(Buffer.byteLength(INPUT_PREDICTION_PROMPT) < Buffer.byteLength(PREDICTION_PROTOCOL));
    const inline = /```ui\n(\{[^\n]*\})\n```/.exec(INPUT_PREDICTION_PROMPT);
    assert.ok(inline, "INPUT_PREDICTION_PROMPT should inline a single-line next block example");
    const parsed = JSON.parse(inline[1]!) as { type?: unknown; text?: unknown };
    assert.equal(parsed.type, "next");
    assert.ok(typeof parsed.text === "string" && parsed.text.trim().length > 0);
    assert.ok(INPUT_PREDICTION_PROMPT.endsWith(inline[0]));
    assert.match(INPUT_PREDICTION_PROMPT, /仅在回答末尾附一个隐藏块/);
    assert.match(INPUT_PREDICTION_PROMPT, /优先30字内，必要时最多60字/);
    assert.match(INPUT_PREDICTION_PROMPT, /保留会改变结论的关联要求和操作限制/);
    assert.match(INPUT_PREDICTION_PROMPT, /只能等用户补充、明确收尾或无依据时不写/);
    assert.match(INPUT_PREDICTION_PROMPT, /不编造事实，不替用户选定、确认或授权/);
    assert.doesNotMatch(PREDICTION_PROTOCOL, /好的,继续|用第二个方案|30 字以内/);

    const m = /```ui\n(\{[^\n]*\})\n```/.exec(PREDICTION_PROTOCOL);
    assert.ok(m);
    assert.equal((JSON.parse(m[1]!) as { type: string }).type, "next");
    assert.match(PREDICTION_PROTOCOL, /最后一个块/);
    assert.match(PREDICTION_PROTOCOL, /不是你的建议/);
    assert.ok(PREDICTION_PROTOCOL.trim().length > 0);
  });
});


describe("taskboard component-only projection", () => {
  test("uses the same uid preference and never includes input prediction", async () => {
    const seen: string[] = [];
    for (const input_prediction of [true, false]) {
      const result = await resolveIntelligentUiSlot(765, { surface: "taskboard", env: {}, readPrefs: async (uid) => {
        seen.push(uid); return { prefs: { intelligent_ui: true, input_prediction } };
      } });
      assert.deepEqual(result, { name: INTELLIGENT_UI_SLOT_NAME, content: TASKBOARD_UI_PROMPT });
      assert.match(result!.content, /oc-system skill ui/);
      assert.doesNotMatch(result!.content, /openui|输入预测/i);
    }
    assert.deepEqual(seen, ["765", "765"]);
    assert.equal(await resolveIntelligentUiSlot(765, { surface: "taskboard", env: {}, readPrefs: async () => ({ prefs: { intelligent_ui: false, input_prediction: true } }) }), null);
    assert.equal(await resolveIntelligentUiSlot(765, { surface: "taskboard", env: { OC_INTELLIGENT_UI: "0", OC_INPUT_PREDICTION: "1" }, readPrefs: async () => { throw new Error("must not read when component surface is off"); } }), null);
  });
  test("preserves the exact existing webchat text and separators", () => {
    assert.equal(buildIntelligentUiPrompt({ componentsEnabled: true, predictionEnabled: true }), `${INTELLIGENT_UI_PROMPT}\n\n${INPUT_PREDICTION_PROMPT}`);
    assert.equal(buildIntelligentUiPrompt({ componentsEnabled: true, predictionEnabled: true, surface: "taskboard" }), TASKBOARD_UI_PROMPT);
    assert.equal(buildIntelligentUiPrompt({ componentsEnabled: false, predictionEnabled: true, surface: "taskboard" }), null);
  });
});
