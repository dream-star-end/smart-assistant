"""Private HarmonyOS VP8 worker. Stdout is length-safe line protocol; no sockets."""
import base64, ctypes, hashlib, json, os, re, select, subprocess as sp, sys, time
from pathlib import Path
sys.path[:0]=[str(Path(__file__).resolve().parent), "/appkit"]
from device_lab import harmony
from preview import _check_png
from interact import accept
APP="com.congjianai.clarvy"; NAME="ClarvyPrivate"; ABILITY="EntryAbility"
BIN="/clt/emulator/Emulator"; HVD="/work/hvd"; SDK="/dev/shm/slot/SDK"; PORT="14433"; TARGET="127.0.0.1:"+PORT
ENC="/appkit/video/encoder.so"; WIDTH=540; HEIGHT=1170; MAX=524288
def req(ok,msg="device verification failed"):
 if not ok: raise RuntimeError(msg)
def receive(wait):
 if not select.select([0],[],[],wait)[0]: return None
 b=os.read(0,513)
 if not b:return b'{"op":"stop"}'
 while not b.endswith(b"\n") and len(b)<=512:
  if not select.select([0],[],[],1)[0]:raise TimeoutError
  b+=os.read(0,513-len(b))
 if len(b)>512 or b.count(b"\n")!=1:raise ValueError("malformed")
 return b
 return b
def run(args,timeout=10,limit=65536):
 r=sp.run(args,capture_output=True,stdin=sp.DEVNULL,timeout=timeout)
 req(r.returncode==0 and len(r.stdout)+len(r.stderr)<=limit)
 return r.stdout
def hdc(args,**kw):return run(["hdc",*args],**kw)
def cmd(*a,**kw):return hdc(["-t",TARGET,*a],**kw)
def kvm():
 for p in Path("/proc").glob("[0-9]*"):
  try:
   if os.readlink(p/"exe")!=BIN:continue
   ls=[os.readlink(x) for x in (p/"fd").iterdir() if x.exists()]
   if any("kvm-vm" in x for x in ls) and sum("kvm-vcpu" in x for x in ls)==4:return True
  except OSError:pass
 return False
def bound():return kvm() and harmony.devices(hdc)=={TARGET:"ready"}
def foreground(phone):return phone.foreground() and bound()
def approved():
 d=Path("/app/approved.sha256").read_text().strip();p=Path("/app/clarvy.hap")
 req(re.fullmatch(r"[0-9a-f]{64}",d) and p.is_file() and not os.access(p,os.W_OK))
 with p.open("rb") as f:req(hashlib.file_digest(f,"sha256").hexdigest()==d)
def window(pid):
 text=sp.check_output(["xwininfo","-root","-tree"],text=True,stderr=sp.DEVNULL)
 for line in text.splitlines():
  m=re.search(r'(0x[0-9a-f]+).*?\s(\d+)x(\d+)\+(-?\d+)\+(-?\d+)',line)
  if not m:continue
  wid=m.group(1)
  try: owner=sp.check_output(["xprop","-id",wid,"_NET_WM_PID"],text=True,stderr=sp.DEVNULL)
  except sp.CalledProcessError:continue
  if re.search(r'=\s*'+re.escape(pid)+r'\s*$',owner):
   x,y,w,h=map(int,m.group(4,5,2,3))
   if w>=720 and h>=1500:return int(wid,16),x,y,w,h
 raise RuntimeError("emulator window unavailable")
def load_encoder():
 lib=ctypes.CDLL(ENC)
 lib.open_session.argtypes=[ctypes.c_uint32,ctypes.c_int,ctypes.c_int,ctypes.c_int,ctypes.c_int];lib.open_session.restype=ctypes.c_void_p
 lib.next_frame.argtypes=[ctypes.c_void_p,ctypes.c_int,ctypes.POINTER(ctypes.c_uint8),ctypes.c_int,ctypes.POINTER(ctypes.c_uint8),ctypes.POINTER(ctypes.c_int)];lib.next_frame.restype=ctypes.c_int
 lib.close_session.argtypes=[ctypes.c_void_p]
 return lib
