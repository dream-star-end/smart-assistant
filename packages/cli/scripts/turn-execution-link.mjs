// A second, strictly execution-only compatibility domain. This cannot declare
// the boot host current. The original full ABI and cold retirement stay intact.
import { createHash } from 'node:crypto'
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
      return '// oc-turn-execution-v1 ' + abi + ' ' + link.digest('hex') + '\n'
    },
  }
}
