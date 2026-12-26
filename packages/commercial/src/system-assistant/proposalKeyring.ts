/**
 * External master keyring loader and AES-256-GCM AAD sealer for PG `system_action_proposals`.
 *
 * Security invariants:
 * - Fail-closed on missing/invalid keyring, unsafe file mode, symlink, unknown keyId, or auth failure.
 * - Never silently generates or overwrites encryption keys.
 * - Error messages never leak key material, hex/base64 fragments, or raw JSON contents.
 */
import { inlineProposalKeyring, proposalKeyringPath } from '../configRegistry/systemActionSettings.js'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'

export { PROPOSAL_KEYRING_FILE_ENV, PROPOSAL_KEYRING_JSON_ENV } from '../configRegistry/systemActionSettings.js'

const KEY_ID_RE = /^[A-Za-z0-9._-]{1,64}$/
const HEX_KEY_RE = /^[0-9a-fA-F]{64}$/
const BASE64_KEY_RE = /^[A-Za-z0-9+/]+={0,2}$/
const FORBIDDEN_KEY_IDS = new Set(['__proto__', 'constructor', 'prototype'])
const KEY_BYTES = 32
const IV_BYTES = 12
const AUTH_TAG_BYTES = 16
const MAX_KEYRING_FILE_BYTES = 1024 * 1024

export type ProposalKeyringErrorCode =
  | 'KEYRING_MISSING'
  | 'KEYRING_INVALID'
  | 'KEY_NOT_FOUND'
  | 'DECRYPT_FAILED'

export class ProposalKeyringError extends Error {
  readonly code: ProposalKeyringErrorCode

  constructor(code: ProposalKeyringErrorCode, message: string) {
    super(message)
    this.name = 'ProposalKeyringError'
    this.code = code
  }
}

export interface ProposalSealAad {
  readonly proposalId: string
  readonly userId: string
  readonly operationId: string
  readonly frozenInputHash: string
}

export interface SealedProposalPayload {
  readonly keyId: string
  readonly ciphertext: Buffer
  readonly iv: Buffer
  readonly tag: Buffer
}

