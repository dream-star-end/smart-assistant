import type { ReactNode } from "react";
import { cn } from "../../lib/utils";
import type { Platform } from "./harmonyVideo";

export type PhoneModelId = "mate70" | "pura70" | "pixel9" | "s25ultra" | "iphone16pro" | "compact";

export type PhoneModelSpec = {
  id: PhoneModelId;
  label: string;
  shortLabel: string;
  brandHint: string;
  shellBg: string;
  rimClass: string;
  screenRadiusPx: number;
  cutout: "triple-hole" | "punch-hole" | "dynamic-island" | "none";
  sideButtonBg: string;
  padded: boolean;
};

export const PHONE_MODELS: readonly PhoneModelSpec[] = [
  {
    id: "mate70",
    label: "Mate 70 Pro",
    shortLabel: "Mate 70",
    brandHint: "曜金黑 · 鸿蒙旗舰",
    shellBg:
      "linear-gradient(155deg, var(--brand-obsidian-top), var(--brand-obsidian-bottom) 68%, var(--brand-obsidian-top))",
    rimClass: "ring-1 ring-white/15 shadow-pop",
    screenRadiusPx: 24,
    cutout: "triple-hole",
    sideButtonBg: "color-mix(in srgb, var(--brand-obsidian-top) 65%, var(--brand-silver))",
    padded: true,
  },
  {
    id: "pura70",
    label: "Pura 70 Ultra",
    shortLabel: "Pura 70",
    brandHint: "银霜白 · 极窄四等边",
    shellBg:
      "linear-gradient(155deg, var(--brand-ivory), color-mix(in srgb, var(--brand-silver) 55%, var(--brand-ivory)))",
    rimClass: "ring-1 ring-black/15 shadow-pop",
    screenRadiusPx: 24,
    cutout: "punch-hole",
    sideButtonBg: "var(--brand-silver)",
    padded: true,
  },
  {
    id: "pixel9",
    label: "Pixel 9 Pro",
    shortLabel: "Pixel 9",
    brandHint: "石墨黑 · 原生安卓",
    shellBg:
      "linear-gradient(160deg, color-mix(in srgb, var(--brand-obsidian-top) 80%, var(--color-project-ink)), var(--brand-obsidian-bottom))",
    rimClass: "ring-1 ring-white/12 shadow-pop",
    screenRadiusPx: 22,
    cutout: "punch-hole",
    sideButtonBg: "var(--color-project-ink)",
    padded: true,
  },
  {
    id: "s25ultra",
    label: "Galaxy S25 Ultra",
    shortLabel: "S25 Ultra",
    brandHint: "钛灰直角 · 宽屏视野",
    shellBg:
      "linear-gradient(155deg, color-mix(in srgb, var(--color-project-ink) 72%, var(--brand-silver)), var(--brand-obsidian-top))",
    rimClass: "ring-1 ring-white/15 shadow-pop",
    screenRadiusPx: 10,
    cutout: "punch-hole",
    sideButtonBg: "color-mix(in srgb, var(--color-project-ink) 50%, var(--brand-silver))",
    padded: true,
  },
  {
    id: "iphone16pro",
    label: "iPhone 16 Pro",
    shortLabel: "iPhone 16",
    brandHint: "原色钛金属 · 灵动岛",
    shellBg:
      "linear-gradient(155deg, color-mix(in srgb, var(--brand-silver) 62%, var(--brand-obsidian-top)), color-mix(in srgb, var(--color-project-ink) 78%, var(--brand-obsidian-bottom)))",
    rimClass: "ring-1 ring-white/20 shadow-pop",
    screenRadiusPx: 28,
    cutout: "dynamic-island",
    sideButtonBg: "color-mix(in srgb, var(--brand-silver) 75%, var(--color-project-ink))",
    padded: true,
  },
  {
    id: "compact",
    label: "无框紧凑",
    shortLabel: "无框",
    brandHint: "极简轻边 · 最大画面",
    shellBg: "transparent",
    rimClass: "ring-1 ring-border shadow-soft",
    screenRadiusPx: 12,
    cutout: "none",
    sideButtonBg: "transparent",
    padded: false,
  },
] as const;

export function getPhoneModel(id?: PhoneModelId): PhoneModelSpec {
  return PHONE_MODELS.find((item) => item.id === id) ?? PHONE_MODELS[0]!;
}

export function defaultPhoneModelForPlatform(platform: Platform): PhoneModelId {
  if (platform === "android") return "pixel9";
  if (platform === "ios") return "iphone16pro";
  return "mate70";
}

