import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { build } from 'esbuild'
const stripUnusedZodLocales = {
  name: 'strip-unused-zod-locales',
  setup(b) {
    b.onLoad({ filter: /zod[\\/]v4[\\/]locales[\\/][^\\/]+\.js$/ }, (args) => {
      if (/[\\/](en|index)\.js$/.test(args.path)) return null
      return {
        contents: 'export default function(){return{localeError:()=>"invalid input"}};',
        loader: 'js',
      }
    })
  },
}

export async function buildBootstrapValidator() {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('./v5-bootstrap-env-validator.ts', import.meta.url))],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    minify: true,
    treeShaking: true,
    legalComments: 'none',
    plugins: [stripUnusedZodLocales],
    write: false,
    logLevel: 'silent',
  })
  const bytes = result.outputFiles[0].contents
  return {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    compressed: gzipSync(bytes, { level: 9 }).toString('base64'),
    size: bytes.length,
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const artifact = await buildBootstrapValidator()
  process.stdout.write(`${artifact.sha256} ${artifact.compressed}\n`)
}
