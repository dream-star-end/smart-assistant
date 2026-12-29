import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp, rm, readFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createPilotSession} from '../src/pilot/session.mjs'
import {createDecisionClient,pilotModel} from '../src/pilot/decision-client.mjs'
import {newMission,runAgent} from '../src/pilot/agent-loop.mjs'
import {describeGoal, snapshot,matchExpectation} from '../src/pilot/scene.mjs'
import {createCheckpoint} from '../src/pilot/checkpoint.mjs'
import {createWindowCapture,projectPoint,selectWindow} from '../src/pilot/observe-image.mjs'
const usage={input:61,output:23,cached:0,reasoning:6}
const control=(name='设置',extra={})=>({id:'local-'+name,name,role:'button',x:30,y:40,width:36,height:20,...extra})
const reply=(...steps)=>({proposal:{message:'建议',steps},usage})
const click={op:'click',ref:'c1'}
const done={op:'done',evidence:['c1']}
const ask={op:'ask'}
const options={agent:true}
function rig(params={}) {
  const state={},actions=[],requests=[],paints=[],traces=[],stores=[]
  const obs={window:{id:'33:45',app:'Example',title:'hidden'},windows:[],controls:[control()],activity:1}
  const driver={
    observe:async()=>structuredClone(obs),
    act:async a=>{actions.push(a);return params.act?params.act(a,obs):{ok:true}},
    stop(){},dispose(){},
  }
  const session=createPilotSession({driver,checkpoint:params.checkpoint,capture:params.capture,trace:t=>traces.push(t),
    confirm:params.confirm??(async()=>true),beforeAct:params.beforeAct,wait:async()=>{},
    store:{save:(...v)=>{stores.push(v);return ['test']}},
    paint:m=>paints.push(m),update:patch=>Object.assign(state,patch),
    decide:async (f,s)=>{requests.push(f);return params.plan(f,obs,s)},
  })
  return {obs,session,state,actions,requests,paints,traces,stores,run:(text='点击设置',guide=false)=>session.run(text,undefined,{...options,guide})}
}
test('agent runs even simple requests via decisions; changed frame truncates batch, done needs a new observation',async()=>{
  const r=rig({
    plan:f=>f.seq===1?reply({...click,expect:{kind:'present',label:'结果'}},click):reply(done),
    act:(_,o)=>{o.controls=[control('结果')];return {ok:true}},
  })
  await r.run()
  assert.equal(r.actions.length,1)
  assert.equal(r.actions[0].targetId,'local-设置')
  assert.equal(r.state.phase,'done')
  assert.equal(r.state.progress.usage.input,122)
  const [a,b]=r.requests
  assert.notEqual(a.frame,b.frame)
  assert.ok(b.history.some(s=>s.includes('结果')))
  assert.equal(a.initial,b.initial)
  assert.equal(r.traces[1].source,'native')
  await r.session.remember('test')
  assert.deepEqual(r.stores,[['test',[{type:'click',target:'设置'}]]])
})
test('unknown write never gets another decision, stop does not replay a dispatched action',async()=>{
  const r=rig({plan:()=>reply(click)})
  await r.run()
  assert.equal(r.actions.length,1)
  assert.equal(r.requests.length,1)
  assert.match(r.state.message,/可能已生效/)
  r.session.stop()
  assert.match(r.state.message,/核对/)
})
test('a changed frame never reuses c1; even confirmed actions expire on subsequent change',async()=>{
  const r=rig({plan:(f,o)=>{
    if (f.seq===1) {o.controls.unshift(control('另一项')); return reply(click)}
    return reply(ask)
  }})
  await r.run()
  assert.equal(r.requests.length,2)
  assert.equal(r.actions.length,0)
  const t=rig({plan:()=>reply(click),confirm:()=>{t.obs.controls[0].x++;return true}})
  t.obs.controls=[control('删除')]
  await t.run('删除这一项')
  assert.equal(t.actions.length,0)
})
test('late decisions after cancellation or revision cannot dispatch; answers retain original task',async()=>{
  let resolve,ready
  const started=new Promise(r=>{ready=r})
  const r=rig({plan:f=>f.seq===1?new Promise(r=>{resolve=r;ready()}):reply(ask)})
  const first=r.run()
  await started
  await r.run('改为左边那个')
  resolve(reply(click))
  await first
  await r.run('只看第二项')
  assert.deepEqual(r.requests.map(f=>f.rev),[1,2,3])
  assert.equal(new Set(r.requests.map(f=>f.task)).size,1)
  assert.match(r.requests.at(-1).goal,/点击设置.*左边.*第二项/)
  assert.equal(r.actions.length,0)
  assert.equal(r.state.phase,'paused')
})
test('physical activity or switching the front window takes priority over the model',async()=>{
  for(const fn of [o=>o.activity++,o=>o.window.id='changed']) {
    const r=rig({plan:(_,o)=>{fn(o);return reply(click)}})
    await r.run()
    assert.match(r.state.message,/交还/)
    assert.equal(r.actions.length,0)
  }
})
test('guide never executes input and invalidates marks on layout change',async()=>{
  const r=rig({plan:()=>reply({op:'mark',ref:'c1'})})
  await r.run('设置在哪')
  assert.equal(r.requests[0].mode,'guide')
  assert.equal(r.paints.at(-1)[0].label,'设置')
  r.obs.controls[0].y++
  await r.session.refresh()
  assert.deepEqual(r.paints.at(-1),[])
  for(const bad of [click,{op:'key',key:'primary+s'},{op:'point',mark:false,x:1,y:2}]) {
    const x=rig({plan:()=>reply(bad)})
    await x.run('帮忙',true)
    assert.equal(x.state.phase,'error')
    assert.equal(x.actions.length,0)
  }
})
test('fail closed on mixed invalid batches, fabricated refs, arbitrary keys, app commands and unrelated done',async()=>{
  for(const bad of [{op:'eval'}, {...click,evil:'x'}, {op:'key',key:'primary+q'}, {...click,ref:'w1'}, {op:'type'}]) {
    const r=rig({plan:()=>reply(click,bad)})
    await r.run()
    assert.equal(r.actions.length,0)
    assert.equal(r.state.phase,'error')
  }
  const r=rig({plan:()=>reply(done)})
  await r.run()
  assert.equal(r.state.phase,'paused')
  assert.equal(r.actions.length,0)
})
test('pre-existing checked target, bounded idle wait and no re-submission',async()=>{
  const r=rig({plan:()=>reply(done)})
  r.obs.controls[0].checked=true
  await r.run('确认设置开启')
  assert.equal(r.state.phase,'done')
  assert.equal(r.actions.length,0)
  const x=rig({plan:()=>reply({op:'wait'})})
  await x.run()
  assert.equal(x.requests.length,3)
  const y=rig({plan:()=>reply(click),act:(_,o)=>{o.controls[0].checked=true;return {ok:true}}})
  await y.run()
  assert.equal(y.actions.length,1)
  assert.match(y.state.message,/拦截重复/)
})
test('literal stays on device; short state excludes password fields, secrets, native IDs and title; partial never proves absence',async()=>{
  const r=rig({plan:()=>reply({op:'type'})})
  r.obs.controls.push(control('secret'),control('搜索',{role:'edit'}),control('private',{role:'password'}),control('密码',{role:'edit'}))
  await r.run('输入「样本文字」')
  assert.equal(r.actions[0].text,'样本文字')
  assert.doesNotMatch(JSON.stringify(r.requests),/样本文字|secret|private|密码|local-|hidden|33:45/)
  assert.ok(r.requests[0].scene.controls.some(c=>c.name==='搜索' && c.role==='edit'))
  assert.throws(()=>describeGoal('发送验证码'))
  assert.throws(()=>describeGoal('输入「abc」输入「123」'))
  const scene=snapshot({...r.obs,controls:Array.from({length:125},(_,i)=>control('A'+i))},'A110',{x:35,y:41}).scene
  assert.ok(scene.partial && scene.controls.length<=48 && scene.controls[0].name==='A110')
  assert.equal(matchExpectation({kind:'absent',label:'设置'},r.obs,{controls:[],partial:true}),false)
})
test('single window capture requires consent, handles negative origin, rejects ambiguous titles and stale pixels',async()=>{
  const t={isEmpty:()=>false,getSize:()=>({width:600,height:400}),toJPEG:()=>Buffer.from('fake')}
  const source={id:'window:45:0',name:'Example',thumbnail:t}
  const obs={window:{id:'33:45',app:'Test',title:'Example',bounds:{x:-1200,y:-300,width:600,height:400}},controls:[]}
  assert.throws(()=>selectWindow([source,source],obs.window,'darwin'))
  let asked=0
  const capture=createWindowCapture({platform:'win32',consent:()=>++asked,desktopCapturer:{getSources:async x=>{
    assert.deepEqual(x.types,['window']);return [source]
  }}})
  const s=new AbortController().signal
  const view=await capture(obs,s)
  assert.deepEqual(projectPoint(view,{x:1000,y:1000}),{x:-601,y:99})
  assert.equal((await capture(obs,s,view)).image,undefined)
  assert.equal(asked,1)
  // Real password inputs, secure flags, protectedInput, and password managers reject with privacy wording (not screen-recording error).
  for (const blocked of [
    {...obs,protectedInput:true},
    {...obs,controls:[control('密码',{role:'edit'})]},
    {...obs,controls:[control('登录',{secure:true})]},
    {...obs,window:{...obs.window,title:'1Password - Vault'}},
    {...obs,window:{...obs.window,app:'Bitwarden'}},
    {...obs,window:{...obs.window,app:'KeePassXC'}},
  ]) {
    await assert.rejects(capture(blocked,s),e=>/密码|敏感|隐私/.test(e.userMessage) && !/屏幕录制权限/.test(e.userMessage))
  }
  // Ordinary settings buttons/tabs mentioning 密码 are NOT falsely rejected.
  assert.equal((await capture({...obs,controls:[control('修改密码'),control('密码管理',{role:'tabitem'})]},s)).windowId,'33:45')
  assert.equal(asked,2)
  const r=rig({plan:f=>f.image?reply({op:'point',x:500,y:500,mark:false}):reply({op:'inspect'}),
    capture:async(_,__,prev)=>prev?{digest:'different'}:view})
  await r.run()
  assert.equal(r.actions.length,0)
  assert.match(r.state.message,/交还/)
})
test('transport negotiates once per task, refuses stale identity, missing metering and silent model switch',async()=>{
  const frame={task:'test',rev:3,seq:1,frame:'abc'}
  const base={v:1,model:pilotModel,effort:'low'}
  const calls=[]
  let patch={}
  const client=createDecisionClient({getAuth:()=>({origin:'https://example.com',accessToken:'local'}),
    fetchImpl:async(url,init)=>{
      calls.push(init.method)
      assert.equal(url,'https://example.com/api/desktop/pilot/decision')
      assert.equal(init.redirect,'error')
      return Response.json(init.method==='GET'?{...base,vision:true,maxDecisions:12}:{...base,...frame,...reply(ask),...patch})
    }})
  const s=new AbortController().signal
  await client(frame,s)
  for(patch of [{seq:2},{model:'other'},{usage:null},{usage:{...usage,cached:98}}]) await assert.rejects(client(frame,s))
  assert.deepEqual(calls,['GET','POST','POST','POST','POST','POST'])
})
test('restart reads only minimal encrypted checkpoint, unresolved write blocks automatic continuation',async t=>{
  const root=await mkdtemp(join(tmpdir(),'pilot-tests-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const open=()=>createCheckpoint({root,safeStorage:{isEncryptionAvailable:()=>true,
    encryptString:v=>Buffer.from(v).reverse(),decryptString:b=>Buffer.from(b).reverse().toString()}})
  const r=rig({plan:()=>reply(click),checkpoint:open()})
  await r.run()
  const record=await open().read()
  assert.equal(record.pending,true)
  assert.doesNotMatch(JSON.stringify(record),/设置|hidden|local-/)
  assert.doesNotMatch((await readFile(join(root,'pilot-pending.v1'))).toString(),/pending/)
  const x=rig({plan:()=>reply(click),checkpoint:open(),confirm:()=>false})
  await x.run()
  assert.equal(x.actions.length,0)
  assert.equal(x.requests.length,0)
  assert.equal(x.state.phase,'paused')
})
test('execution time bound expires before dispatch, long confirmation is not active time',async()=>{
  let time=0,acted=0
  const obs={window:{app:'test',id:'1'},controls:[control('删除')]}
  const common={signal:new AbortController().signal,read:async()=>obs,now:()=>time,emit(){},
    driver:{act(){acted++;return {ok:true}}}}
  await assert.rejects(runAgent({...common,mission:newMission('删除这一项',false,1),
    decide:()=>{time+=100000;return reply(click)}}),e=>/时间/.test(e.userMessage))
  assert.equal(acted,0)
  await runAgent({...common,mission:newMission('删除这一项',false,2),decide:()=>reply(click),confirm:()=>{time+=100000;return false}})
  assert.equal(acted,0)
})

