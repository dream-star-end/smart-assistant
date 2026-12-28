import { type Static, Type } from '@sinclair/typebox'

export const PERSONAL_CHAT_PLATFORMS = ['wechat', 'qq', 'wecom', 'feishu', 'dingtalk'] as const
export const PERSONAL_CHAT_LABELS = {
  wechat: '微信',
  qq: 'QQ',
  wecom: '企业微信',
  feishu: '飞书',
  dingtalk: '钉钉',
} as const

const platform = Type.Union(PERSONAL_CHAT_PLATFORMS.map((p) => Type.Literal(p)))
const state = Type.Optional(
  Type.Union([
    Type.Literal('online'),
    Type.Literal('connecting'),
    Type.Literal('retrying'),
    Type.Literal('paused'),
    Type.Literal('failed'),
  ]),
)
const states = Type.Object(
  {
    wechat: state,
    qq: state,
    wecom: state,
    feishu: state,
    dingtalk: state,
  },
  { additionalProperties: false },
)

const probe = Type.Optional(
  Type.Union([
    Type.Literal('ok'),
    Type.Literal('failed'),
    Type.Literal('limited'),
    Type.Literal('unsupported'),
  ]),
)
const channel = Type.Optional(
  Type.Object(
    {
      text: probe,
      receive: probe,
      send: probe,
      stream: probe,
      push: probe,
      notify: Type.Optional(Type.Boolean()),
      quiet: Type.Optional(Type.Boolean()),
      route: Type.Optional(Type.Union([Type.Literal('primary'), Type.Literal('backup')])),
      agent: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9_-]{1,64}$' })),
      sync: Type.Optional(Type.Boolean()),
      observedAt: Type.Optional(Type.Integer({ minimum: 1, maximum: 8640000000000000 })),
    },
    { additionalProperties: false },
  ),
)
const health = Type.Object(
  {
    wechat: channel,
    qq: channel,
    wecom: channel,
    feishu: channel,
    dingtalk: channel,
  },
  { additionalProperties: false },
)

/** Master-only, turn-local information, never an authorization to send. For a
 * group the channel of origin is all the receiving agent is allowed to know. */
export const PersonalChatContext = Type.Union([
  Type.Object({ group: Type.Literal(true), platform }, { additionalProperties: false }),
  Type.Object(
    {
      group: Type.Literal(false),
      platform: Type.Optional(platform),
      states,
      health: Type.Optional(health),
    },
    { additionalProperties: false },
  ),
])
export type PersonalChatContext = Static<typeof PersonalChatContext>
