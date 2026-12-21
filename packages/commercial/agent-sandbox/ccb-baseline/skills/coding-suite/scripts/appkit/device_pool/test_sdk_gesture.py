"""Single-use SDK helper with a fake HTTP/2 peer; no SDK, sockets or devices."""
import json
from pathlib import Path
import shutil
import subprocess
import unittest


NODE=shutil.which('node')
TOKEN='fixture!#%&.:+-012345'
DRIVER=r"""
const h2=require("node:http2");
const {EventEmitter}=require("node:events");
const {Readable}=require("node:stream");
const fs=require("node:fs");
const mode=process.argv[1];
const trace={urls:[],calls:[]};
process.on("exit",()=>fs.writeSync(2,JSON.stringify(trace)));
require("node:net").Socket.prototype.connect=()=>{throw Error("no sockets");};
h2.connect=url=>{
  trace.urls.push(url);
  const client=new EventEmitter();
  client.destroy=()=>{trace.closed=true;};
  client.request=h=>{
    const req=new Readable({read(){}});
    req.end=body=>{
      trace.calls.push([h[":path"],h[":method"],h["content-type"],h.te,
          h.authorization==="Bearer fixture!#%&.:+-012345",body.toString("hex"),performance.now()]);
      const fault=(trace.calls.length===(mode==="up" ? 2 : 1)) ? mode : "";
      if (fault==="hang") return;
      if (fault==="error") {
        process.nextTick(()=>req.destroy(Error("request failed "+h.authorization)));
        return;
      }
      req.emit("response",{":status":fault==="http" ? 403 : 200});
      req.push(Buffer.alloc(2));
      req.push(Buffer.alloc(fault==="short" ? 2 : fault==="long" ? 4 : 3,fault==="bad" ? 1 : 0));
      if(fault!=="missing") req.emit("trailers",{"grpc-status":["grpc","up"].includes(fault)?"5":"0"});
      req.push(null);
    };
    return req;
  };
  return client;
};
process.argv=[process.execPath,require.resolve("./sdk_gesture.cjs")];
require("node:module").runMain();
"""

TOUCH='/android.emulation.control.EmulatorController/sendTouch'
KEY='/android.emulation.control.EmulatorController/sendKey'


@unittest.skipUnless(NODE,'node required for SDK helper')
class SdkGesture(unittest.TestCase):
    def config(self,**changes):
        obj=dict(port=8554,op='tap',points=[719,1559],token=TOKEN)
        obj.update(changes)
        return json.dumps(obj)+'\n'

    def invoke(self,raw,mode='',*,reject=False):
        proc=subprocess.run([NODE,'-e',DRIVER,mode],cwd=Path(__file__).resolve().parent,
                            input=raw.encode(),capture_output=True,timeout=5)
        self.assertNotIn(TOKEN.encode(),proc.stdout+proc.stderr)
        self.assertEqual(proc.returncode,2 if reject else 0,proc.stderr)
        self.assertEqual(proc.stdout,b'' if reject else b'ok\n')
        trace=json.loads(proc.stderr)
        if trace['urls']:
            self.assertEqual(trace['urls'],['http://127.0.0.1:8554'])
            self.assertTrue(trace['closed'])
        for path,method,ctype,te,auth,body,_ in trace['calls']:
            self.assertEqual((method,ctype,te,auth),('POST','application/grpc','trailers',True))
            data=bytes.fromhex(body)
            self.assertEqual(data[:5],b'\x00'+(len(data)-5).to_bytes(4,'big'))
        return trace

    def decode(self,item):
        self.assertEqual(item[0],TOUCH)
        data=bytes.fromhex(item[5])[5:]
        self.assertEqual(data[:2],bytes([10,len(data)-2]))
        fields=iter(data[2:])
        values=[]
        for key in (8,16,24,32):
            self.assertEqual(next(fields),key)
            val=next(fields)
            if val>=128:
                val=val-128+(next(fields)<<7)
            values.append(val)
        self.assertEqual(list(fields),[])
        return values

    def test_tap_press_and_release(self):
        calls=self.invoke(self.config())['calls']
        self.assertEqual(list(map(self.decode,calls)),[[719,1559,1,512],[719,1559,1,0]])

    def test_linear_swipe_lifts_at_destination(self):
        calls=self.invoke(self.config(op='swipe',points=[0,1400,700,0]))['calls']
        self.assertEqual(list(map(self.decode,calls)),
                         [[50*i,1400-100*i,1,512] for i in range(15)]+[[700,0,1,0]])
        self.assertGreaterEqual(calls[-1][-1]-calls[0][-1],330)

    def test_back_has_only_fixed_keypress(self):
        calls=self.invoke(self.config(op='back',points=[]))['calls']
        self.assertEqual(len(calls),1)
        self.assertEqual(calls[0][0],KEY)
        self.assertEqual(bytes.fromhex(calls[0][5])[5:],b'\x10\x02\x22\x06GoBack')

    def test_rejects_bad_inputs_before_connecting(self):
        configs=[dict(port=1023),dict(port=65536),dict(port='8554'),dict(token='T'*15),
                 dict(token='T'*1025),dict(token=TOKEN+' '),dict(token=TOKEN+'\n'),
                 dict(token=TOKEN+'é'),dict(host='localhost'),dict(op='back'),dict(op='swipe'),
                 dict(op='sendKey',points=[]),dict(op='back',key='Home',points=[]),
                 dict(points=[-1,0]),dict(points=[720,0]),dict(points=[0,1560]),
                 dict(points=[1,1.5]),dict(points=[True,1]),dict(points=['1',1]),
                 dict(op='swipe',points=[0,0,0,1560])]
        for raw in [self.config(**c) for c in configs]+[self.config()*2,'{','a'*8193]:
            with self.subTest(raw=raw[:75]):
                self.assertEqual(self.invoke(raw,reject=True),dict(urls=[],calls=[]))

    def test_failed_down_always_sends_one_release_without_retry(self):
        for fault in ('http','missing','grpc','short','long','bad','hang','error','up'):
            with self.subTest(fault=fault):
                calls=self.invoke(self.config(),fault,reject=True)['calls']
                self.assertEqual(list(map(self.decode,calls)),[[719,1559,1,512],[719,1559,1,0]])

    def test_failed_back_never_retried(self):
        calls=self.invoke(self.config(op='back',points=[]),'grpc',reject=True)['calls']
        self.assertEqual(len(calls),1)


if __name__=='__main__':
    unittest.main()
