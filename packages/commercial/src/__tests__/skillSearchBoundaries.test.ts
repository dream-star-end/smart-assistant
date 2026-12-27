import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Pool } from 'pg'

import * as legacyFilter from '../analytics/signalTraffic.js'
import { resetPool, setPoolOverride } from '../db/index.js'
import { makePgSkillEmbedCache } from '../db/skillEmbedCachePg.js'
import { makePgSkillEmbedCache as httpCache } from '../http/skillEmbedCachePg.js'
import {
  SIGNAL_TRAFFIC_CLASSES,
  isSignalTrafficFilter,
  signalTrafficFilterValue,
} from '../types/signalTraffic.js'

test('marketplace and analytics share the exact traffic filter vocabulary', () => {
  assert.equal(legacyFilter.SIGNAL_TRAFFIC_CLASSES, SIGNAL_TRAFFIC_CLASSES)
  assert.equal(legacyFilter.isSignalTrafficFilter, isSignalTrafficFilter)
  assert.equal(legacyFilter.signalTrafficFilterValue, signalTrafficFilterValue)
  assert.deepEqual(SIGNAL_TRAFFIC_CLASSES, ['production_user', 'internal_admin', 'synthetic_canary', 'e2e'])
  for (const name of SIGNAL_TRAFFIC_CLASSES) {
    assert.ok(isSignalTrafficFilter(name))
    assert.equal(signalTrafficFilterValue(name), name)
  }
  assert.ok(isSignalTrafficFilter('all'))
  assert.equal(signalTrafficFilterValue('all'), null)
  assert.equal(isSignalTrafficFilter('ALL'), false)
})

test('the HTTP cache entry shares the PG adapter: partition keys, view offsets and bad rows', async () => {
  assert.equal(httpCache, makePgSkillEmbedCache)
  const calls: string[] = []
  let saved: Buffer = Buffer.alloc(0)
  const pool = {
    async query(sql: string, args: unknown[]) {
      calls.push(sql)
      if (sql.includes('INSERT INTO skill_embedding_cache')) {
        assert.match(sql, /ON CONFLICT \(content_hash, backend_id, dimensions\) DO NOTHING/)
        assert.deepEqual(args.slice(0, 3), ['valid', 'backend', 2])
        assert.ok(Buffer.isBuffer(args[3]))
        saved = args[3]
        return { rows: [] }
      }
      assert.match(sql, /backend_id = \$1 AND dimensions = \$2 AND content_hash = ANY\(\$3::text\[\]\)/)
      assert.deepEqual(args, ['backend', 2, ['valid', 'corrupt', 'wrong-size']])
      return {
        rows: [
          { content_hash: 'valid', embedding: saved },
          { content_hash: 'corrupt', embedding: Buffer.alloc(5) },
          { content_hash: 'wrong-size', embedding: Buffer.alloc(4) },
        ],
      }
    },
    async end() {},
  }
  setPoolOverride(pool as unknown as Pool)
  try {
    const cache = makePgSkillEmbedCache()
    assert.equal((await cache.getMany([], 'backend', 2)).size, 0)
    assert.equal(calls.length, 0)
    const vec = new Float32Array([90, 1.5, -2, 90]).subarray(1, 3)
    await cache.putMany([{ contentHash: 'valid', vec }], 'backend', 2)
    vec.fill(99)
    const result = await cache.getMany(['valid', 'corrupt', 'wrong-size'], 'backend', 2)
    saved.fill(0)
    assert.deepEqual(result, new Map([['valid', new Float32Array([1.5, -2])]]))
    assert.equal(calls.length, 2)
  } finally {
    await resetPool()
  }
})
