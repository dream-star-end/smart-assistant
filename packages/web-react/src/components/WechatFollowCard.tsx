import { useCallback, useEffect, useRef, useState } from "react";
import { cn } from "../lib/utils";
import { IconButton, Popover, PopoverContent, PopoverTrigger } from "./ui";

export type WechatMpInfo = {
  name: string;
  qrSrc: string;
  tagline: string;
};

/** 微信双气泡极简轮廓图标，随 currentColor 自动适配明暗主题。 */
export function WechatGlyph({ size = 16, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M9.5 4.5c-3.87 0-7 2.6-7 5.8 0 1.82 1.02 3.44 2.61 4.5l-.66 2.1 2.38-1.18c.83.24 1.73.38 2.67.38.31 0 .62-.02.92-.05" />
      <path d="M15.2 9.5c-3.2 0-5.8 2.18-5.8 4.88 0 2.7 2.6 4.87 5.8 4.87.77 0 1.5-.13 2.18-.36l1.97.98-.55-1.73c1.33-.88 2.2-2.24 2.2-3.76 0-2.7-2.6-4.88-5.8-4.88Z" />
      <circle cx="7.2" cy="9.2" r="0.7" fill="currentColor" stroke="none" />
      <circle cx="11.4" cy="9.2" r="0.7" fill="currentColor" stroke="none" />
      <circle cx="13.4" cy="13.9" r="0.65" fill="currentColor" stroke="none" />
      <circle cx="17" cy="13.9" r="0.65" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** 强制纯白静音区画框，确保暗色模式下微信扫码同样秒识别。 */
function WechatQrImage({
  name,
  qrSrc,
  size,
  className,
}: {
  name: string;
  qrSrc: string;
  size: number;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-xl bg-white p-1.5 shadow-soft ring-1 ring-black/5",
        className,
      )}
    >
      <img
        src={qrSrc}
        alt={`${name}微信公众号二维码`}
        width={size}
        height={size}
        loading="lazy"
        decoding="async"
        className="block rounded-md object-contain"
        style={{ width: size, height: size }}
      />
    </div>
  );
}

/** 落地页页脚紧凑型公众号扫码卡片。 */
export function WechatLandingFooterCard({ info }: { info: WechatMpInfo }) {
  const { name, qrSrc, tagline } = info;
  return (
    <div
      data-testid="landing-wechat-follow"
      className="flex items-center gap-3.5 rounded-xl border border-border bg-surface/80 p-3 shadow-soft"
    >
      <WechatQrImage name={name} qrSrc={qrSrc} size={80} className="rounded-lg p-1" />
      <div className="min-w-0">
        <div className="inline-flex items-center gap-1.5 text-caption font-medium text-accent">
          <WechatGlyph size={14} />
          <span>关注公众号</span>
        </div>
        <div className="mt-1 text-body font-semibold text-fg">{name}</div>
        <p className="mt-1 max-w-36 text-caption leading-snug text-faint">{tagline}</p>
      </div>
    </div>
  );
}

const HOVER_OPEN_DELAY_MS = 160;
const HOVER_CLOSE_DELAY_MS = 180;

function supportsFineHover(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(hover: hover) and (pointer: fine)").matches
  );
}

/** 登录后左侧栏底部轻量关注按钮：点击切换固定弹出，桌面鼠标悬停亦可轻快预览扫码。 */
export function WechatSidebarPopover({ info }: { info: WechatMpInfo }) {
  const { name, qrSrc, tagline } = info;
  const [open, setOpen] = useState(false);
  const pinnedRef = useRef(false);
  const timerRef = useRef<number | null>(null);

  const clearHoverTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => clearHoverTimer, [clearHoverTimer]);

  const handleOpenChange = (next: boolean) => {
    clearHoverTimer();
    pinnedRef.current = next;
    setOpen(next);
  };

  const handlePointerEnter = () => {
    if (!supportsFineHover()) return;
    clearHoverTimer();
    if (open) return;
    timerRef.current = window.setTimeout(() => {
      setOpen(true);
    }, HOVER_OPEN_DELAY_MS);
  };

  const handlePointerLeave = () => {
    if (!supportsFineHover() || pinnedRef.current) return;
    clearHoverTimer();
    timerRef.current = window.setTimeout(() => {
      setOpen(false);
    }, HOVER_CLOSE_DELAY_MS);
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <IconButton
          type="button"
          variant="muted"
          size="sm"
          shape="square"
          data-testid="sidebar-wechat-btn"
          aria-label={`关注微信公众号「${name}」`}
          title={`关注公众号：${name}`}
          onPointerEnter={handlePointerEnter}
          onPointerLeave={handlePointerLeave}
          className="oc-btn-tactile oc-spring-press rounded-lg hover:text-fg data-[state=open]:bg-hover data-[state=open]:text-accent"
        >
          <WechatGlyph size={16} />
        </IconButton>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="end"
        sideOffset={10}
        data-testid="sidebar-wechat-popover"
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        className="w-60 p-4 text-center"
      >
        <div className="inline-flex items-center gap-1.5 rounded-full bg-accent-soft px-2.5 py-0.5 text-caption font-medium text-accent">
          <WechatGlyph size={13} />
          <span>官方微信公众号</span>
        </div>
        <div className="mt-2 text-body font-semibold text-fg">{name}</div>
        <div className="mt-3 flex justify-center">
          <WechatQrImage name={name} qrSrc={qrSrc} size={160} className="p-2" />
        </div>
        <p className="mt-3 text-caption leading-relaxed text-muted">{tagline}</p>
        <p className="mt-1 text-caption text-faint">也可以在微信搜一搜「{name}」关注</p>
      </PopoverContent>
    </Popover>
  );
}

/** 设置 → 关于页官方公众号关注卡片。 */
export function WechatAboutCard({ info }: { info: WechatMpInfo }) {
  const { name, qrSrc, tagline } = info;
  return (
    <section
      aria-label={`关注微信公众号 ${name}`}
      data-testid="about-wechat-follow"
      className="mt-5 flex flex-col items-start gap-4 rounded-xl border border-border bg-surface p-4 sm:flex-row sm:items-center"
    >
      <WechatQrImage name={name} qrSrc={qrSrc} size={92} className="p-1.5" />
      <div className="min-w-0 flex-1">
        <div className="inline-flex items-center gap-1.5 rounded-full bg-accent-soft px-2.5 py-0.5 text-caption font-medium text-accent">
          <WechatGlyph size={13} />
          <span>官方微信公众号</span>
        </div>
        <div className="mt-1.5 text-section font-semibold text-fg">{name}</div>
        <p className="mt-1 text-meta leading-relaxed text-muted">{tagline}</p>
        <p className="mt-1 text-caption text-faint">
          打开微信扫一扫，或搜索「{name}」关注获取最新教程与更新推送
        </p>
      </div>
    </section>
  );
}
