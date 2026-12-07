/**
 * Gateway GET /api/skills/:name?file=<rel> binary & large-file protection test (OCV5-997).
 * Run: npx tsx --test packages/gateway/src/__tests__/skillFileRead.test.ts
 */
import * as assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

const home = await mkdtemp(join(tmpdir(), 'oc-gw-skill-file-'))
process.env.OPENCLAUDE_HOME = home

const { MAX_SKILL_FILE_READ_BYTES, paths } = await import('@openclaude/storage')
const { handleUserSkillItem } = await import('../skillHandlers.js')

function mockHost() {
  let statusCode = 0
  let body: unknown = null
  const host = {
    syncMarketplaceHubForManagement: async () => {},
    sendJson: (_res: ServerResponse, status: number, payload: unknown) => {
      statusCode = status
      body = payload
    },
    sendError: (_res: ServerResponse, status: number, message: string) => {
      statusCode = status
      body = { error: message }
    },
  }
  return {
    host,
    result: () => ({ status: statusCode, body }),
  }
}

describe('handleUserSkillItem GET ?file= binary & size guard (OCV5-997)', () => {
  it('returns isBinary for binary files, truncated for oversized text, and full content for normal text', async () => {
    const skillDir = join(paths.sharedSkillsDir, 'demo-files')
    await mkdir(join(skillDir, 'assets'), { recursive: true })
    await mkdir(join(skillDir, 'references'), { recursive: true })
    await writeFile(
      join(skillDir, 'SKILL.md'),
      '---\nname: demo-files\ndescription: "demo"\n---\n\nhello\n',
      'utf-8',
    )
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    await writeFile(join(skillDir, 'assets', 'icon.png'), png)
    const huge = 'a'.repeat(MAX_SKILL_FILE_READ_BYTES + 2048)
    await writeFile(join(skillDir, 'references', 'huge.txt'), huge, 'utf-8')
    await writeFile(join(skillDir, 'references', 'small.md'), '# ok\n', 'utf-8')

    // 1) Binary file (.png)
    const h1 = mockHost()
    await handleUserSkillItem.call(
      h1.host as never,
      { method: 'GET', url: '/api/skills/demo-files?file=assets/icon.png' } as IncomingMessage,
      {} as ServerResponse,
      'demo-files',
    )
    assert.equal(h1.result().status, 200)
    assert.deepEqual(h1.result().body, {
      path: 'assets/icon.png',
      content: '',
      size: png.length,
      isBinary: true,
    })

    // 2) Oversized text file (> 512KB)
    const h2 = mockHost()
    await handleUserSkillItem.call(
      h2.host as never,
      { method: 'GET', url: '/api/skills/demo-files?file=references/huge.txt' } as IncomingMessage,
      {} as ServerResponse,
      'demo-files',
    )
    assert.equal(h2.result().status, 200)
    const body2 = h2.result().body as {
      path: string
      content: string
      size: number
      truncated?: boolean
      isBinary?: boolean
    }
    assert.equal(body2.path, 'references/huge.txt')
    assert.equal(body2.size, huge.length)
    assert.equal(body2.truncated, true)
    assert.equal(body2.isBinary, undefined)
    assert.equal(body2.content.length, MAX_SKILL_FILE_READ_BYTES)

    // 3) Normal text file
    const h3 = mockHost()
    await handleUserSkillItem.call(
      h3.host as never,
      { method: 'GET', url: '/api/skills/demo-files?file=references/small.md' } as IncomingMessage,
      {} as ServerResponse,
      'demo-files',
    )
    assert.equal(h3.result().status, 200)
    assert.deepEqual(h3.result().body, {
      path: 'references/small.md',
      content: '# ok\n',
      size: 5,
    })
  })
})
