// Pilot voice transport (main process). Never put the bearer or the socket in the floating bar.
// Microphone capture overlaps token refresh and WS setup. A stop drains the last MediaRecorder
// chunk; cancel invalidates the whole run, including late permissions, audio and ASR replies.
import { pilotLimit } from './limits.mjs'
import { validateProfileOrigin } from '../security-policy.mjs'

const CONNECT_MS = 15_000
const FINAL_MS = 15_000
const LIVE = 'pcm16-24k-v1'
function pauseMs(run) {
  if (!run.capable || (run.ready && !run.live)) return 1250
  // A short command can finish quickly. Leave space for dictating another
  // step or correcting a target, especially before the first preview.
  const words = run.preview?.trim()
  if (!words || words.length < 2) return 750
  if (/(?:[，,、:：]|然后|接着|再|并且|不是|不对|改成|打开|点击|\b(?:and|then|instead))$/iu.test(words)) return 1000
  // Avoid cutting a compound command at a mid-sentence breath.
  return /[。！？.!?]$/u.test(words) ? 450 : 650
}
// limit-registered: desktop.pilot.voice.pending_bytes
const MAX_PENDING_BYTES = pilotLimit('desktop.pilot.voice.pending_bytes')
const LOGIN = '请先登录从简再使用语音'
const CONNECTION = '语音连接中断，请重试'
const MICROPHONE = '无法使用麦克风，请检查系统权限或改用键盘输入'
const SILENCE = '没有听清，请再说一遍'
const MESSAGES = new Map([
  ['UNAUTHORIZED', LOGIN],
  ['VOICE_NO_AUDIO_TIMEOUT', SILENCE],
  ['VOICE_BUSY', '语音通道正在使用，请稍后重试'],
  ['VOICE_NOT_CONFIGURED', '当前服务器未配置语音识别，请用键盘输入'],
  ['VOICE_MAX_DURATION', '单次语音过长，请分段说'],
  ['VOICE_AUDIO_TOO_LARGE', '单次语音过长，请分段说'],
  ['VOICE_UPSTREAM_TIMEOUT', '语音识别超时，请重试'],
  ['VOICE_UPSTREAM_CLOSED', '语音识别连接已断开，请重试'],
  ['VOICE_UPSTREAM_ERROR', '语音识别暂时不可用，请用键盘输入'],
])
const text = value => typeof value === 'string' ? value.trim() : ''

