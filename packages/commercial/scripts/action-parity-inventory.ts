/**
 * PR-0 Action-Parity Inventory — single authoritative extractor, baseline writer & pure validator.
 *
 * Authoritative sources (all live, zero hand-fabricated routes):
 *   1. `http_commercial`  — static scan of `resolveRouterTableFiles(ROUTER_TS)` (reuses
 *                           `admin-route-inventory.ts` for table discovery and handler normalization)
 *   2. `http_org`         — live import of `ORG_ROUTES` from `src/http/org/routes.ts`
 *   3. `system_operation` — live instantiation of all 14 `oc-system` operation factories into
 *                           `SystemOperationRegistry` (stub authorize/runner, no DB I/O)
 *   4. `gateway_bridge`   — live import of `BRIDGE_API_ALLOWLIST` from `@openclaude/gateway`
 *
 * Tests MUST remain strictly read-only; updating `arch/action-parity-inventory.json` is done
 * exclusively by running this CLI script directly so every baseline diff is reviewed in git.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { BRIDGE_API_ALLOWLIST } from '@openclaude/gateway'
import { FLOW_BRIDGE_PREFIX } from '../src/flow/protocol.js'
import { SELFHEAL_REPAIRS_PREFIX } from '../src/http/internal/selfhealRepairs.js'
import { ORG_ROUTES } from '../src/http/org/routes.js'
import { MUSE_BRIDGE_PREFIX } from '../src/muse/protocol.js'
import { instantiateStaticSystemOperations } from '../src/system-assistant/assemble.js'
import type { SystemOperation } from '../src/system-assistant/operations.js'
import { ROUTER_TS, normalizeHandler, resolveRouterTableFiles } from './admin-route-inventory.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

export const ACTION_PARITY_BASELINE_JSON = path.resolve(
  __dirname,
  '../../../arch/action-parity-inventory.json',
)

export const PRE_ROUTE_DISPATCH_TS = path.resolve(
  __dirname,
  '../src/http/routes/preRouteDispatch.ts',
)

/**
 * Explicit baseline allowlist for legacy `/api/assistant/*` gateway bridge routes.
 * New `/api/assistant/*` routes MUST be explicitly classified or bound to `operationIds`
 * instead of silently passing as `partial`.
 */
const LEGACY_ASSISTANT_BRIDGE_LABELS: ReadonlySet<string> = new Set([
  '/api/assistant/artifacts',
  '/api/assistant/artifacts/preview',
  '/api/assistant/cluster',
  '/api/assistant/cluster/command',
  '/api/assistant/cluster/edges',
  '/api/assistant/cluster/edges/:id',
  '/api/assistant/cluster/edges/:id/test',
  '/api/assistant/cluster/nodes',
  '/api/assistant/cluster/nodes/:id',
  '/api/assistant/cluster/nodes/:id/runs',
  '/api/assistant/cluster/nodes/:id/runs/:runId',
  '/api/assistant/cluster/nodes/:id/steer',
  '/api/assistant/cluster/nodes/:id/wake',
  '/api/assistant/cluster/nodes/:id/webhook',
  '/api/assistant/cluster/nodes/:id/webhook/test',
  '/api/assistant/cluster/relayout',
  '/api/assistant/cluster/seed',
  '/api/assistant/cluster/webhooks/:hookId',
  '/api/assistant/confirmations/:id/resolve',
  '/api/assistant/dispatch',
  '/api/assistant/inbox/mark-read',
  '/api/assistant/inflight',
  '/api/assistant/metrics',
  '/api/assistant/office',
  '/api/assistant/preferences',
  '/api/assistant/preferences/reset-learning',
  '/api/assistant/primary-session',
  '/api/assistant/schedules',
  '/api/assistant/schedules/:id',
  '/api/assistant/sessions',
  '/api/assistant/sessions/:id/actions',
  '/api/assistant/sessions/:id/peek',
  '/api/assistant/workers/:jobId/cancel',
  '/api/assistant/workers/:jobId/retry',
  '/api/assistant/workers/:jobId/steer',
])

/**
 * Explicit baseline allowlist for legacy `http_org` routes without bound `operationIds`.
 * Any newly added `ORG_ROUTES` entry MUST bind `operationIds` or be explicitly registered here
 * instead of silently auto-classifying as `partial`.
 */
const LEGACY_ORG_ROUTE_KEYS: ReadonlySet<string> = new Set([
  'DELETE:/api/org/invitations/:id',
  'DELETE:/api/org/invite-links/:id',
  'DELETE:/api/org/members/:uid',
  'DELETE:/api/org/skills/:slug',
  'DELETE:/api/org/teams/:teamId',
  'GET:/api/org',
  'GET:/api/org/audit',
  'GET:/api/org/balance',
  'GET:/api/org/directory',
  'GET:/api/org/invitations',
  'GET:/api/org/invitations/preview',
  'GET:/api/org/invite-links',
  'GET:/api/org/invoice-profile',
  'GET:/api/org/invoices',
  'GET:/api/org/ledger',
  'GET:/api/org/members',
  'GET:/api/org/orders',
  'GET:/api/org/plans',
  'GET:/api/org/skills',
  'GET:/api/org/subscription',
  'GET:/api/org/teams',
  'GET:/api/org/usage',
  'PATCH:/api/org/members/:uid',
  'PATCH:/api/org/settings',
  'PATCH:/api/org/teams/:teamId',
  'POST:/api/org/invitations',
  'POST:/api/org/invitations/accept',
  'POST:/api/org/invitations/batch',
  'POST:/api/org/invite-links',
  'POST:/api/org/invoices',
  'POST:/api/org/leave',
  'POST:/api/org/provision',
  'POST:/api/org/seats',
  'POST:/api/org/skills/install',
  'POST:/api/org/subscribe',
  'POST:/api/org/teams',
  'POST:/api/org/topup',
  'POST:/api/org/transfer-owner',
  'PUT:/api/org/invoice-profile',
  'PUT:/api/org/teams/:teamId/members',
])

export type SourceSurface = 'http_commercial' | 'http_org' | 'system_operation' | 'gateway_bridge'

export type CoverageStatus = 'full' | 'partial' | 'manual_l3' | 'exempt_internal' | 'unresolved'

export type BusinessCapability =
  | 'readable'
  | 'direct_writable'
  | 'confirm_required'
  | 'manual_only'
  | 'exempt'
  | 'unverified'

export type TargetMilestone = 'P0' | 'P1' | 'P2-A' | 'P2-B' | 'P2-C' | 'P3' | 'N/A'

export interface ActionParityExemption {
  reason: string
  expiresAt: string
}

export interface ActionParityEntry {
  actionKey: string
  sourceSurface: SourceSurface
  method: string | null
  canonicalPath: string | null
  operationIds: string[]
  subAction: string | null
  businessHandler: string
  authoritativePolicyId: string
  coverageStatus: CoverageStatus
  businessCapability: BusinessCapability
  criticalDomain: boolean
  owner: string
  targetMilestone: TargetMilestone
  exemption?: ActionParityExemption
}

export interface ActionParitySummary {
  totalEntries: number
  bySurface: Record<SourceSurface, number>
  byCoverageStatus: Record<CoverageStatus, number>
  byBusinessCapability: Record<BusinessCapability, number>
  criticalDomainCount: number
  linkedOperationCount: number
}

export interface ActionParityInventoryFile {
  schemaVersion: 1
  summary: ActionParitySummary
  entries: ActionParityEntry[]
}

export interface ValidationError {
  code:
    | 'INVALID_SCHEMA_VERSION'
    | 'DUPLICATE_ACTION_KEY'
    | 'UNSORTED_ENTRIES'
    | 'UNREGISTERED_ENTRY'
    | 'REMOVED_ENTRY'
    | 'MODIFIED_ENTRY'
    | 'NEW_UNRESOLVED_ENTRY'
    | 'CRITICAL_DOMAIN_UNRESOLVED'
    | 'CRITICAL_DOMAIN_EXEMPT'
    | 'CRITICAL_DOMAIN_MISSING_POLICY'
    | 'MISSING_POLICY_ID'
    | 'UNKNOWN_OPERATION_ID'
    | 'NON_HTTP_FAKE_ROUTE'
    | 'HTTP_MISSING_ROUTE'
    | 'INVALID_EXEMPTION'
    | 'EXPIRED_EXEMPTION'
    | 'UNEXPECTED_EXEMPTION'
  actionKey: string
  message: string
}

export interface RawCommercialRoute {
  method: string
  pathKind: 'path' | 'pathPrefix'
  pathValue: string
  handler: string
  sourceFile: string
}

const KNOWN_PATH_CONSTANTS: Readonly<Record<string, string>> = Object.freeze({
  MUSE_BRIDGE_PREFIX,
  FLOW_BRIDGE_PREFIX,
  SELFHEAL_REPAIRS_PREFIX,
})

const VALID_HTTP_METHODS = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
  'ANY',
])

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const EXEMPTION_EXPIRES_AT = '2027-06-30'

function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Normalize a commercial route handler expression.
 * Reuses `normalizeHandler` from `admin-route-inventory.ts` and additionally supports
 * `core.<fn>` property references used by modular route tables.
 */
export function normalizeCommercialHandler(expr: string): string {
  const trimmed = expr.trim()
  const memberMatch = /^(\w+)\.(\w+)$/.exec(trimmed)
  if (memberMatch) {
    return memberMatch[1] === 'core' ? memberMatch[2]! : trimmed
  }
  return normalizeHandler(trimmed)
}

