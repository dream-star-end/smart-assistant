/**
 * Real-subprocess regression tests for mcpStdioGuard (OCV5-1160).
 *
 * Proves that broken stderr/stdout pipes cannot trigger the recursive
 * `write(stderr) -> EPIPE -> uncaughtException -> write(stderr)` 100% CPU spin
 * and that orphaned stdio MCP servers exit cleanly on disconnect.
 *
 * Run: npx tsx --test packages/mcp-memory/src/__tests__/mcpStdioGuard.test.ts
 */
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '../../../..')
const MEMORY_GUARD = resolve(__dirname, '../mcpStdioGuard.ts')
const GATEWAY_GUARD = resolve(REPO_ROOT, 'packages/gateway/src/mcpStdioGuard.ts')
const MCP_MEMORY_INDEX = resolve(__dirname, '../index.ts')

function waitForExit(
  child: ChildProcess,
  timeoutMs: number,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolvePromise({ code: child.exitCode, signal: child.signalCode })
      return
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      rejectPromise(new Error(`child pid=${child.pid} did not exit within ${timeoutMs}ms`))
    }, timeoutMs)
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      resolvePromise({ code, signal })
    })
  })
}

function waitForStdoutLine(child: ChildProcess, expected: string, timeoutMs: number): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    let buf = ''
    const timer = setTimeout(() => {
      cleanup()
      rejectPromise(new Error(`timed out waiting for stdout "${expected}", got: ${JSON.stringify(buf)}`))
    }, timeoutMs)
    const onData = (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      if (buf.includes(expected)) {
        cleanup()
        resolvePromise(buf)
      }
    }
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup()
      rejectPromise(new Error(`child exited before "${expected}" (code=${code} signal=${signal}), buf=${JSON.stringify(buf)}`))
    }
    const cleanup = () => {
      clearTimeout(timer)
      child.stdout?.off('data', onData)
      child.off('exit', onExit)
    }
    child.stdout?.on('data', onData)
    child.once('exit', onExit)
  })
}

