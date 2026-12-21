import { expect, it } from "vitest";
import { csvText, parseCsv, checkData, fileLimit } from "./csv";
import { evaluate, initial, readFile, restore, snapshot } from "./experiment";
import { pagePdf } from "./export";
import { modes } from "./schema";
import { localProgram } from "../program";
import { library } from "../library";

const view = 'Science("日照","error",[[0,-2,0.15],[1,4,0.1]],["x","y"],[],"示例")';
const compile = (root: string) => localProgram("root = Col([" + root + "])", false, library.components).kind;
it("keeps expensive figures static and avoids combining with replay or active media", () => {
  expect(compile(view)).toBe("ready");
  for (const code of [
    'Science("题","shader")', 'Science("","array")', 'Science("题","vlbi",[[1,2]])',
    'Science("题","line",[[1,2],[3,4,5]])', 'Science("题","line",[[1,Title("X")]])',
    'Science("题","line",[[1,2]],[],[2])', 'Science("题","line",[[1,2]],[],[],Title("X"))',
    view + "," + view, view + ',MediaCanvas("x",["x"])', view + ',Cinema("星",[["sky",1,2]])',
    view + ',Lab("图","canvas","()=>[]",[])', view + ',VisualSheet("图","<div>A</div>","")',
  ]) expect(compile(code)).toBe("invalid");
  expect(localProgram('root = Col([v,v])\nv = ' + view, false, library.components).kind).toBe("invalid");
  expect(localProgram('root = Col([v])\n$t = 1\nv = Science("图","array",[],[],[$t])',
    false, library.components).kind).toBe("invalid");
});

it("understands scientific numeric files, preserves order, and quotes spreadsheet text safely", () => {
  const data = parseCsv('\uFEFF"x, time","y""unit"\r\n -1.2e-6 , +2.1E2\r\n0,.5\r\n');
  expect(data).toEqual({ columns: ["x, time", 'y"unit'], rows: [[-0.0000012,210],[0,0.5]] });
  expect(parseCsv(csvText(data))).toEqual(data);
  expect(parseCsv("t\tv\n1\t4\n1\t7").rows).toHaveLength(2);
  const out = csvText(checkData([" =1+1", "@test"], [[1,-4]]));
  expect(out).toContain("'=1+1");
  expect(out).toContain("'@test");
  expect(out).toContain("1,-4");
});

it("rejects incomplete, unbounded, malformed and executable inputs without silently filling zeros", async () => {
  for (const text of ["","1,2\n3,4","t,t\n1,2","t,v\n1,","t,v\n1,=2+1","t,v\n0x10,2",
    "t,v\n1e400,0","t,v\n1e-900,0","t,v\n1,\n2,3","t,v\nNaN,1","t,v\n1,2,3",
    't,"Y\n1,2','t,v\n"1"x,2',"t,v\n1,1e13","x,y\n" + "1,2\n".repeat(4097),
  ]) expect(() => parseCsv(text)).toThrow();
  const file = { size: fileLimit + 1, name: "too-big.csv" } as File;
  await expect(readFile(file, "line")).rejects.toThrow(/1 MiB/);
  expect(() => initial({ title: "错误", mode: "wave", params: [10,6] })).toThrow();
  expect(() => initial({ title: "错误", mode: "line", source: "未提供数据" })).toThrow();
});

it("recreates every built-in figure from a JSON snapshot with bounded geometry and no raw marks", () => {
  for (const mode of modes) {
    const session = initial({ title: "测试", mode });
    const original = evaluate(session);
    expect(original.marks.length).toBeGreaterThan(5);
    const text = snapshot(session);
    expect(text).not.toContain('"marks"');
    const second = restore(text);
    expect(second).toEqual(session);
    expect(evaluate(second).marks).toEqual(original.marks);
  }
});

it("records actual model settings and raw samples, never runs supplied code or restores invalid views", () => {
  const s = initial({ title: "测试", mode: "vlbi", params: [2000, 90] });
  expect(evaluate(restore(snapshot(s))).reading).toContain("2000.00 km");
  expect(s.input).toBeNull();
  const other = initial({ title: "测试", mode: "spectrum" });
  expect(evaluate(restore(snapshot(other))).fig.data.rows).toHaveLength(129);
  const obj = JSON.parse(snapshot(s));
  for (const corrupt of [{ version: 3 },{ mode: "chart" },{ values: [12,45] },{ view: { pitch: 0, yaw: 0, zoom: 20 } },
    { script: "fetch()" }, { input: other.input }, { source: "\u0000" }, { title: "X".repeat(49) }]) {
    expect(() => restore(JSON.stringify({ ...obj, ...corrupt }))).toThrow();
  }
  const blob = pagePdf(new Blob([new Uint8Array([1,2,3])]));
  expect(blob.type).toBe("application/pdf");
});
