/**
 * T-12 — 注册流程。
 *
 * 流程(详见 04-API §1 register、05-SEC §1/§7/§15):
 *   1. zod 校验入参(email RFC 简化、password 8-72)
 *   2. Turnstile 校验(可 bypass)
 *   3. 在事务内:
 *      - 检查 email unique
 *      - argon2 hash password
 *      - INSERT users
 *      - 生成验证 token + sha256,INSERT email_verifications(purpose='verify_email')
 *      - 调 mailer 发送验证邮件
 *   4. 返回 user_id
 *
 * 失败错误码(枚举,稳定):
 *   - VALIDATION:入参格式错
 *   - TURNSTILE_FAILED:turnstile 远程拒绝(网络错也算)
 *   - CONFLICT:邮箱已存在
 *   - EMAIL_DOMAIN_BLOCKED:邮箱域名命中 system_settings.register_email_domain_blocklist
 *     (一次性邮箱黑名单 — 反薅羊毛;verify 路径也会再查一次,详见 verify.ts)
 *   - IP_REGISTRATION_LIMIT:同 IP 账号数已满,或拿不到合法客户端 IP(registrationIpCap.ts)
 *
 * 不在本文件:
 *   - HTTP/Express 路由(T-14+)
 *   - 同 IP 短时尝试限流(T-14+ 速率限制中间件)
 */

import { z } from "zod";
import { randomBytes, createHash, randomInt } from "node:crypto";
import type { PoolClient } from "pg";
import { tx } from "../db/queries.js";
import { hashPassword } from "./passwords.js";
import { verifyTurnstile, TurnstileError, resolveTurnstileBypass } from "./turnstile.js";
import type { Mailer } from "./mail.js";
import { renderVerifyEmail } from "./verifyEmailTemplate.js";
import { claimRegistrationIpSlot } from "./registrationIpCap.js";
import { validClientIp } from "./clientIp.js";

