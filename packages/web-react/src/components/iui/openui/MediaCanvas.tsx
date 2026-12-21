import { defineComponent } from "@openuidev/react-lang";
import { useRef, useState } from "react";
import { z } from "zod";
import { useSignedSrc } from "../../../hooks/useSignedMedia";

const label = z.string().trim().min(1).max(240);
const cue = z.tuple([z.number().min(0).max(86400), label]);
const cues = z.array(cue).min(1).max(24);
const kind = z.enum(["image", "video", "audio"]);
const file = z.string().max(512);
const clip = z.union([z.tuple([kind, file, label]), z.tuple([kind, file, label, cues])]);
const clips = z.array(clip).min(1).max(8);
const extensions = {
  image: /\.(?:png|jpe?g|webp|avif|gif)$/i,
  video: /\.(?:mp4|webm|mov)$/i,
  audio: /\.(?:mp3|wav|m4a|ogg|aac|flac)$/i,
};

// This is a logical file name, never a browser URL. Canonicalise only the
// generated/ and uploads/ roots; the signed-media provider still enforces ACL.
function resolveClip([type, src, alt, subtitles]: z.infer<typeof clip>) {
  const base = "/home/agent/.openclaude/";
  const name = src.startsWith(base) ? src.slice(base.length) : src;
  if (!/^(generated|uploads)\//.test(name) || !extensions[type].test(name) ||
    name.split("/").some(part => !/^[\p{L}\p{N}_-][\p{L}\p{N}_. ()-]*$/u.test(part))) return null;
  if (subtitles && (type === "image" || subtitles.some(([t], i) => i && t <= subtitles[i - 1][0]))) return null;
  return { type, path: base + name, alt, subtitles: subtitles ?? [] };
}

type Asset = NonNullable<ReturnType<typeof resolveClip>>;
const labels = { image: "图片", video: "视频", audio: "音频" };
const action = "min-h-11 cursor-pointer rounded-lg border border-border px-3 text-meta hover:bg-accent-soft focus-visible:ring-2 focus-visible:ring-ring";
function clock(seconds: number) {
  return Math.floor(seconds / 60) + ":" + String(Math.floor(seconds % 60)).padStart(2, "0");
}

function Player({ asset }: { asset: Asset }) {
  const { type, path, alt, subtitles } = asset;
  const { url, onError } = useSignedSrc(path);
  const [failures, setFailures] = useState(0);
  const [active, setActive] = useState(-1);
  const player = useRef<HTMLMediaElement | null>(null);
  const Element = type === "audio" ? "audio" : "video";
  function retry() {
    if (!failures) onError();
    setFailures(n => n + 1);
  }
  // The timeline is bounded by the native player clock. No polling, autoplay,
  // program-supplied tracks or separate fetches.
  function sync(t: number) {
    const after = subtitles.findIndex(([sec]) => sec > t);
    setActive((after === -1 ? subtitles.length : after) - 1);
  }
  return (
    <div className="grid min-w-0 grid-cols-1 gap-2">
      {!url || failures > 1 ? <span role="status" className="text-meta text-muted">媒体暂不可用</span> :
        type === "image" ?
          <img src={url} alt={alt} decoding="async" referrerPolicy="no-referrer" onError={retry}
            className="max-h-96 w-full rounded-lg object-contain" /> :
          <Element ref={el => { player.current = el; }} src={url} controls preload="metadata" playsInline aria-label={alt}
            className="max-h-96 w-full min-w-0 rounded-lg" onError={retry}
            onSeeked={e => sync(e.currentTarget.currentTime)} onTimeUpdate={e => sync(e.currentTarget.currentTime)} />}
      {subtitles.length > 0 && (
        <>
          <div className="rounded-lg bg-accent-soft px-3 py-2 text-body" data-oui-subtitle="">
            {subtitles[active]?.[1] ?? alt}
          </div>
          <details>
            <summary className="min-h-11 cursor-pointer py-3 text-meta text-muted">字幕与时间点</summary>
            {subtitles.map(([time, text], i) => (
              <button key={time} type="button" className="flex min-h-11 w-full cursor-pointer items-start gap-3 rounded-md p-2 text-left aria-current:bg-accent-soft"
                aria-current={i === active ? "time" : undefined} disabled={!url || failures > 1}
                onClick={() => {
                  const el = player.current;
                  if (el && time <= el.duration) el.currentTime = time;
                }}>
                <span className="shrink-0 tabular-nums text-accent-strong">{clock(time)}</span>
                <span>{text}</span>
              </button>
            ))}
          </details>
        </>
      )}
    </div>
  );
}

// OpenUI Lang accepts positional arrays, not JSON objects. Validate the entire
// manifest before mounting a signer. Only a deliberate click loads one asset.
export function MediaCanvas({ title, items }: { title: string; items: unknown[] }) {
  const [selected, select] = useState<string>();
  const parsed = clips.safeParse(items);
  const list = parsed.success ? parsed.data.map(resolveClip) : [];
  const valid = list.filter((item): item is Asset => item !== null);
  if (!label.safeParse(title).success || !valid.length || valid.length !== list.length) {
    return <div className="text-meta text-muted">媒体清单无效，暂时无法展示。</div>;
  }
  const key = (item: Asset, index: number) => index + ":" + item.path;
  const active = valid.find((item, i) => key(item, i) === selected);
  return (
    <figure className="m-0 grid min-w-0 grid-cols-1 gap-3" data-oui-media-canvas="">
      <figcaption className="text-section font-semibold">{title}</figcaption>
      <div className="flex flex-wrap gap-2" role="group" aria-label={title}>
        {valid.map((item, i) => (
          <button type="button" key={key(item, i)} aria-pressed={item === active}
            className={action + " min-w-0 text-left aria-pressed:bg-accent-soft aria-pressed:text-accent-strong"}
            onClick={() => select(item === active ? undefined : key(item, i))}>
            {labels[item.type]} · {item.alt}
          </button>
        ))}
      </div>
      {active && <Player key={selected} asset={active} />}
    </figure>
  );
}

export const mediaCanvas = defineComponent({
  name: "MediaCanvas",
  description: "Local media with a seekable transcript",
  props: z.object({ title: label, items: z.array(z.unknown()).min(1).max(8) }),
  component: ({ props }) => <MediaCanvas {...props} />,
});
