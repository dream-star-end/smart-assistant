import { CalendarClock, Clock3, CodeXml, FileText, type LucideIcon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { api } from "../../../lib/api";
import type { AuthSession, CommunityTutorialCategory, CommunityTutorialSummary } from "../../../lib/types";
import { cn } from "../../../lib/utils";
import { BLOG_PLACEHOLDER_GRADIENT, BLOG_PLACEHOLDER_INK, blogCategoryLabel } from "./blogLib";

const CATEGORY_ICON: Record<CommunityTutorialCategory, LucideIcon> = {
  coding: CodeXml,
  research: FileText,
  general: CalendarClock,
};

/**
 * 图片来源:公开文章走 /api/tutorial-embeds(只有已发布的引用可读);作者预览 / 管理员复核
 * 未发布的稿件时带 Bearer 读 /api/tutorials/images,转 object URL(<img> 带不上 Authorization)。
 * 编辑器里刚上传的图还没有服务端 URL 时,用本地压缩结果的 object URL(localUrls)。
 */
export type BlogImageSource =
  | { kind: "public" }
  | { kind: "private"; auth: AuthSession; localUrls?: ReadonlyMap<string, string> };

export function blogImageUrl(sha: string): string {
  return `/api/tutorial-embeds/${sha}`;
}

export function usePrivateImageUrl(
  source: BlogImageSource,
  sha: string | null,
): { url: string | null; failed: boolean } {
  const local = source.kind === "private" && sha ? source.localUrls?.get(sha) ?? null : null;
  const auth = source.kind === "private" ? source.auth : null;
  const [state, setState] = useState<{ url: string | null; failed: boolean }>({ url: null, failed: false });
  useEffect(() => {
    if (!auth || local || !sha) return;
    let cancelled = false;
    let objectUrl: string | null = null;
    setState({ url: null, failed: false });
    api
      .fetchTutorialImage(auth, sha)
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setState({ url: objectUrl, failed: false });
      })
      .catch(() => {
        if (!cancelled) setState({ url: null, failed: true });
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [auth, sha, local]);
  if (!sha) return { url: null, failed: false };
  if (source.kind === "public") return { url: blogImageUrl(sha), failed: false };
  if (local) return { url: local, failed: false };
  return state;
}

export function BlogChips({
  category,
  minutes,
  approx = false,
  children,
}: {
  category: CommunityTutorialCategory;
  minutes: number;
  approx?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="blog-chip blog-chip-accent">{blogCategoryLabel(category)}</span>
      <span className="blog-chip">
        <Clock3 size={12} aria-hidden />
        {approx ? `约 ${minutes} 分钟` : `${minutes} 分钟读完`}
      </span>
      {children}
    </div>
  );
}

const PUBLIC: BlogImageSource = { kind: "public" };

export function BlogCover({
  item,
  className,
  showChip = true,
  source = PUBLIC,
}: {
  item: Pick<CommunityTutorialSummary, "category" | "coverSha">;
  className?: string;
  showChip?: boolean;
  /** 未发布稿件(我的投稿)的封面要带 Bearer 读。 */
  source?: BlogImageSource;
}) {
  const Icon = CATEGORY_ICON[item.category] ?? FileText;
  const { url } = usePrivateImageUrl(source, item.coverSha ?? null);
  return (
    <div
      className={cn("blog-cover", className)}
      style={
        url
          ? { backgroundImage: `url(${url})` }
          : { background: BLOG_PLACEHOLDER_GRADIENT[item.category], color: BLOG_PLACEHOLDER_INK[item.category] }
      }
    >
      {showChip && <span className="blog-chip">{blogCategoryLabel(item.category)}</span>}
      {!url && <Icon size={36} strokeWidth={1.4} aria-hidden />}
    </div>
  );
}
