/**
 * 连接器 Contract 内核 · 审核状态机 + 载入即验签 fail-closed(RFC §1.1/§6.1/§10.2)。
 *
 * 状态落在 marketplace_skill_versions 独立列(0135):security_review_state /
 * functional_verify_state / exec_revoked_at,不复用单一 status(避免各 handler 各自解释)。
 *
 * 合法迁移:
 *   draft
 *    →(securityApprove:**同事务**编译+签名+写 exec_contract/hash/sig) security_approved
 *        →(markFunctionalVerified) verified(人工隔离账号实测)
 *        →(markDeclarativeVerified) declarative_verified(AI 声明式验证；bind 时跑真实 identity probe)
 *   exec_revoked_at 置位 = per-version kill(bind/execute 每次复核)。
 *
 * loadVerifiedContract = **载入即验**:状态 + 未 revoke + hash 自洽 + 验签 + policy≥当前,
 * 任一不满足 **抛 fail-closed 错误**,绝不返回可执行 contract。
 */

import { pluginSigningInputs } from '../configRegistry/pluginReviewSettings.js'
import { isAcceptedFunctionalVerificationState, ConnectorSpecError } from './contracts/verification.js'
import { isMarketplacePluginType } from '@openclaude/protocol'
import { Value } from '@sinclair/typebox/value'
import type { Pool } from 'pg'
import { type QueryRunner, tx } from '../db/queries.js'
import { isDefaultConnectorArtifact } from './contracts/defaults/index.js'
import { contractNeedsOfficialArtifact, isOfficialConnectorArtifact } from './contracts/official/index.js'
import { canonicalSha256Hex } from './contracts/artifactDigest.js'
import { COMPILER_VERSION, compileSpec } from './contracts/connectorCompiler.js'
import {
  signLegacyConnectorContract,
  verifyLegacyConnectorContract,
  verifyPluginContractV2,
} from './contracts/signatures.js'
import { ExecContract, type ExecContractT } from './contracts/connectorSchema.js'

/**
 * 当前安全策略版本。升级 → 低于新版的旧 contract 载入时 POLICY_STALE(须重审,
 * 不自动继续信任,§1.1)。
 */
export const CURRENT_SECURITY_POLICY_VERSION = 1

export { isAcceptedFunctionalVerificationState }

export interface SecurityApproveInput {
  versionId: number
  reviewerUserId: number
  securityDecision: unknown
  /**
   * reviewer 实际看到并据以决策的 spec canonical hash。事务内 CAS 比对(封 TOCTOU,
   * P0-3):当前 raw_artifact 的编译 spec_hash 必须与之相等,否则拒。
   */
  expectedSpecHash: string
  pool: Pool
  env?: NodeJS.ProcessEnv
}

export interface ApprovedContract {
  execContract: ExecContractT
  specHash: string
  execContractHash: string
  policyVersion: number
  compilerVersion: number
}

/**
 * 安全审:**单事务**内
 *   ① join listing 读真实 kind,要求 == 'connector'(P0-2)
 *   ② version 存在且 draft
 *   ③ reviewer 是 admin+active(P0-3③)且 ≠ author
 *   ④ compile;spec_hash 与 version.artifact_hash 一致(封 raw 篡改)+ 与 expectedSpecHash
 *      一致(封 TOCTOU)+ spec.id == listing.slug
 *   ⑤ 用 **DB 读到的 kind** 签名(P0-2)
 *   ⑥ CAS 写 contract/hash/sig/state(WHERE 复核 draft + artifact_hash)
 * 任一失败整事务回滚。policyVersion **恒为** CURRENT_SECURITY_POLICY_VERSION(不接受 override,P0-1)。
 */
