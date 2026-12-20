/**
 * Selfhost uid-volume collaboration config. Atomic CAS file; no prefs/PG.
 * Corrupt reads fail closed and never overwrite the original file.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { isRecord } from '@openclaude/kernel'
import { acquireKernelFileLock, paths } from '@openclaude/storage'
import {
  type CollaborationMode,
  type CursorContextTier,
  type PlatformReasoningEffort,
  type ServiceTier,
  collabConfigVersionOf,
  isCanonicalSessionId,
  isCollaborationMode,
  isCursorContextTier,
  isServiceTier,
  parsePlatformReasoningEffort,
} from '@openclaude/protocol'
import {
  CCB_ADVISOR_PROFILE_VERSION,
  parseProvenCcbModels,
  type ProvenCcbAdvisorModel,
} from './advisorMode.js'

export const COLLAB_CONFIG_FORMAT = 1 as const

export type SessionCollabConfig = {
  mode: CollaborationMode
  advisorModel: string | null
  updatedAt: number
}

// Picker intent only. Each turn still goes through the existing model capability
// and consent checks. A missing effort inherits; null explicitly resets it.
export type SessionEngineOptions = {
  effort?: PlatformReasoningEffort | 'ultra' | null
  contextTier?: CursorContextTier
  serviceTier?: ServiceTier | null
  swarmAllowCrossFamily?: boolean
}

function parseEngineOptions(raw: unknown): SessionEngineOptions | undefined {
  if (!isRecord(raw)) return undefined
  const patch: SessionEngineOptions = {}
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'effort') {
      const effort = value === null || value === 'ultra' ? value : parsePlatformReasoningEffort(value)
      if (effort === undefined || effort !== value) return undefined
      patch.effort = effort
    } else if (key === 'contextTier' && isCursorContextTier(value)) {
      patch.contextTier = value
    } else if (key === 'serviceTier' && (value === null || isServiceTier(value))) {
      patch.serviceTier = value
    } else if (key === 'swarmAllowCrossFamily' && typeof value === 'boolean') {
      patch.swarmAllowCrossFamily = value
    } else {
      return undefined
    }
  }
  return Object.keys(patch).length ? patch : undefined
}

export type CollaborationConfigDoc = {
  format: typeof COLLAB_CONFIG_FORMAT
  rev: number
  defaultMode: CollaborationMode
  defaultAdvisorModel: string | null
  provenEngines: string[]
  provenCcbModels: ProvenCcbAdvisorModel[]
  sessions: Record<string, SessionCollabConfig>
  // Separate from sessions: changing speed must not pin an inherited collaboration mode.
  engineOptionsBySession?: Record<string, SessionEngineOptions>
}

export class CollaborationConfigError extends Error {
  constructor(
    readonly code: 'CORRUPT' | 'CAS' | 'VALIDATION',
    message: string,
  ) {
    super(message)
    this.name = 'CollaborationConfigError'
  }
}

const EMPTY: CollaborationConfigDoc = {
  format: COLLAB_CONFIG_FORMAT,
  rev: 0,
  defaultMode: 'solo',
  defaultAdvisorModel: null,
  provenEngines: [],
  provenCcbModels: [],
  sessions: {},
}

export function emptyCollaborationConfig(): CollaborationConfigDoc {
  return structuredClone(EMPTY)
}

function isSessionId(value: string): boolean {
  return /^[A-Za-z0-9:_-]{1,128}$/.test(value)
}

export function parseCollaborationConfigDoc(raw: unknown): CollaborationConfigDoc {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CollaborationConfigError('CORRUPT', 'collaboration config is not an object')
  }
  const rec = raw as Record<string, unknown>
  if (rec.format !== COLLAB_CONFIG_FORMAT) {
    throw new CollaborationConfigError('CORRUPT', 'unsupported collaboration config format')
  }
  if (!Number.isInteger(rec.rev) || (rec.rev as number) < 0) {
    throw new CollaborationConfigError('CORRUPT', 'collaboration config rev invalid')
  }
  if (!isCollaborationMode(rec.defaultMode)) {
    throw new CollaborationConfigError('CORRUPT', 'defaultMode invalid')
  }
  const defaultAdvisorModel =
    rec.defaultAdvisorModel === null || rec.defaultAdvisorModel === undefined
      ? null
      : typeof rec.defaultAdvisorModel === 'string' && rec.defaultAdvisorModel.length <= 64
        ? rec.defaultAdvisorModel
        : (() => {
            throw new CollaborationConfigError('CORRUPT', 'defaultAdvisorModel invalid')
          })()
  const sessionsIn = rec.sessions
  if (!sessionsIn || typeof sessionsIn !== 'object' || Array.isArray(sessionsIn)) {
    throw new CollaborationConfigError('CORRUPT', 'sessions map invalid')
  }
  const sessions: Record<string, SessionCollabConfig> = {}
  for (const [id, value] of Object.entries(sessionsIn as Record<string, unknown>)) {
    if (!isSessionId(id)) throw new CollaborationConfigError('CORRUPT', `session id invalid: ${id}`)
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new CollaborationConfigError('CORRUPT', `session ${id} invalid`)
    }
    const row = value as Record<string, unknown>
    if (!isCollaborationMode(row.mode)) {
      throw new CollaborationConfigError('CORRUPT', `session ${id} mode invalid`)
    }
    const advisorModel =
      row.advisorModel === null || row.advisorModel === undefined
        ? null
        : typeof row.advisorModel === 'string'
          ? row.advisorModel
          : (() => {
              throw new CollaborationConfigError('CORRUPT', `session ${id} advisorModel invalid`)
            })()
    if (typeof row.updatedAt !== 'number' || !Number.isFinite(row.updatedAt)) {
      throw new CollaborationConfigError('CORRUPT', `session ${id} updatedAt invalid`)
    }
    sessions[id] = { mode: row.mode, advisorModel, updatedAt: row.updatedAt }
  }
  const provenRaw = rec.provenEngines
  const provenEngines: string[] = []
  if (provenRaw !== undefined && provenRaw !== null) {
    if (!Array.isArray(provenRaw)) {
      throw new CollaborationConfigError('CORRUPT', 'provenEngines invalid')
    }
    for (const item of provenRaw) {
      if (typeof item !== 'string' || !item.trim() || item.length > 32) {
        throw new CollaborationConfigError('CORRUPT', 'provenEngines invalid')
      }
      provenEngines.push(item.trim())
    }
  }
  let provenCcbModels: ProvenCcbAdvisorModel[]
  try {
    provenCcbModels = parseProvenCcbModels(rec.provenCcbModels)
  } catch {
    throw new CollaborationConfigError('CORRUPT', 'provenCcbModels invalid')
  }
  // A bad optional row must not prevent reading the collaboration config.
  const options = isRecord(rec.engineOptionsBySession)
    ? Object.fromEntries(Object.entries(rec.engineOptionsBySession).flatMap(([id, value]) => {
        const row = parseEngineOptions(value)
        return row && isCanonicalSessionId(id) ? [[id, row] as const] : []
      }))
    : undefined
  return {
    format: COLLAB_CONFIG_FORMAT,
    rev: rec.rev as number,
    defaultMode: rec.defaultMode,
    defaultAdvisorModel,
    provenEngines,
    provenCcbModels,
    sessions,
    ...(options ? { engineOptionsBySession: options } : {}),
  }
}

export function resolveSessionEngineOptions(doc: CollaborationConfigDoc, id: string): SessionEngineOptions {
  const options = doc.engineOptionsBySession
  return options && Object.hasOwn(options, id) ? options[id] : {}
}

export function resolveSessionCollab(
  doc: CollaborationConfigDoc,
  sessionId: string | undefined,
): { mode: CollaborationMode; advisorModel: string | null; configVersion: string; source: 'session' | 'default' } {
  if (sessionId && doc.sessions[sessionId]) {
    const row = doc.sessions[sessionId]
    const advisorModel = row.mode === 'advisor' ? row.advisorModel : null
    return {
      mode: row.mode,
      advisorModel,
      configVersion: collabConfigVersionOf({ mode: row.mode, advisorModel }),
      source: 'session',
    }
  }
  const defaultAdvisorModel = doc.defaultMode === 'advisor' ? doc.defaultAdvisorModel : null
  return {
    mode: doc.defaultMode,
    advisorModel: defaultAdvisorModel,
    configVersion: collabConfigVersionOf({
      mode: doc.defaultMode,
      advisorModel: defaultAdvisorModel,
    }),
    source: 'default',
  }
}

export class AdvisorConfigStore {
  constructor(
    private readonly filePath = paths.collaborationConfig,
    private readonly lockPath = `${filePath}.lock`,
  ) {}

  read(): CollaborationConfigDoc {
    let text: string
    try {
      text = readFileSync(this.filePath, 'utf8')
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return emptyCollaborationConfig()
      throw new CollaborationConfigError('CORRUPT', `cannot read collaboration config: ${String(err)}`)
    }
    try {
      return parseCollaborationConfigDoc(JSON.parse(text))
    } catch (err) {
      if (err instanceof CollaborationConfigError) throw err
      throw new CollaborationConfigError('CORRUPT', 'collaboration config JSON invalid')
    }
  }

  private async mutate(
    expectedRev: number | undefined,
    fn: (doc: CollaborationConfigDoc) => CollaborationConfigDoc,
    scope: 'collaboration' | 'engineOptions' = 'collaboration',
  ): Promise<CollaborationConfigDoc> {
    mkdirSync(dirname(this.filePath), { recursive: true })
    const lock = await acquireKernelFileLock(this.lockPath, 8_000)
    try {
      const current = this.read()
      if (expectedRev !== undefined && current.rev !== expectedRev) {
        throw new CollaborationConfigError(
          'CAS',
          `collaboration config rev ${current.rev} != expected ${expectedRev}`,
        )
      }
      const next = fn(structuredClone(current))
      next.format = COLLAB_CONFIG_FORMAT
      next.rev = scope === 'engineOptions' ? current.rev : current.rev + 1
      parseCollaborationConfigDoc(next)
      const tmp = `${this.filePath}.${process.pid}.tmp`
      writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
      renameSync(tmp, this.filePath)
      return next
    } finally {
      await lock.release()
    }
  }

  async patchEngineOptions(sessionId: string, raw: unknown): Promise<SessionEngineOptions> {
    const patch = parseEngineOptions(raw)
    if (!isCanonicalSessionId(sessionId) || !patch) {
      throw new CollaborationConfigError('VALIDATION', 'sessionId and a valid non-empty engineOptions patch required')
    }
    // Read and merge under the same lock as collaboration writes. Other tabs
    // may have changed individual fields since the picker loaded.
    const next = await this.mutate(undefined, (doc) => {
      doc.engineOptionsBySession = {
        ...doc.engineOptionsBySession,
        [sessionId]: { ...resolveSessionEngineOptions(doc, sessionId), ...patch },
      }
      return doc
    }, 'engineOptions')
    return resolveSessionEngineOptions(next, sessionId)
  }

  async putSession(
    sessionId: string,
    value: { mode: CollaborationMode; advisorModel: string | null },
    expectedRev?: number,
  ): Promise<CollaborationConfigDoc> {
    if (!isSessionId(sessionId)) {
      throw new CollaborationConfigError('VALIDATION', 'session id invalid')
    }
    if (!isCollaborationMode(value.mode)) {
      throw new CollaborationConfigError('VALIDATION', 'mode invalid')
    }
    return this.mutate(expectedRev, (doc) => {
      doc.sessions[sessionId] = {
        mode: value.mode,
        advisorModel: value.mode === 'advisor' ? value.advisorModel : null,
        updatedAt: Date.now(),
      }
      return doc
    })
  }

  async deleteSession(sessionId: string): Promise<CollaborationConfigDoc> {
    return this.mutate(undefined, (doc) => {
      delete doc.sessions[sessionId]
      if (doc.engineOptionsBySession) delete doc.engineOptionsBySession[sessionId]
      return doc
    })
  }

  async putDefault(
    value: { mode: CollaborationMode; advisorModel: string | null },
    expectedRev?: number,
  ): Promise<CollaborationConfigDoc> {
    if (!isCollaborationMode(value.mode)) {
      throw new CollaborationConfigError('VALIDATION', 'mode invalid')
    }
    return this.mutate(expectedRev, (doc) => {
      doc.defaultMode = value.mode
      doc.defaultAdvisorModel = value.mode === 'advisor' ? value.advisorModel : null
      return doc
    })
  }

  /**
   * One CAS write. Session save is never replaced by asDefault.
   * asDefault / missing sessionId updates the user default.
   */
  async putIntent(input: {
    sessionId?: string
    asDefault?: boolean
    mode: CollaborationMode
    advisorModel: string | null
    expectedRev?: number
  }): Promise<CollaborationConfigDoc> {
    if (input.sessionId && !isSessionId(input.sessionId)) {
      throw new CollaborationConfigError('VALIDATION', 'session id invalid')
    }
    if (!isCollaborationMode(input.mode)) {
      throw new CollaborationConfigError('VALIDATION', 'mode invalid')
    }
    if (!input.sessionId && input.asDefault !== true) {
      throw new CollaborationConfigError(
        'VALIDATION',
        'asDefault or sessionId required; refusing to write the user default',
      )
    }
    const writeSession = Boolean(input.sessionId)
    const writeDefault = input.asDefault === true
    return this.mutate(input.expectedRev, (doc) => {
      if (writeSession && input.sessionId) {
        doc.sessions[input.sessionId] = {
          mode: input.mode,
          advisorModel: input.mode === 'advisor' ? input.advisorModel : null,
          updatedAt: Date.now(),
        }
      }
      if (writeDefault) {
        doc.defaultMode = input.mode
        doc.defaultAdvisorModel = input.mode === 'advisor' ? input.advisorModel : null
      }
      return doc
    })
  }

  async markEngineProven(engine: string): Promise<CollaborationConfigDoc> {
    const id = engine.trim()
    if (!id) throw new CollaborationConfigError('VALIDATION', 'engine invalid')
    if (id === 'ccb') {
      throw new CollaborationConfigError('VALIDATION', 'ccb advisors must be marked per model/provider')
    }
    return this.mutate(undefined, (doc) => {
      if (!doc.provenEngines.includes(id)) doc.provenEngines = [...doc.provenEngines, id]
      return doc
    })
  }

  async markProvenCcbModel(input: {
    modelId: string
    providerId: string
    profileVersion?: string
  }): Promise<CollaborationConfigDoc> {
    const modelId = input.modelId.trim()
    const providerId = input.providerId.trim()
    const profileVersion = input.profileVersion ?? CCB_ADVISOR_PROFILE_VERSION
    if (!modelId || !providerId) {
      throw new CollaborationConfigError('VALIDATION', 'ccb advisor model/provider invalid')
    }
    if (profileVersion !== CCB_ADVISOR_PROFILE_VERSION) {
      throw new CollaborationConfigError('VALIDATION', 'ccb advisor profileVersion invalid')
    }
    return this.mutate(undefined, (doc) => {
      const exists = doc.provenCcbModels.some(
        (row) =>
          row.modelId === modelId &&
          row.providerId === providerId &&
          row.profileVersion === CCB_ADVISOR_PROFILE_VERSION,
      )
      if (!exists) {
        doc.provenCcbModels = [
          ...doc.provenCcbModels,
          { modelId, providerId, profileVersion: CCB_ADVISOR_PROFILE_VERSION },
        ]
      }
      return doc
    })
  }
}
