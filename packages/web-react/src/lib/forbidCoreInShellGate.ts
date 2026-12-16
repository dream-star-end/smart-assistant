/**
 * 首屏壳层（index.html 130 KiB 静态闭包）防内核泄漏纯函数守卫（V6.2 Wave 0 · Track 4）。
 *
 * 与 `firstScreenBudget.ts` / `forbidTaskboardEntryImport.ts` 保持同一模式：
 *   - 零 Node 依赖，纯函数可被浏览器 tsconfig 直接编译并在 Vitest 独立单测；
 *   - 后续接入 Vite `generateBundle` 时只需薄胶水即可在构建期硬拦：
 *     1) `index.html` 入口静态 `imports` 闭包绝不吸入 `zustand`、`@tanstack/react-query`
 *        或 `packages/web-react/src/core/`；
 *     2) 同步校核首屏静态闭包 gzip 总量不超过 `SHELL_FIRST_SCREEN_BUDGET_BYTES`（130 KiB）；
 *     3) `admin.html` 入口与通过 `dynamicImports` 懒加载的异步块不受本门限制。
 */

/** 首屏 index.html 静态闭包硬预算上限（130 KiB = 133,120 B，对齐 packages/web-react/budgets.json）。 */
export const SHELL_FIRST_SCREEN_BUDGET_BYTES = 130 * 1024;

export type ForbiddenCoreRuleId =
  | "zustand"
  | "tanstack-react-query"
  | "web-react-core";

export interface ForbiddenCoreRule {
  id: ForbiddenCoreRuleId;
  label: string;
  /** 命中规范化模块路径（统一 `/`、去 `\0` 与 `?query`）的正则。 */
  modulePattern: RegExp;
  /** 可选兜底：仅当产物清单缺失 moduleIds/modules 时，按 chunk 文件名识别。 */
  chunkFileNamePattern?: RegExp;
  rationale: string;
}

export interface ShellGateChunkLike {
  type: string;
  fileName: string;
  isEntry?: boolean;
  facadeModuleId?: string | null;
  /** 静态 import 边（会随 index.html modulepreload 一并拉入首屏闭包）。 */
  imports?: readonly string[];
  /** 动态 import() 边（按需懒加载，不计入首屏壳层闭包）。 */
  dynamicImports?: readonly string[];
  /** Rollup / Rolldown 产出的 chunk 内模块路径列表。 */
  moduleIds?: readonly string[];
  /** Rollup / Rolldown `OutputChunk.modules` 映射（键即模块路径）。 */
  modules?: Readonly<Record<string, unknown>>;
  /** 可选构建产物源码，配合 `gzipSize` 回调做 130 KiB 闭包体积校核。 */
  code?: string;
}

export interface ShellClosureNode {
  chunk: ShellGateChunkLike;
  /** 从 `index.html` 入口 chunk 抵达当前 chunk 的最短静态 import 链。 */
  importChain: string[];
}

export interface CoreInShellViolation {
  ruleId: ForbiddenCoreRuleId;
  ruleLabel: string;
  chunkFileName: string;
  matchedSource: "moduleId" | "facadeModuleId" | "chunkFileName";
  matchedTarget: string;
  importChain: string[];
  rationale: string;
}

export interface CoreInShellGateOptions {
  /** 首屏闭包 gzip 预算上限（默认 130 KiB = 133,120 bytes）。 */
  budgetBytes?: number;
  /** 注入 gzip 字节计算函数（如 `node:zlib` 的 `gzipSync(code).byteLength`），省略则跳过体积检查。 */
  gzipSize?: (code: string) => number;
  /** 是否要求构建产物必须包含 `index.html` 用户端入口 chunk（默认 false，对齐 firstScreenBudget）。 */
  requireEntry?: boolean;
  /** 追加自定义规则（默认只用 `FORBIDDEN_CORE_IN_SHELL_RULES`）。 */
  extraRules?: readonly ForbiddenCoreRule[];
}

