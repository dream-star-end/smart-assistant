import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const PILOT_ORIGIN = 'app://clarvy-pilot'
export const BAR_URL = PILOT_ORIGIN + '/ui/bar.html'
export const OVERLAY_URL = PILOT_ORIGIN + '/ui/overlay.html'
const DEFAULT_PILOT_ROOT = fileURLToPath(new URL('./', import.meta.url))
const pilotAssetCacheByRoot = new Map()
const assets = new Map([
  ['ui/bar.html', 'text/html'], ['ui/overlay.html', 'text/html'],
  ['ui/pilot.css', 'text/css'], ['ui/bar.js', 'text/javascript'],
  ['ui/overlay.js', 'text/javascript'], ['voice-recorder.mjs', 'text/javascript'],
  ['voice-pcm.mjs', 'text/javascript'],
  ['shell/shell.css', 'text/css'],
].map(([relPath, mime]) => [PILOT_ORIGIN + '/' + relPath, {
  key: relPath,
  file: new URL((relPath === 'shell/shell.css' ? '../' : './') + relPath, import.meta.url),
  mime,
}]))

function getPilotRootCache(rootDirectory) {
  const normalizedRoot = path.resolve(rootDirectory)
  let rootCache = pilotAssetCacheByRoot.get(normalizedRoot)
  if (!rootCache) {
    rootCache = new Map()
    pilotAssetCacheByRoot.set(normalizedRoot, rootCache)
  }
  return rootCache
}

export function clearPilotAssetCache(rootDirectory) {
  if (rootDirectory === undefined) {
    pilotAssetCacheByRoot.clear()
    return
  }
  pilotAssetCacheByRoot.delete(path.resolve(rootDirectory))
}

export async function pilotResponse(
  request,
  { rootDirectory = DEFAULT_PILOT_ROOT, readFileImpl = readFile } = {},
) {
  const asset = assets.get(request?.url)
  if (!asset || request.method !== 'GET') return new Response('Not found', { status: 404 })
  try {
    const rootCache = getPilotRootCache(rootDirectory)
    let contents = rootCache.get(asset.key)
    if (!contents) {
      const target =
        rootDirectory === DEFAULT_PILOT_ROOT
          ? asset.file
          : path.resolve(rootDirectory, asset.key === 'shell/shell.css' ? '../shell/shell.css' : asset.key)
      const raw = await readFileImpl(target)
      contents = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
      rootCache.set(asset.key, contents)
    }
    return new Response(contents, { headers: {
      'Content-Type': asset.mime + '; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    } })
  } catch { return new Response('Unavailable', { status: 500 }) }
}
export function isBarEvent(event, bar) {
  return !!bar && !bar.isDestroyed() && event.sender === bar.webContents &&
    !!event.senderFrame && event.senderFrame === event.sender.mainFrame && event.senderFrame.url === BAR_URL
}
