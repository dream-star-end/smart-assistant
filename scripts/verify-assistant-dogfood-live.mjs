#!/usr/bin/env node
/**
 * Self-cleaning live verification script for Personal Assistant Mode (OCV5-1323 Phase 4A-4).
 *
 * Pure Node ESM (zero external dependencies).
 *
 * Usage:
 *   node scripts/verify-assistant-dogfood-live.mjs [--base http://127.0.0.1:18790]
 *
 * Security:
 *   Reads credentials from ops-admin-test-account.txt and NEVER prints password or token.
 */
import { readFile } from 'node:fs/promises'
import { accessSync, constants as fsConstants } from 'node:fs'

const DEFAULT_BASE = 'http://127.0.0.1:18790'
const DEFAULT_CREDENTIAL_CANDIDATES = [
  '/var/lib/docker/volumes/oc-v5-data-u3/_data/secrets/ops-admin-test-account.txt',
  '/home/agent/.openclaude/secrets/ops-admin-test-account.txt',
]
const DEFAULT_WORKSPACE_ROOT = '/home/agent/.openclaude/workspace'
const DEFAULT_TIMEOUT_MS = 15_000

function parseArgs(argv) {
  let base = process.env.V5_BASE?.trim() || DEFAULT_BASE
  let credentialsPath = process.env.ASSISTANT_VERIFY_CREDENTIALS_FILE?.trim() || ''
  let workspaceRoot = process.env.ASSISTANT_VERIFY_WORKSPACE_ROOT?.trim() || DEFAULT_WORKSPACE_ROOT
  let timeoutMs = DEFAULT_TIMEOUT_MS

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--base' && argv[i + 1]) {
      base = argv[++i].trim()
    } else if (arg.startsWith('--base=')) {
      base = arg.slice('--base='.length).trim()
    } else if (arg === '--credentials' && argv[i + 1]) {
      credentialsPath = argv[++i].trim()
    } else if (arg.startsWith('--credentials=')) {
      credentialsPath = arg.slice('--credentials='.length).trim()
    } else if (arg === '--workspace-root' && argv[i + 1]) {
      workspaceRoot = argv[++i].trim()
    } else if (arg.startsWith('--workspace-root=')) {
      workspaceRoot = arg.slice('--workspace-root='.length).trim()
    } else if (arg === '--timeout-ms' && argv[i + 1]) {
      timeoutMs = Number(argv[++i])
    } else if (arg.startsWith('--timeout-ms=')) {
      timeoutMs = Number(arg.slice('--timeout-ms='.length))
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          'Usage: node scripts/verify-assistant-dogfood-live.mjs [options]',
          '  --base <url>             Gateway/master base URL (default: http://127.0.0.1:18790)',
          '  --credentials <path>     Path to ops-admin-test-account.txt',
          '  --workspace-root <path>  Container workspace root (default: /home/agent/.openclaude/workspace)',
          '  --timeout-ms <ms>        Per-request timeout in ms (default: 15000)',
        ].join('\n'),
      )
      process.exit(0)
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }

  return {
    base: base.replace(/\/+$/, ''),
    credentialsPath,
    workspaceRoot: workspaceRoot.replace(/\/+$/, ''),
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS,
  }
}

function resolveCredentialsPath(explicitPath) {
  if (explicitPath) return explicitPath
  for (const candidate of DEFAULT_CREDENTIAL_CANDIDATES) {
    try {
      accessSync(candidate, fsConstants.R_OK)
      return candidate
    } catch {
      // try next candidate
    }
  }
  return DEFAULT_CREDENTIAL_CANDIDATES[0]
}

async function loadTestAccountCredentials(filePath) {
  const raw = await readFile(filePath, 'utf8')
  let email = ''
  let password = ''
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const sepIndex = trimmed.search(/[=:]/)
    if (sepIndex <= 0) continue
    const key = trimmed.slice(0, sepIndex).trim().toLowerCase()
    const value = trimmed.slice(sepIndex + 1).trim()
    if (key === 'email' && value) email = value
    if (key === 'password' && value) password = value
  }
  if (!email || !password) {
    throw new Error(`Missing email or password in credentials file: ${filePath}`)
  }
  return { email, password }
}

function assertCondition(condition, message) {
  if (!condition) throw new Error(message)
}

async function requestJson(base, path, options = {}) {
  const { method = 'GET', token, body, timeoutMs = DEFAULT_TIMEOUT_MS } = options
  const headers = {}
  if (token) headers.Authorization = `Bearer ${token}`
  if (body !== undefined) headers['Content-Type'] = 'application/json'

  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await response.text()
  let json = null
  if (text) {
    try {
      json = JSON.parse(text)
    } catch {
      json = null
    }
  }
  return { status: response.status, json, rawLength: text.length }
}