export async function securityApproveWithRunner(
  input: Omit<SecurityApproveInput, 'pool'>,
  client: QueryRunner,
): Promise<ApprovedContract> {
  const policyVersion = CURRENT_SECURITY_POLICY_VERSION
  const env = input.env ?? pluginSigningInputs()
  const r = await client.query<{
    slug: string
    submitted_by: string
    security_review_state: string
    raw_artifact: string
    artifact_hash: string
    kind: string
    plugin_type: string | null
  }>(
    `SELECT v.slug, v.submitted_by, v.security_review_state, v.raw_artifact, v.artifact_hash,
              l.kind, l.plugin_type
         FROM marketplace_skill_versions v
         JOIN marketplace_skill_listings l ON l.slug = v.slug
        WHERE v.id = $1
          FOR UPDATE OF v`,
    [input.versionId],
  )
  const row = r.rows[0]
  if (!row) throw new ConnectorSpecError('VERSION_NOT_FOUND', `version ${input.versionId}`)
  // P0-2:kind 是 DB 事实,skill/agent version 调本函数必败。
  if (row.kind !== 'connector')
    throw new ConnectorSpecError('WRONG_ARTIFACT_KIND', `kind=${row.kind} is not connector`)
  if (row.plugin_type !== 'declarative-http')
    throw new ConnectorSpecError(
      'WRONG_ARTIFACT_KIND',
      `pluginType=${String(row.plugin_type)} is not declarative-http`,
    )
  if (row.security_review_state !== 'draft')
    throw new ConnectorSpecError('NOT_DRAFT', `state=${row.security_review_state}`)

  // P0-3③:reviewer 必须是 active admin(事务内,防越权签发)。
  const rev = await client.query<{ role: string; status: string }>(
    'SELECT role, status FROM users WHERE id = $1',
    [input.reviewerUserId],
  )
  const revRow = rev.rows[0]
  if (!revRow || revRow.role !== 'admin' || revRow.status !== 'active')
    throw new ConnectorSpecError('REVIEWER_NOT_ADMIN', 'reviewer must be an active admin')
  if (Number(row.submitted_by) === input.reviewerUserId)
    throw new ConnectorSpecError('REVIEWER_IS_AUTHOR', 'reviewer must differ from author')

  const compiled = compileReviewedArtifact(row, input)

  const sig = signLegacyConnectorContract(
    {
      listingSlug: row.slug,
      versionId: input.versionId,
      kind: row.kind, // P0-2:签 DB 读到的真实 kind
      specHash: compiled.specHash,
      execContractHash: compiled.execContractHash,
      compilerVersion: COMPILER_VERSION,
      policyVersion,
    },
    { env },
  )

  const upd = await client.query(
    `UPDATE marketplace_skill_versions
          SET exec_contract = $2,
              exec_contract_hash = $3,
              compiler_version = $4,
              security_policy_version = $5,
              signature = $6,
              key_id = $7,
              signature_scheme = 'connector-v1',
              security_reviewed_by = $8,
              security_reviewed_at = now(),
              security_review_state = 'security_approved'
        WHERE id = $1 AND security_review_state = 'draft' AND artifact_hash = $9`,
    [
      input.versionId,
      JSON.stringify(compiled.execContract),
      Buffer.from(compiled.execContractHash, 'hex'),
      COMPILER_VERSION,
      policyVersion,
      Buffer.from(sig.signature, 'hex'),
      sig.keyId,
      input.reviewerUserId,
      row.artifact_hash,
    ],
  )
  // CAS:并发把它推离 draft / 改 artifact_hash → rowCount 0 → 回滚 fail-closed。
  if (upd.rowCount !== 1)
    throw new ConnectorSpecError('CAS_CONFLICT', 'version left draft concurrently')

  return {
    execContract: compiled.execContract,
    specHash: compiled.specHash,
    execContractHash: compiled.execContractHash,
    policyVersion,
    compilerVersion: COMPILER_VERSION,
  }
}

