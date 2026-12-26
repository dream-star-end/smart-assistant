import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { rootLogger } from '../logging/logger.js'
import { HarmonyLab, harmonyScreen, launchHarmonyDemo, provisioned, type LabScreen } from './harmonyLab.js'
import { videoWorker } from './harmonyStream.js'
import type { RouteHandler } from './routes/shared.js'
import { admitRequest } from '../middleware/requestAdmission.js'
import { requireActiveAccountVerifyDb } from './requireUser.js'
import { HttpError, readJsonBody, sendJson } from './util.js'

type Platform = 'android' | 'harmony' | 'ios'
type Adapter = {
  worker: string; reason: string; setup: string; screen: LabScreen
}
const adapters: Record<Platform, Adapter> = {
  harmony: {
    worker: '/usr/local/libexec/clarvy-harmony-project', reason: 'HARMONY_PROJECT_UNAVAILABLE',
    setup: '鸿蒙项目包已过期或节点未就绪，请重新检测或构建。', screen: harmonyScreen,
  },
  android: {
    worker: '/usr/local/libexec/clarvy-android-lab', reason: 'ANDROID_NODE_UNAVAILABLE',
    setup: '需要已登记的 Linux KVM 模拟器和获准的测试 APK。',
    screen: { width: 720, height: 1560, videoWidth: 540, videoHeight: 1170, ttl: 600000 },
  },
  ios: {
    worker: '/usr/local/libexec/clarvy-ios-lab', reason: 'IOS_MAC_NODE_UNAVAILABLE',
    setup: '需要已登记的 Mac、Xcode 模拟器和获准的模拟器应用包。',
    screen: { width: 390, height: 844, videoWidth: 390, videoHeight: 844, ttl: 600000 },
  },
}
const run = promisify(execFile)
const environment = { cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } }
const bad = () => new HttpError(400, 'INVALID_DEVICE_REQUEST', '无法识别设备请求')
type Target = { app: string; digest: string; video: boolean }

// The operator owns both the executable and the artifact. Neither client data
// nor agent output can select a host, a path, a package name or SDK arguments.
async function inspect(platform: Platform, projectDigest?: string): Promise<Target | undefined> {
  const { worker } = adapters[platform]
  try {
    if (!provisioned(worker)) return
    const { stdout } = await run(worker, projectDigest ? ['probe', projectDigest] : ['probe'], {
      ...environment, timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 1024, encoding: 'utf8',
    })
    const info = JSON.parse(stdout)
    if (info?.protocol !== 1 || info.platform !== platform || typeof info.video !== 'boolean'
        || typeof info.app !== 'string' || info.app.length > 200 || !/^[a-zA-Z][\w-]*(?:\.[\w-]+)+$/.test(info.app)
        || typeof info.digest !== 'string' || !/^[a-f0-9]{64}$/.test(info.digest)) return
    return { app: info.app, digest: info.digest, video: info.video }
  } catch { return }
}

function launch(platform: Platform, video: boolean, digest?: string, project = false) {
  if (platform === 'harmony' && !project) return launchHarmonyDemo(video, digest)
  const { worker } = adapters[platform]
  if (!digest || !provisioned(worker)) throw new HttpError(503, 'LAB_UNAVAILABLE', '节点未就绪')
  if (project && platform === 'ios') throw bad()
  const mode = video ? 'video' : 'start'
  return spawn(worker, [project ? 'project-' + mode : mode, digest], { ...environment, shell: false })
}

const labLogger = rootLogger.child({ module: 'appDeviceLab' })
const labCapabilities = { text: true, keys: true, longpress: true, diagnostics: true, replace: true } as const
const validLabIdRe = /^[0-9a-f]{48}$/

function triggerPrewarm(platform: Platform) {
  if (platform !== 'harmony') return
  const { worker } = adapters.harmony
  if (!provisioned(worker)) return
  try {
    const child = spawn(worker, ['prewarm'], { ...environment, shell: false, detached: true, stdio: 'ignore' })
    child.on('error', () => undefined)
    child.unref()
  } catch {
    // Best-effort prewarm only; never blocks or fails availability checks.
  }
}

