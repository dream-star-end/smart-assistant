import type { FieldScene, Vert, XYZ } from "./fieldData";
import type { GPUSettings } from "./settings";
import { grid, ink, muted, palette, paper } from "../types";
import { geometry, models } from "./settings";
import { shade } from "./fieldData";

export const viewWidth = 730, viewHeight = 500;
export const width = 960, height = 594;
type Point = { x: number; y: number; depth: number };

export function transform(s: GPUSettings) {
  const ax = s.yaw * Math.PI / 180, ay = s.pitch * Math.PI / 180;
  const a = Math.cos(ax), b = Math.sin(ax), c = Math.cos(ay), d = Math.sin(ay);
  const scale = 148 * s.zoom;
  // Right, up and depth in the same orthographic camera on CPU and GPU.
  const matrix = [a, -b, 0, d*b, d*a, c, -c*b, -c*a, d];
  const project = ([x,y,z]: XYZ): Point => ({
    x: viewWidth / 2 + scale * (x*a - y*b),
    y: viewHeight / 2 - scale * ((x*b + y*a)*d + z*c),
    depth: -(x*b + y*a)*c + z*d,
  });
  return { scale, matrix, project };
}
type Project = ReturnType<typeof transform>["project"];
type Ctx = CanvasRenderingContext2D;
function line(c: Ctx, a: Point, b: Point, tint: string, size = 1.25) {
  c.beginPath(); c.moveTo(a.x,a.y); c.lineTo(b.x,b.y); c.strokeStyle = tint; c.lineWidth = size; c.stroke();
}
function dot(c: Ctx, pt: Point, size: number, fill: string) {
  c.beginPath(); c.arc(pt.x,pt.y,size,0,2*Math.PI); c.fillStyle = fill; c.fill();
}

function drawCPU(c: Ctx, scene: FieldScene, project: Project) {
  const { faces, dots, lines } = scene;
  const triangles = [];
  for (let i = 0; i < faces.length; i += 3) {
    const a = project(faces[i].p), b = project(faces[i + 1].p), d = project(faces[i + 2].p);
    triangles.push({ a,b,d, depth: a.depth + b.depth + d.depth, color: faces[i].tint });
  }
  triangles.sort((a,b) => a.depth-b.depth);
  for (const { a,b,d,color } of triangles) {
    c.beginPath(); c.moveTo(a.x,a.y); c.lineTo(b.x,b.y); c.lineTo(d.x,d.y); c.closePath();
    c.fillStyle = c.strokeStyle = color; c.lineWidth = 0.55; c.fill(); c.stroke();
  }
  for (let i = 0; i < lines.length; i+=2) line(c, project(lines[i].p),project(lines[i+1].p),lines[i].tint,2);
  for (const v of dots) dot(c, project(v.p), 3, v.tint);
}

function annotation(c: Ctx, scene: FieldScene, project: Project) {
  const {rim,kind,lines} = scene;
  // The sampled row is highlighted through the surface, not part of its value palette.
  if (kind === "surface") for (let i = 1; i < rim.length; i++) {
    const p = project(rim[i-1].p), q = project(rim[i].p);
    line(c,p,q,paper,4); line(c,p,q,palette[1],2.2);
  }
  const highlight = (v: Vert) => {
    const pt = project(v.p);
    dot(c,pt,4,paper); dot(c,pt,2.7,palette[1]);
  };
  if (kind === "surface" && rim.length>1) {
    highlight(rim[0]); highlight(rim[rim.length-1]);
  } else for (const p of rim) highlight(p);
  if (kind === "vector") for (let i=0; i<lines.length; i+=2) {
    const a = project(lines[i].p), b = project(lines[i+1].p);
    const len = Math.hypot(b.y-a.y,b.x-a.x);
    if (len < 1) continue;
    const angle = Math.atan2(b.y-a.y,b.x-a.x);
    for (const delta of [-0.55,0.55]) {
      const l = Math.min(9,len * 0.4);
      line(c,b,{x:b.x-l*Math.cos(angle+delta), y:b.y-l*Math.sin(angle+delta),depth:b.depth},lines[i].tint,2);
    }
  }
}