/**
 * Extract top-level `{ ... }` route object literals from every `return [ ... ]`
 * block inside `build*Routes` functions in a route table TypeScript source file.
 * Handles comments, string/template literals, and nested braces in inline arrow handlers.
 */
function extractRouteObjectLiterals(src: string): string[] {
  const results: string[] = []
  const fnRe = /export\s+function\s+build\w+Routes\b/g
  for (const fnMatch of src.matchAll(fnRe)) {
    const returnIdx = src.indexOf('return [', fnMatch.index!)
    if (returnIdx < 0) continue
    const arrStart = src.indexOf('[', returnIdx)
    if (arrStart < 0) continue

    let bracketDepth = 0
    let parenDepth = 0
    let braceDepth = 0
    let objStart = -1
    let i = arrStart

    while (i < src.length) {
      const ch = src[i]!
      const next = src[i + 1]

      // Line comment
      if (ch === '/' && next === '/') {
        const nl = src.indexOf('\n', i + 2)
        i = nl < 0 ? src.length : nl + 1
        continue
      }
      // Block comment
      if (ch === '/' && next === '*') {
        const end = src.indexOf('*/', i + 2)
        i = end < 0 ? src.length : end + 2
        continue
      }
      // String / template literals
      if (ch === "'" || ch === '"' || ch === '`') {
        const quote = ch
        i++
        while (i < src.length) {
          if (src[i] === '\\') {
            i += 2
            continue
          }
          if (src[i] === quote) {
            i++
            break
          }
          i++
        }
        continue
      }

      if (ch === '[') {
        bracketDepth++
      } else if (ch === ']') {
        bracketDepth--
        if (bracketDepth === 0) break
      } else if (ch === '(') {
        parenDepth++
      } else if (ch === ')') {
        parenDepth--
      } else if (ch === '{') {
        if (bracketDepth === 1 && parenDepth === 0 && braceDepth === 0) {
          objStart = i
        }
        braceDepth++
      } else if (ch === '}') {
        braceDepth--
        if (bracketDepth === 1 && parenDepth === 0 && braceDepth === 0 && objStart >= 0) {
          results.push(src.slice(objStart, i + 1))
          objStart = -1
        }
      }
      i++
    }
  }
  return results
}

