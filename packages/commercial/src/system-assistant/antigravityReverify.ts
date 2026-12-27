/** Personal selfhost owner reverify only (low-risk direct apply). No initial commissioning, overrides, enable switches or credentials. */
import { remoteCanonicalSha256 } from '@openclaude/protocol'
import { z } from 'zod'
import type { RemoteDriverV4CommissioningService } from '../account-pool/remotePool/commissioningService.js'
import type { RemoteDriverVerificationPolicy } from '../account-pool/remotePool/verificationBudget.js'
import { writeAdminAuditBestEffort } from '../admin/audit.js'
import type { QueryRunner } from '../db/queries.js'
import {
  adaptCapabilitySpecToOperation,
  type SystemActor,
  type SystemOperation,
  SystemOperationRejected,
  type WriteCapabilitySpec,
} from './operations.js'

export type ReverifyService = Pick<RemoteDriverV4CommissioningService, 'getPolicy' | 'getJobStatus' | 'startReverify'>

const request = z.object({ profileId: z.string().uuid() }).strict()
const hash = /^[a-f0-9]{64}$/
const frozen = request.extend({ version: z.string().regex(hash) }).strict()
const receiptSchema = z.object({
  completion: z.literal('accepted'),
  effectReference: z.string().min(1).max(512),
  summary: z.string().min(1).max(4000),
}).strict()

type ReverifyInput = z.infer<typeof request>
type ReverifyFrozenArgs = z.infer<typeof frozen>
type Target = {
  node_id: string
  label: string
  generation: string
  account_fingerprint: string
  auth_epoch: string
  fingerprint: string
  policy_sha: string
  offers: string[]
}

// Use the same eligibility predicate at preview, execution and inside the binding write.
const ELIGIBLE_TARGET = `
     SELECT p.node_id, n.label, p.ready_generation::text AS generation,
            p.account_fingerprint, p.auth_epoch::text AS auth_epoch,
            p.execution_manifest->>'latestFingerprint' AS fingerprint,
            p.execution_manifest->>'policySha256' AS policy_sha,
            ARRAY(SELECT o.canonical_model_id FROM remote_model_offers o
                   WHERE o.profile_id = p.id AND o.enabled ORDER BY o.canonical_model_id) AS offers
       FROM remote_agent_profiles p
       JOIN remote_agent_nodes n ON n.id = p.node_id
       JOIN users u ON u.id = $2::bigint AND u.role = 'admin' AND u.status = 'active' AND u.deleted_at IS NULL
      WHERE p.id = $1 AND p.driver_id = 'antigravity' AND p.engine = 'antigravity'
        AND n.status = 'active' AND n.disabled_by IS NULL
        AND p.status = 'active' AND p.disabled_by IS NULL AND p.execution_ready = FALSE
        AND p.active_slots = 0 AND p.hot_slots = 0
        AND NOT EXISTS (SELECT 1 FROM remote_agent_bindings b
                         WHERE b.profile_id = p.id AND b.state <> 'released')
        AND NOT EXISTS (SELECT 1 FROM remote_driver_verification_runs r
                         WHERE r.profile_id = p.id AND r.state IN ('pending', 'running'))`
const LOCKED_TARGET = ELIGIBLE_TARGET + ' FOR SHARE OF p, n, u'

const ADMIN_UID_RE = /^[1-9][0-9]{0,18}$/

async function snapshot(
  runner: QueryRunner, profileId: string, owner: string, policy: RemoteDriverVerificationPolicy,
  locked = false,
) {
  const sql = locked ? LOCKED_TARGET : ELIGIBLE_TARGET
  const row = (await runner.query<Target>(sql, [profileId, owner])).rows[0]
  const { authorizedProfiles, ...limits } = policy
  const binding = authorizedProfiles[profileId]
  const model = limits.allowedCanonicalModels.antigravity
  if (!row || !binding || !model || !row.offers.includes(model) ||
      !hash.test(row.fingerprint) || !hash.test(row.policy_sha) ||
      !row.account_fingerprint || !row.auth_epoch || binding.profileId !== profileId ||
      binding.driverId !== 'antigravity' ||
      !Number.isSafeInteger(binding.authorizedByUid) || binding.authorizedByUid <= 0 ||
      binding.accountFingerprint !== row.account_fingerprint) {
    throw new SystemOperationRejected('CONFLICT')
  }
  const authEpochChanged = binding.authEpoch !== row.auth_epoch
  return { row, model, authEpochChanged, version: remoteCanonicalSha256({ row, limits, binding }) }
}

