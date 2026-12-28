/**
 * Real PostgreSQL integration test suite for PR-2b (§2.4 all 18 revocation write points + ABA proofs).
 *
 * Covers every authoritative write point in `docs/PLATFORM_PARITY_P0_V2_1_DECISIONS.md` §2.4:
 *   #1  admin/users.ts patchUser role change + NO-OP + admin->user->admin ABA
 *   #2  admin/users.ts patchUser status change + NO-OP + active->banned->active ABA
 *   #3  admin/users.ts empty patch / email_verified only & auth/verify.ts verifyEmail (NO-OP)
 *   #4  auth/verify.ts confirmPasswordReset (user epoch++ + user:<uid>)
 *   #5  auth/verify.ts / auth/login.ts / auth/socialLogin.ts session replacement (family:<oldFid> only)
 *   #6  auth/login.ts normal refresh rotation & grace reissue (NO-OP)
 *   #7  auth/login.ts refresh theft (user epoch++ + family:<fid>)
 *   #8  auth/login.ts explicit logout (family:<fid> only; user epoch unchanged)
 *   #9  http/desktopEnroll.ts handleDesktopRevoke (user epoch++ + device:<deviceId>)
 *   #10 org/orgs.ts createOrg (org epoch=1 + org_membership epoch>=1)
 *   #11 org/orgs.ts updateOrg status change + active->suspended->active ABA + deleted (org:<orgId>) + name/maxMembers NO-OP
 *   #12 org/memberships.ts updateMember attribute changes + NO-OP + billing_delegate true->false->true ABA
 *   #13 org/memberships.ts removeMember durable tombstone (never deletes row!) + membership:<org>:<uid> + A->empty->A ABA
 *   #14 org/memberships.ts transferOwner both old & new owner epochs bumped
 *   #15 org/invitations.ts acceptInvitation cross-org switch (old org suspended tombstone + new org restore) + A->B->A ABA
 *   #16 db/sessions pgDispatchAdmissionStore / pgSessionClaimAndMetaStore (normal save NO-OP, agent switch bump, soft delete tombstone + session:<sid>)
 *   #17 turn_dispatches normal completion (NO-OP: does NOT revoke dispatch:<dispatchId>)
 *   #18 dispatch/turnDispatchReconciler.ts fence/abort (records dispatch:<dispatchId>)
 */
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { createServer, type IncomingMessage, request as httpRequest, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { before, describe, test } from 'node:test'
import { z } from 'zod'
import { SystemActionStore } from '../../../storage/src/systemActions.js'
import { patchUser } from '../admin/users.js'
import { hashSecret } from '../auth/containerIdentity.js'
import { issueRefresh, refreshTokenHash, signAccess } from '../auth/jwt.js'
import { login, logout, RefreshError, refresh, warmupLoginDummyHash } from '../auth/login.js'
import type { Mailer, MailMessage } from '../auth/mail.js'
import { register } from '../auth/register.js'
import {
  assertExpectedAuthzEpoch,
  ensureAuthzEpochRow,
  isAnyActionScopeRevoked,
  readAuthzEpochRow,
  readAuthzEpochStrict,
  recordRevokedActionScope,
} from '../auth/revocationEpochs.js'
import { installLoginSubscription } from '../billing/subscription.js'
import { socialLoginOrCreate } from '../auth/socialLogin.js'
import {
  confirmPasswordReset,
  issueVerifiedUserSession,
  requestPasswordReset,
  verifyEmail,
} from '../auth/verify.js'
import '../bootstrap/pgSessionsRuntimeDeps.js'
import { getPool } from '../db/index.js'
import { createPgSessionsBackend } from '../db/pgSessionsBackend.js'
import { query, tx } from '../db/queries.js'
import { resetDesktopFlagCache, setDesktopSettingsLoader } from '../desktop/flags.js'
import { runReconcileTick } from '../dispatch/turnDispatchReconciler.js'
import { casToTerminal } from '../dispatch/turnDispatchStore.js'
import { handleDesktopRevoke } from '../http/desktopEnroll.js'
import type { CommercialHttpDeps, RequestContext } from '../http/handlers.js'
import { acceptInvitation, createInvitation } from '../org/invitations.js'
import { removeMember, transferOwner, updateMember } from '../org/memberships.js'
import { createOrg, updateOrg } from '../org/orgs.js'
import { getRuntimeChannel } from '../runtimeChannel.js'
import {
  allowedKindsForSource,
  type SystemHelpAdmissionSnapshot,
  SystemHelpGrantSigner,
  type SystemHelpIdentityScope,
} from '../system-assistant/helpGrant.js'
import {
  INTERNAL_SYSTEM_ACTIONS_PATH,
  makeInternalSystemActionsHandler,
} from '../system-assistant/internalHttp.js'
import { SystemOperationRegistry } from '../system-assistant/operations.js'
import { SystemActionsService } from '../system-assistant/service.js'
import { createMemoryDesktopTunnelRegistry } from '../ws/desktopTunnelRegistry.js'
import { useDedicatedTestDatabase } from './helpers/db.js'

const db = useDedicatedTestDatabase('oc_p0_pr2b_revocation_writes_test', {
  requireByDefault: true,
})

const JWT_SECRET = randomBytes(48).toString('hex')

class CapturingMailer implements Mailer {
  readonly sent: MailMessage[] = []
  async send(msg: MailMessage): Promise<void> {
    this.sent.push(msg)
  }
}

function extractVerifyCodeFromEmail(msg: MailMessage): string {
  const m = /\n {4}(\d{6})\n/.exec(msg.text)
  assert.ok(m?.[1], 'expected 6-digit verification code in email body')
  return m[1]
}

function extractTokenFromEmail(msg: MailMessage): string {
  const m =
    /[?&]token=([A-Za-z0-9_-]+)/.exec(msg.text) ??
    (msg.html ? /[?&]token=([A-Za-z0-9_-]+)/.exec(msg.html) : null)
  assert.ok(m?.[1], 'expected token link in email body')
  return m[1]
}

async function createTestUser(opts: {
  email: string
  role?: 'user' | 'admin'
  status?: 'active' | 'banned'
  emailVerified?: boolean
}): Promise<string> {
  const { rows } = await query<{ id: string }>(
    `INSERT INTO users (email, password_hash, role, status, email_verified)
     VALUES ($1, 'stub-hash', $2, $3, $4)
     RETURNING id::text AS id`,
    [opts.email, opts.role ?? 'user', opts.status ?? 'active', opts.emailVerified ?? true],
  )
  return rows[0]!.id
}

async function getFamilyIdForRawRefresh(rawToken: string): Promise<string> {
  const { rows } = await query<{ family_id: string }>(
    'SELECT family_id::text AS family_id FROM refresh_tokens WHERE token_hash = $1',
    [refreshTokenHash(rawToken)],
  )
  assert.equal(rows.length, 1, 'expected exactly one refresh_tokens row for raw token')
  return rows[0]!.family_id
}

describe('PR-2b §2.4 全量 18 处撤权写点与 ABA 证明（真实 PG）', () => {
  before(async () => {
    installLoginSubscription()
    assert.ok(db.available, 'PostgreSQL required')
    await warmupLoginDummyHash()
  })

  test('#1 & #3: admin patchUser 改角色触发 user epoch++ 与 admin->user->admin ABA；空 patch 与仅改 email_verified 不误触发', async () => {
    const adminId = await createTestUser({ email: 'admin-r1@pr2b.test', role: 'admin' })
    const userId = await createTestUser({
      email: 'target-r1@pr2b.test',
      role: 'user',
      emailVerified: false,
    })
    const pool = getPool()
    const e0 = await ensureAuthzEpochRow(pool, 'user', userId)
    assert.equal(e0, 1n)

    const adminCtx = { adminId, ip: '127.0.0.1', userAgent: 'pr2b-test' }

    // #3 空 patch 不触发
    await patchUser(userId, {}, adminCtx)
    assert.equal(await readAuthzEpochStrict(pool, 'user', userId), 1n)
    assert.equal(await isAnyActionScopeRevoked(pool, [`user:${userId}`]), false)

    // #3 仅改 email_verified 不触发
    await patchUser(userId, { email_verified: true }, adminCtx)
    assert.equal(await readAuthzEpochStrict(pool, 'user', userId), 1n)
    assert.equal(await isAnyActionScopeRevoked(pool, [`user:${userId}`]), false)

    // #1 幂等同值 role 不触发
    await patchUser(userId, { role: 'user' }, adminCtx)
    assert.equal(await readAuthzEpochStrict(pool, 'user', userId), 1n)

    // #1 user -> admin
    await patchUser(userId, { role: 'admin' }, adminCtx)
    const eAdmin1 = await readAuthzEpochStrict(pool, 'user', userId)
    assert.equal(eAdmin1, 2n)

    // #1 admin -> user
    await patchUser(userId, { role: 'user' }, adminCtx)
    const eUser = await readAuthzEpochStrict(pool, 'user', userId)
    assert.equal(eUser, 3n)

    // #1 user -> admin (ABA: admin -> user -> admin)
    await patchUser(userId, { role: 'admin' }, adminCtx)
    const eAdmin2 = await readAuthzEpochStrict(pool, 'user', userId)
    assert.equal(eAdmin2, 4n)

    // 旧 admin 时期的 epoch (2n) 仍被严格拒绝，不可借重提权复活
    const oldCheck = await assertExpectedAuthzEpoch(pool, 'user', userId, eAdmin1)
    assert.deepEqual(oldCheck, { ok: false, reason: 'EPOCH_MISMATCH' })
    const curCheck = await assertExpectedAuthzEpoch(pool, 'user', userId, eAdmin2)
    assert.deepEqual(curCheck, { ok: true, currentEpoch: 4n })
  })

  test('#2: admin patchUser 状态变更触发 user epoch++ 与 user:<uid> 作用域撤销，active->banned->active ABA 防解封复活', async () => {
    const adminId = await createTestUser({ email: 'admin-r2@pr2b.test', role: 'admin' })
    const userId = await createTestUser({ email: 'target-r2@pr2b.test', role: 'user' })
    const pool = getPool()
    const e0 = await ensureAuthzEpochRow(pool, 'user', userId)
    assert.equal(e0, 1n)

    const adminCtx = { adminId, ip: '127.0.0.1', userAgent: 'pr2b-test' }

    // 幂等同值 status 不触发
    await patchUser(userId, { status: 'active' }, adminCtx)
    assert.equal(await readAuthzEpochStrict(pool, 'user', userId), 1n)
    assert.equal(await isAnyActionScopeRevoked(pool, [`user:${userId}`]), false)

    // active -> banned
    await patchUser(userId, { status: 'banned' }, adminCtx)
    const eBanned = await readAuthzEpochStrict(pool, 'user', userId)
    assert.equal(eBanned, 2n)
    assert.equal(await isAnyActionScopeRevoked(pool, [`user:${userId}`]), true)

    // banned -> active (解封也必须递增，防封禁前旧票复活)
    await patchUser(userId, { status: 'active' }, adminCtx)
    const eRestored = await readAuthzEpochStrict(pool, 'user', userId)
    assert.equal(eRestored, 3n)

    assert.deepEqual(await assertExpectedAuthzEpoch(pool, 'user', userId, e0), {
      ok: false,
      reason: 'EPOCH_MISMATCH',
    })
    assert.deepEqual(await assertExpectedAuthzEpoch(pool, 'user', userId, eBanned), {
      ok: false,
      reason: 'EPOCH_MISMATCH',
    })
  })

  test('#3 & #4: verifyEmail 邮箱验证不触发撤权；confirmPasswordReset 同事务递增 user epoch 并写入 user:<uid>', async () => {
    const mailer = new CapturingMailer()
    const pool = getPool()
    const email = 'verify-reset@pr2b.test'
    const reg = await register(
      { email, password: 'Password123!', turnstile_token: 'test-token' },
      {
        mailer,
        verifyEmailUrlBase: 'https://test.local',
        turnstileBypass: true,
        remoteIp: '127.0.0.1',
      },
    )
    const userId = reg.user_id
    const e0 = await ensureAuthzEpochRow(pool, 'user', userId)
    assert.equal(e0, 1n)

    // #3 verifyEmail 不触发
    const verifyCode = extractVerifyCodeFromEmail(mailer.sent[0]!)
    await verifyEmail(email, verifyCode)
    assert.equal(await readAuthzEpochStrict(pool, 'user', userId), 1n)
    assert.equal(await isAnyActionScopeRevoked(pool, [`user:${userId}`]), false)

    // 签发登录会话，确认 reset 同时吊销 refresh 并触发撤权写点
    const logged = await login(
      { email, password: 'Password123!', turnstile_token: 'test-token' },
      { jwtSecret: JWT_SECRET, turnstileBypass: true },
    )
    assert.ok(logged.refresh_token)

    // #4 requestPasswordReset + confirmPasswordReset
    await requestPasswordReset(email, {
      mailer,
      resetUrlBase: 'https://test.local',
    })
    const resetToken = extractTokenFromEmail(mailer.sent[mailer.sent.length - 1]!)
    const resetRes = await confirmPasswordReset(resetToken, 'NewPassword456!', {})
    assert.equal(resetRes.user_id, userId)
    assert.ok(resetRes.revoked_refresh_tokens >= 1)

    const eAfterReset = await readAuthzEpochStrict(pool, 'user', userId)
    assert.equal(eAfterReset, 2n)
    assert.equal(await isAnyActionScopeRevoked(pool, [`user:${userId}`]), true)
    assert.deepEqual(await assertExpectedAuthzEpoch(pool, 'user', userId, e0), {
      ok: false,
      reason: 'EPOCH_MISMATCH',
    })
  })

  test('#5: login / issueVerifiedUserSession / socialLoginOrCreate 仅对被替换旧家族记 family:<oldFid>，新登录不误杀其他活跃家族', async () => {
    const mailer = new CapturingMailer()
    const pool = getPool()
    const email = 'replace-family@pr2b.test'
    const reg = await register(
      { email, password: 'Password123!', turnstile_token: 'test-token' },
      {
        mailer,
        verifyEmailUrlBase: 'https://test.local',
        turnstileBypass: true,
        remoteIp: '127.0.0.1',
      },
    )
    const userId = reg.user_id
    await verifyEmail(email, extractVerifyCodeFromEmail(mailer.sent[0]!))
    await ensureAuthzEpochRow(pool, 'user', userId)

    // 登录 1 (家族 F1) 与登录 2 (家族 F2，不替换)
    const s1 = await login(
      { email, password: 'Password123!', turnstile_token: 'test-token' },
      { jwtSecret: JWT_SECRET, turnstileBypass: true },
    )
    const f1 = await getFamilyIdForRawRefresh(s1.refresh_token)
    const s2 = await login(
      { email, password: 'Password123!', turnstile_token: 'test-token' },
      { jwtSecret: JWT_SECRET, turnstileBypass: true },
    )
    const f2 = await getFamilyIdForRawRefresh(s2.refresh_token)
    assert.notEqual(f1, f2)
    assert.equal(await isAnyActionScopeRevoked(pool, [`family:${f1}`, `family:${f2}`]), false)

    // login 替换 F1 -> F3：仅 F1 写入 revoked_action_scopes，F2 不受影响
    const s3 = await login(
      { email, password: 'Password123!', turnstile_token: 'test-token' },
      { jwtSecret: JWT_SECRET, turnstileBypass: true, replaceRefreshToken: s1.refresh_token },
    )
    const f3 = await getFamilyIdForRawRefresh(s3.refresh_token)
    assert.equal(await isAnyActionScopeRevoked(pool, [`family:${f1}`]), true)
    assert.equal(await isAnyActionScopeRevoked(pool, [`family:${f2}`]), false)
    assert.equal(await isAnyActionScopeRevoked(pool, [`family:${f3}`]), false)

    // issueVerifiedUserSession 替换 F2 -> F4：仅 F2 写入 revoked_action_scopes，F3 不受影响
    const s4 = await issueVerifiedUserSession(userId, {
      jwtSecret: JWT_SECRET,
      replaceRefreshToken: s2.refresh_token,
    })
    const f4 = await getFamilyIdForRawRefresh(s4.refresh_token)
    assert.equal(await isAnyActionScopeRevoked(pool, [`family:${f2}`]), true)
    assert.equal(await isAnyActionScopeRevoked(pool, [`family:${f3}`]), false)
    assert.equal(await isAnyActionScopeRevoked(pool, [`family:${f4}`]), false)

    // socialLoginOrCreate 替换 F3 -> F5：仅 F3 写入 revoked_action_scopes，F4 不受影响
    const social = await socialLoginOrCreate(
      {
        provider: 'linuxdo',
        providerUserId: 'pr2b-social-uid-1',
        username: 'pr2b_social',
        email: 'social-replace@pr2b.test',
        trustLevel: 2,
        avatarUrl: null,
      },
      { jwtSecret: JWT_SECRET, registrationIp: '127.0.0.1', replaceRefreshToken: s3.refresh_token },
    )
    const f5 = await getFamilyIdForRawRefresh(social.refresh_token)
    assert.equal(await isAnyActionScopeRevoked(pool, [`family:${f3}`]), true)
    assert.equal(await isAnyActionScopeRevoked(pool, [`family:${f4}`]), false)
    assert.equal(await isAnyActionScopeRevoked(pool, [`family:${f5}`]), false)
    // 会话替换不递增用户全局 epoch
    assert.equal(await readAuthzEpochStrict(pool, 'user', userId), 1n)
  })

  test('#6, #7, #8: refresh 正常轮换与宽限补发不误杀；theft 递增 user epoch + family:<fid>；logout 仅记 family:<fid>', async () => {
    const pool = getPool()
    const userId = await createTestUser({ email: 'refresh-lifecycle@pr2b.test' })
    const e0 = await ensureAuthzEpochRow(pool, 'user', userId)
    assert.equal(e0, 1n)

    const baseNow = Math.floor(Date.now() / 1000)

    // 签发家族 A（用于验证 #6 正常轮换 + 宽限 race + 宽限外 reissued，及 #8 logout）
    const issuedA = issueRefresh({ now: baseNow })
    const { rows: rowsA } = await query<{ id: string; family_id: string }>(
      `INSERT INTO refresh_tokens (user_id, token_hash, user_agent, ip, client_ip, expires_at, remember_me)
       VALUES ($1, $2, 'ua-a', '10.0.0.1', '10.0.0.1'::inet, to_timestamp($3), TRUE)
       RETURNING id::text AS id, family_id::text AS family_id`,
      [userId, issuedA.hash, issuedA.expires_at],
    )
    const tokenAId = rowsA[0]!.id
    const familyA = rowsA[0]!.family_id

    // #6 正常轮换 (rotated)
    const rot1 = await refresh(issuedA.token, {
      jwtSecret: JWT_SECRET,
      now: () => baseNow + 1,
      userAgent: 'ua-a',
      remoteIp: '10.0.0.1',
      clientIp: '10.0.0.1',
    })
    assert.ok(rot1.refresh_token)
    assert.equal(await readAuthzEpochStrict(pool, 'user', userId), 1n)
    assert.equal(await isAnyActionScopeRevoked(pool, [`family:${familyA}`, `user:${userId}`]), false)

    // #6 宽限期内同指纹重放 -> REFRESH_RACE，不误杀
    await assert.rejects(
      refresh(issuedA.token, {
        jwtSecret: JWT_SECRET,
        now: () => baseNow + 2,
        userAgent: 'ua-a',
        remoteIp: '10.0.0.1',
        clientIp: '10.0.0.1',
      }),
      (err: unknown) => err instanceof RefreshError && err.code === 'REFRESH_RACE',
    )
    assert.equal(await readAuthzEpochStrict(pool, 'user', userId), 1n)
    assert.equal(await isAnyActionScopeRevoked(pool, [`family:${familyA}`, `user:${userId}`]), false)

    // #6 宽限外、后继未用且同指纹 -> 补发 (reissued)，不误杀
    await query(
      `UPDATE refresh_tokens SET revoked_at = NOW() - INTERVAL '120 seconds' WHERE id = $1::bigint`,
      [tokenAId],
    )
    const reissued = await refresh(issuedA.token, {
      jwtSecret: JWT_SECRET,
      now: () => baseNow + 125,
      userAgent: 'ua-a',
      remoteIp: '10.0.0.1',
      clientIp: '10.0.0.1',
    })
    assert.ok(reissued.refresh_token)
    assert.equal(await readAuthzEpochStrict(pool, 'user', userId), 1n)
    assert.equal(await isAnyActionScopeRevoked(pool, [`family:${familyA}`, `user:${userId}`]), false)

    // #8 显式登出 (logout): 仅记 family:<familyA>，不递增 user epoch
    const out = await logout(reissued.refresh_token)
    assert.equal(out.revoked, true)
    assert.equal(await isAnyActionScopeRevoked(pool, [`family:${familyA}`]), true)
    assert.equal(await readAuthzEpochStrict(pool, 'user', userId), 1n)
    assert.equal(await isAnyActionScopeRevoked(pool, [`user:${userId}`]), false)

    // #7 盗用检测 (theft): 另一家族 B 正常轮换后，不同指纹重用已轮换旧票
    const issuedB = issueRefresh({ now: baseNow })
    const { rows: rowsB } = await query<{ family_id: string }>(
      `INSERT INTO refresh_tokens (user_id, token_hash, user_agent, ip, client_ip, expires_at, remember_me)
       VALUES ($1, $2, 'ua-b', '10.0.0.2', '10.0.0.2'::inet, to_timestamp($3), TRUE)
       RETURNING family_id::text AS family_id`,
      [userId, issuedB.hash, issuedB.expires_at],
    )
    const familyB = rowsB[0]!.family_id

    await refresh(issuedB.token, {
      jwtSecret: JWT_SECRET,
      now: () => baseNow + 1,
      userAgent: 'ua-b',
      remoteIp: '10.0.0.2',
      clientIp: '10.0.0.2',
    })
    // 攻击者拿旧票 + 不同 UA/IP 触发 theft
    await assert.rejects(
      refresh(issuedB.token, {
        jwtSecret: JWT_SECRET,
        now: () => baseNow + 100,
        userAgent: 'attacker-ua',
        remoteIp: '198.51.100.9',
        clientIp: '198.51.100.9',
      }),
      (err: unknown) => err instanceof RefreshError && err.code === 'INVALID_REFRESH',
    )
    assert.equal(await readAuthzEpochStrict(pool, 'user', userId), 2n)
    assert.equal(await isAnyActionScopeRevoked(pool, [`family:${familyB}`]), true)
  })

  test('#9: handleDesktopRevoke 桌面设备解绑同事务递增 user epoch 并写入 device:<deviceId>', async (t) => {
    const oldEnv = process.env.OC_DESKTOP_VIRTUAL_CONTAINER
    process.env.OC_DESKTOP_VIRTUAL_CONTAINER = '1'
    resetDesktopFlagCache()
    setDesktopSettingsLoader(async () => ({ settingsOn: true, allowlist: [] }))
    t.after(() => {
      setDesktopSettingsLoader(null)
      resetDesktopFlagCache()
      if (oldEnv === undefined) {
        Reflect.deleteProperty(process.env, 'OC_DESKTOP_VIRTUAL_CONTAINER')
      } else {
        process.env.OC_DESKTOP_VIRTUAL_CONTAINER = oldEnv
      }
    })

    const pool = getPool()
    const userId = await createTestUser({ email: 'desktop-revoke@pr2b.test' })
    const e0 = await ensureAuthzEpochRow(pool, 'user', userId)
    assert.equal(e0, 1n)

    const deviceId = randomUUID()
    const { rows } = await query<{ id: string }>(
      `INSERT INTO agent_containers (user_id, secret_hash, state, port, image, runtime_channel, runtime_kind)
       VALUES ($1, $2, 'active', 18789, 'desktop-gateway', $3, 'desktop')
       RETURNING id::text AS id`,
      [userId, randomBytes(32), getRuntimeChannel()],
    )
    const containerId = rows[0]!.id
    await query(
      `INSERT INTO desktop_devices (id, user_id, container_id, credential_hash, tls_client_fp, cert_serial, cert_expires_at)
       VALUES ($1, $2, $3, $4, $5, '01', NOW() + INTERVAL '1 day')`,
      [deviceId, userId, containerId, hashSecret(randomBytes(32).toString('hex')), randomBytes(32)],
    )

    const bearer = await signAccess({ sub: userId, role: 'user' }, JWT_SECRET)
    const req = Readable.from([
      Buffer.from(JSON.stringify({ device_id: deviceId })),
    ]) as IncomingMessage
    req.headers = { authorization: `Bearer ${bearer.token}` }
    let payload = ''
    const res = {
      statusCode: 0,
      setHeader() {},
      end(chunk: string) {
        payload = chunk
      },
    } as unknown as ServerResponse
    const deps = {
      jwtSecret: JWT_SECRET,
      mailer: new CapturingMailer(),
      redis: { async incr() { return 1 }, async expire() { return 1 } },
      desktopTunnelRegistry: createMemoryDesktopTunnelRegistry(),
    } as CommercialHttpDeps

    await handleDesktopRevoke(
      req,
      res,
      { clientIp: '127.0.0.1', userAgent: 'pr2b-desktop' } as RequestContext,
      deps,
    )
    assert.equal(res.statusCode, 200)
    assert.equal(JSON.parse(payload).revoked, true)

    assert.equal(await readAuthzEpochStrict(pool, 'user', userId), 2n)
    assert.equal(await isAnyActionScopeRevoked(pool, [`device:${deviceId}`]), true)
  })

  test('#10 & #11: createOrg 初始化 org & owner 成员代次；updateOrg 改 name/maxMembers 不触发，改 status 触发与 active->suspended->active ABA，deleted 写墓碑与 org:<orgId>', async () => {
    const pool = getPool()
    const ownerId = await createTestUser({ email: 'org-owner-10@pr2b.test' })

    // #10 createOrg
    const org = await tx((c) =>
      createOrg({ name: 'PR2b Org', ownerUserId: ownerId, createdBy: ownerId, maxMembers: 5 }, c),
    )
    const orgEpoch0 = await readAuthzEpochStrict(pool, 'org', org.id)
    const ownerMemEpoch0 = await readAuthzEpochStrict(pool, 'org_membership', `${org.id}:${ownerId}`)
    assert.ok(orgEpoch0 !== null && orgEpoch0 >= 1n, 'createOrg must initialize org epoch')
    assert.ok(
      ownerMemEpoch0 !== null && ownerMemEpoch0 >= 1n,
      'createOrg must initialize/bump owner org_membership epoch',
    )

    // #11 仅改 name / maxMembers 不触发
    await tx((c) => updateOrg(org.id, { name: 'PR2b Org Renamed', maxMembers: 8 }, c))
    assert.equal(await readAuthzEpochStrict(pool, 'org', org.id), orgEpoch0)

    // #11 幂等同值 status 不触发
    await tx((c) => updateOrg(org.id, { status: 'active' }, c))
    assert.equal(await readAuthzEpochStrict(pool, 'org', org.id), orgEpoch0)

    // #11 active -> suspended
    await tx((c) => updateOrg(org.id, { status: 'suspended' }, c))
    const orgEpochSusp = await readAuthzEpochStrict(pool, 'org', org.id)
    assert.ok(orgEpochSusp !== null && orgEpochSusp > orgEpoch0)

    // #11 suspended -> active (ABA: active -> suspended -> active)
    await tx((c) => updateOrg(org.id, { status: 'active' }, c))
    const orgEpochResume = await readAuthzEpochStrict(pool, 'org', org.id)
    assert.ok(orgEpochResume !== null && orgEpochResume > orgEpochSusp)
    assert.deepEqual(await assertExpectedAuthzEpoch(pool, 'org', org.id, orgEpoch0), {
      ok: false,
      reason: 'EPOCH_MISMATCH',
    })

    // #11 deleted -> tombstone + org:<orgId>
    await tx((c) => updateOrg(org.id, { status: 'deleted' }, c))
    const deletedRow = await readAuthzEpochRow(pool, 'org', org.id)
    assert.ok(deletedRow !== null)
    assert.ok(deletedRow.epoch > orgEpochResume)
    assert.ok(deletedRow.tombstonedAt !== null, 'deleted org must set tombstoned_at')
    assert.equal(await isAnyActionScopeRevoked(pool, [`org:${org.id}`]), true)
  })

  test('#12: updateMember 属性变更递增 org_membership epoch、零变化不误触发，并证明 billing_delegate 撤->重授 ABA', async () => {
    const pool = getPool()
    const ownerId = await createTestUser({ email: 'org-owner-12@pr2b.test' })
    const memberId = await createTestUser({ email: 'org-member-12@pr2b.test' })
    const org = await tx((c) =>
      createOrg({ name: 'PR2b Member Attr', ownerUserId: ownerId, createdBy: ownerId, maxMembers: 5 }, c),
    )
    await query(
      `INSERT INTO org_memberships (org_id, user_id, org_role, status, billing_enabled, billing_delegate)
       VALUES ($1, $2, 'member', 'active', TRUE, FALSE)`,
      [org.id, memberId],
    )
    const scopeId = `${org.id}:${memberId}`
    const e0 = await ensureAuthzEpochRow(pool, 'org_membership', scopeId)
    const ownerActor = { userId: ownerId, role: 'owner' as const }

    // 零变化 patch 不误触发
    await tx((c) => updateMember(org.id, memberId, { billingDelegate: false, billingEnabled: true }, c, ownerActor))
    assert.equal(await readAuthzEpochStrict(pool, 'org_membership', scopeId), e0)

    // billing_delegate false -> true
    await tx((c) => updateMember(org.id, memberId, { billingDelegate: true }, c, ownerActor))
    const eGrant1 = await readAuthzEpochStrict(pool, 'org_membership', scopeId)
    assert.ok(eGrant1 !== null && eGrant1 > e0)

    // billing_delegate true -> false
    await tx((c) => updateMember(org.id, memberId, { billingDelegate: false }, c, ownerActor))
    const eRevoked = await readAuthzEpochStrict(pool, 'org_membership', scopeId)
    assert.ok(eRevoked !== null && eRevoked > eGrant1)

    // billing_delegate false -> true (ABA)
    await tx((c) => updateMember(org.id, memberId, { billingDelegate: true }, c, ownerActor))
    const eGrant2 = await readAuthzEpochStrict(pool, 'org_membership', scopeId)
    assert.ok(eGrant2 !== null && eGrant2 > eRevoked)
    assert.deepEqual(await assertExpectedAuthzEpoch(pool, 'org_membership', scopeId, eGrant1), {
      ok: false,
      reason: 'EPOCH_MISMATCH',
    })

    // 其余关键属性变更均递增: orgRole / billingEnabled / monthlyOrgBudget / status
    await tx((c) => updateMember(org.id, memberId, { orgRole: 'admin' }, c, ownerActor))
    const eRole = await readAuthzEpochStrict(pool, 'org_membership', scopeId)
    assert.ok(eRole !== null && eRole > eGrant2)

    await tx((c) => updateMember(org.id, memberId, { billingEnabled: false }, c, ownerActor))
    const eBill = await readAuthzEpochStrict(pool, 'org_membership', scopeId)
    assert.ok(eBill !== null && eBill > eRole)

    await tx((c) => updateMember(org.id, memberId, { monthlyOrgBudget: 500n }, c, ownerActor))
    const eBudget = await readAuthzEpochStrict(pool, 'org_membership', scopeId)
    assert.ok(eBudget !== null && eBudget > eBill)

    await tx((c) => updateMember(org.id, memberId, { status: 'suspended' }, c, ownerActor))
    const eSusp = await readAuthzEpochStrict(pool, 'org_membership', scopeId)
    assert.ok(eSusp !== null && eSusp > eBudget)
  })

  test('#13, #14, #15: removeMember 持久墓碑 + A->∅->A ABA；transferOwner 双方递增；acceptInvitation 跨组织 A->B->A ABA', async () => {
    const pool = getPool()
    const ownerA = await createTestUser({ email: 'owner-a@pr2b.test' })
    const ownerB = await createTestUser({ email: 'owner-b@pr2b.test' })
    const memberEmail = 'nomad@pr2b.test'
    const memberId = await createTestUser({ email: memberEmail })

    const orgA = await tx((c) =>
      createOrg({ name: 'Org A', ownerUserId: ownerA, createdBy: ownerA, maxMembers: 5 }, c),
    )
    const orgB = await tx((c) =>
      createOrg({ name: 'Org B', ownerUserId: ownerB, createdBy: ownerB, maxMembers: 5 }, c),
    )

    // 1. 首次加入 Org A
    const invA1 = await createInvitation({
      orgId: orgA.id,
      email: memberEmail,
      orgRole: 'member',
      invitedBy: ownerA,
    })
    await acceptInvitation(invA1.rawToken, memberId)
    const scopeA = `${orgA.id}:${memberId}`
    const eA0 = await readAuthzEpochStrict(pool, 'org_membership', scopeA)
    assert.ok(eA0 !== null && eA0 >= 1n)

    // 2. #13 removeMember：写持久墓碑（绝不删行）+ membership:<orgA>:<memberId>
    await tx((c) => removeMember(orgA.id, memberId, c, { userId: ownerA, role: 'owner' }))
    const tombA = await readAuthzEpochRow(pool, 'org_membership', scopeA)
    assert.ok(tombA !== null, 'removeMember MUST preserve durable tombstone row in authz_revocation_epochs')
    assert.ok(tombA.epoch > eA0)
    assert.ok(tombA.tombstonedAt !== null)
    assert.equal(await isAnyActionScopeRevoked(pool, [`membership:${orgA.id}:${memberId}`]), true)
    assert.deepEqual(await assertExpectedAuthzEpoch(pool, 'org_membership', scopeA, tombA.epoch), {
      ok: false,
      reason: 'TOMBSTONED',
    })

    // 3. #13 A -> ∅ -> A ABA：重邀回 Org A，墓碑清除但 epoch 严格再递增
    const invA2 = await createInvitation({
      orgId: orgA.id,
      email: memberEmail,
      orgRole: 'member',
      invitedBy: ownerA,
    })
    await acceptInvitation(invA2.rawToken, memberId)
    const restoredA = await readAuthzEpochRow(pool, 'org_membership', scopeA)
    assert.ok(restoredA !== null && restoredA.tombstonedAt === null)
    assert.ok(restoredA.epoch > tombA.epoch)
    assert.deepEqual(await assertExpectedAuthzEpoch(pool, 'org_membership', scopeA, eA0), {
      ok: false,
      reason: 'EPOCH_MISMATCH',
    })

    // 4. #14 transferOwner：旧 Owner 与新 Owner 双方 org_membership epoch 同步递增
    const ownerAScope = `${orgA.id}:${ownerA}`
    const ownerAEpochBefore = await readAuthzEpochStrict(pool, 'org_membership', ownerAScope)
    assert.ok(ownerAEpochBefore !== null)
    await transferOwner(orgA.id, ownerA, memberId)
    const ownerAEpochAfter = await readAuthzEpochStrict(pool, 'org_membership', ownerAScope)
    const memberAEpochAfter = await readAuthzEpochStrict(pool, 'org_membership', scopeA)
    assert.ok(ownerAEpochAfter !== null && ownerAEpochAfter > ownerAEpochBefore)
    assert.ok(memberAEpochAfter !== null && memberAEpochAfter > restoredA.epoch)

    // 转让回 ownerA 以便后续跨组织测试
    await transferOwner(orgA.id, memberId, ownerA)
    const eABeforeSwitch = await readAuthzEpochStrict(pool, 'org_membership', scopeA)
    assert.ok(eABeforeSwitch !== null)

    // 5. #15 跨组织切换：先验证 Org A suspended 时 acceptInvitation(Org B) 自动 suspend + tombstone 旧组织 A
    await tx((c) => updateOrg(orgA.id, { status: 'suspended' }, c))
    const invB1 = await createInvitation({
      orgId: orgB.id,
      email: memberEmail,
      orgRole: 'member',
      invitedBy: ownerB,
    })
    await acceptInvitation(invB1.rawToken, memberId)
    const rowAAfterSwitchB = await readAuthzEpochRow(pool, 'org_membership', scopeA)
    const scopeB = `${orgB.id}:${memberId}`
    const rowBJoined = await readAuthzEpochRow(pool, 'org_membership', scopeB)
    assert.ok(rowAAfterSwitchB !== null && rowAAfterSwitchB.epoch > eABeforeSwitch)
    assert.ok(rowAAfterSwitchB.tombstonedAt !== null, 'suspended old org membership must be tombstoned')
    assert.ok(rowBJoined !== null && rowBJoined.epoch >= 1n && rowBJoined.tombstonedAt === null)

    // 6. #15 A -> B -> A ABA：退出 B、清理 A 挂起行并重新受邀回 Org A，A 时期旧 epoch 仍被拒
    await tx((c) => updateOrg(orgA.id, { status: 'active' }, c))
    await tx((c) => removeMember(orgB.id, memberId, c, { userId: ownerB, role: 'owner' }))
    await tx((c) => removeMember(orgA.id, memberId, c, { userId: ownerA, role: 'owner' }))
    const invA3 = await createInvitation({
      orgId: orgA.id,
      email: memberEmail,
      orgRole: 'member',
      invitedBy: ownerA,
    })
    await acceptInvitation(invA3.rawToken, memberId)
    const rowAReturned = await readAuthzEpochRow(pool, 'org_membership', scopeA)
    assert.ok(rowAReturned !== null && rowAReturned.tombstonedAt === null)
    assert.ok(rowAReturned.epoch > rowAAfterSwitchB.epoch)
    assert.deepEqual(await assertExpectedAuthzEpoch(pool, 'org_membership', scopeA, eABeforeSwitch), {
      ok: false,
      reason: 'EPOCH_MISMATCH',
    })
  })

  test('#16: 会话创建初始化 session epoch，普通消息保存不触发，变更 agent_id 递增，软删写墓碑与 session:<sid>', async () => {
    const pool = getPool()
    const userId = await createTestUser({ email: 'session-epoch@pr2b.test' })
    const sessionUserId = `c:${userId}`
    const sessionId = `pr2b-sess-${randomUUID()}`
    const backend = createPgSessionsBackend(pool, { expectedGeneration: 1 })
    const now = Date.now()

    // 创建会话
    const created = await backend.upsertClientSession(
      {
        id: sessionId,
        userId: sessionUserId,
        agentId: 'main',
        title: 'Initial',
        pinned: false,
        createdAt: now,
        lastAt: now,
        updatedAt: now,
        messages: [],
      },
      now + 60_000,
    )
    assert.equal(created, 'applied')
    const e0 = await readAuthzEpochStrict(pool, 'session', sessionId)
    assert.equal(e0, 1n)

    // 普通消息保存（同 agentId 的 upsert 与 appendServerAuthoredMessage）不触发
    const savedSameAgent = await backend.upsertClientSession(
      {
        id: sessionId,
        userId: sessionUserId,
        agentId: 'main',
        title: 'Updated Title',
        pinned: false,
        createdAt: now,
        lastAt: now + 10,
        updatedAt: now + 10,
        messages: [],
      },
      Date.now() + 60_000,
    )
    assert.equal(savedSameAgent, 'applied')
    assert.equal(await readAuthzEpochStrict(pool, 'session', sessionId), 1n)

    const appended = await backend.appendServerAuthoredMessage(sessionId, sessionUserId, {
      id: `msg-${randomUUID()}`,
      role: 'assistant',
      content: 'hello',
      timestamp: now + 20,
    })
    assert.equal(appended.applied, true)
    assert.equal(await readAuthzEpochStrict(pool, 'session', sessionId), 1n)
    assert.equal(await isAnyActionScopeRevoked(pool, [`session:${sessionId}`]), false)

    // upsert 变更 agent_id -> 触发 session epoch 递增
    const switched = await backend.upsertClientSession(
      {
        id: sessionId,
        userId: sessionUserId,
        agentId: 'coding-assistant',
        title: 'Switched Agent',
        pinned: false,
        createdAt: now,
        lastAt: now + 30,
        updatedAt: now + 30,
        messages: [],
      },
      Date.now() + 60_000,
    )
    assert.equal(switched, 'applied')
    const eSwitched = await readAuthzEpochStrict(pool, 'session', sessionId)
    assert.equal(eSwitched, 2n)
    assert.deepEqual(await assertExpectedAuthzEpoch(pool, 'session', sessionId, e0), {
      ok: false,
      reason: 'EPOCH_MISMATCH',
    })

    // 软删会话 -> 递增 + 墓碑 + session:<sid>
    const deleted = await backend.deleteClientSession(sessionId, sessionUserId)
    assert.equal(deleted, true)
    const delRow = await readAuthzEpochRow(pool, 'session', sessionId)
    assert.ok(delRow !== null && delRow.epoch === 3n && delRow.tombstonedAt !== null)
    assert.equal(await isAnyActionScopeRevoked(pool, [`session:${sessionId}`]), true)
  })

  test('#17 & #18: Turn Dispatch 正常完成不撤销 dispatch:<id>；Reconciler producer fence / 异常中止写入 dispatch:<id>', async () => {
    const pool = getPool()
    const userId = await createTestUser({ email: 'dispatch-reconcile@pr2b.test' })
    const sessionUserId = `c:${userId}`
    const sessionId = `pr2b-disp-sess-${randomUUID()}`
    const nowMs = Date.now()

    await query(
      `INSERT INTO client_sessions (id, user_id, agent_id, title, created_at, last_at, updated_at)
       VALUES ($1, $2, 'main', 'Dispatch Test', $3, $3, $3)`,
      [sessionId, sessionUserId, nowMs],
    )

    // #17 正常完成：不触发 dispatch:<id> 撤销
    const completedDispatchId = randomUUID()
    await query(
      `INSERT INTO turn_dispatches (
         dispatch_id, user_id, session_id, client_message_id, agent_id, attempt_no,
         request_hash, billing_request_id, owner_id, lease_epoch, lease_until, status
       ) VALUES (
         $1::uuid, $2::bigint, $3, $4, 'main', 1,
         $5, $6, 'owner-1', 1, NOW() + INTERVAL '5 minutes', 'accepted'
       )`,
      [
        completedDispatchId,
        userId,
        sessionId,
        `cm-${randomUUID()}`,
        'a'.repeat(64),
        `bill-${randomUUID()}`,
      ],
    )
    const completed = await casToTerminal(pool, {
      dispatchId: completedDispatchId,
      outcome: 'completed',
      fromStatuses: ['accepted'],
    })
    assert.ok(completed !== null)
    assert.equal(
      await isAnyActionScopeRevoked(pool, [`dispatch:${completedDispatchId}`]),
      false,
      'normal turn completion MUST NOT revoke async prepared proposals',
    )

    // #18 Reconciler producer fence / 异常终止：写入 dispatch:<id>
    const fencedDispatchId = randomUUID()
    const staleAt = new Date(nowMs - 15 * 60 * 1000)
    await query(
      `INSERT INTO turn_dispatches (
         dispatch_id, user_id, session_id, client_message_id, agent_id, attempt_no,
         request_hash, billing_request_id, owner_id, lease_epoch,
         admitted_at, accepted_at, last_attempt_at, lease_until, status, runtime_kind
       ) VALUES (
         $1::uuid, $2::bigint, $3, $4, 'main', 1,
         $5, $6, 'owner-dead', 1,
         $7, $7, $7, $7, 'accepted', 'docker'
       )`,
      [
        fencedDispatchId,
        userId,
        sessionId,
        `cm-${randomUUID()}`,
        'b'.repeat(64),
        `bill-${randomUUID()}`,
        staleAt,
      ],
    )

    const counts = await runReconcileTick({
      pool,
      now: () => nowMs,
      stuckThresholdMs: 60_000,
      rejectMinAgeMs: 60_000,
      container: {
        getDispatchState: async () => ({ kind: 'ok', state: 'terminal', outcome: 'crashed' }),
        rejectIfAbsent: async () => ({ kind: 'ok', state: 'rejected', outcome: 'not_accepted' }),
      },
      assessBilling: async () => 'not_billed',
    })
    assert.ok(counts.visibleOrphans >= 1 || counts.visibleFailures >= 1 || counts.rejectedTerminal >= 1)

    const checkRow = await query<{ status: string }>(
      'SELECT status FROM turn_dispatches WHERE dispatch_id = $1::uuid',
      [fencedDispatchId],
    )
    assert.equal(checkRow.rows[0]?.status, 'terminal')
    assert.equal(
      await isAnyActionScopeRevoked(pool, [`dispatch:${fencedDispatchId}`]),
      true,
      'reconciler abnormal termination / producer fence MUST record dispatch:<dispatchId> in revoked_action_scopes',
    )
  })

  test('#19 (E2E): helpActor cs.agent_id 校验与 internalHttp 刷新/执行撤权即时生效（真实 PG）', async (t) => {
    const pool = getPool()
    const adminId = await createTestUser({ email: 'e2e-admin@pr2b.test', role: 'admin' })
    const ownerId = await createTestUser({ email: 'e2e-owner@pr2b.test', role: 'user' })
    const userId = await createTestUser({ email: 'e2e-actor@pr2b.test', role: 'user' })
    const org = await tx((c) =>
      createOrg({ name: 'E2E Revoke Org', ownerUserId: ownerId, createdBy: ownerId, maxMembers: 5 }, c),
    )
    await query(
      `INSERT INTO org_memberships (org_id, user_id, org_role, status, billing_enabled, billing_delegate)
       VALUES ($1, $2, 'member', 'active', TRUE, FALSE)`,
      [org.id, userId],
    )

    const userEpoch = await ensureAuthzEpochRow(pool, 'user', userId)
    const orgGlobalEpoch = await ensureAuthzEpochRow(pool, 'org', org.id)
    const orgMemEpoch = await ensureAuthzEpochRow(pool, 'org_membership', `${org.id}:${userId}`)

    const sessionId = `pr2b-e2e-sess-${randomUUID()}`
    const sessionUserId = `c:${userId}`
    const backend = createPgSessionsBackend(pool, { expectedGeneration: 1 })
    const now = Date.now()
    await backend.upsertClientSession({
      id: sessionId,
      userId: sessionUserId,
      agentId: 'main',
      title: 'E2E Session',
      pinned: false,
      createdAt: now,
      lastAt: now,
      updatedAt: now,
      messages: [],
    })
    const sessionEpoch = await readAuthzEpochStrict(pool, 'session', sessionId)
    assert.ok(sessionEpoch !== null && sessionEpoch >= 1n)

    const internalId = randomBytes(32).toString('hex')
    const { rows: ctrRows } = await query<{ id: string }>(
      `INSERT INTO agent_containers (user_id, secret_hash, state, port, image, runtime_channel, runtime_kind, container_internal_id)
       VALUES ($1, $2, 'active', 18790, 'test-image', $3, 'docker', $4)
       RETURNING id::text AS id`,
      [userId, randomBytes(32), getRuntimeChannel(), internalId],
    )
    const containerId = ctrRows[0]!.id
    const dispatchId = randomUUID()
    const ownerToken = randomUUID()
    await query(
      `INSERT INTO turn_dispatches (
         dispatch_id, user_id, session_id, client_message_id, agent_id, attempt_no,
         request_hash, billing_request_id, owner_id, lease_epoch, lease_until,
         agent_container_id, runtime_kind, status
       ) VALUES (
         $1::uuid, $2::bigint, $3, $4, 'main', 1,
         $5, $6, $7, 7, NOW() + INTERVAL '5 minutes',
         $8::bigint, 'docker', 'accepted'
       )`,
      [
        dispatchId,
        userId,
        sessionId,
        `cm-${randomUUID()}`,
        'c'.repeat(64),
        `bill-${randomUUID()}`,
        ownerToken,
        containerId,
      ],
    )

    const key = randomBytes(32)
    const grants = new SystemHelpGrantSigner(key)
    const ledger = new SystemActionStore({
      dbPath: join(mkdtempSync(join(tmpdir(), 'oc-pr2b-e2e-')), 'ledger.sqlite'),
      key,
    })
    key.fill(0)
    const emptySchema = z.object({}).strict()
    let applyCount = 0
    const registry = new SystemOperationRegistry([
      {
        id: 'e2e.read',
        version: 1,
        title: 'E2E Read',
        topic: 'e2e',
        executor: 'master',
        effect: 'read',
        roles: ['user', 'admin'],
        input: {},
        schema: emptySchema,
        authorize: async () => {},
        read: async () => ({ ok: true }),
      },
      {
        id: 'e2e.low',
        version: 1,
        title: 'E2E Low Write',
        topic: 'e2e',
        executor: 'master',
        effect: 'write',
        riskTier: 'low',
        roles: ['user', 'admin'],
        input: {},
        schema: emptySchema,
        frozenSchema: emptySchema,
        authorize: async () => {},
        authorizeExecution: async () => {},
        prepare: async () => ({
          args: {},
          resourceKey: 'e2e-low-res',
          expectedVersion: '1',
          preview: {
            title: 'E2E Low',
            description: '',
            scope: 'test',
            before: [],
            after: [],
            destructive: false,
            consequences: [],
            price: { kind: 'none', label: '免费' },
          },
        }),
        execute: async () => {
          applyCount++
          return { summary: 'ok', completion: 'done' }
        },
      },
    ])
    const service = new SystemActionsService(ledger, registry, randomUUID())
    const handler = makeInternalSystemActionsHandler({
      identityRepo: { findActiveByHostAndBoundIp: async () => null },
      runner: pool,
      service,
      grants,
      track: (fn) => fn(new AbortController().signal),
      verify: async () => ({
        userId: Number(userId),
        containerId: Number(containerId),
        boundIp: '127.0.0.1',
        hostUuid: 'e2e-host',
      }),
    })
    const server = createServer((req, res) => {
      void handler(req, res, { hostUuid: 'e2e-host', boundIp: '127.0.0.1' })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    assert.ok(addr && typeof addr !== 'string')
    const port = addr.port
    t.after(async () => {
      grants.close()
      ledger.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    })

    const callHttp = async <T = unknown>(body: unknown): Promise<{ status: number; body: T }> =>
      new Promise((resolve, reject) => {
        const req = httpRequest(
          {
            host: '127.0.0.1',
            port,
            path: INTERNAL_SYSTEM_ACTIONS_PATH,
            method: 'POST',
            headers: { 'content-type': 'application/json' },
          },
          (res) => {
            const chunks: Buffer[] = []
            res.on('data', (c: Buffer) => chunks.push(c))
            res.on('end', () => {
              try {
                resolve({
                  status: res.statusCode ?? 500,
                  body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as T,
                })
              } catch (e) {
                reject(e)
              }
            })
          },
        )
        req.on('error', reject)
        req.end(JSON.stringify(body))
      })

    const makeScope = (snap: SystemHelpAdmissionSnapshot): SystemHelpIdentityScope => ({
      uid: userId,
      containerId,
      sessionId,
      agentId: 'main',
      dispatchId,
      attemptNo: 1,
      ownerId: ownerToken,
      dispatchLeaseEpoch: '7',
      admission: snap,
    })

    const snap1: SystemHelpAdmissionSnapshot = {
      source: 'interactive_main',
      execMode: 'interactive',
      allowedKinds: allowedKindsForSource('interactive_main', 'interactive'),
      actorRoleCap: 'user',
      orgScopeCap: { orgId: org.id, orgRoleCap: 'member', canManageBillingCap: false },
      userAuthzEpoch: userEpoch.toString(),
      orgMembershipEpoch: orgMemEpoch.toString(),
      orgGlobalEpoch: orgGlobalEpoch.toString(),
      sessionAgentEpoch: sessionEpoch.toString(),
      containerGeneration: createHash('sha256').update(internalId).digest('hex'),
    }
    const boot1 = grants.issueBootstrap(makeScope(snap1)).token

    // 1. 正常 refresh + read + apply 均成功
    const ref1 = await callHttp<{ token: string }>({ kind: 'refresh', bootstrap: boot1 })
    assert.equal(ref1.status, 200)
    const grant1 = ref1.body.token
    assert.equal(
      (await callHttp({ kind: 'read', grant: grant1, operationId: 'e2e.read', args: {} })).status,
      200,
    )
    assert.equal(
      (
        await callHttp({
          kind: 'apply',
          grant: grant1,
          operationId: 'e2e.low',
          args: {},
          idempotencyKey: randomUUID(),
        })
      ).status,
      200,
    )
    assert.equal(applyCount, 1)

    // 2. 改角色 (user -> admin) 后：旧 bootstrap 刷新与旧 grant 执行均立刻 403
    await patchUser(userId, { role: 'admin' }, { adminId, ip: '127.0.0.1', userAgent: 'e2e' })
    assert.equal((await callHttp({ kind: 'refresh', bootstrap: boot1 })).status, 403)
    assert.equal(
      (await callHttp({ kind: 'read', grant: grant1, operationId: 'e2e.read', args: {} })).status,
      403,
    )

    // 3. 新回合按新 userEpoch 受理，但 actorRoleCap 保持 'user'；验证 session 切 agent_id 后立刻 403
    const userEpoch2 = await readAuthzEpochStrict(pool, 'user', userId)
    assert.ok(userEpoch2 !== null && userEpoch2 > userEpoch)
    const boot2 = grants.issueBootstrap(
      makeScope({ ...snap1, userAuthzEpoch: userEpoch2.toString() }),
    ).token
    const ref2 = await callHttp<{ token: string }>({ kind: 'refresh', bootstrap: boot2 })
    assert.equal(ref2.status, 200)
    const grant2 = ref2.body.token

    // 切换 client_sessions.agent_id -> 同时触发 cs.agent_id = td.agent_id 失配与 sessionAgentEpoch 递增
    const switchAgentRes = await backend.upsertClientSession(
      {
        id: sessionId,
        userId: sessionUserId,
        agentId: 'coding-assistant',
        title: 'Switched',
        pinned: false,
        createdAt: now,
        lastAt: now + 50,
        updatedAt: now + 50,
        messages: [],
      },
      Date.now() + 60_000,
    )
    assert.equal(switchAgentRes, 'applied')
    assert.equal((await callHttp({ kind: 'refresh', bootstrap: boot2 })).status, 403)
    assert.equal(
      (
        await callHttp({
          kind: 'apply',
          grant: grant2,
          operationId: 'e2e.low',
          args: {},
          idempotencyKey: randomUUID(),
        })
      ).status,
      403,
    )
    assert.equal(applyCount, 1, 'revoked grant must never execute side effects')

    // 4. 恢复 agent_id 并用最新 sessionEpoch 签新票，验证 removeMember 后立刻 403
    const restoreAgentRes = await backend.upsertClientSession(
      {
        id: sessionId,
        userId: sessionUserId,
        agentId: 'main',
        title: 'Restored',
        pinned: false,
        createdAt: now,
        lastAt: now + 60,
        updatedAt: now + 60,
        messages: [],
      },
      Date.now() + 60_000,
    )
    assert.equal(restoreAgentRes, 'applied')
    const sessionEpoch3 = await readAuthzEpochStrict(pool, 'session', sessionId)
    assert.ok(sessionEpoch3 !== null && sessionEpoch3 > sessionEpoch)
    const boot3 = grants.issueBootstrap(
      makeScope({
        ...snap1,
        userAuthzEpoch: userEpoch2.toString(),
        sessionAgentEpoch: sessionEpoch3.toString(),
      }),
    ).token
    const ref3 = await callHttp<{ token: string }>({ kind: 'refresh', bootstrap: boot3 })
    assert.equal(ref3.status, 200)

    await tx((c) => removeMember(org.id, userId, c, { userId: ownerId, role: 'owner' }))
    assert.equal((await callHttp({ kind: 'refresh', bootstrap: boot3 })).status, 403)
    assert.equal(
      (await callHttp({ kind: 'read', grant: ref3.body.token, operationId: 'e2e.read', args: {} }))
        .status,
      403,
    )

    // 5. 个人作用域（orgScopeCap: null）在 dispatch:<dispatchId> 写入撤销屏障后立刻 403
    const bootPersonal = grants.issueBootstrap(
      makeScope({
        ...snap1,
        orgScopeCap: null,
        orgMembershipEpoch: null,
        orgGlobalEpoch: null,
        userAuthzEpoch: userEpoch2.toString(),
        sessionAgentEpoch: sessionEpoch3.toString(),
      }),
    ).token
    const refPersonal = await callHttp<{ token: string }>({
      kind: 'refresh',
      bootstrap: bootPersonal,
    })
    assert.equal(refPersonal.status, 200)
    await recordRevokedActionScope(pool, {
      scopeKey: `dispatch:${dispatchId}`,
      reason: 'e2e_dispatch_fenced',
    })
    assert.equal((await callHttp({ kind: 'refresh', bootstrap: bootPersonal })).status, 403)
    assert.equal(
      (
        await callHttp({
          kind: 'read',
          grant: refPersonal.body.token,
          operationId: 'e2e.read',
          args: {},
        })
      ).status,
      403,
    )
  })
})
