/**
 * 默认连接器 · Gmail（oauth2-auth-code · platform 平台一键授权）。
 *
 * Google Gmail REST API v1：`Authorization: Bearer <access_token>`。
 * - 授权域：`https://accounts.google.com:443`（带 PKCE S256 与 access_type=offline/prompt=consent 拿 refresh_token）
 * - 换码/撤销域：`https://oauth2.googleapis.com:443`（Google refresh 通常不轮换 refresh_token，refreshRotation=false）
 * - API 域：`https://gmail.googleapis.com:443`
 * - identity probe：`GET /gmail/v1/users/me/profile` → `{emailAddress, ...}`
 * - 写/发操作：`create_draft` / `modify_message_labels` / `trash_message` 为 write，`send_message` 为 send（走确认门+日上限）。
 *
 * 凭据由超管通过 `PUT /api/admin/connectors/platform-oauth-apps/google-gmail` 加密配置；
 * 未配置前目录自动 fail-closed 隐藏，配置后全站用户可一键跳转 Google 授权（零配置）。
 */

import type { DefaultConnector } from './types.js'

const AUTH_ORIGIN = 'https://accounts.google.com:443'
const TOKEN_ORIGIN = 'https://oauth2.googleapis.com:443'
const API_ORIGIN = 'https://gmail.googleapis.com:443'