async function runStep(name, fn) {
  const started = Date.now()
  try {
    const detail = await fn()
    const elapsedMs = Date.now() - started
    const suffix = detail ? ` (${detail})` : ''
    console.log(`[PASS] ${name}${suffix} [${elapsedMs}ms]`)
    return { name, ok: true, elapsedMs }
  } catch (err) {
    const elapsedMs = Date.now() - started
    const message = err instanceof Error ? err.message : String(err)
    console.error(`[FAIL] ${name}: ${message} [${elapsedMs}ms]`)
    throw err
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const credPath = resolveCredentialsPath(opts.credentialsPath)

  console.log(`verify-assistant-dogfood-live: base=${opts.base}`)

  await runStep('GET /healthz', async () => {
    const res = await requestJson(opts.base, '/healthz', { timeoutMs: opts.timeoutMs })
    assertCondition(res.status === 200, `expected HTTP 200, got ${res.status}`)
    return 'status=200'
  })

  let token = ''
  await runStep('POST /api/auth/login', async () => {
    const { email, password } = await loadTestAccountCredentials(credPath)
    const res = await requestJson(opts.base, '/api/auth/login', {
      method: 'POST',
      body: { email, password, turnstile_token: 'dev-local' },
      timeoutMs: opts.timeoutMs,
    })
    assertCondition(res.status === 200, `login failed with HTTP ${res.status}`)
    const extracted = res.json?.access_token ?? res.json?.accessToken ?? res.json?.token
    assertCondition(
      typeof extracted === 'string' && extracted.length > 0,
      'login response missing access token',
    )
    token = extracted
    return `account=${email}`
  })

  await runStep('GET /api/assistant/primary-session', async () => {
    const res = await requestJson(opts.base, '/api/assistant/primary-session', {
      token,
      timeoutMs: opts.timeoutMs,
    })
    assertCondition(res.status === 200, `expected HTTP 200, got ${res.status}`)
    assertCondition(res.json?.ok === true, 'expected ok=true')
    assertCondition(
      typeof res.json?.sessionId === 'string' && res.json.sessionId.startsWith('web-assistant-'),
      `unexpected primary sessionId: ${String(res.json?.sessionId)}`,
    )
    return `sessionId=${res.json.sessionId}`
  })

  await runStep('GET /api/assistant/inflight', async () => {
    const res = await requestJson(opts.base, '/api/assistant/inflight', {
      token,
      timeoutMs: opts.timeoutMs,
    })
    assertCondition(res.status === 200, `expected HTTP 200, got ${res.status}`)
    assertCondition(res.json?.ok === true, 'expected ok=true')
    assertCondition(
      res.json?.health === 'ok',
      `expected health=ok, got ${String(res.json?.health)}`,
    )
    assertCondition(Array.isArray(res.json?.items), 'expected items array')
    return `health=${res.json.health}, items=${res.json.items.length}`
  })

  await runStep('GET /api/assistant/metrics?windowHours=168', async () => {
    const res = await requestJson(opts.base, '/api/assistant/metrics?windowHours=168', {
      token,
      timeoutMs: opts.timeoutMs,
    })
    assertCondition(res.status === 200, `expected HTTP 200, got ${res.status}`)
    assertCondition(res.json?.ok === true, 'expected ok=true')
    assertCondition(res.json?.windowHours === 168, `expected windowHours=168, got ${res.json?.windowHours}`)
    const learning = res.json?.learning
    assertCondition(learning && typeof learning === 'object', 'missing learning summary')
    assertCondition(typeof learning.enabled === 'boolean', 'learning.enabled must be boolean')
    const routing = res.json?.routing
    assertCondition(routing && typeof routing === 'object', 'missing routing metrics')
    for (const numField of [
      'totalRoutes',
      'tier1Count',
      'tier2Count',
      'fallbackCount',
      'escalatedCount',
      'riskAlertCount',
      'budgetAlertCount',
    ]) {
      assertCondition(
        typeof routing[numField] === 'number',
        `routing.${numField} must be number`,
      )
    }
    assertCondition(
      routing.avgLatencyMs === null || typeof routing.avgLatencyMs === 'number',
      'routing.avgLatencyMs must be number or null',
    )
    assertCondition(
      routing.p95LatencyMs === null || typeof routing.p95LatencyMs === 'number',
      'routing.p95LatencyMs must be number or null',
    )
    assertCondition(
      routing.bySource && typeof routing.bySource === 'object' && !Array.isArray(routing.bySource),
      'routing.bySource must be object',
    )
    return `totalRoutes=${routing.totalRoutes}, p95=${routing.p95LatencyMs ?? 'null'}`
  })

  await runStep('GET /api/assistant/artifacts', async () => {
    const res = await requestJson(opts.base, '/api/assistant/artifacts', {
      token,
      timeoutMs: opts.timeoutMs,
    })
    assertCondition(res.status === 200, `expected HTTP 200, got ${res.status}`)
    assertCondition(res.json?.ok === true, 'expected ok=true')
    assertCondition(Array.isArray(res.json?.items), 'expected items array')
    return `items=${res.json.items.length}`
  })

  await runStep('GET/PUT/restore /api/assistant/preferences', async () => {
    const initial = await requestJson(opts.base, '/api/assistant/preferences', {
      token,
      timeoutMs: opts.timeoutMs,
    })
    assertCondition(initial.status === 200 && initial.json?.ok === true, `initial GET failed: ${initial.status}`)
    const originalFlag = Boolean(initial.json?.preferences?.desktopNotificationsEnabled)
    const toggledFlag = !originalFlag

    let mutated = false
    try {
      const updated = await requestJson(opts.base, '/api/assistant/preferences', {
        method: 'PUT',
        token,
        body: { desktopNotificationsEnabled: toggledFlag },
        timeoutMs: opts.timeoutMs,
      })
      assertCondition(updated.status === 200 && updated.json?.ok === true, `PUT toggle failed: ${updated.status}`)
      assertCondition(
        updated.json?.preferences?.desktopNotificationsEnabled === toggledFlag,
        'PUT response did not reflect toggled desktopNotificationsEnabled',
      )
      mutated = true

      const reread = await requestJson(opts.base, '/api/assistant/preferences', {
        token,
        timeoutMs: opts.timeoutMs,
      })
      assertCondition(reread.status === 200 && reread.json?.ok === true, `reread GET failed: ${reread.status}`)
      assertCondition(
        reread.json?.preferences?.desktopNotificationsEnabled === toggledFlag,
        'reread GET did not persist toggled desktopNotificationsEnabled',
      )
    } finally {
      if (mutated) {
        const restored = await requestJson(opts.base, '/api/assistant/preferences', {
          method: 'PUT',
          token,
          body: { desktopNotificationsEnabled: originalFlag },
          timeoutMs: opts.timeoutMs,
        })
        assertCondition(
          restored.status === 200 &&
            restored.json?.ok === true &&
            restored.json?.preferences?.desktopNotificationsEnabled === originalFlag,
          `failed to restore desktopNotificationsEnabled to ${originalFlag} (HTTP ${restored.status})`,
        )
      }
    }
    return `desktopNotificationsEnabled ${originalFlag} -> ${toggledFlag} -> ${originalFlag}`
  })

  const illegalPaths = [
    { label: '.env', target: `${opts.workspaceRoot}/.env` },
    { label: '.git/config', target: `${opts.workspaceRoot}/.git/config` },
    {
      label: 'sessions/web-foreign-999/x.md',
      target: `${opts.workspaceRoot}/sessions/web-foreign-999/x.md`,
    },
    {
      label: 'credentials/oauth.json',
      target: `${opts.workspaceRoot}/credentials/oauth.json`,
    },
    { label: '/etc/passwd', target: '/etc/passwd' },
  ]

  await runStep('Artifact sandbox rejects all 5 illegal paths with 403 ARTIFACT_ACCESS_DENIED', async () => {
    for (const entry of illegalPaths) {
      const qs = encodeURIComponent(entry.target)
      const res = await requestJson(opts.base, `/api/assistant/artifacts/preview?path=${qs}`, {
        token,
        timeoutMs: opts.timeoutMs,
      })
      const code = res.json?.code ?? res.json?.error
      assertCondition(
        res.status === 403 && code === 'ARTIFACT_ACCESS_DENIED',
        `illegal path "${entry.label}" expected 403 ARTIFACT_ACCESS_DENIED, got HTTP ${res.status} code=${String(code)}`,
      )
    }
    return `blocked=${illegalPaths.length}/${illegalPaths.length}`
  })

  console.log('verify-assistant-dogfood-live: ALL CHECKS PASSED')
}

main().catch(err => {
  console.error(`verify-assistant-dogfood-live: FAILED (${err instanceof Error ? err.message : String(err)})`)
  process.exit(1)
})
