/**
 * 同一客户端 IP 24 小时滑动窗口内最多建成 20 个未注销账号(ODF-02 松绑)。
 *
 * - 只统计近 24 小时内创建且未注销(deleted_at IS NULL)的账号，兼容企业/校园 NAT。
 * - 已完成第三方 OAuth 验证的建号(oauthVerified)或企业邀请码注册(enterpriseInvite)
 *   免除纯 IP 封顶死锁。
 * - 0334 之前的老账号 registration_ip 为 NULL，不占名额。
 */

import { parseIpLiteral } from '../transport/ipLiteral.js'
import type { PoolClient } from "pg";

export const MAX_ACCOUNTS_PER_REGISTRATION_IP = 20;
export const REGISTRATION_IP_WINDOW_HOURS = 24;

export interface RegistrationIpSlotOptions {
  /** 已完成第三方 OAuth 验证的建号，免除纯 IP 封顶。 */
  oauthVerified?: boolean;
  /** 企业邀请码注册，免除纯 IP 封顶。 */
  enterpriseInvite?: boolean;
}

/**
 * 在建号事务内、INSERT users 之前调用。返回 false = 拒绝建号:24h 窗口名额用完,或拿不到合法
 * 客户端 IP(clientIpOf 取不到时是 "unknown",不能放行)。
 *
 * advisory lock 持有到事务结束,否则同 IP 并发注册会都读到"还有名额"。
 */
export async function claimRegistrationIpSlot(
  client: PoolClient,
  ip: string | undefined,
  options?: RegistrationIpSlotOptions,
): Promise<boolean> {
  if (options?.oauthVerified || options?.enterpriseInvite) {
    return true;
  }
  if (!ip || !parseIpLiteral(ip)) return false;
  await client.query(
    `SELECT pg_advisory_xact_lock(hashtext('registration_ip:' || $1::inet::text))`,
    [ip],
  );
  const res = await client.query<{ n: number }>(
    `SELECT COUNT(*)::int AS n
       FROM users
      WHERE registration_ip = $1::inet
        AND created_at > NOW() - INTERVAL '24 hours'
        AND deleted_at IS NULL`,
    [ip],
  );
  return res.rows[0].n < MAX_ACCOUNTS_PER_REGISTRATION_IP;
}
