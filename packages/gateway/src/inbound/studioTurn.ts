import { defaultPaths, readNativeDetail } from '../engine/codexNativeCatalog.js'
import { getCodexNativeGeneration } from '../engine/codexNativeGeneration.js'
import { withCodexNativeRpc, type CodexNativeRpc } from '../engine/codexNativeRpc.js'
import { STUDIO } from '../engine/codexNativeStudio.js'
import { pinStudioTurn } from '../engine/codexStudioInput.js'
import type { TurnUserInput } from '../session/types.js'
import { matchesAutoSvg, officialSvgContext } from './officialSvg.js'
import { allowsAutoNative, type PersonalNativeTurn } from './personalNative.js'
import type { SavedMedia } from './types.js'

const labels = new Map([
  ['产品设计', 'product-design'], ['创意画板', 'creative-production'],
  ['数据分析', 'data-analytics'], ['矢量与三维设计', 'clarvy-svg-3d'],
])
const localSvg = 'clarvy-svg-3d'
const optOut = /(?:不要|不用|不需|不许|不必|不想|无需|禁止|禁用|关闭|取消|先不|暂不|别|勿).{0,10}(?:用插件|调用|使用|自动|匹配|插件|挂载)|\b(?:disable|no plugins?|without (?:any )?(?:tools?|plugins?))\b/i
const noAuto = /(?:不(?:用|要|需|许|必|能)|禁止|暂停|暂不|先不|无需|(?<!特)别|勿).{0,8}(?:做|创作|制[作成]|设计|分析|统计|生成|画|绘制|匹配)|怎么|如何|是什么|是啥|教程|举例|翻译|提示词|假设|如果|报错|修复|调试|源码|写代码|开发插件|^(?:介绍|解释|请介绍|请解释)|\b(?:do not|don't|don’t|explain|tutorial|debug|translate|what is|how to|sample prompt)\b/i
const make = /帮我(?:做|出|画)|设计(?!师|稿|系统|理念)|绘制|制[作成]|做|创作|创建|生成|画一|画成|出一|给我|改版|优化|重构|改成|转成|还原|评审|走查|搭建|产出|输出|\b(?:make|build|create|design|audit|review|draw|produce|generate|redesign|convert)\b/i
const ux = /原型|产品设计|交互稿|页面布局|界面|线框图|落地页|网页改版|设计稿|交互设计|体验评审|\b(?:ux|ui|wireframes?|prototypes?|landing page)\b/i
const artwork = /海报|商品图|广告创意|宣传图|主视觉|创意画板|视觉方案|营销素材|宣传物料|\b(?:posters?|creative board|product (?:shots?|photos?)|ad creatives?|moodboard)\b/i
const analysis = /分析|统计|汇总|整理|对比|计算|可视化|制图|找出|检查|清洗|比较|诊断|趋势|异常|\b(?:analy[sz]e|aggregate|visuali[sz]e|plot|summari[sz]e|compare)\b/i
const data = /表格|数据(?!库|结构|类型|接口)|指标|营收|销量|销售|转化率|增长率|留存|订单|账单|数据分析|数据看板|报表|数据可视化|\b(?:csv|xlsx?|excel|dataset|metrics|sales|revenue|spreadsheet)\b/i
const table = /(?:\.(?:csv|xlsx?|tsv)$|^(?:text\/(?:csv|tab-separated-values)|application\/(?:vnd.ms-excel|vnd.openxmlformats-officedocument.spreadsheetml.sheet))$)/i

type Media = Pick<SavedMedia, 'name' | 'mimeType' | 'kind'>
type Choice = { names: string[]; manual: boolean; official?: boolean; text: string }

// Only a user-authored request can match. Never run classifiers on reply
// quotes, history, existing attachment prompt strings, or filenames.
export function studioChoice(raw: string, files: readonly Media[]): Choice | undefined {
  if (!raw.trim() || raw.length > 8192) return
  let text = raw.trim()
  if (optOut.test(text) || labels.has(text)) return
  if (/^\[(?:使用插件|使用技能|引用资料库文件|引用最近任务)\]/.test(text)) {
    const split = text.indexOf('\n\n')
    if (split < 0) return
    const header = text.slice(0, split)
    text = text.slice(split + 2).trim()
    if (!text || labels.has(text)) return
    const plugins = /^\[使用插件\] (.+) — 请优先使用上述插件工具完成本轮任务。$/m.exec(header)
    if (plugins) {
      const selected = plugins[1].split('、')
      const names = [...labels].filter(([label]) => selected.includes(label + ' (插件)')).map(([, name]) => name)
      return names.length ? { names, manual: true, text } : undefined
    }
    if (header.includes('[使用技能]') || header.includes('[使用插件]')) return
  }
  const at = /^@([^\s]+)\s+\S/.exec(text)
  const selected = at && labels.get(at[1])
  if (selected) return { names: [selected], manual: true, text }
  if (text.length > 4096 || noAuto.test(text) || /^[ \t]*[>\[\/@+]/m.test(text) || text.includes('`') ||
      (/(?:吗|[?？])\s*$/.test(text) && !/(?:帮我|给我|please|for me)/i.test(text))) return
  const direct = text.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"|'[^']*'/g, ' ')
  const lines = direct.split(/[\r\n。！？!?；;]/)
  const sheet = files.some(f => table.test(f.name) || table.test(f.mimeType))
  const names = new Set<string>()
  for (const line of lines) {
    if ((analysis.test(line) && (sheet || data.test(line))) ||
        (make.test(line) && /图表|数据看板|销售看板|数据大屏|柱状图|折线图|环形图|饼图|\bdashboard\b/i.test(line))) names.add('data-analytics')
    if (!make.test(line)) continue
    if (ux.test(line) || /(?:截图|草图).*(?:可点击|可交互)/.test(line)) names.add('product-design')
    if (artwork.test(line)) names.add('creative-production')
  }
  const official = matchesAutoSvg(direct)
  if (!official && /本地|离线|矢量与三维设计|\blocal\b/i.test(direct) &&
      matchesAutoSvg(direct.replace(/本地|离线|矢量与三维设计|\blocal\b/gi, ' '))) names.add(localSvg)
  if (!official && !names.size) return
  return { names: [...names], manual: false, official, text }
}

async function readySkills(rpc: CodexNativeRpc, names: readonly string[]) {
  const checked = await Promise.all(names.map(async name => {
    try {
      const { detail: { plugin }, source } = await readNativeDetail(rpc, defaultPaths, name)
      return source === STUDIO && plugin.studioReady && !plugin.blocked ? name : null
    } catch { return null }
  }))
  return checked.filter((v): v is string => v !== null)
}

function append(input: TurnUserInput, note: string): TurnUserInput {
  return typeof input === 'string' ? input + '\n\n' + note : [...input, { type: 'text', text: note }]
}

export async function prepareStudioTurn(
  turn: PersonalNativeTurn, files: readonly Media[], input: TurnUserInput,
): Promise<TurnUserInput> {
  const raw = turn.frame.content.text ?? ''
  if (/^\s*@(?:官方\s*SVG|SVG\s*&\s*3D\s+Design)(?=[:\s]|$)/i.test(raw)) {
    const guide = await officialSvgContext(turn, false)
    return guide ? append(input, guide) : input
  }
  if (!allowsAutoNative(turn)) return input
  const choice = studioChoice(raw, files)
  if (!choice) return input
  if (choice.official) {
    const guide = await officialSvgContext(turn, true, choice.text)
    if (guide) input = append(input, guide)
    else if (!/官方|openai/i.test(choice.text)) choice.names.push(localSvg)
    else input = append(input, '未能读取所要求的官方 SVG 指南。请如实说明，不要冒充已调用。')
  }
  if (!choice.names.length) return input
  const generation = getCodexNativeGeneration()
  const active = await withCodexNativeRpc(defaultPaths.workspace, rpc => readySkills(rpc, choice.names), 4500)
    .catch(() => [])
  const names = generation === getCodexNativeGeneration() ? active : []
  if (choice.manual && names.length !== choice.names.length) {
    const missing = [...labels].filter(([, id]) => choice.names.includes(id) && !names.includes(id))
    input = append(input, '本轮未能加载指定的本地插件：' + missing.map(([title]) => title).join('、') +
      '。请如实说明，不代装或绕过停用状态。')
  }
  if (!names.length) return input
  const blocks = typeof input === 'string' ? [{ type: 'text', text: input }] : [...input]
  const index = blocks.findIndex(b => b.type === 'text')
  if (index < 0) return input
  const block = { ...blocks[index] }
  pinStudioTurn(block, { generation, names, sessionKey: turn.session.sessionKey })
  blocks[index] = block
  return blocks
}
