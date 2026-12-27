/**
 * 默认连接器 · Google Drive（oauth2-auth-code · platform 平台一键授权）。
 *
 * Google Drive REST API v3：`Authorization: Bearer <access_token>`。
 * - 授权域：`https://accounts.google.com:443`（带 PKCE S256 与 access_type=offline/prompt=consent 拿 refresh_token）
 * - 换码/撤销域：`https://oauth2.googleapis.com:443`（Google refresh 通常不轮换 refresh_token，refreshRotation=false）
 * - API 域：`https://www.googleapis.com:443`（同域覆盖 `/oauth2/v3/userinfo` 身份探针与 `/drive/v3/*` 文件接口）
 * - identity probe：`GET /oauth2/v3/userinfo` → `{sub, email, name}`（零必填 query 参数）
 * - 写操作：`create_folder` / `update_file_metadata` / `copy_file` 均为 write（走 propose-then-commit 确认门）。
 *
 * 凭据由超管通过 `PUT /api/admin/connectors/platform-oauth-apps/google-drive` 加密配置；
 * 未配置前目录自动 fail-closed 隐藏，配置后全站用户可一键跳转 Google 授权（零配置）。
 */

import type { DefaultConnector } from './types.js'

const AUTH_ORIGIN = 'https://accounts.google.com:443'
const TOKEN_ORIGIN = 'https://oauth2.googleapis.com:443'
const API_ORIGIN = 'https://www.googleapis.com:443'

