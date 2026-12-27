import type { Dispatcher } from "undici";
import { request as undiciRequest } from "undici";
import { directEgressDispatcher } from "../transport/directEgress.js";

export const GROK_SEARCH_UPSTREAM = "https://cli-chat-proxy.grok.com/v1/responses";

export interface OrganicHit {
  title: string;
  url: string;
  snippet: string;
  date?: string;
}

type UpstreamResponse = {
  statusCode: number;
  body: { text: () => Promise<string> };
};

export type SearchRequest = (
    url: string,
    init: {
      method: "POST";
      headers: Record<string, string>;
      body: string;
      dispatcher?: Dispatcher;
      headersTimeout: number;
      bodyTimeout: number;
    },
  ) => Promise<UpstreamResponse>;

function isObj(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

function httpUrl(value: unknown): string {
  return typeof value === "string" && /^https?:\/\//i.test(value) ? value : "";
}

function hitFromRecord(raw: Record<string, unknown>): OrganicHit | null {
  const url = httpUrl(raw.url) || httpUrl(raw.link);
  if (!url) return null;
  const date = typeof raw.date === "string" && raw.date ? raw.date : undefined;
  return {
    title: typeof raw.title === "string" ? raw.title : "",
    url,
    snippet: typeof raw.snippet === "string" ? raw.snippet : "",
    ...(date ? { date } : {}),
  };
}

function parseModelJson(text: string): OrganicHit[] {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return [];
  }
  const rows = isObj(parsed) && Array.isArray(parsed.results) ? parsed.results : [];
  const out: OrganicHit[] = [];
  for (const row of rows) {
    if (!isObj(row)) continue;
    const hit = hitFromRecord(row);
    if (hit) out.push(hit);
  }
  return out;
}

function dedupe(items: OrganicHit[], maximum: number): OrganicHit[] {
  const seen = new Set<string>();
  const out: OrganicHit[] = [];
  for (const item of items) {
    if (seen.has(item.url)) continue;
    seen.add(item.url);
    out.push(item);
    if (out.length >= maximum) break;
  }
  return out;
}

/** Prefer the model's titled JSON. Fall back to raw search-call URLs. */
export function extractGrokResults(json: unknown, maximum: number): OrganicHit[] {
  const output = isObj(json) && Array.isArray(json.output) ? json.output : [];
  const fromJson: OrganicHit[] = [];
  const fromSources: OrganicHit[] = [];
  for (const item of output) {
    if (!isObj(item)) continue;
    if (item.type === "message" && Array.isArray(item.content)) {
      for (const block of item.content) {
        if (isObj(block) && typeof block.text === "string") fromJson.push(...parseModelJson(block.text));
      }
    }
    if (item.type !== "web_search_call" || !isObj(item.action)) continue;
    const sources = Array.isArray(item.action.sources) ? item.action.sources : [];
    for (const source of sources) {
      if (!isObj(source)) continue;
      const url = httpUrl(source.url);
      if (url) fromSources.push({ title: "", url, snippet: "" });
    }
  }
  return dedupe(fromJson.length > 0 ? fromJson : fromSources, maximum);
}

export function requestGrokSearch(
  bearer: string,
  body: string,
  policy: { timeoutMs: number; modelOverride: string },
  requestFn: SearchRequest = (url, init) => undiciRequest(url, init),
): Promise<UpstreamResponse> {
  return requestFn(GROK_SEARCH_UPSTREAM, {
    method: "POST",
    dispatcher: directEgressDispatcher(),
    headersTimeout: policy.timeoutMs,
    bodyTimeout: policy.timeoutMs,
    headers: {
      authorization: `Bearer ${bearer}`,
      "content-type": "application/json",
      accept: "application/json",
      "x-xai-token-auth": "xai-grok-cli",
      "x-authenticateresponse": "authenticate-response",
      "x-grok-model-override": policy.modelOverride,
      "x-grok-client-mode": "headless",
      "x-grok-client-version": "1.0.106",
      "x-grok-client-identifier": "openclaude-search",
    },
    body,
  });
}
