#!/usr/bin/env node
/**
 * Build pre-compiled ESM host bundles for V5 selfhost processes so systemd units
 * launch directly with `/usr/bin/node dist/*.mjs` instead of cold-transpiling via tsx.
 *
 * Outputs inside <stageDir> (defaults to process.cwd()):
 *   - dist/master.mjs        (from packages/cli/src/index.ts; preserves isEntrypoint)
 *   - dist/egress.mjs        (from packages/commercial/src/egress/main.ts via startEgress())
 *   - dist/remote-relay.mjs  (from packages/commercial/src/remoteRelay/main.ts via startRemoteRelayDaemon())
 *   - .egress-hash           (single-line 64-char hex sha256)
 *   - .remote-relay-hash     (single-line 64-char hex sha256)
 *
 * Usage:
 *   node scripts/build-v5-selfhost-bundles.mjs [stageDir]
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { builtinModules, createRequire, SourceMap } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const NODE_BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map((m) => (m.startsWith('node:') ? m : `node:${m}`)),
])

const execFileAsync = promisify(execFile)

// Both lexers use the same ASCII class. Classify it once rather than running
// a regexp for every code unit in each multi-megabyte daemon.
const IDENT_CODES = Uint8Array.from({ length: 128 }, (_, code) =>
  Number(/[A-Za-z0-9_$]/.test(String.fromCharCode(code))),
)

function isIdentChar(ch) {
  return ch !== undefined && IDENT_CODES[ch.charCodeAt(0)] === 1
}

function isWhitespace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v'
}

/**
 * Determine whether a `/` token at the current lexer position begins a regex literal
 * (as opposed to a division operator), based on the previous significant token.
 */
function canPrecedeRegex(prevToken) {
  if (!prevToken) return true
  if (
    prevToken === 'return' ||
    prevToken === 'throw' ||
    prevToken === 'case' ||
    prevToken === 'delete' ||
    prevToken === 'void' ||
    prevToken === 'typeof' ||
    prevToken === 'instanceof' ||
    prevToken === 'in' ||
    prevToken === 'of' ||
    prevToken === 'new' ||
    prevToken === 'yield' ||
    prevToken === 'await' ||
    prevToken === 'else' ||
    prevToken === 'do'
  ) {
    return true
  }
  if (
    prevToken === ')' ||
    prevToken === ']' ||
    prevToken === '}' ||
    prevToken === '++' ||
    prevToken === '--'
  ) {
    return false
  }
  // Any other identifier / number / string / template tail cannot precede a regex literal.
  if (isIdentChar(prevToken[0]) || (prevToken[0] >= '0' && prevToken[0] <= '9')) {
    return false
  }
  return true
}

/**
 * Lexically rewrite `import.meta.url` expressions outside comments, string literals,
 * template literal static text, and regex literals to:
 *   `new URL("../<posixRelPath>", import.meta.url).href`
 *
 * This preserves relative asset resolution (migrations, flavor-rules.json, python scripts,
 * web-react/dist, etc.) when bundled into `<stage>/dist/*.mjs` (depth 1 from stage root).
 */
