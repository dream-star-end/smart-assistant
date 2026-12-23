// OCV5-1312. Dedicated music profile, separate from video; no user-selected profile, URL, path, or cookies.
// The editor lives in a disposable tab. Only a download from this request may cross the boundary.
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { type SongReceipt, parseSongReceipt } from './retention.js'
import { PRODUCER_BROWSER } from './producer.js'
import { validSlot, type Slot } from './servicePool.js'
import {
  DEFAULT_FLOW_POOL_CONTAINER,
  assertFlowPoolContainerName,
} from './poolContainer.js'

const DRIVER = String.raw`
import os, sys, json, tempfile, subprocess, stat, fcntl
from pathlib import Path
req=json.load(sys.stdin)
slot=req["slot"]
if type(slot) is not int or not 1<=slot<=4: raise ValueError()
name="flow-music-%d"%slot
env={**os.environ,"OPENCLAUDE_AGENT_ID":name,"OC_AGENT_ID":name,"OPENCLAUDE_BROWSER_OPEN_IF_IDLE":"1"}
env.pop("OPENCLAUDE_LIVE_BROWSER_INTERNAL",None)
cli="/usr/local/bin/oc-browser"
def call(args,seconds):
    return subprocess.run([cli,*args,"--raw"],stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,env=env,timeout=seconds,check=True).stdout.strip()
os.umask(0o077)
# Also serialize old/new master slots across a cutover.
lock=os.open("/home/agent/.openclaude/."+name+".compose.lock",os.O_NOFOLLOW|os.O_RDWR|os.O_CREAT,0o600)
fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
with tempfile.TemporaryDirectory(dir="/home/agent/.openclaude") as folder:
    root=Path(folder)
    dst=root/"track.mp3"
    program=root/"action.js"
    args=dict(output=str(dst),title=req["title"],input=req.get("input"),receipt=True)
    program.write_text("async page => { const job="+json.dumps(args,ensure_ascii=True)+";\n"+req["program"]+"\n}")
    call(["open","https://www.flowmusic.app/"],42)
    ok=call(["run-code","--filename",str(program)],250 if args["input"] else 42)
    if ok!=b"true" and (not args["input"] or len(ok)>512 or not isinstance(json.loads(ok),dict)):
        raise ValueError()
    if not args["input"]: sys.stdout.buffer.write(b"ok")
    else:
        with os.fdopen(os.open(dst,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),"rb") as f:
            info=os.fstat(f.fileno())
            if not stat.S_ISREG(info.st_mode) or not 0<info.st_size<=33554432: raise ValueError()
            sys.stdout.buffer.write(json.dumps(json.loads(ok),separators=(',',':')).encode()+b"\n")
            sys.stdout.buffer.write(f.read(info.st_size))
`

export const MUSIC_BROWSER = String.raw`
const home = 'https://www.flowmusic.app/'
const tab = await page.context().newPage()
try {
  tab.setDefaultTimeout(12000)
  await tab.goto(home, {waitUntil:'domcontentloaded',timeout:18000})
  const button = name => tab.getByRole('button',{name,exact:true})
  const textbox = name => tab.getByRole('textbox',{name,exact:true})
  const signedIn = async () => tab.url().startsWith(home) &&
    await tab.locator('button[aria-label="Settings menu"]').getByText(/^MEMBER$/i).isVisible() &&
    !(await tab.getByText(/^(?:Log in|Sign in|Sign up|Continue with Google)$/i).first().isVisible())
  await button('Settings menu').getByText(/^MEMBER$/i).waitFor({timeout:22000})
  const classic = button('Open compose panel')
  const side = tab.locator('button[aria-label="New side chat"]:visible').last()
  await classic.or(side).first().waitFor()
  if (!await signedIn()) return false
  if (!await classic.isVisible()) {
    ${PRODUCER_BROWSER}
  }
  if (!job.input) return true
  // Compose directly, never send an untrusted prompt to the account-level Producer chat.
  await classic.click()
  const sound = textbox('Sound description')
  await sound.waitFor({timeout:35000})
  if (!await signedIn() || await sound.inputValue() || await tab.getByRole('dialog').count()) return false
  const title = job.title
  const card = button('Open details for '+title)
  if (await card.count()) return false
  const mode = tab.getByRole('switch',{name:'Toggle instrumental mode',exact:true})
  const expected = String(job.input.instrumental)
  if (await mode.getAttribute('aria-checked')!==expected) await mode.click()
  if (await mode.getAttribute('aria-checked')!==expected) return false
  if (!job.input.instrumental) {
    const lyrics = textbox('Lyrics')
    if (await lyrics.inputValue()) return false
    if (job.input.lyrics) await lyrics.fill(job.input.lyrics)
  }
  await sound.fill(job.input.sound)
  if (await button('Expand Details section').isVisible()) await button('Expand Details section').click()
  const field = tab.locator('textarea[maxlength="100"]:visible')
  await field.fill(title)
  if (await field.inputValue()!==title || await sound.inputValue()!==job.input.sound ||
    !await signedIn() || await tab.getByRole('dialog').count()) return false
  await button('Generate').click()
  await card.waitFor({state:'visible',timeout:155000})
  if (!await signedIn() || await card.count()!==1) return false
  const more = card.getByRole('button',{name:'More options for '+title,exact:true})
  await more.click()
  await tab.getByRole('menuitem',{name:'Download',exact:true}).hover()
  const mp3 = tab.getByText('MP3',{exact:true})
  await mp3.waitFor()
  const expanded = tab.locator('button[aria-expanded="true"][aria-label="More options for '+title+'"]')
  if (await expanded.count()!==1 || !await signedIn()) return false
  const [file] = await Promise.all([tab.waitForEvent('download',{timeout:22000}),mp3.click()])
  if (!file.suggestedFilename().includes(title) || !/\.mp3$/i.test(file.suggestedFilename())) return false
  await file.saveAs(job.output)
  await file.delete()
  return true
} finally {
  await tab.close().catch(()=>{})
}
`

