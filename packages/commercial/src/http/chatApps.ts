import { ChatIssue } from '../chatApps/hub.js'
import { platforms } from '../chatApps/protocol.js'
import { authenticateActiveCommercialUser } from './activeUserAuth.js'
import { extractBearer } from './auth.js'
import type { RouteHandler } from './routes/shared.js'
import { sendJson, readJsonBody, isObj, HttpError } from './util.js'

export const handleChatApps: RouteHandler = async (req, res, _ctx, deps) => {
  if (!deps.isSelfhostV5 || !deps.chatApps) throw new HttpError(404, 'NOT_FOUND', '未开放聊天应用')
  if (!extractBearer(req)) throw new HttpError(401, 'UNAUTHORIZED', '请重新登录。')
  const user = await authenticateActiveCommercialUser(req, deps.jwtSecret)
  res.setHeader('Cache-Control', 'private, no-store')
  const hub = deps.chatApps
  if (req.method === 'GET') {
    sendJson(res, 200, { items: await hub.list(user.id) })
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
      model: str('model'),
      agent: str('agent'),
      id: str('id'),
      secret: str('secret'),
      revision: str('revision'),
      group: body.group === true,
      notify: body.notify === true,
    })
    sendJson(res, 200, result)
  } catch (e) {
    // Never log raw SDK/errors: several providers embed credentials in URLs.
    if (e instanceof ChatIssue) throw new HttpError(409, 'CHAT_APP_CONFLICT', e.message)
    throw new HttpError(502, 'CHAT_APP_UNAVAILABLE', '连接服务暂时不可用，请检查配置或稍后再试。')
  }
}
