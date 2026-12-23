import * as assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import {
  LIVE_BROWSER_MAX_IMAGE_BYTES,
  LIVE_BROWSER_MAX_QUEUE_DEPTH,
  LiveBrowserController,
  LiveBrowserError,
  acquireHumanTakeoverLease,
  buildPlaywrightRunCodeScript,
  handleLiveBrowserActionHttp,
  handleLiveBrowserLiveHttp,
  isExternalBrowserCliActive,
  isPersonalStudioBrowser,
  ocBrowserAgentKey,
  parsePlaywrightRunCodeResult,
  parsePlaywrightTabList,
  readActiveHumanTakeoverLease,
  readPngDimensions,
  resolvePlaywrightDaemonEndpoint,
  sendPlaywrightDaemonRpc,
  validateLiveBrowserAction,
  validateLiveBrowserUrl,
} from '../liveBrowserController.js'

it('reserves only the personal owner’s isolated studio browser, never a general agent', () => {
  const owner = { OC_SELFHOST_ENGINE_LOCAL_TURNS: '1', OC_USER_ID: '3' }
  assert.equal(isPersonalStudioBrowser('studio-flow', owner), true)
  assert.equal(isPersonalStudioBrowser('flow-pool-1', owner), true)
  assert.equal(isPersonalStudioBrowser('flow-pool-4', { ...owner, OC_USER_ID: '2506' }), false)
  assert.equal(isPersonalStudioBrowser('flow-pool-5', owner), false)
  for (const n of [1, 2, 3, 4]) assert.equal(isPersonalStudioBrowser('flow-music-' + n, owner), true)
  for (const id of ['flow-music', 'flow-music-0', 'flow-music-01', 'flow-music-5', 'flow-music-1-extra']) {
    assert.equal(isPersonalStudioBrowser(id, owner), false)
  }
  assert.equal(isPersonalStudioBrowser('studio-flow', { OC_USER_ID: '3' }), false)
  assert.equal(isPersonalStudioBrowser('studio-flow', { ...owner, OC_USER_ID: '2506' }), false)
  for (const name of ['main', 'studio-flow-2', 'studio-flow/..', '']) {
    assert.equal(isPersonalStudioBrowser(name, owner), false)
  }

  // Dedicated commercial Flow pool container unlocks only flow-pool-1..4 and flow-music-1..4
  const poolEnv = { OC_FLOW_POOL_BROWSER_ENABLED: '1', OC_USER_ID: '900001' }
  for (const n of [1, 2, 3, 4]) {
    assert.equal(isPersonalStudioBrowser(`flow-pool-${n}`, poolEnv), true)
    assert.equal(isPersonalStudioBrowser(`flow-music-${n}`, poolEnv), true)
  }
  assert.equal(isPersonalStudioBrowser('studio-flow', poolEnv), false)
  assert.equal(isPersonalStudioBrowser('flow-pool-5', poolEnv), false)
  assert.equal(isPersonalStudioBrowser('flow-music-0', poolEnv), false)
  assert.equal(isPersonalStudioBrowser('main', poolEnv), false)
  assert.equal(isPersonalStudioBrowser('flow-pool-1', { OC_USER_ID: '900001' }), false)
})

async function acquireTestTakeover(ctrl: LiveBrowserController, agentId = 'main'): Promise<string> {
  const res = await ctrl.performAction(agentId, { action: 'takeover', active: true })
  assert.equal(typeof res.takeoverToken, 'string')
  return res.takeoverToken!
}

function mockRunCodeOutput(payload: Record<string, unknown>): string {
  return `### Result\n${JSON.stringify(payload)}\n### Ran Playwright code\n\`\`\`js\nawait page.screenshot()\n\`\`\`\n`
}

function makeFakeRes() {
  const headers = new Map<string, string>()
  let statusCode = 0
  let body: unknown = null
  const res = {
    setHeader(name: string, val: string) {
      headers.set(name.toLowerCase(), val)
    },
  } as unknown as ServerResponse
  return {
    res,
    headers,
    get statusCode() {
      return statusCode
    },
    get body() {
      return body
    },
    sendJson(_r: ServerResponse, code: number, payload: unknown) {
      statusCode = code
      body = payload
    },
    sendError(_r: ServerResponse, code: number, message: string) {
      statusCode = code
      body = { error: message }
    },
  }
}

