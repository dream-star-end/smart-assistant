/**
 * OCV5-365: idle outbox scans must not log one info line per 5s tick.
 * Kept out of cursorExternalApiOutbox.test.ts, whose leaf list is pinned by
 * scripts/check-v5-session-unavailable-rootfix.ts (A_EXTERNAL_LEAVES).
 * Run: npx tsx --test packages/commercial/src/__tests__/cursorExternalApiDiagnostics.test.ts
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { openCursorExternalApiOutbox } from '../billing/cursorExternalApiOutbox.js'
import type { Logger } from '../logging/logger.js'

import {
  MISSING_RECORD_ACTUAL,
  parseDiagnosticReport,
} from './helpers/cursorExternalApiDiagnostics.js'

function capturingLogger(lines: Array<Record<string, unknown>>): Logger {
  const push = (level: string, msg: string, fields?: Record<string, unknown>) => {
    lines.push({ level, msg, ...(fields ?? {}) })
  }
  const logger = {
    trace: (msg: string, fields?: Record<string, unknown>) => push('trace', msg, fields),
    debug: (msg: string, fields?: Record<string, unknown>) => push('debug', msg, fields),
    info: (msg: string, fields?: Record<string, unknown>) => push('info', msg, fields),
    warn: (msg: string, fields?: Record<string, unknown>) => push('warn', msg, fields),
    error: (msg: string, fields?: Record<string, unknown>) => push('error', msg, fields),
    child: () => logger,
  }
  return logger as unknown as Logger
}

test('idle scans log one heartbeat, not one line per tick (OCV5-365)', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'oc-outbox-idle-log-'))
  const lines: Array<Record<string, unknown>> = []
  try {
    const box = await openCursorExternalApiOutbox({ directory: dir })
    const deps = {
      pool: {} as never,
      pricing: { get: () => null } as never,
      logger: capturingLogger(lines),
    }
    for (let i = 0; i < 5; i += 1) await box.scanOnce(deps)
    assert.equal(lines.filter((l) => l.msg === 'cursor_external_outbox_scan').length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/**
 * Outer regression: default unit discovery must stay green. Spawns the inner
 * worker (not named *.test.ts) and asserts it exits 1 with shared-collector JSON.
 */
const WORKER = fileURLToPath(
  new URL('./helpers/cursorExternalApiPrerecordFail.worker.ts', import.meta.url),
)

test('shared diagnostics capture a pre-record throw; inner worker exits 1, outer stays green', async () => {
  const child = spawn(process.execPath, ['--import', 'tsx', WORKER], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env },
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (c) => {
    stdout += String(c)
  })
  child.stderr.on('data', (c) => {
    stderr += String(c)
  })
  const timer = setTimeout(() => child.kill('SIGKILL'), 20_000)
  const code: number | null = await new Promise((resolve) => child.on('close', resolve))
  clearTimeout(timer)
  const report = parseDiagnosticReport(stdout, 'cursorExternalApiPrerecordFail')
  assert.equal(code, 1, `inner exit expected 1 actual ${code} stderr=${stderr.slice(0, 300)}`)
  assert.equal(report.passed, 0)
  assert.equal(report.failed, 1)
  assert.equal(report.skipped, 0)
  assert.deepEqual(report.registered, ['pre-record-control'])
  assert.deepEqual(report.recorded, ['pre-record-control'])
  assert.equal(report.scenarios[0]?.id, 'pre-record-control')
  assert.equal(report.scenarios[0]?.pass, false)
  assert.equal(report.scenarios[0]?.actual, MISSING_RECORD_ACTUAL)
  assert.match(stderr + stdout, /controlled pre-record failure/)
})
