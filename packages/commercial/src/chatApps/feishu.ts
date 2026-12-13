import protobuf from 'protobufjs'
import { InvalidBot, post, type Channel } from './protocol.js'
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

const root = 'https://open.feishu.cn'
export async function feishu(c: Channel, connect = stream) {
  const credentials = { app_id: c.bot.id, app_secret: c.bot.secret }
  async function token() {
    const auth = await post(root + '/open-apis/auth/v3/tenant_access_token/internal', credentials)
    if (auth.code !== 0 || !auth.tenant_access_token) throw new InvalidBot()
    return String(auth.tenant_access_token)
  }
  const auth = await token()
  const info = await fetch(root + '/open-apis/bot/v3/info/', {
    signal: AbortSignal.timeout(10000),
    redirect: 'error',
    headers: { Authorization: 'Bearer ' + auth },
  })
  const ownId = ((await info.json()) as { bot?: { open_id: string } }).bot?.open_id
  const result = await post(root + '/callback/ws/endpoint', {
    AppID: c.bot.id,
    AppSecret: c.bot.secret,
  })
  if (result.code !== 0 || !result.data?.URL) throw new InvalidBot()
  const url = new URL(result.data.URL)
  const service = Number(url.searchParams.get('service_id'))
  const fragments = new Map<string, Map<number, Buffer>>()
  await connect(c, url, 'feishu.cn', (online) => ({
    open: () => {
      c.notify(async (text) => {
        if (!c.bot.sender) throw new Error('missing DM')
        const r = await post(
          root + '/open-apis/im/v1/messages?receive_id_type=open_id',
          { receive_id: c.bot.sender, msg_type: 'text', content: JSON.stringify({ text }) },
          await token(),
        )
        if (r.code !== 0) throw new Error('send failed')
      })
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
      let body = Buffer.from(frame.payload)
      const total = Number(h.sum ?? 1),
        part = Number(h.seq ?? 0)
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
      const e = JSON.parse(body.toString('utf8'))
      ws.send(Frame.encode({ ...frame, payload: Buffer.from('{"code":200}') }).finish())
      if (e.header?.event_type !== 'im.message.receive_v1' || e.header.app_id !== c.bot.id) return
      const { message: m, sender: s } = e.event ?? {}
      if (
        s?.sender_type !== 'user' ||
        !s.sender_id?.open_id ||
        !m?.chat_id ||
        !['p2p', 'group'].includes(m.chat_type)
      )
        return
      const group = m.chat_type === 'group'
      if (group && (!ownId || !m.mentions?.some((x: any) => x.id?.open_id === ownId))) return
      const text =
        m.message_type === 'text'
          ? String(JSON.parse(m.content).text ?? '')
              .replace(/@_user_\d+/g, '')
              .trim()
          : ''
      void c.deliver({
        id: m.message_id,
        sender: s.sender_id.open_id,
        text,
        group: group ? m.chat_id : undefined,
        reply: async (message) => {
          const r = await post(
            root + '/open-apis/im/v1/messages/' + encodeURIComponent(m.message_id) + '/reply',
            { msg_type: 'text', content: JSON.stringify({ text: message }) },
            await token(),
          )
          if (r.code !== 0) throw new Error('send failed')
        },
      })
    },
  }))
}