function parseAspectRatio(aspectRatio: string): number {
  const parts = aspectRatio.split("/").map((part) => Number.parseFloat(part.trim()));
  if (
    parts.length === 2 &&
    Number.isFinite(parts[0]) &&
    Number.isFinite(parts[1]) &&
    parts[0]! > 0 &&
    parts[1]! > 0
  ) {
    return parts[0]! / parts[1]!;
  }
  const single = Number.parseFloat(aspectRatio);
  return Number.isFinite(single) && single > 0 ? single : 720 / 1560;
}

type Props = {
  model: PhoneModelId;
  aspectRatio: string;
  expanded?: boolean;
  children: ReactNode;
};

export function PhoneDeviceFrame({ model, aspectRatio, expanded = false, children }: Props) {
  const spec = getPhoneModel(model);
  const ratio = parseAspectRatio(aspectRatio);
  const bezelPx = spec.padded ? (expanded ? 10 : 8) : 0;
  const sidePadPx = spec.padded ? 12 : 0;
  const maxHeightExpr = expanded ? "min(78dvh, 760px)" : "min(66dvh, 590px)";
  const maxFrameWidth = `calc(${maxHeightExpr} * ${ratio.toFixed(6)} + ${bezelPx * 2 + sidePadPx}px)`;
  const outerRadiusPx = spec.padded ? spec.screenRadiusPx + bezelPx : spec.screenRadiusPx;

  return (
    <div
      className="flex w-full min-w-0 select-none items-center justify-center"
      data-testid="phone-device-frame"
      data-phone-model={spec.id}
    >
      <div
        className={cn(
          "relative w-full transition-all duration-200",
          spec.padded ? "px-1.5 py-0.5" : "",
        )}
        style={{ maxWidth: maxFrameWidth }}
      >
        {/* Tactile hardware side buttons (decorative only, never intercept pointer events) */}
        {spec.padded && (
          <>
            <span
              aria-hidden
              className="pointer-events-none absolute right-0.5 top-[22%] h-10 w-1 rounded-r-sm"
              style={{ background: spec.sideButtonBg }}
            />
            <span
              aria-hidden
              className="pointer-events-none absolute right-0.5 top-[36%] h-7 w-1 rounded-r-sm"
              style={{ background: spec.sideButtonBg }}
            />
            <span
              aria-hidden
              className="pointer-events-none absolute left-0.5 top-[24%] h-8 w-1 rounded-l-sm"
              style={{ background: spec.sideButtonBg }}
            />
          </>
        )}

        {/* Metallic chassis with concentric outer corner radius */}
        <div
          className={cn(
            "relative w-full transition-all duration-200",
            spec.rimClass,
            spec.padded ? (expanded ? "p-2.5" : "p-2") : "p-0",
          )}
          style={{ borderRadius: outerRadiusPx, background: spec.shellBg }}
        >
          {/* Top earpiece slit */}
          {spec.padded && (
            <span
              aria-hidden
              className="pointer-events-none absolute top-1 left-1/2 h-0.5 w-10 -translate-x-1/2 rounded-full bg-black/40"
            />
          )}

          {/* Inner live screen aperture: exact aspect ratio clamped to both viewport height and rail width */}
          <div
            className="relative grid w-full overflow-hidden bg-black"
            style={{ aspectRatio, borderRadius: spec.screenRadiusPx }}
          >
            {children}

            {/* Non-blocking camera cutout overlay */}
            {spec.cutout === "triple-hole" && (
              <div
                aria-hidden
                className="pointer-events-none absolute top-2 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1.5 rounded-full bg-black/85 px-2.5 py-1 ring-1 ring-white/10"
              >
                <span className="h-1.5 w-1.5 rounded-full bg-white/15" />
                <span className="h-2 w-2 rounded-full bg-white/10 ring-1 ring-white/20" />
                <span className="h-1.5 w-1.5 rounded-full bg-white/15" />
              </div>
            )}
            {spec.cutout === "punch-hole" && (
              <span
                aria-hidden
                className="pointer-events-none absolute top-2.5 left-1/2 z-10 h-2.5 w-2.5 -translate-x-1/2 rounded-full bg-black/90 ring-1 ring-white/15"
              />
            )}
            {spec.cutout === "dynamic-island" && (
              <span
                aria-hidden
                className="pointer-events-none absolute top-2 left-1/2 z-10 h-4 w-16 -translate-x-1/2 rounded-full bg-black/95 ring-1 ring-white/10"
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
