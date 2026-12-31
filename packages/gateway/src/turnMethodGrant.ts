import * as storage from '@openclaude/storage'
import type { SkillMaintenanceGrant } from './contracts/skillMaintenance.js'
import { contextAuthorities } from './contextAuthority.js'
import { bindProjectReader, projectPromptDb } from './context/projectResolution.js'
import { mayProjectPersonalHints } from './engine/memoryPromptPolicy.js'
import { createLogger } from './logger.js'
import { fetchMasterAutoDreamScopesChecked } from './ocDreamScopeClient.js'
import { runtimeConfigClient } from './runtimeConfigClient.js'
import { contextFeature } from './settings/contextGovernance.js'
import { canRecordFeedback, feedbackScope, sourcePeers, stillPersonal } from './taskFeedbackScope.js'

const log = createLogger({ module: 'skillMaintenance' })
const { isProjectContextRuntimeEnabled } = bindProjectReader(storage, runtimeConfigClient)

/** Resolve only the admitted Web DM. Project identity and source are owned by
 * this live attempt, never by the method proposal or the MCP environment. */
function bindProject(generation: string): NonNullable<SkillMaintenanceGrant['project']> {
  return (session, current) => {
    const s = feedbackScope(session)
    const board = s?.board
    const chat = s?.chat
    const key = session.sessionKey
    if (!s || !board || !chat || !storage.BOARD_PROJECT_ID_RE.test(board) ||
        (session.frozenProjectContext && session.frozenProjectContext.boardProjectId !== board) ||
        key !== `agent:main:webchat:dm:${s.peer}`) return
    const authority = contextAuthorities.mintTurn(key)?.authority
    if (!authority || authority.domainId !== s.owner || !authority.memoryPolicy.allowed ||
        authority.effectiveAgentId !== 'main' || authority.mode !== 'legacy' || authority.revoked ||
        !contextAuthorities.activeTurns('main').some(t => t.sessionId === key && t.chatProjectId === chat)) return
    const live = () => current() && stillPersonal(s) && isProjectContextRuntimeEnabled() &&
      mayProjectPersonalHints('main', key, s.revision)
    if (!live()) return
    const scope: storage.ProjectMethodScope = {
      owner: s.owner, board, chat, source: s.session, generation,
      current: live,
      async confirm(origins) {
        const peers = await sourcePeers(s, new Set(origins), 0)
        if (!live()) return
        const binding = await fetchMasterAutoDreamScopesChecked([...peers.values()], s.owner)
        if (!binding || !live() || binding.get(s.peer)?.boardProjectId !== board) return
        const db = await projectPromptDb()
        if (!live() || !db.prepare('SELECT 1 FROM tb_project WHERE id=? AND archived_at IS NULL').get(board)) return
        return new Set([...peers].filter(([, peer]) => binding.get(peer)?.boardProjectId === board).map(([id]) => id))
      },
    }
    return {
      // Finalization checks the attempt before normal turn.end(); after that
      // the queued publish still verifies consent, owner and origin bindings.
      active: () => !authority.revoked && live(),
      async read(kind, value) {
        // A long-running turn can outlive one read lease. Renew only while
        // the same turn and identity epoch still own the admitted scope.
        const lease = contextAuthorities.mintTurn(key)?.authority
        if (!lease || authority.revoked || lease.turnId !== authority.turnId ||
            lease.authorityEpoch !== authority.authorityEpoch || lease.expiresAt <= Date.now()) return
        const text = await storage.readProjectMethods(scope, kind, value)
        return lease.revoked || lease.expiresAt <= Date.now() ? undefined : text
      },
      publish: (p, startedAt) => storage.maintainProjectMethod(scope, p, startedAt),
    }
  }
}

export function maintenanceGrant(generation: string): SkillMaintenanceGrant {
  return {
    generation, validate: storage.validMethod, maintain: storage.maintainPersonalSkill,
    ...(contextFeature('memory53Methods') ? { project: bindProject(generation), allowRecovery: true } : { allowRecovery: false }),
    async privateAllowed(session) {
      if (!storage.isPersonalMemoryRuntime()) return true
      const scope = feedbackScope(session)
      // An unbound first frame may have become a project before terminal
      // delivery. Never let that race silently promote a project procedure.
      return !!scope && !scope.board && !scope.chat && stillPersonal(scope) && await canRecordFeedback(scope)
    },
    observe(stage, project) {
      log.info('skill_maintenance', { stage, project })
    },
  }
}
