import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const BIN_DIR = join(REPO_ROOT, 'packages/commercial/agent-sandbox/platform-runtime/bin')
const CBM_SCRIPT = join(BIN_DIR, 'oc-codebase-memory-mcp.sh')
const CDT_SCRIPT = join(BIN_DIR, 'oc-chrome-devtools-mcp.sh')

function computeAgentKey(agentId: string): string {
  const prefix = agentId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 32) || 'agent'
  const hash = createHash('sha256').update(agentId, 'utf8').digest('hex').slice(0, 16)
  return `${prefix}-${hash}`
}

function makeFakeExec(dir: string, name: string, body: string): string {
  const p = join(dir, name)
  writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  chmodSync(p, 0o755)
  return p
}

function runAsync(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((done, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += String(chunk) })
    child.stderr.on('data', (chunk) => { stderr += String(chunk) })
    child.on('error', reject)
    child.on('close', (status) => done({ status, stdout, stderr }))
  })
}

function startFakeCdpServer(): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolveReady, rejectReady) => {
    const server = createServer((req, res) => {
      if (req.url === '/json/version') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ Browser: 'Chrome/158.0.0.0' }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    server.on('error', rejectReady)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      if (!addr || typeof addr === 'string') {
        rejectReady(new Error('unexpected address'))
        return
      }
      resolveReady({
        port: addr.port,
        close: () => new Promise<void>((done) => server.close(() => done())),
      })
    })
  })
}

