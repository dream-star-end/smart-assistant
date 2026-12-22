import { setTimeout as delay } from 'node:timers/promises'
import { parseIntent, matchControls, isStop, needsStepConfirmation } from './intent.mjs'
import { newMission, runAgent } from './agent-loop.mjs'
import { roleLabel } from './proposal.mjs'
import { pilotLimit } from './limits.mjs'
import { frameId } from './scene.mjs'
import { parseExcel } from './excel.mjs'
import { launchApp, parseLaunch } from './launch.mjs'
import { recipe, validName } from './workflows.mjs'

const verbs = {
  click: '点击', doubleClick: '双击', mark: '标出', move: '移到', drag: '拖动',
  excel: '整理完成率', focus: '切换到', type: '输入文字', key: '按键', scroll: '滚动', undo: '撤销',
}
const numbered = /^#(\d{1,3})$/
const controlKinds = new Set(['click', 'doubleClick', 'mark', 'move', 'drag'])
const actionTypes = new Set([...Object.keys(verbs), 'numbers', 'clear'])
const title = step => step.type === 'drag' && step.to
  ? [verbs.drag, step.target, '到', step.to].filter(Boolean).join(' ')
  : [verbs[step.type], step.target ?? step.app ?? step.key].filter(Boolean).join(' ')
const safeError = message => Object.assign(new Error('PILOT_MESSAGE'), { userMessage: message })
const stale = () => safeError('界面已变化，请重新选择控件')
const label = s => typeof s === 'string' ? s.trim().slice(0, 90) : ''
const mark = (c, kind, text) => ({ x: c.x, y: c.y, width: c.width, height: c.height, kind, label: text })
const same = (a, b) => a && b && ['id', 'role', 'name'].every(k => a[k] === b[k])
const center = c => ({ x: Math.round(c.x + c.width / 2), y: Math.round(c.y + c.height / 2) })
const waitDefault = (ms, signal) => delay(ms, undefined, { signal })

function errorMessage(e) {
  if (e.userMessage) return e.userMessage
  if (/ACCESSIBILITY|PERMISSION|AX_DENIED/.test(e.message)) return '请在系统设置「隐私与安全性 → 辅助功能」允许从简控制电脑'
  if (/WINDOW_CHANGED|TARGET_CHANGED|STALE|OCCLUDED/.test(e.message)) return '目标窗口或控件已变化，请重新选择'
  if (/NO_TARGET|INVALID_WINDOW/.test(e.message)) return '请切到要操作的软件，再用快捷键唤起从简'
  if (/TIMEOUT/.test(e.message)) return '应用响应超时，先检查当前界面再试'
  if (/WORKFLOW_LIMIT/.test(e.message)) return '已保存 30 个流程，请先删除不用的流程'
  if (/STORAGE|ENCRYPT/.test(e.message)) return '系统加密存储不可用，无法读取或保存流程'
  if (/PRIVATE_INPUT/.test(e.message)) return '请先选择可以编辑的普通输入框'
  if (/NOT_FOUND|UNKNOWN_APP/.test(e.message)) return '未找到该应用，请检查是否已安装'
  if (/FOCUS_FAILED/.test(e.message)) return '没有切换成功，请手动切换窗口'
  if (/INVALID_KEY/.test(e.message)) return '这组按键暂不支持'
  return '没有完成这一步，请检查目标窗口或换一种说法'
}

function windowsFor(obs, app) {
  const lower = s => label(s).toLowerCase().replace(/\.exe$/, '')
  const name = lower(app)
  const items = obs.windows.map(w => ({ ...w, name: w.title || w.app, role: w.app }))
  const exact = items.filter(w => lower(w.title) === name || lower(w.app) === name)
  return exact.length ? exact : items.filter(w => lower(w.title).includes(name) || lower(w.app).includes(name))
}

