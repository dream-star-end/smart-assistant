type JobMutation =
  | { method: 'POST'; body: unknown }
  | { method: 'PUT'; id: string; body: unknown }
  | { method: 'DELETE'; id: string }

export function listJobsResponse(base: string, headers: Record<string, string>) {
  return fetch(base, { headers })
}

// Preserve POST's collection URL, encoded item IDs and DELETE's absent body.
export function writeJob(base: string, headers: Record<string, string>, mutation: JobMutation) {
  const url = mutation.method === 'POST' ? base : base + '/' + encodeURIComponent(mutation.id)
  return fetch(url, {
    method: mutation.method,
    headers,
    ...(mutation.method !== 'DELETE' ? { body: JSON.stringify(mutation.body) } : {}),
  })
}