test('more pages retain task and binding and never execute an off-page suggestion',async()=>{
  const r=rig({plan:f=>f.seq===1?reply({op:'more'}):reply(ask)})
  r.obs.controls=Array.from({length:90},(_,i)=>control('项目'+i))
  await r.run('查看列表')
  const [a,b]=r.requests
  assert.equal(a.frame,b.frame)
  assert.notEqual(a.scene.controls[0].name,b.scene.controls[0].name)
  assert.equal(a.scene.controls[0].ref,b.scene.controls[0].ref)
  assert.equal(r.actions.length,0)
})
test('visual point drag maps two endpoints and needs a fresh local readback',async()=>{
  const view={bounds:{x:10,y:20,width:501,height:301},digest:'still',image:'AA=='}
  const r=rig({plan:f=>f.image?reply({op:'dragPoint',x:100,y:200,toX:400,toY:700}):reply({op:'inspect'}),
    capture:async()=>view})
  await r.run('拖动图形')
  assert.deepEqual(r.actions,[{type:'drag',windowId:'33:45',x:60,y:80,toX:210,toY:230}])
  assert.match(r.state.message,/核对/)
})
test('local pointer tracking rejects ambiguous matches, empty patches and a change of window',async()=>{
  const {trackPatch}=await import('../src/pilot/observe-image.mjs')
  const scene={source:'window:123',w:96,h:60,bounds:{x:-100,y:0,width:96,height:60}}
  const frame=(...xs)=>{
    const pixels=Buffer.alloc(scene.w*scene.h*4)
    for(const x of xs)for(let i=0;i<17;i++)for(let j=0;j<17;j++){
      pixels.writeUInt32LE(i*17+j+123,((14+j)*scene.w+x+i)*4)
    }
    return {...scene,pixels}
  }
  const mark={x:-80,y:12,width:20,height:20}
  assert.deepEqual(trackPatch(frame(22),frame(29),mark),{x:-73,y:12})
  assert.equal(trackPatch(frame(22),frame(29,60),mark),null)
  assert.equal(trackPatch(frame(),frame(),mark),null)
  assert.equal(trackPatch(frame(22),{...frame(29),source:'wrong'},mark),null)
})
test('stop inside beforeAct revokes the outstanding native lease',async()=>{
  let released=0
  const r=rig({plan:()=>reply(click),beforeAct:()=>{r.session.stop();return ()=>released++}})
  await r.run()
  assert.equal(released,1)
  assert.equal(r.actions.length,0)
  assert.equal(r.state.phase,'paused')
})

