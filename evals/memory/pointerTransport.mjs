// Snapshot these numbers at first delivery, not when late promises settle.
// No URL, payload, header value, status text or exception reaches the report.
export function transportCounters() {
  return {
    requests: 0, responses: 0, pending: 0,
    http3xx: 0, http4xx: 0, http5xx: 0, httpOther: 0,
    http429: 0, retryAfter: 0, rateRetryAfter: 0,
    timeouts: 0, aborts: 0, networkErrors: 0, otherErrors: 0,
  }
}

function failureKind(error) {
  const code = error?.cause?.code ?? error?.code
  if (error?.name === 'TimeoutError' || ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(code)) return 'timeouts'
  // A plain abort may be turn disposal or a timer. Do not guess which.
  if (error?.name === 'AbortError' || code === 'ABORT_ERR') return 'aborts'
  if (error instanceof TypeError || error?.name === 'NetworkError') return 'networkErrors'
  return 'otherErrors'
}

export async function trackRequest(counts, send) {
  counts.requests++
  counts.pending++
  try {
    const response = await send()
    const { status } = response
    if (response.ok) counts.responses++
    else if (status >= 500 && status < 600) counts.http5xx++
    else if (status >= 400 && status < 500) counts.http4xx++
    else if (status >= 300 && status < 400) counts.http3xx++
    else counts.httpOther++
    if (status === 429) counts.http429++
    if (response.headers.has('retry-after')) {
      counts.retryAfter++
      if (status === 429) counts.rateRetryAfter++
    }
    return response
  } catch (error) {
    counts[failureKind(error)]++
    throw error
  } finally {
    counts.pending--
  }
}
