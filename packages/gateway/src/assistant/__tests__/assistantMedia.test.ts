import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { paths } from '@openclaude/storage'
import { ccbStdinUserContent } from '../../ccbNativeCompaction.js'
import { getEngineCapabilities } from '../../engine/engineAdapter.js'
import { extractPiPromptInput } from '../../engine/piHelpers.js'
import { prepareAssistantMedia } from '../../inbound/assistantMedia.js'
import { formatSavedMediaPrompt } from '../../inbound/mediaPrepare.js'
import { prepareSwarmAndTurnPayload } from '../../inbound/turnPreamble.js'
import type { SavedMedia } from '../../inbound/types.js'
import { registerAssistantPromptProjector } from '../../promptSlots.js'
import { disableAssistantOrchestratorSession, enableAssistantOrchestratorSession } from '../orchestratorGuard.js'
import { assistantPromptProjector } from '../promptProjector.js'

const sessionKey = 'agent:main:webchat:dm:assistant-image-test'
const peerId = 'assistant-image-test'
const native = { capabilities: getEngineCapabilities('codex')! }
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR9sAAAAASUVORK5CYII='

async function fixture(t: TestContext) {
  const old = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
  process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1'
  enableAssistantOrchestratorSession(sessionKey)
  registerAssistantPromptProjector(key => assistantPromptProjector(key, true))
  t.after(() => {
    registerAssistantPromptProjector(null)
    disableAssistantOrchestratorSession(sessionKey)
    if (old === undefined) delete process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
    else process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = old
  })
  await mkdir(paths.uploadsDir, { recursive: true })
  const dir = await mkdtemp(join(paths.uploadsDir, 'assistant-media-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const image: SavedMedia = { name: 'photo.png', path: join(dir, 'photo.png'), mediaIndex: 0,
    kind: 'image', mimeType: 'image/png', sizeHint: '68B', sizeBytes: 68 }
  await writeFile(image.path, Buffer.from(png, 'base64'))
  return { dir, image }
}

test('personal photo and small table reach the model together, without a Read instruction or inline bytes in text', async t => {
  const { dir, image } = await fixture(t)
  const csv = { ...image, path: join(dir, 'rows.csv'), mediaIndex: 1, name: 'rows.csv', kind: 'file', mimeType: 'text/csv' }
  await writeFile(csv.path, '月份,收入\n三月,240')
  const savedMedia = [image, csv]
  const text = '比较图和表格'
  const assistantMedia = prepareAssistantMedia(sessionKey, savedMedia, native)
  const finalText = await formatSavedMediaPrompt({ text, savedMedia, sessionKey, peerId, assistantMedia })
  assert.match(finalText, /三月,240/)
  assert.match(finalText, /直接作答/)
  assert.doesNotMatch(finalText, /Read|iVBOR|Grep/)
  const { payload } = await prepareSwarmAndTurnPayload({
    host: {} as never, frame: {} as never, agent: { id: 'main' } as never, session: {} as never, sessionKey,
    finalText, rawUserText: text, safeEffortLevel: undefined, turnAuthority: undefined,
    savedMedia, assistantImages: assistantMedia?.images,
    swarmCtx: { effectiveModelForSwarm: undefined, isAntigravityTurn: false, isRemoteAntigravity: false,
      boundSwarmConversationId: undefined, effectiveSwarmMode: false, swarmRequested: false,
      isAntigravitySwarmActive: false, effectiveCollabMode: 'solo', teamMode: false },
  })
  assert.deepEqual(ccbStdinUserContent(payload), [{ type: 'text', text: finalText },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } }])
  assert.deepEqual(extractPiPromptInput(payload).images, [{ type: 'image', mimeType: 'image/png', data: png }])
  assert.equal(prepareAssistantMedia(sessionKey, [], native), undefined)
  assert.equal(prepareAssistantMedia('ordinary', [image], native), undefined)
  process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '0'
  assert.equal(prepareAssistantMedia(sessionKey, [image], native), undefined)
  assert.match(await formatSavedMediaPrompt({ text, savedMedia: [image], sessionKey, peerId }), /Read/)
})

test('unsupported, symlinked and mismatched images are marked missing, never sent as pixels', async t => {
  const { dir, image } = await fixture(t)
  const link = join(dir, 'link.png')
  await symlink(image.path, link)
  const rejected = prepareAssistantMedia(sessionKey, [
    { ...image, path: link }, { ...image, mimeType: 'image/jpeg' }, { ...image, path: '/outside.png' },
  ], native)
  assert.deepEqual(rejected?.images, [])
  assert.match(rejected!.hint, /未附入/)
  const unsupported = prepareAssistantMedia(sessionKey, [image], { capabilities: getEngineCapabilities('antigravity')! })
  assert.deepEqual(unsupported?.images, [])
  assert.match(unsupported!.hint, /不支持图片输入/)
})