test('unexpected result uses a read-only decision and only accepts a new named receipt, never the previous button',async()=>{
  for(const proof of [click,done,{op:'done',evidence:['c2']}]){
    const r=rig({
      plan:f=>f.seq===1?reply({...click,expect:{kind:'checked',label:'设置'}}):
        f.mode==='verify'?reply(proof):reply({op:'done',evidence:['c2']}),
      act:(_,o)=>{o.controls.push(control('已应用'));return {ok:true}},
    })
    await r.run()
    assert.equal(r.actions.length,1)
    assert.equal(r.requests[1].mode,'verify')
    assert.equal(r.state.phase,proof.evidence?.[0]==='c2'?'done':'error')
  }
})

function toggles(plan,act) {
  const r=rig({plan,act:(a,o)=>{
    const item=o.controls.find(c=>c.id===a.targetId)
    item.checked=!item.checked
    act?.(o)
    return {ok:true}
  }})
  r.obs.controls=['选项甲','选项乙','选项丙'].map((name,i)=>control(name,{role:'checkbox',checked:i===0,y:40*i}))
  return r
}
const refOf=(f,name)=>f.scene.controls.find(c=>c.name===name).ref
const change=(f,name)=>reply({op:'click',ref:refOf(f,name)})
const prove=(f,...names)=>reply({op:'done',evidence:names.map(n=>refOf(f,n))})

