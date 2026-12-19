/**
 * Conformance `Cc5ToolHost` pooling and per-lane `LaneToolHost` factory (`OCV5-749`).
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { Cc5ToolHost } from '../../../packages/gateway/src/cc5ToolHost.js'
import type { LaneToolHost } from '../../../packages/gateway/src/remotePool/index.js'
import type { OpenLaneOptions } from './types.js'

export interface PooledToolHostManager {
  readonly acquire: (env: NodeJS.ProcessEnv) => Cc5ToolHost
  readonly release: (host: Cc5ToolHost, reusable: boolean) => void
  readonly isClosing: () => boolean
  readonly closeAll: () => Promise<void>
}

export async function createPooledToolHostManager(
  sandbox: string,
  sharedWorkspaceCwd: string,
): Promise<PooledToolHostManager> {
  let pooledHostSeq = 0
  let closingHarness = false
  const idleRealHosts: Cc5ToolHost[] = []
  const allPooledRealHosts = new Set<Cc5ToolHost>()
  const retiredHostCloses: Promise<unknown>[] = []

  const spawnPooledRealHost = (env: NodeJS.ProcessEnv): Cc5ToolHost => {
    const hostIdx = ++pooledHostSeq
    const sharedRoot = join(sandbox, `shared-toolhost-${hostIdx}`)
    const sharedHome = join(sharedRoot, 'home')
    mkdirSync(sharedRoot, { recursive: true, mode: 0o700 })
    mkdirSync(join(sharedHome, '.claude'), { recursive: true, mode: 0o700 })
    const created = new Cc5ToolHost(
      sharedRoot,
      randomUUID(),
      { cwd: sharedWorkspaceCwd, mcpConfigPath: null, settingsPath: null, disallowedTools: [] },
      async () => {
        throw new Error('REMOTE_PERMISSION_PROMPT_UNSUPPORTED')
      },
      {
        ...env,
        HOME: sharedHome,
        CLAUDE_CONFIG_DIR: join(sharedHome, '.claude'),
      },
    )
    allPooledRealHosts.add(created)
    return created
  }

  for (let i = 0; i < 3; i++) {
    idleRealHosts.push(
      spawnPooledRealHost({
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        LANG: 'C.UTF-8',
      }),
    )
  }
  await Promise.all(idleRealHosts.map((ph) => ph.tools()))

  const retireHost = (host: Cc5ToolHost) => {
    allPooledRealHosts.delete(host)
    retiredHostCloses.push(Promise.allSettled([host.close()]))
  }

  return {
    acquire: (env: NodeJS.ProcessEnv): Cc5ToolHost => {
      const existing = idleRealHosts.pop() ?? spawnPooledRealHost(env)
      if (!closingHarness && idleRealHosts.length < 2) {
        const replacement = spawnPooledRealHost(env)
        void replacement.tools().then(
          () => {
            if (!closingHarness) {
              idleRealHosts.push(replacement)
            } else {
              retireHost(replacement)
            }
          },
          () => {
            retireHost(replacement)
          },
        )
      }
      return existing
    },
    release: (host: Cc5ToolHost, reusable: boolean) => {
      if (reusable && !closingHarness) {
        idleRealHosts.push(host)
      } else {
        retireHost(host)
      }
    },
    isClosing: () => closingHarness,
    closeAll: async () => {
      closingHarness = true
      await Promise.allSettled([
        ...retiredHostCloses,
        ...[...allPooledRealHosts].map((ph) => ph.close()),
      ])
      allPooledRealHosts.clear()
      retiredHostCloses.length = 0
      idleRealHosts.length = 0
    },
  }
}

export function createLaneToolHostFactory(params: {
  readonly laneOpts: OpenLaneOptions
  readonly useFaultSandbox: boolean
  readonly containerCwd: string
  readonly containerHome: string
  readonly pooledHosts: PooledToolHostManager
  readonly executedCalls: Array<{
    readonly name: string
    readonly args: Record<string, unknown>
    readonly toolUseId: string
  }>
  readonly isClosed: () => boolean
}) {
  const {
    laneOpts,
    useFaultSandbox,
    containerCwd,
    containerHome,
    pooledHosts,
    executedCalls,
    isClosed,
  } = params

  const awaitBarrierIfAny = async () => {
    if (!laneOpts.toolExecutionBarrier) return
    laneOpts.toolExecutionBarrier.onArrive()
    await laneOpts.toolExecutionBarrier.waitRelease
    if (isClosed() || laneOpts.toolExecutionBarrier.abortExecution?.()) {
      throw new Error('REMOTE_TOOL_ABORTED_AT_BARRIER')
    }
  }

  return (
    toolRoot: string,
    lifecycleId: string,
    profile: {
      cwd: string
      mcpConfigPath: string | null
      settingsPath: string | null
      disallowedTools: string[]
    },
    env: NodeJS.ProcessEnv,
  ): LaneToolHost => {
    if (laneOpts.customHostFactory) {
      return laneOpts.customHostFactory(toolRoot, lifecycleId, containerCwd, containerHome)
    }
    if (
      laneOpts.dedicatedToolHost ||
      laneOpts.useRealPlatformContext ||
      (laneOpts.disallowedTools?.length ?? 0) > 0
    ) {
      const realHost = new Cc5ToolHost(
        toolRoot,
        lifecycleId,
        laneOpts.writeOnlyTools ? { ...profile, mcpConfigPath: null, settingsPath: null } : profile,
        async () => {
          throw new Error('REMOTE_PERMISSION_PROMPT_UNSUPPORTED')
        },
        env,
      )
      return {
        tools: async () => {
          const all = await realHost.tools()
          return laneOpts.writeOnlyTools ? all.filter((t) => t.name === 'Write') : all
        },
        close: () => realHost.close(),
        execute: async (name, rawArgs, identity) => {
          await awaitBarrierIfAny()
          const argsObj =
            rawArgs && typeof rawArgs === 'object' ? (rawArgs as Record<string, unknown>) : {}
          const prevSameCallCount = executedCalls.filter(
            (c) => c.toolUseId === identity.toolUseId,
          ).length
          executedCalls.push({
            name,
            args: structuredClone(argsObj),
            toolUseId: identity.toolUseId,
          })
          const effectiveIdentity =
            useFaultSandbox &&
            laneOpts.observationOptions?.testFaultAllowDuplicateClaim &&
            prevSameCallCount > 0
              ? { ...identity, toolUseId: `${identity.toolUseId}_dup${prevSameCallCount}` }
              : identity
          return await realHost.execute(name, rawArgs, effectiveIdentity)
        },
      }
    }
    const pooledHost = pooledHosts.acquire(env)
    let healthy = true
    let hasExecuted = false
    let inFlightOps = 0
    let returned = false
    return {
      tools: async () => {
        inFlightOps += 1
        try {
          const all = await pooledHost.tools()
          return laneOpts.writeOnlyTools ? all.filter((t) => t.name === 'Write') : all
        } catch (err) {
          healthy = false
          throw err
        } finally {
          inFlightOps -= 1
        }
      },
      close: async () => {
        if (returned) return
        returned = true
        pooledHosts.release(pooledHost, healthy && !hasExecuted && inFlightOps === 0)
      },
      execute: async (name, rawArgs, identity) => {
        hasExecuted = true
        inFlightOps += 1
        try {
          await awaitBarrierIfAny()
          const argsObj =
            rawArgs && typeof rawArgs === 'object' ? (rawArgs as Record<string, unknown>) : {}
          executedCalls.push({
            name,
            args: structuredClone(argsObj),
            toolUseId: identity.toolUseId,
          })
          return await pooledHost.execute(name, rawArgs, identity)
        } catch (err) {
          healthy = false
          throw err
        } finally {
          inFlightOps -= 1
        }
      },
    }
  }
}
