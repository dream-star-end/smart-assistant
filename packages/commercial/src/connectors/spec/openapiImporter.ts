/**
 * OpenAPI 3.x / Swagger 2.0 -> `plugin-blueprint-v1` deterministic importer (OCV5-1008).
 *
 * Parses OpenAPI JSON or YAML documents, resolves local `$ref`s safely, extracts
 * server origin, security schemes, HTTP paths/operations, parameters, JSON request
 * bodies, and 2xx response schemas into a valid `plugin-blueprint-v1` draft, then
 * runs the authoritative `compilePluginBlueprint` + `prepareConnectorPublish`
 * pipeline to surface exact warnings and validation errors.
 */

import { parse as parseYaml } from 'yaml'
import {
  PluginBlueprintError,
  compilePluginBlueprint,
} from '../../marketplace/pluginBlueprint.js'
import { prepareConnectorPublish } from '../../marketplace/publishConnectorPipeline.js'
import { ConnectorError } from '../errors.js'
import {
  type PinnedFetchDeps,
  assertHostnameShape,
  normalizeHttpsOrigin,
  pinnedHttpsFetch,
} from '../outboundPolicy.js'

const SUPPORTED_METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const
type OpenApiMethod = (typeof SUPPORTED_METHODS)[number]

const MAX_ALLOWED_ACTIONS = 64
const DEFAULT_MAX_ACTIONS = 40
const MAX_REF_DEPTH = 16
const MAX_SCHEMA_DEPTH = 12
const MAX_OPENAPI_URL_BYTES = 1 * 1024 * 1024

const POLLUTION_KEYS = new Set(['__proto__', 'prototype', 'constructor'])
const RESERVED_AUTH_HEADERS = new Set(['authorization', 'host'])

const VALID_CATEGORIES = new Set([
  'office-docs',
  'data-analysis',
  'coding-dev',
  'research-academic',
  'design-creative',
  'finance-business',
  'daily-tools',
  'skill-pack',
])

export type OpenApiRiskLevel = 'low' | 'medium' | 'high'
export type DetectedAuthKind = 'bearer' | 'api-key' | 'oauth2-auth-code' | 'none'

export interface OpenApiImportOverrides {
  slug?: string
  name?: string
  baseUrl?: string
  maxActions?: number
  category?: string
}

export interface OpenApiImportInput {
  specText?: string
  specObject?: unknown
  overrides?: OpenApiImportOverrides
}

export interface OpenApiActionPreview {
  id: string
  method: string
  path: string
  description: string
  effect: 'read' | 'write'
  riskLevel: OpenApiRiskLevel
  paramCount: number
  hasBody: boolean
}

export interface OpenApiImportSummary {
  title: string
  description: string
  specVersion: string
  apiOrigin: string
  basePath: string
  detectedAuth: DetectedAuthKind
  blueprintAuthMode: 'static-token' | 'oauth2-auth-code'
  totalOperationsFound: number
  importedActions: number
  skippedOperations: number
  readActions: number
  writeActions: number
  highRiskActions: number
  validForPublish: boolean
}

export interface OpenApiImportResult {
  blueprint: Record<string, unknown>
  compiledPublishBody?: Record<string, unknown>
  summary: OpenApiImportSummary
  warnings: string[]
  validationErrors: string[]
  actionsPreview: OpenApiActionPreview[]
}

export class OpenApiImportError extends Error {
  readonly code: string
  readonly httpStatus: number

  constructor(code: string, message: string, httpStatus = 400) {
    super(message)
    this.name = 'OpenApiImportError'
    this.code = code
    this.httpStatus = httpStatus
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 62)
  if (/^[a-z][a-z0-9-]{1,63}$/.test(cleaned)) return cleaned
  if (/^[0-9][a-z0-9-]{0,60}$/.test(cleaned)) return `api-${cleaned}`.slice(0, 64)
  if (/^[a-z]$/.test(cleaned)) return `${cleaned}-api`
  return 'openapi-plugin'
}

function sanitizeFieldName(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9_.-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64)
  if (!cleaned || POLLUTION_KEYS.has(cleaned)) return fallback
  return cleaned
}

function sanitizeActionId(raw: string, fallback: string, used: Set<string>): string {
  let base = raw
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
    .slice(0, 56)
  if (!base || !/^[a-z]/.test(base)) {
    base = `op_${base || fallback}`.slice(0, 56)
  }
  base = base.replace(/[^a-z0-9_-]/g, '_')
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(base)) base = fallback
  let candidate = base
  let suffix = 2
  while (used.has(candidate)) {
    const tag = `_${suffix++}`
    candidate = `${base.slice(0, 64 - tag.length)}${tag}`
  }
  used.add(candidate)
  return candidate
}

function normalizeSemver(raw: unknown): string {
  if (typeof raw !== 'string') return '1.0.0'
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(raw.trim())
  if (!m) return '1.0.0'
  return `${m[1]}.${m[2]}.${m[3] ?? '0'}`
}

