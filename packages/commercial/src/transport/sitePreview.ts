import { createLimitRegistry } from "@openclaude/kernel";
import { isIP } from "node:net";

const SAFE_PREVIEW_HOST_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const SAFE_PREVIEW_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/i;
const limits = createLimitRegistry();
limits.registerMany([
  {
    id: "commercial.site_preview.bytes", value: 64 * 1024,
    domain: "commercial.site_preview", owner: "commercial-sites",
    unit: "bytes", tier: "L2_budget", onHit: "truncate_with_ref",
    rationale: "Bound the preview HTML reader without downloading an entire public site",
  },
  {
    id: "commercial.site_preview.chars", value: 4000,
    domain: "commercial.site_preview", owner: "commercial-sites",
    unit: "chars", tier: "L2_budget", onHit: "truncate_with_ref",
    rationale: "Bound the visible-text excerpt returned to the preview consumer",
  },
]);
const MAX_SITE_PREVIEW_BYTES = limits.resolve("commercial.site_preview.bytes");
const MAX_SITE_PREVIEW_CHARS = limits.resolve("commercial.site_preview.chars");

function isSafePreviewHostname(host: string): boolean {
  const lower = host.trim().toLowerCase();
  if (!lower || lower.length > 253) return false;
  if (isIP(lower)) return false;
  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal") ||
    lower.endsWith(".lan")
  ) {
    return false;
  }
  return SAFE_PREVIEW_HOST_RE.test(lower);
}

export function createSafeSitePreviewFetcher(
  baseDomain: string,
): (slug: string, _customDomain?: string | null) => Promise<string | null> {
  const cleanBase = baseDomain.trim().toLowerCase();
  return async (slug: string): Promise<string | null> => {
    // OCV5-1172 #06 SSRF guard: NEVER fetch arbitrary user customDomain DNS targets from control plane.
    // Only fetch strictly controlled platform hosted domain `https://<slug>.<sitesBaseDomain>/`.
    const cleanSlug = slug.trim().toLowerCase();
    if (!SAFE_PREVIEW_SLUG_RE.test(cleanSlug)) return null;
    const candidateHost = `${cleanSlug}.${cleanBase}`;
    if (!isSafePreviewHostname(candidateHost)) return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    timer.unref?.();
    try {
      const resp = await fetch(`https://${candidateHost}/`, {
        method: "GET",
        redirect: "error",
        signal: controller.signal,
        headers: {
          "user-agent": "OpenClaude-SitePay-Reviewer/1.0",
          accept: "text/html, text/plain;q=0.8",
        },
      });
      if (!resp.ok || !resp.body) return null;
      const reader = resp.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (total < MAX_SITE_PREVIEW_BYTES) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        const slice =
          total + value.byteLength > MAX_SITE_PREVIEW_BYTES
            ? value.subarray(0, MAX_SITE_PREVIEW_BYTES - total)
            : value;
        chunks.push(slice);
        total += slice.byteLength;
        if (total >= MAX_SITE_PREVIEW_BYTES) {
          await reader.cancel().catch(() => {});
          break;
        }
      }
      const rawHtml = Buffer.concat(chunks, total).toString("utf8");
      const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(rawHtml);
      const title = titleMatch ? titleMatch[1]!.replace(/\s+/g, " ").trim() : "";
      const visible = rawHtml
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      const combined = title ? `Title: ${title}\n${visible}` : visible;
      return combined.length > 0 ? combined.slice(0, MAX_SITE_PREVIEW_CHARS) : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
}
