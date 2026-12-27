/**
 * Markdown 渲染重实现（react-markdown + remark-gfm + rehype-highlight + highlight.js）。
 *
 * 本模块是首屏代码分割的「重依赖边界」：被 components/Markdown.tsx 以 React.lazy()
 * 动态加载，故 react-markdown / highlight.js / unified 生态（约 600KB）全部落在按需
 * 异步 chunk，不进首屏 bundle。新增 markdown 重渲染相关依赖请加在本文件，勿回灌到
 * 同步路径。default export 为 React.lazy 约定。
 */
import { Check, ChevronDown, ChevronUp, Copy, PanelRightOpen } from "lucide-react";
import ReactMarkdown, { type Components, defaultUrlTransform } from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import "../styles/prose.css";
import {
  Children,
  cloneElement,
  createContext,
  isValidElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ComponentPropsWithoutRef,
  type ReactElement,
  type ReactNode,
} from "react";
import { isContainerPreviewUrl } from "@openclaude/protocol/containerPreview";
import { domainViews } from "../hooks/domainViews";
import { artifactDownloadPath } from "../lib/chat/artifactDownloadPath";
import { dispatchWorkbenchProjection, formatTableAsTsv } from "../lib/chat/inspectorState";
import { PRODUCT_CAPABILITIES } from "../lib/productCapabilities";
import { cn } from "../lib/utils";
import { SignedAudio, SignedFileCard, SignedImg, SignedVideo, ZoomableImage } from "./chat/media";
import { HtmlFileEmbed } from "./HtmlEmbed";
import { CodeBlock } from "./CodeBlock";
import { OptionsBlock, ChartBlock, HtmlPreview, MermaidBlock } from "./RichBlocks";
import { LazyBoundary } from "./ChunkErrorBoundary";
import { useToast } from "./ui";
import { createRetryableLazy } from "./ui/retryableLazy";
import { IuiMarkdownRendererContext } from "../lib/iuiMarkdownContext";
import { renderUiFences as uiFencesToMarkdown } from "../lib/iuiPlainText";
import { isNextBlockCode } from "../lib/nextBlock";
import { normalizeInlineUiFences } from "../lib/uiFence";
import { useIntelligentUiEnabled } from "../lib/intelligentUi";
import type { MarkdownProps } from "./Markdown";
import {
  getLoadedMathPlugins,
  loadMathPlugins,
  mayContainMath,
  type MarkdownMathPlugins,
} from "./markdownMathPlugins";
import { normalizeMathDelimiters, unclosedDisplayMathStart } from "./mathDelimiters";
import { MarkdownDetails, MarkdownSummary, prepareDetailsMarkdown, rehypeBareBreaks, rehypeDetails } from "./chat/markdownDetails";
import {
  cachedCodeLanguage,
  detectCodeLanguageLater,
  detectCodeLanguageNow,
  SYNC_DETECT_MAX_CHARS,
} from "../lib/codeLanguageDetect";

/** Intelligent UI 渲染器（含 50+ 组件与 121 KB iui.css）按需懒加载，普通文本/代码回复零下载。 */
const LazyIuiBlock = createRetryableLazy(() =>
  domainViews().iui().then((m) => ({ default: m.IuiBlock })),
);

const LazyOpenUiBlock = createRetryableLazy(() => domainViews().openui());

const IUI_LAZY_FALLBACK = (
  <div
    className="oc-iui my-2 rounded-xl border border-border/70 bg-surface/60 px-3 py-2.5 text-meta text-faint"
    data-iui="loading"
    aria-busy="true"
  >
    正在加载交互视图…
  </div>
);

/** 从(可能被 highlight 包成 span 的)code children 递归还原纯源码文本 —— mermaid/html 富块要原文。 */
function nodeText(node: ReactNode): string {
  if (node == null || node === false || node === true) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join("");
  const props = (node as { props?: { children?: ReactNode } }).props;
  return props?.children != null ? nodeText(props.children) : "";
}

// ── 媒体/文件内联嵌入（对齐现网 embedMediaUrls）────────────────────────────────
// 技能/工具常把生成或上传的文件写到容器 /home/agent/.openclaude/...，然后在正文里以
// **行内码**或**裸文本**写出绝对路径(如 `/home/agent/.openclaude/generated/x.jpeg` 或
// .../hello.txt)。默认 react-markdown 只当文本渲染 → 用户看到一串路径:图看不到、文件
// 没法下载。这里加 rehype 插件:把路径改写成媒体元素(img/video/audio)或可下载文件卡
// (filecard)，再交给 Signed* 组件经 /api/media-sign 签名(容器路径浏览器才取得到)。
// 两种来源都扫:① 行内 code(更明确,放宽到任意容器路径);② 纯文本(只认 openclaude
// 生成/上传目录 + /api/media,避免句子里普通 "/x" 误判)。
const IMG_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif"]);
const VIDEO_EXT = new Set(["mp4", "webm", "mov", "mkv"]);
const AUDIO_EXT = new Set(["mp3", "wav", "ogg", "m4a", "flac", "aac"]);

type EmbedTag = "img" | "video" | "audio" | "filecard";

