import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readAggregatedSource } from './sourceAggregate.js'

const storageSrc = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
  'storage',
  'src',
)

/**
 * Keep the concrete SQLite adapters and their shared project/sidebar rules in
 * the same source view. The adapters re-export these functions; a re-export
 * alone cannot establish the implementation used by parity checks.
 */
export function readSqliteSessionsSource(): string {
  return readAggregatedSource({
    baseDir: storageSrc,
    requiredEntryFiles: [
      'sessionsDb.ts',
      'sessionsDbProjects.ts',
      'sessionsDbSidebar.ts',
      'sessionProjectRules.ts',
      'sessionSidebarRules.ts',
    ],
    scanDirs: ['sessions'],
  })
}
