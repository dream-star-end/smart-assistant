import { Link2, ShieldCheck, SquarePen } from "lucide-react";
import { useCallback } from "react";
import { cn } from "../../lib/utils";
import { ZoomableImage } from "../assets/media";
import { Markdown } from "../sharedRenderers";
import { Button } from "../../components/ui";
import { blogAvatar } from "../../lib/blogLib";
import {
  BlogChips,
  BlogCover,
  type BlogImageSource,
  blogImageUrl,
  usePrivateImageUrl,
} from "../../lib/blog/blogPrimitives";

export { BlogChips, BlogCover, type BlogImageSource, blogImageUrl };

export function BlogImage({
  sha,
  alt,
  source,
}: {
  sha: string;
  alt: string;
  source: BlogImageSource;
}) {
  const { url, failed } = usePrivateImageUrl(source, sha);
  return (
    // Markdown 把图片放在 <p> 里:用 span 而不是 figure,避免非法嵌套。
    <span className="blog-figure">
      {url ? (
        <ZoomableImage
          src={url}
          alt={alt}
          imgClassName="blog-figure-img"
          thumbWidth={null}
          referrerPolicy="no-referrer"
          loading="lazy"
          readOnly
        />
      ) : (
        <span className="blog-figure-ph">{failed ? "图片加载失败" : "图片加载中…"}</span>
      )}
      {alt && <span className="blog-figcaption">{alt}</span>}
    </span>
  );
}

/** 正文渲染:发布后的详情与编辑器预览共用,保证「预览即发布效果」。 */
export function BlogProse({
  markdown,
  source,
  pending,
  compact = false,
}: {
  markdown: string;
  source: BlogImageSource;
  /** 编辑器里正在上传的图:占位 → 进度。键是 Markdown 里的占位 token。 */
  pending?: ReadonlyMap<string, number>;
  compact?: boolean;
}) {
  const renderImage = useCallback(
    (sha: string, image: { alt: string }) => <BlogImage sha={sha} alt={image.alt} source={source} />,
    [source],
  );
  // 上传中的占位符 `![上传中 xx%](uploading:<id>)` 不是合法图片,渲染成骨架块。
  const parts = splitUploading(markdown);
  return (
    <div className={cn("blog-prose", compact && "blog-prose-compact")}>
      {parts.map((part) =>
        part.kind === "text" ? (
          <Markdown key={`t${part.at}`} readOnly tutorialImage={renderImage}>
            {part.text}
          </Markdown>
        ) : (
          <div key={part.id} className="blog-figure">
            <span className="blog-figure-ph">图片上传中 {pending?.get(part.id) ?? 0}%</span>
          </div>
        ),
      )}
    </div>
  );
}

const UPLOADING_RE = /!\[[^\]\n]*\]\(uploading:([a-z0-9-]+)\)/g;

export function uploadingToken(id: string, name: string): string {
  return `![正在上传 ${name.replace(/[[\]\n]/g, " ")}](uploading:${id})`;
}

type ProsePart = { kind: "text"; text: string; at: number } | { kind: "uploading"; id: string };

function splitUploading(markdown: string): ProsePart[] {
  const out: ProsePart[] = [];
  let last = 0;
  for (const match of markdown.matchAll(UPLOADING_RE)) {
    const start = match.index ?? 0;
    if (start > last) out.push({ kind: "text", text: markdown.slice(last, start), at: last });
    out.push({ kind: "uploading", id: match[1]! });
    last = start + match[0].length;
  }
  if (last < markdown.length || out.length === 0) out.push({ kind: "text", text: markdown.slice(last), at: last });
  return out;
}

export function BlogAvatar({ name, size = 22 }: { name: string; size?: number }) {
  const avatar = blogAvatar(name);
  return (
    <span
      aria-hidden
      className="inline-grid shrink-0 place-items-center rounded-full border border-border font-semibold"
      style={{
        width: size,
        height: size,
        background: avatar.color,
        color: avatar.fg,
        fontSize: Math.round(size * 0.45),
      }}
    >
      {avatar.initial}
    </span>
  );
}

/** 详情底部操作栏：审核声明 + 复制链接 + 写下我的经验（直达编辑器）。 */
export function BlogArticleFooter({
  onCopyLink,
  onWrite,
}: {
  onCopyLink: () => void;
  onWrite: () => void;
}) {
  return (
    <div className="oc-surface-card mt-9 flex flex-col items-stretch justify-between gap-3 rounded-xl p-4 sm:flex-row sm:items-center sm:px-5">
      <div className="flex items-center gap-2 text-meta text-faint">
        <ShieldCheck size={15} className="shrink-0" aria-hidden />
        <span>本文已通过内容审核 · 观点仅代表作者</span>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" size="sm" shape="pill" className="max-sm:min-h-11 max-sm:flex-1" onClick={onCopyLink}>
          <Link2 size={14} aria-hidden /> 复制链接
        </Button>
        <Button variant="accent" size="sm" shape="pill" className="max-sm:min-h-11 max-sm:flex-1" onClick={onWrite}>
          <SquarePen size={14} aria-hidden /> 写下我的经验
        </Button>
      </div>
    </div>
  );
}