export interface CoreInShellGateResult {
  passed: boolean;
  entryFound: boolean;
  entryFileName: string | null;
  closureChunkCount: number;
  closureFileNames: string[];
  violations: CoreInShellViolation[];
  budget: {
    budgetBytes: number;
    totalGzipBytes: number | null;
    overBudget: boolean;
  };
}

/**
 * 严禁进入 `index.html` 首屏静态闭包的 3 类内核依赖。
 *
 * 注意边界：
 * - `@openclaude/client-core`（`packages/client-core/src/...`）允许被首屏轻量复用，
 *   因此 `web-react-core` 规则严格限定在 `web-react/src/core/`（或无包前缀的 `src/core/`），
 *   绝不误伤 `packages/client-core/src/...`。
 */
export const FORBIDDEN_CORE_IN_SHELL_RULES: readonly ForbiddenCoreRule[] = [
  {
    id: "zustand",
    label: "zustand",
    modulePattern: /^(?:.*\/)?node_modules\/(?:[^/]+\/)*zustand(?:\/|$)|^zustand(?:\/|$)/i,
    chunkFileNamePattern: /(?:^|\/)zustand(?:[-._]|$)/i,
    rationale: "状态库 zustand 仅允许在懒加载核心域或独立新页使用，不得进入 index.html 130 KiB 首屏壳层",
  },
  {
    id: "tanstack-react-query",
    label: "@tanstack/react-query",
    modulePattern:
      /^(?:.*\/)?node_modules\/(?:[^/]+\/)*@tanstack\/(?:react-query|query-core)(?:\/|$)|^@tanstack\/(?:react-query|query-core)(?:\/|$)/i,
    chunkFileNamePattern: /(?:^|\/)(?:tanstack[-_]?react[-_]?query|react[-_]?query)(?:[-._]|$)/i,
    rationale: "@tanstack/react-query 仅允许按需异步加载，不得进入 index.html 130 KiB 首屏壳层",
  },
  {
    id: "web-react-core",
    label: "web-react/src/core/",
    modulePattern: /(?:^|\/)web-react\/src\/core(?:\/|$)|^src\/core(?:\/|$)/i,
    rationale: "packages/web-react/src/core/ 属于解耦后的领域内核，必须通过动态 import 隔离在首屏壳层之外",
  },
];

function basename(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] ?? path;
}

