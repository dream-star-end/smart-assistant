// Google Flow pooled native AI upscale core (OCV5-1546).
// Runs in a disposable tab on the originating flow-pool-<slot> browser profile,
// verifying the project seal before any interaction and enforcing zero-credit guardrails.

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createLimitRegistry } from '@openclaude/kernel'
import { z } from 'zod'
import { FLOW_JOB_ID_RE, FlowError, type FlowKind, sniffFlowMime } from './protocol.js'
import { validSlot, type Slot } from './servicePool.js'
import {
  DEFAULT_FLOW_POOL_CONTAINER,
  assertFlowPoolContainerName,
} from './poolContainer.js'

const _lim = createLimitRegistry()
_lim.register({
  id: 'commercial.flow_pool_upscale.origin_ttl_ms',
  domain: 'commercial.flow_pool_upscale',
  tier: 'L1_protocol',
  unit: 'ms',
  rationale: 'Align Flow pooled upscale origin metadata TTL with 24h FlowRetention window',
  onHit: 'fail_loud',
  owner: 'commercial-flow',
  value: 24 * 60 * 60 * 1000,
})

export type FlowPoolUpscaleScale = '1080p' | '4k'

export interface FlowPoolUpscaleRecord {
  jobId: string
  userId: string
  slot: Slot
  epoch: number
  kind: FlowKind
  project: string
  seal?: string
  count: number
  mediaId?: string
  durationSec?: number | null
  createdAt: number
}

export interface FlowPoolUpscaleOutput {
  bytes: Buffer
  mime: string
  durationMs?: number
}

export type FlowPoolUpscaleRunner = (input: {
  slot: Slot
  project: string
  seal?: string
  count: number
  kind: FlowKind
  scale: FlowPoolUpscaleScale
  mediaId?: string
  maxFlowCredits?: number
  container?: string
  signal: AbortSignal
}) => Promise<{ bytes: Buffer; mime: string }>

export const FLOW_POOL_UPSCALE_TTL_MS = _lim.resolve('commercial.flow_pool_upscale.origin_ttl_ms')
export const FLOW_POOL_UPSCALE_MAX_BYTES = {
  video: 256 * 1024 * 1024,
  image: 40 * 1024 * 1024,
} as const

const PROJECT_RE = /^[a-zA-Z0-9_-]{8,128}$/
const SEAL_RE = /^[a-f0-9]{64}$/
const MEDIA_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/
const RECORD_FILE_RE = /^fj_[0-9a-f-]{36}\.json$/
const HEADER_MAX_BYTES = 4096

const recordSchema = z
  .object({
    jobId: z.string().regex(FLOW_JOB_ID_RE),
    userId: z.string().min(1).max(128),
    slot: z.custom<Slot>(validSlot),
    epoch: z.number().int().positive(),
    kind: z.enum(['image', 'video']),
    project: z.string().regex(PROJECT_RE),
    seal: z.string().regex(SEAL_RE).optional(),
    count: z.number().int().min(1).max(8),
    mediaId: z.string().regex(MEDIA_ID_RE).optional(),
    durationSec: z.number().int().min(1).max(60).nullable().optional(),
    createdAt: z.number().int().positive(),
  })
  .strict()
  .refine((r) => Boolean(r.seal || r.mediaId), {
    message: 'FlowPoolUpscaleRecord requires seal or mediaId',
  })

async function readRecordFile(filePath: string): Promise<FlowPoolUpscaleRecord | null> {
  let fd
  try {
    fd = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
    const info = await fd.stat()
    if (!info.isFile() || info.size < 2 || info.size > 16_384) return null
    const raw = await fd.readFile('utf8')
    const parsed = recordSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  } finally {
    await fd?.close().catch(() => {})
  }
}

export class FlowPoolUpscaleStore {
  private readonly dir: string

  constructor(stateRoot: string) {
    this.dir = join(stateRoot, 'pool-upscale-v1')
  }

