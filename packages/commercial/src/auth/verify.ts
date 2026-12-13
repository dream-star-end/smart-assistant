/**
 * T-13 — 邮箱验证 + 密码重置流程。
 *
 * 三个独立函数:
 *   - verifyEmail(token, deps)
 *   - requestPasswordReset(email, deps)
 *   - confirmPasswordReset(token, newPassword, deps)
 *
 * 共同点:
 *   - 用户提交的是 raw token(base64url),数据库存的是 sha256 hex
 *   - 一次性消费:成功后 used_at = NOW()
 *   - 不暴露 "token 是否存在" 与 "用户是否存在" 的差异(05-SEC §15)
 *
 * 错误码(枚举,稳定):
 *   - VALIDATION:入参格式错(token/password 长度等)
 *   - INVALID_TOKEN:token 不存在/已过期/已使用
 *   - WEAK_PASSWORD:新密码长度不合规(reset 专用)
 *
 * 防枚举:requestPasswordReset 不论 email 是否存在都成功返回,
 * 邮件只在用户存在时实际发出(无副作用泄露给攻击者)。
 */

import { z } from 'zod'
import { createHash } from 'node:crypto'
import { tx, query } from '../db/queries.js'
import { getBalanceBreakdown } from '../billing/spend.js'
import { ensureFreeSubscription } from '../billing/subscription.js'
import { hashPassword } from './passwords.js'
import {
  newVerifyToken,
  newVerifyCode,
  VERIFY_EMAIL_TTL_SECONDS,
  isEmailDomainBlocked,
} from './register.js'
import { SYNTHETIC_EMAIL_DOMAIN } from './socialLogin.js'
import { verifyTurnstile, TurnstileError, resolveTurnstileBypass } from './turnstile.js'
import { signAccess, issueRefresh, refreshTokenHash, REFRESH_TOKEN_TTL_SECONDS } from './jwt.js'
import { validClientIp } from './clientIp.js'
import type { Mailer } from './mail.js'
import { renderVerifyEmail } from './verifyEmailTemplate.js'
import {
  lockRefreshFamily,
  lockRefreshUsers,
  resolveRefreshTokenLockTarget,
} from './refreshFamilyLock.js'
import {
  bumpAuthzEpoch,
  lockAuthzEpochRowsInOrder,
  recordRevokedActionScope,
} from './revocationEpochs.js'

/** 密码重置 token TTL:1 小时(短于 verify_email)05-SEC §15 */
export const RESET_PASSWORD_TTL_SECONDS = 60 * 60

