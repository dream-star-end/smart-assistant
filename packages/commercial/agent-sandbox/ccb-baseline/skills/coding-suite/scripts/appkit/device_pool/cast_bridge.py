"""Private bridge for exactly one live AVD. Not a public proxy or ADB forward."""
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import secrets
import socket
import socketserver
import stat
import threading
import time

ROOT=Path(__file__).resolve().parent
LIMIT=4096
MAX_IMAGE=4*1024**2
ROUTES=('/status','/frame','/action')


def endpoint(folder):
    if not hasattr(socket,'AF_UNIX') or not folder.is_absolute() or folder.resolve()!=folder:
        raise ValueError('invalid bridge')
    meta=folder.stat()
    path=folder/'cast.sock'
    if (not stat.S_ISDIR(meta.st_mode) or meta.st_uid!=os.getuid() or meta.st_mode&0o077
            or len(bytes(path))>100):
        raise ValueError('private directory required')
    return str(path)


def encode(data):
    return json.dumps(data,separators=(',',':'),allow_nan=False).encode()


def parse(data):
    def unique(pairs):
        obj=dict(pairs)
        if len(obj)!=len(pairs):
            raise ValueError('duplicate')
        return obj
    obj=json.loads(data.decode('utf8'),object_pairs_hook=unique)
    if type(obj) is not dict:
        raise ValueError('object required')
    return obj


class Limited:
    # Bounded concurrency; no queue of unbounded idle connections or frame copies.
    def handle_error(self,*unused):
        pass

    def process_request(self,request,address):
        if not self.slots.acquire(False):
            self.shutdown_request(request)
            return
        super().process_request(request,address)

    def process_request_thread(self,*args):
        try:
            super().process_request_thread(*args)
        finally:
            self.slots.release()


class LocalHandler(socketserver.StreamRequestHandler):
    def handle(self):
        self.connection.settimeout(6)
        data=self.rfile.readline(LIMIT*2+1)
        if len(data)>LIMIT*2 or not data.endswith(b'\n'):
            return
        request=parse(data)
        if request==dict(hello=True):
            code,seq,body=200,0,encode(dict(session=self.server.session))
        elif request.get('session')==self.server.session and request.get('route') in ROUTES:
            # The private envelope, never viewer JSON, identifies the
            # authenticated video sender. Older preview clients omit it.
            if request['route']=='/frame' and request.get('video') is True:
                code,seq,body=self.server.dispatch('/frame',request['data'],video=True)
            else:
                code,seq,body=self.server.dispatch(request['route'],request['data'])
            if type(body) is not bytes:
                body=encode(body)
        else:
            return
        self.wfile.write(encode([code,seq,len(body)])+b'\n'+body)


# Delay referencing the Unix server on platforms that only use other pool features.
class PrivateServer(Limited,socketserver.ThreadingMixIn,getattr(socketserver,'UnixStreamServer',object)):
    daemon_threads=False

    def __init__(self,folder,dispatch):
        self.dispatch=dispatch
        self.slots=threading.BoundedSemaphore(8)
        self.session=secrets.token_hex(24)
        path=endpoint(folder)
        super().__init__(path,LocalHandler)
        os.chmod(path,0o600)
        self.inode=os.lstat(path).st_ino

    def server_close(self):
        super().server_close()
        if hasattr(self,'inode') and os.lstat(self.server_address).st_ino==self.inode:
            os.unlink(self.server_address)
            del self.inode


def exchange(path,request):
    with socket.socket(socket.AF_UNIX) as conn:
        conn.settimeout(6)
        conn.connect(path)
        conn.sendall(encode(request)+b'\n')
        with conn.makefile('rb') as stream:
            code,seq,n=json.loads(stream.readline(128))
            if (code not in (200,204,409,410) or type(seq) is not int or seq<0 or
                    type(n) is not int or not 0<=n<=MAX_IMAGE):
                raise ValueError('bridge response')
            body=stream.read(n)
            if len(body)!=n:
                raise ValueError('incomplete')
            return code,seq,body


