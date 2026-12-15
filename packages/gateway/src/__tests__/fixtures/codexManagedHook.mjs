// Offline-only managed executable. Root-owned read-only mount in a networkless
// container. No user shell, tokens, logs, or fallback on broker failure.
import { readFileSync } from 'node:fs'
import { request } from 'node:http'
const { HOME, PROBE_KEY, PROBE_FAULT } = process.env
if (!HOME?.startsWith('/tmp/oc-gate-') || !PROBE_KEY) process.exit(2)
const body = readFileSync(0)
if (JSON.parse(body).hook_event_name === 'PreToolUse') {
  if (PROBE_FAULT === 'crash') process.exit(1)
  if (PROBE_FAULT === 'timeout') await new Promise(resolve => setTimeout(resolve, 6000))
}
const req = request({ socketPath: HOME + '/gate', method: 'POST', headers: { authorization: PROBE_KEY } }, res => {
  let data = ''
  res.on('data', chunk => { data += chunk })
  res.on('end', () => {
    if (res.statusCode === 200 && data === 'grant') process.exit(0)
    console.error('managed-access-denied')
    process.exit(2)
  })
})
req.on('error', () => process.exit(2))
req.setTimeout(1800, () => req.destroy())
req.end(body)
