// Local skill paths are evaluated before authentication. Only these socket
// addresses qualify; forwarded headers are never used to infer loopback.
export function isLoopbackRemoteAddress(remoteAddress: string | undefined | null): boolean {
  return remoteAddress === '127.0.0.1'
    || remoteAddress === '::1'
    || remoteAddress === '::ffff:127.0.0.1'
}

/** 回环-only relay 路径前缀(与 oc-skill CLI resolveLocalSkillBase 对齐)。 */
export const SKILL_LOCAL_RELAY_PREFIX = '/internal/v3/skill-local'

/** relay 命中的既有处理器种类。 */
export type SkillLocalRelayRoute =
  | 'write-intent'
  | 'train-start'
  | 'train-status'
  | 'evalgen-start'
  | 'evalgen-status'

/**
 * relay 决策:
 *   - forbidden:非回环来源。写入意图另需凭据和本轮授权。
 *   - not-found:回环但子路径不认识。
 *   - dispatch:派发到 route 对应的既有处理器,param = 捕获的 skillName 或 runId。
 */
export type SkillLocalRelayDecision =
  | { action: 'forbidden' }
  | { action: 'not-found' }
  | { action: 'dispatch'; route: SkillLocalRelayRoute; param: string }

// 子路径 1:1 镜像 /api 真路由段(skill 名 [a-z0-9-]+、runId [A-Za-z0-9_-]+ 与 server.ts
// 的路由正则完全一致),这样 relay 不引入第二套命名规则。方法不在此判(由处理器权威判)。
const TRAIN_START = new RegExp(`^${SKILL_LOCAL_RELAY_PREFIX}/skills/([a-z0-9-]+)/train$`)
const WRITE_INTENT = new RegExp(`^${SKILL_LOCAL_RELAY_PREFIX}/skills/([a-z0-9-]{1,64})/write-intent$`)
const EVALGEN_START = new RegExp(`^${SKILL_LOCAL_RELAY_PREFIX}/skills/([a-z0-9-]+)/evals/generate$`)
const TRAIN_STATUS = new RegExp(`^${SKILL_LOCAL_RELAY_PREFIX}/skill-training/([A-Za-z0-9_-]+)$`)
const EVALGEN_STATUS = new RegExp(`^${SKILL_LOCAL_RELAY_PREFIX}/skill-eval-gen/([A-Za-z0-9_-]+)$`)

/**
 * 纯决策:先做回环守卫,再做路径匹配。method / 可写性 / 互斥 / owner 一律不判,
 * 交给被派发的既有处理器。
 */
export function decideSkillLocalRelay(
  pathname: string,
  remoteAddress: string | null | undefined,
): SkillLocalRelayDecision {
  if (!isLoopbackRemoteAddress(remoteAddress)) return { action: 'forbidden' }

  let m = TRAIN_START.exec(pathname)
  if (m) return { action: 'dispatch', route: 'train-start', param: m[1] }
  m = WRITE_INTENT.exec(pathname)
  if (m) return { action: 'dispatch', route: 'write-intent', param: m[1] }
  m = EVALGEN_START.exec(pathname)
  if (m) return { action: 'dispatch', route: 'evalgen-start', param: m[1] }
  m = TRAIN_STATUS.exec(pathname)
  if (m) return { action: 'dispatch', route: 'train-status', param: m[1] }
  m = EVALGEN_STATUS.exec(pathname)
  if (m) return { action: 'dispatch', route: 'evalgen-status', param: m[1] }

  return { action: 'not-found' }
}