function compileReviewedArtifact(
  row: { slug: string; raw_artifact: string; artifact_hash: string },
  input: Omit<SecurityApproveInput, 'pool'>,
) {
  let rawSpec: unknown
  try {
    rawSpec = JSON.parse(row.raw_artifact)
  } catch {
    throw new ConnectorSpecError('SPEC_SCHEMA_INVALID', 'raw_artifact is not valid JSON')
  }

  // 同事务:编译 + 签名(§6.1 信任产物与状态迁移同事务)。
  const compiled = compileSpec(rawSpec, input.securityDecision)

  // P0-3①:artifact_hash 绑定 —— 编译 spec_hash 必须 == version.artifact_hash(封发布后改 raw)。
  if (compiled.specHash !== row.artifact_hash)
    throw new ConnectorSpecError(
      'ARTIFACT_HASH_MISMATCH',
      'compiled spec_hash != version.artifact_hash',
    )
  // P0-3②:TOCTOU —— 必须 == reviewer 看到的 expectedSpecHash。
  if (compiled.specHash !== input.expectedSpecHash)
    throw new ConnectorSpecError('SPEC_HASH_MISMATCH', 'spec changed since review (TOCTOU)')
  // spec.id 必须 == listing.slug(防挂靠他人 slug)。
  if ((rawSpec as { id?: unknown }).id !== row.slug)
    throw new ConnectorSpecError('SPEC_ID_MISMATCH', 'spec.id != listing slug')
  // authMode none / builtin 只对平台官方工件的精确 hash 开放(OCV5-402):签名前收口。
  if (
    contractNeedsOfficialArtifact(compiled.execContract) &&
    !isOfficialConnectorArtifact(row.slug, row.artifact_hash)
  )
    throw new ConnectorSpecError(
      'BUILTIN_PLATFORM_ONLY',
      'authMode none and builtins are reserved for an exact official connector artifact',
    )
  return compiled
}

export async function securityApprove(input: SecurityApproveInput): Promise<ApprovedContract> {
  return tx(
    (client) =>
      securityApproveWithRunner(
        {
          versionId: input.versionId,
          reviewerUserId: input.reviewerUserId,
          securityDecision: input.securityDecision,
          expectedSpecHash: input.expectedSpecHash,
          ...(input.env ? { env: input.env } : {}),
        },
        client,
      ),
    input.pool,
  )
}

/** security_approved → functional_verified；只允许 active admin，并留 verifier/time 审计。 */
export async function markFunctionalVerifiedWithRunner(
  versionId: number,
  verifierUserId: number,
  client: QueryRunner,
): Promise<void> {
  const verifier = await client.query<{ role: string; status: string }>(
    'SELECT role, status FROM users WHERE id = $1',
    [verifierUserId],
  )
  if (verifier.rows[0]?.role !== 'admin' || verifier.rows[0]?.status !== 'active') {
    throw new ConnectorSpecError('REVIEWER_NOT_ADMIN', 'verifier must be an active admin')
  }
  const r = await client.query(
    `UPDATE marketplace_skill_versions
          SET functional_verify_state = 'verified',
              functional_verified_by = $2,
              functional_verified_at = now()
        WHERE id = $1
          AND security_review_state = 'security_approved'
          AND functional_verify_state = 'unverified'
          AND exec_revoked_at IS NULL`,
    [versionId, verifierUserId],
  )
  if (r.rowCount !== 1)
    throw new ConnectorSpecError('INVALID_STATE', 'cannot mark functional-verified')
}

/**
 * AI 声明式验证：不冒充隔离账号实测。后续 bind 仍必须成功执行已签 identity probe，
 * 在此之前不会产生可执行连接。
 */
export async function markDeclarativeVerifiedWithRunner(
  versionId: number,
  verifierUserId: number,
  client: QueryRunner,
): Promise<void> {
  const verifier = await client.query<{ role: string; status: string }>(
    'SELECT role, status FROM users WHERE id = $1',
    [verifierUserId],
  )
  if (verifier.rows[0]?.role !== 'admin' || verifier.rows[0]?.status !== 'active') {
    throw new ConnectorSpecError('REVIEWER_NOT_ADMIN', 'verifier must be an active admin')
  }
  const r = await client.query(
    `UPDATE marketplace_skill_versions
          SET functional_verify_state = 'declarative_verified',
              functional_verified_by = $2,
              functional_verified_at = now()
        WHERE id = $1
          AND security_review_state = 'security_approved'
          AND functional_verify_state = 'unverified'
          AND exec_revoked_at IS NULL`,
    [versionId, verifierUserId],
  )
  if (r.rowCount !== 1)
    throw new ConnectorSpecError('INVALID_STATE', 'cannot mark declarative-verified')
}

