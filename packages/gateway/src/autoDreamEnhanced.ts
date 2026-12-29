/**
 * The ordinary extractor remains a hermetic CCB call. Only trusted, single-domain
 * L2 jobs opt into the new path. No tool, role, model override or provider secret
 * crosses this interface; the master owns the paid, single-shot execution.
 */
import Ajv2020 from 'ajv/dist/2020.js'
import { UndispatchedConsolidation } from './autoDreamDeferred.js'
import type { AutoDreamModelRun } from './autoDream.js'
import { AutoDreamOptimizerClient } from './autoDreamOptimizerClient.js'
import { AutoDreamPolicyClient } from './autoDreamPolicy.js'
import { L2_MEMORY_MERGE_SCHEMA, L2_OVERSIZED_DISTILL_SCHEMA } from './autoDreamSemanticConsolidator.js'

type Phase = 'organize' | 'synthesize' | 'resolve'
type EnhancedReply = { deferred: true } | { proposal: unknown }
interface EnhancedDeps {
  policy: Pick<AutoDreamPolicyClient, 'get'>
  run: (call: { attemptId: string; phase: Phase; evidence: unknown; authorizationEpoch?: string }, signal?: AbortSignal) => Promise<EnhancedReply>
}

const validator = new Ajv2020({ strict: false, allErrors: false, validateFormats: false })

/** null means ordinary CCB is allowed. A timeout or ambiguous outcome must NOT
 * trigger a second paid call. Skills and raw session excerpts stay on CCB. */
export async function tryEnhancedConsolidation(
  input: AutoDreamModelRun,
  deps?: EnhancedDeps,
): Promise<string | null> {
  const { enhanced, memoryJob, outputSchema, signal } = input
  if (!enhanced || !memoryJob || memoryJob === 'extract') return null
  if (outputSchema !== L2_MEMORY_MERGE_SCHEMA && outputSchema !== L2_OVERSIZED_DISTILL_SCHEMA) return null
  if ((memoryJob === 'organize' && outputSchema !== L2_OVERSIZED_DISTILL_SCHEMA) ||
      (memoryJob === 'synthesize' && outputSchema !== L2_MEMORY_MERGE_SCHEMA)) {
    throw new Error('AUTO_DREAM_INVALID_PHASE')
  }
  if (!input.evidence || (Array.isArray(input.evidence) !== (outputSchema === L2_MEMORY_MERGE_SCHEMA))) {
    throw new Error('AUTO_DREAM_INVALID_EVIDENCE')
  }
  const policy = deps?.policy ?? new AutoDreamPolicyClient()
  const verify = async () => {
    signal?.throwIfAborted()
    const current = await policy.get({ fresh: true })
    if (!current?.enabled || !current.enhanced || current.mode !== 'legacy_memory_v1' ||
        current.modelId !== input.model || current.authorizationEpoch !== input.authorizationEpoch) throw new Error('AUTO_DREAM_ENHANCED_REVOKED')
    signal?.throwIfAborted()
  }
  const validate = validator.compile(outputSchema)
  await verify()
  const call = {
    attemptId: input.attemptId, phase: memoryJob,
    evidence: input.evidence,
    ...(input.authorizationEpoch ? { authorizationEpoch: input.authorizationEpoch } : {}),
  }
  const result = deps ? await deps.run(call, signal)
    : await new AutoDreamOptimizerClient().consolidate(call, signal)
  await verify()
  if ('deferred' in result) {
    if (result.deferred !== true || 'proposal' in result)
      throw new Error('AUTO_DREAM_INVALID_ENHANCED_RESPONSE')
    if (memoryJob === 'organize') return null
    throw new UndispatchedConsolidation()
  }
  // Schema identity is pinned above. No compilation of caller/model-provided data.
  // The semantic consolidator independently checks sources, hashes and expiry.
  if (!validate(result.proposal)) throw new Error('AUTO_DREAM_INVALID_ENHANCED_PROPOSAL')
  return JSON.stringify(result.proposal)
}

/** Decide once at the owning service. Only an explicit null permits the
 * ordinary runner; rejection and ambiguous outcomes must propagate. */
export function withEnhancedConsolidation(
  ordinary: (input: AutoDreamModelRun) => Promise<string>,
  deps?: EnhancedDeps,
) {
  return async (input: AutoDreamModelRun): Promise<string> => {
    if (input.enhanced) {
      const result = await tryEnhancedConsolidation(input, deps)
      if (result !== null) return result
    }
    return ordinary(input)
  }
}
