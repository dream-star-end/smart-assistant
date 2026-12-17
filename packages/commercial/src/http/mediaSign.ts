/**
 * v3 media URL signing — HMAC-SHA256 自签名 URL,替代 `<img src>` 的 cookie 鉴权。
 *
 * **背景**:`<img src="/api/file?path=...">` 浏览器原生不带 Authorization 头,只能靠
 * HttpOnly `oc_session` cookie。但 iOS Safari 在 Cloudflare CDN + cross-hop 场景下经常
 * drop 这个 cookie(SameSite=Strict + CDN edge 转发),导致用户看到 `[?]` 破图。
 *
 * 业界标准:S3/GCS 风格的 signed URL —— URL 自带签名/加密 token + 过期戳,
 * 无需 cookie/Bearer 即可访问。本模块提供 sign/verify primitives。新版默认
 * 生成 opaque token,避免在浏览器/CDN 日志中暴露容器 path / user id；旧版
 * p/u/e/s HMAC URL 仍兼容校验。
 *
 * **Key derivation**:
 *   MEDIA_SIGN_KEY = HKDF-SHA256(bridgeSecretBytes, salt=zero, info="oc-media-sign-v1", L=32)
 *
 * 复用 bridgeSecret 作为 root,通过 HKDF 派生用途隔离的子 key —— bridgeSecret 已是 host-side
 * 高熵 root secret(/var/lib/openclaude/.v3-bridge-secret 600 root:root),不引入新 key 管理。
 *
 * **Signature canonicalization**:
 *   sig_input = `${userId}\n${expMs}\n${decodedPath}`
 *   sig       = HMAC-SHA256(MEDIA_SIGN_KEY, sig_input).toString("hex")
 *
 * sign/verify 两端都对 DECODED path 做 HMAC,verify 端先 decodeURIComponent 再算 —— 这是
 * "同一字节序列"的根基,避免 canonicalization 错位(`%2F` vs `/` 等)。
 *
 * **URL form**:
 *   /api/media-signed?p=<encodeURIComponent(path)>&u=<userId>&e=<expMs>&s=<hex>
 *
 * 四个参数全 URL-encode,verify 端按 query string 拿。`u` 形如 `c:<digits>` 与
 * gateway `getUserId()` 输出一致。
 *
 * **pRaw 必须真 raw**:`VerifySignatureInput.pRaw` 期望调用方传**未解码**的 `p=` 字面值
 * (即 `?p=` 之后、`&` 之前的原始 percent-encoded 串)。`verifySignedUrl` 内部 `decodeURIComponent`
 * 一次拿到与 sign 端一致的 decoded path。如果调用方在外部 URLSearchParams.get 已经解码过一次,
 * 这里再 decode 一次 = 双解码 → 对含字面 `%`(`100%.png` 抛 URIError)
 * 与含字面 `%2F`(`a%2Fb.png` 错位为 `a/b.png`)的合法路径产生 canonicalization 错配。
 * 见 handlers.ts `extractRawQueryParam`。
 */

import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto'
import { createLimitRegistry, type LimitOnHit, type LimitTier } from '@openclaude/kernel'

const _lim = createLimitRegistry()
const reg = (id: string, value: number, unit: string, rationale: string, tier: LimitTier = 'L1_protocol', onHit: LimitOnHit = 'fail_loud') => { _lim.register({ id, domain: 'commercial.media_sign', tier, unit, rationale, onHit, owner: 'commercial-http', value }); return _lim.resolve(id) }

/** info bytes for HKDF — 改值即 rotate key,旧 URL 全部失效 */
const HKDF_INFO = Buffer.from('oc-media-sign-v1')
const AEAD_KEY_INFO = Buffer.from('oc-media-sign-aead-v2')

/** 签名结果固定 sha256 hex = 64 字符 */
const SIG_LEN_HEX = 64
const SIG_HEX_RE = /^[0-9a-f]{64}$/
const OPAQUE_TOKEN_RE = /^[A-Za-z0-9_-]+$/

