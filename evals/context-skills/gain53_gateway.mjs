// Runs only from lab.node() in an isolated process. No tools, provider or user store.
import { readFileSync } from 'node:fs'
import { BLOG_ALIASES, BLOG_VALIDATORS } from '../../packages/web-react/src/components/iui/blogSchema.ts'

async function project({ skills, tasks }) {
  if (process.env.HOME !== process.env.TMPDIR || !process.env.OPENCLAUDE_HOME) throw Error('use lab.node')
  globalThis.fetch = async () => { throw Error('offline projection') }
  const storage = await import('@openclaude/storage')
  if (storage.paths.home !== process.env.HOME) throw Error('unexpected runtime scope')
  const { AstraTurnRecall } = await import('../../packages/gateway/src/engine/astraTurnRecall.ts')
  const index = skills.map(({ name, source, raw }) => {
    const { meta, body } = storage.parseFrontmatter(raw)
    if (meta.name !== name || !meta.description?.trim() || !body.trim()) throw Error('bad guide')
    return { ...meta, name, source, layer: source === 'platform' ? 'platform' : 'shared' }
  })
  // Aliases are not stand-alone rows. Never leave a second provider of a hidden name.
  const names = new Set()
  for (const row of index) {
    const aliases = (row.tags ?? []).filter(t => t.startsWith('alias:')).map(t => t.slice(6))
    for (const name of [row.name, ...new Set(aliases)]) {
      const key = name.normalize('NFKC').toLowerCase()
      if (names.has(key)) throw Error('ambiguous guide or alias')
      names.add(key)
    }
  }
  function hint(row) {
    const cue = storage.skillDeliveryHint(row)
    return { name: row.name, description: row.description,
      ...(row.tags?.includes('auto-maintained') ? { learned: true } : {}),
      ...(cue ? { deliveryHint: storage.formatSkillDeliveryHint(cue) } : {}) }
  }
  const projections = []
  for (const { query, exclude } of tasks) {
    const visible = index.filter(s => s.name !== exclude)
    const { roots, parentByName } = storage.groupSkillDirectory(visible)
    const recall = new AstraTurnRecall()
    const release = await recall.bind(query, false, async () => { throw Error('unexpected memory read') })
    try {
      const suffix = recall.append('', {
        skills: roots.map(hint), topics: visible.filter(s => parentByName.has(s.name)).map(hint), directory: '',
      })
      const offered = suffix ? suffix.trim().split('\n').slice(2, -1).map(line => line.split(' — ')[0]) : []
      if (offered.some(name => !visible.some(row => row.name === name))) throw Error('unknown skill hint')
      projections.push({ suffix, offered })
    } finally {
      release?.()
    }
  }
  return projections
}

// Score the artifact through the same parser as the web chat, without posting it.
function parseCard(raw) {
  if (typeof raw?.type !== 'string') return null
  const key = Object.hasOwn(BLOG_ALIASES, raw.type) ? BLOG_ALIASES[raw.type] : raw.type
  if (key !== 'blog_draft') return null
  const ctx = { notes: [], partial: false }
  const spec = BLOG_VALIDATORS[key](raw, ctx)
  return ctx.notes.length ? null : spec
}

const input = JSON.parse(readFileSync(0, 'utf8'))
const result = input.cards ? input.cards.map(parseCard) : await project(input)
process.stdout.write(JSON.stringify(result))