function parseSpecDocument(input: OpenApiImportInput): Record<string, unknown> {
  if (input.specObject !== undefined) {
    if (!isPlainObject(input.specObject)) {
      throw new OpenApiImportError('INVALID_OPENAPI', 'OpenAPI specObject must be a JSON object')
    }
    return input.specObject
  }
  if (typeof input.specText !== 'string' || !input.specText.trim()) {
    throw new OpenApiImportError('INVALID_OPENAPI', 'OpenAPI specText is required')
  }
  const text = input.specText.trim()
  let parsed: unknown
  try {
    if (text.startsWith('{')) {
      parsed = JSON.parse(text)
    } else {
      parsed = parseYaml(text)
    }
  } catch (err) {
    // Fallback to YAML parser if JSON failed on a YAML document starting with `{`
    try {
      parsed = parseYaml(text)
    } catch {
      throw new OpenApiImportError(
        'PARSE_ERROR',
        `Failed to parse OpenAPI JSON/YAML: ${err instanceof Error ? err.message : 'syntax error'}`,
      )
    }
  }
  if (!isPlainObject(parsed)) {
    throw new OpenApiImportError('INVALID_OPENAPI', 'Parsed OpenAPI document must be an object')
  }
  return parsed
}

/** Resolve local `#/...` JSON pointer references inside the OpenAPI document with cycle guards. */
function resolveLocalRef(
  doc: Record<string, unknown>,
  value: unknown,
  seen: Set<string> = new Set(),
  depth = 0,
): unknown {
  if (depth > MAX_REF_DEPTH) return value
  if (!isPlainObject(value) || typeof value.$ref !== 'string') return value
  const ref = value.$ref
  if (!ref.startsWith('#/')) return value
  if (seen.has(ref)) return {}
  const nextSeen = new Set(seen)
  nextSeen.add(ref)
  const parts = ref
    .slice(2)
    .split('/')
    .map((p) => decodeURIComponent(p.replace(/~1/g, '/').replace(/~0/g, '~')))
  let cur: unknown = doc
  for (const seg of parts) {
    if (POLLUTION_KEYS.has(seg) || !isPlainObject(cur)) return {}
    cur = cur[seg]
  }
  return resolveLocalRef(doc, cur, nextSeen, depth + 1)
}

/**
 * Convert an OpenAPI JSON Schema fragment into the strict safe subset accepted by
 * `packages/commercial/src/connectors/spec/compiler.ts` (`ALLOWED_SCHEMA_KEYS`).
 */
function toSafeJsonSchema(
  doc: Record<string, unknown>,
  raw: unknown,
  depth = 0,
  seen: Set<string> = new Set(),
): Record<string, unknown> {
  if (depth > MAX_SCHEMA_DEPTH) return { type: 'string' }
  const resolved = resolveLocalRef(doc, raw, seen, depth)
  if (!isPlainObject(resolved)) return { type: 'string' }

  // Handle allOf by merging object properties
  if (Array.isArray(resolved.allOf) && resolved.allOf.length > 0) {
    const mergedProps: Record<string, unknown> = {}
    const mergedReq = new Set<string>()
    for (const part of resolved.allOf) {
      const sub = toSafeJsonSchema(doc, part, depth + 1, seen)
      if (sub.type === 'object' && isPlainObject(sub.properties)) {
        Object.assign(mergedProps, sub.properties)
        if (Array.isArray(sub.required)) {
          for (const r of sub.required) if (typeof r === 'string') mergedReq.add(r)
        }
      }
    }
    return {
      type: 'object',
      properties: mergedProps,
      ...(mergedReq.size > 0 ? { required: [...mergedReq] } : {}),
      additionalProperties: false,
    }
  }

  // Handle oneOf / anyOf by taking the first non-null branch
  for (const combKey of ['oneOf', 'anyOf'] as const) {
    const branches = resolved[combKey]
    if (Array.isArray(branches) && branches.length > 0) {
      const first = branches.find((b) => {
        const rb = resolveLocalRef(doc, b, seen, depth + 1)
        return isPlainObject(rb) && rb.type !== 'null'
      })
      return toSafeJsonSchema(doc, first ?? branches[0], depth + 1, seen)
    }
  }

  // OpenAPI 3.1 allows `type: ['string', 'null']`
  let rawType = resolved.type
  if (Array.isArray(rawType)) {
    rawType = rawType.find((t) => typeof t === 'string' && t !== 'null') ?? 'string'
  }
  let type = typeof rawType === 'string' ? rawType : undefined
  if (!type) {
    if (isPlainObject(resolved.properties)) type = 'object'
    else if (resolved.items !== undefined) type = 'array'
    else type = 'string'
  }
  if (!['object', 'array', 'string', 'integer', 'number', 'boolean', 'null'].includes(type)) {
    type = 'string'
  }

  const out: Record<string, unknown> = { type }

  if (type === 'object') {
    const rawProps = isPlainObject(resolved.properties) ? resolved.properties : {}
    const cleanProps: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(rawProps)) {
      if (POLLUTION_KEYS.has(k) || !k) continue
      cleanProps[k] = toSafeJsonSchema(doc, v, depth + 1, seen)
    }
    out.properties = cleanProps
    if (Array.isArray(resolved.required)) {
      const req = resolved.required.filter(
        (r): r is string => typeof r === 'string' && Object.hasOwn(cleanProps, r),
      )
      if (req.length > 0) out.required = req
    }
    out.additionalProperties = false
    return out
  }

  if (type === 'array') {
    out.items =
      resolved.items !== undefined
        ? toSafeJsonSchema(doc, resolved.items, depth + 1, seen)
        : { type: 'string' }
    if (Number.isInteger(resolved.minItems) && Number(resolved.minItems) >= 0) {
      out.minItems = resolved.minItems
    }
    if (Number.isInteger(resolved.maxItems) && Number(resolved.maxItems) >= 0) {
      out.maxItems = resolved.maxItems
    }
    return out
  }

  if (Array.isArray(resolved.enum) && resolved.enum.length > 0) {
    const scalars = resolved.enum.filter(
      (v) => v !== null && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'),
    )
    if (scalars.length > 0) out.enum = scalars
  }
  if (type === 'string') {
    if (Number.isInteger(resolved.minLength) && Number(resolved.minLength) >= 0) {
      out.minLength = resolved.minLength
    }
    if (Number.isInteger(resolved.maxLength) && Number(resolved.maxLength) >= 0) {
      out.maxLength = resolved.maxLength
    }
  }
  if (type === 'integer' || type === 'number') {
    if (typeof resolved.minimum === 'number' && Number.isFinite(resolved.minimum)) {
      out.minimum = resolved.minimum
    }
    if (typeof resolved.maximum === 'number' && Number.isFinite(resolved.maximum)) {
      out.maximum = resolved.maximum
    }
  }
  return out
}

