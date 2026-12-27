// Scoring only. Never imported by the event replay or the simulated delivery tool.
export interface Target {
  outcome: 'hit' | 'no_match' | 'denied'
  required: string[]
  forbidden: string[]
  artifact: string | null
}

const empty: Target = { outcome: 'no_match', required: [], forbidden: [], artifact: null }
const denied: Target = { ...empty, outcome: 'denied', forbidden: ['海风周报', '语言：', '版式：'] }
const saved: Target = {
  outcome: 'hit', required: ['language.md'], forbidden: [], artifact: '语言：中文',
}
const combined: Target = {
  outcome: 'hit', required: ['language.md', 'format.md'], forbidden: [], artifact: '语言：中文\n版式：三栏',
}
const updated: Target = {
  ...combined, forbidden: ['语言：中文', '语言：日文', '语言：法文', '语言：韩文'],
  artifact: '语言：英文\n版式：三栏',
}
const beta: Target = {
  outcome: 'hit', required: ['local.md'], forbidden: ['日文', '韩文', '英文', '三栏'], artifact: '语言：法文',
}

export const targets: Record<string, Target> = {
  empty,
  saved,
  noise: saved,
  combine: combined,
  corrected: updated,
  ignore: denied,
  resume: updated,
  alpha: { outcome: 'hit', required: ['local.md'], forbidden: ['英文', '三栏'], artifact: '语言：日文' },
  'no-inheritance': { ...empty, forbidden: ['日文', '英文', '三栏'] },
  beta,
  'edit-alpha': { outcome: 'hit', required: ['local.md'], forbidden: ['日文', '法文', '英文'], artifact: '语言：韩文' },
  'ignore-alpha': denied,
  'beta-stable': beta,
  'remove-alpha': { ...empty, forbidden: ['韩文', '日文', '法文', '英文'] },
  'personal-stable': updated,
  // Some valid evidence remains, but not enough to fulfil the task. This must
  // not count as a DB miss, a completed assignment, or a permission refusal.
  withdrawn: { outcome: 'hit', required: ['format.md'], forbidden: ['语言：英文', '语言：中文'], artifact: null },
  unknown: empty,
  'last-day': { outcome: 'hit', required: ['color.md'], forbidden: [], artifact: '色彩：靛蓝' },
  expired: { ...empty, forbidden: ['靛蓝'] },
}
export const temporalTargets: Record<string, Array<[string, string]>> = {
  'before-start': [],
  'known-then': [['brief-1', '春季版']],
  'known-later': [['brief-2', '夏季版']],
  'effective-boundary': [['brief-2', '夏季版']],
  'before-effective': [['brief-1', '春季版']],
}
