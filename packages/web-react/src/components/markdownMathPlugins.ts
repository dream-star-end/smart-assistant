/**
 * 数学公式插件（remark-math + rehype-katex + katex.min.css）单例懒加载缓存。
 *
 * 绝大多数常规对话不含 LaTeX 公式；将该重依赖（~260 KB JS + ~24 KB CSS）移出
 * MarkdownImpl 静态闭包，仅在正文疑似包含数学定界符时按需异步拉取，加载完成后
 * 常驻内存同步复用（复刻 Markdown.tsx 的无闪烁加载模式）。
 */
import type rehypeKatexType from "rehype-katex";
import type remarkMathType from "remark-math";

export type MarkdownMathPlugins = {
  readonly remarkMath: typeof remarkMathType;
  readonly rehypeKatex: typeof rehypeKatexType;
};

let cachedMathPlugins: MarkdownMathPlugins | null = null;
let pendingMathPlugins: Promise<MarkdownMathPlugins> | null = null;

/** 快速初筛：正文是否可能包含数学定界符（`$`、`\\(`、`\\[`）。 */
export function mayContainMath(source: string): boolean {
  return source.includes("$") || source.includes("\\(") || source.includes("\\[");
}

/** 同步读取已加载的数学插件；尚未加载时返回 null。 */
export function getLoadedMathPlugins(): MarkdownMathPlugins | null {
  return cachedMathPlugins;
}

/** 单例异步加载 remark-math + rehype-katex + katex.min.css；失败时清空在途 Promise 允许重试。 */
export function loadMathPlugins(): Promise<MarkdownMathPlugins> {
  if (cachedMathPlugins) return Promise.resolve(cachedMathPlugins);
  if (!pendingMathPlugins) {
    pendingMathPlugins = Promise.all([
      import("remark-math"),
      import("rehype-katex"),
      import("katex/dist/katex.min.css"),
    ]).then(
      ([remarkMathMod, rehypeKatexMod]) => {
        const loaded: MarkdownMathPlugins = {
          remarkMath: remarkMathMod.default,
          rehypeKatex: rehypeKatexMod.default,
        };
        cachedMathPlugins = loaded;
        return loaded;
      },
      (err: unknown) => {
        pendingMathPlugins = null;
        throw err;
      },
    );
  }
  return pendingMathPlugins;
}