/**
 * Commercial JWT 用户的 userId 形:`c:<digits>` 1-19 位正整数。
 * 与 gateway `getUserId()`(server.ts:2152)输出对齐。
 */
const USER_ID_RE = /^c:[1-9]\d{0,18}$/

/** 单条 path 长度上限(防 DoS / URL 过长) */
const MAX_PATH_LEN = reg('commercial.media_sign.max_path_len', 4096, 'chars', 'Maximum signed media container path length to bound URL size')

/** 单个 `/api/media/<file>` 文件名段长度上限(内容寻址 digest.ext / 工具生成名) */
export const MAX_MEDIA_FILENAME_LEN = reg('commercial.media_sign.max_media_filename_len', 256, 'chars', 'Maximum filename segment length in signed media URLs')

/** Sign endpoint 单批 paths 数量上限(对齐 frontend mediaSign.js cap) */
export const MEDIA_SIGN_BATCH_MAX = reg('commercial.media_sign.batch_max', 32, 'paths', 'Maximum paths per media-sign batch request matching frontend cap', 'L2_budget')

/** 默认 signed URL TTL(ms) */
export const DEFAULT_SIGN_TTL_MS = reg('commercial.media_sign.default_sign_ttl_ms', 5 * 60 * 1000, 'ms', 'Default signed media URL validity window', 'L2_budget')

/**
 * 流式音视频 signed URL TTL(ms):移动端原生播放器(如鸿蒙 ArkWeb)按 2MB Range 分段
 * 边播边拉且暂停/拖动后继续复用原 URL,5min 会中途 410 且不触发 DOM onError。
 */
export const STREAM_MEDIA_SIGN_TTL_MS = reg('commercial.media_sign.stream_media_sign_ttl_ms', 2 * 60 * 60 * 1000, 'ms', 'Extended signed URL TTL for range-fetched streaming audio/video players', 'L2_budget')

