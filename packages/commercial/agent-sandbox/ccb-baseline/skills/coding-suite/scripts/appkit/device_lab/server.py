"""No public bind, cross-origin access, disk traces or arbitrary device commands."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import secrets
import threading

from session import Rejected

ROOT = Path(__file__).resolve().parent
FILES = {'/connect.html':('connect.html','text/html; charset=utf-8'),
         '/connect.css':('connect.css','text/css'), '/connect.js':('connect.js','text/javascript'),
         '/':('index.html','text/html; charset=utf-8'), '/lab.css':('lab.css','text/css'),
         '/lab.js':('lab.js','text/javascript')}
OPS = {'/api/'+op: op for op in ('devices','pair','open','status','launch','install','frame','control','input','diagnostics','stop')}


class LabServer(ThreadingHTTPServer):
    allow_reuse_address = False
    daemon_threads = False

    def __init__(self, session):
        self.session = session
        self.mutex = threading.Lock()
        self.token = secrets.token_urlsafe(32)
        super().__init__(('127.0.0.1', 0), Handler)
        self.host = '127.0.0.1:'+str(self.server_port)
        self.origin = 'http://'+self.host
        self.timeout = .4

    def run(self):
        while self.session.active():
            self.handle_request()

    def handle_error(self, request, client_address):
        # No HTTP or device data to stderr; disconnects are normal on tab close.
        pass


class Handler(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(4)

    def log_message(self, *args):
        pass

    def reply(self, status, body, mime='application/json', frame=None):
        if not isinstance(body, bytes):
            body = json.dumps(body, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Content-Type', mime)
        self.send_header('Cache-Control','no-store')
        self.send_header('X-Content-Type-Options','nosniff')
        self.send_header('Referrer-Policy','no-referrer')
        self.send_header('Cross-Origin-Resource-Policy','same-origin')
        self.send_header('Cross-Origin-Opener-Policy','same-origin')
        self.send_header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; "
                         "script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; form-action 'none'")
        if frame:
            self.send_header('X-Frame',frame)
        self.end_headers()
        self.wfile.write(body)

    def unique(self, key):
        values = self.headers.get_all(key) or []
        return values[0] if len(values) == 1 else ''

    def do_GET(self):
        if self.unique('Host') != self.server.host or self.path not in FILES:
            return self.reply(404, {})
        filename, mime = FILES[self.path]
        self.reply(200, (ROOT/filename).read_bytes(), mime)

    def do_POST(self):
        srv = self.server
        if (self.unique('Host') != srv.host or self.unique('Origin') != srv.origin
                or self.headers.get('Sec-Fetch-Site','same-origin') != 'same-origin'
                or not secrets.compare_digest(self.unique('Authorization').encode(),
                                              ('Bearer '+srv.token).encode())):
            return self.reply(403, {'error':'会话凭证无效'})
        op = OPS.get(self.path)
        n = self.unique('Content-Length')
        if (not op or 'Transfer-Encoding' in self.headers or not n.isascii() or not n.isdecimal()
                or len(n)>4 or not 2 <= int(n) <= 1024
                or self.unique('Content-Type').split(';',1)[0].lower() != 'application/json'):
            return self.reply(400, {'error':'不支持的请求'})
        try:
            raw = self.rfile.read(int(n))
            if len(raw) != int(n):
                raise ValueError
            body = json.loads(raw)
        except (ValueError, RecursionError):
            return self.reply(400, {'error':'请求无法解析'})
        if not srv.mutex.acquire(blocking=False):
            return self.reply(409, {'error':'设备正忙，请等待当前操作完成'})
        try:
            result = srv.session.call(op, body)
        except Rejected as exc:
            return self.reply(409, {'error':str(exc)})
        finally:
            srv.mutex.release()
        if op == 'frame':
            self.reply(200, result[0], 'image/png', result[1])
        else:
            self.reply(200, result)
