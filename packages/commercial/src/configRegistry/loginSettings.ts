/** Only the per-provider inputs. Missing-config errors, scopes and callback
 * defaults stay with the respective OAuth clients. */
export function githubLoginSettings(env: NodeJS.ProcessEnv = process.env) {
  return {
    clientId: env.GITHUB_OAUTH_CLIENT_ID,
    clientSecret: env.GITHUB_OAUTH_CLIENT_SECRET,
    redirectUri: env.GITHUB_OAUTH_REDIRECT_URI,
  }
}

export function linuxdoLoginSettings(env: NodeJS.ProcessEnv = process.env) {
  return {
    clientId: env.LINUXDO_CLIENT_ID,
    clientSecret: env.LINUXDO_CLIENT_SECRET,
    get redirectUri() { return env.LINUXDO_REDIRECT_URI },
  }
}

/**
 * Rotation race grace window:同 token 在 N 秒内被复用,99% 是合法的
 * "多 tab/race 同时 silent refresh" 而不是攻击者复用旧 token。
 *
 * 工作原理:
 *   - tab A 发 refresh,server rotate X→Y,response set-cookie Y
 *   - tab B 同一刻发 refresh(cookie 还是 X),server 见 X 已 rotated
 *   - 在 GRACE 内:返 REFRESH_RACE(401 但**不**清 cookie),tab B 前端
 *     retry 时 cookie 已被 tab A 的响应种成 Y,retry 自动成功
 *   - GRACE 外且直接后继已被使用、或指纹不符:等同 theft,整族 mass-revoke
 *   - GRACE 外但直接后继从未被使用且指纹一致:Set-Cookie 未送达,补发新票,不吊销
 *
 * Trade-off: GRACE 内攻击者拿失窃 token 复用不会被检测;但 attacker 没有
 * 新 cookie 可 retry,实际仍然拿不到 access token。这是 OAuth 2.1 实现里
 * 常见的折衷,叫 "reuse interval" 或 "rotation grace window"。
 *
 * 默认 45s：覆盖慢网 BootSplash + 多 tab 打开（实测 ~11.6s 误判 theft）。
 * 仍可由 env REFRESH_ROTATION_GRACE_SECONDS 覆盖；theft 检测本身不削弱。
 * 取 30–60 中间值 45：给 CF/慢 boot 留余量，又远小于典型 refresh TTL。
 */
const REFRESH_ROTATION_GRACE_SECONDS_DEFAULT = 45;
export function rotationGraceSeconds(): number {
  const raw = process.env.REFRESH_ROTATION_GRACE_SECONDS;
  if (!raw) return REFRESH_ROTATION_GRACE_SECONDS_DEFAULT;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return REFRESH_ROTATION_GRACE_SECONDS_DEFAULT;
  return n;
}
