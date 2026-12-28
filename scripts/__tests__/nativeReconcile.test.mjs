// OCV5-1624: replay the same wire events against the production native handlers.
// These checks exercise state transitions, not the SDK, devices or the live relay.
import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import '../../apps/harmony/tests/user-notices.test.mjs'
import { test } from 'node:test'

const source = (file) => readFileSync(new URL(`../../apps/${file}`, import.meta.url), 'utf8')
function between(text, start, end) {
  const i = text.indexOf(start)
  const j = text.indexOf(end, i + start.length)
  assert.ok(i >= 0 && j > i, `Missing handler boundary: ${start}`)
  return text.slice(i, j)
}

const final = (id, reason = 'turn_completed', extra = {}) => ({
  type: 'outbound.message',
  peer: { id: 's', kind: 'dm' },
  isFinal: true,
  clientMessageId: id,
  blocks: [],
  ts: 100,
  meta: { reconcile: reason, clientMessageId: id },
  ...extra,
})
// B is already on screen with frame 7 applied. A is the old dispatch requested by hello.
const stale = [
  final('A'),
  final('A', 'interrupted', { frameSeq: 9 }),
  final('A', 'turn_state_unknown', { frameSeq: 11, isFinal: false }),
  final('A', 'turn_completed', { clientMessageId: undefined, frameSeq: 14 }),
  final('A', 'turn_completed', {
    meta: { reconcile: 'turn_completed', reconcileSource: 'tape_commit' },
  }),
]
const current = final('B')
const laterTape = final('B', 'turn_completed', {
  ts: 102,
  meta: { reconcile: 'turn_completed', reconcileSource: 'tape_commit' },
})
const missing = final(undefined)

function run(cmd, args, input) {
  const result = spawnSync(cmd, args, { input, encoding: 'utf8', timeout: 25000 })
  assert.equal(result.status, 0, String(result.error ?? result.stderr))
}

test('Harmony: late hello, interrupted and tape events preserve B; current, duplicate and legacy finals', () => {
  const text = source('harmony/entry/src/main/ets/net/ChatStreamController.ets')
  const method = between(
    text,
    '  private handleOutboundMessage(',
    '  private handlePermissionRequest(',
  )
  const safeStr = between(text, 'function safeStr(', 'function deriveWsUrl(')
  const isStreaming = `${between(text, '  isStreaming(sessionId:', '\n  }')}\n  }`
  const js = stripTypeScriptTypes(`${safeStr}\nclass Controller {\n${isStreaming}\n${method}\n}`)
  run(
    process.execPath,
    ['--input-type=module'],
    `
    import assert from 'node:assert/strict'
    ${js}
    function fixture() {
      const c = new Controller()
      c.streamingSessions = new Map([['s', true]])
      c.inFlightClientMsgIds = new Map([['s', 'B']])
      c.sessionFrameClientMsgId = new Map([['s', 'B']])
      c.sessionLastFrameSeq = new Map([['s', 7]])
      c.dirtySessions = new Map([['s', true]])
      c.dirtyMessageIds = new Map([['s', 'text-B']])
      c.rawAssistantTextMap = new Map([['text-B', 'writing']])
      c.lastReconcileKeys = new Map()
      c.acks = new Set(['B'])
      c.clearAckTimer = id => c.acks.delete(id)
      c.callbacks = []
      c.listener = {
        onTurnStatusChanged: id => c.callbacks.push('stop:' + id),
        onNeedFullHistoryReload: id => c.callbacks.push('reload:' + id)
      }
      return c
    }
    const c = fixture()
    for (const frame of ${JSON.stringify(stale)}) {
      c.handleOutboundMessage('s', frame)
      assert.equal(c.streamingSessions.get('s'), true)
      assert.equal(c.inFlightClientMsgIds.get('s'), 'B')
      assert.equal(c.sessionLastFrameSeq.get('s'), 7)
      assert.equal(c.sessionFrameClientMsgId.get('s'), 'B')
      assert.equal(c.acks.has('B'), true)
      assert.equal(c.dirtySessions.get('s'), true)
      assert.equal(c.dirtyMessageIds.get('s'), 'text-B')
      assert.equal(c.rawAssistantTextMap.get('text-B'), 'writing')
      assert.deepEqual(c.callbacks, [])
    }
    const current = ${JSON.stringify(current)}
    c.handleOutboundMessage('s', current)
    c.handleOutboundMessage('s', current)
    assert.equal(c.streamingSessions.get('s'), false)
    assert.equal(c.inFlightClientMsgIds.has('s'), false)
    assert.equal(c.acks.has('B'), false)
    assert.deepEqual(c.callbacks, ['stop:s', 'reload:s'])
    c.handleOutboundMessage('s', ${JSON.stringify(laterTape)})
    assert.equal(c.callbacks.filter(e => e === 'reload:s').length, 2)
    const old = fixture()
    old.handleOutboundMessage('s', ${JSON.stringify(missing)})
    assert.equal(old.streamingSessions.get('s'), false)
    assert.equal(old.acks.has('B'), false)
    assert.deepEqual(old.callbacks, ['stop:s', 'reload:s'])
  `,
  )
})

