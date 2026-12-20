// Clarvy OpenUI profile v1. The model writes a small local dataflow program, never an
// OpenUI Cloud bundle. Validate *before* Renderer parses, resolves refs or invokes effects.
import { parseExpression, split, tokenize, walkAST, type ASTNode } from "@openuidev/lang-core";

// Local parsing budgets, independent of server-side message/upload limits. See OCV5-1459.
// limit-registered: web.openui.max_program_bytes
const MAX_BYTES = 16 * 1024;
// limit-registered: web.openui.max_statements
const MAX_STATEMENTS = 80;
// limit-registered: web.openui.max_expanded_tokens
const MAX_EXPANDED_TOKENS = 12_000;
const fields = new Set(["Slider", "NumberInput", "Toggle", "Checkbox", "Select", "Segments"]);
const literal = (n: ASTNode) => n.k === "Str" || n.k === "Num" || n.k === "Bool"
  || (n.k === "UnaryOp" && n.op === "-" && n.operand.k === "Num");

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Unsupported local widget");
}

// Do not forward partial strings, numeric defaults, or incomplete calls. In particular
// a half-written nested call must not unmount previously interactive siblings.
function completeLines(raw: string, live: boolean) {
  check(raw.length <= MAX_BYTES && new TextEncoder().encode(raw).length <= MAX_BYTES);
  const lines = raw.trimStart().split(/\r?\n/);
  check(lines.length <= MAX_STATEMENTS + 1);
  return lines.flatMap((line, i) => {
    const s = line.trim();
    if (!s) return [];
    const code = s.replace(/"(?:[^"\\]|\\.)*"/g, '""');
    const unfinishedQuote = code.replaceAll('""', "").includes('"');
    const tail = live && i === lines.length - 1;
    if (tail && (unfinishedQuote || !s.endsWith(")"))) return [];
    const closers: string[] = [];
    for (const ch of code) {
      if (ch === "(" || ch === "[") check(closers.push(ch === "(" ? ")" : "]") <= 16);
      if (ch === ")" || ch === "]") check(closers.pop() === ch);
    }
    if (tail && closers.length) return [];
    // Reject framing markers, non-local functions, comments and additional assignments.
    check(!unfinishedQuote && !closers.length && /^\$?[A-Za-z_][A-Za-z_0-9]*\s*=\s*[^=]/.test(code));
    check(!/[^\w\s"$()+*/%,?:!<>=.&|@\[\]-]|\/{2}|\/\*|@(?!Round\b)|(?<![=<>!])=(?!=)/.test(code.slice(code.indexOf("=") + 1)));
    return [s];
  });
}

function validate(source: string, components: object, live: boolean) {
  const tokens = tokenize(source);
  check(tokens.length < 3000);
  const statements = split(tokens);
  check(statements[0]?.id === "root");
  check(statements.length <= MAX_STATEMENTS && statements.length === source.split("\n").length);
  const expr = new Map<string, ASTNode>();
  const refs = new Map<string, string[]>();
  const costs = new Map<string, number>();
  for (const { id, tokens } of statements) {
    check(id && !(id in Object.prototype) && !expr.has(id) && tokens.length > 0 && tokens.length <= 400);
    const tree = parseExpression(tokens);
    if (id.startsWith("$")) check(literal(tree));
    expr.set(id, tree);
    const children: string[] = [];
    refs.set(id, children);
    costs.set(id, tokens.length);
    walkAST(tree, (node) => {
      switch (node.k) {
        case "Comp":
          check(!node.fn && (node.name === "Round" || Object.hasOwn(components, node.name)));
          if (fields.has(node.name)) check(node.args[0]?.k === "StateRef");
          break;
        case "StateRef":
        case "Ref": children.push(node.n); break;
        case "Num": check(Number.isFinite(node.v)); break;
        case "Str": case "Bool": case "Arr": case "UnaryOp": case "BinOp": case "Ternary": break;
        default: check(false);
      }
    });
  }
  const root = expr.get("root");
  check(root?.k === "Comp" && root.name === "Col" && root.args[0]?.k === "Arr" && root.args[0].els.length);
  // Count expanded work, not just wire size: a tiny repeated subtree can grow exponentially.
  let budget = MAX_EXPANDED_TOKENS;
  const stack = new Set<string>();
  function visit(name: string) {
    check(!stack.has(name) && stack.size < 18);
    const children = refs.get(name);
    if (!children) { check(live); return; }
    budget -= costs.get(name) ?? 1;
    check(budget >= 0);
    stack.add(name);
    for (const child of children) visit(child);
    stack.delete(name);
  }
  for (const name of refs.keys()) visit(name);
}

export function localProgram(raw: string, live: boolean, components: object) {
  try {
    const source = completeLines(raw, live).join("\n");
    if (!source && live) return { kind: "pending" } as const;
    validate(source, components, live);
    return { kind: "ready", source } as const;
  } catch {
    return { kind: live ? "pending" : "invalid" } as const;
  }
}
