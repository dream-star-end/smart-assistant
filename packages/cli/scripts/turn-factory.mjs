import { createHash } from 'node:crypto'

function hostEdges(build, kinds) {
  const outputs = Object.values(build.metafile.outputs)
  if (outputs.length !== 1 || build.outputFiles.length !== 1) throw new Error('Split turn artifact')
  const paths = new Set()
  for (const { path, kind, external } of outputs[0].imports) {
    if (!external || !kinds.includes(kind) ||
        !(path.startsWith('node:') || path.startsWith('file:///opt/openclaude/packages/'))) {
      throw new Error('Unlinked turn dependency: ' + path)
    }
    paths.add(path)
  }
  return [...paths].sort()
}

// Keep the native module intact for preflight and legacy loaders. Only the
// resident ESM graph supplies namespaces; no candidate-provided file is opened
// by the factory. A new dependency not in the boot table fails at activation,
// even if the first use would otherwise be halfway through a running turn.
export async function turnFactory(esbuild, build, header, driver = '') {
  const esm = build.outputFiles[0].text
  const paths = hostEdges(build, ['import-statement', 'dynamic-import'])
  // esbuild can emit a require.resolve shim without listing an import edge.
  if (/\b__require\d*\b/.test(esm)) throw new Error('Unlinked turn require')
  const cjs = await esbuild.build({
    stdin: { contents: esm, sourcefile: 'turn-factory.js' },
    write: false, bundle: false, platform: 'node', target: 'node20',
    format: 'cjs', metafile: true, legalComments: 'none',
    supported: { 'dynamic-import': false }, logOverride: { 'empty-import-meta': 'error' },
  })
  const keys = JSON.stringify(paths)
  if (JSON.stringify(hostEdges(cjs, ['require-call'])) !== keys) throw new Error('Turn binding drift')

  // Mark native namespaces as ESM for esbuild's CommonJS interop. Forward
  // reads instead of spreading: live bindings and constructor identity matter.
  const factory = Buffer.from([
    '"use strict";',
    'const links = Object.create(null);',
    'for (const path of ' + keys + ') {',
    '  const ns = require(path);',
    '  if (!ns) throw new Error("Unbound turn dependency: " + path);',
    '  const view = links[path] = Object.create(null);',
    '  Object.defineProperty(view, "__esModule", {value: true});',
    '  for (const name of Object.keys(ns)) if (name !== "__esModule")',
    '    Object.defineProperty(view, name, {enumerable: true, get: () => ns[name]});',
    '}',
    '(function(require) {',
    cjs.outputFiles[0].text,
    '})(path => links[path]);',
    '',
  ].join('\n'))

  let prefix = '__ocBoot'
  while (esm.includes(prefix)) prefix += '_'
  const imports = paths.map((path, i) => 'import * as ' + prefix + i + ' from ' + JSON.stringify(path) + ';')
  const table = paths.map((path, i) => JSON.stringify(path) + ': ' + prefix + i)
  const digest = createHash('sha256').update(factory).digest('hex')
  const bytes = Buffer.from([
    header + esm,
    ...imports,
    'const ' + prefix + 'Table = Object.freeze({' + table.join(',') + '});',
    'export { ' + prefix + 'Table as turnHostBindings };',
    ...(driver ? [driver] : []),
    '// oc-factory-v1 ' + digest + ' ' + factory.toString('base64'),
    '',
  ].join('\n'))
  if (bytes.length > 2 * 1024 * 1024) throw new Error('Turn artifact exceeds 2 MiB')
  return bytes
}
