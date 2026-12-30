import { createHash } from 'node:crypto'
import { stat } from 'node:fs/promises'
import {
  type MediaChunk,
  type MemoryGeminiProvider,
  decideMemory,
  existingMediaPaths,
  memoryGeminiProvider,
  paths,
  searchMediaByQuery,
} from '@openclaude/storage'
import { label, recallTopic } from './contracts/engineRecallTopic.js'
import { mediaCatalog, sourceCurrent } from './mediaAuthority.js'
import { ensureMediaIndex } from './mediaBackfill.js'
import { type Material, learnedMedia } from './mediaLearning.js'
import { mediaNotes } from './mediaNotes.js'
import { mediaPreview } from './mediaPreview.js'
import {
  type MediaIntent,
  type Nomination,
  chooseMaterials,
  excludesMaterial,
  location,
  nominations,
} from './mediaSelection.js'
import { understandMedia } from './mediaUnderstanding.js'
import { materializeTrustedImagePath } from './remotePool/remoteMediaMaterializer.js'
import { type FeedbackGrant, type FeedbackScope, authorizeFeedback } from './taskFeedbackScope.js'
import type { MediaEvidence, MediaTurn } from './taskMediaDelivery.js'

export type PreparedMedia = { material: Material; evidence: MediaEvidence }

export const mediaServices = {
  catalog: mediaCatalog,
  check: sourceCurrent,
  provider: memoryGeminiProvider,
  notes: mediaNotes,
  learn: learnedMedia,
  grant: authorizeFeedback,
  exists: existingMediaPaths,
  index: ensureMediaIndex,
  search: searchMediaByQuery,
  understand: understandMedia,
  preview: mediaPreview,
  decide: decideMemory,
}

function picture(files: MediaTurn['files']) {
  const file = files.find((item) => item.mime.startsWith('image/'))
  if (!file) return
  try {
    const bytes = materializeTrustedImagePath(file.path, {
      declaredMimeType: file.mime,
      trustedMediaRoots: [paths.uploadsDir],
    })
    return { mimeType: bytes.mimeType, data: Buffer.from(bytes.data, 'base64') }
  } catch {
    return
  }
}

function render(item: Nomination, preferences: string[]) {
  const { row, note, hit, facts } = item
  const title = row.name.replace(/[a-f0-9]{64}/giu, '历史资料')
  return [
    label(title, 100),
    location(hit),
    row.latest ? '' : '旧版，仅供对照',
    row.topic && `原任务：${label(row.topic, 150)}`,
    note.correction && `使用说明：${label(note.correction, 160)}`,
    item.preferred && '曾获明确支持',
    preferences.length && row.mime.startsWith('image/')
      ? `既往多次认可：${preferences.join('、')}`
      : '',
    facts && label(facts, 1200),
  ]
    .filter(Boolean)
    .join('；')
}

