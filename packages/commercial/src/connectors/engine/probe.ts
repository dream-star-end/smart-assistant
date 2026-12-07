/**
 * 连接器平台 · 声明式连接真实健康探测（probe）。
 *
 * 与 bind 阶段共用同一套安全底座：
 *   - 凭据全程只在 Master 解密，永不进容器/浏览器；
 *   - 严格通过已验签 contract 的 `identity.probeActionId`（read-only）经 `engineHttpRequest`
 *     出站（pinnedHttpsFetch SSRF 防护 + origin 受众校验）；
 *   - 支持 oauth2-auth-code 在探测时尝试用 refresh_token 自动续期恢复；
 *   - 探测结果落回 `connections` 表的 `status` / `last_error_code` / `last_verified_at`，
 *     供管理中心和 `oc-connect list` 展示真实健康态。
 */

import type { Pool } from 'pg'
import { getPool } from '../../db/index.js'
import { ConnectorError } from '../errors.js'
import type { ExecActionT } from '../spec/types.js'
import {
  type ConnectorTokenStatus,
  type DeclarativeConnectionRow,
  computeTokenStatus,
  decryptBagFromRow,
  getDeclarativeConnectionAnyStatus,
  markDeclarativeConnectionHealth,
  readTokenExpiresAt,
} from './binding.js'
import { type EngineHttpDeps, engineHttpRequest } from './driver.js'
import { loadContractForConnection, soleApiOrigin } from './execute.js'
import { resolveResultPointer } from './pointer.js'
import { resolveApiCredentials } from './tokenEngine.js'

export interface DeclarativeConnectionHealthView {
  id: string
  slug: string
  displayName: string
  connectorVersionId: string | null
  accountHint?: string
  status: 'active' | 'error'
  lastErrorCode: string | null
  lastVerifiedAt: string | null
  tokenExpiresAt: string | null
  tokenStatus: ConnectorTokenStatus
  createdAt: string
}

export interface ProbeDeclarativeConnectionResult {
  ok: boolean
  latencyMs: number
  connection: DeclarativeConnectionHealthView
}

export interface ProbeDeclarativeConnectionInput {
  connectionId: string
  userId: number
  deps?: EngineHttpDeps
}

function projectRowHealth(
  row: DeclarativeConnectionRow,
  overrides: {
    status: 'active' | 'error'
    lastErrorCode: string | null
    lastVerifiedAt: Date | null
  },
): DeclarativeConnectionHealthView {
  const meta = row.meta ?? {}
  const tokenExpiresAt = readTokenExpiresAt(meta)
  return {
    id: row.id,
    slug: row.provider,
    displayName: row.display_name,
    connectorVersionId: row.connector_version_id,
    ...(typeof meta.account_hint === 'string' ? { accountHint: meta.account_hint } : {}),
    status: overrides.status,
    lastErrorCode: overrides.lastErrorCode,
    lastVerifiedAt: overrides.lastVerifiedAt ? overrides.lastVerifiedAt.toISOString() : null,
    tokenExpiresAt: tokenExpiresAt ? tokenExpiresAt.toISOString() : null,
    tokenStatus: computeTokenStatus(tokenExpiresAt),
    createdAt: row.created_at.toISOString(),
  }
}

export async function probeDeclarativeConnection(
  input: ProbeDeclarativeConnectionInput,
  pool: Pool = getPool(),
): Promise<ProbeDeclarativeConnectionResult> {
  const startedAt = Date.now()
  const row = await getDeclarativeConnectionAnyStatus(input.connectionId, input.userId, pool)
  if (row === null) {
    throw new ConnectorError('CONNECTION_NOT_FOUND', 'connection not found')
  }

  try {
    const { contract } = await loadContractForConnection(row, pool)

    if (contract.authMode !== 'none') {
      const bag = decryptBagFromRow(row, contract)
      const resolvedCreds = await resolveApiCredentials({
        contract,
        bag,
        deps: input.deps,
        connection: { row, pool, allowErrorStatus: true },
      })

      if (contract.identity) {
        const probeAction: ExecActionT | undefined = contract.actions.find(
          (a) => a.id === contract.identity?.probeActionId,
        )
        if (!probeAction) {
          throw new ConnectorError('INTERNAL', 'identity probe action missing from contract')
        }
        const targetOrigin = soleApiOrigin(contract)
        const probeResult = await engineHttpRequest({
          contract,
          action: probeAction,
          credentialAudience: 'api',
          targetOrigin,
          resolvedCreds,
          params: {},
          deps: input.deps,
        })
        for (const pointer of contract.identity.failurePointers ?? []) {
          const flagged = resolveResultPointer(probeResult, pointer)
          if (flagged !== undefined && flagged !== null && flagged !== false) {
            throw new ConnectorError('UPSTREAM_AUTH_FAILED', 'identity probe reported a failure')
          }
        }
      }
    }

    await markDeclarativeConnectionHealth(
      row.id,
      input.userId,
      { status: 'active', lastErrorCode: null, verified: true },
      pool,
    )
    // Reload row to pick up refreshed meta.token_expires_at / last_verified_at written by DB.
    const fresh = (await getDeclarativeConnectionAnyStatus(row.id, input.userId, pool)) ?? row
    const verifiedAt = fresh.last_verified_at ?? new Date()
    return {
      ok: true,
      latencyMs: Math.max(0, Date.now() - startedAt),
      connection: projectRowHealth(fresh, {
        status: 'active',
        lastErrorCode: null,
        lastVerifiedAt: verifiedAt,
      }),
    }
  } catch (err) {
    const code = err instanceof ConnectorError ? err.code : 'UPSTREAM_ERROR'
    await markDeclarativeConnectionHealth(
      row.id,
      input.userId,
      { status: 'error', lastErrorCode: code, verified: false },
      pool,
    ).catch(() => {})
    return {
      ok: false,
      latencyMs: Math.max(0, Date.now() - startedAt),
      connection: projectRowHealth(row, {
        status: 'error',
        lastErrorCode: code,
        lastVerifiedAt: row.last_verified_at,
      }),
    }
  }
}
