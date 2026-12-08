/**
 * 第三阶段 P1(OCV5-559):master 进程日志级别热改。
 *
 * system_settings.log_level 驱动本进程所有登记过的共享级别(kernel registerLevelRef:gateway、
 * commercial)。"env" = 回到启动时的 env 值;其它值直接覆盖。
 *
 * 生效路径:
 *   - master/egress 启动:attachLogLevelSyncToRegistry 立即读一次并订阅 ConfigRegistry.onChange('log_level')
 *   - admin PUT /api/admin/settings/log_level 成功后:handler 直接 applyLogLevelSetting(本机立即) + pg_notify 毫秒级收敛
 *
 * 读失败(PG 抖动)不改当前级别、不抛,保持现状(日志级别不是安全开关,fail-open)。
 */

import { registeredLogLevels, resetLogLevels, setLogLevels } from '@openclaude/kernel'
import type { SystemSettingValue } from '../admin/systemSettings.js'
import { type Logger, rootLogger } from './logger.js'

export type LogLevelSetting = SystemSettingValue<'log_level'>

/**
 * The setting last applied in this process, by whichever path (boot, admin PUT, poller). The
 * poller compares the DB value with this, not with what it read last, so a value applied by a
 * PUT and then changed back in the DB by another process is still re-applied.
 */
let appliedSetting: LogLevelSetting | undefined

/** Apply a log_level setting to every registered level; returns the levels now in force. */
export function applyLogLevelSetting(value: LogLevelSetting): Record<string, string> {
  if (value === 'env') resetLogLevels()
  else setLogLevels(value)
  appliedSetting = value
  return registeredLogLevels()
}

export function appliedLogLevelSetting(): LogLevelSetting | undefined {
  return appliedSetting
}

export interface LogLevelSyncPoller {
  stop(): void
  /** One read + apply now (also what each tick does). Resolves when done; never rejects. */
  tick(): Promise<void>
}

/**
 * Minimal structural interface matching L2 `ConfigRegistry` without introducing
 * an upward L1 (`commercial-logging`) -> L2 (`platform-config`) dependency.
 */
export interface LogLevelConfigRegistryLike {
  get<T = unknown>(id: string): T
  onChange<T = unknown>(
    id: string,
    listener: (ev: { readonly after: { readonly value: T } }) => void,
  ): () => void
}

/**
 * Wave 2 — Millisecond hot log-level subscription driven by `ConfigRegistry` + `ConfigSyncBus`.
 * Replaces the legacy 5s PG polling loop on both Master and Egress processes.
 */
export function attachLogLevelSyncToRegistry(
  registry: LogLevelConfigRegistryLike,
  opts: { log?: Logger } = {},
): LogLevelSyncPoller {
  const log = opts.log ?? rootLogger.child({ subsys: 'logLevelSync' })
  const applyIfChanged = (value: LogLevelSetting) => {
    if (value !== appliedSetting) {
      const first = appliedSetting === undefined
      const levels = applyLogLevelSetting(value)
      if (!first || value !== 'env') {
        log.info('log level setting applied', { setting: value, levels })
      }
    }
  }
  const tick = async () => {
    try {
      const value = registry.get<LogLevelSetting>('log_level')
      applyIfChanged(value)
    } catch (err) {
      log.warn('log level setting read failed; keeping current levels', { err })
    }
  }
  void tick()
  const unsubscribe = registry.onChange<LogLevelSetting>('log_level', (ev) => {
    try {
      applyIfChanged(ev.after.value)
    } catch (err) {
      log.warn('log level onChange apply failed; keeping current levels', { err })
    }
  })
  return {
    stop: () => unsubscribe(),
    tick,
  }
}
