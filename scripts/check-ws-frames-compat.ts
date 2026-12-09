/**
 * WebSocket Frames Contract Snapshot & Backward-Compatibility Gate (OCV5-1169).
 *
 * Performs two checks:
 *   1. Snapshot Sync: ensures `packages/protocol/ws-frames-snapshot.json` exactly
 *      matches the live TypeBox export `serializeWsFramesSnapshot()` in
 *      `packages/protocol/src/framesSchema.ts`.
 *   2. Recursive Backward-Compatibility Diff (when `--base <ref>` is provided and
 *      `<base>:packages/protocol/ws-frames-snapshot.json` exists):
 *      Mechanically blocks breaking wire changes:
 *        - Deleting an existing WS frame or changing its direction/type/source
 *        - Deleting an existing field on any WS frame
 *        - Downgrading a required outbound/shared field to optional
 *        - Promoting an optional field to required, or adding a new REQUIRED field
 *          (every additive field on an existing WS frame MUST be `Type.Optional`)
 *        - Deleting an existing enum / literal-union value or union branch
 *        - Changing or narrowing an existing field type
 *        - Direction-sensitive constraint breakage (tightening inbound bounds or
 *          relaxing outbound bounds)
 *      Permits additive backward-compatible evolution:
 *        - Adding a new frame type (legacy PC/Mobile/Web clients safely no-op unknown frames)
 *        - Adding a new `Type.Optional` field to an existing frame
 *        - Appending a new union branch or enum value
 *
 * Usage:
 *   npx tsx scripts/check-ws-frames-compat.ts --write-snapshot [--root <repo>]
 *   npx tsx scripts/check-ws-frames-compat.ts [--base <git-ref>] [--root <repo>] [--snapshot <rel>]
 *
 * Exit: 0 ok, 1 snapshot drift or breaking frame change, 2 usage/git/IO error (fail-closed).
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type {
  SerializedWsFrameContract,
  WsFrameDirection,
  WsFramesSnapshot,
} from '../packages/protocol/src/framesSchema.js'

export type { SerializedWsFrameContract, WsFrameDirection, WsFramesSnapshot }

export const DEFAULT_WS_SNAPSHOT_PATH = 'packages/protocol/ws-frames-snapshot.json'
export const DEFAULT_WS_SCHEMA_SOURCE_PATH = 'packages/protocol/src/framesSchema.ts'

export type WsFrameBreakRule =
  | 'WS-FRAME-SNAPSHOT-DRIFT'
  | 'WS-FRAME-REMOVED'
  | 'WS-FRAME-METADATA-CHANGED'
  | 'WS-FRAME-FIELD-REMOVED'
  | 'WS-FRAME-FIELD-MADE-OPTIONAL'
  | 'WS-FRAME-FIELD-MADE-REQUIRED'
  | 'WS-FRAME-REQUIRED-FIELD-ADDED'
  | 'WS-FRAME-ENUM-VALUE-REMOVED'
  | 'WS-FRAME-UNION-BRANCH-REMOVED'
  | 'WS-FRAME-TYPE-NARROWED'
  | 'WS-FRAME-TYPE-CHANGED'
  | 'WS-FRAME-CONSTRAINT-TIGHTENED'
  | 'WS-FRAME-CONSTRAINT-RELAXED'

export interface WsFrameBreak {
  rule: WsFrameBreakRule
  frame: string
  path: string
  message: string
}

type JsonSchema = Record<string, unknown>

const LOWER_BOUND_KEYWORDS = ['minimum', 'exclusiveMinimum', 'minLength', 'minItems'] as const
const UPPER_BOUND_KEYWORDS = ['maximum', 'exclusiveMaximum', 'maxLength', 'maxItems'] as const

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

/** Merge `allOf` (`Type.Intersect`) of object schemas into a flat object schema for property diffing. */
function flattenAllOfObject(schema: JsonSchema): JsonSchema {
  if (!Array.isArray(schema.allOf)) return schema
  const parts = schema.allOf.filter(isRecord).map(flattenAllOfObject)
  if (parts.length === 0 || !parts.every((p) => p.type === 'object')) return schema
  const mergedProps: Record<string, JsonSchema> = {}
  const mergedReq = new Set<string>()
  for (const part of parts) {
    if (isRecord(part.properties)) {
      for (const [k, v] of Object.entries(part.properties)) {
        if (isRecord(v)) mergedProps[k] = v
      }
    }
    if (Array.isArray(part.required)) {
      for (const r of part.required) {
        if (typeof r === 'string') mergedReq.add(r)
      }
    }
  }
  const out: JsonSchema = { type: 'object', properties: mergedProps }
  if (mergedReq.size > 0) out.required = [...mergedReq].sort()
  return out
}

