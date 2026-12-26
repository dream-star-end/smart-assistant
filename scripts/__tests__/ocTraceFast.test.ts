// V6.2 Track 5: unit tests for oc-trace fast prefilter, gzip support, escaped ID matching,
// PG time-window candidate pruning, ID dedup, and parallel PG queries.
import assert from 'node:assert/strict'
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { type TraceEvent, eventFromLogLine } from '../lib/ocTraceLib.ts'
import { type LogReadOptions, type LogReadResult, readLogEvents } from '../lib/ocTraceLogs.ts'
import { derivePgTimeWindow, trace } from '../oc-trace.ts'

const T_HIT = 'fasttrace00000000000000000000001'
const T_MISS = 'othertrace0000000000000000000009'
const D_HIT = '7f0c1e2a-1111-4000-8000-0000000000aa'
const R_HIT = 'req-fast-000000000001'

function makeLogLine(fields: Record<string, unknown>): string {
  return JSON.stringify({
    level: 'info',
    msg: 'event',
    ...fields,
  })
}

describe('ocTraceLogs fast prefilter & time-window pruning', () => {
  test('unmatched lines skip JSON.parse while preserving exact matches and file window bounds', async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'oc-trace-fast-prefilter-'))
    t.after(() => rm(dir, { recursive: true, force: true }))

    const lines: string[] = []
    lines.push(makeLogLine({ ts: '2026-10-23T06:00:00.000Z', traceId: T_MISS, msg: 'first-line' }))
    for (let i = 0; i < 1000; i++) {
      lines.push(
        makeLogLine({
          ts: '2026-10-23T06:10:00.000Z',
          traceId: T_MISS,
          msg: `noise-${i}`,
        }),
      )
    }
    lines.push('plain stack trace line without json')
    lines.push(
      makeLogLine({
        ts: '2026-10-23T06:30:00.000Z',
        traceId: T_HIT,
        level: 'error',
        msg: 'hit-mid',
        code: 'MID_ERR',
      }),
    )
    for (let i = 0; i < 1000; i++) {
      lines.push(
        makeLogLine({
          ts: '2026-10-23T06:40:00.000Z',
          traceId: T_MISS,
          msg: `noise-tail-${i}`,
        }),
      )
    }
    lines.push(
      makeLogLine({
        ts: '2026-10-23T06:55:00.000Z',
        dispatchId: D_HIT,
        level: 'warn',
        msg: 'hit-late',
        code: 'LATE_WARN',
      }),
    )
    lines.push(makeLogLine({ ts: '2026-10-23T07:00:00.000Z', traceId: T_MISS, msg: 'last-line' }))
    lines.push('    at trailingStackFrame (file.ts:42)')

    await writeFile(path.join(dir, 'master.log'), lines.join('\n'))

    let parseCalls = 0
    const res = await readLogEvents(
      new Set([T_HIT, D_HIT]),
      [{ source: 'master-log', dir, pattern: /^master\.log$/ }],
      Date.now() + 10_000,
      5000,
      undefined,
      {
        parseJson: (text) => {
          parseCalls += 1
          return JSON.parse(text)
        },
      },
    )

    assert.deepEqual(res.errors, [])
    assert.equal(res.events.length, 2)
    assert.deepEqual(
      res.events.map((e) => e.code),
      ['MID_ERR', 'LATE_WARN'],
    )
    // Only line 1 (first ts), 2 matched lines, and last valid JSON line need JSON.parse!
    assert.ok(parseCalls <= 6, `expected <= 6 JSON.parse calls, got ${parseCalls}`)
    assert.equal(res.stats?.linesRead, lines.length)
    assert.equal(res.stats?.linesParsed, parseCalls)
    assert.ok(
      (res.stats?.linesSkippedByPrefilter ?? 0) >= 2000,
      `expected >= 2000 skipped lines, got ${res.stats?.linesSkippedByPrefilter}`,
    )
    const win = res.windows[0]!
    assert.equal(win.first, '2026-10-23T06:00:00.000Z')
    assert.equal(win.last, '2026-10-23T07:00:00.000Z')
    assert.equal(win.complete, true)
  })

  test('empty needle set preserves full JSON parsing fallback without skipping lines', async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'oc-trace-fast-noneedle-'))
    t.after(() => rm(dir, { recursive: true, force: true }))

    const lines = [
      makeLogLine({ ts: '2026-10-23T06:00:00.000Z', traceId: T_MISS }),
      makeLogLine({ ts: '2026-10-23T06:05:00.000Z', traceId: T_MISS }),
      makeLogLine({ ts: '2026-10-23T06:10:00.000Z', traceId: T_MISS }),
    ]
    await writeFile(path.join(dir, 'master.log'), lines.join('\n'))

    let parseCalls = 0
    const res = await readLogEvents(
      new Set(),
      [{ source: 'master-log', dir, pattern: /^master\.log$/ }],
      Date.now() + 5000,
      5000,
      undefined,
      {
        parseJson: (text) => {
          parseCalls += 1
          return JSON.parse(text)
        },
      },
    )

    assert.equal(parseCalls, 3)
    assert.equal(res.stats?.linesSkippedByPrefilter, 0)
    assert.equal(res.windows[0]?.first, '2026-10-23T06:00:00.000Z')
    assert.equal(res.windows[0]?.last, '2026-10-23T06:10:00.000Z')
  })

  test('gzip log streams support fast prefilter, docker ts prefix, and accurate window bounds', async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'oc-trace-fast-gzip-'))
    t.after(() => rm(dir, { recursive: true, force: true }))

    const lines: string[] = [
      makeLogLine({ ts: '2026-10-21T01:00:00.000Z', traceId: T_MISS }),
      ...Array.from({ length: 400 }, (_, i) =>
        makeLogLine({ ts: '2026-10-21T01:05:00.000Z', traceId: T_MISS, msg: `gz-noise-${i}` }),
      ),
      `2026-10-21T01:10:00.123456789Z ${makeLogLine({
        ts: '2026-10-21T01:10:00.120Z',
        traceId: T_HIT,
        level: 'error',
        msg: 'gz-hit',
        code: 'GZ_FAIL',
      })}`,
      ...Array.from({ length: 100 }, (_, i) =>
        makeLogLine({ ts: '2026-10-21T01:15:00.000Z', traceId: T_MISS, msg: `gz-after-${i}` }),
      ),
      makeLogLine({ ts: '2026-10-21T01:30:00.000Z', traceId: T_MISS, msg: 'gz-last' }),
    ]
    await writeFile(path.join(dir, 'master.log.1.gz'), gzipSync(lines.join('\n')))

    let parseCalls = 0
    const res = await readLogEvents(
      new Set([T_HIT]),
      [{ source: 'master-log', dir, pattern: /^master\.log\.1\.gz$/ }],
      Date.now() + 10_000,
      5000,
      undefined,
      {
        parseJson: (text) => {
          parseCalls += 1
          return JSON.parse(text)
        },
      },
    )

    assert.deepEqual(res.errors, [])
    assert.equal(res.events.length, 1)
    assert.equal(res.events[0]?.code, 'GZ_FAIL')
    assert.ok(parseCalls <= 5, `expected <= 5 JSON.parse calls on gzip, got ${parseCalls}`)
    assert.ok((res.stats?.linesSkippedByPrefilter ?? 0) >= 498)
    assert.equal(res.windows[0]?.first, '2026-10-21T01:00:00.000Z')
    assert.equal(res.windows[0]?.last, '2026-10-21T01:30:00.000Z')
    assert.equal(res.windows[0]?.complete, true)
  })

  test('matches JSON-escaped IDs (unicode \\uXXXX and \\/ escapes) while skipping unrelated msg escapes', async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'oc-trace-fast-escaped-'))
    t.after(() => rm(dir, { recursive: true, force: true }))

    const unicodeTarget = 'trace-escaped-0001'
    const slashTarget = 'req/escaped/0001'

    const lines = [
      // First line sets window.first
      makeLogLine({ ts: '2026-10-23T07:00:00.000Z', traceId: T_MISS }),
      // Unrelated lines with escapes only in msg (must NOT trigger JSON.parse!)
      ...Array.from(
        { length: 50 },
        (_, i) =>
          `{"ts":"2026-10-23T07:01:00.000Z","traceId":"${T_MISS}","msg":"escaped\\nline\\u002d${i}"}`,
      ),
      // Unicode-escaped hyphen inside traceId value
      `{"ts":"2026-10-23T07:02:00.000Z","traceId":"trace\\u002descaped\\u002d0001","level":"error","msg":"unicode-hit","code":"ESC_UNICODE"}`,
      // Slash-escaped requestId value
      `{"ts":"2026-10-23T07:03:00.000Z","requestId":"req\\/escaped\\/0001","level":"warn","msg":"slash-hit","code":"ESC_SLASH"}`,
      // Trailing line
      makeLogLine({ ts: '2026-10-23T07:05:00.000Z', traceId: T_MISS }),
    ]
    await writeFile(path.join(dir, 'egress.log'), lines.join('\n'))

    let parseCalls = 0
    const res = await readLogEvents(
      new Set([unicodeTarget, slashTarget]),
      [{ source: 'egress-log', dir, pattern: /^egress\.log$/ }],
      Date.now() + 10_000,
      5000,
      undefined,
      {
        parseJson: (text) => {
          parseCalls += 1
          return JSON.parse(text)
        },
      },
    )

    assert.deepEqual(res.errors, [])
    assert.deepEqual(
      res.events.map((e) => [e.code, e.ids.traceId ?? e.ids.requestId]),
      [
        ['ESC_UNICODE', unicodeTarget],
        ['ESC_SLASH', slashTarget],
      ],
    )
    // First line + 2 escaped ID lines + trailing line = 4 parses; all 50 msg-escape noise lines skipped!
    assert.ok(parseCalls <= 5, `expected <= 5 parses, got ${parseCalls}`)
    assert.ok((res.stats?.linesSkippedByPrefilter ?? 0) >= 49)
  })

  test('time-window pruning skips disjoint plain and gzip files while scanning overlapping files', async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'oc-trace-fast-window-'))
    t.after(() => rm(dir, { recursive: true, force: true }))

    // Plain file older than window (should be pruned)
    await writeFile(
      path.join(dir, 'master.log.old'),
      [
        makeLogLine({ ts: '2026-10-01T00:00:00.000Z', traceId: T_MISS }),
        makeLogLine({ ts: '2026-10-01T23:59:59.000Z', traceId: T_HIT, code: 'SHOULD_NOT_SCAN_OLD' }),
      ].join('\n'),
    )
    // Plain file overlapping window (MUST be scanned)
    await writeFile(
      path.join(dir, 'master.log'),
      [
        makeLogLine({ ts: '2026-10-23T06:00:00.000Z', traceId: T_MISS }),
        makeLogLine({
          ts: '2026-10-23T07:05:00.000Z',
          traceId: T_HIT,
          level: 'error',
          msg: 'in-window',
          code: 'IN_WINDOW_ERR',
        }),
        makeLogLine({ ts: '2026-10-23T08:00:00.000Z', traceId: T_MISS }),
      ].join('\n'),
    )
    // Plain file newer than window (should be pruned)
    await writeFile(
      path.join(dir, 'master.log.future'),
      [
        makeLogLine({ ts: '2026-11-05T00:00:00.000Z', traceId: T_MISS }),
        makeLogLine({ ts: '2026-11-05T12:00:00.000Z', traceId: T_HIT, code: 'SHOULD_NOT_SCAN_NEW' }),
      ].join('\n'),
    )
    // Gzip file with old mtime before window.from (should be pruned by mtime without decompressing)
    const oldGzPath = path.join(dir, 'master.log.2.gz')
    await writeFile(
      oldGzPath,
      gzipSync(makeLogLine({ ts: '2026-10-02T00:00:00.000Z', traceId: T_HIT, code: 'OLD_GZ' })),
    )
    const oldDate = new Date('2026-10-03T00:00:00.000Z')
    await utimes(oldGzPath, oldDate, oldDate)

    // Gzip file with recent mtime whose first line starts after window.to (should be pruned by header peek)
    await writeFile(
      path.join(dir, 'master.log.1.gz'),
      gzipSync(makeLogLine({ ts: '2026-11-10T00:00:00.000Z', traceId: T_HIT, code: 'FUTURE_GZ' })),
    )

    const res = await readLogEvents(
      new Set([T_HIT]),
      [{ source: 'master-log', dir, pattern: /^master\.log/ }],
      Date.now() + 10_000,
      5000,
      undefined,
      {
        timeWindow: {
          from: '2026-10-23T06:45:00.000Z',
          to: '2026-10-23T07:30:00.000Z',
        },
      },
    )

    assert.deepEqual(res.errors, [])
    assert.deepEqual(
      res.events.map((e) => e.code),
      ['IN_WINDOW_ERR'],
    )
    assert.equal(res.stats?.filesScanned, 1)
    assert.equal(res.stats?.filesPrunedByWindow, 4)
    assert.equal(res.windows.find((w) => w.file === 'master.log')?.pruned, undefined)
    assert.equal(res.windows.find((w) => w.file === 'master.log.old')?.pruned, true)
    assert.equal(res.windows.find((w) => w.file === 'master.log.future')?.pruned, true)
    assert.equal(res.windows.find((w) => w.file === 'master.log.1.gz')?.pruned, true)
    assert.equal(res.windows.find((w) => w.file === 'master.log.2.gz')?.pruned, true)
  })
})

