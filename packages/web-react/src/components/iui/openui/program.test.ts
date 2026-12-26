import { expect, it } from "vitest";
import { createLocalCompiler, createMeasuredCompiler, localProgram } from "./program";
import { library } from "./library";

const start = [
  'root = Col([later,Card([Slider($qty,"人数",1,9),Metric("费用",amount,"元")]),chart])',
  '$qty = 3',
  'amount = @Round($qty * price,2)',
  '',
].join("\r\n");
const tail = [
  'price = 7.5',
  'chart = Bars("用量🍵",["A()","B"],[amount,price],"元")',
  'later = Title("测试 \\"a\\"")',
].join("\r\n");

it("exposes only per-fence compile time and reuses the result during incomplete tokens", () => {
  const compile = createMeasuredCompiler(library.components);
  const before = compile(start, true);
  expect(before.elapsed).toBeGreaterThanOrEqual(0);
  const partial = compile(start + "price = 7.", true);
  expect(partial.program).toBe(before.program);
  expect(partial.elapsed).toEqual(before.elapsed);
  expect(compile(start + tail, false).program.kind).toBe("ready");
});

it("emits portable statements, slots, capabilities and stable component ids", () => {
  const compile = createLocalCompiler(library.components);
  const first = compile(start, true);
  if (first.kind !== "ready") throw new Error("no partial frame");
  expect(first.frame).toMatchObject({
    version: 1, slots: { $qty: 3 }, missing: ["later", "price", "chart"],
    deferred: ["root.2"], capabilities: ["Col", "Card", "Slider", "Metric", "Round"],
  });
  expect(compile(start + "price = 7.", true)).toBe(first);
  expect(compile(start, false).kind).toBe("invalid");
  const last = compile(start + tail, false);
  if (last.kind !== "ready") throw new Error("no final frame");
  expect(last.frame.statements[0]).toBe(first.frame.statements[0]);
  expect(last.frame).toMatchObject({ missing: [], deferred: [] });
  expect(JSON.parse(JSON.stringify(last.frame))).toStrictEqual(last.frame);
  expect(JSON.stringify(last.frame.statements[0])).toContain('"componentId":"root.1"');
});

it("converges for every cut, repeated frames, truncations and replacements", () => {
  const compile = createLocalCompiler(library.components);
  const input = start + tail;
  const expected = localProgram(input, false, library.components);
  for (let i = 0; i <= input.length; i++) {
    const part = input.slice(0, i);
    expect(compile(part, true)).toEqual(localProgram(part, true, library.components));
    expect(compile(input, false)).toEqual(expected);
  }
  const alternate = input.replace("3", "5").replace("7.5", "17.5");
  expect(compile(alternate, false)).toEqual(localProgram(alternate, false, library.components));
});

it("rechecks whole-graph safety when the next statement completes a dependency", () => {
  const compile = createLocalCompiler(library.components);
  const prefix = "root = Col([x])\nx = Card([y])\n";
  for (const end of ["y = Col([x])", "x = Text(\"dup\")", "y = Query(\"no\")", "y = Text(1e999)"]) {
    expect(compile(prefix, true).kind).toBe("ready");
    expect(compile(prefix + end, false).kind).toBe("invalid");
  }
  expect(compile(prefix + 'y = Text("安全")', false).kind).toBe("ready");
  expect(compile('root = Col([Text("' + "字".repeat(5500) + '")])', false).kind).toBe("invalid");
  const statement = 's = Col([' + 'Text("A"),'.repeat(57) + '])';
  const many = Array.from({ length: 11 }, (_, n) => "s" + n + statement.slice(1));
  expect(compile('root = Col([s0])\n' + many.join("\n"), false).kind).toBe("invalid");
});

