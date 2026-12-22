import { resolveEngine, type Spec } from "./contract.js";

import { csvBytes, scriptBytes } from "./limits.js";
export { bodyBytes as MAX_BODY } from "./limits.js";
export const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const forbidden = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufffe\uffff\ud800-\udfff]/u;
const decimal = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
const bounded = (n: unknown) => typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= 1e12;
export const object = (s: unknown): s is Record<string, unknown> =>
  !!s && typeof s === "object" && !Array.isArray(s);
export class InvalidInput extends Error {}

// The worker is an untrusted producer. Accept only a rectangular table that
// the ScienceBoard reader can also consume. No spreadsheet formula headers.
function row(line: string) {
  const out: string[] = [];
  let start = 0;
  while (start <= line.length && out.length < 5) {
    const quoted = line[start] === '"';
    let cell = "", i = start + Number(quoted);
    for (; i < line.length && cell.length <= 64; i++) {
      if (line[i] === '"') {
        if (!quoted || line[i + 1] !== '"') break;
        i++;
      } else if (!quoted && line[i] === ",") break;
      cell += line[i];
    }
    if (cell.length > 64 || (quoted && line[i++] !== '"') || (i < line.length && line[i] !== ",")) {
      throw new InvalidInput("请检查 CSV 的引号、分隔符和单元格长度");
    }
    out.push(cell.trim());
    start = i + 1;
  }
  return out;
}
export function checkCsv(csv: string) {
  if (Buffer.byteLength(csv) > csvBytes || csv.includes("\t")) {
    throw new InvalidInput("需使用 1 MiB 以内的逗号分隔 CSV");
  }
  const lines = csv.replace(/^\uFEFF/, "").trimEnd().split(/\r\n?|\n/, 4098);
  if (lines.length < 2 || lines.length > 4097) throw new InvalidInput("CSV 需要列名和 1–4096 行数据");
  const names = row(lines[0]);
  if (names.length < 2 || names.length > 4 || new Set(names).size !== names.length ||
    names.some(n => !n || n.length > 24 || forbidden.test(n) || /^[=+@＝＋＠－-]/.test(n) || decimal.test(n))) {
    throw new InvalidInput("首行需有 2–4 个不同的短列名，不能是数字或公式");
  }
  for (let i = 1; i < lines.length; i++) {
    const values = row(lines[i]);
    if (values.length !== names.length || values.some(v => !decimal.test(v) || !bounded(Number(v)) ||
      (Number(v) === 0 && /[1-9]/.test(v.split(/[eE]/)[0])))) {
      throw new InvalidInput("CSV 第 " + (i + 1) + " 行列数不符或数值无效，绝对值上限 10¹²");
    }
  }
}

// Reserved but not routable: MATLAB will require its own licensed image and
// capacity policy. Never translate or silently run a MATLAB request as Octave.
export function parseSpec(value: unknown): Spec {
  if (!object(value)) throw new InvalidInput("需要计算程序");
  const { title, params, script, inputCsv } = value;
  const provider = resolveEngine(value.engine);
  if ("reason" in provider) throw new InvalidInput(provider.reason);
  const { engine } = provider;
  if (typeof title !== "string" || !title.trim() || title.length > 48 || forbidden.test(title)) {
    throw new InvalidInput("任务标题需为 1–48 字");
  }
  if (typeof script !== "string" || !script.trim() || /[\u0000\ud800-\udfff]/u.test(script) ||
    Buffer.byteLength(script) > scriptBytes) throw new InvalidInput("请提交 64 KiB 以内的 UTF-8 程序");
  if (!object(params) || Object.keys(params).length > 32 || Object.entries(params).some(
    ([key,n]) => !/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(key) || !bounded(n))) {
    throw new InvalidInput("程序参数需为不超过 32 个短英文键名与有限数值");
  }
  if (inputCsv != null) {
    if (typeof inputCsv !== "string") throw new InvalidInput("需要 CSV 文本");
    checkCsv(inputCsv);
  }
  return { title: title.trim(), engine, script, params: params as Record<string, number>,
    ...(typeof inputCsv === "string" ? { inputCsv } : {}) };
}