describe('oc-trace PG dedup, concurrency, and time-window handoff', () => {
  test('derivePgTimeWindow pads terminal dispatches and leaves open upper bound for non-terminal dispatches', () => {
    const terminal = derivePgTimeWindow({
      turn_dispatches: [
        {
          dispatch_id: D_HIT,
          admitted_at: '2026-10-23T07:00:00.000Z',
          terminal_at: '2026-10-23T07:05:00.000Z',
        },
      ],
    })
    assert.deepEqual(terminal, {
      from: '2026-10-23T06:45:00.000Z',
      to: '2026-10-23T07:35:00.000Z',
    })

    const inflight = derivePgTimeWindow({
      turn_dispatches: [
        {
          dispatch_id: D_HIT,
          admitted_at: '2026-10-23T07:00:00.000Z',
          terminal_at: '',
        },
      ],
    })
    assert.deepEqual(inflight, {
      from: '2026-10-23T06:45:00.000Z',
    })

    assert.equal(derivePgTimeWindow({}), undefined)
  })

  test('trace() deduplicates PG IDs across rounds, runs round queries concurrently, and passes PG time window to readLogs', async () => {
    const queriedIdBatches: string[] = []
    let activeQueries = 0
    let maxConcurrentQueries = 0

    const seenLogOptions: Array<LogReadOptions | undefined> = []
    const r = await trace(T_HIT, {
      timelineOnly: true,
      query: async (sql, vars) => {
        activeQueries += 1
        maxConcurrentQueries = Math.max(maxConcurrentQueries, activeQueries)
        await new Promise<void>((resolve) => setImmediate(resolve))
        activeQueries -= 1
        if (vars.ids) queriedIdBatches.push(vars.ids)
        if (sql.includes('FROM turn_dispatches') && vars.ids?.includes(T_HIT)) {
          return [
            {
              trace_id: T_HIT,
              dispatch_id: D_HIT,
              billing_request_id: R_HIT,
              admitted_at: '2026-10-23T07:00:00.000Z',
              terminal_at: '2026-10-23T07:02:00.000Z',
              status: 'terminal',
              outcome: 'executed_error',
              failure_code: 'UPSTREAM_ERROR',
            },
          ]
        }
        return []
      },
      readLogs: async (_ids, _deadline, _clientInput, options): Promise<LogReadResult> => {
        seenLogOptions.push(options)
        return { events: [], truncated: false, errors: [], windows: [] }
      },
    })

    // Parallel PG queries per round (6 discovery tables in flight at once)
    assert.ok(maxConcurrentQueries >= 2, `expected concurrent PG queries, got max=${maxConcurrentQueries}`)

    // T_HIT was queried in round 0; round 1 must query ONLY the newly discovered delta {D_HIT, R_HIT}
    const batchesWithTHit = queriedIdBatches.filter((b) => b.includes(T_HIT))
    assert.equal(batchesWithTHit.length, 6, 'T_HIT should only be queried in round 0 (6 tables)')
    const batchesWithDHit = queriedIdBatches.filter((b) => b.includes(D_HIT))
    assert.equal(batchesWithDHit.length, 6, 'D_HIT should only be queried in round 1 (6 tables)')
    assert.ok(
      batchesWithDHit.every((b) => !b.includes(T_HIT)),
      'round 1 delta must not re-query already-queried T_HIT',
    )

    assert.equal(r.logScanMode, 'pg-window-pruned')
    assert.deepEqual(r.logScanWindow, {
      from: '2026-10-23T06:45:00.000Z',
      to: '2026-10-23T07:32:00.000Z',
    })
    assert.deepEqual(seenLogOptions, [{ timeWindow: r.logScanWindow }])
  })

  test('trace() falls back to full log scan and explicitly annotates when PG has no time window', async () => {
    const seenLogOptions: Array<LogReadOptions | undefined> = []
    const logEv: TraceEvent = eventFromLogLine(
      'master-log',
      makeLogLine({
        ts: '2026-10-23T07:00:00.000Z',
        traceId: T_HIT,
        level: 'error',
        msg: 'log-only-failure',
        code: 'LOG_ONLY_ERR',
      }),
    )!

    const r = await trace(T_HIT, {
      timelineOnly: true,
      query: () => [],
      readLogs: async (_ids, _deadline, _clientInput, options): Promise<LogReadResult> => {
        seenLogOptions.push(options)
        return { events: [logEv], truncated: false, errors: [], windows: [] }
      },
    })

    assert.equal(r.logScanMode, 'full-scan-no-pg-window')
    assert.equal(r.logScanWindow, null)
    assert.deepEqual(seenLogOptions, [undefined])
    assert.equal(r.firstError?.code, 'LOG_ONLY_ERR')
  })
})
