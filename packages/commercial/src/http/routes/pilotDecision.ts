// No new unauthenticated surface. This adapter is private to the personal edition.
// Reuse the catalog/precheck/journal/settlement path, never a free proxy lane.
import { createHash } from 'node:crypto'
import { getPool } from '../../db/index.js'
import { scopeFromAuthz } from '../../auth/userModelAuthz.js'
import { selectOpenAiPlatformKey, OPENAI_PLATFORM_POOL_SERVICE } from '../../openai/openAiPlatformKey.js'
import { PILOT_DECISION_MODEL as model } from '../../platformDefaults.js'
import {
  GrokRunError, STUDIO_CODEX_DIRECTOR, makeGrokRunner, usageFromGrokVisionResponse,
  type AntigravityDirectorInput, type GrokRunner,
} from '../../grok/visionProxy.js'
import { authenticateActiveCommercialUser } from '../activeUserAuth.js'
import { extractBearer } from '../auth.js'
import { HttpError, readJsonBody, sendJson, isObj } from '../util.js'
import { enforceRateLimit, type CommercialHttpDeps, type RouteHandler } from './shared.js'
import { decision, parseProposal, buildPilotPrompt, pilotBounds, type Decision } from './pilotProtocol.js'

const unavailable = () => new HttpError(503,'PILOT_UNAVAILABLE','桌面决策服务暂不可用')
const upstreamFailed = () => new GrokRunError(502,'PILOT_UPSTREAM','invalid desktop response')
const keyFor = (uid: bigint) => selectOpenAiPlatformKey('desktop-pilot:'+uid,{
  env:{}, shouldQuery:s=>s===OPENAI_PLATFORM_POOL_SERVICE,
})

export async function runPilotModel(input:AntigravityDirectorInput,key:string,transport:typeof fetch=fetch) {
  if(!key || input.canonicalModel!==model||input.upstreamModel!==model) throw upstreamFailed()
  const content:object[]=[{type:'input_text',text:input.prompt}]
  if(input.image)content.push({type:'input_image',image_url:'data:'+input.image.mediaType+';base64,'+input.image.data,detail:'high'})
  input.signal?.throwIfAborted()
  const response=await transport('https://api.openai.com/v1/responses',{
    method:'POST',redirect:'error',signal:input.signal,
    headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
    body:JSON.stringify({model,store:false,reasoning:{effort:'low'},max_output_tokens:pilotBounds.output,
      text:{format:{type:'json_object'}},input:[{role:'user',content}]}),
  }).catch(()=>{throw upstreamFailed()})
  if(!response.ok){await response.body?.cancel().catch(()=>{});throw upstreamFailed()}
  const json:unknown=await response.json().catch(()=>null)
  const usage=usageFromGrokVisionResponse(json)
  if(!usage||!isObj(json)||json.model!==model||json.status!=='completed'||!Array.isArray(json.output))throw upstreamFailed()
  let text=''
  for(const item of json.output) {
    if(!isObj(item)||item.type==='reasoning')continue
    if(item.type!=='message'||!Array.isArray(item.content))throw upstreamFailed()
    for(const part of item.content){
      if(!isObj(part)||part.type!=='output_text'||typeof part.text!=='string')throw upstreamFailed()
      text+=part.text
    }
  }
  if(!text.trim())throw upstreamFailed()
  return {text,usage}
}

