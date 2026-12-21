import type { Job, Reply } from "./protocol";

let slots = 0;
type Failure = (message: string) => void;

// One active operation per owner. The main thread receives only the overview,
// one scalar reading, a Blob, or an explicitly selected exact science segment.
export function openTrace(deliver: (reply: Reply) => void, fail: Failure) {
  if (slots >= 2) throw new Error("已有两个大表，请先释放其中一个再试");
  let worker: Worker;
  try {
    worker = new Worker(new URL("./trace.worker.ts", import.meta.url), { type: "module" });
  } catch { throw new Error("此浏览器无法启动大表计算"); }
  slots++;
  let timer = 0, closed = false, occupied = false;
  let cursor: number | null = null;
  let inspecting = false;
  function dispose() {
    if (closed) return;
    closed = true;
    slots--;
    window.clearTimeout(timer);
    worker.terminate();
  }
  function abort() {
    if (closed) return;
    dispose();
    fail("大表计算无法继续，已释放资源。请重新选择文件");
  }
  function watch() {
    window.clearTimeout(timer);
    timer = window.setTimeout(abort, 45000);
  }
  function post(cmd: Job) {
    try { worker.postMessage(cmd); }
    catch { abort(); }
  }
  function flush() {
    if (closed || occupied || inspecting || cursor === null) return;
    const index = cursor;
    cursor = null;
    inspecting = true;
    watch();
    post({ kind: "inspect", index });
  }
  worker.onerror = e => { e.preventDefault(); abort(); };
  worker.onmessageerror = abort;
  worker.onmessage = ({ data }: MessageEvent<Reply>) => {
    if (closed) return;
    if (data.kind === "sample") {
      inspecting = false;
      if (!occupied) {
        window.clearTimeout(timer);
        if (cursor === null) deliver(data);
        flush();
      }
      return;
    }
    if (data.kind === "progress") watch();
    else {
      window.clearTimeout(timer);
      occupied = inspecting = false;
    }
    deliver(data);
  };
  return {
    dispose,
    send(job: Job) {
      if (closed || occupied) return;
      if (job.kind === "inspect") {
        cursor = job.index;
        flush();
        return;
      }
      occupied = true;
      cursor = null;
      watch();
      post(job);
    },
  };
}
