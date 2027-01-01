import { createConnection } from 'node:net'

// One connection per submit; the socket itself is the old worker's lease.
// It may carry pure calculations only. Never retry or re-dispatch a model
// request after disconnect. A failed socket stays local for the whole call.
export function connectPlanner(
  target: { nonce: string; digest: string }, stats: { open: number }, directory: string,
) {
  if (!/^[a-f0-9]{24}$/.test(target.nonce) || !/^[a-f0-9]{64}$/.test(target.digest)) return
  const socket = createConnection({ path: directory + '/' + target.nonce + '/turn.sock' })
  socket.unref()
  stats.open++
  let ready = false, ended = false, buffer = ''
  let pending: { input: number[]; resolve: (result?: number[]) => void } | undefined
  let deadline: ReturnType<typeof setTimeout> | undefined
  const ping = setInterval(() => {
    if (ready && !pending && !socket.write('ping\n')) close()
  }, 30_000).unref()
  function close() {
    if (ended) return
    ended = true
    stats.open--
    clearInterval(ping)
    clearTimeout(deadline)
    socket.destroy()
    pending?.resolve()
    pending = undefined
  }
  function send() {
    if (!pending || ended || !ready) return
    if (!socket.write(JSON.stringify(pending.input) + '\n')) close()
  }
  function line(value: string) {
    if (!ready) {
      if (value !== 'hello ' + target.nonce + ' ' + target.digest) return close()
      ready = true
      if (!pending) clearTimeout(deadline)
      return send()
    }
    if (value === 'pong') return
    if (!pending) return close()
    let output: unknown
    try { output = JSON.parse(value) } catch { return close() }
    if (!Array.isArray(output) || output.length > 3 ||
      !output.every(n => Number.isSafeInteger(n) && n >= 0)) return close()
    clearTimeout(deadline)
    const request = pending
    pending = undefined
    request.resolve(output)
  }
  socket.once('error', close).once('close', close).once('end', close)
  socket.setEncoding('utf8')
  socket.on('data', chunk => {
    buffer += chunk
    if (buffer.length > 1024) return close()
    while (!ended && buffer.includes('\n')) {
      const index = buffer.indexOf('\n')
      line(buffer.slice(0, index))
      buffer = buffer.slice(index + 1)
    }
  })
  deadline = setTimeout(close, 1000).unref()
  return {
    close,
    request(input: number[]) {
      if (ended || pending) return undefined
      return new Promise<number[] | undefined>(resolve => {
        pending = { input, resolve }
        clearTimeout(deadline)
        deadline = setTimeout(close, 60).unref()
        send()
      })
    },
  }
}
