import { homedir } from 'node:os'
import { join } from 'node:path'

export function resolveSiteThumbnailStorageDir(env: NodeJS.ProcessEnv = process.env): string {
  const ocHome = env.OPENCLAUDE_HOME?.trim() || join(env.HOME?.trim() || homedir(), '.openclaude')
  return join(ocHome, 'site-thumbnails')
}

/** Bind the source once per service. Storage is resolved by its constructor;
 * browser overrides and cache paths are only read on a new browser launch.
 * Keep file-system probing and warning policy in the thumbnail service.
 */
export function createSiteThumbnailPaths(env: NodeJS.ProcessEnv = process.env) {
  return {
    storageDir: () => resolveSiteThumbnailStorageDir(env),
    preferredBrowser: () => env.OC_SITES_THUMB_BROWSER?.trim(),
    fallbackBrowser: () => env.OC_E2E_BROWSER?.trim(),
    cacheDirectories: () => {
      const home = env.HOME?.trim() || homedir()
      return Array.from(new Set([
        join(home, '.cache', 'ms-playwright'),
        '/root/.cache/ms-playwright',
        '/usr/local/share/ms-playwright',
      ]))
    },
  }
}
