import { safeProgram, safeTick, type Tick } from "./labProtocol";

let active = 0;
export type Reason = "unsupported" | "busy" | "timeout" | "invalid" | "idle";
const maxActive = 2;

// One in flight, one replaceable pending tick. A worker that stops responding
// (even during a native VM operation) is killed outside the guest and not retried.
export function openLab(script: string, paint: (frame: unknown) => void, fail: (reason: Reason) => void) {
  if (!safeProgram(script)) { fail("invalid"); return; }
  if (active >= maxActive) { fail("busy"); return; }
  let worker: Worker;
  try { worker = new Worker(new URL("./lab.worker.ts", import.meta.url), { type: "module" }); }
  catch { fail("unsupported"); return; }
  active++;
  let closed = false, occupied = false, cold = true;
  let pending: Tick | undefined;
  let watchdog = 0, schedule = 0, idle = 0, last = -Infinity;
  function stop(reason?: Reason) {
    if (closed) return;
    closed = true;
    window.clearTimeout(watchdog);
    window.clearTimeout(schedule);
    window.clearTimeout(idle);
    worker.terminate();
    active--;
    if (reason) fail(reason);
  }
  function flush() {
    if (closed || occupied || !pending || schedule) return;
    const wait = last + 33 - performance.now();
    if (wait > 0) {
      schedule = window.setTimeout(() => { schedule = 0; flush(); }, Math.ceil(wait));
      return;
    }
    last = performance.now();
    occupied = true;
    watchdog = window.setTimeout(() => stop("timeout"), cold ? 12000 : 850);
    window.clearTimeout(idle);
    idle = window.setTimeout(() => stop("idle"), 90000);
    try { worker.postMessage({ ...pending, script }); }
    catch { stop("unsupported"); }
    pending = undefined;
  }
  worker.onerror = () => stop("unsupported");
  worker.onmessageerror = () => stop("invalid");
  worker.onmessage = ({ data }) => {
    if (closed || !occupied) return;
    window.clearTimeout(watchdog);
    occupied = cold = false;
    if (data?.ok !== true) { stop("invalid"); return; }
    paint(data.frame);
    flush();
  };
  return {
    request(t: number, inputs: number[]) {
      if (closed) return;
      if (!safeTick(t, inputs)) { stop("invalid"); return; }
      pending = { t, inputs };
      flush();
    },
    dispose: () => stop(),
  };
}
