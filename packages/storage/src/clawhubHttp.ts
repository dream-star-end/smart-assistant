// Public ClawHub reads only. Keep the timeout active through JSON / archive decoding.
export async function requestClawhubJson<T>(
  registry: string,
  path: string,
  timeout = 15_000,
): Promise<T> {
  const url = `${registry}${path}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new Error(`ClawHub API ${res.status}: ${body.slice(0, 200)}`)
    }
    return (await res.json()) as T
  } finally {
    clearTimeout(timer)
  }
}

export async function downloadClawhubArchive(
  registry: string,
  params: URLSearchParams,
): Promise<Buffer> {
  const url = `${registry}/api/v1/download?${params}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 60_000) // 60s for downloads
  try {
    const res = await fetch(url, { signal: controller.signal })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new Error(`ClawHub download ${res.status}: ${body.slice(0, 200)}`)
    }
    const arrayBuf = await res.arrayBuffer()
    return Buffer.from(arrayBuf)
  } finally {
    clearTimeout(timer)
  }
}
