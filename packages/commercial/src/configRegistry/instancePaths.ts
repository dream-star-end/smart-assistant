import { instanceLogDir, instanceRunDir, instanceStateDir } from './instanceDirectories.js'

export {
  DEFAULT_INSTANCE_LOG_DIR,
  DEFAULT_INSTANCE_RUN_DIR,
  DEFAULT_INSTANCE_STATE_DIR,
  instanceLogDir,
  instanceRunDir,
  instanceStateDir,
} from './instanceDirectories.js'

export function instanceStatePath(rel: string, env?: Readonly<Record<string, string | undefined>>): string {
  return `${instanceStateDir(env)}/${rel}`
}

export function instanceLogPath(rel: string, env?: Readonly<Record<string, string | undefined>>): string {
  return `${instanceLogDir(env)}/${rel}`
}

export function instanceRunPath(rel: string, env?: Readonly<Record<string, string | undefined>>): string {
  return `${instanceRunDir(env)}/${rel}`
}
