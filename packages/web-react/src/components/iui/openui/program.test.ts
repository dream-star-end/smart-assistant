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
