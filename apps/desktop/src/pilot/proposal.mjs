import { problem } from './decision-client.mjs'
import { center } from './scene.mjs'
import { projectPoint } from './observe-image.mjs'

const shapes = {
  click:['ref'], doubleClick:['ref'], move:['ref'], mark:['ref'], focus:['ref'],
  point:['x','y','mark'], drag:['ref','to'], scroll:['delta'], key:['key'], type:[],
  dragPoint:['x','y','toX','toY'],more:[],inspect:[], wait:[], ask:[], done:['evidence'],
}
const keys = new Set(['primary+c','primary+v','primary+a','primary+f','primary+s','tab','enter','escape','up','down','left','right'])
const kinds = new Set(['present','absent','checked','unchecked','selected','focused','app','changed'])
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
    const caption={click:'点击',doubleClick:'双击',drag:'拖到',type:'输入本机文字',key:'按键',point:'点击窗口位置',dragPoint:'拖动窗口位置',scroll:'滚动',focus:'切换到',move:'移到'}
    const detail = [caption[op],item?.scope,item?.name || item?.app || action.key,
      dest?.name,op==='point'?action.x+'，'+action.y:op==='dragPoint'?[action.x,action.y,'→',action.toX,action.toY].join(' '):null,op==='scroll'?action.delta:null].filter(Boolean).join(' · ')
    return {op,action,item,dest,mark,detail,expect:s.expect}
  })
}