describe('liveBrowserController', () => {
  it('computes deterministic ocBrowserAgentKey matching oc-browser wrapper convention', () => {
    const keyMain = ocBrowserAgentKey('main')
    assert.match(keyMain, /^main-[0-9a-f]{16}$/)
    assert.equal(keyMain, ocBrowserAgentKey('main'))
    assert.notEqual(ocBrowserAgentKey('main'), ocBrowserAgentKey('coder'))
  })

  it('strictly allows only public http: and https: URLs and blocks private/loopback SSRF targets', () => {
    assert.equal(validateLiveBrowserUrl('https://arxiv.org/abs/2501.00001'), 'https://arxiv.org/abs/2501.00001')
    assert.equal(validateLiveBrowserUrl('http://example.com:8080/demo.html'), 'http://example.com:8080/demo.html')
    // OCV5-857 / OCV5-343: cloud live browser blocks loopback/private/link-local SSRF targets;
    // local container dev servers must use the dedicated containerPreview pipeline instead.
    for (const ssrf of [
      'http://127.0.0.1:8765/demo.html',
      'http://localhost:3000/',
      'http://[::1]:8080/',
      'http://0.0.0.0:80/',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/',
      'http://172.16.0.5/',
      'http://192.168.1.10/',
      'http://[fc00::1]/',
      'http://[fe80::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://user:pass@example.com/',
    ]) {
      assert.throws(
        () => validateLiveBrowserUrl(ssrf),
        (err: unknown) => err instanceof LiveBrowserError && err.code === 'UNSAFE_URL',
      )
    }
    for (const bad of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,<h1>hi</h1>',
      'chrome://settings',
      'ftp://example.com/a',
      '',
      'not a url',
    ]) {
      assert.throws(() => validateLiveBrowserUrl(bad), LiveBrowserError)
    }
  })

  it('validates takeover action payloads and rejects unsafe keys or invalid coordinates', () => {
    assert.deepEqual(validateLiveBrowserAction({ action: 'click', x: 0.5, y: 0.25, normalized: true }), {
      action: 'click',
      x: 0.5,
      y: 0.25,
      normalized: true,
      button: 'left',
    })
    assert.deepEqual(validateLiveBrowserAction({ action: 'type', text: 'hello', submit: true }), {
      action: 'type',
      text: 'hello',
      submit: true,
    })
    assert.deepEqual(validateLiveBrowserAction({ action: 'press', key: 'Control+a' }), {
      action: 'press',
      key: 'Control+a',
    })
    assert.throws(() => validateLiveBrowserAction({ action: 'eval', code: '1+1' }), LiveBrowserError)
    assert.throws(() => validateLiveBrowserAction({ action: 'click', x: 2, y: 0.5, normalized: true }), LiveBrowserError)
    assert.throws(() => validateLiveBrowserAction({ action: 'press', key: 'Enter; rm -rf /' }), LiveBrowserError)
    assert.throws(() => validateLiveBrowserAction({ action: 'type', text: '' }), LiveBrowserError)
    assert.throws(() => validateLiveBrowserAction({ action: 'goto', url: 'file:///etc/hosts' }), LiveBrowserError)
  })

  it('parses Playwright run-code JSON result blocks', () => {
    const out = mockRunCodeOutput({ url: 'https://arxiv.org/', title: 'arXiv', viewport: { width: 1280, height: 720 }, tabs: [] })
    const parsed = parsePlaywrightRunCodeResult(out)
    assert.equal(parsed?.url, 'https://arxiv.org/')
    assert.equal(parsed?.title, 'arXiv')
    assert.equal(parsePlaywrightRunCodeResult('no result block here'), null)
  })

  it('builds self-contained run-code script with JSON payload embedded safely', () => {
    const script = buildPlaywrightRunCodeScript({
      mode: 'action',
      includeFrame: true,
      quality: 70,
      maxBytes: 900_000,
      op: { action: 'type', text: "it's </script> \"quoted\"", submit: false },
    })
    assert.ok(script.startsWith('async (page) => {'))
    assert.ok(script.includes('insertText'))
  })

  it('returns inactive in O(1) without launching oc-browser when activity marker is absent', async () => {
    let calls = 0
    const ctrl = new LiveBrowserController({
      ocBrowserBin: '/usr/local/bin/oc-browser',
      existsSync: (p) => p === '/usr/local/bin/oc-browser',
      execFn: async () => {
        calls += 1
        return { stdout: '', stderr: '' }
      },
    })
    const state = await ctrl.getLiveState('main')
    assert.deepEqual(state, { available: true, active: false })
    assert.equal(calls, 0)
  })

  it('returns unavailable when oc-browser binary is missing', async () => {
    const ctrl = new LiveBrowserController({
      ocBrowserBin: '/nonexistent/oc-browser',
      existsSync: () => false,
    })
    assert.deepEqual(await ctrl.getLiveState('main'), { available: false, active: false, reason: 'unavailable' })
    await assert.rejects(() => ctrl.performAction('main', { action: 'open' }), (err: unknown) => {
      assert.ok(err instanceof LiveBrowserError)
      assert.equal(err.status, 503)
      return true
    })
  })

  it('coalesces concurrent GET frame reads and invalidates coalesced read when an action arrives', async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), 'oc-lb-coalesce-'))
    try {
      let execCount = 0
      let releaseFirst!: () => void
      const firstGate = new Promise<void>((r) => {
        releaseFirst = r
      })
      const ctrl = new LiveBrowserController({
        ocBrowserBin: '/usr/local/bin/oc-browser',
        stateRoot,
        existsSync: () => true,
        dnsLookup: (async () => [{ address: '93.184.216.34', family: 4 }]) as any,
        execFn: async (_bin, args) => {
          const myCall = ++execCount
          if (myCall === 2) await firstGate
          const title = args[1]?.includes('"click"') ? 'After Click' : `Frame ${myCall}`
          return {
            stdout: mockRunCodeOutput({
              url: 'https://example.com',
              title,
              viewport: { width: 1280, height: 720 },
              tabs: [{ index: 0, title, url: 'https://example.com', active: true }],
              imageBase64: 'AAAA',
              capturedAt: 1000 + myCall,
            }),
            stderr: '',
          }
        },
      })

      const tok = await acquireTestTakeover(ctrl)
      const p1 = ctrl.getLiveState('main')
      const p2 = ctrl.getLiveState('main')
      // Coalesced while first read is in-flight
      const actionP = ctrl.performAction('main', { action: 'click', x: 0.5, y: 0.5, normalized: true, takeoverToken: tok })
      // Poll arriving AFTER action must NOT reuse p1
      const p3 = ctrl.getLiveState('main')

      releaseFirst()
      const [r1, r2, rAct, r3] = await Promise.all([p1, p2, actionP, p3])
      assert.equal(r1.title, 'Frame 2')
      assert.equal(r2.title, 'Frame 2')
      assert.equal(rAct.title, 'After Click')
      assert.equal(r3.title, 'Frame 4')
      assert.equal(execCount, 4)
    } finally {
      rmSync(stateRoot, { recursive: true, force: true })
    }
  })

  it('rejects excess queued actions with 429 BROWSER_BUSY', async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), 'oc-lb-busy-'))
    try {
      let release!: () => void
      const gate = new Promise<void>((r) => {
        release = r
      })
      const ctrl = new LiveBrowserController({
        ocBrowserBin: '/usr/local/bin/oc-browser',
        stateRoot,
        existsSync: () => true,
        execFn: async (_bin, args) => {
          if (args[1]?.includes('"reload"')) await gate
          return { stdout: mockRunCodeOutput({ url: 'https://example.com', title: 'ok', viewport: { width: 1280, height: 720 }, tabs: [] }), stderr: '' }
        },
      })

      const tok = await acquireTestTakeover(ctrl)
      const queued: Promise<unknown>[] = []
      for (let i = 0; i < LIVE_BROWSER_MAX_QUEUE_DEPTH; i++) {
        queued.push(ctrl.performAction('main', { action: 'reload', takeoverToken: tok }))
      }
      await assert.rejects(() => ctrl.performAction('main', { action: 'reload', takeoverToken: tok }), (err: unknown) => {
        assert.ok(err instanceof LiveBrowserError)
        assert.equal(err.status, 429)
        assert.equal(err.code, 'BROWSER_BUSY')
        return true
      })
      release()
      await Promise.all(queued)
    } finally {
      rmSync(stateRoot, { recursive: true, force: true })
    }
  })

  it('supports cold-start open/goto, idempotent close, and rejects inactive non-nav actions with 409', async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), 'oc-lb-cold-'))
    try {
      let active = false
      const cmds: Array<readonly string[]> = []
      const ctrl = new LiveBrowserController({
        ocBrowserBin: '/usr/local/bin/oc-browser',
        stateRoot,
        existsSync: (p) => p === '/usr/local/bin/oc-browser' || (active && p.endsWith('/activity')),
        execFn: async (_bin, args) => {
          cmds.push(args)
          if (args[0] === 'open') {
            active = true
            return { stdout: '', stderr: '' }
          }
          if (args[0] === 'close') {
            active = false
            return { stdout: '', stderr: '' }
          }
          return {
            stdout: mockRunCodeOutput({
              url: 'https://arxiv.org/',
              title: 'arXiv',
              viewport: { width: 1280, height: 720 },
              tabs: [{ index: 0, title: 'arXiv', url: 'https://arxiv.org/', active: true }],
              imageBase64: 'BBBB',
            }),
            stderr: '',
          }
        },
      })

      await assert.rejects(() => ctrl.performAction('main', { action: 'click', x: 0.2, y: 0.2, normalized: true }), (err: unknown) => {
        assert.ok(err instanceof LiveBrowserError)
        assert.equal(err.status, 409)
        return true
      })

      const opened = await ctrl.performAction('main', { action: 'goto', url: 'https://arxiv.org/' })
      assert.equal(opened.active, true)
      assert.equal(opened.title, 'arXiv')
      assert.equal(cmds[0][0], 'open')

      const tok = await acquireTestTakeover(ctrl)
      const closed = await ctrl.performAction('main', { action: 'close', takeoverToken: tok })
      assert.equal(closed.active, false)
      const closedAgain = await ctrl.performAction('main', { action: 'close' })
      assert.equal(closedAgain.active, false)
    } finally {
      rmSync(stateRoot, { recursive: true, force: true })
    }
  })

  it('lets only the selfhost owner read and open music slots without touching the video profile', async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), 'oc-lb-music-'))
    const url = 'https://www.flowmusic.app/'
    const calls: string[] = []
    try {
      const ctrl = new LiveBrowserController({
        stateRoot,
        existsSync: (p) => p === '/usr/local/bin/oc-browser' || (calls.length > 0 && p.endsWith('/activity')),
        ocBrowserBin: '/usr/local/bin/oc-browser',
        execFn: async (_bin, args, opts) => {
          calls.push(String(opts?.env?.OPENCLAUDE_AGENT_ID))
          return { stdout: args[0] === 'open' ? '' : mockRunCodeOutput({
            url, title: 'Flow Music', viewport: { width: 1280, height: 720 },
            tabs: [{ index: 0, title: 'Flow Music', url, active: true }], imageBase64: 'BBBB',
          }), stderr: '' }
        },
      })
      const owner = { OC_SELFHOST_ENGINE_LOCAL_TURNS: '1', OC_USER_ID: '3' }
      const slot = 'flow-music-1'
      for (const [id, env, status] of [
        ['flow-music-5', owner, 404],
        [slot, { ...owner, OC_USER_ID: '2506' }, 404],
        [slot, { ...owner, OC_SELFHOST_ENGINE_LOCAL_TURNS: '0' }, 404],
        [slot, owner, 200],
      ] as const) {
        const r = makeFakeRes()
        const host = {
          controller: ctrl, hasAgent: async (key: string) => isPersonalStudioBrowser(key, env),
          readBody: async () => JSON.stringify({ action: 'open', url, ifIdle: true }),
          sendError: r.sendError, sendJson: r.sendJson,
        }
        await handleLiveBrowserLiveHttp(host, { method: 'GET' } as IncomingMessage, r.res, id, new URL('http://gw/api/agents/' + id + '/browser/live'))
        assert.equal(r.statusCode, status)
        const action = makeFakeRes()
        await handleLiveBrowserActionHttp({ ...host, sendError: action.sendError, sendJson: action.sendJson },
          { method: 'POST' } as IncomingMessage, action.res, id)
        assert.equal(action.statusCode, status)
        if (status === 404) assert.equal(calls.length, 0)
        else assert.equal((action.body as { active: boolean }).active, true)
      }
      assert.ok(calls.length > 0)
      assert.deepEqual([...new Set(calls)], [slot])
      assert.notEqual(ocBrowserAgentKey(slot), ocBrowserAgentKey('flow-pool-1'))
    } finally {
      rmSync(stateRoot, { recursive: true, force: true })
    }
  })

  it('HTTP handlers enforce method, agent existence, body cap, and Cache-Control: no-store', async () => {
    const ctrl = new LiveBrowserController({
      ocBrowserBin: '/usr/local/bin/oc-browser',
      existsSync: (p) => p === '/usr/local/bin/oc-browser',
    })

    // 405 on wrong method
    const r405 = makeFakeRes()
    await handleLiveBrowserLiveHttp(
      { controller: ctrl, hasAgent: async () => true, readBody: async () => '', sendJson: r405.sendJson, sendError: r405.sendError },
      { method: 'POST' } as IncomingMessage,
      r405.res,
      'main',
      new URL('http://gw/api/agents/main/browser/live'),
    )
    assert.equal(r405.statusCode, 405)

    // 404 on unknown agent
    const r404 = makeFakeRes()
    await handleLiveBrowserLiveHttp(
      { controller: ctrl, hasAgent: async () => false, readBody: async () => '', sendJson: r404.sendJson, sendError: r404.sendError },
      { method: 'GET' } as IncomingMessage,
      r404.res,
      'ghost',
      new URL('http://gw/api/agents/ghost/browser/live'),
    )
    assert.equal(r404.statusCode, 404)

    // 200 with Cache-Control: no-store
    const r200 = makeFakeRes()
    await handleLiveBrowserLiveHttp(
      { controller: ctrl, hasAgent: async () => true, readBody: async () => '', sendJson: r200.sendJson, sendError: r200.sendError },
      { method: 'GET' } as IncomingMessage,
      r200.res,
      'main',
      new URL('http://gw/api/agents/main/browser/live'),
    )
    assert.equal(r200.statusCode, 200)
    assert.equal(r200.headers.get('cache-control'), 'no-store')
    assert.deepEqual(r200.body, {
      available: true,
      active: false,
      agentBusy: false,
      streamAvailable: true,
      humanTakeover: false,
    })

    // 409 AGENT_RUNNING when another session for the same agent is actively executing
    const rBusy = makeFakeRes()
    await handleLiveBrowserActionHttp(
      {
        controller: ctrl,
        hasAgent: async () => true,
        isAgentRunning: () => true,
        sendJson: rBusy.sendJson,
        sendError: rBusy.sendError,
      },
      { method: 'POST' } as IncomingMessage,
      rBusy.res,
      'main',
    )
    assert.equal(rBusy.statusCode, 409)
    assert.equal((rBusy.body as { code?: string }).code, 'AGENT_RUNNING')

    // 413 on oversized POST body over real HTTP (no premature socket destroy)
    const server = createServer((req, res) => {
      handleLiveBrowserActionHttp(
        {
          controller: ctrl,
          hasAgent: async () => true,
          sendJson: (r, code, body) => {
            r.writeHead(code, { 'Content-Type': 'application/json' })
            r.end(JSON.stringify(body))
          },
          sendError: (r, code, message) => {
            r.writeHead(code, { 'Content-Type': 'application/json' })
            r.end(JSON.stringify({ error: message }))
          },
        },
        req,
        res,
        'main',
      ).catch(() => {})
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const addr = server.address() as { port: number }
      const bigResp = await fetch(`http://127.0.0.1:${addr.port}/api/agents/main/browser/action`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'type', text: 'a'.repeat(40 * 1024) }),
      })
      assert.equal(bigResp.status, 413)
      const json = (await bigResp.json()) as { code?: string }
      assert.equal(json.code, 'BODY_TOO_LARGE')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('emits zero unhandledRejection when coalesced GET capture fails (P0 regression)', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      const ctrl = new LiveBrowserController({
        ocBrowserBin: '/usr/local/bin/oc-browser',
        existsSync: () => true,
        execFn: async () => {
          throw new Error('chromium screenshot timed out')
        },
      })
      await assert.rejects(() => ctrl.getLiveState('main'), (err: unknown) => {
        assert.ok(err instanceof LiveBrowserError)
        assert.equal(err.code, 'BROWSER_CAPTURE_FAILED')
        return true
      })
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(unhandled.length, 0)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('uses native CLI tab-select / tab-new / tab-close commands and recovers stale activity markers', async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), 'oc-lb-tabs-'))
    try {
      const cmds: Array<readonly string[]> = []
      let daemonDead = true
      const ctrl = new LiveBrowserController({
        ocBrowserBin: '/usr/local/bin/oc-browser',
        stateRoot,
        // Stale activity marker exists even though daemonDead === true
        existsSync: () => true,
        execFn: async (_bin, args) => {
          cmds.push(args)
          if (args[0] === 'goto' && daemonDead) {
            throw new Error('session not found / browser is closed')
          }
          if (args[0] === 'open') {
            daemonDead = false
            return { stdout: '', stderr: '' }
          }
          if (args[0] === 'tab-select' || args[0] === 'tab-new' || args[0] === 'tab-close') {
            return { stdout: '', stderr: '' }
          }
          return {
            stdout: mockRunCodeOutput({
              url: 'https://arxiv.org/',
              title: 'arXiv',
              viewport: { width: 1280, height: 720 },
              tabs: [{ index: 0, title: 'arXiv', url: 'https://arxiv.org/', active: true }],
              imageBase64: 'CCCC',
            }),
            stderr: '',
          }
        },
      })

      const tok = await acquireTestTakeover(ctrl)
      cmds.length = 0

      // Open recovers from stale activity marker via fallback `open`
      const state = await ctrl.performAction('main', { action: 'open', url: 'https://arxiv.org/', takeoverToken: tok })
      assert.equal(state.active, true)
      assert.deepEqual(cmds[0], ['goto', 'https://arxiv.org/'])
      assert.deepEqual(cmds[1], ['open', 'https://arxiv.org/'])
      assert.equal(cmds[2][0], 'run-code')

      // Native tab commands
      cmds.length = 0
      await ctrl.performAction('main', { action: 'tab_select', index: 1, takeoverToken: tok })
      assert.deepEqual(cmds[0], ['tab-select', '1'])
      assert.equal(cmds[1][0], 'run-code')

      cmds.length = 0
      await ctrl.performAction('main', { action: 'tab_new', url: 'https://github.com/', takeoverToken: tok })
      assert.deepEqual(cmds[0], ['tab-new', 'https://github.com/'])

      cmds.length = 0
      await ctrl.performAction('main', { action: 'tab_close', index: 1, takeoverToken: tok })
      assert.deepEqual(cmds[0], ['tab-close', '1'])
    } finally {
      rmSync(stateRoot, { recursive: true, force: true })
    }
  })

  it('surfaces non-closed errors on close and accepts unified Ctrl+X/Z keys', async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), 'oc-lb-close-err-'))
    try {
      assert.deepEqual(validateLiveBrowserAction({ action: 'press', key: 'Control+x' }), {
        action: 'press',
        key: 'Control+x',
      })
      assert.deepEqual(validateLiveBrowserAction({ action: 'press', key: 'Control+z' }), {
        action: 'press',
        key: 'Control+z',
      })
      const ctrl = new LiveBrowserController({
        ocBrowserBin: '/usr/local/bin/oc-browser',
        stateRoot,
        existsSync: () => true,
        execFn: async (_bin, args) => {
          if (args[0] === 'close') throw new Error('ETIMEDOUT waiting for flock')
          return { stdout: mockRunCodeOutput({ url: 'https://example.com/', title: 'ok', viewport: { width: 1280, height: 720 }, tabs: [] }), stderr: '' }
        },
      })
      const tok = await acquireTestTakeover(ctrl)
      await assert.rejects(() => ctrl.performAction('main', { action: 'close', takeoverToken: tok }), (err: unknown) => {
        assert.ok(err instanceof LiveBrowserError)
        assert.equal(err.status, 502)
        assert.equal(err.code, 'BROWSER_CLOSE_FAILED')
        return true
      })
    } finally {
      rmSync(stateRoot, { recursive: true, force: true })
    }
  })

  it('does NOT cold-restart browser on webpage network error ERR_CONNECTION_CLOSED', async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), 'oc-lb-neterr-'))
    try {
      const cmds: Array<readonly string[]> = []
      const ctrl = new LiveBrowserController({
        ocBrowserBin: '/usr/local/bin/oc-browser',
        stateRoot,
        existsSync: () => true,
        dnsLookup: (async () => [{ address: '93.184.216.34', family: 4 }]) as any,
        execFn: async (_bin, args) => {
          if (args[1]?.includes('"goto"')) {
            cmds.push(args)
            throw new Error('page.goto: net::ERR_CONNECTION_CLOSED at https://flaky.invalid/')
          }
          return { stdout: mockRunCodeOutput({ url: 'https://example.com/', title: 'ok', viewport: { width: 1280, height: 720 }, tabs: [] }), stderr: '' }
        },
      })
      const tok = await acquireTestTakeover(ctrl)
      await assert.rejects(
        () => ctrl.performAction('main', { action: 'goto', url: 'https://flaky.invalid/', takeoverToken: tok }),
        (err: unknown) => {
          assert.ok(err instanceof LiveBrowserError)
          assert.equal(err.status, 502)
          assert.equal(err.code, 'BROWSER_ACTION_FAILED')
          return true
        },
      )
      // Must NOT invoke `open` which would restart the healthy browser and lose tabs/forms.
      assert.equal(cmds.length, 1)
      assert.equal(cmds[0][0], 'run-code')
    } finally {
      rmSync(stateRoot, { recursive: true, force: true })
    }
  })

  it('parses playwright-cli tab-list output including titles with brackets, markdown links, and URLs containing ]( or parens', () => {
    const raw = [
      '### Result',
      '- 0: (current) [Paper [2026] — arXiv](https://en.wikipedia.org/wiki/Foo_(bar))',
      '- 1: [Search](https://example.com/search?q=a](b))',
      '- 2: [See [doc](https://inner.example/) notes](https://outer.example/page)',
    ].join('\n')
    assert.deepEqual(parsePlaywrightTabList(raw), [
      { index: 0, active: true, title: 'Paper [2026] — arXiv', url: 'https://en.wikipedia.org/wiki/Foo_(bar)' },
      { index: 1, active: false, title: 'Search', url: 'https://example.com/search?q=a](b)' },
      { index: 2, active: false, title: 'See [doc](https://inner.example/) notes', url: 'https://outer.example/page' },
    ])
  })

  it('tracks real PNG IHDR viewport dimensions, holds activity lock, and routes dblclick cleanly', async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), 'oc-lb-ihdr-'))
    try {
      const makePng = (w: number, h: number) => {
        const b = Buffer.alloc(24)
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]).copy(b)
        b.writeUInt32BE(w, 16)
        b.writeUInt32BE(h, 20)
        return b
      }
      assert.deepEqual(readPngDimensions(makePng(800, 600)), { width: 800, height: 600 })

      let lockDepth = 0
      let lockAcquired = 0
      const rpcCalls: Array<Record<string, unknown>> = []
      const ctrl = new LiveBrowserController({
        ocBrowserBin: '/usr/local/bin/oc-browser',
        stateRoot,
        existsSync: () => true,
        resolveDaemonEndpoint: (stateDir) => ({
          socketPath: `${stateDir}/sockets/cli/test-browser.sock`,
          version: '1.61.0',
          stateDir,
        }),
        withLock: async (_dir, fn) => {
          lockAcquired += 1
          lockDepth += 1
          try {
            return await fn()
          } finally {
            lockDepth -= 1
          }
        },
        daemonRpcFn: async (_ep, args) => {
          assert.equal(lockDepth, 1, 'daemon RPC must execute while holding activity lock')
          rpcCalls.push(args)
          const cmd = (args._ as string[])[0]
          if (cmd === 'tab-list') return { text: '### Result\n- 0: (current) [Resized](https://example.com/)\n' }
          if (cmd === 'run-code') {
            return {
              text: mockRunCodeOutput({
                url: 'https://example.com/',
                title: 'Resized',
                viewport: { width: 800, height: 600 },
                tabs: [{ index: 0, title: 'Resized', url: 'https://example.com/', active: true }],
                imageBase64: 'AAAA',
              }),
            }
          }
          return { text: 'ok' }
        },
        readFrameFile: () => makePng(800, 600),
        unlinkFrameFile: () => {},
      })

      // First capture reads 800x600 from PNG IHDR
      const st = await ctrl.getLiveState('main')
      assert.deepEqual(st.viewport, { width: 800, height: 600 })

      const tok = await acquireTestTakeover(ctrl)

      // Next click at center (0.5, 0.5) must target (400, 300), NOT stale (640, 360)
      rpcCalls.length = 0
      await ctrl.performAction('main', { action: 'click', x: 0.5, y: 0.5, normalized: true, takeoverToken: tok })
      assert.deepEqual(rpcCalls[0]._, ['mousemove', '400', '300'])

      // dblclick uses run-code so DOM receives authentic clickCount=2
      rpcCalls.length = 0
      await ctrl.performAction('main', { action: 'dblclick', x: 0.5, y: 0.5, normalized: true, takeoverToken: tok })
      assert.equal((rpcCalls[0]._ as string[])[0], 'run-code')
      assert.ok(lockAcquired >= 4)
    } finally {
      rmSync(stateRoot, { recursive: true, force: true })
    }
  })

  it('sendPlaywrightDaemonRpc preserves split multi-byte UTF-8 and enforces byte cap; resolver rejects symlinks', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'lb-sock-test-'))
    const stateDir = join(tmpRoot, 'agent-state')
    const outsideDir = join(tmpRoot, 'outside')
    mkdirSync(join(stateDir, 'sockets', 'cli'), { recursive: true })
    mkdirSync(outsideDir, { recursive: true })

    const outsideSock = join(outsideDir, 'evil.sock')
    const realSock = join(stateDir, 'sockets', 'cli', 'ok-browser.sock')

    const server = createNetServer((conn) => {
      conn.once('data', () => {
        // Send unsolicited notification + wrong-ID frame + real ID=1 frame with UTF-8 "研究" split mid-sequence!
        const noise = Buffer.from(
          JSON.stringify({ method: 'log', params: { msg: 'hi' } }) +
            '\n' +
            JSON.stringify({ id: 99, result: { text: 'wrong' } }) +
            '\n',
          'utf8',
        )
        const full = Buffer.from(JSON.stringify({ id: 1, result: { text: '研究成功' } }) + '\n', 'utf8')
        const combined = Buffer.concat([noise, full])
        const splitAt = combined.indexOf(0xe7) + 1 // split inside first char of 研
        conn.write(combined.subarray(0, splitAt))
        setTimeout(() => conn.write(combined.subarray(splitAt)), 10)
      })
    })
    const evilServer = createNetServer()
    await new Promise<void>((r) => server.listen(realSock, r))
    await new Promise<void>((r) => evilServer.listen(outsideSock, r))
    try {
      // Symlinked stateDir pointing to another agent's dir inside stateRoot must be rejected
      const peerLinkDir = join(tmpRoot, 'other-agent-symlink')
      symlinkSync(stateDir, peerLinkDir)
      assert.equal(resolvePlaywrightDaemonEndpoint(peerLinkDir, tmpRoot), null)

      // Symlinked socket pointing outside stateDir must be rejected
      const badDir = join(tmpRoot, 'bad-state')
      mkdirSync(join(badDir, 'sockets', 'cli'), { recursive: true })
      symlinkSync(outsideSock, join(badDir, 'sockets', 'cli', 'link-browser.sock'))
      assert.equal(resolvePlaywrightDaemonEndpoint(badDir, tmpRoot), null)

      // Real socket inside stateDir must be accepted
      const ep = resolvePlaywrightDaemonEndpoint(stateDir, tmpRoot)
      assert.ok(ep)
      assert.equal(ep.socketPath, realSock)

      // Split UTF-8 decodes cleanly without U+FFFD corruption
      const res = await sendPlaywrightDaemonRpc(ep, { _: ['tab-list'] }, { cwd: tmpRoot, timeoutMs: 2000 })
      assert.equal(res.text, '研究成功')

      // Byte cap rejects oversized daemon response
      await assert.rejects(
        () => sendPlaywrightDaemonRpc(ep, { _: ['tab-list'] }, { cwd: tmpRoot, timeoutMs: 2000, maxBytes: 8 }),
        /too large/,
      )
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
      await new Promise<void>((r) => evilServer.close(() => r()))
      rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('uses fast direct daemon Unix socket for capture, click, type+submit, wheel, and oversized PNG JPEG fallback', async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), 'oc-lb-fast-'))
    try {
      const rpcCalls: Array<Record<string, unknown>> = []
      const unlinked: string[] = []
      let cliCalls = 0
      let shotBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) // PNG magic

      const ctrl = new LiveBrowserController({
        ocBrowserBin: '/usr/local/bin/oc-browser',
        stateRoot,
        existsSync: () => true,
        execFn: async () => {
          cliCalls += 1
          return { stdout: '', stderr: '' }
        },
        resolveDaemonEndpoint: (stateDir) => ({
          socketPath: `${stateDir}/sockets/cli/test-browser.sock`,
          version: '1.61.0',
          stateDir,
        }),
        daemonRpcFn: async (_ep, args) => {
          rpcCalls.push(args)
          const cmd = (args._ as string[])[0]
          if (cmd === 'tab-list') {
            return { text: '### Result\n- 0: (current) [Scholar](https://scholar.google.com/)\n' }
          }
          if (cmd === 'run-code') {
            return {
              text: mockRunCodeOutput({
                url: 'https://scholar.google.com/',
                title: 'Scholar',
                viewport: { width: 1280, height: 720 },
                tabs: [{ index: 0, title: 'Scholar', url: 'https://scholar.google.com/', active: true }],
                imageBase64: 'SlBFRw==',
              }),
            }
          }
          return { text: 'ok' }
        },
        readFrameFile: () => shotBuf,
        unlinkFrameFile: (p) => unlinked.push(p),
      })

      // 1) Fast GET live frame (PNG)
      const live = await ctrl.getLiveState('main')
      assert.equal(live.active, true)
      assert.equal(live.mimeType, 'image/png')
      assert.equal(live.title, 'Scholar')
      assert.equal(cliCalls, 0)
      assert.equal(unlinked.length, 1)

      const tok = await acquireTestTakeover(ctrl)

      // 2) Fast click sends mousemove -> mousedown -> mouseup -> tab-list -> screenshot (zero CLI spawn)
      rpcCalls.length = 0
      await ctrl.performAction('main', { action: 'click', x: 0.5, y: 0.25, normalized: true, takeoverToken: tok })
      assert.deepEqual(
        rpcCalls.map((c) => c._),
        [
          ['mousemove', '640', '180'],
          ['mousedown'],
          ['mouseup'],
          ['tab-list'],
          ['screenshot'],
        ],
      )
      assert.equal(cliCalls, 0)

      // 3) Fast type + submit sends type -> press Enter (no slow --submit snapshot)
      rpcCalls.length = 0
      await ctrl.performAction('main', { action: 'type', text: 'transformer', submit: true, takeoverToken: tok })
      assert.deepEqual(
        rpcCalls.map((c) => c._),
        [
          ['type', 'transformer'],
          ['press', 'Enter'],
          ['tab-list'],
          ['screenshot'],
        ],
      )

      // 4) Fast wheel reuses cached tabs (skips extra tab-list roundtrip)
      rpcCalls.length = 0
      await ctrl.performAction('main', { action: 'wheel', deltaX: 0, deltaY: 240, takeoverToken: tok })
      assert.deepEqual(
        rpcCalls.map((c) => c._),
        [
          ['mousewheel', '0', '240'],
          ['screenshot'],
        ],
      )

      // 5) Oversized PNG (>900 KiB) automatically steps down to JPEG run-code over the same socket
      rpcCalls.length = 0
      shotBuf = Buffer.alloc(LIVE_BROWSER_MAX_IMAGE_BYTES + 1024, 0x41)
      const compressed = await ctrl.getLiveState('main')
      assert.equal(compressed.mimeType, 'image/jpeg')
      assert.equal(compressed.imageBase64, 'SlBFRw==')
      assert.equal((rpcCalls.at(-1)?._ as string[])[0], 'run-code')
      assert.equal(cliCalls, 0)
    } finally {
      rmSync(stateRoot, { recursive: true, force: true })
    }
  })

  it('detects live external oc-browser CLI via pending.<pid> and ignores self/dead PIDs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-live-cli-probe-'))
    try {
      assert.equal(isExternalBrowserCliActive(dir, 100, () => true), false)
      // Self PID marker must never trigger agentBusy
      writeFileSync(join(dir, 'pending.100'), '')
      assert.equal(isExternalBrowserCliActive(dir, 100, () => true), false)
      // Stale dead PID marker must not trigger agentBusy
      writeFileSync(join(dir, 'pending.202'), '')
      assert.equal(isExternalBrowserCliActive(dir, 100, (pid) => pid === 303), false)
      // Live external PID marker triggers agentBusy
      writeFileSync(join(dir, 'pending.303'), '')
      assert.equal(isExternalBrowserCliActive(dir, 100, (pid) => pid === 303), true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('real oc-browser.sh holds cli-active.<pid> through run_cli execution (after pending.<pid> is removed) and blocks human actions until exit', async () => {
    const root = mkdtempSync(join(tmpdir(), 'oc-live-real-wrapper-'))
    const homeDir = join(root, 'home')
    const stateRoot = join(root, 'state')
    const fakeCli = join(root, 'playwright-cli')
    const mockConfig = join(root, 'playwright-cli.config.json')
    const launcher = join(root, 'oc-browser')
    const startedFile = join(root, 'cli-started')
    const releaseFile = join(root, 'cli-release')
    const core = join(root, 'node_modules/playwright-core')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(stateRoot, { recursive: true })
    mkdirSync(join(core, 'lib/tools/cli-client'), { recursive: true })
    writeFileSync(join(core, 'package.json'), '{"name":"playwright-core"}\n')
    writeFileSync(
      join(core, 'lib/tools/cli-client/session.js'),
      'exports.Session = class Session { async run() { return { text: "- Page URL: https://github.com/login" }; } };\n',
    )
    writeFileSync(mockConfig, '{}\n')
    writeFileSync(
      fakeCli,
      `#!/usr/bin/env node
const fs = require('node:fs');
const { Session } = require('./node_modules/playwright-core/lib/tools/cli-client/session.js');
fs.writeFileSync(${JSON.stringify(startedFile)}, '1');
(async () => {
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(${JSON.stringify(releaseFile)}) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  const res = await new Session().run();
  console.log(res.text);
})();
`,
    )
    chmodSync(fakeCli, 0o755)
    const wrapperSrc = readFileSync(
      resolve(process.cwd(), 'packages/commercial/agent-sandbox/platform-runtime/bin/oc-browser.sh'),
      'utf8',
    )
      .replace('state_dir="/tmp/openclaude-playwright-cli/$agent_key"', `state_dir="${stateRoot}/$agent_key"`)
      .replace('cli_bin=/usr/local/bin/playwright-cli', `cli_bin=${fakeCli}`)
      .replace('config_file=/etc/openclaude/playwright-cli.config.json', `config_file=${mockConfig}`)
    writeFileSync(launcher, wrapperSrc)
    chmodSync(launcher, 0o755)
    const agentDir = join(stateRoot, ocBrowserAgentKey('main'))
    const child = spawn(launcher, ['snapshot'], {
      env: {
        ...process.env,
        OPENCLAUDE_HOME: homeDir,
        OPENCLAUDE_AGENT_ID: 'main',
        OPENCLAUDE_PLAYWRIGHT_CLI_IDLE_SECONDS: '30',
        OPENCLAUDE_PLAYWRIGHT_CLI_POLL_SECONDS: '5',
      },
      stdio: 'ignore',
    })
    try {
      // Wait until mock run_cli is executing INSIDE the lock (after pending.$$ has already been deleted)
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        if (existsSync(startedFile)) break
        await new Promise((r) => setTimeout(r, 25))
      }
      assert.equal(existsSync(startedFile), true, 'mock playwright-cli should have entered run_cli')
      assert.equal(
        isExternalBrowserCliActive(agentDir),
        true,
        'cli-active.<pid> must remain active throughout run_cli execution',
      )

      const controller = new LiveBrowserController({
        stateRoot,
        existsSync: () => true,
        execFn: async () => ({
          stdout: mockRunCodeOutput({
            url: 'https://github.com/login',
            title: 'Sign in',
            viewport: { width: 1280, height: 720 },
            tabs: [{ index: 0, title: 'Sign in', url: 'https://github.com/login', active: true }],
            imageBase64: 'AAAA',
            capturedAt: 1700000000000,
          }),
          stderr: '',
        }),
      })
      const makeHost = (fake: ReturnType<typeof makeFakeRes>) => ({
        controller,
        hasAgent: async (id: string) => id === 'main',
        sendJson: fake.sendJson,
        sendError: fake.sendError,
      })

      // Live status & serialized action both observe active CLI ownership
      const busyLiveRes = makeFakeRes()
      await handleLiveBrowserLiveHttp(
        makeHost(busyLiveRes),
        { method: 'GET' } as IncomingMessage,
        busyLiveRes.res,
        'main',
        new URL('http://localhost/api/agents/main/browser/live'),
      )
      assert.equal(busyLiveRes.statusCode, 200)
      assert.equal((busyLiveRes.body as { agentBusy?: boolean }).agentBusy, true)

      await assert.rejects(
        () => controller.performAction('main', { action: 'reload' }),
        (err: unknown) => err instanceof LiveBrowserError && err.status === 409 && err.code === 'AGENT_RUNNING',
      )
      await assert.rejects(
        () => controller.performAction('main', { action: 'takeover', active: true }),
        (err: unknown) => err instanceof LiveBrowserError && err.status === 409 && err.code === 'AGENT_RUNNING',
      )
      assert.equal(readActiveHumanTakeoverLease(agentDir), null)

      // Release mock CLI and wait for wrapper to clean up cli-active.<pid>
      writeFileSync(releaseFile, '')
      await new Promise<void>((res, rej) => {
        child.once('exit', () => res())
        child.once('error', rej)
      })
      assert.equal(isExternalBrowserCliActive(agentDir), false, 'cli-active.<pid> must be cleaned up on exit')

      const idleLiveRes = makeFakeRes()
      await handleLiveBrowserLiveHttp(
        makeHost(idleLiveRes),
        { method: 'GET' } as IncomingMessage,
        idleLiveRes.res,
        'main',
        new URL('http://localhost/api/agents/main/browser/live'),
      )
      assert.equal(idleLiveRes.statusCode, 200)
      assert.equal((idleLiveRes.body as { agentBusy?: boolean }).agentBusy, false)
    } finally {
      try {
        writeFileSync(releaseFile, '')
      } catch {}
      try {
        child.kill('SIGTERM')
      } catch {}
      // Reap any detached idle reaper spawned for the temp stateDir
      try {
        const pidPath = join(agentDir, 'reaper.pid')
        if (existsSync(pidPath)) {
          const rpid = Number.parseInt(readFileSync(pidPath, 'utf8').trim(), 10)
          if (Number.isFinite(rpid) && rpid > 0) process.kill(rpid, 'SIGTERM')
        }
      } catch {}
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('open with ifIdle=true preserves an already-active login page instead of navigating away', async () => {
    const calls: (readonly string[])[] = []
    const controller = new LiveBrowserController({
      existsSync: () => true,
      execFn: async (_bin, args) => {
        calls.push(args)
        return {
          stdout: mockRunCodeOutput({
            url: 'https://github.com/login',
            title: 'Sign in to GitHub',
            viewport: { width: 1280, height: 720 },
            tabs: [{ index: 0, title: 'Sign in to GitHub', url: 'https://github.com/login', active: true }],
            imageBase64: 'AAAA',
            capturedAt: 1700000000000,
          }),
          stderr: '',
        }
      },
    })
    const state = await controller.performAction('main', {
      action: 'open',
      url: 'https://arxiv.org',
      ifIdle: true,
    })
    assert.equal(state.active, true)
    assert.equal(state.url, 'https://github.com/login')
    assert.equal(
      calls.some((a) => a[0] === 'goto'),
      false,
      'ifIdle=true must never call goto when browser is already active',
    )
  })

  it('daemon fast-path rejects human input with 409 PAGE_ORIGIN_CHANGED when active tab navigated to another origin', async () => {
    const root = mkdtempSync(join(tmpdir(), 'oc-live-origin-guard-'))
    const agentDir = join(root, ocBrowserAgentKey('main'))
    mkdirSync(agentDir, { recursive: true })
    writeFileSync(join(agentDir, 'activity'), '')
    const rpcCalls: string[] = []
    try {
      const controller = new LiveBrowserController({
        stateRoot: root,
        existsSync: () => true,
        resolveDaemonEndpoint: () => ({ socketPath: join(agentDir, 'd.sock'), stateDir: agentDir, version: '0.1.14' }),
        daemonRpcFn: async (_ep, msg) => {
          const cmd = (msg._ as string[])[0]
          rpcCalls.push(cmd)
          if (cmd === 'tab-list') {
            return { text: '- 0: (current) [GitHub Login](https://github.com/login)\n' }
          }
          return { text: 'ok' }
        },
        readFrameFile: () => Buffer.from('AAAA'),
      })
      const tok = await acquireTestTakeover(controller)
      rpcCalls.length = 0
      await assert.rejects(
        () =>
          controller.performAction('main', {
            action: 'click',
            x: 0.5,
            y: 0.5,
            normalized: true,
            expectedOrigin: 'https://arxiv.org',
            takeoverToken: tok,
          }),
        (err: unknown) => err instanceof LiveBrowserError && err.status === 409 && err.code === 'PAGE_ORIGIN_CHANGED',
      )
      assert.deepEqual(rpcCalls, ['tab-list'], 'must reject before sending mousemove/mousedown')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('OCV5-873 Blocker 1 & 2: synchronizes takeover under activity.lock and enforces TAKEOVER_REQUIRED on active-browser writes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'oc-live-b12-'))
    const agentDir = join(root, ocBrowserAgentKey('main'))
    mkdirSync(agentDir, { recursive: true })
    try {
      // Blocker 1a: takeover MUST wait for activity.lock held by a simulated CLI (cannot coexist)
      let lockHeld = true
      let releaseLock!: () => void
      const lockGate = new Promise<void>((r) => {
        releaseLock = r
      })
      let cliBusyInsideLock = false
      let writeExecs = 0
      const ctrl = new LiveBrowserController({
        ocBrowserBin: '/usr/local/bin/oc-browser',
        stateRoot: root,
        existsSync: () => true,
        dnsLookup: (async () => [{ address: '93.184.216.34', family: 4 }]) as any,
        withLock: async (_dir, fn) => {
          if (lockHeld) await lockGate
          return fn()
        },
        execFn: async () => {
          writeExecs += 1
          return {
            stdout: mockRunCodeOutput({
              url: 'https://example.com/',
              title: 'Example',
              viewport: { width: 1280, height: 720 },
              tabs: [{ index: 0, title: 'Example', url: 'https://example.com/', active: true }],
            }),
            stderr: '',
          }
        },
      })

      let settled = false
      const pendingTakeover = ctrl.performAction('main', { action: 'takeover', active: true }).then((r) => {
        settled = true
        return r
      })
      await new Promise((r) => setTimeout(r, 40))
      assert.equal(settled, false, 'takeover must block while simulated CLI holds activity.lock')
      assert.equal(readActiveHumanTakeoverLease(agentDir), null, 'no takeover lease may exist while CLI holds activity.lock')

      lockHeld = false
      releaseLock()
      const leaseRes = await pendingTakeover
      assert.equal(leaseRes.humanTakeover, true)
      assert.equal(typeof leaseRes.takeoverToken, 'string')
      await ctrl.performAction('main', { action: 'takeover', active: false, token: leaseRes.takeoverToken })

      // Blocker 1b: if CLI becomes active right as lock is acquired, takeover MUST reject 409 AGENT_RUNNING with zero lease written
      const origExt = ctrl.isExternalCliActive.bind(ctrl)
      ctrl.isExternalCliActive = () => cliBusyInsideLock
      const ctrlLockedBusy = new LiveBrowserController({
        ocBrowserBin: '/usr/local/bin/oc-browser',
        stateRoot: root,
        existsSync: () => true,
        withLock: async (_dir, fn) => {
          cliBusyInsideLock = true
          try {
            return await fn()
          } finally {
            cliBusyInsideLock = false
          }
        },
      })
      ctrlLockedBusy.isExternalCliActive = () => cliBusyInsideLock
      await assert.rejects(
        () => ctrlLockedBusy.performAction('main', { action: 'takeover', active: true }),
        (err: unknown) => err instanceof LiveBrowserError && err.status === 409 && err.code === 'AGENT_RUNNING',
      )
      assert.equal(readActiveHumanTakeoverLease(agentDir), null)
      ctrl.isExternalCliActive = origExt

      // Blocker 2: active browser watching mode (no takeover) rejects ALL mutating actions with 409 TAKEOVER_REQUIRED
      writeExecs = 0
      const blockedActions: Array<Record<string, unknown>> = [
        { action: 'click', x: 0.5, y: 0.5, normalized: true },
        { action: 'goto', url: 'https://example.org/' },
        { action: 'reload' },
        { action: 'tab_close', index: 0 },
        { action: 'close' },
        { action: 'dialog', accept: true },
        { action: 'open', url: 'https://example.org/' },
      ]
      for (const payload of blockedActions) {
        await assert.rejects(
          () => ctrl.performAction('main', payload),
          (err: unknown) =>
            err instanceof LiveBrowserError &&
            err.status === 409 &&
            err.code === 'TAKEOVER_REQUIRED' &&
            err.message === '请先点击「接管」后再操作浏览器',
        )
      }
      assert.equal(writeExecs, 0, 'blocked watching-mode actions must never invoke oc-browser')

      // Even if another connection holds a lease, caller without matching takeoverToken is rejected
      acquireHumanTakeoverLease(agentDir, { token: 'other-tok', ttlMs: 60_000 })
      await assert.rejects(
        () => ctrl.performAction('main', { action: 'click', x: 0.5, y: 0.5, normalized: true }),
        (err: unknown) => err instanceof LiveBrowserError && err.status === 409 && err.code === 'TAKEOVER_REQUIRED',
      )
      assert.equal(writeExecs, 0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('OCV5-873: differentiates AGENT_RUNNING error text by action and only locks via isExternalCliActive when coarse isAgentRunning is omitted', async () => {
    const root = mkdtempSync(join(tmpdir(), 'oc-live-busy-msg-'))
    const agentDir = join(root, ocBrowserAgentKey('main'))
    mkdirSync(agentDir, { recursive: true })
    try {
      const ctrl = new LiveBrowserController({
        ocBrowserBin: '/usr/local/bin/oc-browser',
        stateRoot: root,
        existsSync: (p) => p === '/usr/local/bin/oc-browser' || p.endsWith('/activity'),
        dnsLookup: (async () => [{ address: '93.184.216.34', family: 4 }]) as any,
        execFn: async () => ({
          stdout: mockRunCodeOutput({
            url: 'https://example.com/',
            title: 'Example',
            viewport: { width: 1280, height: 720 },
            tabs: [{ index: 0, title: 'Example', url: 'https://example.com/', active: true }],
          }),
          stderr: '',
        }),
      })

      // Without coarse isAgentRunning and without external CLI marker -> not locked
      const idleRes = makeFakeRes()
      await handleLiveBrowserLiveHttp(
        { controller: ctrl, hasAgent: async () => true, sendJson: idleRes.sendJson, sendError: idleRes.sendError },
        { method: 'GET' } as IncomingMessage,
        idleRes.res,
        'main',
        new URL('http://gw/api/agents/main/browser/live?frame=0'),
      )
      assert.equal(idleRes.statusCode, 200)
      assert.equal((idleRes.body as { agentBusy?: boolean }).agentBusy, false)

      // Action-specific 409 AGENT_RUNNING copy via both HTTP handler and performAction
      const cases: Array<{ payload: Record<string, unknown>; expected: string }> = [
        { payload: { action: 'open', url: 'https://example.com/' }, expected: '助手正在操作浏览器，请等待当前浏览器操作完成后再启动' },
        { payload: { action: 'close' }, expected: '助手正在操作浏览器，请等待当前浏览器操作完成后再关闭' },
        { payload: { action: 'takeover', active: true }, expected: '助手正在操作浏览器，请等待当前浏览器操作完成后再接管' },
        { payload: { action: 'click', x: 0.5, y: 0.5, normalized: true }, expected: '助手正在操作浏览器，请等待当前浏览器操作完成后再操作' },
      ]

      // 1) HTTP handler path (with isAgentRunning simulated)
      for (const tc of cases) {
        const fake = makeFakeRes()
        await handleLiveBrowserActionHttp(
          {
            controller: ctrl,
            hasAgent: async () => true,
            isAgentRunning: () => true,
            readBody: async () => JSON.stringify(tc.payload),
            sendJson: fake.sendJson,
            sendError: fake.sendError,
          },
          { method: 'POST' } as IncomingMessage,
          fake.res,
          'main',
        )
        assert.equal(fake.statusCode, 409)
        assert.deepEqual(fake.body, { error: tc.expected, code: 'AGENT_RUNNING' })
      }

      // 2) Controller performAction path (with real external CLI active check stubbed via cli-active.<pid> or setAgentRunningCheck)
      ctrl.setAgentRunningCheck(() => true)
      for (const tc of cases) {
        await assert.rejects(
          () => ctrl.performAction('main', tc.payload),
          (err: unknown) =>
            err instanceof LiveBrowserError &&
            err.status === 409 &&
            err.code === 'AGENT_RUNNING' &&
            err.message === tc.expected,
        )
      }
      ctrl.setAgentRunningCheck(() => false)

      // 3) External CLI active alone locks live state & rejects actions even without isAgentRunning
      const origExternal = ctrl.isExternalCliActive.bind(ctrl)
      ctrl.isExternalCliActive = () => true
      try {
        const cliBusyLive = makeFakeRes()
        await handleLiveBrowserLiveHttp(
          { controller: ctrl, hasAgent: async () => true, sendJson: cliBusyLive.sendJson, sendError: cliBusyLive.sendError },
          { method: 'GET' } as IncomingMessage,
          cliBusyLive.res,
          'main',
          new URL('http://gw/api/agents/main/browser/live?frame=0'),
        )
        assert.equal((cliBusyLive.body as { agentBusy?: boolean }).agentBusy, true)

        const cliBusyOpen = makeFakeRes()
        await handleLiveBrowserActionHttp(
          {
            controller: ctrl,
            hasAgent: async () => true,
            readBody: async () => JSON.stringify({ action: 'open', url: 'https://example.com/' }),
            sendJson: cliBusyOpen.sendJson,
            sendError: cliBusyOpen.sendError,
          },
          { method: 'POST' } as IncomingMessage,
          cliBusyOpen.res,
          'main',
        )
        assert.equal(cliBusyOpen.statusCode, 409)
        assert.deepEqual(cliBusyOpen.body, {
          error: '助手正在操作浏览器，请等待当前浏览器操作完成后再启动',
          code: 'AGENT_RUNNING',
        })
      } finally {
        ctrl.isExternalCliActive = origExternal
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
