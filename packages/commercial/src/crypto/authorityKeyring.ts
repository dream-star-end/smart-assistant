/** Verification-only model authority projection, shared by master and egress. */
import { createHash } from 'node:crypto'
import { dirname } from 'node:path'
import {
  type AuthorityKeyring,
  MODEL_AUTHORITY_KEYRING_ENV,
  encodeAuthorityKeyring,
  keyringFingerprint,
  keyringKeyIds,
} from '@openclaude/protocol'
import { checkDirIntegrity, readHostStateUpdate } from '../bridgeSecret.js'

/** keyring 落盘路径 —— 与 bridge secret 同域(systemd StateDirectory=openclaude)。 */
export const DEFAULT_MODEL_AUTHORITY_KEYS_PATH = '/var/lib/openclaude/.v5-model-authority-keys'
/** 验签进程只允许打开这份公钥投影；绝不解析含 PKCS#8 私钥的 master 文件。 */
export const DEFAULT_MODEL_AUTHORITY_PUBLIC_KEYS_PATH =
  `${DEFAULT_MODEL_AUTHORITY_KEYS_PATH}.public`

/** keyId 前缀:`mak1_`(model authority key v1)+ sha256(pubRaw) 前 8 字节 hex。 */
const KEY_ID_PREFIX = 'mak1_'

export interface PublicKeyringFile {
  v: number
  keys: Array<{ keyId: string; publicRawB64u: string; createdAt: number }>
}

/** 只含公钥的独立落盘投影。egress 的进程内存从物理文件边界上拿不到私钥字段。 */
export class PublicKeyringSource {
  protected cached: PublicKeyringFile | null = null
  protected cachedStamp: string | null = null
  protected memory: PublicKeyringFile | null = null

  constructor(readonly path: string | null) {}

  read(opts: { allowMissing?: boolean } = {}): PublicKeyringFile | null {
    if (this.path === null) return this.memory
    const update = readHostStateUpdate(this.path, this.cachedStamp)
    if (update.kind === 'missing') {
      this.cached = null
      this.cachedStamp = null
      if (opts.allowMissing === true) return null
      throw new Error(`[model-authority] public keyring file missing: ${this.path}`)
    }
    if (update.kind === 'unchanged') return this.cached
    const parsed = parsePublicKeyringFile(update.text, this.path)
    this.cached = parsed
    this.cachedStamp = update.stamp
    return parsed
  }
}

// ---------------------------------------------------------------------------
// AuthorityKeyringReader —— 只读公钥(验签方 / env 注入方)
// ---------------------------------------------------------------------------

/**
 * **公钥 keyring 读取器**(无私钥、无铸钥能力)。
 *
 * 谁用它:
 *   - egress(独立进程)`/v1/messages` 的每请求验签 —— 每次取 ring 都 stat 文件,master
 *     轮换换了 ring,egress **无需重启**即认得新 keyId(整改前它读的是常驻 AuthoritySigner
 *     的内存,轮换窗口必然拿旧 ring → 新签名一律 UnknownKey);
 *   - 非 split 拓扑下 master 内部 proxy(同为验签方);
 *   - supervisor 注入容器 env 的公钥串。
 *
 * 为什么不让它们复用 AuthoritySigner:`loadOrCreate` 会**创建**文件 —— 一个只负责验签的
 * 进程有能力铸出一把 master 不知道的私钥,是纯粹的负资产(首启双钥竞态的根因之一)。
 *
 * fail-closed 语义:文件**缺失** → 空 ring(验签方随即 UnknownKey 拒帧,不放行);
 * 文件**损坏** → 抛(与 signer 同语义:密钥材料异常必须由运维显式处置,不静默降级)。
 */
export class AuthorityKeyringReader {
  private readonly store: PublicKeyringSource
  private readonly log: (msg: string) => void
  private warnedMissing = false

  private constructor(store: PublicKeyringSource, log: (msg: string) => void) {
    this.store = store
    this.log = log
  }

  /** 打开(**不创建**)。目录完整性异常 → 抛(与 signer 同域校验)。 */
  static open(
    path: string = DEFAULT_MODEL_AUTHORITY_PUBLIC_KEYS_PATH,
    log: (msg: string) => void = (m) => console.warn(m),
  ): AuthorityKeyringReader {
    checkDirIntegrity(dirname(path), log)
    return new AuthorityKeyringReader(new PublicKeyringSource(path), log)
  }

