// 凭证解析 low-level helpers —— 把 "从 req 拿 token" 这件事拆成两个语义清晰
// 的函数,让上游策略层可以自由组合(bearer-first / cookie-first / 双 verify)。
//
// 不做 JWT 验签;仅字符串解析。验签由调用方走 verifyCommercialJwtSync*。

export { getBearerToken, getSessionCookieToken } from '../auth/requestCredentials.js'
