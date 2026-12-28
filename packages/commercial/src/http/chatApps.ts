import { getPool } from '../db/index.js'
import { readQqBotConfig } from '../qqbot/config.js'
import { getQqBindingView } from '../qqbot/store.js'
import { getPreferences } from '../user/preferences.js'
import { ChatIssue } from '../chatApps/hub.js'
import { platforms } from '../chatApps/protocol.js'
import { authenticateActiveCommercialUser } from './activeUserAuth.js'
import { extractBearer } from './auth.js'
import { publicChatDelivery } from './chatDeliveryFiles.js'
import type { RouteHandler } from './routes/shared.js'
import { sendJson, readJsonBody, isObj, HttpError } from './util.js'

// An existing shared QQ binding must remain manageable even when the shared
// bot is offline. Don't expose any shared credentials or make other apps depend on it.
async function sharedQq(uid: string) {
  const view = await getQqBindingView(getPool(), uid)
  const available = !!readQqBotConfig()
  if (!available && !view.bound) return undefined
  const push = view.bound
    ? (await getPreferences(uid)).prefs.qq_proactive_push !== false
    : undefined
  return { ...view, available, push }
}

export const handleChatApps: RouteHandler = async (req, res, _ctx, deps) => {
  if (!deps.chatApps) throw new HttpError(404, 'NOT_FOUND', '未开放聊天应用')
  if (!extractBearer(req)) throw new HttpError(401, 'UNAUTHORIZED', '请重新登录。')
  const user = await authenticateActiveCommercialUser(req, deps.jwtSecret)
  res.setHeader('Cache-Control', 'private, no-store')
  const hub = deps.chatApps
  if (req.method === 'GET') {
    const delivery = new URL(req.url ?? '/', 'http://localhost').searchParams.get('delivery')
    if (delivery !== null) {
      const result = await deps.readChatDelivery?.(user.id, delivery).catch(() => {
        throw new HttpError(503, 'CHAT_APP_DELIVERY_UNAVAILABLE', '暂时无法读取附件，请稍后重试。')
      })
      if (!result) {
        throw new HttpError(410, 'CHAT_APP_DELIVERY_EXPIRED', '链接已过期或当前账号无权查看，请回到原会话查看。')
      }
      const view = await publicChatDelivery(delivery, result, hub.deliveryChecker(user.id))
      sendJson(res, 200, view, { 'Cache-Control': 'private, no-store' })
      return
    }
    const [items, qqShared, preferences, assistantSync] = await Promise.all([
      hub.list(user.id),
      sharedQq(user.id).catch(() => null),
      hub.preferences(user.id).catch(() => null),
      hub.assistantSync(user.id),
    ])
    sendJson(res, 200, { items, qqShared, preferences, assistantSync })
    return
  }
  if (!req.headers['content-type']?.startsWith('application/json'))
    throw new HttpError(415, 'INVALID_TYPE', '请使用 JSON。')
  const body = await readJsonBody(req, 8192)
  if (!isObj(body)) throw new HttpError(400, 'INVALID_INPUT', '无效操作。')
  const p = platforms.find((x) => x === body.platform)
  if (!p) throw new HttpError(400, 'INVALID_INPUT', '无效平台。')
  const str = (k: string) => (typeof body[k] === 'string' ? body[k].trim() : '')
  try {
    const result = await hub.change(user.id, p, {
      action: str('action'),
      ...(body.action === 'preferences' ? { preferences: body.preferences } : {}),
      expected: body.expected,
      model: str('model'),
      agent: str('agent'),
      id: str('id'),
      secret: str('secret'),
      revision: str('revision'),
      group: body.group === true,
      notify: typeof body.notify === 'boolean' ? body.notify : undefined,
      enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
    })
    sendJson(res, 200, result)
  } catch (e) {
    // Never log raw SDK/errors: several providers embed credentials in URLs.
    if (e instanceof ChatIssue) throw new HttpError(409, 'CHAT_APP_CONFLICT', e.message)
    throw new HttpError(502, 'CHAT_APP_UNAVAILABLE', '连接服务暂时不可用，请检查配置或稍后再试。')
  }
}