/** security_approved → functional_verified；只允许 active admin，并留 verifier/time 审计。 */
export async function markFunctionalVerified(
  versionId: number,
  verifierUserId: number,
  pool: Pool,
): Promise<void> {
  await tx((client) => markFunctionalVerifiedWithRunner(versionId, verifierUserId, client), pool)
}

/** per-version kill switch(§1.1):置 exec_revoked_at。幂等(已 revoke 视作成功)。 */
export async function revokeExecVersion(versionId: number, pool: Pool): Promise<void> {
  const r = await pool.query(
    `UPDATE marketplace_skill_versions
        SET exec_revoked_at = now()
      WHERE id = $1 AND exec_revoked_at IS NULL`,
    [versionId],
  )
  if (r.rowCount === 0) {
    const exists = await pool.query('SELECT 1 FROM marketplace_skill_versions WHERE id = $1', [
      versionId,
    ])
    if (exists.rowCount === 0)
      throw new ConnectorSpecError('VERSION_NOT_FOUND', `version ${versionId}`)
    // 已 revoke → 幂等成功
  }
}

export interface LoadContractOptions {
  /**
   * 复核策略下限。**只能抬高、不能降低**(P0-1):实际下限 =
   * max(CURRENT_SECURITY_POLICY_VERSION, minPolicyVersion ?? 0)。传 0 无法绕过 stale 闸;
   * 传 >CURRENT 可模拟"策略升级后旧 contract 须重审"。
   */
  minPolicyVersion?: number
  env?: NodeJS.ProcessEnv
}

/**
 * 载入即验:kind=='connector'(join listing,P0-2) + security_review_state='security_approved'
 * + 未 revoke + contract/sig 齐全 + hash 自洽 + 验签通过(kind 用 DB 事实)+
 * security_policy_version ≥ 策略下限 → 返回 ExecContract;任一不满足 → 抛 fail-closed 错误。
 */
/** 载入验签后的 contract + 绑定所需的 DB 事实(slug/versionId/hash)——bind/execute 的 pin 用。 */
export interface VerifiedContract {
  contract: ExecContractT
  /** listing slug(= connections.provider 声明式取值,DB 权威)。 */
  slug: string
  versionId: number
  /** exec_contract_hash 的 hex(= canonicalSha256Hex(contract),已与存列比对自洽)。 */
  execContractHash: string
  authContractVersion: number
  pluginType: 'declarative-http'
  /**
   * 作者写的动作说明(键=action id),取自已过 artifact_hash 校验的原始工件,只含 contract 里有的
   * action。给 Agent 按需查看(oc-connect describe);不参与执行。
   */
  actionDescriptions?: Readonly<Record<string, string>>
}

/** 从已校验 hash 的原始 ConnectorSpec 工件里取 contract 动作的说明;形状不对的条目跳过。 */
function actionDescriptionsOf(
  rawArtifact: unknown,
  contract: ExecContractT,
): Record<string, string> {
  const ids = new Set(contract.actions.map((action) => action.id))
  const out: Record<string, string> = Object.create(null)
  const actions = (rawArtifact as { actions?: unknown } | null)?.actions
  if (!Array.isArray(actions)) return out
  for (const action of actions) {
    const id = (action as { id?: unknown } | null)?.id
    const description = (action as { description?: unknown } | null)?.description
    if (typeof id === 'string' && ids.has(id) && typeof description === 'string')
      out[id] = description
  }
  return out
}

interface StoredContractRow {
  id: string
  slug: string
  kind: string
  plugin_type: string | null
  artifact_hash: string
  raw_artifact: string
  security_review_state: string
  functional_verify_state: string
  exec_revoked_at: Date | null
  exec_contract: unknown
  exec_contract_hash: Buffer | null
  compiler_version: number | null
  security_policy_version: number | null
  signature: Buffer | null
  key_id: string | null
  signature_scheme: string | null
}

async function readStoredContractRows(
  versionIds: readonly number[],
  runner: QueryRunner,
): Promise<StoredContractRow[]> {
  if (versionIds.length === 0) return []
  const r = await runner.query<StoredContractRow>(
    `SELECT v.id::text, v.slug, l.kind, l.plugin_type, v.artifact_hash, v.raw_artifact,
            v.security_review_state, v.functional_verify_state,
            v.exec_revoked_at, v.exec_contract,
            v.exec_contract_hash, v.compiler_version, v.security_policy_version, v.signature,
            v.key_id, v.signature_scheme
       FROM marketplace_skill_versions v
       JOIN marketplace_skill_listings l ON l.slug = v.slug
      WHERE v.id = ANY($1::bigint[])`,
    [versionIds],
  )
  return r.rows
}

