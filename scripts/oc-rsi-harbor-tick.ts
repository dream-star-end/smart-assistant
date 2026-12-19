#!/usr/bin/env tsx
/**
 * Zero-LLM RSI Harbor deterministic replay CLI (OCP-08 / Track D).
 *
 * Never modifies repository source files; reads optional `--input <json>`
 * incidents/candidates, runs fail-closed Exam Tamper Guard + 3D Pareto evaluation,
 * persists sanitized reports + bounded `harbor-runs-index.json` to `--artifact-dir`
 * (defaulting to `resolveDefaultHarborArtifactDir()` unless `--dry-run`), and prints
 * summary + SHA-256 `artifactDigest`.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  type RsiHarborTickResult,
  createDefaultHarborRegistry,
  resolveDefaultHarborArtifactDir,
  runRsiHarborTick,
} from '../packages/commercial/src/observability/rsiHarborRunner.js'
import {
  type HarborSqlReader,
  harvestHarborTelemetry,
  synthesizeHarborKnobCandidates,
} from '../packages/commercial/src/observability/rsiHarborSynthesis.js'
import {
  type HarborArtifactRecord,
  type RsiIncidentInput,
  redactSensitiveText,
} from '../packages/commercial/src/observability/rsiLoopEngine.js'
import { type LimitProfile, redactText } from '../packages/kernel/src/index.js'

export interface HarborTickSqlClientHandle {
  readonly reader: HarborSqlReader
  readonly close: () => Promise<void>
}

export interface HarborTickCliDeps {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly sqlClientFactory?: (connectionString: string) => Promise<HarborTickSqlClientHandle>
}

export interface HarborTickCliOptions {
  dryRun: boolean
  explicitDryRun: boolean
  artifactDir?: string
  inputPath?: string
  json: boolean
  help: boolean
}

export interface HarborTickInputFile {
  incidents?: readonly RsiIncidentInput[]
  candidates?: readonly HarborArtifactRecord[]
  profile?: LimitProfile
  runId?: string
}

export function parseArgs(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): HarborTickCliOptions {
  const opts: HarborTickCliOptions = {
    dryRun: false,
    explicitDryRun: false,
    json: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--dry-run') {
      opts.dryRun = true
      opts.explicitDryRun = true
    } else if (arg === '--artifact-dir' && argv[i + 1]) {
      opts.artifactDir = path.resolve(argv[++i]!)
    } else if (arg === '--input' && argv[i + 1]) {
      opts.inputPath = path.resolve(argv[++i]!)
    } else if (arg === '--json') {
      opts.json = true
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`)
    }
  }
  if (!opts.artifactDir) {
    opts.artifactDir = path.resolve(resolveDefaultHarborArtifactDir(env))
  }
  return opts
}

function loadInputFile(inputPath: string): HarborTickInputFile {
  const parsed = JSON.parse(readFileSync(inputPath, 'utf8')) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Input JSON must be an object with optional incidents/candidates arrays')
  }
  const obj = parsed as Record<string, unknown>
  if (obj.incidents !== undefined && !Array.isArray(obj.incidents)) {
    throw new Error('Input JSON field "incidents" must be an array')
  }
  if (obj.candidates !== undefined && !Array.isArray(obj.candidates)) {
    throw new Error('Input JSON field "candidates" must be an array')
  }
  if (
    obj.profile !== undefined &&
    obj.profile !== 'personal_admin' &&
    obj.profile !== 'commercial_tenant'
  ) {
    throw new Error('Input JSON field "profile" must be personal_admin or commercial_tenant')
  }
  return {
    incidents: obj.incidents as readonly RsiIncidentInput[] | undefined,
    candidates: obj.candidates as readonly HarborArtifactRecord[] | undefined,
    profile: obj.profile as LimitProfile | undefined,
    runId: typeof obj.runId === 'string' ? obj.runId : undefined,
  }
}

function scrubPgError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  const withoutDsn = raw.replace(/\bpostgres(?:ql)?:\/\/[^\s'"`]+/gi, '[REDACTED_DSN]')
  return redactSensitiveText(redactText(withoutDsn)) ?? 'pg_unavailable'
}

async function createDefaultPgClient(connectionString: string): Promise<HarborTickSqlClientHandle> {
  const pgMod = await import('pg')
  const ClientCtor = pgMod.default?.Client ?? pgMod.Client
  if (!ClientCtor) throw new Error('pg Client constructor unavailable')
  const client = new ClientCtor({
    connectionString,
    statement_timeout: 5000,
    connectionTimeoutMillis: 5000,
  })
  try {
    await client.connect()
  } catch (err) {
    try {
      await client.end()
    } catch {
      /* ignore cleanup error after failed connect */
    }
    throw err
  }
  return {
    reader: {
      query: async <T = Record<string, unknown>>(
        sql: string,
        params?: readonly unknown[],
      ): Promise<{ rows: readonly T[] }> => {
        const res = await client.query(sql, params ? [...params] : undefined)
        return { rows: res.rows as readonly T[] }
      },
    },
    close: () => client.end(),
  }
}

