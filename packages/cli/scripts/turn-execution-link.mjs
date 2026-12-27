// A second, strictly execution-only compatibility domain. This cannot declare
// the boot host current. The original full ABI and cold retirement stay intact.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'

// Only disjoint surfaces can differ. In particular authority, ingress, sockets,
// adapters, storage, session manager, configuration and all unclassified files
// remain byte-pinned, whether or not the linker can see a dynamic edge to them.
const isolated = /^(?:packages\/gateway\/dist\/(?:routes\/(?:officePreviewRoute|projectAssets|workspaceApi|skillEvalHandlers|chatProjects|appConfig|clientSessions(?:Archive|Crud|Search)?)|autoDream[A-Za-z]*|containerPreview(?:Limits)?|(?:skill|channel)Handlers)|packages\/cli\/dist\/commands\/(?:doctor|onboard|pairing|agents))\.js$/

function runtimePackage(bytes) {
  // CI command registration is not a runtime dependency. Preserve all other
  // fields, including lifecycle scripts and the gateway launch command.
  const pkg = JSON.parse(bytes)
  for (const key of Object.keys(pkg.scripts ?? {})) {
    if (/^(?:test|lint|check)(?:$|:)/.test(key)) delete pkg.scripts[key]
  }
  return createHash('sha256').update(JSON.stringify(pkg)).digest()
}

// Independent of the whole-turn link, but never an unversioned override.
// The *consumer* defines the port: hash its emitted code, not a candidate's
// declaration of compatibility. No dependency or boot reference may travel
// with the attempt. This is a build constraint on trusted release code, not
// an interpreter for user input.
function attemptHeader(root, inputs) {
  const dist = join(root, 'packages/gateway/dist/engine')
  const source = join(dist, 'codexTurnProgram.js')
  const entry = Object.entries(inputs).find(([path]) => resolve(root, path) === source)?.[1]
  if (!entry || entry.imports.length || entry.bytes > 16 * 1024) return ''
  const bytes = readFileSync(source)
  if (bytes.length !== entry.bytes || /\b(?:import|require|process|globalThis|global|eval|Function|fetch|module|Buffer|__dirname|__filename)\b/.test(bytes.toString())) return ''
  const port = createHash('sha256').update('oc-codex-attempt-v1\0')
  for (const name of ['codexTurnExecution.js', 'turnStreamOwner.js']) {
    const path = join(dist, name)
    if (!Object.keys(inputs).some(input => resolve(root, input) === path)) return ''
    port.update(name).update('\0').update(createHash('sha256').update(readFileSync(path)).digest())
  }
  const digest = createHash('sha256').update(bytes).digest('hex')
  return '// oc-codex-attempt-v1 ' + port.digest('hex') + ' ' + digest + ' ' + bytes.toString('base64') + '\n'
}

export async function executionLink({ root, esbuild, allowed, residentHash }) {
  const dist = join(root, 'packages/gateway/dist')
  // Trace the actual emitted JS, not TS paths pointing back into a donor.
  // Include dynamic string-literal imports, side effects and all input files,
  // not just what survived tree shaking. No code from this probe is shipped.
  const { metafile } = await esbuild.build({
    absWorkingDir: root, tsconfigRaw: {}, platform: 'node', target: 'node20',
    format: 'esm', bundle: true, packages: 'external', write: false,
    treeShaking: false, metafile: true, outdir: join(root, '.turn-link-analysis'),
    entryPoints: [...allowed, join(dist, 'sessionManager.js'), join(dist, 'turnDispatch.js')],
  })
  const inputs = new Set(Object.keys(metafile.inputs).map(path => resolve(root, path)))
  const link = createHash('sha256').update('oc-turn-execution-v1\0').update(residentHash)
  for (const path of allowed) inputs.delete(path)
  return {
    add(path, bytes, digest) {
      const name = relative(root, path).split(sep).join('/')
      const reachable = inputs.delete(path)
      if (!reachable && isolated.test(name)) return
      link.update(name).update('\0').update(name === 'package.json' ? runtimePackage(bytes) : digest)
    },
    header(abi) {
      // Missing/unaccounted input: do not offer a bridge. Exact ABI loading
      // remains possible, as on a legacy or rolled-back artifact.
      if (inputs.size) return ''
      return '// oc-turn-execution-v1 ' + abi + ' ' + link.digest('hex') + '\n' + attemptHeader(root, metafile.inputs)
    },
  }
}
