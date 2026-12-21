import type { Data } from "./types";

export const fileLimit = 1024 * 1024;
export const maxRows = 4096;
export function clean(s: unknown, max = 24): string {
  if (typeof s !== "string" || !s.trim() || s.length > max || /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufffe\uffff]/.test(s) ||
    /[\uD800-\uDFFF]/u.test(s)) throw new Error("名称过长、为空或包含控制字符");
  return s.trim();
}

export function checkData(columns: unknown, rows: unknown): Data {
  if (!Array.isArray(columns) || columns.length < 2 || columns.length > 6) throw new Error("需要 2–6 列数据");
  const names = columns.map(x => clean(x));
  if (new Set(names).size !== names.length) throw new Error("请给各列使用不同的名称");
  if (!Array.isArray(rows) || !rows.length || rows.length > maxRows) throw new Error("需要 1–4096 行数值");
  rows.forEach((row, index) => {
    if (!Array.isArray(row) || row.length !== names.length || !row.every(x => typeof x === "number" &&
      Number.isFinite(x) && Math.abs(x) <= 1e12)) throw new Error("第 " + (index + 1) + " 行列数不符或数值超限");
  });
  return { columns: names, rows };
}

// A strict rectangular numeric CSV dialect: one header, no embedded newlines,
// RFC-style double quotes, decimal/scientific notation, no expression evaluation.
function cells(line: string, delimiter: string) {
  const row: string[] = [];
  let field = "", quoted = false, closed = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (line[i + 1] === '"') { field += c; i++; }
      else { quoted = false; closed = true; }
    } else if (c === delimiter) {
      if (row.length >= 5) throw new Error("最多 6 列");
      row.push(field.trim()); field = ""; closed = false;
    } else if (c === '"' && !field && !closed) quoted = true;
    else if (closed || c === '"') throw new Error("请检查 CSV 引号");
    else field += c;
    if (field.length > 64) throw new Error("CSV 单元格过长");
  }
  if (quoted) throw new Error("请检查 CSV 引号");
  row.push(field.trim());
  return row;
}

const decimal = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
export function parseCsv(text: string): Data {
  if (!text || text.length > fileLimit) throw new Error("请使用不超过 1 MiB 的 UTF-8 CSV");
  const lines = text.replace(/^\uFEFF/, "").replace(/[\r\n]+$/, "").split(/\r\n?|\n/, maxRows + 2);
  if (lines.length > maxRows + 1) throw new Error("最多 4096 行数据");
  const sep = lines[0].includes("\t") ? "\t" : ",";
  const columns = cells(lines[0], sep);
  if (columns.every(v => !v || decimal.test(v))) throw new Error("CSV 第一行应包含列名，不是数据");
  const rows = lines.slice(1).map((line, i) => cells(line, sep).map(v => {
    const n = Number(v);
    if (!decimal.test(v) || !Number.isFinite(n) || (n === 0 && /[1-9]/.test(v.split(/[eE]/)[0]))) {
      throw new Error("文件第 " + (i + 2) + " 行需要有效数值，不能留空");
    }
    return n;
  }));
  return checkData(columns, rows);
}

export function csvText(data: Data) {
  // Quote text including separators; neutralize spreadsheet formula prefixes.
  const header = data.columns.map(s => '"' + s.trim().replace(/^[=+@\-＝＋＠－]/u, "'$&").replaceAll('"', '""') + '"');
  return "\uFEFF" + [header.join(","), ...data.rows.map(row => row.join(","))].join("\r\n") + "\r\n";
}
