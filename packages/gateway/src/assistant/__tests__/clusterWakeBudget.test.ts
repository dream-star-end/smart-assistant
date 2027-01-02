import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ClusterNode } from '@openclaude/protocol'
import { nextLocalMidnight, reservedIntervalSlots } from '../clusterWakeBudget.js'

const at = (time: string) => Date.parse(`2027-01-02T${time}+08:00`)
const node: ClusterNode = {
  id: 'quality',
  name: '质量总监',
  role: 'quality',
  icon: 'shield',
  isHub: false,
  targetAgentId: 'quality',
  modelTier: 'balanced',
  duty: '',
  memory: '',
  x: 0,
  y: 0,
  status: 'sleep',
  scheduleMode: 'interval',
  intervalHours: 12,
  nextRunAt: at('09:41'),
  scheduleAnchor: at('09:41'),
  wakesToday: 0,
  maxWakesPerDay: 10,
  activeJobId: null,
  liveBubble: null,
  lastSummary: null,
  lastRunAt: null,
  approval: null,
  logs: [],
  createdAt: 0,
  updatedAt: 0,
}

test('budget follows the owner local day, including signed fractional-hour offsets', () => {
  const midnight = at('00:00')
  assert.equal(nextLocalMidnight(midnight - 1, 480), midnight)
  assert.equal(nextLocalMidnight(midnight, 480), at('24:00'))
  assert.equal(nextLocalMidnight(midnight, Number.NaN), at('24:00'))
  assert.equal(nextLocalMidnight(midnight, 345), at('02:15'))
  assert.equal(nextLocalMidnight(midnight, -210), at('11:30'))
  assert.equal(reservedIntervalSlots(node, midnight, -210), 1)
  assert.equal(reservedIntervalSlots(node, midnight, 345), 0)
})

test('both daily inspections are protected until claimed, including exactly at the due time', () => {
  assert.equal(reservedIntervalSlots(node, at('00:00'), 480), 2)
  assert.equal(reservedIntervalSlots(node, at('09:41'), 480), 2)
  const evening = { ...node, wakesToday: 9, nextRunAt: at('21:41') }
  assert.equal(reservedIntervalSlots(evening, at('20:46'), 480), 1)
  assert.equal(reservedIntervalSlots(evening, at('21:41'), 480), 1)
  assert.equal(reservedIntervalSlots({ ...evening, nextRunAt: at('24:00') }, at('21:41'), 480), 0)
})

test('hourly cadence counts today’s midnight but not the next, including legacy null anchors', () => {
  const hourly = {
    ...node,
    intervalHours: 1,
    scheduleAnchor: null,
    nextRunAt: at('00:00'),
  } as const
  assert.equal(reservedIntervalSlots(hourly, at('00:00'), 480), 24)
  assert.equal(
    reservedIntervalSlots({ ...hourly, nextRunAt: at('24:00') - 1 }, at('23:00'), 480),
    1,
  )
  assert.equal(reservedIntervalSlots({ ...hourly, nextRunAt: at('24:00') }, at('23:00'), 480), 0)
})

test('multiple missed slots collapse into one catch-up, without shifting the next slot', () => {
  const late = { ...node, intervalHours: 6, nextRunAt: at('03:41'), scheduleAnchor: null } as const
  assert.equal(reservedIntervalSlots(late, at('15:41'), 480), 2)
  assert.equal(reservedIntervalSlots(late, at('21:41'), 480), 1)
})

test('a retry crossing an hour does not shift anchored inspections out of the day', () => {
  const retry = {
    ...node,
    intervalHours: 6,
    scheduleAnchor: at('05:59'),
    nextRunAt: at('06:01'),
  } as const
  assert.equal(reservedIntervalSlots(retry, at('06:00'), 480), 4)
  assert.equal(reservedIntervalSlots(retry, at('06:02'), 480), 4)
})

test('an overdue daily slot and a later slot today both need local-day quota', () => {
  const yesterday = Date.parse('2027-01-01T21:41+08:00')
  const daily = {
    ...node,
    intervalHours: 24,
    scheduleAnchor: yesterday,
    nextRunAt: yesterday,
  } as const
  assert.equal(reservedIntervalSlots(daily, at('00:00'), 480), 2)
  assert.equal(reservedIntervalSlots(daily, at('21:41'), 480), 1)
})

test('unscheduled and suspended nodes reserve nothing', () => {
  assert.equal(reservedIntervalSlots({ ...node, scheduleMode: 'manual' }, at('08:00'), 480), 0)
  assert.equal(reservedIntervalSlots({ ...node, status: 'paused' }, at('08:00'), 480), 0)
  assert.equal(reservedIntervalSlots({ ...node, nextRunAt: null }, at('08:00'), 480), 0)
})
