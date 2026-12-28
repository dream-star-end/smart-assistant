import protobuf from 'protobufjs'
import { feishuBotId } from '../transport/chatApi.js'
import { feishuInbound } from './feishuContent.js'
import { feishuSender } from './feishuReply.js'
import { type Channel, InvalidBot, post } from './protocol.js'
import { stream } from './stream.js'

// Feishu PBBP2 long connection: echo the original 64-bit sequence and log IDs,
// not their (lossy) JS Number projections.
const Header = new protobuf.Type('Header')
  .add(new protobuf.Field('key', 1, 'string'))
  .add(new protobuf.Field('value', 2, 'string'))
export const Frame = new protobuf.Type('Frame')
  .add(Header)
  .add(new protobuf.Field('seq', 1, 'uint64'))
  .add(new protobuf.Field('log', 2, 'uint64'))
  .add(new protobuf.Field('service', 3, 'int32'))
  .add(new protobuf.Field('method', 4, 'int32'))
  .add(new protobuf.Field('headers', 5, 'Header', 'repeated'))
  .add(new protobuf.Field('encoding', 6, 'string'))
  .add(new protobuf.Field('payloadType', 7, 'string'))
  .add(new protobuf.Field('payload', 8, 'bytes'))
  .add(new protobuf.Field('logNew', 9, 'string'))

function eventBody(
  fragments: Map<string, Map<number, Buffer>>,
  h: Record<string, string>,
  payload: Uint8Array,
) {
  let body = Buffer.from(payload)
  const total = Number(h.sum ?? 1)
  const part = Number(h.seq ?? 0)
  if (total > 1) {
    if (
      !h.message_id ||
      total > 32 ||
      !Number.isInteger(part) ||
      part < 0 ||
      part >= total ||
      body.length > 65536
    )
      return
    const parts = fragments.get(h.message_id) ?? new Map<number, Buffer>()
    if (fragments.size >= 8 && !fragments.has(h.message_id)) fragments.clear()
    fragments.set(h.message_id, parts)
    parts.set(part, body)
    if (parts.size !== total) return
    fragments.delete(h.message_id)
    body = Buffer.concat(Array.from({ length: total }, (_, i) => parts.get(i)!))
  }
  return body
}

const root = 'https://open.feishu.cn'
export async function feishu(c: Channel, connect = stream) {
  const sender = feishuSender(c)
  const auth = await sender.token()
  const ownId = await feishuBotId(auth)
  const result = await post(`${root}/callback/ws/endpoint`, {
    AppID: c.bot.id,
    AppSecret: c.bot.secret,
  })
  if (result.code !== 0 || !result.data?.URL) throw new InvalidBot()
  const url = new URL(result.data.URL)
  const service = Number(url.searchParams.get('service_id'))
  const fragments = new Map<string, Map<number, Buffer>>()
  await connect(c, url, 'feishu.cn', (online) => ({
    open: () => {
      c.notify(sender.notify)
      online()
    },
    beat: (ws) =>
      ws.send(
        Frame.encode({
          seq: 0,
          log: 0,
          method: 0,
          service,
          headers: [{ key: 'type', value: 'ping' }],
        }).finish(),
      ),
    message(ws, raw) {
      const frame = Frame.toObject(Frame.decode(raw as Buffer))
      const h = Object.fromEntries(
        (frame.headers ?? []).map((a: { key: string; value: string }) => [a.key, a.value]),
      )
      if (frame.method !== 1 || h.type !== 'event' || !frame.payload) return
      const body = eventBody(fragments, h, frame.payload)
      if (!body) return
      const e = JSON.parse(body.toString('utf8'))
      ws.send(Frame.encode({ ...frame, payload: Buffer.from('{"code":200}') }).finish())
      if (e.header?.event_type !== 'im.message.receive_v1' || e.header.app_id !== c.bot.id) return
      const { message: m, sender: s } = e.event ?? {}
      if (
        s?.sender_type !== 'user' ||
        !s.sender_id?.open_id ||
        typeof m?.chat_id !== 'string' ||
        !m.chat_id ||
        typeof m.message_id !== 'string' ||
        !/^[A-Za-z0-9_-]{1,256}$/.test(m.message_id) ||
        !['p2p', 'group'].includes(m.chat_type)
      )
        return
      const group = m.chat_type === 'group'
      if (group && (!ownId || !m.mentions?.some((x: any) => x.id?.open_id === ownId))) return
      void c.deliver({
        id: m.message_id,
        sender: s.sender_id.open_id,
        ...feishuInbound(c, sender.token, s.sender_id.open_id, m),
        group: group ? m.chat_id : undefined,
        ...sender.replyTo(m.message_id),
      })
    },
  }))
}
