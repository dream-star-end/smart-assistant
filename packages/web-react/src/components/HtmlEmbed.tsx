/** Chat-specific file detection and download fallback. The workbench and chat
 * share one sandbox implementation, without loading each other's view trees. */
import { useEffect, useState } from "react";
import { HtmlPreview } from "../hooks/assets/HtmlPreview";
import { fetchResource } from "../lib/api/resourceFetch";
import { SignedFileCard, useSignedSrc } from "./chat/media";

export { HtmlPreview };

/** 生成目录里的 .html 文件:超过这个大小只给下载卡。 */
export const HTML_FILE_MAX_BYTES = 2 * 1024 * 1024;

/** 页面里引用了相对路径资源(./app.js、img/a.png)的 HTML 文件,单独嵌进来会缺东西 —— 只给下载卡。 */
export function isSelfContainedHtml(text: string): boolean {
  const relative = (value: string) => !!value && !/^(?:https?:|data:|blob:|#|mailto:|tel:|javascript:)/i.test(value);
  const icon = /^(?:shortcut\s+)?icon$/i;
  if (typeof DOMParser !== "undefined") {
    // Parse into inert template content, not the host document or a live resource loader.
    const template = new DOMParser().parseFromString("<template></template>", "text/html").querySelector("template")!;
    template.innerHTML = text;
    const resources = "script[src], img[src], audio[src], video[src], source[src], iframe[src], embed[src], track[src], input[src], link[href], image[href], use[href]";
    for (const el of Array.from(template.content.querySelectorAll(resources))) {
      if (el.localName === "link" && icon.test(el.getAttribute("rel")?.trim() ?? "")) continue;
      if (relative((el.getAttribute("src") ?? el.getAttribute("href") ?? "").trim())) return false;
    }
    return true;
  }
  // 非浏览器环境保留 script 开标签，跳过注释和原始文本内容。
  const markup = text.replace(/<!--[\s\S]*?-->/g, "")
    .replace(/(<(script|style)\b[^>]*>)[\s\S]*?<\/\2\s*>/gi, "$1");
  for (const [tag] of markup.matchAll(/<(?:script|img|audio|video|source|iframe|embed|track|input|link|image|use)\b[^>]*>/gi)) {
    if (/^<link\b/i.test(tag) && /\srel\s*=\s*(?:["']\s*(?:shortcut\s+)?icon\s*["']|icon(?=\s|>))/i.test(tag)) continue;
    const attr = /\s(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    if (attr && relative((attr[1] ?? attr[2] ?? attr[3] ?? "").trim())) return false;
  }
  return true;
}

/** 回答里写出的生成目录 .html 文件:自包含的直接嵌入,下面保留下载卡。 */
export function HtmlFileEmbed({ src, filename }: { src: string; filename?: string }) {
  const { url } = useSignedSrc(src);
  const [code, setCode] = useState<string | null>(null);
  useEffect(() => {
    if (!url) return;
    const ac = new AbortController();
    void (async () => {
      try {
        const res = await fetchResource(url, { signal: ac.signal });
        if (!res.ok) return;
        if (Number(res.headers.get("content-length") || 0) > HTML_FILE_MAX_BYTES) return;
        const text = await res.text();
        if (text.length <= HTML_FILE_MAX_BYTES && isSelfContainedHtml(text)) setCode(text);
      } catch {
        /* 取不到就只显示下载卡 */
      }
    })();
    return () => ac.abort();
  }, [url]);
  return (
    <span className="block">
      {code !== null ? <HtmlPreview code={code} fileSrc={src} /> : null}
      <SignedFileCard src={src} filename={filename} />
    </span>
  );
}