export function antigravityReverify(
  runner: () => QueryRunner,
  authorizeAdmin: (actor: SystemActor) => Promise<void>,
  service: () => ReverifyService | undefined,
  audit = writeAdminAuditBestEffort,
): SystemOperation {
  const visible = async (actor: SystemActor) =>
    actor.role === 'admin' && ADMIN_UID_RE.test(actor.userId) && actor.agentId === 'main' && !!service()
  const authorize = async (actor: SystemActor) => {
    if (!await visible(actor)) throw new SystemOperationRejected('FORBIDDEN')
    await authorizeAdmin(actor)
  }
  const current = async (profileId: string, owner: string) => {
    const api = service()
    if (!api) throw new SystemOperationRejected('UNAVAILABLE')
    if (api.getJobStatus(profileId)?.status === 'running') throw new SystemOperationRejected('CONFLICT')
    const policy = await api.getPolicy()
    const target = await snapshot(runner(), profileId, owner, policy)
    return { ...target, policy, api }
  }
  type CurrentSnapshot = Awaited<ReturnType<typeof current>>
  const spec: WriteCapabilitySpec<ReverifyInput, CurrentSnapshot, ReverifyFrozenArgs> = {
    effect: 'write',
    id: 'admin.pools.antigravity-reverify',
    operationVersion: 1,
    title: '重新授权并复验远端反重力',
    topic: 'admin-ops',
    executor: 'master',
    roles: ['admin'],
    policyId: 'policy.admin.op.admin.pools.antigravity-reverify',
    input: { profileId: '已登记、未就绪的远端 Antigravity 配置 UUID' },
    publicInputSchema: request,
    frozenArgsSchema: frozen,
    receiptSchema,
    baseRiskTier: 'low',
    maxRiskTier: 'low',
    concurrencyPolicy: 'optimistic_cas',
    auditSpec: {
      action: 'remote_pool.driver_v4_commissioning',
      targetType: 'remote_agent_profile',
      requireSameTxAudit: false,
    },
    visible,
    authorizeSubject: authorize,
    loadSnapshot: async (actor, input) => current(input.profileId, actor.userId),
    evaluateRiskTier: () => 'low',
    evaluateExecutionRiskTier: () => 'low',
    recheckRiskOnExecute: false,
    freeze: (_actor, input, snap, riskTier) => {
      const { row, model, authEpochChanged, version, policy } = snap
      return {
        args: { profileId: input.profileId, version },
        expectedVersion: version,
        resourceKey: 'remote-reverify:' + input.profileId,
        preview: {
          title: '复验远端反重力 · ' + row.label,
          description: authEpochChanged
            ? '检测到同账号登录态已刷新，核对远端驱动后将更新授权代次并发起一次真实推理复验。'
            : '核对远端驱动后，为已登记账号授权当前策略并发起一次真实推理复验。',
          scope: row.label + '（第 ' + row.generation + ' 代）',
          before: [
            { label: '状态', value: '未就绪' },
            ...(authEpochChanged ? [{ label: '登录态变化', value: '同账号已重新登录，复验通过后同步更新授权代次' }] : []),
          ],
          after: [
            { label: '验证模型', value: model },
            { label: '策略状态', value: '同步当前驱动策略' },
          ],
          consequences: [
            '只有复验通过才恢复符合条件的模型，保留手动停用项。不修改预算。',
            '授权写入后即使验证失败也会保留，后续自动复验仍按原有设置执行。',
          ],
          price: {
            kind: 'usage', label: '按实际推理用量计费',
            rates: [
              { label: '本轮预算', value: (policy.maxCreditsPerRun / 100).toFixed(2) + ' 积分' },
              { label: '付费调用上限', value: policy.maxPaidTurnsPerRun + ' 次' },
            ],
          },
          destructive: false,
          riskTier,
        },
      }
    },
    authorizeExecution: async (actor, execution) => {
      await authorize(actor)
      const args = frozen.parse(execution.args)
      if (actor.userId !== execution.userId || actor.agentId !== execution.agentId ||
          actor.sessionId !== execution.sessionId || args.version !== execution.expectedVersion) {
        throw new SystemOperationRejected('CONFLICT')
      }
    },
    execute: async (actor, execution) => {
      const { profileId, version } = frozen.parse(execution.args)
      const { api, version: latest } = await current(profileId, actor.userId)
      if (latest !== version) throw new SystemOperationRejected('CONFLICT')
      // The commissioner runs asynchronously. Recheck the *actual* live probe
      // under its policy lock, before either writing the grant or queuing a run.
      const job = await api.startReverify({ profileId }, Number(actor.userId), async (client, policy, probe) => {
        const target = await snapshot(client, profileId, actor.userId, policy, true)
        const { row } = target
        if (target.version !== version || probe.profileId !== profileId || probe.nodeId !== row.node_id ||
            probe.driverId !== 'antigravity' || probe.profileRow.driver_id !== 'antigravity' ||
            probe.probeFingerprint !== row.fingerprint || probe.policySha256 !== row.policy_sha ||
            probe.profileRow.account_fingerprint !== row.account_fingerprint ||
            String(probe.profileRow.auth_epoch) !== row.auth_epoch) {
          throw new Error('REMOTE_VERIFICATION_TARGET_CHANGED')
        }
      })
      await audit({ adminId: actor.userId }, 'remote_pool.driver_v4_commissioning', profileId, null,
        { action: 'reverify', via: 'oc-system', action_id: execution.id, job_id: job.jobId })
      return {
        completion: 'accepted', effectReference: 'remote-reverify:' + job.jobId,
        summary: '已受理远端反重力复验，尚未确认恢复。任务号：' + job.jobId,
      }
    },
  }
  return adaptCapabilitySpecToOperation(spec)
}
