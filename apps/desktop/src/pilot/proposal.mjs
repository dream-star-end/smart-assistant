import { problem } from './problem.mjs'
import { center } from './scene.mjs'
import { projectPoint } from './observe-image.mjs'

const shapes = {
  click:['ref'], doubleClick:['ref'], move:['ref'], mark:['ref'], focus:['ref'],
  point:['x','y','mark'], drag:['ref','to'], scroll:['delta'], key:['key'], type:[],
  dragPoint:['x','y','toX','toY'],more:[],inspect:[], wait:[], ask:[], done:['evidence'],
}
const keys = new Set([
  'primary+c', 'primary+v', 'primary+x', 'primary+a', 'primary+f', 'primary+s',
  'primary+z', 'primary+shift+z', 'primary+y', 'primary+t', 'primary+w', 'primary+l', 'primary+r',
  'tab', 'shift+tab', 'enter', 'escape', 'space', 'backspace', 'delete',
  'home', 'end', 'pageup', 'pagedown', 'up', 'down', 'left', 'right',
])
const kinds = new Set(['present','absent','checked','unchecked','selected','focused','app','changed'])
const BENIGN_AGENT_KEYS = new Set([
  'tab', 'shift+tab', 'escape', 'up', 'down', 'left', 'right',
  'home', 'end', 'pageup', 'pagedown', 'primary+c', 'primary+a', 'primary+f', 'primary+l',
])
const HIGH_RISK_CONTROL = /删除|移除|清空|卸载|注销|解绑|退订|发送|提交|发布|付款|支付|转账|购买|下单|授权|覆盖|替换|格式化|重置|回收站|废纸篓|垃圾桶|\b(?:delete|remove|clear|uninstall|revoke|send|submit|publish|pay|transfer|buy|purchase|checkout|overwrite|replace|format|reset|trash|recycle\s*bin)\b/i

const ROLE_LABELS = new Map([
  ['button', '按钮'], ['axbutton', '按钮'], ['pushbutton', '按钮'],
  ['edit', '输入框'], ['textbox', '输入框'], ['textfield', '输入框'], ['combobox', '输入框'],
  ['searchbox', '搜索框'], ['axtextfield', '输入框'], ['axtextarea', '输入框'], ['axcombobox', '输入框'],
  ['menuitem', '菜单项'], ['axmenuitem', '菜单项'], ['menu', '菜单'], ['axmenu', '菜单'],
  ['tab', '标签页'], ['tabitem', '标签页'], ['axtabgroup', '标签栏'],
  ['checkbox', '复选框'], ['axcheckbox', '复选框'],
  ['radiobutton', '单选项'], ['axradiobutton', '单选项'],
  ['switch', '开关'], ['toggle', '开关'], ['togglebutton', '开关'],
  ['link', '链接'], ['hyperlink', '链接'], ['axlink', '链接'],
  ['listitem', '列表项'], ['treeitem', '列表项'], ['option', '选项'],
])

export function roleLabel(role) {
  if (typeof role !== 'string' || !role.trim()) return ''
  const key = role.trim().toLowerCase().replace(/[\s_-]+/g, '')
  return ROLE_LABELS.get(key) || ''
}

export function keyLabel(key, platform = process.platform) {
  const mod = platform === 'darwin' ? '⌘' : 'Ctrl'
  const lower = String(key || '').toLowerCase()
  const labels = {
    'primary+c': `复制（${mod}+C）`,
    'primary+v': `粘贴（${mod}+V）`,
    'primary+a': `全选（${mod}+A）`,
    'primary+f': `查找（${mod}+F）`,
    'primary+s': `保存（${mod}+S）`,
    'primary+z': `撤销（${mod}+Z）`,
    'primary+shift+z': `重做（${mod}+Shift+Z）`,
    'primary+y': `重做（${mod}+Y）`,
    'primary+x': `剪切（${mod}+X）`,
    'primary+t': `新建标签页（${mod}+T）`,
    'primary+w': `关闭标签页（${mod}+W）`,
    'primary+l': `聚焦地址栏（${mod}+L）`,
    'primary+r': `刷新（${mod}+R）`,
    enter: '回车键',
    tab: '切换键（Tab）',
    'shift+tab': '反向切换（Shift+Tab）',
    escape: '取消键（Esc）',
    space: '空格键',
    backspace: '退格键（Backspace）',
    delete: '删除键（Delete）',
    home: '行首键（Home）',
    end: '行尾键（End）',
    pageup: '上一页（PageUp）',
    pagedown: '下一页（PageDown）',
    up: '方向键上',
    down: '方向键下',
    left: '方向键左',
    right: '方向键右',
  }
  return labels[lower] || `快捷键 ${lower.replace(/primary/gi, mod).toUpperCase()}`
}

export function isHighRiskStep(step) {
  if (!step || typeof step !== 'object') return true
  const { op, item, dest, action } = step
  if (op === 'scroll' || op === 'move' || op === 'focus') return false
  if (op === 'point' || op === 'dragPoint' || op === 'type') return true
  if (op === 'key') {
    const k = String(action?.key || '').toLowerCase()
    return !BENIGN_AGENT_KEYS.has(k)
  }
  if (op === 'click' || op === 'doubleClick' || op === 'drag') {
    if (HIGH_RISK_CONTROL.test(item?.name || '') || HIGH_RISK_CONTROL.test(item?.scope || '')) return true
    if (dest && (HIGH_RISK_CONTROL.test(dest.name || '') || HIGH_RISK_CONTROL.test(dest.scope || ''))) return true
    return false
  }
  return true
}