export function nativeRoute(platform: Platform, probe = inspect, start = launch): RouteHandler {
  const { reason, setup, screen } = adapters[platform]
  let lastPrewarmAt = 0
  const lab = new HarmonyLab(
    (video, digest, project) => start(platform, video, digest, project),
    Date.now,
    screen,
    (ev) => {
      labLogger.info(`app_lab_session_${ev.event}`, { platform, ...ev })
    },
  )
  return async (req, res, _ctx, deps) => {
    const user = await admitRequest('signed-in', req, deps)
    const supervisor = deps.v3Supervisor
    if (!supervisor?.imageHandoff || user.id !== '3' ||
        !(await requireActiveAccountVerifyDb(user.id, ['user', 'admin'], supervisor.pool)))
      throw new HttpError(403, 'LAB_FORBIDDEN', '仅已授权的个人版机主可用')
    res.setHeader('Cache-Control', 'no-store, private')
    const raw = await readJsonBody(req, 4096)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad()
    const body = raw as Record<string, unknown>
    const keys = Object.keys(body).sort().join(',')
    // Only an exact build receipt may select a project. No paths, package
    // names or commands cross this boundary; never fall back to the demo.
    const receipt = body.projectDigest
    if (receipt !== undefined && (platform === 'ios' || typeof receipt !== 'string' ||
        !/^[a-f0-9]{64}$/.test(receipt) || typeof body.op !== 'string' || !['availability', 'start', 'video'].includes(body.op))) throw bad()
    // Preserve the fixed Harmony demo's original wire format, but share its
    // one lease with projects. Partial project approvals must not launch it.
    const demo = platform === 'harmony' && receipt === undefined
    if (body.op === 'availability') {
      if (keys !== (receipt ? 'op,projectDigest' : 'op')) throw bad()
      if (demo) {
        const hasDemo = provisioned()
        const hasVideo = provisioned(videoWorker)
        if (start === launch && (hasDemo || hasVideo) && !lab.hasActiveJob() && Date.now() - lastPrewarmAt > 20_000) {
          lastPrewarmAt = Date.now()
          triggerPrewarm(platform)
        }
        sendJson(res, 200, { available: hasDemo, video: hasVideo, capabilities: labCapabilities })
        return
      }
      const target = await probe(platform, receipt)
      if (receipt && target && target.digest !== receipt)
        throw new HttpError(409, 'LAB_ARTIFACT_CHANGED', '项目包已变更，请重新构建')
      if (start === launch && platform === 'harmony' && receipt && target && !lab.hasActiveJob() && Date.now() - lastPrewarmAt > 20_000) {
        lastPrewarmAt = Date.now()
        triggerPrewarm(platform)
      }
      sendJson(res, 200, { platform, available: !!target, interactive: !!target, display: screen, capabilities: labCapabilities,
        ...(target ?? { video: false, reason, setup: receipt ? '项目包已过期或节点忙碌，请重新检测或构建。' : setup }) })
      return
    }
    if (body.op === 'start' || body.op === 'video') {
      const replace = body.replace
      if (replace !== undefined && typeof replace !== 'boolean') throw bad()
      if (demo) {
        if (keys !== (replace !== undefined ? 'id,op,replace' : 'id,op')) throw bad()
        if (replace === true && typeof body.id === 'string' && validLabIdRe.test(body.id) &&
            lab.activeJobId() && lab.activeJobId() !== body.id) {
          await lab.stopActiveAndWait(4500)
        }
        if (req.aborted || res.destroyed) return
        sendJson(res, 200, lab.request({ id: body.id, op: body.op }))
        return
      }
      const expectedKeys = receipt
        ? (replace !== undefined ? 'approvedDigest,id,op,projectDigest,replace' : 'approvedDigest,id,op,projectDigest')
        : (replace !== undefined ? 'approvedDigest,id,op,replace' : 'approvedDigest,id,op')
      if (keys !== expectedKeys ||
          typeof body.approvedDigest !== 'string' || (receipt && receipt !== body.approvedDigest) ||
          !/^[a-f0-9]{64}$/.test(body.approvedDigest)) throw bad()
      const target = await probe(platform, receipt)
      if (!target || (body.op === 'video' && !target.video))
        throw new HttpError(503, 'LAB_UNAVAILABLE', setup)
      if (target.digest !== body.approvedDigest)
        throw new HttpError(409, 'LAB_ARTIFACT_CHANGED', '测试包已变更，请重新确认')
      if (replace === true && typeof body.id === 'string' && validLabIdRe.test(body.id) &&
          lab.activeJobId() && lab.activeJobId() !== body.id) {
        await lab.stopActiveAndWait(4500)
      }
      if (req.aborted || res.destroyed) return
      sendJson(res, 200, lab.request({ id: body.id, op: body.op }, target.digest, receipt !== undefined))
      return
    }
    // A node may become busy/offline immediately after allocation. Stop,
    // renewal and watch are fenced by the live lease, never by a new probe.
    if (body.op === 'watch') return lab.subscribe(body, res)
    sendJson(res, 200, lab.request(body))
  }
}
export const handleAndroidLab = nativeRoute('android')
export const handleHarmonyLab = nativeRoute('harmony')
export const handleIosLab = nativeRoute('ios')