describe('oc-codebase-memory-mcp wrapper', () => {
  test('--help prints usage and exits 0 without requiring binary', () => {
    const res = spawnSync(CBM_SCRIPT, ['--help'], { encoding: 'utf8' })
    assert.equal(res.status, 0, res.stderr)
    assert.match(res.stdout, /usage: oc-codebase-memory-mcp/)
  })

  test('--check fails loudly (exit 127) when binary is missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-cbm-miss-'))
    const sess = join(dir, 'workspace', 'sessions', 'sess-a')
    mkdirSync(sess, { recursive: true })
    try {
      const res = spawnSync(CBM_SCRIPT, ['--check'], {
        cwd: sess,
        encoding: 'utf8',
        env: {
          ...process.env,
          OPENCLAUDE_HOME: dir,
          OC_CODEBASE_MEMORY_BIN: join(dir, 'nonexistent-cbm'),
        },
      })
      assert.equal(res.status, 127)
      assert.match(res.stderr, /not installed|rebuild runtime image/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('pins CBM_CACHE_DIR=/tmp/oc-cbm-cache, passes --check, and forwards argv to binary', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-cbm-ok-'))
    const sess = join(dir, 'workspace', 'sessions', 'sess-a')
    mkdirSync(sess, { recursive: true })
    const fakeBin = makeFakeExec(
      dir,
      'fake-cbm',
      'printf "CACHE=%s|NO_UPD=%s|ARGS=%s\\n" "$CBM_CACHE_DIR" "$CBM_NO_UPDATE_CHECK" "$*"',
    )
    try {
      const checkRes = spawnSync(CBM_SCRIPT, ['--check'], {
        cwd: sess,
        encoding: 'utf8',
        env: { ...process.env, OPENCLAUDE_HOME: dir, OC_CODEBASE_MEMORY_BIN: fakeBin },
      })
      assert.equal(checkRes.status, 0, checkRes.stderr)
      const parsed = JSON.parse(checkRes.stdout.trim()) as {
        ok: boolean
        cacheDir: string
        binary: string
      }
      assert.equal(parsed.ok, true)
      assert.equal(parsed.cacheDir, '/tmp/oc-cbm-cache')
      assert.equal(parsed.binary, fakeBin)

      const runRes = spawnSync(CBM_SCRIPT, ['--stdio'], {
        cwd: sess,
        encoding: 'utf8',
        env: {
          ...process.env,
          OPENCLAUDE_HOME: dir,
          CBM_CACHE_DIR: '/should/be/overridden',
          OC_CODEBASE_MEMORY_BIN: fakeBin,
        },
      })
      assert.equal(runRes.status, 0, runRes.stderr)
      assert.equal(runRes.stdout.trim(), 'CACHE=/tmp/oc-cbm-cache|NO_UPD=1|ARGS=--stdio')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('enforces session cwd boundary and rejects sibling session or broad parent paths', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-cbm-bound-'))
    const workspace = join(dir, 'workspace')
    const sessions = join(workspace, 'sessions')
    const sessA = join(sessions, 'sess-a')
    const sessB = join(sessions, 'sess-b')
    mkdirSync(sessA, { recursive: true })
    mkdirSync(sessB, { recursive: true })
    const fakeBin = makeFakeExec(dir, 'fake-cbm', 'echo SHOULD_NOT_RUN')
    try {
      for (const broadDir of [dir, workspace, sessions]) {
        const res = spawnSync(CBM_SCRIPT, ['--check'], {
          cwd: broadDir,
          encoding: 'utf8',
          env: { ...process.env, OPENCLAUDE_HOME: dir, OC_CODEBASE_MEMORY_BIN: fakeBin },
        })
        assert.equal(res.status, 2, `expected exit 2 for broad cwd ${broadDir}`)
        assert.match(res.stderr, /broad directory/)
      }

      const siblingRes = spawnSync(CBM_SCRIPT, ['--repo', sessB], {
        cwd: sessA,
        encoding: 'utf8',
        env: { ...process.env, OPENCLAUDE_HOME: dir, OC_CODEBASE_MEMORY_BIN: fakeBin },
      })
      assert.equal(siblingRes.status, 2)
      assert.match(siblingRes.stderr, /sibling session/)

      const cacheOverrideRes = spawnSync(CBM_SCRIPT, ['--cache-dir=/tmp/other'], {
        cwd: sessA,
        encoding: 'utf8',
        env: { ...process.env, OPENCLAUDE_HOME: dir, OC_CODEBASE_MEMORY_BIN: fakeBin },
      })
      assert.equal(cacheOverrideRes.status, 2)
      assert.match(cacheOverrideRes.stderr, /cache\/db directory overrides/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('oc-chrome-devtools-mcp wrapper', () => {
  test('--help prints usage and exits 0 without OPENCLAUDE_AGENT_ID', () => {
    const env: NodeJS.ProcessEnv = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => k !== 'OPENCLAUDE_AGENT_ID' && k !== 'OC_AGENT_ID'),
    )
    const res = spawnSync(CDT_SCRIPT, ['--help'], { encoding: 'utf8', env })
    assert.equal(res.status, 0, res.stderr)
    assert.match(res.stdout, /usage: oc-chrome-devtools-mcp/)
  })

  test('rejects forbidden connection/profile overrides and missing agent identity', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-cdt-guard-'))
    try {
      const envNoId: NodeJS.ProcessEnv = {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([k]) => k !== 'OPENCLAUDE_AGENT_ID' && k !== 'OC_AGENT_ID'),
        ),
        OPENCLAUDE_HOME: dir,
      }
      const noIdRes = spawnSync(CDT_SCRIPT, [], { encoding: 'utf8', env: envNoId })
      assert.equal(noIdRes.status, 2)
      assert.match(noIdRes.stderr, /Agent identity is unavailable/)

      for (const flag of ['--wsEndpoint=ws://127.0.0.1:9222/x', '--browserUrl', '--userDataDir=/tmp/x', '--autoConnect', '-w']) {
        const res = spawnSync(CDT_SCRIPT, [flag], {
          encoding: 'utf8',
          env: { ...process.env, OPENCLAUDE_HOME: dir, OPENCLAUDE_AGENT_ID: 'qa-test' },
        })
        assert.equal(res.status, 2, `expected exit 2 for ${flag}`)
        assert.match(res.stderr, /managed by OpenClaude/)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('blocks attach during active human-takeover.json lease and attaches once expired', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-cdt-takeover-'))
    const agentId = `cdt-takeover-${process.pid}-${Date.now()}`
    const agentKey = computeAgentKey(agentId)
    const stateDir = join('/tmp/openclaude-playwright-cli', agentKey)
    const profileDir = join(dir, 'browser-profiles', agentKey)
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(profileDir, { recursive: true })

    const fakeDevtools = makeFakeExec(dir, 'fake-cdt', 'printf "ARGS=%s\\n" "$*"')
    const cdp = await startFakeCdpServer()
    try {
      writeFileSync(
        join(profileDir, 'DevToolsActivePort'),
        `${cdp.port}\n/devtools/browser/test-live-id\n`,
      )
      writeFileSync(
        join(stateDir, 'human-takeover.json'),
        JSON.stringify({ expiresAt: Date.now() + 60_000 }),
      )

      const blocked = await runAsync(CDT_SCRIPT, [], {
        env: {
          ...process.env,
          OPENCLAUDE_HOME: dir,
          OPENCLAUDE_AGENT_ID: agentId,
          OC_CHROME_DEVTOOLS_MCP_BIN: fakeDevtools,
        },
      })
      assert.equal(blocked.status, 1)
      assert.match(blocked.stderr, /human takeover/)

      // Once lease expires, wrapper attaches cleanly to DevToolsActivePort.
      writeFileSync(
        join(stateDir, 'human-takeover.json'),
        JSON.stringify({ expiresAt: Date.now() - 1_000 }),
      )
      const ok = await runAsync(CDT_SCRIPT, ['--slim'], {
        env: {
          ...process.env,
          OPENCLAUDE_HOME: dir,
          OPENCLAUDE_AGENT_ID: agentId,
          OC_CHROME_DEVTOOLS_MCP_BIN: fakeDevtools,
        },
      })
      assert.equal(ok.status, 0, ok.stderr)
      assert.equal(
        ok.stdout.trim(),
        `ARGS=--wsEndpoint ws://127.0.0.1:${cdp.port}/devtools/browser/test-live-id --slim`,
      )
    } finally {
      await cdp.close()
      rmSync(stateDir, { recursive: true, force: true })
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('bootstraps Chrome via oc-browser open about:blank when DevToolsActivePort is missing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-cdt-boot-'))
    const agentId = `cdt-boot-${process.pid}-${Date.now()}`
    const agentKey = computeAgentKey(agentId)
    const stateDir = join('/tmp/openclaude-playwright-cli', agentKey)
    const profileDir = join(dir, 'browser-profiles', agentKey)
    const markerFile = join(dir, 'browser-called.txt')
    const cdp = await startFakeCdpServer()

    const fakeBrowser = makeFakeExec(
      dir,
      'fake-oc-browser',
      [
        `printf '%s' "$*" > ${JSON.stringify(markerFile)}`,
        `mkdir -p ${JSON.stringify(profileDir)}`,
        `printf '%s\\n%s\\n' ${cdp.port} '/devtools/browser/bootstrapped-id' > ${JSON.stringify(join(profileDir, 'DevToolsActivePort'))}`,
        // Emit noisy stdout to verify wrapper silences it before MCP stdio exec.
        'echo "NOISY_STDOUT_MUST_NOT_LEAK"',
      ].join('\n'),
    )
    const fakeDevtools = makeFakeExec(dir, 'fake-cdt', 'printf "EXEC=%s\\n" "$*"')
    try {
      const res = await runAsync(CDT_SCRIPT, [], {
        env: {
          ...process.env,
          OPENCLAUDE_HOME: dir,
          OPENCLAUDE_AGENT_ID: agentId,
          OC_BROWSER_BIN: fakeBrowser,
          OC_CHROME_DEVTOOLS_MCP_BIN: fakeDevtools,
        },
      })
      assert.equal(res.status, 0, res.stderr)
      assert.equal(readFileSync(markerFile, 'utf8'), 'open about:blank')
      assert.equal(res.stdout.includes('NOISY_STDOUT_MUST_NOT_LEAK'), false)
      assert.equal(
        res.stdout.trim(),
        `EXEC=--wsEndpoint ws://127.0.0.1:${cdp.port}/devtools/browser/bootstrapped-id`,
      )
    } finally {
      await cdp.close()
      rmSync(stateDir, { recursive: true, force: true })
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
