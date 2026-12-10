/**
 * Zero-DOM compile-time typed REST client derived directly from `@openclaude/protocol`
 * `HTTP_REST_CONTRACTS` / `HttpRestContractMap` (OCV5-1185 P1-4B).
 *
 * Architectural properties:
 *   - 0 B TypeBox runtime: imports ONLY erased types from `@openclaude/protocol/httpContractsTypes`.
 *   - 100% Zero-DOM (pure ES2022): no `window`, `document`, `URL`, `URLSearchParams`, or ambient
 *     browser `fetch`; consumes `RuntimeEnvAdapter["fetch"]` (`HttpRequestInitLike` / `HttpResponseLike`)
 *     so Web, Desktop (Electron), Mobile (React Native), and Node tests share identical client logic.
 *   - Full compile-time safety across all >=109 registered `/api/*` endpoints: path `:params`,
 *     `query` parameters, `request` body, and `response` DTOs are inferred automatically from the
 *     literal route key (e.g. `"GET /api/sessions/list"`, `"POST /api/board/tickets"`).
 */
import type {
  HttpRestContractMap,
  HttpRestRouteKey,
} from "@openclaude/protocol/httpContractsTypes";
import type { HttpRequestInitLike, HttpResponseLike } from "../adapters";

export type { HttpRestContractMap, HttpRestRouteKey };

/** Extract `:param` names from a route path template such as `"/api/sessions/:id/meta"`. */
export type ExtractRouteParamNames<Path extends string> =
  Path extends `${string}:${infer Param}/${infer Rest}`
    ? Param | ExtractRouteParamNames<`/${Rest}`>
    : Path extends `${string}:${infer Param}`
      ? Param
      : never;

export type RouteParamsFor<K extends HttpRestRouteKey> =
  ExtractRouteParamNames<HttpRestContractMap[K]["path"]> extends never
    ? undefined
    : { readonly [P in ExtractRouteParamNames<HttpRestContractMap[K]["path"]>]: string };

export type RouteQueryFor<K extends HttpRestRouteKey> = HttpRestContractMap[K]["query"];
export type RouteRequestFor<K extends HttpRestRouteKey> = HttpRestContractMap[K]["request"];
export type RouteResponseFor<K extends HttpRestRouteKey> = HttpRestContractMap[K]["response"];

type HasRequiredKeys<T> = T extends Record<string, unknown>
  ? Record<string, never> extends T
    ? false
    : true
  : false;

type ParamsField<K extends HttpRestRouteKey> =
  RouteParamsFor<K> extends undefined
    ? { readonly params?: undefined }
    : { readonly params: RouteParamsFor<K> };

type QueryField<K extends HttpRestRouteKey> =
  RouteQueryFor<K> extends undefined
    ? { readonly query?: Readonly<Record<string, string | number | boolean | undefined>> }
    : { readonly query?: RouteQueryFor<K> };

type BodyField<K extends HttpRestRouteKey> =
  RouteRequestFor<K> extends undefined
    ? { readonly body?: undefined }
    : HasRequiredKeys<RouteRequestFor<K>> extends true
      ? { readonly body: RouteRequestFor<K> }
      : { readonly body?: RouteRequestFor<K> };

export interface TypedRestRequestBaseOptions {
  readonly headers?: Readonly<Record<string, string>>;
  readonly credentials?: "omit" | "same-origin" | "include";
  readonly keepalive?: boolean;
  readonly signal?: unknown;
}

export type TypedRestRequestOptions<K extends HttpRestRouteKey> = TypedRestRequestBaseOptions &
  ParamsField<K> &
  QueryField<K> &
  BodyField<K>;

export type TypedRestCallArgs<K extends HttpRestRouteKey> =
  RouteParamsFor<K> extends undefined
    ? HasRequiredKeys<RouteRequestFor<K>> extends true
      ? [options: TypedRestRequestOptions<K>]
      : [options?: TypedRestRequestOptions<K>]
    : [options: TypedRestRequestOptions<K>];

