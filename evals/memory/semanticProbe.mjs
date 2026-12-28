// Controlled diagnostic only. The optional cloud arm is bound to a reviewed,
// synthetic fixture. Never reads user records or accepts arbitrary inputs.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { getEmbeddingProvider } from '@openclaude/storage'
import { loadLocalOnnxEmbedder } from '../../packages/mcp-memory/src/markdownHybridIndex.js'
import { selectTurnFile } from '../../packages/gateway/src/turnSemantic.js'

const bytes = await readFile(new URL('holdout2.json', import.meta.url))
assert.equal(createHash('sha256').update(bytes).digest('hex'),
  'cdb8cb178da22369fdbd5583103b43e42040182d1a7e9211ab8d1129fdc3e848')
const {pairs, near, unrelated} = JSON.parse(bytes)
const rows = pairs.map(([title,hook],i) => ({file:String(i),title,hook,rank:0}))
const documents = rows.map(r => [r.title,r.hook].join('\n'))
const groups = { direct:pairs.map(p => p[2]), paraphrase:pairs.map(p => p[3]), near, unrelated }
const questions = Object.values(groups).flat()
assert.equal(documents.length + questions.length,72)
const cloud = process.argv.includes('--approved-gemini')
const model = cloud ? getEmbeddingProvider() : await loadLocalOnnxEmbedder({}, {OPENCLAUDE_QMD_WARM_EMBED:'0',
  OPENCLAUDE_QMD_MODEL_DIR:process.env.OPENCLAUDE_QMD_MODEL_DIR})
assert.ok(model)
if (cloud) {
  assert.equal(model.providerId,'gemini')
  assert.equal(model.modelId,'gemini-embedding-2')
  assert.equal(model.dimensions,1536)
}
function norm(v) {
  assert.equal(v.length, model.dimensions)
  const n=Math.hypot(...v)
  assert.ok(n>0 && Number.isFinite(n))
  return Float32Array.from(v,x=>x/n)
}
async function embed(batch,kind){
  const vectors=await model.embed(batch,kind)
  assert.equal(vectors.length,batch.length)
  return vectors.map(norm)
}
try {
  const docs=await embed(documents,'document')
  const queries=await embed(questions,'query')
  let at=0
  for (const [group,texts] of Object.entries(groups)){
    const positive=group==='direct'||group==='paraphrase'
    let nearest=0
    let admitted=0
    let correct=0
    const maxima=[]
    for (const [i,text] of texts.entries()){
      const q=queries[at++]
      const scores=docs.map(v=>v.reduce((sum,value,j)=>sum+value*q[j],0))
      const max=Math.max(...scores)
      maxima.push(max)
      if(positive && scores.indexOf(max)===i) nearest++
      // No threshold transfer across vector spaces.
      if(!cloud){
        const selected=selectTurnFile(text,rows,scores)
        if(selected!==undefined) admitted++
        if(positive && selected===String(i)) correct++
      }
    }
    maxima.sort((a,b)=>a-b)
    console.log(JSON.stringify({ model:cloud?'gemini-embedding-2':'local-e5',group,n:texts.length,
      nearest:positive?nearest:null,admitted:cloud?null:admitted,correct:!cloud&&positive?correct:null,
      medianBest:Number(maxima[Math.floor(maxima.length/2)].toFixed(4)) }))
  }
} catch {
  console.error('Embedding diagnostic incomplete. No automatic retry or model switch.')
  process.exitCode=1
}