export const googleDriveDefault: DefaultConnector = {
  featured: true,
  category: 'office-docs',
  useCases: [
    '按文件名、类型或修改时间搜索并整理 Google Drive 云端文件与目录',
    '查看文件元数据与文档评论，并在逐次确认下新建文件夹、改名或复制文件',
  ],
  tags: ['连接器', 'Google', 'GoogleDrive', '云盘'],
  spec: {
    id: 'google-drive',
    label: 'Google Drive',
    description:
      'Google Drive 集成：一键授权连接 Google 云端硬盘，支持检索文件与评论，并在逐次确认下新建目录、修改元数据与复制文件。',
    authMode: 'oauth2-auth-code',
    auth: {
      authorizeEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenEndpoint: 'https://oauth2.googleapis.com/token',
      revokeEndpoint: 'https://oauth2.googleapis.com/revoke',
      clientProvisioning: 'platform',
      clientAuth: 'form',
      scopeSeparator: ' ',
      scopes: [
        'openid',
        'https://www.googleapis.com/auth/userinfo.email',
        'https://www.googleapis.com/auth/userinfo.profile',
        'https://www.googleapis.com/auth/drive',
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
      accountKeyPointer: '/sub',
      accountHintPointer: '/email',
    },
    actions: [
      {
        id: 'whoami',
        description: '获取当前授权 Google 账号的唯一标识、邮箱与昵称（identity probe）。',
        request: { method: 'GET', pathTemplate: '/oauth2/v3/userinfo' },
        params: { type: 'object', additionalProperties: false },
        result: {
          type: 'object',
          additionalProperties: false,
          properties: {
            sub: { type: 'string' },
            email: { type: 'string' },
            name: { type: 'string' },
          },
        },
        usesSlot: 'api-token',
      },
      {
        id: 'list_files',
        description: '按 Drive 查询语法（q）、排序与分页参数搜索或列出云盘文件与文件夹。',
        request: {
          method: 'GET',
          pathTemplate: '/drive/v3/files',
          query: {
            q: '/params/q',
            pageSize: '/params/pageSize',
            pageToken: '/params/pageToken',
            orderBy: '/params/orderBy',
            fields: '/params/fields',
            includeItemsFromAllDrives: '/params/includeItemsFromAllDrives',
            supportsAllDrives: '/params/supportsAllDrives',
          },
        },
        params: {
          type: 'object',
          additionalProperties: false,
          properties: {
            q: { type: 'string', maxLength: 1000 },
            pageSize: { type: 'integer', minimum: 1, maximum: 100 },
            pageToken: { type: 'string', maxLength: 512 },
            orderBy: { type: 'string', maxLength: 256 },
            fields: { type: 'string', maxLength: 512 },
            includeItemsFromAllDrives: { type: 'boolean' },
            supportsAllDrives: { type: 'boolean' },
          },
        },
        result: {
          type: 'object',
          additionalProperties: false,
          properties: {
            nextPageToken: { type: 'string' },
            incompleteSearch: { type: 'boolean' },
            files: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string' },
                  name: { type: 'string' },
                  mimeType: { type: 'string' },
                  size: { type: 'string' },
                  modifiedTime: { type: 'string' },
                  createdTime: { type: 'string' },
                  webViewLink: { type: 'string' },
                  trashed: { type: 'boolean' },
                  parents: { type: 'array', items: { type: 'string' } },
                },
              },
            },
          },
        },
        usesSlot: 'api-token',
      },
      {
        id: 'get_file',
        description: '按文件 ID 获取单个 Google Drive 文件的详细元数据（可传 fields 指定返回字段）。',
        request: {
          method: 'GET',
          pathTemplate: '/drive/v3/files/{/params/fileId}',
          query: {
            fields: '/params/fields',
            supportsAllDrives: '/params/supportsAllDrives',
          },
        },
        params: {
          type: 'object',
          additionalProperties: false,
          properties: {
            fileId: { type: 'string', minLength: 1, maxLength: 256 },
            fields: { type: 'string', maxLength: 512 },
            supportsAllDrives: { type: 'boolean' },
          },
          required: ['fileId'],
        },
        result: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            mimeType: { type: 'string' },
            description: { type: 'string' },
            size: { type: 'string' },
            createdTime: { type: 'string' },
            modifiedTime: { type: 'string' },
            webViewLink: { type: 'string' },
            webContentLink: { type: 'string' },
            starred: { type: 'boolean' },
            trashed: { type: 'boolean' },
            parents: { type: 'array', items: { type: 'string' } },
          },
        },
        usesSlot: 'api-token',
      },
      {
        id: 'list_comments',
        description: '列出指定云盘文件上的评论记录。',
        request: {
          method: 'GET',
          pathTemplate: '/drive/v3/files/{/params/fileId}/comments',
          query: {
            fields: '/params/fields',
            pageSize: '/params/pageSize',
            pageToken: '/params/pageToken',
            includeDeleted: '/params/includeDeleted',
          },
        },
        params: {
          type: 'object',
          additionalProperties: false,
          properties: {
            fileId: { type: 'string', minLength: 1, maxLength: 256 },
            fields: { type: 'string', maxLength: 512 },
            pageSize: { type: 'integer', minimum: 1, maximum: 100 },
            pageToken: { type: 'string', maxLength: 512 },
            includeDeleted: { type: 'boolean' },
          },
          required: ['fileId'],
        },
        result: {
          type: 'object',
          additionalProperties: false,
          properties: {
            nextPageToken: { type: 'string' },
            comments: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string' },
                  content: { type: 'string' },
                  createdTime: { type: 'string' },
                  modifiedTime: { type: 'string' },
                  resolved: { type: 'boolean' },
                  deleted: { type: 'boolean' },
                },
              },
            },
          },
        },
        usesSlot: 'api-token',
      },
      {
        id: 'create_folder',
        description: '在 Google Drive 创建新文件夹（需逐次确认）。',
        request: {
          method: 'POST',
          pathTemplate: '/drive/v3/files',
          query: {
            fields: '/params/fields',
            supportsAllDrives: '/params/supportsAllDrives',
          },
          bodyTemplate: {
            obj: {
              name: { ref: '/params/name' },
              mimeType: { lit: 'application/vnd.google-apps.folder' },
              parents: { ref: '/params/parents' },
              description: { ref: '/params/description' },
            },
          },
        },
        params: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 256 },
            parents: {
              type: 'array',
              items: { type: 'string', maxLength: 256 },
              maxItems: 10,
            },
            description: { type: 'string', maxLength: 2000 },
            fields: { type: 'string', maxLength: 512 },
            supportsAllDrives: { type: 'boolean' },
          },
          required: ['name'],
        },
        result: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            mimeType: { type: 'string' },
            webViewLink: { type: 'string' },
          },
        },
        usesSlot: 'api-token',
      },
      {
        id: 'update_file_metadata',
        description: '修改文件元数据：重命名、更新描述、加星标、移入/移出回收站或调整父目录（需逐次确认）。',
        request: {
          method: 'PATCH',
          pathTemplate: '/drive/v3/files/{/params/fileId}',
          query: {
            addParents: '/params/addParents',
            removeParents: '/params/removeParents',
            fields: '/params/fields',
            supportsAllDrives: '/params/supportsAllDrives',
          },
          bodyTemplate: {
            obj: {
              name: { ref: '/params/name' },
              description: { ref: '/params/description' },
              starred: { ref: '/params/starred' },
              trashed: { ref: '/params/trashed' },
            },
          },
        },
        params: {
          type: 'object',
          additionalProperties: false,
          properties: {
            fileId: { type: 'string', minLength: 1, maxLength: 256 },
            name: { type: 'string', minLength: 1, maxLength: 256 },
            description: { type: 'string', maxLength: 2000 },
            starred: { type: 'boolean' },
            trashed: { type: 'boolean' },
            addParents: { type: 'string', maxLength: 512 },
            removeParents: { type: 'string', maxLength: 512 },
            fields: { type: 'string', maxLength: 512 },
            supportsAllDrives: { type: 'boolean' },
          },
          required: ['fileId'],
        },
        result: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            mimeType: { type: 'string' },
            starred: { type: 'boolean' },
            trashed: { type: 'boolean' },
            webViewLink: { type: 'string' },
          },
        },
        usesSlot: 'api-token',
      },
      {
        id: 'copy_file',
        description: '复制指定的 Google Drive 文件到目标名称或目录（需逐次确认）。',
        request: {
          method: 'POST',
          pathTemplate: '/drive/v3/files/{/params/fileId}/copy',
          query: {
            fields: '/params/fields',
            supportsAllDrives: '/params/supportsAllDrives',
          },
          bodyTemplate: {
            obj: {
              name: { ref: '/params/name' },
              parents: { ref: '/params/parents' },
            },
          },
        },
        params: {
          type: 'object',
          additionalProperties: false,
          properties: {
            fileId: { type: 'string', minLength: 1, maxLength: 256 },
            name: { type: 'string', minLength: 1, maxLength: 256 },
            parents: {
              type: 'array',
              items: { type: 'string', maxLength: 256 },
              maxItems: 10,
            },
            fields: { type: 'string', maxLength: 512 },
            supportsAllDrives: { type: 'boolean' },
          },
          required: ['fileId'],
        },
        result: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            mimeType: { type: 'string' },
            webViewLink: { type: 'string' },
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
    actions: {},
  },
}
