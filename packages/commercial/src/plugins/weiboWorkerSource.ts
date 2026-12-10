import { WEIBO_PINNED_V1_PART_1 } from './workers/pinnedWeiboV1Part1.js'
import { WEIBO_PINNED_V1_PART_2 } from './workers/pinnedWeiboV1Part2.js'
import { WEIBO_PINNED_V1_PART_3 } from './workers/pinnedWeiboV1Part3.js'
import { WEIBO_PINNED_V1_PART_4 } from './workers/pinnedWeiboV1Part4.js'
import { computeWorkerSourceSha256 } from './workers/workerBundler.js'

/**
 * Reviewed Weibo worker source loader preserving byte-for-byte v1.6.37 setup pin hash,
 * paired with typed worker modules (`workers/sharedIpc.ts` + `workers/weiboWorkerRuntime.ts`).
 *
 * Preserves standalone `.mjs` container output, no Playwright request client,
 * no Node-side cookie replay, and dispatch-fenced write execution.
 */
const RISK_TEXT = /安全验证|访问异常|操作频繁|账号存在风险|请完成验证|验证码|登录保护|行为异常/
const NORMAL_LOGIN_VERIFICATION_TEXT = /验证码登录|获取验证码/g

export const WEIBO_WORKER_SOURCE: string = [
  ...WEIBO_PINNED_V1_PART_1,
  ...WEIBO_PINNED_V1_PART_2,
  ...WEIBO_PINNED_V1_PART_3,
  ...WEIBO_PINNED_V1_PART_4,
].join('\n')

export const WEIBO_WORKER_SOURCE_SHA256: string = computeWorkerSourceSha256(WEIBO_WORKER_SOURCE)

export function getWeiboWorkerSourceDigest(): string {
  return WEIBO_WORKER_SOURCE_SHA256
}

export function stripWeiboNormalLoginText(text: string): string {
  return text.replace(NORMAL_LOGIN_VERIFICATION_TEXT, '')
}

export function hasWeiboChallengeRiskText(text: string): boolean {
  return RISK_TEXT.test(stripWeiboNormalLoginText(text))
}
