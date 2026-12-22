import { fetchAuthenticated, throwApi } from "../../lib/api/http";
import type { AuthSession } from "../../lib/types";

export const stages = ["allocating", "image", "boot", "install", "launch", "ready"] as const;
export type FrameStatus = {
  seq: number; stage: typeof stages[number]; pending: boolean; enabled: boolean;
  fresh: boolean; remaining: number;
};
export type Platform = "harmony" | "android" | "ios";
export function profile(platform: Platform) {
  const ios = platform === "ios";
  const settings: VideoDecoderConfig = { codec: "vp8", codedWidth: ios ? 390 : 540,
    codedHeight: ios ? 844 : 1170, optimizeForLatency: true };
  return {
    settings, path: "/api/app-lab/" + platform, width: ios ? 390 : 720, height: ios ? 844 : 1560,
    name: ios ? "iOS" : platform === "harmony" ? "鸿蒙" : "Android",
  };
}

export async function supportsVideo(platform: Platform = "harmony") {
  const { settings } = profile(platform);
  if (!globalThis.isSecureContext || typeof VideoDecoder === "undefined" || typeof EncodedVideoChunk === "undefined") return false;
  try { return (await VideoDecoder.isConfigSupported(settings)).supported === true; }
  catch { return false; }
}

export class PacketReader {
  private buf = new Uint8Array(0);
  private next = 1;
  push(chunk: Uint8Array, emit: (status: FrameStatus, time: number, key: boolean, bytes: Uint8Array) => void) {
    if (chunk.length > 2_097_152) throw new Error("oversize");
    const data = new Uint8Array(this.buf.length + chunk.length);
    data.set(this.buf); data.set(chunk, this.buf.length);
    const view = new DataView(data.buffer);
    let p = 0;
    while (data.length - p >= 20) {
      const length = view.getUint32(p), seq = view.getUint32(p + 4), time = view.getUint32(p + 8);
      const remaining = view.getUint32(p + 12), flags = data[p + 16], stage = stages[data[p + 17]];
      if (length > 524288 || !stage || flags > 7 || view.getUint16(p + 18) !== 0x4801) throw new Error("protocol");
      if (data.length - p - 20 < length) break;
      if (length && (seq !== this.next++ || stage !== "ready" || (seq === 1 && !(flags & 1)))) throw new Error("sequence");
      if (!length && seq !== this.next - 1) throw new Error("status");
      emit({ seq, remaining, stage, fresh: length > 0, enabled: !!(flags & 2), pending: !!(flags & 4) },
        time, !!(flags & 1), data.subarray(p + 20, p + 20 + length));
      p += 20 + length;
    }
    this.buf = data.slice(p);
  }
}

/** One same-origin authenticated response per lease; media never enters a URL or browser cache. */
export async function playVideo(auth: AuthSession, id: string, abort: AbortController,
  canvas: () => HTMLCanvasElement | null, frame: (s: FrameStatus) => void, platform: Platform = "harmony",
  allowHidden = false) {
  const { settings, path } = profile(platform);
  const epoch = auth.snapshot().epoch;
  const signal = abort.signal;
  const opening = window.setTimeout(() => abort.abort(), 15000);
  const res = await fetchAuthenticated(auth, path, {
    method: "POST", body: JSON.stringify({ id, op: "watch" }), signal, cache: "no-store",
  }).finally(() => window.clearTimeout(opening));
  if (!res.ok) await throwApi(res);
  if (!res.body || !res.headers.get("content-type")?.startsWith("application/octet-stream")) throw new Error("not a stream");
  const reader = res.body.getReader();
  const parser = new PacketReader();
  const pending = new Map<number, FrameStatus>();
  let last = performance.now(), lastTime = -1, base = Infinity;
  const live = () => !signal.aborted && epoch === auth.snapshot().epoch && (allowHidden || document.visibilityState !== "hidden");
  const cancel = () => abort.abort();
  const decoder = new VideoDecoder({
    error: cancel,
    output: video => {
      try {
        const meta = pending.get(video.timestamp);
        pending.delete(video.timestamp);
        const el = canvas();
        if (!live() || !el || !meta || video.displayWidth !== settings.codedWidth || video.displayHeight !== settings.codedHeight) return cancel();
        const context = el.getContext("2d", { alpha: false });
        if (!context) return cancel();
        context.drawImage(video, 0, 0);
        last = performance.now();
        frame(meta);
      } catch { cancel(); } finally { video.close(); }
    },
  });
  const timer = window.setInterval(() => { if (!live() || performance.now() - last > (lastTime >= 0 ? 12000 : 25000)) cancel(); }, 250);
  try {
    decoder.configure(settings);
    while (live()) {
      const { done, value } = await reader.read();
      if (done || !live()) break;
      parser.push(value, (state, time, key, raw) => {
        if (!live()) throw new Error("ended");
        if (!raw.length) {
          last = performance.now();
          if (state.seq > 0 && state.stage === "ready") {
            frame({ ...state, fresh: true });
          } else if (!state.seq || state.pending) {
            frame(state);
          }
          return;
        }
        // No backlog replay. Inter-frame dependencies make arbitrary packet drops unsafe.
        const offset = performance.now() - time;
        base = Math.min(base, offset);
        if (time < lastTime || offset - base > 12000 || pending.size >= 24) throw new Error("late");
        lastTime = time;
        pending.set(state.seq, state);
        decoder.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp: state.seq, data: raw.slice() }));
      });
    }
  } finally {
    window.clearInterval(timer);
    if (decoder.state !== "closed") decoder.close();
    pending.clear();
    void reader.cancel().catch(() => undefined);
  }
  throw new Error("stream ended");
}
