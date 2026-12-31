#!/usr/bin/env node
// Offline D4 worksheet. No provider, media, network, identity or billing access.
import { randomInt, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const groups = {
  documentary: [
    '红狐：先听到异响；雪面空镜不能混入角色，不推断捕猎结果',
    '海岸观察：空间方向和潮水连续，保留原声和留白',
    '两地人物：甲、空景、乙；核衣着、光线与反打方向',
    '修复记录：破损到完成，第四镜缺陷和接点是否发现并修复',
  ],
  product: [
    '横版三镜：0–6、6–18、18–30 秒；最后 3 秒片名',
    '包装拆封：标识与颜色不漂移，双手操作有因果',
    '局部返修：21 秒处改节奏，前两镜和片尾不动',
    '竖版演示：操作区不遮挡，外挂字幕，规格真实',
  ],
  explainer: [
    '日落：先问后答，光路变化与表述匹配',
    '机械运动：方向、顺序和术语逐句对应',
    '长句拆解：数字与单位不拆错，尾音不被吞掉',
    '无旁白图解：字幕可读，转场给出理解时间',
  ],
}
export const cases = Object.entries(groups).flatMap(([genre, tasks]) =>
  tasks.map((task, i) => ({ id: `${genre}-${i + 1}`, genre, task })),
)

const sides = ['old', 'new']
const reasons = ['missing', 'timeout', 'failed', 'canceled', 'unplayable', 'unauthorized']
const token = /^[a-f0-9]{16,64}$/
const ok = (yes, msg) => {
  if (!yes) throw new Error(msg)
}
const credits = (v) => Number.isSafeInteger(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER / 100
const opaque = (v) => typeof v === 'string' && token.test(v)

export function template() {
  const entry = () => ({
    source: null,
    brief: null,
    rights: null,
    spec: null,
    cap: null,
    clip: null,
    durationSec: null,
    failure: null,
    cost: null,
    adopted: null,
  })
  return cases.map((c) => ({ ...c, old: entry(), new: entry() }))
}

// Freeze exactly twelve matched pairs. Never drop a missing film from the denominator.
function validate(rows) {
  ok(Array.isArray(rows) && rows.length === cases.length, '需要完整的 12 组题单（缺片填失败）')
  return cases.map(({ id, genre, task }) => {
    const pair = rows.find((r) => r?.id === id)
    ok(pair?.old && pair.new, `${id} 缺失或重复`)
    for (const k of ['source', 'brief', 'rights', 'spec', 'cap']) {
      const value = pair.old[k]
      ok(
        (k === 'cap' ? credits(value) : opaque(value)) && value === pair.new[k],
        `${id} 对照条件不一致或格式错误：${k}`,
      )
    }
    const row = { id, genre, task }
    for (const side of sides) {
      const { source, brief, rights, spec, cap, clip, durationSec, failure, cost, adopted } =
        pair[side]
      ok(credits(cost) && [true, false, null].includes(adopted), `${id} 成本或采用状态缺失`)
      ok(
        failure === null
          ? opaque(clip) && Number.isFinite(durationSec) && durationSec > 0
          : reasons.includes(failure) && clip === null && durationSec === null && adopted !== true,
        `${id} 缺片必须明确填失败原因，不得算采用`,
      )
      row[side] = { source, brief, rights, spec, cap, clip, durationSec, failure, cost, adopted }
    }
    return row
  })
}

export function prepare(rows) {
  const frozen = validate(rows)
  const batch = randomUUID()
  const order = {}
  const ballots = [1, 2, 3].map((slot) => {
    const entries = []
    for (const row of frozen) {
      if (row.old.failure || row.new.failure) continue
      const first = randomInt(2) === 0 ? 'old' : 'new'
      const left = randomUUID()
      const right = randomUUID()
      order[`${slot}:${row.id}`] = { first, left, right }
      entries.push({ id: row.id, task: row.task, left, right, choice: null, atSec: null })
    }
    return { batch, slot, entries }
  })
  return { key: { batch, order, rows: frozen }, ballots }
}

function collect(key, ballots, rows) {
  const slots = new Set()
  const votes = new Map(rows.map((r) => [r.id, [null, null, null]]))
  for (const ballot of ballots) {
    const { slot, entries } = ballot
    ok(
      ballot.batch === key.batch && [1, 2, 3].includes(slot) && !slots.has(slot),
      '批次错误或重复投票',
    )
    slots.add(slot)
    const seen = new Set()
    ok(Array.isArray(entries), '票据格式错误')
    for (const { id, left, right, choice, atSec } of entries) {
      const row = rows.find((r) => r.id === id)
      const pos = key.order[`${slot}:${id}`]
      ok(
        row &&
          !row.old.failure &&
          !row.new.failure &&
          !seen.has(id) &&
          pos &&
          sides.includes(pos.first) &&
          left === pos.left &&
          right === pos.right,
        '题号重复、位置被修改或缺片不可评分',
      )
      seen.add(id)
      if (choice === null) continue
      ok(['left', 'right', 'tie'].includes(choice), '选项只允许 left、right、tie')
      const pick =
        choice === 'tie'
          ? 'tie'
          : choice === 'left'
            ? pos.first
            : pos.first === 'new'
              ? 'old'
              : 'new'
      const max =
        pick === 'tie' ? Math.max(row.old.durationSec, row.new.durationSec) : row[pick].durationSec
      ok(Number.isFinite(atSec) && atSec >= 0 && atSec <= max, `${id} 缺少有效秒数`)
      votes.get(id)[slot - 1] = { pick, atSec }
    }
  }
  return votes
}

export function score(key, ballots) {
  const rows = validate(key.rows)
  const votes = collect(key, ballots, rows)
  const results = rows.map(({ id, genre, old, new: newer }) => {
    const raw = votes.get(id)
    const total = (choice) => raw.filter((v) => v?.pick === choice).length
    const outcome =
      old.failure || newer.failure
        ? 'deliveryFailure'
        : raw.some((v) => !v)
          ? 'pending'
          : total('old') >= 2
            ? 'old'
            : total('new') >= 2
              ? 'new'
              : 'tie'
    return {
      id,
      genre,
      outcome,
      votes: raw,
      old: { failure: old.failure, cost: old.cost, adopted: old.adopted },
      new: { failure: newer.failure, cost: newer.cost, adopted: newer.adopted },
      overCap: old.cost > old.cap || newer.cost > newer.cap,
    }
  })
  const count = (rs, key) => rs.filter((r) => r.outcome === key).length
  const tally = (rs) =>
    Object.fromEntries(
      ['old', 'new', 'tie', 'pending', 'deliveryFailure'].map((k) => [k, count(rs, k)]),
    )
  const byGenre = Object.fromEntries(
    Object.keys(groups).map((g) => [g, tally(results.filter((r) => r.genre === g))]),
  )
  const totals = tally(results)
  const accounting = Object.fromEntries(
    sides.map((s) => {
      const cost = rows.reduce((sum, r) => sum + r[s].cost, 0)
      const adopted = rows.filter((r) => r[s].adopted === true).length
      const unknown = rows.filter((r) => !r[s].failure && r[s].adopted === null).length
      return [
        s,
        {
          cost,
          failures: rows.filter((r) => r[s].failure).length,
          adopted,
          unknown,
          costPerAdoption: adopted && !unknown ? cost / adopted : null,
        },
      ]
    }),
  )
  const complete = !totals.pending && !totals.deliveryFailure && !results.some((r) => r.overCap)
  return {
    batch: key.batch,
    totals,
    byGenre,
    comparable: totals.old + totals.new + totals.tie,
    accounting,
    results,
    pilotSignal: !complete
      ? 'incomplete'
      : totals.new >= 8 && Object.values(byGenre).every((g) => g.new >= g.old)
        ? 'explore'
        : 'review',
    notice: '仅探索性对照；不推断显著性，不影响生产、发版或交付。',
  }
}

const read = (path) => JSON.parse(readFileSync(path, 'utf8'))
const write = (path, data) =>
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [command, file, ...args] = process.argv.slice(2)
  if (command === 'init' && file && !args.length) write(file, template())
  else if (command === 'prepare' && file && args.length === 1) {
    const { key, ballots } = prepare(read(file))
    mkdirSync(args[0], { mode: 0o700 })
    write(join(args[0], 'private-key.json'), key)
    for (const sheet of ballots) write(join(args[0], `ballot-${sheet.slot}.json`), sheet)
  } else if (command === 'score' && file && args.length <= 3) {
    process.stdout.write(`${JSON.stringify(score(read(file), args.map(read)), null, 2)}\n`)
  } else
    throw new Error(
      'studio-blind.mjs init pairs.json | prepare pairs.json NEW_DIR | score private-key.json [ballot-*.json]',
    )
}