const tokenSchema = z.string().min(1).max(2048)
const passwordSchema = z.string().min(8).max(72)
const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .regex(/^[a-z0-9._+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/i, 'invalid email format')
const turnstileTokenSchema = z.string().min(1).max(2048)
// 邮箱验证码:严格 6 位数字;容忍前后空白(复制粘贴常带)
const verifyCodeSchema = z
  .string()
  .trim()
  .regex(/^\d{6}$/, 'invalid code format')

export type VerifyErrorCode =
  | 'VALIDATION'
  | 'INVALID_TOKEN'
  | 'WEAK_PASSWORD'
  | 'TURNSTILE_FAILED'
  /**
   * email 域名命中 `system_settings.register_email_domain_blocklist`。
   * verifyEmail 路径专用 — register 路径有同名错误码,前端文案可复用。
   * 仅在 code 已成功比对后才会抛,防止 verify 成为黑名单枚举口子。
   */
  | 'EMAIL_DOMAIN_BLOCKED'
  /**
   * issueVerifiedUserSession 拒发:账号非 active 或尚未 email_verified。
   * 与 INVALID_TOKEN(码错/过期)分开,避免 verify 已消费码后把签发失败伪装成码错。
   */
  | 'ACCOUNT_UNAVAILABLE'

export class VerifyError extends Error {
  readonly code: VerifyErrorCode
  constructor(code: VerifyErrorCode, message: string) {
    super(message)
    this.name = 'VerifyError'
    this.code = code
  }
}

export interface CommonDeps {
  /** 测试可注入 now(秒) */
  now?: () => number
}

export interface VerifyEmailDeps extends CommonDeps {
  /**
   * 邮箱域名黑名单(全小写、精确根域 + 边界 suffix 匹配)。
   * 由 handler 从 `system_settings.register_email_domain_blocklist` 读出注入。
   * 缺省(undefined / []) → 不做黑名单判定。
   *
   * 注意:与 register 路径的 `emailDomainBlocklist` 同语义、同函数(isEmailDomainBlocked);
   * verify 在 code 校验成功**之后**才查,防止无 turnstile 的 verify 路径成为枚举口子。
   */
  emailDomainBlocklist?: readonly string[]
}

export interface RequestResetDeps extends CommonDeps {
  mailer: Mailer
  /** 邮件中的链接 base url(部署时 https://claudeai.chat) */
  resetUrlBase?: string
  /** Cloudflare Turnstile server-side secret(env);bypass 模式可不传 */
  turnstileSecret?: string
  /** 是否对真实用户强制人机验证(env TURNSTILE_ENFORCE,缺省=强制) */
  turnstileEnforce?: boolean
  /** 全局旁路:跳过 turnstile(env TURNSTILE_TEST_BYPASS),仅 dev/CI;生产 fail-closed */
  turnstileBypass?: boolean
  /** 账号级旁路白名单(env TURNSTILE_BYPASS_ACCOUNTS),生产给自动化账号留的合法通道 */
  turnstileBypassAccounts?: readonly string[]
  /** 用户 IP — 转给 turnstile */
  remoteIp?: string
  /** 测试可注入 fetch(传给 turnstile) */
  fetchImpl?: typeof fetch
}

/** 把 raw token 转成 token_hash(hex sha256 of raw bytes — base64url decoded) */
function hashRawToken(raw: string): string {
  // raw 是 base64url 编码的 32 字节随机数;Buffer.from 兼容 base64url(node 16+)
  const bytes = Buffer.from(raw, 'base64url')
  return createHash('sha256').update(bytes).digest('hex')
}

function nowSec(deps?: CommonDeps): number {
  return deps?.now ? deps.now() : Math.floor(Date.now() / 1000)
}

// ─── verifyEmail ───────────────────────────────────────────────────────

export interface VerifyEmailResult {
  user_id: string
  /** true 当且仅当本次调用真的把用户从 unverified 翻成 verified */
  newly_verified: boolean
}

/**
 * 用 email + 6 位验证码完成邮箱验证。
 *
 * 2026-04-23 改造:从"链接 + base64url token"换成"6 位数字 code"。
 *   - code 空间只有 10^6,因此必须:
 *     (a) 同时校验 email 绑定,避免跨用户撞码通过
 *     (b) 30 min TTL(见 register.ts VERIFY_EMAIL_TTL_SECONDS)
 *     (c) handler 层套 IP 速率限制(10/min)防暴破
 *   - token_hash 列仍复用 —— 存 sha256(code) hex,与旧的 sha256(32B) 同为 64
 *     hex chars,无需 schema 迁移。
 *
 * 流程(单事务):
 *   1) 校验 email 格式 + code 6 位数字
 *   2) hash(code) → 查 email_verifications JOIN users
 *      WHERE u.email=$1 AND ev.token_hash=$2 AND purpose='verify_email'
 *        AND used_at IS NULL AND expires_at > now()
 *   3) UPDATE used_at
 *   4) UPDATE users.email_verified = TRUE(幂等)
 *
 * 不区分 "邮箱不存在" vs "码错/过期" → 一律 INVALID_TOKEN(防枚举)。
 */
export async function verifyEmail(
  rawEmail: string,
  rawCode: string,
  deps: VerifyEmailDeps = {},
): Promise<VerifyEmailResult> {
  const emailParsed = emailSchema.safeParse(rawEmail)
  const codeParsed = verifyCodeSchema.safeParse(rawCode)
  if (!emailParsed.success || !codeParsed.success) {
    // 两种失败都归 VALIDATION —— 前端提示"验证码格式错误",
    // 不区分是 email 还是 code 出问题(防枚举 + 简化 UI)。
    throw new VerifyError('VALIDATION', 'invalid email or code format')
  }
  const email = emailParsed.data
  const code = codeParsed.data
  // 直接 sha256(code 字符串),不走 base64url 解码 —— 与 register.ts/newVerifyCode 一致
  const codeHash = createHash('sha256').update(code).digest('hex')
  const ts = nowSec(deps)
  const nowIso = new Date(ts * 1000).toISOString()

  return await tx<VerifyEmailResult>(async (client) => {
    // 锁序必须统一为 users → email_verifications,否则与 resendVerification
    // (users FOR UPDATE → UPDATE email_verifications) 交错会 PG deadlock
    // detection 随机 kill 一侧。所以这里拆成两步:
    //   ① 先按 email 锁 users 行
    //   ② 再按 user_id + token_hash 锁 email_verifications 行
    // 两步都可能是"未找到",统一抛 INVALID_TOKEN(防枚举,handler 里同条消息)。
    const userRow = await client.query<{ id: string; already_verified: boolean }>(
      `SELECT id::text AS id, email_verified AS already_verified
         FROM users
        WHERE email = $1 AND status != 'deleted'
        FOR UPDATE`,
      [email],
    )
    if (userRow.rows.length === 0) {
      // timing 对齐:不存在的 email 也执行一次 ev lookup,避免通过 DB
      // round-trip 数/服务端耗时区分"email 存在 + code 错"与"email 不存在"。
      // 注册端本身会暴露 EMAIL_EXISTS,这个 timing 屏蔽更多是纵深防御。
      await client.query(
        `SELECT 1 FROM email_verifications
          WHERE token_hash = $1 AND purpose = 'verify_email'
            AND used_at IS NULL AND expires_at > $2::timestamptz
          LIMIT 1`,
        [codeHash, nowIso],
      )
      throw new VerifyError('INVALID_TOKEN', 'verification code invalid or expired')
    }
    const { id: userId, already_verified } = userRow.rows[0]

    const evRow = await client.query<{ id: string }>(
      `SELECT id::text AS id
         FROM email_verifications
        WHERE user_id = $1
          AND token_hash = $2
          AND purpose = 'verify_email'
          AND used_at IS NULL
          AND expires_at > $3::timestamptz
        FOR UPDATE`,
      [userId, codeHash, nowIso],
    )
    if (evRow.rows.length === 0) {
      throw new VerifyError('INVALID_TOKEN', 'verification code invalid or expired')
    }
    const evId = evRow.rows[0].id

    // 反薅羊毛黑名单 — 2026-05-22。
    //
    // 触发位置硬约束:必须在 code 校验通过 **之后**、used_at 写入 / 赠金发放
    // **之前**。
    //   - 在 code 通过后:防止无 turnstile 的 verify 路径成为黑名单枚举口子
    //     (攻击者无法只凭 email 探测某域名是否在 blocklist)
    //   - 在 used_at 之前:不消费验证码,后续 admin 调整 blocklist 后该 row
    //     仍可继续验证(向下兼容运营动态调整)
    //   - 在赠金发放之前:核心目的就是断这一刀
    //
    // user row 不在此处删除:命中即留 tombstone(email_verified=false),
    // 清理策略走未来 retention 任务,与安全判定解耦。
    if (deps.emailDomainBlocklist && isEmailDomainBlocked(email, deps.emailDomainBlocklist)) {
      throw new VerifyError('EMAIL_DOMAIN_BLOCKED', '该邮箱域名暂不支持注册')
    }

    await client.query('UPDATE email_verifications SET used_at = $1::timestamptz WHERE id = $2', [
      nowIso,
      evId,
    ])
    if (!already_verified) {
      // 注册赠金机制已下线(2026-07-07 boss 决策):邮箱验证只翻 verified flag,
      // 不再发放任何积分。新用户的免费额度统一走免费档订阅
      // (billing/subscription.ts:ensureFreeSubscription,首访发放 300 期内积分/月),
      // 单一免费入口,不再有一次性 promotion 赠金。历史已发放的赠金不追回
      // (credit_ledger 既有 promotion/signup_bonus 行保持原样)。
      await client.query(
        'UPDATE users SET email_verified = TRUE, updated_at = $1::timestamptz WHERE id = $2',
        [nowIso, userId],
      )
    }
    return { user_id: userId, newly_verified: !already_verified }
  })
}

// ─── requestPasswordReset ─────────────────────────────────────────────

export interface RequestResetResult {
  /** 总是 true:防枚举,接口语义上一律视为"已受理" */
  accepted: true
}

export interface RequestResetInput {
  email: string
  turnstile_token: string
}

/**
 * 申请密码重置。
 *
 * 防枚举:无论 email 是否存在、是否已验证,接口都返回 `{accepted: true}`。
 * 仅当邮箱在 users 表里存在时才真的写 reset 行 + 发邮件。
 *
 * Turnstile(05-SEC §15 + 2026-04-21 安全审计 HIGH#3):
 *   注册/登录/重置 三个公开 unauth 端点必须强校验 turnstile,否则攻击者可以
 *   通过本端点滥发邮件(每个 user 1 小时一封 reset 邮件,但 IP 限流靠 handler
 *   层的 3/min 太弱,不能挡 botnet);turnstile 验证失败 → TURNSTILE_FAILED,
 *   **必须在 email 查库之前就拒绝**,避免给"非空 turnstile + 真实 email"留
 *   timing 边信道。
 *
 * 旧 token 失效(2026-04-21 安全审计 MED):
 *   每次签发新 reset_password token 前,必须把同一 user 之前所有未消费/未过期
 *   的 reset_password 行 mark used_at = NOW()。否则:攻击者钓到一份 reset
 *   邮件后,即使本人重新申请,旧链接仍可用,等于绕过"用户主动作废"的预期。
 *   UPDATE + INSERT 必须在同一事务里,避免并发请求拿到同时有效的多张 token。
 */
export async function requestPasswordReset(
  input: string | RequestResetInput,
  deps: RequestResetDeps,
): Promise<RequestResetResult> {
  // 兼容历史调用(只传 email 字符串)— 测试 / 内部调用允许;
  // public HTTP handler 必须传 RequestResetInput 走 turnstile 校验。
  const rawEmail = typeof input === 'string' ? input : input.email
  const turnstileToken = typeof input === 'string' ? null : input.turnstile_token

  // 1) Turnstile 校验 — 在任何 DB lookup 前完成,避免 timing 区分 "邮箱存在与否"
  if (turnstileToken !== null) {
    const tokParsed = turnstileTokenSchema.safeParse(turnstileToken)
    if (!tokParsed.success) {
      throw new VerifyError('TURNSTILE_FAILED', 'turnstile token missing or malformed')
    }
    // 旁路判定收口到 resolveTurnstileBypass(单一权威)。这里用 rawEmail(未过
    // emailSchema)——白名单比对只做 trim + 小写,不依赖格式校验结果;而且旁路
    // 判定必须在 email 校验之前完成,保持"turnstile 先于任何 email 处理"的次序。
    const turnstileBypass = resolveTurnstileBypass({
      enforce: deps.turnstileEnforce,
      globalBypass: deps.turnstileBypass,
      bypassAccounts: deps.turnstileBypassAccounts,
      accountEmail: rawEmail,
      route: 'POST /api/auth/request-password-reset',
    })
    let turnstileOk = false
    try {
      turnstileOk = await verifyTurnstile(tokParsed.data, deps.turnstileSecret, {
        remoteIp: deps.remoteIp,
        bypass: turnstileBypass,
        fetchImpl: deps.fetchImpl,
      })
    } catch (err) {
      if (err instanceof TurnstileError) {
        throw new VerifyError('TURNSTILE_FAILED', 'turnstile verification failed')
      }
      throw err
    }
    if (!turnstileOk) {
      throw new VerifyError('TURNSTILE_FAILED', 'turnstile verification rejected')
    }
  }

  // email 格式失败也按 accepted 处理 —— 不告诉攻击者 "格式都没过"
  const parsed = emailSchema.safeParse(rawEmail)
  if (!parsed.success) {
    return { accepted: true }
  }
  const email = parsed.data

  // SSO 合成 email 不允许走密码重置链路(Codex R6 BLOCKING)。
  // socialLogin.ts 给 LDC 一键登录用户写入合成 email
  // `<provider>-<id>@users.claudeai.chat` + email_verified=true。这个域是
  // 我们自己控制的占位域,**永远不应作为收件地址**。允许重置会:
  //   1. 一旦 users.claudeai.chat 的 MX/catch-all 被任何错误配置/续期失误/
  //      CDN 中转激活,就成了 SSO 账号接管路径(枚举 id → reset → 收件 → 设密)。
  //   2. 即使 MX 永远没设,也是"对外发邮件到攻击者可猜测的合成地址"的
  //      mail-relay vector,无业务收益直接砍掉。
  // 判定按 email 后缀,与 socialLogin.ts:SYNTHETIC_EMAIL_DOMAIN 保持同步;
  // 未来如果接其他 provider,还是同一个合成域 → 同条规则继续生效。
  // 防枚举:返 accepted=true,与"用户不存在"路径无差别;不查 DB 也无 timing 差异。
  if (email.endsWith(`@${SYNTHETIC_EMAIL_DOMAIN}`)) {
    return { accepted: true }
  }

  const userRow = await query<{ id: string }>(
    "SELECT id::text AS id FROM users WHERE email = $1 AND status != 'deleted'",
    [email],
  )
  if (userRow.rows.length === 0) {
    return { accepted: true }
  }
  const userId = userRow.rows[0].id

  const verify = newVerifyToken()
  const ts = nowSec(deps)
  const expiresIso = new Date((ts + RESET_PASSWORD_TTL_SECONDS) * 1000).toISOString()

  // 安全审计 MED:先作废同一用户之前所有未消费/未过期的 reset_password token,
  // 再插入新行 —— 同一事务 + per-user 行锁保证并发申请被串行化,
  // 任意时刻只有最后一张 reset 链接有效。
  //
  // 修复 (codex round 1 finding #5 FAIL): 之前事务里直接 UPDATE+INSERT 在
  // READ COMMITTED 下,并发两个 reset request 各自看不到对方的 INSERT,
  // 仍可同时插出两张 active token —— 串行化失效。
  // 用 SELECT 1 FROM users WHERE id=$1 FOR UPDATE 锁住该 user 行,
  // 强制后到的事务 wait 第一个事务 commit,从而能 UPDATE 掉它刚插入的新行。
  await tx(async (client) => {
    await client.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [userId])
    await client.query(
      `UPDATE email_verifications
          SET used_at = NOW()
        WHERE user_id = $1
          AND purpose = 'reset_password'
          AND used_at IS NULL
          AND expires_at > NOW()`,
      [userId],
    )
    await client.query(
      `INSERT INTO email_verifications(user_id, token_hash, purpose, expires_at)
       VALUES ($1, $2, 'reset_password', $3)`,
      [userId, verify.hash, expiresIso],
    )
  })

  const url = `${(deps.resetUrlBase ?? '').replace(/\/$/, '')}/reset-password?token=${verify.raw}`
  try {
    await deps.mailer.send({
      to: email,
      subject: '[从简] 重置密码链接',
      text:
        `你好,这是一封由从简（claudeai.chat）发出的密码重置邮件。\n\n` +
        `请点击以下链接重置密码(1 小时内有效):\n\n${url}\n\n` +
        `请不要把此链接转发给他人。若链接失效,请重新在登录页发起「忘记密码」。\n\n` +
        `如果这不是你本人操作,忽略此邮件即可,密码不会被改动。\n\n` +
        `—— 从简团队\n` +
        `claudeai.chat`,
    })
  } catch {
    // 邮件失败不影响 accepted 语义 —— 用户可重新申请
  }

  return { accepted: true }
}

