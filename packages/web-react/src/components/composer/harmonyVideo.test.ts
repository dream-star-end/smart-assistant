import { expect, test } from "vitest";
import { PacketReader } from "./harmonyVideo";

function record(seq: number, flags: number, size = 3) {
  const bytes = new Uint8Array(20 + size);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, size); view.setUint32(4, seq);
  bytes[16] = flags; bytes[17] = size ? 5 : 2;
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
