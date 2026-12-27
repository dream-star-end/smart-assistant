/**
 * oc-skill 对话内技能训练/评测生成的「服务端纯逻辑」——回环-only relay 路由决策 +
 * 训练完成站内信文案。两者都是无 IO 的纯函数,便于单测,server.ts 只做装配(loopback
 * 守卫 + 派发到既有 _handleSkillTrainStart/_handleSkillEvalGenStart/状态查询处理器)。
 *
 * 为什么要一条 loopback-only relay:
 *   - oc-skill CLI 打的是**本容器 gateway 自己的** train/eval-gen API(不是 master)。
 *   - 但容器里的工具(尤其 Codex 子进程)env 被擦,拿不到 gateway 的随机 accessToken,
 *     直接打 /api/skills/:name/train 会 401。故开一条 /internal/v3/skill-local/* 的
 *     回环-only 路径,把请求映射到同一批 /api 处理器上。
 *   - 身份仍走 server.getUserId:回环请求无 JWT → 'default';而 master 容器代理转发前端
 *     请求时会剥掉 authorization/cookie(containerApiProxy),前端请求在容器里同样解析成
 *     'default'。两条路径落同一 userId 分区 → CLI 起的训练在管理中心可见/可合并。
 *   - relay 只做「回环 + 路径匹配」两件事,**不做第二套校验**:可写性门 / 生成-评测互斥 /
 *     owner 归属 / method 全部由被派发的既有处理器权威执行。
 */

export {
  type SkillLocalRelayRoute,
  type SkillLocalRelayDecision,
  SKILL_LOCAL_RELAY_PREFIX,
  decideSkillLocalRelay,
} from './contracts/skillLocalRelay.js'

export { type SkillTrainCompleteNotice, buildSkillTrainCompleteNotice } from './contracts/skillTrainNotice.js'
