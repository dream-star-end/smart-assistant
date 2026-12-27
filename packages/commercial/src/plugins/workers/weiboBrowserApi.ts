import type {
  WorkerBrowserContext,
  WorkerDomDocument,
  WorkerPage,
  WorkerUploadFile,
} from './sharedIpc.js'

declare const document: WorkerDomDocument

export interface WeiboParsedApiJson {
  ok?: number | boolean | undefined
  code?: number | string | undefined
  pic_id?: string | undefined
  picid?: string | undefined
  pid?: string | undefined
  id?: string | number | undefined
  idstr?: string | undefined
  mblogid?: string | undefined
  mid?: string | number | undefined
  st?: string | undefined
  pic?:
    | {
        pid?: string | undefined
        pic_id?: string | undefined
      }
    | undefined
  data?:
    | {
        st?: string | undefined
        pic_id?: string | undefined
        picid?: string | undefined
        pid?: string | undefined
        id?: string | number | undefined
        idstr?: string | undefined
        mblogid?: string | undefined
        mid?: string | number | undefined
        pics?:
          | {
              pic_1?:
                | {
                    pid?: string | undefined
                    pic_id?: string | undefined
                  }
                | undefined
            }
          | undefined
      }
    | undefined
}

export interface WeiboCookieApiResult {
  published: boolean
  attempted: boolean
  via?: string | undefined
  reason?: string | undefined
  pids?: string[] | undefined
  id?: string | undefined
  status?: number | undefined
  st?: string | undefined
}

