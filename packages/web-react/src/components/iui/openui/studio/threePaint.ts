import type { Mark, Painter } from "./paintFrame";

type Three = typeof import("three");
type Object3 = import("three").Object3D;
type Slot = {
  kind: Mark["kind"];
  object: Object3;
  update: (mark: Mark) => void;
  dispose: () => void;
};

// No textures, post-processing, shadow maps or guest-supplied shaders.
// Share unit meshes between shapes; only transforms and colors vary per frame.
export function makeThree(T: Three, canvas: HTMLCanvasElement, gl: WebGL2RenderingContext): Painter {
  const renderer = new T.WebGLRenderer({ canvas, context: gl, alpha: true, antialias: true });
  renderer.setSize(640, 400, false);
  const scene = new T.Scene();
  const camera = new T.OrthographicCamera(-10, 10, 6.25, -6.25, 0.1, 60);
  const light = new T.DirectionalLight(0xffffff, 2.2);
  light.position.set(-4, 6, 5);
  scene.add(new T.AmbientLight(0xffffff, 1.65), light);
  const box = new T.BoxGeometry();
  const ball = new T.SphereGeometry(1, 24, 16);
  const circle = new T.BufferGeometry().setFromPoints(Array.from({ length: 96 }, (_, i) => {
    const a = i * Math.PI / 48;
    return new T.Vector3(Math.cos(a), 0, Math.sin(a));
  }));

  function slot(kind: Mark["kind"]): Slot {
    if (kind === "line" || kind === "ring") {
      const material = new T.LineBasicMaterial();
      const line = kind === "line" ? new T.BufferGeometry() : null;
      line?.setAttribute("position", new T.BufferAttribute(new Float32Array(6), 3));
      const object = line ? new T.Line(line, material) : new T.LineLoop(circle, material);
      object.frustumCulled = false;
      return {
        kind, object,
        update({ color, p, option }) {
          material.color.set(color);
          if (line) {
            const attr = line.getAttribute("position");
            attr.setXYZ(0, p[0], p[1], p[2]);
            attr.setXYZ(1, p[3], p[4], p[5]);
            attr.needsUpdate = true;
          } else {
            object.position.set(p[0], p[1], p[2]);
            object.scale.setScalar(p[3]);
            object.rotation.x = option * Math.PI / 180;
          }
        },
        dispose() { material.dispose(); line?.dispose(); },
      };
    }
    const material = new T.MeshStandardMaterial({ roughness: 0.65, metalness: 0.04 });
    const object = new T.Mesh(kind === "ball" ? ball : box, material);
    return {
      kind, object,
      update({ color, p }) {
        material.color.set(color);
        object.position.set(p[0], p[1], p[2]);
        if (kind === "ball") object.scale.setScalar(p[3]);
        else object.scale.set(p[3], p[4], p[5]);
      },
      dispose: () => material.dispose(),
    };
  }

  const slots: Slot[] = [];
  function remove(s: Slot) {
    scene.remove(s.object);
    s.dispose();
  }
  const background = new T.Color();
  return {
    draw(marks, view) {
      const a = view.yaw * Math.PI / 180, b = view.pitch * Math.PI / 180;
      camera.position.set(20 * Math.sin(a) * Math.cos(b), 20 * Math.sin(b), 20 * Math.cos(a) * Math.cos(b));
      camera.lookAt(0, 0, 0);
      camera.zoom = view.zoom;
      camera.updateProjectionMatrix();
      scene.background = marks[0].kind === "bg" ? background.set(marks[0].color) : null;
      let count = 0;
      for (const mark of marks) {
        if (mark.kind === "bg") continue;
        if (slots[count]?.kind !== mark.kind) {
          if (slots[count]) remove(slots[count]);
          slots[count] = slot(mark.kind);
          scene.add(slots[count].object);
        }
        slots[count++].update(mark);
      }
      while (slots.length > count) remove(slots.pop()!);
      renderer.render(scene, camera);
    },
    dispose() {
      for (const s of slots.splice(0)) remove(s);
      ball.dispose();
      box.dispose();
      circle.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}
