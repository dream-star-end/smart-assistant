/**
 * Disk reads on the prompt critical path. Keep at most four entries in
 * flight per scan, even for a large local library. Only metadata survives
 * each read. No caching across turns, and no completion-order reordering:
 * same-name precedence and prompt truncation depend on the input order.
 */
export async function readIndexEntriesInOrder<T, R>(
  entries: readonly T[],
  readEntry: (entry: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(entries.length)
  let next = 0
  async function worker(): Promise<void> {
    while (next < entries.length) {
      const i = next++
      results[i] = await readEntry(entries[i]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, entries.length) }, worker))
  return results
}
