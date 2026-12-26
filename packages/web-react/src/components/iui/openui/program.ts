// The compiler has no React, DOM, session, or transport dependency. Use the same
// statement grammar and component identities as the pinned OpenUI renderer.
import { parseExpression, split, tokenize, walkAST, type ASTNode } from "@openuidev/lang-core";
import { checkScience } from "./science/compiler";
import { safeProgram } from "./studio/labProtocol";
import { localMath } from "./localMath";
import { MAX_COMPONENTS } from "./designPlan";

// limit-registered: web.openui.max_program_bytes
const MAX_BYTES = 16 * 1024;
// limit-registered: web.openui.max_statements
const MAX_STATEMENTS = 80;
// limit-registered: web.openui.max_expanded_tokens
const MAX_EXPANDED_TOKENS = 12_000;
const fields = new Set(["Slider", "NumberInput", "Toggle", "Checkbox", "Select", "Segments", "Walkthrough", "CompareTrend", "Playback", "Scenario", "Timeline", "DragDiagram", "Scene3D"]);
const layouts = new Set(["Col", "Row", "Grid", "Card", "Experiment", "AdaptiveLayout"]);
const encoder = new TextEncoder();

type Statement = { id: string; expression: ASTNode; reads: string[] };
type Scalar = number | string | boolean;

// JSON-only; no callbacks, tool handles, user edits, or renderer instances. The
// SDK still needs the checked source alongside the IR, never supplied by a frame.
export type LocalFrame = {
  version: 1;
  statements: Statement[];
  slots: Record<string, Scalar>;
  capabilities: string[];
  missing: string[];
  deferred: string[];
};

type Line = {
  source: string;
  statement: Statement;
  tokens: number;
  capabilities: string[];
  leaves: { id: string; reads: string[] }[];
};

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Unsupported local widget");
}

function initial(n: ASTNode): Scalar {
  if (n.k === "Str" || n.k === "Num" || n.k === "Bool") return n.v;
  check(n.k === "UnaryOp" && n.op === "-" && n.operand.k === "Num");
  return -n.operand.v;
}

type CollectedStatement = { source: string; tail: boolean };

// Preprocess physical lines into logical statements before per-statement checks:
// - skip blank lines and pure `// ...` comment lines;
// - strip trailing `// ...` comments only outside double-quoted strings;
// - merge subsequent physical lines with a single space while `(`, `[`, or `"` is unclosed;
// - strip one optional trailing `;` outside strings;
// - when live, silently drop a trailing unclosed statement so committed frames stay ready.
function collectStatements(raw: string, live: boolean): CollectedStatement[] {
  const rawLines = raw.trimStart().split(/\r?\n/);
  const statements: CollectedStatement[] = [];
  let current = "";
  let inString = false;
  let esc = false;
  const closers: string[] = [];

  for (let lineIndex = 0; lineIndex < rawLines.length; lineIndex++) {
    const rawLine = rawLines[lineIndex]!;
    let end = rawLine.length;
    for (let i = 0; i < rawLine.length; i++) {
      const ch = rawLine[i]!;
      if (inString) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === "/" && rawLine[i + 1] === "/") {
        end = i;
        break;
      }
      if (ch === "(" || ch === "[") {
        check(closers.push(ch === "(" ? ")" : "]") <= 16);
      } else if (ch === ")" || ch === "]") {
        check(closers.pop() === ch);
      }
    }

    const chunk = rawLine.slice(0, end).trim();
    if (chunk) {
      current = current ? `${current} ${chunk}` : chunk;
    }
    if (current && !inString && closers.length === 0) {
      const source = current.length > 1 && current.endsWith(";") ? current.slice(0, -1).trimEnd() : current;
      statements.push({ source, tail: live && lineIndex === rawLines.length - 1 });
      check(statements.length <= MAX_STATEMENTS + (live ? 1 : 0));
      current = "";
    }
  }

  if (current) {
    check(live);
  }
  return statements;
}