  async record(
    entry: Omit<FlowPoolUpscaleRecord, 'createdAt'> & { createdAt?: number },
  ): Promise<void> {
    const seal =
      typeof entry.seal === 'string' && SEAL_RE.test(entry.seal)
        ? entry.seal
        : undefined
    const mediaId =
      typeof entry.mediaId === 'string' && MEDIA_ID_RE.test(entry.mediaId)
        ? entry.mediaId
        : undefined
    const rec = recordSchema.parse({
      jobId: entry.jobId,
      userId: entry.userId,
      slot: entry.slot,
      epoch: entry.epoch,
      kind: entry.kind,
      project: entry.project,
      ...(seal ? { seal } : {}),
      count: entry.count,
      ...(mediaId ? { mediaId } : {}),
      ...(entry.durationSec !== undefined ? { durationSec: entry.durationSec } : {}),
      createdAt: entry.createdAt ?? Date.now(),
    })

    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    await this.pruneExpired(rec.createdAt).catch(() => {})

    const tmp = join(this.dir, `.${randomUUID()}.tmp`)
    const dest = join(this.dir, `${rec.jobId}.json`)
    try {
      await writeFile(tmp, JSON.stringify(rec), { mode: 0o600, flag: 'wx' })
      await rename(tmp, dest)
    } catch (err) {
      await unlink(tmp).catch(() => {})
      throw err
    }
  }

  async lookup(
    userId: string,
    jobId: string,
    now = Date.now(),
  ): Promise<FlowPoolUpscaleRecord | null> {
    if (typeof userId !== 'string' || !userId || !FLOW_JOB_ID_RE.test(jobId)) {
      return null
    }
    const rec = await readRecordFile(join(this.dir, `${jobId}.json`))
    if (!rec) return null
    if (rec.userId !== userId) return null
    if (now - rec.createdAt > FLOW_POOL_UPSCALE_TTL_MS) return null
    return rec
  }

  async removeByProject(slot: Slot, project: string): Promise<void> {
    if (!validSlot(slot) || !PROJECT_RE.test(project)) return
    const names = await readdir(this.dir).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return []
      throw err
    })
    for (const name of names) {
      if (!RECORD_FILE_RE.test(name)) continue
      const fullPath = join(this.dir, name)
      const rec = await readRecordFile(fullPath)
      if (rec && rec.slot === slot && rec.project === project) {
        await unlink(fullPath).catch(() => {})
      }
    }
  }

  private async pruneExpired(now: number): Promise<void> {
    const names = await readdir(this.dir).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return []
      throw err
    })
    for (const name of names) {
      if (!RECORD_FILE_RE.test(name)) continue
      const fullPath = join(this.dir, name)
      const rec = await readRecordFile(fullPath)
      if (!rec || now - rec.createdAt > FLOW_POOL_UPSCALE_TTL_MS) {
        await unlink(fullPath).catch(() => {})
      }
    }
  }
}

