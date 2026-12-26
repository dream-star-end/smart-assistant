import { actionPolicySettings, usesLiveSettings } from './settings/sessionPolicy.js'
import { statSync } from 'node:fs'
import type { ActionPolicyRequest, ActionPolicyEvaluation } from '@openclaude/protocol'
import { runtimeConfigClient } from './runtimeConfigClient.js'
import {
  ACTION_POLICY_ENABLED_ENV, loadActionPolicy, resolveActionPolicyPath, evaluateActionPolicy,
  type AiReviewHook, type LoadedActionPolicy,
} from './execEnv/actionPolicyEngine.js'

export {
  ACTION_POLICY_FILENAME,
  ACTION_POLICY_PATH_ENV,
  ACTION_POLICY_ENABLED_ENV,
  isWeakModelId,
  isVerifiedStrongReviewModel,
  resolveActionPolicyPath,
  type LoadedActionPolicy,
  loadActionPolicy,
  matchActionPolicyRule,
  type AiReviewContext,
  type AiReviewHookResponse,
  type AiReviewHook,
  type EvaluateActionPolicyOptions,
  resolveAiReviewModel,
  evaluateActionPolicyStatic,
  evaluateActionPolicy,
} from './execEnv/actionPolicyEngine.js'

export function isActionPolicyEnabled(env?: NodeJS.ProcessEnv): boolean {
  if (usesLiveSettings(env)) {
    const hot = runtimeConfigClient.getRuntimeValue(ACTION_POLICY_ENABLED_ENV)
    if (typeof hot === 'boolean') return hot
    if (typeof hot === 'string' && hot.trim() !== '') {
      const normalized = hot.trim().toLowerCase()
      return !(normalized === 'off' || normalized === '0' || normalized === 'false')
    }
  }
  const raw = ((env ?? actionPolicySettings())[ACTION_POLICY_ENABLED_ENV] ?? 'on').trim().toLowerCase()
  return !(raw === 'off' || raw === '0' || raw === 'false')
}

export interface ActionPolicyEngine {
  readonly policyPath: string
  getLoadedPolicy(): LoadedActionPolicy
  reload(): LoadedActionPolicy
  evaluate(
    request: ActionPolicyRequest,
    overrides?: { mainModel?: string; aiReviewHook?: AiReviewHook },
  ): Promise<ActionPolicyEvaluation>
}

export function createActionPolicyEngine(opts?: {
  policyPath?: string
  env?: NodeJS.ProcessEnv
  defaultMainModel?: string
  trustedStrongModels?: readonly string[]
  aiReviewHook?: AiReviewHook
  invalidConfigFallback?: 'human_approval' | 'deny'
  onWarn?: (message: string) => void
}): ActionPolicyEngine {
  const policyPath = resolveActionPolicyPath(opts?.policyPath, opts?.env)
  let cachedMtimeMs: number | null | undefined = undefined
  let cachedLoaded: LoadedActionPolicy | null = null

  function currentMtimeMs(): number | null {
    try {
      return statSync(policyPath).mtimeMs
    } catch {
      return null
    }
  }

  function loadFresh(): LoadedActionPolicy {
    cachedMtimeMs = currentMtimeMs()
    cachedLoaded = loadActionPolicy({
      policyPath,
      env: opts?.env,
      onWarn: opts?.onWarn,
    })
    return cachedLoaded
  }

  return {
    policyPath,
    getLoadedPolicy(): LoadedActionPolicy {
      const mtime = currentMtimeMs()
      if (cachedLoaded && mtime === cachedMtimeMs) return cachedLoaded
      return loadFresh()
    },
    reload(): LoadedActionPolicy {
      return loadFresh()
    },
    async evaluate(request, overrides) {
      const loaded = this.getLoadedPolicy()
      return evaluateActionPolicy(request, {
        loaded,
        mainModel: overrides?.mainModel ?? opts?.defaultMainModel,
        trustedStrongModels: opts?.trustedStrongModels,
        aiReviewHook: overrides?.aiReviewHook ?? opts?.aiReviewHook,
        invalidConfigFallback: opts?.invalidConfigFallback,
        onWarn: opts?.onWarn,
      })
    },
  }
}
