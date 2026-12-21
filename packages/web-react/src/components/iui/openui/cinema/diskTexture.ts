import type { DiskJob } from "./diskColor";

type Texture = { key: string; field: HTMLCanvasElement; halo: HTMLCanvasElement };
function upload(key: string, res: number, buffer: ArrayBuffer): Texture {
  const field = document.createElement("canvas"), halo = document.createElement("canvas");
  const w = field.width = res * 10, h = field.height = res * 6;
  halo.width = w / 5;
  halo.height = Math.ceil(h / 5);
  const f = field.getContext("2d"), g = halo.getContext("2d");
  if (!f || !g || buffer.byteLength !== w * h * 4) throw new Error("No texture");
  f.putImageData(new ImageData(new Uint8ClampedArray(buffer), w, h), 0, 0);
  g.filter = "blur(" + Math.max(2, res * 0.026) + "px)";
  g.drawImage(field, 0, 0, halo.width, halo.height);
  return { key, field, halo };
}

// Peak memory is bounded across an entire transcript. Only visible, settled
// views ask for a bake; each owner queues at most one replaceable snapshot.
const pending = new Set<() => void>();
let active = 0;
function drain() {
  while (active < 2 && pending.size > 0) {
    const next = pending.values().next().value!;
    pending.delete(next);
    next();
  }
}

export function textureCache(invalidate: () => void) {
  let texture: Texture | undefined;
  let desired: { key: string; params: DiskJob } | undefined;
  let owner: Worker | undefined;
  let timer = 0;
  let disposed = false, failed = false;
  function release() {
    if (!owner) return;
    window.clearTimeout(timer);
    owner.terminate();
    owner = undefined;
    active--;
  }
  function drop() {
    if (texture) {
      texture.field.width = texture.halo.width = 0;
      texture = undefined;
    }
  }
  function enqueue() {
    if (disposed || failed || owner || !desired || texture?.key === desired.key) {
      pending.delete(start);
    } else pending.add(start);
    drain();
  }
  function start() {
    if (!desired) return;
    const { key, params } = desired;
    let worker: Worker;
    try {
      worker = new Worker(new URL("./disk.worker.ts", import.meta.url), { type: "module" });
    } catch {
      failed = true;
      return;
    }
    owner = worker;
    active++;
    function finish(data?: ArrayBuffer) {
      if (owner !== worker || disposed) return;
      release();
      if (!(data instanceof ArrayBuffer)) failed = true;
      if (!failed && desired?.key === key && data) {
        try {
          drop();
          texture = upload(key, params.res, data);
        } catch { failed = true; }
      }
      enqueue();
      if (texture?.key === key && desired?.key === key) invalidate();
    }
    worker.onmessage = e => finish(e.data);
    worker.onmessageerror = () => finish();
    worker.onerror = e => { e.preventDefault(); finish(); };
    timer = window.setTimeout(() => finish(), 12000);
    try { worker.postMessage(params); } catch { finish(); }
  }
  return {
    request(params?: DiskJob) {
      const key = params && [params.res, params.incline, params.lens, params.palette].join("/");
      desired = params && key ? { params, key } : undefined;
      enqueue();
      return key && texture?.key === key ? texture : undefined;
    },
    dispose() {
      disposed = true;
      pending.delete(start);
      desired = undefined;
      release();
      drop();
      drain();
    },
  };
}