test('Android: same frames before frameSeq/ACK mutation (JDK 11+ source launcher)', (t) => {
  const jdk = spawnSync('java', ['-version'], { encoding: 'utf8' })
  if (jdk.error?.code === 'ENOENT' && !process.env.CI)
    return t.skip('JDK unavailable; Android not verified')
  assert.equal(jdk.status, 0, 'Install a JDK to run the Android replay')
  const text = source('android/src/com/clarvy/android/net/ChatStreamController.java')
  const handler = between(
    text,
    '    private void handleOutboundMessage(',
    '        long frameTs = obj.optLong(',
  )
  const opt = between(
    text,
    '    private static String optStr(',
    '    private static String truncate(',
  )
  const wire = (f) =>
    `new JSONObject("${f.clientMessageId ?? ''}", "${f.meta.clientMessageId ?? ''}", "${f.meta.reconcile}", "${f.meta.reconcileSource ?? ''}", ${f.frameSeq ?? 0}, ${f.ts}, ${f.isFinal})`
  const dir = mkdtempSync(join(tmpdir(), 'native-reconcile-'))
  try {
    const path = join(dir, 'Replay.java')
    writeFileSync(
      path,
      `
      import java.util.*;
      class Replay {
        static class JSONArray { int length() { return 0; } }
        static class JSONObject extends HashMap<String,Object> {
          static final Object NULL = new Object();
          JSONObject() {}
          JSONObject(String id, String metaId, String reason, String source, long seq, long ts, boolean isFinal) {
            JSONObject meta = new JSONObject();
            meta.put("clientMessageId", metaId); meta.put("reconcile", reason);
            meta.put("reconcileSource", source);
            put("meta", meta); put("clientMessageId", id); put("frameSeq", seq); put("ts", ts);
            put("isFinal", isFinal); put("blocks", new JSONArray());
          }
          boolean isNull(String key) { return get(key) == null; }
          Object opt(String key) { return get(key); }
          long optLong(String key, long def) { return (long)getOrDefault(key, def); }
          boolean optBoolean(String key, boolean def) { return (boolean)getOrDefault(key, def); }
          JSONArray optJSONArray(String key) { return (JSONArray)get(key); }
          JSONObject optJSONObject(String key) { return (JSONObject)get(key); }
        }
        static class SessionStreamState {
          boolean streaming = true;
          String inFlightClientMessageId = "B", lastTurnClientMessageId = "B", lastReconcileKey = "";
          long lastFrameSeq = 7, thinkingStartAtMs = 1;
          Object currentAssistant = new Object();
          StringBuilder rawAssistantText = new StringBuilder("writing"), rawThinkingText = new StringBuilder("thinking");
        }
        final SessionStreamState state = new SessionStreamState();
        SessionStreamState getOrCreateSessionState(String id) { return state; }
        boolean bAck = true;
        int flushes, reloads, stops, updates;
        void cancelAckTimer(String id) { if ("B".equals(id)) bAck = false; }
        void cancelPendingDeltaFlush() { flushes++; }
        void notifyTurnStatusChanged(String id, String s, String detail) { stops++; }
        void notifyMessagesUpdated(String id, SessionStreamState st) { updates++; }
        void notifyNeedFullHistoryReload(String id) { reloads++; }
        ${opt}
        ${handler}
          throw new AssertionError("unexpected fallthrough into ordinary frame processing");
        }
        void check(boolean ok, String why) { if (!ok) throw new AssertionError(why); }
        void replay() {
          for (JSONObject frame : new JSONObject[]{${stale.map(wire).join(',')}}) {
            handleOutboundMessage("s", frame);
            check(state.streaming && state.inFlightClientMessageId.equals("B"), "B lost ownership");
            check(state.lastFrameSeq == 7 && state.lastTurnClientMessageId.equals("B"), "B lost cursor");
            check(state.currentAssistant != null && state.rawAssistantText.toString().equals("writing")
              && state.rawThinkingText.toString().equals("thinking") && state.thinkingStartAtMs == 1, "B lost buffers");
            check(bAck && reloads + stops + updates + flushes == 0, "A affected B timers or callbacks");
          }
          JSONObject b = ${wire(current)};
          handleOutboundMessage("s", b);
          handleOutboundMessage("s", b);
          check(!state.streaming && state.inFlightClientMessageId.isEmpty() && !bAck, "B did not close");
          check(reloads == 1 && stops == 1 && updates == 1 && flushes == 1, "B closed twice");
          handleOutboundMessage("s", ${wire(laterTape)});
          check(reloads == 2, "later tape refresh was swallowed");
          Replay legacy = new Replay();
          legacy.handleOutboundMessage("s", ${wire(missing)});
          check(!legacy.state.streaming && legacy.reloads == 1 && !legacy.bAck, "legacy frame dropped");
        }
        public static void main(String[] args) { new Replay().replay(); }
      }
    `,
    )
    run('java', [path])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Android: rendering, admission delays, callback ownership and completion previews', (t) => {
  const jdk = spawnSync('javac', ['-version'], { encoding: 'utf8' })
  if (jdk.error?.code === 'ENOENT' && !process.env.CI)
    return t.skip('JDK unavailable; Android presentation not verified')
  assert.equal(jdk.status, 0, 'Install a JDK to run the Android presentation tests')
  run('python3', ['-B', fileURLToPath(new URL('../../apps/android/tests/test_turn_presentation.py', import.meta.url))])
})
