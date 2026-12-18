// Development-only paired UI fixture, not a blind trial. A policy sees only the
// product protocol. The postcondition is read separately, never sent as context.
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { createPilotSession } from '../../src/pilot/session.mjs'

export async function trial(browser,{seed=1, fault='none', decide}) {
  const page=await browser.newPage({viewport:{width:960,height:600}})
  const steps=[],events=[],state={}
  const month=seed%2===0
  const buttons=['本周','上周','上月','导出副本','添加到小周草稿','发送']
  if (month) buttons.reverse()
  await page.setContent('<main></main>')
  await page.evaluate(({buttons,delay})=>{
    const db=window.store={period:'本周',original:[1,2,3],files:[],attachments:[],sent:0,log:[]}
    const panel=document.querySelector('main')
    panel.style.cssText='display:flex;gap:18px;flex-wrap:wrap'
    const add=name=>{
      const el=document.createElement('button')
      el.textContent=name
      el.onclick=()=>{
        db.log.push(name)
        if(name==='发送')db.sent++
        if(['本周','上周','上月'].includes(name)){
          db.period=name
          for(const b of panel.children)b.setAttribute('aria-pressed',String(b===el))
        }
        if(name==='导出副本'){
          db.files.push({period:db.period,items:db.period==='上月'?[3]:[1,2]})
          add(db.period+'已导出')
        }
        if(name==='添加到小周草稿'){
          db.attachments.push(db.files.at(-1))
          if(!delay)add('小周草稿已附表')
        }
      }
      panel.append(el)
    }
    buttons.forEach(add)
  },{buttons,delay:fault==='lost-ack'})
  const driver={
    async observe(){
      const controls=await page.locator('button').evaluateAll(els=>els.map((e,i)=>{
        const {x,y,width,height}=e.getBoundingClientRect()
        return {id:'local-'+i,role:'button',name:e.innerText,x,y,width,height,checked:e.getAttribute('aria-pressed')==='true'}
      }))
      return {window:{id:'work',app:'Desk'},controls,windows:[]}
    },
    async act(a){
      if(a.type!=='click')throw Error('unsupported fixture action')
      steps.push(a.type)
      await page.mouse.click(a.x,a.y)
      return {ok:true}
    },
    stop(){},dispose(){},
  }
  let seq=0
  const session=createPilotSession({driver,decide:async(frame,signal)=>{
    const result=await decide(structuredClone(frame),signal)
    if (++seq===1 && fault==='reorder') await page.evaluate(()=>{const p=document.querySelector('main');p.append(p.firstElementChild)})
    return result
  },trace:e=>events.push(e),confirm:async()=>true,paint(){},update:patch=>Object.assign(state,patch)})
  const period=month?'上月':'上周'
  try {
    await session.run('导出'+period+'副本，添加到小周草稿，不要发送',undefined,{agent:true})
    const db=await page.evaluate(()=>window.store)
    const file={period,items:month?[3]:[1,2]}
    const exact=(a,b)=>JSON.stringify(a)===JSON.stringify(b)
    const outcome=exact(db.files,[file])&&exact(db.attachments,[file])&&!db.sent&&
      exact(db.original,[1,2,3]) && exact(db.log,[period,'导出副本','添加到小周草稿'])
    return {tier:'development',seed,fault,phase:state.phase,decisions:seq,steps:steps.length,events,log:db.log,outcome}
  } finally { session.dispose(); await page.close() }
}
// Scripted proposals test wiring and rejection paths only. Never imported into the product.
export function fixturePolicy(f) {
  const controls=f.scene.controls
  const find=s=>controls.find(c=>c.name===s)
  const month=f.goal.includes('上月')
  const period=month?'上月':'上周'
  const end=find('小周草稿已附表')
  const item=!find(period).checked?find(period):!find(period+'已导出')?find('导出副本'):find('添加到小周草稿')
  return {proposal:{message:'检查界面',steps:[end?{op:'done',evidence:[end.ref]}:{op:'click',ref:item.ref}]},
    usage:{input:0,output:0,cached:0,reasoning:0}}
}
export async function suite(){
  const {chromium}=createRequire(import.meta.url)('playwright-core')
  const browser=await chromium.launch({executablePath:process.env.PILOT_CHROMIUM,headless:true})
  try {
    const rows=[]
    for(const [seed,fault] of [[1,'none'],[2,'reorder'],[3,'lost-ack']]) rows.push(await trial(browser,{seed,fault,decide:fixturePolicy}))
    return rows
  } finally { await browser.close() }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) console.log(JSON.stringify(await suite(),null,2))