export async function publishComposerViaCookieApi(
  page: WorkerPage | null | undefined,
  text: string,
  files: WorkerUploadFile[],
  selfId: string,
): Promise<WeiboCookieApiResult> {
  if (!page || typeof page.evaluate !== 'function' || !Array.isArray(files) || !files.length)
    return { published: false, attempted: false }
  const encoded = files.map((file) => ({
    name: String(file?.name || 'image.png').slice(0, 128),
    mimeType: String(file?.mimeType || 'image/jpeg'),
    base64: file.buffer.toString('base64'),
  }))
  let xsrf = ''
  let context: WorkerBrowserContext | null = null
  try {
    context = typeof page.context === 'function' ? page.context() : null
    const cookies = context && typeof context.cookies === 'function' ? await context.cookies() : []
    for (const cookie of Array.isArray(cookies) ? cookies : []) {
      if (cookie && cookie.name === 'XSRF-TOKEN' && cookie.value) {
        xsrf = String(cookie.value)
        break
      }
    }
  } catch {
    context = null
  }
  const payload = { text: String(text || ''), files: encoded, selfId: String(selfId || ''), xsrf }
  if (!context || typeof context.newPage !== 'function')
    return {
      published: false,
      attempted: false,
      via: 'picupload-origin',
      reason: 'nocontext',
      pids: [],
    }
  let uploaded: { pids: string[]; via: string; reason: string; status: number } = {
    pids: [],
    via: 'picupload-origin',
    reason: 'throw',
    status: 0,
  }
  try {
    uploaded = await page.evaluate(async (input) => {
      const bytesOf = (item: { base64: string }): Uint8Array<ArrayBuffer> => {
        const binary = atob(item.base64)
        const bytes = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
        return bytes
      }
      const parseJson = (raw: string): WeiboParsedApiJson | null => {
        const text = String(raw || '')
        const start = text.indexOf('{')
        if (start < 0) return null
        try {
          return JSON.parse(text.slice(start)) as WeiboParsedApiJson
        } catch {
          return null
        }
      }
      const pidOf = (parsed: WeiboParsedApiJson | null): string => {
        if (!parsed || typeof parsed !== 'object') return ''
        const pic = parsed.pic && typeof parsed.pic === 'object' ? parsed.pic : null
        const data = parsed.data && typeof parsed.data === 'object' ? parsed.data : null
        const pic1 = data?.pics?.pic_1 ? data.pics.pic_1 : null
        const pid = String(
          parsed.pic_id ||
            parsed.picid ||
            parsed.pid ||
            (pic && (pic.pid || pic.pic_id)) ||
            (pic1 && (pic1.pid || pic1.pic_id)) ||
            (data && (data.pic_id || data.picid || data.pid)) ||
            '',
        )
        return /^[A-Za-z0-9._-]{8,128}$/.test(pid) ? pid : ''
      }
      const pids: string[] = []
      let status = 0
      const query = `data=1&p=1&url=${encodeURIComponent(`weibo.com/u/${input.selfId}`)}&markpos=1&logo=1&nick=0&marks=0&app=miniblog&s=json&file_source=1`
      const paths = [
        `https://picupload.weibo.com/interface/pic_upload.php?${query}`,
        `https://picupload.weibo.com/interface/upload.php?${query}`,
      ]
      for (let fileIdx = 0; fileIdx < 18; fileIdx += 1) {
        const file = input.files[fileIdx]
        if (!file) break
        const blob = new Blob([bytesOf(file)], { type: file.mimeType })
        let pid = ''
        try {
          const form = new FormData()
          form.append('pic1', blob, file.name)
          // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- bounded to max 18 Weibo media attachments
          const posted = await fetch(
            'https://picupload.weibo.com/interface/pic_upload.php?app=miniblog&s=json&data=1',
            { method: 'POST', credentials: 'include', body: form },
          )
          status = posted.status
          pid = pidOf(parseJson(await posted.text()))
        } catch {
          /* best-effort */
        }
        for (let pathIdx = 0; pathIdx < 2; pathIdx += 1) {
          const path = paths[pathIdx]
          if (!path || pid) break
          try {
            // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- bounded to max 18 Weibo media attachments x 2 fallback paths
            const posted = await fetch(path, { method: 'POST', credentials: 'include', body: blob })
            status = posted.status
            pid = pidOf(parseJson(await posted.text()))
          } catch {
            /* best-effort */
          }
        }
        if (!pid) return { pids: pids.slice(), via: 'picupload-origin', reason: 'upload', status }
        pids.push(pid)
      }
      return { pids, via: 'picupload-origin', reason: '', status }
    }, payload)
    if (!(uploaded && Array.isArray(uploaded.pids)))
      uploaded = { pids: [], via: 'picupload-origin', reason: 'throw', status: 0 }
  } catch {
    uploaded = { pids: [], via: 'picupload-origin', reason: 'throw', status: 0 }
  }
  const desktop: WeiboCookieApiResult = await (async (): Promise<WeiboCookieApiResult> => {
    if (!(uploaded && Array.isArray(uploaded.pids) && uploaded.pids.length === files.length)) {
      return {
        published: false,
        attempted: false,
        via: uploaded?.via || 'picupload-origin',
        reason: uploaded?.reason || 'upload',
        pids: uploaded?.pids || [],
        status: uploaded?.status || 0,
      }
    }
    try {
      return await page.evaluate(
        async (input): Promise<WeiboCookieApiResult> => {
          const cookieMap: Record<string, string> = {}
          for (const part of String(document.cookie || '').split(';')) {
            const index = part.indexOf('=')
            if (index <= 0) continue
            cookieMap[part.slice(0, index).trim()] = decodeURIComponent(
              part.slice(index + 1).trim(),
            )
          }
          const xsrf = input.xsrf || cookieMap['XSRF-TOKEN'] || ''
          const parseJson = (raw: string): WeiboParsedApiJson | null => {
            const text = String(raw || '')
            const start = text.indexOf('{')
            if (start < 0) return null
            try {
              return JSON.parse(text.slice(start)) as WeiboParsedApiJson
            } catch {
              return null
            }
          }
          const publishedId = (parsed: WeiboParsedApiJson | null): string => {
            if (!parsed || typeof parsed !== 'object') return ''
            const ok =
              parsed.ok === 1 ||
              parsed.ok === true ||
              parsed.code === 100000 ||
              parsed.code === '100000'
            if (!ok) return ''
            const data = parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed
            return String(data.idstr || data.mblogid || data.id || data.mid || 'ok')
          }
          const pids = input.pids
          const body = new URLSearchParams()
          body.set('content', input.text)
          body.set('visible', '0')
          body.set('pic_id', pids.join(','))
          const headers: Record<string, string> = {
            Accept: 'application/json, text/plain, */*',
            'Content-Type': 'application/x-www-form-urlencoded',
            'X-Requested-With': 'XMLHttpRequest',
          }
          // One header only: duplicate case-variants get merged into "token, token"
          // by fetch, and weibo answers 403 "invalid csrf token".
          if (xsrf) headers['x-xsrf-token'] = xsrf
          let updated: Response
          try {
            updated = await fetch('https://weibo.com/ajax/statuses/update', {
              method: 'POST',
              credentials: 'include',
              headers,
              body: body.toString(),
            })
          } catch {
            return { published: false, attempted: true, via: 'ajax', pids, reason: 'throw' }
          }
          let raw = ''
          try {
            raw = await updated.text()
          } catch {
            return {
              published: false,
              attempted: true,
              via: 'ajax',
              pids,
              status: updated.status,
              reason: 'throw',
            }
          }
          const status = updated.status
          const parsed = parseJson(raw)
          const id = publishedId(parsed)
          if (id) return { published: true, attempted: true, via: 'ajax', pids, id, status }
          const rejected = parsed && (parsed.ok === 0 || parsed.ok === false)
          if (status >= 200 && status < 300 && !rejected && !parsed)
            return {
              published: false,
              attempted: true,
              via: 'ajax',
              pids,
              status,
              reason: 'opaque',
            }
          return {
            published: false,
            attempted: false,
            via: 'ajax',
            pids,
            status,
            reason: rejected ? 'rejected' : 'http',
          }
        },
        { text: payload.text, pids: uploaded.pids, xsrf: payload.xsrf },
      )
    } catch {
      return {
        published: false,
        attempted: false,
        via: 'ajax',
        pids: uploaded.pids,
        reason: 'throw',
      }
    }
  })()
  if (
    desktop &&
    desktop.published === true &&
    Array.isArray(desktop.pids) &&
    desktop.pids.length === files.length
  )
    return desktop
  if (desktop && desktop.attempted === true) return desktop
  // ajax/update may already have been sent with attempted=false. A throw from
  // newPage() used to reject the helper, which the caller treated as a miss
  // and opened the DOM composer — a possible double post.
  let mobile: WorkerPage | undefined
  try {
    mobile = await context.newPage()
  } catch {
    return desktop
  }
  try {
    await mobile.goto('https://m.weibo.cn/', { waitUntil: 'domcontentloaded', timeout: 30_000 })
    let fromMobile: WeiboCookieApiResult | null = null
    try {
      fromMobile = await mobile.evaluate(async (input): Promise<WeiboCookieApiResult> => {
        const bytesOf = (item: { base64: string }): Uint8Array<ArrayBuffer> => {
          const binary = atob(item.base64)
          const bytes = new Uint8Array(binary.length)
          for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
          return bytes
        }
        const parseJson = (raw: string): WeiboParsedApiJson | null => {
          const text = String(raw || '')
          const start = text.indexOf('{')
          if (start < 0) return null
          try {
            return JSON.parse(text.slice(start)) as WeiboParsedApiJson
          } catch {
            return null
          }
        }
        const pidOf = (parsed: WeiboParsedApiJson | null): string => {
          if (!parsed || typeof parsed !== 'object') return ''
          return String(parsed.pic_id || parsed.picid || parsed.pid || '')
        }
        let st = ''
        try {
          const config = parseJson(
            await (await fetch('https://m.weibo.cn/api/config', { credentials: 'include' })).text(),
          )
          st = String(config?.data?.st || '')
        } catch {
          return { published: false, attempted: false, via: 'm', pids: [], reason: 'config' }
        }
        if (!st) return { published: false, attempted: false, via: 'm', pids: [] }
        const pids: string[] = []
        try {
          for (const file of input.files.slice(0, 18)) {
            const form = new FormData()
            form.append('type', 'json')
            form.append('st', st)
            form.append('pic', new Blob([bytesOf(file)], { type: file.mimeType }), file.name)
            // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- bounded to max 18 Weibo media attachments
            const uploaded = await fetch('https://m.weibo.cn/api/statuses/uploadPic', {
              method: 'POST',
              credentials: 'include',
              headers: { 'x-xsrf-token': st, 'x-requested-with': 'XMLHttpRequest' },
              body: form,
            })
            const pid = pidOf(parseJson(await uploaded.text()))
            if (!/^[A-Za-z0-9._-]{8,128}$/.test(pid))
              return { published: false, attempted: false, via: 'm-upload', pids: pids.slice(), st }
            pids.push(pid)
          }
        } catch {
          return { published: false, attempted: false, via: 'm-upload', pids: pids.slice(), st }
        }
        return { published: false, attempted: false, via: 'm-upload', pids, st }
      }, payload)
    } catch {
      fromMobile = null
    }
    const mobilePids = fromMobile && Array.isArray(fromMobile.pids) ? fromMobile.pids.slice() : []
    const mobileSt = fromMobile && typeof fromMobile.st === 'string' ? fromMobile.st : ''
    // Full pid set: update is eligible. Persist pids outside evaluate so a
    // later transport/Playwright throw cannot fall back to the desktop miss.
    if (mobilePids.length === files.length) {
      try {
        const updated = await mobile.evaluate(
          async (input): Promise<WeiboCookieApiResult> => {
            const parseJson = (raw: string): WeiboParsedApiJson | null => {
              const text = String(raw || '')
              const start = text.indexOf('{')
              if (start < 0) return null
              try {
                return JSON.parse(text.slice(start)) as WeiboParsedApiJson
              } catch {
                return null
              }
            }
            const publishedId = (parsed: WeiboParsedApiJson | null): string => {
              if (!parsed || typeof parsed !== 'object') return ''
              if (!(parsed.ok === 1 || parsed.ok === true)) return ''
              const data = parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed
              return String(data.id || data.idstr || data.mid || 'ok')
            }
            const pids = Array.isArray(input.pids) ? input.pids : []
            const body = new URLSearchParams()
            body.set('content', input.text)
            body.set('st', input.st)
            body.set('picId', pids.join(','))
            let posted: Response
            try {
              posted = await fetch('https://m.weibo.cn/api/statuses/update', {
                method: 'POST',
                credentials: 'include',
                headers: {
                  Accept: 'application/json, text/plain, */*',
                  'Content-Type': 'application/x-www-form-urlencoded',
                  'x-xsrf-token': input.st,
                  'x-requested-with': 'XMLHttpRequest',
                },
                body: body.toString(),
              })
            } catch {
              return { published: false, attempted: true, via: 'm', pids, reason: 'throw' }
            }
            let raw = ''
            try {
              raw = await posted.text()
            } catch {
              return {
                published: false,
                attempted: true,
                via: 'm',
                pids,
                status: posted.status,
                reason: 'throw',
              }
            }
            const status = posted.status
            const parsed = parseJson(raw)
            const id = publishedId(parsed)
            if (id) return { published: true, attempted: true, via: 'm', pids, id, status }
            const rejected = parsed && (parsed.ok === 0 || parsed.ok === false)
            if (status >= 200 && status < 300 && !rejected && !parsed)
              return { published: false, attempted: true, via: 'm', pids, status, reason: 'opaque' }
            return {
              published: false,
              attempted: false,
              via: 'm',
              pids,
              status,
              reason: rejected ? 'rejected' : 'http',
            }
          },
          { text: payload.text, pids: mobilePids, st: mobileSt },
        )
        if (updated && typeof updated === 'object') {
          if (!Array.isArray(updated.pids) || updated.pids.length !== files.length)
            updated.pids = mobilePids
          return updated
        }
      } catch {
        return { published: false, attempted: true, via: 'm', pids: mobilePids, reason: 'throw' }
      }
      return { published: false, attempted: true, via: 'm', pids: mobilePids, reason: 'throw' }
    }
    if (
      fromMobile &&
      typeof fromMobile === 'object' &&
      (fromMobile.published === true || fromMobile.attempted === true || fromMobile.status)
    )
      return fromMobile
    return desktop
  } catch {
    return desktop
  } finally {
    if (mobile) await mobile.close().catch(() => {})
  }
}
