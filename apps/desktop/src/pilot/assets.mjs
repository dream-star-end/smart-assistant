import { readFile } from 'node:fs/promises'

export const PILOT_ORIGIN = 'app://clarvy-pilot'
export const BAR_URL = PILOT_ORIGIN + '/ui/bar.html'
export const OVERLAY_URL = PILOT_ORIGIN + '/ui/overlay.html'
const assets = new Map([
  ['ui/bar.html', 'text/html'], ['ui/overlay.html', 'text/html'],
  ['ui/pilot.css', 'text/css'], ['ui/bar.js', 'text/javascript'],
  ['ui/overlay.js', 'text/javascript'], ['voice-recorder.mjs', 'text/javascript'],
  ['voice-pcm.mjs', 'text/javascript'],
  ['shell/shell.css', 'text/css'],
].map(([path, mime]) => [PILOT_ORIGIN + '/' + path, {
  file: new URL((path === 'shell/shell.css' ? '../' : './') + path, import.meta.url), mime,
}]))

export async function pilotResponse(request) {
  const asset = assets.get(request.url)
  if (!asset || request.method !== 'GET') return new Response('Not found', { status: 404 })
  try {
    return new Response(await readFile(asset.file), { headers: {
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
