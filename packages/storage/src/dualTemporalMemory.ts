import { randomUUID } from 'node:crypto'
import { createDefaultKernelLimitRegistry, type LimitRegistry } from '@openclaude/kernel'
import type { DualTemporalMetadata } from '@openclaude/protocol/ocp'
import type Database from 'better-sqlite3'

export interface DualTemporalFact extends DualTemporalMetadata {
  factId: string
  namespace: string
  entityKey: string
  predicate: string
  valueJson: string
  confidence: number
  sourceRef: string | null
  retractedAt: number | null
}

export type AssertFactInput = {
  namespace: string
  entityKey: string
  predicate: string
  confidence?: number
  sourceRef?: string | null
  validFrom: number
  recordedAt?: number
  supersedeExisting?: boolean
} & ({ value: unknown; valueJson?: never } | { valueJson: string; value?: never })

export interface QueryAsOfInput {
  namespace: string
  entityKey?: string
  predicate?: string
  validAt: number
  /** Inclusive knowledge cutoff. Defaults to validAt, as in OCP isValidAsOf. */
  recordedAt?: number
  includeRetracted?: boolean
  limit?: number
}

export interface DualTemporalMemoryStore {
  assertFact(input: AssertFactInput): DualTemporalFact
  retractFact(namespace: string, factId: string, retractedAt?: number): boolean
  queryAsOf(input: QueryAsOfInput): DualTemporalFact[]
  /** Oldest recording first, including superseded and retracted facts. */
  getHistory(namespace: string, entityKey: string, predicate?: string, limit?: number): DualTemporalFact[]
}

const pageLimitId = 'kernel.output.list_page_max_items'

function epochMs(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError('Expected non-negative, safe integer epoch milliseconds')
  }
  return value
}

function ensureFactSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ocp_memory_facts (
      factId TEXT NOT NULL,
      namespace TEXT NOT NULL,
      entityKey TEXT NOT NULL,
      predicate TEXT NOT NULL,
      valueJson TEXT NOT NULL CHECK (json_valid(valueJson)),
      confidence REAL NOT NULL,
      sourceRef TEXT,
      validFrom INTEGER NOT NULL CHECK (validFrom >= 0),
      validTo INTEGER CHECK (validTo >= validFrom),
      recordedAt INTEGER NOT NULL CHECK (recordedAt >= 0),
      supersededBy TEXT,
      retractedAt INTEGER CHECK (retractedAt >= 0),
      PRIMARY KEY (namespace, factId)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS ocp_memory_active
      ON ocp_memory_facts(namespace, entityKey, predicate)
      WHERE validTo IS NULL AND supersededBy IS NULL AND retractedAt IS NULL;
    CREATE INDEX IF NOT EXISTS ocp_memory_as_of
      ON ocp_memory_facts(namespace, validFrom, recordedAt);
    CREATE INDEX IF NOT EXISTS ocp_memory_history
      ON ocp_memory_facts(namespace, entityKey, recordedAt);
    -- Boundary snapshots only: values, provenance and retractions remain on the
    -- original row. Existing databases have no snapshots; don't invent them.
    CREATE TABLE IF NOT EXISTS ocp_memory_fact_periods (
      namespace TEXT NOT NULL,
      factId TEXT NOT NULL,
      knownTo INTEGER NOT NULL CHECK (knownTo >= 0),
      validTo INTEGER,
      supersededBy TEXT,
      PRIMARY KEY (namespace, factId, knownTo)
    ) STRICT;
  `)
}

/**
 * Shared read-only projection. No DDL, so the prompt path also works before a
 * legacy database's first new write. At a historical cutoff, the first change
 * strictly AFTER the cutoff contains the last visible interval. Do not expose
 * the replacement ID or effective end until the replacement was recorded.
 * Retraction is never undone; even audit queries must obey the final interval.
 */
export function createDualTemporalFactReader(
  db: Database.Database,
  limits: LimitRegistry = createDefaultKernelLimitRegistry(),
): DualTemporalMemoryStore['queryAsOf'] {
  const versioned = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='ocp_memory_fact_periods'",
  ).get()
  const join = versioned ? `
    LEFT JOIN ocp_memory_fact_periods AS p
      ON p.namespace = f.namespace AND p.factId = f.factId AND f.retractedAt IS NULL
     AND p.knownTo = (
       SELECT min(prior.knownTo) FROM ocp_memory_fact_periods AS prior
       WHERE prior.namespace = f.namespace AND prior.factId = f.factId AND prior.knownTo > @recordedAt
     )` : ''
  const end = versioned ? 'CASE WHEN p.knownTo IS NULL THEN f.validTo ELSE p.validTo END' : 'f.validTo'
  const replacement = versioned
    ? 'CASE WHEN p.knownTo IS NULL THEN f.supersededBy ELSE p.supersededBy END'
    : 'f.supersededBy'
  const asOf = db.prepare<unknown[], DualTemporalFact>(`
    SELECT f.factId, f.namespace, f.entityKey, f.predicate, f.valueJson, f.confidence, f.sourceRef,
           f.validFrom, ${end} AS validTo, f.recordedAt, ${replacement} AS supersededBy, f.retractedAt
    FROM ocp_memory_facts AS f ${join}
    WHERE f.namespace = @namespace
      AND (@entityKey IS NULL OR f.entityKey = @entityKey)
      AND (@predicate IS NULL OR f.predicate = @predicate)
      AND f.validFrom <= @validAt AND f.recordedAt <= @recordedAt
      AND ((${end}) IS NULL OR (${end}) > @validAt)
      AND (@includeRetracted OR f.retractedAt IS NULL)
    ORDER BY f.validFrom DESC, f.recordedAt DESC, f.rowid DESC
    LIMIT @limit
  `)
  return input => asOf.all({
    namespace: input.namespace,
    entityKey: input.entityKey ?? null,
    predicate: input.predicate ?? null,
    validAt: epochMs(input.validAt),
    recordedAt: epochMs(input.recordedAt ?? input.validAt),
    includeRetracted: input.includeRetracted ? 1 : 0,
    limit: pageSize(limits, input.limit),
  })
}

function pageSize(limits: LimitRegistry, requested = limits.resolve(pageLimitId)): number {
  const { cap } = limits.enforce(pageLimitId, requested)
  return Math.floor(Math.min(requested, cap))
}

/** OCP-07. The caller owns the SQLite handle and its lifetime. */
export function createDualTemporalMemoryStore(
  db: Database.Database,
  limits: LimitRegistry = createDefaultKernelLimitRegistry(),
): DualTemporalMemoryStore {
  ensureFactSchema(db)
  const laterRecording = db.prepare(`
    SELECT 1 FROM ocp_memory_facts
    WHERE namespace = @namespace AND entityKey = @entityKey AND predicate = @predicate
      AND recordedAt > @recordedAt LIMIT 1
  `)
  // A backdated correction can intersect a previously bounded interval as well
  // as an open one. Only shorten non-empty intervals; never reopen a closed one.
  const affected = `
    WHERE namespace = @namespace AND entityKey = @entityKey AND predicate = @predicate
      AND retractedAt IS NULL
      AND (validTo IS NULL OR (validTo > @validFrom AND validTo > validFrom))
  `
  const snapshot = db.prepare(`
    INSERT INTO ocp_memory_fact_periods(namespace, factId, knownTo, validTo, supersededBy)
    SELECT namespace, factId, @recordedAt, validTo, supersededBy FROM ocp_memory_facts
    ${affected}
    ON CONFLICT(namespace, factId, knownTo) DO NOTHING
  `)
  const supersede = db.prepare(`
    UPDATE ocp_memory_facts SET validTo = max(validFrom, @validFrom), supersededBy = @factId
    ${affected}
  `)
  const insert = db.prepare(`
    INSERT INTO ocp_memory_facts (
      factId, namespace, entityKey, predicate, valueJson, confidence, sourceRef, validFrom, recordedAt
    ) VALUES (
      @factId, @namespace, @entityKey, @predicate, @valueJson, @confidence, @sourceRef, @validFrom, @recordedAt
    )
  `)
  // Never reopen a closed interval. Cancelling a scheduled fact leaves [from, from).
  const retract = db.prepare(`
    UPDATE ocp_memory_facts
    SET retractedAt = @at, validTo = max(validFrom, min(coalesce(validTo, @at), @at))
    WHERE namespace = @namespace AND factId = @factId AND retractedAt IS NULL
  `)

  const write = db.transaction((fact: DualTemporalFact, replace: boolean) => {
    // Business time may be backdated; recording time must not reorder committed
    // knowledge. Same-tick corrections retain the first pre-change snapshot.
    if (laterRecording.get(fact)) {
      throw new RangeError('recordedAt predates existing knowledge; backdate validFrom instead')
    }
    if (replace) {
      snapshot.run(fact)
      supersede.run(fact)
    }
    insert.run(fact)
    return fact
  })

  const history = db.prepare<unknown[], DualTemporalFact>(`
    SELECT * FROM ocp_memory_facts
    WHERE namespace = @namespace AND entityKey = @entityKey
      AND (@predicate IS NULL OR predicate = @predicate)
    ORDER BY recordedAt, rowid
    LIMIT @limit
  `)

  return {
    assertFact(input) {
      const valueJson = input.valueJson ?? JSON.stringify(input.value)
      if (valueJson === undefined) throw new TypeError('A fact requires a JSON value')
      const fact: DualTemporalFact = {
        factId: randomUUID(),
        namespace: input.namespace,
        entityKey: input.entityKey,
        predicate: input.predicate,
        valueJson,
        confidence: input.confidence ?? 1,
        sourceRef: input.sourceRef ?? null,
        validFrom: epochMs(input.validFrom),
        validTo: null,
        recordedAt: epochMs(input.recordedAt ?? Date.now()),
        supersededBy: null,
        retractedAt: null,
      }
      return write(fact, input.supersedeExisting !== false)
    },

    retractFact(namespace, factId, retractedAt = Date.now()) {
      return retract.run({ namespace, factId, at: epochMs(retractedAt) }).changes === 1
    },

    queryAsOf: createDualTemporalFactReader(db, limits),

    getHistory(namespace, entityKey, predicate, limit) {
      return history.all({
        namespace,
        entityKey,
        predicate: predicate ?? null,
        limit: pageSize(limits, limit),
      })
    },
  }
}
