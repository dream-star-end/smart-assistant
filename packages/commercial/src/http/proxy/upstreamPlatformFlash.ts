import { randomUUID } from "node:crypto";
import { getStaticProvider, staticRouteFallback } from "@openclaude/protocol";

/**
 * OpenCode Go(Zen 网关 Go 档) anthropic 兼容端点。
 * 平台直连的 `deepseek-v4-flash` 任务(市场审核 / 语音润色 / 知识星球自动回复)经 fetchPlatformFlash
 * 先走这里，与用户聊天同一条主上游。
 */
export const OPENCODE_GO_UPSTREAM_ENDPOINT = getStaticProvider("opencodego").upstreamEndpoint;

/**
 * OpenCode Go `/messages` 鉴权头。该端点只认 `x-api-key`,Authorization Bearer 会 401。
 */
export function openCodeGoAuthHeaders(
  apiKey: string,
  accept = "application/json",
): Record<string, string> {
  const headers: Record<string, string> = {
    "x-api-key": apiKey,
    "Content-Type": "application/json",
    Accept: accept,
  };
  // OpenCode Go 自 2026-09-07 起缺稳定会话 id 头即 400 MissingSessionID,且 400 不触发 DeepSeek
  // 回落 —— 平台直连调用(市场 AI 审批、经验分享审核)因此恒失败。头名取 protocol spec
  // (与 upstream.ts 真实流量同源);平台调用每次独立,随机 UUID 即可。
  const sessionHeader = getStaticProvider("opencodego").sessionIdHeader;
  if (sessionHeader) headers[sessionHeader] = randomUUID();
  return headers;
}

let platformFlashFallbackKey: string | undefined;

/** OCV5-482:平台直连 flash 的回落 key(DEEPSEEK_API_KEY),master 启动时注入一次。 */
export function setPlatformFlashFallbackKey(key: string | undefined): void {
  platformFlashFallbackKey = key?.trim() ? key.trim() : undefined;
}

/**
 * OCV5-482:平台直连 `deepseek-v4-flash`。OpenCode Go 优先;Go 无 key、网络失败或回 401/402/403/429/5xx
 * (如周额度用尽)且有回落 key 时，同一请求改发 DeepSeek 官方(protocol staticRouteFallback)。
 */
export async function fetchPlatformFlash(
  fetchImpl: (input: string, init: RequestInit) => Promise<Response>,
  input: {
    goKey?: string;
    body: Record<string, unknown>;
    accept?: string;
    init: Omit<RequestInit, "method" | "headers" | "body">;
  },
): Promise<Response> {
  const fallback = staticRouteFallback("opencodego", String(input.body.model ?? ""));
  const fallbackKey = fallback ? platformFlashFallbackKey : undefined;
  if (input.goKey) {
    // 调用方传的是 catalog id;Go 只认自己的上游名(旧名已下线 → 400 且不回落)。
    const model = String(input.body.model ?? "");
    const goModel = getStaticProvider("opencodego").upstreamModelForRequest?.(model) ?? model;
    try {
      const res = await fetchImpl(OPENCODE_GO_UPSTREAM_ENDPOINT, {
        ...input.init,
        method: "POST",
        headers: openCodeGoAuthHeaders(input.goKey, input.accept),
        body: JSON.stringify({ ...input.body, model: goModel }),
      });
      const unusable = res.status === 401 || res.status === 402 || res.status === 403
        || res.status === 429 || res.status >= 500;
      if (!fallbackKey || !unusable) return res;
      await res.body?.cancel().catch(() => {});
    } catch (err) {
      if (!fallbackKey || input.init.signal?.aborted) throw err;
    }
  }
  if (!fallback || !fallbackKey) throw new Error("platform flash: no usable upstream key");
  return fetchImpl(getStaticProvider(fallback.providerId).upstreamEndpoint, {
    ...input.init,
    method: "POST",
    headers: {
      Authorization: `Bearer ${fallbackKey}`,
      "Content-Type": "application/json",
      Accept: input.accept ?? "application/json",
    },
    body: JSON.stringify({ ...input.body, model: fallback.upstreamModel }),
  });
}