function extractBaseUrl(
  doc: Record<string, unknown>,
  overrideBaseUrl: string | undefined,
  warnings: string[],
): { apiOrigin: string; basePath: string } {
  let rawBase = overrideBaseUrl?.trim() || ''

  if (!rawBase && Array.isArray(doc.servers) && doc.servers.length > 0) {
    const first = doc.servers[0]
    if (isPlainObject(first) && typeof first.url === 'string') {
      let urlStr = first.url.trim()
      if (isPlainObject(first.variables)) {
        for (const [varName, varDef] of Object.entries(first.variables)) {
          const defVal =
            isPlainObject(varDef) && typeof varDef.default === 'string' ? varDef.default : ''
          if (defVal) {
            urlStr = urlStr.replaceAll(`{${varName}}`, defVal)
          }
        }
      }
      if (/\{[^}]+\}/.test(urlStr)) {
        warnings.push(`Server URL '${urlStr}' 包含未展开变量，请确认最终 apiOrigin。`)
      }
      rawBase = urlStr
    }
  }

  // Swagger 2.0 fallback: host + basePath + schemes
  if (!rawBase && typeof doc.host === 'string' && doc.host.trim()) {
    const schemes = Array.isArray(doc.schemes) ? doc.schemes : ['https']
    const scheme = schemes.includes('https') ? 'https' : String(schemes[0] ?? 'https')
    const basePath = typeof doc.basePath === 'string' ? doc.basePath : ''
    rawBase = `${scheme}://${doc.host.trim()}${basePath}`
  }

  if (!rawBase) {
    warnings.push('文档未声明 servers[0].url，已使用占位域名 https://api.example.com，请在发布前替换。')
    return { apiOrigin: 'https://api.example.com', basePath: '' }
  }

  if (rawBase.startsWith('/')) {
    warnings.push(
      `Server URL '${rawBase}' 为相对路径，已补全占位域名 https://api.example.com，请在发布前替换。`,
    )
    return { apiOrigin: 'https://api.example.com', basePath: rawBase.replace(/\/+$/, '') }
  }

  let parsed: URL
  try {
    parsed = new URL(rawBase)
  } catch {
    warnings.push(
      `Server URL '${rawBase}' 无法解析为标准 URL，已回退至 https://api.example.com，请在发布前替换。`,
    )
    return { apiOrigin: 'https://api.example.com', basePath: '' }
  }

  if (parsed.protocol !== 'https:') {
    warnings.push(
      `OpenAPI 服务地址使用 ${parsed.protocol}，plugin-blueprint-v1 仅允许 https://，已自动升级为 https://。`,
    )
  }

  const hostLower = parsed.hostname.toLowerCase()
  const portPart = parsed.port && parsed.port !== '443' ? `:${parsed.port}` : ''
  const candidateOrigin = `https://${hostLower}${portPart}`

  let apiOrigin = candidateOrigin
  try {
    normalizeHttpsOrigin(candidateOrigin)
  } catch {
    warnings.push(
      `域名 '${hostLower}' 不符合公网 HTTPS 域名要求（禁止 IP 字面量或非法主机名），已回退占位域名 https://api.example.com。`,
    )
    apiOrigin = 'https://api.example.com'
  }

  const basePath = parsed.pathname.replace(/\/+$/, '')
  return { apiOrigin, basePath: basePath === '/' ? '' : basePath }
}

