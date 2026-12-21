import { expect, it } from "vitest";
import { parseFilm } from "./layers";
import { localProgram } from "../program";
import { library } from "../library";

const sky = ["sky", 13, 960], disk = ["disk", 480, 270, 124], pulse = ["pulse", 480, 270, 124];
const beam = ["beam", 0, 0, 960, 540, "#EEcc77", 3];
const warp = ["warp", 0, 0, 600, 720, "#5588ff"];

it("validates each layer before painting, including the guest-only limits", () => {
  expect(parseFilm([sky, disk, pulse, warp, beam])).toMatchObject({ disk: true, pulse: true });
  expect(parseFilm([["bg", "#000000"], beam, pulse, warp], true)).not.toBeNull();
  for (const layer of [sky, disk]) expect(parseFilm([layer], true)).toBeNull();
  for (const bad of [
    null, [], [sky, sky], [beam, sky], [disk, disk], [pulse, pulse], [beam, ["bg", "#ffffff"]],
    [beam, ["image", 23, "url"]], [["glow", 40, 45, 12, "red", 0.5]],
    [["sky", 42, 1.2]], [["disk", 0, 0, NaN]], [["pulse", 1, Infinity, 12]],
    [["beam", 0, 0, 961, 540, "#eecc77", 1]], [["bg", "#000000\n"]], [[...beam, 1]],
  ]) expect(parseFilm(bad)).toBeNull();
});

it("budgets expensive combinations, not just single arguments", () => {
  expect(parseFilm(Array(24).fill(beam))).not.toBeNull();
  expect(parseFilm(Array(25).fill(beam))).toBeNull();
  expect(parseFilm(Array(96).fill(beam), true)).not.toBeNull();
  expect(parseFilm(Array(97).fill(beam), true)).toBeNull();
  expect(parseFilm([warp, warp])).not.toBeNull();
  expect(parseFilm([warp, warp, warp])).toBeNull();
  expect(parseFilm(Array(5).fill(["embers", 2, 3, 40, 1, "#fefefe"]))).toBeNull();
  expect(parseFilm(Array(3).fill(["glow", 15, 70, 540, "#aa5555", 1]), true)).toBeNull();
  expect(parseFilm(Array(25).fill(["glow", 0, 0, 4, "#ffffff", 1]), true)).toBeNull();
});

const view = 'v = Cinema("光影",[["disk",480,270,$r]],"ember","示意")';
const compile = (items: string, row = view) => localProgram(
  'root = Col([' + items + '])\n$r = 124\n' + row, false, library.components).kind;

it("accepts reactive coordinates but no nested surfaces, repeat mounts, or competing clocks", () => {
  expect(compile('v, Slider($r,"半径",100,150)')).toBe("ready");
  for (const items of ["v,v", "v,Card([v])", 'v,Timeline($r,"进度",0,180)',
    'v,MediaCanvas("图",["x"])', 'v,VisualSheet("字","<p>T</p>","")',
    'v,Lab("画","canvas","()=>[]",[])']) expect(compile(items)).toBe("invalid");
  for (const row of [view.replace('"ember"', '"gold"'), view.replace('"光影"', '""'),
    view.replace('$r', 'Title("图层")'), view.replace('"ember"', '$r'), view.replace('"示意"', '"示意",0')]) {
    expect(compile("v", row)).toBe("invalid");
  }
  for (const mode of ["canvas", "three", "cinema", "shader"]) {
    expect(compile("v", 'v = Lab("画","' + mode + '","()=>[]",[])')).toBe(mode === "shader" ? "invalid" : "ready");
  }
});
