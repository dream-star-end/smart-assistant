/**
 * On-demand lazy-loaded Web automation core plugin for `cursorBoxGptWeb` (OCV5-928).
 *
 * Never statically imported by Gateway startup or non-Pro turns: loaded via dynamic
 * `import('./cursorBoxGptWebCorePlugin.js')` only when ChatGPT Web Pro automation is
 * actually invoked. Pure Node built-ins + async `fs/promises` (zero syncIo / emptyCatch / clones).
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface BoxGptWebCoreBundle {
  chatgptWebCoreMjs: string
  hostMjs: string
  sha256: string
}

export interface CursorBoxGptWebCorePlugin {
  readonly loadModAsync: (root?: string) => Promise<BoxGptWebCoreBundle>
  readonly clearCache: () => void
}

function defaultCoreModRoot(): string {
  return resolve(fileURLToPath(import.meta.url), '..', '..', '..', 'box-gpt-web-mod')
}

function hashCoreModBuffers(coreBuf: Buffer, hostBuf: Buffer): BoxGptWebCoreBundle {
  const h = createHash('sha256')
  h.update('chatgptWebCore.mjs\0')
  h.update(coreBuf)
  h.update('\0host.mjs\0')
  h.update(hostBuf)
  return {
    chatgptWebCoreMjs: coreBuf.toString('utf8'),
    hostMjs: hostBuf.toString('utf8'),
    sha256: h.digest('hex'),
  }
}

export function createCursorBoxGptWebCorePlugin(): CursorBoxGptWebCorePlugin {
  const modCache = new Map<string, Promise<BoxGptWebCoreBundle>>()

  const loadModAsync = (root: string = defaultCoreModRoot()): Promise<BoxGptWebCoreBundle> => {
    const key = resolve(root)
    let pending = modCache.get(key)
    if (!pending) {
      pending = Promise.all([
        readFile(join(key, 'chatgptWebCore.mjs')),
        readFile(join(key, 'host.mjs')),
      ]).then(([coreBuf, hostBuf]) => hashCoreModBuffers(coreBuf, hostBuf))
      pending.catch((err) => {
        void err
        modCache.delete(key)
      })
      modCache.set(key, pending)
    }
    return pending
  }

  return {
    loadModAsync,
    clearCache: () => {
      modCache.clear()
    },
  }
}
