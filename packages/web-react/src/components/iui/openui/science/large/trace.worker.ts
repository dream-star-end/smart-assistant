import { TraceIndex } from "./indexer";
import type { Job, Reply } from "./protocol";
import { illustrative, readTrace } from "./stream";

let active: TraceIndex | undefined;
function send(msg: Reply) { self.postMessage(msg); }

self.onmessage = async ({ data }: MessageEvent<Job>) => {
  try {
    if (data.kind === "load") {
      const signal = data.file
        ? await readTrace(data.file, percent => send({ kind: "progress", percent }))
        : illustrative();
      const next = new TraceIndex(signal);
      const frame = next.view({ start: 0, end: next.total - 1 });
      active = next;
      send({ kind: "frame", frame });
      return;
    }
    if (!active) throw new Error("请先读取数据");
    switch (data.kind) {
      case "zoom": send({ kind: "frame", frame: active.view(data, data.focus) }); break;
      case "inspect": send({ kind: "sample", point: active.sample(data.index) }); break;
      case "accept": send({ kind: "accept", ...active.segment(data) }); break;
      case "csv": send({ kind: "csv", blob: active.file(data) }); break;
    }
  } catch (e) {
    send({ kind: "error", message: e instanceof Error && /[\u4e00-\u9fff]/.test(e.message) ?
      e.message.slice(0, 156) : "读取失败，请检查 UTF-8 编码和两列数值格式" });
  }
};
