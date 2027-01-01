import './fixtures/isolatedGatewayHome.js'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { MemoryDir } from '@openclaude/storage'
import { readTurnRecallIndex } from '../assistant/contextPort.js'
import { contextAuthorities } from '../contextAuthority.js'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import type { AutoDreamDeps } from '../autoDream.js'
import { createDreamService } from '../autoDreamGatewayServices.js'

test('a factual question is not an invitation to inject a related personal preference', async () => {
  const agentId = 'quiet'
  const dir = new MemoryDir(agentId)
  await mkdir(dir.dirPath(), { recursive: true })
  for (const [file, name, type] of [['filter', '家用净水器选购', 'feedback'], ['router', '家庭网络故障', 'project'], ['doc', 'DOC-331', 'user']]) {
    await writeFile(join(dir.dirPath(), `${file}.md`),
      `---\nname: ${name}\ndescription: 测试要点\ntype: ${type}\n---\n一条测试记录`)
  }
  await dir.reconcileIndex()
  async function read(query: string) {
    const sessionId = 'quiet:direct'
    const turn = contextAuthorities.beginTurn({
      sessionId, agentId, chatProjectId: null, promptPrivacyFingerprint: 'test',
      memoryPolicy: { allowed: true, reason: 'explicit_continuity' },
    })
    try { return await readTurnRecallIndex(sessionId, query) ?? '' } finally { turn.end() }
  }
  for (const query of [
    '家用净水器为什么需要换滤芯？', '家用净水器出水慢怎么排查？', '家用净水器用了什么原理？',
    '家用净水器和软水器有什么区别？', '家用净水器额定流量如何换算成每小时的出水量？',
  ])
    assert.doesNotMatch(await read(query), /filter\.md/, query)
  for (const query of ['我之前的家用净水器选购标准是什么？', '帮我选家用净水器', '家用净水器选购', '我的家用净水器选购偏好跟原来有什么区别？'])
    assert.match(await read(query), /filter\.md/, query)
  assert.match(await read('家庭网络为什么会频繁掉线？'), /router\.md/)
  assert.match(await read('为什么要停用 DOC-331？'), /doc\.md/)
})

test('default automatic learning never posts a receipt to the inbox', async t => {
  let posts = 0
  const server = createServer((_, response) => { posts++; response.end('{}') })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close() })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const env = process.env
  const base = env.OPENCLAUDE_V3_MASTER_BASE_URL
  const token = env.OPENCLAUDE_V3_CONTAINER_TOKEN
  try {
    env.OPENCLAUDE_V3_MASTER_BASE_URL = `http://127.0.0.1:${addr.port}`
    env.OPENCLAUDE_V3_CONTAINER_TOKEN = 'fixture'
    const service = createDreamService({
      runModel: async () => '', inflightSurface: () => undefined, log: () => {}, indexMedia: () => {},
    })
    const { notifyResult: notify } = service as unknown as Required<Pick<AutoDreamDeps, 'notifyResult'>>
    await notify({
      status: 'success', finishedAt: new Date().toISOString(), sessionsReviewed: 1,
      summary: 'test', created: [], updated: [], deleted: [],
    })
    assert.equal(posts, 0)
  } finally {
    if (base === undefined) Reflect.deleteProperty(env, 'OPENCLAUDE_V3_MASTER_BASE_URL')
    else env.OPENCLAUDE_V3_MASTER_BASE_URL = base
    if (token === undefined) Reflect.deleteProperty(env, 'OPENCLAUDE_V3_CONTAINER_TOKEN')
    else env.OPENCLAUDE_V3_CONTAINER_TOKEN = token
  }
})
