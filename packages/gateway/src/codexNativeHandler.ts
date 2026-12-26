import type { IncomingMessage, ServerResponse } from 'node:http'
import { readBoundedJson, sendJson } from '@openclaude/kernel'
import { applyNativeAction, parseNativeAction, readNativeConnections } from './engine/codexNativeActions.js'
import {
  defaultPaths, NATIVE_NAME, NativeFailure, readNativeCatalog, readNativeDetail,
} from './engine/codexNativeCatalog.js'
import { withCodexNativeRpc } from './engine/codexNativeRpc.js'

// Per-user gateway: don't queue two simultaneous reviews of the same mutable CODEX_HOME.
let writing = false

async function dispatch(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '', 'http://localhost')
  const params = url.searchParams
  const keys = [...params.keys()]
  const view = params.get('view')
  const invalid = () => new NativeFailure(400, '无效的原生插件请求。')
  if (url.pathname !== '/api/codex-native') throw invalid()
  const { workspace } = defaultPaths
  if (writing) throw new NativeFailure(409, '正在变更插件，请稍后刷新。')
  if (req.method === 'GET') {
    if (keys.length === 1 && view === 'catalog') {
      return withCodexNativeRpc(workspace, rpc => readNativeCatalog(rpc, defaultPaths))
    }
    if (keys.length === 1 && view === 'connections') {
      return withCodexNativeRpc(workspace, readNativeConnections)
    }
    const name = params.get('name')
    if (keys.length === 2 && view === 'detail' && name && NATIVE_NAME.test(name)) {
      return withCodexNativeRpc(workspace, async rpc => (await readNativeDetail(rpc, defaultPaths, name)).detail)
    }
    throw invalid()
  }
  if (req.method !== 'POST' || keys.length ||
      !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) throw invalid()
  const raw = await readBoundedJson(req, 4096, { fatalUtf8: true }).catch(() => { throw invalid() })
  const action = parseNativeAction(raw)
  if (writing) throw new NativeFailure(409, '正在变更插件，请稍后刷新。')
  writing = true
  try {
    return await withCodexNativeRpc(workspace, rpc => applyNativeAction(async (method, args) => {
      if ((method === 'plugin/install' || method === 'plugin/uninstall' || method === 'skills/config/write' || method === 'config/value/write') &&
          (req.aborted || res.destroyed)) throw new NativeFailure(409, '请求已取消。')
      return rpc(method, args)
    }, defaultPaths, action))
  } finally {
    writing = false
  }
}

export async function handleCodexNative(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const headers = { 'Cache-Control': 'private, no-store' }
  try {
    const result = await dispatch(req, res)
    sendJson(res, 200, result, headers)
  } catch (err) {
    const busy = err instanceof Error && err.message === 'CODEX_NATIVE_BUSY'
    const status = err instanceof NativeFailure ? err.status : busy ? 429 : 503
    const error = err instanceof NativeFailure ? err.message : busy
      ? 'Codex 正在处理其他请求，请稍后重试。' : '当前容器的原生 Codex 服务暂不可用，请稍后刷新。'
    sendJson(res, status, { error }, headers)
  }
}