const ARTIFACT_CONTAINER_PATH_RE = /^\/(?:home\/agent|root)\/\.openclaude\/(?:generated|uploads)\//;
/** 可签名的容器用户/临时目录前缀：避免把 `/etc/nginx/.../oc-v5-pool.disabled`、`/var/...`、`/opt/...` 等系统或远端路径误转成可下载文件卡。 */
const DOWNLOADABLE_CONTAINER_PATH_RE = /^\/(?:home\/agent|root|tmp)\//;
const SHELL_METACHAR_RE = /[\r\n;&|<>`$]/;
const SCRIPT_INVOCATION_RE = /\.(?:sh|bash|py|js|mjs|cjs|ts|rb|pl)\s+\S/i;

/** 规范化行内/裸路径候选(剥离可选 file:// 前缀与首尾空白/单双引号)。 */
function normalizeEmbedCandidate(raw: string): string {
  let s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  if (/^file:\/\/\//i.test(s)) {
    const stripped = s.slice("file://".length);
    if (ARTIFACT_CONTAINER_PATH_RE.test(stripped)) s = stripped;
  }
  return s;
}

/** 候选引用归类。媒体扩展名(容器路径/http/URL)→ 媒体标签;非媒体的容器可下载路径 → 文件下载卡;否则 null。 */
function classifyEmbed(raw: string): { tag: EmbedTag; src: string } | null {
  const s = normalizeEmbedCandidate(raw);
  if (!s || SHELL_METACHAR_RE.test(s)) return null;
  const isArtifactPath = ARTIFACT_CONTAINER_PATH_RE.test(s);
  const isContainerPath = s.startsWith("/") && !s.startsWith("//") && !s.startsWith("/api/");
  const isApiMedia = s.startsWith("/api/media");
  const isUrl = /^https?:\/\//i.test(s);
  // 普通路径不含空白;生成/上传交付路径允许文件名内含空格(如中文/英文带空格 .docx/.pdf/.zip),
  // 但仍拒绝明显命令串、目录路径与路径穿越。
  if (/\s/.test(s)) {
    if (!isArtifactPath) return null;
    if (SCRIPT_INVOCATION_RE.test(s) || /\s--?[A-Za-z]/.test(s)) return null;
  }
  if (isContainerPath) {
    if (s.endsWith("/")) return null;
    const withoutQuery = s.split("?")[0] ?? s;
    // 对齐后端 /api/media-sign 路径校验：拒绝路径段级 `..` / `.` 穿越及通配符（如 pc-ui-u1..u6-*.png），
    // 同时放行文件名内合法双点（如 report..final.png、2026..2027.pdf）。
    if (
      /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(withoutQuery) ||
      /[*?]/.test(withoutQuery) ||
      withoutQuery.split("/").some((seg) => seg === "." || seg === "..")
    ) {
      return null;
    }
  }
  const basename = (s.split("?")[0] ?? s).split("/").pop() ?? "";
  // 有效文件扩展名必须以字母开头(排除目录版本号如 v1.0 / run.2026),且前面有非空文件名。
  const m = /^.+?\.([a-z][a-z0-9]{0,9})$/i.exec(basename);
  if (!m) return null;
  const e = m[1].toLowerCase();
  const media = IMG_EXT.has(e) ? "img" : VIDEO_EXT.has(e) ? "video" : AUDIO_EXT.has(e) ? "audio" : null;
  if (media) return isContainerPath || isApiMedia || isUrl ? { tag: media, src: s } : null;
  // 非媒体:仅容器用户/临时目录路径 → 可下载文件卡(排除 /etc、/var、/opt 等系统或远端路径，http 保持普通超链接)。
  return isContainerPath && DOWNLOADABLE_CONTAINER_PATH_RE.test(s) ? { tag: "filecard", src: s } : null;
}

type HastNode = {
  type?: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

function hastText(node: HastNode): string {
  if (node.type === "text") return node.value || "";
  return (node.children || []).map(hastText).join("");
}

function isInlineCode(node: HastNode): boolean {
  const cls = node.properties?.className;
  const arr = Array.isArray(cls) ? cls : typeof cls === "string" ? [cls] : [];
  return !arr.some((c) => typeof c === "string" && c.startsWith("language-"));
}

function embedEl(tag: EmbedTag, src: string, rawCode?: string): HastNode {
  if (tag === "filecard")
    return {
      type: "element",
      tagName: "filecard",
      properties: {
        src,
        filename: src.split("/").pop() || "",
        variant: "inline",
        ...(rawCode ? { rawcode: rawCode } : {}),
      },
      children: [],
    };
  return {
    type: "element",
    tagName: tag,
    properties: tag === "img" ? { src, alt: "" } : { src, controls: true },
    children: [],
  };
}

/** 段落内独占一视觉行（独立段落或 <br> 分隔行）的 filecard 升格为 38px 紧凑交付条；与文字混排的保持 24px 行内胶囊。 */
function promoteStandaloneFilecards(kids: HastNode[]): void {
  const flush = (line: HastNode[]) => {
    const cards: HastNode[] = [];
    for (const item of line) {
      if (item.type === "element" && item.tagName === "filecard") {
        cards.push(item);
        continue;
      }
      if (item.type === "text" && !(item.value ?? "").trim()) continue;
      return;
    }
    for (const card of cards) {
      card.properties = { ...(card.properties ?? {}), variant: "card" };
    }
  };
  let line: HastNode[] = [];
  for (const child of kids) {
    if (child.type === "element" && child.tagName === "br") {
      flush(line);
      line = [];
    } else {
      line.push(child);
    }
  }
  flush(line);
}

// 纯文本只认 openclaude 生成/上传目录 + /api/media(收口,避免误判普通 "/path")。
// 允许中文文件名含全角括号等常见字符,但仍要求以有效字母扩展名结尾。
const TEXT_PATH_RE = /(?:\/(?:home\/agent|root)\/\.openclaude|\/api\/media)\/[^\s"'`<>，。、；：】」]+\.[A-Za-z][A-Za-z0-9]{0,9}/g;

