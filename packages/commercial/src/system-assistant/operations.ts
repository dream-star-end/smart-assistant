/** Trusted operation implementations. An operation ID never becomes an arbitrary URL or command. */
import type { ZodTypeAny } from 'zod'
import { isDeepStrictEqual } from 'node:util'
import type { SystemActionExecutor, SystemActionPreview, SystemActionResult, SystemActionRiskTier } from '@openclaude/protocol'
import type { SystemActionExecution } from '@openclaude/storage'
export interface SystemActor {
  userId: string
  role: 'user' | 'admin'
  sessionId: string
  agentId: string
}
export interface SystemOperationDescriptor {
  id: string
  version: number
  title: string
  topic: string
  effect: 'read' | 'write'
  executor: SystemActionExecutor
  /** Base risk tier for write operations; dynamic rules may elevate it at prepare/apply time. */
  riskTier?: SystemActionRiskTier
  /** Static data-format description; full help remains in the on-demand skill. */
  input: Readonly<Record<string, unknown>>
}
export interface PreparedOperation {
  args: unknown
  resourceKey: string
  preview: SystemActionPreview
  expectedVersion?: string
  quoteHash?: string
}
export interface SystemOperation extends SystemOperationDescriptor {
  roles: readonly SystemActor['role'][]
  schema: ZodTypeAny
  /** Frozen shape is separate from public input; validation may not transform stored values. */
  frozenSchema?: ZodTypeAny
  /** Server-authoritative dynamic risk tier evaluation for write operations. Defaults to riskTier ?? 'medium'. */
  resolveRiskTier?(actor: SystemActor, args: unknown): SystemActionRiskTier
  visible?(actor: SystemActor): Promise<boolean>
  authorize(actor: SystemActor, args: unknown): Promise<void>
  authorizeExecution?(actor: SystemActor, execution: SystemActionExecution): Promise<void>
  read?(actor: SystemActor, args: unknown): Promise<unknown>
  prepare?(actor: SystemActor, args: unknown): Promise<PreparedOperation>
  /** Must retain original business ACL and atomically check the frozen snapshot/quote at the write. */
  execute?(actor: SystemActor, execution: SystemActionExecution): Promise<SystemActionResult>
}
/** Only throw this when no business side effect occurred. Ambiguous outcomes must remain unknown. */
export class SystemOperationRejected extends Error {
  constructor(readonly code: 'FORBIDDEN' | 'CONFLICT' | 'UNAVAILABLE' | 'INVALID_INPUT' | 'NOT_FOUND' | 'CONFIRMATION_REQUIRED') { super(code) }
}
export class SystemOperationRegistry {
  private readonly entries = new Map<string, SystemOperation>()
  constructor(operations: readonly SystemOperation[]) {
    for (const operation of operations) {
      if (!/^[a-z][a-z0-9.-]{1,99}$/.test(operation.id) || this.entries.has(operation.id) || !Number.isSafeInteger(operation.version) || operation.version < 1 ||
        (operation.effect === 'read' ? !operation.read : !operation.prepare || !operation.execute || !operation.frozenSchema || !operation.authorizeExecution)) throw new Error('Invalid system operation registration')
      this.entries.set(operation.id, Object.freeze({ ...operation }))
    }
  }
  isRoleAllowedForOperation(role: SystemActor['role'], id: string): boolean {
    if (id.startsWith('admin.')) return role === 'admin'
    const operation = this.entries.get(id)
    if (!operation) return true
    return operation.roles.includes(role)
  }
  private async find(actor: SystemActor, id: string): Promise<SystemOperation> {
    const operation = this.entries.get(id)
    if (!operation || !operation.roles.includes(actor.role) || (operation.visible && !await operation.visible(actor))) throw new SystemOperationRejected('FORBIDDEN')
    return operation
  }
  async catalog(actor: SystemActor, after = '', limit = 30): Promise<{ items: SystemOperationDescriptor[]; next: string | null }> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50 || after.length > 100) throw new SystemOperationRejected('INVALID_INPUT')
    const visible: SystemOperationDescriptor[] = []
    for (const operation of [...this.entries.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) {
      if (operation.id <= after || !operation.roles.includes(actor.role) || (operation.visible && !await operation.visible(actor))) continue
      const { id, version, title, topic, effect, executor, input } = operation
      visible.push({ id, version, title, topic, effect, executor, ...(effect === 'write' ? { riskTier: operation.riskTier ?? 'medium' } : {}), input })
      if (visible.length > limit) break
    }
    const items = visible.slice(0, limit)
    return { items, next: visible.length > limit ? items.at(-1)?.id ?? null : null }
  }
  private evaluateRiskTier(operation: SystemOperation, actor: SystemActor, args: unknown): SystemActionRiskTier {
    const tier = operation.resolveRiskTier ? operation.resolveRiskTier(actor, args) : (operation.riskTier ?? 'medium')
    if (tier === 'low' || tier === 'medium' || tier === 'high') return tier
    return 'high'
  }
  private parse(operation: SystemOperation, raw: unknown): unknown {
    const result = operation.schema.safeParse(raw)
    if (!result.success) throw new SystemOperationRejected('INVALID_INPUT')
    return result.data
  }
  private frozen(operation: SystemOperation, args: unknown): unknown {
    const result = operation.frozenSchema?.safeParse(args)
    if (!result?.success || !isDeepStrictEqual(result.data, args)) throw new SystemOperationRejected('INVALID_INPUT')
    return args
  }
  async read(actor: SystemActor, id: string, raw: unknown): Promise<unknown> {
    const operation = await this.find(actor, id)
    if (operation.effect !== 'read' || !operation.read) throw new SystemOperationRejected('INVALID_INPUT')
    const args = this.parse(operation, raw)
    await operation.authorize(actor, args)
    return operation.read(actor, args)
  }
  /** Fresh permission and input validation also precede an owner-only idempotent receipt replay. */
  async authorizePreparation(actor: SystemActor, id: string, raw: unknown): Promise<{ riskTier: SystemActionRiskTier }> {
    const operation = await this.find(actor, id)
    if (operation.effect !== 'write') throw new SystemOperationRejected('INVALID_INPUT')
    const args = this.parse(operation, raw)
    await operation.authorize(actor, args)
    return { riskTier: this.evaluateRiskTier(operation, actor, args) }
  }
  async prepare(actor: SystemActor, id: string, raw: unknown): Promise<{ operation: SystemOperationDescriptor; prepared: PreparedOperation; riskTier: SystemActionRiskTier }> {
    const operation = await this.find(actor, id)
    if (operation.effect !== 'write' || !operation.prepare) throw new SystemOperationRejected('INVALID_INPUT')
    const args = this.parse(operation, raw)
    await operation.authorize(actor, args)
    const resolvedTier = this.evaluateRiskTier(operation, actor, args)
    const prepared = await operation.prepare(actor, args)
    this.frozen(operation, prepared.args)
    const effectiveTier: SystemActionRiskTier = prepared.preview.destructive ? 'high' : resolvedTier
    const preview: SystemActionPreview = { ...prepared.preview, riskTier: effectiveTier }
    const { version, title, topic, effect, executor, input } = operation
    return { operation: { id, version, title, topic, effect, executor, riskTier: effectiveTier, input }, prepared: { ...prepared, preview }, riskTier: effectiveTier }
  }
  async execute(actor: SystemActor, execution: SystemActionExecution): Promise<SystemActionResult> {
    if (actor.userId !== execution.userId) throw new SystemOperationRejected('FORBIDDEN')
    const operation = await this.find(actor, execution.operationId)
    if (operation.effect !== 'write' || !operation.execute || !operation.authorizeExecution || operation.version !== execution.operationVersion) throw new SystemOperationRejected('CONFLICT')
    const args = this.frozen(operation, execution.args)
    const frozenExecution = { ...execution, args }
    await operation.authorizeExecution(actor, frozenExecution)
    return operation.execute(actor, frozenExecution)
  }
}
