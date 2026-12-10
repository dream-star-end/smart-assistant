import { ZHIHU_PINNED_V1_PART_1 } from './workers/pinnedZhihuV1Part1.js'
import { ZHIHU_PINNED_V1_PART_2 } from './workers/pinnedZhihuV1Part2.js'
import { ZHIHU_PINNED_V1_PART_3 } from './workers/pinnedZhihuV1Part3.js'
import { computeWorkerSourceSha256 } from './workers/workerBundler.js'

/**
 * Reviewed Zhihu worker source loader preserving byte-for-byte v1.1.1 setup pin hash,
 * paired with typed worker modules (`workers/sharedIpc.ts` + `workers/zhihuWorkerRuntime.ts`).
 *
 * Preserves standalone `.mjs` container output, DOM-only page interaction,
 * no Playwright request client, and dispatch-fenced write execution.
 */
const RISK_TEXT =
  /安全验证|访问异常|操作频繁|账号存在风险|请完成验证|验证码|登录保护|行为异常|系统检测到异常|点击按钮进行验证|请求存在异常|限制本次访问|系统监测到您的网络环境存在异常/
const NORMAL_LOGIN_VERIFICATION_TEXT = /验证码登录|获取验证码|短信验证码/g

export const ZHIHU_WORKER_SOURCE: string = [
  ...ZHIHU_PINNED_V1_PART_1,
  ...ZHIHU_PINNED_V1_PART_2,
  ...ZHIHU_PINNED_V1_PART_3,
].join('\n')

export const ZHIHU_WORKER_SOURCE_SHA256: string = computeWorkerSourceSha256(ZHIHU_WORKER_SOURCE)

export function getZhihuWorkerSourceDigest(): string {
  return ZHIHU_WORKER_SOURCE_SHA256
}

export function stripZhihuNormalLoginText(text: string): string {
  return text.replace(NORMAL_LOGIN_VERIFICATION_TEXT, '')
}

export function hasZhihuChallengeRiskText(text: string): boolean {
  return RISK_TEXT.test(stripZhihuNormalLoginText(text))
}