function rehypeEmbedMedia() {
  return (tree: HastNode) => visit(tree);
  function visit(node: HastNode) {
    const kids = node.children;
    if (!Array.isArray(kids)) return;
    for (let i = 0; i < kids.length; i++) {
      const child = kids[i];
      // ① 行内 code(块级 ``` 在 <pre> 里、带 language- class 的不碰)。
      if (child.type === "element" && child.tagName === "code") {
        if (node.tagName !== "pre" && isInlineCode(child)) {
          const rawText = hastText(child);
          const classified = classifyEmbed(rawText);
          if (classified) kids[i] = embedEl(classified.tag, classified.src, rawText);
        }
        continue;
      }
      // 已有链接与围栏代码块不下钻：三反引号围栏一律保留 pre/code 与复制按钮，绝不替换为下载卡（与 ProcessDisclosure 一致，OCV5-865）。
      if (child.type === "element" && (child.tagName === "a" || child.tagName === "pre")) continue;
      // ② 纯文本:扫容器路径并切分插入媒体/文件元素。
      if (child.type === "text" && typeof child.value === "string") {
        const parts = splitText(child.value);
        if (parts) {
          kids.splice(i, 1, ...parts);
          i += parts.length - 1;
        }
        continue;
      }
      if (child.type === "element") visit(child);
    }
    if (node.tagName === "p") promoteStandaloneFilecards(kids);
  }
  function splitText(value: string): HastNode[] | null {
    TEXT_PATH_RE.lastIndex = 0;
    if (!TEXT_PATH_RE.test(value)) return null;
    TEXT_PATH_RE.lastIndex = 0;
    const out: HastNode[] = [];
    let last = 0;
    let m: RegExpExecArray | null = TEXT_PATH_RE.exec(value);
    while (m !== null) {
      const classified = classifyEmbed(m[0]);
      if (classified) {
        if (m.index > last) out.push({ type: "text", value: value.slice(last, m.index) });
        out.push(embedEl(classified.tag, classified.src));
        last = m.index + m[0].length;
      }
      m = TEXT_PATH_RE.exec(value);
    }
    if (out.length === 0) return null;
    if (last < value.length) out.push({ type: "text", value: value.slice(last) });
    return out;
  }
}

/** 表格排版(OCV5-817 / OCV5-1076)：表头保持不折行(keep-all + nowrap)保住列语义；正文与行内代码采用
 *  word-break:normal + overflow-wrap:break-word，避免 anywhere/break-all 把列 min-content 压成单字符
 *  导致多列表格在窄屏下被挤成逐字竖排；放不下时交由外层 .markdown-table-region 横向滚动承载。 */
const TABLE_CELL_CLASS =
  "[&_td]:[word-break:normal] [&_td]:[overflow-wrap:break-word] [&_th]:[word-break:keep-all] [&_th]:whitespace-nowrap " +
  "[&_td_a]:[overflow-wrap:break-word] [&_td_code]:[word-break:normal] [&_td_code]:[overflow-wrap:break-word]";

/** 表格超过 25 行时默认折叠为前 15 行（U5），底部给出中性胶囊展开条，不影响复制或投射完整内容。 */
export const TABLE_COLLAPSE_THRESHOLD = 25;
// limit-registered: web-markdown-table-collapse-rows
export const TABLE_COLLAPSE_VISIBLE_ROWS = 15;

type ReactElementWithChildren = ReactElement<{ children?: ReactNode }>;

function extractRowCellTexts(tr: ReactElementWithChildren): string[] {
  return Children.toArray(tr.props.children)
    .filter((cell): cell is ReactElementWithChildren => isValidElement<{ children?: ReactNode }>(cell))
    .map((cell) => nodeText(cell.props.children).trim());
}

function inspectMarkdownTable(children: ReactNode): {
  headers: string[];
  getRows: () => string[][];
  totalBodyRows: number;
  colCount: number;
  collapseChildren: () => ReactNode;
} {
  const childList = Children.toArray(children);
  let headers: string[] = [];
  let tbodyIndex = -1;
  let tbodyElement: ReactElementWithChildren | null = null;
  let bodyRowEls: ReactElementWithChildren[] = [];

  for (let i = 0; i < childList.length; i += 1) {
    const child = childList[i];
    if (!isValidElement<{ children?: ReactNode }>(child)) continue;
    if (child.type === "thead") {
      const headRows = Children.toArray(child.props.children).filter(
        (r): r is ReactElementWithChildren => isValidElement<{ children?: ReactNode }>(r),
      );
      if (headRows[0]) {
        headers = extractRowCellTexts(headRows[0]);
      }
    } else if (child.type === "tbody") {
      tbodyIndex = i;
      tbodyElement = child;
      bodyRowEls = Children.toArray(child.props.children).filter(
        (r): r is ReactElementWithChildren => isValidElement<{ children?: ReactNode }>(r),
      );
    }
  }

  // Copy and dock need every cell's text; painting a streamed row only needs the dimensions.
  const colCount = headers.length || (bodyRowEls[0] ? extractRowCellTexts(bodyRowEls[0]).length : 0);

  const collapseChildren = () => {
    if (tbodyIndex < 0 || !tbodyElement || bodyRowEls.length <= TABLE_COLLAPSE_VISIBLE_ROWS) {
      return children;
    }
    const slicedTbody = cloneElement(tbodyElement, undefined, bodyRowEls.slice(0, TABLE_COLLAPSE_VISIBLE_ROWS));
    return childList.map((item, idx) => (idx === tbodyIndex ? slicedTbody : item));
  };

  return {
    headers,
    getRows: () => bodyRowEls.map(extractRowCellTexts),
    totalBodyRows: bodyRowEls.length,
    colCount,
    collapseChildren,
  };
}

