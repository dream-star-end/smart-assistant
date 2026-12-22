// containerDispatchClient — dispatch-state 回执解析契约(RFC-v5-durable-turn-dispatch §2.3 / §3)。
// B4(R3):gateway 缺行回执必须收敛成 'absent'(而非解析失败当 error 无限重试),reconciler 据此
// 对 accepted 行走 manual_reconcile(行消失)。两侧契约:client parseStateBody 兼容
// {found:false,state:'absent'}(新 gateway)与 {found:false,state:null}(旧 gateway)。

import * as assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  type ContainerCallResult,
  type DispatchIdentity,
  makeContainerDispatchClient,
} from "../dispatch/containerDispatchClient.js";
import type { ContainerTransport } from "../wechat/inboundDispatcher.js";

const ID: DispatchIdentity = {
  uid: 42n,
  dispatchId: "d-1",
  attemptNo: 1,
  sessionId: "web-1",
  clientMessageId: "cm-1",
};

/** 固定回执 body 的 transport（只实现 request，GET/POST 共用）。 */
function fixedTransport(status: number, bodyText: string): ContainerTransport {
  return {
    post: async () => ({ status, bodyText }),
    request: async () => ({ status, bodyText }),
  };
}

function clientWith(status: number, bodyText: string) {
  return makeContainerDispatchClient({
    transport: fixedTransport(status, bodyText),
    bridgeSecret: "s".repeat(32),
    resolveRunningEndpoint: async () => ({ host: "127.0.0.1", port: 8080, containerId: 7 }),
  });
}

describe("containerDispatchClient B4 dispatch-state 解析契约", () => {
  test("新 gateway 缺行 {found:false, state:'absent'} → ok/absent", async () => {
    const r: ContainerCallResult = await clientWith(200, JSON.stringify({ found: false, state: "absent", outcome: null })).getDispatchState(ID);
    assert.equal(r.kind, "ok");
    assert.equal((r as { state: string }).state, "absent");
  });

  test("旧 gateway 缺行 {found:false, state:null} → ok/absent(兼容)", async () => {
    const r = await clientWith(200, JSON.stringify({ found: false, state: null })).getDispatchState(ID);
    assert.equal(r.kind, "ok");
    assert.equal((r as { state: string }).state, "absent");
  });

  test("行存在 {found:true, state:'running'} → ok/running(不误判 absent)", async () => {
    const r = await clientWith(200, JSON.stringify({ found: true, state: "running" })).getDispatchState(ID);
    assert.equal(r.kind, "ok");
    assert.equal((r as { state: string }).state, "running");
  });

  test("行存在终态透传 outcome", async () => {
    const r = await clientWith(200, JSON.stringify({ found: true, state: "terminal", outcome: "completed" })).getDispatchState(ID);
    assert.equal(r.kind, "ok");
    assert.equal((r as { state: string; outcome?: string }).state, "terminal");
    assert.equal((r as { outcome?: string }).outcome, "completed");
  });

  test("真畸形 body(无 found、state 非法)→ error(不冒充 absent)", async () => {
    const r = await clientWith(200, JSON.stringify({ state: "garbage" })).getDispatchState(ID);
    assert.equal(r.kind, "error");
  });

  test("非 2xx → error(不推断 absent)", async () => {
    const r = await clientWith(500, "boom").getDispatchState(ID);
    assert.equal(r.kind, "error");
  });

  test("404(无 capability 端点)→ unreachable(保持 rejecting 重试,不推断)", async () => {
    const r = await clientWith(404, "not found").getDispatchState(ID);
    assert.equal(r.kind, "unreachable");
  });
});

describe('OCV5-121 cancel client fail-closed contract', () => {
  test('exact POST identity, shared nonce and deadline; repeated rejected proof', async () => {
    const client = makeContainerDispatchClient({
      bridgeSecret: 's'.repeat(32), timeoutMs: 321,
      resolveRunningEndpoint: async () => ({ host: '127.0.0.1', port: 8080, containerId: 7 }),
      transport: {
        post: async () => { throw new Error('unexpected post fallback') },
        request: async (method, _endpoint, path, headers, body, timeout) => {
          assert.equal(method, 'POST')
          assert.equal(path, '/internal/v3/turn-cancel-if-queued')
          assert.equal(timeout, 321)
          assert.equal(headers['x-openclaude-container-id'], '7')
          assert.equal(headers['x-openclaude-inbound-nonce']?.length, 43)
          assert.deepEqual(JSON.parse(body!), { userId: '42', sessionId: 'web-1',
            clientMessageId: 'cm-1', dispatchId: 'd-1', attemptNo: 1 })
          return { status: 200, bodyText: JSON.stringify({ applied: false, found: true,
            conflict: false, state: 'rejected', outcome: 'not_accepted' }) }
        },
      },
    })
    assert.deepEqual(await client.cancelIfQueued(ID), { kind: 'ok', state: 'rejected', outcome: 'not_accepted' })
  })
  test('404, conflict, malformed and lost response never prove cancellation', async () => {
    for (const [status, body] of [
      [404, '{}'], [409, '{}'], [500, '{}'], [200, 'null'],
      [200, '{"state":"rejected"}'],
      [200, '{"applied":true,"found":true,"conflict":false,"state":"running"}'],
      [200, '{"applied":false,"found":false,"conflict":false,"state":"rejected"}'],
    ] as const) assert.notEqual((await clientWith(status, body).cancelIfQueued(ID)).kind, 'ok')
    const client = makeContainerDispatchClient({
      bridgeSecret: 's'.repeat(32),
      resolveRunningEndpoint: async () => ({ host: '127.0.0.1', port: 8080, containerId: 7 }),
      transport: { post: async () => { throw new Error('deadline/lost response') } },
    })
    assert.equal((await client.cancelIfQueued(ID)).kind, 'unreachable')
  })
  test('running CAS loser and absent are not rejected proof', async () => {
    for (const state of ['running', 'recovery_pending', 'sink_staged', 'sink_stage_failed', 'terminal', 'absent']) {
      const result = await clientWith(200, JSON.stringify({ applied: false, conflict: false,
        found: state !== 'absent', state })).cancelIfQueued(ID)
      assert.equal(result.kind, 'ok')
      assert.equal((result as { state: string }).state, state)
    }
  })

  test('OCV5-194: rejectIfAbsent preserves tombstone inserted flag and userFailureCode without altering cancelIfQueued shape', async () => {
    const inserted = await clientWith(
      200,
      JSON.stringify({ inserted: true, state: 'rejected', outcome: 'not_accepted' }),
    ).rejectIfAbsent(ID)
    assert.deepEqual(inserted, {
      kind: 'ok',
      state: 'rejected',
      outcome: 'not_accepted',
      inserted: true,
    })
    const existing = await clientWith(
      200,
      JSON.stringify({
        inserted: false,
        state: 'rejected',
        outcome: 'not_accepted',
        userFailureCode: 'DURABLE_DISPATCH_UNAVAILABLE',
      }),
    ).rejectIfAbsent(ID)
    assert.deepEqual(existing, {
      kind: 'ok',
      state: 'rejected',
      outcome: 'not_accepted',
      userFailureCode: 'DURABLE_DISPATCH_UNAVAILABLE',
      inserted: false,
    })
  })
})
