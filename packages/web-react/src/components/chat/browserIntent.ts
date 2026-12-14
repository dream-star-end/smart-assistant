import type { ChatMessage } from "../../lib/chat/model";

// Do not promote signed links, OAuth replies or credential-bearing URLs into new chat turns.
export function safeBrowserLink(url: URL): boolean {
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.href.length > 2048) return false;
  let decoded: string;
  try { decoded = decodeURIComponent(url.search + url.hash); } catch { return false; }
  return !/[?&#](?:[^=&#]*(?:key|token|password|secret|signature|auth|session|credential)|code|sig|pwd)=/i.test(decoded);
}

// A bare domain stays a manual address. A plain-language request is never treated as a hostname.
export function isBrowserInstruction(text: string): boolean {
  const value = text.trim();
  if (!value || /^[\w+.-]+:|^[^\s/?#]+\.[^\s/?#]+(?:[/?#]|$)/u.test(value)) return false;
  return /[\s\p{Script=Han}]/u.test(value);
}

export function latestBrowserLink(messages: readonly ChatMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const row = messages[i];
    if (row?.role !== "user" || row.status === "queued") continue;
    if (row._userPayloadDeferred || row._payloadDeferred || row._truncated || row.status === "error") return;
    const match = row.text?.match(/https?:\/\/[^\s<>"‘’“”。，、；！？）】]+/iu)?.[0];
    if (!match) return;
    try {
      const url = new URL(match.replace(/[.,;)\]]+$/u, ""));
      return safeBrowserLink(url) ? url.href : undefined;
    } catch { return; }
  }
}
