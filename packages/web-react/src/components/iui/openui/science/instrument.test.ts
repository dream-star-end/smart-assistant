import { expect, it } from "vitest";
import { csvText, parseCsv, checkData, fileLimit } from "./csv";
import { evaluate, fromRemoteBytes, initial, readFile, restore, snapshot } from "./experiment";
import { pagePdf } from "./export";
import { readResponseBytes, resolveSciencePath, sha256Hex } from "./provenance";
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

it("compiles static Science dataPath/scriptPath/dataSha256 bindings and rejects dynamic or conflicting forms", () => {
  const hash = "a".repeat(64);
  expect(compile('Science("拟合","line",[],[],[],"","generated/fit.csv")')).toBe("ready");
  expect(compile(`Science("拟合","line",[],["t","y"],[],"Python 实算","generated/fit.csv","generated/fit.py","${hash}")`)).toBe("ready");
  for (const bad of [
    'Science("拟合","vlbi",[],[],[],"","generated/fit.csv")',
    'Science("拟合","line",[[1,2]],[],[],"","generated/fit.csv")',
    `Science("拟合","line",[],[],[],"","generated/fit.csv","generated/fit.py","${hash}","extra")`,
  ]) expect(compile(bad)).toBe("invalid");
  expect(localProgram('root = Col([v])\n$p = "generated/fit.csv"\nv = Science("图","line",[],[],[],"",$p)',
    false, library.components).kind).toBe("invalid");
});

it("canonicalizes workspace paths strictly, enforces byte caps, and round-trips provenance snapshots", async () => {
  expect(resolveSciencePath("generated/sub/exp.csv", "data")?.path).toBe("/home/agent/.openclaude/generated/sub/exp.csv");
  expect(resolveSciencePath("/home/agent/.openclaude/uploads/sample (1).tsv", "data")?.relative).toBe("uploads/sample (1).tsv");
  expect(resolveSciencePath("generated/run.py", "script")?.basename).toBe("run.py");
  expect(resolveSciencePath("uploads/analysis.ipynb", "script")?.path).toBe("/home/agent/.openclaude/uploads/analysis.ipynb");
  for (const bad of [
    "https://example.invalid/a.csv", "http://localhost/a.csv", "//other.org/a.csv", "/api/raw/a.csv",
    "/etc/passwd", "generated/../x.csv", "generated/%2e%2e/x.csv", "generated/a..b.csv",
    "generated/.hidden.csv", "generated/a.csv?k=1", "generated/a.exe", "generated/run.py",
  ]) expect(resolveSciencePath(bad, "data")).toBeNull();
  for (const badScript of ["generated/a.csv", "https://example.invalid/a.py", "uploads/../a.py", "generated/a.exe"]) {
    expect(resolveSciencePath(badScript, "script")).toBeNull();
  }

  const csvBytes = new TextEncoder().encode("t,y\n0,1\n1,2.5\n");
  const digest = await sha256Hex(csvBytes);
  expect(digest).toMatch(/^[0-9a-f]{64}$/);
  const dataAsset = resolveSciencePath("generated/fit.csv", "data")!;
  const scriptAsset = resolveSciencePath("generated/fit.py", "script")!;
  const session = fromRemoteBytes(csvBytes, { title: "实算拟合", mode: "line", source: "批次 1" }, dataAsset, scriptAsset, digest);
  const exported = snapshot(session);
  const restored = restore(exported);
  expect(restored).toEqual(session);
  expect(restored.provenance).toEqual({
    dataPath: "/home/agent/.openclaude/generated/fit.csv",
    scriptPath: "/home/agent/.openclaude/generated/fit.py",
    dataSha256: digest,
  });

  const parsed = JSON.parse(exported);
  for (const badProv of [
    { provenance: { dataPath: "https://evil.invalid/x.csv" } },
    { provenance: { scriptPath: "generated/../x.py" } },
    { provenance: { dataSha256: "not-hex" } },
    { provenance: { extra: "nope" } },
  ]) expect(() => restore(JSON.stringify({ ...parsed, ...badProv }))).toThrow();

  const tooBigHeader = new Response("a,b\n1,2\n", { headers: { "content-length": String(fileLimit + 1) } });
  await expect(readResponseBytes(tooBigHeader, fileLimit)).rejects.toThrow(/1 MiB/);
  const tooBigStream = new Response(new Uint8Array(fileLimit + 5));
  await expect(readResponseBytes(tooBigStream, fileLimit)).rejects.toThrow(/1 MiB/);
});