/** RFC 5322 简化邮箱正则,长度 ≤ 254(05-SEC §7) */
const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .regex(/^[a-z0-9._+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/i, "invalid email format");

/** 密码 8-72 字节,argon2 上限 72(05-SEC §1) */
const passwordSchema = z.string().min(8).max(72);

export const registerInputSchema = z.object({
  email: emailSchema,
  password: passwordSchema,
  turnstile_token: z.string().min(1).max(2048),
  // 协议同意留证(0125):注册页勾选同意后前端上报 TERMS_VERSION(web-react
  // lib/legal.ts 权威源)。optional 而非 required:留证语义是"展示并勾选才算数",
  // 强收该字段既不能证明直连调用方"同意过",还会把灰度期旧 bundle 的注册打崩;
  // 有值才落库。
  terms_version: z.string().min(1).max(64).optional(),
  // 前端 AuthGate 收集昵称;缺省 / 空串不写列(NULL)。zod strip 未知字段,必须显式接收。
  display_name: z
    .string()
    .trim()
    .max(32)
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
});

export type RegisterInput = z.infer<typeof registerInputSchema>;

export type RegisterErrorCode =
  | "VALIDATION"
  | "TURNSTILE_FAILED"
  | "CONFLICT"
  | "EMAIL_DOMAIN_BLOCKED"
  | "IP_REGISTRATION_LIMIT";

export class RegisterError extends Error {
  readonly code: RegisterErrorCode;
  readonly issues?: ReadonlyArray<{ path: string; message: string }>;
  constructor(code: RegisterErrorCode, message: string, issues?: ReadonlyArray<{ path: string; message: string }>) {
    super(message);
    this.name = "RegisterError";
    this.code = code;
    this.issues = issues;
  }
}

/**
 * 邮箱验证码 TTL:30 分钟。
 *
 * 2026-04-23 改造:由 24h 链接改为 6 位验证码后,TTL 砍短:
 *   - 6 位数字 = 10^6 枚举空间,TTL 越长暴力破解窗口越大
 *   - 30 min 够用户切 tab 去查邮件(含垃圾箱);不够就点"重发验证码"
 *
 * 注:2026-04-23 pivot 后 `/auth/verify-email` 只接受 {email, code},
 * 任何 v3 启动初期发出的 24h 老 link token 已无 handler 路径可消费,
 * 老用户必须点"重发验证码"拿到 6 位码才能完成验证(DB 里老行的 sha256
 * (32B) hash 与 sha256(6 位码) hash 不可能相等,自然失效)。
 *
 * 密码重置仍走链接,TTL 1h,见 verify.ts RESET_PASSWORD_TTL_SECONDS。
 */
export const VERIFY_EMAIL_TTL_SECONDS = 30 * 60;

// 注册赠金机制已整体下线(2026-07-07 boss 决策,原 SIGNUP_BONUS_CENTS=¥5)。
// 历史脉络:2026-04-26 首登送 ¥3 → 2026-04-29 反薅羊毛延后到 verifyEmail 发放 →
// 2026-05-12 加码 ¥5 → 2026-07-07 下线(同批下线 LDC SSO 首登赠金,socialLogin.ts)。
// 新用户免费额度唯一入口 = 免费档订阅(ensureFreeSubscription,300 期内积分/月);
// 历史已发放赠金不追回。admin 仍可经 admin/accounts UI 手动调整积分。

export interface RegisterDeps {
  mailer: Mailer;
  /** turnstile secret(env);bypass 模式可不传 */
  turnstileSecret?: string;
  /** 是否对真实用户强制人机验证(env TURNSTILE_ENFORCE,缺省=强制) */
  turnstileEnforce?: boolean;
  /** 全局旁路 turnstile(env TURNSTILE_TEST_BYPASS=1),仅 dev/CI;生产 fail-closed */
  turnstileBypass?: boolean;
  /** 账号级旁路白名单(env TURNSTILE_BYPASS_ACCOUNTS),生产给自动化账号留的合法通道 */
  turnstileBypassAccounts?: readonly string[];
  /** 用户 IP — 转给 turnstile,并作为 users.registration_ip 计入同 IP 账号上限 */
  remoteIp?: string;
  /** 测试可注入 fetch(传给 turnstile) */
  fetchImpl?: typeof fetch;
  /** 邮件中验证链接的 base url(部署时配 https://claudeai.chat) */
  verifyEmailUrlBase?: string;
  /** 测试可注入 now(秒) */
  now?: () => number;
  /**
   * 邮箱域名黑名单(全小写、精确域名 + 边界 suffix 匹配)。
   * 由 handler 从 `system_settings.register_email_domain_blocklist` 读出注入。
   * 缺省(undefined / []) → 不做黑名单判定,放行所有合法域名。
   */
  emailDomainBlocklist?: readonly string[];
  /** 企业邀请码注册标识:已校验邀请码时免除纯 IP 封顶限制。 */
  enterpriseInvite?: boolean;
}

export interface RegisterResult {
  user_id: string;
  verify_email_sent: boolean;
}

/** 生成验证 token raw(返回 base64url) + 入库哈希(hex sha256)。密码重置仍走此函数。 */
export function newVerifyToken(): { raw: string; hash: string } {
  const buf = randomBytes(32);
  return {
    raw: buf.toString("base64url"),
    hash: createHash("sha256").update(buf).digest("hex"),
  };
}

/**
 * 生成 6 位纯数字邮箱验证码 + sha256(code) 入库哈希。
 *
 * 设计:
 *   - 纯数字:用户 IM/手机复制粘贴友好,不区分大小写/0O/Il 歧义
 *   - 6 位:足够对抗短窗口暴力(30min TTL + handler 层 10/min/IP 限流
 *     + resend 会作废历史码,任意时刻只有最新一张 active code)
 *   - `randomInt(0, 1_000_000)` 取值域均匀;左 padStart '0' 到 6 位
 *   - 哈希只是 `sha256(code)` 不加盐 —— 查询时用 `email + hash(code)` 两段一起
 *     scope,即使两个用户撞同一验证码也不会串(见 verify.ts verifyEmail)
 *
 * 不复用 newVerifyToken() —— 后者生成的是 base64url 的 32 字节串,用户无法口述/
 * 手输,只能靠点击链接;现在邮箱验证走 "code 输入框",必须纯数字。
 */
export function newVerifyCode(): { raw: string; hash: string } {
  const n = randomInt(0, 1_000_000);
  const raw = String(n).padStart(6, "0");
  return {
    raw,
    hash: createHash("sha256").update(raw).digest("hex"),
  };
}

/**
 * 检查 email 域名是否命中黑名单(精确根域 + 边界 suffix 匹配)。
 *
 * 匹配语义:
 *   - `domain === rule`            ✅ 命中(精确)
 *   - `domain.endsWith("." + rule)` ✅ 命中(子域,如 `mx.tempmail.org` 命中 `tempmail.org`)
 *   - `notfoo.com` vs rule `foo.com` ❌ 不命中(边界保护)
 *
 * 设计取舍:
 *   - 对一次性邮箱供应商,父域所有者通常也控制全部子域,边界 suffix 匹配避免
 *     攻击者用子域绕过(rule `tempmail.dev` 自动覆盖 `*.tempmail.dev`)。
 *   - 纯函数,LDC 合成域不在此豁免 — SSO 路径(socialLogin.ts)本就不调用本函数,
 *     不需要把 SSO 政策耦合进通用域名规则。
 *   - 调用方负责保证 `blocklist` 元素已 trim + lowercase(system_settings 的
 *     zod schema 强制 + admin UI 保存路径已 normalize)。本函数对 email 再走
 *     一次 lowercase 防御,允许 email 来自 DB 列(虽然 DB 写入时 lowercase,
 *     这里不依赖该约束)。
 */
export function isEmailDomainBlocked(
  email: string,
  blocklist: readonly string[],
): boolean {
  const at = email.lastIndexOf("@");
  if (at < 0) return false; // 不应发生(emailSchema 已校验);防御性
  const domain = email.slice(at + 1).toLowerCase();
  // 平台服务主体专用命名空间：永远保留，不能依赖可变的运营黑名单配置。
  if (domain === "system.openclaude" || domain.endsWith(".system.openclaude")) return true;
  for (const rule of blocklist) {
    if (domain === rule || domain.endsWith(`.${rule}`)) return true;
  }
  return false;
}

/** Internal normal-registration core; register() owns validation, transaction and mail policy. */
async function insertUnverifiedAccount(client: PoolClient, input: {
  remoteIp?: string;
  enterpriseInvite?: boolean;
  email: string;
  passwordHash: string;
  verificationHash: string;
  expiresAtIso: string;
  display_name?: string;
  terms_version?: string;
}): Promise<string> {
  if (
    !(await claimRegistrationIpSlot(client, input.remoteIp, {
      enterpriseInvite: input.enterpriseInvite,
    }))
  ) {
    throw new RegisterError("IP_REGISTRATION_LIMIT", "该网络注册的账号数已达上限");
  }
  // INSERT user;email UNIQUE 约束撞了会抛 23505。
  // credits 不带,默认 0。注册赠金已于 2026-07-07 下线;免费额度由 login/SSO/
  // GET /api/me 调用 ensureFreeSubscription 发放期内桶 300,verifyEmail 不再发积分。
  // v3 退役:新号直接 v5 原生(v5_migrated_at=NOW()+status=migrated,满足 0099
  // consistency CHECK)。新号无 v3 数据,迁移是 no-op,故在建号时就置权威源,
  // routeChannelForUser 恒返回 v5、v3MayServe 恒 false → 永不 provisioning v3 容器。
  // 协议同意留证(0125):terms_version 有值 = 注册页勾选过,accepted_at 同刻落
  // NOW();无值两列 NULL(旧 bundle / 直连 API),语义见迁移头注释。
  const ins = await client.query<{ id: string }>(
    `INSERT INTO users(email, password_hash, display_name, v5_migrated_at, v5_migration_status,
                       terms_version, terms_accepted_at, registration_ip)
     VALUES ($1, $2, $3, NOW(), 'migrated',
             $4, CASE WHEN $4::text IS NULL THEN NULL ELSE NOW() END, $5::inet)
     RETURNING id::text AS id`,
    [
      input.email,
      input.passwordHash,
      input.display_name ?? null,
      input.terms_version ?? null,
      validClientIp(input.remoteIp),
    ],
  );
  const uid = ins.rows[0].id;
  await client.query(
    `INSERT INTO email_verifications(user_id, token_hash, purpose, expires_at)
     VALUES ($1, $2, 'verify_email', $3)`,
    [uid, input.verificationHash, input.expiresAtIso],
  );
  return uid;

}

export async function register(
  raw: unknown,
  deps: RegisterDeps,
): Promise<RegisterResult> {
  // 1) 入参校验
  const parsed = registerInputSchema.safeParse(raw);
  if (!parsed.success) {
    throw new RegisterError(
      "VALIDATION",
      "invalid register input",
      parsed.error.issues.map((i) => ({
        path: i.path.join("."),
        message: i.message,
      })),
    );
  }
  const input = parsed.data;

  // 2) Turnstile
  // 旁路判定收口到 resolveTurnstileBypass(单一权威),register 只消费结果。
  const turnstileBypass = resolveTurnstileBypass({
    enforce: deps.turnstileEnforce,
    globalBypass: deps.turnstileBypass,
    bypassAccounts: deps.turnstileBypassAccounts,
    accountEmail: input.email,
    route: "POST /api/auth/register",
  });
  let turnstileOk = false;
  try {
    turnstileOk = await verifyTurnstile(input.turnstile_token, deps.turnstileSecret, {
      remoteIp: deps.remoteIp,
      bypass: turnstileBypass,
      fetchImpl: deps.fetchImpl,
    });
  } catch (err) {
    if (err instanceof TurnstileError) {
      throw new RegisterError("TURNSTILE_FAILED", "turnstile verification failed");
    }
    throw err;
  }
  if (!turnstileOk) {
    throw new RegisterError("TURNSTILE_FAILED", "turnstile verification rejected");
  }

  // 2.5) 邮箱域名黑名单(反薅羊毛 — 2026-05-22)
  //
  // 触发位置说明:
  //   - 必须在 turnstile **之后**:防止无 turnstile 的攻击者免费枚举规则
  //   - 必须在 argon2 hashPassword **之前**:argon2 是几十 ms 量级的 CPU 重活,
  //     命中黑名单直接拒绝,不浪费算力
  //   - 不在函数最前(zod 之后)做:Turnstile 必须先消耗,与现有 register 安全
  //     惯例对齐;同时避免给"通过 schema 但没有 turnstile token"的探测留信号
  //
  // verify 路径(verify.ts)在赠金发放前会再走一次同一函数,处理上线**前**
  // 已注册未验证的 disposable 邮箱存量。见 verify.ts:verifyEmail。
  if (isEmailDomainBlocked(input.email, deps.emailDomainBlocklist ?? [])) {
    throw new RegisterError(
      "EMAIL_DOMAIN_BLOCKED",
      "该邮箱域名暂不支持注册",
    );
  }

  // 3) DB 事务:user + 6 位验证码一起落。verify_email purpose 从 2026-04-23 起
  // 从 base64url token 改为 6 位数字 code(用户 IM/手机复制粘贴友好),
  // token_hash 列同存 sha256(code) hex,schema 无需改动。
  const passwordHash = await hashPassword(input.password);
  const verify = newVerifyCode();
  const nowSec = deps.now ? deps.now() : Math.floor(Date.now() / 1000);
  const expiresAtIso = new Date((nowSec + VERIFY_EMAIL_TTL_SECONDS) * 1000).toISOString();

  let userId: string;
  try {
    userId = await tx<string>(async (client) => {
      return insertUnverifiedAccount(client, {
        ...input,
        passwordHash,
        verificationHash: verify.hash,
        expiresAtIso,
        remoteIp: deps.remoteIp,
        enterpriseInvite: deps.enterpriseInvite,
      });
    });
  } catch (err) {
    // pg 唯一约束冲突
    const code = (err as { code?: string }).code;
    if (code === "23505") {
      throw new RegisterError("CONFLICT", "email already registered");
    }
    throw err;
  }

  // 4) 发验证码邮件(失败不回滚 user 创建 —— 用户可走 /resend-verification)
  //
  // 2026-04-23 改造:从"点击链接"改为"6 位验证码"。邮件正文必须:
  //   1) 显眼位置写验证码(用户手机切屏时一眼能抄)
  //   2) **主动提示垃圾邮件箱** —— 商用版落地 SPF/DKIM 还不完美,Gmail/
  //      163/QQ 把注册确认邮件扔垃圾箱概率较高;主动提示能省掉大量
  //      "没收到邮件"工单。boss 2026-04-23 明确要求加此提示。
  //   3) 告知 30min 过期 + 如何重发
  // 2026-10-09 OCV5-363:正文移到 verifyEmailTemplate.ts,另带 HTML 卡片版。
  let sent = true;
  try {
    await deps.mailer.send({
      to: input.email,
      ...renderVerifyEmail({
        kind: "register",
        code: verify.raw,
        ttlMinutes: VERIFY_EMAIL_TTL_SECONDS / 60,
      }),
    });
  } catch {
    sent = false;
    // 不 rethrow:user 已建,后续可 resend;返回 verify_email_sent=false 让前端提示
  }

  return { user_id: userId, verify_email_sent: sent };
}
