import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { type RefObject, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { cn } from "../../lib/utils";
import { Media } from "./shell";

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function useLightboxEffects({
  cur,
  total,
  dialogRef,
  closeBtnRef,
  onClose,
  onChange,
}: {
  cur: number;
  total: number;
  dialogRef: RefObject<HTMLDivElement | null>;
  closeBtnRef: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  onChange: (idx: number) => void;
}) {
  // 打开时锁滚动并移入焦点，关闭时还原焦点与滚动。
  useEffect(() => {
    if (typeof document === "undefined") return;
    const prevFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeBtnRef.current?.focus();
    return () => {
      document.body.style.overflow = prevOverflow;
      prevFocused?.focus();
    };
  }, [closeBtnRef]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
        return;
      }
      if (e.key === "ArrowLeft" && total > 1) {
        onChange((cur - 1 + total) % total);
        return;
      }
      if (e.key === "ArrowRight" && total > 1) {
        onChange((cur + 1) % total);
        return;
      }
      if (e.key === "Tab" && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter((el) => el.offsetParent !== null || el === document.activeElement);
        if (focusables.length === 0) return;
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [cur, total, dialogRef, onClose, onChange]);
}

function GalleryLightboxThumbs({
  images,
  cur,
  onChange,
}: {
  images: { src: string; caption?: string }[];
  cur: number;
  onChange: (idx: number) => void;
}) {
  return (
    <div className="oc-iui-lightbox-thumbs" role="tablist" aria-label="缩略图导航">
      {images.map((im, i) => (
        <button
          key={`${i}:${im.src}`}
          type="button"
          role="tab"
          aria-selected={i === cur}
          aria-label={`查看第 ${i + 1} 张`}
          className={cn("oc-iui-lightbox-thumb", i === cur && "is-active")}
          onClick={() => onChange(i)}
        >
          <Media src={im.src} alt={im.caption ?? `缩略图 ${i + 1}`} />
        </button>
      ))}
    </div>
  );
}

export function GalleryLightbox({
  images,
  index,
  title,
  ariaLabel,
  onClose,
  onChange,
}: {
  images: { src: string; caption?: string }[];
  index: number;
  title?: string;
  ariaLabel?: string;
  onClose: () => void;
  onChange: (idx: number) => void;
}) {
  const total = images.length;
  const cur = ((index % total) + total) % total;
  const current = images[cur];
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  useLightboxEffects({ cur, total, dialogRef, closeBtnRef, onClose, onChange });

  if (!current) return null;

  const content = (
    <div
      ref={dialogRef}
      className="oc-iui-lightbox"
      // biome-ignore lint/a11y/useSemanticElements: portal overlay styled as div without native dialog UA layout
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel ?? (title ? `${title} · 图片预览` : "图片预览")}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
    >
      <div className="oc-iui-lightbox-bar">
        <span className="oc-iui-lightbox-counter">
          {cur + 1} / {total}
        </span>
        <button
          ref={closeBtnRef}
          type="button"
          className="oc-iui-lightbox-close"
          aria-label="关闭预览"
          onClick={onClose}
        >
          <X size={18} aria-hidden />
        </button>
      </div>
      <div
        className="oc-iui-lightbox-stage"
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") onClose();
        }}
      >
        {total > 1 && (
          <button
            type="button"
            className="oc-iui-lightbox-nav is-prev"
            aria-label="上一张"
            onClick={() => onChange((cur - 1 + total) % total)}
          >
            <ChevronLeft size={20} aria-hidden />
          </button>
        )}
        <figure className="oc-iui-lightbox-figure">
          <Media src={current.src} alt={current.caption ?? `图片 ${cur + 1}`} className="oc-iui-lightbox-img" />
          {current.caption && <figcaption className="oc-iui-lightbox-cap">{current.caption}</figcaption>}
        </figure>
        {total > 1 && (
          <button
            type="button"
            className="oc-iui-lightbox-nav is-next"
            aria-label="下一张"
            onClick={() => onChange((cur + 1) % total)}
          >
            <ChevronRight size={20} aria-hidden />
          </button>
        )}
      </div>
      {total > 1 && <GalleryLightboxThumbs images={images} cur={cur} onChange={onChange} />}
    </div>
  );

  return typeof document !== "undefined" && document.body ? createPortal(content, document.body) : content;
}
