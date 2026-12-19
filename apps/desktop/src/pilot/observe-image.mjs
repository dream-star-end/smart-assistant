// Ask before any upload. No monitor fallback: other windows are not in scope.
import { createHash } from 'node:crypto'
import { problem } from './decision-client.mjs'
import { sameBox } from './scene.mjs'
const noCapture = () => problem('无法唯一定位当前窗口，请检查屏幕录制权限或改用指引')
const protectedCapture = () => problem('当前窗口包含密码或敏感输入，为保护隐私未截取画面')
const SENSITIVE_WINDOW = /\b(?:1password|bitwarden|keepass(?:xc)?|lastpass|dashlane|enpass|keychain\s*access)\b|钥匙串访问|密码管理器/i
const SENSITIVE_INPUT_NAME = /password|passcode|otp|\bpin\b|secret|private[\s_-]*key|seed[\s_-]*phrase|mnemonic|验证码|密码|密钥|口令|助记词|私钥/i
const SENSITIVE_ROLE = /password|secure/i
const INPUT_ROLES = new Set(['edit', 'textbox', 'textfield', 'textarea', 'combobox', 'securetextfield'])

function isProtectedControl(c) {
  if (!c) return false
  if (c.secure) return true
  const role = String(c.role || '').toLowerCase()
  if (SENSITIVE_ROLE.test(role)) return true
  return INPUT_ROLES.has(role) && SENSITIVE_INPUT_NAME.test(c.name || '')
}

function hasProtectedContent(obs) {
  if (obs.protectedInput) return true
  const winText = (obs.window?.app || '') + ' ' + (obs.window?.title || '')
  if (SENSITIVE_WINDOW.test(winText)) return true
  return Array.isArray(obs.controls) && obs.controls.some(isProtectedControl)
}

export function selectWindow(sources,win,platform=process.platform) {
  const key=platform==='win32' && /^\d+:\d+$/.test(win.id) ? win.id.split(':')[1] : null
  const hits=sources.filter(source=>source.id.startsWith('window:') && (key
    ? source.id.split(':')[1]===key
    : win.title && source.name===win.title))
  if(hits.length!==1||hits[0].thumbnail?.isEmpty()!==false)throw noCapture()
  return hits[0]
}

export function createWindowCapture({desktopCapturer, consent, platform=process.platform}) {
  return async function capture(obs,signal,previous=null) {
    const win=obs.window, b=win.bounds
    if(hasProtectedContent(obs))throw protectedCapture()
    if(!desktopCapturer || !b || ![b.x,b.y,b.width,b.height].every(Number.isFinite) || b.width<16 || b.height<16)throw noCapture()
    if(previous&&(!sameBox(b,previous.bounds)||win.id!==previous.windowId))throw noCapture()
    signal.throwIfAborted()
    const scale=Math.min(1,1152/Math.max(b.width,b.height))
    const size={width:Math.round(b.width*scale),height:Math.round(b.height*scale)}
    const source=selectWindow(await desktopCapturer.getSources({types:['window'],thumbnailSize:size,fetchWindowIcons:false}),win,platform)
    signal.throwIfAborted()
    if(previous && source.id!==previous.source)throw noCapture()
    const thumbnail=source.thumbnail
    const actual=thumbnail.getSize()
    if(!actual.width||!actual.height||Math.abs((actual.width/actual.height)/(b.width/b.height)-1)>.04)throw noCapture()
    const jpeg=thumbnail.toJPEG(78)
    if(!jpeg.length||jpeg.length>1100000)throw noCapture()
    if(!previous&&!await consent({app:win.app,thumbnail,signal,partial:!!obs.partial}))throw problem('未发送窗口截图，已暂停')
    signal.throwIfAborted()
    const sizeOfBitmap=thumbnail.getSize()
    const bitmap=thumbnail.toBitmap?.({scaleFactor:1})
    const pixels=bitmap?.length===sizeOfBitmap.width*sizeOfBitmap.height*4 ? bitmap : null
    return {pixels,w:sizeOfBitmap.width,h:sizeOfBitmap.height,source:source.id,windowId:win.id,bounds:{...b},digest:createHash('sha256').update(jpeg).digest('hex'),
      image:previous?undefined:jpeg.toString('base64')}
  }
}
export function projectPoint(view,step) {
  if(!view || ![step.x,step.y].every(v=>Number.isInteger(v)&&v>=0&&v<=1000)) throw noCapture()
  const {x,y,width,height}=view.bounds
  return {x:x+Math.round(step.x*(width-1)/1000),y:y+Math.round(step.y*(height-1)/1000)}
}

// A bounded local search for the previous pointing patch. Used only for a
// non-interactive marker. Never relocate a previously approved click/drag.
export function trackPatch(a,b,mark) {
  if (!a.pixels || !b.pixels || a.w!==b.w || a.h!==b.h || a.source!==b.source || !sameBox(a.bounds,b.bounds)) return null
  const {x,y,width,height}=a.bounds
  const px=Math.round((mark.x+mark.width/2-x)*a.w/width)
  const py=Math.round((mark.y+mark.height/2-y)*a.h/height)
  const radius=8
  if (px<radius || py<radius || px+radius>=a.w || py+radius>=a.h) return null
  const indices=[]
  const colors=new Set()
  for(let j=-radius;j<=radius;j+=2)for(let i=-radius;i<=radius;i+=2){
    const k=((py+j)*a.w+px+i)*4
    colors.add(a.pixels.readUInt32LE(k))
    indices.push(k)
  }
  if(colors.size<3)return null
  let match=null
  for(let j=Math.max(radius-py,-56);j<=Math.min(a.h-py-radius-1,56);j++){
    for(let i=Math.max(radius-px,-56);i<=Math.min(a.w-px-radius-1,56);i++){
      const shift=(j*a.w+i)*4
      if(!indices.every(k=>a.pixels.readUInt32LE(k)===b.pixels.readUInt32LE(k+shift)))continue
      if(match)return null
      match={x:mark.x+Math.round(i*width/a.w),y:mark.y+Math.round(j*height/a.h)}
    }
  }
  return match
}
