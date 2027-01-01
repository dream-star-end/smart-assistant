import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { buildVideoAttachmentHint, formatSavedMediaPrompt } from '../mediaPrepare.js'
import type { SavedMedia } from '../types.js'

const sampleVideo: SavedMedia = {
  mediaIndex: 0,
  kind: 'video',
  name: 'clip.mp4',
  path: '/home/agent/.openclaude/uploads/clip.mp4',
  mimeType: 'video/mp4',
  sizeBytes: 1_048_576,
  sizeHint: '1.0MB',
}

describe('mediaPrepare video attachment hints', () => {
  test('guides codex to use video_understanding tools when available and fall back honestly otherwise', async () => {
    const prompt = await formatSavedMediaPrompt({
      text: '帮我看看这个视频',
      savedMedia: [sampleVideo],
      sessionKey: 'agent:main:webchat:dm:test',
      peerId: 'test',
      turnAuthority: { engine: 'codex' },
      runnerEngineId: 'ccb',
    })
    assert.match(prompt, /clip\.mp4/)
    assert.match(prompt, /video_understanding\.get_metadata/)
    assert.match(prompt, /video_understanding\.video_view/)
    assert.doesNotMatch(prompt, /当前没有视频理解工具/)
  })

  test('guides antigravity to use read_file VideoOptions when available', async () => {
    const prompt = await formatSavedMediaPrompt({
      text: '帮我看看这个视频',
      savedMedia: [sampleVideo],
      sessionKey: 'agent:main:webchat:dm:test',
      peerId: 'test',
      runnerEngineId: 'antigravity',
    })
    assert.match(prompt, /read_file/)
    assert.match(prompt, /VideoOptions/)
    assert.doesNotMatch(prompt, /当前没有视频理解工具/)
  })

  test('explicit selection wins over an incompatible authority and unknown engines never borrow a tool', async () => {
    const prompt = (engineId: string) => formatSavedMediaPrompt({
      text: '看看视频', savedMedia: [sampleVideo], sessionKey: 'agent:main:webchat:dm:test',
      peerId: 'test', engineId, turnAuthority: { engine: 'codex' }, runnerEngineId: 'codex',
    })
    const copy = await prompt('  Antigravity ')
    assert.match(copy, /oc-studio review-copy/)
    assert.doesNotMatch(copy, /video_understanding/)
    for (const id of ['future', ' ', 'constructor']) {
      assert.match(await prompt(id), /当前没有视频理解工具/)
    }
    assert.match(buildVideoAttachmentHint({ engineId: 'antigravity', assistant: true }), /当前没有视频理解工具/)
  })

  test('keeps no-video-tool fallback for non-video engines, omitted engine, and assistant orchestrator mode', async () => {
    for (const engineId of [undefined, 'ccb', 'grok', 'zcode', 'pi']) {
      const prompt = await formatSavedMediaPrompt({
        text: '看看视频',
        savedMedia: [sampleVideo],
        sessionKey: 'agent:main:webchat:dm:test',
        peerId: 'test',
        engineId,
      })
      assert.match(prompt, /当前没有视频理解工具/)
    }

    assert.match(
      buildVideoAttachmentHint({ engineId: 'codex', assistant: true }),
      /当前没有视频理解工具/,
    )
  })
})