export function createPilotVoice({
  getAuth, recorder, onLevel, onPartial, onMode, onProcessing, onFinal, onError,
  WebSocketImpl = globalThis.WebSocket,
  now = () => performance.now(),
}) {
  let active = null
  let sequence = 0
  let disposed = false

  function stopKeepalive(run) {
    if (!run?.keepaliveTimer) return
    clearInterval(run.keepaliveTimer)
    run.keepaliveTimer = null
  }

  function armDuration(run) {
    const limit = run.maxSeconds ?? 90
    const elapsed = run.live && run.continuous ? 0 : (now() - run.capturedAt)
    arm(run, Math.max(500, limit * 1000 - 1_000 - elapsed), stop)
  }

  function cancel() {
    const run = active
    if (!run) return
    active = null
    clearTimeout(run.timer)
    stopKeepalive(run)
    run.queue.length = 0
    run.auth = null
    try { run.ws?.close() } catch { /* Socket teardown can race a failed handshake. */ }
    try { recorder('cancel', run.id) } catch { /* The bar may already have closed. */ }
    onLevel?.(0)
  }

  function fail(run, message, code) {
    if (active !== run) return
    cancel()
    onError?.(message, code)
  }

  function arm(run, ms, callback) {
    clearTimeout(run.timer)
    run.timer = setTimeout(() => { if (active === run) callback() }, ms)
    run.timer.unref?.()
  }

  function stop() {
    const run = active
    if (!run || run.stopping) return
    run.stopping = true
    stopKeepalive(run)
    onProcessing?.()
    arm(run, FINAL_MS, () => fail(run, '语音识别超时，请重试', 'VOICE_UPSTREAM_TIMEOUT'))
    try { recorder('stop', run.id) } catch { fail(run, MICROPHONE) }
  }

  function flush(run) {
    if (!run.ready || run.sentStop || active !== run) return
    // A continuous listener should not stream a roomful of silence. Keep a
    // 480 ms pre-roll, then release it with the onset, including quiet initials.
    if (run.live && !run.audible && !run.drained) {
      run.queue = run.queue.filter(frame => frame.pcm).slice(-12)
      run.pending = run.queue.reduce((sum, frame) => sum + frame.data.byteLength, 0)
      return
    }
    if (run.live && run.drained && run.meterSeen && !run.audible) return fail(run, SILENCE)
    try {
      for (const frame of run.queue) {
        if (frame.pcm !== run.live) continue
        run.ws.send(frame.data)
        run.uploaded = true
      }
      run.queue.length = 0
      run.pending = 0
      if (run.drained) {
        if (!run.uploaded) return fail(run, SILENCE)
        run.sentStop = true
        run.ws.send(JSON.stringify({ type: 'stop' }))
        arm(run, FINAL_MS, () => fail(run, '语音识别超时，请重试'))
      }
    } catch { fail(run, CONNECTION) }
  }

  function receive(run, data) {
    if (active !== run) return
    let msg
    try { msg = JSON.parse(data) } catch { return fail(run, CONNECTION) }
    if (msg?.type === 'error') {
      fail(run, MESSAGES.get(msg.code) ?? '语音识别失败，请重试', msg.code)
    } else if (msg?.type === 'ready' && !run.ready) {
      run.live = msg.format === LIVE && msg.model === 'gpt-live-transcribe'
      if ((run.live && !run.capable) || ((msg.format || msg.model === 'gpt-live-transcribe') && !run.live)) return fail(run, CONNECTION)
      run.ready = true
      run.maxSeconds = Number.isFinite(msg.maxSeconds) ? Math.max(1, Math.min(90, msg.maxSeconds)) : 90
      clearTimeout(run.timer)
      if (!run.stopping) {
        // Retain both codecs only during negotiation. Never send both.
        if (run.capable) recorder(run.live ? 'live' : 'encoded', run.id)
        onMode?.(run.live ? 'live' : 'encoded')
        if (run.live && run.continuous && !run.audible) {
          // Wait to start the per-utterance maxSeconds timer until speech begins;
          // use server-advertised standby keepalive so continuous listening does not drop at 20s.
          if (Number.isFinite(msg.keepaliveMs) && msg.keepaliveMs >= 1000) {
            stopKeepalive(run)
            run.keepaliveTimer = setInterval(() => {
              if (active !== run || !run.ready || run.audible || run.stopping) return stopKeepalive(run)
              if (run.ws?.readyState != null && run.ws.readyState !== 1) return stopKeepalive(run)
              try { run.ws?.send(JSON.stringify({ type: 'keepalive' })) } catch { stopKeepalive(run) }
            }, Math.floor(msg.keepaliveMs))
            run.keepaliveTimer.unref?.()
          }
        } else {
          armDuration(run)
        }
      }
      flush(run)
    } else if (msg?.type === 'transcript' && run.ready) {
      if (run.live) {
        run.preview = text(msg.text)
        if (run.preview) onPartial?.(run.preview)
        return
      }
      // Deepgram streams segments; OpenAI currently transcribes a complete recording on stop.
      const segment = text(msg.text)
      if (msg.isFinal) run.prefix = text(msg.finalText) || segment
      const partial = msg.isFinal ? run.prefix : [run.prefix, segment].filter(Boolean).join(' ')
      if (partial) onPartial?.(partial)
    } else if (run.live && run.sentStop && msg?.type === 'pilot_final') {
      const final = text(msg.text)
      if (!final) return fail(run, SILENCE)
      cancel()
      onFinal?.(final)
    } else if (!run.live && run.sentStop && (msg?.type === 'polish_start' || msg?.type === 'polish')) {
      // The completed ASR text precedes optional prose polishing. A rewritten sentence isn't
      // the user's command. Older servers may send only the terminal polish envelope.
      const final = text(msg.rawText) || (msg.type === 'polish' ? text(msg.text) : '')
      if (!final) return fail(run, SILENCE)
      cancel()
      onFinal?.(final)
    }
  }

  function connect(run) {
    if (!run.auth || !run.mimeType || run.ws || active !== run) return
    const { origin, accessToken } = run.auth
    run.auth = null
    const url = new URL('/ws/voice-transcribe', origin)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    let ws
    try {
      ws = new WebSocketImpl(url.href, ['bearer', accessToken])
    } catch { return fail(run, CONNECTION) }
    run.ws = ws
    ws.onopen = () => {
      if (active !== run) return
      try {
        ws.send(JSON.stringify({
          type: 'start',
          mimeType: run.mimeType,
          context: [],
          keyterms: [],
          ...(run.capable ? { pilotLive: LIVE } : {}),
          ...(run.continuous ? { continuous: true } : {}),
        }))
      } catch { fail(run, CONNECTION) }
    }
    ws.onmessage = event => receive(run, event.data)
    ws.onclose = ws.onerror = () => fail(run, CONNECTION)
  }

  async function start({ continuous = false } = {}) {
    if (disposed) return
    cancel()
    const run = { id: ++sequence, queue: [], pending: 0, prefix: '', speechFrames: 0, continuous: !!continuous }
    active = run
    arm(run, CONNECT_MS, () => fail(run, run.mimeType ? '语音服务连接超时，请重试' : MICROPHONE))
    try { recorder('start', run.id) } catch { return fail(run, MICROPHONE) }
    let credentials
    try { credentials = await getAuth() } catch { return fail(run, LOGIN) }
    if (active !== run) return
    const origin = validateProfileOrigin(credentials?.origin)
    const accessToken = text(credentials?.accessToken)
    if (!origin || !accessToken) return fail(run, LOGIN)
    run.auth = { origin, accessToken }
    connect(run)
  }

  function meter(run, value) {
    if (run.stopping || !Number.isFinite(value)) return
    const level = Math.max(0, Math.min(1, value))
    onLevel?.(level)
    run.meterSeen = true
    if (!run.audible && level >= 0.04) {
      run.audible = true
      stopKeepalive(run)
      if (run.live && run.continuous && run.ready && !run.stopping) armDuration(run)
      flush(run)
    }
    // Require sustained sound, not the initial tap. Silence before speech never submits a turn.
    if (level >= (run.spoken ? 0.06 : 0.12)) {
      run.speechFrames++
      run.lastSpeech = now()
      if (run.speechFrames >= 3) run.spoken = true
    } else if (!run.spoken) {
      run.speechFrames = 0
    } else if (now() - run.lastSpeech >= pauseMs(run)) stop()
  }

  function audio(event) {
    const run = active
    if (!run || event?.runId !== run.id || run.drained) return
    if (event.type === 'error') return fail(run, MICROPHONE)
    if (event.type === 'start' && !run.mimeType) {
      if (!['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'].includes(event.mimeType)) {
        return fail(run, MICROPHONE)
      }
      run.capable = event.pilotLive === LIVE
      run.capturedAt = now()
      run.mimeType = event.mimeType
      connect(run)
    } else if (event.type === 'stopped') {
      if (!run.stopping) return fail(run, MICROPHONE)
      if (!run.hasAudio) return fail(run, SILENCE)
      run.drained = true
      flush(run)
    } else if (run.mimeType && event.type === 'level') {
      meter(run, event.level)
    } else if (run.mimeType && (event.type === 'chunk' || event.type === 'pcm')) {
      const pcm = event.type === 'pcm'
      if ((pcm && !run.capable) || (run.ready && pcm !== run.live)) return
      const data = event.data
      if (!(data instanceof ArrayBuffer) || !data.byteLength) return
      if (pcm && data.byteLength % 2) return fail(run, MICROPHONE)
      if (run.pending + data.byteLength + (run.ws?.bufferedAmount ?? 0) > MAX_PENDING_BYTES || run.queue.length >= 512) {
        return fail(run, '语音上传过慢，请检查网络后重试')
      }
      run.hasAudio = true
      run.pending += data.byteLength
      run.queue.push({ data, pcm })
      flush(run)
    }
  }

  return { start, stop, cancel, audio, dispose() { disposed = true; cancel() } }
}
