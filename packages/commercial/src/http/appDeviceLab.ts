import { lstatSync } from 'node:fs'
import type { RouteHandler } from './routes/shared.js'
import { requireAuth } from './auth.js'
import { requireActiveAccountVerifyDb } from './requireUser.js'
import { HttpError, readJsonBody, sendJson } from './util.js'

/** Capability boundary for native Android/iOS preview adapters. */
export type AppDevicePlatform = 'android' | 'ios'
type Adapter = { worker: string; video: string; reason: string; setup: string; display: [number, number] }
const adapters: Record<AppDevicePlatform, Adapter> = {
  android: { worker: '/usr/local/libexec/clarvy-android-lab', video: '/usr/local/libexec/clarvy-android-video', reason: 'ANDROID_NODE_UNAVAILABLE', setup: '需要独立 Linux Android SDK/KVM 节点与受控设备适配器。', display: [432, 768] },
  ios: { worker: '/usr/local/libexec/clarvy-ios-lab', video: '/usr/local/libexec/clarvy-ios-video', reason: 'IOS_MAC_NODE_UNAVAILABLE', setup: '需要开发者自有 Mac/Xcode 模拟器或已授权的远程 iOS 执行节点。', display: [393, 852] },
}
function provisioned(path: string) {
  const s = lstatSync(path, { throwIfNoEntry: false })
  return !!s?.isFile() && s.uid === 0 && !(s.mode & 0o022) && !!(s.mode & 0o111)
}
function capability(platform: AppDevicePlatform) {
  const a = adapters[platform]
  const available = provisioned(a.worker)
  return { platform, available, video: available && provisioned(a.video), interactive: available,
    ...(available ? {} : { reason: a.reason, setup: a.setup }),
    display: { width: a.display[0], height: a.display[1] } }
}
const bad = () => new HttpError(400, 'INVALID_DEVICE_REQUEST', '设备预览请求未完成')
const nodeUnavailable = (platform: AppDevicePlatform) => new HttpError(503, adapters[platform].reason, adapters[platform].setup)
function platformOf(body: Record<string, unknown>, forced?: AppDevicePlatform): AppDevicePlatform {
  if (forced) return forced
  if (body.platform !== 'android' && body.platform !== 'ios') throw bad()
  return body.platform
}

/** Shared handler used by the exact /android and /ios capability routes. */
export async function handleAppDeviceLab(req: Parameters<RouteHandler>[0], res: Parameters<RouteHandler>[1], ctx: Parameters<RouteHandler>[2], deps: Parameters<RouteHandler>[3], forced?: AppDevicePlatform) {
  const user = await requireAuth(req, deps.jwtSecret)
  const supervisor = deps.v3Supervisor
  if (!supervisor?.imageHandoff || user.id !== '3' || !(await requireActiveAccountVerifyDb(user.id, ['user', 'admin'], supervisor.pool)))
    throw new HttpError(403, 'DEVICE_LAB_FORBIDDEN', '仅已授权的个人版机主可用')
  res.setHeader('Cache-Control', 'no-store, private')
  const body = await readJsonBody(req, 1024)
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad()
  const value = body as Record<string, unknown>
  const platform = platformOf(value, forced)
  if (value.op === 'availability' && (forced || Object.keys(value).sort().join(',') === 'op,platform')) {
    sendJson(res, 200, capability(platform))
    return
  }
  if (!provisioned(adapters[platform].worker)) throw nodeUnavailable(platform)
  throw new HttpError(501, 'DEVICE_ADAPTER_NOT_READY', '此设备适配器尚未接入统一会话协议')
}
export const handleAndroidLab: RouteHandler = (req, res, ctx, deps) => handleAppDeviceLab(req, res, ctx, deps, 'android')
export const handleIosLab: RouteHandler = (req, res, ctx, deps) => handleAppDeviceLab(req, res, ctx, deps, 'ios')
export const appDeviceAdapters = adapters
