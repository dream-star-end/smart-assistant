/** Owned chat project writes: create, update, restore, and soft-delete (with restore manifest). */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  CHAT_PROJECT_COLOR_MAX, CHAT_PROJECT_INSTRUCTIONS_MAX, CHAT_PROJECT_PER_USER_LIMIT,
  CHAT_PROJECT_RESTORE_WINDOW_MS, parseChatProjectName, parseChatProjectOptionalText,
  parseDeletedManifest, type ChatProjectDeletedManifest, type SystemActionExecution,
} from '@openclaude/storage'
import type { SystemActionResult } from '@openclaude/protocol'
import { query, type QueryRunner } from '../db/queries.js'
import {
  readLiveProjectSnapshotWithSessionCount,
  relinkSessionsToProjectInTx,
  unlinkProjectSessionsInTx,
} from '../db/sessions/pgSystemAssistantStore.js'
import { withPgActionReceipt } from './pgReceipts.js'
import { SystemOperationRejected, type SystemActor, type SystemOperation } from './operations.js'

const CLOCK_MS_SQL = '(floor(EXTRACT(EPOCH FROM clock_timestamp())*1000))::BIGINT'
const projectIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/)
const versionSchema = z.string().regex(/^[0-9]{1,10}$/)
const cleanText = (max: number) => z.string().max(max).refine(s => ![...s].some(c => c.charCodeAt(0) === 0))

const createInput = z.object({
  name: z.string().trim().min(1).max(60),
  color: cleanText(CHAT_PROJECT_COLOR_MAX).nullable().optional(),
  instructions: cleanText(CHAT_PROJECT_INSTRUCTIONS_MAX).nullable().optional(),
}).strict()

const createFrozen = z.object({
  projectId: z.string().uuid(),
  name: z.string().min(1).max(60),
  color: z.string().max(CHAT_PROJECT_COLOR_MAX).nullable(),
  instructions: z.string().max(CHAT_PROJECT_INSTRUCTIONS_MAX).nullable(),
}).strict()

const updatePatchSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  color: cleanText(CHAT_PROJECT_COLOR_MAX).nullable().optional(),
  instructions: cleanText(CHAT_PROJECT_INSTRUCTIONS_MAX).nullable().optional(),
  pinned: z.boolean().optional(),
  archived: z.boolean().optional(),
}).strict().refine(v => Object.keys(v).length > 0, 'empty patch')

const updateInput = z.object({ projectId: projectIdSchema, patch: updatePatchSchema }).strict()
const updateFrozen = z.object({ projectId: projectIdSchema, patch: updatePatchSchema, version: versionSchema }).strict()

const idInput = z.object({ projectId: projectIdSchema }).strict()
const idFrozen = z.object({ projectId: projectIdSchema, version: versionSchema }).strict()

export interface LiveProjectSnapshot {
  id: string
  name: string
  color: string | null
  instructions: string | null
  pinned: boolean
  archived: boolean
  boardProjectId: string | null
  isResearchDefault: boolean
  sessionCount: number
  version: string
}

export interface DeletedProjectSnapshot {
  id: string
  name: string
  deletedAt: number
  boardProjectId: string | null
  sessionCount: number
  version: string
}

export interface ProjectWriteOperationDeps {
  pgSessionsReady?: boolean
  authorize(actor: SystemActor): Promise<void>
  runner?: QueryRunner
  now?: () => number
  readLiveProject?: (owner: string, projectId: string) => Promise<LiveProjectSnapshot | null>
  readDeletedProject?: (owner: string, projectId: string) => Promise<DeletedProjectSnapshot | null>
  countLiveProjects?: (owner: string) => Promise<number>
  effect?: (actor: SystemActor, execution: SystemActionExecution, work: (runner: QueryRunner) => Promise<SystemActionResult>) => Promise<SystemActionResult>
}

function safeLabel(raw: string | null | undefined, fallback: string, max = 160): string {
  const cleaned = Array.from(raw ?? '', ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? ' ' : ch).join('').trim().slice(0, max)
  return cleaned || fallback
}

async function defaultReadLiveProject(owner: string, projectId: string, runner?: QueryRunner): Promise<LiveProjectSnapshot | null> {
  return readLiveProjectSnapshotWithSessionCount(owner, projectId, runner)
}

