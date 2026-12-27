/**
 * OCV5-1166 U5 — ConfigRegistry-aware wrapper for `shouldStartCommercialScheduler`.
 * The flavor policy (L1) cannot import platform-config (L2), so the explicit registry value
 * (DB override > env) is read here and injected as `explicit`.
 */
import {
  SCHEDULER_CONFIG_KEYS,
  type MultiTenantCommercialScheduler,
  shouldStartCommercialScheduler,
} from '../flavor/commercialSchedulerPolicy.js'
import { readExplicitConfig } from './legacyCompat.js'

export function shouldStartConfiguredScheduler(
  scheduler: MultiTenantCommercialScheduler,
  args: Omit<Parameters<typeof shouldStartCommercialScheduler>[1], 'explicit' | 'env'> & { env?: NodeJS.ProcessEnv },
): boolean {
  return shouldStartCommercialScheduler(scheduler, {
    ...args,
    env: args.env ?? process.env,
    explicit: args.env === undefined || args.env === process.env
      ? readExplicitConfig<boolean>(SCHEDULER_CONFIG_KEYS[scheduler])
      : undefined,
  })
}
