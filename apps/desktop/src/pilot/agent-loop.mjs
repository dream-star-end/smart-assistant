import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { problem } from './decision-client.mjs'
import { trackPatch } from './observe-image.mjs'
import { compile, isHighRiskStep } from './proposal.mjs'
import { describeGoal, snapshot, frameId, layoutFrameId, sameNode, sameNodeIgnoreFocus, delta, summarize, matchExpectation } from './scene.mjs'
import { pilotLimit } from './limits.mjs'

const max = pilotLimit('desktop.pilot.decisions')
const deadline = pilotLimit('desktop.pilot.active_ms')
const changed = (a,b) => frameId(a)!==frameId(b)
const isSelfPilotWindow = win => /^(?:从简\s*Pilot|从简桌面助手)$/i.test(String(win?.title || '').trim()) || /^(?:从简\s*Pilot|从简桌面助手)$/i.test(String(win?.app || '').trim())
const handoff = () => problem('检测到手动操作或切窗，已交还控制权')
const unknown = () => problem('这一步可能已生效。请核对当前结果，不会重复提交')
const waitDefault = (ms,signal) => sleep(ms,undefined,{signal})
function clock(parent, now, allowance=deadline) {
  const abort = new AbortController()
  const signal = AbortSignal.any([abort.signal,parent])
  let remaining=allowance, mark, timer
  function resume() {
    mark=now()
    timer=setTimeout(()=>abort.abort(),Math.max(0,remaining))
    timer.unref?.()
  }
  resume()
  const left=()=>remaining-(now()-mark)
  return {
    left, signal, close:()=>clearTimeout(timer),
    check() {
      parent.throwIfAborted()
      if (signal.aborted || left()<=0) throw problem('本轮执行时间已到，请检查进度后继续')
    },
    async human(fn) {
      clearTimeout(timer)
      remaining=left()
      try { return await fn() } finally { resume() }
    },
  }
}

export function newMission(text, guide, rev, prior) {
  const parsed=describeGoal(text,guide)
  if (!prior) return {...parsed,task:randomUUID(),rev,seq:0,initial:'',receipts:[],recent:[],
    usage:{input:0,output:0,cached:0,reasoning:0},actions:[],executed:new Set(),count:0}
  const goal=prior.goal+'；最新要求优先：'+parsed.goal
  if (goal.length>1200 || (prior.literal && parsed.literal)) throw problem('请重新描述完整目标')
  return {...prior,rev,goal,mode:guide || prior.mode==='guide' ? 'guide' : parsed.mode,
    literal:parsed.literal ?? prior.literal}
}
function context(m) {
  const compact=m.receipts.join('；')
  const ledger=compact.length<=635 ? compact : compact.slice(0,250)+'…'+compact.slice(-380)
  return ['回执：'+ledger.slice(0,315),ledger.slice(315),...m.recent.slice(-2),
    '余下决策 '+(max-m.seq)+'；已回读 '+m.count+' 步'].filter(Boolean).map(t=>t.slice(0,320))
}
function unchangedTarget(step,obs) {
  const {op,item,dest}=step
  if (op==='focus') return obs.windows.some(w=>w.id===item.id && w.app===item.app && w.title===item.title)
  return [item,dest].every(c=>!c || obs.controls.some(n=>sameNode(n,c)))
}
function label(c) {return [c.scope,c.name,c.checked==null?'':c.checked?'已勾选':'未勾选',c.selected?'已选':''].filter(Boolean).join(' · ')}
// These identities live only in the main process. A label, frame-local ref or
// position alone cannot identify a control that was supposed to stay unchanged.
const identityOf = (windowId,c) => JSON.stringify([windowId,c.id,c.role,c.scope,c.name])
const resultKey = (windowId,c) => JSON.stringify([identityOf(windowId,c),label(c)])
const isState = c => typeof c.checked==='boolean' || typeof c.selected==='boolean'
const stateOf = c => JSON.stringify([c.checked,c.selected])

