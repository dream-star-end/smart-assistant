// Runs on the audio render thread. The AudioContext handles device resampling.
// No mic monitor/output: just transfer 40 ms mono frames and a final short tail.
class PilotPCM extends AudioWorkletProcessor {
  constructor() {
    super()
    this.frame = new Int16Array(960)
    this.used = 0
    this.port.onmessage = ({ data }) => {
      if (data !== 'flush' || this.done) return
      this.done = true
      if (this.used) this.emit()
      this.port.postMessage('drained')
    }
  }
  emit() {
    const pcm = this.frame.buffer.slice(0, this.used * 2)
    this.port.postMessage(pcm, [pcm])
    this.used = 0
  }
  process(inputs) {
    if (this.done) return false
    const mono = inputs[0]?.[0]
    if (mono) for (const value of mono) {
      this.frame[this.used++] = Math.max(-32768, Math.min(32767, Math.round(value * 32768)))
      if (this.used === this.frame.length) this.emit()
    }
    return true
  }
}
registerProcessor('pilot-pcm', PilotPCM)
