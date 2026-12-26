/**
 * promptEngineeringAudit.test.ts
 *
 * Thin subprocess wrapper that runs the real audit in an isolated bun:test
 * process. This prevents the 30+ mock.module() calls in the runner from
 * leaking into other test files in the same bun test batch.
 */

import { describe, test, expect } from 'bun:test'
import { resolve, relative } from 'path'

const PROJECT_ROOT = resolve(__dirname, '..', '..', '..')
const RUNNER_ABS = resolve(__dirname, '..', 'promptEngineeringAudit.runner.ts')
const RUNNER_REL = './' + relative(PROJECT_ROOT, RUNNER_ABS).replace(/\\/g, '/')

describe('Opus 4.7 Prompt Engineering Audit', () => {
  test('runs 61 prompt audit checks in an isolated subprocess', async () => {
    const proc = Bun.spawn(['bun', 'test', RUNNER_REL], {
      cwd: PROJECT_ROOT,
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [code, stderr, stdout] = await Promise.all([
      proc.exited,
      new Response(proc.stderr).text(),
      new Response(proc.stdout).text(),
    ])
    if (code !== 0) {
      const output = (stderr + '\n' + stdout).slice(-3000)
      throw new Error(
        `Prompt audit subprocess failed (exit ${code}):\n${output}`,
      )
    }
    // Fail if a check silently stops being discovered by the subprocess.
    expect(stderr + stdout).toMatch(/^\s*61 pass\s*$/m)
  }, 60_000)
})
