// The bridge pins GFLOW_CLI_EXIT_CODES=1. Use the stable codes, never raw Google
// errors (which can contain account identifiers). 31 also covers a crashed editor:
// the user should check the project, not be told their session definitely expired.
const signIn = 'Google Flow 需要验证账号。请重新登录并确认能打开创作项目。'
const flowIssues = new Map<string, string>([
  ['FLOW_POOL_QUOTE_UNREADABLE', '未能读取 Flow 本次生成所需的点数，未提交生成。请稍后重试。'],
  ['FLOW_POOL_QUOTE_OVER_CAP', 'Flow 报价超过本次点数上限，未提交生成。请联系管理员核对报价。'],
  ['FLOW_POOL_QUOTE_CHANGED', 'Flow 报价在提交前发生变化，未提交生成。请核对点数后再试。'],
  ['FLOW_POOL_RESUME_TIMEOUT', 'Flow 浏览器启动或恢复超时，未提交生成，请稍后重试。'],
  ['FLOW_POOL_CHECK_ASPECT', 'Flow 未能核对画幅，未提交生成，未扣费。请核对该项设置或联系管理员检查编辑器。'],
  ['FLOW_POOL_CHECK_DURATION', 'Flow 未能核对时长，未提交生成，未扣费。请核对该项设置或联系管理员检查编辑器。'],
  ['FLOW_POOL_CHECK_MODEL', 'Flow 未能核对模型，未提交生成，未扣费。请核对该项设置或联系管理员检查编辑器。'],
  ['FLOW_POOL_CHECK_MODE', 'Flow 未能核对生成模式，未提交生成，未扣费。请核对该项设置或联系管理员检查编辑器。'],
  ['FLOW_POOL_CHECK_QUANTITY', 'Flow 未能核对生成数量，未提交生成，未扣费。请核对该项设置或联系管理员检查编辑器。'],
  ['FLOW_POOL_CHECK_PICKER', 'Flow 未能核对素材选择，未提交生成，未扣费。请核对该项设置或联系管理员检查编辑器。'],
  ['FLOW_POOL_CHECK_ATTACH', 'Flow 未能核对素材上传，未提交生成，未扣费。请核对该项设置或联系管理员检查编辑器。'],
  ['FLOW_POOL_CHECK_FRAME_BINDING', 'Flow 未能核对首尾帧绑定，未提交生成，未扣费。请核对该项设置或联系管理员检查编辑器。'],
  ['FLOW_POOL_CHECK_PROMPT', 'Flow 未能核对提示词填入，未提交生成，未扣费。请核对该项设置或联系管理员检查编辑器。'],
  ['FLOW_POOL_CHECK_SETTINGS', 'Flow 未能核对生成设置，未提交生成，未扣费。请核对该项设置或联系管理员检查编辑器。'],
  ['FLOW_POOL_PREFLIGHT', 'Flow 提交前检查未通过，未提交生成。请核对素材上传与帧绑定、模型、时长、画幅和点数。'],
  ['FLOW_POOL_BUSY', '服务窗口正在使用或有未处理的草稿，请管理员检查并交还窗口。'],
  ['FLOW_POOL_LOGIN', '共享账号需要管理员验证登录，你不需要登录 Google。'],
  ['FLOW_POOL_CONSENT', '素材上传需管理员在 Flow 确认授权，尚未生成。'],
  ['FLOW_POOL_UNAVAILABLE', 'Google Flow 服务暂不可用，请稍后重试或联系管理员。'],
  ['FLOW_BUSY', 'Flow 排队超时，未提交生成。可在服务窗口空闲后单独重试。'],
  ['FLOW_POOL_UNCERTAIN', '生成结果待核实，请勿重复提交，管理员可检查服务账号。'],
  ['FLOW_STUDIO_BROWSER_OFFLINE', '工坊的 Flow 浏览器暂未连接，请稍后再试。'],
  ['FLOW_STUDIO_BROWSER_LOGIN', 'Flow 需要本人授权。请在画布的「Flow 连接」完成验证后交还控制。'],
  ['FLOW_STUDIO_BROWSER_BUSY', 'Flow 正在由你操作，或提示框有未发送的内容。请清空草稿并交还控制。'],
  ['FLOW_STUDIO_BROWSER_SETUP', '无法核对 Flow 模型、素材或点数，未提交。请打开「Flow 连接」检查项目。'],
  ['FLOW_STUDIO_BROWSER_UNCERTAIN', 'Flow 可能已提交，请先在「Flow 连接」查看作品和点数，不要重复提交。'],
  ['FLOW_CLI_EXIT_3', signIn],
  ['FLOW_CLI_EXIT_8', signIn],
  ['FLOW_CLI_EXIT_12', signIn],
  ['FLOW_CLI_EXIT_14', signIn],
  ['FLOW_CLI_EXIT_38', signIn],
  ['FLOW_CLI_EXIT_39', '当前 Google 账号无法使用 Flow，请检查账号权限。'],
  ['FLOW_CLI_EXIT_31', 'Google Flow 编辑器未打开。请检查登录状态，确认能进入创作项目。'],
  ['FLOW_CLI_EXIT_46', '请由账号本人在 Google Flow 确认素材上传声明。'],
  ['FLOW_CLI_EXIT_23', 'Google Flow 未能确认生成结果。请先检查项目和积分记录，避免重复提交。'],
])

export function flowCandidateFailure(code: string): string {
  const advice = flowIssues.get(code) ?? `Google Flow 生成失败（${code}）。`
  return `${advice}原镜头未改动。`
}

/** Provider availability is separate from a model's quality or capability on this request. */
export const PAUSE_PROVIDER_CODES = [
  ...flowIssues.keys(),
  'IMAGE_DAILY_LIMIT',
  'MUSE_BRIDGE_LOST',
  'MUSE_SOURCE_FETCH_FAILED',
  'MUSE_SOURCE_TOO_LARGE',
] as const

export function pausesProvider(code: string | null | undefined): boolean {
  return PAUSE_PROVIDER_CODES.some((value) => value === code)
}

// No new execution was admitted: retain the take, id and reservation. FLOW_BUSY
// itself can be a persisted terminal queue timeout, not a capacity signal.
export const waitsForProvider = (code: string) =>
  code === 'IMAGE_REQUEST_IN_PROGRESS' || code === 'IMAGE_CONCURRENCY_LIMIT' || code === 'FLOW_QUEUE_FULL'

// Workflow DAG failures cancel only dependent nodes, not the whole project.
export function providerIssue(code: string): string | undefined {
  if (code === 'IMAGE_DAILY_LIMIT') return '图片服务今天的额度已用完。'
  if (code === 'MUSE_SOURCE_TOO_LARGE') return '视频服务无法接收这张首帧。'
  if (code === 'MUSE_BRIDGE_LOST' || code === 'MUSE_SOURCE_FETCH_FAILED') return '视频服务暂时无法接收首帧。'
  return flowIssues.get(code)
}

export function providerPauseMessage(code: string): string {
  const advice = providerIssue(code) ?? '视频服务暂时无法接收首帧。'
  return `${advice}制作已暂停，已有结果会保留。`
}
