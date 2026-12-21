import { join } from 'node:path'
import { createDefaultKernelLimitRegistry, type LimitRegistry } from '@openclaude/kernel'
import { LeaseEpoch } from '@openclaude/protocol/ocp'
import type Database from 'better-sqlite3'
import { paths } from './paths.js'

export const OCP07_MEMORY_DB_FILENAME = 'ocp07-memory.db'

export function defaultOcp07MemoryDbPath(homeDir = paths.home): string {
  return join(homeDir, OCP07_MEMORY_DB_FILENAME)
}

export interface WorldStateEntry {
  key: string
  value: unknown
  version: number
  updatedAt: number
  updatedBy: string
  leaseEpoch: LeaseEpoch | null
}

export interface WorldStateDeleteInput {
  namespace: string
  projectId: string
  key: string
  expectedVersion: number
}

export interface WorldStateCasInput extends WorldStateDeleteInput {
  value: unknown
  updatedBy: string
  leaseEpoch?: LeaseEpoch | null
}

type VersionConflict = { ok: false; reason: 'version_conflict'; currentVersion: number }

export type WorldStateCasResult =
  | { ok: true; entry: WorldStateEntry }
  | VersionConflict
  | { ok: false; reason: 'payload_too_large' }

export type WorldStateDeleteResult = { ok: true } | VersionConflict

export interface WorldStateBlackboard {
  get(namespace: string, projectId: string, key: string): WorldStateEntry | null
  list(namespace: string, projectId: string, prefix?: string, limit?: number): WorldStateEntry[]
  compareAndSet(input: WorldStateCasInput): WorldStateCasResult
  deleteIfVersion(input: WorldStateDeleteInput): WorldStateDeleteResult
  /** One bounded SQLite read, keyed by literal project key, without write metadata. */
  snapshot(namespace: string, projectId: string): Record<string, unknown>
}

type StoredEntry = Omit<WorldStateEntry, 'value'> & { valueJson: string }

function decode({ valueJson, ...entry }: StoredEntry): WorldStateEntry {
  return { ...entry, value: JSON.parse(valueJson) }
}

const pageLimitId = 'kernel.output.list_page_max_items'
export const WORLD_STATE_PAYLOAD_LIMIT_ID = 'storage.world_state.max_payload_bytes'

