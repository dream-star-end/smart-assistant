// Pure AST initial-state evaluator and shared snapshot data types for OpenUI.
// Zero React, DOM, or CSS dependencies; reuses `localMath` and `OPENUI_COMPONENTS`.
import type { ASTNode } from "@openuidev/lang-core";
import { OPENUI_COMPONENTS } from "./componentNames";
import { localMath } from "./localMath";
import type { LocalFrame } from "./program";

export interface SnapshotParam {
  label: string;
  value: string;
}

export type SnapshotTone = "accent" | "green" | "amber" | "red";

export type SnapshotBlock =
  | { kind: "title"; text: string }
  | { kind: "text"; text: string }
  | { kind: "caption"; text: string }
  | { kind: "badge"; text: string }
  | { kind: "outcome"; label: string; value: string; detail?: string; tone?: SnapshotTone }
  | { kind: "metric"; label: string; value: string; note?: string }
  | { kind: "meter"; label: string; reading: string; percent?: number; kindLabel: "progress" | "units" }
  | {
      kind: "series";
      variant: "bars" | "trend" | "breakdown";
      title: string;
      rows: Array<{ label: string; value: string; share?: string }>;
      note?: string;
    }
  | {
      kind: "compare";
      title: string;
      first: string;
      second: string;
      activeLabel?: string;
      activeFirst?: string;
      activeSecond?: string;
      rows: Array<{ label: string; first: string; second: string; active?: boolean }>;
    }
  | {
      kind: "step";
      variant: "walkthrough" | "playback";
      title: string;
      step: number;
      total: number;
      label: string;
      detail?: string;
    }
  | {
      kind: "scenario";
      title: string;
      activeOption: string;
      options: string[];
    }
  | {
      kind: "visual";
      component: string;
      title: string;
      detail?: string;
    };

export interface OpenUiSnapshot {
  title?: string;
  params: SnapshotParam[];
  blocks: SnapshotBlock[];
}

export type CompVal = { readonly kind: "comp"; readonly name: string; readonly rawArgs: ASTNode[] };
export type EvalVal = number | string | boolean | null | EvalVal[] | CompVal;

export class SnapshotEvalError extends Error {}

const decimalFmt = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 6 });
const scientificFmt = new Intl.NumberFormat("zh-CN", { notation: "scientific", maximumFractionDigits: 5 });
const percentFmt = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 1 });

function stripControlChars(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code === 9 || code === 10 || code === 13) {
      out += " ";
    } else if (code >= 32 && code !== 127) {
      out += input[i]!;
    }
  }
  return out;
}

export function cleanPlainText(input: unknown, limit = 240): string {
  if (typeof input === "number") {
    if (!Number.isFinite(input)) throw new SnapshotEvalError("non_finite");
    return formatOpenUiValue(input);
  }
  if (typeof input !== "string") return "";
  const compact = stripControlChars(input).replace(/\s+/g, " ").trim();
  if (!compact) return "";
  return compact.length > limit ? `${compact.slice(0, limit - 1).trimEnd()}…` : compact;
}

export function formatOpenUiValue(value: number | string, unit?: string): string {
  const magnitude = typeof value === "number" ? Math.abs(value) : 0;
  const fmt = magnitude >= 1e12 || (magnitude > 0 && magnitude < 1e-5) ? scientificFmt : decimalFmt;
  let body = "";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new SnapshotEvalError("non_finite");
    body = fmt.format(Object.is(value, -0) ? 0 : value);
  } else if (typeof value === "string") {
    body = cleanPlainText(value, 120);
  }
  if (!body) return "—";
  const suffix = cleanPlainText(unit, 24);
  if (!suffix) return body;
  if (/^(?:[¥￥$€£]|HK\$|US\$)$/.test(suffix)) return suffix + body;
  return body + (/^[a-zA-Z]/.test(suffix) ? " " : "") + suffix;
}

export function isCompVal(value: EvalVal): value is CompVal {
  return typeof value === "object" && value !== null && !Array.isArray(value) && value.kind === "comp";
}

export function requireNumber(value: EvalVal): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new SnapshotEvalError("non_finite");
    return value;
  }
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  throw new SnapshotEvalError("non_finite");
}

export function requireFinite(value: number): number {
  if (!Number.isFinite(value)) throw new SnapshotEvalError("non_finite");
  return Object.is(value, -0) ? 0 : value;
}

function stringifyPart(value: EvalVal): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(requireFinite(value));
  if (typeof value === "boolean") return String(value);
  throw new SnapshotEvalError("invalid_concat");
}

export function shareText(value: number, total: number, positiveCount: number): string {
  if (!value) return "0%";
  if (positiveCount === 1) return "100%";
  const share = value / total;
  if (share < 0.001) return "<0.1%";
  if (share > 0.999) return ">99.9%";
  return percentFmt.format(share);
}

function openUiEqual(left: EvalVal, right: EvalVal): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  if (typeof left === "object" || typeof right === "object") return false;
  if (typeof left === "boolean" || typeof right === "boolean") return Number(left) === Number(right);
  if (typeof left === "number" || typeof right === "number") return Number(left) === Number(right);
  return false;
}

export class Evaluator {
  private readonly byId: Map<string, ASTNode>;
  private readonly slots: LocalFrame["slots"];
  private readonly scalarMemo = new Map<string, EvalVal>();
  private steps = 0;

  constructor(frame: LocalFrame) {
    this.byId = new Map(frame.statements.map((s) => [s.id, s.expression]));
    this.slots = frame.slots;
  }

