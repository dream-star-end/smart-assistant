import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')

// Package one self-contained scheduler, not a foreign adapter graph. Both
// sides independently bind the actual emitted resident port. The release
// cannot specify a compatible source ID, dependency URL or host namespace.
export async function driverReceipt(root, esbuild, { inputs, outputs }) {
  const session = join(root, 'packages/gateway/dist/session')
  const entry = join(session, 'turnUnits/engineDriver.js')
  const port = join(session, 'turnDriverPort.js')
  const paths = new Set(Object.keys(inputs).map(p => resolve(root, p)))
  // The unit is bundled, whereas its consumer must be a resident ESM edge.
  const resident = Object.values(outputs).some(out => out.imports.some(edge => edge.external &&
    edge.path === 'file:///opt/openclaude/packages/gateway/dist/session/turnDriverPort.js'))
  if (!paths.has(entry) && !resident) return ''
  if (!paths.has(entry) || !resident) throw new Error('Incomplete engine driver port')
  const bytes = readFileSync(entry)
  if (bytes.length > 16384 ||
      /\b(?:import|require|process|globalThis|global|eval|Function|fetch|module|Buffer|__dirname|__filename)\b/.test(bytes.toString())) {
    throw new Error('Engine driver must be dependency-free')
  }
  const build = await esbuild.build({
    stdin: { contents: bytes.toString(), sourcefile: 'engineDriver.js' },
    platform: 'node', target: 'node20', format: 'iife', globalName: '__turnDriver',
    bundle: false, write: false, metafile: true, legalComments: 'none',
  })
  const code = Buffer.from(`"use strict";\n${build.outputFiles[0].text}\nreturn __turnDriver.engineDriver\n`)
  if (code.length > 16384 || Object.values(build.metafile.outputs).some(out => out.imports.length)) {
    throw new Error('Invalid engine driver build')
  }
  return `// oc-engine-driver-v1 ${hash(readFileSync(port))} ${hash(code)} ${code.toString('base64')}`
}
