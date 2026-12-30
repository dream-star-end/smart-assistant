import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import {
  collectFirstScreenClosure,
  describeFirstScreenBudget,
  describeForbiddenFirstScreenModules,
  findForbiddenFirstScreenModules,
  firstScreenBudgetReport,
  FORBIDDEN_FIRST_SCREEN_MODULES,
  isFirstScreenEntryChunk,
  type FirstScreenChunkLike,
} from "./firstScreenBudget";

/** gzipSize 替身:直接按 code 长度计,让预算断言可以心算。 */
const fakeGzip = (code: string) => code.length;

function chunk(fileName: string, code: string, extra: Partial<FirstScreenChunkLike> = {}): FirstScreenChunkLike {
  return { type: "chunk", fileName, code, ...extra };
}

describe("isFirstScreenEntryChunk", () => {
  test("用户端 index.html 入口命中;admin 入口与懒块不命中", () => {
    expect(
      isFirstScreenEntryChunk(
        chunk("assets/main-z48.js", "", { isEntry: true, facadeModuleId: "/x/packages/web-react/index.html" }),
      ),
    ).toBe(true);
    expect(
      isFirstScreenEntryChunk(
        chunk("assets/admin-abc.js", "", { isEntry: true, facadeModuleId: "/x/packages/web-react/admin.html" }),
      ),
    ).toBe(false);
    expect(
      isFirstScreenEntryChunk(
        chunk("assets/ExpertsWorkspaceView-1.js", "", { facadeModuleId: "/x/src/components/manage/ExpertsWorkspaceView.tsx" }),
      ),
    ).toBe(false);
    // 非入口 chunk 即便路径巧合也不是首屏入口。
    expect(
      isFirstScreenEntryChunk(
        chunk("assets/main-1.js", "", { facadeModuleId: "/x/index.html" }),
      ),
    ).toBe(false);
  });
});

describe("collectFirstScreenClosure", () => {
  test("沿静态 imports 递归收集;动态 import 的 chunk 不进闭包", () => {
    const closure = collectFirstScreenClosure([
      chunk("assets/main-1.js", "e", {
        isEntry: true,
        facadeModuleId: "/x/index.html",
        imports: ["./react-vendor-1.js", "./shared-1.js"],
      }),
      chunk("assets/react-vendor-1.js", "r", { imports: [] }),
      chunk("assets/shared-1.js", "s", { imports: ["./react-vendor-1.js", "./deep-1.js"] }),
      chunk("assets/deep-1.js", "d"),
      // 只被动态 import 引用(不在任何静态 imports 列表里)→ 不属于首屏闭包。
      chunk("assets/TaskboardView-1.js", "t"),
    ]);
    expect(closure.map((c) => c.fileName).sort()).toEqual([
      "assets/deep-1.js",
      "assets/main-1.js",
      "assets/react-vendor-1.js",
      "assets/shared-1.js",
    ]);
  });

  test("环状 import 边不死循环", () => {
    const closure = collectFirstScreenClosure([
      chunk("assets/main-1.js", "e", {
        isEntry: true,
        facadeModuleId: "/x/index.html",
        imports: ["./a-1.js"],
      }),
      chunk("assets/a-1.js", "a", { imports: ["./b-1.js"] }),
      chunk("assets/b-1.js", "b", { imports: ["./a-1.js"] }),
    ]);
    expect(closure).toHaveLength(3);
  });

  test("没有用户端入口(异常产物)返回空集而不是抛错", () => {
    expect(collectFirstScreenClosure([chunk("assets/admin-1.js", "", { isEntry: true })])).toEqual([]);
  });
});

describe("firstScreenBudgetReport", () => {
  const chunks: FirstScreenChunkLike[] = [
    chunk("assets/main-1.js", "e".repeat(512), {
      isEntry: true,
      facadeModuleId: "/x/index.html",
      imports: ["./big-1.js", "./small-1.js"],
    }),
    chunk("assets/big-1.js", "b".repeat(2048)),
    chunk("assets/small-1.js", "s".repeat(1024)),
  ];

  test("总量 = 入口 + 静态闭包的 gzip 求和;超预算时 overBudget", () => {
    const report = firstScreenBudgetReport(chunks, 4 * 1024, fakeGzip);
    // 512 + 2048 + 1024 = 3584
    expect(report.totalGzipBytes).toBe(3584);
    expect(report.closureChunkCount).toBe(3);
    expect(report.overBudget).toBe(false);
    expect(firstScreenBudgetReport(chunks, 2048, fakeGzip).overBudget).toBe(true);
  });

  test("top 降序;报错文案含闭包数、总量、预算与 top chunk 尺寸", () => {
    const report = firstScreenBudgetReport(chunks, 1024, fakeGzip);
    expect(report.top.map((t) => t.fileName)).toEqual([
      "assets/big-1.js",
      "assets/small-1.js",
      "assets/main-1.js",
    ]);
    const text = describeFirstScreenBudget(report);
    expect(text).toContain("3 个 chunk");
    expect(text).toContain("3.5KB");
    expect(text).toContain("1.0KB"); // 预算
    expect(text).toContain("assets/big-1.js");
    expect(text).toContain("2.0KB"); // big-1.js 尺寸
  });

  test("top 最多 8 条", () => {
    const many: FirstScreenChunkLike[] = [
      chunk("assets/main-1.js", "e", {
        isEntry: true,
        facadeModuleId: "/x/index.html",
        imports: Array.from({ length: 12 }, (_, i) => `./dep-${i}.js`),
      }),
      ...Array.from({ length: 12 }, (_, i) => chunk(`assets/dep-${i}.js`, "x")),
    ];
    const report = firstScreenBudgetReport(many, 1, fakeGzip);
    expect(report.top).toHaveLength(8);
    expect(report.closureChunkCount).toBe(13);
  });
});