export function rewriteImportMetaUrl(source, posixRelPath) {
  if (!source.includes('import.meta')) {
    return source
  }
  const normalizedRel = posixRelPath.replace(/^\/+/, '')
  const replacement = `new URL(${JSON.stringify(`../${normalizedRel}`)}, import.meta.url).href`
  const len = source.length
  let out = ''
  let i = 0
  let prevToken = ''
  // Stack tracking `${ ... }` interpolation nesting inside template literals.
  // Each entry is the brace depth inside that template expression.
  const templateBraceStack = []

  const scanTemplateChunk = () => {
    while (i < len) {
      const ch = source[i]
      if (ch === '\\') {
        out += source.slice(i, i + 2)
        i += 2
        continue
      }
      if (ch === '`') {
        out += '`'
        i += 1
        prevToken = '`str`'
        return
      }
      if (ch === '$' && source[i + 1] === '{') {
        out += '${'
        i += 2
        templateBraceStack.push(0)
        prevToken = '{'
        return
      }
      out += ch
      i += 1
    }
  }

  while (i < len) {
    const ch = source[i]
    const next = source[i + 1]

    // Single-line comment
    if (ch === '/' && next === '/') {
      const start = i
      i += 2
      while (i < len && source[i] !== '\n') i += 1
      out += source.slice(start, i)
      continue
    }

    // Multi-line comment
    if (ch === '/' && next === '*') {
      const start = i
      i += 2
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i += 1
      if (i < len) i += 2
      out += source.slice(start, i)
      continue
    }

    // Single or double quoted string
    if (ch === "'" || ch === '"') {
      const quote = ch
      const start = i
      i += 1
      while (i < len) {
        if (source[i] === '\\') {
          i += 2
          continue
        }
        if (source[i] === quote) {
          i += 1
          break
        }
        i += 1
      }
      out += source.slice(start, i)
      prevToken = '"str"'
      continue
    }

    // Template literal start
    if (ch === '`') {
      out += '`'
      i += 1
      scanTemplateChunk()
      continue
    }

    // Track braces for template literal `${ ... }` expressions
    if (ch === '{') {
      if (templateBraceStack.length > 0) {
        templateBraceStack[templateBraceStack.length - 1] += 1
      }
      out += ch
      i += 1
      prevToken = '{'
      continue
    }
    if (ch === '}') {
      if (templateBraceStack.length > 0) {
        if (templateBraceStack[templateBraceStack.length - 1] === 0) {
          templateBraceStack.pop()
          out += '}'
          i += 1
          scanTemplateChunk()
          continue
        }
        templateBraceStack[templateBraceStack.length - 1] -= 1
      }
      out += ch
      i += 1
      prevToken = '}'
      continue
    }

    // Regex literal
    if (ch === '/' && canPrecedeRegex(prevToken)) {
      const start = i
      i += 1
      let inClass = false
      let closed = false
      while (i < len) {
        const rc = source[i]
        if (rc === '\\') {
          i += 2
          continue
        }
        if (rc === '\n' || rc === '\r') {
          break
        }
        if (rc === '[') {
          inClass = true
          i += 1
          continue
        }
        if (rc === ']') {
          inClass = false
          i += 1
          continue
        }
        if (rc === '/' && !inClass) {
          i += 1
          while (i < len && /[a-z]/i.test(source[i])) i += 1
          closed = true
          break
        }
        i += 1
      }
      if (closed) {
        out += source.slice(start, i)
        prevToken = '/re/'
        continue
      }
      // Fallback: treat as `/` operator
      out += '/'
      i = start + 1
      prevToken = '/'
      continue
    }

    // Identifier / keyword (check for `import.meta.url`)
    if (isIdentChar(ch) && !(ch >= '0' && ch <= '9')) {
      const idStart = i
      while (i < len && isIdentChar(source[i])) i += 1
      const ident = source.slice(idStart, i)
      if (ident === 'import' && prevToken !== '.') {
        let j = i
        while (j < len && isWhitespace(source[j])) j += 1
        if (source[j] === '.') {
          j += 1
          while (j < len && isWhitespace(source[j])) j += 1
          if (source.startsWith('meta', j) && !isIdentChar(source[j + 4])) {
            j += 4
            while (j < len && isWhitespace(source[j])) j += 1
            if (source[j] === '.') {
              j += 1
              while (j < len && isWhitespace(source[j])) j += 1
              if (source.startsWith('url', j) && !isIdentChar(source[j + 3])) {
                out += replacement
                i = j + 3
                prevToken = 'url'
                continue
              }
            }
          }
        }
      }
      out += ident
      prevToken = ident
      continue
    }

    // Whitespace
    if (isWhitespace(ch)) {
      out += ch
      i += 1
      continue
    }

    // Multi-char operators relevant to regex disambiguation
    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      out += ch + next
      i += 2
      prevToken = ch + next
      continue
    }

    // Number literal
    if (ch >= '0' && ch <= '9') {
      const numStart = i
      while (i < len && (isIdentChar(source[i]) || source[i] === '.')) i += 1
      const num = source.slice(numStart, i)
      out += num
      prevToken = num
      continue
    }

    out += ch
    i += 1
    prevToken = ch
  }

  return out
}

