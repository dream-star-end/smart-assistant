// Single-pool ownership policy. No global registrations, credentials store,
// affinity writes or environment access. The master supplies the existing
// selector and checks the dedicated pool before deciding whether to fall back.
export function cleanKey(value: string | null | undefined): string {
  const key = (value ?? '').trim()
  if (!key || /[\r\n\0]/.test(key)) return ''
  return key
}

export async function queryPoolService(
  service: string,
  sticky: string,
  shouldQuery: (service: string) => boolean,
  hasMembers: (service: string) => boolean,
  selectKey: (service: string, sticky: string) => Promise<{ apiKey?: string | null } | null>,
): Promise<{ owned: boolean; key: string | null }> {
  if (!shouldQuery(service)) return { owned: false, key: null }
  let pooled = ''
  try {
    const selected = await selectKey(service, sticky)
    pooled = cleanKey(selected?.apiKey)
  } catch {
    pooled = ''
  }
  // After selectApiKey the snapshot is fresh. A pool that holds rows for this
  // service owns the decision, including "none usable" after an admin disable.
  if (hasMembers(service)) {
    return { owned: true, key: pooled || null }
  }
  if (pooled) {
    return { owned: true, key: pooled }
  }
  return { owned: false, key: null }
}
