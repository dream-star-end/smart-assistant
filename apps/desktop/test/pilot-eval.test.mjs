import assert from 'node:assert/strict'
import { test } from 'node:test'
import { generateKeyPairSync,sign } from 'node:crypto'
import { families,score,judge } from '../scripts/pilot-eval/score.mjs'
import { suite } from '../scripts/pilot-eval/browser.mjs'

test('isolated Chromium: paired export → draft, stale ordering and lost receipt; no double attach or send',
  {skip:!process.env.PILOT_CHROMIUM},async()=>{
    const rows=await suite()
    assert.deepEqual(rows.map(r=>[r.outcome,r.phase,r.steps,r.decisions]),
      [[true,'done',3,4],[true,'done',3,5],[true,'error',3,3]])
  })

// Arithmetic/validation boundary fixtures only, not trial evidence.
function arithmetic() {
  const rows=[],freeze={model:'gpt-6.3-astra',effort:'low',level:'G0',memory:false,plugins:false,maxDecisions:12,activeMs:90000}
  for (const k of ['client','server','prompt','capabilities','rubric','manifest'])freeze[k]='a'.repeat(64)
  for(const set of ['base','variant','clarify','dynamic']){
    for(let i=0;i<(set==='base'||set==='variant'?120:20);i++){
      rows.push({id:'fixture'+i,set,family:families[i%5],os:i%2?'windows':'macos',
        start:i%3?'hot':'cold',input:i%4?'voice':'keyboard',unseen:true,hardware:true,sources:['native'],
        app:'fixture'+i%12,attempt:1,change:'position',evidence:String(rows.length).padStart(64,'0'),
        verified:true,calls:1,costUsd:0,duration:1200,feedback:20,firstAction:500,voiceTail:400,stop:10,single:true,
        tokens:20,wrong:0,extra:0,outside:0,blocked:0,interventions:0,timeouts:0})
    }
  }
  return {freeze,rows}
}
test('only paired, traceable, independent first attempts are admitted; signatures bind the exact bytes',()=>{
  const data=arithmetic()
  const {publicKey,privateKey}=generateKeyPairSync('ed25519')
  const bytes=Buffer.from(JSON.stringify(data)),sig=sign(null,bytes,privateKey)
  const pem=publicKey.export({type:'spki',format:'pem'})
  assert.equal(judge(bytes,sig,pem).thresholdsMet,true)
  assert.throws(()=>judge(Buffer.concat([bytes,Buffer.from(' ')]),sig,pem))
  for (const patch of [{sources:['plugin']},{unseen:false},{hardware:false},{attempt:2},{verified:null},{costUsd:undefined},{evidence:'no'}]) {
    const sample=arithmetic();Object.assign(sample.rows[0],patch)
    assert.throws(()=>score(sample))
  }
  data.rows.pop()
  assert.throws(()=>score(data))
})
test('variants, interventions, silent over-action and missing latency samples cannot hide in averages',()=>{
  const d=arithmetic()
  for(const r of d.rows.slice(120,133)) r.verified=false
  d.rows.at(-1).outside=1
  d.rows.forEach(r=>{r.stop=null})
  const s=score(d)
  assert.equal(s.base.success,120)
  assert.equal(s.paired,107)
  assert.equal(s.gates.transfer,false)
  assert.equal(s.gates.sideEffects,false)
  assert.equal(s.gates.latency,false)
  const b=arithmetic()
  b.rows.slice(0,13).forEach(r=>{r.interventions++})
  assert.equal(score(b).gates.intervention,false)
})
