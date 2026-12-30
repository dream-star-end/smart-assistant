/** Owned session lifecycle writes: archive, project move, model switch, and delete. */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { SystemActionExecution } from '@openclaude/storage'
import type { SystemActionResult } from '@openclaude/protocol'
import { query, type QueryRunner } from '../db/queries.js'
import { patchSessionMetadataInTx, SessionMetadataConflict } from '../db/sessionMetadataApproval.js'
import { readSessionWriteSnapshot, softDeleteSessionInTx } from '../db/sessions/pgSystemAssistantStore.js'
import { scopeFromAuthz } from '../auth/userModelAuthz.js'
import { projectLockedModels, projectPublicModels, type PublicModelProjection } from '../billing/modelPublicProjection.js'
import type { SystemModelReadSources } from './modelReadOperations.js'
import { withPgActionReceipt } from './pgReceipts.js'
import { SystemOperationRejected, type SystemActor, type SystemOperation } from './operations.js'

const sessionIdSchema = z.string().min(1).max(160).refine(value => !value.includes('\0') && ![...value].some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127))
const projectIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/)
const modelIdSchema = z.string().trim().min(1).max(64).refine(value => ![...value].some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127))
const versionSchema = z.string().regex(/^[0-9]{1,10}$/)
const modelPricingDigestSchema = z.string().regex(/^[0-9a-f]{64}$/)

const archiveInput = z.object({ sessionId: sessionIdSchema, archived: z.boolean() }).strict()
const archiveFrozen = z.object({ sessionId: sessionIdSchema, archived: z.boolean(), version: versionSchema }).strict()

const moveInput = z.object({ sessionId: sessionIdSchema, projectId: projectIdSchema.nullable() }).strict()
const moveFrozen = z.object({ sessionId: sessionIdSchema, projectId: projectIdSchema.nullable(), version: versionSchema }).strict()

const modelInput = z.object({ sessionId: sessionIdSchema, modelId: modelIdSchema }).strict()
const modelFrozen = z.object({
  sessionId: sessionIdSchema,
  modelId: modelIdSchema,
  version: versionSchema,
  pricingDigest: modelPricingDigestSchema.optional(),
}).strict()

const deleteInput = z.object({ sessionId: sessionIdSchema }).strict()
const deleteFrozen = z.object({ sessionId: sessionIdSchema, version: versionSchema }).strict()

export interface SessionWriteSnapshot {
  id: string
  title: string
  archived: boolean
  projectId: string | null
  modelId: string | null
  messageCount: number
  version: string
}

export interface SessionWriteOperationDeps {
  pgSessionsReady?: boolean
  authorize(actor: SystemActor): Promise<void>
  runner?: QueryRunner
  modelReads?: SystemModelReadSources
  readSession?: (owner: string, sessionId: string) => Promise<SessionWriteSnapshot | null>
  readProjectName?: (owner: string, projectId: string) => Promise<string | null>
  patchMeta?: typeof patchSessionMetadataInTx
  deleteSessionInTx?: (runner: QueryRunner, sessionId: string, owner: string, expectedVersion: string) => Promise<boolean>
  onSessionsDeleted?: (owner: string, sessionIds: readonly string[]) => void
  effect?: (actor: SystemActor, execution: SystemActionExecution, work: (runner: QueryRunner) => Promise<SystemActionResult>) => Promise<SystemActionResult>
}

function safeLabel(raw: string | null | undefined, fallback: string, max = 160): string {
  const cleaned = Array.from(raw ?? '', ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? ' ' : ch).join('').trim().slice(0, max)
  return cleaned || fallback
}

async function defaultReadSession(owner: string, sessionId: string, runner?: QueryRunner): Promise<SessionWriteSnapshot | null> {
  return readSessionWriteSnapshot(owner, sessionId, runner)
}

