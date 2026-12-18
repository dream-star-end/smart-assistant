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