function formatStepDetail({ op, item, dest, action, expect }) {
  const targetSuffix = item ? roleLabel(item.role) : ''
  const targetText = item?.name ? `「${item.name}」${targetSuffix}` : ''
  const scopedTarget = item?.scope && targetText ? `在「${item.scope}」中` : ''
  if (op === 'click') return `${scopedTarget}点击${targetText || '目标控件'}`
  if (op === 'doubleClick') return `${scopedTarget}双击${targetText || '目标控件'}`
  if (op === 'move') return `将鼠标移到${targetText || '目标位置'}`
  if (op === 'drag') return `将「${item?.name || '项目'}」拖到「${dest?.name || '目标位置'}」`
  if (op === 'focus') return `切换到「${item?.app || '目标应用'}」窗口`
  if (op === 'scroll') return action?.delta < 0 ? '向上滚动页面' : '向下滚动页面'
  if (op === 'type') return '在当前输入框中输入文字'
  if (op === 'key') return `按下${keyLabel(action?.key)}`
  if (op === 'point') return expect?.label ? `点击「${expect.label}」附近位置` : '点击画面中的指定位置'
  if (op === 'dragPoint') return expect?.label ? `拖动到「${expect.label}」附近位置` : '在画面中拖动到指定位置'
  return '执行界面操作'
}
function check(value) { if (!value) throw problem('动作格式或目标引用无效，未执行') }
const only = (obj,fields) => obj && typeof obj === 'object' && !Array.isArray(obj) &&
  Object.keys(obj).every(k=>fields.includes(k))

// Independent of the server parser. Compile the entire batch before any input.
// Never spread a network object into a native request.
export function compile(proposal, {refs,scene}, win, goal, view) {
  check(only(proposal,['message','steps']))
  const {message,steps} = proposal
  check(typeof message === 'string' && message.trim() && message.length<=240)
  check(Array.isArray(steps) && steps.length && steps.length<=4)
  const control = ref => {
    const c = refs.get(ref)
    check(c && ref.startsWith('c') && c.enabled !== false)
    return c
  }
  if (steps.some(s=>s?.op==='mark')) check(steps.every(s=>s?.op==='mark'))
  return steps.map(s=>{
    const op = s?.op
    check(typeof op === 'string' && Object.hasOwn(shapes,op))
    const meta = ['ask','done','more','inspect','wait'].includes(op)
    check(only(s,['op',...shapes[op],...meta?[]:['expect']]))
    if (steps.length>1) check(['click','move','mark','key','scroll'].includes(op))
    if (goal.mode === 'verify') check(op==='done'||op==='ask')
    if (goal.mode === 'guide') check(['mark','ask','more','inspect','done'].includes(op) || (op==='point' && s.mark===true))
    if (s.expect !== undefined) {
      check(only(s.expect,['kind','label']) && kinds.has(s.expect.kind))
      if (s.expect.kind!=='changed'||s.expect.label!==undefined) check(typeof s.expect.label==='string' &&
        s.expect.label.trim() && s.expect.label.length<=100)
    }
    if (op==='done') {
      check(Array.isArray(s.evidence) && s.evidence.length && s.evidence.length<=4)
      const evidence=s.evidence.map(control)
      if (goal.mode==='guide') {
        check(new Set(evidence).size===evidence.length)
        check(evidence.every(c=>typeof c.checked==='boolean' || typeof c.selected==='boolean'))
      }
      return {op,evidence}
    }
    if (meta) return {op}
    const action = {type:op,windowId:win.id}
    let item, dest, mark
    if (op==='focus') {
      item=refs.get(s.ref)
      check(item && s.ref.startsWith('w'))
      if (scene.windows.filter(w=>w.name===item.app).length>1) throw problem('有多个同名窗口，请切到目标窗口')
      action.id=item.id
    } else if (op==='key') {
      check(keys.has(s.key))
      action.key=s.key
    } else if (op==='type') {
      check(goal.literal)
      action.text=goal.literal
    } else if (op==='scroll') {
      check(Number.isInteger(s.delta) && s.delta && Math.abs(s.delta)<=10)
      action.delta=s.delta
    } else if (op==='dragPoint') {
      check(view)
      const a=projectPoint(view,s)
      const b=projectPoint(view,{x:s.toX,y:s.toY})
      check(a.x!==b.x || a.y!==b.y)
      Object.assign(action,a,{type:'drag',toX:b.x,toY:b.y})
    } else if (op==='point') {
      check(view && typeof s.mark==='boolean')
      const point=projectPoint(view,s)
      if (s.mark) mark={x:point.x-12,y:point.y-12,width:24,height:24}
      else Object.assign(action,point,{type:'click'})
    } else {
      item=control(s.ref)
      if (op==='mark') mark=item
      else Object.assign(action,center(item),{targetId:item.id})
      if (op==='drag') {
        dest=control(s.to)
        check(dest!==item)
        const p=center(dest)
        Object.assign(action,{toX:p.x,toY:p.y})
      }
    }
    const detail = formatStepDetail({ op, item, dest, action, expect: s.expect })
    return {op,action,item,dest,mark,detail,expect:s.expect}
  })
}