function MarkdownTable({
  children,
  className,
  live = false,
  dockable = true,
  ...props
}: ComponentPropsWithoutRef<"table"> & { live?: boolean; dockable?: boolean }) {
  const regionRef = useRef<HTMLElement>(null);
  const copyTimerRef = useRef<number | null>(null);
  const toast = useToast();
  // 提示只在表格**真的溢出**(scrollWidth > clientWidth)时出现;此前不溢出也常显,文案与实际不符。
  const [overflowing, setOverflowing] = useState(false);
  const [atEnd, setAtEnd] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const dismissHint = () => setDismissed(true);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  useEffect(() => {
    const region = regionRef.current;
    if (!region) return;
    const measure = () => {
      const ov = region.scrollWidth > region.clientWidth + 1;
      setOverflowing(ov);
      setAtEnd(!ov || region.scrollLeft + region.clientWidth >= region.scrollWidth - 2);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(region);
    return () => observer.disconnect();
  }, []);

  const tableInfo = useMemo(() => inspectMarkdownTable(children), [children]);
  const canCollapse = !live && tableInfo.totalBodyRows > TABLE_COLLAPSE_THRESHOLD;
  const isCollapsed = canCollapse && !expanded;
  const renderedChildren = isCollapsed ? tableInfo.collapseChildren() : children;
  const showHint = overflowing && !dismissed;

  const handleCopyTable = async () => {
    const tsv = formatTableAsTsv(tableInfo.headers, tableInfo.getRows());
    try {
      await navigator.clipboard.writeText(tsv);
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1500);
    } catch {
      toast("复制失败，请手动选中文本复制", "error");
    }
  };

  const handleDockTable = () => {
    const rows = tableInfo.getRows();
    const tsv = formatTableAsTsv(tableInfo.headers, rows);
    dispatchWorkbenchProjection({
      kind: "table",
      headers: tableInfo.headers,
      rows,
      copyText: tsv,
    });
  };

  return (
    <div className="markdown-table-wrap relative" data-table-collapsed={isCollapsed ? "true" : undefined}>
      {showHint && <p className="markdown-table-hint sm:hidden">表格可左右滑动查看更多</p>}
      {(tableInfo.colCount > 0 || tableInfo.totalBodyRows > 0) && (
        <div className="markdown-table-toolbar" data-testid="markdown-table-toolbar">
          <span className="markdown-table-meta">
            {tableInfo.totalBodyRows > 0
              ? `${tableInfo.totalBodyRows} 行 · ${tableInfo.colCount} 列`
              : `${tableInfo.colCount} 列`}
          </span>
          <div className="markdown-table-actions">
            <button
              type="button"
              onClick={() => void handleCopyTable()}
              aria-label="复制表格"
              title="复制完整表格"
              data-testid="markdown-table-copy"
              data-copied={copied ? "true" : undefined}
              className="markdown-table-action"
            >
              {copied ? (
                <Check size={13} strokeWidth={2} className="oc-check-pop" aria-hidden="true" />
              ) : (
                <Copy size={13} strokeWidth={1.65} aria-hidden="true" />
              )}
              <span>{copied ? "已复制" : "复制表格"}</span>
            </button>
            {dockable && (
              <button
                type="button"
                onClick={handleDockTable}
                aria-label="在工作台展开"
                title="在工作台展开完整表格"
                data-testid="markdown-table-dock-workbench"
                className="markdown-table-action"
              >
                <PanelRightOpen size={13} strokeWidth={1.65} aria-hidden="true" />
                <span className="hidden sm:inline">工作台</span>
              </button>
            )}
          </div>
        </div>
      )}
      <div className="relative">
        <section
          ref={regionRef}
          aria-label="Markdown 表格，可横向滚动"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: 横向滚动区必须可由键盘聚焦和滚动。
          tabIndex={0}
          className="markdown-table-region"
          data-overflowing={overflowing ? "true" : "false"}
          onPointerDown={dismissHint}
          onScroll={(e) => {
            dismissHint();
            const el = e.currentTarget;
            setAtEnd(el.scrollLeft + el.clientWidth >= el.scrollWidth - 2);
          }}
          onKeyDown={(event) => {
            if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) dismissHint();
          }}
        >
          <table {...props} className={cn(TABLE_CELL_CLASS, className)}>
            {renderedChildren}
          </table>
        </section>
        {overflowing && !atEnd && (
          <div
            aria-hidden="true"
            data-testid="markdown-table-fade"
            className="pointer-events-none absolute inset-y-px right-px w-8 rounded-r-md bg-gradient-to-l from-surface via-surface/75 to-transparent"
          />
        )}
        {isCollapsed && <div aria-hidden="true" className="markdown-table-collapsed-fade" />}
      </div>
      {canCollapse && (
        <div className="markdown-table-collapse-bar">
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            aria-expanded={expanded}
            data-testid="markdown-table-collapse-toggle"
            className="markdown-table-collapse-btn"
          >
            {isCollapsed ? (
              <>
                <ChevronDown size={13} strokeWidth={1.75} aria-hidden="true" />
                <span>展开全部 {tableInfo.totalBodyRows} 行</span>
              </>
            ) : (
              <>
                <ChevronUp size={13} strokeWidth={1.75} aria-hidden="true" />
                <span>收起表格</span>
              </>
            )}
          </button>
        </div>
      )}
    </div>
  );
}

// ── 流式光标(caret)────────────────────────────────────────────────────────────
// 光标作为 Markdown 块级容器之后的兄弟节点时,永远落在正文最后一行**下方**单独一行,「正在输入」
// 的视觉落点与文字脱节。这里用 rehype 把光标 span 注入到最后一个文本块(p / 标题 / 引用 / 列表末项
// / 表格末格)的末尾,与文字同一行;最后一块是代码块 / 图片等非文本块时,回退到块后单独一行。
const CARET_CLASS = [
  "caret-blink",
  "ml-0.5",
  "inline-block",
  "h-[1.05em]",
  "w-[3px]",
  "translate-y-[2.5px]",
  "rounded-full",
  "bg-accent",
  "align-baseline",
];
const CARET_INLINE_HOSTS = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "li", "td", "th"]);
const CARET_DESCEND_HOSTS = new Set(["blockquote", "ul", "ol", "table", "tbody", "thead", "tr"]);

function lastElementChild(node: HastNode): HastNode | null {
  const kids = node.children ?? [];
  for (let i = kids.length - 1; i >= 0; i--) {
    const kid = kids[i];
    if (kid.type === "element") return kid;
    // 非空白文本收尾(如 root 下直接的文本)→ 没有可下钻的元素
    if (kid.type === "text" && (kid.value ?? "").trim()) return null;
  }
  return null;
}

/** 找光标应内联进的宿主元素;找不到(末块是 pre / img / 富块等)返回 null。 */
export function findCaretHost(root: HastNode): HastNode | null {
  let node = lastElementChild(root);
  for (let depth = 0; node && depth < 8; depth++) {
    const tag = node.tagName ?? "";
    if (CARET_INLINE_HOSTS.has(tag)) {
      // li / td 里若还有块级子元素(松散列表的 <p> / 嵌套列表),继续下钻到最后一个文本块。
      const inner = lastElementChild(node);
      if (inner && (CARET_INLINE_HOSTS.has(inner.tagName ?? "") || CARET_DESCEND_HOSTS.has(inner.tagName ?? ""))) {
        node = inner;
        continue;
      }
      return node;
    }
    if (CARET_DESCEND_HOSTS.has(tag)) {
      node = lastElementChild(node);
      continue;
    }
    return null;
  }
  return null;
}