export async function searchTaskMedia(
  scope: FeedbackScope,
  task: MediaIntent,
  turn: MediaTurn,
  signal: AbortSignal,
  current: () => boolean,
  deps = mediaServices,
) {
  const live = () => !signal.aborted && current()
  const provider = deps.provider()
  if (!live() || !provider) return
  const [catalog, book] = await Promise.all([deps.catalog(scope, signal), deps.notes(scope.owner)])
  if (!catalog.length || !live()) return
  const currentPaths = new Set(turn.files.map((f) => f.path))
  const image = task.useImage ? picture(turn.files) : undefined
  const self = image && createHash('sha256').update(image.data).digest('hex')
  const items = catalog.flatMap((row) => {
    if ((!row.latest && !task.older) || currentPaths.has(row.path) || row.digest === self) return []
    if (excludesMaterial(task.query, row.name, row.topic)) return []
    const note = book.get(row)
    return note.hidden ? [] : [{ row, note }]
  })
  if (!items.length) return
  const [grant, pathsReady] = await Promise.all([
    deps.grant(scope).catch(() => undefined),
    deps.exists(new Map(items.map(({ row }) => [row.path, row.digest])), provider),
  ])
  if (!live()) return
  const valid = (item: Material) => {
    const note = book.get(item.row)
    return current() && !note.hidden && note.revision === item.note.revision
  }
  const entitled = async (item: Material, authorized: FeedbackGrant) =>
    valid(item) && (await deps.grant(scope))?.scope === authorized.scope && valid(item)
  const prior = grant && deps.learn(scope, grant, items, task.stage, live).catch(() => undefined)
  if (grant)
    await indexRequested(items, task, pathsReady, provider, deps.index, scope, signal, (item) =>
      entitled(item, grant),
    )
  const candidates = new Map(
    items
      .filter((item) => valid(item) && pathsReady.has(item.row.path))
      .map(({ row }) => [row.path, row.digest]),
  )
  if (!candidates.size || !live()) return
  const [results, history] = await Promise.all([
    deps.search(task.query, {
      provider,
      candidates,
      existingIndexOnly: true,
      topK: 32,
      signal,
      queryImage: image,
      stillAllowed: async () => live(),
      allowPath: (path) => live() && candidates.has(path),
    }),
    prior,
  ])
  if (!live() || results.status !== 'ok') return
  const ranked = nominations(task, items, results.hits, history?.result ?? new Map())
  const confirmed = async (item: Material, stop: AbortSignal) =>
    !stop.aborted &&
    valid(item) &&
    (await deps.check(scope, item.row, stop)) &&
    !stop.aborted &&
    valid(item)
  const chunks = new WeakMap<Nomination, MediaChunk>()
  const describe = async (item: Nomination) => {
    if (!grant?.enhanced || !live()) return
    const { row, hit } = item
    item.facts = await deps.understand({
      path: row.path,
      mime: row.mime,
      sha256: row.digest,
      query: task.query,
      signal,
      pageStart: hit.pageStart,
      pageEnd: hit.pageEnd,
      startSec: hit.startSec,
      endSec: hit.endSec,
      onChunk: (chunk) => {
        if (chunk.mimeType === 'application/pdf' || chunk.mimeType.startsWith('video/'))
          chunks.set(item, chunk)
      },
      allowed: async () =>
        live() && (await entitled(item, grant)) && (await confirmed(item, signal)),
    })
  }
  // Resolve generic file names by the real content, not by the presence
  // of a vector. Never send an entire album to the reasoning model.
  const versions = new Map<string, string>()
  async function version(item: Material) {
    const snapshot = await stat(item.row.path, { bigint: true }).catch(() => null)
    return snapshot?.isFile()
      ? [snapshot.dev, snapshot.ino, snapshot.size, snapshot.ctimeNs].join(':')
      : ''
  }
  for (const item of ranked) versions.set(item.row.path, await version(item))
  const review = ranked.slice(0, 2)
  await Promise.all(review.map(describe))
  const verified = await Promise.all(ranked.map((item) => confirmed(item, signal)))
  const active = ranked.filter((item, i) => verified[i] && valid(item))
  if (!live() || !active.length) return
  const chosen = await chooseMaterials(task, active, deps.decide, signal)
  await Promise.all(chosen.filter((item) => !review.includes(item)).map(describe))
  if (!live()) return
  const styleTask =
    /设计|配色|版式|色调|风格|视觉|封面|构图|绘图|画一|样式|排版|style|layout|palette|design/iu.test(
      task.query,
    )
  const styles = styleTask && history?.learned.length ? history.learned : []
  const rows: PreparedMedia[] = []
  for (const item of chosen) {
    const { row, facts } = item
    const image = row.mime.startsWith('image/')
      ? { path: row.path, mime: row.mime, sha256: row.digest }
      : undefined
    const preview =
      !image && !row.mime.startsWith('audio/') && live() && (await confirmed(item, signal))
        ? await deps
            .preview(item.hit, task.query, facts, signal, chunks.get(item))
            .catch(() => undefined)
        : undefined
    if (!facts && !image && !preview) continue
    const verify = async () => {
      if (!(await confirmed(item, turn.signal))) return false
      const check = await version(item)
      if (!check || check !== versions.get(item.row.path)) return false
      return !grant || (await entitled(item, grant))
    }
    rows.push({
      material: { row: item.row, note: item.note },
      evidence: {
        text: render(item, styles),
        image,
        preview,
        hasFacts: !!facts,
        verify,
      },
    })
  }
  for (const item of ranked) chunks.delete(item)
  return { rows, grant, imageQuery: !!image, observed: results.hits.length }
}

async function indexRequested(
  items: Material[],
  task: MediaIntent,
  available: Set<string>,
  provider: MemoryGeminiProvider,
  index: typeof ensureMediaIndex,
  scope: FeedbackScope,
  signal: AbortSignal,
  allowed: (item: Material) => Promise<boolean>,
) {
  const match = recallTopic(task.query)
  const missing = new Map(
    items.filter(({ row }) => !available.has(row.path)).map((item) => [item.row.path, item]),
  )
  const best = [...missing.values()]
    .map((item) => ({
      item,
      score: match(`${item.row.name} ${item.row.topic} ${item.note.correction}`),
    }))
    .filter((x) => x.score >= 4 || (task.explicit && !available.size))
    .sort((a, b) => b.score - a.score || b.item.row.at - a.item.row.at)
    .slice(0, 2)
  await Promise.all(
    best.map(async ({ item }) => {
      if (await index(scope, item.row, provider, signal, () => allowed(item)).catch(() => false))
        available.add(item.row.path)
    }),
  )
}
