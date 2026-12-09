/**
 * REST contract validator (OCV5-1151 / P1-3) — boundary `TypeCompiler` checks over the shared
 * `@openclaude/protocol` `HTTP_REST_CONTRACTS` TypeBox single source of truth.
 *
 * Request side  : `enforceRequestContract(routeKey, body, log)`
 *   - `OC_CONTRACT_STRICT_REQ` unset / `observe` (default) → violations are *logged only*
 *     (`contract_request_violation`), never rejected, so legacy clients are never misfired;
 *   - `1` / `enforce`  → violations throw the standard `HttpError(400, 'VALIDATION')`;
 *   - `0` / `off`      → completely disabled (instant rollback, no redeploy needed).
 * Response side : `contractPayload(schema, payload, log, routeKey)` is an identity helper whose
 *   generic signature forces handlers to build a `Static<typeof XxxResponseSchema>`; the runtime
 *   check only warns (`contract_response_violation`) and is active when `NODE_ENV !== 'production'`
 *   or strict mode is `enforce`, so production throughput is untouched by default.
 *
 * Schemas stay open (no `additionalProperties: false`): extra fields sent by old clients pass
 * through untouched. Only violation *paths and messages* are logged — never values (passwords,
 * tokens).
 */
import { HTTP_REST_CONTRACTS } from '@openclaude/protocol'
import type { Static, TSchema } from '@sinclair/typebox'
import { TypeCompiler, type TypeCheck } from '@sinclair/typebox/compiler'
import { type Logger, rootLogger } from '../logging/logger.js'
import { HttpError } from './util.js'

export const CONTRACT_STRICT_REQ_ENV = 'OC_CONTRACT_STRICT_REQ'

export type ContractStrictMode = 'off' | 'observe' | 'enforce'

export interface ContractIssue {
  path: string
  message: string
}

/** Parse `OC_CONTRACT_STRICT_REQ`. Unknown values fall back to the safe default (`observe`). */
export function resolveContractStrictMode(
  env: Record<string, string | undefined> = process.env,
): ContractStrictMode {
  const raw = env[CONTRACT_STRICT_REQ_ENV]?.trim().toLowerCase()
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

/** Pre-compile request/response validators at module start (boot) so the hot path never compiles. */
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

const MAX_ISSUES = 8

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

/**
 * Boundary request check. Observe mode logs, enforce mode throws `HttpError(400)`.
 * An absent/`null` body is treated as `{}` for routes whose request fields are all optional.
 */
export function enforceRequestContract(
  routeKey: string,
  body: unknown,
  log?: Pick<Logger, 'warn'>,
  env: Record<string, string | undefined> = process.env,
): void {
  const mode = resolveContractStrictMode(env)
  if (mode === 'off') return
  const issues = validateRequestContract(routeKey, body ?? {})
  if (!issues || issues.length === 0) return
  const sink = log ?? rootLogger
  sink.warn('contract_request_violation', { route: routeKey, mode, issues })
  if (mode === 'enforce') {
    throw new HttpError(400, 'VALIDATION', `request does not match contract for ${routeKey}`, {
      issues,
    })
  }
}

function shouldObserveResponses(env: Record<string, string | undefined>): boolean {
  const mode = resolveContractStrictMode(env)
  if (mode === 'off') return false
  return mode === 'enforce' || env.NODE_ENV !== 'production'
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
  env: Record<string, string | undefined> = process.env,
): Static<S> {
  if (shouldObserveResponses(env)) {
    const issues = collectContractIssues(schema, payload)
    if (issues.length > 0) {
      const sink = log ?? rootLogger
      sink.warn('contract_response_violation', { route: routeKey ?? 'unknown', issues })
    }
  }
  return payload
}
