import { createHash } from 'node:crypto'
import { problem } from './problem.mjs'

const privateData = /密码|口令|身份[证證]|密钥|私钥|验证码|助记词|银行卡|password|passcode|private[\s_-]*key|secret|\botp\b|seed[\s_-]*phrase|mnemonic|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\bsk-[\w-]+|\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}\b|\bAKIA[0-9A-Z]{16}\b|\bbearer\s/iu
const privateRole = /secure|password/i
const sensitiveInputName = /password|passcode|otp|\bpin\b|secret|private[\s_-]*key|seed[\s_-]*phrase|mnemonic|验证码|密码|密钥|口令|助记词|私钥/i
const inputRoles = new Set(['edit', 'textbox', 'textfield', 'textarea', 'combobox', 'searchbox', 'searchfield', 'securetextfield'])
const disallowedLabelChars = /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u
const disallowedTypeChars = /(?!\n|\t)[\p{Cc}\p{Cs}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u

export const isPrivateData = s => typeof s === 'string' && privateData.test(s)
export const hasDisallowedTypeChars = s => typeof s !== 'string' || disallowedTypeChars.test(s)
export function isProtectedControl(c) {
  if (!c) return false
  if (c.secure) return true
  const role = String(c.role || '').toLowerCase().replace(/^ax/, '')
  if (privateRole.test(role)) return true
  return inputRoles.has(role) && sensitiveInputName.test(c.name || '')
}

const valid = s => typeof s === 'string' && !!s.trim() && !privateData.test(s) && !disallowedLabelChars.test(s)
export const clean = (value, maxLength = 100) => valid(value) ? value.trim().slice(0, maxLength) : ''
const guideWords = /你看着|我来填|别操作|不要动手|只(?:要|需要|想|需)?(?:教|标|说|指|圈|看|提示)|在哪|哪里|如何|怎么|教我|不要(?:点|动|操作)|别(?:点|动|操作)|\b(?:show|how|where|explain|do not click)\b/i
export function describeGoal(input, guide = false) {
  const values = []
  let goal = input.trim().replace(/(?:输入|键入|打字|\btype\s*)\s*[:：]?\s*[“「"]([^”」"]+)[”」"]/gi,
    (_, v) => { values.push(v); return '[本机文本]' })
  if (!values.length) {
    goal = goal.replace(/(输入(?!框|法)|键入|打字|\btype\b)\s*[:：]?\s*([^\n，,。；;]+?)(?=\s*(?:然后|接着|再点|再按|再切换|[，,。；;\n]|$))/gi,
      (_, verb, v) => {
        const cleaned = v.trim()
        if (!cleaned || cleaned === '[本机文本]') return _
        values.push(cleaned)
        return `${verb.trim()}[本机文本]`
      })
  }
  if (!valid(goal) || goal.length > 1200 || values.length > 1 || (goal.includes('[本机文本]') && !values.length)) {
    throw problem('请简短描述目标，不要包含凭证或私人信息')
  }
  if (values.some(v => privateData.test(v) || hasDisallowedTypeChars(v))) throw problem('敏感凭据内容请手动填写')
  return { goal, literal: values[0], mode: guide || guideWords.test(goal) ? 'guide' : 'act' }
}
const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0,24)
export const sameBox = (a,b) => ['x','y','width','height'].every(k => a?.[k] === b?.[k])
export const sameNode = (a,b) => !!a && !!b && ['id','name','role','scope','enabled','checked','selected','focused'].every(k=>a[k]===b[k]) && sameBox(a,b)
export const sameNodeIgnoreFocus = (a,b) => !!a && !!b && ['id','name','role','scope','enabled','checked','selected'].every(k=>a[k]===b[k]) && sameBox(a,b)
export const center = c => ({x:Math.round(c.x+c.width/2), y:Math.round(c.y+c.height/2)})
export const frameId = obs => hash([obs.window.id,obs.window.title,obs.window.bounds,obs.controls.map(c=>[
  c.id,c.role,c.name,c.scope,c.enabled,c.checked,c.selected,c.focused,c.x,c.y,c.width,c.height,
])])
export const layoutFrameId = obs => hash([obs.window.id,obs.window.title,obs.window.bounds,obs.controls.map(c=>[
  c.id,c.role,c.name,c.scope,c.enabled,c.checked,c.selected,c.x,c.y,c.width,c.height,
])])
const nodes = obs => obs.controls.filter(x => clean(x.name) && !isProtectedControl(x) && x.width>0 && x.height>0)
const attrs = ['checked','enabled','selected','focused']
export function snapshot(obs, goal, cursor, offset=0, { maxControls = 48, maxBytes = 3000 } = {}) {
  const app = clean(obs.window.app) || '应用'
  const list = nodes(obs)
  const rank = c => Number(goal.includes(c.name))*(4+Math.min(c.name.length,100)/101) + Number(!!c.focused)*2 + Number(!!c.selected)
  list.sort((a,b)=>rank(b)-rank(a))
  let size=0
  const refs = new Map(), controls=[], windows=[]
  const scene={app,controls,windows,partial:!!obs.partial}
  for(const c of list.slice(offset)){
    const ref='c'+(controls.length+1)
    if (controls.length>=maxControls) break
    if (!c.id) continue
    const item={ref,name:clean(c.name),role:clean(c.role).slice(0,32)||'control'}
    const scope=clean(c.scope)
    if(scope)item.scope=scope
    for(const k of attrs) if(typeof c[k]==='boolean') item[k]=c[k]
    if (list.some(x=>x!==c&&x.name===c.name)) item.at=[Math.round(c.x),Math.round(c.y)]
    size+=JSON.stringify(item).length+1
    if(size>maxBytes)break
    controls.push(item);refs.set(ref,c)
    if(cursor && cursor.x>=c.x && cursor.x<c.x+c.width && cursor.y>=c.y && cursor.y<c.y+c.height) scene.pointer=ref
  }
  scene.partial ||= offset>0 || controls.length<obs.controls.length
  const all=obs.windows??[]
  for(const w of all){
    if(windows.length>=10)break
    const name=clean(w.app)
    if(!name||!w.id||w.id===obs.window.id||all.some(x=>x.id!==w.id && x.app===w.app))continue
    const ref='w'+(windows.length+1)
    windows.push({ref,name,role:'window'})
    refs.set(ref,w)
  }
  const next=offset+controls.length
  return {scene,refs,frame:frameId(obs),next:next>offset && next<list.length ? next : null}
}
export function summarize(scene) {
  return [scene.app,...scene.controls.map(c=>[c.scope,c.name,
    ...attrs.filter(k=>c[k]!==undefined).map(k=>k+'='+c[k])].filter(Boolean).join('/'))].join(' | ').slice(0,480)
}
export function delta(before,after) {
  const list=o=>nodes(o).map(c=>[clean(c.scope),clean(c.name),...attrs.filter(k=>c[k]!==undefined).map(k=>k+'='+c[k])].filter(Boolean).join('/'))
  const a=list(before),b=list(after)
  return JSON.stringify({added:b.filter(x=>!a.includes(x)).slice(0,4),removed:a.filter(x=>!b.includes(x)).slice(0,4)}).slice(0,180)
}
export function matchExpectation(expect,before,after) {
  if(!expect||expect.kind==='changed')return frameId(before)!==frameId(after)
  const label=expect.label
  if(!label)return false
  if(expect.kind==='app')return after.window.app===label
  const found=nodes(after).filter(c=>c.name===label)
  if(expect.kind==='absent')return !after.partial&&!found.length&&nodes(before).some(c=>c.name===label)
  if(expect.kind==='present')return found.length>0
  if(found.length!==1)return false
  if(expect.kind==='unchecked')return found[0].checked===false
  return ['checked','selected','focused'].includes(expect.kind)&&found[0][expect.kind]===true
}
