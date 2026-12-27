import { REFRESH_FETCH_TIMEOUT_MS } from './transferLimits.js'

// Account HTTP operations with distinct wire formats and bounded calls.
// Egress selection stays with the account owner; no credentials are cached here.
/**
 * HTTP client 抽象。生产注入 `defaultHttp`(基于 fetch),测试用可控 mock。
 * 把"网络层"抽出来便于在集成测试里不真的去打 Anthropic。
 */
export interface RefreshHttpClient {
  post(
    url: string,
    headers: Record<string, string>,
    body: string,
    /**
     * 可选 undici Dispatcher(常为 ProxyAgent),按账号粒度指定出口。
     * 默认实现透传给 fetch 的 dispatcher 字段(undici 实现 / Node 18+)。
     */
    dispatcher?: unknown,
  ): Promise<{ status: number; body: string }>
}

/** OAuth token 端点出站超时。刷新在推理请求分发前被同步 await(upstream.ts),
 *  上游挂起会让用户 turn 无限卡 + 占 per-uid 并发槽,必须有硬上限。30s 足够容纳
 *  正常 token 交换(实测 <2s)+ 网络抖动,又不至于把用户 turn 卡死太久。 */
export { REFRESH_FETCH_TIMEOUT_MS }

/** 基于全局 fetch 的默认实现。生产走 globalThis.fetch。 */
export const defaultHttp: RefreshHttpClient = {
  async post(url, headers, body, dispatcher) {
    const init: RequestInit & { dispatcher?: unknown } = {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(REFRESH_FETCH_TIMEOUT_MS),
    }
    if (dispatcher) init.dispatcher = dispatcher
    const res = await fetch(url, init)
    const text = await res.text()
    return { status: res.status, body: text }
  },
}

/** Anthropic OAuth profile 端点,与 CCB `getOauthProfile.ts:40` 保持一致。 */
export const PROFILE_ENDPOINT = "https://api.anthropic.com/api/oauth/profile";

export function requestAccountProfile(accessToken: string, dispatcher: unknown, timeoutMs: number) {
  const init: RequestInit & { dispatcher?: unknown } = {
    method: "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (dispatcher) init.dispatcher = dispatcher;
  return fetch(PROFILE_ENDPOINT, init);
}

export function postOAuthExchange(url: string, tokenBody: Record<string, string>) {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // 出站硬超时:token 端点挂起时 admin 绑定请求无限卡(同 refresh.ts 收口)。
    signal: AbortSignal.timeout(REFRESH_FETCH_TIMEOUT_MS),
    body: JSON.stringify(tokenBody),
  });
}

export type IpObservation = {
  ip: string;
  country: string | null;
  timezone: string | null;
};

export async function defaultProbeExit(dispatcher: unknown): Promise<IpObservation> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 15_000);
  try {
    const init: RequestInit & { dispatcher?: unknown } = {
      method: "GET",
      signal: ac.signal,
    };
    if (dispatcher) init.dispatcher = dispatcher;
    const res = await fetch("https://ipinfo.io/json", init);
    if (!res.ok) throw new Error(`ipinfo http ${res.status}`);
    const body = (await res.json()) as {
      ip?: unknown;
      country?: unknown;
      timezone?: unknown;
    };
    if (typeof body.ip !== "string" || body.ip.length === 0) {
      throw new Error("ipinfo missing ip");
    }
    return {
      ip: body.ip,
      country: typeof body.country === "string" ? body.country : null,
      timezone: typeof body.timezone === "string" ? body.timezone : null,
    };
  } finally {
    clearTimeout(timer);
  }
}