function desiredToggle(goal,name) {
  // Negative language about one option must never reverse every other one.
  // Ambiguous wording is not independent proof of an already satisfied goal.
  const clause=goal.split(/[，,。；;、\n]|然后|并且|并(?=开|关)|\b(?:and|then)\b/i)
    .reverse().find(s=>s.includes(name))
  if (!clause) return
  const direction=clause.replace(name,'')
  if (/保留|维持|保持|不要|不用|不改|别|\b(?:keep|leave|not)\b/i.test(direction)) return
  const off=/关闭|取消勾选|关掉|停用|\b(?:off|uncheck|disable)\b/i.test(direction)
  const on=/开启|打开|启用|(?<!取消)勾选|\b(?:on|check|enable)\b/i.test(direction)
  if (on!==off) return on
}

// A guide may attest an explicit UI state, not an arbitrary business result.
// Each predicate names exactly which native property must be present and true/false.
const stateChecks = [
  [/^(开启|打开|启用|勾选|on|checked|enabled)$/i, 'checked', true, '已勾选'],
  [/^(关闭|关掉|停用|未勾选|取消勾选|off|unchecked|disabled)$/i, 'checked', false, '未勾选'],
  [/^(选中|selected)$/i, 'selected', true, '已选中'],
  [/^(未选中|取消选中|unselected|notselected)$/i, 'selected', false, '未选中'],
]
const passiveClause = /^(?:请)?(?:(?:其他|其它|其余)(?:选项|设置)?|(?:如果|若)?(?:已经|已)(?:开启|关闭|勾选|选中)就)?(?:不要|别|无需|不用)(?:再)?(?:进行)?(?:任何)?(?:操作|点击|点|动|改动|更改)$/
const GUIDE_LEADING_VERBS = /^(?:请)?(?:帮我)?(?:只需|只要|仅需|只)?(?:确认|核实|检查|核对|验证|查看|verify(?:\s+that)?|confirm(?:\s+that)?|check(?:\s+that)?)?(?:一下)?\s*/i
const GUIDE_CLAUSE_SPLIT = /[，,。.!?！？；;]|然后|并且|且|并(?=开|关)|\bthen\b|(?<=\b(?:on|off|checked|unchecked|enabled|disabled|selected|unselected))\s+\band\b|\band\s+(?=(?:please\s+|verify\b|confirm\b|check\b|do\s+not\b|don'?t\b))/i
const escapeRegExp = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function guideProof(m,items,obs) {
  const controls=new Map()
  const ordered=[]
  for (const c of [...items].sort((a,b)=>b.name.length-a.name.length)) {
    const found=obs.controls.filter(n=>n.name===c.name)
    if (found.length!==1 || !sameNode(c,found[0]) || found[0].secure) return
    if (m.initialStates.get(identityOf(obs.window.id,c))!==stateOf(c)) return
    // Both the goal and exported labels exclude control characters.
    const ref=String.fromCharCode(controls.size+1)
    controls.set(ref,c)
    ordered.push([c.name,ref])
  }

  // Mask quoted control names before clause splitting so labels containing
  // punctuation or "and" stay intact.
  const quoted=[]
  const maskedGoal=m.goal.replace(/「[^」]*」|“[^”]*”|"[^"]*"/g,raw=>{
    const id=quoted.push(raw)-1
    return '\uE000'+id+'\uE001'
  })

  // Every requested state must be verified, including any omitted by the model.
  // Never discard an unknown instruction merely because the first one matched.
  const proofs=new Set()
  const usedRefs=new Set()
  for (const rawPart of maskedGoal.split(GUIDE_CLAUSE_SPLIT)) {
    const part=rawPart.replace(/\uE000(\d+)\uE001/g,(_,idx)=>quoted[Number(idx)])
    const rawClause=part.replace(/\s+|[「」“”"]/g,'')
    if (!rawClause || passiveClause.test(rawClause) || /^(?:and)?(?:donotclick|donothing)$/i.test(rawClause)) continue
    // Strip leading verification verb before substituting control names so a
    // control named "确认" or "操作" never corrupts verbs or passive clauses.
    let body=part.trim().replace(/^and\s+/i,'').replace(GUIDE_LEADING_VERBS,'')
    for (const [name,ref] of ordered) {
      const escaped=escapeRegExp(name)
      const quotedRe=new RegExp(`(?:「${escaped}」|“${escaped}”|"${escaped}")`)
      if (quotedRe.test(body)) {
        body=body.replace(quotedRe,` ${ref} `)
      } else {
        const prefix=/^[A-Za-z0-9]/.test(name) ? '\\b' : ''
        const suffix=/[A-Za-z0-9]$/.test(name) ? '\\b' : ''
        body=body.replace(new RegExp(prefix+escaped+suffix),` ${ref} `)
      }
    }
    const refs=body.match(/[\x01-\x04]/g)
    if (!refs) return
    const state=body
      .replace(/[\x01-\x04](?:\s*(?:和|、|与|及|and|&)\s*[\x01-\x04])*/gi,'')
      .replace(/\s+|[「」“”"]/g,'')
      .replace(/^(?:现在|当前)?(?:是否|为|均|都|is|are)?(?:已经|已)?/i,'').replace(/状态$/,'')
    const predicate=stateChecks.find(([pattern])=>pattern.test(state))
    if (!predicate) return
    const [,key,value,status]=predicate
    for (const ref of refs) {
      const current=controls.get(ref)
      if (current?.[key]!==value) return
      usedRefs.add(ref)
      proofs.add([current.scope,current.name,status].filter(Boolean).join(' · '))
    }
  }
  return proofs.size && usedRefs.size===controls.size ? [...proofs] : undefined
}

function finishedEvidence(m,items,windowId) {
  let primary=false
  for (const c of items) {
    const key=identityOf(windowId,c)
    const initial=m.initialStates.get(key)
    const result=m.results?.has(resultKey(windowId,c))
    const desired=desiredToggle(m.goal,c.name)
    const expected=typeof c.checked==='boolean' ? desired : undefined
    if (expected!==undefined && c.checked!==expected) return false
    if (result) {
      // A different existing switch changing unexpectedly is not a receipt.
      if (initial!==undefined && typeof c.checked==='boolean' &&
          !m.operated.has(key) && !m.goal.includes(c.name)) return false
      primary=true
      continue
    }
    if (!m.count && (expected!==undefined ||
        (typeof c.checked!=='boolean' && c.selected===true && desired!==false && m.goal.includes(c.name)))) {
      primary=true
      continue
    }
    // An unchanged on/off state is corroboration, never the sole proof.
    if (initial===undefined || initial!==stateOf(c) || m.operated.has(key)) return false
  }
  return primary
}

export async function runAgent({mission:m, signal:parent, read, decide, driver, beforeAct=()=>{}, confirm,
  capture, checkpoint, cursor, emit, draw, track, wait=waitDefault, now=Date.now, trace=()=>{}}) {
  const budget=clock(parent,now,m.remaining), {signal,check}=budget
  const started=now()
  let view,offset=0,waiting=0,stale=0,inspects=0
  const recordUsage=usage=>{
    for(const key of Object.keys(m.usage))m.usage[key]+=usage[key]
  }
  const status=(phase,message,extra={})=>{
    check()
    emit({phase,message,goal:m.goal,progress:{seq:m.seq,max,count:m.count,usage:{...m.usage},
      ms:now()-started,warning:m.seq>=max*.8 || budget.left()<deadline*.2},...extra})
  }
  const observe=async()=>{
    check()
    const obs=await read(signal)
    check()
    return obs
  }
  const pause=(message,ask=false)=>{
    m.question=ask
    status('paused',message,{canContinue:ask,choices:[]})
  }
  // The predicted label is a hypothesis, not permission to submit again.
  // If an application produced a different explicit receipt, allow a single
  // read-only attribution check. It cannot click, type, or finish the task.
  const reconcile=async (before,after,step)=>{
    if (m.seq>=max || before.window.id!==after.window.id || !step.expect ||
      step.expect.kind==='changed' || !changed(before,after) || !['click','doubleClick','key','drag'].includes(step.op)) return false
    const known=new Set(before.controls.map(c=>c.name))
    const shot=snapshot(after,m.goal)
    const novel=c=>!known.has(c.name) && c.name!==step.item?.name
    if(!shot.scene.controls.some(novel))return false
    const request={v:1,task:m.task,rev:m.rev,seq:++m.seq,mode:'verify',goal:m.goal,initial:m.initial,
      history:[...context(m).slice(-3),'仅核验上一步：'+step.detail.slice(0,140)+'；预期不符，禁止重做',delta(before,after)],
      scene:shot.scene,frame:shot.frame}
    const sent=now()
    status('thinking','正在确认刚才的操作是否已生效…')
    const {proposal,usage}=await decide(request,signal)
    check()
    recordUsage(usage)
    trace({seq:m.seq,rev:m.rev,ms:now()-sent,usage,source:'native',audit:true})
    const [proof]=compile(proposal,shot,after.window,{mode:'verify'})
    if (proof.op!=='done' || !proof.evidence.every(novel)) return false
    const current=await observe()
    if (changed(after,current) || current.activity!==after.activity) return false
    m.recent.push('回执核对：'+proof.evidence.map(label).join('；').slice(0,260))
    return true
  }
  const inspect=async obs=>{
    if (!capture || ++inspects>3) throw problem('当前窗口信息不足，请缩小范围或手动接管')
    status('thinking','需要看当前窗口，等待截图确认')
    const image=await budget.human(()=>capture(obs,signal))
    check()
    const fresh=await observe()
    if (changed(obs,fresh)) throw handoff()
    view=image
    return fresh
  }
  try {
    status('thinking','正在观察前台窗口…',{canContinue:false,choices:[]})
    const stored=await checkpoint?.read()
    check()
    if (stored && (stored.pending || stored.task!==m.task)) {
      const ok=await budget.human(()=>confirm({app:'',signal,
        detail:'上次任务已执行 '+stored.count+' 步'+(stored.pending?'，最后一步结果尚未确认':'')+'。请先核对画面，确认后清除记录并开始新任务。'}))
      check()
      if (!ok) return pause('已保留上次记录，暂未继续执行')
      await checkpoint.clear(stored.task)
    }
    let obs=await observe()
    m.initialStates ??= new Map(obs.controls.filter(isState).map(c=>[identityOf(obs.window.id,c),stateOf(c)]))
    m.operated ??= new Set()
    next: while (m.seq<max) {
      check()
      const shot=snapshot(obs,m.goal,cursor?.(),offset)
      m.initial ||= summarize(shot.scene)
      const request={v:1,task:m.task,rev:m.rev,seq:++m.seq,mode:m.mode,goal:m.goal,
        initial:m.initial,history:context(m),scene:shot.scene,frame:shot.frame,...view?{image:view.image}:{}}
      const sent=now()
      status('thinking','正在判断下一步…')
      const {proposal,usage}=await decide(request,signal)
      check()
      recordUsage(usage)
      trace({seq:m.seq,rev:m.rev,ms:now()-sent,usage,source:view?'vision':'native',frame:shot.frame})
      const steps=compile(proposal,shot,obs.window,m,view)
      status('thinking',proposal.message)
      const marks=[]
      for(const step of steps) {
        const {op,item,action,detail,expect}=step
        let fresh=await observe()
        if (isSelfPilotWindow(fresh.window) && !isSelfPilotWindow(obs.window)) {
          await wait(65, signal)
          fresh = await observe()
        }
        if (fresh.window.id!==obs.window.id || fresh.activity!==obs.activity) throw handoff()
        if (changed(obs,fresh) || !unchangedTarget(step,fresh) || now()-sent>30000) {
          if (++stale>2) return pause('界面仍在变化，已暂停等待画面稳定')
          m.recent.push('界面变化，未执行建议，重新观察')
          obs=fresh; view=null; offset=0
          continue next
        }
        obs=fresh
        if (op==='more') {
          if (!shot.next) return pause('当前界面未找到相关入口，请切到目标页面后再试')
          offset=shot.next
          m.recent.push('仅翻阅控件，前 '+offset+' 项已看过，界面未操作')
          view=null
          continue next
        }
        offset=0
        if (op==='ask') {
          m.recent.push('待确认：'+proposal.message)
          return pause(proposal.message,true)
        }
        if (op==='done') {
          if (m.pending) throw unknown()
          const proof=m.mode==='guide'
            ? guideProof(m,step.evidence,obs)
            : finishedEvidence(m,step.evidence,obs.window.id) && step.evidence.map(label)
          if (!proof) return pause('无法确认是否已全部完成，请查看当前画面核对')
          await checkpoint?.clear(m.task)
          check()
          m.verified=true
          return status('done','已完成：'+proof.join('；'),{choices:[]})
        }
        if (op==='inspect') { obs=await inspect(obs); continue next }
        if (op==='wait') {
          if (++waiting>2) return pause('界面没有进展，请等待加载完成')
          for (let i=0;i<4;i++) {
            await wait(350,signal)
            fresh=await observe()
            if (fresh.window.id!==obs.window.id || fresh.activity!==obs.activity) throw handoff()
            if (changed(obs,fresh)) break
          }
          obs=fresh; view=null
          continue next
        }
        if (step.mark) {
          if (view && op==='point') {
            const current=await capture(obs,signal,view)
            if (current.digest!==view.digest) {
              const match=trackPatch(view,current,step.mark)
              if (!match) throw handoff()
              Object.assign(step.mark,match)
            }
          }
          check()
          const {x,y,width,height}=step.mark
          marks.push({x,y,width,height,kind:'circle',label:item?.name || String(marks.length+1)})
          continue
        }
        if (marks.length) throw problem('标注和执行不能混在同一批')
        const identity=[obs.window.id,op,item?.scope,item?.name||item?.app,step.dest?.name,
          action.key,Number.isFinite(action.x) && !item?view?.digest:''].join('|')
        const repeatable=['move','scroll','focus'].includes(op) || (op==='key' && !/enter|primary\+[vs]/.test(action.key))
        if (!repeatable && m.executed.has(identity)) return pause('这一步已经执行过，已拦截重复操作，请核对当前结果')
        if (expect && !['changed','absent'].includes(expect.kind) && matchExpectation(expect,obs,obs)) {
          m.recent.push('预期状态已存在，跳过 '+detail)
          view=null
          if (++stale>2) return pause('目标状态已存在，没有继续操作')
          continue next
        }
        if (isHighRiskStep(step)) {
          status('acting','等待确认：'+detail)
          // Native confirmation is bound to this exact frame, not to a future
          // index. User input in the confirmation sheet itself is expected.
          const ok=await budget.human(()=>confirm({app:obs.window.app,detail,signal}))
          check()
          if (!ok) return pause('已取消这一步')
          fresh=await observe()
          if (isSelfPilotWindow(fresh.window) && !isSelfPilotWindow(obs.window)) {
            await wait(80, signal)
            fresh = await observe()
          }
          const targetStable = op === 'focus'
            ? unchangedTarget(step, fresh)
            : [item, step.dest].every(c => !c || fresh.controls.some(n => sameNodeIgnoreFocus(n, c)))
          if (layoutFrameId(obs) !== layoutFrameId(fresh) || !targetStable) throw handoff()
          obs=fresh
        } else {
          status('acting','正在执行：'+detail+'（按 Esc 随时中止）')
        }
        const entry={task:m.task,rev:m.rev,count:m.count,op,frame:shot.frame}
        await checkpoint?.write({...entry,pending:true})
        check()
        const release=await beforeAct(action,signal)
        try {
          check()
          if (op==='point' || op==='dragPoint') {
            const verify=await capture(obs,signal,view)
            check()
            if (verify.digest!==view.digest) throw handoff()
          }
          m.pending=true
          m.executed.add(identity)
          const result=await driver.act(action,{signal})
          check()
          if (!result?.ok) throw unknown()
        } finally { release?.() }
        // Only poll locally, never send a second request to retry a write.
        let after, matched=false
        for(const ms of [105,240,480,800]) {
          await wait(ms,signal)
          const seen=await observe()
          if (after && seen.activity!==after.activity) throw handoff()
          after=seen
          if (op==='focus' ? after.window.id===item.id :
            op==='move' || (changed(obs,after) && matchExpectation(expect,obs,after))) {
            matched=true
            break
          }
        }
        if (op!=='focus' && after.window.app!==obs.window.app && expect?.kind!=='app') throw unknown()
        if (!matched && (op==='point' || op==='dragPoint') && !expect?.label) {
          // Changed pixels alone do not prove a business outcome. Hand the
          // decision back to the operator rather than retrying a canvas write.
          const post=await capture(after,signal,view)
          if (post.digest!==view.digest) {
            matched=await budget.human(()=>confirm({app:after.window.app,signal,verify:true,
              detail:'画面已变化，无法从控件核验。请确认这一步确已生效：'+detail}))
            check()
            if (matched) {
              m.assisted=true
              const current=await observe()
              if (changed(after,current)) throw handoff()
              after=current
            }
          }
        }
        if (!matched) matched=await reconcile(obs,after,step)
        if (!matched) throw unknown()
        const diff=delta(obs,after)
        const oldById=new Map(obs.controls.map(c=>[identityOf(obs.window.id,c),label(c)]))
        const oldLabels=new Set(obs.controls.map(label))
        const changedControl=c=>{
          const prev=oldById.get(identityOf(after.window.id,c))
          return prev!==undefined ? prev!==label(c) : !oldLabels.has(label(c))
        }
        if (item && op!=='focus') m.operated.add(identityOf(obs.window.id,item))
        const receipt=c=>resultKey(after.window.id,c)
        m.results=new Set(after.controls.filter(c=>changedControl(c)||m.results?.has(receipt(c))).map(receipt))
        m.count++
        m.receipts.push(detail.slice(0,80))
        m.recent.push((detail+' → '+diff).slice(0,320))
        m.actions.push({type:op,target:item?.name,app:item?.app,to:step.dest?.name,key:action.key,delta:action.delta})
        await checkpoint?.write({...entry,count:m.count,pending:false,frame:frameId(after)})
        check()
        m.pending=false
        trace({seq:m.seq,op,ms:now()-started,verified:true,assisted:!!m.assisted,source:['point','dragPoint'].includes(op)?'vision':'native'})
        status('thinking','已完成 '+m.count+' 步，正在检查结果…')
        const replan=changed(obs,after)
        obs=after; view=null; waiting=stale=0
        if (m.assisted && !replan) return pause('已确认这一步生效；如需继续请告诉我下一步',true)
        if (replan) continue next
      }
      if (marks.length) {
        check()
        draw(marks)
        track?.(obs,steps.map(s=>s.item).filter(Boolean))
        return status('done',proposal.message)
      }
    }
    return pause('本轮自动步骤已达上限，请核对进度后继续',true)
  } catch(e) {
    parent.throwIfAborted()
    if (m.pending) throw unknown()
    budget.check()
    throw e
  } finally {
    m.remaining=Math.max(0,budget.left())
    budget.close()
  }
}
