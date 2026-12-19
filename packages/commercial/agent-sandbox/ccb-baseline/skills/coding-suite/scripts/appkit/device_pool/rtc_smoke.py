"""Real WebRTC round trip between two isolated Chromium processes, synthetic pixels.
Run explicitly: python3 -B rtc_smoke.py. No attached device, external relay or camera.
"""
import os
from pathlib import Path
import struct
import subprocess
import tempfile
import threading
import time
import zlib
from cast_bridge import PrivateServer,Preview

def chunk(key,data):
    return struct.pack('>I',len(data))+key+data+struct.pack('>I',zlib.crc32(key+data))

def frame(i):
    raw=(b'\0'+bytes([16,108+(i%96),78])*320)*240
    return (b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',struct.pack('>IIBBBBB',320,240,8,2,0,0,0))
            +chunk(b'IDAT',zlib.compress(raw))+chunk(b'IEND',b''))


def dispatch(route,body,*,video=False):
    if route=='/status':
        return 200,0,dict(state='live',plan=[],step=0,total=0,remaining=90,control=True,rtc=True,
                          source=dict(frames=2,distinct=1),
                          fps=24,timing=dict(verificationMs=86,toSenderMs=127))
    if route=='/frame':
        time.sleep(.085)
        n=body['after']+1
        return 200,n,frame(n)
    if route=='/action' and body==dict(op='stop'):
        return 200,0,dict(ok=True)
    return 409,0,{}


if __name__=='__main__':
    with tempfile.TemporaryDirectory() as tmp:
        folder=Path(tmp).resolve()
        with PrivateServer(folder,dispatch) as node:
            t=threading.Thread(target=node.serve_forever)
            t.start()
            try:
                with Preview(folder,0,True) as web:
                    server=threading.Thread(target=web.serve_forever)
                    server.start()
                    try:
                        res=subprocess.run(['node',Path(__file__).with_name('rtc_smoke.cjs')],
                            input=(web.origin+web.route+'\n').encode(),timeout=70)
                        raise SystemExit(res.returncode)
                    finally:
                        web.shutdown()
                        server.join()
            finally:
                node.shutdown()
                t.join()
