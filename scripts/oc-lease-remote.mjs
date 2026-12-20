#!/usr/bin/env node
/** Remote fallback for oc-lease when the Agent container has no host SQLite mount. */

import { readFileSync } from 'node:fs'

const base = String(
  process.env.OPENCLAUDE_V3_MASTER_BASE_URL || process.env.OC_V5_RELEASE_BRIDGE_URL || '',
).replace(/\/+$/, '')
const token =
  process.env.OPENCLAUDE_V3_CONTAINER_TOKEN ||
  (() => {
    const path = process.env.OPENCLAUDE_V3_CONTAINER_TOKEN_FILE
    if (!path) return ''
    try {
      return readFileSync(path, 'utf8').trim()
    } catch {
      return ''
    }
  })()

if (!base || !token) {
  console.error(
    '✗ 远程发布桥未配置:需要 OPENCLAUDE_V3_MASTER_BASE_URL/OC_V5_RELEASE_BRIDGE_URL 与 container token',
  )
  process.exit(2)
}

function die(message) {
  console.error(`✗ ${message}`)
  process.exit(2)
}
function value(args, flag) {
  const i = args.indexOf(flag)
  return i >= 0 ? args[i + 1] : undefined
}
function has(args, flag) {
  return args.includes(flag)
}
function parseRegister(args) {
  const resource = value(args, '--resource')
  const mode = value(args, '--mode')
  if (resource !== 'deploy:selfhost' || mode !== 'ride')
    die('远程发布桥只支持 deploy:selfhost ride')
  const sha = value(args, '--sha')
  const prRaw = value(args, '--pr')
  if ((sha ? 1 : 0) + (prRaw ? 1 : 0) !== 1) die('必须提供 --sha 或 --pr(仅一个)')
  if (sha && !/^[0-9a-f]{40}$/.test(sha)) die('--sha 必须是 40 位小写 sha')
  const pr = prRaw ? Number(prRaw.replace(/^#/, '')) : undefined
  if (prRaw && (!Number.isSafeInteger(pr) || pr < 1)) die('--pr 必须是正整数')
  const callback = value(args, '--callback') || 'auto'
  const callbackSession = value(args, '--callback-session') || process.env.OPENCLAUDE_SESSION_KEY
  if (callback === 'auto' && !callbackSession)
    die('callback=auto 必须提供 --callback-session 或 OPENCLAUDE_SESSION_KEY')
  const autoMerge =
    has(args, '--auto-merge') ||
    args.includes('--auto-merge=true') ||
    args.includes('--auto-merge=1')
  if (autoMerge && !prRaw) die('--auto-merge 只能与 --pr 配合使用')
  const body = {
    resource,
    mode,
    ...(sha ? { sha } : { pr }),
    ...(value(args, '--lane') ? { lane: value(args, '--lane') } : {}),
    ...(autoMerge ? { autoMerge: true } : {}),
    ...(value(args, '--merge-method') ? { mergeMethod: value(args, '--merge-method') } : {}),
    ...(value(args, '--lock-head') ? { lockHead: value(args, '--lock-head') } : {}),
    ...(value(args, '--ticket') ? { ticket: value(args, '--ticket') } : {}),
    callback,
    ...(callbackSession ? { callbackSession } : {}),
    ...(value(args, '--on-success') ? { onSuccess: value(args, '--on-success') } : {}),
  }
  return body
}

async function call(path, method, body) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(20_000),
  })
  const text = await response.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  if (!response.ok)
    die(json?.error?.message || json?.message || `宿主发布桥 HTTP ${response.status}`)
  return json
}

const [command, ...args] = process.argv.slice(2)
if (command === 'register') {
  const result = await call('/v3/release/ride', 'POST', parseRegister(args))
  if (result?.leaseId)
    console.log(`✓ lease ${result.leaseId} 已通过宿主发布桥登记 lane=${result.lane || 'auto'}`)
  if (result?.output) console.log(result.output)
  process.exit(0)
}
if (command === 'status') {
  const params = new URLSearchParams()
  const resource = value(args, '--resource')
  const id = value(args, '--id')
  if (!id || !/^[A-Za-z0-9_-]{4,128}$/.test(id)) die('status 必须提供合法 --id(不能枚举全部租约)')
  if (resource) params.set('resource', resource)
  if (id) params.set('id', id)
  const result = await call(`/v3/release/status${params.size ? `?${params}` : ''}`, 'GET')
  console.log(
    JSON.stringify({
      leases: result?.leases || [],
      pr_leases: result?.prLeases || [],
      trains: result?.trains || [],
      outbox_pending: result?.outboxPending || [],
    }),
  )
  process.exit(0)
}
die('远程发布桥仅支持 register/status；cancel/train 必须在宿主发布环境执行')
