import https from 'node:https'
import net from 'node:net'
import { createOutboundTlsOptions, parseHttpsOrigin } from '../tunnel/bootstrap.mjs'

export const TOKEN_MINT_PATH = '/api/desktop/token'
export const TOKEN_REFRESH_PATH = '/api/desktop/token/refresh'
export const DEFAULT_REFRESH_LEAD_MS = 10 * 60 * 1000

function servernameForHost(hostname) {
  const clean = String(hostname || '').replace(/^\[|\]$/g, '')
  if (!clean || net.isIP(clean)) return undefined
  return clean
}

function collect(res) {
  return new Promise((resolve, reject) => {
    const chunks = []
    res.on('data', (c) => chunks.push(c))
    res.on('end', () => resolve(Buffer.concat(chunks)))
    res.on('error', reject)
  })
}

function parseTokenResponse(status, raw) {
  let json
  try {
    json = JSON.parse(raw.toString('utf8') || '{}')
  } catch {
    const err = new Error('token response is not JSON')
    err.code = 'BAD_TOKEN_RESPONSE'
    err.status = status
    throw err
  }
  if (status !== 200 || typeof json.token !== 'string' || !json.token.startsWith('oc-v3.')) {
    const err = new Error(json?.error?.message || `token HTTP ${status}`)
    err.code = json?.error?.code || 'TOKEN_HTTP'
    err.status = status
    throw err
  }
  return {
    token: json.token,
    expires_in: Number(json.expires_in) || 3600,
    container_id: json.container_id ?? null,
    user_id: Number.isSafeInteger(Number(json.user_id)) && Number(json.user_id) > 0
      ? Number(json.user_id)
      : null,
    generation: Number(json.generation) || 0,
    ...(json.session_kept_alive === true ? { session_kept_alive: true } : {}),
    ...(typeof json.cert_expires_at === 'string' ? { cert_expires_at: json.cert_expires_at } : {}),
    ...(json.cert_renewal_recommended === true ? { cert_renewal_recommended: true } : {}),
    ...(json.cert_renewed === true && typeof json.device_cert === 'string' && typeof json.device_key === 'string'
      ? { cert_renewed: true, device_cert: json.device_cert, device_key: json.device_key }
      : {}),
  }
}

export function postDesktopToken({
  origin,
  path,
  tls,
  body,
  authorization,
  timeoutMs = 15_000,
}) {
  const url = parseHttpsOrigin(origin, 'tokenOrigin')
  const payload = Buffer.from(JSON.stringify(body ?? {}), 'utf8')
  const headers = {
    accept: 'application/json',
    'content-type': 'application/json',
    'content-length': String(payload.length),
    host: url.host,
  }
  if (authorization) headers.authorization = authorization
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (err, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve(value)
    }
    const req = https.request({
      hostname: url.hostname,
      port: Number(url.port) || 443,
      path,
      method: 'POST',
      headers,
      servername: servernameForHost(url.hostname),
      ca: tls.ca,
      cert: tls.cert,
      key: tls.key,
      minVersion: tls.minVersion ?? 'TLSv1.3',
      maxVersion: tls.maxVersion ?? 'TLSv1.3',
      rejectUnauthorized: true,
      checkServerIdentity: tls.checkServerIdentity,
    }, async (res) => {
      try {
        const raw = await collect(res)
        finish(null, parseTokenResponse(res.statusCode, raw))
      } catch (err) {
        finish(err)
      }
    })
    const timer = setTimeout(() => {
      req.destroy()
      const err = new Error('token request timeout')
      err.code = 'TIMEOUT'
      finish(err)
    }, timeoutMs)
    timer.unref?.()
    req.on('error', (err) => finish(err))
    req.end(payload)
  })
}

export function createTokenMinter({
  identity,
  registerOrigin,
  spkiPin,
  deviceCaPem,
  refreshLeadMs = DEFAULT_REFRESH_LEAD_MS,
  now = () => Date.now(),
  onRotated,
  onCertRenewed,
  onError,
}) {
  let timer = null
  let stopped = true
  let inFlight = null
  let activeCertPem = null
  let activeKeyPem = null

  const tlsFor = () => createOutboundTlsOptions({
    spkiPin,
    deviceCaPem,
    certPem: activeCertPem || identity.getCertPem(),
    keyPem: activeKeyPem || identity.getKeyPem(),
  })

  function schedule(expiresInSec) {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    if (stopped) return
    const ttlMs = Math.max(1, Number(expiresInSec) * 1000)
    const delay = Math.max(50, ttlMs - refreshLeadMs)
    timer = setTimeout(() => {
      timer = null
      void refresh('schedule').catch(() => {
        /* ignore: errors already reported via onError callback */
      })
    }, delay)
    timer.unref?.()
  }

  async function applySession(result, reason) {
    let certRenewed = false
    if (result.cert_renewed && result.device_cert && result.device_key) {
      activeCertPem = result.device_cert
      activeKeyPem = result.device_key
      certRenewed = true
      await onCertRenewed?.({
        device_cert: result.device_cert,
        device_key: result.device_key,
        cert_expires_at: result.cert_expires_at ?? null,
      })
    }
    identity.setSession(result.token, result.generation, result.container_id, result.user_id)
    onRotated?.({
      reason,
      generation: result.generation,
      expires_in: result.expires_in,
      sessionKeptAlive: result.session_kept_alive === true,
      certRenewed,
    })
    schedule(result.expires_in)
    return result
  }

  const supportsCertRenewal = typeof onCertRenewed === 'function'

  async function doMint(reason) {
    const credential = identity.getDeviceCredential()
    const result = await postDesktopToken({
      origin: registerOrigin,
      path: TOKEN_MINT_PATH,
      tls: tlsFor(),
      body: {
        device_credential: credential,
        ...(supportsCertRenewal ? { supports_cert_renewal: true } : {}),
      },
      authorization: `Bearer ${credential}`,
    })
    return applySession(result, reason)
  }

  async function mint(reason = 'mint') {
    if (inFlight) return inFlight
    inFlight = doMint(reason).catch((err) => {
      onError?.(err)
      throw err
    }).finally(() => {
      inFlight = null
    })
    return inFlight
  }

  async function refresh(reason = 'refresh') {
    if (inFlight) return inFlight
    inFlight = (async () => {
      if (!identity.hasSession()) return doMint(reason)
      const credential = identity.getDeviceCredential()
      const token = identity.getToken()
      const result = await postDesktopToken({
        origin: registerOrigin,
        path: TOKEN_REFRESH_PATH,
        tls: tlsFor(),
        body: {
          device_credential: credential,
          token,
          ...(supportsCertRenewal ? { supports_cert_renewal: true } : {}),
        },
        authorization: `Bearer ${token}`,
      })
      return applySession(result, reason)
    })().catch((err) => {
      onError?.(err)
      throw err
    }).finally(() => {
      inFlight = null
    })
    return inFlight
  }

  return {
    mint,
    refresh,
    start(expiresInSec) {
      stopped = false
      if (expiresInSec != null) schedule(expiresInSec)
    },
    stop() {
      stopped = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
    },
    get now() {
      return now()
    },
  }
}
