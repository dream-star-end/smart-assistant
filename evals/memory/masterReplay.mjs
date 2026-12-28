import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Optional full traversal of disposable PostgreSQL → proof HTTP → isolated
// SQLite → local E5. Identity is a fixture, all other adapters are actual.
export async function replay(db) {
  const home = await mkdtemp(join(tmpdir(), 'memory-proof-offline-'))
  const key = 'agent:main:webchat:dm:'
  Object.assign(process.env, { HOME:home, OPENCLAUDE_HOME:home, OC_MEMORY_POLICY_HOME:home,
    OPENCLAUDE_SESSION_KEY:`${key}now`, OC_USER_ID:'17', OC_MANAGED_AGENT_RUNTIME:'1',
    OPENCLAUDE_QMD_WARM_EMBED:'0', OPENCLAUDE_PROJECT_ID:'board' })
  const storage = await import('@openclaude/storage')
  assert.equal(storage.paths.home,home)
  const {makeInternalAssistantSessionsHandler} = await import('../../packages/commercial/src/http/internalAssistantSessions.js')
  const {makeSessionProofReader} = await import('../../packages/commercial/src/db/sessions/pgMemoryProof.js')
  const {handleSessionSearch} = await import('../../packages/mcp-memory/src/memoryTools.js')
  const {loadLocalOnnxEmbedder} = await import('../../packages/mcp-memory/src/markdownHybridIndex.js')
  const listener = makeInternalAssistantSessionsHandler({
    readMemoryProof:makeSessionProofReader(db),
    verify:async req => {
      assert.equal(req.headers.authorization,'Bearer fixture')
      return { userId:17 }
    },
  })
  let calls = 0
  const server = createServer((req,res) => {
    calls++
    return listener(req,res,{hostUuid:'isolated',boundIp:'127.0.0.1'})
  })
  try {
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
    const env = { ...process.env, OPENCLAUDE_V3_MASTER_BASE_URL:`http://127.0.0.1:${server.address().port}`,
      OPENCLAUDE_V3_CONTAINER_TOKEN_FILE:'', OPENCLAUDE_V3_CONTAINER_TOKEN:'fixture' }
    await db.query('UPDATE chat_projects SET archived_at=NULL')
    const model=await loadLocalOnnxEmbedder()
    assert.ok(model?.modelId.startsWith('local-onnx:multilingual-e5'))
    await model.embed(['offline warmup'],'query')
    const ctx={agentId:'main',pendingEmbeds:new Map(),embeddingProvider:null,sessionEnv:env,sessionEmbedder:model}
    const cases = [
      ['travel','乘飞机时优先选靠走道的位置，不坐最后一排。','值机选座喜欢哪个座位？'],
      ['room','住酒店时要安静，尽量远离电梯。','订旅馆时希望房间在哪儿？'],
      ['expense','差旅报销要附发票和行程单。','出差的费用怎么交给财务？'],
      ['chart','数据可视化首选蓝灰色，不用红绿对比。','画趋势图用什么颜色？'],
    ]
    for (const [id,text] of [...cases,['decoy',cases[2][1]]]) {
      await db.query('INSERT INTO client_sessions(id,user_id,agent_id,project_id,messages) VALUES ($1,$2,$3,$4,$5)',
        [id,'c:17','main',id==='decoy'?'chat2':'chat',JSON.stringify([{role:'user',text}])])
      await storage.upsertSessionMeta({ id:key+id,agentId:'main',peerId:id,channel:'webchat',
        title:id, startedAt:1,lastAt:2,turnCount:1,totalCostUSD:0 })
      await storage.indexTurn(key+id,1,text,'')
    }
    const local=await storage.getSessionsDb()
    assert.equal(local.prepare('SELECT COUNT(*) FROM client_sessions').pluck().get(),0)
    const rows=()=>local.prepare('SELECT COUNT(*) FROM session_local_vectors').pluck().get()
    await storage.writeMemoryTurnPolicy(`${key}now`,{allowed:true, reason:'explicit_continuity'})
    let correct=0
    for (const [id,,query] of cases) {
      const r=await handleSessionSearch(ctx,{query})
      const t=r.telemetry
      assert.notEqual(t?.topMatchKey,`${key}decoy`)
      if(t?.retrievalMode==='semantic' && t?.topMatchKey===key+id) correct++
    }
    assert.equal(rows(),4)
    assert.ok(correct>0)
    assert.equal(calls,8)
    await db.query("UPDATE client_sessions SET deleted_at=4 WHERE id='expense'")
    const removed=await handleSessionSearch(ctx,{query:cases[2][2]})
    assert.notEqual(removed.telemetry?.topMatchKey,`${key}expense`)
    assert.equal(rows(),3)
    await storage.writeMemoryTurnPolicy(`${key}now`,{allowed:false, reason:'explicit_ignore'})
    assert.equal((await handleSessionSearch(ctx,{query:cases[0][2]})).isError,true)
    assert.equal(calls,10)
    console.log('OK · local proof replay', JSON.stringify({correct,trials:cases.length,calls,remaining:rows()}))
  } finally {
    server.close()
    server.closeAllConnections()
    await storage.closeSessionsDb()
    await rm(home,{recursive:true,force:true})
  }
}