  private tick(depth: number): void {
    this.steps += 1;
    if (this.steps > 8000 || depth > 24) throw new SnapshotEvalError("budget");
  }

  resolveAst(node: ASTNode, depth: number): ASTNode {
    let cur = node;
    let hops = 0;
    while (cur.k === "Ref") {
      this.tick(depth + hops);
      const next = this.byId.get(cur.n);
      if (!next) throw new SnapshotEvalError("missing_ref");
      cur = next;
      hops += 1;
      if (hops > 20) throw new SnapshotEvalError("cycle");
    }
    return cur;
  }

  evalNode(node: ASTNode, depth = 0): EvalVal {
    this.tick(depth);
    switch (node.k) {
      case "Num":
        return requireFinite(node.v);
      case "Str":
      case "Bool":
        return node.v;
      case "Null":
        return null;
      case "StateRef": {
        if (!Object.hasOwn(this.slots, node.n)) throw new SnapshotEvalError("missing_slot");
        const val = this.slots[node.n]!;
        if (typeof val === "number") return requireFinite(val);
        return val;
      }
      case "Ref": {
        if (this.scalarMemo.has(node.n)) return this.scalarMemo.get(node.n)!;
        const target = this.byId.get(node.n);
        if (!target) throw new SnapshotEvalError("missing_ref");
        const value = this.evalNode(target, depth + 1);
        if (!isCompVal(value)) this.scalarMemo.set(node.n, value);
        return value;
      }
      case "Arr":
        return node.els.map((el) => this.evalNode(el, depth + 1));
      case "UnaryOp": {
        if (node.op === "!") return !this.evalNode(node.operand, depth + 1);
        if (node.op === "-") return requireFinite(-requireNumber(this.evalNode(node.operand, depth + 1)));
        throw new SnapshotEvalError("unsupported_unary");
      }
      case "BinOp":
        return this.evalBinOp(node, depth);
      case "Ternary":
        return this.evalNode(node.cond, depth + 1)
          ? this.evalNode(node.then, depth + 1)
          : this.evalNode(node.else, depth + 1);
      case "Comp":
        return this.evalComp(node, depth);
      default:
        throw new SnapshotEvalError("unsupported_ast");
    }
  }

  private evalBinOp(node: Extract<ASTNode, { k: "BinOp" }>, depth: number): EvalVal {
    if (node.op === "&&") {
      const left = this.evalNode(node.left, depth + 1);
      return left ? this.evalNode(node.right, depth + 1) : left;
    }
    if (node.op === "||") {
      const left = this.evalNode(node.left, depth + 1);
      return left ? left : this.evalNode(node.right, depth + 1);
    }
    const left = this.evalNode(node.left, depth + 1);
    const right = this.evalNode(node.right, depth + 1);
    switch (node.op) {
      case "+":
        if (typeof left === "string" || typeof right === "string") {
          return stringifyPart(left) + stringifyPart(right);
        }
        return requireFinite(requireNumber(left) + requireNumber(right));
      case "-":
        return requireFinite(requireNumber(left) - requireNumber(right));
      case "*":
        return requireFinite(requireNumber(left) * requireNumber(right));
      case "/": {
        const l = requireNumber(left);
        const r = requireNumber(right);
        if (r === 0) throw new SnapshotEvalError("divide_by_zero");
        return requireFinite(l / r);
      }
      case "%": {
        const l = requireNumber(left);
        const r = requireNumber(right);
        if (r === 0) throw new SnapshotEvalError("divide_by_zero");
        return requireFinite(l % r);
      }
      case "==":
        return openUiEqual(left, right);
      case "!=":
        return !openUiEqual(left, right);
      case ">":
        return requireNumber(left) > requireNumber(right);
      case "<":
        return requireNumber(left) < requireNumber(right);
      case ">=":
        return requireNumber(left) >= requireNumber(right);
      case "<=":
        return requireNumber(left) <= requireNumber(right);
      default:
        throw new SnapshotEvalError("unsupported_binop");
    }
  }

  private evalComp(node: Extract<ASTNode, { k: "Comp" }>, depth: number): EvalVal {
    if (node.fn) {
      if (!Object.hasOwn(localMath, node.name) || node.args.length !== 1) {
        throw new SnapshotEvalError("unsupported_fn");
      }
      const fn = localMath[node.name as keyof typeof localMath];
      const arg = requireNumber(this.evalNode(node.args[0]!, depth + 1));
      return requireFinite(fn(arg));
    }
    if (node.name === "Round") {
      if (node.args.length < 1 || node.args.length > 2) throw new SnapshotEvalError("bad_round");
      const target = this.evalNode(node.args[0]!, depth + 1);
      const dec = node.args[1] !== undefined ? requireNumber(this.evalNode(node.args[1], depth + 1)) : 0;
      const clamped = Math.max(-12, Math.min(12, Math.trunc(dec)));
      const factor = 10 ** clamped;
      const roundOne = (v: EvalVal) => requireFinite(Math.round(requireNumber(v) * factor) / factor);
      return Array.isArray(target) ? target.map(roundOne) : roundOne(target);
    }
    if (node.name === "Abs") {
      if (node.args.length !== 1) throw new SnapshotEvalError("bad_abs");
      const target = this.evalNode(node.args[0]!, depth + 1);
      const absOne = (v: EvalVal) => requireFinite(Math.abs(requireNumber(v)));
      return Array.isArray(target) ? target.map(absOne) : absOne(target);
    }
    if (!Object.hasOwn(OPENUI_COMPONENTS, node.name)) throw new SnapshotEvalError("unknown_component");
    return { kind: "comp", name: node.name, rawArgs: node.args };
  }
}
