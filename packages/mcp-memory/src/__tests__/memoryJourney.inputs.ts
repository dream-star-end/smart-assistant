// Synthetic, chronological events. Only this side is visible during retrieval.
export type Scope = 'personal' | 'alpha' | 'beta'

export type Change =
  | { op: 'write'; file: string; text: string; expires?: string }
  | { op: 'remove'; file: string }

export interface ReadTurn {
  id: string
  scope: Scope
  changes?: Change[]
  subject: string
  fields: string[]
  ignore?: boolean
  today?: string
}

const report = { subject: '海风周报', fields: ['语言'] }
const delivery = { ...report, fields: ['语言', '版式'] }

export const turns: ReadTurn[] = [
  { id: 'empty', scope: 'personal', ...report },
  {
    id: 'saved', scope: 'personal', ...report,
    changes: [{ op: 'write', file: 'language.md', text: '海风周报。语言：中文。' }],
  },
  {
    id: 'noise', scope: 'personal', ...report,
    changes: [
      { op: 'write', file: 'press.md', text: '海风快讯。语言：俄文。' },
      { op: 'write', file: 'other.md', text: '设备周报。语言：德文。' },
    ],
  },
  {
    id: 'combine', scope: 'personal', ...delivery,
    changes: [{ op: 'write', file: 'format.md', text: '海风周报。版式：三栏。' }],
  },
  {
    id: 'corrected', scope: 'personal', ...delivery,
    changes: [{ op: 'write', file: 'language.md', text: '海风周报。语言：英文。' }],
  },
  { id: 'ignore', scope: 'personal', ...delivery, ignore: true },
  { id: 'resume', scope: 'personal', ...delivery },
  {
    id: 'alpha', scope: 'alpha', ...report,
    changes: [{ op: 'write', file: 'local.md', text: '海风周报。语言：日文。' }],
  },
  { id: 'no-inheritance', scope: 'beta', ...report },
  {
    id: 'beta', scope: 'beta', ...report,
    changes: [{ op: 'write', file: 'local.md', text: '海风周报。语言：法文。' }],
  },
  {
    id: 'edit-alpha', scope: 'alpha', ...report,
    changes: [{ op: 'write', file: 'local.md', text: '海风周报。语言：韩文。' }],
  },
  { id: 'ignore-alpha', scope: 'alpha', ...report, ignore: true },
  { id: 'beta-stable', scope: 'beta', ...report },
  {
    id: 'remove-alpha', scope: 'alpha', ...report,
    changes: [{ op: 'remove', file: 'local.md' }],
  },
  { id: 'personal-stable', scope: 'personal', ...delivery },
  {
    id: 'withdrawn', scope: 'personal', ...delivery,
    changes: [{ op: 'remove', file: 'language.md' }],
  },
  { id: 'unknown', scope: 'personal', subject: '冰川勘测', fields: ['日期'] },
  {
    id: 'last-day', scope: 'personal', subject: '书签配色', fields: ['色彩'], today: '2026-05-03',
    changes: [{ op: 'write', file: 'color.md', text: '书签配色。色彩：靛蓝。', expires: '2026-05-03' }],
  },
  { id: 'expired', scope: 'personal', subject: '书签配色', fields: ['色彩'], today: '2026-05-04' },
]

// Axis 1 = business time; axis 2 = what the system had been told by that point.
export const recordChanges = [
  { value: '春季版', validFrom: 1, recordedAt: 1, sourceRef: 'brief-1' },
  { value: '夏季版', validFrom: 5, recordedAt: 10, sourceRef: 'brief-2' },
]
export const historicalReads = [
  { id: 'before-start', validAt: 0, recordedAt: 12 },
  { id: 'known-then', validAt: 7, recordedAt: 7 },
  { id: 'known-later', validAt: 7, recordedAt: 12 },
  { id: 'effective-boundary', validAt: 5, recordedAt: 10 },
  { id: 'before-effective', validAt: 4, recordedAt: 12 },
]