// Never send a cut-off call, numeric default or partial expression to the SDK.
function complete(source: string, tail: boolean) {
  if (tail && !source.endsWith(")")) return false;
  const code = source.replace(/"(?:[^"\\]|\\.)*"/g, '""');
  const unfinishedQuote = code.replaceAll('""', "").includes('"');
  if (tail && unfinishedQuote) return false;
  const closers: string[] = [];
  for (const ch of code) {
    if (ch === "(" || ch === "[") check(closers.push(ch === "(" ? ")" : "]") <= 16);
    if (ch === ")" || ch === "]") check(closers.pop() === ch);
  }
  if (tail && closers.length) return false;
  check(!unfinishedQuote && !closers.length && /^\$?[A-Za-z_][A-Za-z_0-9]*\s*=\s*[^=]/.test(code));
  check(!/[^\w\s"$()+*/%,?:!<>=.&|@\[\]-]|\/{2}|\/\*|@(?!(?:Round|Abs|Sqrt|SinDeg|CosDeg)\b)|(?<![=<>!])=(?!=)/.test(code.slice(code.indexOf("=") + 1)));
  return true;
}

function compileLine(source: string, components: object): Line {
  const tokens = tokenize(source);
  const statements = split(tokens);
  check(statements.length === 1);
  const [{ id, tokens: body }] = statements;
  check(id && !(id in Object.prototype) && body.length > 0 && body.length <= 400);
  const expression = parseExpression(body);
  const reads: string[] = [];
  const leaves: Line["leaves"] = [];
  const capabilities: string[] = [];
  let inline = 0;
  walkAST(expression, (node) => {
    switch (node.k) {
      case "Comp": {
        check(!node.mappedProps);
        capabilities.push(node.name);
        // Host scalar functions must use @; neither those nor core built-ins
        // allocate a component ID in the SDK's pre-order traversal.
        if (node.fn) {
          check(Object.hasOwn(localMath, node.name) && node.args.length === 1);
          break;
        }
        if (node.name === "Round" || node.name === "Abs") {
          check(node.args.length === 1 || (node.name === "Round" && node.args.length === 2));
          break;
        }
        check(Object.hasOwn(components, node.name));
        if (node.name === "AdaptiveLayout") {
          const [items] = node.args;
          check(items?.k === "Arr" && items.els.length && items.els.length <= MAX_COMPONENTS);
        }
        if (node.name === "MediaCanvas") {
          // A literal manifest only: a bound slider or animation must never
          // change a file after the user has selected it.
          const [title, manifest] = node.args;
          check(node.args.length === 2 && title?.k === "Str" && manifest?.k === "Arr" &&
            manifest.els.length && manifest.els.length <= 8);
          walkAST(manifest, item => check(item.k === "Arr" || item.k === "Num" || item.k === "Str"));
        }
        if (node.name === "Science" || node.name === "ScienceBoard") check(checkScience(node.args, node.name === "ScienceBoard"));
        if (node.name === "Cinema") {
          const [title, layers, palette, note] = node.args;
          check(node.args.length <= 4 && title?.k === "Str" && title.v.trim() && title.v.length <= 180);
          check(layers?.k === "Arr" && layers.els.length && layers.els.length <= 24);
          for (const layer of layers.els) {
            check(layer.k === "Arr" && layer.els[0]?.k === "Str" && layer.els.length <= 7);
            walkAST(layer, part => check(part.k !== "Comp" || part.fn || part.name === "Round" || part.name === "Abs"));
          }
          if (palette) check(palette.k === "Str" && ["ember", "ice", "violet"].includes(palette.v));
          if (note) check(note.k === "Str" && note.v.length <= 240);
        }
        if (fields.has(node.name)) check(node.args[0]?.k === "StateRef");
        if (node.name === "VisualSheet" || node.name === "Lab") {
          // The guest program and sheet are literal, never constructed by
          // input edits. Only a short vector of scalar numbers is reactive.
          const [title, kind, source, arg, ms] = node.args;
          check(title?.k === "Str" && title.v.trim() && title.v.length <= 180);
          check(kind?.k === "Str" && source?.k === "Str");
          if (node.name === "VisualSheet") {
            check(node.args.length <= 4 && kind.v.trim() && kind.v.length + source.v.length <= 12288);
            if (arg) check(arg.k === "Num" && Number.isInteger(arg.v) && arg.v >= 128 && arg.v <= 720);
          } else {
            check((kind.v === "canvas" || kind.v === "three" || kind.v === "cinema") && safeProgram(source.v));
            check(node.args.length <= 5 && arg?.k === "Arr" && arg.els.length <= 12);
            if (ms) check(ms.k === "Num" && Number.isInteger(ms.v) && ms.v >= 1000 && ms.v <= 20000);
          }
        }
        if (node.name === "Timeline") {
          const [, , start, end, duration] = node.args;
          check(node.args.length >= 4 && node.args.length <= 6);
          const a = initial(start), b = initial(end), ms = duration ? initial(duration) : 6000;
          check(typeof a === "number" && typeof b === "number" && a >= -1e6 && b <= 1e6 && b - a >= 0.001);
          check(typeof ms === "number" && Number.isInteger(ms) && ms >= 1000 && ms <= 20000);
        }
        if (node.name === "Scene3D" || node.name === "DragDiagram") {
          const [x, y, , list] = node.args;
          check(x?.k === "StateRef" && y?.k === "StateRef" && x.n !== y.n);
          check(node.args.length <= 5 && list?.k === "Arr" && list.els.length > 0 &&
            list.els.length <= (node.name === "Scene3D" ? 16 : 24));
        }
        // lang-core assigns ids in pre-order, excluding built-ins. An unresolved
        // earlier sibling may disappear from the SDK's items array altogether.
        node.componentId = node === expression ? id : id + "." + inline++;
        if (!layouts.has(node.name)) {
          const deps: string[] = [];
          walkAST(node, (n) => { if (n.k === "Ref" || n.k === "StateRef") deps.push(n.n); });
          leaves.push({ id: node.componentId, reads: deps });
        }
        break;
      }
      case "StateRef":
      case "Ref": reads.push(node.n); break;
      case "Num": check(Number.isFinite(node.v)); break;
      case "Str": case "Bool": case "Arr": case "UnaryOp": case "BinOp": case "Ternary": break;
      default: check(false);
    }
  });
  return { source, statement: { id, expression, reads }, tokens: tokens.length, capabilities, leaves };
}

function assemble(lines: Line[]): { frame: LocalFrame; ordered: Line[] } {
  check(lines.length <= MAX_STATEMENTS);
  const rootIndex = lines.findIndex((line) => line.statement.id === "root");
  check(rootIndex >= 0);
  const rootLine = lines[rootIndex]!;
  const root = rootLine.statement.expression;
  check(root.k === "Comp" && root.name === "Col" && root.args[0]?.k === "Arr" && root.args[0].els.length);
  const ordered =
    rootIndex === 0 ? lines : [rootLine, ...lines.slice(0, rootIndex), ...lines.slice(rootIndex + 1)];
  // Each per-line EOF takes the place of a newline in the full token stream.
  check(ordered.reduce((n, line) => n + line.tokens, 0) < 3000);
  const byId = new Map(ordered.map((line) => [line.statement.id, line]));
  check(byId.size === ordered.length);
  const slots: LocalFrame["slots"] = {};
  const missing = new Set<string>();
  const blocked = new Set<string>();
  const stack = new Set<string>();
  let budget = MAX_EXPANDED_TOKENS;
  let media = 0;
  let clocks = 0;
  let timelines = 0;
  let surfaces = 0;
  let studios = 0;
  // Recheck the whole graph at statement boundaries: a newly resolved reference
  // can close a cycle or push the *expanded* program over budget. Count repeats.
  function visit(id: string): boolean {
    check(!stack.has(id) && stack.size < 18);
    const line = byId.get(id);
    if (!line) { missing.add(id); return false; }
    if (stack.has("root") || id === "root") {
      for (const name of line.capabilities) {
        if (name === "MediaCanvas") check(++media <= 1);
        if (name === "Playback") check(++clocks <= 4);
        if (name === "Timeline" || name === "Lab" || name === "Cinema" || name === "Science" || name === "ScienceBoard") check(++timelines <= 1);
        if (name === "Lab" || name === "VisualSheet" || name === "Cinema" || name === "Science" || name === "ScienceBoard") check(++studios <= 1);
        if (name === "DragDiagram" || name === "Scene3D") check(++surfaces <= 3);
      }
    }
    budget -= line.tokens - 3; // identifier, equals, EOF
    check(budget >= 0);
    stack.add(id);
    for (const child of line.statement.reads) if (!visit(child)) blocked.add(id);
    stack.delete(id);
    return !blocked.has(id);
  }
  for (const [id, line] of byId) {
    if (id.startsWith("$")) slots[id] = initial(line.statement.expression);
    visit(id);
  }
  check(Object.keys(slots).length <= 64);
  check(!studios || !media);
  const deferred = ordered.flatMap(({ leaves }) => leaves
    .filter((leaf) => leaf.reads.some((id) => missing.has(id) || blocked.has(id)))
    .map((leaf) => leaf.id));
  return {
    ordered,
    frame: {
      version: 1, statements: ordered.map((line) => line.statement), slots,
      capabilities: [...new Set(ordered.flatMap((line) => line.capabilities))],
      missing: [...missing], deferred,
    },
  };
}

type Ready = { kind: "ready"; source: string; frame: LocalFrame };
type Program = Ready | { kind: "pending" | "invalid" };

// A single-entry cache per mounted fence. Only exact, complete statements may be
// reused. Correctness does not depend on render order, persistence or cache hits.
export function createLocalCompiler(components: object) {
  let previous: { lines: Line[]; program: Ready } | undefined;
  return (raw: string, live: boolean): Program => {
    try {
      check(raw.length <= MAX_BYTES && encoder.encode(raw).length <= MAX_BYTES);
      const input = collectStatements(raw, live);
      const lines: Line[] = [];
      let changed = false;
      for (const { source, tail } of input) {
        if (tail && !source.endsWith(")")) continue;
        const old = previous?.lines[lines.length];
        if (old?.source === source) lines.push(old);
        else if (complete(source, tail)) {
          lines.push(compileLine(source, components));
          changed = true;
        }
      }
      if (!lines.length && live) return { kind: "pending" };
      if (changed || lines.length !== previous?.lines.length) {
        const { frame, ordered } = assemble(lines);
        previous = { lines, program: { kind: "ready", frame, source: ordered.map((line) => line.source).join("\n") } };
      }
      if (!live && previous.program.frame.missing.length) return { kind: "invalid" };
      return previous.program;
    } catch {
      return { kind: live ? "pending" : "invalid" };
    }
  };
}

// One instrument per mounted answer. Keep one reading, no marks, logs, session
// identifiers or source in telemetry. A partial token must not force a remount.
export function createMeasuredCompiler(components: object) {
  const compile = createLocalCompiler(components);
  let last: Ready | undefined;
  let elapsed = 0;
  return (code: string, live: boolean) => {
    const start = performance.now();
    const program = compile(code, live);
    if (program.kind === "ready" && program !== last) {
      elapsed = Math.round((performance.now() - start) * 10) / 10;
      last = program;
    }
    return { program, elapsed };
  };
}

export function localProgram(raw: string, live: boolean, components: object) {
  return createLocalCompiler(components)(raw, live);
}