// ─── resendVerification ───────────────────────────────────────────────

export interface ResendVerifyDeps extends CommonDeps {
  mailer: Mailer
  /** 邮件中验证链接的 base url(部署时 https://claudeai.chat) */
  verifyEmailUrlBase?: string
}

export interface ResendVerifyResult {
  /** 总是 true:防枚举,接口语义上一律视为"已受理" */
  accepted: true
  /**
   * 是否真正把验证码邮件发出去了。
   * mailer 失败 -> false(前端明示发送失败且不开 60s 冷却)。
   * 防枚举:email 不存在 / 已验证 / 格式错仍返 true,避免成为存在性预言机。
   */
  email_sent: boolean
}

/**
 * 重发邮箱验证码。
 *
 * 防枚举(05-SEC §15):
 *   - email 格式错 → accepted=true
 *   - 用户不存在 / 已 deleted → accepted=true(不发邮件)
 *   - 用户已验证 → accepted=true(不发邮件,避免被滥用骚扰已验证用户)
 *   - 仅当用户存在且未验证时才真的写新 code + 发邮件
 *
 * 2026-04-23:旧 token/code 必须作废,只有最新一次发出的 code 有效(与
 * requestPasswordReset 相同模式)。理由:
 *   - code 只有 6 位数字,如果并发或重发后留着 N 张有效 code,攻击者暴破
 *     窗口 ≈ N/10^6 成倍放大。
 *   - 事务里 SELECT user FOR UPDATE + UPDATE 旧 + INSERT 新,串行化保证
 *     任意时刻只有一张 active code。
 *
 * 速率限制由调用方(handler)套 IP/email 维度。
 */
