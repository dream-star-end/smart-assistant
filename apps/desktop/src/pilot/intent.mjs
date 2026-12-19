// Fast path for complete, explicit desktop commands. A miss returns no plan,
// never a prefix of the user's request. Partial transcripts may only stop.
const LIMIT = 4096
const POLITE = /^(?:please\s+|(?:(?:请|麻烦)(?:你)?\s*)?(?:(?:帮我|给我)\s*)?(?:先\s*)?)/i
const STOP = /^(?:(?:停|停止|暂停|停下|等等|等一下|别动|别点|不要点|取消|算了)(?:操作|执行|一下|来|了)?(?:[，,\s]*我自己来)?|我自己来|stop(?: now)?|pause|wait|cancel|never mind|don't click|do not click)$/i
const END = /[。.!！]+$/u
const CORRECTION = /^(?:不对|哦不|不|说错了|no|actually|i mean)$/i
const REPLACE = /^(?:改成|改点|换成|是|应该是|换到|instead\s+)(.+)$/i
const TOKEN = /^\uE000(\d+)\uE001$/

function clean(text) {
  return text.trim().replace(POLITE, '').replace(END, '').trim()
}

export function isStop(text) {
  if (typeof text !== 'string' || !text || text.length > LIMIT) return false
  const value = clean(text)
  if (STOP.test(value)) return true
  // Never take a phrase inside dictated text for an interruption.
  if (/^(?:输入|键入|打字|type\s)|["“「『‘]/i.test(value)) return false
  const last = value.split(/[，,。;；]/).at(-1)
  return STOP.test(clean(last))
}

const SHORTCUTS = new Map([
  ['全选', 'primary+a'], ['select all', 'primary+a'],
  ['复制', 'primary+c'], ['copy', 'primary+c'],
  ['剪切', 'primary+x'], ['cut', 'primary+x'],
  ['粘贴', 'primary+v'], ['贴上', 'primary+v'], ['paste', 'primary+v'],
  ['保存', 'primary+s'], ['save', 'primary+s'],
  ['查找', 'primary+f'], ['find', 'primary+f'],
  ['刷新', 'primary+r'], ['refresh', 'primary+r'],
  ['新建标签页', 'primary+t'], ['new tab', 'primary+t'],
])
const KEYS = new Map([
  ['回车', 'enter'], ['换行', 'enter'], ['return', 'enter'], ['空格', 'space'],
  ['退格', 'backspace'], ['删除', 'delete'], ['退出', 'escape'], ['esc', 'escape'],
  ['上', 'up'], ['下', 'down'], ['左', 'left'], ['右', 'right'],
  ['上翻页', 'pageup'], ['下翻页', 'pagedown'],
  ['control', 'ctrl'], ['command', 'cmd'], ['option', 'alt'],
])

function keyName(value) {
  const explicit = /^(?:按(?:下|一下)?(?:快捷键)?|快捷键|press\s+)/i
  const chord = value.replace(explicit, '').trim().toLowerCase().replace(/\s*键$/, '')
    .replace(/\b(primary|ctrl|control|command|cmd|shift|option|alt)(?:\s*加\s*|\s+(?:plus\s+)?)(?=[a-z0-9\u4e00-\u9fff])/g, '$1+')
  const parts = chord.split(/\s*[+＋]\s*/).map((k) => KEYS.get(k) || k)
  const main = parts.pop()
  if (parts.some(k => !/^(?:primary|ctrl|alt|cmd|shift)$/.test(k)) || new Set(parts).size !== parts.length) return
  if (!parts.length && !explicit.test(value) && !/^(?:回车|enter|tab|esc|escape|退格|空格)$/i.test(value)) return
  if (!/^(?:[a-z0-9=-]|f(?:[1-9]|1[0-2])|tab|enter|escape|space|backspace|delete|home|end|pageup|pagedown|up|down|left|right)$/.test(main)) return
  return [...parts, main].join('+')
}

function integer(raw) {
  if (/^\d{1,3}$/.test(raw)) return Number(raw)
  const digit = (s) => '零一二三四五六七八九'.indexOf(s.replace('两', '二'))
  if (/^[一二两三四五六七八九]$/.test(raw)) return digit(raw)
  const m = /^([一二三四五六七八九]?)十([一二三四五六七八九]?)$/.exec(raw)
  return m ? (m[1] ? digit(m[1]) : 1) * 10 + digit(m[2]) : 0
}

function label(raw, literals) {
  const value = raw.trim().replace(/^the\s+/i, '').replace(/(?:这个)?(?:按钮|图标)$|\s+(?:button|icon)$/i, '').trim()
  const literal = TOKEN.exec(value)
  if (literal) return literals[Number(literal[1])].trim()
  if (!value || value.length > 120 || /[\uE000\uE001]|^(?:那个|这个|这个选项|它|一下|这里|那里|这儿|那儿|it|this|that)$/i.test(value)) return ''
  const numbered = /^(?:#|编号|第|number\s+)?\s*([0-9一二两三四五六七八九十]+)\s*(?:个|号)?$/i.exec(value.normalize('NFKC'))
  if (numbered) {
    const n = integer(numbered[1])
    return n > 0 ? '#' + n : ''
  }
  // A broken numeric reference must not fall through to a literal button name.
  return /^(?:#|编号|第\s*\d|number\s)/i.test(value) ? '' : value
}

const POINTERS = [
  [/^(?:双击|double[- ]click\s+)/i, 'doubleClick'],
  [/^(?:点击|单击|点一下|点开|点|click\s+(?:on\s+)?)/i, 'click'],
  [/^(?:把?鼠标移(?:动)?到|移动到|移到|悬停在|move(?: the)?(?: mouse)? to\s+|hover (?:over )?)/i, 'move'],
  [/^(?:用箭头指向|用箭头指出|箭头指向|point to\s+)/i, 'mark', 'arrow'],
  [/^(?:框出|框住|高亮|highlight\s+|box\s+)/i, 'mark', 'box'],
  [/^(?:圈出|圈一下|标注|标出|指出|指给我看|circle\s+|mark\s+|show me\s+)/i, 'mark', 'circle'],
]

function one(value, literals, previous) {
  const raw = clean(value)
  // Keep dictated payloads verbatim, but match commands with single spaces.
  const s = raw.replace(/\s+/g, ' ')
  if (!s || /(?:…|\.\.\.)$/.test(value.trim())) return
  if (STOP.test(s)) return { type: 'stop' }
  if (/^(?:显示(?:控件|按钮)?编号|标上编号|显示号码|show numbers|number controls)$/i.test(s)) return { type: 'numbers' }
  if (/^(?:(?:清除|隐藏|清空|取消)(?:所有)?(?:标注|标记|编号|高亮)|hide numbers|clear(?: marks| annotations| highlights)?)$/i.test(s)) return { type: 'clear' }
  if (/^(?:撤销(?:上一步|刚才的操作)?|撤回上一步|undo(?: last action)?)$/i.test(s)) return { type: 'undo' }
  if (/^(?:继续(?:刚才的(?:操作|任务)?|执行)?|恢复执行|resume|continue)$/i.test(s)) return { type: 'resume' }

  const input = /^(?:输入(?!框|法)|键入|打字|type(?=[:：\s]))(?:(?:文字|内容)(?=[:：]))?\s*[:：]?\s*(.*)$/i.exec(raw)
  if (input) {
    const token = TOKEN.exec(input[1])
    const text = token ? literals[Number(token[1])] : input[1]
    if (!text || (!token && /[\uE000\uE001？?]|(?:怎么|如何|什么|为什么)|(?:吗|呢|嘛|然后|接着)$/.test(text))) return
    return { type: 'type', text }
  }

  const targetOf = (v) => label(v, literals)
  const location = /^(?:问|指出|指给我看|告诉我)?(.+?)(?:在(?:哪里|哪儿|哪)|怎么找)(?:呢)?[?？]?$/.exec(s)
    || /^where(?: is|'s)\s+(.+?)\??$/i.exec(s)
  if (location) {
    const target = targetOf(location[1])
    return target ? { type: 'mark', target, kind: 'circle' } : undefined
  }
  if (/[?？]|(?:吗|呢|嘛|然后|接着|并且|的话|或者|还是|改成|再)$|(?:不要|别点|能不能|为什么|什么|会不会|可不可以|会怎样|会发生|是不是|能否|如何|怎么|多久)|\b(?:or|unless|if|don't)\b/i.test(s)) return

  const save = /^(?:记住|保存)(?:这个|当前|刚才的)?(?:工作流程?|流程)(?:叫做|叫|为|名为|命名为)?\s*[:：]?\s*(.*)$|^remember workflow(?:\s+(.+))?$/i.exec(s)
  const run = /^(?:(?:执行|运行|重放)(?:工作流程?|流程)\s*[:：]?\s*|run workflow\s+)(.+)$/i.exec(s)
  if (save || run) {
    const raw = save ? (save[1] || save[2] || '') : run[1]
    if (save && !raw) return { type: 'remember' }
    const token = TOKEN.exec(raw)
    const name = (token ? literals[Number(token[1])] : raw).trim()
    return name && !/[\uE000\uE001「」]/.test(name) ? { type: save ? 'remember' : 'replay', name } : undefined
  }

  const key = SHORTCUTS.get(s.toLowerCase()) || keyName(s)
  if (key) return { type: 'key', key }
  const scroll = /^(?:(?:向|往)?([上下])(?:滚动|滚|滑动|滑|翻)|(?:滚动|滚)(?:到)?([上下])|scroll (up|down))\s*(?:一下|(\d{1,2}|[一二两三四五六七八九十]{1,3})\s*(?:行|格|lines?)?)?$/i.exec(s)
  if (scroll) {
    const lines = scroll[4] ? integer(scroll[4]) : 3
    if (lines > 0) return { type: 'scroll', delta: /^(?:上|up)$/i.test(scroll[1] || scroll[2] || scroll[3]) ? -lines : lines }
    return
  }
  const focus = /^(?:切换到|切到|转到|切换至|switch to\s+|focus\s+)(.+?)(?:窗口| window)?$/i.exec(s)
  if (focus) {
    const app = targetOf(focus[1])
    return app ? { type: 'focus', app } : undefined
  }
  const drag = /^拖[动拽]?(.+?)(?:到|至)(.+)$/.exec(s)
    || /^把(.+?)拖(?:动|拽)?到(.+)$/.exec(s) || /^drag (.+?) to (.+)$/i.exec(s)
  if (drag) {
    const target = targetOf(drag[1])
    const to = targetOf(drag[2])
    return target && to ? { type: 'drag', target, to } : undefined
  }
  for (const [prefix, type, kind] of POINTERS) {
    if (!prefix.test(s)) continue
    const target = targetOf(s.replace(prefix, ''))
    if (target) return kind ? { type, target, kind } : { type, target }
    return
  }
  if (previous?.target && previous.type !== 'drag') {
    const replacement = REPLACE.exec(s)
    const target = replacement && targetOf(replacement[1])
    if (target) return { ...previous, target }
  }
}

export function parseIntent(text) {
  if (typeof text !== 'string' || !text || text.length > LIMIT || /[\uE000\uE001]/.test(text)) return []
  if (isStop(text)) return [{ type: 'stop' }]
  // Keep quoted labels and typed strings opaque (including punctuation,
  // connectors, cancellations and corrections) until the clause is parsed.
  const literals = []
  const masked = text.trim().replace(/“[^”]*”|「[^」]*」|『[^』]*』|‘[^’]*’|"[^"]*"|(?<![a-z])'[^']*'/gi, (raw) => {
    const id = literals.push(raw.slice(1, -1)) - 1
    return '\uE000' + id + '\uE001'
  })
  if (/["“”「」『』‘’]|(?<![a-z])'|'(?![a-z])|(?:…|\.\.\.)$/i.test(masked)) return []
  const parts = masked.replace(END, '')
    .replace(/(工作流程?|流程)[，,]\s*(?=叫做|叫|名为|命名为)/, '$1')
    .split(/(?:[，,、;；。\n]\s*(?:然后再?|接着|再|(?:and )?then\b)?|然后再?|接着|(?:再|并且?)(?=点|双击|输入|按|切|滚|复制|粘贴|保存)|\b(?:and then|then|and)\b)\s*/i)
    .map(part => part.trim())
  const steps = []
  let repair = false
  for (const part of parts) {
    if (CORRECTION.test(part)) {
      repair = true
      continue
    }
    const corrected = part.replace(/^(?:不对|说错了|哦不)\s*/, '')
    if (corrected !== part || REPLACE.test(part)) repair = true
    const step = one(corrected, literals, repair ? steps.pop() : undefined)
    if (!step) return []
    if (step.type === 'stop') return [step]
    steps.push(step)
    repair = false
  }
  if (repair || (steps.length > 1 && steps.some(step => ['replay', 'resume', 'remember'].includes(step.type)))) return []
  return steps
}

const TRANSLATIONS = new Map([
  ['设置', 'settings'], ['搜索', 'search'], ['文件', 'file'], ['保存', 'save'], ['导出', 'export'],
  ['帮助', 'help'], ['取消', 'cancel'], ['确定', 'ok'], ['关闭', 'close'], ['刷新', 'refresh'],
].flatMap(([a, b]) => [[a, b], [b, a]]))

function canonical(name) {
  if (typeof name !== 'string') return ''
  return name.normalize('NFKC').split('\t')[0].trim().toLowerCase()
    .replace(/\.{3}$/, '').replace(/\(&?[a-z]\)$/, '').replace(/^&(?=[a-z])/, '')
    .trim().replace(/\s+/g, ' ')
}

// Preserve all exact ties for the native chooser. Never turn an arbitrary
// substring (e.g. “保存” in “不保存”) into an action.
export function matchControls(controls, target) {
  const key = canonical(target)
  if (!Array.isArray(controls) || !key || key.startsWith('#')) return []
  const translated = TRANSLATIONS.get(key)
  const matches = []
  const aliases = []
  for (const item of controls) {
    const name = canonical(item?.name)
    if (name === key) matches.push(item)
    else if (name === translated) aliases.push(item)
  }
  return matches.length ? matches : aliases
}

const HIGH_RISK_NAME = /删除|付款|转账|发布|发送|提交|授权|购买|支付|下单|清空|卸载|注销|解绑|退订|\b(?:delete|pay|send|publish|submit|buy|purchase|checkout|transfer|remove|uninstall|reset|revoke)/i
const HIGH_RISK_DROP_TARGET = /回收站|废纸篓|垃圾桶|\b(?:trash|recycle\s*bin)\b/i
const FILE_MANAGER_CONTEXT = /\b(?:finder|explorer|files|nautilus|dolphin|totalcmd)\b|访达|资源管理器|文件管理/i

// Only confirm genuinely destructive/transactional operations; never interrupt
// routine keys like enter, backspace, or primary+v in normal editing flows.
export function needsStepConfirmation({ remote, action, item, dest, obs }) {
  if (remote) return true
  if (HIGH_RISK_NAME.test(item?.name || '')) return true
  if (dest && (HIGH_RISK_NAME.test(dest.name || '') || HIGH_RISK_DROP_TARGET.test(dest.name || ''))) return true
  if (action?.type === 'key' && typeof action.key === 'string') {
    const parts = action.key.toLowerCase().split('+').map(s => s.trim()).filter(Boolean)
    const main = parts.at(-1)
    const mods = new Set(parts.slice(0, -1))
    const hasPrimary = mods.has('primary') || mods.has('cmd') || mods.has('command')
    if (main === 'delete' && mods.has('shift')) return true
    if (main === 'backspace' && hasPrimary && mods.has('shift')) return true
    if ((main === 'delete' && mods.size === 0) || (main === 'backspace' && hasPrimary && mods.size === 1)) {
      const focused = obs?.controls?.find(c => c.focused)
      if (focused?.role === 'edit' && !HIGH_RISK_NAME.test(focused.name || '')) return false
      const winText = (obs?.window?.app || '') + ' ' + (obs?.window?.title || '')
      return FILE_MANAGER_CONTEXT.test(winText) || HIGH_RISK_DROP_TARGET.test(winText) ||
        HIGH_RISK_NAME.test(winText) || HIGH_RISK_NAME.test(focused?.name || '')
    }
  }
  return false
}
