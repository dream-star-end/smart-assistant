import { parseQuickConfirmationCommand } from './assistantBridge.js'
import type { Incoming } from './protocol.js'

type Pending = { sender: string; ids: Set<string>; result: Promise<boolean>; until: number }

// One short admission window on one binding. A question cannot open the
// window itself, alter the pairing sender or run a delayed approval.
export function pairingWindow(signal: AbortSignal, remember: (id: string) => void) {
  let active: Pending | undefined
  async function begin(message: Incoming, commit: () => Promise<boolean>) {
    if (active || signal.aborted) return
    const result = Promise.resolve().then(commit)
    active = {
      sender: message.sender,
      result,
      ids: new Set([message.id]),
      until: Date.now() + 10000,
    }
    try {
      await result
    } finally {
      active = undefined
    }
  }

  async function wait(message: Incoming, challenge?: string) {
    const ticket = active
    if (
      !ticket ||
      signal.aborted ||
      message.group ||
      ticket.sender !== message.sender ||
      !message.id ||
      ticket.ids.has(message.id) ||
      ticket.ids.size >= 5 ||
      typeof message.text !== 'string' ||
      message.text.trim() === challenge
    )
      return false
    ticket.ids.add(message.id)
    // Even a rejected instruction must not become actionable on a replay
    // after the binding has committed.
    remember(message.id)
    const cmd = message.text.trim()
    const control =
      parseQuickConfirmationCommand(cmd) ||
      /^(?:\/|同意|批准|确认执行|通过|帮我确认|拒绝|停止|取消任务)/.test(cmd)
    const remaining = Math.max(0, ticket.until - Date.now())
    let timer: ReturnType<typeof setTimeout> | undefined
    const expired = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), remaining)
      timer.unref()
    })
    const ok = remaining > 0 && (await Promise.race([ticket.result, expired]).catch(() => false))
    clearTimeout(timer)
    if (signal.aborted) return false
    if (ok && !control) return true
    await message.reply(
      ok
        ? '已连接。配对期间的操作指令未执行，请重新确认。'
        : '连接尚未确认，这条消息未处理。请在从简查看连接状态，连接成功后重新发送。',
    )
    return false
  }
  return { begin, wait }
}