function errorCode(err: unknown): string | undefined {
  return err && typeof err === 'object' && 'code' in err ? String(err.code) : undefined
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isValidKeyId(keyId: unknown): keyId is string {
  return typeof keyId === 'string' && KEY_ID_RE.test(keyId) && !FORBIDDEN_KEY_IDS.has(keyId)
}

function decodeKeyMaterial(encoded: unknown): Buffer {
  if (typeof encoded !== 'string') {
    throw new ProposalKeyringError('KEYRING_INVALID', 'Keyring entry must be an encoded string')
  }
  const trimmed = encoded.trim()
  if (HEX_KEY_RE.test(trimmed)) {
    const buf = Buffer.from(trimmed, 'hex')
    if (buf.length === KEY_BYTES) return buf
    buf.fill(0)
  }
  if (BASE64_KEY_RE.test(trimmed) && trimmed.length % 4 === 0) {
    const buf = Buffer.from(trimmed, 'base64')
    if (buf.length === KEY_BYTES && buf.toString('base64') === trimmed) {
      return buf
    }
    buf.fill(0)
  }
  throw new ProposalKeyringError(
    'KEYRING_INVALID',
    'Keyring entry must be a 32-byte hex or standard base64 key',
  )
}

function encodeCanonicalAad(aad: ProposalSealAad, errorOnInvalid: ProposalKeyringErrorCode): Buffer {
  if (
    !aad ||
    typeof aad.proposalId !== 'string' ||
    aad.proposalId.length === 0 ||
    typeof aad.userId !== 'string' ||
    aad.userId.length === 0 ||
    typeof aad.operationId !== 'string' ||
    aad.operationId.length === 0 ||
    typeof aad.frozenInputHash !== 'string' ||
    aad.frozenInputHash.length === 0
  ) {
    throw new ProposalKeyringError(errorOnInvalid, 'Proposal seal AAD fields must be non-empty strings')
  }
  return Buffer.from(
    JSON.stringify([aad.proposalId, aad.userId, aad.operationId, aad.frozenInputHash]),
    'utf8',
  )
}

export class ProposalKeyring {
  readonly activeKeyId: string
  private readonly keys: Map<string, Buffer>
  private disposed = false

  constructor(activeKeyId: string, keys: ReadonlyMap<string, Buffer>) {
    if (!isValidKeyId(activeKeyId)) {
      throw new ProposalKeyringError('KEYRING_INVALID', 'Proposal keyring activeKeyId is invalid')
    }
    const copied = new Map<string, Buffer>()
    try {
      for (const [id, material] of keys.entries()) {
        if (!isValidKeyId(id) || !Buffer.isBuffer(material) || material.length !== KEY_BYTES) {
          throw new ProposalKeyringError(
            'KEYRING_INVALID',
            'Proposal keyring contains an invalid key entry',
          )
        }
        copied.set(id, Buffer.from(material))
      }
      if (!copied.has(activeKeyId)) {
        throw new ProposalKeyringError(
          'KEYRING_INVALID',
          'Proposal keyring activeKeyId is missing from keys',
        )
      }
    } catch (err) {
      for (const buf of copied.values()) buf.fill(0)
      copied.clear()
      throw err
    }
    this.activeKeyId = activeKeyId
    this.keys = copied
  }

  keyIds(): readonly string[] {
    if (this.disposed) return []
    return [...this.keys.keys()]
  }

  hasKey(keyId: string): boolean {
    if (this.disposed) return false
    return this.keys.has(keyId)
  }

  seal(plaintext: Buffer | string, aad: ProposalSealAad): SealedProposalPayload {
    if (this.disposed) {
      throw new ProposalKeyringError('KEY_NOT_FOUND', 'Proposal keyring has been disposed')
    }
    const key = this.keys.get(this.activeKeyId)
    if (!key) {
      throw new ProposalKeyringError('KEY_NOT_FOUND', 'Active proposal encryption key is unavailable')
    }
    const aadBuf = encodeCanonicalAad(aad, 'KEYRING_INVALID')
    const plainBuf = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext, 'utf8')
    const iv = randomBytes(IV_BYTES)
    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: AUTH_TAG_BYTES })
    cipher.setAAD(aadBuf)
    const ciphertext = Buffer.concat([cipher.update(plainBuf), cipher.final()])
    const tag = cipher.getAuthTag()
    return { keyId: this.activeKeyId, ciphertext, iv, tag }
  }

  unseal(sealed: SealedProposalPayload, aad: ProposalSealAad): Buffer {
    if (this.disposed) {
      throw new ProposalKeyringError('KEY_NOT_FOUND', 'Proposal keyring has been disposed')
    }
    if (!sealed || typeof sealed.keyId !== 'string') {
      throw new ProposalKeyringError('DECRYPT_FAILED', 'Sealed proposal payload is malformed')
    }
    const key = this.keys.get(sealed.keyId)
    if (!key) {
      throw new ProposalKeyringError('KEY_NOT_FOUND', 'Proposal encryption key was not found in keyring')
    }
    if (
      !Buffer.isBuffer(sealed.ciphertext) ||
      !Buffer.isBuffer(sealed.iv) ||
      sealed.iv.length !== IV_BYTES ||
      !Buffer.isBuffer(sealed.tag) ||
      sealed.tag.length !== AUTH_TAG_BYTES
    ) {
      throw new ProposalKeyringError('DECRYPT_FAILED', 'Sealed proposal payload is malformed')
    }
    const aadBuf = encodeCanonicalAad(aad, 'DECRYPT_FAILED')
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, sealed.iv, {
        authTagLength: AUTH_TAG_BYTES,
      })
      decipher.setAAD(aadBuf)
      decipher.setAuthTag(sealed.tag)
      return Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()])
    } catch {
      throw new ProposalKeyringError(
        'DECRYPT_FAILED',
        'Failed to authenticate or decrypt sealed proposal payload',
      )
    }
  }

  dispose(): void {
    if (this.disposed) return
    for (const buf of this.keys.values()) {
      buf.fill(0)
    }
    this.keys.clear()
    this.disposed = true
  }
}

