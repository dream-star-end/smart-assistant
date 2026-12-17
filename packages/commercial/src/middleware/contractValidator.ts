/**
 * REST contract validator & automatic pre-route observer/validator middleware
 * (OCV5-1151 / OCV5-1185 P1-4B) — boundary `TypeCompiler` checks over the shared
 * `@openclaude/protocol` `HTTP_REST_CONTRACTS` TypeBox single source of truth.
 *
 * Modes (`OC_CONTRACT_STRICT_REQ`):
 *   - unset / `observe` (default) → violations are *logged only* (`contract_request_violation` /
 *     `contract_query_violation` / `contract_response_violation`), never rejected, so legacy
 *     optional/extra fields never break existing traffic;
 *   - `1` / `enforce` → request/query/params violations throw `HttpError(400, 'VALIDATION')`;
 *   - `0` / `off` → completely disabled (instant rollback, no redeploy needed).
 *
 * Only violation *paths and messages* are logged — never values (passwords, tokens, PII).
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createLimitRegistry, type LimitOnHit, type LimitTier } from '@openclaude/kernel'
import { HTTP_REST_CONTRACTS, type HttpRouteContractDef } from '@openclaude/protocol'
import type { Static, TSchema } from '@sinclair/typebox'
import { TypeCompiler, type TypeCheck } from '@sinclair/typebox/compiler'
import { resolveConfigWithLegacy } from '../configRegistry/index.js'
import { HttpError } from '../http/util.js'
import { type Logger, rootLogger } from '../logging/logger.js'

export const CONTRACT_STRICT_REQ_ENV = 'OC_CONTRACT_STRICT_REQ'

export type ContractStrictMode = 'off' | 'observe' | 'enforce'

export interface ContractIssue {
  path: string
  message: string
}

export interface MatchedHttpRestContract {
  readonly key: string
  readonly def: HttpRouteContractDef
  readonly params: Readonly<Record<string, string>>
}

const _lim = createLimitRegistry()
const reg = (
  id: string,
  value: number,
  unit: string,
  rationale: string,
  tier: LimitTier = 'L1_protocol',
  onHit: LimitOnHit = 'truncate_with_ref',
) => {
  _lim.register({
    id,
    domain: 'commercial.http_contract_validator',
    tier,
    unit,
    rationale,
    onHit,
    owner: 'interface-http',
    value,
  })
  return _lim.resolve(id)
}

const MAX_ISSUES = reg(
  'commercial.http_contract_validator.max_issues',
  8,
  'items',
  'Maximum validation issues collected per REST contract check',
)
const MAX_OBSERVED_RES_BYTES = reg(
  'commercial.http_contract_validator.max_observed_res_bytes',
  256 * 1024,
  'bytes',
  'Maximum buffered JSON response payload size for passive contract observation',
  'L2_budget',
)

/** Parse `OC_CONTRACT_STRICT_REQ`. Unknown values fall back to the safe default (`observe`). */
export function resolveContractStrictMode(
  env?: Record<string, string | undefined>,
): ContractStrictMode {
  const rawVal =
    env !== undefined
      ? env[CONTRACT_STRICT_REQ_ENV]
      : resolveConfigWithLegacy<string | undefined>(CONTRACT_STRICT_REQ_ENV, () => undefined)
  const raw = rawVal?.trim().toLowerCase()
  if (raw === '1' || raw === 'true' || raw === 'enforce') return 'enforce'
  if (raw === '0' || raw === 'false' || raw === 'off') return 'off'
  return 'observe'
}

const checkerBySchema = new WeakMap<TSchema, TypeCheck<TSchema>>()

/** Compile (once) and cache a checker for `schema`. */
export function compileContract<S extends TSchema>(schema: S): TypeCheck<S> {
  let checker = checkerBySchema.get(schema)
  if (!checker) {
    checker = TypeCompiler.Compile(schema)
    checkerBySchema.set(schema, checker)
  }
  return checker as unknown as TypeCheck<S>
}

