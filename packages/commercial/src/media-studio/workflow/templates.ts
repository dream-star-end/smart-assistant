// OCV5-1378 Built-in Media Studio starter workflow templates.

import type { CreativeRunner } from '../orchestrator/creativeRunner.js'
import { workflowMusicRoute } from './audioNodes.js'
import type { WorkflowTemplate } from './types.js'

export const BUILTIN_WORKFLOW_TEMPLATES: readonly WorkflowTemplate[] = [
  {
    id: 'builtin-short-film',
    name: '短视频全流程',
    description: '双镜头图生视频，含旁白、自动字幕与 Flow 原创配乐',
    category: 'video',
    builtin: true,
    graph: {
      nodes: [
        {
          refId: 'p1',
          kind: 'source_prompt',
          label: '镜头 01 剧本',
          position: { x: 40, y: 40 },
          config: { text: '电影级冷暖对比灯光，雨夜霓虹街角，特写镜头缓慢推近', role: 'prompt' },
        },
        {
          refId: 'p2',
          kind: 'source_prompt',
          label: '镜头 02 剧本',
          position: { x: 40, y: 310 },
          config: { text: '中景跟拍主角推开咖啡馆木门，暖光倾泻而出，浅景深', role: 'prompt' },
        },
        {
          refId: 'p_vo',
          kind: 'source_prompt',
          label: '旁白台词',
          position: { x: 40, y: 580 },
          config: { text: '城市在雨夜里慢了下来，而故事才刚刚开始。', role: 'line' },
        },
        {
          refId: 'img1',
          kind: 'gen_image',
          label: '镜头 01 首帧',
          position: { x: 380, y: 40 },
          config: { prompt: '', aspect: '16:9', mode: 't2i' },
        },
        {
          refId: 'img2',
          kind: 'gen_image',
          label: '镜头 02 首帧',
          position: { x: 380, y: 310 },
          config: { prompt: '', aspect: '16:9', mode: 't2i' },
        },
        {
          refId: 'vid1',
          kind: 'gen_video',
          label: '镜头 01 视频',
          position: { x: 740, y: 40 },
          config: { prompt: '缓慢推镜头，细雨反光流动', aspect: '16:9', durationSec: 5, mode: 'i2v' },
        },
        {
          refId: 'vid2',
          kind: 'gen_video',
          label: '镜头 02 视频',
          position: { x: 740, y: 310 },
          config: { prompt: '稳定跟拍，门铃轻晃，暖光自然过渡', aspect: '16:9', durationSec: 5, mode: 'i2v' },
        },
        {
          refId: 'tts1',
          kind: 'gen_tts',
          label: '情绪旁白配音',
          position: { x: 380, y: 580 },
          config: { text: '', channel: 'minimax', speed: 1 },
        },
        {
          refId: 'stt1',
          kind: 'proc_stt',
          label: '旁白字幕',
          position: { x: 740, y: 580 },
          config: { language: 'zh' },
        },
        {
          refId: 'bgm1',
          kind: 'gen_music',
          label: '氛围配乐',
          position: { x: 740, y: 850 },
          config: { prompt: '温暖克制的独立电影钢琴与大提琴配乐', instrumental: true, bpm: 84, channel: 'flow-music' },
        },
        {
          refId: 'cut1',
          kind: 'compose_cut',
          label: '成片合成导出',
          position: { x: 1120, y: 280 },
          config: { resolution: '1080p', subtitles: 'burn', ducking: true },
        },
      ],
      edges: [
        { sourceRef: 'p1', sourcePort: 'text', targetRef: 'img1', targetPort: 'text' },
        { sourceRef: 'p2', sourcePort: 'text', targetRef: 'img2', targetPort: 'text' },
        { sourceRef: 'img1', sourcePort: 'image', targetRef: 'vid1', targetPort: 'image' },
        { sourceRef: 'img2', sourcePort: 'image', targetRef: 'vid2', targetPort: 'image' },
        { sourceRef: 'p_vo', sourcePort: 'text', targetRef: 'tts1', targetPort: 'text' },
        { sourceRef: 'vid1', sourcePort: 'video', targetRef: 'cut1', targetPort: 'video' },
        { sourceRef: 'vid2', sourcePort: 'video', targetRef: 'cut1', targetPort: 'video' },
        { sourceRef: 'tts1', sourcePort: 'audio', targetRef: 'stt1', targetPort: 'audio' },
        { sourceRef: 'stt1', sourcePort: 'cues', targetRef: 'cut1', targetPort: 'cues' },
        { sourceRef: 'tts1', sourcePort: 'audio', targetRef: 'cut1', targetPort: 'audio' },
        { sourceRef: 'bgm1', sourcePort: 'audio', targetRef: 'cut1', targetPort: 'audio' },
      ],
    },
  },
  {
    id: 'builtin-image-to-cinema',
    name: '4K 首帧 · 1080p 成片',
    description: '先超分静图，再做运镜，配 Flow 原创音乐。需要 4K 视频请另加视频超分',
    category: 'cinema',
    builtin: true,
    graph: {
      nodes: [
        {
          refId: 'p1',
          kind: 'source_prompt',
          label: '核心视觉创意',
          position: { x: 40, y: 120 },
          config: { text: '航拍晨雾中的雪山木屋，金色日出穿透云海，IMAX 电影胶片质感', role: 'prompt' },
        },
        {
          refId: 'img1',
          kind: 'gen_image',
          label: '关键主视觉图',
          position: { x: 370, y: 120 },
          config: { prompt: '', aspect: '16:9', mode: 't2i' },
        },
        {
          refId: 'up1',
          kind: 'proc_upscale',
          label: '首帧超分至 4K',
          position: { x: 700, y: 120 },
          config: { scale: '4k' },
        },
        {
          refId: 'vid1',
          kind: 'gen_video',
          label: '动态镜头生成',
          position: { x: 1020, y: 120 },
          config: { prompt: '云海缓缓翻涌，无人机平滑前推，光线渐暖', aspect: '16:9', durationSec: 6, mode: 'i2v' },
        },
        {
          refId: 'bgm1',
          kind: 'gen_music',
          label: '史诗氛围配乐',
          position: { x: 1020, y: 400 },
          config: { prompt: '宏大温暖的管弦乐与合成器铺底', instrumental: true, bpm: 92, channel: 'flow-music' },
        },
        {
          refId: 'cut1',
          kind: 'compose_cut',
          label: '1080p 成片导出',
          position: { x: 1360, y: 220 },
          config: { resolution: '1080p', subtitles: 'none', ducking: false },
        },
      ],
      edges: [
        { sourceRef: 'p1', sourcePort: 'text', targetRef: 'img1', targetPort: 'text' },
        { sourceRef: 'img1', sourcePort: 'image', targetRef: 'up1', targetPort: 'image' },
        { sourceRef: 'up1', sourcePort: 'image', targetRef: 'vid1', targetPort: 'image' },
        { sourceRef: 'vid1', sourcePort: 'video', targetRef: 'cut1', targetPort: 'video' },
        { sourceRef: 'bgm1', sourcePort: 'audio', targetRef: 'cut1', targetPort: 'audio' },
      ],
    },
  },
  {
    id: 'builtin-ab-compare',
    name: 'A/B 双版出图对比',
    description: '默认同模型出两版，可分别换模型。先对比并采纳一版，再生成视频',
    category: 'compare',
    builtin: true,
    graph: {
      nodes: [
        {
          refId: 'p1',
          kind: 'source_prompt',
          label: '统一提示词',
          position: { x: 40, y: 180 },
          config: { text: '极简北欧风玻璃香水瓶置于浅灰大理石台面，午后百叶窗光影，棚拍商业静物', role: 'prompt' },
        },
        {
          refId: 'imgA',
          kind: 'gen_image',
          label: '方案 A · 可选模型',
          position: { x: 380, y: 40 },
          config: { prompt: '', provider: '', model: '', aspect: '1:1', mode: 't2i' },
        },
        {
          refId: 'imgB',
          kind: 'gen_image',
          label: '方案 B · 可选模型',
          position: { x: 380, y: 320 },
          config: { prompt: '', provider: '', model: '', aspect: '1:1', mode: 't2i' },
        },
        {
          refId: 'cmp',
          kind: 'compare_select',
          label: 'A/B 画质对比采纳',
          position: { x: 750, y: 180 },
          config: { selectedSlot: '', mediaKind: 'image' },
        },
        {
          refId: 'vid1',
          kind: 'gen_video',
          label: '最佳画面转动态',
          position: { x: 1120, y: 180 },
          config: { prompt: '光线缓缓扫过香水瓶折射晶莹高光，镜头微幅环绕', aspect: '16:9', durationSec: 5, mode: 'i2v' },
        },
      ],
      edges: [
        { sourceRef: 'p1', sourcePort: 'text', targetRef: 'imgA', targetPort: 'text' },
        { sourceRef: 'p1', sourcePort: 'text', targetRef: 'imgB', targetPort: 'text' },
        { sourceRef: 'imgA', sourcePort: 'image', targetRef: 'cmp', targetPort: 'in_a' },
        { sourceRef: 'imgB', sourcePort: 'image', targetRef: 'cmp', targetPort: 'in_b' },
        { sourceRef: 'cmp', sourcePort: 'out', targetRef: 'vid1', targetPort: 'image' },
      ],
    },
  },
  {
    id: 'builtin-voice-mv',
    name: '口播配音与字幕',
    description: '按口播生成字幕，默认无配乐。可自行选曲并在时间轴对齐节拍',
    category: 'audio',
    builtin: true,
    graph: {
      nodes: [
        {
          refId: 'p_line',
          kind: 'source_prompt',
          label: '口播脚本',
          position: { x: 40, y: 60 },
          config: { text: '三步搭好属于你的 AI 影像工作流，每一个节点都清晰可控。', role: 'line' },
        },
        {
          refId: 'tts',
          kind: 'gen_tts',
          label: '主讲配音',
          position: { x: 380, y: 60 },
          config: { text: '', channel: 'minimax', speed: 1.05 },
        },
        {
          refId: 'stt',
          kind: 'proc_stt',
          label: '自动字幕提取',
          position: { x: 720, y: 60 },
          config: { language: 'zh' },
        },
        {
          refId: 'vis',
          kind: 'gen_video',
          label: '主画面视频',
          position: { x: 380, y: 340 },
          config: { prompt: '现代创意工作室桌面，柔和日光，流畅推镜', aspect: '16:9', durationSec: 6, mode: 't2v' },
        },
        {
          refId: 'bgm',
          kind: 'source_music',
          label: '背景曲库（可选）',
          position: { x: 720, y: 340 },
          config: { providerId: 'music-catalog', trackId: '', title: '', optional: true },
        },
        {
          refId: 'cut',
          kind: 'compose_cut',
          label: '成片合成',
          position: { x: 1080, y: 180 },
          config: { resolution: '1080p', subtitles: 'burn', ducking: true },
        },
      ],
      edges: [
        { sourceRef: 'p_line', sourcePort: 'text', targetRef: 'tts', targetPort: 'text' },
        { sourceRef: 'tts', sourcePort: 'audio', targetRef: 'stt', targetPort: 'audio' },
        { sourceRef: 'stt', sourcePort: 'cues', targetRef: 'cut', targetPort: 'cues' },
        { sourceRef: 'tts', sourcePort: 'audio', targetRef: 'cut', targetPort: 'audio' },
        { sourceRef: 'bgm', sourcePort: 'audio', targetRef: 'cut', targetPort: 'audio' },
        { sourceRef: 'vis', sourcePort: 'video', targetRef: 'cut', targetPort: 'video' },
      ],
    },
  },
  {
    id: 'builtin-continuity-series',
    name: '多镜连贯短片 · 尾帧接力 + 角色锚点',
    description:
      '定妆图锁定首帧，第二镜承接上镜尾帧，再对照定妆图检查一致性',
    category: 'video',
    builtin: true,
    graph: {
      nodes: [
        {
          refId: 'p_char',
          kind: 'source_prompt',
          label: '角色/场景定妆提示词',
          position: { x: 40, y: 40 },
          config: {
            text: '电影级角色与场景定妆图：身穿深青色防雨风衣的年轻女摄影师，齐肩黑发，手持复古胶片相机，雨夜街角暖黄霓虹光影，高清写实质感',
            role: 'prompt',
          },
        },
        {
          refId: 'img_char',
          kind: 'gen_image',
          label: '角色/场景定妆锚点',
          position: { x: 400, y: 40 },
          config: { prompt: '', aspect: '16:9', mode: 't2i' },
        },
        {
          refId: 'p_shot1',
          kind: 'source_prompt',
          label: '镜头 01 剧本',
          position: { x: 40, y: 360 },
          config: {
            text: '中景：女摄影师站在雨夜霓虹街角举起复古胶片相机取景，细雨在前景形成柔和光斑，浅景深',
            role: 'prompt',
          },
        },
        {
          refId: 'img_shot1',
          kind: 'gen_image',
          label: '镜头 01 首帧',
          position: { x: 400, y: 360 },
          config: { prompt: '', aspect: '16:9', mode: 'i2i' },
        },
        {
          refId: 'vid1',
          kind: 'gen_video',
          label: '镜头 01 视频',
          position: { x: 760, y: 360 },
          config: {
            prompt: '缓慢推镜头，她按下快门后微微侧头望向街对面暖光咖啡馆，细雨轻落',
            aspect: '16:9',
            durationSec: 5,
            mode: 'i2v',
          },
        },
        {
          refId: 'ext1',
          kind: 'proc_extract_frame',
          label: '提取镜头 01 尾帧',
          position: { x: 1120, y: 360 },
          config: { position: 'last', offsetSec: 0.08, timeSec: 0 },
        },
        {
          refId: 'vid2',
          kind: 'gen_video',
          label: '镜头 02 视频（尾帧接力）',
          position: { x: 1480, y: 200 },
          config: {
            prompt: '承接上一瞬姿态，她收起相机迈步穿过湿润街面走向暖光咖啡馆，稳定跟拍，保持同一角色与风衣质感',
            aspect: '16:9',
            durationSec: 5,
            mode: 'i2v',
          },
        },
        {
          refId: 'qa1',
          kind: 'qa_inspect',
          label: '跨镜一致性质检',
          position: { x: 1840, y: 40 },
          config: {
            criteria: '核验镜头 02 与定妆锚点的人物身份/服装一致性、场景光影连贯性及衔接跳变',
          },
        },
        {
          refId: 'cut1',
          kind: 'compose_cut',
          label: '多轨统一影调合成',
          position: { x: 2200, y: 220 },
          config: { resolution: '1080p', subtitles: 'none', ducking: true, grade: 'film', seamTrimSec: 0.08 },
        },
      ],
      edges: [
        { sourceRef: 'p_char', sourcePort: 'text', targetRef: 'img_char', targetPort: 'text' },
        { sourceRef: 'p_shot1', sourcePort: 'text', targetRef: 'img_shot1', targetPort: 'text' },
        { sourceRef: 'img_char', sourcePort: 'image', targetRef: 'img_shot1', targetPort: 'image' },
        { sourceRef: 'img_shot1', sourcePort: 'image', targetRef: 'vid1', targetPort: 'image' },
        { sourceRef: 'vid1', sourcePort: 'video', targetRef: 'ext1', targetPort: 'video' },
        { sourceRef: 'ext1', sourcePort: 'image', targetRef: 'vid2', targetPort: 'image' },
        { sourceRef: 'vid2', sourcePort: 'video', targetRef: 'qa1', targetPort: 'video' },
        { sourceRef: 'img_char', sourcePort: 'image', targetRef: 'qa1', targetPort: 'image_ref' },
        { sourceRef: 'vid1', sourcePort: 'video', targetRef: 'cut1', targetPort: 'video' },
        { sourceRef: 'qa1', sourcePort: 'video', targetRef: 'cut1', targetPort: 'video' },
      ],
    },
  },
]