async function defaultReadProjectName(owner: string, projectId: string, runner?: QueryRunner): Promise<string | null> {
  const res = await query<{ name: string }>(
    'SELECT name FROM chat_projects WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL',
    [projectId, owner],
    runner,
  )
  return res.rows[0]?.name ?? null
}

async function defaultDeleteSessionInTx(runner: QueryRunner, sessionId: string, owner: string, expectedVersion: string): Promise<boolean> {
  return softDeleteSessionInTx(runner, sessionId, owner, expectedVersion)
}

export function sessionWriteOperations(deps: SessionWriteOperationDeps): SystemOperation[] {
  const requirePg = () => { if (deps.pgSessionsReady !== true) throw new SystemOperationRejected('UNAVAILABLE') }
  const readSession = deps.readSession ?? ((owner, id) => defaultReadSession(owner, id, deps.runner))
  const readProjectName = deps.readProjectName ?? ((owner, id) => defaultReadProjectName(owner, id, deps.runner))
  const patchMeta = deps.patchMeta ?? patchSessionMetadataInTx
  const deleteSessionInTx = deps.deleteSessionInTx ?? defaultDeleteSessionInTx
  const effect = deps.effect ?? withPgActionReceipt
  const owner = (actor: SystemActor) => `c:${actor.userId}`

  function computeModelPricingDigest(model: PublicModelProjection): string {
    return createHash('sha256')
      .update(
        JSON.stringify({
          input: model.input_per_ktok_credits,
          output: model.output_per_ktok_credits,
          cacheRead: model.cache_read_per_ktok_credits,
          cacheWrite: model.cache_write_per_ktok_credits,
          multiplier: model.multiplier,
        }),
      )
      .digest('hex')
  }

  async function resolveAllowedModel(
    actor: SystemActor,
    modelId: string,
    phase: 'prepare' | 'execute',
  ): Promise<{ model: PublicModelProjection; pricingDigest: string } | null> {
    const sources = deps.modelReads
    if (!sources?.catalog) return null
    const snapshot = await sources.catalog.assertFresh()
    const authz = await sources.loadUserModelAuthz(BigInt(actor.userId), snapshot.securityEpoch)
    if (authz.role !== actor.role) throw new SystemOperationRejected('FORBIDDEN')
    if (authz.deniedModelIds?.has(modelId)) throw new SystemOperationRejected('FORBIDDEN')
    const scope = scopeFromAuthz(actor.userId, authz)
    const degraded = await sources.getDegradedProviders()
    const available = projectPublicModels(snapshot, scope, degraded)
    const matched = available.find(m => m.id === modelId)
    if (!matched) {
      const locked = projectLockedModels(snapshot, scope)
      if (locked.some(m => m.id === modelId)) throw new SystemOperationRejected('FORBIDDEN')
      throw new SystemOperationRejected(phase === 'execute' ? 'CONFLICT' : 'INVALID_INPUT')
    }
    return { model: matched, pricingDigest: computeModelPricingDigest(matched) }
  }

  return [
    {
      id: 'sessions.archive.update', version: 1, topic: 'sessions-goals', title: '归档或取消归档会话',
      executor: 'master', effect: 'write', riskTier: 'low', roles: ['user', 'admin'],
      uiRefresh: ['session_list', 'session_metadata'],
      schema: archiveInput, frozenSchema: archiveFrozen,
      input: { sessionId: 'owned session ID', archived: 'boolean (true = archive, false = unarchive)' },
      authorize: deps.authorize,
      prepare: async (actor, raw) => {
        requirePg()
        const parsed = archiveInput.parse(raw)
        const current = await readSession(owner(actor), parsed.sessionId)
        if (!current) throw new SystemOperationRejected('NOT_FOUND')
        const label = safeLabel(current.title, parsed.sessionId)
        return {
          args: { sessionId: parsed.sessionId, archived: parsed.archived, version: current.version },
          expectedVersion: current.version,
          resourceKey: `session-archive:${actor.userId}:${parsed.sessionId}`,
          preview: {
            title: parsed.archived ? '归档会话' : '取消归档会话',
            description: '仅修改本人指定会话的归档状态，不删除消息记录。',
            scope: parsed.sessionId,
            before: [{ label: '会话', value: label }, { label: '归档状态', value: current.archived ? '已归档' : '未归档' }],
            after: [{ label: '会话', value: label }, { label: '归档状态', value: parsed.archived ? '已归档' : '未归档' }],
            consequences: ['可随时取消归档恢复到侧栏列表。', '不删除消息或影响其他会话。'],
            price: { kind: 'none', label: '归档操作不收费' },
            destructive: false,
          },
        }
      },
      authorizeExecution: async (actor, execution) => {
        await deps.authorize(actor); requirePg()
        const args = archiveFrozen.parse(execution.args)
        if (execution.expectedVersion !== args.version) throw new SystemOperationRejected('CONFLICT')
      },
      execute: async (actor, execution) => {
        requirePg()
        return effect(actor, execution, async runner => {
          const args = archiveFrozen.parse(execution.args)
          try {
            const res = await patchMeta(runner, args.sessionId, owner(actor), { archived: args.archived }, args.version)
            if (!res.ok) throw new SystemOperationRejected('NOT_FOUND')
            const sessionLabel = safeLabel(execution.preview.before.find(f => f.label === '会话')?.value, args.sessionId, 80)
            return {
              completion: 'done',
              summary: args.archived ? `已归档会话「${sessionLabel}」。` : `已取消归档会话「${sessionLabel}」。`,
              effectReference: `session:${args.sessionId}`,
            }
          } catch (error) {
            if (error instanceof SessionMetadataConflict) throw new SystemOperationRejected('CONFLICT')
            throw error
          }
        })
      },
    },
    {
      id: 'sessions.project.move', version: 1, topic: 'sessions-goals', title: '将会话移入或移出项目',
      executor: 'master', effect: 'write', riskTier: 'low', roles: ['user', 'admin'],
      uiRefresh: ['session_list', 'session_metadata', 'projects'],
      schema: moveInput, frozenSchema: moveFrozen,
      input: { sessionId: 'owned session ID', projectId: 'owned project ID or null to ungroup' },
      authorize: deps.authorize,
      prepare: async (actor, raw) => {
        requirePg()
        const parsed = moveInput.parse(raw)
        const own = owner(actor)
        const current = await readSession(own, parsed.sessionId)
        if (!current) throw new SystemOperationRejected('NOT_FOUND')
        const [fromProject, toProject] = await Promise.all([
          current.projectId ? readProjectName(own, current.projectId) : Promise.resolve(null),
          parsed.projectId ? readProjectName(own, parsed.projectId) : Promise.resolve(null),
        ])
        if (parsed.projectId !== null && toProject === null) throw new SystemOperationRejected('NOT_FOUND')
        const title = safeLabel(current.title, parsed.sessionId)
        return {
          args: { sessionId: parsed.sessionId, projectId: parsed.projectId, version: current.version },
          expectedVersion: current.version,
          resourceKey: `session-project:${actor.userId}:${parsed.sessionId}`,
          preview: {
            title: parsed.projectId ? '将会话移入项目' : '将会话移出项目',
            description: '调整本人指定会话及其关联会话资产的项目归属。',
            scope: parsed.sessionId,
            before: [{ label: '会话', value: title }, { label: '所属项目', value: current.projectId ? safeLabel(fromProject, current.projectId) : '未分组' }],
            after: [{ label: '会话', value: title }, { label: '所属项目', value: parsed.projectId ? safeLabel(toProject, parsed.projectId) : '未分组' }],
            consequences: ['不删除会话消息；关联的会话级项目资产将随会话同步移动。', '其他设备更改该会话后需重新操作。'],
            price: { kind: 'none', label: '调整项目归属不收费' },
            destructive: false,
          },
        }
      },
      authorizeExecution: async (actor, execution) => {
        await deps.authorize(actor); requirePg()
        const args = moveFrozen.parse(execution.args)
        if (execution.expectedVersion !== args.version) throw new SystemOperationRejected('CONFLICT')
      },
      execute: async (actor, execution) => {
        requirePg()
        return effect(actor, execution, async runner => {
          const args = moveFrozen.parse(execution.args)
          try {
            const res = await patchMeta(runner, args.sessionId, owner(actor), { projectId: args.projectId }, args.version)
            if (!res.ok) throw new SystemOperationRejected('NOT_FOUND')
            const sessionLabel = safeLabel(execution.preview.before.find(f => f.label === '会话')?.value, args.sessionId, 80)
            const targetProject = safeLabel(execution.preview.after.find(f => f.label === '所属项目')?.value, args.projectId ?? '未分组', 80)
            return {
              completion: 'done',
              summary: args.projectId
                ? `已将会话「${sessionLabel}」移入项目「${targetProject}」。`
                : `已将会话「${sessionLabel}」移出项目。`,
              effectReference: `session:${args.sessionId}`,
            }
          } catch (error) {
            if (error instanceof SessionMetadataConflict) throw new SystemOperationRejected('CONFLICT')
            throw error
          }
        })
      },
    },
    {
      id: 'sessions.model.update', version: 1, topic: 'models', title: '切换指定会话的模型',
      executor: 'master', effect: 'write', riskTier: 'medium', roles: ['user', 'admin'],
      uiRefresh: ['session_list', 'session_metadata'],
      schema: modelInput, frozenSchema: modelFrozen,
      input: { sessionId: 'owned session ID', modelId: 'available model ID from models.available.list' },
      authorize: deps.authorize,
      prepare: async (actor, raw) => {
        requirePg()
        const parsed = modelInput.parse(raw)
        const allowed = await resolveAllowedModel(actor, parsed.modelId, 'prepare')
        const current = await readSession(owner(actor), parsed.sessionId)
        if (!current) throw new SystemOperationRejected('NOT_FOUND')
        const title = safeLabel(current.title, parsed.sessionId)
        return {
          args: {
            sessionId: parsed.sessionId,
            modelId: parsed.modelId,
            version: current.version,
            ...(allowed ? { pricingDigest: allowed.pricingDigest } : {}),
          },
          expectedVersion: current.version,
          resourceKey: `session-model:${actor.userId}:${parsed.sessionId}`,
          preview: {
            title: '切换会话模型',
            description: '更新本人指定会话保存的模型设置；后续该会话新回合将使用新模型。',
            scope: parsed.sessionId,
            before: [{ label: '会话', value: title }, { label: '当前模型', value: current.modelId ?? '跟随默认模型' }],
            after: [{ label: '会话', value: title }, { label: '目标模型', value: parsed.modelId }],
            consequences: ['后续消息将按目标模型的费率计费。', '不会撤回已有对话消息，也不会改动全局默认模型。'],
            price: { kind: 'none', label: '切换设置不收费', note: '后续对话用量按所选模型实际费率计费。' },
            destructive: false,
          },
        }
      },
      authorizeExecution: async (actor, execution) => {
        await deps.authorize(actor); requirePg()
        const args = modelFrozen.parse(execution.args)
        const allowed = await resolveAllowedModel(actor, args.modelId, 'execute')
        if (args.pricingDigest !== undefined && (!allowed || allowed.pricingDigest !== args.pricingDigest)) {
          throw new SystemOperationRejected('CONFLICT')
        }
        if (execution.expectedVersion !== args.version) throw new SystemOperationRejected('CONFLICT')
      },
      execute: async (actor, execution) => {
        requirePg()
        return effect(actor, execution, async runner => {
          const args = modelFrozen.parse(execution.args)
          const allowed = await resolveAllowedModel(actor, args.modelId, 'execute')
          if (args.pricingDigest !== undefined && (!allowed || allowed.pricingDigest !== args.pricingDigest)) {
            throw new SystemOperationRejected('CONFLICT')
          }
          try {
            const res = await patchMeta(runner, args.sessionId, owner(actor), { modelId: args.modelId }, args.version)
            if (!res.ok) throw new SystemOperationRejected('NOT_FOUND')
            const sessionLabel = safeLabel(execution.preview.before.find(f => f.label === '会话')?.value, args.sessionId, 80)
            return { completion: 'done', summary: `已将会话「${sessionLabel}」的模型切换为 ${args.modelId}。`, effectReference: `session:${args.sessionId}` }
          } catch (error) {
            if (error instanceof SessionMetadataConflict) throw new SystemOperationRejected('CONFLICT')
            throw error
          }
        })
      },
    },
    {
      id: 'sessions.delete', version: 1, topic: 'sessions-goals', title: '删除指定会话',
      executor: 'master', effect: 'write', riskTier: 'high', roles: ['user', 'admin'],
      uiRefresh: ['session_list', 'projects'],
      schema: deleteInput, frozenSchema: deleteFrozen,
      input: { sessionId: 'owned session ID to permanently delete' },
      authorize: deps.authorize,
      prepare: async (actor, raw) => {
        requirePg()
        const parsed = deleteInput.parse(raw)
        const current = await readSession(owner(actor), parsed.sessionId)
        if (!current) throw new SystemOperationRejected('NOT_FOUND')
        const title = safeLabel(current.title, parsed.sessionId)
        const consequences = [
          '此操作将永久删除该会话及其全部聊天记录与归档分片，不可恢复。',
          '不会删除所属项目本身或全局偏好设置。',
        ]
        if (parsed.sessionId === actor.sessionId) {
          consequences.push('目标为当前正在使用的会话，删除后将无法在此会话继续对话。')
        }
        return {
          args: { sessionId: parsed.sessionId, version: current.version },
          expectedVersion: current.version,
          resourceKey: `session-delete:${actor.userId}:${parsed.sessionId}`,
          preview: {
            title: '删除会话（不可恢复）',
            description: '请再次核对要删除的会话；确认后消息记录将被清空且无法找回。',
            scope: parsed.sessionId,
            before: [
              { label: '会话名称', value: title },
              { label: '消息数量', value: `${current.messageCount} 条` },
            ],
            after: [{ label: '操作结果', value: '永久删除' }],
            consequences,
            price: { kind: 'none', label: '删除会话不收费' },
            destructive: true,
          },
        }
      },
      authorizeExecution: async (actor, execution) => {
        await deps.authorize(actor); requirePg()
        const args = deleteFrozen.parse(execution.args)
        if (execution.expectedVersion !== args.version) throw new SystemOperationRejected('CONFLICT')
      },
      execute: async (actor, execution) => {
        requirePg()
        const args = deleteFrozen.parse(execution.args)
        const own = owner(actor)
        const result = await effect(actor, execution, async runner => {
          try {
            const ok = await deleteSessionInTx(runner, args.sessionId, own, args.version)
            if (!ok) throw new SystemOperationRejected('NOT_FOUND')
            const sessionLabel = safeLabel(execution.preview.before.find(f => f.label === '会话')?.value, args.sessionId, 80)
            return { completion: 'done', summary: `已永久删除会话「${sessionLabel}」。`, effectReference: `session:${args.sessionId}` }
          } catch (error) {
            if (error instanceof SessionMetadataConflict) throw new SystemOperationRejected('CONFLICT')
            throw error
          }
        })
        try { deps.onSessionsDeleted?.(own, [args.sessionId]) } catch { /* post-commit broadcast is best-effort */ }
        return result
      },
    },
  ]
}