function stripOuterCommentsAndSpace(text) {
  let s = text.trim()
  while (s.length > 0) {
    if (s.startsWith('/*')) {
      const end = s.indexOf('*/', 2)
      if (end === -1) break
      s = s.slice(end + 2).trim()
      continue
    }
    if (s.startsWith('//')) {
      const nl = s.indexOf('\n', 2)
      s = nl === -1 ? '' : s.slice(nl + 1).trim()
      continue
    }
    if (s.endsWith('*/')) {
      const start = s.lastIndexOf('/*')
      if (start === -1) break
      s = s.slice(0, start).trim()
      continue
    }
    break
  }
  return s
}

function parseStaticStringLiteral(expr) {
  const s = stripOuterCommentsAndSpace(expr)
  if (s.length < 2) return null
  const q = s[0]
  if (q !== "'" && q !== '"' && q !== '`') return null
  let out = ''
  for (let i = 1; i < s.length; i += 1) {
    const ch = s[i]
    if (ch === '\\') {
      if (i + 1 >= s.length) return null
      out += s[i + 1]
      i += 1
      continue
    }
    if (q === '`' && ch === '$' && s[i + 1] === '{') {
      return null
    }
    if (ch === q) {
      return i === s.length - 1 ? out : null
    }
    out += ch
  }
  return null
}

/**
 * Scan bundled ESM JavaScript for dynamic `import(...)` calls that plain Node v20
 * cannot safely execute from a precompiled single-file bundle:
 *   - non-literal expressions (e.g. `import(VALIDATOR_MODULE_PATH)`), which esbuild leaves unbundled
 *   - static string literals targeting TypeScript extensions (`.ts`/`.tsx`/`.mts`/`.cts`)
 */
