import { describe, expect, test } from "vitest";
import {
  assertCoreInShellGate,
  collectShellStaticClosure,
  evaluateCoreInShellGate,
  forbidCoreInShellGate,
  formatCoreInShellGateError,
  isShellEntryChunk,
  matchForbiddenCoreModule,
  normalizeModulePath,
  SHELL_FIRST_SCREEN_BUDGET_BYTES,
  type ShellGateChunkLike,
} from "../forbidCoreInShellGate";

/** 心算型 gzip 替身：直接以源码长度模拟 gzip 字节。 */
const fakeGzip = (code: string) => code.length;

function makeChunk(
  fileName: string,
  extra: Partial<ShellGateChunkLike> = {},
): ShellGateChunkLike {
  return {
    type: "chunk",
    fileName,
    code: "",
    ...extra,
  };
}

describe("normalizeModulePath & matchForbiddenCoreModule", () => {
  test("规范化虚拟前缀、query 参数与 Windows 路径分隔符", () => {
    expect(normalizeModulePath("\0packages\\web-react\\src\\core\\store.ts?v=1")).toBe(
      "packages/web-react/src/core/store.ts",
    );
    expect(normalizeModulePath("./src/core/eventBus.ts#hash")).toBe("src/core/eventBus.ts");
  });

  test("精确命中 zustand / @tanstack/react-query / web-react/src/core/", () => {
    expect(
      matchForbiddenCoreModule("/repo/node_modules/zustand/esm/index.mjs")?.id,
    ).toBe("zustand");
    expect(
      matchForbiddenCoreModule(
        "/repo/node_modules/.pnpm/zustand@5.0.3_react@19.2.6/node_modules/zustand/esm/react.mjs",
      )?.id,
    ).toBe("zustand");
    expect(
      matchForbiddenCoreModule(
        "C:\\repo\\node_modules\\@tanstack\\react-query\\build\\modern\\useQuery.js",
      )?.id,
    ).toBe("tanstack-react-query");
    expect(
      matchForbiddenCoreModule(
        "/repo/node_modules/.pnpm/@tanstack+query-core@5.66.0/node_modules/@tanstack/query-core/index.js",
      )?.id,
    ).toBe("tanstack-react-query");
    expect(
      matchForbiddenCoreModule("/repo/packages/web-react/src/core/stores/chatStore.ts")?.id,
    ).toBe("web-react-core");
    expect(matchForbiddenCoreModule("src/core/index.ts")?.id).toBe("web-react-core");
  });

  test("防误报：不误伤 @openclaude/client-core、普通组件名与无关依赖", () => {
    expect(
      matchForbiddenCoreModule("/repo/packages/client-core/src/taskboardFeature.ts"),
    ).toBeNull();
    expect(
      matchForbiddenCoreModule("/repo/packages/client-core/src/core/reducer.ts"),
    ).toBeNull();
    expect(
      matchForbiddenCoreModule("/repo/packages/web-react/src/components/coreValues.tsx"),
    ).toBeNull();
    expect(
      matchForbiddenCoreModule("/repo/packages/web-react/src/lib/forbidCoreInShellGate.ts"),
    ).toBeNull();
    expect(
      matchForbiddenCoreModule("/repo/packages/web-react/src/admin/pages/systemEval/index.tsx"),
    ).toBeNull();
    expect(
      matchForbiddenCoreModule("/repo/node_modules/my-zustand-helper/index.js"),
    ).toBeNull();
  });
});

describe("isShellEntryChunk & collectShellStaticClosure", () => {
  test("仅识别用户端 index.html 入口并递归追踪静态 imports，忽略 dynamicImports 与 admin.html", () => {
    const main = makeChunk("assets/main-1.js", {
      isEntry: true,
      facadeModuleId: "/repo/packages/web-react/index.html",
      imports: ["./react-vendor-1.js", "./shared-1.js"],
      dynamicImports: ["./WorkspaceCore-1.js"],
    });
    const admin = makeChunk("assets/admin-1.js", {
      isEntry: true,
      facadeModuleId: "/repo/packages/web-react/admin.html",
      imports: ["./systemEval-1.js"],
    });
    const chunks: ShellGateChunkLike[] = [
      main,
      admin,
      makeChunk("assets/react-vendor-1.js"),
      makeChunk("assets/shared-1.js", { imports: ["./deep-1.js"] }),
      makeChunk("assets/deep-1.js"),
      makeChunk("assets/WorkspaceCore-1.js"),
      makeChunk("assets/systemEval-1.js"),
      { type: "asset", fileName: "assets/index.css" },
    ];

    expect(isShellEntryChunk(main)).toBe(true);
    expect(isShellEntryChunk(admin)).toBe(false);

    const closure = collectShellStaticClosure(chunks);
    expect(closure.map((n) => n.chunk.fileName)).toEqual([
      "assets/main-1.js",
      "assets/react-vendor-1.js",
      "assets/shared-1.js",
      "assets/deep-1.js",
    ]);
    expect(closure[3]?.importChain).toEqual([
      "assets/main-1.js",
      "assets/shared-1.js",
      "assets/deep-1.js",
    ]);
  });

  test("静态 import 存在环时安全终止不死循环", () => {
    const closure = collectShellStaticClosure([
      makeChunk("assets/main-1.js", {
        isEntry: true,
        facadeModuleId: "/repo/packages/web-react/index.html",
        imports: ["./a-1.js"],
      }),
      makeChunk("assets/a-1.js", { imports: ["./b-1.js"] }),
      makeChunk("assets/b-1.js", { imports: ["./a-1.js"] }),
    ]);
    expect(closure).toHaveLength(3);
  });
});