const STREAM_MEDIA_EXT_RE = /\.(?:mp4|webm|mov|mkv|m4v|ogv|mp3|wav|ogg|m4a|flac|aac)(?:[?#].*)?$/i

export function isStreamableMediaPath(pathOrFilename: string): boolean {
  if (typeof pathOrFilename !== 'string' || pathOrFilename.length === 0) return false
  return STREAM_MEDIA_EXT_RE.test(pathOrFilename)
}

export function signTtlMsForPath(pathOrFilename: string): number {
  return isStreamableMediaPath(pathOrFilename) ? STREAM_MEDIA_SIGN_TTL_MS : DEFAULT_SIGN_TTL_MS
}

/**
 * v3 commercial 容器 HOME 前缀。signed URL 接受的 path 必须以此开头。
 *
 * 所有 v3 commercial 容器都按 `agent` user 启动,HOME=`/home/agent`。codex CLI 写
 * `/home/agent/.codex/generated_images/...`、`/api/uploads` 走 `/home/agent/.openclaude/
 * uploads/...`、gateway 生图走 `/home/agent/.openclaude/generated/...` —— 都在此前缀下。
 *
 * 也覆盖 admin role:admin 用户在 v3 也有 agent_containers 行(确认 user id=1 active),
 * 走同一容器 HOME 空间。
 */
const CONTAINER_HOME_PREFIX = '/home/agent/'
/** Gateway subprocess temp files are intentionally exposed by container /api/file. */
const CONTAINER_TEMP_PREFIX = '/tmp/openclaude-'
const CONTAINER_OPT_EXPORT_RE =
  /^\/opt\/openclaude\/[^/\x00-\x1F\x7F]+\.(?:txt|md|csv|pdf|docx?|xlsx?|pptx?|zip|tar|gz)$/i

/**
 * 路径 sanity check —— **不是 ACL**,只挡明显扫描类路径。
 *
 * 真正访问授权由**容器内** `handleApiFile` 做(realpathSync + agentCwds + blocklist +
 * fd recheck);master 端 predicate 把白名单收敛到 v3 容器 HOME 空间,避免攻击者通过
 * 大量"明显非法路径"(`/etc/passwd` / `/var/log/...` / `/proc/...`)消耗 sign 配额 +
 * proxy 转发资源。
 *
 * 接受:
 *   - `/home/agent/...`(必须有后续路径,不能仅是目录 prefix)
 *   - `/tmp/openclaude-*`(当前会话内工具生成的临时文件;容器 /api/file 已有同款白名单)
 *   - `/opt/openclaude/<top-level safe document>`(Codex CLI cwd 误写出的当前文件;仅顶层文档扩展)
 *   - 不含 `..`(防路径 traversal,与 normalizeSignBatchInput 一致)
 *   - 不含 NUL / control chars(`\x00-\x1F` + `\x7F`)—— signed URL、日志、proxy path
 *     都不该承载这类字节,Codex 审计 round 3 建议补
 *
 * 拒绝:`/etc/...`、`/var/...`、`/proc/...`、`/root/...`、非 `/tmp/openclaude-*` 的 `/tmp/...`、`/home/agent`(无 slash)、
 * `/home/agent/../etc/passwd`、`/home/agent/...png\0` 等。
 *
 * **路径空间约定**:此函数判定的是**容器内部**路径(不是 master host volume 路径)。
 * 与上一版基于 `makeUserScopedMediaPredicate(loc.uploads, loc.generated)` 的 host-path
 * 检查不同 —— 那一版把 host volume 路径塞进 container-side 数据通路,语义错位 →
 * codex 合法路径全 drop。该 helper 是修正路径空间错位的根因 fix。
 */
export function isContainerPathAllowed(p: string): boolean {
  if (!(p.startsWith(CONTAINER_HOME_PREFIX) || p.startsWith(CONTAINER_TEMP_PREFIX) || CONTAINER_OPT_EXPORT_RE.test(p))) return false
  if (p.includes('..')) return false
  // 拒绝 NUL/control chars(`\x00-\x1F` + DEL `\x7F`)—— 路径若含这类字节会成为
  // log/header smuggling 与 fs API 兼容性陷阱。biome 误判正则中的控制字符为可疑,
  // 这里就是要显式匹配它们,加 ignore。
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-char screen
  if (/[\x00-\x1F\x7F]/.test(p)) return false
  return true
}

/**
 * `/api/media/<file>` 的 file 段 sanity check —— **不是 ACL**。
 *
 * `/api/media/<digest>.<ext>` 是**内容寻址**的用户上传 / MCP 生成媒体的裸 URL(存库形态)。
 * 与容器绝对路径(isContainerPathAllowed)不同:它不是文件系统路径,而是一个单段文件名,
 * 由容器内 `handleMediaGet` 在 uploads/ + generated/ **双目录**里 realpath 解析 +
 * tenant-scoped predicate 授权。master 端只做**注入形态**筛查:让签名 ticket 不承载
 * 路径分隔符 / traversal / 控制字符,真正的越权隔离仍在容器内那一层。
 *
 * 接受:非空单段文件名,长度 ≤ 256,不含 `/`、`\`、`..`、NUL/控制字符。
 * 拒绝:`../x`、`a/b.png`、`x\0.png`、空串、超长。
 */
export function isMediaFilenameAllowed(f: string): boolean {
  if (typeof f !== 'string') return false
  if (f.length === 0 || f.length > MAX_MEDIA_FILENAME_LEN) return false
  if (f.includes('/') || f.includes('\\')) return false
  if (f.includes('..')) return false
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-char screen
  if (/[\x00-\x1F\x7F]/.test(f)) return false
  return true
}

const API_MEDIA_URL_PREFIX = '/api/media/'

/**
 * 从消息里持久化的内容寻址 URL 提取文件名。
 *
 * 输入可带 query/hash；只接受单段安全文件名。用户端 `/api/media-sign` 与 admin
 * 会话只读查看共用这一解析，避免两条签名管线对同一个存量 URL 产生漂移。
 */
export function extractApiMediaFilename(entry: string): string | null {
  if (!entry.startsWith(API_MEDIA_URL_PREFIX)) return null
  let seg = entry.slice(API_MEDIA_URL_PREFIX.length)
  const q = seg.indexOf('?')
  if (q >= 0) seg = seg.slice(0, q)
  const hash = seg.indexOf('#')
  if (hash >= 0) seg = seg.slice(0, hash)
  let decoded: string
  try {
    decoded = decodeURIComponent(seg)
  } catch {
    return null
  }
  return isMediaFilenameAllowed(decoded) ? decoded : null
}

/**
 * 从 bridgeSecret (64-char lowercase hex, see bridgeSecret.ts)派生 MEDIA_SIGN_KEY。
 *
 * 调用方在 registerCommercial 中算一次,把返回的 Buffer 作为 deps 喂给 handlers。
 *
 * 失败抛错(bridgeSecret 格式不对就是 fatal,registerCommercial 启动期暴露)。
 */
export function deriveMediaSignKey(bridgeSecret: string): Buffer {
  if (!/^[0-9a-f]{64}$/.test(bridgeSecret)) {
    throw new Error('deriveMediaSignKey: bridgeSecret must be 64-char lowercase hex')
  }
  const ikm = Buffer.from(bridgeSecret, 'hex')
  // hkdfSync(digest, ikm, salt, info, length) → ArrayBuffer
  const ab = hkdfSync('sha256', ikm, Buffer.alloc(0), HKDF_INFO, 32)
  return Buffer.from(ab)
}

function deriveOpaqueAeadKey(signKey: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', signKey, Buffer.alloc(0), AEAD_KEY_INFO, 32))
}

/**
 * 计算签名 hex。
 *
 * - `userId`:形如 `c:<digits>`(commercial user)
 * - `expMs`:绝对毫秒过期戳
 * - `decodedPath`:**已经 URL-decode 的** path 字符串
 *
 * 调用方不应传入 URL-encoded 的 path —— sign/verify 必须对相同字节序列做 HMAC。
 */
export function computeSignature(
  key: Buffer,
  userId: string,
  expMs: number,
  decodedPath: string,
): string {
  const sigInput = `${userId}\n${expMs}\n${decodedPath}`
  return createHmac('sha256', key).update(sigInput).digest('hex')
}

/**
 * 验证 URL query 中的签名。constant-time compare。
 *
 * 不做 path 谓词校验(那是 handler 层的职责);只做"密码学正确性"检查。
 *
 * 返回:
 *   - `ok` → 签名/时效/形式全通过
 *   - `bad-request` → 参数缺失 / 格式不对 / decode 失败
 *   - `forbidden`   → HMAC 不匹配
 *   - `gone`        → expMs ≤ now
 *
 * 让调用方按枚举对照映射 HTTP status code(400 / 403 / 410),实现 endpoint 不重复字面量。
 */
/**
 * `mediaKind` 决定验签通过后 `/api/media-signed` 把请求转发到容器的哪个端点:
 *   - `'file'`(默认 / 所有 legacy p-u-e-s token)→ `decodedPath` 是**容器绝对路径**,
 *     走容器 `/api/file?path=`。
 *   - `'media'` → `decodedPath` 是**内容寻址媒体文件名**(`<digest>.<ext>`),走容器
 *     `/api/media/<file>`(uploads/generated 双目录 + tenant scope 在容器内做)。
 *   - `'inbox'` → `decodedPath` 是站内信资产 UUID，由 master 从 PG 读取并再次检查消息可见性。
 */
export type VerifyResult =
  | { kind: 'ok'; userId: string; expMs: number; decodedPath: string; mediaKind: 'file' | 'media' | 'inbox' }
  | { kind: 'bad-request'; reason: string }
  | { kind: 'forbidden'; reason: string }
  | { kind: 'gone'; reason: string }

export interface VerifySignatureInput {
  /** Opaque encrypted token used by new URLs. If present, p/u/e/s are ignored. */
  t?: string | null
  /** Raw URL-encoded p query param */
  pRaw?: string | null
  /** userId, e.g. "c:42" — 已经从 query 拿过来,但还没校验 */
  u?: string | null
  /** expMs 字符串形式(query string 都是 string) */
  e?: string | null
  /** 签名 hex */
  s?: string | null
  /** 用于过期判定的 now,可注入便于测试 */
  nowMs?: number
}

export function verifySignedUrl(key: Buffer, input: VerifySignatureInput): VerifyResult {
  if (input.t) return verifyOpaqueSignedUrl(key, input.t, input.nowMs)
  const { pRaw, u, e, s } = input
  if (!pRaw || !u || !e || !s) {
    return { kind: 'bad-request', reason: 'missing-param' }
  }
  if (pRaw.length > MAX_PATH_LEN) {
    return { kind: 'bad-request', reason: 'path-too-long' }
  }
  if (!USER_ID_RE.test(u)) {
    return { kind: 'bad-request', reason: 'bad-user-id' }
  }
  if (!/^[0-9]+$/.test(e)) {
    return { kind: 'bad-request', reason: 'bad-exp' }
  }
  const expMs = Number.parseInt(e, 10)
  if (!Number.isSafeInteger(expMs)) {
    return { kind: 'bad-request', reason: 'bad-exp' }
  }
  if (s.length !== SIG_LEN_HEX || !SIG_HEX_RE.test(s)) {
    return { kind: 'bad-request', reason: 'bad-sig' }
  }
  let decodedPath: string
  try {
    decodedPath = decodeURIComponent(pRaw)
  } catch {
    return { kind: 'bad-request', reason: 'bad-encoding' }
  }
  if (decodedPath.length === 0 || decodedPath.length > MAX_PATH_LEN) {
    return { kind: 'bad-request', reason: 'path-too-long' }
  }
  // HMAC compare (constant time)
  const expected = createHmac('sha256', key).update(`${u}\n${expMs}\n${decodedPath}`).digest()
  const got = Buffer.from(s, 'hex')
  // 长度先校验,timingSafeEqual 要求等长
  if (got.length !== expected.length || !timingSafeEqual(got, expected)) {
    return { kind: 'forbidden', reason: 'bad-sig' }
  }
  const now = input.nowMs ?? Date.now()
  if (expMs <= now) {
    return { kind: 'gone', reason: 'expired' }
  }
  // Legacy p-u-e-s URL 恒为容器绝对路径语义(此形态从不签内容寻址媒体)。
  return { kind: 'ok', userId: u, expMs, decodedPath, mediaKind: 'file' }
}

interface OpaqueMediaPayload {
  v: 2
  p: string
  u: string
  e: number
  /**
   * 转发语义判别:缺省 / `'file'` = 容器绝对路径(走 `/api/file?path=`);
   * `'media'` = 内容寻址媒体文件名(走容器 `/api/media/<file>`)。legacy token 无此字段
   * → 解出 undefined → 归 `'file'`,向后兼容。
   */
  k?: 'file' | 'media' | 'inbox'
}

function verifyOpaqueSignedUrl(key: Buffer, token: string, nowMs?: number): VerifyResult {
  if (token.length > 8192 || !OPAQUE_TOKEN_RE.test(token)) {
    return { kind: 'bad-request', reason: 'bad-token' }
  }
  let raw: Buffer
  try {
    raw = Buffer.from(token, 'base64url')
  } catch {
    return { kind: 'bad-request', reason: 'bad-token' }
  }
  if (raw.length <= 12 + 16) return { kind: 'bad-request', reason: 'bad-token' }
  const iv = raw.subarray(0, 12)
  const tag = raw.subarray(12, 28)
  const ct = raw.subarray(28)
  let payloadRaw: string
  try {
    const decipher = createDecipheriv('aes-256-gcm', deriveOpaqueAeadKey(key), iv)
    decipher.setAuthTag(tag)
    payloadRaw = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8')
  } catch {
    return { kind: 'forbidden', reason: 'bad-token' }
  }
  let payload: unknown
  try {
    payload = JSON.parse(payloadRaw)
  } catch {
    return { kind: 'bad-request', reason: 'bad-token-payload' }
  }
  if (!payload || typeof payload !== 'object') return { kind: 'bad-request', reason: 'bad-token-payload' }
  const p = (payload as OpaqueMediaPayload).p
  const u = (payload as OpaqueMediaPayload).u
  const expMs = (payload as OpaqueMediaPayload).e
  const k = (payload as OpaqueMediaPayload).k
  if ((payload as OpaqueMediaPayload).v !== 2) return { kind: 'bad-request', reason: 'bad-token-version' }
  if (typeof p !== 'string' || p.length === 0 || p.length > MAX_PATH_LEN) {
    return { kind: 'bad-request', reason: 'path-too-long' }
  }
  if (typeof u !== 'string' || !USER_ID_RE.test(u)) {
    return { kind: 'bad-request', reason: 'bad-user-id' }
  }
  if (!Number.isSafeInteger(expMs)) {
    return { kind: 'bad-request', reason: 'bad-exp' }
  }
  // k 缺省(legacy token)→ 'file';显式值只接受已知三类,其余判伪造。
  if (k !== undefined && k !== 'file' && k !== 'media' && k !== 'inbox') {
    return { kind: 'bad-request', reason: 'bad-kind' }
  }
  const mediaKind: 'file' | 'media' | 'inbox' = k === 'media' ? 'media' : k === 'inbox' ? 'inbox' : 'file'
  const now = nowMs ?? Date.now()
  if (expMs <= now) return { kind: 'gone', reason: 'expired' }
  return { kind: 'ok', userId: u, expMs, decodedPath: p, mediaKind }
}

/**
 * 用 path + userId + ttlMs 构造一个 signed URL(URL-encoded p 形式,直接可作为 `<img src>`)。
 *
 * 调用方负责确保:
 *   - path 已经过容器路径 sanity check(`isContainerPathAllowed`)或等价的 caller-side
 *     授权;本函数只做密码学层,不做路径授权 —— 真正 ACL 由容器内 handleApiFile 兜
 *   - userId 是 `c:<digits>` 形式
 */
export function buildSignedUrl(
  key: Buffer,
  decodedPath: string,
  userId: string,
  ttlMs: number = DEFAULT_SIGN_TTL_MS,
): { url: string; expMs: number } {
  const expMs = Date.now() + ttlMs
  const sig = computeSignature(key, userId, expMs, decodedPath)
  const p = encodeURIComponent(decodedPath)
  const u = encodeURIComponent(userId)
  const url = `/api/media-signed?p=${p}&u=${u}&e=${expMs}&s=${sig}`
  return { url, expMs }
}

/**
 * New privacy-preserving signed URL form. The browser/CDN log sees only an
 * opaque AES-GCM token; container path and user id stay encrypted.
 * Legacy p/u/e/s URLs remain accepted by verifySignedUrl for already-issued URLs.
 */
export function buildOpaqueSignedUrl(
  key: Buffer,
  decodedPath: string,
  userId: string,
  ttlMs: number = DEFAULT_SIGN_TTL_MS,
): { url: string; expMs: number } {
  const expMs = Date.now() + ttlMs
  const payload: OpaqueMediaPayload = { v: 2, p: decodedPath, u: userId, e: expMs }
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', deriveOpaqueAeadKey(key), iv)
  const ct = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  const token = Buffer.concat([iv, tag, ct]).toString('base64url')
  return { url: `/api/media-signed?t=${encodeURIComponent(token)}`, expMs }
}

/**
 * 内容寻址媒体(`/api/media/<digest>.<ext>`)的签名 URL。
 *
 * 与 `buildOpaqueSignedUrl` 同一 crypto / TTL / 端点(`/api/media-signed`),只是 payload 打
 * `k:'media'` + `p=<文件名>`(不是容器绝对路径)。`/api/media-signed` 验签后据 `mediaKind`
 * 转发到容器 `/api/media/<file>`(uploads/generated 双目录 realpath + tenant scope 由容器内
 * handleMediaGet 收口)。
 *
 * 这条路径把用户上传/生成媒体的渲染从"裸 `<img src=/api/media/...>` 靠 SameSite cookie"
 * (iOS Safari + CF 下 cookie 被 drop → 持久 401 裂图,de16e2be 同类)迁到**凭证进 URL**
 * 的签名管线,与容器路径共用同一权威,无第二套机制。
 *
 * 调用方负责先用 `isMediaFilenameAllowed(filename)` 过注入形态。
 */
export function buildOpaqueMediaFileUrl(
  key: Buffer,
  filename: string,
  userId: string,
  ttlMs: number = DEFAULT_SIGN_TTL_MS,
): { url: string; expMs: number } {
  const expMs = Date.now() + ttlMs
  const payload: OpaqueMediaPayload = { v: 2, p: filename, u: userId, e: expMs, k: 'media' }
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', deriveOpaqueAeadKey(key), iv)
  const ct = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  const token = Buffer.concat([iv, tag, ct]).toString('base64url')
  return { url: `/api/media-signed?t=${encodeURIComponent(token)}`, expMs }
}

/** 站内信 PG 图片的短期 opaque bearer URL；assetId/用户身份均不出现在查询串明文中。 */
export function buildOpaqueInboxAssetUrl(
  key: Buffer,
  assetId: string,
  userId: string,
  ttlMs: number = DEFAULT_SIGN_TTL_MS,
): { url: string; expMs: number } {
  const expMs = Date.now() + ttlMs
  const payload: OpaqueMediaPayload = { v: 2, p: assetId, u: userId, e: expMs, k: 'inbox' }
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', deriveOpaqueAeadKey(key), iv)
  const ct = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  const token = Buffer.concat([iv, tag, ct]).toString('base64url')
  return { url: `/api/media-signed?t=${encodeURIComponent(token)}`, expMs }
}

/**
 * 校验 input paths array 的 shape —— 给 /api/media-sign handler 用。
 *
 * 返回 normalized + deduped 数组,或失败原因(handler 直接 400)。
 * 不做容器路径前缀检查(那是 handler 在循环里调 `isContainerPathAllowed` 做的)。
 */
export interface NormalizePathsResult {
  ok: true
  paths: string[]
}
export interface NormalizePathsError {
  ok: false
  reason: 'not-array' | 'empty' | 'too-many' | 'bad-path'
  message: string
}

export function normalizeSignBatchInput(raw: unknown): NormalizePathsResult | NormalizePathsError {
  if (!Array.isArray(raw)) {
    return { ok: false, reason: 'not-array', message: 'paths must be an array' }
  }
  if (raw.length === 0) {
    return { ok: false, reason: 'empty', message: 'paths must be non-empty' }
  }
  if (raw.length > MEDIA_SIGN_BATCH_MAX) {
    return {
      ok: false,
      reason: 'too-many',
      message: `paths length must be ≤ ${MEDIA_SIGN_BATCH_MAX}`,
    }
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const p of raw) {
    if (typeof p !== 'string') {
      return { ok: false, reason: 'bad-path', message: 'each path must be a string' }
    }
    if (p.length === 0 || p.length > MAX_PATH_LEN) {
      return {
        ok: false,
        reason: 'bad-path',
        message: `path length must be 1..${MAX_PATH_LEN}`,
      }
    }
    // POSIX 绝对路径 (/...) 或 Windows 绝对路径 (C:\...)
    const isAbsolute = p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p)
    if (!isAbsolute) {
      return { ok: false, reason: 'bad-path', message: 'paths must be absolute' }
    }
    if (p.includes('..')) {
      return { ok: false, reason: 'bad-path', message: 'paths must not contain ..; ' }
    }
    if (seen.has(p)) continue
    seen.add(p)
    out.push(p)
  }
  return { ok: true, paths: out }
}
