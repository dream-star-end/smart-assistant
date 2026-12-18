// Local bar renderer only. Transport and account credentials live in the main process.
const formats = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4']

export function bindPilotRecorder(pilot, environment = globalThis) {
  let active = null

  function dropPCM(run) {
    if (!run.pcm) return
    run.pcm.port.close()
    run.pcm.disconnect()
    run.pcm = null
  }

  function release(run) {
    clearInterval(run.meter)
    dropPCM(run)
    if (run.context) {
      void run.context.close().catch(() => {})
      run.context = null
    }
    for (const track of run.stream?.getTracks() ?? []) track.stop()
    run.stream = null
  }

  function cancel() {
    const run = active
    if (!run) return
    active = null
    if (run.rec?.state === 'recording') {
      try { run.rec.stop() } catch { /* Track teardown also stops the recorder. */ }
    }
    release(run)
  }

  function fail(run) {
    if (active !== run) return
    cancel()
    pilot.audio({ type: 'error', runId: run.id })
  }

  function finish(run) {
    if (active !== run || !run.stopping || run.pcm || !run.webmDone) return
    release(run)
    active = null
    pilot.audio({ type: 'stopped', runId: run.id })
  }

  async function prepare(run) {
    try {
      const context = run.context = new environment.AudioContext({ sampleRate: 24000 })
      if (context.sampleRate !== 24000 || !context.audioWorklet) return
      await context.audioWorklet.addModule(new URL('./voice-pcm.mjs', import.meta.url))
      if (active !== run) return
      const node = run.pcm = new environment.AudioWorkletNode(context, 'pilot-pcm', {
        numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1, channelCountMode: 'explicit',
      })
      node.onprocessorerror = () => { if (run.pcm === node) fail(run) }
      node.port.onmessage = ({ data }) => {
        if (active !== run || run.pcm !== node) return
        if (data === 'drained') { dropPCM(run); finish(run); return }
        pilot.audio({ type: 'pcm', data, runId: run.id })
      }
    } catch { dropPCM(run) } // Older Web Audio: keep the original encoded stream.
  }

  function meter(run) {
    try {
      const context = run.context ??= new environment.AudioContext()
      const source = context.createMediaStreamSource(run.stream)
      if (run.pcm) source.connect(run.pcm)
      const analyser = context.createAnalyser()
      analyser.fftSize = 1024
      const samples = new Float32Array(analyser.fftSize)
      source.connect(analyser)
      if (context.state === 'suspended') void context.resume().catch(() => fail(run))
      run.meter = setInterval(() => {
        if (active !== run || run.stopping) return
        analyser.getFloatTimeDomainData(samples)
        let sum = 0
        for (const x of samples) sum += x * x
        const level = Math.min(1, Math.sqrt(sum / samples.length) * 8)
        pilot.audio({ type: 'level', level, runId: run.id })
      }, 50)
    } catch {
      // Recording is still useful on devices without Web Audio; end with the mic button.
      dropPCM(run)
    }
  }

  async function begin(id) {
    cancel()
    const run = { id, chain: Promise.resolve() }
    active = run
    try {
      const Recorder = environment.MediaRecorder
      const mimeType = formats.find(type => Recorder.isTypeSupported(type))
      if (!mimeType) return fail(run)
      const prepared = prepare(run)
      run.stream = await environment.navigator.mediaDevices.getUserMedia({ audio: true })
      if (active !== run) return release(run)
      await prepared
      if (active !== run) return
      const rec = run.rec = new Recorder(run.stream, { mimeType })
      rec.onerror = () => { if (!run.live) fail(run) }
      rec.ondataavailable = event => {
        if (active !== run || run.live || !event.data?.size) return
        // Blob conversion may complete out of order; preserve the media container byte stream.
        run.chain = run.chain.then(async () => {
          if (active !== run || run.live) return
          const data = await event.data.arrayBuffer()
          if (active === run && !run.live) pilot.audio({ type: 'chunk', data, runId: id })
        }).catch(() => { if (!run.live) fail(run) })
      }
      rec.onstop = () => {
        if (active !== run || run.live) return
        if (!run.stopping) return fail(run)
        void run.chain.then(() => { run.webmDone = true; finish(run) })
      }
      run.stream.getAudioTracks?.()[0]?.addEventListener('ended', () => {
        if (!run.stopping) fail(run)
      })
      rec.start(150)
      meter(run)
      pilot.audio({ type: 'start', mimeType, runId: id, ...(run.pcm ? { pilotLive: 'pcm16-24k-v1' } : {}) })
    } catch { fail(run) }
  }

  const unsubscribe = pilot.onRecorder((command, runId) => {
    if (command === 'start') return void begin(runId)
    const run = active
    if (!run || runId !== run.id) return
    if (command === 'cancel') return cancel()
    if (run.stopping) return
    if (command === 'encoded') return dropPCM(run)
    if (command === 'live' && run.pcm) {
      run.live = run.webmDone = true
      if (run.rec.state === 'recording') run.rec.stop()
      return
    }
    if (command !== 'stop') return
    run.stopping = true
    if (!run.rec) {
      // getUserMedia permission may still be pending. Drop its future stream.
      cancel()
      pilot.audio({ type: 'stopped', runId })
      return
    }
    try {
      if (run.pcm) run.pcm.port.postMessage('flush')
      if (!run.live) run.rec.stop()
      if (!run.pcm) release(run)
    } catch { fail(run) }
  })

  return () => {
    cancel()
    if (typeof unsubscribe === 'function') unsubscribe()
  }
}

if (typeof window !== 'undefined' && window.pilot?.onRecorder) {
  window.addEventListener('pagehide', bindPilotRecorder(window.pilot), { once: true })
}
