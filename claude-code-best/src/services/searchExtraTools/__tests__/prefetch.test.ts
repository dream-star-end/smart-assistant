/**
 * prefetch.test.ts
 *
 * Thin subprocess wrapper that runs the actual tests in an isolated bun:test
 * process. This prevents mock.module() leaks from this file's toolIndex.js
 * mock from affecting other test files (e.g., toolIndex.test.ts).
 */

import { describe, test, expect } from 'bun:test'
import { resolve, relative } from 'path'

const PROJECT_ROOT = resolve(__dirname, '..', '..', '..', '..', '..')
const RUNNER_ABS = resolve(__dirname, 'prefetch.runner.ts')
const RUNNER_REL = './' + relative(PROJECT_ROOT, RUNNER_ABS).replace(/\\/g, '/')

describe('prefetch', () => {
  test('runs all prefetch tests in isolated subprocess', async () => {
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
        `prefetch test subprocess failed (exit ${code}):\n${output}`,
      )
    }
    expect(stderr + stdout).toMatch(/^\s*[1-9]\d* pass\s*$/m)
  }, 60_000)
})