export type TypedRestFetchFn = (
  input: string,
  init?: HttpRequestInitLike,
) => Promise<HttpResponseLike>;

export interface TypedRestClientConfig {
  readonly fetch: TypedRestFetchFn;
  /** Optional origin or base prefix (e.g. `"https://api.example.com"`). Defaults to `""`. */
  readonly baseUrl?: string;
  /** Optional bearer token provider invoked per request. */
  readonly getAccessToken?: () =>
    | string
    | null
    | undefined
    | Promise<string | null | undefined>;
  readonly defaultHeaders?: Readonly<Record<string, string>>;
  readonly credentials?: "omit" | "same-origin" | "include";
}

export class TypedRestClientError extends Error {
  readonly routeKey: string;
  constructor(routeKey: string, message: string) {
    super(message);
    this.name = "TypedRestClientError";
    this.routeKey = routeKey;
  }
}

export class TypedRestHttpError extends Error {
  readonly routeKey: string;
  readonly status: number;
  readonly code?: string;
  readonly body: unknown;

  constructor(input: {
    readonly routeKey: string;
    readonly status: number;
    readonly message: string;
    readonly code?: string;
    readonly body?: unknown;
  }) {
    super(input.message);
    this.name = "TypedRestHttpError";
    this.routeKey = input.routeKey;
    this.status = input.status;
    this.code = input.code;
    this.body = input.body;
  }
}

export function parseTypedRouteKey(routeKey: string): {
  readonly method: string;
  readonly pathTemplate: string;
} {
  const spaceIdx = routeKey.indexOf(" ");
  if (spaceIdx <= 0 || spaceIdx >= routeKey.length - 1) {
    throw new TypedRestClientError(routeKey, `Invalid REST contract key: "${routeKey}"`);
  }
  return {
    method: routeKey.slice(0, spaceIdx).trim().toUpperCase(),
    pathTemplate: routeKey.slice(spaceIdx + 1).trim(),
  };
}

export function interpolateRoutePath(
  routeKey: string,
  pathTemplate: string,
  params?: Readonly<Record<string, string>>,
): string {
  return pathTemplate.replace(/:([A-Za-z0-9_]+)/g, (_full, name: string) => {
    const val = params?.[name];
    if (typeof val !== "string" || val.length === 0) {
      throw new TypedRestClientError(
        routeKey,
        `Missing required path parameter ":${name}" for "${routeKey}"`,
      );
    }
    return encodeURIComponent(val);
  });
}

export function serializeRestQueryString(
  query?: Readonly<Record<string, unknown>>,
): string {
  if (!query) return "";
  const pairs: string[] = [];
  for (const key of Object.keys(query).sort()) {
    const raw = query[key];
    if (raw === undefined || raw === null) continue;
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (item === undefined || item === null) continue;
        pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(item))}`);
      }
      continue;
    }
    pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(raw))}`);
  }
  return pairs.length > 0 ? `?${pairs.join("&")}` : "";
}

export function buildTypedRestUrl(
  routeKey: string,
  baseUrl: string,
  pathTemplate: string,
  params?: Readonly<Record<string, string>>,
  query?: Readonly<Record<string, unknown>>,
): string {
  const cleanBase = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
  const resolvedPath = interpolateRoutePath(routeKey, pathTemplate, params);
  const qs = serializeRestQueryString(query);
  return `${cleanBase}${resolvedPath}${qs}`;
}