async function defaultReadDeletedProject(owner: string, projectId: string, runner?: QueryRunner): Promise<DeletedProjectSnapshot | null> {
  const res = await query<{
    id: string; name: string; deleted_at: string; deleted_manifest: string | null
    board_project_id: string | null; version: string
  }>(
    `SELECT id, name, deleted_at, deleted_manifest, board_project_id, xmin::text AS version
       FROM chat_projects
      WHERE id = $1 AND user_id = $2 AND deleted_at IS NOT NULL`,
    [projectId, owner],
    runner,
  )
  const r = res.rows[0]
  if (!r) return null
  return {
    id: r.id, name: r.name, deletedAt: Number(r.deleted_at),
    boardProjectId: r.board_project_id ?? null,
    sessionCount: parseDeletedManifest(r.deleted_manifest).sessionIds.length,
    version: r.version,
  }
}

async function defaultCountLiveProjects(owner: string, runner?: QueryRunner): Promise<number> {
  const res = await query<{ n: string }>('SELECT COUNT(*)::text AS n FROM chat_projects WHERE user_id = $1 AND deleted_at IS NULL', [owner], runner)
  return Number(res.rows[0]?.n ?? 0)
}

export function projectWriteOperations(deps: ProjectWriteOperationDeps): SystemOperation[] {
  const requirePg = () => { if (deps.pgSessionsReady !== true) throw new SystemOperationRejected('UNAVAILABLE') }
  const now = deps.now ?? Date.now
  const readLive = deps.readLiveProject ?? ((own, id) => defaultReadLiveProject(own, id, deps.runner))
  const readDeleted = deps.readDeletedProject ?? ((own, id) => defaultReadDeletedProject(own, id, deps.runner))
  const countLive = deps.countLiveProjects ?? ((own) => defaultCountLiveProjects(own, deps.runner))
  const effect = deps.effect ?? withPgActionReceipt
  const owner = (actor: SystemActor) => `c:${actor.userId}`

  return [
    {
      id: 'projects.create', version: 1, topic: 'projects-files', title: '新建项目',
      executor: 'master', effect: 'write', riskTier: 'medium', roles: ['user', 'admin'],
      schema: createInput, frozenSchema: createFrozen,
      input: { name: 'project name (1..60 chars)', color: 'optional color label or null', instructions: 'optional project instructions or null' },
      authorize: deps.authorize,
      prepare: async (actor, raw) => {
        requirePg()
        const parsed = createInput.parse(raw)
        const name = parseChatProjectName(parsed.name)
        if (!name) throw new SystemOperationRejected('INVALID_INPUT')
        const color = parseChatProjectOptionalText(parsed.color, CHAT_PROJECT_COLOR_MAX)
        if ('invalid' in color) throw new SystemOperationRejected('INVALID_INPUT')
        const instructions = parseChatProjectOptionalText(parsed.instructions, CHAT_PROJECT_INSTRUCTIONS_MAX)
        if ('invalid' in instructions) throw new SystemOperationRejected('INVALID_INPUT')
        if (await countLive(owner(actor)) >= CHAT_PROJECT_PER_USER_LIMIT) throw new SystemOperationRejected('CONFLICT')
        const projectId = randomUUID()
        const frozen = {
          projectId, name,
          color: color.present ? color.value : null,
          instructions: instructions.present ? instructions.value : null,
        }
        return {
          args: frozen,
          resourceKey: `projects:${actor.userId}`,
          preview: {
            title: '新建项目',
            description: '创建一个本人名下的新项目，用于归类会话与项目指令。',
            scope: '本人项目列表',
            before: [],
            after: [
              { label: '项目名称', value: safeLabel(name, '新项目') },
              ...(frozen.color ? [{ label: '颜色', value: safeLabel(frozen.color, '-') }] : []),
              ...(frozen.instructions ? [{ label: '项目指令', value: `已设置（${frozen.instructions.length} 字）` }] : []),
            ],
            consequences: ['新建空项目，不会移动或修改现有会话。'],
            price: { kind: 'none', label: '新建项目不收费' },
            destructive: false,
          },
        }
      },
      authorizeExecution: async (actor, execution) => {
        await deps.authorize(actor); requirePg()
        createFrozen.parse(execution.args)
      },
      execute: async (actor, execution) => {
        requirePg()
        return effect(actor, execution, async runner => {
          const args = createFrozen.parse(execution.args)
          const own = owner(actor)
          const countRow = (await query<{ n: string }>('SELECT COUNT(*)::text AS n FROM chat_projects WHERE user_id = $1 AND deleted_at IS NULL', [own], runner)).rows[0]
          if (Number(countRow?.n ?? 0) >= CHAT_PROJECT_PER_USER_LIMIT) throw new SystemOperationRejected('CONFLICT')
          await query(
            `INSERT INTO chat_projects
               (id, user_id, name, instructions, color, sort_order, created_at, updated_at, deleted_at, is_research_default, template, board_project_id)
             VALUES ($1, $2, $3, $4, $5, COALESCE((SELECT MAX(sort_order) + 1 FROM chat_projects WHERE user_id = $2 AND deleted_at IS NULL), 0), ${CLOCK_MS_SQL}, ${CLOCK_MS_SQL}, NULL, FALSE, NULL, NULL)`,
            [args.projectId, own, args.name, args.instructions, args.color],
            runner,
          )
          return { completion: 'done', summary: `已新建项目「${safeLabel(args.name, args.projectId)}」。`, effectReference: `project:${args.projectId}` }
        })
      },
    },
    {
      id: 'projects.update', version: 1, topic: 'projects-files', title: '修改项目信息',
      executor: 'master', effect: 'write', riskTier: 'medium', roles: ['user', 'admin'],
      schema: updateInput, frozenSchema: updateFrozen,
      input: { projectId: 'owned project ID', patch: { name: 'optional string', color: 'optional string|null', instructions: 'optional string|null', pinned: 'optional boolean', archived: 'optional boolean' } },
      authorize: deps.authorize,
      prepare: async (actor, raw) => {
        requirePg()
        const parsed = updateInput.parse(raw)
        const current = await readLive(owner(actor), parsed.projectId)
        if (!current) throw new SystemOperationRejected('NOT_FOUND')
        const patch: z.infer<typeof updatePatchSchema> = {}
        const before: { label: string; value: string }[] = []
        const after: { label: string; value: string }[] = []
        const projectName = safeLabel(current.name, current.id)
        if (parsed.patch.name !== undefined) {
          const name = parseChatProjectName(parsed.patch.name)
          if (!name) throw new SystemOperationRejected('INVALID_INPUT')
          patch.name = name
          before.push({ label: '项目名称', value: projectName })
          after.push({ label: '项目名称', value: safeLabel(name, current.id) })
        } else {
          before.push({ label: '项目名称', value: projectName })
          after.push({ label: '项目名称', value: projectName })
        }
        if (parsed.patch.color !== undefined) {
          const color = parseChatProjectOptionalText(parsed.patch.color, CHAT_PROJECT_COLOR_MAX)
          if ('invalid' in color || !color.present) throw new SystemOperationRejected('INVALID_INPUT')
          patch.color = color.value
          before.push({ label: '颜色', value: current.color ? safeLabel(current.color, '-') : '默认' })
          after.push({ label: '颜色', value: color.value ? safeLabel(color.value, '-') : '默认' })
        }
        if (parsed.patch.instructions !== undefined) {
          if (current.boardProjectId) throw new SystemOperationRejected('CONFLICT')
          const instructions = parseChatProjectOptionalText(parsed.patch.instructions, CHAT_PROJECT_INSTRUCTIONS_MAX)
          if ('invalid' in instructions || !instructions.present) throw new SystemOperationRejected('INVALID_INPUT')
          patch.instructions = instructions.value
          before.push({ label: '项目指令', value: current.instructions ? `已设置（${current.instructions.length} 字）` : '未设置' })
          after.push({ label: '项目指令', value: instructions.value ? `已设置（${instructions.value.length} 字）` : '已清空' })
        }
        if (parsed.patch.pinned !== undefined) {
          patch.pinned = parsed.patch.pinned
          before.push({ label: '置顶', value: current.pinned ? '是' : '否' })
          after.push({ label: '置顶', value: parsed.patch.pinned ? '是' : '否' })
        }
        if (parsed.patch.archived !== undefined) {
          patch.archived = parsed.patch.archived
          before.push({ label: '归档', value: current.archived ? '是' : '否' })
          after.push({ label: '归档', value: parsed.patch.archived ? '是' : '否' })
        }
        return {
          args: { projectId: parsed.projectId, patch, version: current.version },
          expectedVersion: current.version,
          resourceKey: `project:${actor.userId}:${parsed.projectId}`,
          preview: {
            title: '修改项目信息',
            description: `更新项目「${safeLabel(current.name, current.id)}」的设定。`,
            scope: parsed.projectId,
            before, after,
            consequences: ['仅更新列出的项目属性，不删除项目内会话或资产。', '其他设备更改该项目后需重新操作。'],
            price: { kind: 'none', label: '修改项目不收费' },
            destructive: false,
          },
        }
      },
      authorizeExecution: async (actor, execution) => {
        await deps.authorize(actor); requirePg()
        const args = updateFrozen.parse(execution.args)
        if (execution.expectedVersion !== args.version) throw new SystemOperationRejected('CONFLICT')
      },
      execute: async (actor, execution) => {
        requirePg()
        return effect(actor, execution, async runner => {
          const args = updateFrozen.parse(execution.args)
          const own = owner(actor)
          const sets = [`updated_at = GREATEST(updated_at + 1, ${CLOCK_MS_SQL})`]
          const params: unknown[] = []
          const add = (col: string, val: unknown) => { params.push(val); sets.push(`${col} = $${params.length}`) }
          if (args.patch.name !== undefined) add('name', args.patch.name)
          if (args.patch.color !== undefined) add('color', args.patch.color)
          if (args.patch.instructions !== undefined) add('instructions', args.patch.instructions)
          if (args.patch.pinned !== undefined) sets.push(args.patch.pinned ? `pinned_at = COALESCE(pinned_at, ${CLOCK_MS_SQL})` : 'pinned_at = NULL')
          if (args.patch.archived !== undefined) sets.push(args.patch.archived ? `archived_at = COALESCE(archived_at, ${CLOCK_MS_SQL})` : 'archived_at = NULL')
          params.push(args.projectId, own, args.version)
          const idIdx = params.length - 2
          const userIdx = params.length - 1
          const verIdx = params.length
          const res = await query(
            `UPDATE chat_projects SET ${sets.join(', ')}
              WHERE id = $${idIdx} AND user_id = $${userIdx} AND deleted_at IS NULL AND xmin::text = $${verIdx}`,
            params,
            runner,
          )
          if ((res.rowCount ?? 0) === 0) {
            const exists = await query('SELECT 1 FROM chat_projects WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL', [args.projectId, own], runner)
            throw new SystemOperationRejected((exists.rowCount ?? 0) > 0 ? 'CONFLICT' : 'NOT_FOUND')
          }
          const origName = safeLabel(execution.preview.before.find(f => f.label === '项目名称')?.value, args.projectId, 80)
          const details: string[] = []
          if (args.patch.name !== undefined) details.push(`更名为「${safeLabel(args.patch.name, args.projectId, 80)}」`)
          if (args.patch.archived !== undefined) details.push(args.patch.archived ? '已归档' : '已取消归档')
          if (args.patch.pinned !== undefined) details.push(args.patch.pinned ? '已置顶' : '已取消置顶')
          if (args.patch.color !== undefined) details.push(args.patch.color ? `颜色设为 ${safeLabel(args.patch.color, '-', 40)}` : '颜色恢复默认')
          if (args.patch.instructions !== undefined) details.push(args.patch.instructions ? '已更新项目指令' : '已清空项目指令')
          let summary: string
          if (details.length === 1 && args.patch.archived !== undefined) {
            summary = args.patch.archived ? `已归档项目「${origName}」。` : `已取消归档项目「${origName}」。`
          } else if (details.length === 1 && args.patch.pinned !== undefined) {
            summary = args.patch.pinned ? `已置顶项目「${origName}」。` : `已取消置顶项目「${origName}」。`
          } else if (details.length === 1 && args.patch.name !== undefined) {
            summary = `已将项目「${origName}」更名为「${safeLabel(args.patch.name, args.projectId, 80)}」。`
          } else if (details.length > 0) {
            summary = `已更新项目「${origName}」：${details.join('、')}。`
          } else {
            summary = `已更新项目「${origName}」。`
          }
          return { completion: 'done', summary, effectReference: `project:${args.projectId}` }
        })
      },
    },
    {
      id: 'projects.restore', version: 1, topic: 'projects-files', title: '恢复已删除项目',
      executor: 'master', effect: 'write', riskTier: 'medium', roles: ['user', 'admin'],
      schema: idInput, frozenSchema: idFrozen,
      input: { projectId: 'deleted project ID from projects.deleted.list' },
      authorize: deps.authorize,
      prepare: async (actor, raw) => {
        requirePg()
        const parsed = idInput.parse(raw)
        const own = owner(actor)
        const deleted = await readDeleted(own, parsed.projectId)
        if (!deleted) throw new SystemOperationRejected('NOT_FOUND')
        if (now() - deleted.deletedAt > CHAT_PROJECT_RESTORE_WINDOW_MS) throw new SystemOperationRejected('CONFLICT')
        if (await countLive(own) >= CHAT_PROJECT_PER_USER_LIMIT) throw new SystemOperationRejected('CONFLICT')
        const name = safeLabel(deleted.name, deleted.id)
        return {
          args: { projectId: parsed.projectId, version: deleted.version },
          expectedVersion: deleted.version,
          resourceKey: `project:${actor.userId}:${parsed.projectId}`,
          preview: {
            title: '恢复已删除项目',
            description: '将回收站中的项目恢复到活动列表，并重新关联尚未归入其他项目的原会话。',
            scope: parsed.projectId,
            before: [{ label: '项目名称', value: name }, { label: '状态', value: '已软删（可恢复）' }],
            after: [{ label: '项目名称', value: name }, { label: '状态', value: `已恢复（最多重新关联 ${deleted.sessionCount} 个原会话）` }],
            consequences: ['已手动移入其他项目的会话不会被强行迁回。'],
            price: { kind: 'none', label: '恢复项目不收费' },
            destructive: false,
          },
        }
      },
      authorizeExecution: async (actor, execution) => {
        await deps.authorize(actor); requirePg()
        const args = idFrozen.parse(execution.args)
        if (execution.expectedVersion !== args.version) throw new SystemOperationRejected('CONFLICT')
      },
      execute: async (actor, execution) => {
        requirePg()
        return effect(actor, execution, async runner => {
          const args = idFrozen.parse(execution.args)
          const own = owner(actor)
          const row = (await query<{ deleted_at: string; deleted_manifest: string | null; board_project_id: string | null; version: string }>(
            'SELECT deleted_at, deleted_manifest, board_project_id, xmin::text AS version FROM chat_projects WHERE id = $1 AND user_id = $2 AND deleted_at IS NOT NULL FOR UPDATE',
            [args.projectId, own],
            runner,
          )).rows[0]
          if (!row) throw new SystemOperationRejected('NOT_FOUND')
          if (row.version !== args.version || now() - Number(row.deleted_at) > CHAT_PROJECT_RESTORE_WINDOW_MS) throw new SystemOperationRejected('CONFLICT')
          const countRow = (await query<{ n: string }>('SELECT COUNT(*)::text AS n FROM chat_projects WHERE user_id = $1 AND deleted_at IS NULL', [own], runner)).rows[0]
          if (Number(countRow?.n ?? 0) >= CHAT_PROJECT_PER_USER_LIMIT) throw new SystemOperationRejected('CONFLICT')
          if (row.board_project_id) {
            const taken = await query('SELECT 1 FROM chat_projects WHERE user_id = $1 AND board_project_id = $2 AND deleted_at IS NULL', [own, row.board_project_id], runner)
            if ((taken.rowCount ?? 0) > 0) throw new SystemOperationRejected('CONFLICT')
          }
          const manifest = parseDeletedManifest(row.deleted_manifest)
          await query(
            `UPDATE chat_projects SET deleted_at = NULL, deleted_manifest = NULL, updated_at = GREATEST(updated_at + 1, ${CLOCK_MS_SQL}) WHERE id = $1 AND user_id = $2`,
            [args.projectId, own],
            runner,
          )
          const relinked = await relinkSessionsToProjectInTx(runner, args.projectId, own, manifest.sessionIds)
          if (manifest.assetIds.length > 0) {
            await query(
              `UPDATE project_assets SET project_id = $1, updated_at = GREATEST(updated_at + 1, ${CLOCK_MS_SQL})
                WHERE user_id = $2 AND id = ANY($3::text[]) AND project_id IS NULL AND deleted_at IS NULL`,
              [args.projectId, own, manifest.assetIds],
              runner,
            )
          }
          const restoredName = safeLabel(execution.preview.before.find(f => f.label === '项目名称')?.value, args.projectId, 80)
          return {
            completion: 'done',
            summary: relinked > 0 ? `已恢复项目「${restoredName}」并重新关联 ${relinked} 个会话。` : `已恢复项目「${restoredName}」。`,
            effectReference: `project:${args.projectId}`,
          }
        })
      },
    },
    {
      id: 'projects.delete', version: 1, topic: 'projects-files', title: '删除指定项目',
      executor: 'master', effect: 'write', riskTier: 'high', roles: ['user', 'admin'],
      schema: idInput, frozenSchema: idFrozen,
      input: { projectId: 'owned project ID to soft-delete' },
      authorize: deps.authorize,
      prepare: async (actor, raw) => {
        requirePg()
        const parsed = idInput.parse(raw)
        const current = await readLive(owner(actor), parsed.projectId)
        if (!current) throw new SystemOperationRejected('NOT_FOUND')
        if (current.isResearchDefault) throw new SystemOperationRejected('FORBIDDEN')
        const name = safeLabel(current.name, current.id)
        return {
          args: { projectId: parsed.projectId, version: current.version },
          expectedVersion: current.version,
          resourceKey: `project:${actor.userId}:${parsed.projectId}`,
          preview: {
            title: '删除项目',
            description: '删除后该项目将移入回收站，项目下的会话与资产将解除分组归属。',
            scope: parsed.projectId,
            before: [
              { label: '项目名称', value: name },
              { label: '包含会话', value: `${current.sessionCount} 个` },
            ],
            after: [{ label: '操作结果', value: '软删除（会话保留为未分组）' }],
            consequences: [
              '项目内的会话本身不会被删除，但会移出该项目变为未分组。',
              '在恢复窗口期内可通过「恢复项目」找回，过期后将无法恢复。',
            ],
            price: { kind: 'none', label: '删除项目不收费' },
            destructive: true,
          },
        }
      },
      authorizeExecution: async (actor, execution) => {
        await deps.authorize(actor); requirePg()
        const args = idFrozen.parse(execution.args)
        if (execution.expectedVersion !== args.version) throw new SystemOperationRejected('CONFLICT')
      },
      execute: async (actor, execution) => {
        requirePg()
        return effect(actor, execution, async runner => {
          const args = idFrozen.parse(execution.args)
          const own = owner(actor)
          const live = (await query<{ version: string; is_research_default: boolean | null }>(
            'SELECT xmin::text AS version, is_research_default FROM chat_projects WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL FOR UPDATE',
            [args.projectId, own],
            runner,
          )).rows[0]
          if (!live) throw new SystemOperationRejected('NOT_FOUND')
          if (live.is_research_default === true) throw new SystemOperationRejected('FORBIDDEN')
          if (live.version !== args.version) throw new SystemOperationRejected('CONFLICT')
          await query(
            `UPDATE chat_projects SET deleted_at = ${CLOCK_MS_SQL}, updated_at = GREATEST(updated_at + 1, ${CLOCK_MS_SQL})
              WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`,
            [args.projectId, own],
            runner,
          )
          const sessionIds = await unlinkProjectSessionsInTx(runner, args.projectId, own)
          const assetIds = (await query<{ id: string }>(
            `UPDATE project_assets SET project_id = NULL, updated_at = GREATEST(updated_at + 1, ${CLOCK_MS_SQL})
              WHERE user_id = $1 AND project_id = $2 AND deleted_at IS NULL RETURNING id`,
            [own, args.projectId],
            runner,
          )).rows.map(r => r.id)
          const manifest: ChatProjectDeletedManifest = { sessionIds, assetIds, pausedCronJobIds: [], at: now() }
          await query('UPDATE chat_projects SET deleted_manifest = $3 WHERE id = $1 AND user_id = $2', [args.projectId, own, JSON.stringify(manifest)], runner)
          const deletedName = safeLabel(execution.preview.before.find(f => f.label === '项目名称')?.value, args.projectId, 80)
          return { completion: 'done', summary: `已删除项目「${deletedName}」（原会话已保留为未分组）。`, effectReference: `project:${args.projectId}` }
        })
      },
    },
  ]
}