/** 规范化 Rollup/Rolldown 模块路径：统一 `/`、去前导 `\0` 虚拟前缀与 `?query`/`#hash`。 */
export function normalizeModulePath(moduleId: string): string {
  const withoutNull = moduleId.replace(/^\0+/, "");
  const withoutQuery = withoutNull.replace(/[?#].*$/, "");
  return withoutQuery.replace(/\\/g, "/").replace(/^\.\//, "");
}

/** 判断 chunk 是否为用户端 `index.html` 首屏入口（排除 `admin.html` 与非入口 chunk）。 */
export function isShellEntryChunk(chunk: ShellGateChunkLike): boolean {
  if (chunk.type !== "chunk" || !chunk.isEntry) return false;
  const id = `${chunk.fileName}\0${normalizeModulePath(chunk.facadeModuleId ?? "")}`;
  return /index\.html$/i.test(id) && !/admin/i.test(id);
}

/** 匹配单个模块 ID 是否命中禁用规则；命中返回对应规则，未命中返回 null。 */
export function matchForbiddenCoreModule(
  moduleId: string,
  rules: readonly ForbiddenCoreRule[] = FORBIDDEN_CORE_IN_SHELL_RULES,
): ForbiddenCoreRule | null {
  const normalized = normalizeModulePath(moduleId);
  if (!normalized) return null;
  for (const rule of rules) {
    if (rule.modulePattern.test(normalized)) return rule;
  }
  return null;
}

/** 匹配 chunk 文件名是否命中禁用规则（用于缺少 moduleIds 时的兜底检测）。 */
export function matchForbiddenCoreChunkFileName(
  fileName: string,
  rules: readonly ForbiddenCoreRule[] = FORBIDDEN_CORE_IN_SHELL_RULES,
): ForbiddenCoreRule | null {
  const normalized = normalizeModulePath(fileName);
  if (!normalized) return null;
  for (const rule of rules) {
    if (rule.chunkFileNamePattern?.test(normalized)) return rule;
  }
  return null;
}

/**
 * 收集 `index.html` 首屏入口的静态 import 闭包（BFS，含入口自身与最短导入链）。
 * 动态 `dynamicImports` 不遍历；`admin.html` 入口不遍历；循环边安全去重。
 */
export function collectShellStaticClosure(
  chunks: readonly ShellGateChunkLike[],
): ShellClosureNode[] {
  const onlyChunks = chunks.filter((item) => item.type === "chunk");
  const byBasename = new Map<string, ShellGateChunkLike[]>();
  for (const chunk of onlyChunks) {
    const base = basename(chunk.fileName);
    const list = byBasename.get(base);
    if (list) list.push(chunk);
    else byBasename.set(base, [chunk]);
  }

  const entry = onlyChunks.find(isShellEntryChunk);
  if (!entry) return [];

  const seen = new Set<string>([entry.fileName]);
  const root: ShellClosureNode = { chunk: entry, importChain: [entry.fileName] };
  const closure: ShellClosureNode[] = [root];
  const queue: ShellClosureNode[] = [root];

  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const imp of current.chunk.imports ?? []) {
      for (const dep of byBasename.get(basename(imp)) ?? []) {
        if (seen.has(dep.fileName)) continue;
        seen.add(dep.fileName);
        const node: ShellClosureNode = {
          chunk: dep,
          importChain: [...current.importChain, dep.fileName],
        };
        closure.push(node);
        queue.push(node);
      }
    }
  }

  return closure;
}

function collectChunkModuleIds(chunk: ShellGateChunkLike): string[] {
  const out = new Set<string>();
  for (const id of chunk.moduleIds ?? []) {
    if (id) out.add(id);
  }
  if (chunk.modules) {
    for (const id of Object.keys(chunk.modules)) {
      if (id) out.add(id);
    }
  }
  return [...out];
}

/**
 * 评估首屏壳层闭包防泄漏门禁：检查 3 类核心依赖泄漏与可选 130 KiB gzip 预算。
 */
export function evaluateCoreInShellGate(
  chunks: readonly ShellGateChunkLike[],
  options: CoreInShellGateOptions = {},
): CoreInShellGateResult {
  const rules = options.extraRules?.length
    ? [...FORBIDDEN_CORE_IN_SHELL_RULES, ...options.extraRules]
    : FORBIDDEN_CORE_IN_SHELL_RULES;
  const budgetBytes = options.budgetBytes ?? SHELL_FIRST_SCREEN_BUDGET_BYTES;
  const closure = collectShellStaticClosure(chunks);
  const entryFound = closure.length > 0;
  const entryFileName = entryFound ? closure[0]!.chunk.fileName : null;

  const violations: CoreInShellViolation[] = [];
  const seenViolationKeys = new Set<string>();

  const pushViolation = (violation: CoreInShellViolation): void => {
    const key = `${violation.ruleId}\0${violation.chunkFileName}\0${violation.matchedTarget}`;
    if (seenViolationKeys.has(key)) return;
    seenViolationKeys.add(key);
    violations.push(violation);
  };

  for (const { chunk, importChain } of closure) {
    const matchedFileNameRule = matchForbiddenCoreChunkFileName(chunk.fileName, rules);
    if (matchedFileNameRule) {
      pushViolation({
        ruleId: matchedFileNameRule.id,
        ruleLabel: matchedFileNameRule.label,
        chunkFileName: chunk.fileName,
        matchedSource: "chunkFileName",
        matchedTarget: normalizeModulePath(chunk.fileName),
        importChain,
        rationale: matchedFileNameRule.rationale,
      });
    }

    if (chunk.facadeModuleId) {
      const matchedFacadeRule = matchForbiddenCoreModule(chunk.facadeModuleId, rules);
      if (matchedFacadeRule) {
        pushViolation({
          ruleId: matchedFacadeRule.id,
          ruleLabel: matchedFacadeRule.label,
          chunkFileName: chunk.fileName,
          matchedSource: "facadeModuleId",
          matchedTarget: normalizeModulePath(chunk.facadeModuleId),
          importChain,
          rationale: matchedFacadeRule.rationale,
        });
      }
    }

    for (const moduleId of collectChunkModuleIds(chunk)) {
      const matchedRule = matchForbiddenCoreModule(moduleId, rules);
      if (!matchedRule) continue;
      pushViolation({
        ruleId: matchedRule.id,
        ruleLabel: matchedRule.label,
        chunkFileName: chunk.fileName,
        matchedSource: "moduleId",
        matchedTarget: normalizeModulePath(moduleId),
        importChain,
        rationale: matchedRule.rationale,
      });
    }
  }

  let totalGzipBytes: number | null = null;
  let overBudget = false;
  if (options.gzipSize) {
    totalGzipBytes = closure.reduce(
      (sum, { chunk }) => sum + options.gzipSize!(chunk.code ?? ""),
      0,
    );
    overBudget = totalGzipBytes > budgetBytes;
  }

  const missingRequiredEntry = Boolean(options.requireEntry && !entryFound);

  return {
    passed: !missingRequiredEntry && violations.length === 0 && !overBudget,
    entryFound,
    entryFileName,
    closureChunkCount: closure.length,
    closureFileNames: closure.map((node) => node.chunk.fileName),
    violations,
    budget: {
      budgetBytes,
      totalGzipBytes,
      overBudget,
    },
  };
}

/** 快捷纯函数：返回所有进入 `index.html` 首屏静态闭包的违规项（空数组即通过）。 */
export function forbidCoreInShellGate(
  chunks: readonly ShellGateChunkLike[],
  options: CoreInShellGateOptions = {},
): CoreInShellViolation[] {
  return evaluateCoreInShellGate(chunks, options).violations;
}

/** 格式化门禁失败信息（对齐全仓 `[GATE-ERROR]` 规范）。 */
export function formatCoreInShellGateError(result: CoreInShellGateResult): string {
  const lines: string[] = [
    "[GATE-ERROR] UI-SHELL-CORE-LEAK at index.html static closure",
  ];
  if (!result.entryFound) {
    lines.push("  Violation : 未找到用户端 index.html 入口 chunk（requireEntry=true）");
  }
  for (const v of result.violations) {
    lines.push(
      `  Violation : [${v.ruleLabel}] leaked into ${v.chunkFileName} via ${v.importChain.join(" -> ")} (${v.matchedSource}: ${v.matchedTarget})`,
    );
  }
  if (result.budget.overBudget && result.budget.totalGzipBytes !== null) {
    const actualKb = (result.budget.totalGzipBytes / 1024).toFixed(1);
    const budgetKb = (result.budget.budgetBytes / 1024).toFixed(1);
    lines.push(
      `  Budget    : index.html closure (${result.closureChunkCount} chunks) gzip ${actualKb} KiB > ${budgetKb} KiB`,
    );
  }
  lines.push(
    "  Why       : index.html 首屏静态闭包受 130 KiB 预算与壳核分离铁律保护，禁止静态引入 zustand / @tanstack/react-query / packages/web-react/src/core/",
    "  How to Fix: 改为动态 import() 懒加载，或将共享轻量逻辑下沉至独立异步块",
  );
  return lines.join("\n");
}

/** 断言门禁通过；若发现核心泄漏或超出 130 KiB 预算，则抛结构化 `[GATE-ERROR]`。 */
export function assertCoreInShellGate(
  chunks: readonly ShellGateChunkLike[],
  options: CoreInShellGateOptions = {},
): CoreInShellGateResult {
  const result = evaluateCoreInShellGate(chunks, options);
  if (!result.passed) {
    throw new Error(formatCoreInShellGateError(result));
  }
  return result;
}
