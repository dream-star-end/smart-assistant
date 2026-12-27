/**
 * Project-scoped WorldStateBlackboard + DualTemporalMemoryStore handlers for `oc-memory`.
 *
 * Persists into `<OPENCLAUDE_HOME>/ocp07-memory.db` (SQLite WAL), sharing the same
 * store as gateway's `ocp07MemoryBridge` and prompt-time project world-state projection.
 */
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  type DualTemporalFact,
  type DualTemporalMemoryStore,
  type WorldStateBlackboard,
  createDualTemporalMemoryStore,
  createWorldStateBlackboard,
  defaultOcp07MemoryDbPath,
  isManagedAgentRuntime,
  paths,
} from '@openclaude/storage'
import Database from 'better-sqlite3'
import { readWorldFactIdentity } from './memoryRuntimeSettings.js'
import { type MemoryToolResult, memorySearchPolicyError, toolError, toolOk } from './memoryTools.js'

// limit-registered: storage.sqlite.busy_timeout_ms
const SQLITE_BUSY_TIMEOUT_MS = 5_000

export interface WorldFactStoreOptions {
  dbPath?: string
  env?: NodeJS.ProcessEnv
}

interface ResolvedScope {
  worldNamespace: string
  worldProjectId: string
  factNamespace: string
}

function resolveScope(
  args: { agentId?: string; projectId?: string; namespace?: string },
  env?: NodeJS.ProcessEnv,
): ResolvedScope {
  const identity = readWorldFactIdentity(env)
  const agentId = (args.agentId || identity.agentId || 'main').trim() || 'main'
  const projectId = (args.projectId || identity.projectId || '').trim()
  const explicitNs = args.namespace?.trim()
  return {
    worldNamespace: explicitNs || (projectId ? 'project' : 'agent'),
    worldProjectId: projectId || agentId,
    factNamespace: explicitNs || (projectId ? `project:${projectId}` : `agent:${agentId}`),
  }
}

