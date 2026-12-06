import { Sparkles } from "lucide-react";
import { useState } from "react";
import { cn } from "../../lib/utils";

export interface ExpertAvatarProps {
  slug?: string;
  name: string;
  avatarUrl?: string | null;
  fallbackEmoji?: string | null;
  size?: number;
  shape?: "circle" | "rounded";
  className?: string;
}

const KNOWN_EXPERT_ASSET_SLUGS = new Set<string>([
  "main",
  "coding-assistant",
  "research-assistant",
  "office-assistant",
  "general-assistant",
  "auditor",
  "explorer",
  "personal-butler",
  "team-research",
  "team-engineering",
  "team-office",
  "team-review",
]);

const FALLBACK_PALETTE: readonly string[] = [
  "linear-gradient(135deg, hsl(156 54% 44%), hsl(172 58% 36%))",
  "linear-gradient(135deg, hsl(204 78% 48%), hsl(220 72% 46%))",
  "linear-gradient(135deg, hsl(234 66% 54%), hsl(256 62% 52%))",
  "linear-gradient(135deg, hsl(34 86% 50%), hsl(20 80% 46%))",
  "linear-gradient(135deg, hsl(268 62% 56%), hsl(290 54% 48%))",
  "linear-gradient(135deg, hsl(348 74% 54%), hsl(10 74% 52%))",
  "linear-gradient(135deg, hsl(178 60% 40%), hsl(196 68% 42%))",
];

const EMOJI_BACKDROP_PALETTE: readonly string[] = [
  "linear-gradient(135deg, color-mix(in srgb, hsl(156 58% 46%) 18%, var(--surface)), color-mix(in srgb, hsl(172 60% 42%) 28%, var(--surface)))",
  "linear-gradient(135deg, color-mix(in srgb, hsl(204 78% 52%) 18%, var(--surface)), color-mix(in srgb, hsl(220 72% 50%) 28%, var(--surface)))",
  "linear-gradient(135deg, color-mix(in srgb, hsl(234 68% 58%) 18%, var(--surface)), color-mix(in srgb, hsl(256 64% 56%) 28%, var(--surface)))",
  "linear-gradient(135deg, color-mix(in srgb, hsl(34 86% 52%) 20%, var(--surface)), color-mix(in srgb, hsl(20 80% 48%) 30%, var(--surface)))",
  "linear-gradient(135deg, color-mix(in srgb, hsl(268 62% 58%) 18%, var(--surface)), color-mix(in srgb, hsl(290 54% 52%) 28%, var(--surface)))",
  "linear-gradient(135deg, color-mix(in srgb, hsl(348 74% 56%) 18%, var(--surface)), color-mix(in srgb, hsl(10 74% 54%) 28%, var(--surface)))",
  "linear-gradient(135deg, color-mix(in srgb, hsl(178 60% 44%) 18%, var(--surface)), color-mix(in srgb, hsl(196 68% 46%) 28%, var(--surface)))",
];

function hashSeed(seed: string): number {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return hash;
}

function pickFallbackGradient(seed: string): string {
  return FALLBACK_PALETTE[hashSeed(seed) % FALLBACK_PALETTE.length];
}

function pickEmojiBackdrop(seed: string): string {
  return EMOJI_BACKDROP_PALETTE[hashSeed(seed) % EMOJI_BACKDROP_PALETTE.length];
}

function extractInitial(name: string): string {
  const cleaned = name.trim();
  if (!cleaned) return "";
  const first = Array.from(cleaned)[0] ?? "";
  return /[a-z]/i.test(first) ? first.toUpperCase() : first;
}

function resolveDefaultAssetUrl(slug?: string): string {
  if (!slug) return "";
  const normalized = slug.replace(/^team:/, "").trim();
  if (!normalized || !KNOWN_EXPERT_ASSET_SLUGS.has(normalized)) return "";
  return `/assets/experts/${normalized}.webp`;
}

/**
 * 全站共享专家头像原语（F0 `web-primitives`）：
 * 降级链：显式 `avatarUrl` > 内置定制插画（按内置 id 命中）> `fallbackEmoji`（柔和配色底居中）> 名称首字 > 矢量图标。
 */
export function ExpertAvatar({
  slug,
  name,
  avatarUrl,
  fallbackEmoji,
  size = 44,
  shape = "circle",
  className,
}: ExpertAvatarProps) {
  const explicitUrl = avatarUrl?.trim() || "";
  const defaultUrl = resolveDefaultAssetUrl(slug);
  const [failedUrls, setFailedUrls] = useState<string[]>([]);

  const resolvedUrl =
    explicitUrl && !failedUrls.includes(explicitUrl)
      ? explicitUrl
      : defaultUrl && !failedUrls.includes(defaultUrl)
        ? defaultUrl
        : "";

  const showImage = Boolean(resolvedUrl);
  const normalizedEmoji = fallbackEmoji?.trim() || "";
  const showEmoji = !showImage && Boolean(normalizedEmoji);
  const initial = extractInitial(name);
  const shapeClass = shape === "rounded" ? "rounded-xl" : "rounded-full";
  const fontSize = Math.max(11, Math.round(size * 0.42));
  const emojiSize = Math.max(13, Math.round(size * 0.52));
  const iconSize = Math.max(12, Math.round(size * 0.46));
  const avatarMode = showImage ? "image" : showEmoji ? "emoji" : initial ? "initial" : "icon";
  const backdropSeed = slug || name || normalizedEmoji || "expert";

  return (
    <span
      data-expert-avatar={slug || name}
      data-avatar-fallback={showImage ? "false" : "true"}
      data-avatar-mode={avatarMode}
      role={showImage ? undefined : "img"}
      aria-label={showImage ? undefined : name}
      style={{
        width: size,
        height: size,
        backgroundImage: showImage
          ? undefined
          : showEmoji
            ? pickEmojiBackdrop(backdropSeed)
            : pickFallbackGradient(backdropSeed),
      }}
      className={cn(
        "relative inline-flex shrink-0 select-none items-center justify-center overflow-hidden bg-hover leading-none ring-1 ring-inset ring-fg/10",
        shapeClass,
        !showImage && !showEmoji && "font-semibold text-white",
        className,
      )}
    >
      {showImage ? (
        <img
          src={resolvedUrl}
          alt={name}
          width={size}
          height={size}
          loading="lazy"
          decoding="async"
          onError={() =>
            setFailedUrls((prev) => (prev.includes(resolvedUrl) ? prev : [...prev, resolvedUrl]))
          }
          className="size-full object-cover"
        />
      ) : showEmoji ? (
        <span
          aria-hidden="true"
          data-testid="expert-avatar-emoji"
          className="leading-none"
          style={{ fontSize: emojiSize, lineHeight: 1 }}
        >
          {normalizedEmoji}
        </span>
      ) : initial ? (
        <span aria-hidden="true" style={{ fontSize, lineHeight: 1 }}>
          {initial}
        </span>
      ) : (
        <Sparkles size={iconSize} strokeWidth={1.85} aria-hidden="true" />
      )}
    </span>
  );
}