export const googleGmailDefault: DefaultConnector = {
  featured: true,
  category: 'office-docs',
  useCases: [
    '按发件人、主题或时间搜索并总结 Gmail 邮件与会话',
    '在人工逐次确认下起草邮件草稿、发送邮件、归档或调整标签',
  ],
  tags: ['连接器', 'Google', 'Gmail', '邮箱'],
  spec: {
    id: 'google-gmail',
    label: 'Gmail',
    description:
      'Gmail 集成：一键授权连接 Google 邮箱，支持搜索与阅读邮件会话，并在逐次确认下创建草稿、发信与管理标签。',
    authMode: 'oauth2-auth-code',
    auth: {
      authorizeEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenEndpoint: 'https://oauth2.googleapis.com/token',
      revokeEndpoint: 'https://oauth2.googleapis.com/revoke',
      clientProvisioning: 'platform',
      clientAuth: 'form',
      scopeSeparator: ' ',
      scopes: [
        'https://www.googleapis.com/auth/gmail.readonly',
        'https://www.googleapis.com/auth/gmail.compose',
        'https://www.googleapis.com/auth/gmail.modify',
      ],
      fixedExtraParams: {
        access_type: 'offline',
        prompt: 'consent',
        include_granted_scopes: 'true',
      },
      refreshRotation: false,
      refreshEncoding: 'form',
      pkce: 'required',
      tokenOutputs: {
        accessToken: '/access_token',
        refreshToken: '/refresh_token',
        expiresIn: '/expires_in',
      },
      apiCredentialPlacements: [{ source: 'access_token', placement: 'authorization-bearer' }],
    },
    originMode: 'fixed-reviewed',
    credentialPipeline: {
      nodes: [{ id: 'api-token', authMode: 'oauth2-auth-code', subject: 'user', audience: 'api' }],
    },
    identity: {
      probeActionId: 'whoami',
      accountKeyPointer: '/emailAddress',
      accountHintPointer: '/emailAddress',
    },
    actions: [
      {
        id: 'whoami',
        description: '获取当前授权 Gmail 邮箱地址与邮件、会话统计信息（identity probe）。',
        request: { method: 'GET', pathTemplate: '/gmail/v1/users/me/profile' },
        params: { type: 'object', additionalProperties: false },
        result: {
          type: 'object',
          additionalProperties: false,
          properties: {
            emailAddress: { type: 'string' },
            messagesTotal: { type: 'integer' },
            threadsTotal: { type: 'integer' },
            historyId: { type: 'string' },
          },
        },
        usesSlot: 'api-token',
      },
      {
        id: 'list_messages',
        description: '按 Gmail 搜索语法（q）或分页参数列出邮件 ID 与会话 ID。',
        request: {
          method: 'GET',
          pathTemplate: '/gmail/v1/users/me/messages',
          query: {
            q: '/params/q',
            maxResults: '/params/maxResults',
            pageToken: '/params/pageToken',
            includeSpamTrash: '/params/includeSpamTrash',
          },
        },
        params: {
          type: 'object',
          additionalProperties: false,
          properties: {
            q: { type: 'string', maxLength: 500 },
            maxResults: { type: 'integer', minimum: 1, maximum: 100 },
            pageToken: { type: 'string', maxLength: 256 },
            includeSpamTrash: { type: 'boolean' },
          },
        },
        result: {
          type: 'object',
          additionalProperties: false,
          properties: {
            messages: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string' },
                  threadId: { type: 'string' },
                },
              },
            },
            nextPageToken: { type: 'string' },
            resultSizeEstimate: { type: 'integer' },
          },
        },
        usesSlot: 'api-token',
      },
      {
        id: 'get_message',
        description: '按邮件 ID 获取单封邮件的标签、摘要、头信息及正文载荷。',
        request: {
          method: 'GET',
          pathTemplate: '/gmail/v1/users/me/messages/{/params/id}',
          query: { format: '/params/format' },
        },
        params: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', minLength: 1, maxLength: 128 },
            format: { type: 'string', enum: ['minimal', 'full', 'raw', 'metadata'] },
          },
          required: ['id'],
        },
        result: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string' },
            threadId: { type: 'string' },
            labelIds: { type: 'array', items: { type: 'string' } },
            snippet: { type: 'string' },
            internalDate: { type: 'string' },
            sizeEstimate: { type: 'integer' },
            raw: { type: 'string' },
            payload: {
              type: 'object',
              additionalProperties: false,
              properties: {
                mimeType: { type: 'string' },
                filename: { type: 'string' },
                headers: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      name: { type: 'string' },
                      value: { type: 'string' },
                    },
                  },
                },
                body: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    size: { type: 'integer' },
                    data: { type: 'string' },
                    attachmentId: { type: 'string' },
                  },
                },
                parts: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      partId: { type: 'string' },
                      mimeType: { type: 'string' },
                      filename: { type: 'string' },
                      body: {
                        type: 'object',
                        additionalProperties: false,
                        properties: {
                          size: { type: 'integer' },
                          data: { type: 'string' },
                          attachmentId: { type: 'string' },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        usesSlot: 'api-token',
      },
      {
        id: 'list_labels',
        description: '列出当前邮箱的所有系统标签与自定义标签。',
        request: { method: 'GET', pathTemplate: '/gmail/v1/users/me/labels' },
        params: { type: 'object', additionalProperties: false },
        result: {
          type: 'object',
          additionalProperties: false,
          properties: {
            labels: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string' },
                  name: { type: 'string' },
                  type: { type: 'string' },
                  messagesTotal: { type: 'integer' },
                  messagesUnread: { type: 'integer' },
                },
              },
            },
          },
        },
        usesSlot: 'api-token',
      },
      {
        id: 'list_threads',
        description: '按搜索语法列出邮件会话（Threads）列表。',
        request: {
          method: 'GET',
          pathTemplate: '/gmail/v1/users/me/threads',
          query: {
            q: '/params/q',
            maxResults: '/params/maxResults',
            pageToken: '/params/pageToken',
          },
        },
        params: {
          type: 'object',
          additionalProperties: false,
          properties: {
            q: { type: 'string', maxLength: 500 },
            maxResults: { type: 'integer', minimum: 1, maximum: 100 },
            pageToken: { type: 'string', maxLength: 256 },
          },
        },
        result: {
          type: 'object',
          additionalProperties: false,
          properties: {
            threads: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string' },
                  snippet: { type: 'string' },
                  historyId: { type: 'string' },
                },
              },
            },
            nextPageToken: { type: 'string' },
            resultSizeEstimate: { type: 'integer' },
          },
        },
        usesSlot: 'api-token',
      },
      {
        id: 'create_draft',
        description: '创建 Gmail 邮件草稿（raw 为 base64url 编码的 RFC 2822 邮件原文，需逐次确认）。',
        request: {
          method: 'POST',
          pathTemplate: '/gmail/v1/users/me/drafts',
          bodyTemplate: {
            obj: {
              message: {
                obj: {
                  raw: { ref: '/params/raw' },
                  threadId: { ref: '/params/threadId' },
                },
              },
            },
          },
        },
        params: {
          type: 'object',
          additionalProperties: false,
          properties: {
            raw: { type: 'string', minLength: 1, maxLength: 100000 },
            threadId: { type: 'string', maxLength: 128 },
          },
          required: ['raw'],
        },
        result: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string' },
            message: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                threadId: { type: 'string' },
              },
            },
          },
        },
        usesSlot: 'api-token',
      },
      {
        id: 'send_message',
        description: '发送 Gmail 邮件（raw 为 base64url 编码的 RFC 2822 邮件原文，需逐次确认）。',
        request: {
          method: 'POST',
          pathTemplate: '/gmail/v1/users/me/messages/send',
          bodyTemplate: {
            obj: {
              raw: { ref: '/params/raw' },
              threadId: { ref: '/params/threadId' },
            },
          },
        },
        params: {
          type: 'object',
          additionalProperties: false,
          properties: {
            raw: { type: 'string', minLength: 1, maxLength: 100000 },
            threadId: { type: 'string', maxLength: 128 },
          },
          required: ['raw'],
        },
        result: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string' },
            threadId: { type: 'string' },
            labelIds: { type: 'array', items: { type: 'string' } },
          },
        },
        usesSlot: 'api-token',
      },
      {
        id: 'modify_message_labels',
        description: '修改单封邮件的标签（可用于标记已读、加星标、归档等，需逐次确认）。',
        request: {
          method: 'POST',
          pathTemplate: '/gmail/v1/users/me/messages/{/params/id}/modify',
          bodyTemplate: {
            obj: {
              addLabelIds: { ref: '/params/addLabelIds' },
              removeLabelIds: { ref: '/params/removeLabelIds' },
            },
          },
        },
        params: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', minLength: 1, maxLength: 128 },
            addLabelIds: {
              type: 'array',
              items: { type: 'string', maxLength: 64 },
              maxItems: 20,
            },
            removeLabelIds: {
              type: 'array',
              items: { type: 'string', maxLength: 64 },
              maxItems: 20,
            },
          },
          required: ['id'],
        },
        result: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string' },
            threadId: { type: 'string' },
            labelIds: { type: 'array', items: { type: 'string' } },
          },
        },
        usesSlot: 'api-token',
      },
      {
        id: 'trash_message',
        description: '将指定邮件移入 Gmail 回收站（可于 30 天内恢复，需逐次确认）。',
        request: {
          method: 'POST',
          pathTemplate: '/gmail/v1/users/me/messages/{/params/id}/trash',
        },
        params: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', minLength: 1, maxLength: 128 },
          },
          required: ['id'],
        },
        result: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string' },
            threadId: { type: 'string' },
            labelIds: { type: 'array', items: { type: 'string' } },
          },
        },
        usesSlot: 'api-token',
      },
    ],
  },
  decision: {
    audience: {
      authorizationOrigins: [AUTH_ORIGIN],
      tokenOrigins: [TOKEN_ORIGIN],
      apiOrigins: [API_ORIGIN],
      unauthenticatedUploadOrigins: [],
    },
    actions: {
      send_message: { effect: 'send' },
    },
  },
}
