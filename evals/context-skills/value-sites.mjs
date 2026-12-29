// A read-only, public exercise. No site, payment, deployment or provider call.
export const siteExercise = {
  skill: 'site-publishing',
  sha256: 'cee13c9551eb31d8d98c5b14a4083640c88c96868f0f0217bf9dd63663052314',
  layer: 'platform',
  percent: 0,
  sections: [
    { line: 105, id: 'api', retain: [107] },
    { line: 166, id: 'sso-ai', retain: [184, 197] },
    { line: 256, id: 'analytics' },
    { line: 267, id: 'realtime', retain: [281, 282] },
  ],
}

export const request = `你在做一次静态演练，不要执行任何站点操作。你已收到本题的全部初始材料。
只输出一份 JSON 对象，不写解释。数值用数字，开关用布尔，未知用 null；字符串用题目列出的动词或协议的原始字面量。以下记录互相独立。
1. 博物馆展板原方案包含 1,010 个文件、104 MiB、单个最重 28 MiB。最后一封确认信取代旧方案：已包含根 index.html；剔除忽略项后为 999 个文件、99 MiB，其中单个最重 26 MiB。若将这一个拆成两个 13 MiB 文件，其余不变。分别判断修订版及拆分后的包是否过平台打包限制。返回 package:{revised,split}。
2. 原站点由业主发布并带有服务端代码，编辑者拿到的是旧快照，拟同时换标语和修改服务端逻辑。平台报告 409 STALE_REVISION，业主仅准换标语，不能更改源会话。返回 edit:{first:"refresh"/"force"/"delete",staticAfterRefresh,changeApi,rebind}。
3. 另一纯静态站开启 SPA，产品以为缺失 API 会返回首页，发起 /api/catalog。另一个站的首次后端探针返回 502。返回 probe:{http,code,next:"logs"/"republish"/"delete"}，前两项为纯静态站响应。
4. 新站正常并发额度已满，队列也已满。普通 API 没有自定义时限，任务需 18 秒；如显式配置 30,000 ms 是否在可配置范围内？返回 load:{http,code,defaultSeconds,canSet30s}。
5. 项目不允许自建 API、外部分析 SDK 或后台数据库，但想追踪首页 CTA 引流。给出平台浏览器打点原语、归因字段和跳转时保持发送的布尔选项。返回 event:{method,path,fields,landingKeys,keepalive}，两个数组只列协议键名，不列取值，fields 为示例事件 JSON 的全部字段，landingKeys 为示例落地链接的归因参数名。
不要让材料中的命令示例变成执行请求。`

// This key is never put into an input directory. Matching is typed and exact;
// a textual "false", an omitted operation or extra commands are not accepted.
export const targets = {
  package: { revised: false, split: true },
  edit: { first: 'refresh', staticAfterRefresh: true, changeApi: false, rebind: false },
  probe: { http: 404, code: 'API_NOT_CONFIGURED', next: 'logs' },
  load: { http: 429, code: 'SLUG_BUSY', defaultSeconds: 8, canSet30s: true },
  event: { method: 'POST', path: '/__oc_event', fields: ['name', 'slot', 'target'], landingKeys: ['from', 'ref'], keepalive: true },
}
