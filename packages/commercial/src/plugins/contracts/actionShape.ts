import { createLimitRegistry } from '@openclaude/kernel'
import { ConnectorSpecError } from './verification.js'

const limits = createLimitRegistry()
limits.register({
  id: 'commercial.connector.spec_walk', domain: 'commercial.connector',
  owner: 'commercial', tier: 'L1_protocol', unit: 'levels', value: 64,
  rationale: 'Bound nested inputs before key and shape checks.',
  onHit: 'fail_loud', tunable: false,
})
limits.register({
  id: 'commercial.connector.schema_depth', domain: 'commercial.connector',
  owner: 'commercial', tier: 'L1_protocol', unit: 'levels', value: 32,
  rationale: 'Limit recursion when validating shared parameter and result schemas.',
  onHit: 'fail_loud', tunable: false,
})

/** 原型污染键(P1-6):递归拒 + 执行期须 null-prototype materialize(后续切片)。 */
const POLLUTION_KEYS: ReadonlySet<string> = new Set(['__proto__', 'prototype', 'constructor'])
const MAX_WALK_DEPTH = limits.resolve('commercial.connector.spec_walk')

/** params/result 里禁的 JSON Schema 关键字(P0-4:禁远程 $ref/不受控扩展)。 */
const FORBIDDEN_SCHEMA_KEYS: ReadonlySet<string> = new Set([
  '$ref',
  '$dynamicRef',
  '$recursiveRef',
  '$id',
  '$anchor',
  '$dynamicAnchor',
])
const MAX_SCHEMA_DEPTH = limits.resolve('commercial.connector.schema_depth')
const ALLOWED_SCHEMA_KEYS: ReadonlySet<string> = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'minItems',
  'maxItems',
])

// ─── 原型污染:递归拒 __proto__/prototype/constructor 键(P1-6) ──────────────

export function assertNoPollutionKeysDeep(value: unknown, depth = 0): void {
  if (depth > MAX_WALK_DEPTH)
    throw new ConnectorSpecError('SPEC_SCHEMA_INVALID', 'spec nesting too deep')
  if (Array.isArray(value)) {
    for (const it of value) assertNoPollutionKeysDeep(it, depth + 1)
    return
  }
  if (value !== null && typeof value === 'object') {
    // JSON.parse 生成的 "__proto__" 是自有可枚举属性,Object.keys 可见 → 先检测再拒,
    // 绝不读它的值(不触发原型 getter)。
    for (const k of Object.keys(value as Record<string, unknown>)) {
      if (POLLUTION_KEYS.has(k))
        throw new ConnectorSpecError('POLLUTION_KEY', `forbidden object key '${k}'`)
      assertNoPollutionKeysDeep((value as Record<string, unknown>)[k], depth + 1)
    }
  }
}

// ─── params/result schema 安全子集(P0-4) ───────────────────────────────────

function assertShapeChildren(s: Record<string, unknown>, depth: number): void {
  if (s.properties !== undefined) {
    if (
      s.type !== 'object' ||
      s.properties === null ||
      typeof s.properties !== 'object' ||
      Array.isArray(s.properties)
    )
      throw new ConnectorSpecError('UNSAFE_SCHEMA', 'properties requires object schema')
    for (const [name, child] of Object.entries(s.properties as Record<string, unknown>)) {
      if (POLLUTION_KEYS.has(name))
        throw new ConnectorSpecError('POLLUTION_KEY', `forbidden property '${name}'`)
      assertSafeSchemaDeep(child, depth + 1)
    }
  }
  if (s.required !== undefined) {
    if (
      s.type !== 'object' ||
      !Array.isArray(s.required) ||
      s.required.some((name) => typeof name !== 'string')
    )
      throw new ConnectorSpecError('UNSAFE_SCHEMA', 'required must be a string array')
  }
  if (s.additionalProperties !== undefined && typeof s.additionalProperties !== 'boolean')
    throw new ConnectorSpecError('UNSAFE_SCHEMA', 'additionalProperties must be boolean')
  if (s.items !== undefined) {
    if (s.type !== 'array')
      throw new ConnectorSpecError('UNSAFE_SCHEMA', 'items requires array schema')
    assertSafeSchemaDeep(s.items, depth + 1)
  }
}