function extractEnumLiterals(schema: JsonSchema): string[] | null {
  if ('const' in schema) {
    return [JSON.stringify(schema.const)]
  }
  if (Array.isArray(schema.enum)) {
    return schema.enum.map((v) => JSON.stringify(v))
  }
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    const vals: string[] = []
    for (const branch of schema.anyOf) {
      if (!isRecord(branch)) return null
      const sub = extractEnumLiterals(branch)
      if (sub === null) return null
      vals.push(...sub)
    }
    return [...new Set(vals)].sort()
  }
  return null
}

function extractTypeSet(schema: JsonSchema): Set<string> | null {
  if (
    !('type' in schema) &&
    !('anyOf' in schema) &&
    !('allOf' in schema) &&
    !('const' in schema) &&
    !('enum' in schema)
  ) {
    return null
  }
  const out = new Set<string>()
  if (typeof schema.type === 'string') {
    out.add(schema.type)
  } else if (Array.isArray(schema.type)) {
    for (const t of schema.type) {
      if (typeof t === 'string') out.add(t)
    }
  }
  if ('const' in schema) {
    const v = schema.const
    if (v === null) out.add('null')
    else out.add(typeof v)
  }
  if (Array.isArray(schema.anyOf)) {
    for (const branch of schema.anyOf) {
      if (!isRecord(branch)) continue
      const sub = extractTypeSet(branch)
      if (sub === null) return null
      for (const t of sub) out.add(t)
    }
  }
  return out.size > 0 ? out : null
}

function unwrapNullableBranch(schema: JsonSchema): JsonSchema | null {
  if (!Array.isArray(schema.anyOf)) return null
  const nonNull = schema.anyOf.filter(
    (b) => isRecord(b) && b.type !== 'null' && b.const !== null,
  ) as JsonSchema[]
  if (nonNull.length === 1 && nonNull.length < schema.anyOf.length) {
    return nonNull[0]!
  }
  return null
}

function diffWsConstraintBounds(
  base: JsonSchema,
  curr: JsonSchema,
  direction: WsFrameDirection,
  frame: string,
  jsonPath: string,
  out: WsFrameBreak[],
): void {
  const checkTighten = direction === 'inbound' || direction === 'shared'
  const checkRelax = direction === 'outbound' || direction === 'shared'

  for (const kw of LOWER_BOUND_KEYWORDS) {
    const bVal = typeof base[kw] === 'number' ? (base[kw] as number) : undefined
    const cVal = typeof curr[kw] === 'number' ? (curr[kw] as number) : undefined
    if (bVal === cVal) continue
    if (
      checkTighten &&
      ((bVal === undefined && cVal !== undefined) ||
        (bVal !== undefined && cVal !== undefined && cVal > bVal))
    ) {
      out.push({
        rule: 'WS-FRAME-CONSTRAINT-TIGHTENED',
        frame,
        path: jsonPath,
        message: `${direction} constraint "${kw}" tightened (${bVal ?? 'unbounded'} -> ${cVal})`,
      })
    }
    if (
      checkRelax &&
      ((bVal !== undefined && cVal === undefined) ||
        (bVal !== undefined && cVal !== undefined && cVal < bVal))
    ) {
      out.push({
        rule: 'WS-FRAME-CONSTRAINT-RELAXED',
        frame,
        path: jsonPath,
        message: `${direction} constraint "${kw}" relaxed (${bVal} -> ${cVal ?? 'unbounded'})`,
      })
    }
  }

  for (const kw of UPPER_BOUND_KEYWORDS) {
    const bVal = typeof base[kw] === 'number' ? (base[kw] as number) : undefined
    const cVal = typeof curr[kw] === 'number' ? (curr[kw] as number) : undefined
    if (bVal === cVal) continue
    if (
      checkTighten &&
      ((bVal === undefined && cVal !== undefined) ||
        (bVal !== undefined && cVal !== undefined && cVal < bVal))
    ) {
      out.push({
        rule: 'WS-FRAME-CONSTRAINT-TIGHTENED',
        frame,
        path: jsonPath,
        message: `${direction} constraint "${kw}" tightened (${bVal ?? 'unbounded'} -> ${cVal})`,
      })
    }
    if (
      checkRelax &&
      ((bVal !== undefined && cVal === undefined) ||
        (bVal !== undefined && cVal !== undefined && cVal > bVal))
    ) {
      out.push({
        rule: 'WS-FRAME-CONSTRAINT-RELAXED',
        frame,
        path: jsonPath,
        message: `${direction} constraint "${kw}" relaxed (${bVal} -> ${cVal ?? 'unbounded'})`,
      })
    }
  }
}