export async function resendVerification(
  rawEmail: string,
  deps: ResendVerifyDeps,
): Promise<ResendVerifyResult> {
  const parsed = emailSchema.safeParse(rawEmail)
  if (!parsed.success) return { accepted: true, email_sent: true }
  const email = parsed.data

  const verify = newVerifyCode()
  const ts = nowSec(deps)
  const expiresIso = new Date((ts + VERIFY_EMAIL_TTL_SECONDS) * 1000).toISOString()

  // 身份判断必须与写入处于同一事务并持 FOR UPDATE 行锁,否则存在
  // verify-vs-resend 竞态:事务外 SELECT 得知 email_verified=false,
  // 用户在这窗口内点验证链接/输码完成验证,事务内仍插入新 code + 发邮件,
  // 给已验证用户多发一封垃圾邮件并留一张 active 码。
  // (并发 resend 本身靠 users 行锁串行化。)
  const emailSent = await tx(async (client) => {
    const r = await client.query<{ id: string; email_verified: boolean }>(
      `SELECT id::text AS id, email_verified
         FROM users
        WHERE email = $1 AND status != 'deleted'
        FOR UPDATE`,
      [email],
    )
    if (r.rows.length === 0 || r.rows[0].email_verified) return false
    const userId = r.rows[0].id

    await client.query(
      `UPDATE email_verifications
          SET used_at = NOW()
        WHERE user_id = $1
          AND purpose = 'verify_email'
          AND used_at IS NULL
          AND expires_at > NOW()`,
      [userId],
    )
    await client.query(
      `INSERT INTO email_verifications(user_id, token_hash, purpose, expires_at)
       VALUES ($1, $2, 'verify_email', $3)`,
      [userId, verify.hash, expiresIso],
    )
    return true
  })

  if (!emailSent) return { accepted: true, email_sent: true }

  try {
    await deps.mailer.send({
      to: email,
      ...renderVerifyEmail({
        kind: 'resend',
        code: verify.raw,
        ttlMinutes: VERIFY_EMAIL_TTL_SECONDS / 60,
      }),
    })
  } catch {
    // accepted 仍 true(防枚举);email_sent=false 让真实用户看见发送失败。
    return { accepted: true, email_sent: false }
  }

  return { accepted: true, email_sent: true }
}


