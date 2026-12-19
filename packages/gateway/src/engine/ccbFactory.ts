/** Register after both classes initialize; the base adapter never imports its subclass. */
import { readFileSync } from 'node:fs'
import { SubprocessRunner } from '../subprocessRunner.js'
import { CcbAdapter } from './ccbAdapter.js'
import { registerEngine, registerEngineRemoteContext, type EngineCreateOpts } from './registry.js'

export function createCcbBackend(opts: EngineCreateOpts) {
  if (opts.executionBackend !== undefined) {
    throw new Error('CC5_BACKEND_RETIRED_USE_REMOTE_DRIVER_V4')
  }
  if (opts.cc5BridgePort) throw new Error('CC5_BACKEND_SCOPE_REQUIRED')
  return new CcbAdapter(opts)
}

registerEngine('ccb', createCcbBackend)

registerEngineRemoteContext('ccb', async ({ opts, supportsVision, promptPolicy, promptOnly }) => {
  const runner = new SubprocessRunner({
    ...opts,
    harness: 'official-cc',
    authorityEngine: 'ccb',
    boxResidentCc: true,
  })
  if (promptPolicy !== undefined) {
    runner.setPromptPrivacy(promptPolicy)
  }
  const { learning, profile, env, cleanup, refreshMcpCaller, refreshBrokerHook, revokeBrokerHook } =
    await runner.prepareRemoteToolContext({
      supportsVision,
      promptOnly,
    })
  const platformPrompt = learning.extraPromptFile
    ? readFileSync(learning.extraPromptFile, 'utf8')
    : ''
  if (promptOnly) {
    cleanup()
    return {
      profile,
      env,
      platformPrompt,
      promptCwd: profile.cwd,
      promptPolicyFingerprint: runner.promptPolicyFingerprint,
      promptIntelligentUi: runner.promptIntelligentUi,
      cleanup: () => {},
    }
  }
  return {
    profile,
    env,
    platformPrompt,
    promptCwd: profile.cwd,
    promptPolicyFingerprint: runner.promptPolicyFingerprint,
    promptIntelligentUi: runner.promptIntelligentUi,
    refreshMcpCaller,
    refreshBrokerHook,
    revokeBrokerHook,
    cleanup,
  }
})