/**
 * Recursively diff two WS frame JSON Schemas for backward compatibility.
 */
export function diffWsSchemas(
  rawBase: JsonSchema,
  rawCurr: JsonSchema,
  direction: WsFrameDirection,
  frame: string,
  jsonPath: string,
  out: WsFrameBreak[],
): void {
  const base = flattenAllOfObject(rawBase)
  const curr = flattenAllOfObject(rawCurr)

  // 1. Enum / literal union compatibility
  const baseEnum = extractEnumLiterals(base)
  const currEnum = extractEnumLiterals(curr)
  if (baseEnum !== null) {
    if (currEnum === null) {
      const baseTypes = extractTypeSet(base)
      const currTypes = extractTypeSet(curr)
      if (baseTypes && currTypes) {
        const incompatible = [...baseTypes].some((t) => !currTypes.has(t))
        if (incompatible) {
          out.push({
            rule: 'WS-FRAME-TYPE-CHANGED',
            frame,
            path: jsonPath,
            message: `${direction} enum type changed from [${[...baseTypes].join('|')}] to [${[...currTypes].join('|')}]`,
          })
          return
        }
      }
    } else {
      const currSet = new Set(currEnum)
      for (const lit of baseEnum) {
        if (!currSet.has(lit)) {
          out.push({
            rule: 'WS-FRAME-ENUM-VALUE-REMOVED',
            frame,
            path: jsonPath,
            message: `removed existing enum value ${lit} from ${direction} frame schema`,
          })
        }
      }
      return
    }
  } else if (currEnum !== null) {
    out.push({
      rule: 'WS-FRAME-TYPE-NARROWED',
      frame,
      path: jsonPath,
      message: `${direction} field narrowed from open schema to closed enum [${currEnum.join(', ')}]`,
    })
    return
  }

  // 2. Primitive / union type compatibility
  const baseTypes = extractTypeSet(base)
  const currTypes = extractTypeSet(curr)
  if (baseTypes !== null && currTypes !== null) {
    const dropped = [...baseTypes].filter((t) => {
      if (currTypes.has(t)) return false
      if (direction === 'inbound' && t === 'integer' && currTypes.has('number')) return false
      return true
    })
    const added = [...currTypes].filter((t) => !baseTypes.has(t))

    if (dropped.length > 0) {
      const isNumberToIntegerNarrowing =
        baseTypes.size === 1 &&
        baseTypes.has('number') &&
        currTypes.size === 1 &&
        currTypes.has('integer')
      const isCompleteSwap =
        !isNumberToIntegerNarrowing && [...baseTypes].every((t) => !currTypes.has(t))
      out.push({
        rule: isCompleteSwap ? 'WS-FRAME-TYPE-CHANGED' : 'WS-FRAME-TYPE-NARROWED',
        frame,
        path: jsonPath,
        message: `${direction} type ${isCompleteSwap ? 'changed' : 'narrowed'} from [${[...baseTypes].sort().join(' | ')}] to [${[...currTypes].sort().join(' | ')}]`,
      })
      return
    }

    if (direction === 'outbound' && added.length > 0 && !Array.isArray(curr.anyOf)) {
      out.push({
        rule: 'WS-FRAME-TYPE-CHANGED',
        frame,
        path: jsonPath,
        message: `outbound type widened incompatibly from [${[...baseTypes].sort().join(' | ')}] to [${[...currTypes].sort().join(' | ')}]`,
      })
      return
    }
  } else if (baseTypes === null && currTypes !== null) {
    out.push({
      rule: 'WS-FRAME-TYPE-NARROWED',
      frame,
      path: jsonPath,
      message: `${direction} field narrowed from unknown/any to [${[...currTypes].sort().join(' | ')}]`,
    })
    return
  }

  // 3. Unwrap nullable union (`T | null`)
  const baseInner = unwrapNullableBranch(base)
  const currInner = unwrapNullableBranch(curr)
  if (baseInner && currInner) {
    diffWsSchemas(baseInner, currInner, direction, frame, jsonPath, out)
    return
  }

  // 4. General `anyOf` unions — adding a new union branch is allowed; dropping/breaking an existing branch is blocked
  if (Array.isArray(base.anyOf) || Array.isArray(curr.anyOf)) {
    const baseBranches = Array.isArray(base.anyOf) ? base.anyOf.filter(isRecord) : [base]
    const currBranches = Array.isArray(curr.anyOf) ? curr.anyOf.filter(isRecord) : [curr]
    for (let i = 0; i < baseBranches.length; i++) {
      const bBranch = baseBranches[i]!
      const matched = currBranches.some((cBranch) => {
        const probe: WsFrameBreak[] = []
        diffWsSchemas(bBranch, cBranch, direction, frame, `${jsonPath}|${i}`, probe)
        return probe.length === 0
      })
      if (!matched) {
        out.push({
          rule: 'WS-FRAME-UNION-BRANCH-REMOVED',
          frame,
          path: `${jsonPath}|${i}`,
          message: `${direction} union branch #${i} was removed or broken incompatibly`,
        })
      }
    }
    return
  }

  // 5. Direction-sensitive numeric, string, and array bounds
  diffWsConstraintBounds(base, curr, direction, frame, jsonPath, out)

  // 6. Object properties
  if (base.type === 'object' && curr.type === 'object') {
    const baseProps = isRecord(base.properties) ? (base.properties as Record<string, JsonSchema>) : {}
    const currProps = isRecord(curr.properties) ? (curr.properties as Record<string, JsonSchema>) : {}
    const baseReq = new Set(Array.isArray(base.required) ? (base.required as string[]) : [])
    const currReq = new Set(Array.isArray(curr.required) ? (curr.required as string[]) : [])

    // New properties on an existing WS frame MUST be optional (never break N-2 clients/servers)
    for (const prop of Object.keys(currProps).sort()) {
      if (!(prop in baseProps) && currReq.has(prop)) {
        out.push({
          rule: 'WS-FRAME-REQUIRED-FIELD-ADDED',
          frame,
          path: `${jsonPath}.${prop}`,
          message: `new required ${direction} field "${prop}" breaks backward compatibility (must be Type.Optional)`,
        })
      }
    }

    // Existing properties cannot be deleted, downgraded (outbound/shared), or promoted to required
    for (const prop of Object.keys(baseProps).sort()) {
      const nextPath = `${jsonPath}.${prop}`
      if (!(prop in currProps)) {
        out.push({
          rule: 'WS-FRAME-FIELD-REMOVED',
          frame,
          path: nextPath,
          message: `existing ${direction} field "${prop}" was removed`,
        })
        continue
      }
      if ((direction === 'outbound' || direction === 'shared') && baseReq.has(prop) && !currReq.has(prop)) {
        out.push({
          rule: 'WS-FRAME-FIELD-MADE-OPTIONAL',
          frame,
          path: nextPath,
          message: `previously required ${direction} field "${prop}" became optional`,
        })
      }
      if (!baseReq.has(prop) && currReq.has(prop)) {
        out.push({
          rule: 'WS-FRAME-FIELD-MADE-REQUIRED',
          frame,
          path: nextPath,
          message: `previously optional ${direction} field "${prop}" became required`,
        })
      }
      diffWsSchemas(baseProps[prop]!, currProps[prop]!, direction, frame, nextPath, out)
    }

    // Record<string, V> via additionalProperties schema
    if (isRecord(base.additionalProperties) && isRecord(curr.additionalProperties)) {
      diffWsSchemas(
        base.additionalProperties,
        curr.additionalProperties,
        direction,
        frame,
        `${jsonPath}.*`,
        out,
      )
    }
    return
  }

  // 7. Array items
  if (base.type === 'array' && curr.type === 'array' && isRecord(base.items) && isRecord(curr.items)) {
    diffWsSchemas(base.items, curr.items, direction, frame, `${jsonPath}[]`, out)
  }
}