function caretElement(): HastNode {
  return {
    type: "element",
    tagName: "span",
    properties: { className: [...CARET_CLASS], ariaHidden: "true", dataLiveCaret: "true" },
    children: [],
  };
}

function rehypeLiveCaret() {
  return (tree: HastNode) => {
    const host = findCaretHost(tree);
    if (host) {
      host.children = [...(host.children ?? []), caretElement()];
      return;
    }
    // 回退:块后单独一行(.prose > :last-child 无下边距,不会撑出多余空白)。
    tree.children = [
      ...(tree.children ?? []),
      { type: "element", tagName: "p", properties: { dataLiveCaretFallback: "true" }, children: [caretElement()] },
    ];
  };
}

const TUTORIAL_IMAGE_SRC_RE = /^tutorial-blob:([a-f0-9]{64})$/;

/** 默认 urlTransform 会清掉未知协议;经验分享只为图片放行 `tutorial-blob:`。 */
function tutorialUrlTransform(url: string, key: string): string {
  if (key === "src" && TUTORIAL_IMAGE_SRC_RE.test(url)) return url;
  return defaultUrlTransform(url);
}

function hasMarkdownImage(children: ReactNode): boolean {
  return Children.toArray(children).some((child) => {
    if (!isValidElement<{ node?: { tagName?: string }; children?: ReactNode }>(child)) return false;
    return child.props.node?.tagName === "img" || hasMarkdownImage(child.props.children);
  });
}

const REMARK_PLUGINS_BASE = [remarkGfm];
const REHYPE_KATEX_OPTIONS = { strict: false, throwOnError: false, errorColor: "var(--danger)" } as const;

function buildMediaComponents({
  tutorialImage,
  signMedia,
  blockImages,
  readOnly,
}: Pick<MarkdownProps, "tutorialImage" | "signMedia" | "blockImages" | "readOnly">): Partial<Components> {
  if (tutorialImage) {
    return {
      img: ({ node: _node, ...props }) => {
        const src = typeof props.src === "string" ? props.src : "";
        const sha = TUTORIAL_IMAGE_SRC_RE.exec(src)?.[1];
        if (!sha) return <span className="text-faint">[{props.alt || "不支持的图片来源"}]</span>;
        return tutorialImage(sha, { alt: props.alt ?? "", title: props.title });
      },
    };
  }
  if (!signMedia && !blockImages) return {};
  return {
    img: ({ node: _node, ...props }) => {
      const src = typeof props.src === "string" ? props.src : "";
      if (blockImages) return <span className="text-faint">[{props.alt || "图片已隐藏"}]</span>;
      if (readOnly && /^(?:https?:)?\/\//i.test(src)) {
        return (
          <ZoomableImage
            src={src}
            alt={props.alt ?? ""}
            title={props.title}
            imgClassName="max-w-full rounded-lg border border-border"
            referrerPolicy="no-referrer"
            loading="lazy"
            readOnly
          />
        );
      }
      if (readOnly && !src.startsWith("/api/inbox-assets/")) {
        return <span className="text-faint">[{props.alt || "不支持的图片来源"}]</span>;
      }
      return <SignedImg {...props} readOnly={readOnly} />;
    },
    video: ({ node: _node, ...props }) => <SignedVideo {...props} />,
    audio: ({ node: _node, ...props }) => <SignedAudio {...props} />,
    filecard: ({
      src,
      filename,
      variant,
      rawcode,
    }: {
      src?: string;
      filename?: string;
      variant?: "inline" | "card";
      rawcode?: string;
    }) =>
      !readOnly && typeof src === "string" && /\/\.openclaude\/generated\/[^?#]+\.html?$/i.test(src) ? (
        <HtmlFileEmbed src={src} filename={filename} />
      ) : (
        <SignedFileCard
          src={src}
          filename={filename}
          variant={variant === "card" ? "card" : "inline"}
          fallbackCode={rawcode}
        />
      ),
  } as Partial<Components>;
}

function prepareMarkdownRenderSource(
  children: MarkdownProps["children"],
  {
    live,
    tutorialImage,
    iuiEnabled,
    readOnly,
  }: Pick<MarkdownProps, "live" | "tutorialImage" | "readOnly"> & { iuiEnabled: boolean },
): { rendered: string; token: string | null; heldMath: number } {
  if (typeof children !== "string") return { rendered: String(children ?? ""), token: null, heldMath: -1 };
  const heldMath = live ? unclosedDisplayMathStart(children) : -1;
  const trimmed = heldMath >= 0 ? children.slice(0, heldMath) : children;
  const fenced = tutorialImage
    ? trimmed
    : iuiEnabled
      ? normalizeInlineUiFences(trimmed)
      : uiFencesToMarkdown(trimmed, !!live, { systemActionReferences: readOnly ? "plain" : "preserve" });
  const prepared = prepareDetailsMarkdown(normalizeMathDelimiters(fenced), !!live);
  return { rendered: prepared.markdown, token: prepared.token, heldMath };
}

// Reuse a real parse only once its committed <code> has confirmed a plain, open
// column-zero fence. No placeholders or independent Markdown parser. An append
// inside that fence changes only the text node; all markup still goes through
// the normal parser on closure, edits, labelled fences or language detection.
type OpenCode = { source: string; start: number };
type CodeStream = {
  parsed: string;
  confirmed: { current: OpenCode | null };
  append: { start: number; text: string } | null;
};
const CodeStreamContext = createContext<CodeStream | null>(null);

function plainCodeText(source: string, start: number): string | null {
  if (start > 0 && source[start - 1] !== "\n") return null;
  if (!source.startsWith("```\n", start)) return null;
  const body = source.slice(start + 4);
  if (!body || body.includes("\r") || body.includes("\0") || body.includes("```")) return null;
  return body.endsWith("\n") ? body : body + "\n";
}

function useStreamedCode(children: ReactNode, start: number | undefined): ReactNode {
  const stream = useContext(CodeStreamContext);
  useEffect(() => {
    if (!stream || stream.append || start === undefined || typeof children !== "string") return;
    if (plainCodeText(stream.parsed, start) === children) {
      stream.confirmed.current = { source: stream.parsed, start };
    }
  }, [children, start, stream]);
  return stream?.append && stream.append.start === start ? stream.append.text : children;
}