test('re-read accepts unchanged off and on witnesses alongside the actual changed toggle',async()=>{
  const r=toggles(f=>f.seq===1?change(f,'选项乙'):prove(f,'选项甲','选项乙','选项丙'))
  await r.run('保留选项甲，额外开启选项乙，不要改其他选项')
  assert.deepEqual(r.actions.map(a=>a.targetId),['local-选项乙'])
  assert.equal(r.state.phase,'done')
  assert.match(r.state.message,/选项丙 · 未勾选/)
})
test('an unchanged witness cannot on its own prove a requested update',async()=>{
  const r=toggles(f=>f.seq===1?change(f,'选项乙'):prove(f,'选项甲'))
  await r.run('保留选项甲，开启选项乙')
  assert.equal(r.state.phase,'paused')
  const q=toggles(f=>prove(f,'选项丙'))
  await q.run('开启选项乙')
  assert.equal(q.state.phase,'paused')
})
test('a changed or replaced bystander cannot stand in for a preserved state',async()=>{
  for (const mutate of [o=>{o.controls[2].checked=true},o=>{o.controls[2].id='new-id'}]) {
    const r=toggles(f=>f.seq===1?change(f,'选项乙'):prove(f,'选项乙','选项丙'),mutate)
    await r.run('开启选项乙，其他选项保持原样')
    assert.equal(r.state.phase,'paused')
  }
})
test('opposite checkbox goals are evaluated per control, not as a single global off switch',async()=>{
  const r=toggles(f=>f.seq===1?change(f,'选项甲'):f.seq===2?change(f,'选项乙'):prove(f,'选项乙','选项甲'))
  await r.run('关闭选项甲，开启选项乙')
  assert.equal(r.state.phase,'done')
  assert.deepEqual(r.obs.controls.map(c=>c.checked),[false,true,false])
  const q=toggles(f=>f.seq===1?change(f,'选项甲'):prove(f,'选项甲','选项乙'))
  await q.run('关闭选项甲，开启选项乙')
  assert.equal(q.state.phase,'paused')
})