class Page(BaseHTTPRequestHandler):
    def log_message(self,*unused):
        pass

    def setup(self):
        super().setup()
        self.connection.settimeout(8)

    def header(self,key):
        values=self.headers.get_all(key,[])
        return values[0] if len(values)==1 else ''

    def reply(self,status,body=b'',mime='application/json',seq=0):
        self.send_response(status)
        self.send_header('Content-Length',str(len(body)))
        self.send_header('Content-Type',mime)
        self.send_header('Cache-Control','no-store')
        self.send_header('Referrer-Policy','no-referrer')
        self.send_header('X-Content-Type-Options','nosniff')
        self.send_header('Cross-Origin-Resource-Policy','same-origin')
        self.send_header('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; "
                         "connect-src 'self'; img-src 'self' blob:; base-uri 'none'; form-action 'none'")
        if seq:
            self.send_header('X-Frame',str(seq))
        self.end_headers()
        if body:
            self.wfile.write(body)

    def do_GET(self):
        s=self.server
        if self.header('Host')!=s.host:
            return self.reply(403)
        if self.path==s.route:
            return self.reply(200,(ROOT/'cast.html').read_bytes().replace(b'__CAST_TOKEN__',s.token),
                              'text/html; charset=utf-8')
        if self.path in ('/cast.css','/cast.js'):
            return self.reply(200,(ROOT/self.path[1:]).read_bytes(),
                              'text/css' if self.path.endswith('css') else 'text/javascript')
        self.reply(404)

    def do_POST(self):
        s=self.server
        rtc=self.path=='/rtc' and s.rtc is not None
        source=(self.path=='/frame' and s.rtc is not None and
                s.rtc.source(self.header('X-Cast-Source').encode()))
        if (self.header('Host')!=s.host or self.header('Origin')!=s.origin
                or (self.path not in ROUTES and not rtc) or 'Transfer-Encoding' in self.headers
                or self.header('Content-Type').split(';')[0].lower()!='application/json'
                or not (source or hmac.compare_digest(self.header('X-Cast-Token').encode(),s.token))):
            return self.reply(403)
        try:
            n=int(self.header('Content-Length'))
            if not 2<=n<=(24576 if rtc else LIMIT):
                return self.reply(400)
            data=parse(self.rfile.read(n))
        except (ValueError,RecursionError):
            return self.reply(400)
        if self.path=='/action' and s.rtc and s.rtc.active() and data!={'op':'stop'}:
            return self.reply(409)
        if rtc:
            code,payload=s.rtc.request(data)
            return self.reply(code,encode(payload))
        try:
            code,seq,body=exchange(s.path,dict(session=s.session,route=self.path,data=data,video=source))
        except (OSError,TypeError,ValueError):
            return self.reply(410)
        if self.path=='/status' and code==200 and s.rtc is not None:
            body=encode(dict(parse(body),rtc=True))
        self.reply(code,body,'image/png' if seq else 'application/json',seq)


class Preview(Limited,ThreadingHTTPServer):
    daemon_threads=False

    def __init__(self,folder,port,webrtc=False):
        self.path=endpoint(folder)
        info=os.lstat(self.path)
        if not stat.S_ISSOCK(info.st_mode) or info.st_uid!=os.getuid() or info.st_mode&0o077:
            raise ValueError('bridge owner')
        self.session=parse(exchange(self.path,dict(hello=True))[2])['session']
        self.token=secrets.token_urlsafe(32).encode()
        self.route='/view/'+secrets.token_urlsafe(24)
        self.slots=threading.BoundedSemaphore(10)
        super().__init__(('127.0.0.1',port),Page)
        self.host='127.0.0.1:'+str(self.server_port)
        self.origin='http://'+self.host
        self.rtc=None
        if webrtc:
            from rtc_bridge import Sender
            self.rtc=Sender(self.origin)
        self.timeout=.5

    def server_close(self):
        if getattr(self,'rtc',None):
            self.rtc.release(final=True)
        super().server_close()


def preview(folder,port,duration,webrtc=False):
    if port!=0 and not 1024<=port<=65535 or not 5<=duration<=900:
        raise ValueError('preview options')
    with Preview(folder,port,webrtc) as server:
        # The private path goes to the operator only, never the test report.
        print(server.origin+server.route,flush=True)
        deadline=time.monotonic()+duration
        while time.monotonic()<deadline and os.path.exists(server.path):
            server.handle_request()