async function harvestFromPg(
  databaseUrl: string,
  deps: HarborTickCliDeps,
): Promise<{
  incidents: readonly RsiIncidentInput[]
  candidates: readonly HarborArtifactRecord[]
  baselineLatencyMs: number
  totalTasks: number
  notes: readonly string[]
}> {
  let handle: HarborTickSqlClientHandle | null = null
  let txStarted = false
  try {
    handle = await (deps.sqlClientFactory ?? createDefaultPgClient)(databaseUrl)
    await handle.reader.query('BEGIN TRANSACTION READ ONLY')
    txStarted = true
    const registry = createDefaultHarborRegistry()
    const harvested = await harvestHarborTelemetry(handle.reader, {
      windowDays: 7,
      limitRegistry: registry,
    })
    await handle.reader.query('ROLLBACK')
    txStarted = false
    const candidates =
      harvested.incidents.length > 0
        ? synthesizeHarborKnobCandidates({
            incidents: harvested.incidents,
            baselineLatencyMs: harvested.baselineLatencyMs,
            totalTasks: harvested.totalTasks,
            limitRegistry: registry,
          })
        : []
    return {
      incidents: harvested.incidents,
      candidates,
      baselineLatencyMs: harvested.baselineLatencyMs,
      totalTasks: harvested.totalTasks,
      notes: harvested.notes,
    }
  } finally {
    if (handle) {
      if (txStarted) {
        try {
          await handle.reader.query('ROLLBACK')
        } catch {
          /* best-effort rollback on read-only cleanup */
        }
      }
      try {
        await handle.close()
      } catch {
        /* best-effort pg client close to prevent dangling sockets */
      }
    }
  }
}

export async function runHarborTickCli(
  argv: readonly string[] = process.argv.slice(2),
  deps: HarborTickCliDeps = {},
): Promise<{ exitCode: number; output: string; result?: RsiHarborTickResult }> {
  const env = deps.env ?? process.env
  let opts: HarborTickCliOptions
  try {
    opts = parseArgs(argv, env)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { exitCode: 2, output: JSON.stringify({ ok: false, error: msg }) }
  }

  if (opts.help) {
    return {
      exitCode: 0,
      output: [
        'Usage: tsx scripts/oc-rsi-harbor-tick.ts [--dry-run] [--artifact-dir <dir>] [--input <json>] [--json]',
        '  --dry-run             Run deterministic Harbor replay without writing to ArtifactStore',
        '  --artifact-dir <dir>  Persist report + harbor-runs-index.json (defaults to OC_RSI_HARBOR_ARTIFACT_DIR or /opt/openclaude/var/rsi-harbor)',
        '  --input <json>        JSON file containing { incidents?, candidates?, profile?, runId? }',
        '  --json                Emit structured JSON summary including artifactDigest',
      ].join('\n'),
    }
  }

  let input: HarborTickInputFile = {}
  let baselineLatencyMs: number | undefined
  let totalTasks: number | undefined
  let extraNotes: readonly string[] | undefined
  let pgErrorNote: string | null = null

  if (opts.inputPath) {
    try {
      input = loadInputFile(opts.inputPath)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        exitCode: 2,
        output: opts.json ? JSON.stringify({ ok: false, error: msg }) : `[oc-rsi-harbor-tick] ERROR: ${msg}`,
      }
    }
  } else {
    const databaseUrl = (env.OC_RSI_HARBOR_DATABASE_URL || env.DATABASE_URL)?.trim()
    if (databaseUrl) {
      try {
        const harvested = await harvestFromPg(databaseUrl, deps)
        input = {
          incidents: harvested.incidents,
          candidates: harvested.candidates,
        }
        baselineLatencyMs = harvested.baselineLatencyMs
        totalTasks = harvested.totalTasks
        extraNotes = harvested.notes
      } catch (err) {
        pgErrorNote = scrubPgError(err)
        input = { incidents: [], candidates: [] }
      }
    }
  }

  const result = await runRsiHarborTick(
    {
      incidentProvider: pgErrorNote
        ? () => {
            throw new Error(`pg telemetry unavailable: ${pgErrorNote}`)
          }
        : () => input.incidents ?? [],
      ...(opts.artifactDir ? { artifactDir: opts.artifactDir } : {}),
    },
    {
      ...(input.candidates !== undefined ? { candidates: input.candidates } : opts.inputPath ? {} : { candidates: [] }),
      dryRun: opts.dryRun,
      profile: input.profile,
      runId: input.runId,
      baselineLatencyMs,
      totalTasks,
      notes: extraNotes,
    },
  )

  const payload = {
    ok: !result.summary.degraded,
    dryRun: result.summary.dryRun,
    persisted: result.persisted,
    deduplicated: result.deduplicated,
    artifactDir: opts.artifactDir,
    artifactDigest: result.artifactDigest,
    artifactBytes: result.artifactBytes,
    recommendedId: result.summary.recommendedId,
    summary: result.summary,
    examGuard: {
      enforced: result.report.examGuard.enforced,
      checkedCandidates: result.report.examGuard.checkedCandidates,
      rejectedCount: result.report.examGuard.rejectedCount,
    },
    notes: result.report.notes,
  }

  const output = opts.json
    ? JSON.stringify(payload)
    : [
        `[oc-rsi-harbor-tick] runId=${result.summary.runId} dryRun=${result.summary.dryRun} persisted=${result.persisted}`,
        `  artifactDigest=${result.artifactDigest} bytes=${result.artifactBytes}`,
        `  evalCases=${result.summary.evalCaseCount} candidates=${result.summary.candidateCount} frontier=${result.summary.frontierCount} disqualified=${result.summary.disqualifiedCount} recommended=${result.summary.recommendedId ?? 'none'}`,
      ].join('\n')

  return { exitCode: 0, output, result }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { exitCode, output } = await runHarborTickCli()
  console.log(output)
  process.exit(exitCode)
}