const steadyGoal='确认节省流量已开启，已开启就不要操作，其他选项不要动。'
const guideProof=(controls,proof=done)=>{
  const r=rig({plan:f=>typeof proof==='function'?proof(f):reply(proof)})
  r.obs.controls=controls
  return r
}

test('guide can confirm a checked state with no input, including the already-satisfied device scenario',async()=>{
  const r=guideProof([control('离线缓存',{checked:false}),control('节省流量',{checked:true}),control('自动播放',{checked:false})])
  await r.run(steadyGoal)
  assert.equal(r.requests[0].mode,'guide')
  assert.equal(r.requests.length,1)
  assert.equal(r.state.phase,'done')
  assert.match(r.state.message,/节省流量 · 已勾选/)
  assert.deepEqual(r.actions,[])
  assert.equal(r.state.progress.count,0)
})

test('guide confirms both directions and explicit selection only by named state',async()=>{
  for(const [goal,props] of [
    ['确认夜间模式已关闭',{checked:false}],
    ['请帮我确认一下夜间模式是否已经开启，不要进行任何操作。',{checked:true}],
    ['确认夜间模式已选中',{selected:true}],
    ['确认夜间模式未选中',{selected:false}],
    ['确认夜间模式已取消勾选',{checked:false}],
    ['Verify that 夜间模式 is on.',{checked:true}],
  ]) {
    const r=guideProof([control('夜间模式',props)])
    await r.run(goal,true)
    assert.equal(r.state.phase,'done',goal)
    assert.match(r.state.message,/夜间模式 · (已勾选|未勾选|已选中|未选中)/)
    assert.deepEqual(r.actions,[])
  }
})

