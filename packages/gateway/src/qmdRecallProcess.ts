import { fork } from 'node:child_process'
import { readCgroupMemoryUsage, DEFAULT_SWARM_MEMORY_SOFT_RATIO } from './cgroupMemoryGuard.js'
import type { WarmFeatureExtractionPipeline } from './qmdEmbedLocal.js'

// Only used when personal recall is the first caller of the shared embedder.
// There is no parallel second ONNX instance. On failure, leave the explicit
// search service free to start its normal in-process pipeline.
export async function openRecallProcess(modelDir: string): Promise<WarmFeatureExtractionPipeline> {
  const memory = await readCgroupMemoryUsage()
  if (!memory || memory.ratio >= DEFAULT_SWARM_MEMORY_SOFT_RATIO ||
      memory.maxBytes - memory.currentBytes < 512 * 1024 * 1024) throw Error('insufficient local headroom')
  const child = fork(new URL('./qmdRecallWorker.mjs', import.meta.url), [modelDir], {
    execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: { OMP_NUM_THREADS: '1', TOKENIZERS_PARALLELISM: 'false' },
  })
  const stop = () => { if (!child.killed) child.kill() }
  child.on('error', stop)
  function next(texts?: string[]) {
    return new Promise<unknown>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(deadline)
        child.off('message', receive)
        child.off('exit', failed)
        child.off('error', failed)
      }
      const failed = () => {
        cleanup()
        stop()
        reject(Error('local semantic worker stopped'))
      }
      const receive = (value: unknown) => {
        cleanup()
        resolve(value)
      }
      const deadline = setTimeout(failed, 30_000)
      child.once('message', receive)
      child.once('exit', failed)
      child.once('error', failed)
      if (texts) {
        if (!child.connected) return failed()
        child.send(texts, err => { if (err) failed() })
      }
    })
  }
  if (await next() !== 'ready') {
    stop()
    throw Error('local model unavailable')
  }
  child.unref()
  child.channel?.unref()
  const run: WarmFeatureExtractionPipeline = async texts => {
    child.channel?.ref()
    try {
      const rows = await next(texts)
      if (!Array.isArray(rows) || rows.length !== texts.length) throw Error('invalid local embeddings')
      return { tolist: () => rows }
    } finally {
      child.channel?.unref()
    }
  }
  run.dispose = stop
  return run
}
