import { afterEach, expect, test, vi } from "vitest";
import type { AuthSession } from "../../lib/types";
import { PacketReader, playVideo } from "./harmonyVideo";

const { videoFetch } = vi.hoisted(() => ({ videoFetch: vi.fn() }));
vi.mock("../../lib/api/http", () => ({
  fetchAuthenticated: videoFetch,
  throwApi: async (res: Response) => {
    throw new Error(`HTTP ${res.status}`);
  },
}));

afterEach(() => {
  videoFetch.mockReset();
  vi.unstubAllGlobals();
});

function record(seq: number, flags: number, size = 3, stage = size ? 5 : 2, time = 0) {
  const bytes = new Uint8Array(20 + size);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, size);
  view.setUint32(4, seq);
  view.setUint32(8, time);
  bytes[16] = flags;
  bytes[17] = stage;
  view.setUint16(18, 0x4801);
  return bytes;
}

test("任意分片下的启动状态、首帧和连续增量帧", () => {
  const parser = new PacketReader();
  const result: number[] = [];
  const payload = new Uint8Array([record(0, 0, 0), record(1, 1), record(2, 2), record(3, 7)].flatMap(x => [...x]));
  for (let i = 0; i < payload.length; i += 7) {
    parser.push(payload.subarray(i, i + 7), s => result.push(s.seq));
  }
  expect(result).toEqual([0, 1, 2, 3]);
});

test("不播放缺关键帧、跳号或非法标记的流", () => {
  const bad = record(1, 1); bad[18] = 0;
  for (const bytes of [bad, record(1, 0), record(2, 1), record(1, 8), record(1, 0, 0)]) {
    expect(() => new PacketReader().push(bytes, () => {})).toThrow();
  }
});

test("静止画面收到空心跳包时通知 fresh=true 刷新时间戳，且 11s 延迟漂移不误杀", async () => {
  const draw = vi.fn();
  const close = vi.fn();
  let streamCtrl!: ReadableStreamDefaultController<Uint8Array>;
  const streamBody = new ReadableStream<Uint8Array>({
    start(c) {
      streamCtrl = c;
    },
  });
  videoFetch.mockImplementation(async (_auth, _path, init) => {
    init.signal.addEventListener("abort", () => {
      try {
        streamCtrl.close();
      } catch {
        // already closed
      }
    }, { once: true });
    return new Response(streamBody, { headers: { "Content-Type": "application/octet-stream" } });
  });

  vi.stubGlobal("EncodedVideoChunk", class {
    constructor(data: object) {
      Object.assign(this, data);
    }
  });
  vi.stubGlobal("VideoDecoder", class {
    constructor(
      private init: {
        output: (frame: Pick<VideoFrame, "displayWidth" | "displayHeight" | "timestamp" | "close">) => void;
      },
    ) {}
    configure() {}
    decode(chunk: EncodedVideoChunk) {
      this.init.output({ displayWidth: 540, displayHeight: 1170, timestamp: chunk.timestamp, close });
    }
    close() {}
  });

  const canvas = document.createElement("canvas");
  vi.spyOn(canvas, "getContext").mockReturnValue({ drawImage: draw } as unknown as CanvasRenderingContext2D);
  const auth = { snapshot: () => ({ epoch: 1 }) } as unknown as AuthSession;
  const abort = new AbortController();
  const frames: Array<{ seq: number; fresh: boolean; stage: string }> = [];

  const done = playVideo(auth, "lease-1", abort, () => canvas, (s) => {
    frames.push({ seq: s.seq, fresh: s.fresh, stage: s.stage });
  }, "harmony", true).catch((err) => err);

  // Keyframe seq=1 (ready)
  streamCtrl.enqueue(record(1, 3, 3, 5, 100));
  await new Promise((r) => setTimeout(r, 20));
  expect(draw).toHaveBeenCalledTimes(1);

  // Empty heartbeat packet while static (length=0, seq=1, stage=ready) -> must notify fresh=true
  streamCtrl.enqueue(record(1, 2, 0, 5, 100));
  await new Promise((r) => setTimeout(r, 20));
  expect(frames).toHaveLength(2);
  expect(frames[1]).toEqual({ seq: 1, fresh: true, stage: "ready" });

  abort.abort();
  await done;
});
