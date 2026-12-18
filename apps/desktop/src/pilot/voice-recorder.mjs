// Local bar renderer only. Transport and account credentials live in the main process.
const formats = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4']

export function bindPilotRecorder(pilot, environment = globalThis) {
  let active = null

  function release(run) {
    clearInterval(run.meter)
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

  function meter(run) {
    try {
      const context = run.context = new environment.AudioContext()
      const analyser = context.createAnalyser()
      analyser.fftSize = 1024
      const samples = new Float32Array(analyser.fftSize)
      context.createMediaStreamSource(run.stream).connect(analyser)
      if (context.state === 'suspended') void context.resume().catch(() => {})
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
      const stream = await environment.navigator.mediaDevices.getUserMedia({ audio: true })
      run.stream = stream
      if (active !== run) return release(run)
      const rec = run.rec = new Recorder(stream, { mimeType })
      rec.onerror = () => fail(run)
      rec.ondataavailable = event => {
        if (active !== run || !event.data?.size) return
        // Blob conversion may complete out of order; preserve the media container byte stream.
        run.chain = run.chain.then(async () => {
          if (active !== run) return
          const data = await event.data.arrayBuffer()
          if (active === run) pilot.audio({ type: 'chunk', data, runId: id })
        }).catch(() => fail(run))
      }
      rec.onstop = () => {
        if (active !== run) return
        release(run)
        void run.chain.then(() => {
          if (active !== run) return
          active = null
          pilot.audio({ type: 'stopped', runId: id })
        })
      }
      rec.start(150)
      pilot.audio({ type: 'start', mimeType, runId: id })
      meter(run)
    } catch { fail(run) }
  }

  const unsubscribe = pilot.onRecorder((command, runId) => {
    if (command === 'start') return void begin(runId)
    const run = active
    if (!run || runId !== run.id) return
    if (command === 'cancel') return cancel()
    if (command !== 'stop' || run.stopping) return
    run.stopping = true
    if (!run.rec) {
      // getUserMedia permission may still be pending. Drop its future stream.
      cancel()
      pilot.audio({ type: 'stopped', runId })
      return
    }
    try {
      run.rec.stop() // Emits the final dataavailable before onstop.
      release(run)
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
