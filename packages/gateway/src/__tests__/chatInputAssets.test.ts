import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, beforeEach, describe, it } from 'node:test'

const tmpHome = mkdtempSync(join(tmpdir(), 'oc-chat-input-assets-'))
process.env.OPENCLAUDE_HOME = tmpHome

const { closeSessionsDb, createChatProject, getSessionsDb, listProjectAssets } = await import(
  '@openclaude/storage'
)
const { collectSessionInputAssets } = await import('../projectAssetCollector.js')

const DIGEST_1 = '1'.repeat(64)
const DIGEST_2 = '2'.repeat(64)

const { GatewayRuntimeState } = await import('../gatewayRuntimeState.js')
GatewayRuntimeState.installFeaturePorts()

describe('collectSessionInputAssets (standalone gateway)', () => {
  before(async () => {
    await getSessionsDb()
  })

  beforeEach(async () => {
    const db = await getSessionsDb()
    db.exec('DELETE FROM project_assets')
    db.exec('DELETE FROM chat_projects')
  })

  after(async () => {
    await closeSessionsDb()
    rmSync(tmpHome, { recursive: true, force: true })
  })

  it('registers kind=file chat attachments in local store, skips images, and deduplicates by digest', async () => {
    const proj = await createChatProject('user-1', { name: '研究项目' })
    assert.equal(proj.ok, true)
    if (!proj.ok) return

    await collectSessionInputAssets({
      userId: 'user-1',
      sessionId: 'sess-local-1',
      chatProjectId: proj.project.id,
      env: {},
      savedMedia: [
        {
          kind: 'image',
          path: join(tmpHome, 'uploads', `${DIGEST_1}.png`),
          name: 'screenshot.png',
          mimeType: 'image/png',
          url: `/api/media/${DIGEST_1}.png`,
          sizeBytes: 1200,
        },
        {
          kind: 'file',
          path: join(tmpHome, 'uploads', `${DIGEST_1}.pdf`),
          name: '论文草稿.pdf',
          mimeType: 'application/pdf',
          url: `/api/media/${DIGEST_1}.pdf`,
          sizeBytes: 4096,
        },
        {
          kind: 'file',
          path: join(tmpHome, 'uploads', `${DIGEST_1}.pdf`),
          name: '论文草稿-重复.pdf',
          mimeType: 'application/pdf',
          url: `/api/media/${DIGEST_1}.pdf`,
          sizeBytes: 4096,
        },
      ],
    })

    const assets = await listProjectAssets('user-1', { projectId: proj.project.id })
    assert.equal(assets.length, 1)
    assert.equal(assets[0]!.source, 'upload')
    assert.equal(assets[0]!.sessionId, 'sess-local-1')
    assert.equal(assets[0]!.name, '论文草稿.pdf')
    assert.equal(assets[0]!.digest, DIGEST_1)
    assert.equal(assets[0]!.sizeBytes, 4096)
  })

  it('skips local registration when running in container mode (viaMaster=true)', async () => {
    await collectSessionInputAssets({
      userId: 'user-1',
      sessionId: 'sess-container-1',
      env: {
        OPENCLAUDE_V3_MASTER_BASE_URL: 'http://master.local',
        OPENCLAUDE_V3_CONTAINER_TOKEN: 'tok',
      },
      savedMedia: [
        {
          kind: 'file',
          path: join(tmpHome, 'uploads', `${DIGEST_2}.md`),
          name: 'readme.md',
          mimeType: 'text/markdown',
          url: `/api/media/${DIGEST_2}.md`,
          sizeBytes: 512,
        },
      ],
    })

    const assets = await listProjectAssets('user-1')
    assert.equal(assets.length, 0)
  })
})
