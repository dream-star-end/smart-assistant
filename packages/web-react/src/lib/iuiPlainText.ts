/**
 * Intelligent UI 组件的 Markdown 版本按需加载（F1 `web-lib`）。
 *
 * 入口里用到它的地方(消息动作条的复制 / 朗读、会话导出、分享长图)只引这个小模块,不静态引
 * `components/iui/toMarkdown`(它带着 schema 和公式解析器,会进首屏预算)。不含 ```ui / ~~~ui
 * 的文本原样返回、不触发加载;含的时候通过应用入口(F5 `appLazyViews.tsx`)注入的
 * 懒加载器按需载入转换器,彻底斩断 F1/F2 → F4 `web-domain-iui` 向上依赖。
 */
import { useEffect, useState } from "react";
import { neutralizeUiFenceLanguagesForRender } from "./uiFence";

export type UiToMarkdown = (text: string, streaming?: boolean, options?: { systemActionReferences?: "preserve" | "plain" }) => string;
export type UiToMarkdownLoader = () => Promise<UiToMarkdown>;

let registeredLoader: UiToMarkdownLoader | null = null;
let loaded: UiToMarkdown | null = null;
let loading: Promise<UiToMarkdown> | null = null;

/** 由 F5 应用入口或测试基建注册懒加载转换器（控制反转，保持 F1 零向上依赖）。 */
export function registerUiToMarkdownLoader(loader: UiToMarkdownLoader): void {
  registeredLoader = loader;
}

/** 与 uiFencesToMarkdown 的快速路径同一判定。 */
export function hasUiFence(text: string): boolean {
  return text.includes("```ui") || text.includes("~~~ui") || /(?:`{3,}|~{3,})[ \t]*openui\b/i.test(text);
}

export function loadUiToMarkdown(): Promise<UiToMarkdown> {
  if (loaded) return Promise.resolve(loaded);
  if (!registeredLoader) {
    return Promise.reject(new Error("UI-to-Markdown loader has not been registered"));
  }
  const loader = registeredLoader;
  loading ??= loader().then(
    (fn) => {
      loaded = fn;
      return fn;
    },
    (err: unknown) => {
      // 懒块加载失败(断网 / 发版换了 chunk 名):下次再试,不把失败缓存住。
      loading = null;
      throw err;
    },
  );
  return loading;
}

/** A standalone Markdown import can be preloaded without the application shell. */
export function preloadUiToMarkdown() {
  return registeredLoader ? loadUiToMarkdown() : undefined;
}

/** Markdown rendering needs the full conversion contract, including read-only
 * system action handling. Suspend rather than expose raw interactive fences. */
export function renderUiFences(...args: Parameters<UiToMarkdown>): string {
  // Markdown decodes entity-encoded info strings; the copy/export fast path is unsafe here.
  if (!/`{3,}|~{3,}/.test(args[0])) return args[0];
  // Standalone embeds may have no F5 shell. Preserve ordinary code and keep UI inert.
  if (!registeredLoader) return neutralizeUiFenceLanguagesForRender(args[0]);
  if (!loaded) throw loadUiToMarkdown();
  return loaded(...args);
}

/** 同步取值:转换器还没加载到时返回原文。 */
export function uiPlainTextNow(text: string): string {
  if (!hasUiFence(text)) return text;
  return loaded ? loaded(text) : text;
}

/** 异步取值(导出用):等转换器加载;加载失败时退回原文,导出不因此失败。 */
export async function uiPlainText(text: string): Promise<string> {
  if (!hasUiFence(text)) return text;
  try {
    return (await loadUiToMarkdown())(text);
  } catch {
    return text;
  }
}

/** 组件里用:含组件块时触发加载,到了之后重渲染一次拿到 Markdown 版本。 */
export function useUiPlainText(text: string): string {
  const needs = hasUiFence(text);
  const [, setReady] = useState(0);
  useEffect(() => {
    if (!needs || loaded) return;
    let alive = true;
    loadUiToMarkdown().then(
      () => {
        if (alive) setReady((n) => n + 1);
      },
      () => {
        /* 留在原文;组件重新挂载或导出调用 uiPlainText 时再试(loading 已清空) */
      },
    );
    return () => {
      alive = false;
    };
  }, [needs]);
  return uiPlainTextNow(text);
}
