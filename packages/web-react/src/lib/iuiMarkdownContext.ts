import { createContext, type ComponentType, type ReactNode } from "react";

export type IuiMarkdownProps = {
  children: string;
  bare?: boolean;
  readOnly?: boolean;
  blockImages?: boolean;
  signMedia?: boolean;
  live?: boolean;
  tutorialImage?: (sha256: string, image: { alt: string; title?: string }) => ReactNode;
};

export type IuiMarkdownRenderer = ComponentType<IuiMarkdownProps>;

/**
 * F1 依赖反转上下文（OCV5-1150）：打破 `MarkdownImpl -> iui/* -> Markdown -> MarkdownImpl` 22 文件环，
 * 同时避免 `web-domain-chat` 与 `web-domain-iui` 新增同层跨模块边。
 * `MarkdownImpl` 在渲染 `LazyIuiBlock` 时注入自身；`iui/*` 在无 Provider（独立挂载/单测）时回退轻量 GFM。
 */
export const IuiMarkdownRendererContext = createContext<IuiMarkdownRenderer | null>(null);
