import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { AssistantCallbackInbox } from '../callbackInbox.js'
import { ROUTING_METRICS_RETENTION_MS } from '../routingMetrics.js'

test('legacy SQLite without assistant_routing_metrics auto-migrates cleanly on open', () => {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-routing-legacy-'))
  const dbPath = join(dir, 'assistant-inbox.db')
  try {
    // Simulate a pre-Phase-4A SQLite file that lacks assistant_routing_metrics
    const legacyDb = new Database(dbPath)
    legacyDb.exec(`
      CREATE TABLE assistant_operations (
        operation_id TEXT PRIMARY KEY,
        request_hash TEXT NOT NULL,
        user_id TEXT NOT NULL,
        job_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        session_key TEXT,
        status TEXT NOT NULL,
        route_decision_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE assistant_callback_inbox (
        id INTEGER PRIMARY KEY,
        user_id TEXT NOT NULL,
        origin_session_key TEXT NOT NULL,
        job_id TEXT NOT NULL,
        terminal_version INTEGER NOT NULL,
        notify_policy TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending',
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        delivered_at INTEGER
      );
      CREATE TABLE assistant_confirmations (
        confirmation_id TEXT PRIMARY KEY,
        operation_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        parent_session_key TEXT NOT NULL,
        request_json TEXT NOT NULL,
        route_decision_json TEXT NOT NULL,
        reason TEXT NOT NULL,
        risk_alert INTEGER NOT NULL,
        injection_risk INTEGER NOT NULL,
        status TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE assistant_preferences (
        user_id TEXT PRIMARY KEY,
        default_notify_policy TEXT NOT NULL DEFAULT 'immediate',
        quiet_hours_enabled INTEGER NOT NULL DEFAULT 0,
        quiet_hours_start TEXT NOT NULL DEFAULT '22:00',
        quiet_hours_end TEXT NOT NULL DEFAULT '08:00',
        timezone_offset_minutes INTEGER NOT NULL DEFAULT 480,
        budget_notice_enabled INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );
    `)
    legacyDb.close()

    const inbox = new AssistantCallbackInbox(dbPath)
    try {
      const empty = inbox.getRoutingMetrics('u1', 24, 10_000_000)
      assert.deepEqual(empty, {
        totalRoutes: 0,
        tier1Count: 0,
        tier2Count: 0,
        fallbackCount: 0,
        escalatedCount: 0,
        riskAlertCount: 0,
        budgetAlertCount: 0,
        avgLatencyMs: null,
        p95LatencyMs: null,
        bySource: {},
      })

      inbox.recordRoutingMetric({
        userId: 'u1',
        source: 'platform_llm',
        routeAction: 'delegate_async',
        complexityTier: 'standard',
        latencyMs: 120,
        createdAt: 10_000_000,
      })
      const after = inbox.getMetrics('u1', 24, 10_000_000)
      assert.equal(after.routing?.totalRoutes, 1)
      assert.equal(after.routing?.tier2Count, 1)
      assert.equal(after.routing?.avgLatencyMs, 120)
      assert.equal(after.routing?.p95LatencyMs, 120)
    } finally {
      inbox.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('routing metrics accurately compute window filtering, P95, source buckets, flags, user isolation, and 30d retention', () => {
  const inbox = new AssistantCallbackInbox(':memory:')
  try {
    const now = 1_800_000_000_000
    const hourMs = 3_600_000

    // Expired (>30d) record to verify auto-pruning when a fresh record is written
    inbox.recordRoutingMetric({
      userId: 'u1',
      source: 'onnx',
      routeAction: 'delegate_async',
      complexityTier: 'light',
      latencyMs: 5,
      createdAt: now - ROUTING_METRICS_RETENTION_MS - hourMs,
    })

    // Outside 24h window but inside 168h window
    inbox.recordRoutingMetric({
      userId: 'u1',
      source: 'onnx',
      routeAction: 'delegate_async',
      complexityTier: 'light',
      latencyMs: 15,
      createdAt: now - 48 * hourMs,
    })

    // 20 in-window latency samples [10, 20, ..., 200] -> avg = 105, P95 = latencies[ceil(20*0.95)-1] = latencies[18] = 190
    const sources = [
      'onnx',
      'decision_api',
      'platform_llm',
      'heuristic_fallback',
      'heuristic_rules',
      'fallback_timeout',
      'explicit_override',
    ]
    for (let i = 1; i <= 20; i++) {
      const source = sources[(i - 1) % sources.length]
      inbox.recordRoutingMetric({
        userId: 'u1',
        source,
        routeAction: 'delegate_async',
        complexityTier: i % 3 === 0 ? 'heavy' : 'standard',
        latencyMs: i * 10,
        escalated: i <= 3,
        riskAlert: i === 4 || i === 5,
        budgetAlert: i === 6,
        createdAt: now - (20 - i) * 1000,
      })
    }

    // Negative and null latencies must NOT pollute avgLatencyMs or p95LatencyMs
    inbox.recordRoutingMetric({
      userId: 'u1',
      source: 'platform_llm',
      routeAction: 'direct_reply',
      complexityTier: 'light',
      latencyMs: -1,
      createdAt: now,
    })
    inbox.recordRoutingMetric({
      userId: 'u1',
      source: 'heuristic_fallback',
      routeAction: 'clarify_first',
      complexityTier: 'light',
      latencyMs: null,
      createdAt: now,
    })

    // Different user must stay strictly isolated
    inbox.recordRoutingMetric({
      userId: 'u2',
      source: 'onnx',
      routeAction: 'delegate_async',
      complexityTier: 'heavy',
      latencyMs: 9999,
      escalated: true,
      riskAlert: true,
      budgetAlert: true,
      createdAt: now,
    })

    const m24 = inbox.getRoutingMetrics('u1', 24, now)
    assert.equal(m24.totalRoutes, 22)
    // Distribution of 20 items across 7 sources: indices 0..5 get 3 each, index 6 gets 2
    // onnx (3) + decision_api (3) = 6
    assert.equal(m24.tier1Count, 6)
    // platform_llm (3) + 1 negative-latency platform_llm = 4
    assert.equal(m24.tier2Count, 4)
    // heuristic_fallback (3) + heuristic_rules (3) + fallback_timeout (3) + 1 null-latency heuristic_fallback = 10
    assert.equal(m24.fallbackCount, 10)
    assert.equal(m24.escalatedCount, 3)
    assert.equal(m24.riskAlertCount, 2)
    assert.equal(m24.budgetAlertCount, 1)
    assert.equal(m24.avgLatencyMs, 105)
    assert.equal(m24.p95LatencyMs, 190)
    assert.deepEqual(m24.bySource, {
      onnx: 3,
      decision_api: 3,
      platform_llm: 4,
      heuristic_fallback: 4,
      heuristic_rules: 3,
      fallback_timeout: 3,
      explicit_override: 2,
    })

    // 168h window includes the 48h-old sample (not the >30d expired one)
    const m168 = inbox.getRoutingMetrics('u1', 168, now)
    assert.equal(m168.totalRoutes, 23)
    assert.equal(m168.tier1Count, 7)
    assert.equal(m168.bySource.onnx, 4)

    // Verify user isolation for u2
    const u2 = inbox.getRoutingMetrics('u2', 24, now)
    assert.equal(u2.totalRoutes, 1)
    assert.equal(u2.tier1Count, 1)
    assert.equal(u2.avgLatencyMs, 9999)
    assert.equal(u2.p95LatencyMs, 9999)
    assert.equal(u2.escalatedCount, 1)
    assert.equal(u2.riskAlertCount, 1)
    assert.equal(u2.budgetAlertCount, 1)

    // Verify >30d row was physically pruned (only the 23 in-retention rows remain, not 24)
    const retentionCheck = inbox.getRoutingMetrics('u1', 168, now - ROUTING_METRICS_RETENTION_MS)
    assert.equal(retentionCheck.totalRoutes, 23)
  } finally {
    inbox.close()
  }
})

test('routing metrics physically deletes rows older than 30 days on write', () => {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-routing-prune-'))
  const dbPath = join(dir, 'assistant-inbox.db')
  try {
    const now = 1_800_000_000_000
    const inbox = new AssistantCallbackInbox(dbPath)
    try {
      inbox.recordRoutingMetric({
        userId: 'u1',
        source: 'onnx',
        routeAction: 'delegate_async',
        complexityTier: 'light',
        latencyMs: 10,
        createdAt: now - ROUTING_METRICS_RETENTION_MS - 1,
      })
      inbox.recordRoutingMetric({
        userId: 'u1',
        source: 'platform_llm',
        routeAction: 'delegate_async',
        complexityTier: 'standard',
        latencyMs: 50,
        createdAt: now,
      })
    } finally {
      inbox.close()
    }

    const inspectDb = new Database(dbPath, { readonly: true })
    try {
      const row = inspectDb
        .prepare<[], { cnt: number }>('SELECT COUNT(*) AS cnt FROM assistant_routing_metrics')
        .get()
      assert.equal(row?.cnt, 1)
    } finally {
      inspectDb.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('routing metrics handles zero latency samples (0ms included) and all-negative latency samples (returns null)', () => {
  const inbox = new AssistantCallbackInbox(':memory:')
  try {
    const now = 1_800_000_000_000
    inbox.recordRoutingMetric({
      userId: 'u-neg',
      source: 'heuristic_fallback',
      routeAction: 'delegate_async',
      complexityTier: 'light',
      latencyMs: -5,
      createdAt: now,
    })
    const negOnly = inbox.getRoutingMetrics('u-neg', 24, now)
    assert.equal(negOnly.totalRoutes, 1)
    assert.equal(negOnly.fallbackCount, 1)
    assert.equal(negOnly.avgLatencyMs, null)
    assert.equal(negOnly.p95LatencyMs, null)

    inbox.recordRoutingMetric({
      userId: 'u-zero',
      source: 'onnx',
      routeAction: 'direct_reply',
      complexityTier: 'light',
      latencyMs: 0,
      createdAt: now,
    })
    const zeroOnly = inbox.getRoutingMetrics('u-zero', 24, now)
    assert.equal(zeroOnly.totalRoutes, 1)
    assert.equal(zeroOnly.tier1Count, 1)
    assert.equal(zeroOnly.avgLatencyMs, 0)
    assert.equal(zeroOnly.p95LatencyMs, 0)
  } finally {
    inbox.close()
  }
})
