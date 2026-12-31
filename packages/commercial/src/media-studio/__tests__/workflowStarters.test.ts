import assert from 'node:assert/strict'
import { test } from 'node:test'
import { validateAudioNode, workflowMusicRoute } from '../workflow/audioNodes.js'
import { musicRequest } from '../workflow/nodeRequests.js'
import { builtinTemplatesFor, BUILTIN_WORKFLOW_TEMPLATES, findBuiltinTemplate } from '../workflow/templates.js'
import { type WorkflowNode, WORKFLOW_NODE_SPECS, validateWorkflowDag } from '../workflow/types.js'
import type { CreativeRunner } from '../orchestrator/creativeRunner.js'

const shared = { sharedAudio: true, audioReady: true, apiMusicReady: false, subscriptionMusic: false,
  engine: true, edge: false, sfx: false, upscale: true }
const creative: CreativeRunner = {
  allowed: id => id !== 'disabled',
  capabilities: id => ({ ...shared, subscriptionMusic: id === 'with-flow' }),
  run: async () => assert.fail('template preflight must never invoke a provider'),
}

test('starters project actual capabilities without mutating other users or selecting another paid service', () => {
  const original = JSON.stringify(BUILTIN_WORKFLOW_TEMPLATES)
  for (const uid of ['with-flow', 'without-flow', 'disabled']) {
    const starters = builtinTemplatesFor(uid, creative)
    assert.equal(starters.length, 5)
    assert.equal(findBuiltinTemplate(starters, '单图→4K 动态大片')?.id, 'builtin-image-to-cinema')
    assert.equal(findBuiltinTemplate(starters, '双模型并行出图对比')?.id, 'builtin-ab-compare')
    assert.equal(findBuiltinTemplate(starters, '口播配音 + 字幕卡点 MV')?.id, 'builtin-voice-mv')
    for (const t of starters) {
      const { nodes, edges } = t.graph
      assert.deepEqual(validateWorkflowDag(nodes.map(n => ({ id: n.refId, kind: n.kind })), edges.map(e => ({
        sourceNodeId: e.sourceRef, sourcePort: e.sourcePort, targetNodeId: e.targetRef, targetPort: e.targetPort,
      }))).ok, true)
      const cut = nodes.find(n => n.kind === 'compose_cut')
      if (cut?.config.subtitles === 'burn') {
        assert.ok(edges.some(e => e.targetRef === cut.refId && e.targetPort === 'cues' &&
          nodes.some(n => n.refId === e.sourceRef && n.kind === 'proc_stt')))
      }
      if (uid === 'disabled') assert.equal(nodes.some(n => n.kind === 'proc_stt'), false)
      if (t.id === 'builtin-short-film' || t.id === 'builtin-image-to-cinema') {
        const music = nodes.find(n => n.refId === 'bgm1')!
        if (uid === 'with-flow') {
          assert.equal(music.kind, 'gen_music')
          assert.equal(music.config.channel, 'flow-music')
        } else {
          assert.equal(music.kind, 'source_music')
          assert.equal(music.config.optional, true)
          assert.equal(music.config.trackId, '')
          assert.match(t.description, /默认无配乐/)
        }
      }
      if (t.id === 'builtin-image-to-cinema') {
        assert.match(t.name, /4K 首帧.*1080p 成片/)
        assert.equal(cut?.config.resolution, '1080p')
      }
      if (t.id === 'builtin-ab-compare') {
        assert.match(t.description, /默认同模型/)
        assert.equal(nodes.find(n => n.kind === 'compare_select')?.config.selectedSlot, '')
      }
    }
  }
  assert.equal(WORKFLOW_NODE_SPECS.compare_select.defaultConfig.selectedSlot, '')
  assert.equal(JSON.stringify(BUILTIN_WORKFLOW_TEMPLATES), original)
})

test('preflight and request generation agree on music route, including legacy Lyria alias', () => {
  const node: WorkflowNode = {
    kind: 'gen_music', config: { channel: 'lyria', prompt: 'test' },
    id: 'music', projectId: 'test', label: '配乐', position: { x: 0, y: 0 },
    status: 'idle', stale: false, activeTakeId: null, outputData: null, lastError: null,
    progress: 0, progressLabel: '', groupId: null, createdAt: '', updatedAt: '',
  }
  assert.throws(() => validateAudioNode(node, false, creative, 'with-flow'), /未配置/)
  assert.throws(() => musicRequest(node, 'test', creative.capabilities('with-flow')), /未配置/)
  const api = { ...shared, subscriptionMusic: true, apiMusicReady: true }
  assert.deepEqual(workflowMusicRoute('lyria', api), { channel: 'api' })
  assert.deepEqual(workflowMusicRoute('api', api), { channel: 'api' })
  assert.deepEqual(workflowMusicRoute('flow-music', api), { channel: 'flow-music' })
  assert.equal(workflowMusicRoute('unknown', api), null)
  assert.equal(workflowMusicRoute('flow-music', shared), null)
  assert.equal(workflowMusicRoute('api', shared), null)
  assert.deepEqual(workflowMusicRoute('lyria', { ...shared, sharedAudio: false }), { channel: undefined })
})