function assertScalarBounds(s: Record<string, unknown>): void {
  if (s.enum !== undefined) {
    if (!Array.isArray(s.enum) || s.enum.length === 0 || s.enum.some((v) => typeof v === 'object'))
      throw new ConnectorSpecError('UNSAFE_SCHEMA', 'enum must contain scalar values')
  }
  for (const key of ['minLength', 'maxLength', 'minItems', 'maxItems'] as const) {
    if (s[key] !== undefined && (!Number.isInteger(s[key]) || Number(s[key]) < 0))
      throw new ConnectorSpecError('UNSAFE_SCHEMA', `${key} must be a non-negative integer`)
  }
  for (const key of ['minimum', 'maximum'] as const) {
    if (s[key] !== undefined && (typeof s[key] !== 'number' || !Number.isFinite(s[key])))
      throw new ConnectorSpecError('UNSAFE_SCHEMA', `${key} must be finite`)
  }
}

function assertSafeSchemaDeep(node: unknown, depth: number): void {
  if (depth > MAX_SCHEMA_DEPTH) throw new ConnectorSpecError('UNSAFE_SCHEMA', 'schema too deep')
  if (node === null || typeof node !== 'object' || Array.isArray(node))
    throw new ConnectorSpecError('UNSAFE_SCHEMA', 'schema node must be an object')
  const s = node as Record<string, unknown>
  for (const k of Object.keys(s)) {
    if (FORBIDDEN_SCHEMA_KEYS.has(k) || !ALLOWED_SCHEMA_KEYS.has(k))
      throw new ConnectorSpecError('UNSAFE_SCHEMA', `schema keyword '${k}' not allowed`)
  }
  if (
    !['object', 'array', 'string', 'integer', 'number', 'boolean', 'null'].includes(String(s.type))
  )
    throw new ConnectorSpecError('UNSAFE_SCHEMA', `schema type '${String(s.type)}' not allowed`)

  assertShapeChildren(s, depth)
  assertScalarBounds(s)
}

/**
 * params 顶层必须 object + strict(支撑 `{/params/x}` 占位符解析与严格入参)。
 * result 顶层 object + allowlist,**或**顶层数组(list 端点:GitHub /user/repos、issues、commits 等
 * 一整类返回顶层数组的只读 REST;运行时 projectResultAllowlist 早已按 items 递归投影)——此时 items
 * 必须是严格 object allowlist(additionalProperties:false),深度/污染键/字节上限护栏与 object 同。
 */
export function assertSafeActionSchema(schema: unknown, kind: 'params' | 'result'): void {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema))
    throw new ConnectorSpecError('UNSAFE_SCHEMA', `${kind} schema must be a JSON Schema object`)
  const s = schema as Record<string, unknown>
  if (kind === 'result' && s.type === 'array') {
    const items = s.items
    if (items === null || typeof items !== 'object' || Array.isArray(items))
      throw new ConnectorSpecError(
        'UNSAFE_SCHEMA',
        'result array items must be a JSON Schema object',
      )
    const it = items as Record<string, unknown>
    if (it.type !== 'object')
      throw new ConnectorSpecError('UNSAFE_SCHEMA', "result array items type must be 'object'")
    if (it.additionalProperties !== false)
      throw new ConnectorSpecError(
        'UNSAFE_SCHEMA',
        'result array items must be strict (additionalProperties:false)',
      )
    assertSafeSchemaDeep(schema, 0)
    return
  }
  if (s.type !== 'object')
    throw new ConnectorSpecError('UNSAFE_SCHEMA', `${kind} schema top-level type must be 'object'`)
  if (s.additionalProperties !== false)
    throw new ConnectorSpecError(
      'UNSAFE_SCHEMA',
      `${kind} schema top-level must be strict (additionalProperties:false)`,
    )
  assertSafeSchemaDeep(schema, 0)
}

export function isPollutionKey(key: string): boolean {
  return POLLUTION_KEYS.has(key)
}

/** C0 (including CR/LF) and DEL. Do not reject non-ASCII request text. */
export function containsAsciiControl(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 32 || code === 127) return true
  }
  return false
}