function createCodeComponent({
  tutorialImage,
  readOnly,
  getLive,
  answerId,
  answerOffset = 0,
  iuiEnabled,
}: Pick<MarkdownProps, "tutorialImage" | "readOnly" | "answerId" | "answerOffset"> & { iuiEnabled: boolean; getLive: () => boolean | undefined }): Components["code"] {
  return function MarkdownCode({ className, children: parsed, node: _node, ...props }) {
    const label = /language-(\S+)/.exec(className || "")?.[1];
    const children = useStreamedCode(parsed, label ? undefined : _node?.position?.start.offset);
    const lang = label?.toLowerCase();
    const isBlock = className?.includes("language-") || String(children).includes("\n");
    const liveNow = getLive();
    if (isBlock && tutorialImage) {
      return (
        <CodeBlock language={label} live={liveNow} lineCount={countLines(children)} dockable={false}>
          <span className={className} {...props}>{children}</span>
        </CodeBlock>
      );
    }
    if (isBlock) {
      const raw = nodeText(children).replace(/\n$/, "");
      if (lang === "mermaid") return <MermaidBlock code={raw} />;
      if (lang === "chart") return <ChartBlock code={raw} />;
      if (lang === "openui" || lang === "openui-lang") {
        if (!iuiEnabled || readOnly) return <div className="text-meta text-muted">交互视图 · 请参考正文</div>;
        const start = _node?.position?.start.offset;
        const blockId = answerId && start !== undefined ? JSON.stringify([answerId, answerOffset + start]) : undefined;
        return (
          <LazyBoundary fallback={IUI_LAZY_FALLBACK}>
            <LazyOpenUiBlock blockId={blockId} code={raw} live={liveNow} />
          </LazyBoundary>
        );
      }
      if (lang === "ui") {
        if (isNextBlockCode(raw, !!liveNow)) return null;
        return (
          <IuiMarkdownRendererContext.Provider value={MarkdownImpl}>
            <LazyBoundary fallback={IUI_LAZY_FALLBACK}>
              <LazyIuiBlock code={raw} live={liveNow} readOnly={readOnly} />
            </LazyBoundary>
          </IuiMarkdownRendererContext.Provider>
        );
      }
      if (lang === "options") return <OptionsBlock code={raw} readOnly={readOnly} />;
      if (!readOnly && (lang === "html" || lang === "htmlpreview")) return <HtmlPreview code={raw} live={liveNow} />;
      return (
        <CodeBlock language={label} live={liveNow} lineCount={countRawLines(raw)} dockable={!readOnly}>
          <span className={className} {...props}>{children}</span>
        </CodeBlock>
      );
    }
    return <code className={className} {...props}>{children}</code>;
  };
}

function createAnchorComponent({ signMedia, readOnly }: Pick<MarkdownProps, "signMedia" | "readOnly">): Components["a"] {
  return function MarkdownAnchor({ children, href, node: _node, ...props }) {
    const containerLocal = typeof href === "string" && isContainerPreviewUrl(href);
    const artifactPath = signMedia && !readOnly ? artifactDownloadPath(href) : null;
    if (artifactPath) {
      const filename = artifactPath.split("/").pop();
      if (hasMarkdownImage(children)) {
        return <span className="inline-flex max-w-full flex-col items-start gap-1">{children}<SignedFileCard src={artifactPath} filename={filename} label={`下载 ${filename}`} /></span>;
      }
      return <SignedFileCard src={artifactPath} filename={filename} label={children} variant="inline" />;
    }
    if (readOnly && hasMarkdownImage(children)) {
      return (
        <span className="inline-flex max-w-full flex-col items-start gap-1">
          {children}
          {containerLocal ? (
            <a {...props} href={href} data-container-local-preview="true" data-product-feature={PRODUCT_CAPABILITIES.containerPreview.id} title="在容器内安全预览" className="text-xs">
              打开关联链接 · 容器预览
            </a>
          ) : (
            <a {...props} href={href} target="_blank" rel="noreferrer" className="text-xs">打开关联链接</a>
          )}
        </span>
      );
    }
    if (containerLocal) {
      return (
        <a {...props} href={href} data-container-local-preview="true" data-product-feature={PRODUCT_CAPABILITIES.containerPreview.id} title="在容器内安全预览">
          {children}
          <span className="ml-1 inline-flex rounded-full bg-accent-soft px-1.5 py-0.5 align-middle text-micro font-medium text-accent">容器预览</span>
        </a>
      );
    }
    if (typeof href === "string" && href.startsWith("#")) return <a {...props} href={href}>{children}</a>;
    return <a {...props} href={href} target="_blank" rel="noreferrer">{children}</a>;
  };
}