function withOcp07Stores<T>(
  opts: WorldFactStoreOptions | undefined,
  fn: (stores: { blackboard: WorldStateBlackboard; facts: DualTemporalMemoryStore }) => T,
): T {
  const homeDir = opts?.env?.OPENCLAUDE_HOME?.trim() || paths.home
  const dbPath = opts?.dbPath ?? defaultOcp07MemoryDbPath(homeDir)
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new Database(dbPath, { timeout: SQLITE_BUSY_TIMEOUT_MS })
  try {
    db.pragma('journal_mode = WAL')
    db.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`)
    return fn({
      blackboard: createWorldStateBlackboard(db),
      facts: createDualTemporalMemoryStore(db),
    })
  } finally {
    db.close()
  }
}

function parseCliJsonOrString(raw: string): unknown {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  try {
    return JSON.parse(trimmed)
  } catch {
    return raw
  }
}

function parseEpochMsArg(
  raw: string | number | undefined,
  flagName: string,
  fallback: number,
): { ok: true; value: number } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: fallback }
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      return { ok: false, error: `${flagName} must be a non-negative integer epoch ms` }
    }
    return { ok: true, value: raw }
  }
  const trimmed = raw.trim()
  if (!trimmed) return { ok: true, value: fallback }
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed)
    if (!Number.isSafeInteger(n) || n < 0) {
      return { ok: false, error: `${flagName} must be a safe non-negative integer epoch ms` }
    }
    return { ok: true, value: n }
  }
  const parsed = Date.parse(trimmed)
  if (!Number.isFinite(parsed) || parsed < 0) {
    return {
      ok: false,
      error: `${flagName} must be epoch ms or an ISO-8601 timestamp (got "${raw}")`,
    }
  }
  return { ok: true, value: Math.floor(parsed) }
}

function decodeFact(fact: DualTemporalFact) {
  let value: unknown = fact.valueJson
  try {
    value = JSON.parse(fact.valueJson)
  } catch {
    // Keep raw JSON string if malformed.
  }
  return {
    factId: fact.factId,
    namespace: fact.namespace,
    entityKey: fact.entityKey,
    predicate: fact.predicate,
    value,
    confidence: fact.confidence,
    sourceRef: fact.sourceRef,
    validFrom: fact.validFrom,
    validTo: fact.validTo,
    recordedAt: fact.recordedAt,
    supersededBy: fact.supersededBy,
    retractedAt: fact.retractedAt,
  }
}

export function handleWorldSet(
  args: {
    key: string
    value: string
    agentId?: string
    projectId?: string
    namespace?: string
    expectedVersion?: number
    updatedBy?: string
  },
  opts?: WorldFactStoreOptions,
): MemoryToolResult {
  const key = args.key.trim()
  if (!key) return toolError('world-set requires a non-empty <key>')
  if (args.value === undefined) return toolError('world-set requires a <value> argument')
  if (
    args.expectedVersion !== undefined &&
    (!Number.isInteger(args.expectedVersion) || args.expectedVersion < 0)
  ) {
    return toolError('world-set --expected-version must be a non-negative integer')
  }
  const scope = resolveScope(args, opts?.env)
  const updatedBy = args.updatedBy?.trim() || `agent:${args.agentId?.trim() || 'main'}`
  const parsedValue = parseCliJsonOrString(args.value)
  try {
    return withOcp07Stores(opts, ({ blackboard }) => {
      const expectedVersion =
        args.expectedVersion ??
        blackboard.get(scope.worldNamespace, scope.worldProjectId, key)?.version ??
        0
      const res = blackboard.compareAndSet({
        namespace: scope.worldNamespace,
        projectId: scope.worldProjectId,
        key,
        expectedVersion,
        value: parsedValue,
        updatedBy,
      })
      if (!res.ok) {
        if (res.reason === 'version_conflict') {
          return toolError(
            JSON.stringify({
              ok: false,
              reason: res.reason,
              namespace: scope.worldNamespace,
              projectId: scope.worldProjectId,
              key,
              expectedVersion,
              currentVersion: res.currentVersion,
            }),
          )
        }
        return toolError(`world-set failed: ${res.reason}`)
      }
      return toolOk(
        JSON.stringify({
          ok: true,
          namespace: scope.worldNamespace,
          projectId: scope.worldProjectId,
          entry: res.entry,
        }),
        { outcome: 'success', topMatchKey: key },
      )
    })
  } catch (err) {
    return toolError(`world-set failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

export function handleWorldGet(
  args: {
    key: string
    agentId?: string
    projectId?: string
    namespace?: string
  },
  opts?: WorldFactStoreOptions,
): MemoryToolResult {
  const key = args.key.trim()
  if (!key) return toolError('world-get requires a non-empty <key>')
  const scope = resolveScope(args, opts?.env)
  try {
    return withOcp07Stores(opts, ({ blackboard }) => {
      const entry = blackboard.get(scope.worldNamespace, scope.worldProjectId, key)
      return toolOk(
        JSON.stringify({
          ok: true,
          found: entry !== null,
          namespace: scope.worldNamespace,
          projectId: scope.worldProjectId,
          key,
          entry,
        }),
        { outcome: entry ? 'hit' : 'no_match', resultCount: entry ? 1 : 0, topMatchKey: key },
      )
    })
  } catch (err) {
    return toolError(`world-get failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

export function handleWorldList(
  args: {
    prefix?: string
    limit?: number
    agentId?: string
    projectId?: string
    namespace?: string
  },
  opts?: WorldFactStoreOptions,
): MemoryToolResult {
  const scope = resolveScope(args, opts?.env)
  try {
    return withOcp07Stores(opts, ({ blackboard }) => {
      const entries = blackboard.list(
        scope.worldNamespace,
        scope.worldProjectId,
        args.prefix ?? '',
        args.limit,
      )
      return toolOk(
        JSON.stringify({
          ok: true,
          namespace: scope.worldNamespace,
          projectId: scope.worldProjectId,
          prefix: args.prefix ?? '',
          count: entries.length,
          entries,
        }),
        { outcome: entries.length > 0 ? 'hit' : 'no_match', resultCount: entries.length },
      )
    })
  } catch (err) {
    return toolError(`world-list failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

export function handleFactAssert(
  args: {
    entity: string
    predicate: string
    value: string
    sourceRef?: string
    validFrom?: string | number
    recordedAt?: string | number
    confidence?: number
    supersede?: boolean
    agentId?: string
    projectId?: string
    namespace?: string
  },
  opts?: WorldFactStoreOptions,
): MemoryToolResult {
  const entityKey = args.entity.trim()
  const predicate = args.predicate.trim()
  if (!entityKey) return toolError('fact-assert requires --entity <key>')
  if (!predicate) return toolError('fact-assert requires --predicate <name>')
  if (args.value === undefined) return toolError('fact-assert requires --value <json-or-text>')
  if (
    args.confidence !== undefined &&
    (!Number.isFinite(args.confidence) || args.confidence < 0 || args.confidence > 1)
  ) {
    return toolError('fact-assert --confidence must be a number in [0, 1]')
  }
  const now = Date.now()
  const validFrom = parseEpochMsArg(args.validFrom, '--valid-from', now)
  if (!validFrom.ok) return toolError(validFrom.error)
  const recordedAt = parseEpochMsArg(args.recordedAt, '--recorded-at', now)
  if (!recordedAt.ok) return toolError(recordedAt.error)

  const scope = resolveScope(args, opts?.env)
  const value = parseCliJsonOrString(args.value)
  try {
    return withOcp07Stores(opts, ({ facts }) => {
      const asserted = facts.assertFact({
        namespace: scope.factNamespace,
        entityKey,
        predicate,
        value,
        confidence: args.confidence,
        sourceRef: args.sourceRef?.trim() || null,
        validFrom: validFrom.value,
        recordedAt: recordedAt.value,
        supersedeExisting: args.supersede !== false,
      })
      return toolOk(
        JSON.stringify({
          ok: true,
          fact: decodeFact(asserted),
        }),
        { outcome: 'success', topMatchKey: `${entityKey}:${predicate}` },
      )
    })
  } catch (err) {
    return toolError(`fact-assert failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

export function handleFactQuery(
  args: {
    entity?: string
    predicate?: string
    validAt?: string | number
    recordedAt?: string | number
    includeRetracted?: boolean
    limit?: number
    agentId?: string
    projectId?: string
    namespace?: string
  },
  opts?: WorldFactStoreOptions,
): MemoryToolResult {
  const now = Date.now()
  const validAt = parseEpochMsArg(args.validAt, '--as-of', now)
  if (!validAt.ok) return toolError(validAt.error)
  // --as-of changes business time only. A future effective date is not
  // permission to include observations that have not been recorded yet.
  const recordedAt = parseEpochMsArg(args.recordedAt, '--recorded-at', now)
  if (!recordedAt.ok) return toolError(recordedAt.error)

  const scope = resolveScope(args, opts?.env)
  try {
    return withOcp07Stores(opts, ({ facts }) => {
      const rows = facts.queryAsOf({
        namespace: scope.factNamespace,
        entityKey: args.entity?.trim() || undefined,
        predicate: args.predicate?.trim() || undefined,
        validAt: validAt.value,
        recordedAt: recordedAt.value,
        includeRetracted: args.includeRetracted,
        limit: args.limit,
      })
      return toolOk(
        JSON.stringify({
          ok: true,
          namespace: scope.factNamespace,
          validAt: validAt.value,
          recordedAt: recordedAt.value,
          count: rows.length,
          facts: rows.map(decodeFact),
        }),
        { outcome: rows.length > 0 ? 'hit' : 'no_match', resultCount: rows.length },
      )
    })
  } catch (err) {
    return toolError(`fact-query failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

export function handleFactHistory(
  args: {
    entity: string
    predicate?: string
    limit?: number
    agentId?: string
    projectId?: string
    namespace?: string
  },
  opts?: WorldFactStoreOptions,
): MemoryToolResult {
  const entityKey = args.entity.trim()
  if (!entityKey) return toolError('fact-history requires --entity <key>')
  const scope = resolveScope(args, opts?.env)
  try {
    return withOcp07Stores(opts, ({ facts }) => {
      const rows = facts.getHistory(
        scope.factNamespace,
        entityKey,
        args.predicate?.trim() || undefined,
        args.limit,
      )
      return toolOk(
        JSON.stringify({
          ok: true,
          namespace: scope.factNamespace,
          entityKey,
          predicate: args.predicate?.trim() || null,
          count: rows.length,
          history: rows.map(decodeFact),
        }),
        {
          outcome: rows.length > 0 ? 'hit' : 'no_match',
          resultCount: rows.length,
          topMatchKey: entityKey,
        },
      )
    })
  } catch (err) {
    return toolError(`fact-history failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

export type WorldFactCliCommand =
  | 'world-set'
  | 'world-get'
  | 'world-list'
  | 'fact-assert'
  | 'fact-query'
  | 'fact-history'

function parseCliLimit(
  raw: string | undefined,
): { ok: true; value?: number } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true }
  const n = Number.parseInt(raw, 10)
  if (!Number.isFinite(n) || n <= 0) {
    return { ok: false, error: `--limit must be a positive integer (got "${raw}")` }
  }
  return { ok: true, value: n }
}

function parseWorldSetCli(
  positional: readonly string[],
  flags: Record<string, string>,
  agentId: string,
  opts: WorldFactStoreOptions,
): MemoryToolResult {
  const key = flags.key || positional[0]
  const value = flags.value !== undefined ? flags.value : positional[1]
  if (!key || value === undefined) {
    return toolError('world-set requires <key> <value-or-json> (or --key and --value)')
  }
  let expectedVersion: number | undefined
  if (flags['expected-version'] !== undefined) {
    const n = Number(flags['expected-version'])
    if (!Number.isInteger(n) || n < 0) {
      return toolError(
        `--expected-version must be a non-negative integer (got "${flags['expected-version']}")`,
      )
    }
    expectedVersion = n
  }
  return handleWorldSet(
    {
      key,
      value,
      agentId,
      projectId: flags.project,
      namespace: flags.namespace,
      expectedVersion,
      updatedBy: flags['updated-by'],
    },
    opts,
  )
}

function parseFactAssertCli(
  positional: readonly string[],
  flags: Record<string, string>,
  agentId: string,
  opts: WorldFactStoreOptions,
): MemoryToolResult {
  const entity = flags.entity || positional[0]
  const predicate = flags.predicate || positional[1]
  const value = flags.value !== undefined ? flags.value : positional[2]
  if (!entity || !predicate || value === undefined) {
    return toolError(
      'fact-assert requires --entity <key> --predicate <name> --value <json-or-text>',
    )
  }
  let confidence: number | undefined
  if (flags.confidence !== undefined) {
    const c = Number(flags.confidence)
    if (!Number.isFinite(c) || c < 0 || c > 1) {
      return toolError(`--confidence must be a number in [0, 1] (got "${flags.confidence}")`)
    }
    confidence = c
  }
  const supersede =
    flags['no-supersede'] !== undefined
      ? false
      : flags.supersede !== undefined
        ? flags.supersede !== 'false' && flags.supersede !== '0'
        : true
  return handleFactAssert(
    {
      entity,
      predicate,
      value,
      sourceRef: flags['source-ref'],
      validFrom: flags['valid-from'],
      recordedAt: flags['recorded-at'],
      confidence,
      supersede,
      agentId,
      projectId: flags.project,
      namespace: flags.namespace,
    },
    opts,
  )
}

export async function runWorldFactCliCommand(
  cmd: WorldFactCliCommand,
  positional: readonly string[],
  flags: Record<string, string>,
  agentId: string,
  env: NodeJS.ProcessEnv,
): Promise<MemoryToolResult> {
  if (isManagedAgentRuntime(undefined, env)) {
    const projectId = env.OPENCLAUDE_PROJECT_ID?.trim()
    const scope = resolveScope({ agentId, projectId: projectId || flags.project }, env)
    const namespace = cmd.startsWith('fact-') ? scope.factNamespace : scope.worldNamespace
    if ((projectId && flags.project !== undefined && flags.project.trim() !== projectId) ||
        (flags.namespace !== undefined && flags.namespace.trim() !== namespace)) {
      return toolError('world/fact command is outside the current memory scope', {
        outcome: 'denied', policyReason: 'scope_mismatch',
      })
    }
  }
  // Do not open or initialize the store on an ignored turn. Recheck after
  // SQLite work as well: another process can revoke a lease while we wait.
  if (cmd === 'world-set' || cmd === 'fact-assert') {
    return dispatchWorldFactCommand(cmd, positional, flags, agentId, env)
  }
  const kind = cmd === 'fact-history' ||
    (cmd === 'fact-query' && flags['include-retracted'] !== undefined && flags['include-retracted'] !== 'false')
    ? 'deep' : 'core'
  const denied = await memorySearchPolicyError(kind)
  if (denied) return denied
  const result = dispatchWorldFactCommand(cmd, positional, flags, agentId, env)
  return (await memorySearchPolicyError(kind)) ?? result
}

function dispatchWorldFactCommand(
  cmd: WorldFactCliCommand,
  positional: readonly string[],
  flags: Record<string, string>,
  agentId: string,
  env: NodeJS.ProcessEnv,
): MemoryToolResult {
  const limit = parseCliLimit(flags.limit)
  if (!limit.ok) return toolError(limit.error)
  const opts = { env }
  if (cmd === 'world-set') return parseWorldSetCli(positional, flags, agentId, opts)
  if (cmd === 'fact-assert') return parseFactAssertCli(positional, flags, agentId, opts)
  if (cmd === 'world-get') {
    const key = flags.key || positional[0]
    if (!key) return toolError('world-get requires a <key> positional argument (or --key)')
    return handleWorldGet(
      { key, agentId, projectId: flags.project, namespace: flags.namespace },
      opts,
    )
  }
  if (cmd === 'world-list') {
    return handleWorldList(
      {
        prefix: flags.prefix ?? positional[0] ?? '',
        limit: limit.value,
        agentId,
        projectId: flags.project,
        namespace: flags.namespace,
      },
      opts,
    )
  }
  if (cmd === 'fact-query') {
    return handleFactQuery(
      {
        entity: flags.entity,
        predicate: flags.predicate,
        validAt: flags['as-of'] ?? flags['valid-at'],
        recordedAt: flags['recorded-at'],
        includeRetracted:
          flags['include-retracted'] !== undefined && flags['include-retracted'] !== 'false',
        limit: limit.value,
        agentId,
        projectId: flags.project,
        namespace: flags.namespace,
      },
      opts,
    )
  }
  const entity = flags.entity || positional[0]
  if (!entity) return toolError('fact-history requires --entity <key> (or a positional <entity>)')
  return handleFactHistory(
    {
      entity,
      predicate: flags.predicate,
      limit: limit.value,
      agentId,
      projectId: flags.project,
      namespace: flags.namespace,
    },
    opts,
  )
}