export function findUnsafeDynamicImports(source) {
  if (!source.includes('import')) {
    return []
  }
  const hits = []
  const len = source.length
  let i = 0
  let line = 1
  let prevToken = ''
  const templateBraceStack = []

  const advance = (count = 1) => {
    for (let k = 0; k < count && i < len; k += 1) {
      if (source[i] === '\n') line += 1
      i += 1
    }
  }

  const scanTemplateChunk = () => {
    while (i < len) {
      const ch = source[i]
      if (ch === '\\') {
        advance(2)
        continue
      }
      if (ch === '`') {
        advance(1)
        prevToken = '`str`'
        return
      }
      if (ch === '$' && source[i + 1] === '{') {
        advance(2)
        templateBraceStack.push(0)
        prevToken = '{'
        return
      }
      advance(1)
    }
  }

  const skipSpaceAndCommentsAt = (pos) => {
    let j = pos
    while (j < len) {
      if (isWhitespace(source[j])) {
        j += 1
        continue
      }
      if (source[j] === '/' && source[j + 1] === '/') {
        j += 2
        while (j < len && source[j] !== '\n') j += 1
        continue
      }
      if (source[j] === '/' && source[j + 1] === '*') {
        j += 2
        while (j < len && !(source[j] === '*' && source[j + 1] === '/')) j += 1
        if (j < len) j += 2
        continue
      }
      break
    }
    return j
  }

  const scanImportCallArgs = (openParenPos) => {
    let j = openParenPos + 1
    let depth = 1
    let firstArgEnd = -1
    const innerTplStack = []
    while (j < len && depth > 0) {
      const ch = source[j]
      const next = source[j + 1]
      if (ch === '/' && next === '/') {
        j += 2
        while (j < len && source[j] !== '\n') j += 1
        continue
      }
      if (ch === '/' && next === '*') {
        j += 2
        while (j < len && !(source[j] === '*' && source[j + 1] === '/')) j += 1
        if (j < len) j += 2
        continue
      }
      if (ch === "'" || ch === '"') {
        const quote = ch
        j += 1
        while (j < len) {
          if (source[j] === '\\') {
            j += 2
            continue
          }
          if (source[j] === quote) {
            j += 1
            break
          }
          j += 1
        }
        continue
      }
      if (ch === '`') {
        j += 1
        while (j < len) {
          if (source[j] === '\\') {
            j += 2
            continue
          }
          if (source[j] === '`') {
            j += 1
            break
          }
          if (source[j] === '$' && source[j + 1] === '{') {
            j += 2
            innerTplStack.push(0)
            break
          }
          j += 1
        }
        continue
      }
      if (innerTplStack.length > 0) {
        if (ch === '{') {
          innerTplStack[innerTplStack.length - 1] += 1
          j += 1
          continue
        }
        if (ch === '}') {
          if (innerTplStack[innerTplStack.length - 1] === 0) {
            innerTplStack.pop()
            j += 1
            while (j < len) {
              if (source[j] === '\\') {
                j += 2
                continue
              }
              if (source[j] === '`') {
                j += 1
                break
              }
              if (source[j] === '$' && source[j + 1] === '{') {
                j += 2
                innerTplStack.push(0)
                break
              }
              j += 1
            }
            continue
          }
          innerTplStack[innerTplStack.length - 1] -= 1
          j += 1
          continue
        }
      }
      if (ch === '(' || ch === '[' || ch === '{') {
        depth += 1
        j += 1
        continue
      }
      if (ch === ')' || ch === ']' || ch === '}') {
        depth -= 1
        if (depth === 0) {
          if (firstArgEnd === -1) firstArgEnd = j
          return { firstArg: source.slice(openParenPos + 1, firstArgEnd), closeParenPos: j }
        }
        j += 1
        continue
      }
      if (ch === ',' && depth === 1 && firstArgEnd === -1) {
        firstArgEnd = j
      }
      j += 1
    }
    return null
  }

  while (i < len) {
    const ch = source[i]
    const next = source[i + 1]

    if (ch === '/' && next === '/') {
      advance(2)
      while (i < len && source[i] !== '\n') advance(1)
      continue
    }
    if (ch === '/' && next === '*') {
      advance(2)
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) advance(1)
      if (i < len) advance(2)
      continue
    }
    if (ch === "'" || ch === '"') {
      const quote = ch
      advance(1)
      while (i < len) {
        if (source[i] === '\\') {
          advance(2)
          continue
        }
        if (source[i] === quote) {
          advance(1)
          break
        }
        advance(1)
      }
      prevToken = '"str"'
      continue
    }
    if (ch === '`') {
      advance(1)
      scanTemplateChunk()
      continue
    }
    if (ch === '{') {
      if (templateBraceStack.length > 0) {
        templateBraceStack[templateBraceStack.length - 1] += 1
      }
      advance(1)
      prevToken = '{'
      continue
    }
    if (ch === '}') {
      if (templateBraceStack.length > 0) {
        if (templateBraceStack[templateBraceStack.length - 1] === 0) {
          templateBraceStack.pop()
          advance(1)
          scanTemplateChunk()
          continue
        }
        templateBraceStack[templateBraceStack.length - 1] -= 1
      }
      advance(1)
      prevToken = '}'
      continue
    }
    if (ch === '/' && canPrecedeRegex(prevToken)) {
      const savedI = i
      const savedLine = line
      advance(1)
      let inClass = false
      let closed = false
      while (i < len) {
        const rc = source[i]
        if (rc === '\\') {
          advance(2)
          continue
        }
        if (rc === '\n' || rc === '\r') break
        if (rc === '[') {
          inClass = true
          advance(1)
          continue
        }
        if (rc === ']') {
          inClass = false
          advance(1)
          continue
        }
        if (rc === '/' && !inClass) {
          advance(1)
          while (i < len && /[a-z]/i.test(source[i])) advance(1)
          closed = true
          break
        }
        advance(1)
      }
      if (closed) {
        prevToken = '/re/'
        continue
      }
      i = savedI
      line = savedLine
      advance(1)
      prevToken = '/'
      continue
    }
    if (isIdentChar(ch) && !(ch >= '0' && ch <= '9')) {
      const idStart = i
      const idLine = line
      // Identifiers and numeric tokens cannot contain a newline.
      while (i < len && IDENT_CODES[source.charCodeAt(i)] === 1) i += 1
      const ident = source.slice(idStart, i)
      if (ident === 'import' && prevToken !== '.') {
        const afterIdent = skipSpaceAndCommentsAt(i)
        if (source[afterIdent] === '(') {
          const parsed = scanImportCallArgs(afterIdent)
          if (parsed) {
            const afterClose = skipSpaceAndCommentsAt(parsed.closeParenPos + 1)
            // Ignore method definitions like `import(x) { ... }`
            if (source[afterClose] !== '{') {
              const expr = stripOuterCommentsAndSpace(parsed.firstArg)
              const literal = parseStaticStringLiteral(expr)
              if (literal === null) {
                hits.push({
                  line: idLine,
                  expression: expr,
                  reason: 'non-literal-dynamic-import',
                })
              } else if (/\.[cm]?tsx?$/i.test(literal)) {
                hits.push({
                  line: idLine,
                  expression: expr,
                  reason: 'ts-extension-dynamic-import',
                })
              }
            }
          }
        }
      }
      prevToken = ident
      continue
    }
    if (isWhitespace(ch)) {
      advance(1)
      continue
    }
    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      advance(2)
      prevToken = ch + next
      continue
    }
    if (ch >= '0' && ch <= '9') {
      const numStart = i
      while (i < len && (IDENT_CODES[source.charCodeAt(i)] === 1 || source[i] === '.')) i += 1
      prevToken = source.slice(numStart, i)
      continue
    }
    advance(1)
    prevToken = ch
  }

  return hits
}