export function fmt(v: number) { return String(Number(v.toPrecision(5))); }

function legend(c: Ctx, scene: FieldScene, settings: GPUSettings) {
  const { range,cut,kind,slice,limits } = scene;
  const label = (s: string, x: number, y: number, size = 18, fill = muted, box = 185) => {
    c.font = size + "px Arial, sans-serif"; c.fillStyle = fill; c.fillText(s,x,y,box);
  };
  const title = settings.model === "input" ? "数据 · " + geometry[kind] : "模型 · " + models[settings.model];
  label(title,24,34,22,ink,430);
  const {yaw,pitch,zoom} = settings;
  label(yaw + "° / " + pitch + "°    " + zoom + "×",520,34,18,muted,196);
  c.fillStyle = grid; c.fillRect(viewWidth,54,1,480);
  const axes = ["X","Y","Z"];
  for (let i=0;i<3;i++) {
    const unit = slice.columns[i] ?? "0";
    label(unit.toUpperCase() === axes[i] ? axes[i] : axes[i] + "   " + unit,750,80+76*i,18,palette[i]);
    label(limits[i].map(fmt).join(" … "),750,107+76*i,18,ink);
  }
  label(kind === "vector" ? "色阶 · 模长" : slice.columns.length === 2 ? "色阶 · 行号 (0 起)" : "色阶 · Z",750,316,18,ink);
  for (let i=0;i<184;i++) {
    c.fillStyle = shade(settings.scale,i/183); c.fillRect(750+i,333,1,14);
  }
  label(range.map(fmt).join(" … "),750,377);
  label("截面 · Y = " + fmt(cut),750,438,18,palette[1]);
  label(slice.rows.length + " 个采样点",750,467,18,ink);
  label(settings.clip ? "仅保留 Y 较小侧" : "显示完整数据",750,507);
  c.fillStyle = grid; c.fillRect(20,548,920,1);
  label(scene.independent ? "正交投影 · 分轴归一化" : "正交投影 · 三轴等比例",24,578,18,muted,340);
  const at = settings.model === "wave" ? "交角 " + settings.angle + "°   相位 " + settings.cycle + "°" :
    settings.model === "dipole" ? "测量高度 " + settings.height + " m" : "仅展示采样值";
  label(at,568,578,18,ink,367);
}

export function paint(c: Ctx, scene: FieldScene, settings: GPUSettings, gpu?: HTMLCanvasElement) {
  const { project } = transform(settings);
  c.save();
  try {
    c.setTransform(c.canvas.width / width,0,0,c.canvas.height / height,0,0);
    c.fillStyle = paper; c.fillRect(0,0,width,height);
    c.save();
    c.translate(0,46);
    c.beginPath(); c.rect(0,0,viewWidth,viewHeight); c.clip();
    const [sx,sy,sz] = scene.factors.map(n=>n/2);
    if (sx && sy) for(let i=-4;i<=4;i++) {
      line(c,project([i*sx/4,-sy,-sz]),project([i*sx/4,sy,-sz]),grid,0.9);
      line(c,project([-sx,i*sy/4,-sz]),project([sx,i*sy/4,-sz]),grid,0.9);
    }
    const origin = project([-sx,-sy,-sz]);
    for (let i = 0; i<3; i++) {
      const end = project([i===0?sx:-sx, i===1?sy:-sy, i===2?sz:-sz]);
      if (Math.hypot(end.x-origin.x,end.y-origin.y)<10) continue;
      line(c,origin,end,palette[i],1.7);
      c.font = "bold 18px Arial, sans-serif"; c.fillStyle = palette[i];
      c.fillText("XYZ"[i],end.x+4,end.y+4);
    }
    if (gpu) c.drawImage(gpu,0,0,viewWidth,viewHeight);
    else {
      c.globalAlpha = settings.opacity;
      drawCPU(c,scene,project);
      c.globalAlpha = 1;
    }
    annotation(c,scene,project);
    c.restore();
    legend(c,scene,settings);
  } finally { c.restore(); }
}
