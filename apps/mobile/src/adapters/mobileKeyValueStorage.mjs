/** In-memory Capacitor Preferences-compatible bridge for pure-Node tests. */
export function createMemoryPreferencesBridge() {
  const store = new Map()
  return {
    kind: 'memory-preferences-bridge',
    async get({ key }) {
      return { value: store.has(key) ? store.get(key) : null }
    },
    async set({ key, value }) {
      store.set(key, String(value))
    },
    async remove({ key }) {
      store.delete(key)
    },
    async keys() {
      return { keys: [...store.keys()] }
    },
  }
}

/**
 * Mobile KeyValueStorageAdapter backed by an injected Capacitor Preferences plugin bridge.
 */
export function createMobileKeyValueStorageAdapter({
  bridge = createMemoryPreferencesBridge(),
  namespace = 'clarvy:',
} = {}) {
  if (
    !bridge ||
    typeof bridge.get !== 'function' ||
    typeof bridge.set !== 'function' ||
    typeof bridge.remove !== 'function'
  ) {
    throw new TypeError('preferences bridge with get/set/remove is required')
  }
  const prefix = typeof namespace === 'string' ? namespace : ''

  function qualifyKey(key) {
    if (typeof key !== 'string' || key.length === 0) {
      throw new TypeError('storage key must be a non-empty string')
    }
    return `${prefix}${key}`
  }

  return {
    async getItem(key) {
      const result = await bridge.get({ key: qualifyKey(key) })
      const value = typeof result === 'string' ? result : result?.value ?? null
      return typeof value === 'string' ? value : null
    },

    async setItem(key, value) {
      if (typeof value !== 'string') {
        throw new TypeError('storage value must be a string')
      }
      await bridge.set({ key: qualifyKey(key), value })
    },

    async removeItem(key) {
      await bridge.remove({ key: qualifyKey(key) })
    },

    async keys() {
      if (typeof bridge.keys !== 'function') return []
      const listed = await bridge.keys()
      const allKeys = Array.isArray(listed) ? listed : Array.isArray(listed?.keys) ? listed.keys : []
      return allKeys
        .filter((k) => typeof k === 'string' && k.startsWith(prefix))
        .map((k) => k.slice(prefix.length))
    },
  }
}