/** Pre-compile request/query/params/response validators at boot so hot paths never compile. */
export function precompileContractValidators(
  routeKeys: readonly string[] = Object.keys(HTTP_REST_CONTRACTS),
): number {
  let n = 0
  for (const key of routeKeys) {
    const def = HTTP_REST_CONTRACTS[key]
    if (!def) continue
    if (def.request) {
      compileContract(def.request)
      n++
    }
    compileContract(def.response)
    n++
  }
  return n
}

// ─── Path-Template Contract Matcher (`matchHttpRestContract`) ────────────────

interface CompiledTemplateRoute {
  readonly key: string
  readonly method: string
  readonly def: HttpRouteContractDef
  readonly paramNames: readonly string[]
  readonly regex: RegExp
  /** Higher = more literal segments, matched before broader templates. */
  readonly literalCount: number
  readonly segmentCount: number
}

interface CompiledContractIndex {
  readonly source: Readonly<Record<string, HttpRouteContractDef>>
  readonly exactByKey: ReadonlyMap<string, HttpRouteContractDef>
  readonly templatesByMethod: ReadonlyMap<string, readonly CompiledTemplateRoute[]>
}

let cachedIndex: CompiledContractIndex | null = null

function escapeRegexSegment(seg: string): string {
  return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function buildContractIndex(
  contracts: Readonly<Record<string, HttpRouteContractDef>>,
): CompiledContractIndex {
  const exactByKey = new Map<string, HttpRouteContractDef>()
  const byMethod = new Map<string, CompiledTemplateRoute[]>()

  for (const [key, def] of Object.entries(contracts)) {
    const method = def.method.toUpperCase()
    if (!def.path.includes(':')) {
      exactByKey.set(`${method} ${def.path}`, def)
      continue
    }
    const segments = def.path.split('/').filter(Boolean)
    const paramNames: string[] = []
    let literalCount = 0
    const regexParts = segments.map((seg) => {
      if (seg.startsWith(':') && seg.length > 1) {
        paramNames.push(seg.slice(1))
        return '([^/]+)'
      }
      literalCount++
      return escapeRegexSegment(seg)
    })
    const compiled: CompiledTemplateRoute = {
      key,
      method,
      def,
      paramNames,
      regex: new RegExp(`^/${regexParts.join('/')}$`),
      literalCount,
      segmentCount: segments.length,
    }
    const list = byMethod.get(method) ?? []
    list.push(compiled)
    byMethod.set(method, list)
  }

  for (const list of byMethod.values()) {
    list.sort(
      (a, b) =>
        b.literalCount - a.literalCount ||
        b.segmentCount - a.segmentCount ||
        a.key.localeCompare(b.key),
    )
  }

  return { source: contracts, exactByKey, templatesByMethod: byMethod }
}

function getContractIndex(
  contracts: Readonly<Record<string, HttpRouteContractDef>> = HTTP_REST_CONTRACTS,
): CompiledContractIndex {
  if (contracts === HTTP_REST_CONTRACTS) {
    if (!cachedIndex || cachedIndex.source !== contracts) {
      cachedIndex = buildContractIndex(contracts)
    }
    return cachedIndex
  }
  return buildContractIndex(contracts)
}

function normalizePathname(pathname: string): string {
  const qIdx = pathname.indexOf('?')
  const clean = qIdx >= 0 ? pathname.slice(0, qIdx) : pathname
  if (clean.length > 1 && clean.endsWith('/')) return clean.slice(0, -1)
  return clean || '/'
}

function safeDecodeParam(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

/**
 * Match an HTTP `(method, pathname)` against `HTTP_REST_CONTRACTS`.
 * Literal routes always win over templated `:param` routes; multi-literal templates win over
 * broader single-literal templates (e.g. `/api/me/api-keys/models` wins over `/api/me/api-keys/:id`).
 */
export function matchHttpRestContract(
  method: string,
  pathname: string,
  contracts: Readonly<Record<string, HttpRouteContractDef>> = HTTP_REST_CONTRACTS,
): MatchedHttpRestContract | null {
  const upper = method.trim().toUpperCase()
  const normPath = normalizePathname(pathname)
  const idx = getContractIndex(contracts)

  const exactKey = `${upper} ${normPath}`
  const exact = idx.exactByKey.get(exactKey)
  if (exact) {
    return { key: exactKey, def: exact, params: {} }
  }

  const templates = idx.templatesByMethod.get(upper)
  if (!templates) return null
  for (const tpl of templates) {
    const m = tpl.regex.exec(normPath)
    if (!m) continue
    const params: Record<string, string> = {}
    for (let i = 0; i < tpl.paramNames.length; i++) {
      params[tpl.paramNames[i]!] = safeDecodeParam(m[i + 1] ?? '')
    }
    return { key: tpl.key, def: tpl.def, params }
  }
  return null
}

// ─── Issue Collection & Request / Query / Response Validation ────────────────

/** Collect violations for `value` against `schema` (paths + messages only, never values). */
export function collectContractIssues(schema: TSchema, value: unknown): ContractIssue[] {
  const checker = compileContract(schema)
  if (checker.Check(value)) return []
  const issues: ContractIssue[] = []
  for (const err of checker.Errors(value)) {
    issues.push({ path: err.path || '/', message: err.message })
    if (issues.length >= MAX_ISSUES) break
  }
  return issues.length > 0 ? issues : [{ path: '/', message: 'contract violation' }]
}

/** Validate a request body against the registered contract; `null` when the route has none. */
export function validateRequestContract(routeKey: string, body: unknown): ContractIssue[] | null {
  const def = HTTP_REST_CONTRACTS[routeKey]
  if (!def?.request) return null
  return collectContractIssues(def.request, body)
}

function coerceQueryScalar(propSchema: Record<string, unknown> | undefined, raw: string): unknown {
  if (!propSchema) return raw
  const t = propSchema.type
  if (t === 'integer' || t === 'number') {
    if (raw.trim() === '') return raw
    const n = Number(raw)
    return Number.isNaN(n) ? raw : n
  }
  if (t === 'boolean') {
    if (raw === 'true' || raw === '1') return true
    if (raw === 'false' || raw === '0') return false
    return raw
  }
  if (Array.isArray(propSchema.anyOf)) {
    for (const branch of propSchema.anyOf) {
      if (branch && typeof branch === 'object') {
        const coerced = coerceQueryScalar(branch as Record<string, unknown>, raw)
        if (coerced !== raw) return coerced
      }
    }
  }
  return raw
}

export function coerceSearchParamsForQuerySchema(
  querySchema: TSchema,
  searchParams: URLSearchParams,
): Record<string, unknown> {
  const props =
    (querySchema as unknown as { properties?: Record<string, Record<string, unknown>> })
      .properties ?? {}
  const out: Record<string, unknown> = {}
  for (const [k, v] of searchParams.entries()) {
    out[k] = coerceQueryScalar(props[k], v)
  }
  return out
}

/** Validate URL query parameters against a route's registered `query` schema (`null` if none). */
export function validateQueryContract(
  routeKey: string,
  searchParams: URLSearchParams | Record<string, unknown>,
): ContractIssue[] | null {
  const def = HTTP_REST_CONTRACTS[routeKey]
  if (!def?.query) return null
  const value =
    searchParams instanceof URLSearchParams
      ? coerceSearchParamsForQuerySchema(def.query, searchParams)
      : searchParams
  return collectContractIssues(def.query, value)
}

function warnContractObserverInternalError(
  sink: Pick<Logger, 'warn'>,
  fields: Record<string, unknown>,
  err: unknown,
): void {
  try {
    sink.warn('contract_observer_internal_error', {
      ...fields,
      err: err instanceof Error ? err.message : String(err),
    })
  } catch {
    /* logger must never turn observe mode into an unhandled request error */
  }
}

/**
 * Boundary request check. Observe mode logs, enforce mode throws `HttpError(400)`.
 * An absent/`null` body is treated as `{}` for routes whose request fields are all optional.
 */
export function enforceRequestContract(
  routeKey: string,
  body: unknown,
  log?: Pick<Logger, 'warn'>,
  env?: Record<string, string | undefined>,
): void {
  const mode = resolveContractStrictMode(env)
  if (mode === 'off') return
  const sink = log ?? rootLogger
  let issues: ContractIssue[] | null
  try {
    issues = validateRequestContract(routeKey, body ?? {})
  } catch (err) {
    if (mode === 'enforce') throw err
    warnContractObserverInternalError(sink, { route: routeKey, mode }, err)
    return
  }
  if (!issues || issues.length === 0) return
  try {
    sink.warn('contract_request_violation', { route: routeKey, mode, issues })
  } catch (err) {
    if (mode === 'enforce') throw err
  }
  if (mode === 'enforce') {
    throw new HttpError(400, 'VALIDATION', `request does not match contract for ${routeKey}`, {
      issues,
    })
  }
}

function shouldObserveResponses(env?: Record<string, string | undefined>): boolean {
  const mode = resolveContractStrictMode(env)
  if (mode === 'off') return false
  const nodeEnv =
    env !== undefined
      ? env.NODE_ENV
      : resolveConfigWithLegacy<string | undefined>('NODE_ENV', () => undefined)
  return mode === 'enforce' || nodeEnv !== 'production'
}

/**
 * Identity helper binding a handler payload to its response schema at compile time
 * (`payload: Static<S>`) and warning at runtime on drift (non-production / enforce only).
 */
export function contractPayload<S extends TSchema>(
  schema: S,
  payload: Static<S>,
  log?: Pick<Logger, 'warn'>,
  routeKey?: string,
  env?: Record<string, string | undefined>,
): Static<S> {
  if (shouldObserveResponses(env)) {
    const sink = log ?? rootLogger
    try {
      const issues = collectContractIssues(schema, payload)
      if (issues.length > 0) {
        sink.warn('contract_response_violation', { route: routeKey ?? 'unknown', issues })
      }
    } catch (err) {
      warnContractObserverInternalError(sink, { route: routeKey ?? 'unknown', side: 'response' }, err)
    }
  }
  return payload
}

// ─── Automatic Pre-Route Contract Observer / Validator Hook ──────────────────

const observedRequests = new WeakSet<IncomingMessage>()

function attachResponseContractTap(
  res: ServerResponse,
  matched: MatchedHttpRestContract,
  sink: Pick<Logger, 'warn'>,
): void {
  const chunks: Buffer[] = []
  let totalBytes = 0
  let overflowed = false

  const recordChunk = (chunk: unknown, encoding?: BufferEncoding) => {
    if (overflowed || chunk == null) return
    const buf = Buffer.isBuffer(chunk)
      ? chunk
      : typeof chunk === 'string'
        ? Buffer.from(chunk, encoding ?? 'utf8')
        : chunk instanceof Uint8Array
          ? Buffer.from(chunk)
          : null
    if (!buf) {
      overflowed = true
      return
    }
    totalBytes += buf.length
    if (totalBytes > MAX_OBSERVED_RES_BYTES) {
      overflowed = true
      chunks.length = 0
      return
    }
    chunks.push(buf)
  }

  const origWrite = res.write.bind(res)
  const origEnd = res.end.bind(res)

  res.write = ((chunk: any, encoding?: any, cb?: any): boolean => {
    recordChunk(chunk, typeof encoding === 'string' ? (encoding as BufferEncoding) : undefined)
    return origWrite(chunk, encoding, cb)
  }) as typeof res.write

  res.end = ((chunk?: any, encoding?: any, cb?: any): ServerResponse => {
    if (typeof chunk !== 'function' && chunk !== undefined) {
      recordChunk(chunk, typeof encoding === 'string' ? (encoding as BufferEncoding) : undefined)
    }
    const result = origEnd(chunk, encoding, cb)
    try {
      if (!overflowed && res.statusCode >= 200 && res.statusCode < 300 && totalBytes > 0) {
        const ct = String(res.getHeader('content-type') ?? '').toLowerCase()
        if (ct.includes('application/json')) {
          const rawText = Buffer.concat(chunks).toString('utf8').trim()
          if (rawText.startsWith('{') || rawText.startsWith('[')) {
            const parsed: unknown = JSON.parse(rawText)
            const issues = collectContractIssues(matched.def.response, parsed)
            if (issues.length > 0) {
              sink.warn('contract_response_violation', { route: matched.key, issues })
            }
          }
        }
      }
    } catch {
      /* never disrupt outgoing HTTP response on observer parse edge cases */
    }
    return result
  }) as typeof res.end
}

export interface ObserveHttpRestPreRouteInput {
  readonly req: IncomingMessage
  readonly res: ServerResponse
  readonly method: string
  readonly url: string
  /** Optional pre-parsed body (validated immediately when supplied). */
  readonly body?: unknown
  readonly log?: Pick<Logger, 'warn'>
  readonly env?: Record<string, string | undefined>
  readonly contracts?: Readonly<Record<string, HttpRouteContractDef>>
}

/**
 * Automatic non-breaking pre-route contract observer/validator hook wired in `preRouteDispatch.ts`.
 */
export function observeHttpRestPreRoute(
  input: ObserveHttpRestPreRouteInput,
): MatchedHttpRestContract | null {
  const mode = resolveContractStrictMode(input.env)
  if (mode === 'off') return null
  const sink = input.log ?? rootLogger

  try {
    if (observedRequests.has(input.req)) return null
    observedRequests.add(input.req)

    let parsedUrl: URL
    try {
      parsedUrl = new URL(input.url || '/', 'http://localhost')
    } catch {
      return null
    }

    const matched = matchHttpRestContract(input.method, parsedUrl.pathname, input.contracts)
    if (!matched) return null

    if (matched.def.params) {
      const paramIssues = collectContractIssues(matched.def.params, matched.params)
      if (paramIssues.length > 0) {
        sink.warn('contract_params_violation', { route: matched.key, mode, issues: paramIssues })
        if (mode === 'enforce') {
          throw new HttpError(
            400,
            'VALIDATION',
            `path params do not match contract for ${matched.key}`,
            { issues: paramIssues },
          )
        }
      }
    }

    if (matched.def.query) {
      const coercedQuery = coerceSearchParamsForQuerySchema(
        matched.def.query,
        parsedUrl.searchParams,
      )
      const queryIssues = collectContractIssues(matched.def.query, coercedQuery)
      if (queryIssues.length > 0) {
        sink.warn('contract_query_violation', { route: matched.key, mode, issues: queryIssues })
        if (mode === 'enforce') {
          throw new HttpError(
            400,
            'VALIDATION',
            `query parameters do not match contract for ${matched.key}`,
            { issues: queryIssues },
          )
        }
      }
    }

    if (input.body !== undefined && matched.def.request) {
      const bodyIssues = collectContractIssues(matched.def.request, input.body ?? {})
      if (bodyIssues.length > 0) {
        sink.warn('contract_request_violation', { route: matched.key, mode, issues: bodyIssues })
        if (mode === 'enforce') {
          throw new HttpError(
            400,
            'VALIDATION',
            `request does not match contract for ${matched.key}`,
            {
              issues: bodyIssues,
            },
          )
        }
      }
    }

    if (shouldObserveResponses(input.env)) {
      attachResponseContractTap(input.res, matched, sink)
    }

    return matched
  } catch (err) {
    if (mode === 'enforce') {
      throw err
    }
    warnContractObserverInternalError(
      sink,
      { method: input.method, url: input.url, mode },
      err,
    )
    return null
  }
}
