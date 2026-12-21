import type { Camera, Mark } from "./paintFrame";

// The no-WebGL view uses the same world and camera as the GPU view. Boxes
// become wireframes and primitive order is approximate (no depth buffer).
export function paintProjection(ctx: CanvasRenderingContext2D, marks: Mark[], view: Camera) {
  const yaw = view.yaw * Math.PI / 180, pitch = view.pitch * Math.PI / 180;
  const c = Math.cos(yaw), s = Math.sin(yaw), u = Math.cos(pitch), v = Math.sin(pitch);
  const scale = 32 * view.zoom;
  function project(x: number, y: number, z: number) {
    const near = x * s + z * c;
    return [320 + scale * (x * c - z * s), 200 - scale * (y * u - near * v), near * u + y * v];
  }
  function segment([a, b]: number[], [x, y]: number[]) {
    ctx.moveTo(a, b);
    ctx.lineTo(x, y);
  }
  ctx.clearRect(0, 0, 640, 400);
  if (marks[0].kind === "bg") {
    ctx.fillStyle = marks[0].color;
    ctx.fillRect(0, 0, 640, 400);
  }
  const sorted = marks.filter(m => m.kind !== "bg").map(m => ({ m, center: project(m.p[0], m.p[1], m.p[2]) }));
  for (const { m, center } of sorted.sort((a, b) => a.center[2] - b.center[2])) {
    const [x, y, z, w, h, d] = m.p;
    ctx.strokeStyle = ctx.fillStyle = m.color;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    if (m.kind === "ball") {
      ctx.arc(center[0], center[1], w * scale, 0, 2 * Math.PI);
      ctx.fill();
      continue;
    }
    if (m.kind === "line") segment(center, project(w, h, d));
    if (m.kind === "ring") {
      const angle = m.option * Math.PI / 180;
      for (let i = 0; i <= 80; i++) {
        const a = i * Math.PI / 40;
        const dz = w * Math.sin(a);
        const [p, q] = project(x + w * Math.cos(a), y - dz * Math.sin(angle), z + dz * Math.cos(angle));
        ctx.lineTo(p, q);
      }
    }
    if (m.kind === "box") {
      const corners = Array.from({ length: 8 }, (_, i) => project(
        x + (i & 1 ? w : -w) / 2, y + (i & 2 ? h : -h) / 2, z + (i & 4 ? d : -d) / 2,
      ));
      corners.forEach((point, i) => {
        for (const bit of [1, 2, 4]) if (i & bit) segment(point, corners[i ^ bit]);
      });
    }
    ctx.stroke();
  }
}
