import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { AgentDef, OpenClaudeConfig } from '@openclaude/storage'
import { SessionManager } from '../sessionManager.js'

function makeConfigStub(): OpenClaudeConfig {
  return {
    version: 1,
    gateway: { bind: '127.0.0.1', port: 0, accessToken: '' },
    auth: { mode: 'subscription', claudeCodePath: '' },
    sessions: { dbPath: '' },
    defaults: { model: 'glm-5.3-zai' },
  } as unknown as OpenClaudeConfig
}

type ResumeMapInternals = {
  resumeMapPath: string
  _resumeMap: Map<string, string>
  _resumeMapTimestamps: Map<string, number>
  _resumeMapProvider: Map<string, string>
  _resumeMapLastCost: Map<string, number>
  _resumeMapCostImprecise: Map<string, boolean>
  _resumeMapWrite: Promise<void>
  _loadResumeMap: () => void
  _saveResumeMap: () => void
  awaitResumeMapFlush: () => Promise<void>
  _resumeIdFor: (sessionKey: string, wantProvider: string, workspacePath?: string) => string | undefined
}

test('CCB resume map rebuilds obsolete history contexts while preserving current CCB and Codex resumes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-resume-context-'))
  try {
    const path = join(dir, 'resume-map.json')
    writeFileSync(path, JSON.stringify({
      'ccb-legacy-string': 'legacy-ccb-id',
      'ccb-unversioned': { id: 'unversioned-ccb-id', ts: 10 },
      'ccb-old-version': { id: 'old-ccb-id', ts: 20, historyContextVersion: 0 },
      'ccb-current': { id: 'current-ccb-id', ts: 30, historyContextVersion: 1, costImprecise: true },
      'codex-unversioned': { id: 'codex-thread-id', ts: 40, provider: 'codex' },
    }))

    const manager = new SessionManager(makeConfigStub())
    const internals = manager as unknown as ResumeMapInternals
    internals.resumeMapPath = path
    internals._resumeMap.clear()
    internals._resumeMapTimestamps.clear()
    internals._resumeMapProvider.clear()
    internals._resumeMapLastCost.clear()
    internals._resumeMapCostImprecise.clear()
    internals._loadResumeMap()

    assert.equal(internals._resumeMap.has('ccb-legacy-string'), false)
    assert.equal(internals._resumeMap.has('ccb-unversioned'), false)
    assert.equal(internals._resumeMap.has('ccb-old-version'), false)
    assert.equal(internals._resumeMap.get('ccb-current'), 'current-ccb-id')
    assert.equal(internals._resumeMapProvider.get('ccb-current'), 'ccb')
    assert.equal(internals._resumeMapCostImprecise.get('ccb-current'), true)
    assert.equal(internals._resumeMap.get('codex-unversioned'), 'codex-thread-id')
    assert.equal(internals._resumeMapProvider.get('codex-unversioned'), 'codex')

    internals._saveResumeMap()
    await internals.awaitResumeMapFlush()
    const saved = JSON.parse(readFileSync(path, 'utf8')) as Record<string, Record<string, unknown>>
    assert.equal(saved['ccb-current']?.historyContextVersion, 1)
    assert.equal(saved['ccb-current']?.provider, undefined)
    assert.equal(saved['ccb-current']?.costImprecise, true)
    assert.equal(saved['codex-unversioned']?.historyContextVersion, undefined)
    assert.equal(saved['codex-unversioned']?.provider, 'codex')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('retired Cursor resume entries always return undefined without touching disk', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-retired-cursor-resume-'))
  try {
    const manager = new SessionManager(makeConfigStub())
    const internals = manager as unknown as ResumeMapInternals
    internals.resumeMapPath = join(dir, 'resume-map.json')
    internals._resumeMap.set('sand-session', 'sand-ccb:463989eb-daba-4a13-a32d-4ef00261ea08')
    internals._resumeMapProvider.set('sand-session', 'cursor')
    assert.equal(internals._resumeIdFor('sand-session', 'cursor', join(dir, 'ws')), undefined)
    await internals.awaitResumeMapFlush()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const FAST_GROK_ID = '11111111-1111-4111-8111-111111111111'

test('implicit ccb resume id is recovered when the Grok Fast transcript is on disk', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-grok-fast-retag-'))
  const previousHome = process.env.OPENCLAUDE_HOME
  try {
    const home = join(dir, 'oc-home')
    const fastDir = join(home, 'grok-build', 'fast', 'sessions', '%2Fws', FAST_GROK_ID)
    mkdirSync(fastDir, { recursive: true })
    writeFileSync(join(fastDir, 'chat_history.jsonl'), '{}\n')
    mkdirSync(join(home, 'grok-build', 'sessions'), { recursive: true })
    process.env.OPENCLAUDE_HOME = home

    const manager = new SessionManager(makeConfigStub())
    const internals = manager as unknown as ResumeMapInternals
    internals.resumeMapPath = join(dir, 'resume-map.json')
    internals._resumeMap.set('fast-session', FAST_GROK_ID)
    internals._resumeMapProvider.set('fast-session', 'ccb')
    internals._resumeMapTimestamps.set('fast-session', 1)

    assert.equal(internals._resumeIdFor('fast-session', 'grok'), FAST_GROK_ID)
    assert.equal(internals._resumeMapProvider.get('fast-session'), 'grok')
    await internals.awaitResumeMapFlush()
    const saved = JSON.parse(readFileSync(internals.resumeMapPath, 'utf8')) as Record<string, { provider?: string; historyContextVersion?: number }>
    assert.equal(saved['fast-session']?.provider, 'grok')
    assert.equal(saved['fast-session']?.historyContextVersion, undefined)
  } finally {
    if (previousHome === undefined) delete process.env.OPENCLAUDE_HOME
    else process.env.OPENCLAUDE_HOME = previousHome
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a missing Grok transcript drops the head instead of resuming and rewriting it as ccb', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-grok-fast-miss-'))
  const previousHome = process.env.OPENCLAUDE_HOME
  try {
    const home = join(dir, 'oc-home')
    mkdirSync(join(home, 'grok-build', 'sessions'), { recursive: true })
    mkdirSync(join(home, 'grok-build', 'fast', 'sessions'), { recursive: true })
    process.env.OPENCLAUDE_HOME = home
    let cleared = 0
    const manager = new SessionManager(makeConfigStub())
    const internals = manager as unknown as ResumeMapInternals & {
      sessions: Map<string, {
        providerTag: string
        ccbSessionId: string | null
        runner: { clearSessionId: () => void }
        _historicalContextInjected: boolean
        _forceHistoricalContextOnFirstTurn?: boolean
        _contextRebuildNotice?: string
        _lastCcbCumulativeCost: number
        costImprecise?: boolean
      }>
    }
    internals.resumeMapPath = join(dir, 'resume-map.json')
    internals._resumeMap.set('fast-session', FAST_GROK_ID)
    internals._resumeMapProvider.set('fast-session', 'grok')
    internals.sessions.set('fast-session', {
      providerTag: 'grok',
      ccbSessionId: FAST_GROK_ID,
      runner: { clearSessionId: () => { cleared += 1 } },
      _historicalContextInjected: true,
      _lastCcbCumulativeCost: 0,
    })

    assert.equal(internals._resumeIdFor('fast-session', 'grok'), undefined)
    assert.equal(cleared, 1)
    assert.equal(internals.sessions.get('fast-session')?.ccbSessionId, null)
    assert.equal(internals.sessions.get('fast-session')?._forceHistoricalContextOnFirstTurn, true)
    assert.equal(internals.sessions.get('fast-session')?._contextRebuildNotice, 'native-resume-loss')
    assert.equal(internals._resumeMap.has('fast-session'), false)
    await internals.awaitResumeMapFlush()
    const saved = JSON.parse(readFileSync(internals.resumeMapPath, 'utf8')) as Record<string, unknown>
    assert.equal(saved['fast-session'], undefined)
  } finally {
    if (previousHome === undefined) delete process.env.OPENCLAUDE_HOME
    else process.env.OPENCLAUDE_HOME = previousHome
    rmSync(dir, { recursive: true, force: true })
  }
})

test('live Grok overlay keeps provider when the resume-map provider slot is empty', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-grok-overlay-provider-'))
  try {
    const manager = new SessionManager(makeConfigStub())
    const internals = manager as unknown as ResumeMapInternals & {
      sessions: Map<string, {
        providerTag: string
        ccbSessionId: string | null
        _lastCcbCumulativeCost: number
      }>
    }
    internals.resumeMapPath = join(dir, 'resume-map.json')
    internals.sessions.set('fast-session', {
      providerTag: 'grok',
      ccbSessionId: FAST_GROK_ID,
      _lastCcbCumulativeCost: 0,
    })
    internals._saveResumeMap()
    await internals.awaitResumeMapFlush()
    const saved = JSON.parse(readFileSync(internals.resumeMapPath, 'utf8')) as Record<string, { provider?: string; historyContextVersion?: number }>
    assert.equal(saved['fast-session']?.provider, 'grok')
    assert.equal(saved['fast-session']?.historyContextVersion, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a remote Codex lane keeps its native thread id after a config restart; a local Codex id without rollout is still dropped', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-codex-remote-resume-'))
  const previousHome = process.env.OPENCLAUDE_HOME
  const previousCodexHome = process.env.CODEX_HOME
  try {
    process.env.OPENCLAUDE_HOME = join(dir, 'oc-home')
    process.env.CODEX_HOME = join(dir, 'codex-home')
    // A container that also runs local Codex has a rollout tree, so a missing rollout is positive absence.
    mkdirSync(join(dir, 'codex-home', 'sessions', '2026', '11', '09'), { recursive: true })
    const manager = new SessionManager(makeConfigStub())
    const internals = manager as unknown as ResumeMapInternals & {
      sessions: Map<string, { providerTag: string; ccbSessionId: string | null; _lastCcbCumulativeCost: number
        runner: { executionBackend?: { kind: string }; clearSessionId: () => void } }>
    }
    internals.resumeMapPath = join(dir, 'resume-map.json')
    const thread = '01a1bf9f-835d-70a0-955e-8f213fb695ae'
    for (const [key, backend] of [['remote', { kind: 'codex-app-server-v1' }], ['local', undefined]] as const) {
      internals._resumeMap.set(key, thread)
      internals._resumeMapProvider.set(key, 'codex')
      internals.sessions.set(key, { providerTag: 'codex', ccbSessionId: null, _lastCcbCumulativeCost: 0,
        runner: { executionBackend: backend, clearSessionId: () => {} } })
    }
    assert.equal(internals._resumeIdFor('remote', 'codex', join(dir, 'ws')), thread,
      'the next turn resumes the node thread instead of a full rebuild the relay refuses')
    assert.equal(internals._resumeMap.get('remote'), thread)
    assert.equal(internals._resumeIdFor('local', 'codex', join(dir, 'ws')), undefined)
    assert.equal(internals._resumeMap.has('local'), false)
    await internals.awaitResumeMapFlush()
  } finally {
    if (previousHome === undefined) delete process.env.OPENCLAUDE_HOME
    else process.env.OPENCLAUDE_HOME = previousHome
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previousCodexHome
    rmSync(dir, { recursive: true, force: true })
  }
})