export default function MarkdownImpl({
  answerId,
  answerOffset,
  children,
  signMedia,
  live,
  caret,
  readOnly,
  blockImages,
  autoDetectCode = true,
  bare,
  tutorialImage,
}: MarkdownProps) {
  const liveRef = useRef(live);
  liveRef.current = live;
  const getLive = useCallback(() => liveRef.current, []);
  const detailsTokenRef = useRef<string | null>(null);
  const getDetailsToken = useCallback(() => detailsTokenRef.current, []);
  const [detectedCount, setDetectedCount] = useState(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const detectedRef = useRef(new Map<string, string | null>());
  const onPendingDetect = useCallback((text: string) => {
    void detectCodeLanguageLater(text).then((language) => {
      detectedRef.current.set(text, language);
      if (mountedRef.current) setDetectedCount((count) => count + 1);
    });
  }, []);
  const knownLanguage = useCallback((text: string) => detectedRef.current.get(text), []);
  const prefetchDetect = useCallback((text: string) => {
    void detectCodeLanguageLater(text);
  }, []);
  const iuiEnabled = useIntelligentUiEnabled();
  const components = useMemo<Components>(
    () => ({
      pre: ({ children }) => <>{children}</>,
      table: ({ node: _node, ...props }) => (
        <MarkdownTable {...props} live={getLive()} dockable={!readOnly && !tutorialImage} />
      ),
      details: ({ node: _node, ...props }) => <MarkdownDetails {...props} />,
      summary: ({ node: _node, ...props }) => <MarkdownSummary {...props} />,
      ...buildMediaComponents({ tutorialImage, signMedia, blockImages, readOnly }),
      code: createCodeComponent({ tutorialImage, readOnly, getLive, iuiEnabled, answerId, answerOffset }),
      a: createAnchorComponent({ signMedia, readOnly }),
    }),
    [signMedia, blockImages, readOnly, tutorialImage, getLive, iuiEnabled, answerId, answerOffset],
  );
  const prepared = prepareMarkdownRenderSource(children, { live, tutorialImage, iuiEnabled, readOnly });
  detailsTokenRef.current = prepared.token;
  const needsMath = typeof children === "string" && (prepared.heldMath >= 0 || mayContainMath(prepared.rendered));
  const [mathPlugins, setMathPlugins] = useState<MarkdownMathPlugins | null>(() => getLoadedMathPlugins());
  const activeMathPlugins = mathPlugins ?? getLoadedMathPlugins();
  useEffect(() => {
    if (!needsMath || activeMathPlugins) return;
    let cancelled = false;
    void loadMathPlugins().then(
      (loaded) => {
        if (!cancelled) setMathPlugins(loaded);
      },
      () => {
        // 数学插件 chunk 拉取失败时静默降级为原文展示，下次含公式渲染可自动重试。
      },
    );
    return () => {
      cancelled = true;
    };
  }, [needsMath, activeMathPlugins]);
  const useMath = needsMath && activeMathPlugins !== null;
  const remarkPlugins = useMemo(
    () => (useMath ? [remarkGfm, activeMathPlugins.remarkMath] : REMARK_PLUGINS_BASE),
    [useMath, activeMathPlugins],
  );
  const skipRichHighlight: SkipRichHighlightMode = tutorialImage ? false : readOnly ? "non-html" : "all";
  const rehypePlugins = useMemo(
    () => [
      rehypeBareBreaks,
      [rehypeDetails, { getToken: getDetailsToken }],
      [rehypeHighlightShared, {
        detect: autoDetectCode,
        onPendingDetect,
        knownLanguage,
        prefetchDetect: live && !autoDetectCode ? prefetchDetect : undefined,
        skipRichBlocks: skipRichHighlight,
      }],
      ...(useMath ? [[activeMathPlugins.rehypeKatex, REHYPE_KATEX_OPTIONS]] : []),
      ...(signMedia && !readOnly ? [rehypeEmbedMedia] : []),
      ...(caret ? [rehypeLiveCaret] : []),
    ] as ComponentProps<typeof ReactMarkdown>["rehypePlugins"],
    [autoDetectCode, getDetailsToken, onPendingDetect, knownLanguage, live, prefetchDetect, skipRichHighlight, useMath, activeMathPlugins, signMedia, readOnly, caret],
  );
  const confirmed = useRef<OpenCode | null>(null);
  const streaming = live && !autoDetectCode && !prepared.token && !needsMath && typeof children === "string";
  const previous = streaming ? confirmed.current : null;
  const nextCode = previous && prepared.rendered.startsWith(previous.source)
    ? plainCodeText(prepared.rendered, previous.start) : null;
  const append = previous && nextCode ? { start: previous.start, text: nextCode } : null;
  const parsed = append && previous ? previous.source : prepared.rendered;
  useEffect(() => {
    if (!streaming || confirmed.current?.source !== parsed) confirmed.current = null;
  }, [streaming, parsed]);
  const stream = streaming ? { parsed, confirmed, append } : null;
  const input = typeof children === "string" ? parsed : children;
  // A completed asynchronous language detection must still force a fresh parse.
  const markdown = useMemo(
    () => (
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        components={components}
        urlTransform={tutorialImage ? tutorialUrlTransform : undefined}
      >
        {input}
      </ReactMarkdown>
    ),
    [input, components, remarkPlugins, rehypePlugins, tutorialImage, detectedCount],
  );
  const body = (
    <>
      <CodeStreamContext.Provider value={stream}>{markdown}</CodeStreamContext.Provider>
      {prepared.heldMath >= 0 && (
        <p className="text-meta text-faint" data-math-pending="true">
          公式生成中…
        </p>
      )}
    </>
  );
  return bare ? body : <div className="prose">{body}</div>;
}

/**
 * rehype-highlight 每次被挂进处理器都会 `createLowlight(common)`:新建一个 highlight.js 实例,
 * 用到的语法全部重新编译。react-markdown 每次渲染都重建处理器,于是每个 delta、每次重渲都要
 * 重新编译语法(OCV5-421 实测是流式时的头号开销)。返回的转换函数只闭包了 lowlight,无每次运行的
 * 状态,按配置缓存复用即可。
 */
const highlightTransformers = new Map<string, ReturnType<typeof rehypeHighlight>>();
function sharedHighlight(options: Parameters<typeof rehypeHighlight>[0]) {
  const key = JSON.stringify(options ?? {});
  let transformer = highlightTransformers.get(key);
  if (!transformer) {
    transformer = rehypeHighlight(options);
    highlightTransformers.set(key, transformer);
  }
  return transformer;
}

type SkipRichHighlightMode = false | "non-html" | "all";

const RICH_NON_HTML_LANGS = new Set(["mermaid", "chart", "ui", "openui", "openui-lang", "options"]);
const RICH_ALL_LANGS = new Set(["mermaid", "chart", "ui", "openui", "openui-lang", "options", "html", "htmlpreview"]);

type HighlightOptions = {
  detect?: boolean;
  onPendingDetect?: (text: string) => void;
  /** 调用方已拿到的探测结论(优先于全局缓存)。 */
  knownLanguage?: (text: string) => string | null | undefined;
  /**
   * 不探测时(流式尾段)仍为已写完的大块无标注代码提前在后台探测,只进缓存、不改本次渲染;生成结束那一次渲染
   * 直接命中缓存上色。尾段最后一个节点可能是还没闭合的围栏,不预取。
   */
  prefetchDetect?: (text: string) => void;
  /** 跳过 mermaid/chart/ui/options/(非只读 html/htmlpreview) 富块的 highlight.js 无效分词。 */
  skipRichBlocks?: SkipRichHighlightMode;
};

function richBlockLanguage(node: HastNode): string | null {
  for (const value of codeClassNames(node) ?? []) {
    const name = String(value);
    if (name === "no-highlight" || name === "nohighlight") return null;
    if (name.startsWith("language-")) return name.slice(9).toLowerCase();
    if (name.startsWith("lang-")) return name.slice(5).toLowerCase();
  }
  return null;
}

function collectSkippedRichBlocks(tree: HastNode, mode: SkipRichHighlightMode): { node: HastNode; classes: unknown[] }[] {
  if (!mode) return [];
  const skipSet = mode === "all" ? RICH_ALL_LANGS : RICH_NON_HTML_LANGS;
  const skipped: { node: HastNode; classes: unknown[] }[] = [];
  const walk = (node: HastNode, parent: HastNode | null) => {
    if (node.type === "element" && node.tagName === "code" && parent?.type === "element" && parent.tagName === "pre") {
      const lang = richBlockLanguage(node);
      if (lang && skipSet.has(lang)) {
        const classes = codeClassNames(node) ?? [];
        node.properties = { ...node.properties, className: [...classes, "no-highlight"] };
        skipped.push({ node, classes });
      }
    }
    for (const child of node.children ?? []) walk(child, node);
  };
  walk(tree, null);
  return skipped;
}

function restoreSkippedRichBlocks(skipped: { node: HastNode; classes: unknown[] }[]): void {
  for (const item of skipped) {
    item.node.properties = { ...item.node.properties, className: item.classes };
  }
}

/**
 * 高亮插件。有标注的代码块照常交给 rehype-highlight（富块语言提前跳过分词）；无标注的块(detect 开时)由
 * lib/codeLanguageDetect 定语言(OCV5-422):已知或小块 → 按该语言高亮一次,与 rehype-highlight 自带探测选中该语言
 * 时的输出相同(类名 hljs、language-x);都不像(null)→ 借 plaintext 跳过探测,再还原成「自动探测无结果」的样子
 * (只加 hljs,正文原样);大块且还没探测过 → 本次按不探测渲染(与流式尾段相同的纯文本代码块),交给 onPendingDetect
 * 分片探测,结果出来后调用方重渲一次上色。attacher 每次渲染都会被调用(react-markdown 每次重建处理器),所以回调按本次渲染闭包。
 */
function rehypeHighlightShared({
  detect = false,
  onPendingDetect,
  knownLanguage,
  prefetchDetect,
  skipRichBlocks = false,
}: HighlightOptions = {}) {
  const base = sharedHighlight({ detect: false });
  if (!detect && !prefetchDetect && !skipRichBlocks) return base;
  return (tree: Parameters<typeof base>[0], file: Parameters<typeof base>[1]) => {
    const root = tree as unknown as HastNode;
    const skipped = collectSkippedRichBlocks(root, skipRichBlocks);
    try {
      if (!detect) {
        if (prefetchDetect) {
          const tail = lastTextNode(root);
          for (const node of unlabelledCodeBlocks(root)) {
            if (tail && containsNode(node, tail)) continue; // 正文以它结尾:可能还没闭合
            const text = hastText(node);
            if (text.length > SYNC_DETECT_MAX_CHARS && cachedCodeLanguage(text) === undefined) prefetchDetect(text);
          }
        }
        base(tree, file);
        return;
      }
      const blocks = unlabelledCodeBlocks(root).map((node) => {
        const text = hastText(node);
        const classes = codeClassNames(node) ?? [];
        let language = knownLanguage?.(text);
        if (language === undefined) language = cachedCodeLanguage(text);
        if (language === undefined && text.length <= SYNC_DETECT_MAX_CHARS) language = detectCodeLanguageNow(text);
        if (language === undefined) onPendingDetect?.(text);
        node.properties = { ...node.properties, className: [...classes, `language-${language ?? "plaintext"}`] };
        return { node, language, classes, children: node.children };
      });
      base(tree, file);
      for (const block of blocks) {
        if (typeof block.language === "string") continue;
        block.node.children = block.children;
        block.node.properties = {
          ...block.node.properties,
          className: block.language === null ? ["hljs", ...block.classes.filter((name) => name !== "hljs")] : block.classes,
        };
      }
    } finally {
      restoreSkippedRichBlocks(skipped);
    }
  };
}

/** 文档顺序上最后一个非空白文本节点。 */
function lastTextNode(node: HastNode): HastNode | null {
  if (node.type === "text") return (node.value ?? "").trim() ? node : null;
  const children = node.children ?? [];
  for (let i = children.length - 1; i >= 0; i--) {
    const found = lastTextNode(children[i]!);
    if (found) return found;
  }
  return null;
}

function containsNode(root: HastNode, target: HastNode): boolean {
  return root === target || (root.children ?? []).some((child) => containsNode(child, target));
}

function codeClassNames(node: HastNode): unknown[] | null {
  const list = node.properties?.className;
  return Array.isArray(list) ? list : null;
}

function hasLanguageClass(node: HastNode): boolean {
  return (codeClassNames(node) ?? []).some((value) => {
    const name = String(value);
    return name === "no-highlight" || name === "nohighlight" || name.startsWith("lang-") || name.startsWith("language-");
  });
}

function unlabelledCodeBlocks(tree: HastNode): HastNode[] {
  const found: HastNode[] = [];
  const walk = (node: HastNode, parent: HastNode | null) => {
    if (node.type === "element" && node.tagName === "code" && parent?.type === "element" && parent.tagName === "pre") {
      if (!hasLanguageClass(node)) found.push(node);
    }
    for (const child of node.children ?? []) walk(child, node);
  };
  walk(tree, null);
  return found;
}

/** 代码块行数(highlight 之后 children 是 span 树,取原文数换行)。 */
function countLines(children: ReactNode): number {
  return countRawLines(nodeText(children).replace(/\n$/, ""));
}

function countRawLines(text: string): number {
  let n = 1;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) n++;
  return n;
}