function assertSignedColumns(row: StoredContractRow): asserts row is StoredContractRow & {
  exec_contract: NonNullable<unknown>
  exec_contract_hash: Buffer
  compiler_version: number
  security_policy_version: number
  signature: Buffer
  key_id: string
  signature_scheme: string
} {
  if (
    row.exec_contract == null ||
    row.exec_contract_hash == null ||
    row.signature == null ||
    row.key_id == null ||
    row.signature_scheme == null ||
    row.compiler_version == null ||
    row.security_policy_version == null
  )
    throw new ConnectorSpecError('CONTRACT_MISSING', 'signed contract columns incomplete')
}

function checkedStoredArtifact(row: StoredContractRow) {
  const execContract = row.exec_contract
  if (!Value.Check(ExecContract, execContract))
    throw new ConnectorSpecError('EXEC_CONTRACT_INVALID', 'stored exec_contract invalid')

  let rawArtifact: unknown
  try {
    rawArtifact = JSON.parse(row.raw_artifact)
  } catch {
    throw new ConnectorSpecError('ARTIFACT_HASH_MISMATCH', 'stored raw artifact is invalid JSON')
  }
  if (canonicalSha256Hex(rawArtifact) !== row.artifact_hash)
    throw new ConnectorSpecError('ARTIFACT_HASH_MISMATCH', 'raw artifact hash mismatch')
  if ((execContract as ExecContractT).spec_hash !== row.artifact_hash)
    throw new ConnectorSpecError('SPEC_HASH_MISMATCH', 'contract is not bound to artifact hash')

  if (
    (execContract as ExecContractT).authMode === 'oauth2-auth-code' &&
    (execContract as ExecContractT).oauth2?.clientProvisioning === 'platform' &&
    !isDefaultConnectorArtifact(row.slug, row.artifact_hash)
  ) {
    throw new ConnectorSpecError(
      'PLATFORM_OAUTH_FORBIDDEN',
      'platform-managed OAuth is reserved for an exact built-in connector artifact',
    )
  }
  // 载入期再收口一次(OCV5-402):库里即便有人绕过审核写进了用 none / builtin 的契约,也执行不了。
  if (
    contractNeedsOfficialArtifact(execContract as ExecContractT) &&
    !isOfficialConnectorArtifact(row.slug, row.artifact_hash)
  )
    throw new ConnectorSpecError(
      'BUILTIN_PLATFORM_ONLY',
      'authMode none and builtins are reserved for an exact official connector artifact',
    )
  return { execContract: execContract as ExecContractT, rawArtifact }
}

