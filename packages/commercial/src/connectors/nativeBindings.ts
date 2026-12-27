import { HttpError } from '../http/util.js'
import { ConnectorError } from './errors.js'
import { validateWebdavBaseUrl } from './outboundPolicy.js'
import { presetImapConfig, verifyImapCredentials } from './providers/imap.js'
import { verifyNotionToken } from './providers/notion.js'
import { verifyWebdavCredentials } from './providers/webdav.js'
import { isDbProvider, type DbConnectorProvider } from './registry.js'
import { canonicalAccountIdentity, type ConnectorSecret } from './store.js'

export function requireStringField(obj: Record<string, unknown>, key: string, maxLen: number): string {
  const v = obj[key]
  if (typeof v !== 'string' || v.trim().length === 0 || v.length > maxLen) {
    throw new HttpError(400, 'VALIDATION_FAILED', `field ${key} required`)
  }
  return v.trim()
}

type Fields = Record<string, unknown>
type VerifiedBinding = { payload: ConnectorSecret; identity: string; accountHint: string }

// Only the built-ins that verify credentials directly may enter the form path.
// A new DB provider needs an explicit plan; it must never fall through to Notion.
const nativeVerification = {
  async webdav(fields: Fields): Promise<VerifiedBinding> {
    const serverUrl = requireStringField(fields, 'serverUrl', 1024)
    const username = requireStringField(fields, 'username', 256)
    const password = requireStringField(fields, 'password', 512)
    const base = validateWebdavBaseUrl(serverUrl) // 形状校验(https/无 userinfo/非 IP…)
    const normalizedUrl = `${base.origin}${base.basePath}`
    const identity = canonicalAccountIdentity('webdav', { origin: base.origin, username })
    const payload: ConnectorSecret = {
      schema_version: 1,
      account_identity: identity,
      account_identity_version: 1,
      serverUrl: normalizedUrl,
      username,
      password,
    }
    const accountHint = `${username}@${base.hostname}`
    await verifyWebdavCredentials(payload)
    return { payload, identity, accountHint }
  },
  async imap(fields: Fields): Promise<VerifiedBinding> {
    const email = requireStringField(fields, 'email', 254).toLowerCase()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new ConnectorError('VALIDATION_FAILED', 'email shape invalid')
    }
    const password = requireStringField(fields, 'password', 512)
    const preset = presetImapConfig(email)
    const imapHost =
      typeof fields.imapHost === 'string' && fields.imapHost.trim()
        ? fields.imapHost.trim()
        : preset?.imapHost
    const smtpHost =
      typeof fields.smtpHost === 'string' && fields.smtpHost.trim()
        ? fields.smtpHost.trim()
        : preset?.smtpHost
    const smtpPortRaw =
      typeof fields.smtpPort === 'string' && fields.smtpPort.trim()
        ? Number(fields.smtpPort.trim())
        : (preset?.smtpPort ?? 465)
    if (!imapHost || !smtpHost) {
      throw new ConnectorError('VALIDATION_FAILED', 'imapHost/smtpHost required for this domain')
    }
    if (smtpPortRaw !== 465 && smtpPortRaw !== 587) {
      throw new ConnectorError('OUTBOUND_BLOCKED', 'smtp port must be 465/587')
    }
    const identity = canonicalAccountIdentity('imap', { email })
    const payload: ConnectorSecret = {
      schema_version: 1,
      account_identity: identity,
      account_identity_version: 1,
      email,
      password,
      imapHost,
      imapPort: 993,
      smtpHost,
      smtpPort: smtpPortRaw,
    }
    const accountHint = email
    await verifyImapCredentials(payload)
    return { payload, identity, accountHint }
  },
  async notion(fields: Fields): Promise<VerifiedBinding> {
    const token = requireStringField(fields, 'token', 512)
    const who = await verifyNotionToken(token)
    const identity = canonicalAccountIdentity('notion', { botId: who.botId })
    const payload: ConnectorSecret = {
      schema_version: 1,
      account_identity: identity,
      account_identity_version: 1,
      token,
    }
    const accountHint = who.workspaceName ?? 'Notion'
    return { payload, identity, accountHint }
  },
  feishu: 'byoa',
} as const satisfies Record<DbConnectorProvider, 'byoa' | ((fields: Fields) => Promise<VerifiedBinding>)>

export function nativeBinding(id: string) {
  if (!isDbProvider(id)) return null
  const verify = nativeVerification[id]
  if (verify === 'byoa') return { kind: 'byoa' as const }
  return { kind: 'form' as const, provider: id, verify }
}

export type NativeFormBinding = Extract<ReturnType<typeof nativeBinding>, { kind: 'form' }>