function toPosixPath(p) {
  return p.split(path.sep).join('/')
}

function collectPythonFilesRecursive(rootDir, baseDir = rootDir) {
  if (!existsSync(rootDir)) return []
  const out = []
  const entries = readdirSync(rootDir, { withFileTypes: true })
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  for (const entry of entries) {
    if (entry.name === '__pycache__' || entry.name.startsWith('.')) continue
    const full = path.join(rootDir, entry.name)
    if (entry.isDirectory()) {
      out.push(...collectPythonFilesRecursive(full, baseDir))
    } else if (entry.isFile() && entry.name.endsWith('.py')) {
      out.push(toPosixPath(path.relative(baseDir, full)))
    }
  }
  return out
}

/**
 * Compute a deterministic 64-char lowercase hex sha256 over a sorted list of
 * stage-relative file paths. Throws if any listed file is missing.
 */
export function computeDeterministicHash(stageDir, relPaths) {
  const uniqueSorted = [...new Set(relPaths.map((p) => toPosixPath(p)))].sort()
  const hash = createHash('sha256')
  hash.update('v5-selfhost-bundle-hash-v1\0')
  for (const rel of uniqueSorted) {
    const abs = path.join(stageDir, rel)
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      throw new Error(`computeDeterministicHash: missing required file ${rel} in ${stageDir}`)
    }
    const data = readFileSync(abs)
    hash.update(rel)
    hash.update('\0')
    hash.update(String(data.length))
    hash.update('\0')
    hash.update(data)
    hash.update('\0')
  }
  return hash.digest('hex')
}

