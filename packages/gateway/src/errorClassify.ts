/**
 * P1-3 — 流式错误分类。
 *
 * CCB 子进程 / runner 抛出的 error.message 是裸字符串,内含 HTTP 状态码、
 * Anthropic JSON、`INSUFFICIENT_CREDITS` 等关键字。前端要按错误"种类"渲染
 * 不同 UX(余额不足给"去充值",限流给"稍后再试",上游故障给"系统繁忙"),
 * 所以服务端用纯字符串匹配做一次粗分类。
 *
 * 故意只识别少量高确定性场景,其它一律回退 'unknown' → caller 仍发老的
 * `[error] ${msg}` 文本气泡,UX 不变。
 *
 * 新增 code 是跨包契约动作,必须三处同步:
 *   1. 本文件 ClassifiedErrorCode + PATTERNS(server-only 的 provider 原文识别);
 *   2. protocol turnErrorTaxonomy 的 TURN_ERROR_TAXONOMY(唯一权威语义表,决定
 *      retryable/cta/expected 等跨端语义);
 *   3. 若该 code 会进 wire OutboundError.code,同步 protocol frames.ts 的
 *      OutboundError.code Type.Union()。
 * 契约测试(turnErrorTaxonomyContract)锁 1↔2↔3 的 code 集合同源。
 */

export type ClassifiedErrorCode =
  | 'insufficient_credits'
  | 'rate_limited'
  | 'model_capacity'
  | 'model_config_changed_retry_turn'
  | 'model_not_available'
  | 'upstream_failed'
  | 'upstream_timeout'
  | 'network_error'
  | 'context_too_long'
  | 'request_too_large'
  | 'bad_request'
  | 'auth_error'
  | 'platform_credential_expired'
  | 'antigravity_start_observation_failed'
  | 'box_capacity_held'
  | 'unknown'

export interface ClassifiedError {
  code: ClassifiedErrorCode
  /** 用户可见的简短文案 */
  message: string
}

export interface DelegateOutputError {
  code: ClassifiedErrorCode
  /** 用户可见的简短文案 */
  message: string
  /** 原始 CCB/API 错误文本,用于日志和 tool detail */
  detail: string
}

/** 模型容量满载词族 —— model_capacity 规则与 OCV5-407 的排除条件共用同一份源。 */
const CAPACITY_LEXICON = String.raw`at capacity|capacity.{0,40}(?:limit|exceed|full)|overloaded|model.{0,20}busy|experiencing\s+high\s+demand|spikes?\s+in\s+demand|\b529\b`

/** Codex 用量触顶词族 —— 同时供 PATTERNS(rate_limited) 与 runner 轮内换号重试判定共用。 */
const CODEX_USAGE_LIMIT_TEXT_RE =
  /(?:hit your usage limit|usage[_ ]?limit(?:[_ ]?(?:reached|exceeded))?)/i

