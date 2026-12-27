import { randomUUID } from 'node:crypto'
import { InvalidBot, requestChatJson } from '../transport/chatApi.js'
import type { Channel } from './protocol.js'

const api = 'https://api.dingtalk.com/v1.0/'
const surfaceId = 'answer'
const catalogId = 'https://dingtalk.com/card/a2ui/catalogs/public/catalog.json'
const message = (body: object) => JSON.stringify({ version: 'v1.0', ...body })

interface DingCallback {
  senderId: string
  conversationType: string
  conversationId?: string
  isInAtList?: boolean
  senderStaffId?: string
  senderCorpId?: string
  chatbotCorpId?: string
  robotCode?: string
}

// sessionWebhook can only post new messages. AI cards use the *same* callback's
// staff or conversation ID; never substitute encrypted senderId or another DM.
function destination(b: DingCallback, robotCode: string) {
  const group = b.conversationType === '2'
  if (group ? b.isInAtList !== true : b.conversationType !== '1') return
  if (!group && b.senderCorpId && b.chatbotCorpId && b.senderCorpId !== b.chatbotCorpId) return
  const id = group ? b.conversationId : b.senderStaffId
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_.+/=-]{1,256}$/.test(id)) return
  return group
    ? {
        openSpaceId: `dtv1.card//im_group.${id}`,
        imGroupOpenSpaceModel: { supportForward: false },
        imGroupOpenDeliverModel: { robotCode },
      }
    : {
        openSpaceId: `dtv1.card//im_robot.${id}`,
        imRobotOpenSpaceModel: { supportForward: false },
        imRobotOpenDeliverModel: { robotCode },
      }
}

// A2UI JSON cards need AICard.Instance.Write, not a preconfigured template.
// Keep credentials and negative capability caching local to one connection.
export function dingCards({ bot, signal }: Pick<Channel, 'bot' | 'signal'>) {
  let token = ''
  let expires = 0
  let disabledUntil = 0

  async function send(create: boolean, body: object) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(3000)])
    if (!token || Date.now() >= expires) {
      const auth = await requestChatJson(
        `${api}oauth2/accessToken`,
        { appKey: bot.id, appSecret: bot.secret },
        { signal: deadline },
      )
      if (typeof auth.accessToken !== 'string' || !auth.accessToken) throw new InvalidBot()
      token = auth.accessToken
      expires = Number.isFinite(auth.expireIn) ? Date.now() + (auth.expireIn - 60) * 1000 : 0
    }
    const route = create ? 'createAndDeliver' : 'update'
    const res = await requestChatJson(`${api}card/ai/instances/${route}`, body, {
      method: create ? 'POST' : 'PUT',
      dingTalkToken: token,
      signal: deadline,
    })
    if (res.success !== true || (create && res.result?.deliverResults?.[0]?.success !== true))
      throw new Error('DingTalk card delivery failed')
  }

  return (b: DingCallback) => {
    if (signal.aborted || Date.now() < disabledUntil || !bot.sender || bot.sender !== b.senderId)
      return
    if (b.robotCode && b.robotCode !== bot.id) return
    const target = destination(b, bot.id)
    if (!target) return
    const outTrackId = randomUUID()
    let state: 'new' | 'open' | 'closed' = 'new'
    // The hub serializes and coalesces all updates. Never create a second card
    // after an ambiguous response; let the hub fall back to the original hook.
    return async (text: string, final: boolean) => {
      if (state === 'closed') throw new Error('DingTalk card closed')
      const create = state === 'new'
      if (create || final) state = 'closed'
      const flowStatus = final ? 'FINISH' : 'INPUTTING'
      const payload = create
        ? {
            ...target,
            summary: '请更新钉钉至 8.5.10 或更高版本，或在从简查看完整回复。',
            a2uiMessages: [
              message({ createSurface: { surfaceId, catalogId } }),
              message({ updateDataModel: { surfaceId, path: '/', value: { text } } }),
              message({
                updateComponents: {
                  surfaceId,
                  components: [{ id: 'root', component: 'Text', text: { path: '/text' } }],
                },
              }),
            ],
          }
        : {
            outUpdateId: randomUUID(),
            a2uiMessages: [message({ updateDataModel: { surfaceId, path: '/text', value: text } })],
          }
      try {
        await send(create, { outTrackId, flowStatus, ...payload })
        if (!final) state = 'open'
      } catch (error) {
        if (error instanceof InvalidBot) {
          disabledUntil = Date.now() + 300_000
          token = ''
        }
        throw error
      }
    }
  }
}