function extractAuthConfig(
  doc: Record<string, unknown>,
  warnings: string[],
): {
  detectedAuth: DetectedAuthKind
  blueprintAuthMode: 'static-token' | 'oauth2-auth-code'
  auth: Record<string, unknown>
} {
  const components = isPlainObject(doc.components) ? doc.components : null
  const schemesObj =
    (components && isPlainObject(components.securitySchemes)
      ? components.securitySchemes
      : isPlainObject(doc.securityDefinitions)
        ? doc.securityDefinitions
        : null) ?? {}

  const entries = Object.entries(schemesObj)
  if (entries.length === 0) {
    warnings.push(
      'OpenAPI 未声明 securitySchemes（公开接口）。由于 plugin-blueprint-v1 社区发布要求凭据配置，草稿默认采用 static-token (Bearer)；若服务无需鉴权，建议直接通过 Remote MCP 接入。',
    )
    return {
      detectedAuth: 'none',
      blueprintAuthMode: 'static-token',
      auth: { mode: 'static-token', placement: { type: 'bearer' } },
    }
  }

  for (const [schemeName, rawScheme] of entries) {
    const scheme = resolveLocalRef(doc, rawScheme)
    if (!isPlainObject(scheme)) continue
    const type = typeof scheme.type === 'string' ? scheme.type.toLowerCase() : ''

    if (type === 'http') {
      const httpScheme = typeof scheme.scheme === 'string' ? scheme.scheme.toLowerCase() : ''
      if (httpScheme === 'bearer') {
        return {
          detectedAuth: 'bearer',
          blueprintAuthMode: 'static-token',
          auth: { mode: 'static-token', placement: { type: 'bearer' } },
        }
      }
      warnings.push(
        `鉴权方案 '${schemeName}' (http/${httpScheme || 'unknown'}) 已映射为 static-token Bearer，请确认上游请求头格式。`,
      )
      return {
        detectedAuth: 'bearer',
        blueprintAuthMode: 'static-token',
        auth: { mode: 'static-token', placement: { type: 'bearer' } },
      }
    }

    if (type === 'apikey') {
      const loc = typeof scheme.in === 'string' ? scheme.in.toLowerCase() : 'header'
      const paramName = typeof scheme.name === 'string' ? scheme.name.trim() : 'X-API-Key'
      if (loc === 'query') {
        return {
          detectedAuth: 'api-key',
          blueprintAuthMode: 'static-token',
          auth: {
            mode: 'static-token',
            placement: { type: 'query', name: sanitizeFieldName(paramName, 'api_key') },
          },
        }
      }
      if (loc === 'header') {
        if (RESERVED_AUTH_HEADERS.has(paramName.toLowerCase())) {
          return {
            detectedAuth: 'bearer',
            blueprintAuthMode: 'static-token',
            auth: { mode: 'static-token', placement: { type: 'bearer' } },
          }
        }
        return {
          detectedAuth: 'api-key',
          blueprintAuthMode: 'static-token',
          auth: {
            mode: 'static-token',
            placement: { type: 'header', name: paramName },
          },
        }
      }
      warnings.push(
        `API Key 方案 '${schemeName}' 位于 '${loc}'，Blueprint 暂不支持该位置，已回退为 Bearer Token。`,
      )
      return {
        detectedAuth: 'api-key',
        blueprintAuthMode: 'static-token',
        auth: { mode: 'static-token', placement: { type: 'bearer' } },
      }
    }

    if (type === 'oauth2') {
      const flows = isPlainObject(scheme.flows) ? scheme.flows : null
      const authCode =
        flows && isPlainObject(flows.authorizationCode)
          ? flows.authorizationCode
          : typeof scheme.authorizationUrl === 'string' && typeof scheme.tokenUrl === 'string'
            ? scheme
            : null
      if (
        authCode &&
        typeof authCode.authorizationUrl === 'string' &&
        typeof authCode.tokenUrl === 'string'
      ) {
        const scopesObj = isPlainObject(authCode.scopes) ? authCode.scopes : {}
        const scopes = Object.keys(scopesObj).slice(0, 32)
        const authUrl = authCode.authorizationUrl.trim()
        const tokenUrl = authCode.tokenUrl.trim()
        if (authUrl.startsWith('https://') && tokenUrl.startsWith('https://')) {
          return {
            detectedAuth: 'oauth2-auth-code',
            blueprintAuthMode: 'oauth2-auth-code',
            auth: {
              mode: 'oauth2-auth-code',
              authorizeEndpoint: authUrl,
              tokenEndpoint: tokenUrl,
              ...(scopes.length > 0 ? { scopes } : {}),
              pkce: 'optional',
              clientAuth: 'form',
            },
          }
        }
        warnings.push(
          `OAuth2 方案 '${schemeName}' 的端点不是 https://，已回退为 static-token。`,
        )
      }
    }
  }

  warnings.push('未能自动识别兼容的 securitySchemes，已默认配置为 static-token (Bearer)。')
  return {
    detectedAuth: 'bearer',
    blueprintAuthMode: 'static-token',
    auth: { mode: 'static-token', placement: { type: 'bearer' } },
  }
}

