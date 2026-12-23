// Only unsent text, never selection IDs, receipts or credentials. Opaque identity stays in memory.
export function readDraft(key: string | null, limit = 2000) {
  try {
    const text = key && sessionStorage.getItem(key)
    return text && text.length <= limit ? text : ''
  } catch {
    return ''
  }
}

export function cacheDraft(key: string | null, value: string) {
  if (!key) return
  try {
    if (value) sessionStorage.setItem(key, value)
    else sessionStorage.removeItem(key)
  } catch {
    // Private mode or a full tab store must not disable editing.
  }
}
