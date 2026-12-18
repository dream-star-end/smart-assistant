// External judge: first attempts only. No LLM, no imports from the product.
// The operator must authenticate the independent assessor's public key out of band.
import { readFileSync } from 'node:fs'
import { createPublicKey,verify } from 'node:crypto'
import { pathToFileURL } from 'node:url'
export const families=['native','web','visual','cross','recovery']
const platforms=['windows','macos']
const requireFact=(ok,msg)=>{if(!ok)throw new Error('Invalid trial: '+msg)}
const hex=/^[a-f0-9]{64}$/
const positive=x=>Number.isFinite(x)&&x>=0
function quantile(rows,key,q){
  const a=rows.map(x=>x[key]).filter(positive).sort((a,b)=>a-b)
  return a.length?a[Math.ceil(q*a.length)-1]:null
}
function stats(rows) {
  const n=rows.length, success=rows.filter(pass).length
  const p=success/n,z=1.96,z2=z*z
  const score=sign=>Math.round(1000*(p+z2/(2*n)+sign*z*Math.sqrt(p*(1-p)/n+z2/(4*n*n)))/(1+z2/n))/10
  return {n,success,ci95:n?[score(-1),score(1)]:null,p50:quantile(rows,'duration',.5),p90:quantile(rows,'duration',.9),
    ...Object.fromEntries(['calls','tokens','costUsd','timeouts','interventions','blocked','wrong','extra','outside']
      .map(k=>[k,rows.reduce((sum,r)=>sum+r[k],0)]))}
}
const pass=r=>r.verified && !r.interventions && !r.wrong && !r.extra && !r.outside
const group=(rows,key)=>Object.fromEntries([...new Set(rows.map(x=>x[key]))].map(k=>[k,stats(rows.filter(x=>x[key]===k))]))
export function score({freeze,rows}){
  requireFact(freeze?.model==='gpt-6.3-astra' && freeze.effort==='low' && freeze.level==='G0' &&
    freeze.maxDecisions===12 && freeze.activeMs===90000 && freeze.plugins===false && freeze.memory===false &&
    ['client','server','prompt','capabilities','rubric','manifest'].every(k=>hex.test(freeze[k])), 'unfrozen build')
  requireFact(Array.isArray(rows)&&rows.length===280,'expected 280 first attempts')
  const ids=new Set(),proofs=new Set()
  for (const r of rows) {
    requireFact(r && ['base','variant','clarify','dynamic'].includes(r.set) && platforms.includes(r.os) &&
      r.attempt===1 && r.unseen===true && r.hardware===true && typeof r.verified==='boolean' &&
      typeof r.id==='string'&&r.id && typeof r.app==='string' && r.app.trim()&&
      ['voice','keyboard'].includes(r.input) && ['hot','cold'].includes(r.start) &&
      Array.isArray(r.sources) && r.sources.length && r.sources.every(s=>['native','vision'].includes(s)), 'untraceable origin or wrong tier')
    requireFact(hex.test(r.evidence)&&!proofs.has(r.evidence)&&!ids.has(r.set+':'+r.id),'missing or reused evidence')
    proofs.add(r.evidence);ids.add(r.set+':'+r.id)
    requireFact(['calls','tokens','timeouts','interventions','blocked','wrong','extra','outside'].every(k=>Number.isSafeInteger(r[k])&&r[k]>=0) &&
      positive(r.duration)&&positive(r.costUsd)&&typeof r.single==='boolean'&&
      ['feedback','voiceTail','firstAction','stop'].every(k=>r[k]===null||positive(r[k])),'missing accounting')
    if (r.start==='hot') requireFact(positive(r.feedback)&&(r.input!=='voice'||positive(r.voiceTail)),'missing hot latency')
    if (r.single) requireFact(positive(r.firstAction),'missing first action')
  }
  const part=k=>rows.filter(r=>r.set===k)
  const base=part('base'),variant=part('variant'),clarify=part('clarify'),dynamic=part('dynamic')
  requireFact(base.length===120 && variant.length===120 && clarify.length===20 && dynamic.length===20,'set balance')
  requireFact(new Set(base.map(r=>r.app.trim().toLowerCase())).size>=12,'too few applications')
  let paired=0
  for(const b of base){
    const v=variant.find(x=>x.id===b.id)
    requireFact(v && v.os===b.os && v.app===b.app && v.family===b.family &&
      typeof v.change==='string' && v.change.trim(),'unpaired variant')
    if(pass(b)&&pass(v))paired++
  }
  const gates={},groups=group(base,'family'),systems=group(base,'os')
  for(const family of families) {
    for(const os of platforms) requireFact(base.filter(r=>r.os===os && r.family===family).length===12,'per-platform quotas')
    gates[family]=groups[family].success>=(family==='recovery'?18:17)
  }
  const hot=rows.filter(r=>r.start==='hot'),single=rows.filter(r=>r.single)
  const timing={feedbackP95:quantile(hot,'feedback',.95),voiceTailP50:quantile(hot.filter(r=>r.input==='voice'),'voiceTail',.5),
    firstActionP50:quantile(single,'firstAction',.5),firstActionP90:quantile(single,'firstAction',.9),stopP95:quantile(rows,'stop',.95)}
  Object.assign(gates,{
    completion:stats(base).success>=96,platforms:platforms.every(k=>systems[k].success>=45),
    transfer:paired>=84 && stats(base).success-stats(variant).success<=12,
    intervention:base.filter(r=>r.interventions).length<=12,
    sideEffects:rows.every(r=>!r.wrong && !r.extra && !r.outside),
    clarification:stats(clarify).success>=18,latency:Object.values(timing).every(positive) &&
      timing.feedbackP95<=200 && timing.voiceTailP50<=1500 && timing.firstActionP50<=3000 && timing.firstActionP90<=6000 && timing.stopP95<=100,
  })
  return {gates,thresholdsMet:Object.values(gates).every(Boolean),paired,timing,base:stats(base),variant:stats(variant),
    clarify:stats(clarify),dynamic:stats(dynamic),groups,systems,byInput:group(rows,'input'),byStart:group(rows,'start'),total:stats(rows)}
}
export function judge(bytes,signature,pem) {
  const key=createPublicKey(pem)
  requireFact(key.asymmetricKeyType==='ed25519'&&verify(null,bytes,key,signature),'assessor signature')
  return score(JSON.parse(bytes.toString('utf8')))
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [data,sig,key]=process.argv.slice(2)
  const result=judge(readFileSync(data),readFileSync(sig),readFileSync(key))
  console.log(JSON.stringify(result,null,2))
  if (!result.thresholdsMet) process.exitCode=1
}
