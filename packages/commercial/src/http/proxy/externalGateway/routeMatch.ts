/**
 * Pure route matcher for all external Developer API endpoints (Section 3.5 of devapi-contracts.md).
 */

export type ExternalRouteProtocol = 'openai_chat' | 'openai_responses' | 'anthropic' | 'gemini'

export type MatchedExternalRoute =
  | { kind: 'models'; protocol: ExternalRouteProtocol }
  | { kind: 'usage'; protocol: ExternalRouteProtocol }
  | {
      kind: 'count_tokens'
      protocol: 'anthropic' | 'gemini'
      geminiModel?: string
    }
  | {
      kind: 'inference'
      protocol: ExternalRouteProtocol
      geminiModel?: string
      geminiStream?: boolean
      geminiAltSse?: boolean
    }
  | { kind: 'method_not_allowed'; protocol: ExternalRouteProtocol; allow: string }
  | { kind: 'not_found'; protocol: ExternalRouteProtocol }

const GEMINI_ACTION_RE =
  /^\/api(?:\/gemini)?\/v1beta\/models\/([^/:]+):(generateContent|streamGenerateContent|countTokens)$/
const GEMINI_MODELS_RE = /^\/api(?:\/gemini)?\/v1beta\/models(?:\/[^/:]+)?\/?$/
const OPENAI_MODELS_RE = /^\/api(?:\/anthropic)?\/v1\/models(?:\/[^/]+)?\/?$/

export function matchExternalDeveloperRoute(
  method: string,
  pathname: string,
  searchParams: URLSearchParams,
): MatchedExternalRoute {
  const m = method.toUpperCase()
  const isGeminiPath = pathname.startsWith('/api/v1beta/') || pathname.startsWith('/api/gemini/')
  const isAnthropicPath =
    pathname.startsWith('/api/anthropic/') || pathname.startsWith('/api/v1/messages')
  const defaultProtocol: ExternalRouteProtocol = isGeminiPath
    ? 'gemini'
    : isAnthropicPath
      ? 'anthropic'
      : pathname === '/api/v1/responses'
        ? 'openai_responses'
        : 'openai_chat'

  // 1. Gemini action endpoints (check BEFORE general /models/:id regex)
  const geminiAction = GEMINI_ACTION_RE.exec(pathname)
  if (geminiAction) {
    if (m !== 'POST') {
      return { kind: 'method_not_allowed', protocol: 'gemini', allow: 'POST' }
    }
    let decodedModel: string
    try {
      decodedModel = decodeURIComponent(geminiAction[1]!)
    } catch {
      decodedModel = geminiAction[1]!
    }
    const action = geminiAction[2]!
    if (action === 'countTokens') {
      return { kind: 'count_tokens', protocol: 'gemini', geminiModel: decodedModel }
    }
    if (action === 'streamGenerateContent') {
      return {
        kind: 'inference',
        protocol: 'gemini',
        geminiModel: decodedModel,
        geminiStream: true,
        geminiAltSse: searchParams.get('alt') === 'sse',
      }
    }
    return {
      kind: 'inference',
      protocol: 'gemini',
      geminiModel: decodedModel,
      geminiStream: false,
      geminiAltSse: false,
    }
  }

  // 2. Models listing / single-model retrieval
  if (GEMINI_MODELS_RE.test(pathname)) {
    if (m !== 'GET') {
      return { kind: 'method_not_allowed', protocol: 'gemini', allow: 'GET' }
    }
    return { kind: 'models', protocol: 'gemini' }
  }
  if (OPENAI_MODELS_RE.test(pathname)) {
    if (m !== 'GET') {
      return { kind: 'method_not_allowed', protocol: defaultProtocol, allow: 'GET' }
    }
    return { kind: 'models', protocol: defaultProtocol }
  }

  // 3. Usage endpoints
  if (pathname === '/api/v1/usage' || pathname === '/api/anthropic/v1/usage') {
    if (m !== 'GET') {
      return { kind: 'method_not_allowed', protocol: defaultProtocol, allow: 'GET' }
    }
    return { kind: 'usage', protocol: defaultProtocol }
  }

  // 4. OpenAI Chat Completions
  if (pathname === '/api/v1/chat/completions') {
    if (m !== 'POST') {
      return { kind: 'method_not_allowed', protocol: 'openai_chat', allow: 'POST' }
    }
    return { kind: 'inference', protocol: 'openai_chat' }
  }

  // 5. OpenAI Responses
  if (pathname === '/api/v1/responses') {
    if (m !== 'POST') {
      return { kind: 'method_not_allowed', protocol: 'openai_responses', allow: 'POST' }
    }
    return { kind: 'inference', protocol: 'openai_responses' }
  }

  // 6. Anthropic Messages + count_tokens (canonical `/api/v1/*` + legacy `/api/anthropic/v1/*`)
  if (pathname === '/api/v1/messages' || pathname === '/api/anthropic/v1/messages') {
    if (m !== 'POST') {
      return { kind: 'method_not_allowed', protocol: 'anthropic', allow: 'POST' }
    }
    return { kind: 'inference', protocol: 'anthropic' }
  }
  if (
    pathname === '/api/v1/messages/count_tokens' ||
    pathname === '/api/anthropic/v1/messages/count_tokens'
  ) {
    if (m !== 'POST') {
      return { kind: 'method_not_allowed', protocol: 'anthropic', allow: 'POST' }
    }
    return { kind: 'count_tokens', protocol: 'anthropic' }
  }

  return { kind: 'not_found', protocol: defaultProtocol }
}
