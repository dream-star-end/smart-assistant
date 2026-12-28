// Offline diagnostic of the actual gateway path. No model, no user's HOME.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = await mkdtemp(join(tmpdir(), 'oc-memory-cases-'))
Object.assign(process.env, { HOME: home, OPENCLAUDE_HOME: home, OC_MEMORY_POLICY_HOME: home })
globalThis.fetch = async () => { throw Error('offline') }
const gateway = process.argv.includes('--compiled') ? '../../packages/gateway/dist/' : '../../packages/gateway/src/'
try {
  const { MemoryDir, MEMORY_FILE_RE, paths } = await import('@openclaude/storage')
  assert.equal(paths.home, home)
  const { AstraTurnRecall } = await import(`${gateway}engine/astraTurnRecall.js`)
  const { readTurnRecallIndex } = await import(`${gateway}assistant/contextPort.js`)
  const { contextAuthorities } = await import(`${gateway}contextAuthority.js`)
  const file = process.argv.includes('--workflow') ? 'workflow.json' :
    process.argv.includes('--holdout2') ? 'holdout2.json' :
    process.argv.includes('--holdout') ? 'holdout.json' : 'chinese.json'
  const { pairs, near, unrelated } = JSON.parse(await readFile(new URL(file, import.meta.url)))
  const dir = new MemoryDir('bench')
  await mkdir(dir.dirPath(), { recursive: true })
  for (const [i, [title, desc]] of pairs.entries()) {
    await writeFile(join(dir.dirPath(), `item-${i}.md`),
      `---\nname: ${title}\ndescription: ${desc}\ntype: feedback\n---\n${desc}`)
  }
  await dir.reconcileIndex()
  const background = process.argv.includes('--background')
  if (process.argv.includes('--warm')) {
    const { handleQmdEmbedLocal } = await import(`${gateway}qmdEmbedLocal.js`)
    const probe = await handleQmdEmbedLocal({method: 'POST', remoteAddress: '127.0.0.1', authorized: true,
      rawBody: JSON.stringify({kind: 'query', texts: ['offline warmup']})})
    assert.equal(probe.status, 200, 'local model required for --warm')
  }
  if (background || process.argv.includes('--warm')) {
    const sessionId = 'bench:prepare'
    const turn = contextAuthorities.beginTurn({ sessionId, agentId: 'bench', chatProjectId: null,
      promptPrivacyFingerprint: 'test', memoryPolicy: { allowed: true, reason: 'explicit_continuity' } })
    try { await readTurnRecallIndex(sessionId, '以前说过的偏好呢？', {}) } finally { turn.end() }
  }
  // Diagnostic pacing is between requests, never inside the delivery window.
  const paced = process.argv.includes('--paced')
  const { findTurnFile } = await import(`${gateway}turnSemantic.js`)
  const cases = { direct: pairs.map(p => p[2]), paraphrase: pairs.map(p => p[3]), near, unrelated, off: pairs.map(p => p[2]) }
  for (const [group, queries] of Object.entries(cases)) {
    for (const [i, query] of queries.entries()) {
      if (paced) await new Promise(resolve => setTimeout(resolve, 200))
      const sessionId = `bench:${group}${i}`
      const allowed = group !== 'off'
      const turn = contextAuthorities.beginTurn({
        sessionId, agentId: 'bench', chatProjectId: null, promptPrivacyFingerprint: 'test',
        memoryPolicy: { allowed, reason: allowed ? 'explicit_continuity' : 'explicit_ignore' },
      })
      const recall = new AstraTurnRecall(MEMORY_FILE_RE)
      let release
      try {
        const start = performance.now()
        const semantic = {}
        let lookupMs
        const lookup = async (...args) => {
          const t = performance.now()
          const hit = await findTurnFile(...args)
          lookupMs = Math.round(performance.now() - t)
          return hit
        }
        release = await recall.bind(query, allowed, () => readTurnRecallIndex(sessionId, query, semantic, lookup),
          { semantic, narrow: true, current: () => true, onProvided: () => {} })
        const prompt = recall.append('', { skills: [], directory: '' })
        const ms = Math.round((performance.now() - start) * 10) / 10
        const ids = [...prompt.matchAll(/\(memory\/item-(\d+)\.md\)/g)].map(m => Number(m[1]))
        const positive = group === 'direct' || group === 'paraphrase'
        const ok = positive ? ids.slice(0, 3).includes(i) : !ids.length
        console.log(JSON.stringify({ group, i, ids, ok, ms, lookupMs, semantic: !!semantic.file }))
        if (!allowed) assert.equal(prompt, '')
      } finally {
        release?.()
        turn.end()
      }
    }
  }
} finally {
  await rm(home, { recursive: true, force: true })
}