describe("forbidCoreInShellGate / evaluateCoreInShellGate 正反例验证", () => {
  test("正例：干净首屏闭包（<= 130 KiB）且核心库仅存于懒块与 admin 入口 → 通过", () => {
    const chunks: ShellGateChunkLike[] = [
      makeChunk("assets/main-clean.js", {
        isEntry: true,
        facadeModuleId: "/repo/packages/web-react/index.html",
        imports: ["./react-vendor.js", "./viewport-shared.js"],
        dynamicImports: ["./CoreWorkbench-lazy.js"],
        moduleIds: [
          "/repo/packages/web-react/src/main.tsx",
          "/repo/packages/web-react/src/App.tsx",
        ],
        code: "a".repeat(60 * 1024),
      }),
      makeChunk("assets/react-vendor.js", {
        moduleIds: ["/repo/node_modules/react/index.js"],
        code: "b".repeat(50 * 1024),
      }),
      makeChunk("assets/viewport-shared.js", {
        moduleIds: ["/repo/packages/client-core/src/taskboardFeature.ts"],
        code: "c".repeat(20 * 1024), // 总计恰好 130 KiB = 133,120 B
      }),
      // 动态懒块包含全部 3 类核心依赖且体积巨大（500 KiB），不影响首屏壳层
      makeChunk("assets/CoreWorkbench-lazy.js", {
        facadeModuleId: "/repo/packages/web-react/src/core/workbench.ts",
        moduleIds: [
          "/repo/node_modules/zustand/esm/index.mjs",
          "/repo/node_modules/@tanstack/react-query/build/modern/index.js",
          "/repo/packages/web-react/src/core/sessionStore.ts",
        ],
        code: "z".repeat(500 * 1024),
      }),
      // admin.html 独立入口即使含 zustand / systemEval 也不污染 index.html 首屏闭包
      makeChunk("assets/admin-entry.js", {
        isEntry: true,
        facadeModuleId: "/repo/packages/web-react/admin.html",
        imports: ["./systemEval-chunk.js"],
        moduleIds: [
          "/repo/packages/web-react/src/admin/admin.tsx",
          "/repo/node_modules/zustand/esm/index.mjs",
        ],
        code: "m".repeat(200 * 1024),
      }),
      makeChunk("assets/systemEval-chunk.js", {
        facadeModuleId: "/repo/packages/web-react/src/admin/pages/systemEval/index.tsx",
        moduleIds: ["/repo/packages/web-react/src/admin/pages/systemEval/SystemEvalView.tsx"],
        code: "e".repeat(16 * 1024),
      }),
    ];

    const result = evaluateCoreInShellGate(chunks, { gzipSize: fakeGzip, requireEntry: true });
    expect(result.passed).toBe(true);
    expect(result.entryFound).toBe(true);
    expect(result.entryFileName).toBe("assets/main-clean.js");
    expect(result.closureChunkCount).toBe(3);
    expect(result.violations).toEqual([]);
    expect(result.budget).toEqual({
      budgetBytes: SHELL_FIRST_SCREEN_BUDGET_BYTES,
      totalGzipBytes: 130 * 1024,
      overBudget: false,
    });
    expect(forbidCoreInShellGate(chunks)).toEqual([]);
    expect(() => assertCoreInShellGate(chunks, { gzipSize: fakeGzip })).not.toThrow();
  });

  test("反例 1：首屏入口直接静态引入 zustand → 阻断并指出精确导入链", () => {
    const chunks: ShellGateChunkLike[] = [
      makeChunk("assets/main-leak.js", {
        isEntry: true,
        facadeModuleId: "/repo/packages/web-react/index.html",
        modules: {
          "/repo/packages/web-react/src/main.tsx": {},
          "/repo/node_modules/zustand/esm/vanilla.mjs": {},
        },
      }),
    ];

    const violations = forbidCoreInShellGate(chunks);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      ruleId: "zustand",
      chunkFileName: "assets/main-leak.js",
      matchedSource: "moduleId",
      matchedTarget: "/repo/node_modules/zustand/esm/vanilla.mjs",
      importChain: ["assets/main-leak.js"],
    });
  });

  test("反例 2：首屏经多层静态传递吸入 @tanstack/react-query 与 web-react/src/core/ → 全部检出并抛出 [GATE-ERROR]", () => {
    const chunks: ShellGateChunkLike[] = [
      makeChunk("assets/main-1.js", {
        isEntry: true,
        facadeModuleId: "/repo/packages/web-react/index.html",
        imports: ["./bridge-1.js"],
      }),
      makeChunk("assets/bridge-1.js", {
        imports: ["./query-shared-1.js", "./core-state-1.js"],
      }),
      makeChunk("assets/query-shared-1.js", {
        moduleIds: ["/repo/node_modules/@tanstack/react-query/build/modern/QueryClientProvider.js"],
      }),
      makeChunk("assets/core-state-1.js", {
        facadeModuleId: "/repo/packages/web-react/src/core/eventBus.ts",
        moduleIds: ["/repo/packages/web-react/src/core/eventBus.ts"],
      }),
    ];

    const result = evaluateCoreInShellGate(chunks);
    expect(result.passed).toBe(false);
    expect(result.violations.map((v) => v.ruleId)).toEqual([
      "tanstack-react-query",
      "web-react-core",
    ]);
    expect(result.violations[0]?.importChain).toEqual([
      "assets/main-1.js",
      "assets/bridge-1.js",
      "assets/query-shared-1.js",
    ]);
    expect(result.violations[1]?.importChain).toEqual([
      "assets/main-1.js",
      "assets/bridge-1.js",
      "assets/core-state-1.js",
    ]);

    const message = formatCoreInShellGateError(result);
    expect(message).toContain("[GATE-ERROR] UI-SHELL-CORE-LEAK");
    expect(message).toContain("@tanstack/react-query");
    expect(message).toContain("web-react/src/core/");
    expect(message).toContain("assets/main-1.js -> assets/bridge-1.js -> assets/core-state-1.js");
    expect(() => assertCoreInShellGate(chunks)).toThrow(/UI-SHELL-CORE-LEAK/);
  });

  test("反例 3：仅有 chunkFileName（缺失 moduleIds）时兜底拦住 zustand / react-query vendor 块", () => {
    const chunks: ShellGateChunkLike[] = [
      makeChunk("assets/main-1.js", {
        isEntry: true,
        facadeModuleId: "/repo/packages/web-react/index.html",
        imports: ["./zustand-D8a9x.js", "./react-query-F2k1p.js"],
      }),
      makeChunk("assets/zustand-D8a9x.js"),
      makeChunk("assets/react-query-F2k1p.js"),
    ];

    const violations = forbidCoreInShellGate(chunks);
    expect(violations).toHaveLength(2);
    expect(violations.map((v) => [v.ruleId, v.matchedSource])).toEqual([
      ["zustand", "chunkFileName"],
      ["tanstack-react-query", "chunkFileName"],
    ]);
  });

  test("反例 4：无模块泄漏但首屏静态闭包超过 130 KiB 预算（133,121 B）→ 门禁失败", () => {
    const chunks: ShellGateChunkLike[] = [
      makeChunk("assets/main-1.js", {
        isEntry: true,
        facadeModuleId: "/repo/packages/web-react/index.html",
        imports: ["./vendor-1.js"],
        code: "x".repeat(30 * 1024),
      }),
      makeChunk("assets/vendor-1.js", {
        code: "y".repeat(100 * 1024 + 1),
      }),
    ];

    const result = evaluateCoreInShellGate(chunks, { gzipSize: fakeGzip });
    expect(result.violations).toEqual([]);
    expect(result.budget.totalGzipBytes).toBe(SHELL_FIRST_SCREEN_BUDGET_BYTES + 1);
    expect(result.budget.overBudget).toBe(true);
    expect(result.passed).toBe(false);
    expect(() => assertCoreInShellGate(chunks, { gzipSize: fakeGzip })).toThrow(
      /130\.0 KiB/,
    );
  });

  test("缺失 index.html 入口：默认安全空通过，requireEntry=true 时硬阻断", () => {
    const adminOnly: ShellGateChunkLike[] = [
      makeChunk("assets/admin-only.js", {
        isEntry: true,
        facadeModuleId: "/repo/packages/web-react/admin.html",
      }),
    ];

    const relaxed = evaluateCoreInShellGate(adminOnly);
    expect(relaxed.entryFound).toBe(false);
    expect(relaxed.passed).toBe(true);

    const strict = evaluateCoreInShellGate(adminOnly, { requireEntry: true });
    expect(strict.entryFound).toBe(false);
    expect(strict.passed).toBe(false);
    expect(() => assertCoreInShellGate(adminOnly, { requireEntry: true })).toThrow(
      /未找到用户端 index\.html 入口/,
    );
  });
});
