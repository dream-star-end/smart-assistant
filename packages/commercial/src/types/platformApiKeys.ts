import type { PoolOutcome } from './poolOutcome.js'

export interface SelectedApiKey {
  service: string
  memberId: string
  apiKey: string
}

interface Selection {
  shouldQuery(service: string): boolean
  hasMembers(service: string): boolean
  selectKey(service: string, sticky: string, excludeMemberId?: string): Promise<SelectedApiKey | null>
  reportOutcome(memberId: string, outcome: PoolOutcome): Promise<void>
}

// Null is exactly the cold-start state (no process snapshot yet). Publish before installing
// any snapshot, including fixtures; no consumer owns copies of keys, statuses or cooldowns.
let selection: Readonly<Selection> | undefined
export function publishApiKeySelection(binding: Selection): void {
  if (selection && selection !== binding) throw new Error('PLATFORM_KEY_SELECTION_ALREADY_BOUND')
  selection = Object.freeze(binding)
}

export function currentApiKeySelection(): Readonly<Selection> | undefined {
  return selection
}

export function requireApiKeySelection(): Readonly<Selection> {
  if (!selection) throw new Error('PLATFORM_KEY_SELECTION_UNCONFIGURED')
  return selection
}
