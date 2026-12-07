import { useId } from "react";

/**
 * 方案 A（折简双行 · 曜石澄蓝）全站唯一 SVG 几何权威（64×64 坐标系）。
 * 全部色彩引用 styles.css @theme 中的 --brand-* 变量，严格零裸色；
 * 背景满幅铺满 64×64，由外层容器圆角与 overflow-hidden 精准裁切。
 */
export function BrandMarkSvg({ className = "block size-full" }: { className?: string }) {
  const uid = useId().replace(/:/g, "-");
  const bgId = `oc-brand-bg-${uid}`;
  const blueId = `oc-brand-blue-${uid}`;

  return (
    <svg
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <defs>
        <linearGradient id={bgId} x1="0" y1="0" x2="0" y2="64" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--brand-obsidian-top)" />
          <stop offset="100%" stopColor="var(--brand-obsidian-bottom)" />
        </linearGradient>
        <linearGradient id={blueId} x1="20" y1="30" x2="30" y2="46" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--brand-cobalt-top)" />
          <stop offset="100%" stopColor="var(--brand-cobalt-bottom)" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" fill={`url(#${bgId})`} />
      <path d="M22.2 21.5L11.8 46.5H18.2L26.2 26.8L22.2 21.5Z" fill="var(--brand-silver)" />
      <path d="M24.2 35.6L28.6 46.5H22.2L20.5 41.6L24.2 35.6Z" fill={`url(#${blueId})`} />
      <path
        d="M37.5 16.5L25.6 46.5H32.2L39.6 27.6L47.0 46.5H53.6L41.7 16.5H37.5Z"
        fill="var(--brand-ivory)"
      />
    </svg>
  );
}

/**
 * 品牌标识「折简双行 · 曜石澄蓝」—— 侧栏、落地页、登录页共用的单一权威。
 * 品牌色走 @theme 的 --brand-* 变量，固定不随主题变（它是 logo 而非语义色），
 * 深浅背景下均成立；发光 shadow 由调用方按场景开关。
 */
export function BrandMark({
  className = "size-9",
  glow = false,
  fontSize = "text-lg",
  rounded = "rounded-lg",
  flat = false,
}: {
  className?: string;
  glow?: boolean;
  /** 保留可选参数以兼容既有调用点，SVG 徽标不再依赖字体尺寸。 */
  fontSize?: string;
  /** 小尺寸（侧栏 26px）按比例收圆角，避免大圆角在小方块上糊成圆形。 */
  rounded?: string;
  /** 不带外投影（工作区内的小尺寸品牌位，大投影会显脏；仍保留内高光雕塑感）。 */
  flat?: boolean;
}) {
  void fontSize;
  return (
    <span
      aria-hidden="true"
      className={`${className} relative grid shrink-0 select-none place-items-center overflow-hidden ${rounded} transition-transform duration-150 ease-standard${
        glow ? " shadow-brand-glow" : flat ? "" : " shadow-soft"
      }`}
    >
      <BrandMarkSvg className="block size-full" />
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute inset-0 ${rounded} ring-1 ring-inset ring-white/12`}
      />
    </span>
  );
}