/** OCP-07. Share the caller's SQLite handle; version zero means absence. */
export function createWorldStateBlackboard(
  db: Database.Database,
  limits: LimitRegistry = createDefaultKernelLimitRegistry(),
): WorldStateBlackboard {
  if (!limits.has(WORLD_STATE_PAYLOAD_LIMIT_ID)) {
    limits.register({
      id: WORLD_STATE_PAYLOAD_LIMIT_ID,
      domain: 'storage.world_state',
      tier: 'L2_budget',
      unit: 'bytes',
      owner: 'storage',
      rationale: 'Bound JSON parsing and SQLite writes per key; large blobs belong in the artifact store.',
      onHit: 'fail_loud',
      tunable: true,
      value: 64 * 1024,
    })
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS ocp_world_state_entries (
      namespace TEXT NOT NULL,
      projectId TEXT NOT NULL,
      key TEXT NOT NULL,
      valueJson TEXT NOT NULL,
      version INTEGER NOT NULL CHECK (version > 0),
      deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
      updatedAt INTEGER NOT NULL,
      updatedBy TEXT NOT NULL,
      leaseEpoch TEXT,
      PRIMARY KEY (namespace, projectId, key)
    ) STRICT
  `)
  const cols = db.prepare(`PRAGMA table_info(ocp_world_state_entries)`).all() as Array<{ name: string }>
  if (!cols.some((c) => c.name === 'deleted')) {
    db.exec(`ALTER TABLE ocp_world_state_entries ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1))`)
  }

  const read = db.prepare<unknown[], StoredEntry>(`
    SELECT key, valueJson, version, updatedAt, updatedBy, leaseEpoch
    FROM ocp_world_state_entries
    WHERE namespace = ? AND projectId = ? AND key = ? AND deleted = 0
  `)
  // Seek into the primary key, then match literal, case-sensitive prefixes (including % and _).
  const scan = db.prepare<unknown[], StoredEntry>(`
    SELECT key, valueJson, version, updatedAt, updatedBy, leaseEpoch
    FROM ocp_world_state_entries
    WHERE namespace = @namespace AND projectId = @projectId AND deleted = 0
      AND key >= @prefix AND instr(key, @prefix) = 1
    ORDER BY key LIMIT @limit
  `)
  const create = db.prepare(`
    INSERT INTO ocp_world_state_entries (
      namespace, projectId, key, valueJson, version, deleted, updatedAt, updatedBy, leaseEpoch
    ) VALUES (
      @namespace, @projectId, @key, @valueJson, 1, 0, @updatedAt, @updatedBy, @leaseEpoch
    ) ON CONFLICT (namespace, projectId, key) DO NOTHING
  `)
  // Reviving a deleted tombstone bumps version monotonically so stale pre-delete writers cannot ABA-overwrite.
  const revive = db.prepare(`
    UPDATE ocp_world_state_entries
    SET valueJson = @valueJson, version = version + 1, deleted = 0,
        updatedAt = @updatedAt, updatedBy = @updatedBy, leaseEpoch = @leaseEpoch
    WHERE namespace = @namespace AND projectId = @projectId AND key = @key
      AND deleted = 1
  `)
  const update = db.prepare(`
    UPDATE ocp_world_state_entries
    SET valueJson = @valueJson, version = version + 1,
        updatedAt = @updatedAt, updatedBy = @updatedBy, leaseEpoch = @leaseEpoch
    WHERE namespace = @namespace AND projectId = @projectId AND key = @key
      AND version = @expectedVersion AND deleted = 0
  `)
  const remove = db.prepare(`
    UPDATE ocp_world_state_entries
    SET deleted = 1, valueJson = 'null', version = version + 1, updatedAt = @updatedAt
    WHERE namespace = @namespace AND projectId = @projectId AND key = @key
      AND version = @expectedVersion AND deleted = 0
  `)

  function conflict(row: StoredEntry | undefined): VersionConflict {
    return { ok: false, reason: 'version_conflict', currentVersion: row?.version ?? 0 }
  }

  // Keep the winning row (or the conflicting version) in the same transaction as the CAS.
  const write = db.transaction((input: WorldStateCasInput, valueJson: string): WorldStateCasResult => {
    const { namespace, projectId, key, expectedVersion, updatedBy, leaseEpoch } = input
    const params = {
      namespace,
      projectId,
      key,
      expectedVersion,
      valueJson,
      updatedAt: Date.now(),
      updatedBy,
      leaseEpoch: leaseEpoch == null ? null : LeaseEpoch(leaseEpoch),
    }
    const changes = expectedVersion === 0
      ? (create.run(params).changes || revive.run(params).changes)
      : update.run(params).changes
    const row = read.get(namespace, projectId, key)
    if (!changes || !row) return conflict(row)
    return { ok: true, entry: decode(row) }
  })

  const deleteIfVersion = db.transaction((input: WorldStateDeleteInput): WorldStateDeleteResult => {
    if (remove.run({ ...input, updatedAt: Date.now() }).changes) return { ok: true }
    return conflict(read.get(input.namespace, input.projectId, input.key))
  })

  function list(
    namespace: string,
    projectId: string,
    prefix = '',
    limit = limits.resolve(pageLimitId),
  ): WorldStateEntry[] {
    const { cap } = limits.enforce(pageLimitId, limit)
    const pageSize = Math.floor(Math.min(limit, cap))
    return scan.all({ namespace, projectId, prefix, limit: pageSize }).map(decode)
  }

  return {
    get(namespace, projectId, key) {
      const row = read.get(namespace, projectId, key)
      return row ? decode(row) : null
    },

    list,

    compareAndSet(input) {
      const json = JSON.stringify(input.value)
      if (json === undefined) throw new TypeError('World state requires a JSON value')
      if (limits.enforce(WORLD_STATE_PAYLOAD_LIMIT_ID, Buffer.byteLength(json)).exceeded) {
        return { ok: false, reason: 'payload_too_large' }
      }
      return write(input, json)
    },

    deleteIfVersion,

    snapshot(namespace, projectId) {
      return Object.fromEntries(list(namespace, projectId).map(({ key, value }) => [key, value]))
    },
  }
}
