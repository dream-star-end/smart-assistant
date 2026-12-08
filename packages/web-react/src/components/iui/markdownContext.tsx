import { useContext } from "react";
import ReactMarkdown, { type Components, defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  IuiMarkdownRendererContext,
  type IuiMarkdownProps,
  type IuiMarkdownRenderer,
} from "../../lib/iuiMarkdownContext";

export { IuiMarkdownRendererContext, type IuiMarkdownProps, type IuiMarkdownRenderer };

const TUTORIAL_IMAGE_SRC_RE = /^tutorial-blob:([a-f0-9]{64})$/i;

function tutorialUrlTransform(url: string): string {
  if (TUTORIAL_IMAGE_SRC_RE.test(url)) return url;
  return defaultUrlTransform(url);
}

const SAFE_LINK_COMPONENTS: Partial<Components> = {
  a: ({ href, children }) =>
    typeof href === "string" && /^https?:\/\//i.test(href) ? (
      <a href={href} target="_blank" rel="noreferrer">
        {children}
      </a>
    ) : (
      <span>{children}</span>
    ),
};

function DefaultIuiMarkdown({ children, bare, blockImages, tutorialImage }: IuiMarkdownProps) {
  const components: Partial<Components> = {
    ...SAFE_LINK_COMPONENTS,
    img: ({ node: _node, ...props }) => {
      const src = typeof props.src === "string" ? props.src : "";
      if (tutorialImage) {
        const sha = TUTORIAL_IMAGE_SRC_RE.exec(src)?.[1];
        if (!sha) return <span className="text-faint">[{props.alt || "不支持的图片来源"}]</span>;
        return tutorialImage(sha, { alt: props.alt ?? "", title: props.title });
      }
      if (blockImages) return <span className="text-faint">[{props.alt || "图片"}]</span>;
      return <span className="text-faint">[{props.alt || "图片"}]</span>;
    },
  };
  const body = (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={components}
      urlTransform={tutorialImage ? tutorialUrlTransform : undefined}
    >
      {children}
    </ReactMarkdown>
  );
  return bare ? body : <div className="prose">{body}</div>;
}

export function useIuiMarkdownRenderer(): IuiMarkdownRenderer {
  return useContext(IuiMarkdownRendererContext) ?? DefaultIuiMarkdown;
}