export function diffWsFramesSnapshots(
  base: WsFramesSnapshot,
  curr: WsFramesSnapshot,
): WsFrameBreak[] {
  const breaks: WsFrameBreak[] = []
  const baseFrames = base.frames ?? {}
  const currFrames = curr.frames ?? {}

  for (const frameKey of Object.keys(baseFrames).sort()) {
    const bFrame = baseFrames[frameKey]!
    const cFrame = currFrames[frameKey]
    if (!cFrame) {
      breaks.push({
        rule: 'WS-FRAME-REMOVED',
        frame: frameKey,
        path: '$',
        message: `existing WS frame contract "${frameKey}" was deleted`,
      })
      continue
    }
    if (
      bFrame.direction !== cFrame.direction ||
      bFrame.frameType !== cFrame.frameType ||
      bFrame.source !== cFrame.source
    ) {
      breaks.push({
        rule: 'WS-FRAME-METADATA-CHANGED',
        frame: frameKey,
        path: '$',
        message: `frame metadata changed (${bFrame.direction} ${bFrame.frameType} ${bFrame.source} -> ${cFrame.direction} ${cFrame.frameType} ${cFrame.source})`,
      })
      continue
    }
    diffWsSchemas(bFrame.schema, cFrame.schema, bFrame.direction, frameKey, '$', breaks)
  }

  return breaks
}