const PATTERNS: Array<{
  re: RegExp
  code: Exclude<ClassifiedErrorCode, 'unknown'>
  message: string
}> = [
  {
    re: /\bANTIGRAVITY_START_OBSERVATION_FAILED\b|\btimeout waiting for cascade to start running\b/i,
    code: 'antigravity_start_observation_failed',
    message: '执行进度同步失败，本轮可能已有操作完成，已停止自动重试。请先核对执行结果，再决定是否继续。',
  },
  {
    re: /BODY_FIELD_TOO_LARGE|PAYLOAD_TOO_LARGE|BOX_CONTEXT_TOO_LARGE|\bRequest too large\b|本轮资料未能完整处理|这轮资料暂时无法完整处理/i,
    code: 'request_too_large',
    message: '本轮资料未能完整处理，文件和对话均已保留。',
  },
  {
    // Match both structured JSON `"code":"MODEL_CONFIG_CHANGED_RETRY_TURN"` and
    // CCB-unwrapped plain-text 409 diagnostics (e.g.
    // `API Error: 409 model configuration changed, please retry in a new turn`).
    re: /(?:"code"\s*:\s*"MODEL_CONFIG_CHANGED_RETRY_TURN")|(?:\\"code\\"\s*:\s*\\"MODEL_CONFIG_CHANGED_RETRY_TURN\\")|(?:\b409\b[^\n]{0,120}(?:\bMODEL_CONFIG_CHANGED_RETRY_TURN\b|model configuration changed,\s*please (?:retry in a new turn|resend)\b))/i,
    code: 'model_config_changed_retry_turn',
    message: '模型配置已更新，请重发',
  },
  // anthropicProxy.ts:1362 sendJsonError(res, 402, "INSUFFICIENT_CREDITS", ...)
  // CCB 抛出的 message 形如 "402 INSUFFICIENT_CREDITS: insufficient credits: balance=... required=..."
  {
    re: /(?:insufficient[_ ]credits|INSUFFICIENT_CREDITS|\b402\b.*credit)/i,
    code: 'insufficient_credits',
    message: '积分已耗尽，请充值',
  },
  // OCV5-556: the official Antigravity CLI's Go oauth2 refusing the
  // platform-written token file. A platform fault, not the user's login and
  // not an upstream outage: automatic recovery would only replay the same
  // launch (three recoveries burned 250-310k upstream input tokens each).
  // Must beat auth_error and the generic upstream rule.
  {
    re: /\bANTIGRAVITY_CREDENTIAL_EXPIRED\b|oauth2: token expired|refresh token is not set/i,
    code: 'platform_credential_expired',
    message: '平台为本轮签发的模型临时凭证已过期，本轮已停止，不会自动重试，也不是你的账号或登录问题。请直接再发一条消息继续。',
  },
  // OCV5-649: the Box proxy's admission refused the turn (409, no model call)
  // because the session's Box slot is still held. Left unknown it became tape
  // ENGINE_ERROR / wire upstream_failed, both auto-recovered, so each recovery
  // waited on the same hold again (commercial uid 4, 10-28: three in a row).
  {
    re: /\bBOX_CAPACITY_HELD\b/,
    code: 'box_capacity_held',
    message: '当前会话在 Box 上的前一步执行仍在收尾，本轮暂时中断；已有进度已保留，请稍后继续。',
  },
  // OCV5-556: the Antigravity relay route of a turn lapsed (404
  // ANTIGRAVITY_ROUTE_EXPIRED), or the CLI ended "successfully" right after an
  // error step of its own. Platform plumbing, not the user's account: the next
  // turn mints a fresh route and resumes the same CLI conversation, so it is
  // transient and auto-recoverable. Must beat auth_error and bad_request (404).
  {
    re: /\bANTIGRAVITY_ROUTE_EXPIRED\b|\bANTIGRAVITY_ERROR_STEP\b/,
    code: 'upstream_failed',
    message: '模型服务上游暂时异常，请稍后重试',
  },
  // 认证/凭据失效 —— 401 / unauthorized / invalid api key / AUTH_ERROR 词族。
  // 不可自动重试(不进 TRANSIENT_RETRY_ERROR_CODES):凭据坏了重试只会再 401。
  // 必须排在通用 5xx/upstream 档之前,防 "401 Unauthorized from upstream" 这类
  // 同现串被 upstream 正则吞掉。注意词族刻意窄:"Network Authentication Required"
  // (511)不含 "authentication error" 措辞,仍归 upstream_failed(见 511 回归测试)。
  {
    re: /(?:\b401\b|unauthori[sz]ed|invalid (?:x-)?api[_ -]?key|authentication[_ ]?(?:error|failed)|\bAUTH_ERROR\b|\bCC_AUTH_ERROR\b|\bCC_ACCOUNT_VERIFICATION_REQUIRED\b|\bverification_required\b|Anthropic Verification Portal|can(?:'|’)t receive replies from Claude|cannot receive replies from Claude|\blogin expired\b|please run \/login)/i,
    code: 'auth_error',
    message: '模型服务认证失败，请重新登录或检查凭据后重试',
  },
  {
    re: /\bBOX_EGRESS_NOT_CONFIGURED\b/,
    code: 'model_not_available',
    message: '当前模型不可用，请切换模型后再试',
  },
  // 429 / RATE_LIMITED / Codex usage limit — Anthropic 直接返还、本地 RATE_LIMITED reject 或 Codex 账号配额触顶
  {
    re: /(?:\b429\b|rate[_ ]?limit(?:ed)?|RATE_LIMITED|hit your usage limit|usage[_ ]?limit(?:[_ ]?(?:reached|exceeded))?)/i,
    code: 'rate_limited',
    message: '请求暂时较多，请稍后再试',
  },
  {
    // CCB intentionally normalizes provider 400/413 details to the exact
    // assistant diagnostic `Prompt is too long` (services/api/errors.ts).
    // Its terminal row is unusual but valid: subtype=success + is_error=true.
    // Match that canonical text as well as structured proxy/Codex variants so
    // the gateway can retire the poisoned native resume instead of retrying it
    // forever as an upstream outage.
    // ANTIGRAVITY_PROMPT_TOO_LARGE: the adapter refused a prompt that still
    // exceeds the CLI stdin limit after history was trimmed to fit, i.e. the
    // current message itself is too long for this model.
    re: /PROMPT_TOO_LONG|\bANTIGRAVITY_PROMPT_TOO_LARGE\b|\bprompt is too long\b|ran out of room in the model(?:'|’)s context window|context window (?:was )?(?:exceeded|too long)/i,
    code: 'context_too_long',
    message: '上下文长度超过模型上限',
  },
  // Cursor Sand Box transport faults (engine/cursorSandBox.ts CursorSandBoxError).
  // The account-bound Box relay surfaces every Box failure to CCB as an
  // Anthropic `400 invalid_request_error` carrying the internal
  // `[non-retryable]` marker — that marker only stops CCB's *in-request* retry
  // loop from hammering a Box the master preparation actor has to bring back.
  // It says nothing about the user's prompt: the request was valid, the
  // transport was down. Left to the generic `400 invalid request` rule below,
  // these landed on `bad_request` ("请调整内容后重试", cta=none, no automatic
  // recovery). 2026-09-09 incident: `CURSOR_SAND_BOX_NOT_RUNNING` was shown to
  // the user as a content problem while the sibling `Request timed out` turn
  // in the same Box blip auto-recovered.
  //
  // Real semantics:
  //   - BUSY → model_capacity (the Box is serving its max concurrent streams;
  //     same model later / another model now — taxonomy cta=retry_or_switch);
  //   - every other transport code (NOT_RUNNING / NOT_READY / RELAY_NOT_READY /
  //     UPSTREAM_FAILED / STREAM_FAILED / CONTROL_* / CONNECTION_REJECTED …) →
  //     upstream_failed (transient platform infrastructure, automaticRecovery).
  //   - INFERENCE_TICKET_REJECTED is deliberately *excluded*: it is the
  //     account-level credential decision INC-20260909-CURSOR-SAND-BOX-TRANSPORT
  //     locked as terminal/no-retry; it keeps its current classification.
  // Account/session credential faults never reach here — the relay emits them
  // as `CURSOR_SAND_SESSION_*` / `CURSOR_SAND_AUTH_*` 401s (auth_error above).
  // Both rules must stay above the generic `bad_request` rule.
  {
    re: /\bCURSOR_SAND_BOX_BUSY\b/,
    code: 'model_capacity',
    message: '模型繁忙，请稍后重试或切换模型',
  },
  {
    re: /\b(?:REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED|REMOTE_LANE_CAPACITY_EXHAUSTED)\b|远端(?:执行)?节点并发槽位已满/,
    code: 'model_capacity',
    message: '当前远端执行节点并发槽位已满，请稍后重试或切换其他模型',
  },
  {
    re: /\b(?:REMOTE_NODE_MEMORY_EXHAUSTED|REMOTE_NODE_TASKS_EXHAUSTED)\b|远端(?:执行)?节点(?:内存不足|进程\/线程额度不足)/,
    code: 'model_capacity',
    message: '当前远端执行节点资源紧张，请稍后重试或切换其他模型',
  },
  {
    re: /\bCURSOR_SAND_BOX_(?!INFERENCE_TICKET_REJECTED\b)[A-Z0-9_]+\b/,
    code: 'upstream_failed',
    message: '模型服务上游暂时异常，请稍后重试',
  },
  {
    // Deterministic model-unsupported / model-not-found diagnostics (e.g.
    // Codex ChatGPT-account error `The 'gpt-6.3-astra-400k' model is not
    // supported when using Codex with a ChatGPT account.`, OpenAI
    // `model_not_found`, or serialized `codexErrorInfo: "modelNotFound"`).
    // Placed above generic 400 invalid-request (which would otherwise match
    // OpenAI `invalid_request_error` wrappers) and above CAPACITY_LEXICON / 5xx,
    // while guarding against CAPACITY_LEXICON so capacity bursts stay on
    // `model_capacity`.
    re: new RegExp(
      String.raw`^(?![\s\S]*(?:${CAPACITY_LEXICON}))[\s\S]*(?:\bthe\s+(?:\\?['"\`][^'"\`\\\n]{1,128}\\?['"\`]|[^\s'"\`\\]{1,128})\s+model\s+is\s+not\s+supported\b|\bthe\s+model\s+\\?['"\`][^'"\`\\\n]{1,128}\\?['"\`]\s+is\s+not\s+supported\b|\bthis\s+model\s+is\s+not\s+supported\b|\bmodel\s+is\s+not\s+supported\s+when\s+using\s+codex\b|\bmodel_not_found\b|\\?"codexErrorInfo\\?"\s*:\s*(?:\\?"modelNotFound\\?"|\{\s*\\?"(?:modelNotFound|type\\?"\s*:\s*\\?"modelNotFound)\\?"))`,
      'i',
    ),
    code: 'model_not_available',
    message: '当前模型不可用，请切换模型后再试',
  },
  {
    // CCB result terminals wrap the canonical assistant diagnostic inside
    // `{subtype,result}` JSON, so the marker is not necessarily at offset 0.
    re: /API Error:\s*400\b[\s\S]{0,500}(?:INVALID_REQUEST|invalid request)/i,
    code: 'bad_request',
    message: '这条请求无法被模型处理，请调整内容后重试',
  },
  // Deterministic config/route failures: retrying the same target never
  // succeeds. Must beat the generic 5xx/upstream rule (503
  // MOONSHOT_NOT_CONFIGURED; `grok route expired` can also contain incidental
  // `\b5\d{2}\b` hits from token counts). Reuse taxonomy model_not_available
  // (retryable:false, cta:switch_model) rather than inventing a new class.
  //
  // OCV5-407: `try a different model` is only deterministic when the provider
  // says nothing about capacity. Codex's only production text with that
  // phrase is `Selected model is at capacity. Please try a different model.`
  // (every such row on both editions, 2026-09-05 → 2026-10-13); it is a
  // transient capacity burst, and as model_not_available it skipped the
  // bounded silent retry and showed a 「模型暂不可用」 card. Any capacity word
  // (the lexicon below) hands the text to model_capacity.
  {
    re: new RegExp(String.raw`^(?![\s\S]*(?:${CAPACITY_LEXICON}))[\s\S]*try a different model`, 'i'),
    code: 'model_not_available',
    message: '当前模型不可用，请切换模型后再试',
  },
  {
    re: /grok route expired/i,
    code: 'model_not_available',
    message: '当前模型不可用，请切换模型后再试',
  },
  {
    re: /\bMOONSHOT_NOT_CONFIGURED\b/,
    code: 'model_not_available',
    message: '当前模型不可用，请切换模型后再试',
  },
  // 模型容量满载 —— 上游"at capacity"/overloaded/model busy 词族。与 upstream_failed
  // 的区别是语义可行动:同模型稍后可用、换模型立即可用(taxonomy cta=retry_or_switch)。
  // 必须排在 upstream_failed 之前:"overloaded" 常与 5xx/upstream 措辞同现,先命中
  // 更精确的容量语义,否则被泛化上游正则吞成 upstream_failed。本函数只喂错误串,
  // 不会误伤用户正文里的 "capacity"。
  //
  // 审计 R1:裸 `529` 归容量档(Anthropic 529 = overloaded,是容量语义而非泛上游
  // 故障)。它必须在此(upstream 之前)显式命中,否则会被下面的通用 `\b5\d{2}\b`
  // 吞成 upstream_failed。词族之外单列 `\b529\b`,与词族 OR 平级。
  // A capacity text that also says `try a different model` lands here, not on
  // the deterministic rule above (OCV5-407).
  {
    re: new RegExp(CAPACITY_LEXICON, 'i'),
    code: 'model_capacity',
    message: '模型繁忙，请稍后重试或切换模型',
  },
  // Gateway opened the in-process transient-retry circuit after N consecutive
  // same-class 5xx. Must beat the generic 5xx rule so the CTA becomes
  // retry_or_switch ("明示切引擎") instead of another auto-retry loop.
  {
    re: /\bTRANSIENT_CIRCUIT_OPEN\b/,
    code: 'model_capacity',
    message: '上游连续失败，已停止自动重试。请切换引擎后再试',
  },
  // 上游请求/响应超时 —— 必须排在通用 upstream_failed 之前，避免 ETIMEDOUT /
  // Gateway Timeout / upstream timed out 被泛化吞成 upstream_failed。
  {
    re: /(?:\bUPSTREAM_TIMEOUT\b|\bETIMEDOUT\b|\bESOCKETTIMEDOUT\b|\bUND_ERR_(?:HEADERS|BODY|CONNECT)_TIMEOUT\b|\bGateway Time-?out\b|\b(?:request|response|upstream|read|headers?|body|connect(?:ion)?|socket|stream)\s+timed?\s*out\b|\btimeout waiting for\b|\bdeadline exceeded\b)/i,
    code: 'upstream_timeout',
    message: '模型响应超时，请稍后重试',
  },
  // 通用 5xx / 上游连接失败。
  // 审计 R1:
  //   - `\b5\d{2}\b` 覆盖全部 5xx(不再只认 502/503/504)。边界写法与旧
  //     `\b50[234]\b` 一致 —— 只匹配被非字词字符界定的三位数,不误伤 "523ms"
  //     这类嵌字词的数字(3 与 m 之间无 \b),把误伤面控制在与旧正则同一量级。
  //     529 已被上面的容量档抢先命中(顺序 credits→429→capacity→upstream),
  //     402/429 分别归 credits/rate_limited(均排在本档之前),不会被本正则劫走。
  //   - ECONNREFUSED / EAI_AGAIN 补齐连接被拒与 DNS 瞬时失败两类网络错误。
  {
    re: /(?:\b5\d{2}\b|upstream|ECONNRESET|ENETUNREACH|EHOSTUNREACH|Network unreachable|failed to connect to websocket|CODEX_CHATGPT_WS_DIRECT|ECONNREFUSED|EAI_AGAIN|ACCOUNT_POOL_(?:BUSY|UNAVAILABLE)|UPSTREAM_FAILED)/i,
    code: 'upstream_failed',
    // 文案刻意不绑定具体厂商:同一分类被 CCB/Codex/多提供商路径共用。
    message: '模型服务上游暂时异常，请稍后重试',
  },
  // 传输/网络层中断 —— 兜底未命中 upstream_failed 既有回归集的高确定性网络错误。
  {
    re: /(?:\bNETWORK_ERROR\b|\bENOTFOUND\b|\bEPIPE\b|\bECONNABORTED\b|\bERR_SOCKET_CLOSED\b|\bUND_ERR_SOCKET\b|\bfetch failed\b|\bsocket hang up\b|\bnetwork\s+error\b|\bconnection\s+(?:reset|closed|dropped|refused|aborted|terminated)\b|\b(?:tls|ssl)\s+handshake\b|\bdns\s+(?:lookup|resolution)\s+failed\b)/i,
    code: 'network_error',
    message: '网络波动导致本轮中断，请检查连接后重试',
  },
]

export function classifyRunError(raw: string | undefined | null): ClassifiedError {
  const s = String(raw ?? '')
  if (!s) return { code: 'unknown', message: '' }
  for (const p of PATTERNS) {
    if (p.re.test(s)) return { code: p.code, message: p.message }
  }
  return { code: 'unknown', message: '' }
}

function normalizeCodexErrorTag(raw: string): string {
  return raw.trim().replace(/[-_\s]+/g, '').toLowerCase()
}

function isModelNotFoundCodexTag(value: unknown): boolean {
  return typeof value === 'string' && normalizeCodexErrorTag(value) === 'modelnotfound'
}

function isUsageLimitCodexTag(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const tag = normalizeCodexErrorTag(value)
  return tag === 'usagelimitexceeded' || tag === 'usagelimitreached'
}

function matchCodexErrorTag(
  value: unknown,
): Exclude<ClassifiedErrorCode, 'unknown'> | undefined {
  if (isModelNotFoundCodexTag(value)) return 'model_not_available'
  if (isUsageLimitCodexTag(value)) return 'rate_limited'
  return undefined
}

/**
 * Structured classification for Codex `turn.error.codexErrorInfo`.
 * Only maps high-certainty deterministic variants (`modelNotFound`, `usageLimitExceeded` /
 * `usage_limit_reached`), leaving ambiguous/transient tags (`other`, `httpConnectionFailed`, etc.)
 * to fall back to text matching or unclassified handling.
 */
export function classifyCodexErrorInfo(
  codexErrorInfo: unknown,
): Exclude<ClassifiedErrorCode, 'unknown'> | undefined {
  if (codexErrorInfo == null) return undefined
  const direct = matchCodexErrorTag(codexErrorInfo)
  if (direct) return direct
  if (typeof codexErrorInfo !== 'object' || Array.isArray(codexErrorInfo)) return undefined
  const record = codexErrorInfo as Record<string, unknown>
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined || value === false) continue
    const matched = matchCodexErrorTag(key)
    if (matched) return matched
  }
  return (
    matchCodexErrorTag(record.type) ??
    matchCodexErrorTag(record.kind) ??
    matchCodexErrorTag(record.code)
  )
}

/**
 * Detect Codex account usage-limit exhaustion (`usageLimitExceeded` / `usage_limit_reached` /
 * `"You’ve hit your usage limit..."`). Used by `CodexAppServerRunner` to decide whether to wait
 * briefly for host-side `auth.json` rotation and recycle once.
 */
export function isCodexUsageLimitError(
  errMsg: string | undefined,
  codexErrorInfo?: unknown,
): boolean {
  const fromInfo = classifyCodexErrorInfo(codexErrorInfo)
  if (fromInfo === 'rate_limited') return true
  if (fromInfo !== undefined) return false
  return typeof errMsg === 'string' && CODEX_USAGE_LIMIT_TEXT_RE.test(errMsg)
}

/**
 * Classify a Codex turn failure using structured `codexErrorInfo` first, then
 * falling back to `classifyRunError(errStr)`. Returns `undefined` when unknown.
 */
export function classifyCodexTurnError(
  errStr: string | undefined,
  codexErrorInfo?: unknown,
): Exclude<ClassifiedErrorCode, 'unknown'> | undefined {
  const fromInfo = classifyCodexErrorInfo(codexErrorInfo)
  if (fromInfo) return fromInfo
  const code = classifyRunError(errStr).code
  return code === 'unknown' ? undefined : code
}

/**
 * 已知语义码 → 规范中文文案。给 runner 已预分类(errorClass)但没有可再匹配的
 * 原文时用:server.ts 拿到 errorClass 后按码取文案,与 classifyRunError 的 message
 * 同源(PATTERNS 是唯一权威,不另建平行文案表)。未在 PATTERNS 出现的码返回空串。
 */
export function classifiedMessageForCode(code: Exclude<ClassifiedErrorCode, 'unknown'>): string {
  const hit = PATTERNS.find((p) => p.code === code)
  return hit ? hit.message : ''
}

export function classifyDelegateOutputError(
  raw: string | undefined | null,
): DelegateOutputError | null {
  const detail = String(raw ?? '').trim()
  if (!detail) return null
  // CCB's createAssistantAPIErrorMessage emits upstream API failures as a
  // normal assistant text block that starts with this prefix.  Do not classify
  // arbitrary prose that merely mentions "API Error".
  if (!/^API Error:\s*(?:\d{3}\b|\{)/i.test(detail)) return null

  if (/\b400\b[\s\S]{0,200}\bBAD_BODY\b|\bBAD_BODY\b[\s\S]{0,200}\binvalid request body\b|"code"\s*:\s*"BAD_BODY"/i.test(detail)) {
    return {
      code: 'bad_request',
      message: '子 agent 请求体无效，请降低思考深度或稍后重试',
      detail,
    }
  }

  const cls = classifyRunError(detail)
  return cls.code === 'unknown'
    ? null
    : { code: cls.code, message: cls.message, detail }
}