function buildResultSchema(
  doc: Record<string, unknown>,
  operation: Record<string, unknown>,
  actionId: string,
  warnings: string[],
): Record<string, unknown> {
  const responses = isPlainObject(operation.responses) ? operation.responses : {}
  const okKey = ['200', '201', '202', '203', 'default'].find((k) => responses[k] !== undefined)
  if (okKey) {
    const respObj = resolveLocalRef(doc, responses[okKey])
    if (isPlainObject(respObj)) {
      // OpenAPI 3.x: content['application/json'].schema; Swagger 2.0: schema
      let rawSchema: unknown
      if (isPlainObject(respObj.content)) {
        const jsonMedia =
          respObj.content['application/json'] ??
          Object.entries(respObj.content).find(([ct]) => ct.includes('json'))?.[1]
        if (isPlainObject(jsonMedia)) rawSchema = jsonMedia.schema
      } else if (respObj.schema !== undefined) {
        rawSchema = respObj.schema
      }

      if (rawSchema !== undefined) {
        const safe = toSafeJsonSchema(doc, rawSchema)
        if (safe.type === 'object') {
          const props = isPlainObject(safe.properties) ? safe.properties : {}
          if (Object.keys(props).length > 0) return safe
        }
        if (
          safe.type === 'array' &&
          isPlainObject(safe.items) &&
          safe.items.type === 'object' &&
          safe.items.additionalProperties === false
        ) {
          return safe
        }
      }
    }
  }

  warnings.push(
    `动作 '${actionId}' 缺少结构化 JSON 响应 Schema，已生成默认结果 allowlist ({ id, status, message })，请按实际接口调整。`,
  )
  return {
    type: 'object',
    properties: {
      id: { type: 'string' },
      status: { type: 'string' },
      message: { type: 'string' },
    },
    additionalProperties: false,
  }
}

function findFirstScalarPointer(resultSchema: Record<string, unknown>): string {
  const props = isPlainObject(resultSchema.properties) ? resultSchema.properties : {}
  const preferred = ['id', 'user_id', 'userId', 'sub', 'email', 'login', 'username', 'name', 'status']
  for (const key of preferred) {
    const prop = props[key]
    if (isPlainObject(prop) && (prop.type === 'string' || prop.type === 'integer' || prop.type === 'number')) {
      return `/${key}`
    }
  }
  for (const [key, prop] of Object.entries(props)) {
    if (
      !POLLUTION_KEYS.has(key) &&
      isPlainObject(prop) &&
      (prop.type === 'string' || prop.type === 'integer' || prop.type === 'number' || prop.type === 'boolean')
    ) {
      return `/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`
    }
  }
  return '/id'
}

/**
 * Convert an OpenAPI 3.x (or Swagger 2.0) specification into a `plugin-blueprint-v1` draft,
 * together with summary metadata, warnings, and live validation errors from the platform compiler.
 */