// ─── issueVerifiedUserSession ─────────────────────────────────────────
//
// 邮箱验证成功后签发 access + refresh,语义对齐 login / socialLogin:
//   - refresh 入库存 sha256,raw 只经 handler Set-Cookie 下发
//   - 默认 remember=true(验证后免重登,关窗口仍保持)
//   - 锁序复用 refreshFamilyLock:resolve -> lockRefreshUsers -> family -> row
//   - 不修改 lock 实现本身;调用既有 advisory lock,避免与 reset/rotate 竞态
//   - 签发后 ensureFreeSubscription,避免首轮 preCheck 看到 0

export interface IssueVerifiedSessionDeps {
  jwtSecret: string | Uint8Array
  bindIp?: string | null
  /** Real client IP for refresh_tokens.client_ip. Null refuses a later reissue. */
  clientIp?: string | null
  userAgent?: string
  now?: () => number
  accessTtlSeconds?: number
  refreshTtlSeconds?: number
  /** 已有 HttpOnly cookie:成功后吊销其 family,再发新 family(与 login 一致) */
  replaceRefreshToken?: string | null
  /** 缺省 true,对齐 SSO / login 默认「记住我」 */
  remember?: boolean
}

export interface IssueVerifiedSessionResult {
  user: {
    id: string
    email: string
    email_verified: boolean
    role: "user" | "admin"
    display_name: string | null
    avatar_url: string | null
    credits: string
  }
  access_token: string
  access_exp: number
  refresh_token: string
  refresh_exp: number
  remember: boolean
}

