import { describe, expect, it } from "vitest";
import { library } from "../../library";
import { localProgram } from "../../program";
import { initial } from "../experiment";
import { boardMode } from "../schema";
import { closest } from "./chart";
import { calculate, compose, mainPanel, otherPanels, printed, raw } from "./process";
import { dataFor, decode, encode, initialize, remember, segment } from "./state";

const board = 'ScienceBoard("测量","linked",[[0,1],[1,2]])';
const compile = (s: string) => localProgram('root = Col([' + s + '])', false, library.components).kind;

describe("ScienceBoard contract", () => {
  it("allows explicit local panels but no competing clock, media, script or computed path", () => {
    expect(compile(board)).toBe("ready");
    expect(compile('ScienceBoard("双频","signal",[],[],[],"计算","generated/tone.csv")')).toBe("ready");
    expect(compile('ScienceBoard("时延","vlbi",[],[],[2000,65])')).toBe("ready");
    expect(compile('ScienceBoard("点云","field")')).toBe("ready");
    for (const k of ["stft","filter","exponential","cloud","waves","dipole"] as const) {
      const mode = boardMode(k, false)!;
      const s = initialize(initial({ mode, title:"实验", board:k }), k);
      if (s.tab === "analysis") expect(calculate(s,dataFor(s.session)).data.rows.length).toBeGreaterThan(2);
      else expect(s.gpu.model !== "input" || s.gpu.shape === "points").toBe(true);
    }
    expect(compile('ScienceBoard("波","waves",[[1,2]])')).toBe("invalid");
    for (const expression of [
      'ScienceBoard("测量","linked",fetch("abc"))', 'ScienceBoard("测量","unknown")', board + "," + board,
      board + ',Science("图","wave")', board + ',MediaCanvas("图",["x"])',
      board + ',Cinema("天",[["sky",2,20]])', board + ',Lab("lab","canvas","()=>[]",[])',
      'ScienceBoard("测量","fit",[[1,2]],[],[],"x","generated/a.csv")',
      'ScienceBoard("测量","signal",[],[],[],"x","generated/"+"foo.csv")',
    ]) expect(compile(expression)).toBe("invalid");
    expect(compile('Science("图","large")')).toBe("invalid");
    expect(boardMode("signal", false)).toBe("spectrum");
    expect(boardMode("signal", true)).toBe("line");
  });

  it("allows the exact private receipt and rejects a hidden payload or a computed identifier", () => {
    const id = "a1cfdad2-7c05-4ac3-b9ad-413f09d67d5e";
    const receipt = 'ScienceBoard("计算结果","linked",[],[],[],"","","","","' + id + '")';
    expect(compile(receipt)).toBe("ready");
    for (const bad of [
      receipt.replace("ScienceBoard","Science"), receipt.replace(id,"abc"),
      receipt.replace("linked","waves"), receipt.replace("[]","[[1,2]]"),
      receipt.replace('""','"generated/test.csv"'), receipt.replace(id, 'ab"+"cd'),
    ]) expect(compile(bad)).toBe("invalid");
  });

  it("maps angular and temporal measurements to the right sample and units", () => {
    const v = initialize(initial({ title:"A", mode:"vlbi" }), "vlbi");
    expect(dataFor(v.session).rows[v.cursor][0]).toBe(60);
    const input = { columns:["t (ms)", "signal"], rows:Array.from({ length:128 }, (_, i) =>
      [i * 1000 / 128, 2 * Math.cos(2 * Math.PI * i / 16)]) };
    const s = segment(input,"解析样本");
    expect(s.unit).toBe("ms");
    const result = calculate({ ...s, method:"fft", first:16,last:79 }, input);
    expect(result.data.rows[4][0]).toBe(8);
    expect(result.data.rows[4][1]).toBeCloseTo(2,10);
    expect(input.rows[1][0]).toBe(1000/128);
  });

  it("uses only the selected rows for regression and composes actual vector panels", () => {
    const input = { columns:["x","y"], rows:[[0,100],[1,5],[2,7],[3,9],[4,11],[5,100]] };
    const s = { ...segment(input,"示例"), method:"linear" as const, first:1,last:4,cursor:2 };
    const all = mainPanel(s,raw(s,input),false);
    const result = calculate(s,input);
    const linked = otherPanels(s,input,result);
    expect(closest(all.xs,all.xs[2]+0.1)).toBe(2);
    expect(linked.map(p => p.data.rows.length)).toEqual([4,4,4]);
    expect(linked[1].data.rows[1][2]).toBeCloseTo(7);
    expect(result.band?.rows).toHaveLength(4);
    expect(compose([all,...linked]).some(m => m.kind === "text" && m.text.includes("残差"))).toBe(true);
  });

  it("tracks repeated coordinates by sample and removes only the cursor from printed figures", () => {
    const input = { columns:["x","y"], rows:[[2,6],[1,2],[0,1],[1,4]] };
    const s = { ...segment(input,"往返测量"), method:"linear" as const, cursor:3 };
    const linked = (cursor:number) => otherPanels({ ...s,cursor },input,calculate(s,input));
    const [window,fit,residual] = linked(3);
    const earlier = linked(1);
    for (const [i,panel] of [window,fit,residual].entries()) {
      const rings = (p:typeof panel) => p.marks.filter(m => m.kind === "circle" && m.cursorOnly);
      expect(rings(panel).length).toBeGreaterThan(0);
      expect(rings(panel)).not.toEqual(rings(earlier[i]));
      expect(printed(panel)).toEqual(printed(earlier[i]));
    }
    expect(compose([window,fit,residual]).some(m => m.cursorOnly)).toBe(false);
  });

  it("preserves input, selected rows, style, camera and history but not playback or cached outputs", () => {
    const seed = initialize(initial({ title:"T", mode:"spectrum" }),"signal");
    const previous = { ...seed, zoom:true, first:12, last:119, style:{ ...seed.style, title:"带窗", dash:true } };
    const saved = remember({ now:previous, versions:[] });
    const next = { ...seed, tab:"field" as const, gpu:{ ...seed.gpu, clip:true, yaw:73, model:"dipole" as const } };
    const book = { ...saved, now:next };
    const text = encode(book);
    expect(text).not.toContain("marks");
    expect(text).not.toContain("playing");
    expect(decode(text)).toEqual(book);
    const o = JSON.parse(text);
    for (const bad of [{...o,version:9},{...o,versions:Array(7).fill(o.now)},
      ...[{script:"alert(1)"},{series:6},{last:100000},{gpu:{ ...o.now.gpu, playing:true }},
        {options:{ ...o.now.options,window:"js" }},{style:{ ...o.now.style,url:"net" }}]
        .map(patch => ({ ...o, now:{ ...o.now,...patch } }))]) {
      expect(() => decode(JSON.stringify(bad))).toThrow();
    }
    expect(() => remember({now:seed, versions:Array(6).fill(seed)})).toThrow();
    expect(() => encode({now:{...seed, tab:"large"}, versions:[]})).toThrow();
  });
});
