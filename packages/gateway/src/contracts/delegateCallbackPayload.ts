/** Rebuild inject payload from a durable terminal snapshot. */
export function callbackPayloadFromDurableJob(job: {
  state?: string
  failureClass?: string
  failureDetail?: string
  result?: { body?: Record<string, unknown> } | null
}): { output?: string; error?: string } {
  const body = job.result?.body ?? {}
  const bodyError = typeof body.error === 'string' ? body.error : undefined
  const bodyOutput = typeof body.output === 'string' ? body.output : undefined
  if (
    job.state === 'failed' ||
    job.state === 'killed_by_cutover' ||
    job.state === 'cancelled' ||
    job.failureClass ||
    body.ok === false
  ) {
    const error = job.failureDetail || bodyError || 'delegate failed'
    return { error }
  }
  if (bodyError && !bodyOutput) return { error: bodyError }
  return { output: bodyOutput }
}
