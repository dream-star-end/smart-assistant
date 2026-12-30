import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import type { AgentSession } from '../../sessionTypes.js'
import type { ExtendedInboundMessage, ExtractedTurnOptions, SavedMedia } from '../types.js'

const home = await mkdtemp(join(tmpdir(), 'oc-audio-input-'))
const original = { OPENCLAUDE_HOME: process.env.OPENCLAUDE_HOME, OC_SELFHOST_ENGINE_LOCAL_TURNS: process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS }
process.env.OPENCLAUDE_HOME = home
process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1'
const { paths } = await import('@openclaude/storage')
const { userSentTurnFrames } = await import('../../contracts/routeWireFrames.js')
const { CODEX_AUDIO_MAX_BYTES, inlineAudioUrls } = await import('../../engine/codexAudioInput.js')
const { prepareCodexAudio } = await import('../codexAudio.js')
const { formatSavedMediaPrompt } = await import('../mediaPrepare.js')
const { prepareSwarmAndTurnPayload } = await import('../turnPreamble.js')
const { registerAssistantOrchestratorChecker } = await import('../../engine/assistantOrchestratorHook.js')
await mkdir(paths.uploadsDir, { recursive: true })
after(async () => {
  for (const [k, v] of Object.entries(original)) {
    if (v === undefined) Reflect.deleteProperty(process.env, k)
    else process.env[k] = v
  }
  await rm(home, { recursive: true, force: true })
})

function wav(size = 3200) {
  const b = Buffer.alloc(44 + size)
  b.write('RIFF'); b.writeUInt32LE(b.length - 8, 4); b.write('WAVEfmt ', 8)
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22)
  b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28); b.writeUInt16LE(2, 32)
  b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(size, 40)
  return b
}

async function saved(name: string, data: Buffer, mediaIndex = 0): Promise<SavedMedia> {
  const path = join(paths.uploadsDir, name)
  await writeFile(path, data)
  return { name, path, url: '/api/media/' + name, mediaIndex, kind: 'audio', sizeBytes: data.length, mimeType: 'audio/wav', sizeHint: 'test' }
}

const sessionKey = 'agent:main:webchat:dm:fixture'
function admission(files: SavedMedia[]) {
  const frame: ExtendedInboundMessage = {
    type: 'inbound.message', channel: 'webchat', peer: { kind: 'dm', id: 'fixture' },
    content: { text: '分析声音', media: files.map(f => ({ kind: 'audio', mimeType: f.mimeType, url: f.url })) },
    ts: 1, clientMessageId: 'msg-1', idempotencyKey: 'web:msg-1:0',
  }
  userSentTurnFrames.add(frame)
  return {
    frame, model: 'gpt-6.3-astra-1m', saved: files,
    turnOpts: { inboundCollabMode: 'solo', safeCodexRoute: { requiresOpenaiAuth: true } } as ExtractedTurnOptions,
    session: { sessionKey, agentId: 'main', executionTarget: { kind: 'local' }, runner: { engineId: 'codex' } } as AgentSession,
  }
}

test('one ordinary local upload becomes a structured audio block, never prompt text', async () => {
  const raw = wav()
  const input = admission([await saved('voice.wav', raw)])
  const media = await prepareCodexAudio(input)
  assert.ok(media)
  assert.equal(media.blocks.length, 1)
  const finalText = await formatSavedMediaPrompt({
    text: '分析声音', savedMedia: input.saved, sessionKey, peerId: 'fixture', audioHints: media.hints,
  })
  assert.match(finalText, /第 1 段原声/)
  assert.ok(!finalText.includes(raw.toString('base64')))
  const result = await prepareSwarmAndTurnPayload({
    host: {} as never, agent: { id: 'main' } as never, session: input.session, sessionKey,
    frame: input.frame, finalText, rawUserText: '分析声音', safeEffortLevel: undefined,
    turnAuthority: undefined, savedMedia: input.saved, codexAudio: media.blocks,
    swarmCtx: { effectiveModelForSwarm: input.model, isAntigravityTurn: false, isRemoteAntigravity: false,
      boundSwarmConversationId: undefined, effectiveSwarmMode: false, swarmRequested: false,
      isAntigravitySwarmActive: false, effectiveCollabMode: 'solo', teamMode: false },
  })
  assert.equal(result.finalText, finalText)
  assert.deepEqual(inlineAudioUrls(result.payload), ['data:audio/wav;base64,' + raw.toString('base64')])
})

test('rejects unsupported engines, routes, synthetic frames, remote and restricted sessions', async () => {
  const i = admission([await saved('guard.wav', wav())])
  for (const variant of [
    { model: 'gpt-6.2-astra' }, { frame: { ...i.frame } },
    { turnOpts: { ...i.turnOpts, safeCodexRoute: null } },
    { turnOpts: { ...i.turnOpts, safeCodexRoute: { requiresOpenaiAuth: false } } },
    { turnOpts: { ...i.turnOpts, inboundCollabMode: 'advisor' as const } },
    { session: { ...i.session, executionTarget: { kind: 'remote' } } as AgentSession },
    { session: { ...i.session, parentSessionKey: 'parent' } },
    { session: { ...i.session, runner: { engineId: 'ccb' } } as AgentSession },
    { session: { ...i.session, runner: { engineId: 'codex', executionBackend: { kind: 'remote-driver-v4' } } } as AgentSession },
  ]) assert.equal(await prepareCodexAudio({ ...i, ...variant }), undefined)
  registerAssistantOrchestratorChecker(() => true)
  try { assert.equal(await prepareCodexAudio(i), undefined) } finally { registerAssistantOrchestratorChecker(null) }
  process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '0'
  try { assert.equal(await prepareCodexAudio(i), undefined) } finally { process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1' }
})

test('rejects symlinks and malformed, mismatched or oversize files while preserving later valid audio', async () => {
  const f = await saved('first.wav', wav())
  const link = join(paths.uploadsDir, 'alias.wav')
  await symlink(f.path, link)
  const data = await prepareCodexAudio(admission([
    { ...f, path: link, url: '/api/media/alias.wav' },
    { ...f, url: '/api/media/alias.wav', mediaIndex: 1 },
    { ...f, path: join(home, 'elsewhere.wav'), mediaIndex: 2 },
    await saved('broken.wav', wav().subarray(0, 54), 3),
    { ...f, mimeType: 'audio/aac', mediaIndex: 4 },
    await saved('too-large.wav', wav(CODEX_AUDIO_MAX_BYTES), 5),
    { ...f, mediaIndex: 6 },
  ]))
  assert.equal(data?.blocks.length, 1)
  for (let index = 0; index < 6; index++) assert.match(data?.hints.get(index) ?? '', /未附入/)
  assert.match(data?.hints.get(6) ?? '', /第 1 段/)
})

test('the count and bytes are cumulative across the turn; unsupported channels retain the STT hint', async () => {
  const file = await saved('budget.wav', wav())
  const many = Array.from({ length: 4 }, (_, mediaIndex) => ({ ...file, mediaIndex }))
  assert.equal((await prepareCodexAudio(admission(many)))?.blocks.length, 3)
  const big = await saved('several.wav', wav(CODEX_AUDIO_MAX_BYTES / 2))
  assert.equal((await prepareCodexAudio(admission([big, { ...big, mediaIndex: 1 }])))?.blocks.length, 1)
  const text = await formatSavedMediaPrompt({ text: 'old', savedMedia: [file], sessionKey, peerId: 'fixture' })
  assert.match(text, /如果有 STT/)
})