export const UPSCALE_BROWSER = String.raw`
const home = 'https://flow.google.com/'
const route = home + 'project/' + job.project
const ctx = page.context()
const t = await ctx.newPage()
const onRoute = () => t.url() === route || t.url() === route + '/'
const exact = name => ({ name, exact: true })
try {
  t.setDefaultTimeout(14000)
  await t.goto(route, { waitUntil: 'domcontentloaded', timeout: 22000 })
  const input = t.locator('flow-prompt-box [contenteditable=true][role=textbox]')
  await input.waitFor({ timeout: 15000 })
  for (let i = 0; i < 12; i++) {
    if (await t.locator('flow-grid-tile-container').count() === job.count) break
    await t.waitForTimeout(500)
  }
  await t.waitForTimeout(800)
  const tileCount = await t.locator('flow-grid-tile-container').count()
  if (!onRoute() || !await input.isVisible() || tileCount !== job.count) return { code: 'review' }
  if (job.seal) {
    if (await t.evaluate(flowProjectSeal, job.count) !== job.seal || !onRoute()) {
      return { code: 'review' }
    }
  } else if (!job.mediaId) {
    return { code: 'review' }
  }

  let target = null
  if (job.mediaId) {
    const byId = t.locator('flow-grid-tile-container').filter({
      has: t.locator('[data-media-id="' + job.mediaId + '"]'),
    })
    const n = await byId.count()
    if (n === 1) target = byId
    else if (n > 1) return { code: 'unavailable' }
  }
  if (!target && job.seal) {
    if (job.kind === 'video') {
      const vids = t.locator('flow-grid-tile-container').filter({
        has: t.locator('flow-video-tile'),
      })
      if (await vids.count() === 1) target = vids
    } else if (job.count === 1) {
      const imgs = t.locator('flow-grid-tile-container').filter({
        has: t.locator('flow-image-tile'),
      })
      if (await imgs.count() === 1) target = imgs
    }
  }
  if (!target || await target.count() !== 1) return { code: 'unavailable' }

  await target.hover({ timeout: 3000 })
  const more = target.getByRole('button', exact(/^(更多选项|More options|More)$/i))
  await more.waitFor({ state: 'visible', timeout: 3000 }).catch(() => {})
  if (!await more.isVisible()) return { code: 'unavailable' }
  await more.click({ timeout: 3500 })

  const dlMenu = t.getByRole('menuitem', { name: /下载|Download/i }).first()
  await dlMenu.waitFor({ state: 'visible', timeout: 4000 })
  await dlMenu.hover({ timeout: 3000 })

  const resPattern = job.kind === 'video'
    ? (job.scale === '4k' ? /(?<![0-9a-z])(?:4k|2160p)(?![0-9a-z])/i : /(?<![0-9a-z])1080p(?![0-9a-z])/i)
    : (job.scale === '4k' ? /(?<![0-9a-z])4k(?![0-9a-z])/i : /(?<![0-9a-z])2k(?![0-9a-z])/i)
  const targetItem = t.getByRole('menuitem', { name: resPattern })
  await targetItem.first().waitFor({ state: 'visible', timeout: 4000 }).catch(() => {})

  if (await targetItem.count() !== 1 || !await targetItem.isVisible()) {
    return { code: 'unavailable' }
  }
  const ariaDisabled = await targetItem.getAttribute('aria-disabled')
  if (ariaDisabled === 'true' || !await targetItem.isEnabled()) {
    return { code: 'unavailable' }
  }

  const labelText = (await targetItem.innerText({ timeout: 3000 })).trim()
  const ariaLabel = (await targetItem.getAttribute('aria-label')) || ''
  const combinedText = labelText + ' ' + ariaLabel
  const maxCredits = Number.isInteger(job.maxFlowCredits) && job.maxFlowCredits >= 0 ? job.maxFlowCredits : 0
  const explicitCredit = /([1-9]\d*)\s*(?:(?:AI\s*)?(?:个点数|点数|积分|credits?|points?))/i.exec(combinedText)
  if (explicitCredit) {
    const required = Number(explicitCredit[1])
    if (!Number.isSafeInteger(required) || required > maxCredits) {
      return { code: 'paid' }
    }
  }
  const stripped = combinedText
    .replace(/\b\d{3,4}\s*[x×]\s*\d{3,4}\b/gi, ' ')
    .replace(/(?<![0-9a-z])(?:270p|360p|480p|720p|1080p|1440p|2160p|1k|2k|4k)(?![0-9a-z])/gi, ' ')
  for (const m of stripped.matchAll(/(?<!\d)([1-9]\d*)(?!\d)/g)) {
    const required = Number(m[1])
    if (!Number.isSafeInteger(required) || required > maxCredits) {
      return { code: 'paid' }
    }
  }

  if (!onRoute()) return { code: 'busy' }
  const dlTimeout = job.scale === '4k' ? 240000 : 150000
  const [file] = await Promise.all([
    t.waitForEvent('download', { timeout: dlTimeout }),
    targetItem.click({ timeout: 5000 }),
  ])
  await file.saveAs(job.output)
  await file.delete().catch(() => {})
  return { code: 'ok' }
} finally {
  await t.close().catch(() => {})
}
`