export function formatWsSnapshotJson(snapshot: WsFramesSnapshot): string {
  return `${JSON.stringify(snapshot, null, 2)}\n`
}

export function formatWsFrameBreak(b: WsFrameBreak): string {
  return [
    `[GATE-ERROR] ${b.rule} [${b.frame}] ${b.path}`,
    `  Detail: ${b.message}`,
    '  Rule: WS frame contracts are additive-only (add new frames, union branches, or Type.Optional fields; never remove or narrow existing wire shapes).',
  ].join('\n')
}

export async function loadLiveWsFramesSnapshot(
  root: string,
  schemaRel = DEFAULT_WS_SCHEMA_SOURCE_PATH,
): Promise<WsFramesSnapshot> {
  const abs = path.resolve(root, schemaRel)
  if (!existsSync(abs)) {
    throw new Error(`WS frames schema source not found under --root: ${abs}`)
  }
  const mod = (await import(pathToFileURL(abs).href)) as {
    serializeWsFramesSnapshot?: () => WsFramesSnapshot
  }
  if (typeof mod.serializeWsFramesSnapshot !== 'function') {
    throw new Error(`${schemaRel} does not export serializeWsFramesSnapshot()`)
  }
  const snap = mod.serializeWsFramesSnapshot()
  if (!snap || snap.schema !== 1 || typeof snap.frames !== 'object' || snap.frames === null) {
    throw new Error(`${schemaRel} serializeWsFramesSnapshot() returned invalid snapshot`)
  }
  return snap
}

