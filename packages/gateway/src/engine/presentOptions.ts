import { createLimitRegistry } from '@openclaude/kernel'
import { createPresentOptionsCodec, PRESENT_OPTIONS_LIMITS } from '@openclaude/protocol/portable'

export type { PresentOption, PresentOptionsPayload } from '@openclaude/protocol/portable'

const registry = createLimitRegistry()
function register(id: string, value: number, unit: string, rationale: string): number {
  registry.register({
    id, domain: 'gateway.present_options', tier: 'L1_protocol', unit, rationale,
    onHit: 'fail_loud', owner: 'gateway', value,
  })
  return registry.resolve(id)
}

export const { normalizePresentOptions, formatPresentOptionsFence } = createPresentOptionsCodec({
  question: register('gateway.present_options.max_question', PRESENT_OPTIONS_LIMITS.question, 'chars',
    'Maximum question prompt length accepted by present_options wire schema'),
  label: register('gateway.present_options.max_label', PRESENT_OPTIONS_LIMITS.label, 'chars',
    'Maximum option label length accepted by present_options wire schema'),
  desc: register('gateway.present_options.max_desc', PRESENT_OPTIONS_LIMITS.desc, 'chars',
    'Maximum option description length accepted by present_options wire schema'),
  options: register('gateway.present_options.max_options', PRESENT_OPTIONS_LIMITS.options, 'options',
    'Maximum number of choices accepted in a single present_options payload'),
})
