// The packaged standalone Electron main process has no Node workspace packages.
// Keep transport bounds named and inspectable independently of the web gateway.
export const pilotLimits = Object.freeze({
  // limit-registered: desktop.pilot.voice.pending_bytes
  'desktop.pilot.voice.pending_bytes': Object.freeze({
    value: 1024 * 1024, unit: 'bytes', owner: 'desktop-pilot', tier: 'L0_physical',
    rationale: 'Bound queued microphone chunks while the voice socket connects.', onHit: 'fail_loud',
  }),
  // limit-registered: desktop.pilot.planner.answer_chars
  'desktop.pilot.planner.answer_chars': Object.freeze({
    value: 16_384, unit: 'chars', owner: 'desktop-pilot', tier: 'L1_protocol',
    rationale: 'Reject oversized structured plans before JSON decoding.', onHit: 'fail_loud',
  }),
})

export function pilotLimit(id) {
  if (!Object.hasOwn(pilotLimits, id)) throw new Error('Unknown Pilot budget')
  return pilotLimits[id].value
}