async function metered(deps:CommercialHttpDeps,uid:bigint):Promise<GrokRunner>{
  const {pricing,modelCatalog:catalog,preCheckRedis,loadUserModelAuthz}=deps
  if(!pricing||!catalog||!preCheckRedis||!loadUserModelAuthz||String(STUDIO_CODEX_DIRECTOR)!==model)throw unavailable()
  const snapshot=await catalog.assertFresh()
  const scope=scopeFromAuthz(uid,await loadUserModelAuthz(uid,snapshot.securityEpoch))
  if(!snapshot.canUseModel(scope,model))throw new HttpError(403,'PILOT_FORBIDDEN','当前账号无此模型权限')
  const d=snapshot.resolve(model)
  if(!d||!snapshot.billingPricingFor(model)||!d.capabilityProfile.supportsVision||
    !d.capabilityProfile.reasoning.supported.includes('low')||(d.upstreamModelId||model)!==model)throw unavailable()
  const key=await keyFor(uid)
  if(!key)throw unavailable()
  return makeGrokRunner({pricing,catalog,preCheckRedis,loadUserModelAuthz,getPool,desktopPilot:true,
    hasCodexDirectorAccount:async id=>id===uid,
    runCodexDirector:input=>runPilotModel(input,key),
  })
}
export function pilotRequestId(uid:bigint,x:Decision){
  return 'pilot-'+createHash('sha256').update([uid,x.task,x.rev,x.seq].join(':')).digest('hex')
}
export async function decide(uid:bigint,input:Decision,run:GrokRunner,signal:AbortSignal){
  const prompt=buildPilotPrompt(input)
  const start=Date.now()
  const answer=await run({
    userId:uid,containerId:null,billTo:'user',model,rateKey:'desktop-pilot:'+uid,
    requestId:pilotRequestId(uid,input),signal,prompt,
    ...(input.image?{image:{mediaType:'image/jpeg' as const,data:input.image}}:{}),
  })
  signal.throwIfAborted()
  if(answer.model!==model)throw unavailable()
  const u=answer.usage
  return {v:1,task:input.task,rev:input.rev,seq:input.seq,frame:input.frame,model,effort:'low',
    elapsedMs:Date.now()-start,proposal:parseProposal(answer.text,input),usage:{
      input:u.input_tokens+u.cache_read_input_tokens,output:u.output_tokens+u.reasoning_output_tokens,
      cached:u.cache_read_input_tokens,reasoning:u.reasoning_output_tokens,
    }}
}
export function pilotRoute(authorize=authenticateActiveCommercialUser,bind=metered):RouteHandler {
  return async(req,res,_ctx,deps)=>{
    if(!deps.isSelfhostV5)throw new HttpError(404,'NOT_FOUND','未开放')
    if(!extractBearer(req))throw new HttpError(401,'UNAUTHORIZED','请重新登录')
    const uid=BigInt((await authorize(req,deps.jwtSecret)).id)
    res.setHeader('Cache-Control','private, no-store')
    const abort=new AbortController()
    const onClose=()=>{ if(!res.writableEnded)abort.abort() }
    res.once('close',onClose)
    const signal=AbortSignal.any([abort.signal,AbortSignal.timeout(pilotBounds.timeout)])
    try{
      if(req.method==='GET'){
        await bind(deps,uid)
        sendJson(res,200,{v:1,model,effort:'low',vision:true,maxDecisions:pilotBounds.decisions})
        return
      }
      if(req.method!=='POST'||!req.headers['content-type']?.startsWith('application/json'))throw new HttpError(415,'INVALID_TYPE','需要 JSON')
      const input=decision.safeParse(await readJsonBody(req,pilotBounds.bytes))
      if(!input.success)throw new HttpError(400,'PILOT_INVALID','无效观察')
      await enforceRateLimit(deps,{scope:'pilot_decisions',max:pilotBounds.daily,windowSeconds:86400},String(uid))
      await enforceRateLimit(deps,{scope:'pilot_task',max:pilotBounds.decisions,windowSeconds:86400},uid+':'+input.data.task)
      signal.throwIfAborted()
      const run=await bind(deps,uid)
      signal.throwIfAborted()
      const result=await decide(uid,input.data,run,signal)
      if(!res.destroyed)sendJson(res,200,result)
    } catch(e) {
      if(res.destroyed)return
      if(signal.aborted)throw new HttpError(504,'PILOT_TIMEOUT','本次建议已超时')
      if(e instanceof HttpError)throw e
      if(e instanceof GrokRunError)throw new HttpError(e.status,e.code,'本次桌面规划未完成')
      throw unavailable()
    } finally { res.removeListener('close',onClose) }
  }
}
export const handlePilotDecision=pilotRoute()