test('guide rejects unrelated, opposite, ambiguous or non-state evidence and never dispatches mixed batches',async()=>{
  const target=control('节省流量',{checked:true})
  for(const [controls,steps] of [
    [[control('节省流量')],[done]],
    [[control('节省流量',{checked:false})],[done]],
    [[control('节省流量',{selected:true})],[done]],
    [[control('无关',{selected:true})],[done]],
    [[target,control('无关',{checked:true})],[{op:'done',evidence:['c2']}]],
    [[target,{...target,id:'other'}],[done]],
    [[target],[{op:'done',evidence:['c1','c1']}]],
    [[target],[{op:'done',evidence:['c99']}]],
    [[target],[{op:'done',evidence:[]}]],
    [[target],[done,click]],
    [[target],[click,done]],
  ]) {
    const r=guideProof(controls,()=>reply(...steps))
    await r.run(steadyGoal)
    assert.notEqual(r.state.phase,'done')
    assert.deepEqual(r.actions,[])
  }
})

test('guide must cover every requested state, not just the first successful clause',async()=>{
  const goal='确认选项甲已开启，选项乙已关闭，不要操作'
  const all=f=>prove(f,'选项甲','选项乙')
  const valid=control('选项甲',{checked:true}),other=control('选项乙',{checked:false})
  const r=guideProof([valid,other],all)
  await r.run(goal)
  assert.equal(r.state.phase,'done')
  const list=guideProof([valid,{...other,checked:true}],all)
  await list.run('确认选项甲和选项乙均已开启，不要操作')
  assert.equal(list.state.phase,'done')
  assert.deepEqual(list.actions,[])
  for(const [controls,proof,text] of [
    [[valid,other],f=>prove(f,'选项甲'),goal],
    [[valid,other],f=>prove(f,'选项乙'),goal],
    [[valid,{...other,checked:true}],all,goal],
    [[valid],done,goal],
    [[valid],done,'确认选项甲已开启，然后导出表格，不要操作'],
    [[valid],done,'确认选项甲和选项乙均已开启，不要操作'],
    [[valid],done,'只圈出选项甲的位置'],
  ]) {
    const x=guideProof(controls,proof)
    await x.run(text)
    assert.notEqual(x.state.phase,'done',text)
    assert.deepEqual(x.actions,[])
  }
})

test('guide re-observes before done and never treats a replacement with the same name as the original',async()=>{
  for(const patch of [{checked:false},{id:'replacement'}]){
    const r=rig({plan:(_f,o)=>{Object.assign(o.controls[0],patch);return reply(done)}})
    r.obs.controls=[control('节省流量',{checked:true})]
    await r.run(steadyGoal)
    assert.notEqual(r.state.phase,'done')
    assert.deepEqual(r.actions,[])
  }
})

test('same-named switches without scope verify by control identity+label, not global label set',async()=>{
  const r=rig({
    plan:f=>{
      if (f.seq===1) {
        const offRef=f.scene.controls.find(c=>c.name==='启用' && c.checked===false).ref
        return reply({op:'click',ref:offRef})
      }
      const targetRef=f.scene.controls[0].ref
      return reply({op:'done',evidence:[targetRef]})
    },
    act:(a,o)=>{
      const hit=o.controls.find(c=>c.id===a.targetId)
      hit.checked=true
      return {ok:true}
    },
  })
  r.obs.controls=[
    {id:'sw-1',name:'启用',role:'checkbox',checked:false,x:20,y:20,width:30,height:20},
    {id:'sw-2',name:'启用',role:'checkbox',checked:true,x:20,y:60,width:30,height:20},
  ]
  await r.run('开启第一个启用开关')
  assert.equal(r.actions.length,1)
  assert.equal(r.actions[0].targetId,'sw-1')
  assert.equal(r.state.phase,'done')
})