function extractErrorEnvelope(
  status: number,
  parsedBody: unknown,
): { readonly message: string; readonly code?: string } {
  if (parsedBody && typeof parsedBody === "object") {
    const rec = parsedBody as Record<string, unknown>;
    const errField = rec.error;
    if (errField && typeof errField === "object") {
      const errObj = errField as Record<string, unknown>;
      const msg =
        typeof errObj.message === "string" && errObj.message.trim()
          ? errObj.message
          : typeof rec.message === "string" && rec.message.trim()
            ? rec.message
            : `HTTP ${status}`;
      const code =
        typeof errObj.code === "string"
          ? errObj.code
          : typeof rec.code === "string"
            ? rec.code
            : undefined;
      return { message: msg, code };
    }
    if (typeof errField === "string" && errField.trim()) {
      return {
        message: errField,
        code: typeof rec.code === "string" ? rec.code : undefined,
      };
    }
    if (typeof rec.message === "string" && rec.message.trim()) {
      return {
        message: rec.message,
        code: typeof rec.code === "string" ? rec.code : undefined,
      };
    }
  }
  return { message: `HTTP ${status}` };
}

export interface TypedRestClient {
  buildRequest<K extends HttpRestRouteKey>(
    routeKey: K,
    ...args: TypedRestCallArgs<K>
  ): { readonly url: string; readonly init: HttpRequestInitLike };

  request<K extends HttpRestRouteKey>(
    routeKey: K,
    ...args: TypedRestCallArgs<K>
  ): Promise<RouteResponseFor<K>>;
}

export function createTypedRestClient(config: TypedRestClientConfig): TypedRestClient {
  const baseUrl = config.baseUrl ?? "";

  function prepareSync<K extends HttpRestRouteKey>(
    routeKey: K,
    opts: TypedRestRequestOptions<K> | undefined,
    token?: string | null,
  ): { readonly url: string; readonly init: HttpRequestInitLike } {
    const { method, pathTemplate } = parseTypedRouteKey(routeKey);
    const url = buildTypedRestUrl(
      routeKey,
      baseUrl,
      pathTemplate,
      opts?.params as Readonly<Record<string, string>> | undefined,
      opts?.query as Readonly<Record<string, unknown>> | undefined,
    );

    const headers: Record<string, string> = {
      Accept: "application/json",
      ...(config.defaultHeaders ?? {}),
      ...(opts?.headers ?? {}),
    };
    if (token && !headers.Authorization && !headers.authorization) {
      headers.Authorization = `Bearer ${token}`;
    }

    let serializedBody: string | undefined;
    if (opts && "body" in opts && opts.body !== undefined) {
      if (!headers["Content-Type"] && !headers["content-type"]) {
        headers["Content-Type"] = "application/json";
      }
      serializedBody = JSON.stringify(opts.body);
    }

    const credentials = opts?.credentials ?? config.credentials;
    const init: HttpRequestInitLike = {
      method,
      headers,
      ...(serializedBody !== undefined ? { body: serializedBody } : {}),
      ...(credentials !== undefined ? { credentials } : {}),
      ...(opts?.keepalive !== undefined ? { keepalive: opts.keepalive } : {}),
      ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
    };
    return { url, init };
  }

  return {
    buildRequest<K extends HttpRestRouteKey>(
      routeKey: K,
      ...args: TypedRestCallArgs<K>
    ): { readonly url: string; readonly init: HttpRequestInitLike } {
      return prepareSync(routeKey, args[0]);
    },

    async request<K extends HttpRestRouteKey>(
      routeKey: K,
      ...args: TypedRestCallArgs<K>
    ): Promise<RouteResponseFor<K>> {
      const token = config.getAccessToken ? await config.getAccessToken() : undefined;
      const { url, init } = prepareSync(routeKey, args[0], token);
      const res = await config.fetch(url, init);
      if (!res.ok) {
        let parsedErrBody: unknown;
        try {
          parsedErrBody = await res.json();
        } catch {
          try {
            parsedErrBody = { raw: await res.text() };
          } catch {
            parsedErrBody = undefined;
          }
        }
        const { message, code } = extractErrorEnvelope(res.status, parsedErrBody);
        throw new TypedRestHttpError({
          routeKey,
          status: res.status,
          message,
          code,
          body: parsedErrBody,
        });
      }
      return (await res.json()) as RouteResponseFor<K>;
    },
  };
}