for (const [label, guardPath] of [
  ['mcp-memory', MEMORY_GUARD],
  ['gateway', GATEWAY_GUARD],
] as const) {
  describe(`mcpStdioGuard (${label})`, () => {
    it('survives broken stderr pipe (EPIPE) without uncaughtException recursion or CPU spin', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'oc-mcp-guard-stderr-'))
      const script = join(dir, 'child.ts')
      writeFileSync(
        script,
        `import ${JSON.stringify(guardPath)}
import { writeErr } from ${JSON.stringify(guardPath)}

process.stdin.setEncoding('utf8')
process.stdout.write('READY\\n')
process.stdin.on('data', (chunk) => {
  const cmd = chunk.trim()
  if (cmd === 'SPAM_STDERR') {
    for (let i = 0; i < 20; i++) {
      console.warn('broken stderr write #' + i)
      writeErr('direct writeErr #' + i)
      process.stderr.write('raw stderr write #' + i + '\\n')
    }
    // Also trigger a single uncaughtException while stderr is broken — must keep alive, not spin.
    setTimeout(() => {
      throw new Error('single transient boom while stderr broken')
    }, 10)
    setTimeout(() => {
      process.stdout.write('STILL_ALIVE\\n')
    }, 80)
  } else if (cmd === 'QUIT') {
    process.exit(0)
  }
})
`,
      )

      const child = spawn(process.execPath, ['--import', 'tsx', script], {
        cwd: REPO_ROOT,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      try {
        await waitForStdoutLine(child, 'READY', 20_000)
        // Close parent's read end of stderr so writes from child receive EPIPE.
        await new Promise<void>((resolve) => {
          child.stderr!.once('close', resolve)
          child.stderr!.destroy()
        })

        child.stdin!.write('SPAM_STDERR\n')
        await waitForStdoutLine(child, 'STILL_ALIVE', 4_000)
        assert.equal(child.exitCode, null, 'child must stay alive when only stderr pipe breaks')

        child.stdin!.write('QUIT\n')
        const res = await waitForExit(child, 4_000)
        assert.equal(res.code, 0)
      } finally {
        if (child.exitCode === null) child.kill('SIGKILL')
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('runs shutdown hook and exits 0 cleanly on stdout EPIPE instead of spinning', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'oc-mcp-guard-stdout-'))
      const marker = join(dir, 'cleaned.txt')
      const script = join(dir, 'child.ts')
      writeFileSync(
        script,
        `import { writeFileSync } from 'node:fs'
import { registerMcpStdioShutdownHook } from ${JSON.stringify(guardPath)}

registerMcpStdioShutdownHook(() => {
  writeFileSync(${JSON.stringify(marker)}, 'hook-ran')
})

process.stdin.setEncoding('utf8')
process.stdout.write('READY\\n')
process.stdin.on('data', (chunk) => {
  if (chunk.trim() === 'WRITE_STDOUT') {
    // Write a large chunk to trigger EPIPE promptly once parent closes stdout read end.
    for (let i = 0; i < 16; i++) {
      process.stdout.write('x'.repeat(16384) + '\\n')
    }
  }
})
`,
      )

      const child = spawn(process.execPath, ['--import', 'tsx', script], {
        cwd: REPO_ROOT,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      try {
        await waitForStdoutLine(child, 'READY', 20_000)
        await new Promise<void>((resolve) => {
          child.stdout!.once('close', resolve)
          child.stdout!.destroy()
        })

        child.stdin!.write('WRITE_STDOUT\n')
        const res = await waitForExit(child, 4_000)
        assert.equal(res.code, 0, 'broken stdout pipe must trigger clean exit(0)')
        assert.equal(readFileSync(marker, 'utf8'), 'hook-ran')
      } finally {
        if (child.exitCode === null) child.kill('SIGKILL')
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('trips E11 circuit breaker after 5 consecutive uncaughtExceptions even with broken stderr', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'oc-mcp-guard-e11-'))
      const marker = join(dir, 'e11-cleaned.txt')
      const script = join(dir, 'child.ts')
      writeFileSync(
        script,
        `import { writeFileSync } from 'node:fs'
import { registerMcpStdioShutdownHook } from ${JSON.stringify(guardPath)}

registerMcpStdioShutdownHook(() => {
  writeFileSync(${JSON.stringify(marker)}, 'e11-hook-ran')
})

process.stdin.setEncoding('utf8')
process.stdout.write('READY\\n')
process.stdin.on('data', (chunk) => {
  if (chunk.trim() === 'BURST') {
    for (let i = 0; i < 5; i++) {
      setTimeout(() => {
        throw new Error('burst error #' + i)
      }, i * 10)
    }
  }
})
`,
      )

      const child = spawn(process.execPath, ['--import', 'tsx', script], {
        cwd: REPO_ROOT,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      try {
        await waitForStdoutLine(child, 'READY', 20_000)
        await new Promise<void>((resolve) => {
          child.stderr!.once('close', resolve)
          child.stderr!.destroy()
        })

        child.stdin!.write('BURST\n')
        const res = await waitForExit(child, 4_000)
        assert.equal(res.code, 1, '5 consecutive uncaughtExceptions must exit(1)')
        assert.equal(readFileSync(marker, 'utf8'), 'e11-hook-ran')
      } finally {
        if (child.exitCode === null) child.kill('SIGKILL')
        rmSync(dir, { recursive: true, force: true })
      }
    })
  })
}

describe('mcp-memory entrypoint orphan disconnect', () => {
  it('exits cleanly when parent closes stderr and stdin pipes without spinning', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-mcp-orphan-'))
    const child = spawn(process.execPath, ['--import', 'tsx', MCP_MEMORY_INDEX], {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        OPENCLAUDE_HOME: dir,
        OPENCLAUDE_AGENT_ID: 'main',
        OPENCLAUDE_DISABLE_LOCAL_CLI_TOOLS: '1',
      },
    })
    try {
      // Wait for server startup banner on stderr.
      await new Promise<void>((resolvePromise, rejectPromise) => {
        let stderrBuf = ''
        const timer = setTimeout(() => {
          rejectPromise(new Error(`mcp-memory did not emit startup banner, stderr=${stderrBuf}`))
        }, 45_000)
        child.stderr!.on('data', (chunk: Buffer) => {
          stderrBuf += chunk.toString('utf8')
          if (stderrBuf.includes('[mcp-memory] started for agent=')) {
            clearTimeout(timer)
            resolvePromise()
          }
        })
      })

      // Simulate parent crash/exit: tear down stderr, stdout, and stdin.
      child.stderr!.destroy()
      child.stdout!.destroy()
      child.stdin!.end()

      const res = await waitForExit(child, 4_000)
      assert.equal(res.code, 0, 'orphaned mcp-memory server must exit(0) promptly after disconnect')
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL')
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