function runGit(root: string, args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function loadBaseWsSnapshotFromGit(
  root: string,
  base: string,
  snapshotRel: string,
): WsFramesSnapshot | null {
  runGit(root, ['rev-parse', '--verify', `${base}^{commit}`])
  const probe = spawnSync('git', ['-C', root, 'cat-file', '-e', `${base}:${snapshotRel}`], {
    stdio: 'ignore',
  })
  if (probe.status !== 0) {
    return null
  }
  const raw = runGit(root, ['show', `${base}:${snapshotRel}`])
  return JSON.parse(raw) as WsFramesSnapshot
}

export async function checkWsFramesCompat(opts: {
  root: string
  base?: string
  snapshotRel?: string
  liveSnapshot?: WsFramesSnapshot
}): Promise<{
  snapshotSynced: boolean
  baseSnapshotPresent: boolean
  breaks: WsFrameBreak[]
  frameCount: number
}> {
  const snapshotRel = opts.snapshotRel ?? DEFAULT_WS_SNAPSHOT_PATH
  const snapshotAbs = path.resolve(opts.root, snapshotRel)
  const live = opts.liveSnapshot ?? (await loadLiveWsFramesSnapshot(opts.root))
  const expectedJson = formatWsSnapshotJson(live)
  const breaks: WsFrameBreak[] = []

  if (!existsSync(snapshotAbs)) {
    breaks.push({
      rule: 'WS-FRAME-SNAPSHOT-DRIFT',
      frame: '<snapshot>',
      path: snapshotRel,
      message: `snapshot file missing (${snapshotRel}); run: npx tsx scripts/check-ws-frames-compat.ts --write-snapshot`,
    })
    return {
      snapshotSynced: false,
      baseSnapshotPresent: false,
      breaks,
      frameCount: Object.keys(live.frames).length,
    }
  }

  const diskRaw = readFileSync(snapshotAbs, 'utf8')
  const snapshotSynced = diskRaw === expectedJson
  if (!snapshotSynced) {
    breaks.push({
      rule: 'WS-FRAME-SNAPSHOT-DRIFT',
      frame: '<snapshot>',
      path: snapshotRel,
      message: `${snapshotRel} is out of sync with packages/protocol/src/framesSchema.ts; run: npx tsx scripts/check-ws-frames-compat.ts --write-snapshot`,
    })
  }

  let baseSnapshotPresent = false
  if (opts.base) {
    const baseSnap = loadBaseWsSnapshotFromGit(opts.root, opts.base, snapshotRel)
    if (baseSnap) {
      baseSnapshotPresent = true
      breaks.push(...diffWsFramesSnapshots(baseSnap, live))
    }
  }

  return {
    snapshotSynced,
    baseSnapshotPresent,
    breaks,
    frameCount: Object.keys(live.frames).length,
  }
}

async function main(argv: string[]): Promise<number> {
  let root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  let base: string | undefined
  let snapshotRel = DEFAULT_WS_SNAPSHOT_PATH
  let writeSnapshot = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--write-snapshot') {
      writeSnapshot = true
    } else if (arg === '--root') {
      const v = argv[++i]
      if (!v) {
        console.error('[ws-frames-compat] --root requires a path')
        return 2
      }
      root = path.resolve(v)
    } else if (arg === '--base') {
      const v = argv[++i]
      if (!v) {
        console.error('[ws-frames-compat] --base requires a git ref')
        return 2
      }
      base = v
    } else if (arg === '--snapshot') {
      const v = argv[++i]
      if (!v) {
        console.error('[ws-frames-compat] --snapshot requires a relative path')
        return 2
      }
      snapshotRel = v
    } else if (arg === '-h' || arg === '--help') {
      console.log(
        'Usage: npx tsx scripts/check-ws-frames-compat.ts [--write-snapshot] [--base <ref>] [--root <repo>] [--snapshot <rel>]',
      )
      return 0
    } else {
      console.error(`[ws-frames-compat] unknown arg: ${arg}`)
      return 2
    }
  }

  try {
    if (writeSnapshot) {
      const snap = await loadLiveWsFramesSnapshot(root)
      const outPath = path.resolve(root, snapshotRel)
      writeFileSync(outPath, formatWsSnapshotJson(snap), 'utf8')
      console.log(
        `[ws-frames-compat] wrote ${snapshotRel} (${Object.keys(snap.frames).length} frames)`,
      )
      return 0
    }

    const res = await checkWsFramesCompat({ root, base, snapshotRel })
    if (res.breaks.length > 0) {
      for (const b of res.breaks) {
        console.error(formatWsFrameBreak(b))
      }
      console.error(
        `[ws-frames-compat] FAILED: ${res.breaks.length} compatibility/snapshot error(s)`,
      )
      return 1
    }

    const baseNote = base
      ? res.baseSnapshotPresent
        ? `backward-compat verified vs ${base}`
        : `base ${base} has no prior snapshot (initial landing, snapshot sync verified)`
      : 'snapshot sync verified'
    console.log(`[ws-frames-compat] ok: ${res.frameCount} frames (${baseNote})`)
    return 0
  } catch (err) {
    console.error(`[ws-frames-compat] FAIL-CLOSED: ${(err as Error).message.split('\n')[0]}`)
    return 2
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => process.exit(code))
}
