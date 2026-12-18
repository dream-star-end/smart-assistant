"""One authenticated WebRTC video sender per private preview. No remote ICE hints."""
import hmac
import json
import os
from pathlib import Path
import re
import secrets
import select
import shutil
import subprocess
import threading
import time


def clean_offer(text):
    if (not isinstance(text,str) or not 200<=len(text)<=20000
            or not re.fullmatch(r'(?:[\x20-\x7e]{1,1024}\r\n)+',text)):
        raise ValueError('offer')
    lines=text.splitlines()
    if (len(lines)>320 or lines[0]!='v=0' or lines.count('a=recvonly')!=1
        or len([x for x in lines if x.startswith('m=')])!=1
        or not any(x.startswith('m=video 9 UDP/TLS/RTP/SAVPF ') for x in lines)
        or not any(x.startswith('a=fingerprint:sha-256 ') for x in lines)
        or not any(re.fullmatch('a=rtpmap:[0-9]+ VP8/90000',x) for x in lines)
        or any(x.startswith(('a=candidate','a=remote-candidates','a=ice-lite','a=send',
                             'a=sctp','a=inactive','a=ice-mismatch')) for x in lines)
        or any(x.startswith('c=') and x!='c=IN IP4 0.0.0.0' for x in lines)
        or any(x.startswith('a=rtcp:') and x!='a=rtcp:9 IN IP4 0.0.0.0' for x in lines)):
        raise ValueError('video only')
    return text


class Sender:
    def __init__(self,origin):
        self.origin=origin
        self.lock=threading.Lock()
        self.proc=None
        self.peer=None
        self.key=None
        self.closed=False
        self.last=0

    def active(self):
        with self.lock:
            return self.proc is not None and self.proc.poll() is None

    def source(self,raw):
        with self.lock:
            return bool(self.key and self.proc and self.proc.poll() is None
                        and hmac.compare_digest(raw,self.key.encode()))

    def release(self,peer=None,final=False):
        with self.lock:
            if final:
                self.closed=True
            if peer is not None and peer!=self.peer:
                return
            proc=self.proc
            self.key=self.peer=self.proc=None
        if proc is not None:
            proc.stdin.close()
            try:
                proc.wait(timeout=4)
            except subprocess.TimeoutExpired:
                proc.terminate()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=2)
            proc.stdout.close()

    def request(self,data):
        peer=data.get('peer')
        if not isinstance(peer,str) or not re.fullmatch('[0-9a-f]{32}',peer):
            return 400,{}
        if data==dict(peer=peer,op='close'):
            self.release(peer)
            return 200,{'ok':True}
        if set(data)!={'peer','offer'}:
            return 400,{}
        try:
            offer=clean_offer(data['offer'])
        except ValueError:
            return 400,{}
        try:
            with self.lock:
                if (self.closed or time.monotonic()-self.last<2 or
                        self.proc is not None and self.proc.poll() is None):
                    return 409,{}
                self.last=time.monotonic()
                if self.proc:
                    self.proc.stdin.close()
                    self.proc.stdout.close()
                    self.proc=None
                binary=shutil.which('node')
                if not binary or not Path(binary).is_absolute():
                    return 503,{}
                self.peer=peer
                self.key=secrets.token_urlsafe(32)
                env={k:v for k,v in os.environ.items() if k in
                     ('PATH','HOME','TMPDIR','LANG','PLAYWRIGHT_CORE_PATH','CHROMIUM_PATH')}
                self.proc=proc=subprocess.Popen([binary,Path(__file__).with_name('rtc_sender.cjs')],
                    stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
                    env=env,cwd=Path(__file__).parent,start_new_session=True,umask=0o077)
                message=json.dumps(dict(origin=self.origin,key=self.key,offer=offer)).encode()
            proc.stdin.write(message+b'\n')
            proc.stdin.flush()
            if select.select([proc.stdout],[],[],15)[0]:
                answer=json.loads(proc.stdout.readline(24576))['answer']
                if isinstance(answer,str) and 'a=sendonly' in answer and 'a=candidate:' in answer:
                    return 200,{'answer':answer}
        except (KeyError,TypeError,OSError,ValueError,subprocess.SubprocessError):
            pass
        self.release(peer)
        return 503,{}