// Desktop actions are serialized. A newer instruction can invalidate planning,
// a native decision or a sleeping step, even if the provider ignores AbortSignal.
export function createPilotSession({ driver, plan, update, paint, store, confirm,
  decide, capture, checkpoint, cursor, trace,
  beforeObserve = async () => {}, beforeAct = () => {}, wait = waitDefault, platform = process.platform, launch = launchApp }) {
  let active, passive, lastWindow, selection, pending, paused, disposed = false
  let mission, revision = 0
  let recording, lastExcel, lastSteps = [], history = [], counter = 0, visible = []
  const emit = state => { if (!disposed) update(state) }
  function draw(marks = []) {
    visible = marks
    if (!disposed) paint(marks)
  }
  function clearSelection() {
    selection = pending = undefined
    draw()
  }
  function interrupt(remember = false) {
    if (active) {
      if (remember && active.rest?.length && !active.remote && active.bound &&
          !active.rest.some(s => numbered.test(s.target) || numbered.test(s.to))) {
        paused = { steps: active.rest, windowId: active.bound }
      }
      active.abort.abort()
      if (active.agent) driver.stop()
      active = undefined
    }
    if (passive) {
      passive.abort()
      passive = undefined
    }
  }
  function stop(message = '已暂停', nextDecision) {
    interrupt(true)
    recording = undefined
    driver.stop()
    const unresolved = !!mission?.pending
    if (unresolved) message = '已停止，末步可能已生效，请核对结果'
    if (mission) mission.question = false
    if (nextDecision) {
      // Don't transfer goals, prior receipts or local text to another model.
      // Keep the encrypted checkpoint until unresolved input is checked.
      mission = undefined
      decide = nextDecision
    }
    clearSelection()
    emit({ phase: 'paused', message, choices: [], canContinue:false, level: 0, transcript: '' })
    return unresolved
  }
  async function refresh() {
    if (disposed || active || passive) return
    const reading = passive = new AbortController()
    const { signal } = reading
    try {
      const obs = await driver.observe({ signal })
      if (signal.aborted) return
      lastWindow = obs.window.id
      const target = label(obs.window.app)
      if (!selection) return emit({ target })
      const items = selection.items.map(item => obs.controls.find(c => same(c, item)))
      if (selection.frame && frameId(obs) === selection.frame) return
      if (selection.frame || obs.window.id !== selection.windowId || items.some(c => !c)) {
        clearSelection()
        return emit({ target, choices: [], message: '界面已变化，请重新选择' })
      }
      const marks = items.map((c, i) => mark(c, visible[i].kind, visible[i].label))
      if (JSON.stringify(visible) !== JSON.stringify(marks)) draw(marks)
    } catch {
      if (!signal.aborted && selection) {
        clearSelection()
        emit({ choices: [], message: '已隐藏原窗口的标注' })
      }
    } finally {
      if (passive === reading) passive = undefined
    }
  }
  async function run(input, choiceId, options = {}) {
    const text = typeof input === 'string' ? input.trim() : ''
    if (disposed || (!text && !choiceId)) return
    if (!choiceId && isStop(text)) return stop()
    const choice = choiceId ? pending?.options.find(o => o.id === choiceId) : null
    if (choiceId && !choice) return
    const continuation = choice ? pending : null
    const prior = selection
    const resume = options.agent && mission && !mission.pending && !mission.verified &&
      (mission.question || active?.agent || /^(?:继续|接着|改成|改为|不对|换成)/.test(text))
    interrupt()
    clearSelection()
    const turn = active = { abort: new AbortController() }
    const signal = turn.abort.signal
    const check = () => signal.throwIfAborted()
    const done = message => emit({ phase: 'done', message, choices: [], transcript: '' })
    const read = async (sig = signal) => {
      await beforeObserve(lastWindow, sig)
      sig.throwIfAborted()
      const obs = await driver.observe({ signal:sig })
      sig.throwIfAborted()
      lastWindow = obs.window.id
      emit({ target: label(obs.window.app) })
      return obs
    }
    emit({ phase: 'thinking', transcript: '', level: 0, choices: [], message: '正在定位…' })
    try {
      if (options.agent && !choiceId) {
        if (!decide) throw safeError('通用代理不可用')
        turn.agent = true
        paused = lastExcel = recording = undefined
        lastSteps = []
        if (resume && (mission.seq>=pilotLimit('desktop.pilot.decisions') || mission.remaining===0)) {
          await checkpoint?.clear(mission.task)
          check()
          mission.task = newMission(text,options.guide,revision+1).task
          mission.seq = 0
          mission.remaining = undefined
        }
        const current = mission = newMission(text,options.guide,++revision,resume ? mission : undefined)
        current.question = false
        await runAgent({mission:current,signal,read,decide,driver,beforeAct,confirm,capture,
          checkpoint,cursor,emit,draw,wait,trace,track:(obs,items)=>{
            selection = {windowId:obs.window.id,items,frame:frameId(obs)}
          }})
        check()
        if (current.verified) lastSteps = recipe(current.actions) ?? []
        return
      }
      mission = undefined
      emit({goal:'',progress:null,canContinue:false})
      let steps = continuation?.steps ?? parseIntent(text)
      if (!continuation && /^(开始录制流程|开始录制工作流|start recording workflow)[。!！]?$/i.test(text)) {
        recording = []
        return done('开始记录操作。说「记住流程」加名称保存，或说「取消录制」')
      }
      if (!continuation && /^(取消录制|停止录制|cancel recording)[。!！]?$/i.test(text)) {
        recording = undefined
        return done('已取消录制')
      }
      const launchStep = !continuation && parseLaunch(text, platform)
      if (launchStep) {
        if (recording) throw safeError('录制期间请用「切换到」操作已打开的应用')
        paused = lastExcel = undefined
        lastSteps = []
        emit({ phase: 'acting', message: '正在打开 ' + launchStep.app })
        await launch(launchStep.app, { platform, signal })
        check()
        return done('已请求打开 ' + launchStep.app)
      }
      const first = steps[0]
      if (first?.type === 'stop') return stop()
      if (first?.type === 'remember') {
        const actions = recipe(recording ?? lastSteps)
        if (!actions) throw safeError('先完成一组操作。含输入文字或临时编号的步骤不会保存')
        const name = first.name || title(actions[0]).replace(/[「」]/gu, '').slice(0, 40)
        if (!validName(name)) throw safeError('请用 1–40 个字为流程命名')
        const workflows = await store.save(name, actions)
        check()
        recording = undefined
        emit({ workflows })
        return done('已保存，试试说「执行流程 ' + name + '」')
      }
      if (steps.length === 1 && first?.type === 'clear') return done('已清除标注')
      if (first?.type === 'replay') {
        steps = await store.get(first.name)
        check()
        if (!steps?.length) throw safeError('没有找到这个流程，试试右侧的流程列表')
      }
      const resumeWindow = first?.type === 'resume' ? paused?.windowId : null
      if (first?.type === 'resume') {
        steps = paused?.steps
        if (!steps?.length) throw safeError('没有待继续的步骤，请说出下一步')
      }
      paused = undefined
      let obs = await read()
      let bound = continuation?.windowId ?? resumeWindow ?? obs.window.id
      const excel = !continuation && platform === 'win32' && /^excel(?:\.exe)?$/i.test(obs.window.app)
        && parseExcel(text, lastExcel?.id === bound ? lastExcel.step : null)
      if (excel) steps = [excel]
      let advice = ''
      let remote = continuation?.remote ?? false
      if (obs.window.id !== bound) throw stale()
      if (!steps.length) {
        if (!plan) throw safeError('试试「显示编号」或「点击设置」')
        emit({ message: '正在用从简快问理解指令…' })
        let answer
        try { answer = await plan({ text, observation: obs, history: history.slice(-4), signal }) }
        catch (e) { throw safeError(e.userMessage || '快问暂不可用，请确认已登录，或试试「显示编号」') }
        check()
        steps = answer.steps
        if (!steps?.length) {
          if (answer.message) history = [...history.slice(-3), { text, result: answer.message }]
          return done(answer.message || '没有找到匹配的操作')
        }
        advice = answer.message
        remote = true
        obs = await read()
        if (obs.window.id !== bound) throw stale()
      }
      if (steps.length > 20 || steps.some(s => !actionTypes.has(s.type))) throw safeError('请把任务拆成更短的操作')
      turn.remote = remote
      turn.bound = bound
      const completed = continuation?.completed ?? []
      turn.total = steps.length
      let summary
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i]
        turn.rest = steps.slice(i)
        if (i) {
          await wait(125, signal)
          obs = await read()
          if (obs.window.id !== bound && steps[i - 1].type !== 'focus') throw stale()
          if (steps[i - 1].type === 'focus' && obs.window.id !== turn.focusId) throw stale()
          bound = turn.bound = obs.window.id
        }
        check()
        const refs = i ? selection : prior
        clearSelection()
        const { type } = step
        if (type === 'clear') { summary = '已清除标注'; continue }
        if (type === 'numbers') {
          const items = obs.controls.filter(c => c.name && c.width > 0 && c.height > 0).slice(0, 80)
          if (!items.length) throw safeError('当前窗口没有可编号的控件，请切到其他窗口')
          selection = { windowId: bound, items }
          draw(items.map((c, n) => mark(c, 'number', String(n + 1))))
          summary = '已标出 ' + items.length + ' 个控件，可以说「点击 1」'
          continue
        }
        const resolve = target => {
          const n = numbered.exec(target)
          if (!n) return matchControls(obs.controls, target)
          const old = refs?.items[Number(n[1]) - 1]
          const current = obs.controls.find(c => same(c, old))
          if (!current || refs.windowId !== bound) throw stale()
          return [current]
        }
        const focus = type === 'focus'
        let item, dest
        if (controlKinds.has(type) || focus) {
          if (focus && !label(step.app)) throw stale()
          const matches = focus ? windowsFor(obs, step.app) : resolve(step.target)
          if (choice && !i) {
            item = matches.find(c => same(c, choice.item))
            if (!item) throw stale()
          } else if (matches.length > 1) {
            const options = matches.slice(0, 12).map(c => {
              const roleText = focus ? label(c.role) : roleLabel(c.role)
              return {
                id: String(++counter), item: c, name: label(c.name) + (roleText ? ' · ' + roleText : ''),
              }
            })
            pending = { options, windowId: bound, steps: steps.slice(i), remote, completed }
            if (!focus) {
              selection = { windowId: bound, items: options.map(o => o.item) }
              draw(options.map((o, n) => mark(o.item, 'number', String(n + 1))))
            }
            return emit({ phase: 'idle', message: '找到多个目标，选一个继续', choices: options.map(({ id, name }) => ({ id, name })) })
          } else item = matches[0]
          if (!item) throw safeError('找不到「' + label(step.target || step.app) + '」，试试显示编号')
          if (type === 'drag') {
            const candidates = resolve(step.to)
            if (candidates.length !== 1) throw safeError('拖动终点不明确，请用编号指定')
            dest = candidates[0]
          }
        }
        if (type === 'mark') {
          selection = { windowId: bound, items: [item] }
          draw([mark(item, step.kind || 'circle', label(item.name))])
          summary = '已标出「' + label(item.name) + '」'
        } else {
          const action = type === 'undo' ? { type: 'key', key: 'primary+z' } : { ...step }
          action.windowId = bound
          if (focus) action.id = turn.focusId = item.id
          else if (item) {
            action.targetId = item.id
            Object.assign(action, center(item))
            if (dest) { const p = center(dest); action.toX = p.x; action.toY = p.y }
          }
          const detail = title(step)
          emit({ phase: 'acting', message: (steps.length > 1 ? (i + 1) + '/' + steps.length + ' · ' : '') + detail })
          if (needsStepConfirmation({ remote, action, item, dest, obs })) {
            const approved = await confirm({ app: label(obs.window.app), detail, signal })
            check()
            if (!approved) return done('已取消')
            const fresh = await read()
            if (fresh.window.id !== bound) throw stale()
            if (item) {
              const current = (focus ? windowsFor(fresh, step.app) : fresh.controls).find(c => same(c, item))
              if (!current || (!focus && current.enabled === false)) throw stale()
              if (!focus) Object.assign(action, center(current))
            }
            if (dest) {
              const current = fresh.controls.find(c => same(c, dest))
              if (!current || current.enabled === false) throw stale()
              const point = center(current)
              action.toX = point.x
              action.toY = point.y
            }
          }
          check()
          // Do not replay an in-flight OS action whose effect is uncertain.
          turn.rest = []
          const release = await beforeAct(action, signal)
          try {
            check()
            const result = await driver.act(action, { signal })
            check()
            if (!result?.ok) throw safeError('没有确认操作结果，请检查目标窗口')
            lastExcel = type === 'excel' && step.op !== 'undo' ? { id: bound, step } : undefined
            turn.rest = steps.slice(i + 1)
            summary = result.message || '已' + detail
          } finally { release?.() }
        }
        completed.push(step)
        turn.finished = completed.length
      }
      if (completed.length && !['undo', 'resume', 'replay'].includes(first?.type)) lastSteps = completed
      if (recording && completed.length) {
        const next = recipe([...recording, ...completed])
        if (!next) {
          recording = undefined
          return done('操作已完成；含输入文字、编号、不可回放步骤或超过 20 步，已取消录制')
        }
        recording = next
        summary += ' · 已录制 ' + next.length + ' 步'
      }
      const result = completed.length > 1 ? '已完成 ' + completed.length + ' 步 · ' + summary : summary
      if (text && !completed.some(step => step.type === 'type')) history = [...history.slice(-3), { text, result }]
      done(advice && steps.every(s => s.type === 'mark') ? advice : result)
    } catch (e) {
      if (!signal.aborted) {
        if (turn.agent && mission) {
          emit({progress:{seq:mission.seq,max:pilotLimit('desktop.pilot.decisions'),count:mission.count,
            usage:{...mission.usage},ms:pilotLimit('desktop.pilot.active_ms')-(mission.remaining??0)}})
        }
        const progress = turn.total && turn.finished ? '已完成 ' + turn.finished + ' 步。' : ''
        emit({ phase: 'error', message: progress + errorMessage(e), choices: [] })
      }
    } finally {
      if (active === turn) active = undefined
    }
  }
  return {
    run, refresh, stop,
    get tracking() { return !!selection },
    get busy() { return !!active },
    select: id => run('', id),
    async list() {
      try {
        emit({workflows:await store.list()})
        const row=await checkpoint?.read()
        if (row && !active && !mission) emit({phase:'paused',message:'上次已执行 '+row.count+' 步'+
          (row.pending?'，最后一步结果尚未确认':'')+'，请先核对当前画面。'})
      } catch {emit({message:'无法读取本机流程或恢复记录'})}
    },
    async remember(name) {
      if (active || !validName(name) || !mission?.verified || !recipe(lastSteps)) return emit({message:'只有已核验且不含输入文字、坐标的步骤可保存'})
      try { emit({workflows:await store.save(name,lastSteps),message:'已保存至本机工作流'}) }
      catch (e) { emit({message:errorMessage(e)}) }
    },
    async forget(name) {
      try { emit({ workflows: await store.forget(name) }) }
      catch { emit({ message: '删除流程失败' }) }
    },
    dispose() {
      disposed = true
      interrupt()
      driver.dispose()
      history = []; lastSteps = []; recording = selection = pending = paused = undefined
    },
  }
}
