// Only used by the network-isolated, credential-free qualification launcher.
import { collectNativeReceipts } from '/opt/meter.mjs'
import { cp, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { randomBytes, createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { once } from 'node:events'
assert.ok(process.argv.includes('--chain'))
assert.equal(process.env.HOME, '/tmp')
assert.equal(process.env.OPENCLAUDE_HOME, '/tmp/probe')
assert.equal(process.env.VIPSHOME, undefined)
const root = '/opt/openclaude/packages/gateway/'
await symlink('/opt/openclaude/node_modules', '/tmp/node_modules')
await cp('/opt/relay-dist', '/tmp/master', { recursive: true })
await writeFile('/tmp/master/package.json', '{"type":"module"}')
const { makeCodexRelayHandler, CODEX_RELAY_PREFIX } = await import(
  '/tmp/master/http/internalCodexRelay.js'
)
const { bindEgressTrace } = await import('/tmp/master/http/egressTrace.js')
const { hashSecret } = await import('/tmp/master/auth/containerIdentity.js')

const { handleV3CodexRelayLocal } = await import(root + 'dist/v3CodexRelay.js')
const { codexRelayEvidence } = await import(root + 'dist/engine/codexRelayEvidence.js')

const digest = (...s) => createHash('sha256').update(JSON.stringify(s)).digest('hex')
const sessionKey = randomBytes(32).toString('hex')
const trace = randomBytes(16).toString('hex')
const ctx = { hostUuid: 'no-external-host', boundIp: '127.0.0.1' }
let upstreamBase,
  events = [],
  links = [],
  sent = 0,
  calls = 0,
  failure
const logger = (fields = {}) => ({
  child: (extra) => logger({ ...fields, ...extra }),
  info(msg, extra) {
    if (msg === 'codex_relay_timing') events.push({ ...fields, ...extra })
  },
  warn(msg) {
    if (!/abort|closed|upstream_failed/.test(msg)) console.log('relay warning:', msg)
  },
  error(msg) {
    console.log('relay error:', msg)
  },
  debug() {},
  trace() {},
})
const master = makeCodexRelayHandler({
  upstreamBaseUrl: 'https://offline.invalid/v1',
  settleOnClientClose: true,
  identityRepo: {
    async findActiveByHostAndBoundIp(host, ip) {
      assert.equal(host, ctx.hostUuid)
      assert.equal(ip, ctx.boundIp)
      return {
        id: 11,
        user_id: 42,
        bound_ip: ip,
        host_uuid: host,
        secret_hash: hashSecret(sessionKey),
      }
    },
  },
  db: {
    async readContainerBinding(id) {
      assert.equal(id, 11)
      return {
        codexAccountId: 53n,
        userId: 42n,
        state: 'active',
        provider: 'codex',
        accountStatus: 'active',
      }
    },
  },
  resolveDispatcher: async (accountId) => ({ accountId, proxyId: 4n, dispatcher: undefined }),
  readBoundAccountAccessToken: async () => Buffer.from('synthetic'),
  markCredentialSuccess: async () => {},
  markCredentialFailure: async () => {},
  logger: logger(),
  async fetchImpl(url, init) {
    assert.equal(String(url), 'https://offline.invalid/v1/responses')
    assert.match(upstreamBase, /^http:\/\/127\.0\.0\.1:\d+\/v1$/)
    assert.equal(init.headers?.get('x-openclaude-trace-id'), null)
    sent++
    const response = await fetch(upstreamBase + '/responses', init)
    // Personal Responses also arrives without a Content-Type. Keep the
    // actual chunks, abort signal and status. Do not synthesize a header.
    if (phase === 'untyped') return new Response(response.body, { status: response.status })
    return response
  },
})
const listen = async (fn) => {
  const s = createServer((req, res) =>
    Promise.resolve()
      .then(() => fn(req, res))
      .catch((e) => {
        failure = e
        console.error(e.message)
        res.destroy()
      }),
  )
  s.listen(0, '127.0.0.1')
  await once(s, 'listening')
  return s
}
const addr = (s) => 'http://127.0.0.1:' + s.address().port
const egress = await listen((q, r) => {
  bindEgressTrace(q, 'codex-relay')
  return master(q, r, ctx)
})

let rootId, phase, notify
const gw = await listen((q, r) => {
  calls++
  assert.ok(q.headers['x-codex-turn-metadata'])
  const id = q.headers['thread-id']
  if (!rootId) rootId = id
  if (id !== rootId) assert.equal(q.headers['x-codex-parent-thread-id'], rootId)
  return handleV3CodexRelayLocal(q, r, {
    masterBaseUrl: addr(egress),
    containerToken: 'oc-v3.11.' + sessionKey,
  })
})
const report = codexRelayEvidence.report
codexRelayEvidence.report = function (row) {
  links.push(row)
  notify?.()
  report.call(this, row)
}
const chain = {
  trace,
  open(base) {
    upstreamBase = base
    return addr(gw) + CODEX_RELAY_PREFIX + '/v1'
  },
  async headers(first) {
    if (phase !== 'after') return
    first.writeHead(200, { 'content-type': 'text/event-stream' })
    first.write(': controlled\n\n')
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(Error('no child header')), 6000)
      notify = () => {
        if (links.some((l) => l.member && l.request)) {
          clearTimeout(t)
          notify = null
          resolve()
        }
      }
      notify()
    })
  },
  async check(model, scenario) {
    assert.ifError(failure)
    const num = { last: 3, pair: 4, stop: 4 }[scenario]
    const dispatch = events.filter((e) => e.stage === 'upstream_dispatch')
    const usage = events.filter((e) => e.stage === 'usage')
    const ab = new Set(events.filter((e) => e.stage === 'aborted').map((e) => e.requestId))
    const linked = links.filter((x) => Object.hasOwn(x, 'request'))
    const endpoints = links.filter((x) => ['completed', 'interrupted'].includes(x.state))
    assert.equal(sent, num)
    assert.equal(calls, num)
    assert.equal(dispatch.length, num)
    assert.ok(
      dispatch.every((r) => r.uid === 42 && r.codexAccountId === '53' && r.traceId === trace),
    )
    assert.equal(new Set(dispatch.map((x) => x.requestId)).size, num)
    assert.equal(linked.length, num)
    assert.equal(new Set(links.map((x) => x.root)).size, 1)
    const hinted = dispatch.filter((r) => r.nativeMemberHint)
    assert.equal(hinted.length, num - 2)
    assert.equal(new Set(hinted.map((r) => r.nativeMemberHint)).size, num - 2)
    const ids = new Set()
    for (const l of linked.filter((l) => l.request)) {
      const req = dispatch.find((x) => digest('relay', x.requestId) === l.request)
      assert.ok(req && !ids.has(req.requestId))
      ids.add(req.requestId)
      assert.equal(req.nativeMemberHint ?? null, l.member)
    }
    const terminal = new Set(endpoints.map((x) => x.member))
    assert.equal(terminal.size, num - 2)
    for (const r of hinted) {
      const key = r.nativeMemberHint
      assert.ok(terminal.has(key) && linked.some((l) => l.member === key))
      const end = endpoints.find((e) => e.member === key)
      const u = usage.filter((e) => e.requestId === r.requestId)
      if (end.state === 'interrupted') {
        assert.equal(end.cliTokens, null)
        assert.equal(u.length, 0)
        assert.ok(ab.has(r.requestId))
      } else {
        assert.equal(end.cliTokens, 307)
        assert.equal(u.length, 1)
        assert.equal(u[0].inputTokens + u[0].outputTokens, 307)
      }
    }
    assert.equal(usage.length, scenario === 'stop' ? 1 : 3)
    if (phase === 'untyped') {
      assert.ok(usage.every(e => e.nativeStreamSource === 'framed' && e.nativeResponseStatus === 'completed'))
      assert.equal(events.filter(e => e.stage === 'headers' && e.contentType === 'missing').length, num)
    }
    const parents = dispatch.filter((x) => !x.nativeMemberHint)
    const parentUsage = usage
      .filter((e) => parents.some((r) => r.requestId === e.requestId))
      .map((x) => x.inputTokens + x.outputTokens)
    assert.deepEqual(parentUsage.sort(), scenario === 'stop' ? [101] : [101, 103])
    const expected = { last: 0, pair: 1, stop: 3 }[scenario]
    assert.equal(ab.size, expected)
    assert.equal(num - ids.size, phase === 'after' ? 0 : expected)
    const meter = collectNativeReceipts('42')
    for (const l of links)
      meter.add({
        source: 'gateway',
        uid: 42,
        row: { ...l, provisional: true, msg: 'codex_native_link' },
      })
    for (const e of events)
      meter.add({ source: 'egress', uid: 42, row: { ...e, msg: 'codex_relay_timing' } })
    const reports = meter.report()
    assert.equal(reports.length, 1)
    const [observed] = reports
    const parentHints = dispatch.filter((x) => x.nativeRootHint)
    if (!observed.consistent)
      console.log(
        'NO_MATCH',
        JSON.stringify({
          model,
          scenario,
          phase,
          missing: linked.filter((x) => !x.request).map((x) => (x.member ? 'child' : 'root')),
          hintCount: hinted.length,
          rootCount: parentHints.length,
          terms: usage.map((e) => e.nativeResponseStatus),
          aborts: ab.size,
        }),
      )
    assert.equal(parentHints.length, 2)
    assert.ok(parentHints.every((x) => x.nativeRootHint === links[0].root && !x.nativeMemberHint))
    assert.ok(observed.consistent)
    assert.equal(observed.coverage, 'unknown')
    assert.equal(observed.billableTotal, null)
    assert.equal(observed.providerStopBilling, null)
    const parent = observed.members.find((x) => x.role === 'parent')
    const kids = observed.members.filter((x) => x.role === 'child')
    const diag = observed.members.reduce((n, r) => n + r.diagnosticMatches, 0)
    assert.equal(diag, num - ids.size)
    assert.equal(parent.observedTokens, scenario === 'stop' ? null : 204)
    assert.equal(parent.diagnosticMatches, scenario === 'stop' ? 1 : 0)
    assert.equal(kids.length, num - 2)
    assert.equal(
      observed.members.flatMap((x) => x.streams).filter((x) => x.upstream === 'completed').length,
      usage.length,
    )
    for (const kid of kids) {
      if (kid.cli === 'interrupted') {
        assert.deepEqual(kid.streams, [{ transportAbort: true, upstream: null }])
        assert.equal(kid.observedTokens, null)
      } else {
        assert.equal(kid.cli, 'completed')
        assert.equal(kid.observedTokens, 307)
        assert.equal(kid.cliAgrees, true)
      }
    }
    console.log(
      'METER',
      JSON.stringify({
        model,
        scenario,
        phase,
        direct: ids.size,
        diagnostic: diag,
        totalMatched: diag + ids.size,
        confirmedStreams: usage.length,
        interrupts: kids.filter((k) => k.cli === 'interrupted').length,
        billable: null,
      }),
    )
  },
}
// Importing the relay initializes its image library in this shared test
// process. Restore the original empty image environment before launching
// Codex. The worker still rejects every unexpected variable.
delete process.env.VIPSHOME
const { run } = await import(root + 'src/__tests__/codexManagedRunner.probe.mjs')
try {
  for (const model of ['gpt-6.3-astra', 'gpt-6.2-sol']) {
    for (const [scenario, timing] of [
      ['last', 'normal'],
      ['last', 'untyped'],
      ['pair', 'before'],
      ['pair', 'after'],
      ['stop', 'before'],
    ]) {
      rootId = undefined
      phase = timing
      links = []
      events = []
      sent = 0
      calls = 0
      await run(model, scenario, true, chain)
    }
  }
} finally {
  for (const s of [gw, egress]) {
    s.closeAllConnections()
    s.close()
  }
}