it("merges multiline statements, strips comments and optional trailing semicolons, and preserves URLs", () => {
  const source = [
    "// 顶部注释",
    "root = Col([",
    "  // 内部注释 (含未闭合括号和 \"引号",
    "  layout,",
    "  linkNote",
    "]); // 根声明",
    "$a = 30; // 角度初值",
    "layout = Experiment(",
    "  [",
    '    Slider($a, "角度", 0, 180, 15),',
    '    Metric("sin", @Round(@SinDeg($a), 2))',
    "  ],",
    "  [",
    "    scene",
    "  ]",
    ");",
    "scene = Diagram(",
    '  "圆周点",',
    "  [",
    '    ["dot", 70 + 50 * @CosDeg($a), 100 - 50 * @SinDeg($a), 4],',
    '    ["label", 10, 10, "https://example.com/a//b"]',
    "  ]",
    ") // 尾注",
    'linkNote = Text("来源：https://example.com/docs//v5"); // 保留 URL',
  ].join("\n");
  const compiled = localProgram(source, false, library.components);
  if (compiled.kind !== "ready") throw new Error("expected multiline program to compile");
  expect(compiled.frame.slots).toEqual({ $a: 30 });
  expect(compiled.frame.missing).toEqual([]);
  expect(compiled.source).toContain("https://example.com/a//b");
  expect(compiled.source).toContain("https://example.com/docs//v5");
  expect(compiled.source).not.toContain("// 顶部注释");
  expect(compiled.source).not.toContain("// 根声明");
  expect(compiled.source).not.toContain("// 保留 URL");
});

it("allows $state declarations before root and stably orders root first in source and statements", () => {
  const compile = createLocalCompiler(library.components);
  const step1 = "$qty = 3\n$price = 12.5\n";
  expect(compile(step1, true).kind).toBe("pending");

  const step2 = `${step1}root = Col([ctrl,out])\n`;
  const r2 = compile(step2, true);
  if (r2.kind !== "ready") throw new Error("expected ready once root arrives");
  expect(r2.frame.statements[0]?.id).toBe("root");
  expect(r2.source.split("\n")[0]).toBe("root = Col([ctrl,out])");
  expect(r2.frame.slots).toEqual({ $qty: 3, $price: 12.5 });

  const step3 = `${step2}ctrl = Slider($qty,"人数",1,10)\nout = Metric("总价",@Round($qty * $price,2),"元")`;
  const r3 = compile(step3, false);
  if (r3.kind !== "ready") throw new Error("expected final ready frame");
  expect(r3.frame.statements[0]).toBe(r2.frame.statements[0]);
  expect(r3.source.startsWith(`${r2.source}\n`)).toBe(true);
  expect(r3.frame.missing).toEqual([]);
});

it("keeps committed frames ready while multiline statements stream across cuts", () => {
  const compile = createLocalCompiler(library.components);
  const full = [
    "$a = 45",
    "root = Col([",
    "  ctrl,",
    "  scene",
    "])",
    'ctrl = Slider($a,"角度",0,180,15)',
    "scene = Diagram(",
    '  "矢量 (含注释 // 与引号 \\"ok\\")",',
    "  [",
    '    ["arrow", 20, 120, 120, 40, "accent"],',
    '    ["label", 20, 140, "https://example.com/v//1"]',
    "  ]",
    ");",
  ].join("\n");
  const expected = localProgram(full, false, library.components);
  if (expected.kind !== "ready") throw new Error("expected valid multiline fixture");
  const rootEnd = full.indexOf("])") + 2;
  for (let i = 0; i <= full.length; i++) {
    const part = full.slice(0, i);
    const liveResult = compile(part, true);
    expect(liveResult).toEqual(localProgram(part, true, library.components));
    if (i >= rootEnd) {
      expect(liveResult.kind).toBe("ready");
    }
  }
  expect(compile(full, false)).toEqual(expected);
});

it("preserves all safety and budget rejections under multiline and comment preprocessing", () => {
  const badCases = [
    // Missing root
    '$x = 3\na = Text("no root")',
    // Duplicate root
    'root = Col([Text("a")])\nroot = Col([Text("b")])',
    // Non-Col root
    '$x = 3\nroot = Card([Text("bad")])',
    // Unclosed multiline at live=false
    'root = Col([\n  Text("unclosed")',
    // Unclosed multiline string at live=false
    'root = Col([\n  Text("unclosed\n  line2',
    // Mid-line semicolon still rejected
    'root = Col([a])\na = Text("ok"); b = Text("no")',
    // Block comment still rejected
    'root = Col([Text("ok") /* block */])',
    // Nesting depth > 16 across lines still rejected
    `root = Col([${"(\n".repeat(17)}1${"\n)".repeat(17)}])`,
    // Over MAX_STATEMENTS logical statements still rejected
    `root = Col([s0])\n${Array.from({ length: 81 }, (_, i) => `s${i} = Text("x")`).join("\n")}`,
    // Disallowed component inside multiline statement still rejected
    'root = Col([\n  HtmlView("no")\n])',
  ];
  for (const source of badCases) {
    expect(localProgram(source, false, library.components).kind).toBe("invalid");
  }
});