export interface MusicInput {
  sound: string
  instrumental: boolean
  lyrics?: string
}

function invoke(
  slot: Slot,
  input?: MusicInput,
  signal?: AbortSignal,
  title = `CJ${randomUUID().replaceAll('-', '')}`,
  container = DEFAULT_FLOW_POOL_CONTAINER,
): Promise<Buffer> {
  if (!validSlot(slot) || (input !== undefined && (!input.sound.trim() || input.sound.length > 2200 ||
    typeof input.instrumental !== 'boolean' || (input.lyrics?.length ?? 0) > 2000)))
    throw new Error('FLOW_MUSIC_INVALID')
  const safeContainer = assertFlowPoolContainerName(container)
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const p = execFile(
      '/usr/bin/docker',
      ['exec', '-i', '--user', '1000', safeContainer, '/usr/bin/python3', '-I', '-B', '-c', DRIVER],
      { encoding: 'buffer', timeout: 300000, maxBuffer: 32 * 1024 * 1024 + 1024, killSignal: 'SIGKILL' },
      (error, bytes) => {
        if (error || signal?.aborted || !bytes.length) reject(new Error('FLOW_MUSIC_UNAVAILABLE'))
        else resolve(bytes)
      },
    )
    p.stdin
      ?.on('error', () => {})
      .end(
        JSON.stringify({
          slot,
          input,
          program: MUSIC_BROWSER,
          title,
        }),
      )
  })
}

export async function verifyMusic(slot: Slot, container = DEFAULT_FLOW_POOL_CONTAINER) {
  try {
    return (await invoke(slot, undefined, undefined, undefined, container)).toString() === 'ok'
  } catch {
    return false
  }
}

// Only the exact delivered buffer may register a side chat. No IDs in workflow metadata.
type Commit = (path: string, sha: string) => Promise<void>
const commits = new WeakMap<Buffer, Commit>()
export function musicCommit(bytes: Buffer): Commit | undefined {
  const fn = commits.get(bytes)
  commits.delete(bytes)
  return fn
}

export async function generateMusic(
  slot: Slot,
  input: MusicInput,
  signal: AbortSignal,
  delivered?: (receipt: SongReceipt, path: string, sha: string) => Promise<void>,
  container = DEFAULT_FLOW_POOL_CONTAINER,
) {
  const request = `CJ${randomUUID().replaceAll('-', '')}`
  const bytes = await invoke(slot, input, signal, request, container)
  const split = bytes.indexOf(10)
  if (split < 0 || split > 512) throw new Error('FLOW_MUSIC_FORMAT')
  const audio = stripMusicTags(bytes.subarray(split+1))
  const receipt = parseSongReceipt(JSON.parse(bytes.toString('utf8',0,split)),request)
  if (delivered && receipt) commits.set(audio, (path,sha) => delivered(receipt,path,sha))
  return audio
}

// Only deliver audio frames, not the service account's artist, cover or project tags.
export function stripMusicTags(bytes: Buffer) {
  let start = 0
  let end = bytes.length
  if (bytes.toString('latin1', 0, 3) === 'ID3') {
    if (end < 10 || bytes.subarray(6, 10).some(b => b >= 128)) throw new Error('FLOW_MUSIC_FORMAT')
    start = 10 + bytes.subarray(6, 10).reduce((n, b) => n * 128 + b, 0)
    if (bytes[5]! & 16) start += 10
  }
  if (end >= 128 && bytes.toString('latin1', end - 128, end - 125) === 'TAG') end -= 128
  if (end <= start + 4 || bytes[start] !== 255 || (bytes[start+1]! & 224) !== 224)
    throw new Error('FLOW_MUSIC_FORMAT')
  return bytes.subarray(start, end)
}
