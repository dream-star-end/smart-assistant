import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { DelegateJobSnapshot } from '../../delegateJobs.js'
import { AssistantCallbackInbox } from '../callbackInbox.js'
import { AssistantOperations } from '../operations.js'
import { DecisionRouter } from '../decisionRouter.js'
import { sendJobId, type Proof } from '../receiptLedger.js'

test('crash after effect: only authenticated proofs repair missing receipts, never replay transport',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'proof-'))
  const path=join(dir,'test.db')
  let box=new AssistantCallbackInbox(path)
  t.after(()=>{box.close();rmSync(dir,{recursive:true,force:true})})
  const uid='3'
  const target={sessionId:'web-session',agentId:'main'}
  const reserve=(operationId:string)=>box.upsertOperation({operationId,userId:uid,requestHash:operationId,
    jobId:'',agentId:'',status:'queued'})
  const parent='agent:main:webchat:dm:web-session'
  const decision=await new DecisionRouter({enabled:false}).route({goal:'核对'})
  reserve('legacy')
  reserve('send')
  reserve('work')
  box.receipts.expectSend(uid,'send',target)
  box.receipts.expectDelegate(uid,'work',parent,decision)
  box.close()
  box=new AssistantCallbackInbox(path)
  const at=Date.now()+16*60000
  const job=sendJobId(uid,target.sessionId,'send')
  let proof:Proof='unknown'
  let owner='4'
  let reads=0
  const ports={
    read:async(session:string,id:string)=>{reads++;assert.equal(session,target.sessionId);assert.equal(id,job);return proof},
    lookup:(op:string)=>({id:'worker',agentId:decision.targetAgentId,callback:'origin-inject',createdAt:at-1,
      parentSessionKey:parent,idempotencyKey:op,callbackOriginUserId:owner} as DelegateJobSnapshot),
    stop:()=>false,active:()=>false,
  }
  await box.receipts.reconcile(uid,at,ports)
  const initial=box.receipts.snapshot(uid,at)
  assert.equal(initial.unresolved,3)
  assert.equal(box.receipts.snapshot('4',at).unresolved,0)
  assert.equal(box.getOperation('work')?.jobId,'')
  const old=initial.receipts.find(r=>r.label.startsWith('历史'))!
  assert.equal(old.historical,true)
  assert.equal(initial.receipts.at(-1)?.key, old.key)
  assert.equal(initial.receipts[0].historical, undefined)
  assert.equal(box.receipts.review('4',old.key,at),false)
  assert.equal(box.receipts.review(uid,old.key,at),true)
  owner='3'
  proof='pending'
  await box.receipts.reconcile(uid,at+1,ports)
  assert.equal(reads,1)
  await box.receipts.reconcile(uid,at+300001,ports)
  assert.equal(box.getOperation('work')?.jobId,'worker')
  assert.equal(box.getOperation('send')?.jobId,job)
  assert.equal(box.receipts.snapshot(uid,at).delivered,0)
  assert.equal(box.receipts.snapshot(uid,at).routing[0].model,decision.recommendedModel)
  proof='completed'
  await box.receipts.reconcile(uid,at+1000000,ports)
  assert.equal(box.receipts.snapshot(uid,at+1000000).delivered,1)
  assert.equal(box.receipts.snapshot(uid,at+1000000).unresolved,0)
  assert.equal(box.getOperation('legacy')?.jobId,'')
  const {reconcileOrphanOperations} = await import('../runtime.js')
  const later=at+2000000
  assert.equal(reconcileOrphanOperations(box,{userId:uid,liveJobIds:new Set(),now:later}),0)
  assert.equal(box.getOperation('work')?.status,'running')
  assert.equal(box.receipts.snapshot(uid,later).unresolved,1)
  assert.equal(box.callbackForJob(uid,'worker'),undefined)
  box.updateOperationStatus('worker','completed')
  assert.equal(box.receipts.snapshot(uid,later).unresolved,0)
})

test('history acknowledgement preserves idempotency; unknown execution cannot be retried',async t=>{
  const box=new AssistantCallbackInbox(':memory:')
  t.after(()=>box.close())
  const ops=new AssistantOperations(box)
  let calls=0
  const send=()=>ops.run('3','key',['same'],async()=>{
    calls++
    box.receipts.expectSend('3','key',{sessionId:'web-sid',agentId:'main'})
    throw Error('lost response')
  })
  await assert.rejects(send(),/lost response/)
  const now=Date.now()+1000000
  await box.receipts.reconcile('3',now,{stop:()=>false,active:()=>false,read:async()=>'unknown',lookup:()=>undefined})
  const item=box.receipts.snapshot('3',now).receipts[0]
  assert.ok(box.receipts.review('3',item.key,now))
  await assert.rejects(send(),/ASSISTANT_OPERATION_PENDING/)
  assert.equal(calls,1)
  await box.receipts.reconcile('3',now+300001,{stop:()=>false,active:()=>false,read:async()=>'interrupted',lookup:()=>undefined})
  assert.match(box.receipts.snapshot('3',now).receipts[0].detail,/中断/)
  assert.equal(calls,1)
})
