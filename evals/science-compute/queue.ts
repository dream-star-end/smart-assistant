// Isolated integration: real CLI → HTTP → temporary PostgreSQL schema → Docker,
// a simulated scheduler replacement, Web API status/rerun, CSV and cancellation.
// No production accounts, images pulled, or user volume mounts.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, writeFile, mkdir, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import Docker from "dockerode";
import { Pool } from "pg";
import { closePool, setPoolOverride } from "../../packages/commercial/src/db/index.js";
import { signAccess } from "../../packages/commercial/src/auth/jwt.js";
import { hashSecret } from "../../packages/commercial/src/auth/containerIdentity.js";
import { makeResearchProxyHandler } from "../../packages/commercial/src/research/researchProxy.js";
import { createCommercialHandler } from "../../packages/commercial/src/http/router.js";
import { scienceRemover } from "../../packages/commercial/src/compute-pool/scienceArchive.js";
import { createScienceRunner } from "../../packages/commercial/src/research/compute/runner.js";
import { createComputePump } from "../../packages/commercial/src/research/compute/pump.js";

async function run() {
  const image=process.argv[2], dir=resolve(process.argv[3]);
  assert.match(image,/^sha256:[a-f0-9]{64}$/);
  await mkdir(dir,{recursive:true});
  const schema="compute_test_"+randomUUID().replaceAll("-","");
  const db=new Pool({connectionString:process.env.TEST_DATABASE_URL??"postgres://test:test@127.0.0.1:55432/openclaude_test",
    options:"-c search_path="+schema,connectionTimeoutMillis:5000});
  const token=randomBytes(32).toString("hex");
  const secret=randomBytes(32).toString("hex");
  const auth=(await signAccess({sub:"42",role:"user"},secret)).token;
  const other=(await signAccess({sub:"43",role:"user"},secret)).token;
  const proxy=makeResearchProxyHandler({scienceEnabled:true,identityRepo:{
    findActiveByHostAndBoundIp:async()=>({id:7,user_id:42,bound_ip:"10.0.0.1",host_uuid:"h1",secret_hash:hashSecret(token)}),
  }});
  // Go through route ownership as well as handler authentication. Calling a
  // handler directly cannot catch a missing front-door prefix or route.
  const web=createCommercialHandler({
    isSelfhostV5:true, jwtSecret:secret, verifyActiveAccount:async()=>true,
  } as Parameters<typeof createCommercialHandler>[0]);
  const server=createServer(async (req,res)=>{
    try{
      if(req.url?.startsWith("/v3/")){
        await proxy(req,res,{hostUuid:"h1",boundIp:"10.0.0.1"});
      }else{
        const handled=await web(req,res);
        if(!handled){res.writeHead(501);res.end("unclaimed route");}
      }
    }catch(e){res.writeHead((e as {status?:number}).status??500);res.end("error");}
  });
  const archive=resolve(dir,"archive-"+randomUUID());
  const runner=createScienceRunner({dispose:scienceRemover(archive),docker:new Docker({socketPath:"/var/run/docker.sock",timeout:30000}),image});
  const create=()=>createComputePump({runner,notice:async()=>false,error:(s)=>{throw Error(s);}});
  const ids:string[]=[];
  let created=false;
  try{
    const row=(await db.query("SELECT current_database() AS db, current_setting('search_path') AS path")).rows[0];
    assert.match(row.db,/_test$/);assert.equal(row.path,schema);
    await db.query("CREATE SCHEMA "+schema);
    created=true;
    setPoolOverride(db);
    const migration=await readFile("packages/commercial/src/db/migrations/20261222021000_science_compute_jobs.sql","utf8");
    await db.query("CREATE TABLE users(id bigint primary key);INSERT INTO users VALUES (42),(43);");
    await db.query("BEGIN;\n"+migration+"\nCOMMIT;");
    await new Promise<void>(done=>server.listen(0,"127.0.0.1",done));
    const endpoint="http://127.0.0.1:"+(server.address() as {port:number}).port;
    const api=async(suffix:string,body?:unknown,t=auth)=>fetch(endpoint+"/api/science-compute/jobs"+suffix,{
      headers:{authorization:"Bearer "+t,"content-type":"application/json"},
      method:body?"POST":"GET",body:body?JSON.stringify(body):undefined});
    const cli=async(...args:string[])=>{
      const p=resolve("packages/commercial/agent-sandbox/platform-runtime/bin/oc-science.py");
      const {stdout}=await promisify(execFile)("python3",["-B",p,...args],{cwd:dir,
        env:{PATH:process.env.PATH,OPENCLAUDE_V3_MASTER_BASE_URL:endpoint,OPENCLAUDE_V3_CONTAINER_TOKEN:"oc-v3.7."+token}});
      return JSON.parse(stdout);
    };
    await writeFile(dir+"/x.py",'import time\nprint("PROGRESS 33")\ntime.sleep(2)\nopen("result.csv","w").write("x,y\\n0,1\\n1,4\\n")');
    const submit=["submit","--engine","python","--script","x.py","--no-notify","--request-id",randomUUID()];
    const a=(await cli(...submit)).job;
    ids.push(a.id);
    assert.equal(a.status,"queued");assert.equal((await cli(...submit)).job.id,a.id);
    assert.equal((await api("/"+a.id,undefined,other)).status,404);
    const tick=create();
    await tick();
    const script="p=jsondecode(fileread('params.json'));m=dlmread('input.csv',',',1,0);f=fopen('result.csv','w');fprintf(f,'x,y\\n');fprintf(f,'%d,%d\\n',[m(:,1),m(:,2)*p.gain]');fclose(f);";
    async function finish(id:string){
      const step=create();
      for(let i=0;i<90;i++){
        await step();
        const {job}=await (await api("/"+id)).json();
        if(job.status==="completed")return job;
        assert.ok(["running","queued"].includes(job.status),job.error??"non-completed");
        await wait(380);
      }
      throw Error("integration harness time budget");
    }
    const initial=await finish(a.id);
    assert.equal(initial.resultCsv,"x,y\n0,1\n1,4\n");
    assert.ok(initial.startedAt);
    const spec={title:"重算",engine:"octave",params:{gain:3},script,inputCsv:initial.resultCsv};
    const b=(await (await api("",{requestId:randomUUID(),parentId:a.id,spec})).json()).job;
    ids.push(b.id);
    assert.equal(b.parentId,a.id);
    assert.equal((await api("",{requestId:randomUUID(),spec:{...spec,engine:"matlab"}})).status,400);
    await tick();
    const c=(await (await api("",{requestId:randomUUID(),spec:{...spec,engine:"python",script:"import time;time.sleep(3600)"}})).json()).job;
    ids.push(c.id);
    assert.equal(c.position,2);
    const result=await finish(b.id);
    assert.equal(result.resultCsv,"x,y\n0,3\n1,12\n");
    const file=randomUUID()+".csv";
    await cli("result",b.id,"--out",file);
    assert.equal(await readFile(dir+"/"+file,"utf8"),result.resultCsv);
    await tick();assert.equal((await cli("status",c.id)).job.status,"running");
    await cli("cancel",c.id);
    await create()();
    const records=(await cli("list")).jobs;
    assert.equal(records.find((j:{id:string})=>j.id===c.id).status,"cancelled");
    assert.equal((await db.query("SELECT count(*)::int AS n FROM science_compute_jobs WHERE removed_at IS NOT NULL")).rows[0].n,3);
    const logs=await readdir(archive);
    assert.equal(logs.length,3);
    for(const file of logs) {
      const event=JSON.parse(await readFile(resolve(archive,file),"utf8"));
      assert.equal(event.type,"science_sandbox_exit");
      assert.deepEqual(Object.keys(event).sort(),["exitCode","finishedAt","oom","running","startedAt","status","type"]);
    }
    console.log("PASS CLI → HTTP → PG → Docker → reattach → Web API → Octave → CSV; queue #2, isolated owner, cancel & cleanup",records.map((j:{status:string})=>j.status));
  }finally{
    server.close();
    for(const id of ids)await runner.remove(id);
    if(created){await db.query("DROP SCHEMA "+schema+" CASCADE");await closePool();}
    else await db.end();
  }
}
run().catch(e=>{console.error(e);process.exitCode=1});
