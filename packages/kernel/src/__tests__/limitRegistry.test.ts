import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_KERNEL_LIMITS,
  type LimitDeclaration,
  type LimitHitEvent,
  buildBoundedSlice,
  createDefaultKernelLimitRegistry,
  createLimitRegistry,
  isValidIsoDate,
} from '../index.js'

const LIMITS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../limits')

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => queueMicrotask(resolve))
}

function makeBaseDecl(overrides: Partial<LimitDeclaration> = {}): LimitDeclaration {
  return {
    id: 'test.queue.max_depth',
    domain: 'test.queue',
    tier: 'L1_protocol',
    unit: 'items',
    rationale: 'Bound in-flight queue depth to prevent unbounded heap growth',
    onHit: 'backpressure',
    owner: 'kernel',
    value: 100,
    ...overrides,
  } as LimitDeclaration
}

describe('LimitRegistry (OCP-01)', () => {
  test('validates ISO dates strictly including calendar rollovers', () => {
    assert.equal(isValidIsoDate('2026-12-31'), true)
    assert.equal(isValidIsoDate('2028-02-29'), true)
    assert.equal(isValidIsoDate('2026-02-29'), false)
    assert.equal(isValidIsoDate('2026-02-31'), false)
    assert.equal(isValidIsoDate('2026-13-01'), false)
    assert.equal(isValidIsoDate('2026/12/31'), false)
    assert.equal(isValidIsoDate('soon'), false)
  })

  test('rejects duplicate IDs, bare empirical rationales, invalid L3 TTL, and invalid value/derive specs', () => {
    const reg = createLimitRegistry()
    reg.register(makeBaseDecl({ id: 'test.dup.limit' }))

    assert.throws(() => reg.register(makeBaseDecl({ id: 'test.dup.limit' })), /already registered/)

    for (const badRationale of [
      '',
      '   ',
      '经验值',
      '默认经验值',
      '经验值。',
      '拍脑袋',
      'TBD',
      'magic number',
    ]) {
      assert.throws(
        () => reg.register(makeBaseDecl({ id: 'test.bad.rationale', rationale: badRationale })),
        TypeError,
        `should reject rationale ${JSON.stringify(badRationale)}`,
      )
    }

    assert.throws(
      () =>
        reg.register(
          makeBaseDecl({
            id: 'test.l3.missing_ttl',
            tier: 'L3_legacy_ttl',
          }),
        ),
      /expiresAfter/,
    )

    assert.throws(
      () =>
        reg.register(
          makeBaseDecl({
            id: 'test.l3.bad_date',
            tier: 'L3_legacy_ttl',
            expiresAfter: '2026-02-31',
          }),
        ),
      /expiresAfter/,
    )

    const validL3 = reg.register(
      makeBaseDecl({
        id: 'test.l3.valid',
        tier: 'L3_legacy_ttl',
        expiresAfter: '2027-06-30',
      }),
    )
    assert.equal(validL3.expiresAfter, '2027-06-30')
    assert.equal(Object.isFrozen(validL3), true)

    assert.throws(
      () =>
        reg.register({
          id: 'test.both.value_and_derive',
          domain: 'test',
          tier: 'L2_budget',
          unit: 'ms',
          rationale: 'Keep request latency within SLA',
          onHit: 'fail_loud',
          owner: 'kernel',
          value: 10,
          derive: () => 20,
        } as unknown as LimitDeclaration),
      /exactly one of "value" or "derive"/,
    )

    assert.throws(() => reg.register(makeBaseDecl({ id: 'test.neg.value', value: -1 })), RangeError)
    assert.throws(
      () => reg.register(makeBaseDecl({ id: 'test.nan.value', value: Number.NaN })),
      RangeError,
    )
  })

  test('resolves static values and context-derived limits across profiles and host hardware', () => {
    const reg = createLimitRegistry()
    reg.register(makeBaseDecl({ id: 'test.static.cap', value: 42 }))
    reg.register({
      id: 'test.dynamic.cap',
      domain: 'test.runtime',
      tier: 'L0_physical',
      unit: 'mb',
      rationale: 'Scale buffer budget from host memory and isolation profile',
      onHit: 'backpressure',
      owner: 'kernel',
      tunable: true,
      derive: (ctx) => {
        const mem = ctx.hostMemoryMb ?? 4096
        const factor = ctx.profile === 'personal_admin' ? 0.5 : 0.1
        return Math.floor(mem * factor)
      },
    })

    assert.equal(reg.resolve('test.static.cap'), 42)
    assert.equal(
      reg.resolve('test.dynamic.cap', { profile: 'personal_admin', hostMemoryMb: 16_384 }),
      8192,
    )
    assert.equal(
      reg.resolve('test.dynamic.cap', { profile: 'commercial_tenant', hostMemoryMb: 16_384 }),
      1638,
    )
    assert.throws(() => reg.resolve('test.unknown.id'), /Unknown limit/)

    reg.register({
      id: 'test.bad.derive',
      domain: 'test.runtime',
      tier: 'L0_physical',
      unit: 'items',
      rationale: 'Verify invalid derived values fail loudly',
      onHit: 'fail_loud',
      owner: 'kernel',
      derive: () => Number.POSITIVE_INFINITY,
    })
    assert.throws(() => reg.resolve('test.bad.derive'), RangeError)
  })

  test('enforce emits limit.hit asynchronously only when exceeded and isolates hook failures', async () => {
    const events: LimitHitEvent[] = []
    const reg = createLimitRegistry({
      onLimitHit: (ev) => {
        events.push(ev)
      },
      now: () => '2026-12-16T08:00:00.000Z',
    })
    reg.register(
      makeBaseDecl({
        id: 'test.payload.max_chars',
        tier: 'L1_protocol',
        onHit: 'artifact_ref',
        value: 100,
      }),
    )

    const ok = reg.enforce('test.payload.max_chars', 100, { profile: 'commercial_tenant' })
    assert.deepEqual(ok, {
      exceeded: false,
      limitId: 'test.payload.max_chars',
      tier: 'L1_protocol',
      actual: 100,
      cap: 100,
      actionTaken: 'none',
    })
    await flushMicrotasks()
    assert.equal(events.length, 0)

    const hit = reg.enforce('test.payload.max_chars', 150, { profile: 'commercial_tenant' })
    assert.deepEqual(hit, {
      exceeded: true,
      limitId: 'test.payload.max_chars',
      tier: 'L1_protocol',
      actual: 150,
      cap: 100,
      actionTaken: 'artifact_ref',
    })
    // Asynchronous delivery: not synchronous before microtask drain
    assert.equal(events.length, 0)
    await flushMicrotasks()
    assert.equal(events.length, 1)
    assert.deepEqual(events[0], {
      event: 'limit.hit',
      limitId: 'test.payload.max_chars',
      domain: 'test.queue',
      tier: 'L1_protocol',
      unit: 'items',
      actual: 150,
      cap: 100,
      actionTaken: 'artifact_ref',
      profile: 'commercial_tenant',
      timestamp: '2026-12-16T08:00:00.000Z',
    })

    // Sync-throwing and async-rejecting hooks never break enforce()
    const throwingReg = createLimitRegistry({
      onLimitHit: () => {
        throw new Error('sink down')
      },
    })
    throwingReg.register(makeBaseDecl({ id: 'test.throw.sync', value: 1 }))
    assert.equal(throwingReg.enforce('test.throw.sync', 5).exceeded, true)

    const rejectingReg = createLimitRegistry({
      onLimitHit: async () => {
        throw new Error('async sink down')
      },
    })
    rejectingReg.register(makeBaseDecl({ id: 'test.throw.async', value: 1 }))
    assert.equal(rejectingReg.enforce('test.throw.async', 5).exceeded, true)
    await flushMicrotasks()
  })

  test('buildBoundedSlice returns explicit anti-silent-truncation metadata and fires limit.hit on overflow', async () => {
    const events: LimitHitEvent[] = []
    const reg = createLimitRegistry({
      onLimitHit: (ev) => {
        events.push(ev)
      },
    })
    reg.register(
      makeBaseDecl({
        id: 'test.list.page_cap',
        onHit: 'paginate',
        value: 3,
      }),
    )

    const exact = buildBoundedSlice(['a', 'b', 'c'], 'test.list.page_cap', reg)
    assert.deepEqual(exact, {
      items: ['a', 'b', 'c'],
      truncated: false,
      shown: 3,
      total: 3,
      limitId: 'test.list.page_cap',
    })
    await flushMicrotasks()
    assert.equal(events.length, 0)

    const input = ['a', 'b', 'c', 'd', 'e']
    const sliced = buildBoundedSlice(
      input,
      'test.list.page_cap',
      reg,
      { profile: 'commercial_tenant' },
      { artifactRef: 'vfs://run/out.json', nextCursor: 'cursor-3' },
    )
    assert.deepEqual(sliced, {
      items: ['a', 'b', 'c'],
      truncated: true,
      shown: 3,
      total: 5,
      limitId: 'test.list.page_cap',
      artifactRef: 'vfs://run/out.json',
      nextCursor: 'cursor-3',
    })
    assert.equal(input.length, 5, 'input array must not be mutated')
    await flushMicrotasks()
    assert.equal(events.length, 1)
    assert.equal(events[0]?.limitId, 'test.list.page_cap')
    assert.equal(events[0]?.actual, 5)
    assert.equal(events[0]?.cap, 3)
  })

  test('DEFAULT_KERNEL_LIMITS registers cleanly and resolves profile-aware defaults', () => {
    const reg = createDefaultKernelLimitRegistry()
    assert.equal(reg.list().length, DEFAULT_KERNEL_LIMITS.length)
    assert.ok(reg.has('kernel.output.inline_max_chars'))
    assert.ok(reg.has('kernel.graph.max_depth'))
    assert.ok(reg.has('kernel.rollback.warm_slot_retention'))

    assert.equal(
      reg.resolve('kernel.output.inline_max_chars', { profile: 'personal_admin' }),
      32_768,
    )
    assert.equal(
      reg.resolve('kernel.output.inline_max_chars', { profile: 'commercial_tenant' }),
      16_384,
    )
    assert.equal(reg.resolve('kernel.graph.max_depth', { profile: 'personal_admin' }), 16)
    assert.equal(reg.resolve('kernel.graph.max_depth', { profile: 'commercial_tenant' }), 8)
    assert.equal(reg.resolve('kernel.rollback.warm_slot_retention', { hostMemoryMb: 16_384 }), 4)
    assert.equal(reg.resolve('kernel.rollback.warm_slot_retention', { hostMemoryMb: 4096 }), 2)
    assert.equal(
      reg.resolve('kernel.worker.max_concurrency', { profile: 'personal_admin', hostCpus: 12 }),
      24,
    )
    assert.equal(
      reg.resolve('kernel.worker.max_concurrency', { profile: 'commercial_tenant', hostCpus: 12 }),
      8,
    )
  })

  test('limits module stays pure L1 kernel code with zero node:* or external imports', () => {
    for (const file of ['registry.ts', 'index.ts']) {
      const src = readFileSync(path.join(LIMITS_DIR, file), 'utf8')
      for (const m of src.matchAll(/^\s*(?:import|export)[^'"]*from\s+['"]([^'"]+)['"]/gm)) {
        const spec = m[1]!
        assert.ok(!spec.startsWith('node:'), `${file} must not import ${spec}`)
        assert.ok(spec.startsWith('./'), `${file} must stay self-contained (found ${spec})`)
      }
    }
  })
})