function parseCommercialRouteObject(objSrc: string, sourceFile: string): RawCommercialRoute {
  const inner = objSrc.slice(1, -1).trim()
  const headerRe =
    /^method:\s*(?:['"]([A-Z]+)['"]|(ANY_METHOD))\s*,\s*(path|pathPrefix):\s*(?:['"]([^'"]+)['"]|([A-Z][A-Z0-9_]*))\s*,\s*handler:\s*([\s\S]+?)\s*,?\s*$/
  const m = headerRe.exec(inner)
  if (!m) {
    throw new Error(
      `action-parity-inventory: failed to parse commercial route object in ${sourceFile}: ${objSrc.slice(0, 160)}`,
    )
  }

  const method = m[1] ?? (m[2] === 'ANY_METHOD' ? 'ANY' : '')
  if (!VALID_HTTP_METHODS.has(method)) {
    throw new Error(`action-parity-inventory: invalid HTTP method "${method}" in ${sourceFile}`)
  }

  const pathKind = m[3]! as 'path' | 'pathPrefix'
  let pathValue = m[4]
  if (!pathValue) {
    const constName = m[5]!
    const resolved = KNOWN_PATH_CONSTANTS[constName]
    if (!resolved) {
      throw new Error(
        `action-parity-inventory: unknown path constant "${constName}" in ${sourceFile}`,
      )
    }
    pathValue = resolved
  }

  const handler = normalizeCommercialHandler(m[6]!)
  return { method, pathKind, pathValue, handler, sourceFile }
}

interface PreRouteSpec {
  readonly method: string
  readonly pathKind: 'path' | 'pathPrefix'
  readonly pathValue: string
  readonly handler: string
  readonly marker: RegExp
}

const PRE_ROUTE_DISPATCH_SPECS: readonly PreRouteSpec[] = [
  {
    method: 'POST',
    pathKind: 'path',
    pathValue: '/api/sessions/:id/swarm/command',
    handler: 'handleCommercialSwarmCommand',
    marker: /\/api\/sessions\/:id\/swarm\/command/,
  },
  {
    method: 'ANY',
    pathKind: 'path',
    pathValue: '/api/sessions/:id/background-tasks',
    handler: 'handleCommercialSessionBackgroundTasks',
    marker: /\/api\/sessions\/:id\/background-tasks/,
  },
  {
    method: 'ANY',
    pathKind: 'path',
    pathValue: '/api/sessions/:id/codex-ultra',
    handler: 'handleCommercialSessionBackgroundTasks#codex-ultra',
    marker: /\/api\/sessions\/:id\/codex-ultra/,
  },
  {
    method: 'POST',
    pathKind: 'path',
    pathValue: '/api/agents/:id/browser/stream-ticket',
    handler: 'handleCreateLiveBrowserStreamTicket',
    marker: /\/api\/agents\/:id\/browser\/stream-ticket/,
  },
  {
    method: 'ANY',
    pathKind: 'pathPrefix',
    pathValue: '/api/v1/',
    handler: 'externalDeveloperApi#openai',
    marker: /path\.startsWith\(['"]\/api\/v1\/['"]\)/,
  },
  {
    method: 'ANY',
    pathKind: 'pathPrefix',
    pathValue: '/api/v1beta/',
    handler: 'externalDeveloperApi#gemini_v1beta',
    marker: /path\.startsWith\(['"]\/api\/v1beta\/['"]\)/,
  },
  {
    method: 'ANY',
    pathKind: 'pathPrefix',
    pathValue: '/api/gemini/',
    handler: 'externalDeveloperApi#gemini',
    marker: /path\.startsWith\(['"]\/api\/gemini\/['"]\)/,
  },
  {
    method: 'GET',
    pathKind: 'path',
    pathValue: '/api/anthropic/v1/models',
    handler: 'externalApiKeyModels',
    marker: /\/api\/anthropic\/v1\/models/,
  },
  {
    method: 'GET',
    pathKind: 'path',
    pathValue: '/api/anthropic/v1/usage',
    handler: 'externalApiKeyUsage',
    marker: /\/api\/anthropic\/v1\/usage/,
  },
  {
    method: 'POST',
    pathKind: 'path',
    pathValue: '/api/anthropic/v1/messages',
    handler: 'externalApiKeyProxy#messages',
    marker: /\/api\/anthropic\/v1\/messages['"]/,
  },
  {
    method: 'POST',
    pathKind: 'path',
    pathValue: '/api/anthropic/v1/messages/count_tokens',
    handler: 'externalApiKeyProxy#count_tokens',
    marker: /\/api\/anthropic\/v1\/messages\/count_tokens/,
  },
]

/** Extract user-facing pre-routes handled in `src/http/routes/preRouteDispatch.ts`. */
export function extractPreRouteDispatchRoutes(
  preRouteFile = PRE_ROUTE_DISPATCH_TS,
): RawCommercialRoute[] {
  if (!fs.existsSync(preRouteFile)) return []
  const src = fs.readFileSync(preRouteFile, 'utf8')
  const rel = path.basename(preRouteFile)
  const out: RawCommercialRoute[] = []
  for (const spec of PRE_ROUTE_DISPATCH_SPECS) {
    if (spec.marker.test(src)) {
      out.push({
        method: spec.method,
        pathKind: spec.pathKind,
        pathValue: spec.pathValue,
        handler: spec.handler,
        sourceFile: rel,
      })
    }
  }
  return out
}

/** Extract all commercial HTTP routes across `router.ts`, assembled route tables, and `preRouteDispatch.ts`. */
export function extractCommercialRoutes(
  routerFile = ROUTER_TS,
  preRouteFile = PRE_ROUTE_DISPATCH_TS,
): RawCommercialRoute[] {
  const out: RawCommercialRoute[] = []
  for (const file of resolveRouterTableFiles(routerFile)) {
    const src = fs.readFileSync(file, 'utf8')
    const rel = path.basename(file)
    for (const objSrc of extractRouteObjectLiterals(src)) {
      out.push(parseCommercialRouteObject(objSrc, rel))
    }
  }
  out.push(...extractPreRouteDispatchRoutes(preRouteFile))
  return out
}

interface SubActionExpansionSpec {
  parentMethod: string
  parentPathKind: 'path' | 'pathPrefix'
  parentPathValue: string
  subActions: ReadonlyArray<{
    subAction: string
    businessHandler: string
    operationIds: readonly string[]
    authoritativePolicyId: string
    coverageStatus: CoverageStatus
    businessCapability: BusinessCapability
    criticalDomain: boolean
    owner: string
    targetMilestone: TargetMilestone
  }>
}

/**
 * Explicit sub-action expansions for dynamic sub-dispatchers in critical domains.
 * Every parent route is asserted to exist in the live extracted commercial route table
 * (fail-closed against ghost entries).
 */
const DYNAMIC_SUBACTION_EXPANSIONS: readonly SubActionExpansionSpec[] = [
  {
    parentMethod: 'POST',
    parentPathKind: 'pathPrefix',
    parentPathValue: '/api/admin/alerts/channels/',
    subActions: [
      {
        subAction: 'test',
        businessHandler: 'handleAdminAlertsTestChannel#test',
        operationIds: [],
        authoritativePolicyId: 'policy.forbidden.l3.admin_alerts_test',
        coverageStatus: 'manual_l3',
        businessCapability: 'manual_only',
        criticalDomain: true,
        owner: 'admin-ops',
        targetMilestone: 'P0',
      },
      {
        subAction: 'rebind',
        businessHandler: 'handleAdminAlertsTestChannel#_handleRebindChannel',
        operationIds: [],
        authoritativePolicyId: 'policy.admin.alerts.channel_rebind',
        coverageStatus: 'manual_l3',
        businessCapability: 'manual_only',
        criticalDomain: true,
        owner: 'admin-ops',
        targetMilestone: 'P3',
      },
    ],
  },
  {
    parentMethod: 'POST',
    parentPathKind: 'pathPrefix',
    parentPathValue: '/api/admin/alerts/rules/',
    subActions: [
      {
        subAction: 'ack',
        businessHandler: 'handleAdminAlertsAckRule',
        operationIds: ['admin.alerts.ack'],
        authoritativePolicyId: 'policy.admin.alerts.ack',
        coverageStatus: 'full',
        businessCapability: 'confirm_required',
        criticalDomain: true,
        owner: 'admin-ops',
        targetMilestone: 'P0',
      },
    ],
  },
  {
    parentMethod: 'POST',
    parentPathKind: 'path',
    parentPathValue: '/api/admin/alerts/silences',
    subActions: [
      {
        subAction: 'silence',
        businessHandler: 'handleAdminAlertsCreateSilence',
        operationIds: [],
        authoritativePolicyId: 'policy.admin.alerts.silence',
        coverageStatus: 'partial',
        businessCapability: 'manual_only',
        criticalDomain: true,
        owner: 'admin-ops',
        targetMilestone: 'P3',
      },
    ],
  },
  {
    parentMethod: 'DELETE',
    parentPathKind: 'pathPrefix',
    parentPathValue: '/api/admin/alerts/silences/',
    subActions: [
      {
        subAction: 'silence',
        businessHandler: 'handleAdminAlertsDeleteSilence',
        operationIds: [],
        authoritativePolicyId: 'policy.admin.alerts.silence',
        coverageStatus: 'partial',
        businessCapability: 'manual_only',
        criticalDomain: true,
        owner: 'admin-ops',
        targetMilestone: 'P3',
      },
    ],
  },
  {
    parentMethod: 'ANY',
    parentPathKind: 'path',
    parentPathValue: '/api/sites',
    subActions: [
      {
        subAction: 'sites.crud',
        businessHandler: 'dispatchSitesBrowserRoute#crud',
        operationIds: [],
        authoritativePolicyId: 'policy.sites.crud',
        coverageStatus: 'partial',
        businessCapability: 'manual_only',
        criticalDomain: true,
        owner: 'hosted-sites',
        targetMilestone: 'P2-C',
      },
    ],
  },
  {
    parentMethod: 'ANY',
    parentPathKind: 'pathPrefix',
    parentPathValue: '/api/sites/',
    subActions: [
      {
        subAction: 'sites.domain.verify',
        businessHandler: 'dispatchSitesBrowserRoute#domain_verify',
        operationIds: [],
        authoritativePolicyId: 'policy.sites.domain_verify',
        coverageStatus: 'partial',
        businessCapability: 'manual_only',
        criticalDomain: true,
        owner: 'hosted-sites',
        targetMilestone: 'P2-C',
      },
      {
        subAction: 'sites.pg',
        businessHandler: 'tryDispatchSitePgSlugRoute',
        operationIds: [],
        authoritativePolicyId: 'policy.sites.pg_manage',
        coverageStatus: 'manual_l3',
        businessCapability: 'manual_only',
        criticalDomain: true,
        owner: 'hosted-sites',
        targetMilestone: 'P3',
      },
      {
        subAction: 'sites.site-pay',
        businessHandler: 'tryDispatchSitePaySlugRoute',
        operationIds: [],
        authoritativePolicyId: 'policy.forbidden.l3.site_pay',
        coverageStatus: 'manual_l3',
        businessCapability: 'manual_only',
        criticalDomain: true,
        owner: 'site-pay',
        targetMilestone: 'P0',
      },
    ],
  },
  {
    parentMethod: 'ANY',
    parentPathKind: 'pathPrefix',
    parentPathValue: '/api/site-invites/',
    subActions: [
      {
        subAction: 'sites.invites',
        businessHandler: 'dispatchSitesBrowserRoute#invites',
        operationIds: [],
        authoritativePolicyId: 'policy.sites.invites',
        coverageStatus: 'partial',
        businessCapability: 'manual_only',
        criticalDomain: true,
        owner: 'hosted-sites',
        targetMilestone: 'P2-C',
      },
    ],
  },
]

function parentRouteSignature(
  method: string,
  pathKind: 'path' | 'pathPrefix',
  pathValue: string,
): string {
  return `${method}:${pathKind}:${pathValue}`
}

interface RouteClassification {
  operationIds: string[]
  authoritativePolicyId: string
  coverageStatus: CoverageStatus
  businessCapability: BusinessCapability
  criticalDomain: boolean
  owner: string
  targetMilestone: TargetMilestone
  exemption?: ActionParityExemption
}

function classifyCommercialRoute(route: RawCommercialRoute): RouteClassification {
  const { method, pathValue } = route
  const isRead = method === 'GET' || method === 'HEAD'

  // ── 1. Internal transport / bridge / webhook / metrics exemptions (non-critical-domain) ──
  if (pathValue === SELFHEAL_REPAIRS_PREFIX) {
    return {
      operationIds: [],
      authoritativePolicyId: 'policy.exempt.internal.selfheal_callback',
      coverageStatus: 'exempt_internal',
      businessCapability: 'exempt',
      criticalDomain: false,
      owner: 'selfheal-platform',
      targetMilestone: 'N/A',
      exemption: {
        reason:
          'Loopback capability/HMAC selfheal repair callback transport, not a user or agent action',
        expiresAt: EXEMPTION_EXPIRES_AT,
      },
    }
  }
  if (pathValue === MUSE_BRIDGE_PREFIX || pathValue === FLOW_BRIDGE_PREFIX) {
    return {
      operationIds: [],
      authoritativePolicyId: 'policy.exempt.internal.media_vm_bridge',
      coverageStatus: 'exempt_internal',
      businessCapability: 'exempt',
      criticalDomain: false,
      owner: 'media-bridge',
      targetMilestone: 'N/A',
      exemption: {
        reason:
          'Dedicated VM long-poll worker bridge protocol authenticated by bridge token, not user UI',
        expiresAt: EXEMPTION_EXPIRES_AT,
      },
    }
  }
  if (pathValue === '/api/auth/system-actions/' || pathValue === '/api/me/system-actions/') {
    return {
      operationIds: [],
      authoritativePolicyId: 'policy.exempt.internal.system_actions_transport',
      coverageStatus: 'exempt_internal',
      businessCapability: 'exempt',
      criticalDomain: false,
      owner: 'system-assistant',
      targetMilestone: 'N/A',
      exemption: {
        reason:
          'Browser approval and execution transport for oc-system itself; governed by system-action runtime',
        expiresAt: EXEMPTION_EXPIRES_AT,
      },
    }
  }
  if (
    pathValue === '/api/payment/wechat/callback' ||
    pathValue === '/api/payment/hupi/callback' ||
    pathValue === '/api/payment/hupi/callback-v5'
  ) {
    return {
      operationIds: [],
      authoritativePolicyId: 'policy.exempt.internal.payment_webhook',
      coverageStatus: 'exempt_internal',
      businessCapability: 'exempt',
      criticalDomain: false,
      owner: 'billing-core',
      targetMilestone: 'N/A',
      exemption: {
        reason:
          'Upstream payment gateway server-to-server signed webhook callback, never invoked by agents',
        expiresAt: EXEMPTION_EXPIRES_AT,
      },
    }
  }
  if (pathValue === '/api/client-errors') {
    return {
      operationIds: [],
      authoritativePolicyId: 'policy.exempt.internal.client_telemetry',
      coverageStatus: 'exempt_internal',
      businessCapability: 'exempt',
      criticalDomain: false,
      owner: 'web-platform',
      targetMilestone: 'N/A',
      exemption: {
        reason: 'Browser frontend crash/error telemetry beacon with no business state mutation',
        expiresAt: EXEMPTION_EXPIRES_AT,
      },
    }
  }
  if (method === 'GET' && pathValue === '/api/admin/metrics') {
    return {
      operationIds: [],
      authoritativePolicyId: 'policy.exempt.internal.prometheus_metrics',
      coverageStatus: 'exempt_internal',
      businessCapability: 'exempt',
      criticalDomain: false,
      owner: 'observability',
      targetMilestone: 'N/A',
      exemption: {
        reason:
          'Prometheus scrape endpoint with dedicated scrape-token auth, not an interactive admin action',
        expiresAt: EXEMPTION_EXPIRES_AT,
      },
    }
  }

  // ── 2. Critical domain: Selfhost Visual Governance (A1 uid3 + manual L3 card) ──
  if (pathValue.startsWith('/api/admin/governance')) {
    return {
      operationIds: [],
      authoritativePolicyId: 'policy.admin.selfhost_governance.uid3',
      coverageStatus: 'manual_l3',
      businessCapability: 'manual_only',
      criticalDomain: true,
      owner: 'selfhost-governance',
      targetMilestone: 'P0',
    }
  }

  // ── 3. Critical domain: Creator earnings & Site Pay (funds / payouts L3 forbidden) ──
  if (pathValue.startsWith('/api/creator/earnings')) {
    if (isRead) {
      return {
        operationIds: [],
        authoritativePolicyId: 'policy.creator.earnings.read',
        coverageStatus: 'partial',
        businessCapability: 'readable',
        criticalDomain: true,
        owner: 'site-pay',
        targetMilestone: 'P2-C',
      }
    }
    return {
      operationIds: [],
      authoritativePolicyId: 'policy.forbidden.l3.payout',
      coverageStatus: 'manual_l3',
      businessCapability: 'manual_only',
      criticalDomain: true,
      owner: 'site-pay',
      targetMilestone: 'P0',
    }
  }
  if (pathValue.startsWith('/api/site-pay/') || pathValue.startsWith('/api/admin/site-pay/')) {
    const isPayoutOrMoney =
      pathValue.includes('/payouts') ||
      pathValue.includes('/refunds') ||
      pathValue.includes('/checkout/') ||
      pathValue.includes('/callbacks/')
    return {
      operationIds: [],
      authoritativePolicyId: isPayoutOrMoney
        ? 'policy.forbidden.l3.payout'
        : isRead
          ? 'policy.admin.site_pay.read'
          : 'policy.forbidden.l3.site_pay',
      coverageStatus: 'manual_l3',
      businessCapability: 'manual_only',
      criticalDomain: true,
      owner: 'site-pay',
      targetMilestone: 'P0',
    }
  }

  // Pairing is browser-only: even the list can contain an unexpired private
  // challenge. No system operation may read it or authorize external delivery.
  if (pathValue === '/api/me/chat-apps' && (method === 'GET' || method === 'POST')) {
    return {
      operationIds: [],
      authoritativePolicyId: isRead
        ? 'policy.selfhost.chat_apps.owner.pairing_read'
        : 'policy.selfhost.chat_apps.owner.manage',
      coverageStatus: 'manual_l3',
      businessCapability: 'manual_only',
      criticalDomain: true,
      owner: 'workspace-core',
      targetMilestone: 'P3',
    }
  }

  // ── 4. Critical domain: User preferences ──
  if (pathValue === '/api/me/preferences') {
    return isRead
      ? {
          operationIds: ['preferences.read'],
          authoritativePolicyId: 'policy.system.preferences.read',
          coverageStatus: 'full',
          businessCapability: 'readable',
          criticalDomain: true,
          owner: 'system-assistant',
          targetMilestone: 'P0',
        }
      : {
          operationIds: ['preferences.update'],
          authoritativePolicyId: 'policy.system.preferences.update',
          coverageStatus: 'full',
          businessCapability: 'confirm_required',
          criticalDomain: true,
          owner: 'system-assistant',
          targetMilestone: 'P0',
        }
  }

  // ── 5. Critical domain: Notifications / inbox ──
  // Selfhost feed only: the original session, agent and live project must
  // belong to the active admin. Not the generic notifications.list operation.
  if (method === 'GET' && pathValue === '/api/me/release-notices') {
    return {
      operationIds: [],
      authoritativePolicyId: 'policy.selfhost.release_notices.active_admin_session_project.read',
      coverageStatus: 'partial',
      businessCapability: 'readable',
      criticalDomain: true,
      owner: 'selfhost-governance',
      targetMilestone: 'P3',
    }
  }
  if (pathValue === '/api/me/messages') {
    return {
      operationIds: ['notifications.list'],
      authoritativePolicyId: 'policy.system.notifications.read',
      coverageStatus: 'full',
      businessCapability: 'readable',
      criticalDomain: true,
      owner: 'system-assistant',
      targetMilestone: 'P0',
    }
  }
  if (pathValue === '/api/me/messages/unread_count') {
    return {
      operationIds: ['notifications.count'],
      authoritativePolicyId: 'policy.system.notifications.read',
      coverageStatus: 'full',
      businessCapability: 'readable',
      criticalDomain: true,
      owner: 'system-assistant',
      targetMilestone: 'P0',
    }
  }
  if (pathValue === '/api/me/messages/read_all') {
    return {
      operationIds: ['notifications.read-all'],
      authoritativePolicyId: 'policy.system.notifications.read_all',
      coverageStatus: 'full',
      businessCapability: 'confirm_required',
      criticalDomain: true,
      owner: 'system-assistant',
      targetMilestone: 'P0',
    }
  }
  if (pathValue === '/api/me/messages/') {
    return {
      operationIds: ['notifications.mark-read'],
      authoritativePolicyId: 'policy.system.notifications.mark_read',
      coverageStatus: 'full',
      businessCapability: 'confirm_required',
      criticalDomain: true,
      owner: 'system-assistant',
      targetMilestone: 'P0',
    }
  }

  // ── 6. Critical domain: Remote MCP servers ──
  if (pathValue === '/api/mcp/servers' || pathValue === '/api/mcp/servers/') {
    return {
      operationIds: [
        'mcp.remote.list',
        'mcp.remote.create',
        'mcp.remote.update',
        'mcp.remote.toggle',
        'mcp.remote.delete',
      ],
      authoritativePolicyId: 'policy.system.remote_mcp.manage',
      coverageStatus: 'full',
      businessCapability: 'confirm_required',
      criticalDomain: true,
      owner: 'mcp-platform',
      targetMilestone: 'P0',
    }
  }

  // ── 7. Critical domain: Enterprise Org umbrella dispatchers (granular routes live in http_org) ──
  if (pathValue === '/api/org' || pathValue === '/api/org/') {
    return {
      operationIds: [],
      authoritativePolicyId: 'policy.org.dispatcher.require_org_role',
      coverageStatus: 'partial',
      businessCapability: 'manual_only',
      criticalDomain: true,
      owner: 'enterprise-org',
      targetMilestone: 'P2-A',
    }
  }

  // ── 8. Critical domain: Admin alerts remaining routes ──
  if (pathValue.startsWith('/api/admin/alerts/')) {
    return {
      operationIds: [],
      authoritativePolicyId: isRead ? 'policy.admin.alerts.read' : 'policy.admin.alerts.manage',
      coverageStatus: 'partial',
      businessCapability: isRead ? 'readable' : 'manual_only',
      criticalDomain: true,
      owner: 'admin-ops',
      targetMilestone: 'P3',
    }
  }

  // ── 9. Direct 1:1 oc-system covered commercial HTTP routes ──
  if (method === 'GET' && pathValue === '/api/me') {
    return {
      operationIds: ['account.profile.get'],
      authoritativePolicyId: 'policy.system.account.profile_read',
      coverageStatus: 'full',
      businessCapability: 'readable',
      criticalDomain: false,
      owner: 'account-core',
      targetMilestone: 'P1',
    }
  }
  if (method === 'GET' && pathValue === '/api/me/usage/report') {
    return {
      operationIds: ['billing.usage.report'],
      authoritativePolicyId: 'policy.system.billing.read',
      coverageStatus: 'full',
      businessCapability: 'readable',
      criticalDomain: false,
      owner: 'billing-core',
      targetMilestone: 'P1',
    }
  }
  if (method === 'GET' && pathValue === '/api/payment/plans') {
    return {
      operationIds: ['billing.plans.list'],
      authoritativePolicyId: 'policy.system.billing.read',
      coverageStatus: 'full',
      businessCapability: 'readable',
      criticalDomain: false,
      owner: 'billing-core',
      targetMilestone: 'P1',
    }
  }
  if (method === 'GET' && pathValue === '/api/subscription/plans') {
    return {
      operationIds: ['billing.subscription.plans'],
      authoritativePolicyId: 'policy.system.billing.read',
      coverageStatus: 'full',
      businessCapability: 'readable',
      criticalDomain: false,
      owner: 'billing-core',
      targetMilestone: 'P1',
    }
  }
  if (method === 'GET' && pathValue === '/api/subscription/me') {
    return {
      operationIds: ['billing.subscription.get'],
      authoritativePolicyId: 'policy.system.billing.read',
      coverageStatus: 'full',
      businessCapability: 'readable',
      criticalDomain: false,
      owner: 'billing-core',
      targetMilestone: 'P1',
    }
  }
  if (method === 'GET' && pathValue === '/api/payment/orders/') {
    return {
      operationIds: ['billing.order.get'],
      authoritativePolicyId: 'policy.system.billing.read',
      coverageStatus: 'full',
      businessCapability: 'readable',
      criticalDomain: false,
      owner: 'billing-core',
      targetMilestone: 'P1',
    }
  }
  if (method === 'GET' && pathValue === '/api/agent/status') {
    return {
      operationIds: ['agent.status.get'],
      authoritativePolicyId: 'policy.system.agent.status_read',
      coverageStatus: 'full',
      businessCapability: 'readable',
      criticalDomain: false,
      owner: 'container-platform',
      targetMilestone: 'P1',
    }
  }
  if (method === 'GET' && pathValue === '/api/me/api-keys') {
    return {
      operationIds: ['devapi.keys.list'],
      authoritativePolicyId: 'policy.system.devapi.read',
      coverageStatus: 'full',
      businessCapability: 'readable',
      criticalDomain: false,
      owner: 'dev-api',
      targetMilestone: 'P1',
    }
  }
  if (method === 'DELETE' && pathValue === '/api/me/api-keys/') {
    return {
      operationIds: ['devapi.keys.revoke'],
      authoritativePolicyId: 'policy.system.devapi.revoke',
      coverageStatus: 'full',
      businessCapability: 'confirm_required',
      criticalDomain: false,
      owner: 'dev-api',
      targetMilestone: 'P1',
    }
  }
  if (method === 'POST' && pathValue === '/api/feedback') {
    return {
      operationIds: ['feedback.submit'],
      authoritativePolicyId: 'policy.system.feedback.submit',
      coverageStatus: 'full',
      businessCapability: 'confirm_required',
      criticalDomain: false,
      owner: 'system-assistant',
      targetMilestone: 'P1',
    }
  }
  if (pathValue === '/api/plugins' || pathValue === '/api/plugins/') {
    return {
      operationIds: ['plugins.list', 'plugins.toggle'],
      authoritativePolicyId: 'policy.system.plugins.manage',
      coverageStatus: 'partial',
      businessCapability: 'confirm_required',
      criticalDomain: false,
      owner: 'plugin-platform',
      targetMilestone: 'P1',
    }
  }
  if (method === 'GET' && (pathValue === '/api/public/models' || pathValue === '/api/models')) {
    return {
      operationIds: ['models.available.list'],
      authoritativePolicyId: 'policy.system.models.read',
      coverageStatus: 'full',
      businessCapability: 'readable',
      criticalDomain: false,
      owner: 'model-routing',
      targetMilestone: 'P1',
    }
  }
  if (method === 'GET' && pathValue === '/api/marketplace/installed') {
    return {
      operationIds: ['skills.installed.list'],
      authoritativePolicyId: 'policy.system.marketplace.read',
      coverageStatus: 'full',
      businessCapability: 'readable',
      criticalDomain: false,
      owner: 'marketplace',
      targetMilestone: 'P1',
    }
  }
  if (method === 'GET' && pathValue === '/api/marketplace/my-agents') {
    return {
      operationIds: ['agents.list'],
      authoritativePolicyId: 'policy.system.marketplace.read',
      coverageStatus: 'full',
      businessCapability: 'readable',
      criticalDomain: false,
      owner: 'marketplace',
      targetMilestone: 'P1',
    }
  }

  // ── 10. Admin routes with direct oc-system counterparts ──
  if (method === 'GET' && pathValue === '/api/admin/ops-overview') {
    return {
      operationIds: ['admin.ops.overview'],
      authoritativePolicyId: 'policy.admin.ops.read',
      coverageStatus: 'full',
      businessCapability: 'readable',
      criticalDomain: false,
      owner: 'admin-ops',
      targetMilestone: 'P1',
    }
  }
  if (method === 'GET' && pathValue === '/api/admin/users') {
    return {
      operationIds: ['admin.users.lookup'],
      authoritativePolicyId: 'policy.admin.users.read',
      coverageStatus: 'full',
      businessCapability: 'readable',
      criticalDomain: false,
      owner: 'admin-ops',
      targetMilestone: 'P1',
    }
  }
  if (method === 'POST' && pathValue === '/api/admin/users/') {
    return {
      operationIds: ['admin.users.adjust-credits'],
      authoritativePolicyId: 'policy.admin.users.adjust_credits',
      coverageStatus: 'full',
      businessCapability: 'confirm_required',
      criticalDomain: true,
      owner: 'admin-ops',
      targetMilestone: 'P0',
    }
  }
  if (
    method === 'GET' &&
    (pathValue === '/api/admin/accounts' || pathValue === '/api/admin/accounts/stats')
  ) {
    return {
      operationIds: ['admin.pools.summary'],
      authoritativePolicyId: 'policy.admin.pools.read',
      coverageStatus: 'full',
      businessCapability: 'readable',
      criticalDomain: false,
      owner: 'admin-ops',
      targetMilestone: 'P1',
    }
  }
  if (method === 'POST' && pathValue === '/api/admin/accounts/') {
    return {
      operationIds: ['admin.pools.reset-cooldown'],
      authoritativePolicyId: 'policy.admin.pools.reset_cooldown',
      coverageStatus: 'full',
      businessCapability: 'confirm_required',
      criticalDomain: false,
      owner: 'admin-ops',
      targetMilestone: 'P1',
    }
  }
  if (
    method === 'GET' &&
    (pathValue === '/api/admin/pricing' || pathValue === '/api/admin/model-catalog')
  ) {
    return {
      operationIds: ['admin.models.list'],
      authoritativePolicyId: 'policy.admin.models.read',
      coverageStatus: 'full',
      businessCapability: 'readable',
      criticalDomain: false,
      owner: 'admin-ops',
      targetMilestone: 'P1',
    }
  }
  if (method === 'GET' && pathValue === '/api/admin/settings') {
    return {
      operationIds: ['admin.settings.list'],
      authoritativePolicyId: 'policy.admin.settings.read',
      coverageStatus: 'full',
      businessCapability: 'readable',
      criticalDomain: false,
      owner: 'admin-ops',
      targetMilestone: 'P1',
    }
  }
  if (method === 'PUT' && pathValue === '/api/admin/settings/') {
    return {
      operationIds: ['admin.settings.update'],
      authoritativePolicyId: 'policy.admin.settings.update',
      coverageStatus: 'full',
      businessCapability: 'confirm_required',
      criticalDomain: true,
      owner: 'admin-ops',
      targetMilestone: 'P0',
    }
  }

  // The owner can read their own queue or explicitly submit/cancel work.
  // oc-science uses the container proxy, not an oc-system registry operation.
  if ((method === 'GET' || method === 'POST') &&
    (pathValue === '/api/science-compute/jobs' || pathValue === '/api/science-compute/jobs/')) {
    const action = pathValue.endsWith('/') ? (isRead ? 'status' : 'cancel') : (isRead ? 'list' : 'submit')
    return {
      operationIds: [],
      authoritativePolicyId: 'policy.research.compute.owner.' + action,
      coverageStatus: 'partial',
      businessCapability: isRead ? 'readable' : 'direct_writable',
      criticalDomain: !isRead,
      owner: 'workspace-core',
      targetMilestone: 'P1',
    }
  }

  if (method === 'GET' && pathValue === '/api/me/api-keys/usage') {
    return {
      operationIds: ['devapi.usage.get'],
      authoritativePolicyId: 'policy.system.devapi.usage_read',
      coverageStatus: 'full',
      businessCapability: 'readable',
      criticalDomain: false,
      owner: 'dev-api',
      targetMilestone: 'P1',
    }
  }
  if (method === 'PATCH' && pathValue === '/api/me/api-keys/') {
    return {
      operationIds: ['devapi.keys.update'],
      authoritativePolicyId: 'policy.system.devapi.keys_update',
      coverageStatus: 'full',
      businessCapability: 'confirm_required',
      criticalDomain: false,
      owner: 'dev-api',
      targetMilestone: 'P1',
    }
  }
  if (method === 'GET' && pathValue === '/api/marketplace/search') {
    return {
      operationIds: ['skills.catalog.search'],
      authoritativePolicyId: 'policy.system.skills.catalog_search',
      coverageStatus: 'full',
      businessCapability: 'readable',
      criticalDomain: false,
      owner: 'marketplace',
      targetMilestone: 'P1',
    }
  }

  // Interactive read-only MiniCheck verification in CitationSpanDrawer (tenant-isolated, no writes;
  // agents use `oc-cite check` over the research proxy rather than an oc-system operation).
  if (method === 'POST' && pathValue === '/api/me/research/verify-claim') {
    return {
      operationIds: [],
      authoritativePolicyId: 'policy.research.verify_claim.owner.read',
      coverageStatus: 'partial',
      businessCapability: 'readable',
      criticalDomain: false,
      owner: 'workspace-core',
      targetMilestone: 'P1',
    }
  }

  // ── 10b. User-facing pre-routes dispatched in `preRouteDispatch.ts` ──
  if (pathValue === '/api/sessions/:id/swarm/command') {
    return {
      operationIds: [],
      authoritativePolicyId: 'policy.session.swarm.command',
      coverageStatus: 'partial',
      businessCapability: 'direct_writable',
      criticalDomain: false,
      owner: 'workspace-core',
      targetMilestone: 'P2-B',
    }
  }
  if (
    pathValue === '/api/sessions/:id/background-tasks' ||
    pathValue === '/api/sessions/:id/codex-ultra'
  ) {
    return {
      operationIds: [],
      authoritativePolicyId: 'policy.session.background_tasks',
      coverageStatus: 'partial',
      businessCapability: 'readable',
      criticalDomain: false,
      owner: 'workspace-core',
      targetMilestone: 'P2-B',
    }
  }
  if (pathValue === '/api/agents/:id/browser/stream-ticket') {
    return {
      operationIds: [],
      authoritativePolicyId: 'policy.agent.browser.stream_ticket',
      coverageStatus: 'partial',
      businessCapability: 'direct_writable',
      criticalDomain: false,
      owner: 'workspace-core',
      targetMilestone: 'P2-B',
    }
  }
  if (
    pathValue === '/api/v1/' ||
    pathValue === '/api/v1beta/' ||
    pathValue === '/api/gemini/' ||
    pathValue.startsWith('/api/anthropic/v1/')
  ) {
    return {
      operationIds: [],
      authoritativePolicyId: 'policy.devapi.external_gateway',
      coverageStatus: 'partial',
      businessCapability: isRead ? 'readable' : 'manual_only',
      criticalDomain: false,
      owner: 'dev-api',
      targetMilestone: 'P2-C',
    }
  }

  // ── 11. Auth & security-sensitive L3 manual-only routes ──
  // These are interactive device leases, not operations exposed to agents.
  // The active personal owner must confirm installation and opt into gestures.
  if (
    method === 'POST' &&
    (pathValue === '/api/app-lab/harmony' ||
      pathValue === '/api/app-lab/android' ||
      pathValue === '/api/app-lab/ios')
  ) {
    return {
      operationIds: [],
      authoritativePolicyId: 'policy.app_lab.harmony.owner.manual_l3',
      coverageStatus: 'manual_l3',
      businessCapability: 'manual_only',
      criticalDomain: true,
      owner: 'app-workbench',
      targetMilestone: 'P3',
    }
  }
  // A verified selfhost admin controls service identities, not an oc-system
  // operation. Giving agents access to generation does not grant pool control.
  if (method === 'PATCH' && pathValue === '/api/admin/pools/google-flow') {
    return {
      operationIds: [],
      authoritativePolicyId: 'policy.admin.flow_pool.owner.manual_l3',
      coverageStatus: 'manual_l3',
      businessCapability: 'manual_only',
      criticalDomain: true,
      owner: 'admin-ops',
      targetMilestone: 'P3',
    }
  }
  if (pathValue.startsWith('/api/auth/') || pathValue.startsWith('/api/desktop/')) {
    return {
      operationIds: [],
      authoritativePolicyId: isRead ? 'policy.auth.session.read' : 'policy.auth.session.manual_l3',
      coverageStatus: 'manual_l3',
      businessCapability: 'manual_only',
      criticalDomain: false,
      owner: 'auth-security',
      targetMilestone: 'P3',
    }
  }
  if (
    pathValue.startsWith('/api/payment/') ||
    pathValue.startsWith('/api/subscription/') ||
    pathValue.startsWith('/api/agent/')
  ) {
    return {
      operationIds: [],
      authoritativePolicyId: isRead
        ? 'policy.billing.commercial.read'
        : 'policy.billing.commercial.manual_l3',
      coverageStatus: isRead ? 'partial' : 'manual_l3',
      businessCapability: isRead ? 'readable' : 'manual_only',
      criticalDomain: false,
      owner: 'billing-core',
      targetMilestone: isRead ? 'P1' : 'P3',
    }
  }

  // ── 12. Remaining admin control-plane routes (unaudited non-critical baseline → unresolved/unverified) ──
  if (pathValue.startsWith('/api/admin/')) {
    return {
      operationIds: [],
      authoritativePolicyId: '',
      coverageStatus: 'unresolved',
      businessCapability: 'unverified',
      criticalDomain: false,
      owner: 'admin-ops',
      targetMilestone: 'P3',
    }
  }

  // ── 13. Other commercial user/public routes (unaudited non-critical baseline → unresolved/unverified) ──
  if (pathValue.startsWith('/api/marketplace')) {
    return {
      operationIds: [],
      authoritativePolicyId: '',
      coverageStatus: 'unresolved',
      businessCapability: 'unverified',
      criticalDomain: false,
      owner: 'marketplace',
      targetMilestone: 'P2-C',
    }
  }
  if (
    pathValue.startsWith('/api/tutorials') ||
    pathValue.startsWith('/api/tutorial-blobs') ||
    pathValue.startsWith('/api/tutorial-embeds')
  ) {
    return {
      operationIds: [],
      authoritativePolicyId: '',
      coverageStatus: 'unresolved',
      businessCapability: 'unverified',
      criticalDomain: false,
      owner: 'community-tutorials',
      targetMilestone: 'P2-C',
    }
  }
  if (
    pathValue.startsWith('/api/me/') ||
    pathValue.startsWith('/api/session-goals/') ||
    pathValue === '/api/sessions/preheat'
  ) {
    return {
      operationIds: [],
      authoritativePolicyId: '',
      coverageStatus: 'unresolved',
      businessCapability: 'unverified',
      criticalDomain: false,
      owner: 'workspace-core',
      targetMilestone: 'P1',
    }
  }

  return {
    operationIds: [],
    authoritativePolicyId: '',
    coverageStatus: 'unresolved',
    businessCapability: 'unverified',
    criticalDomain: false,
    owner: 'commercial-core',
    targetMilestone: 'P2-C',
  }
}

export function buildCommercialEntries(routerFile = ROUTER_TS): ActionParityEntry[] {
  const rawRoutes = extractCommercialRoutes(routerFile)

  // Index parent route signatures to verify every expansion against live routes (no ghost entries).
  const expansionByParent = new Map<string, SubActionExpansionSpec>()
  for (const spec of DYNAMIC_SUBACTION_EXPANSIONS) {
    expansionByParent.set(
      parentRouteSignature(spec.parentMethod, spec.parentPathKind, spec.parentPathValue),
      spec,
    )
  }

  const matchedParents = new Set<string>()
  const entries: ActionParityEntry[] = []

  for (const route of rawRoutes) {
    const sig = parentRouteSignature(route.method, route.pathKind, route.pathValue)
    const expansion = expansionByParent.get(sig)
    if (expansion) {
      matchedParents.add(sig)
      for (const sub of expansion.subActions) {
        entries.push({
          actionKey: `http_commercial:${route.method}:${route.pathValue}#${sub.subAction}`,
          sourceSurface: 'http_commercial',
          method: route.method,
          canonicalPath: route.pathValue,
          operationIds: [...sub.operationIds],
          subAction: sub.subAction,
          businessHandler: sub.businessHandler,
          authoritativePolicyId: sub.authoritativePolicyId,
          coverageStatus: sub.coverageStatus,
          businessCapability: sub.businessCapability,
          criticalDomain: sub.criticalDomain,
          owner: sub.owner,
          targetMilestone: sub.targetMilestone,
        })
      }
      continue
    }

    const cls = classifyCommercialRoute(route)
    const suffix = route.pathKind === 'pathPrefix' && !route.pathValue.endsWith('/') ? '*' : ''
    const baseKey = `http_commercial:${route.method}:${route.pathValue}${suffix}`
    const entry: ActionParityEntry = {
      actionKey: baseKey,
      sourceSurface: 'http_commercial',
      method: route.method,
      canonicalPath: route.pathValue,
      operationIds: cls.operationIds,
      subAction: null,
      businessHandler: route.handler,
      authoritativePolicyId: cls.authoritativePolicyId,
      coverageStatus: cls.coverageStatus,
      businessCapability: cls.businessCapability,
      criticalDomain: cls.criticalDomain,
      owner: cls.owner,
      targetMilestone: cls.targetMilestone,
      ...(cls.exemption ? { exemption: cls.exemption } : {}),
    }
    entries.push(entry)
  }

  // Fail-closed if any dynamic sub-action expansion references a missing parent route.
  for (const [sig] of expansionByParent) {
    if (!matchedParents.has(sig)) {
      throw new Error(
        `action-parity-inventory: ghost dynamic sub-action parent route not found in router tables: ${sig}`,
      )
    }
  }

  return entries
}

const ORG_ROUTE_OPERATION_BINDINGS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'GET:/api/org': ['org.summary.get'],
  'GET:/api/org/members': ['org.members.list'],
  'GET:/api/org/teams': ['org.teams.list'],
  'GET:/api/org/invitations': ['org.invitations.list'],
})

export function buildOrgEntries(
  routes: readonly (typeof ORG_ROUTES)[number][] = ORG_ROUTES,
): ActionParityEntry[] {
  return routes.map((route): ActionParityEntry => {
    const isRead = route.method === 'GET' || route.method === 'HEAD'
    const handlerName = route.handler.name || 'anonymousOrgHandler'
    const routeKey = `${route.method}:${route.pattern}`
    const boundOperationIds = ORG_ROUTE_OPERATION_BINDINGS[routeKey]

    // Newly added org routes that are neither in the explicit legacy baseline nor bound to
    // an operationId must fail closed as unresolved (blocking silent prefix auto-pass).
    if (!LEGACY_ORG_ROUTE_KEYS.has(routeKey) && !boundOperationIds) {
      return {
        actionKey: `http_org:${routeKey}`,
        sourceSurface: 'http_org',
        method: route.method,
        canonicalPath: route.pattern,
        operationIds: [],
        subAction: null,
        businessHandler: `${handlerName}(minRole=${String(route.minRole)})`,
        authoritativePolicyId: '',
        coverageStatus: 'unresolved',
        businessCapability: 'unverified',
        criticalDomain: true,
        owner: 'enterprise-org',
        targetMilestone: 'P2-A',
      }
    }

    let authoritativePolicyId: string
    let coverageStatus: CoverageStatus
    let businessCapability: BusinessCapability
    let targetMilestone: TargetMilestone = 'P2-A'

    if (route.minRole === 'billing') {
      const isOrderCheckout =
        route.pattern === '/api/org/topup' ||
        route.pattern === '/api/org/subscribe' ||
        route.pattern === '/api/org/seats'
      authoritativePolicyId = isOrderCheckout
        ? 'policy.org.billing.checkout_l3'
        : 'policy.org.billing.write'
      coverageStatus = isOrderCheckout ? 'manual_l3' : 'partial'
      businessCapability = 'manual_only'
      targetMilestone = isOrderCheckout ? 'P3' : 'P2-A'
    } else if (route.minRole === 'owner') {
      authoritativePolicyId = 'policy.org.owner.transfer_l3'
      coverageStatus = 'manual_l3'
      businessCapability = 'manual_only'
      targetMilestone = 'P3'
    } else if (route.minRole === 'admin') {
      authoritativePolicyId = isRead ? 'policy.org.admin.read' : 'policy.org.admin.write'
      coverageStatus = boundOperationIds ? 'full' : 'partial'
      businessCapability = isRead ? 'readable' : 'manual_only'
    } else if (route.minRole === 'member') {
      authoritativePolicyId = isRead ? 'policy.org.member.read' : 'policy.org.member.leave'
      coverageStatus = boundOperationIds ? 'full' : 'partial'
      businessCapability = isRead ? 'readable' : 'manual_only'
    } else {
      const isProvision = route.pattern === '/api/org/provision'
      authoritativePolicyId = isProvision
        ? 'policy.org.unaffiliated.provision_l3'
        : 'policy.org.unaffiliated.auth'
      coverageStatus = isProvision ? 'manual_l3' : boundOperationIds ? 'full' : 'partial'
      businessCapability = isRead ? 'readable' : 'manual_only'
      targetMilestone = isProvision ? 'P3' : 'P2-A'
    }

    return {
      actionKey: `http_org:${routeKey}`,
      sourceSurface: 'http_org',
      method: route.method,
      canonicalPath: route.pattern,
      operationIds: boundOperationIds ? [...boundOperationIds] : [],
      subAction: null,
      businessHandler: `${handlerName}(minRole=${String(route.minRole)})`,
      authoritativePolicyId,
      coverageStatus,
      businessCapability,
      criticalDomain: true,
      owner: 'enterprise-org',
      targetMilestone,
    }
  })
}

/** Instantiate all real `oc-system` operation groups via the single-source factory in `assemble.ts`. */
export function instantiateSystemOperations(): readonly SystemOperation[] {
  return instantiateStaticSystemOperations({
    includeSelfhostPoolControls: true,
    wrapLegacyWrites: true,
  })
}

export function getRegisteredSystemOperationIds(): ReadonlySet<string> {
  return new Set(instantiateSystemOperations().map((op) => op.id))
}

export function buildSystemOperationEntries(
  ops: readonly SystemOperation[] = instantiateSystemOperations(),
): ActionParityEntry[] {
  return ops.map((op): ActionParityEntry => {
    const isAdmin = op.roles.length === 1 && op.roles[0] === 'admin'
    const isOrgPerm = op.id === 'org.self.permissions'
    const isCritical =
      op.topic === 'preferences' ||
      op.topic === 'sharing-notices' ||
      op.id.startsWith('mcp.remote.') ||
      op.id.startsWith('admin.') ||
      op.id === 'sessions.model.update' ||
      isOrgPerm

    const businessCapability: BusinessCapability =
      op.effect === 'read'
        ? 'readable'
        : op.riskTier === 'low'
          ? 'direct_writable'
          : 'confirm_required'

    const policyPrefix = isAdmin ? 'policy.admin.op' : 'policy.system.op'
    return {
      actionKey: `system_operation:${op.id}`,
      sourceSurface: 'system_operation',
      method: null,
      canonicalPath: null,
      operationIds: [op.id],
      subAction: null,
      businessHandler: `oc-system:v${op.version}:${op.executor}:${op.topic}:${op.effect}:${op.riskTier ?? 'read'}:${op.roles.join(',')}`,
      authoritativePolicyId: `${policyPrefix}.${op.id}`,
      coverageStatus: 'full',
      businessCapability,
      criticalDomain: isCritical,
      owner: isAdmin ? 'admin-ops' : isOrgPerm ? 'enterprise-org' : 'system-assistant',
      targetMilestone: isCritical ? 'P0' : 'P1',
    }
  })
}

// These controls belong to the signed-in selfhost owner, not to the
// assistant's operation catalog. Match the exact method set per surface;
// adding another verb must require a new policy review.
function manualOwnerControl(label: string, methods: string) {
  if (label === '/api/agents/main/memory/media' && methods === 'GET,PUT') {
    return { policy: 'policy.memory.media.owner.manual_l3', owner: 'memory-management' }
  }
  if (methods !== 'GET,POST') return
  if (label === '/api/skills/lifecycle/settings') {
    return { policy: 'policy.skills.learning.owner.manual_l3', owner: 'skill-management' }
  }
  if (label === '/api/codex-native') {
    return { policy: 'policy.codex.native_plugins.owner.manual_l3', owner: 'plugin-platform' }
  }
}

export function buildGatewayBridgeEntries(
  rules: readonly (typeof BRIDGE_API_ALLOWLIST)[number][] = BRIDGE_API_ALLOWLIST,
): ActionParityEntry[] {
  return rules.map((rule): ActionParityEntry => {
    const methods = [...rule.methods].sort()
    const method = methods.length === 1 ? methods[0]! : 'ANY'

    if (!rule.proxyFromCommercial) {
      return {
        actionKey: `gateway_bridge:${rule.label}`,
        sourceSurface: 'gateway_bridge',
        method,
        canonicalPath: rule.label,
        operationIds: [],
        subAction: null,
        businessHandler: `bridgeAllowlist(proxy=false,methods=${methods.join(',')})`,
        authoritativePolicyId: 'policy.exempt.internal.container_file_bridge',
        coverageStatus: 'exempt_internal',
        businessCapability: 'exempt',
        criticalDomain: false,
        owner: 'container-bridge',
        targetMilestone: 'N/A',
        exemption: {
          reason:
            'Container file/media bridge bypass handled exclusively by master containerFileProxy',
          expiresAt: EXEMPTION_EXPIRES_AT,
        },
      }
    }

    const control = manualOwnerControl(rule.label, methods.join(','))
    if (control) {
      return {
        actionKey: `gateway_bridge:${rule.label}`,
        sourceSurface: 'gateway_bridge',
        method,
        canonicalPath: rule.label,
        operationIds: [],
        subAction: null,
        businessHandler: `bridgeAllowlist(proxy=true,methods=${methods.join(',')})`,
        authoritativePolicyId: control.policy,
        coverageStatus: 'manual_l3',
        businessCapability: 'manual_only',
        criticalDomain: true,
        owner: control.owner,
        targetMilestone: 'P3',
      }
    }

    if (LEGACY_ASSISTANT_BRIDGE_LABELS.has(rule.label)) {
      const isRead = methods.every((m) => m === 'GET' || m === 'HEAD')
      return {
        actionKey: `gateway_bridge:${rule.label}`,
        sourceSurface: 'gateway_bridge',
        method,
        canonicalPath: rule.label,
        operationIds: [],
        subAction: null,
        businessHandler: `bridgeAllowlist(proxy=true,methods=${methods.join(',')})`,
        authoritativePolicyId: isRead
          ? 'policy.assistant.orchestrator.read'
          : 'policy.assistant.orchestrator.write',
        coverageStatus: 'partial',
        businessCapability: isRead ? 'readable' : 'direct_writable',
        criticalDomain: false,
        owner: 'personal-assistant',
        targetMilestone: 'P2-B',
      }
    }

    return {
      actionKey: `gateway_bridge:${rule.label}`,
      sourceSurface: 'gateway_bridge',
      method,
      canonicalPath: rule.label,
      operationIds: [],
      subAction: null,
      businessHandler: `bridgeAllowlist(proxy=true,methods=${methods.join(',')})`,
      authoritativePolicyId: '',
      coverageStatus: 'unresolved',
      businessCapability: 'unverified',
      criticalDomain: false,
      owner: 'container-bridge',
      targetMilestone: 'P2-B',
    }
  })
}

export function summarizeInventory(entries: readonly ActionParityEntry[]): ActionParitySummary {
  const bySurface: Record<SourceSurface, number> = {
    http_commercial: 0,
    http_org: 0,
    system_operation: 0,
    gateway_bridge: 0,
  }
  const byCoverageStatus: Record<CoverageStatus, number> = {
    full: 0,
    partial: 0,
    manual_l3: 0,
    exempt_internal: 0,
    unresolved: 0,
  }
  const byBusinessCapability: Record<BusinessCapability, number> = {
    readable: 0,
    direct_writable: 0,
    confirm_required: 0,
    manual_only: 0,
    exempt: 0,
    unverified: 0,
  }
  let criticalDomainCount = 0
  let linkedOperationCount = 0

  for (const e of entries) {
    bySurface[e.sourceSurface]++
    byCoverageStatus[e.coverageStatus]++
    byBusinessCapability[e.businessCapability]++
    if (e.criticalDomain) criticalDomainCount++
    if (e.operationIds.length > 0) linkedOperationCount++
  }

  return {
    totalEntries: entries.length,
    bySurface,
    byCoverageStatus,
    byBusinessCapability,
    criticalDomainCount,
    linkedOperationCount,
  }
}

export function buildCurrentActionParityInventory(
  routerFile = ROUTER_TS,
): ActionParityInventoryFile {
  const ops = instantiateSystemOperations()
  const entries = [
    ...buildCommercialEntries(routerFile),
    ...buildOrgEntries(),
    ...buildSystemOperationEntries(ops),
    ...buildGatewayBridgeEntries(),
  ].sort((a, b) => compareKeys(a.actionKey, b.actionKey))

  return {
    schemaVersion: 1,
    summary: summarizeInventory(entries),
    entries,
  }
}

/**
 * Pure inventory validator used by both the CLI self-check and unit tests
 * (including negative test cases injecting synthetic violations).
 */
export function validateActionParityInventory(
  current: ActionParityInventoryFile,
  baseline: ActionParityInventoryFile,
  registeredOpIds: ReadonlySet<string>,
  nowDate = new Date(),
): ValidationError[] {
  const errors: ValidationError[] = []

  if (current.schemaVersion !== 1) {
    errors.push({
      code: 'INVALID_SCHEMA_VERSION',
      actionKey: '__root__',
      message: `expected schemaVersion=1, got ${String(current.schemaVersion)}`,
    })
  }

  const todayIso = nowDate.toISOString().slice(0, 10)
  const seenKeys = new Set<string>()
  const currentByKey = new Map<string, ActionParityEntry>()
  const baselineByKey = new Map<string, ActionParityEntry>()

  for (const b of baseline.entries) {
    baselineByKey.set(b.actionKey, b)
  }

  for (let i = 0; i < current.entries.length; i++) {
    const entry = current.entries[i]!
    const prev = i > 0 ? current.entries[i - 1]! : null

    if (seenKeys.has(entry.actionKey)) {
      errors.push({
        code: 'DUPLICATE_ACTION_KEY',
        actionKey: entry.actionKey,
        message: `duplicate actionKey: ${entry.actionKey}`,
      })
    } else {
      seenKeys.add(entry.actionKey)
      currentByKey.set(entry.actionKey, entry)
    }

    if (prev && compareKeys(prev.actionKey, entry.actionKey) > 0) {
      errors.push({
        code: 'UNSORTED_ENTRIES',
        actionKey: entry.actionKey,
        message: `entries not sorted: ${prev.actionKey} > ${entry.actionKey}`,
      })
    }

    // Non-HTTP entries must never fabricate method/canonicalPath
    if (entry.sourceSurface === 'system_operation') {
      if (entry.method !== null || entry.canonicalPath !== null) {
        errors.push({
          code: 'NON_HTTP_FAKE_ROUTE',
          actionKey: entry.actionKey,
          message: 'system_operation must have method=null and canonicalPath=null',
        })
      }
    } else if (entry.method === null || entry.canonicalPath === null) {
      errors.push({
        code: 'HTTP_MISSING_ROUTE',
        actionKey: entry.actionKey,
        message: `${entry.sourceSurface} entry must have non-null method and canonicalPath`,
      })
    }

    // Every referenced operationId must exist in the live 52-op registry
    for (const opId of entry.operationIds) {
      if (!registeredOpIds.has(opId)) {
        errors.push({
          code: 'UNKNOWN_OPERATION_ID',
          actionKey: entry.actionKey,
          message: `operationId "${opId}" does not exist in SystemOperationRegistry`,
        })
      }
    }

    // Policy ID & critical domain invariants
    if (entry.coverageStatus !== 'unresolved' && entry.authoritativePolicyId.trim().length === 0) {
      errors.push({
        code: 'MISSING_POLICY_ID',
        actionKey: entry.actionKey,
        message: 'non-unresolved entry requires non-empty authoritativePolicyId',
      })
    }
    if (entry.criticalDomain) {
      if (entry.coverageStatus === 'unresolved') {
        errors.push({
          code: 'CRITICAL_DOMAIN_UNRESOLVED',
          actionKey: entry.actionKey,
          message: `criticalDomain entry cannot have coverageStatus="unresolved"`,
        })
      }
      if (entry.coverageStatus === 'exempt_internal') {
        errors.push({
          code: 'CRITICAL_DOMAIN_EXEMPT',
          actionKey: entry.actionKey,
          message: 'criticalDomain entry cannot be marked exempt_internal',
        })
      }
      if (entry.authoritativePolicyId.trim().length === 0) {
        errors.push({
          code: 'CRITICAL_DOMAIN_MISSING_POLICY',
          actionKey: entry.actionKey,
          message: 'criticalDomain entry requires non-empty authoritativePolicyId',
        })
      }
    }

    // Exemption invariants
    if (entry.coverageStatus === 'exempt_internal') {
      if (
        entry.owner.trim().length === 0 ||
        !entry.exemption ||
        entry.exemption.reason.trim().length < 12 ||
        !ISO_DATE_RE.test(entry.exemption.expiresAt)
      ) {
        errors.push({
          code: 'INVALID_EXEMPTION',
          actionKey: entry.actionKey,
          message:
            'exempt_internal requires owner, reason (>=12 chars), and ISO YYYY-MM-DD expiresAt',
        })
      } else if (entry.exemption.expiresAt < todayIso) {
        errors.push({
          code: 'EXPIRED_EXEMPTION',
          actionKey: entry.actionKey,
          message: `exempt_internal expired on ${entry.exemption.expiresAt} (today=${todayIso})`,
        })
      }
    } else if (entry.exemption !== undefined) {
      errors.push({
        code: 'UNEXPECTED_EXEMPTION',
        actionKey: entry.actionKey,
        message: 'only exempt_internal entries may carry exemption metadata',
      })
    }

    // Ratchet: forbid any new or degraded unresolved entries
    const baseEntry = baselineByKey.get(entry.actionKey)
    if (
      entry.coverageStatus === 'unresolved' &&
      (!baseEntry || baseEntry.coverageStatus !== 'unresolved')
    ) {
      errors.push({
        code: 'NEW_UNRESOLVED_ENTRY',
        actionKey: entry.actionKey,
        message: `new or regressed unresolved entry is forbidden: ${entry.actionKey}`,
      })
    }

    // Baseline consistency checks
    if (!baseEntry) {
      errors.push({
        code: 'UNREGISTERED_ENTRY',
        actionKey: entry.actionKey,
        message: `entry missing from baseline snapshot: ${entry.actionKey}`,
      })
    } else if (JSON.stringify(entry) !== JSON.stringify(baseEntry)) {
      errors.push({
        code: 'MODIFIED_ENTRY',
        actionKey: entry.actionKey,
        message: `entry differs from baseline snapshot: ${entry.actionKey}`,
      })
    }
  }

  for (const baseEntry of baseline.entries) {
    if (!currentByKey.has(baseEntry.actionKey)) {
      errors.push({
        code: 'REMOVED_ENTRY',
        actionKey: baseEntry.actionKey,
        message: `baseline entry removed from codebase: ${baseEntry.actionKey}`,
      })
    }
  }

  return errors
}

export function readActionParityBaseline(): ActionParityInventoryFile | null {
  if (!fs.existsSync(ACTION_PARITY_BASELINE_JSON)) return null
  return JSON.parse(
    fs.readFileSync(ACTION_PARITY_BASELINE_JSON, 'utf8'),
  ) as ActionParityInventoryFile
}

export function serializeActionParityInventory(inv: ActionParityInventoryFile): string {
  return `${JSON.stringify(inv, null, 2)}\n`
}

const BASELINE_REFRESH_ALLOWED_DIFF_CODES: ReadonlySet<ValidationError['code']> = new Set([
  'UNREGISTERED_ENTRY',
  'MODIFIED_ENTRY',
  'REMOVED_ENTRY',
])

export interface WriteActionParityBaselineOptions {
  /** Skip comparison against existing baseline (only for initial bootstrap). */
  bootstrap?: boolean
  /** Optional override for existing baseline (for testing). */
  existingBaseline?: ActionParityInventoryFile | null
  /** Optional override for output path (for testing). */
  outputPath?: string
}

export function writeActionParityBaseline(
  options: WriteActionParityBaselineOptions = {},
): ActionParityInventoryFile {
  const inv = buildCurrentActionParityInventory()
  const registeredOpIds = getRegisteredSystemOperationIds()
  const existingBaseline = options.bootstrap
    ? null
    : options.existingBaseline !== undefined
      ? options.existingBaseline
      : readActionParityBaseline()

  const rawErrors = existingBaseline
    ? validateActionParityInventory(inv, existingBaseline, registeredOpIds).filter(
        (e) => !BASELINE_REFRESH_ALLOWED_DIFF_CODES.has(e.code),
      )
    : validateActionParityInventory(inv, inv, registeredOpIds)

  if (rawErrors.length > 0) {
    throw new Error(
      `action-parity-inventory ratchet/validation failed (${rawErrors.length} errors):\n${rawErrors.map((e) => `  [${e.code}] ${e.actionKey}: ${e.message}`).join('\n')}`,
    )
  }
  const targetPath = options.outputPath ?? ACTION_PARITY_BASELINE_JSON
  fs.mkdirSync(path.dirname(targetPath), { recursive: true })
  fs.writeFileSync(targetPath, serializeActionParityInventory(inv), 'utf8')
  return inv
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const bootstrap = process.argv.includes('--bootstrap')
  const inv = writeActionParityBaseline({ bootstrap })
  // eslint-disable-next-line no-console
  console.log(
    `[action-parity-inventory] wrote ${inv.summary.totalEntries} entries to ${ACTION_PARITY_BASELINE_JSON}${bootstrap ? ' (--bootstrap)' : ''}`,
  )
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(inv.summary, null, 2))
}
