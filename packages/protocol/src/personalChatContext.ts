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

/** Master-only, turn-local information, never an authorization to send. For a
 * group the channel of origin is all the receiving agent is allowed to know. */
export const PersonalChatContext = Type.Union([
  Type.Object({ group: Type.Literal(true), platform }, { additionalProperties: false }),
  Type.Object(
    {
      group: Type.Literal(false),
      platform: Type.Optional(platform),
      states,
    },
    { additionalProperties: false },
  ),
])
export type PersonalChatContext = Static<typeof PersonalChatContext>