export function importOpenApiToBlueprint(input: OpenApiImportInput): OpenApiImportResult {
  const doc = parseSpecDocument(input)
  const warnings: string[] = []

  const specVersion =
    typeof doc.openapi === 'string'
      ? `OpenAPI ${doc.openapi}`
      : typeof doc.swagger === 'string'
        ? `Swagger ${doc.swagger}`
        : 'Unknown'

  if (typeof doc.swagger === 'string' && doc.swagger.startsWith('2.')) {
    warnings.push('检测到 Swagger 2.0 文档，已按兼容模式自动映射为 OpenAPI 3.x 结构，请重点检查请求体字段。')
  }
  if (!isPlainObject(doc.paths) || Object.keys(doc.paths).length === 0) {
    throw new OpenApiImportError('EMPTY_PATHS', 'OpenAPI 文档中未找到任何 paths 定义')
  }

  const info = isPlainObject(doc.info) ? doc.info : {}
  const title = (
    input.overrides?.name?.trim() ||
    (typeof info.title === 'string' && info.title.trim() ? info.title.trim() : 'OpenAPI Service')
  ).slice(0, 120)
  const description = (
    typeof info.description === 'string' ? info.description.trim() : `${title} API 集成插件`
  ).slice(0, 2000)
  const version = normalizeSemver(info.version)
  const slug = sanitizeSlug(input.overrides?.slug?.trim() || title)
  const category =
    input.overrides?.category && VALID_CATEGORIES.has(input.overrides.category)
      ? input.overrides.category
      : 'daily-tools'

  const maxActions = Math.min(
    MAX_ALLOWED_ACTIONS,
    Math.max(1, Math.floor(input.overrides?.maxActions ?? DEFAULT_MAX_ACTIONS)),
  )

  const { apiOrigin, basePath } = extractBaseUrl(doc, input.overrides?.baseUrl, warnings)
  const authResult = extractAuthConfig(doc, warnings)

  const usedActionIds = new Set<string>()
  const actions: Array<Record<string, unknown>> = []
  const actionsPreview: OpenApiActionPreview[] = []
  let totalOperationsFound = 0
  let skippedOperations = 0

  for (const [rawPath, rawPathItem] of Object.entries(doc.paths)) {
    const pathItem = resolveLocalRef(doc, rawPathItem)
    if (!isPlainObject(pathItem)) continue
    const pathLevelParams = Array.isArray(pathItem.parameters) ? pathItem.parameters : []

    for (const methodKey of SUPPORTED_METHODS) {
      const rawOp = pathItem[methodKey]
      if (!isPlainObject(rawOp)) continue
      totalOperationsFound++

      if (actions.length >= maxActions) {
        skippedOperations++
        continue
      }

      const method = methodKey.toUpperCase()
      const opIdSource =
        typeof rawOp.operationId === 'string' && rawOp.operationId.trim()
          ? rawOp.operationId.trim()
          : `${methodKey}_${rawPath.replace(/[{}]/g, '')}`
      const actionId = sanitizeActionId(opIdSource, `op_${totalOperationsFound}`, usedActionIds)

      const opSummary =
        typeof rawOp.summary === 'string' && rawOp.summary.trim()
          ? rawOp.summary.trim()
          : typeof rawOp.description === 'string' && rawOp.description.trim()
            ? rawOp.description.trim()
            : `${method} ${rawPath}`
      const actionDesc = opSummary.slice(0, 2000)

      // Combine path-level and operation-level parameters
      const opParams = Array.isArray(rawOp.parameters) ? rawOp.parameters : []
      const combinedParams = [...pathLevelParams, ...opParams]

      const paramProperties: Record<string, unknown> = {}
      const requiredParams = new Set<string>()
      const queryMap: Record<string, string> = {}
      const pathParamRename = new Map<string, string>()

      for (const rawParam of combinedParams) {
        const param = resolveLocalRef(doc, rawParam)
        if (!isPlainObject(param)) continue
        const pIn = typeof param.in === 'string' ? param.in.toLowerCase() : ''
        const pName = typeof param.name === 'string' ? param.name.trim() : ''
        if (!pName) continue

        if (pIn === 'header' || pIn === 'cookie') {
          warnings.push(`动作 '${actionId}' 忽略了 ${pIn} 参数 '${pName}'（凭据头请通过 auth 配置）。`)
          continue
        }

        if (pIn === 'path' || pIn === 'query') {
          const fieldName = sanitizeFieldName(pName, `${pIn}_param`)
          const paramSchema = toSafeJsonSchema(doc, param.schema ?? { type: param.type ?? 'string' })
          paramProperties[fieldName] = paramSchema
          if (param.required === true || pIn === 'path') {
            requiredParams.add(fieldName)
          }
          if (pIn === 'query') {
            queryMap[sanitizeFieldName(pName, fieldName)] = fieldName
          } else {
            pathParamRename.set(pName, fieldName)
          }
        }
      }

      // Extract requestBody (OpenAPI 3.x) or `in: body` param (Swagger 2.0)
      let bodySchemaRaw: unknown
      if (rawOp.requestBody !== undefined) {
        const rb = resolveLocalRef(doc, rawOp.requestBody)
        if (isPlainObject(rb) && isPlainObject(rb.content)) {
          const jsonMedia =
            rb.content['application/json'] ??
            Object.entries(rb.content).find(([ct]) => ct.includes('json'))?.[1]
          if (isPlainObject(jsonMedia)) {
            bodySchemaRaw = jsonMedia.schema
          } else {
            const contentTypes = Object.keys(rb.content).join(', ')
            warnings.push(
              `动作 '${actionId}' 的 requestBody 非 JSON (${contentTypes || 'unknown'})，已跳过请求体映射。`,
            )
          }
        }
      } else {
        const swaggerBodyParam = combinedParams
          .map((p) => resolveLocalRef(doc, p))
          .find((p) => isPlainObject(p) && p.in === 'body')
        if (isPlainObject(swaggerBodyParam)) {
          bodySchemaRaw = swaggerBodyParam.schema
        }
      }

      let bodyTemplate: Record<string, string> | undefined
      if (bodySchemaRaw !== undefined) {
        const safeBody = toSafeJsonSchema(doc, bodySchemaRaw)
        if (safeBody.type === 'object' && isPlainObject(safeBody.properties)) {
          const bodyTpl: Record<string, string> = {}
          const bodyReq = new Set(
            Array.isArray(safeBody.required)
              ? safeBody.required.filter((x): x is string => typeof x === 'string')
              : [],
          )
          for (const [propKey, propSchema] of Object.entries(safeBody.properties)) {
            if (POLLUTION_KEYS.has(propKey)) continue
            const fieldName = sanitizeFieldName(
              Object.hasOwn(paramProperties, propKey) ? `body_${propKey}` : propKey,
              'body_field',
            )
            paramProperties[fieldName] = propSchema
            if (bodyReq.has(propKey)) requiredParams.add(fieldName)
            bodyTpl[sanitizeFieldName(propKey, fieldName)] = `$${fieldName}`
          }
          if (Object.keys(bodyTpl).length > 0) {
            bodyTemplate = bodyTpl
          }
        } else {
          warnings.push(`动作 '${actionId}' 的请求体不是扁平 JSON 对象，已跳过自动 body 映射。`)
        }
      }

      // Normalize path template: prepend basePath and ensure every `{placeholder}` exists in params
      let normalizedPath = `${basePath}${rawPath.startsWith('/') ? rawPath : `/${rawPath}`}`
      normalizedPath = normalizedPath.replace(/\/{2,}/g, '/')
      if (!normalizedPath.startsWith('/')) normalizedPath = `/${normalizedPath}`
      if (normalizedPath.includes('..') || normalizedPath.includes('\\') || normalizedPath.includes('@')) {
        warnings.push(`跳过不安全路径 '${rawPath}' (${method})。`)
        skippedOperations++
        continue
      }

      normalizedPath = normalizedPath.replace(/\{([^}]+)\}/g, (_match, rawParamName: string) => {
        const existing = pathParamRename.get(rawParamName)
        const fieldName = existing ?? sanitizeFieldName(rawParamName, 'id')
        if (!Object.hasOwn(paramProperties, fieldName)) {
          paramProperties[fieldName] = { type: 'string' }
          requiredParams.add(fieldName)
        }
        return `{${fieldName}}`
      })

      const resultSchema = buildResultSchema(doc, rawOp, actionId, warnings)
      const effect: 'read' | 'write' = method === 'GET' ? 'read' : 'write'
      const riskLevel: OpenApiRiskLevel =
        method === 'DELETE' ? 'high' : method === 'GET' ? 'low' : 'medium'

      if (riskLevel === 'high') {
        warnings.push(`写操作 '${actionId}' (${method} ${normalizedPath}) 属于高危删除接口，建议发布前重点确认 riskLevel 与确认门。`)
      } else if (riskLevel === 'medium') {
        warnings.push(`写操作 '${actionId}' (${method} ${normalizedPath}) 默认标记为 write（需用户确认门），请确认风险等级。`)
      }

      const paramsSchema: Record<string, unknown> = {
        type: 'object',
        properties: paramProperties,
        ...(requiredParams.size > 0 ? { required: [...requiredParams] } : {}),
        additionalProperties: false,
      }

      const blueprintAction: Record<string, unknown> = {
        id: actionId,
        description: actionDesc,
        method,
        path: normalizedPath,
        ...(Object.keys(queryMap).length > 0 ? { query: queryMap } : {}),
        ...(bodyTemplate ? { body: bodyTemplate } : {}),
        params: paramsSchema,
        result: resultSchema,
        effect,
      }

      actions.push(blueprintAction)
      actionsPreview.push({
        id: actionId,
        method,
        path: normalizedPath,
        description: actionDesc,
        effect,
        riskLevel,
        paramCount: Object.keys(paramProperties).length,
        hasBody: Boolean(bodyTemplate),
      })
    }
  }

  if (skippedOperations > 0) {
    warnings.push(
      `共发现 ${totalOperationsFound} 个接口操作，受上限 (${maxActions}) 或路径规则限制跳过了 ${skippedOperations} 个。`,
    )
  }

  if (actions.length === 0) {
    throw new OpenApiImportError(
      'NO_SUPPORTED_OPERATIONS',
      '未在 OpenAPI 文档中提取到可用的 GET/POST/PUT/PATCH/DELETE 操作',
    )
  }

  // Pick best identity probe action (must be a read/GET action for prepareConnectorPublish)
  const getActions = actions.filter((a) => a.method === 'GET')
  const probeCandidate =
    getActions.find((a) => /\/(me|user|whoami|profile|account|self)\b/i.test(String(a.path))) ??
    getActions.find((a) => {
      const p = a.params as { required?: unknown[] }
      return !Array.isArray(p.required) || p.required.length === 0
    }) ??
    getActions[0]

  let identityActionId: string
  let accountKeyPointer = '/id'
  if (probeCandidate) {
    identityActionId = String(probeCandidate.id)
    accountKeyPointer = findFirstScalarPointer(probeCandidate.result as Record<string, unknown>)
  } else {
    identityActionId = String(actions[0]!.id)
    warnings.push(
      `文档中没有 GET 只读接口可作为 identity 探针（当前暂指向 '${identityActionId}'），发布前请补充一个只读探针接口。`,
    )
  }

  const blueprint: Record<string, unknown> = {
    format: 'plugin-blueprint-v1',
    slug,
    name: title,
    description: description || `${title} API 插件`,
    version,
    category,
    useCases: [`通过 ${title} API 自动查询与处理外部业务数据`],
    tags: ['API插件', 'OpenAPI'],
    apiOrigin,
    auth: authResult.auth,
    identity: {
      actionId: identityActionId,
      accountKeyPointer,
    },
    actions,
  }

  // Run authoritative platform validators (compilePluginBlueprint + prepareConnectorPublish)
  const validationErrors: string[] = []
  let compiledPublishBody: Record<string, unknown> | undefined
  try {
    const compiled = compilePluginBlueprint(blueprint)
    compiledPublishBody = compiled
    const prepared = prepareConnectorPublish(compiled)
    if (!prepared.ok) {
      validationErrors.push(`[${prepared.code}] ${prepared.message}`)
    }
  } catch (err) {
    if (err instanceof PluginBlueprintError) {
      validationErrors.push(`[${err.code}] ${err.message}`)
    } else {
      validationErrors.push(err instanceof Error ? err.message : 'Blueprint validation failed')
    }
  }

  const readActions = actionsPreview.filter((a) => a.effect === 'read').length
  const writeActions = actionsPreview.length - readActions
  const highRiskActions = actionsPreview.filter((a) => a.riskLevel === 'high').length

  return {
    blueprint,
    ...(compiledPublishBody ? { compiledPublishBody } : {}),
    summary: {
      title,
      description,
      specVersion,
      apiOrigin,
      basePath,
      detectedAuth: authResult.detectedAuth,
      blueprintAuthMode: authResult.blueprintAuthMode,
      totalOperationsFound,
      importedActions: actions.length,
      skippedOperations,
      readActions,
      writeActions,
      highRiskActions,
      validForPublish: validationErrors.length === 0,
    },
    warnings,
    validationErrors,
    actionsPreview,
  }
}

