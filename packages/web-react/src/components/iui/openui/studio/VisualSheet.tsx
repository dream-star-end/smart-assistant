import { useEffect, useMemo, useState } from "react";
import { prepareSheet } from "./sheet";

type Props = { title: string; html: string; css: string; height?: number };

function SafeFrame({ data, height, title }: {
  data: ReturnType<typeof prepareSheet>; height: number; title: string;
}) {
  const [play, setPlay] = useState(0);
  const [reduce, setReduce] = useState(false);
  useEffect(() => {
    if (!data.motion) return;
    const media = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
    const change = () => {
      setReduce(!!media?.matches);
      if (media?.matches || document.hidden) setPlay(0);
    };
    change();
    media?.addEventListener?.("change", change);
    document.addEventListener("visibilitychange", change);
    return () => {
      media?.removeEventListener?.("change", change);
      document.removeEventListener("visibilitychange", change);
    };
  }, [data.motion]);
  const doc = play && !reduce ? data.doc : data.doc.replace("</style>", "*{animation:none!important}</style>");
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <figcaption className="text-section font-semibold wrap-anywhere">{title}</figcaption>
        {data.motion && (reduce
          ? <span className="text-meta text-muted">已减少动态效果</span>
          : <button type="button" onClick={() => setPlay(v => v + 1)}
              className="min-h-11 cursor-pointer rounded-lg border border-border px-3 text-meta hover:bg-accent-soft focus-visible:ring-2 focus-visible:ring-ring">
              {play ? "重播动效" : "播放动效"}
            </button>)}
      </div>
      <iframe key={play} title={title} data-oui-sheet="" sandbox="" srcDoc={doc}
        referrerPolicy="no-referrer" loading="lazy" height={height}
        className="block w-full min-w-0 rounded-xl border border-border" />
      {data.repairs.length > 0 && (
        <span data-sheet-repairs="" className="text-caption text-muted">{data.repairs.join(" · ")}</span>
      )}
    </>
  );
}

export function VisualSheet({ title, html, css, height = 300 }: Props) {
  const data = useMemo(() => {
    try { return prepareSheet(html, css); }
    catch { return null; }
  }, [html, css]);
  if (!data) return <div data-sheet-fallback="" className="text-meta text-muted">画布内容超出支持范围，请参考正文。</div>;
  return (
    <figure className="m-0 grid min-w-0 grid-cols-1 gap-2">
      <SafeFrame key={data.doc} data={data} title={(typeof title === "string" && title.slice(0, 180)) || "视觉画布"}
        height={Number.isFinite(height) ? Math.min(720, Math.max(128, Math.round(height))) : 300} />
    </figure>
  );
}