/** Resolve starters per user, not globally. A missing generation service must
 * never select another paid provider. Existing workflows are never rewritten. */
export function builtinTemplatesFor(
  userId: string,
  creative?: Pick<CreativeRunner, 'allowed' | 'capabilities'> | null,
): readonly WorkflowTemplate[] {
  if (creative === undefined) return BUILTIN_WORKFLOW_TEMPLATES
  const cap = creative?.allowed(userId) ? creative.capabilities(userId) : null
  const music = Boolean(workflowMusicRoute('flow-music', cap))
  const captions = Boolean(cap?.engine && !cap.audioOnly)
  if (music && captions) return BUILTIN_WORKFLOW_TEMPLATES
  return BUILTIN_WORKFLOW_TEMPLATES.map(tpl => {
    const optionalMusic = !music && tpl.graph.nodes.some(n => n.kind === 'gen_music')
    const noStt = !captions && tpl.graph.nodes.some(n => n.kind === 'proc_stt')
    if (!optionalMusic && !noStt) return tpl
    const skipped = new Set(tpl.graph.nodes.filter(n => noStt && n.kind === 'proc_stt').map(n => n.refId))
    const nodes = tpl.graph.nodes.filter(n => !skipped.has(n.refId)).map(n => {
      if (optionalMusic && n.kind === 'gen_music') {
        return {
          ...n,
          kind: 'source_music' as const,
          label: '默认无配乐 · 可选曲',
          config: { providerId: 'music-catalog', trackId: '', title: '', optional: true },
        }
      }
      if (noStt && n.kind === 'compose_cut') return { ...n, config: { ...n.config, subtitles: 'none' } }
      return n
    })
    const edges = tpl.graph.edges.filter(e => !skipped.has(e.sourceRef) && !skipped.has(e.targetRef))
    const desc = tpl.id === 'builtin-image-to-cinema' ? '超分静图后生成动态画面'
      : tpl.id === 'builtin-short-film' ? '双镜头图生视频与旁白' : '按口播编排画面'
    return {
      ...tpl,
      name: noStt && tpl.id === 'builtin-voice-mv' ? '口播配音（无字幕）' : tpl.name,
      description: [
        desc,
        noStt ? '字幕识别不可用' : nodes.some(n => n.kind === 'proc_stt') ? '自动字幕' : '',
        nodes.some(n => n.kind === 'gen_music') ? 'Flow 原创配乐' : '默认无配乐，可自行选曲',
      ].filter(Boolean).join(' · '),
      graph: { nodes, edges },
    }
  })
}

// Old assistant messages may use the display name instead of the immutable id.
const PREVIOUS_NAMES = new Map([
  ['单图→4K 动态大片', 'builtin-image-to-cinema'],
  ['双模型并行出图对比', 'builtin-ab-compare'],
  ['口播配音 + 字幕卡点 MV', 'builtin-voice-mv'],
  ['口播配音与字幕', 'builtin-voice-mv'],
  ['口播配音（无字幕）', 'builtin-voice-mv'],
])

export function findBuiltinTemplate(templates: readonly WorkflowTemplate[], value: string) {
  const id = PREVIOUS_NAMES.get(value) ?? value
  return templates.find(template => template.id === id || template.name === value)
}