export function parseProposalKeyringJson(raw: string): ProposalKeyring {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new ProposalKeyringError('KEYRING_INVALID', 'Proposal keyring JSON is empty')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new ProposalKeyringError('KEYRING_INVALID', 'Proposal keyring JSON could not be parsed')
  }
  if (!isPlainObject(parsed)) {
    throw new ProposalKeyringError('KEYRING_INVALID', 'Proposal keyring JSON must be an object')
  }
  if (parsed.version !== 1) {
    throw new ProposalKeyringError('KEYRING_INVALID', 'Unsupported proposal keyring version')
  }
  if (!isValidKeyId(parsed.activeKeyId)) {
    throw new ProposalKeyringError('KEYRING_INVALID', 'Proposal keyring activeKeyId is invalid')
  }
  if (!isPlainObject(parsed.keys)) {
    throw new ProposalKeyringError('KEYRING_INVALID', 'Proposal keyring keys map is invalid')
  }

  const entries = Object.entries(parsed.keys)
  if (entries.length === 0) {
    throw new ProposalKeyringError('KEYRING_INVALID', 'Proposal keyring must contain at least one key')
  }

  const decoded = new Map<string, Buffer>()
  try {
    for (const [keyId, encoded] of entries) {
      if (!isValidKeyId(keyId)) {
        throw new ProposalKeyringError('KEYRING_INVALID', 'Proposal keyring contains an invalid key ID')
      }
      decoded.set(keyId, decodeKeyMaterial(encoded))
    }
    if (!decoded.has(parsed.activeKeyId)) {
      throw new ProposalKeyringError(
        'KEYRING_INVALID',
        'Proposal keyring activeKeyId is not present in keys',
      )
    }
    return new ProposalKeyring(parsed.activeKeyId, decoded)
  } finally {
    for (const buf of decoded.values()) buf.fill(0)
    decoded.clear()
  }
}

export function loadProposalKeyringFromFile(filePath: string): ProposalKeyring {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    throw new ProposalKeyringError('KEYRING_MISSING', 'Proposal keyring file path is missing')
  }

  let fd: number
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch (err) {
    const code = errorCode(err)
    if (code === 'ENOENT') {
      throw new ProposalKeyringError('KEYRING_MISSING', 'Proposal keyring file does not exist')
    }
    if (code === 'ELOOP') {
      throw new ProposalKeyringError(
        'KEYRING_INVALID',
        'Proposal keyring file must not be a symbolic link',
      )
    }
    if (code === 'EISDIR') {
      throw new ProposalKeyringError(
        'KEYRING_INVALID',
        'Proposal keyring path must be a regular file',
      )
    }
    throw new ProposalKeyringError('KEYRING_INVALID', 'Proposal keyring file could not be opened')
  }

  let rawBuffer: Buffer | undefined
  try {
    const info = fstatSync(fd)
    if (!info.isFile()) {
      throw new ProposalKeyringError(
        'KEYRING_INVALID',
        'Proposal keyring path must be a regular file',
      )
    }
    if ((info.mode & 0o777) !== 0o600) {
      throw new ProposalKeyringError(
        'KEYRING_INVALID',
        'Proposal keyring file permissions must be 0600',
      )
    }
    if (info.size === 0 || info.size > MAX_KEYRING_FILE_BYTES) {
      throw new ProposalKeyringError('KEYRING_INVALID', 'Proposal keyring file size is invalid')
    }
    rawBuffer = readFileSync(fd)
    return parseProposalKeyringJson(rawBuffer.toString('utf8'))
  } finally {
    rawBuffer?.fill(0)
    closeSync(fd)
  }
}

export function loadProposalKeyringFromEnv(env?: NodeJS.ProcessEnv): ProposalKeyring {
  const filePath = proposalKeyringPath(env)
  if (filePath) {
    return loadProposalKeyringFromFile(filePath)
  }
  const inlineJson = inlineProposalKeyring(env)
  if (inlineJson) {
    return parseProposalKeyringJson(inlineJson)
  }
  throw new ProposalKeyringError(
    'KEYRING_MISSING',
    'Proposal keyring environment configuration is missing',
  )
}
