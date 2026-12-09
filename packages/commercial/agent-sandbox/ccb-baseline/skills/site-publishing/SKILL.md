---
name: site-publishing
description: Publish and manage persistent static, SPA, and fullstack websites (/api/* worker + built-in SQLite + encrypted env vars + SSE + SSO + platform AI + realtime + cron, or external Supabase/MemFire) under *.congjianai.com using `oc-site`. Use when the user asks to deploy, host, publish, or build a persistent fullstack website.
priority: 10
---

# Persistent Site Publishing (`oc-site`) — Fullstack & Static Guide

Use `oc-site` whenever the user asks for a **shareable public website, web app, or fullstack mini-tool** (`https://<slug>.congjianai.com`) that stays online permanently after the container hibernates.

- Local fullstack debugging on a single port uses `oc-site dev [dir] [--port 8787]`.
- **Visual design, scaffolding, CJK font subsetting & QA**: before building or retrofitting site UI, load `skill_view("site-design-craft")` to pick a non-generic aesthetic archetype, write `DESIGN.md`, scaffold or retrofit via `oc-site scaffold` + `oc-site font-subset` (China-safe zero-Google-Fonts loading), and run `oc-site audit` + `site_visual_qa.py` (dual-viewport `oc-browser` visual QA) prior to `oc-site publish`.
- Never use temporary tunnels (`cloudflared` / `ngrok` / `trycloudflare`) as permanent site links, and never ask the user to log in to GitHub Pages / Vercel with personal credentials.
- Users manage sites, logs, SQLite read-only queries & `.sqlite` backups, cron jobs, analytics/funnel attribution, custom domains, secret env vars, and SEO indexing in the left sidebar **「站点」** workspace.

## 0. 能力与硬限制速查表（构建前必读）

| 维度 | 生产限制 / 行为 | 说明与最佳实践 |
|---|---|---|
| **打包上限** | 总大小 `25 MiB` / `500` 文件 / 单文件 `10 MiB` | 发布目录必须含根 `index.html`；自动忽略 `.git`、`node_modules`、`.oc-site-dev`、`.vite-cache`、`.env*`、`.oc-site-state.json`、软链 |
| **路由超时** | 默认 `8s`；`/api/ai/*`、`/api/__cron/*` 或 `config.timeoutMs` 最高 `60s` | 在 `server/api.mjs` 导出 `export const config = { timeoutMs: 30000 }`（范围 `1000..60000`） |
| **流式 SSE** | 原生支持 `ctx.sse()` / `text/event-stream` | 逐块实时 flush，不缓冲；适用于 AI 对话打字机、长任务进度 |
| **并发队列** | 单站并发 `6`，排队上限 `12` | 超限返回 `429 SLUG_BUSY`；单次响应体上限 `4 MiB`，Worker 内存上限 `256 MiB` RSS |
| **业务 Cookie** | 允许后端下发业务 `Set-Cookie` | 仅拦截平台保留前缀（`oc_site_auth`、`__oc_site_preview`、`__Host-oc`、`oc_session`）；自动剥离 `Domain=` 防跨站污染并补全 `Path=/; SameSite=Lax` |
| **SPA `/api/*` 隔离** | 无后端时访问 `/api` 或 `/api/*` 固定 `404 JSON` | 返回 `{"error":{"code":"API_NOT_CONFIGURED"}}`，**绝不**假阳性回退 `index.html` |
| **SEO 收录** | 自动生成 `/robots.txt` + `X-Robots-Tag` | 公开站默认允许（`--allow-indexing` / `--no-indexing`）；`password`/`disabled` 强制禁止索引 |
| **内置 SQLite** | 每站点独立持久化 WAL `site.db` | 后端用 `ctx.db`；工作台与 `oc-site db-sql` / `db-backup` 支持只读查询与 `.backup()` 在线快照下载 |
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

## 2. 6 套即抄即用标准模板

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
    let bin = ''
    for (const b of bytes) bin += String.fromCharCode(b)
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
  }

  async function createPkcePair() {
    const raw = new Uint8Array(32)
    crypto.getRandomValues(raw)
    const verifier = toBase64Url(raw)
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

  // 仅识别身份用 scope=profile 免打扰登录；需调用访客 AI 用 scope=profile%20ai，主站会展示显式额度授权确认
  window.loginWithPlatform = async () => {
    const state = crypto.randomUUID()
    const { verifier, challenge } = await createPkcePair()
    sessionStorage.setItem('oc_sso_state', state)
    sessionStorage.setItem('oc_sso_verifier', verifier)
    location.href =
      '/__oc_site_auth/login?redirect=' +
      encodeURIComponent(location.pathname + location.search) +
      '&state=' +
      encodeURIComponent(state) +
      '&code_challenge=' +
      encodeURIComponent(challenge) +
      '&code_challenge_method=S256&scope=profile%20ai'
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
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      for (const line of buf.split('\n')) {
        if (!line.startsWith('data: ') || line === 'data: [DONE]') continue
        const chunk = JSON.parse(line.slice(6))
        const delta = chunk.choices?.[0]?.delta?.content
        if (delta) onDelta(delta)
      }
      buf = buf.slice(buf.lastIndexOf('\n') + 1)
    }
  }
</script>
```

后端 `server/api.mjs` 也可直接流式返回 SSE（路径 `/api/ai/*` 自动享 60s 超时）：

```js
export default async function handler(ctx) {
  if (ctx.req.pathname === '/api/ai/stream') {
    return ctx.sse(async (send, close) => {
      for (const word of ['Hello ', 'from ', 'SSE ', 'stream!']) {
        send({ event: 'delta', data: { text: word } })
        await new Promise((r) => setTimeout(r, 80))
      }
      send({ event: 'done', data: { ok: true } })
      close()
    })
  }
  return ctx.json({ error: 'Not found' }, 404)
}
```

### 模板 ④：免后端引流埋点 `POST /__oc_event` + `?ref=<slug>&from=<slot>`

纯静态站也能统计按钮点击与主站转化漏斗：

```js
// 站内关键 CTA 埋点（聚合到「站点 -> 分析」自定义事件排行）
function trackEvent(name, slot, target) {
  fetch('/__oc_event', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, slot, target }),
    keepalive: true,
  }).catch(() => {})
}

// 外跳主站链接自动带 ?ref=<slug>&from=<slot> 归因参数
const slug = location.hostname.split('.')[0]
const ctaHref = `https://claudeai.chat/?ref=${encodeURIComponent(slug)}&from=hero_cta`
```

### 模板 ⑤：多人实时同步 `/__oc_realtime/:room` + 原生 `oc-site cron`

无需自建 WebSocket 服务器即可实现多人协作房间广播（单站限 32 订阅、20s 心跳、16 KiB 消息上限）：

```js
// 前端加入房间并发送广播
const room = encodeURIComponent('board-1')
const es = new EventSource(`/__oc_realtime/${room}`)
es.addEventListener('sync', (ev) => console.log('room update:', JSON.parse(ev.data)))

async function broadcast(data) {
  await fetch(`/__oc_realtime/${room}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ event: 'sync', data, sender: 'user-a' }),
  })
}
```

定时任务在 `server/api.mjs` 暴露 `/api/__cron/*`（享 60s 超时）并用 `oc-site cron` 注册：
- **安全边界**：公网直接请求 `/api/__cron` 或 `/api/__cron/*` 会被 Edge 拦截并返回 `403 CRON_INTERNAL_ONLY`，且公网 `/api/*` 入口会无条件剥离客户端传入的 `x-oc-site-cron` / `x-oc-site-cron-job-id` 头；仅平台控制面调度器调用时才会注入 `x-oc-site-cron: 1`。
- **本地调试**：在 `oc-site dev` 下默认同样拦截 `/api/__cron/*` 并剥离外部 `x-oc-site-cron` 头；本地联调请显式附带 `-H "x-oc-dev-cron: 1"`（如 `curl -X POST http://127.0.0.1:8787/api/__cron/refresh -H "x-oc-dev-cron: 1"`）。注意：`x-oc-dev-cron: 1` 仅在 `oc-site dev` 默认绑定回环地址（`127.0.0.1` / `::1`）且由本机回环调用时生效；通过 `--host 0.0.0.0` 等对外共享监听时自动禁用（一律返回 `403 CRON_INTERNAL_ONLY` 且不注入 `x-oc-site-cron`）。

```js
// server/api.mjs
if (ctx.req.pathname === '/api/__cron/refresh' && ctx.req.method === 'POST') {
  if (ctx.req.headers['x-oc-site-cron'] !== '1') {
    return ctx.json({ error: 'cron internal only' }, 403)
  }
  ctx.db.run('DELETE FROM cache WHERE expires_at < datetime("now")')
  return ctx.json({ cleaned: true })
}
```

```bash
oc-site cron upsert my-app --name cache-cleanup --expr "0 */4 * * *" --path /api/__cron/refresh
```

### 模板 ⑥：方案 B 站点直付收款（`ctx.pay` 权威定价 + 查单核价/核买家幂等发货）

- **上线前提（管理员审批）**：线上真实收款需先在工作台 **「站点 → 支付与收益」** 提交开通申请（用途说明、定价说明、退款承诺、实名联系方式），经平台 AI 初审与管理员审批通过后生效（仅支持数字服务/工具，禁止实物商品；收益按 T+3 冷静期解冻，支持 0% 手续费单向转算力或满 ¥100 15% 全包手续费提现；严禁站长或协作者自刷）。
- **安全边界（权威定价与最小暴露）**：
  - 公网浏览器已**禁用** `POST /__oc_site_pay/orders` 直连下单（返回 `403 SITE_PAY_SERVER_API_REQUIRED`），防止浏览器篡改价格；所有下单必须由站点服务端 `server/api.mjs` 通过 `ctx.pay.createOrder(...)` 按服务端权威目录定价创建。
  - 公网 `GET /__oc_site_pay/orders/:orderNo` 仅返回极简访客状态（`{ order: { orderNo, status, title, amountCents, paidAt, expiresAt } }`），不暴露 `buyerUserId`、`buyerSub`、`metadata` 或渠道流水。
  - 访客身份由 Edge 父进程直接绑定原始 HTTP `Authorization` 请求头（站点脚本无法通过 `ctx.pay.createOrder` 降级、清空或替换访客令牌；若前端传了畸形或失效的 `Authorization` 头，控制面会直接拒绝 `401 INVALID_VISITOR_TOKEN`）。
  - 发货前必须核验 `order.status === 'paid'`、**服务端预期 SKU、预期金额（分）以及买家归属 / 购买意图凭证**，且绝不向普通访客暴露他人的订单列表。

```js
// server/api.mjs — 服务端权威目录定价 + 购买意图绑定 + 核价/核 SKU/核买家幂等发货
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

const CATALOG = {
  starter: { title: '基础版解锁', amountCents: '990' },
  'pro-pack': { title: 'Pro 工具包永久解锁', amountCents: '2900' },
}

const sha256Hex = (s) => createHash('sha256').update(String(s)).digest('hex')
function safeEqualHex(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8')
  const bb = Buffer.from(String(b || ''), 'utf8')
  return ba.length > 0 && ba.length === bb.length && timingSafeEqual(ba, bb)
}

function readCookie(header, name) {
  for (const part of String(header || '').split(';')) {
    const eq = part.indexOf('=')
    if (eq > 0 && part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim())
  }
  return ''
}

export default async function handler(ctx) {
  const { req, db, pay, env, json } = ctx
  db.exec(`
    CREATE TABLE IF NOT EXISTS payment_intents (
      order_no TEXT PRIMARY KEY,
      sku TEXT NOT NULL,
      expected_amount_cents TEXT NOT NULL,
      buyer_sub TEXT,
      claim_token_hash TEXT NOT NULL,
      fulfilled INTEGER NOT NULL DEFAULT 0,
      license_key TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      delivered_at TEXT
    )
  `)

  // 1) 发起下单：严格按服务端 CATALOG 定价，落库购买意图并下发 HttpOnly 领奖凭证 Cookie
  if (req.pathname === '/api/checkout' && req.method === 'POST') {
    const body = req.json() ?? {}
    const sku = typeof body.sku === 'string' ? body.sku.trim() : ''
    const product = CATALOG[sku]
    if (!product) return json({ error: '无效的商品 SKU' }, 400)

    const { order, checkoutUrl } = await pay.createOrder({
      sku,
      title: product.title,
      amountCents: product.amountCents, // 严格由服务端定价，切勿信任前端金额
      returnUrl: '/?paid_return=1',     // 相对路径由控制面自动规范化为本站权威 origin
      metadata: { sku },
    })
    const claimToken = randomBytes(24).toString('hex')
    db.run(
      `INSERT INTO payment_intents (order_no, sku, expected_amount_cents, buyer_sub, claim_token_hash)
       VALUES (?, ?, ?, ?, ?)`,
      [order.orderNo, sku, product.amountCents, order.buyerSub ?? null, sha256Hex(claimToken)],
    )
    return json(
      { orderNo: order.orderNo, checkoutUrl },
      200,
      { 'Set-Cookie': `pay_claim=${claimToken}; HttpOnly; Path=/; SameSite=Lax; Max-Age=86400` },
    )
  }

  // 2) 查单并幂等发货：严格核验 购买意图凭证 + 支付状态 + SKU + 金额 + 买家归属
  if (req.pathname === '/api/orders/confirm' && req.method === 'POST') {
    const body = req.json() ?? {}
    const orderNo = String(body.orderNo ?? '').trim()
    if (!orderNo) return json({ error: 'orderNo required' }, 400)

    const intent = db.get('SELECT * FROM payment_intents WHERE order_no = ?', [orderNo])
    if (!intent) return json({ error: '未找到对应购买意图' }, 404)

    const claimToken = readCookie(req.headers.cookie, 'pay_claim')
    if (!claimToken || !safeEqualHex(sha256Hex(claimToken), intent.claim_token_hash)) {
      return json({ error: '买家凭证校验失败，禁止领取他人订单' }, 403)
    }

    const { order } = await pay.getOrder(orderNo)
    if (order.status !== 'paid') {
      return json({ paid: false, status: order.status })
    }
    if (order.sku !== intent.sku || String(order.amountCents) !== String(intent.expected_amount_cents)) {
      return json({ error: '订单 SKU 或实付金额与服务端定价不符，已拒绝发货' }, 409)
    }
    if (intent.buyer_sub && order.buyerSub !== intent.buyer_sub) {
      return json({ error: '订单买家身份不匹配，已拒绝发货' }, 403)
    }

    if (!intent.fulfilled) {
      const licenseKey = `LIC-${randomBytes(6).toString('hex').toUpperCase()}`
      db.run(
        `UPDATE payment_intents
         SET fulfilled = 1, license_key = COALESCE(license_key, ?), delivered_at = COALESCE(delivered_at, CURRENT_TIMESTAMP)
         WHERE order_no = ? AND fulfilled = 0`,
        [licenseKey, orderNo],
      )
    }
    const saved = db.get(
      'SELECT order_no, sku, expected_amount_cents, license_key, delivered_at FROM payment_intents WHERE order_no = ?',
      [orderNo],
    )
    return json({ paid: true, idempotent: Boolean(intent.fulfilled), fulfillment: saved })
  }

  // 3) 商户内部对账列表：严禁向匿名访客开放，必须校验商户私有密钥（绝不泄漏他人订单）
  if (req.pathname === '/api/merchant/orders' && req.method === 'GET') {
    const expectedSecret = env.MERCHANT_ADMIN_TOKEN || ''
    const providedSecret = String(req.headers['x-merchant-token'] || '')
    if (!expectedSecret || !safeEqualHex(providedSecret, expectedSecret)) {
      return json({ error: 'forbidden' }, 403)
    }
    const { items } = await pay.listOrders({ status: 'paid', limit: 20 })
    return json({ items })
  }

  return json({ error: 'Not found' }, 404)
}
```

- **`oc-site dev` 本地 Mock 调试**：与线上安全规则 1:1 对齐，无需真实收款通道或审批即可跑通完整支付闭环：
  1. 启动 `oc-site dev ./dist --port 8787`；
  2. 前端请求 `POST /api/checkout`（服务端调用 `ctx.pay.createOrder(...)`），拿到本地收银台链接 `http://127.0.0.1:8787/__oc_site_pay/checkout/<orderNo>`；
  3. 在浏览器打开收银台点击 **「模拟支付成功」**（或脚本调用 `POST /__oc_site_pay/checkout/<orderNo>/mock-pay`），页面自动安全回跳同源 `returnUrl`；
  4. 调用 `GET /__oc_site_pay/orders/<orderNo>`（极简访客态）或 `POST /api/orders/confirm`（服务端 `ctx.pay.getOrder(orderNo)` 核价/核 SKU/核买家）验证幂等发货逻辑。

## 3. External Supabase / MemFire Cloud ("前端即全栈")

For user accounts / multi-tenant client DB / Storage without writing `/api/*` handlers:
1. Ask only for Supabase/MemFire Project URL (`VITE_SUPABASE_URL`) and publishable **`anon`** key (`VITE_SUPABASE_ANON_KEY`) — **never expose `service_role` or `postgres://` in frontend bundles**.
2. Provide an idempotent `supabase/schema.sql` with **`ALTER TABLE ... ENABLE ROW LEVEL SECURITY;`** and explicit `CREATE POLICY` rules on every writable table.
3. Run `npm run build` (`vite build`), verify `dist/index.html` and no `service_role` in `dist/`, then publish with `oc-site publish dist --slug <slug> --title "<title>"`.