function verifyStoredContractRow(
  row: StoredContractRow,
  policyFloor: number,
  env: NodeJS.ProcessEnv,
): VerifiedContract {
  const versionId = Number(row.id)
  if (row.kind !== 'connector')
    throw new ConnectorSpecError('WRONG_ARTIFACT_KIND', `kind=${row.kind} is not connector`)
  if (!isMarketplacePluginType(row.plugin_type))
    throw new ConnectorSpecError('WRONG_ARTIFACT_KIND', 'connector plugin_type is invalid')
  if (row.plugin_type !== 'declarative-http')
    throw new ConnectorSpecError(
      'WRONG_ARTIFACT_KIND',
      `pluginType=${row.plugin_type} is not executable by the declarative loader`,
    )
  if (row.security_review_state !== 'security_approved')
    throw new ConnectorSpecError('NOT_SECURITY_APPROVED', `state=${row.security_review_state}`)
  if (!isAcceptedFunctionalVerificationState(row.functional_verify_state))
    throw new ConnectorSpecError(
      'NOT_FUNCTIONALLY_VERIFIED',
      `state=${row.functional_verify_state}`,
    )
  if (row.exec_revoked_at !== null)
    throw new ConnectorSpecError('EXEC_REVOKED', 'exec version revoked')
  assertSignedColumns(row)
  if (Number(row.security_policy_version) < policyFloor)
    throw new ConnectorSpecError(
      'POLICY_STALE',
      `policy ${row.security_policy_version} < floor ${policyFloor}`,
    )

  const { execContract, rawArtifact } = checkedStoredArtifact(row)

  const recomputedHash = canonicalSha256Hex(execContract)
  const storedHashHex = Buffer.from(row.exec_contract_hash).toString('hex')
  if (recomputedHash !== storedHashHex)
    throw new ConnectorSpecError('HASH_MISMATCH', 'exec_contract_hash mismatch')

  const signMeta = {
    listingSlug: row.slug,
    versionId,
    kind: row.kind,
    specHash: execContract.spec_hash,
    execContractHash: recomputedHash,
    compilerVersion: Number(row.compiler_version),
    policyVersion: Number(row.security_policy_version),
  }
  const signature = Buffer.from(row.signature).toString('hex')
  const ok =
    row.signature_scheme === 'connector-v1'
      ? verifyLegacyConnectorContract(signMeta, signature, row.key_id, env)
      : row.signature_scheme === 'plugin-v2'
        ? verifyPluginContractV2(
            { ...signMeta, pluginType: row.plugin_type },
            signature,
            row.key_id,
            env,
          )
        : false
  if (!ok)
    throw new ConnectorSpecError('SIGNATURE_INVALID', 'contract signature verification failed')

  return {
    contract: execContract,
    slug: row.slug,
    versionId,
    execContractHash: recomputedHash,
    authContractVersion: execContract.auth_contract_version,
    pluginType: row.plugin_type,
    actionDescriptions: actionDescriptionsOf(rawArtifact, execContract),
  }
}

/**
 * 与 loadVerifiedContract 同一套 4 闸(kind=connector / security_approved / 未 revoke /
 * hash 自洽 + 验签 + policy 下限),但**多返回** slug/versionId/hash 供三表 pin。
 * loadVerifiedContract 是它的薄封装(只取 .contract),保证闸门单一权威。
 */
export async function loadVerifiedContractWithMeta(
  versionId: number,
  pool: QueryRunner,
  opts: LoadContractOptions = {},
): Promise<VerifiedContract> {
  // P0-1:下限只能抬高,传入值绝不能把它压到 CURRENT 以下。
  const policyFloor = Math.max(CURRENT_SECURITY_POLICY_VERSION, opts.minPolicyVersion ?? 0)
  const env = opts.env ?? pluginSigningInputs()
  const row = (await readStoredContractRows([versionId], pool))[0]
  if (!row) throw new ConnectorSpecError('VERSION_NOT_FOUND', `version ${versionId}`)
  return verifyStoredContractRow(row, policyFloor, env)
}

/**
 * 批量目录校验：一次 DB 读取后逐条走与单版本完全相同的 hash/policy/key/signature 闸。
 * 不可信/缺失版本从 Map 省略，基础设施查询错误仍抛出；用于市场搜索避免最多 500 次 N+1。
 */
export async function listVerifiedContractsWithMeta(
  versionIds: readonly number[],
  pool: QueryRunner,
  opts: LoadContractOptions = {},
): Promise<Map<number, VerifiedContract>> {
  const policyFloor = Math.max(CURRENT_SECURITY_POLICY_VERSION, opts.minPolicyVersion ?? 0)
  const env = opts.env ?? pluginSigningInputs()
  const rows = await readStoredContractRows(versionIds, pool)
  const out = new Map<number, VerifiedContract>()
  for (const row of rows) {
    try {
      const verified = verifyStoredContractRow(row, policyFloor, env)
      out.set(verified.versionId, verified)
    } catch (error) {
      if (!(error instanceof ConnectorSpecError)) throw error
    }
  }
  return out
}

/** 薄封装:只取验签后的 contract(不需要 DB 事实的调用方用它)。 */
export async function loadVerifiedContract(
  versionId: number,
  pool: QueryRunner,
  opts: LoadContractOptions = {},
): Promise<ExecContractT> {
  return (await loadVerifiedContractWithMeta(versionId, pool, opts)).contract
}