function stripCommentsPreserveStrings(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < source.length) {
        const c = source[i]!;
        out += c;
        i += 1;
        if (c === "\\" && i < source.length) {
          out += source[i]!;
          i += 1;
        } else if (c === quote) {
          break;
        }
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i += 2;
      out += " ";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function isTypeOnlyBindingClause(clause: string): boolean {
  const trimmed = clause.trim();
  if (/^type\b/.test(trimmed)) return true;
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return true;
    const parts = inner.split(",").map((s) => s.trim()).filter(Boolean);
    return parts.length > 0 && parts.every((p) => /^type\s+/.test(p));
  }
  return false;
}

function extractStaticRelativeSpecifiers(source: string): string[] {
  const clean = stripCommentsPreserveStrings(source);
  const specifiers: string[] = [];
  const bareRe = /(?:^|[\n;])\s*import\s+["'](\.[^"']+)["']/g;
  for (const m of clean.matchAll(bareRe)) {
    if (m[1]) specifiers.push(m[1]);
  }
  const fromRe = /(?:^|[\n;])\s*(?:import|export)\s+([^;"']*?)\s+from\s+["'](\.[^"']+)["']/g;
  for (const m of clean.matchAll(fromRe)) {
    const clause = m[1] ?? "";
    const spec = m[2];
    if (!spec || isTypeOnlyBindingClause(clause)) continue;
    specifiers.push(spec);
  }
  return specifiers;
}

function resolveLocalModule(fromFile: string, specifier: string): string | null {
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    `${base}.mjs`,
    `${base}.js`,
    resolve(base, "index.ts"),
    resolve(base, "index.tsx"),
  ];
  for (const cand of candidates) {
    if (existsSync(cand) && statSync(cand).isFile()) return cand;
  }
  return null;
}

function walkStaticEntryGraph(entryFile: string): Map<string, string[]> {
  const parentOf = new Map<string, string[]>([[entryFile, [entryFile]]]);
  const queue = [entryFile];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const src = readFileSync(cur, "utf8");
    for (const spec of extractStaticRelativeSpecifiers(src)) {
      const target = resolveLocalModule(cur, spec);
      if (!target || parentOf.has(target)) continue;
      parentOf.set(target, [...(parentOf.get(cur) ?? []), target]);
      queue.push(target);
    }
  }
  return parentOf;
}

describe("findForbiddenFirstScreenModules", () => {
  test("拦截首屏静态闭包（含传递依赖）中的禁止模块，放行懒加载 chunk", () => {
    const hits = findForbiddenFirstScreenModules([
      chunk("assets/main-1.js", "e", {
        isEntry: true,
        facadeModuleId: "/repo/packages/web-react/index.html",
        imports: ["./shared-1.js"],
        moduleIds: [
          "/repo/packages/web-react/src/main.tsx",
          "/repo/packages/web-react/src/components/GlobalFileDropOverlay.tsx",
        ],
      }),
      chunk("assets/shared-1.js", "s", {
        moduleIds: [
          "/repo/packages/web-react/src/lib/desktopClientEnv.ts",
          "/repo/packages/web-react/src/components/ui/StatusPill.tsx",
          "/repo/packages/web-react/src/lib/api/desktopLazyImpl.ts",
        ],
      }),
      // 懒加载 chunk 允许包含全部这些模块，不应误报。
      chunk("assets/AuthenticatedWorkspace-1.js", "w", {
        moduleIds: [
          "/repo/packages/web-react/src/lib/desktopClientEnv.ts",
          "/repo/packages/web-react/src/components/ui/StatusPill.tsx",
          "/repo/packages/web-react/src/components/GlobalFileDropOverlay.tsx",
          "/repo/packages/web-react/src/lib/api/desktopLazyImpl.ts",
        ],
      }),
    ]);

    expect(hits.map((h) => h.ruleId).sort()).toEqual([
      "GlobalFileDropOverlay",
      "StatusPill",
      "desktopClientEnv",
      "lazyApiImpl",
    ]);
    const text = describeForbiddenFirstScreenModules(hits);
    expect(text).toContain("desktopClientDetect");
    expect(text).toContain("quietContext");
    expect(text).toContain("GlobalFileDropOverlay");
    expect(text).toContain("createLazyApiDomain");
  });

  test("真实源码防回流：从 src/main.tsx 出发的静态依赖闭包不得触达任何禁止回流模块", () => {
    const srcRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const mainEntry = resolve(srcRoot, "main.tsx");
    const graph = walkStaticEntryGraph(mainEntry);

    // 自证遍历器确实走通了真实入口静态链，避免空跑假绿。
    expect(graph.has(resolve(srcRoot, "AppShellGate.tsx"))).toBe(true);
    expect(graph.has(resolve(srcRoot, "lib/desktopClientDetect.ts"))).toBe(true);
    expect(graph.has(resolve(srcRoot, "components/ui/quietContext.tsx"))).toBe(true);
    expect(graph.has(resolve(srcRoot, "lib/api/desktopApi.ts"))).toBe(true);

    const leaked: string[] = [];
    for (const [mod, chain] of graph.entries()) {
      for (const rule of FORBIDDEN_FIRST_SCREEN_MODULES) {
        if (rule.match.test(mod)) {
          const shortChain = chain.map((p) => p.replace(`${srcRoot}/`, "")).join(" -> ");
          leaked.push(`[${rule.id}] ${shortChain} (${rule.hint})`);
        }
      }
    }
    expect(leaked).toEqual([]);
  });
});
