const assert=require("node:assert/strict");
const {test}=require("node:test");
const {image}=require("./cast_sdk.cjs");

test("fixed SDK RPC accepts only a single bounded Image.image",()=>{
  const wrap = ary => Buffer.from([0,0,0,0,ary.length,...ary]);
  const valid = wrap([10,2,24,1,16,1,34,3,9,8,7,48,130,1]);
  assert.deepEqual(image(valid),Buffer.from([9,8,7]));
  for(const buf of [
    Buffer.alloc(0),wrap([]),wrap([34,0]),wrap([10,3,1]),wrap([34,1,9,34,1,9]),
    wrap([34,200]),wrap([34,4,4]),wrap([1,2]),wrap([34,1,9,61,1]),
    Buffer.concat([valid,valid]), Buffer.from([1,...valid.subarray(1)])
  ]) assert.throws(()=>image(buf));
});

test("SDK stream message boundaries and truncation",async()=>{
  const {messages}=require("./cast_sdk.cjs");
  const collect=async arr=>{const list=[];for await (const x of messages(arr)) list.push([...x]);return list};
  const msg=Buffer.from([0,0,0,0,5,34,3,4,5,6]);
  assert.deepEqual(await collect([msg.subarray(0,2),msg.subarray(2,6),
    Buffer.concat([msg.subarray(6),msg])]),[[4,5,6],[4,5,6]]);
  for(const arr of [[msg.subarray(0,7)],[Buffer.from([1,0,0,0,1])],
                    [Buffer.from([0,255,255,255,255])],[msg,Buffer.from([0])]])
    await assert.rejects(()=>collect(arr));
});

function mockPacer(fps=20) {
  const { FramePacer } = require("./cast_sdk.cjs");
  const out=new (require("node:events").EventEmitter)();
  const seen=[];
  let now=0, due, again;
  out.write=packet=>{
    assert.equal(packet.subarray(-4).toString(),"CLV1");
    seen.push([now,packet[0]]);
    return !out.blocked;
  };
  const p=new FramePacer(fps,out,()=>now,(callback,ms)=>{
    assert.equal(due,undefined);
    again=callback;due=now+ms;
    return 1;
  },()=>{due=again=undefined;});
  function tick(t){
    assert(t>=now);
    now=t;
    if(due!==undefined && now>=due){
      const wake=again;due=again=undefined;
      wake();
    }
  }
  return {p,seen,out,tick,send(t,x){tick(t);p.offer(Buffer.from([x]));}};
}

test("jitter keeps the last fresh change without catch-up bursts or timer replays",()=>{
  const {seen,send,tick,p}=mockPacer();
  send(0,1);send(48,2);
  assert.deepEqual(seen,[[0,1]]);
  tick(50);send(99,3);send(101,4);send(115,5);
  tick(195);tick(2500);
  assert.deepEqual(seen,[[0,1],[50,2],[101,3],[195,5]]);
  send(2501,5); // A real new stationary observation, not an invented heartbeat.
  send(2520,6);send(2521,5);tick(2700);
  assert.deepEqual(seen.at(-1),[2501,5]);
  send(2701,7);send(2702,8);p.close();tick(3120);
  assert.deepEqual(seen.at(-1),[2701,7]);
});

test("a saturated SDK pipe keeps exactly one changed image and clears on close",()=>{
  const {seen,send,tick,p,out}=mockPacer();
  out.blocked=true;
  send(0,1);
  for(let i=1;i<=120;i++)send(i*10,i);
  assert.equal(out.listenerCount("drain"),1);
  assert.deepEqual(seen,[[0,1]]);
  out.emit("drain");tick(2200);
  assert.deepEqual(seen,[[0,1],[1200,120]]);
  send(2250,121);p.close();out.emit("drain");
  assert.equal(out.listenerCount("drain"),0);
  assert.equal(seen.length,2);
});

test("coalescing at a 24 Hz ceiling does not halve a slightly early source",()=>{
  const {seen,send,tick}=mockPacer(24);
  for(let i=0;i<100;i++){
    send(i*40,i);
    for(let j=1;j<40;j++)tick(i*40+j);
  }
  tick(4040);
  assert.ok(seen.length>=90 && seen.length<=97);
  for(let i=1;i<seen.length;i++)assert.ok(seen[i][0]-seen[i-1][0]>=1000/24);
  assert.equal(seen.at(-1)[1],99);
});
