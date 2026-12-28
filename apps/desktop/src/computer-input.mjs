import { randomUUID } from 'node:crypto'
import { isPinnedOrigin } from './security-policy.mjs'

// One way delivery to the ordinary chat composer. A page receipt only affects
// the shortcut's feedback: it never authorizes an action or accesses Electron.
function deliver(input) {
  if (location.origin !== input.origin ||
      (document.getElementById('pending-approval-bar-slot')?.dataset.sessionId || '') !== input.sessionId) {
    return { status: 'rejected', message: '对话已切换，请关闭后重开桌面助手' }
  }
  return new Promise(resolve => {
    const finish = result => {
      clearTimeout(timer)
      window.removeEventListener('clarvy:computer-receipt', receive)
      resolve(result)
    }
    const receive = event => {
      const reply = event.detail
      if (reply?.requestId !== input.detail.requestId ||
          !['sent', 'staged', 'rejected'].includes(reply.status)) return
      finish({ status: reply.status, message: typeof reply.message === 'string' ? reply.message.slice(0, 180) : '' })
    }
    const timer = setTimeout(() => finish(null), 12_000)
    window.addEventListener('clarvy:computer-receipt', receive)
    window.dispatchEvent(new CustomEvent('clarvy:computer-input', { detail: input.detail }))
  })
}

const rejected = message => ({ status: 'rejected', message })
const changed = () => rejected('账号、设备或对话已切换，请关闭后重开桌面助手')
const unknown = () => rejected('没有收到发送回执，请先查看对话，避免重复发送')
const sessionRead = "document.getElementById('pending-approval-bar-slot')?.dataset.sessionId || ''"

export function createComputerInput({ owner, show }) {
  function capture() {
    const view = owner()
    if (!view?.page || !view.account?.user || !view.device || !isPinnedOrigin(view.page.getURL(), view.origin)) return null
    const frame = view.page.mainFrame
    const session = frame.executeJavaScript(sessionRead).catch(() => null)
    return { ...view, frame, session }
  }

  async function submit({ text, intent }, signal, opened) {
    if (typeof text !== 'string' || !text.trim() || text.length > 4096) return rejected('请简短描述任务')
    if (!opened) return rejected('请登录从简并连接这台电脑，再关闭后重开桌面助手')
    const { origin, account, device, page, frame } = opened
    const valid = () => {
      const now = owner()
      return !signal.aborted && now?.page === page && now.account === account && now.device === device &&
        now.origin === origin && now.enrollment === opened.enrollment && !page.isDestroyed() &&
        page.mainFrame === frame && isPinnedOrigin(page.getURL(), origin)
    }
    let timer
    try {
      const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), 13_000) })
      const sessionId = await Promise.race([opened.session, timeout])
      if (typeof sessionId !== 'string' || !valid()) return changed()
      const detail = {
        requestId: randomUUID(), account: String(account.user), deviceId: device,
        text: text.trim(), intent: intent === 'guide' ? 'guide' : 'act',
      }
      show()
      if (!valid()) return changed()
      const payload = JSON.stringify({ detail, origin, sessionId })
      const result = await Promise.race([frame.executeJavaScript(`(${deliver.toString()})(${payload})`), timeout])
      return valid() && result ? result : unknown()
    } catch {
      return unknown()
    } finally {
      clearTimeout(timer)
    }
  }
  return { capture, submit }
}