function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`
  try {
    writeFileSync(tmp, content, 'utf8')
    renameSync(tmp, filePath)
  } catch (err) {
    rmSync(tmp, { force: true })
    throw err
  }
}

function loadStageEsbuild(stageDir) {
  const esbuildDir = path.join(stageDir, 'node_modules', 'esbuild')
  if (!existsSync(esbuildDir)) {
    throw new Error(`esbuild not found at ${esbuildDir}`)
  }
  const pkgJson = path.join(stageDir, 'package.json')
  const req = createRequire(existsSync(pkgJson) ? pkgJson : path.join(esbuildDir, 'package.json'))
  return req(esbuildDir)
}

function loaderForFile(filePath) {
  const ext = path.extname(filePath).toLowerCase()
  switch (ext) {
    case '.ts':
    case '.mts':
    case '.cts':
      return 'ts'
    case '.tsx':
      return 'tsx'
    case '.jsx':
      return 'jsx'
    case '.json':
      return 'json'
    default:
      return 'js'
  }
}

function createPlugins(realStageDir, realPackagesDir, preserveImportMetaFiles) {
  const externalThirdPartyPlugin = {
    name: 'v5-selfhost-external-third-party',
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        const spec = args.path
        // Relative, absolute, or subpath-imports (#...) stay bundled.
        if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('#')) {
          return null
        }
        // Workspace packages (@openclaude/*) MUST be bundled because their exports point to .ts.
        if (spec.startsWith('@openclaude/')) {
          return null
        }
        // Node built-ins (node:* or bare builtins) are left to esbuild's platform=node handling.
        if (spec.startsWith('node:') || NODE_BUILTINS.has(spec)) {
          return null
        }
        // All other bare third-party packages stay external and resolve from stage/node_modules.
        return { path: spec, external: true }
      })
    },
  }

  const rewriteImportMetaPlugin = {
    name: 'v5-selfhost-rewrite-import-meta-url',
    setup(build) {
      build.onLoad({ filter: /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/ }, (args) => {
        let realPath
        try {
          realPath = realpathSync(args.path)
        } catch {
          return null
        }
        let posixRel = ''
        const relFromStage = path.relative(realStageDir, realPath)
        if (relFromStage && !relFromStage.startsWith('..') && !path.isAbsolute(relFromStage)) {
          posixRel = toPosixPath(relFromStage)
        } else if (realPackagesDir) {
          const relFromPackages = path.relative(realPackagesDir, realPath)
          if (
            relFromPackages &&
            !relFromPackages.startsWith('..') &&
            !path.isAbsolute(relFromPackages)
          ) {
            posixRel = `packages/${toPosixPath(relFromPackages)}`
          }
        }
        if (!posixRel) {
          return null
        }
        if (preserveImportMetaFiles.has(posixRel)) {
          return null
        }
        const raw = readFileSync(realPath, 'utf8')
        if (!raw.includes('import.meta')) {
          return null
        }
        const rewritten = rewriteImportMetaUrl(raw, posixRel)
        if (rewritten === raw) {
          return null
        }
        return {
          contents: rewritten,
          loader: loaderForFile(realPath),
          resolveDir: path.dirname(args.path),
        }
      })
    },
  }

  return [externalThirdPartyPlugin, rewriteImportMetaPlugin]
}

function makeDaemonWrapperSource(targetImportPath, exportFnName, tag) {
  return [
    `import { realpathSync } from 'node:fs'`,
    `import { resolve } from 'node:path'`,
    `import { fileURLToPath } from 'node:url'`,
    `import { ${exportFnName} } from ${JSON.stringify(targetImportPath)}`,
    `export * from ${JSON.stringify(targetImportPath)}`,
    'function __ocIsBundleMain() {',
    '  if (!process.argv[1]) return false',
    '  const selfPath = fileURLToPath(import.meta.url)',
    '  const argPath = resolve(process.argv[1])',
    '  if (argPath === resolve(selfPath)) return true',
    '  try { return realpathSync(argPath) === realpathSync(selfPath) } catch { return false }',
    '}',
    'if (__ocIsBundleMain()) {',
    `  ${exportFnName}().catch((err) => {`,
    `    console.error(${JSON.stringify(`[${tag}] fatal:`)}, err)`,
    '    process.exit(1)',
    '  })',
    '}',
    '',
  ].join('\n')
}

// Failure-only attribution. Do not publish source maps or add work to healthy builds.
// Trust a single mapped import only if the diagnostic build is byte-identical.
async function importLocation(esbuild, options, source, hit) {
  const { outputFiles } = await esbuild.build({
    ...options, write: false, sourcemap: 'external', sourcesContent: false,
  })
  if (outputFiles.find(f => f.path === options.outfile)?.text !== source) return
  const map = outputFiles.find(f => f.path === options.outfile + '.map')
  const line = source.split('\n')[hit.line - 1]
  const matches = [...line.matchAll(/\bimport\s*\(/g)]
  if (!map || matches.length !== 1) return
  const entry = new SourceMap(JSON.parse(map.text)).findEntry(hit.line - 1, matches[0].index)
  if (!entry.originalSource || !Number.isInteger(entry.originalLine)) return
  const file = path.resolve(path.dirname(map.path), entry.originalSource)
  const rel = path.relative(options.absWorkingDir, file)
  if (/^packages\/(?:[\w-]+\/)+[\w.-]+\.[cm]?[jt]sx?$/.test(rel)) {
    return `${rel}:${entry.originalLine + 1}`
  }
}

async function verifyNoUnsafeDynamicImports(esbuild, options) {
  const filePath = options.outfile
  const source = readFileSync(filePath, 'utf8')
  const hits = findUnsafeDynamicImports(source)
  if (hits.length > 0) {
    const detail = hits
      .slice(0, 10)
      .map((h) => `line ${h.line} [${h.reason}]: import(${h.expression})`)
      .join('; ')
    const error = new Error(
      `unsafe unbundled dynamic import(s) in ${filePath} (plain Node cannot import .ts or unresolved dynamic paths; use static ESM import so esbuild bundles it): ${detail}`,
    )
    if (hits.length === 1) {
      error.hostImport = await importLocation(esbuild, options, source, hits[0]).catch(() => undefined)
    }
    throw error
  }
}

async function verifyNodeSyntax(filePath) {
  try {
    await execFileAsync(process.execPath, ['--check', filePath], { encoding: 'utf8' })
  } catch (err) {
    const stderr = err?.stderr ? String(err.stderr).trim() : String(err)
    throw new Error(`node --check failed for ${filePath}: ${stderr}`)
  }
}

// Drain every checker before a failure can exit the CLI or release staging.
// Report errors in input order (syntax before import diagnostics).
async function joinAll(tasks) {
  const settled = await Promise.allSettled(tasks)
  return settled.map(result => {
    if (result.status === 'rejected') throw result.reason
    return result.value
  })
}

export async function buildSelfhostBundles(rawStageDir = process.cwd(), opts = {}) {
  const stageDir = path.resolve(rawStageDir)
  const realStageDir = realpathSync(stageDir)
  const packagesDir = path.join(stageDir, 'packages')
  const realPackagesDir = existsSync(packagesDir) ? realpathSync(packagesDir) : null
  const startedMs = Date.now()
  const esbuild = loadStageEsbuild(realStageDir)
  const distDir = path.join(stageDir, 'dist')
  mkdirSync(distDir, { recursive: true })

  // packages/cli/src/index.ts has `resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))`
  // which MUST keep raw import.meta.url so `node dist/master.mjs gateway` runs as entrypoint.
  const preserveImportMetaFiles = new Set(['packages/cli/src/index.ts'])

  const sharedOptions = {
    // Compile out container-only hot imports; still scan every emitted daemon.
    define: { __OC_SELFHOST_DAEMON__: 'true' },
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    absWorkingDir: realStageDir,
    logLevel: 'silent',
    // Preserve symlink paths when resolving workspace packages so node_modules resolution stays rooted.
    preserveSymlinks: false,
    plugins: createPlugins(realStageDir, realPackagesDir, preserveImportMetaFiles),
  }

  const masterOut = path.join(distDir, 'master.mjs')
  const egressOut = path.join(distDir, 'egress.mjs')
  const relayOut = path.join(distDir, 'remote-relay.mjs')

  const masterEntry = path.join(realStageDir, 'packages/cli/src/index.ts')
  const egressEntry = path.join(realStageDir, 'packages/commercial/src/egress/main.ts')
  const relayEntry = path.join(realStageDir, 'packages/commercial/src/remoteRelay/main.ts')

  for (const reqEntry of [masterEntry, egressEntry, relayEntry]) {
    if (!existsSync(reqEntry)) {
      throw new Error(`Missing bundle entrypoint: ${reqEntry}`)
    }
  }

  const targets = [
    {
      name: 'master',
      outfile: masterOut,
      options: {
        ...sharedOptions,
        entryPoints: [masterEntry],
        outfile: masterOut,
      },
    },
    {
      name: 'egress',
      outfile: egressOut,
      options: {
        ...sharedOptions,
        // egress/main.ts checks argv[1].endsWith('egress/main.ts' | 'egress/main.js'),
        // which would be false for dist/egress.mjs. Wrap via exported startEgress().
        stdin: {
          contents: makeDaemonWrapperSource(
            './packages/commercial/src/egress/main.ts',
            'startEgress',
            'egress',
          ),
          resolveDir: realStageDir,
          sourcefile: 'dist/_egress-entry.mjs',
          loader: 'js',
        },
        outfile: egressOut,
      },
    },
    {
      name: 'remote-relay',
      outfile: relayOut,
      options: {
        ...sharedOptions,
        // remoteRelay/main.ts checks argv[1].endsWith('remoteRelay/main.ts' | '.js'),
        // which would be false for dist/remote-relay.mjs. Wrap via exported startRemoteRelayDaemon().
        stdin: {
          contents: makeDaemonWrapperSource(
            './packages/commercial/src/remoteRelay/main.ts',
            'startRemoteRelayDaemon',
            'remote-relay',
          ),
          resolveDir: realStageDir,
          sourcefile: 'dist/_remote-relay-entry.mjs',
          loader: 'js',
        },
        outfile: relayOut,
      },
    },
  ]

  const results = await joinAll(
    targets.map(async (t) => {
      const t0 = Date.now()
      const res = await esbuild.build(t.options)
      const ms = Date.now() - t0
      if (res.errors?.length) {
        throw new Error(`esbuild ${t.name} failed with ${res.errors.length} error(s)`)
      }
      if (!existsSync(t.outfile) || statSync(t.outfile).size === 0) {
        throw new Error(`esbuild ${t.name} produced empty output: ${t.outfile}`)
      }
      await joinAll([
        verifyNodeSyntax(t.outfile),
        verifyNoUnsafeDynamicImports(esbuild, t.options),
      ])
      return {
        name: t.name,
        outfile: t.outfile,
        bytes: statSync(t.outfile).size,
        warnings: res.warnings?.length ?? 0,
        ms,
      }
    }),
  )

  const egressHashInputs = [
    'dist/egress.mjs',
    // egress/main.ts reads these from cwd at startup, outside the JS bundle.
    'scripts/ocv5-289/box_keeper.py',
    'scripts/ocv5-289/box_supervisor.py',
    'scripts/ocv5-289/box_detached_runner.py',
    'scripts/ocv5-289/box_virtual_mcp.py',
    'package-lock.json',
    'deploy/v5-selfhost/openclaude-v5-selfhost-egress@.service',
    'deploy/v5-selfhost/openclaude-v5-selfhost-egress@.socket',
  ]
  const egressHash = computeDeterministicHash(stageDir, egressHashInputs)
  writeFileAtomic(path.join(stageDir, '.egress-hash'), `${egressHash}\n`)

  const agentRemotePy = collectPythonFilesRecursive(
    path.join(stageDir, 'scripts', 'agent-remote'),
    stageDir,
  )
  const relayHashInputs = [
    'dist/remote-relay.mjs',
    'package-lock.json',
    'deploy/v5-selfhost/openclaude-v5-selfhost-remote-relay@.service',
    ...agentRemotePy,
  ]
  const remoteRelayHash = computeDeterministicHash(stageDir, relayHashInputs)
  writeFileAtomic(path.join(stageDir, '.remote-relay-hash'), `${remoteRelayHash}\n`)

  const totalMs = Date.now() - startedMs
  if (!opts.quiet) {
    for (const r of results) {
      const mb = (r.bytes / (1024 * 1024)).toFixed(2)
      console.log(
        `[build-v5-selfhost-bundles] ${r.name}: ${mb} MiB (${r.ms}ms, warnings=${r.warnings}) -> ${path.relative(stageDir, r.outfile)}`,
      )
    }
    console.log(
      `[build-v5-selfhost-bundles] hashes: egress=${egressHash.slice(0, 12)} remote-relay=${remoteRelayHash.slice(0, 12)} (agent-remote .py=${agentRemotePy.length}, total=${totalMs}ms)`,
    )
  }

  return {
    stageDir,
    bundles: results,
    egressHash,
    remoteRelayHash,
    totalMs,
  }
}

function isCliEntrypoint() {
  if (!process.argv[1]) return false
  const selfPath = fileURLToPath(import.meta.url)
  const argPath = path.resolve(process.argv[1])
  if (argPath === path.resolve(selfPath)) return true
  try {
    return realpathSync(argPath) === realpathSync(selfPath)
  } catch {
    return false
  }
}

if (isCliEntrypoint()) {
  const stageArg = process.argv[2] ?? process.cwd()
  buildSelfhostBundles(stageArg).catch((err) => {
    console.error('[build-v5-selfhost-bundles] FATAL:', err instanceof Error ? err.message : err)
    // Separate descriptor: build logs and exception text are never routing instructions.
    if (process.argv[3] === '--failure-fd3' && err?.hostImport) {
      writeFileSync(3, err.hostImport)
    }
    process.exit(1)
  })
}