const DRIVER = String.raw`
import os, sys, json, tempfile, subprocess, stat, fcntl, shutil
from pathlib import Path

req = json.load(sys.stdin)
slot = req["slot"]
assert type(slot) is int and 1 <= slot <= 4
max_bytes = req["maxBytes"]
assert type(max_bytes) is int and 1 <= max_bytes <= 256 * 1024 * 1024

name = "flow-pool-%d" % slot
env = {**os.environ, "OPENCLAUDE_AGENT_ID": name, "OC_AGENT_ID": name, "OPENCLAUDE_BROWSER_OPEN_IF_IDLE": "1"}
env.pop("OPENCLAUDE_LIVE_BROWSER_INTERNAL", None)
os.umask(0o077)
base = "/home/agent/.openclaude"

def emit(code):
    sys.stdout.buffer.write((json.dumps({"code": code}, separators=(",", ":")) + "\n").encode())
    sys.stdout.buffer.flush()

lock = os.open(base + "/." + name + ".compose.lock", os.O_NOFOLLOW | os.O_RDWR | os.O_CREAT, 0o600)
try:
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    emit("busy")
    sys.exit(0)

def call(args, timeout):
    return subprocess.run(
        ["/usr/local/bin/oc-browser", *args, "--raw"],
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=timeout,
    )

with tempfile.TemporaryDirectory(dir=base) as work:
    root = Path(work)
    dst = root / "upscaled"
    program = root / "upscale.js"
    job = dict(req["job"], output=str(dst))
    program.write_text("async page => { const job = " + json.dumps(job, ensure_ascii=True) + ";\n" + req["program"] + "\n}")
    opened = call(["open", "https://flow.google.com/"], 46)
    if opened.returncode:
        emit("busy" if b"under human takeover" in opened.stderr else "unavailable")
        sys.exit(0)
    run_timeout = 280 if job.get("scale") == "4k" else 190
    res = call(["run-code", "--filename", str(program)], run_timeout)
    if res.returncode:
        msg = res.stderr + b"\n" + res.stdout
        emit("busy" if b"under human takeover" in msg else "unavailable")
        sys.exit(0)
    try:
        parsed = json.loads(res.stdout.strip().decode("utf-8"))
    except Exception:
        emit("unavailable")
        sys.exit(0)
    code = parsed.get("code") if isinstance(parsed, dict) else None
    if code != "ok":
        emit(code if code in ("busy", "paid", "review", "unavailable") else "unavailable")
        sys.exit(0)
    try:
        with os.fdopen(os.open(dst, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
            info = os.fstat(f.fileno())
            if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= max_bytes:
                emit("unavailable")
                sys.exit(0)
            emit("ok")
            shutil.copyfileobj(f, sys.stdout.buffer)
            sys.stdout.buffer.flush()
    except OSError:
        emit("unavailable")
        sys.exit(0)
`

export function validateUpscaledMedia(
  kind: FlowKind,
  bytes: Buffer,
): { bytes: Buffer; mime: string } {
  const maxBytes = FLOW_POOL_UPSCALE_MAX_BYTES[kind]
  if (bytes.length === 0 || bytes.length > maxBytes) {
    throw new FlowError(409, 'FLOW_UPSCALE_UNAVAILABLE', 'Flow 原生超分结果大小异常')
  }
  const mime = sniffFlowMime(bytes)
  if (kind === 'video') {
    if (
      mime !== 'video/mp4' ||
      bytes.length < 12 ||
      bytes.subarray(4, 8).toString('ascii') !== 'ftyp'
    ) {
      throw new FlowError(409, 'FLOW_UPSCALE_UNAVAILABLE', 'Flow 原生超分视频格式校验失败')
    }
    return { bytes, mime }
  }
  if (mime !== 'image/png' && mime !== 'image/jpeg' && mime !== 'image/webp') {
    throw new FlowError(409, 'FLOW_UPSCALE_UNAVAILABLE', 'Flow 原生超分图片格式校验失败')
  }
  return { bytes, mime }
}

export function parseUpscaleDriverOutput(
  kind: FlowKind,
  raw: Buffer,
): { bytes: Buffer; mime: string } {
  const split = raw.indexOf(0x0a)
  if (split <= 0 || split > HEADER_MAX_BYTES) {
    throw new FlowError(409, 'FLOW_UPSCALE_UNAVAILABLE', 'Flow 原生超分返回异常')
  }
  let header: unknown
  try {
    header = JSON.parse(raw.subarray(0, split).toString('utf8'))
  } catch {
    throw new FlowError(409, 'FLOW_UPSCALE_UNAVAILABLE', 'Flow 原生超分返回解析失败')
  }
  const code =
    header && typeof header === 'object' && 'code' in header
      ? (header as { code?: unknown }).code
      : undefined
  if (code === 'busy') {
    throw new FlowError(409, 'FLOW_UPSCALE_BUSY', 'Flow 服务账号正忙，请稍后重试', true)
  }
  if (code === 'paid') {
    throw new FlowError(
      409,
      'FLOW_UPSCALE_PAID_NOT_SUPPORTED',
      '该清晰度需要额外消耗 Flow 点数，暂不支持',
    )
  }
  if (code !== 'ok') {
    throw new FlowError(409, 'FLOW_UPSCALE_UNAVAILABLE', 'Flow 原生超分暂不可用')
  }
  const payload = raw.subarray(split + 1)
  return validateUpscaledMedia(kind, payload)
}

