---
name: site-publishing
description: 发布网站、公开分享网页或更新线上网站，先核上线授权；仅预览不发布。 Publish and manage persistent static, SPA, and fullstack websites (/api/* worker + built-in SQLite + encrypted env vars + SSE + SSO + platform AI + realtime + cron, or external Supabase/MemFire) under *.congjianai.com using `oc-site`. Use when the user asks to deploy, host, publish, or build a persistent fullstack website.
priority: 10
tags: [reference-for:coding-suite]
---

# Persistent Site Publishing (`oc-site`) — Fullstack & Static Guide

Use `oc-site` whenever the user asks for a **shareable public website, web app, or fullstack mini-tool** (`https://<slug>.congjianai.com`) that stays online permanently after the container hibernates.

只在用户要求公开发布或更新线上网站时执行发布。核对目标站点、可见性与原版本；回执不明先用 `oc-site info` 回读，别直接重发。

- Local fullstack debugging on a single port uses `oc-site dev [dir] [--port 8787]`.
- **Visual design, scaffolding, CJK font subsetting & QA**: before building or retrofitting site UI, load `skill_view("site-design-craft")` to pick a non-generic aesthetic archetype, write `DESIGN.md`, scaffold or retrofit via `oc-site scaffold` + `oc-site font-subset` (China-safe zero-Google-Fonts loading), and run `oc-site audit` + `site_visual_qa.py` (dual-viewport `oc-browser` visual QA) prior to `oc-site publish`.
- Never use temporary tunnels (`cloudflared` / `ngrok` / `trycloudflare`) as permanent site links, and never ask the user to log in to GitHub Pages / Vercel with personal credentials.
- Users manage sites, logs, SQLite read-only queries & `.sqlite` backups, cron jobs, analytics/funnel attribution, custom domains, secret env vars, and SEO indexing in the left sidebar **「站点」** workspace.

## 0. 能力与硬限制速查表（构建前必读）

| 维度 | 生产限制 / 行为 | 说明与最佳实践 |
|---|---|---|
| **打包上限** | 总大小 `100 MiB` / `1000` 文件 / 单文件 `25 MiB` | 发布目录必须含根 `index.html`；自动忽略 `.git`、`node_modules`、`.oc-site-dev`、`.vite-cache`、`.env*`、`.oc-site-state.json`、软链 |
| **静态资源传输** | 原生支持 `Range / 206` 与 `gzip / br` | 音视频及大静态文件支持字节范围请求（`206 Partial Content`），文本/JS/CSS 按客户端协商返回 `gzip` / `br` 压缩 |
| **路由超时** | 默认 `8s`；`/api/ai/*`、`/api/__cron/*` 或 `config.timeoutMs` 最高 `60s` | 在 `server/api.mjs` 导出 `export const config = { timeoutMs: 30000 }`（范围 `1000..60000`） |
| **流式 SSE** | 原生支持 `ctx.sse()` / `text/event-stream` | 逐块实时 flush，不缓冲；适用于 AI 对话打字机、长任务进度 |
| **并发队列** | 单站并发 `24`，排队上限 `64` | 超限返回 `429 SLUG_BUSY`；单次响应体上限 `4 MiB`，Worker 内存上限 `256 MiB` RSS |
| **Realtime 房间** | 单站上限 `256` 连接（`/__oc_realtime/:room`） | 20s 心跳、16 KiB 消息上限；适用于多人协作广播与状态同步 |
| **业务 Cookie** | 允许后端下发业务 `Set-Cookie` | 仅拦截平台保留前缀（`oc_site_auth`、`__oc_site_preview`、`__Host-oc`、`oc_session`）；自动剥离 `Domain=` 防跨站污染并补全 `Path=/; SameSite=Lax` |
| **SPA `/api/*` 隔离** | 无后端时访问 `/api` 或 `/api/*` 固定 `404 JSON` | 返回 `{"error":{"code":"API_NOT_CONFIGURED"}}`，**绝不**假阳性回退 `index.html` |
| **SEO 收录** | 自动生成 `/robots.txt` + `X-Robots-Tag` | 公开站默认允许（`--allow-indexing` / `--no-indexing`）；`password`/`disabled` 强制禁止索引 |
| **内置 SQLite** | 每站点独立持久化 WAL `site.db` | 后端用 `ctx.db`；工作台与 `oc-site db-sql` / `db-backup` 支持只读查询与 `.backup()` 在线快照下载 |
| **云端 PostgreSQL** | 独立隔离 PostgreSQL 16（`ctx.pg.query` / `ctx.pg.tx`） | 按会员等级配额绑定（**Lite 500 MiB / Pro 1 GiB / Max 2 GiB / Ultra 5 GiB**，免费版默认内置 200 MiB SQLite）；支持会话中通过 `oc-site pg provision <slug>` 自助开通与升档扩容 |
| **源码防覆盖** | 自动记录 `sourceDir` & 保护 `origin_session_id` | 发布 `./dist` 时自动记录源码工程根；后续更新默认不覆写原绑定会话，传 `--bind-origin` 才重绑 |

## 1. Quick Commands (`oc-site`)

```bash
# 黄金建站脚手架与已有站无损改造（薄转发至 site-design-craft/scripts/scaffold_site.py）
oc-site scaffold new ./my-site --prompt "社区手冲咖啡馆官网" --fullstack --font-subset auto --json
oc-site scaffold inspect ./existing-site --json
oc-site scaffold retrofit ./existing-site --strategy in-place --strip-external-fonts --font-subset auto --json
oc-site scaffold retrofit ./existing-site --strategy migrate --out ./my-site-v2 --font-subset auto --json

# 本地 WOFF2 中文字体子集化（SIL OFL 合规，改文案后可幂等重跑）
oc-site font-subset list --json
oc-site font-subset build ./my-site --preset auto --weights regular,bold --inject --apply-selectors display --json

# 本地单端口全栈开发（自动热加载 server/api.{mjs,ts} + 本地 SQLite + SSE + Mock AI/Realtime/Pay）
oc-site dev ./dist --port 8787

# 发布前离线静态预检（<200ms：打包限制、墙外字体/图床、本地字体子集门禁、密钥/localhost 泄漏、HTML 卫生；--strict 时 warn 也判失败）
oc-site audit ./dist

# 发布静态/SPA 构建目录（含自动识别源码根 sourceDir；可用 --source-dir 显式指定）
oc-site publish ./dist --slug my-app --title "我的应用"
oc-site publish ./dist --slug my-app --source-dir /home/agent/.openclaude/workspace/my-app

# 发布全栈应用（自动用 esbuild 把 .ts 或第三方 npm 依赖打成单文件 __oc_server/api.mjs，并自动发布后探活）
oc-site publish ./dist --api ./server/api.ts --slug my-app --title "全栈应用"
# （若发布 ./dist、./build、./public 等构建目录且目录内无 API，会自动识别父工程根的 server/api.{mjs,ts,js} 或 api/index.{mjs,ts,js} 一并打包；纯静态发布传 --no-api）

# 单 HTML / 口令保护 / 关闭 SPA 回退 / 禁止搜索引擎收录 / 重绑源会话
oc-site publish ./index.html --slug demo-card --title "交互名片"
oc-site publish ./dist --slug team-notes --visibility password --password "secret-pass"
oc-site publish ./out --slug docs-site --no-spa --no-indexing
oc-site publish ./dist --slug my-app --bind-origin

# 运维诊断：日志、数据库只读检查与 .sqlite 备份、Cron 定时任务
oc-site logs my-app --limit 100
oc-site db-inspect my-app --table notes
oc-site db-sql my-app "SELECT id, body FROM notes ORDER BY id DESC LIMIT 20"
oc-site db-backup my-app --out ./my-app-backup.sqlite
oc-site cron list my-app
oc-site cron upsert my-app --name sync --expr "0 */6 * * *" --path /api/__cron/sync
oc-site cron run my-app <jobId>
oc-site cron delete my-app <jobId>

# 云端 PostgreSQL 自助开通、SQL 执行与销毁
oc-site pg status my-app
oc-site pg provision my-app
oc-site pg sql my-app "CREATE TABLE IF NOT EXISTS items (id SERIAL PRIMARY KEY, name TEXT NOT NULL)"
oc-site pg delete my-app --yes

# 环境变量、协作拉取与域名管理
oc-site list
oc-site info my-app
oc-site pull my-app ./my-app          # 注意：有真实源码目录时应直接改源码再 build+publish，勿用 pull 覆盖源码
oc-site rename my-app my-app-v2
oc-site update my-app --visibility public
oc-site update my-app --custom-domain app.example.com
oc-site verify-domain my-app
oc-site env-set my-app DEEPSEEK_API_KEY "sk-..." --secret
oc-site env-list my-app
oc-site env-unset my-app DEEPSEEK_API_KEY
oc-site analytics my-app --days 7
oc-site delete my-app
```

Rules:
- `oc-site publish` saves `.oc-site-state.json` (base revision & content SHA-256) for optimistic concurrency (`409 STALE_REVISION`).
- **改造已有线上站点安全闭环**：先 `oc-site info <slug>` 核对 `sourceDir`/`hasServerApi`/`edgeRevision`；无本机源码目录时再 `oc-site pull <slug> ./work-<slug>` → `oc-site scaffold inspect` / `retrofit`（外部备份隔离，无损保留 `server/api.*` 与 `.oc-site-state.json`）→ 改文案后幂等重跑 `oc-site font-subset` → `oc-site audit` + `site_visual_qa.py` 对比验证 → `oc-site publish`（自动携带乐观锁；**默认不传 `--bind-origin`**，防误覆写原绑定会话）。
- Collaborators (`editor`) can update static assets while keeping an existing owner-approved `server/api.mjs` unchanged, but cannot introduce or modify server code.
- If post-publish probe reports `500`/`502`, inspect `oc-site logs <slug>` and fix the handler instead of blindly rewriting/deleting the site.

## 2. 7 套即抄即用标准模板

### 模板 ①：`esbuild` 单文件打包（TypeScript / 第三方 npm 依赖）

沙箱运行期**不挂载 `node_modules`**（仅内置 `better-sqlite3` 与 `node:*`）。`oc-site publish` 检测到 `.ts` 或第三方依赖时会自动调用容器 `esbuild` 打包；若需手动验证打包体积或语法：

```bash
esbuild ./server/api.ts --bundle --format=esm --platform=node \
  --external:better-sqlite3 --external:node:* --outfile=./dist/__oc_server_check.mjs
```

`server/api.ts` 标准结构（含路由、SQLite、业务 Cookie 与 60s 超时）：

```ts
export const config = { timeoutMs: 30_000 } // 非 /api/ai/*、/api/__cron/* 路由可按需放宽至 <=60000ms

export default async function handler(ctx: {
  req: { method: string; url: string; pathname: string; query: Record<string, string>; headers: Record<string, string>; body: Buffer; json(): any; text(): string }
  env: Record<string, string>
  db: { exec(sql: string): void; query(sql: string, ...p: unknown[]): any[]; all(sql: string, ...p: unknown[]): any[]; get(sql: string, ...p: unknown[]): any; run(sql: string, ...p: unknown[]): { changes: number; lastInsertRowid: number | string } }
  site: { slug: string; revision: number }
  json(data: unknown, status?: number, headers?: Record<string, string>): unknown
  text(str: string, status?: number, headers?: Record<string, string>): unknown
  sse(fn?: (send: (payload: unknown) => void, close: () => void) => Promise<void> | void, headers?: Record<string, string>): unknown
  ai: { chat(opts: { visitorToken?: string; messages: Array<{ role: string; content: string }>; model?: string; stream?: boolean }): Promise<any> }
  pay: {
    createOrder(opts: { sku?: string; title: string; amountCents: number | string; returnUrl?: string; metadata?: Record<string, unknown>; scene?: 'native' | 'h5' }): Promise<{ order: any; checkoutUrl: string }>
    getOrder(orderNo: string): Promise<{ order: any }>
    listOrders(opts?: { buyerSub?: string; sku?: string; status?: string; limit?: number }): Promise<{ items: any[] }>
  }
}) {
  const { req, db, json } = ctx
  db.exec('CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP)')

  if (req.pathname === '/api/health') {
    return json({ ok: true, slug: ctx.site.slug })
  }
  if (req.pathname === '/api/notes' && req.method === 'POST') {
    const body = req.json() ?? {}
    db.run('INSERT INTO notes (body) VALUES (?)', [String(body.body ?? '')])
    return json({ ok: true }, 201, { 'Set-Cookie': 'guest_pref=compact; Max-Age=86400' })
  }
  if (req.pathname === '/api/notes' && req.method === 'GET') {
    return json({ notes: db.all('SELECT id, body, created_at FROM notes ORDER BY id DESC LIMIT 50') })
  }
  return json({ error: 'Not found' }, 404)
}
```

### 模板 ②：`oc-site dev` 单端口全栈本地开发

无需同时起 Vite + 后端两套端口再配代理，构建后（或纯 HTML + `server/api.mjs`）直接单端口启动：

```bash
# Vite 项目示例：先 vite build，再单端口 1:1 模拟线上 Edge + SQLite + SSE + Realtime
npm run build && oc-site dev ./dist --port 8787
```

- 持久化数据库在 `./dist/.oc-site-dev/site.db`（`publish` 自动忽略 `.oc-site-dev/`，线上静态路由亦禁止访问）；修改 `server/api.mjs`（或 `../server/api.ts`）保存即热加载，无需重启进程。
- 内置 `/__oc_site_pay/*` 与 `ctx.pay` 本地 Mock 支付收银台（无需审批或真实资金即可完成下单 → 一键模拟支付成功 → 回跳发货闭环）。
- 若无 `server/api.mjs`，访问 `http://127.0.0.1:8787/api/test` 会与线上一致返回 `404 API_NOT_CONFIGURED` JSON。
- 校验通过后直接 `oc-site publish ./dist --slug my-app --title "我的全栈应用"`（会自动打包父工程 `../server/api.{mjs,ts,js}`，与 `oc-site dev ./dist` 入口发现规则完全一致；如需强制纯静态发布传 `--no-api`）。

### 模板 ③：子站轻 OAuth SSO + 站内直调平台 AI（流式 SSE）

适合“无需用户自备 API Key、识别真实从简账号身份（脱敏 `clv_...`）并调用平台 AI”的场景：

```html
<script type="module">
  const SITE_SLUG = 'my-app' // 填写真实站点 slug，切勿用自定义域名首段猜测

  function toBase64Url(bytes) {
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
  }

  async function createPkcePair() {
    const verifier = toBase64Url(crypto.getRandomValues(new Uint8Array(32)))
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))
    return { verifier, challenge: toBase64Url(digest) }
  }

  // 1) 从简轻 OAuth 登录：发起前生成随机 state 与 PKCE S256 verifier 绑定当前浏览器，回调时严格比对并一次性删除
  const params = new URLSearchParams(location.search)
  const code = params.get('code')
  if (code) {
    const returnedState = params.get('state')
    const savedState = sessionStorage.getItem('oc_sso_state')
    const code_verifier = sessionStorage.getItem('oc_sso_verifier')
    sessionStorage.removeItem('oc_sso_state')
    sessionStorage.removeItem('oc_sso_verifier')
    if (!returnedState || !savedState || returnedState !== savedState || !code_verifier) {
      history.replaceState({}, '', location.pathname)
      throw new Error('SSO state or PKCE verifier mismatch: login rejected')
    }
    // 换票 URL 必须通过 ?slug=... 传入真实站点 slug，确保绑定已验证自定义域名时浏览器跨域 OPTIONS 预检通过
    const tokRes = await fetch(`https://claudeai.chat/api/sites/oauth/token?slug=${encodeURIComponent(SITE_SLUG)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, code_verifier }),
    })
    if (!tokRes.ok) throw new Error('SSO token exchange failed')
    const { token, user } = await tokRes.json()
    sessionStorage.setItem('oc_visitor_tok', token)
    sessionStorage.setItem('oc_visitor_user', JSON.stringify(user)) // { sub: 'clv_...', displayName }
    history.replaceState({}, '', location.pathname)
  }

  window.loginWithPlatform = async () => {
    const state = crypto.randomUUID()
    const { verifier, challenge } = await createPkcePair()
    sessionStorage.setItem('oc_sso_state', state)
    sessionStorage.setItem('oc_sso_verifier', verifier)
    location.href = `/__oc_site_auth/login?redirect=${encodeURIComponent(location.pathname + location.search)}&state=${encodeURIComponent(state)}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&scope=profile%20ai`
  }

  // 2) 同源直调平台 AI（支持 SSE 流式打字机）
  window.askAiStream = async (prompt, onDelta) => {
    const token = sessionStorage.getItem('oc_visitor_tok')
    if (!token) return window.loginWithPlatform()
    const res = await fetch('/__oc_site_ai/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: prompt }] }),
    })
    const reader = res.body.getReader(), decoder = new TextDecoder()
    let buf = ''
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      for (const line of buf.split('\n')) {
        if (!line.startsWith('data: ') || line === 'data: [DONE]') continue
        const delta = JSON.parse(line.slice(6)).choices?.[0]?.delta?.content
        if (delta) onDelta(delta)
      }
      buf = buf.slice(buf.lastIndexOf('\n') + 1)
    }
  }
</script>
```
后端 `server/api.mjs` 也可流式返回 SSE（`/api/ai/*` 享 60s 超时）：
```js
export default async function handler(ctx) {
  if (ctx.req.pathname === '/api/ai/stream') {
    return ctx.sse(async (send, close) => {
      for (const word of ['Hello ', 'from ', 'SSE!']) { send({ event: 'delta', data: { text: word } }); await new Promise((r) => setTimeout(r, 80)) }
      send({ event: 'done', data: { ok: true } }); close()
    })
  }
  return ctx.json({ error: 'Not found' }, 404)
}
```

### 模板 ④：免后端引流埋点 `POST /__oc_event` + `?ref=<slug>&from=<slot>`

纯静态站也能统计按钮点击与主站转化漏斗。

**别把请求成功当作已经计数。** 按钮可以显示中文，事件 `name` 用稳定标识（1–64 位，仅字母 A–Z / a–z、数字及 `_.:/-`，如 `book_demo`），不要拿“预约演示”直接当事件名。平台预览请求即使返回 200 也不计入正式统计。用户只要预览时不要公开站点；核验正式转化时用已有获准访问的统计核对事件与位置，没看到计数就说明未确认，别擅自制造线上点击。

```js
function trackEvent(name, slot, target) {
  fetch('/__oc_event', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, slot, target }), keepalive: true }).catch(() => {})
}
const ctaHref = `https://claudeai.chat/?ref=${encodeURIComponent(location.hostname.split('.')[0])}&from=hero_cta`
```

### 模板 ⑤：多人实时同步 `/__oc_realtime/:room` + 原生 `oc-site cron`

无需自建 WebSocket 服务器即可实现多人协作房间广播（单站限 256 连接、20s 心跳、16 KiB 消息上限）：

```js
const room = encodeURIComponent('board-1')
const es = new EventSource(`/__oc_realtime/${room}`)
es.addEventListener('sync', (ev) => console.log('room update:', JSON.parse(ev.data)))
async function broadcast(data) {
  await fetch(`/__oc_realtime/${room}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ event: 'sync', data, sender: 'user-a' }) })
}
```

定时任务在 `server/api.mjs` 暴露 `/api/__cron/*`（享 60s 超时）并用 `oc-site cron` 注册：
- **安全边界**：公网直接请求 `/api/__cron` 或 `/api/__cron/*` 会被 Edge 拦截并返回 `403 CRON_INTERNAL_ONLY`，且公网 `/api/*` 入口会无条件剥离客户端传入的 `x-oc-site-cron` / `x-oc-site-cron-job-id` 头；仅平台控制面调度器调用时才会注入 `x-oc-site-cron: 1`。
- **本地调试**：在 `oc-site dev` 下默认同样拦截 `/api/__cron/*` 并剥离外部 `x-oc-site-cron` 头；本地联调请显式附带 `-H "x-oc-dev-cron: 1"`（如 `curl -X POST http://127.0.0.1:8787/api/__cron/refresh -H "x-oc-dev-cron: 1"`）。注意：`x-oc-dev-cron: 1` 仅在 `oc-site dev` 默认绑定回环地址（`127.0.0.1` / `::1`）且由本机回环调用时生效；通过 `--host 0.0.0.0` 等对外共享监听时自动禁用（一律返回 `403 CRON_INTERNAL_ONLY` 且不注入 `x-oc-site-cron`）。

```js
// server/api.mjs
if (ctx.req.pathname === '/api/__cron/refresh' && ctx.req.method === 'POST') {
  if (ctx.req.headers['x-oc-site-cron'] !== '1') return ctx.json({ error: 'cron internal only' }, 403)
  ctx.db.run('DELETE FROM cache WHERE expires_at < datetime("now")')
  return ctx.json({ cleaned: true })
}
```
```bash
oc-site cron upsert my-app --name cache-cleanup --expr "0 */4 * * *" --path /api/__cron/refresh
```

### 模板 ⑥：方案 B 站点直付收款（`ctx.pay` 权威定价）

- **上线前提**：线上真实收款需在工作台 **「站点 → 支付与收益」** 提交开通申请，经平台 AI 初审与管理员审批通过后生效（仅支持数字服务/工具，收益 T+3 冷静期解冻，支持 0% 手续费单向转算力或满 ¥100 25% 手续费提现；严禁自刷）。
- **核心安全边界**：
  - 浏览器直连 `POST /__oc_site_pay/orders` 已禁用（返回 `403 SITE_PAY_SERVER_API_REQUIRED`），所有下单必须由 `server/api.mjs` 调用 `ctx.pay.createOrder(...)` 按服务端目录权威定价创建，并绑定 `pay_claim` 等购买意图凭证。
  - 公网 `GET /__oc_site_pay/orders/:orderNo` 仅返回极简访客态；发货前必须核验 `order.status === 'paid'`、预期 SKU、预期金额（分）及买家归属/凭证。
- **详细参考与完整代码模板**：见 [references/site-pay.md](references/site-pay.md)（含 `ctx.pay` 签名、服务端核价幂等发货完整模板，以及 `oc-site dev` + `/__oc_site_pay/checkout/:orderNo` 本地 Mock 调试闭环）。

### 模板 ⑦：云端 PostgreSQL（`ctx.pg`）自助开通与使用

- **开通与升档扩容**：用户在会话要求开通云端 PG / 升级 PostgreSQL 时，先执行 `oc-site pg status <slug>` 查看当前状态与配额，或直接执行 `oc-site pg provision <slug>`（已开通且会员升档时同样可调用以同步扩容）。
- **免费版拦截处理**：若返回 `PLAN_UPGRADE_REQUIRED`，清晰告知用户当前为免费版（默认内置 200 MiB SQLite），列出 **Lite 500 MiB / Pro 1 GiB / Max 2 GiB / Ultra 5 GiB** 四档配额并引导升级会员。
- **表结构初始化与验数**：开通后可直接用 `oc-site pg sql <slug> "CREATE TABLE IF NOT EXISTS ..."` 执行建表与查询验数。
- **销毁安全确认**：删除云端库不可逆，**必须经用户明确确认后**再执行 `oc-site pg delete <slug> --yes`。
- **服务端用法**（开通后在 `server/api.mjs` 直接调用 `ctx.pg.query` / `ctx.pg.tx`，无需连接串）：

```js
// server/api.mjs
export default async function handler(ctx) {
  if (ctx.req.pathname === '/api/items' && ctx.req.method === 'POST') {
    const body = ctx.req.json() ?? {}
    const res = await ctx.pg.query('INSERT INTO items (name) VALUES ($1) RETURNING id, name', [String(body.name ?? '')])
    return ctx.json({ item: res.rows[0] }, 201)
  }
  if (ctx.req.pathname === '/api/items/batch' && ctx.req.method === 'POST') {
    const results = await ctx.pg.tx([
      { sql: 'INSERT INTO items (name) VALUES ($1) RETURNING id', params: ['alpha'] },
      { sql: 'INSERT INTO items (name) VALUES ($1) RETURNING id', params: ['beta'] },
    ])
    return ctx.json({ results })
  }
  return ctx.json({ error: 'Not found' }, 404)
}
```

## 3. External Supabase / MemFire Cloud ("前端即全栈")

For user accounts / multi-tenant client DB / Storage without writing `/api/*` handlers:
1. Ask only for Supabase/MemFire Project URL (`VITE_SUPABASE_URL`) and publishable **`anon`** key (`VITE_SUPABASE_ANON_KEY`) — **never expose `service_role` or `postgres://` in frontend bundles**.
2. Provide an idempotent `supabase/schema.sql` with **`ALTER TABLE ... ENABLE ROW LEVEL SECURITY;`** and explicit `CREATE POLICY` rules on every writable table.
3. Run `npm run build` (`vite build`), verify `dist/index.html` and no `service_role` in `dist/`, then publish with `oc-site publish dist --slug <slug> --title "<title>"`.