def install():
 approved();out=cmd("shell","bm","dump","-a",limit=2**20)
 req(APP.encode() not in out and len(out)>40 and len(re.findall(rb'\b(?:com|ohos|org)\.',out))>=2)
 out=cmd("install","/app/clarvy.hap",timeout=85).lower()
 req(b"install bundle successfully" in out and b"fail" not in out)
 req(APP.encode() in cmd("shell","bm","dump","-n",APP,limit=2**20))
def main():
 req(os.getuid()!=0 and not os.environ.get("SSH_AUTH_SOCK") and sorted(x.name for x in Path("/sys/class/net").iterdir())==["lo"])
 req(Path("/dev/kvm").is_char_device() and not Path(HVD).exists())
 approved();req(Path(SDK).exists())
 run([BIN,"-create",NAME,"-deviceType","phone","-osVersion","HarmonyOS 6.0.0(20)","-instancePath",HVD,"-imageRoot",SDK,"-storage","6","-memory","4","-hotBoot","false","-screen","720 1560 320 6.5"],45)
 sp.run(["hdc","start"],capture_output=True,stdin=sp.DEVNULL,timeout=10);req(not harmony.devices(hdc))
 print("STAGE boot",flush=True)
 emu=sp.Popen([BIN,"-start",NAME,"-instancePath",HVD,"-imageRoot",SDK,"-bootMode","coldboot","-hdcPort",PORT],cwd="/work",stdin=sp.DEVNULL,stdout=sp.DEVNULL,stderr=sp.DEVNULL)
 phone=None;enc=None
 try:
  end=time.monotonic()+500
  while time.monotonic()<end:
   if receive(.8) is not None:return
   if bound() and cmd("shell","param","get","bootevent.boot.completed").strip() in (b"true",b"1"):break
  else:raise TimeoutError
  install();print("STAGE launch",flush=True)
  for _ in range(30):
   if receive(.5) is not None:return
   if bound():break
  out=cmd("shell","aa","start","-a",ABILITY,"-b",APP,"-m","entry",timeout=45)
  req(b"start ability successfully" in out.lower())
  phone=harmony.Harmony(hdc,TARGET,APP,ABILITY)
  recent={}
  published=0.0
  for _ in range(40):
   if receive(.5) is not None:return
   if foreground(phone):break
  req(foreground(phone));pid=phone._pid().decode();wid,x,y,w,h=window(pid)
  lib=load_encoder();enc=lib.open_session(wid,x,y,w,h);req(enc)
  plane=(ctypes.c_uint8*(WIDTH*HEIGHT*4))();packet=(ctypes.c_uint8*MAX)();seq=0
  print("STAGE ready",flush=True)
  stream_end=time.monotonic()+900
  while time.monotonic()<stream_end:
   line=receive(0)
   if line is not None:
    data=json.loads(line)
    if data=={"op":"stop"}:return
    if data.get("op") not in ("tap","swipe","back"):
     raise ValueError("unexpected command")
    # Reuse the screenshot worker's bounded, foreground-fenced input path. The
    # latest encoded frame is the only frame eligible for a command; older
    # frames are retained briefly only so an in-flight request can be matched.
    result=accept(line.decode("utf-8"),seq,phone,time.monotonic()-published,recent)
    recent.clear()
    print("ACK" if result else "STALE",flush=True)
   if seq%6==0 and not foreground(phone):return
   key=ctypes.c_int();n=lib.next_frame(enc,seq+1,packet,MAX,plane,ctypes.byref(key))
   req(n>0)
   raw=bytes(plane);identity=hashlib.sha256(raw).hexdigest()
   seq+=1;published=time.monotonic()
   recent={k:t for k,t in recent.items() if published-t<=2.1}
   recent[seq]=published
   print("VP8",seq,"K" if key.value else "D",identity,base64.b64encode(bytes(packet[:n])).decode(),flush=True)
   time.sleep(.06)
 finally:
  if enc:
   try:lib.close_session(enc)
   except Exception:pass
  try:run([BIN,"-stop",NAME,"-instancePath",HVD],6)
  except Exception:pass
  if emu.poll() is None:emu.terminate()
  try:run(["hdc","kill"],4)
  except Exception:pass
if __name__=="__main__":main()
