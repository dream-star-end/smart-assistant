import { readFileSync } from 'node:fs'
import { ids } from './score.mjs'

const rows = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const all = new Map()
for (const row of rows) {
  const key = JSON.stringify([row.variant, row.model])
  if (!all.has(key)) all.set(key, new Map())
  const group = all.get(key)
  if (!ids.includes(row.id) || group.has(row.id)) throw new Error('invalid or duplicate case: ' + row.id)
  group.set(row.id, row)
}
if (all.size === 0) throw new Error('empty report')
console.log('variant\tmodel\tchoice\ttext\tcsv\tsource\tinitial\tchanged\tstream\treset\tfits\tpanelBytes')
for (const [key, byId] of all) {
  const cases = ids.map(id => byId.get(id))
  if (cases.includes(undefined)) throw new Error('incomplete report: ' + key)
  const [brief, table, trip, plan, readonly] = cases
  const panels = [trip, plan]
  const count = (list, ...checks) => list.filter(r => !r.error && r.route &&
    checks.every(check => r[check] === true)).length + '/' + list.length
  console.log([...JSON.parse(key), count(cases), count([brief, readonly], 'correct', 'concise'),
    count([table], 'correct'), count([table], 'attribution'),
    count(panels, 'render', 'summary', 'initial'), count(panels, 'interactive'),
    count(panels, 'streamed'), count(panels, 'reset'), count([table, trip, plan], 'fits'),
    trip.bytes + plan.bytes].join('\t'))
}
