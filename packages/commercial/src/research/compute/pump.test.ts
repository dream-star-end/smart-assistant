import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Spec, Job } from "./contract.js";
import type { Claimed, ReleasePatch } from "./store.js";
import { createComputePump } from "./pump.js";
import { runCommand } from "./service.js";
import type { RunnerStatus } from "./runner.js";
import { checkCsv, parseSpec } from "./validate.js";

const spec: Spec = {engine:"python", script:"print(1)", title:"振动",params:{frequency:1}};
const id = randomUUID();
const start = Date.UTC(2026,0,1);
const iso = (ms: number) => new Date(ms).toISOString();
const initial: Claimed = { id, userId:7, status:"running", position:null, progress:0, cancelRequested:false,
  spec, sessionKey:null, error:null, resultCsv:null, parentId:null, createdAt:iso(start-4*3600_000),
  startedAt:null, finishedAt:null, launchRequestedAt:null };

function fake() {
  let job={...initial}, now=start;
  let info:RunnerStatus = { state:"running", startedAt:iso(now) };
  const events:string[]=[];
  const create = () => createComputePump({
    now: () => now, error: stage => {events.push("error:"+stage);},
    notice: async () => true,
    runner:{
      start:async () => {events.push("start");},
      inspect:async () => {events.push("inspect"); return info;},
      remove:async () => {events.push("remove");},
    },
    queue:{
      markLaunching:async () => {job.launchRequestedAt=iso(now);return true;},
      claim:async () => job.finishedAt ? null : {...job},
      release:async (_id:string,_token:string,patch:ReleasePatch) => {
        events.push("release");
        job={...job,...patch,progress:patch.progress??job.progress,finishedAt:patch.status?iso(now):null};
        return job;
      },
      claimNotice:async () => null,ackNotice:async () => {},pendingRemoval:async () => [],
      confirmRemoved:async () => {},purge:async () => {},
    },
  });
  return {create, events, current:()=>job, clock:(ms:number)=>{now=start+ms;}, observe:(v: RunnerStatus)=>{info=v;}};
}

test("4h queuing costs zero; silence, no viewers and slot changes do not reset the 3h clock",async () => {
  const x=fake();
  await x.create()();
  assert.equal(x.current().startedAt,iso(start));
  for (const elapsed of [10*60_000,30*60_000,3*3600_000-1]) {
    x.clock(elapsed);
    await x.create()();
    assert.equal(x.current().status,"running");
  }
  assert.equal(x.events.filter(t=>t==="start").length,1);
  assert.equal(x.events.includes("remove"),false);
  x.clock(3*3600_000);
  await x.create()();
  assert.equal(x.current().status,"timed_out");
  assert.ok(x.events.indexOf("remove") < x.events.lastIndexOf("release"));
});

test("an exit before the deadline wins over a late observer; invalid CSV cannot be completed",async () => {
  for (const csv of ["t,x\n1,2","t,x\n1,=HYPERLINK","t,x\n1,NaN"]) {
    const x=fake();await x.create()();x.clock(4*3600_000);
    x.observe({state:"completed",resultCsv:csv});
    await x.create()();
    assert.equal(x.current().status,csv.endsWith("2")?"completed":"failed");
    assert.equal(x.events.at(-1),"remove");
  }
});

test("cancellation removes the container first, and a lost container is not replayed",async () => {
  const x=fake();x.current().cancelRequested=true;
  await x.create()();
  assert.equal(x.current().status,"cancelled");
  assert.equal(x.events[0],"remove");
  assert.ok(!x.events.includes("start"));
  const y=fake();y.current().launchRequestedAt=iso(start);
  y.observe({state:"missing"});await y.create()();
  assert.equal(y.current().status,"failed");
  assert.ok(!y.events.includes("start"));
});

test("rejects unsafe exports, malformed numeric inputs and unavailable engines",()=>{
  checkCsv('\uFEFF"时间 (s)","值"\n0,3.4e-2\n1,-2');
  for(const csv of ['a,b\nx,2','a,a\n1,2','x,y\n1,1e-999','x,y\n1,Infinity','x,y\n1,2,3',
      '=cmd,y\n1,2','a,b,c,d,e\n1,2,3,4,5','x,y\n'+'1,2\n'.repeat(4097)]) {
    assert.throws(()=>checkCsv(csv));
  }
  for(const invalid of [{engine:"matlab"},{params:{x:Infinity}},{params:{"a-b":1}},{script:"\x00"},{title:""}]) {
    assert.throws(()=>parseSpec({...spec,...invalid}));
  }
  assert.deepEqual(parseSpec({...spec,mounts:["/"],network:true,timeout:35}),spec);
});

test("owner is supplied by auth, not by a job body; foreign sessions, list leakage and id injection",async()=>{
  const claimed:Job=initial;
  const seen:number[]=[];
  const deps={
    recent:async ()=>[claimed],get:async (uid:number) => uid===7?claimed:null,
    cancel:async()=>null,validateOrigin:async()=>false,
    enqueue:async (uid:number)=>{seen.push(uid);return claimed;},
  };
  const body={requestId:randomUUID(),spec,userId:32};
  assert.equal((await runCommand(7,"submit",{...body,sessionKey:"other"},deps)).status,400);
  assert.equal((await runCommand(7,"submit",body,deps)).status,200);
  assert.deepEqual(seen,[7]);
  assert.equal((await runCommand(8,"status",{id,userId:7},deps)).status,404);
  const list=await runCommand(7,"list",{},deps);
  assert.doesNotMatch(JSON.stringify(list.body),/print\(1\)|userId|sessionKey/);
});
