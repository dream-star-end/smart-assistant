/** Project migration transport: translate paths and run the host process with bounded I/O waits. */
import { spawn } from 'node:child_process'
import { hostBin } from './configRegistry/projectLayerSettings.js'

export const CANONICAL_CONTAINER_HOME = '/home/agent/.openclaude'
export const UID3_VOLUME_DATA = '/var/lib/docker/volumes/oc-v5-data-u3/_data'
export const UID3_CONTAINER = 'oc-v5-u3'

export function containerToHostPath(containerPath: string): string {
  if (containerPath.startsWith(UID3_VOLUME_DATA)) return containerPath
  if (containerPath.startsWith(CANONICAL_CONTAINER_HOME)) {
    return UID3_VOLUME_DATA + containerPath.slice(CANONICAL_CONTAINER_HOME.length)
  }
  throw new Error('path_not_in_allow_roots')
}

export function hostToContainerPath(hostPath: string): string {
  if (hostPath.startsWith(CANONICAL_CONTAINER_HOME)) return hostPath
  if (hostPath.startsWith(UID3_VOLUME_DATA)) {
    return CANONICAL_CONTAINER_HOME + hostPath.slice(UID3_VOLUME_DATA.length)
  }
  throw new Error('path_not_in_allow_roots')
}

export { hostBin }

/** Coordinator runs in the uid3 container; host python must see the host path. */
export function liveReadScriptPathForHost(path: string): string {
  try {
    return containerToHostPath(path)
  } catch {
    return path
  }
}

export function runHost(args: string[], stdin: string, timeoutMs = 120_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(hostBin(), args, { stdio: ['pipe', 'pipe', 'pipe'] })
    const out: Buffer[] = []
    const err: Buffer[] = []
    const t = setTimeout(() => {
      child.kill('SIGTERM')
      reject(new Error('host_timeout'))
    }, timeoutMs)
    child.stdout.on('data', (c) => out.push(c as Buffer))
    child.stderr.on('data', (c) => err.push(c as Buffer))
    child.stdin.on('error', (e: NodeJS.ErrnoException) => {
      if (e.code === 'EPIPE' || e.code === 'ERR_STREAM_DESTROYED') return
      clearTimeout(t)
      reject(e)
    })
    child.on('error', (e) => {
      clearTimeout(t)
      reject(e)
    })
    child.on('close', (code) => {
      clearTimeout(t)
      const stdout = Buffer.concat(out).toString('utf8')
      const stderr = Buffer.concat(err).toString('utf8')
      if (code !== 0) {
        reject(new Error(`host_exit_${code}: ${stderr || stdout}`))
        return
      }
      resolve(stdout)
    })
    child.stdin.end(stdin ?? '')
  })
}