/**
 * Fetch a public OpenAPI JSON/YAML document over HTTPS with strict SSRF protection
 * (`pinnedHttpsFetch` — DNS global unicast validation + IP pinning + redirect: 'error').
 */
export async function fetchOpenApiSpecFromUrl(
  rawUrl: string,
  deps: PinnedFetchDeps = {},
): Promise<string> {
  if (typeof rawUrl !== 'string' || !rawUrl.trim() || rawUrl.length > 1024) {
    throw new OpenApiImportError('INVALID_URL', 'OpenAPI URL 不合法', 400)
  }
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    throw new OpenApiImportError('INVALID_URL', 'OpenAPI URL 格式错误', 400)
  }
  if (parsed.protocol !== 'https:') {
    throw new OpenApiImportError('SSRF_BLOCKED', '拉取远程 OpenAPI 文档仅允许 https:// 地址', 403)
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.hash !== '') {
    throw new OpenApiImportError('SSRF_BLOCKED', 'OpenAPI URL 不允许包含凭据或 fragment', 403)
  }
  try {
    assertHostnameShape(parsed.hostname)
  } catch (err) {
    throw new OpenApiImportError(
      'SSRF_BLOCKED',
      err instanceof Error ? err.message : '目标主机名被安全策略拒绝',
      403,
    )
  }

  let resp: Response
  try {
    resp = await pinnedHttpsFetch(
      parsed,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json, application/yaml, text/yaml, text/plain, */*',
        },
      },
      deps,
    )
  } catch (err) {
    if (err instanceof ConnectorError && err.code === 'OUTBOUND_BLOCKED') {
      throw new OpenApiImportError('SSRF_BLOCKED', err.message, 403)
    }
    throw new OpenApiImportError(
      'FETCH_FAILED',
      err instanceof Error ? err.message : '无法拉取远程 OpenAPI 文档',
      502,
    )
  }

  if (!resp.ok) {
    throw new OpenApiImportError(
      'FETCH_FAILED',
      `拉取 OpenAPI 文档失败 (HTTP ${resp.status})`,
      502,
    )
  }

  if (resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) {
          total += value.byteLength
          if (total > MAX_OPENAPI_URL_BYTES) {
            await reader.cancel().catch(() => {})
            throw new OpenApiImportError(
              'SPEC_TOO_LARGE',
              `OpenAPI 文档超过 ${MAX_OPENAPI_URL_BYTES} 字节上限`,
              413,
            )
          }
          chunks.push(value)
        }
      }
    } finally {
      reader.releaseLock()
    }
    return Buffer.concat(
      chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)),
    ).toString('utf8')
  }

  const text = await resp.text()
  if (Buffer.byteLength(text, 'utf8') > MAX_OPENAPI_URL_BYTES) {
    throw new OpenApiImportError(
      'SPEC_TOO_LARGE',
      `OpenAPI 文档超过 ${MAX_OPENAPI_URL_BYTES} 字节上限`,
      413,
    )
  }
  return text
}
