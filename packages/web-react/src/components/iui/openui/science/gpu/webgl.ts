import type { FieldScene, Vert } from "./fieldData";
import type { GPUSettings } from "./settings";
import { transform, viewHeight, viewWidth } from "./projection";

type Three = typeof import("three");
const CAPACITY = 39 * 39 * 6; // 40 × 40 mesh, two triangle faces per cell.
const machines = 2;
let active = 0;

// Only this renderer imports Three, and only when on screen. Fixed-size
// vertex stores are reused for data changes, animation frames and rotations.
export function acquire(redraw: () => void = () => {}) {
  if (active >= machines) return;
  active++;
  let disposed = false, failed = false;
  const canvas = document.createElement("canvas");
  const lose = (event: Event) => {
    if (disposed) return;
    event.preventDefault(); failed = true; redraw();
  };
  canvas.addEventListener("webglcontextlost", lose);
  let painter: ReturnType<typeof start> | undefined;
  let gl: WebGL2RenderingContext | null = null;
  function dispose() {
    if (disposed) return;
    disposed = true;
    active--;
    canvas.removeEventListener("webglcontextlost",lose);
    try { painter?.dispose(); } catch { /* context was already lost */ }
    try { gl?.getExtension("WEBGL_lose_context")?.loseContext(); } catch { /* unavailable */ }
    canvas.width = canvas.height = 0;
  }
  return {
    async load() {
      try {
        gl = canvas.getContext("webgl2", { alpha:true, antialias:true });
        if (!gl) { dispose(); return false; }
        const three = await import("three");
        if (disposed || failed || gl.isContextLost()) { dispose(); return false; }
        painter = start(three,canvas,gl);
        return true;
      } catch { dispose(); return false; }
    },
    draw(scene: FieldScene, s: GPUSettings) {
      if (failed || disposed) return;
      if (!painter) return;
      try {
        painter.draw(scene,s);
        if (gl?.isContextLost()) throw new Error("GPU unavailable");
        return canvas;
      } catch { dispose(); return; }
    },
    dispose,
    failed: () => failed || disposed,
  };
}

function start(T: Three, canvas: HTMLCanvasElement, gl: WebGL2RenderingContext) {
  const renderer = new T.WebGLRenderer({ canvas, context: gl, antialias:true, alpha:true });
  renderer.setSize(viewWidth*1.5, viewHeight*1.5, false);
  renderer.setClearColor(0,0);
  const scene = new T.Scene();
  const camera = new T.OrthographicCamera(-1,1,1,-1,0.01,20);
  camera.position.z = 5;
  const group = new T.Group();
  group.matrixAutoUpdate = false;
  scene.add(group);

  function pool(kind: "dots" | "faces" | "lines", count: number) {
    const shape = new T.BufferGeometry();
    const positions = new T.BufferAttribute(new Float32Array(3*count),3).setUsage(T.DynamicDrawUsage);
    const colors = new T.BufferAttribute(new Float32Array(3*count),3).setUsage(T.DynamicDrawUsage);
    shape.setAttribute("position",positions);
    shape.setAttribute("color",colors);
    const common = { vertexColors:true, transparent:true };
    const object = kind === "dots" ? new T.Points(shape,new T.PointsMaterial({ ...common, size:8, sizeAttenuation:false })) :
      kind === "lines" ? new T.LineSegments(shape,new T.LineBasicMaterial(common)) :
      new T.Mesh(shape,new T.MeshBasicMaterial({ ...common, side:T.DoubleSide }));
    object.frustumCulled = false;
    group.add(object);
    const color = new T.Color();
    let previous: Vert[] | null = null;
    return {
      update(points: Vert[], opacity: number) {
        if (points.length>count) throw new Error("三维图元超限");
        object.visible = points.length>0;
        object.material.opacity = opacity;
        if (previous === points) return;
        previous = points;
        shape.setDrawRange(0,points.length);
        for (let i=0;i<points.length;i++) {
          positions.setXYZ(i,...points[i].p);
          color.set(points[i].tint);
          colors.setXYZ(i,color.r,color.g,color.b);
        }
        positions.needsUpdate = colors.needsUpdate = true;
      },
      dispose() {
        object.material.dispose();
        shape.dispose();
      },
    };
  }
  const dots = pool("dots",4096), lines = pool("lines",8192), faces = pool("faces",CAPACITY);
  return {
    draw(field: FieldScene, settings: GPUSettings) {
      const { scale, matrix:m } = transform(settings);
      const x = viewWidth / (2*scale), y = viewHeight / (2*scale);
      camera.left = -x; camera.right = x;
      camera.bottom = -y; camera.top = y;
      camera.updateProjectionMatrix();
      group.matrix.set(m[0],m[1],m[2],0,m[3],m[4],m[5],0,m[6],m[7],m[8],0,0,0,0,1);
      group.matrixWorldNeedsUpdate = true;
      dots.update(field.dots,settings.opacity);
      lines.update(field.lines,settings.opacity);
      faces.update(field.faces,settings.opacity);
      renderer.render(scene,camera);
    },
    dispose() {
      dots.dispose(); lines.dispose(); faces.dispose();
      renderer.dispose();
    },
  };
}