  /** 内部/测试:复用一个已有 store(signer.reader() 的实现体)。 */
  private static forStore(
    store: PublicKeyringSource,
    log: (msg: string) => void,
  ): AuthorityKeyringReader {
    return new AuthorityKeyringReader(store, log)
  }

  /** @internal signer 用来暴露自己的只读视图(同一 store = 同一份热重载状态)。 */
  static _viewOf(
    store: PublicKeyringSource,
    log: (msg: string) => void = () => {},
  ): AuthorityKeyringReader {
    return AuthorityKeyringReader.forStore(store, log)
  }

  /** 当前公钥 ring(每次调用做一次 stat 热重载检查;未变 = 命中缓存,零解析)。 */
  keyring(): AuthorityKeyring {
    const file = this.store.read({ allowMissing: true })
    if (file === null) {
      if (!this.warnedMissing) {
        this.warnedMissing = true
        this.log('[model-authority] keyring file not present yet — verification is fail-closed')
      }
      return new Map()
    }
    this.warnedMissing = false
    return toAuthorityKeyring(file.keys)
  }

  /** ring 里的 keyId(字典序;census 对账维度,protocol 单一实现)。 */
  keyIds(): string[] {
    return keyringKeyIds(this.keyring())
  }

  /** ring 指纹(容器 attestation 上报同名字段,两侧同源)。 */
  fingerprint(): string {
    return keyringFingerprint(this.keyring())
  }

  publicKeyringEnv(): string {
    return encodeAuthorityKeyring(this.keyring())
  }

  publicKeyringEnvAssignment(): string {
    return `${MODEL_AUTHORITY_KEYRING_ENV}=${this.publicKeyringEnv()}`
  }
}

export function toAuthorityKeyring(
  keys: ReadonlyArray<Pick<PublicKeyringFile['keys'][number], 'keyId' | 'publicRawB64u'>>,
): AuthorityKeyring {
  const map = new Map<string, Uint8Array>()
  for (const k of keys) {
    map.set(k.keyId, new Uint8Array(Buffer.from(k.publicRawB64u, 'base64url')))
  }
  return map
}

/**
 * keyId = `mak1_` + sha256(pubRaw)[0..8) hex —— **由公钥派生**,不是随机串。
 * 好处:keyId 与公钥绑定,ring 里不可能出现「同 keyId 不同公钥」的错配(轮换期错配 =
 * 验签随机失败,是最难查的一类事故)。
 */
export function deriveKeyId(publicRaw: Buffer): string {
  return KEY_ID_PREFIX + createHash('sha256').update(publicRaw).digest('hex').slice(0, 16)
}

/** 公钥投影解析：形状与 keyId 派生关系仍严格校验，但类型上根本不存在私钥字段。 */
function parsePublicKeyringFile(raw: string, path: string): PublicKeyringFile {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`[model-authority] public keyring file is not valid JSON: ${path}`)
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw new Error(`[model-authority] public keyring file is not an object: ${path}`)
  }
  const file = parsed as Partial<PublicKeyringFile>
  if (file.v !== 1 || !Array.isArray(file.keys)) {
    throw new Error(`[model-authority] public keyring file shape invalid: ${path}`)
  }
  const seen = new Set<string>()
  for (const key of file.keys) {
    if (
      typeof key?.keyId !== 'string' ||
      typeof key?.publicRawB64u !== 'string' ||
      typeof key?.createdAt !== 'number'
    ) {
      throw new Error(`[model-authority] public keyring entry shape invalid: ${path}`)
    }
    if (seen.has(key.keyId)) {
      throw new Error(`[model-authority] duplicate public keyId ${key.keyId}: ${path}`)
    }
    seen.add(key.keyId)
    const rawKey = Buffer.from(key.publicRawB64u, 'base64url')
    if (rawKey.length !== 32 || deriveKeyId(rawKey) !== key.keyId) {
      throw new Error(`[model-authority] public keyring keyId/publicKey mismatch: ${path}`)
    }
  }
  return { v: 1, keys: file.keys }
}
