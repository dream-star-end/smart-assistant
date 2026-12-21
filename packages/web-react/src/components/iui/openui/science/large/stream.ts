import { clean, parseCsv } from "../csv";
import { byteLimit, maxSamples } from "./protocol";

export type Signal = { x: Float64Array; y: Float64Array; columns: string[]; source: string };
const pageSize = 256 * 1024;
const batchSize = 2048;

export function illustrative(): Signal {
  const x = new Float64Array(maxSamples);
  const y = new Float64Array(maxSamples);
  for (let i = 0; i < x.length; i++) {
    x[i] = i / 1000;
    y[i] = Math.sin(0.0001 * i) + 0.45 * Math.cos(0.038 * i) + 0.2 * Math.sin(0.163 * i);
  }
  y[500000] = 9;
  y[725119] = -5;
  return { x, y, columns: ["秒", "幅值"], source: "百万点合成示例 · 非观测数据" };
}

export async function readTrace(file: File, progress: (n: number) => void): Promise<Signal> {
  if (!/\.(csv|tsv)$/i.test(file.name) || !file.size || file.size > byteLimit) {
    throw new Error("请选择不超过 64 MiB 的非空 CSV 或 TSV");
  }
  const source = "本地大表 · " + clean(file.name.slice(0, 84), 84);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  // A line has at least two numeric digits, a separator and a terminator.
  const capacity = Math.min(maxSamples, Math.floor(file.size / 4) + 1);
  const x = new Float64Array(capacity);
  const y = new Float64Array(capacity);
  let header = "", carry = "", count = 0;
  let columns: string[] = [];
  const batch: string[] = [];
  function flush() {
    if (!batch.length) return;
    // Use the same strict decimal grammar, quoting, and unit header handling
    // as ordinary Science imports, but never decode the whole file at once.
    let page;
    try {
      page = parseCsv(header + "\n" + batch.join("\n"));
    } catch (e) {
      const err = e instanceof Error ? e.message.replace(/文件第 (\d+) 行/, (_, n) => "文件第 " + (count + Number(n)) + " 行")
        .replace(/^第 (\d+) 行/, (_, n) => "文件第 " + (count + 1 + Number(n)) + " 行") : "";
      throw new Error(err || "请检查 CSV 格式");
    }
    if (page.columns.length !== 2 || page.rows.length !== batch.length) {
      throw new Error("大表需要两列，且每个采样行都必须有效");
    }
    columns = page.columns;
    for (const [a, b] of page.rows) {
      if (count >= capacity) throw new Error("大表最多 100 万个采样点");
      x[count] = a; y[count] = b; count++;
    }
    batch.length = 0;
  }
  function push(line: string) {
    if (!line.trim() || line.length > 160) {
      throw new Error("文件第 " + (count + batch.length + (header ? 2 : 1)) + " 行为空或过长");
    }
    if (!header) header = line;
    else {
      batch.push(line);
      if (batch.length === batchSize) flush();
    }
  }
  let previous = 0;
  for (let offset = 0; offset < file.size; offset += pageSize) {
    const end = Math.min(offset + pageSize, file.size);
    const bytes = await file.slice(offset, end).arrayBuffer();
    if (bytes.byteLength !== end - offset) throw new Error("文件长度变化，请重新选择");
    const last = end === file.size;
    const text = carry + decoder.decode(bytes, { stream: !last });
    const hasCr = !last && text.endsWith("\r");
    const lines = (hasCr ? text.slice(0, -1) : text).split(/\r\n?|\n/);
    carry = lines.pop()! + (hasCr ? "\r" : "");
    for (const line of lines) push(line);
    if (carry.length > 161) throw new Error("请缩短单行数据");
    const percent = Math.floor(100 * end / file.size);
    if (percent > previous) { progress(percent); previous = percent; }
  }
  if (carry) push(carry);
  flush();
  if (!count) throw new Error("表头后没有采样数据");
  return { x: x.subarray(0, count), y: y.subarray(0, count), columns, source };
}