export const upscalePooledAsset: FlowPoolUpscaleRunner = async (input) => {
  const hasSeal = input.seal !== undefined
  const hasMediaId = input.mediaId !== undefined
  if (
    !validSlot(input.slot) ||
    !PROJECT_RE.test(input.project) ||
    (hasSeal && !SEAL_RE.test(input.seal!)) ||
    (hasMediaId && !MEDIA_ID_RE.test(input.mediaId!)) ||
    (!hasSeal && !hasMediaId) ||
    !Number.isInteger(input.count) ||
    input.count < 1 ||
    input.count > 8 ||
    (input.kind !== 'image' && input.kind !== 'video') ||
    (input.scale !== '1080p' && input.scale !== '4k')
  ) {
    throw new FlowError(409, 'FLOW_UPSCALE_UNAVAILABLE', '无效的超分参数')
  }
  const maxFlowCredits = input.maxFlowCredits ?? 0
  if (!Number.isInteger(maxFlowCredits) || maxFlowCredits < 0) {
    throw new FlowError(409, 'FLOW_UPSCALE_UNAVAILABLE', '无效的点数上限')
  }
  if (input.signal.aborted) {
    throw new FlowError(409, 'FLOW_UPSCALE_UNAVAILABLE', '超分请求已取消')
  }
  let container: string
  try {
    container = assertFlowPoolContainerName(input.container ?? DEFAULT_FLOW_POOL_CONTAINER)
  } catch {
    throw new FlowError(409, 'FLOW_UPSCALE_UNAVAILABLE', '无效的超分容器参数')
  }

  const sealCode = await readFile(
    new URL('../../flow-bridge/project_seal.js', import.meta.url),
    'utf8',
  )
  const maxBytes = FLOW_POOL_UPSCALE_MAX_BYTES[input.kind]
  const totalCap = maxBytes + HEADER_MAX_BYTES
  const timeoutMs = input.scale === '4k' ? 300_000 : 210_000

  const raw = await new Promise<Buffer>((resolve, reject) => {
    const child = spawn(
      '/usr/bin/docker',
      ['exec', '-i', '--user', '1000', container, '/usr/bin/python3', '-I', '-B', '-c', DRIVER],
      { stdio: ['pipe', 'pipe', 'ignore'] },
    )

    const chunks: Buffer[] = []
    let total = 0
    let settled = false

    const fail = (err: FlowError) => {
      if (settled) return
      settled = true
      cleanup()
      child.kill('SIGKILL')
      reject(err)
    }

    const onAbort = () => {
      fail(new FlowError(409, 'FLOW_UPSCALE_UNAVAILABLE', '超分请求已取消'))
    }

    const timer = setTimeout(() => {
      fail(new FlowError(409, 'FLOW_UPSCALE_UNAVAILABLE', 'Flow 原生超分超时'))
    }, timeoutMs)

    const cleanup = () => {
      clearTimeout(timer)
      input.signal.removeEventListener('abort', onAbort)
    }

    input.signal.addEventListener('abort', onAbort, { once: true })

    child.stdout.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > totalCap) {
        fail(new FlowError(409, 'FLOW_UPSCALE_UNAVAILABLE', 'Flow 原生超分输出超限'))
        return
      }
      chunks.push(chunk)
    })

    child.on('error', () => {
      fail(new FlowError(409, 'FLOW_UPSCALE_UNAVAILABLE', 'Flow 原生超分进程启动失败'))
    })

    child.on('close', (exitCode) => {
      if (settled) return
      settled = true
      cleanup()
      if (input.signal.aborted || exitCode !== 0 || total === 0) {
        reject(new FlowError(409, 'FLOW_UPSCALE_UNAVAILABLE', 'Flow 原生超分执行失败'))
        return
      }
      resolve(Buffer.concat(chunks, total))
    })

    child.stdin.on('error', () => {})
    child.stdin.end(
      JSON.stringify({
        slot: input.slot,
        maxBytes,
        job: {
          project: input.project,
          ...(input.seal ? { seal: input.seal } : {}),
          count: input.count,
          kind: input.kind,
          scale: input.scale,
          ...(input.mediaId ? { mediaId: input.mediaId } : {}),
          maxFlowCredits,
        },
        program: `${sealCode}\n${UPSCALE_BROWSER}`,
      }),
    )
  })

  return parseUpscaleDriverOutput(input.kind, raw)
}
