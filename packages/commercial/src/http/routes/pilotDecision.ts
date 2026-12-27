// No new unauthenticated surface. Enabled for both commercial and personal editions (opt-out via deps.pilotEnabled === false).
// Reuse the catalog/precheck/journal/settlement path, never a free proxy lane.
import { makeGrokRunner } from '../../grok/application.js'
import { createHash } from 'node:crypto'
import { loadConfig } from '../../config.js'
import { createAntigravityDirectorAdapter } from '../proxy/antigravityDirectorAdapter.js'
import { getPool } from '../../db/index.js'
import { scopeFromAuthz } from '../../auth/userModelAuthz.js'
import { selectOpenAiPlatformKey, OPENAI_PLATFORM_POOL_SERVICE } from '../../openai/openAiPlatformKey.js'
import { PILOT_DECISION_MODEL as model } from '../../platformDefaults.js'
import {
  GrokRunError, STUDIO_CODEX_DIRECTOR, usageFromGrokVisionResponse,
  type AntigravityDirectorInput, type GrokRunner,
} from '../../grok/visionProxy.js'
import { authenticateActiveCommercialUser } from '../activeUserAuth.js'
import { extractBearer } from '../auth.js'
import { HttpError, readJsonBody, sendJson, isObj } from '../util.js'
import { enforceRateLimit, type CommercialHttpDeps, type RouteHandler } from './shared.js'
import { decision, parseProposal, buildPilotPrompt, pilotBounds, pilotModel, pilotModelPolicy, type PilotModel, type Decision } from './pilotProtocol.js'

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

async function metered(deps:CommercialHttpDeps,uid:bigint,selected:PilotModel):Promise<GrokRunner>{
  const {pricing,modelCatalog:catalog,preCheckRedis,loadUserModelAuthz}=deps
  if(!pricing||!catalog||!preCheckRedis||!loadUserModelAuthz)throw unavailable()
  const snapshot=await catalog.assertFresh()
  const scope=scopeFromAuthz(uid,await loadUserModelAuthz(uid,snapshot.securityEpoch))
  if(!snapshot.canUseModel(scope,selected))throw new HttpError(403,'PILOT_FORBIDDEN','当前账号无此模型权限')
  const d=snapshot.resolve(selected)
  if(!d || d.canonicalModel!==selected || !snapshot.billingPricingFor(selected) ||
    !d.capabilityProfile.supportsVision || !d.capabilityProfile.reasoning.supported.includes('low'))throw unavailable()
  const route=pilotModelPolicy(selected)
  if(d.engine!==route.engine)throw unavailable()
  if(route.transport==='local-director'){
    if(d.placement!=='local')throw unavailable()
    const adapter=createAntigravityDirectorAdapter({
      clientSecret:()=>loadConfig().OC_ANTIGRAVITY_OAUTH_CLIENT_SECRET ?? '',
      desktopPilot:{userId:uid,maxTokens:pilotBounds.output},
    })
    if(!await adapter.hasAntigravityDirectorAccount(selected))throw unavailable()
    return makeGrokRunner({pricing,catalog,preCheckRedis,loadUserModelAuthz,getPool,desktopPilot:true,...adapter})
  }
  if(String(STUDIO_CODEX_DIRECTOR)!==model||(d.upstreamModelId||model)!==model)throw unavailable()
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
  const selected=input.model ?? model
  const prompt=buildPilotPrompt(input)
  const start=Date.now()
  let validated: ReturnType<typeof parseProposal> | undefined
  const answer=await run({
    userId:uid,containerId:null,billTo:'user',model:selected,rateKey:'desktop-pilot:'+uid,
    requestId:pilotRequestId(uid,input),signal,prompt,
    ...(input.image?{image:{mediaType:'image/jpeg' as const,data:input.image}}:{}),
    validateResult: ({ text, model: returnedModel }) => {
      signal.throwIfAborted()
      if (returnedModel !== selected) throw unavailable()
      validated = parseProposal(text, input)
    },
  })
  signal.throwIfAborted()
  if(answer.model!==selected)throw unavailable()
  const proposal = validated ?? parseProposal(answer.text, input)
  const u=answer.usage
  return {v:1,task:input.task,rev:input.rev,seq:input.seq,frame:input.frame,model:selected,effort:'low',
    elapsedMs:Date.now()-start,proposal,usage:{
      input:u.input_tokens+u.cache_read_input_tokens,output:u.output_tokens+u.reasoning_output_tokens,
      cached:u.cache_read_input_tokens,reasoning:u.reasoning_output_tokens,
    }}
}
export function pilotRoute(authorize=authenticateActiveCommercialUser,bind=metered):RouteHandler {
  return async(req,res,_ctx,deps)=>{
    if(deps.pilotEnabled===false)throw new HttpError(404,'NOT_FOUND','未开放')
    if(!extractBearer(req))throw new HttpError(401,'UNAUTHORIZED','请重新登录')
    const uid=BigInt((await authorize(req,deps.jwtSecret)).id)
    res.setHeader('Cache-Control','private, no-store')
    const abort=new AbortController()
    const onClose=()=>{ if(!res.writableEnded)abort.abort() }
    res.once('close',onClose)
    const signal=AbortSignal.any([abort.signal,AbortSignal.timeout(pilotBounds.timeout)])
    try{
      // Legacy v1 sends neither selector and continues to get Astra Low.
      const params=new URL(req.url ?? '/', 'http://localhost').searchParams
      const choices=params.getAll('model')
      if(choices.length>1 || (choices.length && req.method!=='GET')){
        throw new HttpError(400,'PILOT_INVALID','无效模型选择')
      }
      if(req.method==='GET'){
        const selected=pilotModel.safeParse(choices[0] ?? model)
        if(!selected.success)throw new HttpError(400,'PILOT_INVALID','无效模型选择')
        await bind(deps,uid,selected.data)
        signal.throwIfAborted()
        sendJson(res,200,{v:1,model:selected.data,effort:'low',vision:true,maxDecisions:pilotBounds.decisions})
        return
      }
      if(req.method!=='POST'||!req.headers['content-type']?.startsWith('application/json'))throw new HttpError(415,'INVALID_TYPE','需要 JSON')
      const input=decision.safeParse(await readJsonBody(req,pilotBounds.bytes))
      if(!input.success)throw new HttpError(400,'PILOT_INVALID','无效观察')
      const run=await bind(deps,uid,input.data.model ?? model)
      signal.throwIfAborted()
      const taskId=uid+':'+input.data.task
      const maybeGet=(deps.redis as { get?: (key: string) => Promise<string | null> } | undefined)?.get
      if(typeof maybeGet==='function'){
        const windowStart=Math.floor(Date.now()/1000/86400)*86400
        const used=Number(await maybeGet.call(deps.redis,`oc:rl:pilot_task:${taskId}:${windowStart}`).catch(()=>null))
        if(Number.isFinite(used)&&used>=pilotBounds.decisions){
          throw new HttpError(429,'RATE_LIMITED','too many requests, slow down')
        }
      }
      await enforceRateLimit(deps,{scope:'pilot_decisions',max:pilotBounds.daily,windowSeconds:86400},String(uid))
      signal.throwIfAborted()
      const result=await decide(uid,input.data,run,signal)
      await enforceRateLimit(deps,{scope:'pilot_task',max:pilotBounds.decisions,windowSeconds:86400},taskId)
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
