import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { PromptPrivacyPolicy } from '@openclaude/protocol'
import type { OpenClaudeConfig } from '@openclaude/storage'
import type { AgentSession } from '../sessionTypes.js'

test('local Antigravity: fresh consent governs resumed stdin, including warm withdrawal and regrant', async t => {
  const home = mkdtempSync(join(tmpdir(), 'oc-agy-consent-'))
  const sessionId = randomUUID()
  const sessionKey = `agent:main:webchat:dm:${sessionId}`
  const nickname = 'SYNTH_PROFILE_ONLY'
  const on: PromptPrivacyPolicy = { schemaVersion: 1, profile: { sessionId, nickname } }
  const off: PromptPrivacyPolicy = { schemaVersion: 1, profile: null }
  let policy = on
  let reads = 0
  const master = createServer((req, res) => {
    if (!req.url?.startsWith('/internal/v3/platform-prompt-slots')) {
      res.writeHead(404).end()
      return
    }
    reads++
    res.end(JSON.stringify({ slots: [], promptPolicy: policy }))
  })
  await new Promise<void>(resolve => master.listen(0, '127.0.0.1', resolve))
  const address = master.address()
  assert.ok(address && typeof address !== 'string')
  const env = {
    OPENCLAUDE_HOME: home, OPENCLAUDE_V3_MASTER_BASE_URL: `http://127.0.0.1:${address.port}`,
    OPENCLAUDE_V3_CONTAINER_TOKEN: 'synthetic-only', OC_USER_ID: '3',
  }
  for (const [name, value] of Object.entries(env)) {
    const prior = process.env[name]
    process.env[name] = value
    t.after(() => {
      if (prior === undefined) Reflect.deleteProperty(process.env, name)
      else process.env[name] = prior
    })
  }
  t.after(async () => {
    master.closeAllConnections()
    await new Promise<void>(resolve => master.close(() => resolve()))
    rmSync(home, { recursive: true, force: true })
  })
  const { AntigravityAdapter } = await import('../engine/antigravityAdapter.js')
  const { readRunnerPromptRevision } = await import('../executionInputs.js')
  const { promptPrivacyFingerprint } = await import('../contracts/enginePromptPrivacy.js')
  const { clearRunnerPromptPrivacy } = await import('../engine/runnerPromptConsent.js')
  const { restartRunnerForConfigChange } = await import('../engine/runnerConfigRestart.js')
  const runner = new AntigravityAdapter({
    agentId: 'main', peerId: sessionId, sessionId, sessionKey, agentBaseDir: home,
    config: { auth: {}, gateway: { port: 0 }, mcpServers: [] } as unknown as OpenClaudeConfig,
    model: 'antigravity-gemini-4-carbon', resumeSessionId: randomUUID(),
  })
  const session = { runner, peerId: sessionId, sessionKey } as unknown as AgentSession
  // Exercise the actual cache + serializer, stopping immediately before the CLI boundary.
  // A resumed session without a prior injection record requires a full prefix.
  const surface = runner as unknown as {
    composePlatformContent: (typeof runner)['composePlatformContent']
    prepareBoundedTurnLine: (typeof runner)['prepareBoundedTurnLine']
  }
  const once = async (proof: string | false) => {
    const revision = readRunnerPromptRevision(session, () => {}, { scope: 'test', privacy: proof, intelligentUi: false })
    const [changed] = await revision.pending
    try {
      if (changed) {
        await restartRunnerForConfigChange(runner)
        revision.assertPrivacyStopped()
      }
      const composed = await surface.composePlatformContent(null, [], {
        cwd: home, agentBaseDir: home, source: 'default', sessionRepoOverlay: false,
      })
      const line = await surface.prepareBoundedTurnLine(
        { params: { input: 'continue', onEvent() {} } } as never,
        { root: join(home, 'agy') } as never, composed, home, false,
      )
      const text = JSON.parse(line).message.content as string
      assert.ok(text.includes('continue'))
      return { changed, visible: text.includes(nickname), reads }
    } finally {
      clearRunnerPromptPrivacy(runner)
    }
  }
  const allowed = promptPrivacyFingerprint(on, sessionId)
  assert.equal((await once(allowed)).visible, true)
  const warm = await once(allowed)
  assert.equal(warm.visible, true)
  assert.deepEqual(await once(allowed), { ...warm, changed: false })
  policy = off
  const revoked = await once(false)
  assert.equal(revoked.visible, false)
  assert.deepEqual(await once(false), { ...revoked, changed: false })
  policy = on
  assert.equal((await once(allowed)).visible, true)
  // Even if the general slots read still contains a nickname, the turn proof wins.
  assert.equal((await once(false)).visible, false)
  policy = { schemaVersion: 1, profile: { sessionId: 'other-chat', nickname } }
  assert.equal((await once(allowed)).visible, false)
})
