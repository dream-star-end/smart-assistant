import type { ASTNode } from "@openuidev/lang-core";
import { boardMode, isMode, isModel } from "./schema";

function scalar(n: ASTNode) {
  const value = n.k === "Num" ? n.v : n.k === "UnaryOp" && n.op === "-" && n.operand.k === "Num" ? -n.operand.v : NaN;
  return Number.isFinite(value) && Math.abs(value) <= 1e12;
}

// Static only. The SDK must never replay a local file or run an expensive
// transform on every tick of a sibling control. Parameters live in the view.
export function checkScience(args: ASTNode[], board = false) {
  const [title, kind, rows, labels, values, source, dataPath, scriptPath, dataSha256, jobId] = args;
  if (args.length > (board ? 10 : 9) || title?.k !== "Str" || !title.v.trim() || title.v.length > 48 ||
    kind?.k !== "Str") return false;
  // An execution link is only a receipt. It cannot carry data, a script, or
  // expressions, and rendering it is never authority to submit a calculation.
  if (jobId) {
    return board && kind.v === "linked" && jobId.k === "Str" &&
      /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(jobId.v) &&
      [rows,labels,values].every(n => n.k === "Arr" && n.els.length === 0) &&
      [source,dataPath,scriptPath,dataSha256].every(n => n.k === "Str" && !n.v);
  }
  const mode = board ? boardMode(kind.v, true) : kind.v;
  if (!isMode(mode)) return false;
  if (board && ["large","waves","dipole"].includes(kind.v) && args.length > 2) return false;
  const hasDataPath = dataPath?.k === "Str" && dataPath.v.trim().length > 0;
  if (rows) {
    if (rows.k !== "Arr" || rows.els.length > 48 || ((isModel(mode) || hasDataPath) && rows.els.length)) return false;
    const first = rows.els[0];
    if (first && (first.k !== "Arr" || first.els.length < 2 || first.els.length > 6 ||
      !rows.els.every(row => row.k === "Arr" && row.els.length === first.els.length && row.els.every(scalar)))) return false;
  }
  if (labels && (labels.k !== "Arr" || labels.els.length > 3 ||
    !labels.els.every(n => n.k === "Str" && n.v.length <= 24))) return false;
  if (values && (values.k !== "Arr" || values.els.length > 3 || !values.els.every(scalar) ||
    (!isModel(mode) && values.els.length))) return false;
  if (source && (source.k !== "Str" || source.v.length > 160)) return false;
  if (dataPath && (dataPath.k !== "Str" || dataPath.v.length > 512 || (isModel(mode) && hasDataPath))) return false;
  if (scriptPath && (scriptPath.k !== "Str" || scriptPath.v.length > 512)) return false;
  return !dataSha256 || (dataSha256.k === "Str" && dataSha256.v.length <= 64);
}