test('visual click at x === 0 retains view digest in dedup key across distinct frames',async()=>{
  let frames=0
  const r=rig({
    plan:f=>{
      if (!f.image) return reply({op:'inspect'})
      if (frames<=2) return reply({op:'point',x:0,y:500,mark:false,expect:{kind:'changed'}})
      return reply(ask)
    },
    capture:async(_,__,prev)=>prev
      ? {bounds:{x:0,y:0,width:500,height:400},digest:'frame-'+frames,image:undefined}
      : {bounds:{x:0,y:0,width:500,height:400},digest:'frame-'+(++frames),image:'AA=='},
    act:(_,o)=>{o.controls=[control('步骤'+frames)];return {ok:true}},
  })
  r.obs.window.bounds={x:0,y:0,width:500,height:400}
  await r.run('点最左边两次')
  assert.equal(r.actions.length,2)
  assert.equal(r.actions[0].x,0)
  assert.equal(r.actions[1].x,0)
})

test('guideProof handles controls named like Chinese instruction words and English dual-subject and clauses',async()=>{
  for (const [controls,goal] of [
    [[control('操作',{checked:true})],'确认「操作」已开启，不要操作'],
    [[control('操作',{checked:true})],'确认操作已开启，不要进行任何操作'],
    [[control('开启',{checked:true})],'确认开启已开启，已开启就不要操作'],
    [[control('确认',{checked:false})],'确认确认已关闭，不要操作'],
    [[control('Option A',{checked:true}),control('Option B',{checked:true})],'Confirm that Option A and Option B are on.'],
    [[control('Option A',{checked:true}),control('Option B',{checked:false})],'Verify that Option A is on and Option B is off.'],
    [[control('Option A',{checked:true})],'Confirm that Option A is on and do not click.'],
  ]) {
    const r=guideProof(controls,f=>reply({op:'done',evidence:controls.map(c=>refOf(f,c.name))}))
    await r.run(goal,true)
    assert.equal(r.state.phase,'done',goal)
    assert.deepEqual(r.actions,[])
  }
  // English dual clause with an action instruction must still be rejected.
  const bad=guideProof([control('Option A',{checked:true})],done)
  await bad.run('Confirm that Option A is on and click Save.',true)
  assert.notEqual(bad.state.phase,'done')
})

test('benign navigation skips modal confirmation; high-risk clicks confirm with human-readable copy and tolerate focus bounce', async () => {
  const confirms = []
  const benign = rig({
    plan: (f) => f.seq === 1
      ? reply({ op: 'click', ref: 'c1', expect: { kind: 'present', label: '已打开' } })
      : reply(done),
    act: (_, o) => { o.controls = [control('已打开')]; return { ok: true } },
    confirm: async (info) => { confirms.push(info); return true },
  })
  await benign.run('点击设置')
  assert.equal(confirms.length, 0)
  assert.equal(benign.actions.length, 1)
  assert.equal(benign.state.phase, 'done')

  const risky = rig({
    plan: (f) => f.seq === 1
      ? reply({ op: 'click', ref: 'c1', expect: { kind: 'present', label: '已发送' } })
      : reply(done),
    act: (_, o) => { o.controls = [control('已发送')]; return { ok: true } },
    confirm: async (info) => {
      confirms.push(info)
      // Simulate focus bounce caused by our own confirmation dialog without moving control geometry
      risky.obs.controls[0].focused = !risky.obs.controls[0].focused
      return true
    },
  })
  risky.obs.controls = [control('发送', { focused: true })]
  await risky.run('点击发送')
  assert.equal(confirms.length, 1)
  assert.equal(confirms[0].detail, '点击「发送」按钮')
  assert.equal(risky.actions.length, 1)
  assert.equal(risky.state.phase, 'done')
})
