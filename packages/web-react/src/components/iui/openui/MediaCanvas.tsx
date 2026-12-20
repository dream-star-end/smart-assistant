import { defineComponent } from "@openuidev/react-lang";
import { z } from "zod";
import { useSignedSrc } from "../../../hooks/useSignedMedia";

const label = z.string().max(240);
const mediaKind = z.enum(["image", "video", "audio"]);
const mediaItem = z.object({ kind: mediaKind, src: z.string().max(2048), alt: label.optional(), caption: label.optional() });
const mediaItems = z.array(mediaItem).min(1).max(8);

function safeAssetPath(input: string) {
  // OpenUI never accepts model-controlled network destinations. Asset paths are
  // resolved by the host media signer and must be rooted in the local asset API.
  return input.startsWith("/") && !input.startsWith("//") && !/[\u0000-\u001f]/.test(input) ? input : null;
}

function Asset({ item }: { item: z.infer<typeof mediaItem> }) {
  const path = safeAssetPath(item.src);
  const { url } = useSignedSrc(path);
  const alt = item.alt?.trim() || item.caption?.trim() || "媒体";
  if (!path || !url) {
    return <div className="rounded-lg border border-border p-3 text-meta text-muted">媒体暂不可用</div>;
  }
  if (item.kind === "image") return <img src={url} alt={alt} loading="lazy" decoding="async" className="max-h-[28rem] w-full rounded-lg object-contain" />;
  if (item.kind === "video") return <video src={url} controls preload="metadata" className="max-h-[28rem] w-full rounded-lg" aria-label={alt} />;
  return <audio src={url} controls preload="metadata" className="w-full" aria-label={alt} />;
}

/** Bounded multimodal canvas; no arbitrary HTML, CSS, script or external URL. */
export function MediaCanvas({ title, items }: { title?: string; items: readonly z.infer<typeof mediaItem>[] }) {
  const valid = mediaItems.safeParse(items);
  if (!valid.success) return <div className="text-meta text-muted">媒体清单无效，暂时无法展示。</div>;
  return (
    <figure className="grid min-w-0 gap-3" data-oui-media-canvas="">
      {title?.trim() && <figcaption className="text-section font-semibold wrap-anywhere">{title.trim().slice(0, 240)}</figcaption>}
      <div className="grid min-w-0 gap-3 @[560px]:grid-cols-2">
        {valid.data.map((item, index) => (
          <figure key={`${item.kind}:${item.src}:${index}`} className="m-0 grid min-w-0 gap-1.5 rounded-xl border border-border p-2">
            <Asset item={item} />
            {item.caption?.trim() && <figcaption className="text-meta text-muted wrap-anywhere">{item.caption.trim().slice(0, 240)}</figcaption>}
          </figure>
        ))}
      </div>
    </figure>
  );
}

export const mediaCanvas = defineComponent({
  name: "MediaCanvas",
  description: "Bounded local image, video and audio canvas",
  props: z.object({ title: label.optional(), items: mediaItems }),
  component: ({ props }) => <MediaCanvas title={props.title} items={props.items} />,
});
