import { createHash } from 'node:crypto'
import { paths } from '@openclaude/storage/paths'
import type { CodexLaunchOverridesContext } from './codexLaunchOverrides.js'
import { getPlatformPrompt } from './promptPlatformBundle.js'
import { applyPromptFreeze, recordPromptFreezeEvalEvent, resolvePromptFreezeMode } from './promptFreeze.js'
import { resolvePromptUserRole, type PromptContextResult } from './promptSlotTypesAndBudget.js'

export interface LaunchSelection {
  ctx: CodexLaunchOverridesContext
  cacheLayout: 'static-first'
  progressive: boolean
  assistantOrchestrator: boolean
  availableMcpTools: readonly string[]
  fallbackPreamble: string
  onFreezeError: () => void
}

/** No policy means the adapter uses its freshly built slots without a static
 * preamble. The Codex profile resolves the live bundle before hashing inputs. */
export function selectLaunchPrompt(fresh: PromptContextResult, selection?: LaunchSelection) {
  if (!selection) return { platform: fresh, preamble: '' }
  const { ctx, cacheLayout, progressive, assistantOrchestrator, availableMcpTools } = selection
  const preamble = assistantOrchestrator ? '' : getPlatformPrompt('codex-preamble', selection.fallbackPreamble)
  let platformResult = fresh
  if (progressive && ctx.sessionKey) {
    try {
      const home = ctx.openclaudeHome || paths.home
      const mode = resolvePromptFreezeMode(home)
      if (mode !== 'off') {
        // Explicit intent invalidates immediately. Never key on spawn paths,
        // volatile environment probes, directory contents or usage rankings.
        const inputs = {
          profile: 'codex-static-first-v1', agentId: ctx.agentId, model: ctx.model,
          provider: ctx.provider ?? 'codex-native', effortLevel: ctx.effortLevel,
          cacheLayout, progressive, readOnly: !!ctx.readOnly, assistantOrchestrator, availableMcpTools,
          promptPolicyFingerprint: fresh.promptPolicyFingerprint,
          intelligentUiApplied: fresh.intelligentUi ?? false,
          projectId: fresh.boundProjectId ?? ctx.projectId,
          frozen: fresh.frozenProjectContext, repo: ctx.repoSnapshot, cwd: ctx.cwd,
          identity: ctx.identityCompat?.fingerprint, persona: ctx.persona, sessionId: ctx.sessionId,
          role: resolvePromptUserRole(), preamble,
        }
        const outcome = applyPromptFreeze({
          home, sessionKey: ctx.sessionKey, mode,
          inputsKey: createHash('sha256').update(JSON.stringify(inputs)).digest('hex'),
          fresh: { content: fresh.content, contentSha256: fresh.contentSha256,
            applied: fresh.applied, frozenProjectContext: fresh.frozenProjectContext },
        })
        platformResult = { ...fresh, ...outcome.chosen }
        recordPromptFreezeEvalEvent({ sessionKey: ctx.sessionKey, agentId: ctx.agentId, inputs, outcome })
      }
    } catch {
      selection.onFreezeError()
    }
  }
  return { platform: platformResult, preamble }
}
