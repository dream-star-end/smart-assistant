// Native model startup and tokenization must not pause the gateway event loop.
// No networking or provider credentials. Only the validated local E5 directory
// and a single serialized batch at a time are supplied by the parent.
import { env, pipeline } from '@huggingface/transformers'

env.allowLocalModels = true
env.allowRemoteModels = false
env.useBrowserCache = false
const model = await pipeline('feature-extraction', process.argv[2], {
  dtype: 'q8', local_files_only: true,
  session_options: { intraOpNumThreads: 1, interOpNumThreads: 1 },
})
process.on('disconnect', () => process.exit(0))
process.on('message', async texts => {
  try {
    const result = await model(texts, { pooling: 'mean', normalize: true, truncation: true })
    process.send(result.tolist())
  } catch {
    process.send(null)
  }
})
if (process.connected) process.send('ready')
else process.exit(0)