interface VerifiedSessionDbUser {
  id: string
  email: string
  email_verified: boolean
  role: "user" | "admin"
  display_name: string | null
  avatar_url: string | null
  credits: string
  status: string
}

/**
 * 为已通过 verifyEmail 的用户签发会话。必须在 verifyEmail 事务提交之后调用,
 * 不要与 verify 的 users FOR UPDATE 叠在同一事务里(锁序不同)。
 */
export async function issueVerifiedUserSession(
  userId: string,
  deps: IssueVerifiedSessionDeps,
): Promise<IssueVerifiedSessionResult> {
  const issueNow = nowSec(deps)
  const rememberMe = deps.remember !== false
  const refresh = issueRefresh({
    now: issueNow,
    ttlSeconds: deps.refreshTtlSeconds ?? REFRESH_TOKEN_TTL_SECONDS,
  })
  let replacedTokenHash: string | null = null
  if (deps.replaceRefreshToken) {
    try {
      replacedTokenHash = refreshTokenHash(deps.replaceRefreshToken)
    } catch {
      /* malformed cookie is ignored */
    }
  }

  const validatedUser = await tx(async (client): Promise<VerifiedSessionDbUser> => {
    const replacedTarget = replacedTokenHash
      ? await resolveRefreshTokenLockTarget(client, replacedTokenHash)
      : null
    await lockRefreshUsers(client, [
      userId,
      ...(replacedTarget ? [replacedTarget.userId] : []),
    ])
    if (replacedTarget) {
      await lockRefreshFamily(client, replacedTarget.familyId)
    }

    const currentRes = await client.query<VerifiedSessionDbUser>(
      `SELECT id::text AS id, email, email_verified, role,
              display_name, avatar_url, credits::text AS credits, status
         FROM users WHERE id=$1::bigint
         FOR UPDATE`,
      [userId],
    )
    const current = currentRes.rows[0]
    if (!current || current.status !== "active" || current.email_verified !== true) {
      throw new VerifyError("ACCOUNT_UNAVAILABLE", "account unavailable")
    }

    if (replacedTokenHash && replacedTarget) {
      const prior = await client.query<{ family_id: string }>(
        `SELECT family_id::text AS family_id FROM refresh_tokens
          WHERE token_hash=$1 AND family_id=$2::uuid
          FOR UPDATE`,
        [replacedTokenHash, replacedTarget.familyId],
      )
      if (prior.rows[0]) {
        const replaced = await client.query<{ family_id: string }>(
          `UPDATE refresh_tokens
              SET revoked_at=NOW(),
                  revoked_reason='logout'
            WHERE family_id=$1::uuid
              AND revoked_at IS NULL
            RETURNING family_id::text AS family_id`,
          [prior.rows[0].family_id],
        )
        for (const oldFid of new Set(replaced.rows.map((r) => r.family_id))) {
          await recordRevokedActionScope(client, {
            scopeKey: `family:${oldFid}`,
            reason: 'session_replaced',
          })
        }
      }
    }
    await client.query(
      `INSERT INTO refresh_tokens(user_id, token_hash, user_agent, ip, client_ip, expires_at, remember_me)
       VALUES ($1, $2, $3, $4, $5::inet, to_timestamp($6), $7)`,
      [
        current.id,
        refresh.hash,
        deps.userAgent ?? null,
        deps.bindIp ?? null,
        validClientIp(deps.clientIp),
        refresh.expires_at,
        rememberMe,
      ],
    )
    return current
  })

  await ensureFreeSubscription(validatedUser.id)
  const totalCredits = (await getBalanceBreakdown(validatedUser.id)).total
  const access = await signAccess(
    { sub: validatedUser.id, role: validatedUser.role },
    deps.jwtSecret,
    { now: issueNow, ttlSeconds: deps.accessTtlSeconds },
  )

  return {
    user: {
      id: validatedUser.id,
      email: validatedUser.email,
      email_verified: validatedUser.email_verified,
      role: validatedUser.role,
      display_name: validatedUser.display_name,
      avatar_url: validatedUser.avatar_url,
      credits: totalCredits.toString(),
    },
    access_token: access.token,
    access_exp: access.exp,
    refresh_token: refresh.token,
    refresh_exp: refresh.expires_at,
    remember: rememberMe,
  }
}

// ─── confirmPasswordReset ─────────────────────────────────────────────

export interface ConfirmResetResult {
  user_id: string
  /** 同事务内被 revoke 的 refresh token 数量 */
  revoked_refresh_tokens: number
}

/**
 * 用 raw token + 新密码完成重置。
 *
 * 单事务:
 *   1) hash → 无锁解析 reset token 的 user_id
 *   2) 获取 account-wide refresh mutation lock,再 FOR UPDATE 重验 token
 *   3) UPDATE users.password_hash + updated_at
 *   4) UPDATE email_verifications.used_at(消费 token)
 *   5) UPDATE refresh_tokens SET revoked_at = NOW() WHERE user_id=$ AND revoked_at IS NULL
 *
 * 故意不复用 verifyEmail —— purpose 不同,逻辑(改密 + revoke)也不同。
 */
export async function confirmPasswordReset(
  rawToken: string,
  newPassword: string,
  deps: CommonDeps = {},
): Promise<ConfirmResetResult> {
  const tokenParsed = tokenSchema.safeParse(rawToken)
  if (!tokenParsed.success) {
    throw new VerifyError('VALIDATION', 'invalid token format')
  }
  const pwdParsed = passwordSchema.safeParse(newPassword)
  if (!pwdParsed.success) {
    throw new VerifyError('WEAK_PASSWORD', 'password must be 8-72 chars')
  }

  const tokenHash = hashRawToken(tokenParsed.data)
  const newHash = await hashPassword(pwdParsed.data)
  const ts = nowSec(deps)
  const nowIso = new Date(ts * 1000).toISOString()

  return await tx<ConfirmResetResult>(async (client) => {
    const preliminary = await client.query<{ user_id: string }>(
      `SELECT user_id::text AS user_id
         FROM email_verifications
        WHERE token_hash = $1
          AND purpose = 'reset_password'
          AND used_at IS NULL
          AND expires_at > $2::timestamptz`,
      [tokenHash, nowIso],
    )
    if (preliminary.rows.length === 0) {
      throw new VerifyError('INVALID_TOKEN', 'reset token invalid or expired')
    }
    const preliminaryUserId = preliminary.rows[0].user_id
    await lockRefreshUsers(client, [preliminaryUserId])
    await lockAuthzEpochRowsInOrder(client, [{ scopeKind: 'user', scopeId: preliminaryUserId }])

    // Revalidate only after the user lock. Every token issuer/rotator takes the
    // same lock first, so whichever side wins either sees the new password or
    // has its newly inserted descendant revoked by this transaction.
    const found = await client.query<{ id: string; user_id: string }>(
      `SELECT id::text AS id, user_id::text AS user_id
         FROM email_verifications
        WHERE token_hash = $1
          AND purpose = 'reset_password'
          AND used_at IS NULL
          AND expires_at > $2::timestamptz
        FOR UPDATE`,
      [tokenHash, nowIso],
    )
    if (found.rows.length === 0) {
      throw new VerifyError('INVALID_TOKEN', 'reset token invalid or expired')
    }
    const { id: evId, user_id: userId } = found.rows[0]
    if (userId !== preliminaryUserId) {
      throw new VerifyError('INVALID_TOKEN', 'reset token invalid or expired')
    }

    await bumpAuthzEpoch(client, 'user', userId)
    await client.query(
      'UPDATE users SET password_hash = $1, updated_at = $2::timestamptz WHERE id = $3',
      [newHash, nowIso, userId],
    )
    await client.query('UPDATE email_verifications SET used_at = $1::timestamptz WHERE id = $2', [
      nowIso,
      evId,
    ])
    // 2026-04-21 LOW(migration 0019):带上 revoked_reason 以便审计区分,
    // 不再让 refresh-rotation 的 theft 检测误把 password_reset 撤销的 token
    // reuse 当成攻击信号(theft 仅匹配 reason='rotated')。
    const revoked = await client.query(
      `UPDATE refresh_tokens SET revoked_at = $1::timestamptz, revoked_reason = 'password_reset'
        WHERE user_id = $2 AND revoked_at IS NULL`,
      [nowIso, userId],
    )
    await recordRevokedActionScope(client, {
      scopeKey: `user:${userId}`,
      reason: 'password_reset',
    })

    return {
      user_id: userId,
      revoked_refresh_tokens: revoked.rowCount ?? 0,
    }
  })
}
